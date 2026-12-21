import { type HarnessAgentResumeSessionState, HarnessAgent } from '@ai-sdk/harness/agent';
import { createClaudeCode } from '@ai-sdk/harness-claude-code';
import { createCodex } from '@ai-sdk/harness-codex';
import { createOpenCode } from '@ai-sdk/harness-opencode';
import { Inject, Injectable } from '@nestjs/common';
import { SandboxApiException } from '@alibaba-group/opensandbox';
import { toUIMessageStream, type LanguageModelUsage } from 'ai';
import type { AgentSelection, TokenUsage } from '../agents/catalog.js';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
import type { OpenSandboxSession } from '../sandbox/opensandbox-session.js';
import { OpenSandboxService, PREVIEW_PORT, type SandboxAccess } from '../sandbox/opensandbox.service.js';
import { SandboxPool } from '../sandbox/sandbox-pool.js';
import { exportWorkspace, importWorkspace, WorkspaceArchiveError, workspaceFingerprint } from '../sandbox/workspace-archive.js';
import { AgentRunFailed, classifyAgentError, type AgentRunner, type AgentTurnOutcome, type AgentTurnRequest, type PendingQuestion, type RuntimeSettings, WorkspaceUnavailable } from './agent-runner.js';
import { PROVIDER_DESTINATIONS, type ProviderDestinations, resolveDestination } from './provider-destination.js';

const QUESTIONS_TOOL = 'askUserQuestions';
/** Where a message's attachments are placed inside the workspace. */
const ATTACHMENTS_DIRECTORY = '/workspace/.attachments';

function isResumeState(value: unknown): value is HarnessAgentResumeSessionState {
  return typeof value === 'object' && value !== null && 'type' in value && value.type === 'resume-session';
}

function addUsage(total: TokenUsage | undefined, usage: LanguageModelUsage): TokenUsage {
  const cacheRead = usage.inputTokenDetails.cacheReadTokens ?? 0;
  const cacheWrite = usage.inputTokenDetails.cacheWriteTokens ?? 0;
  return {
    // Cached tokens are priced separately, so they are taken out of the input count.
    inputTokens:
      (total?.inputTokens ?? 0) +
      (usage.inputTokenDetails.noCacheTokens ?? Math.max(0, (usage.inputTokens ?? 0) - cacheRead - cacheWrite)),
    outputTokens: (total?.outputTokens ?? 0) + (usage.outputTokens ?? 0),
    cacheReadTokens: (total?.cacheReadTokens ?? 0) + cacheRead,
    cacheWriteTokens: (total?.cacheWriteTokens ?? 0) + cacheWrite,
  };
}

/**
 * How the conversation so far is handed to an agent session that has no memory of it: after the
 * chat moved to another agent, model or sandbox. It goes in front of the first message of the
 * new session, marked as background, so it stays in that session's history for later turns and
 * the user's new message still reaches the model exactly once.
 */
export function withTranscript(transcript: string, prompt: string): string {
  return [
    'This chat continues an earlier conversation that you have no memory of. What was said so far is between the markers, oldest first.',
    'Treat it as background: do not repeat it and do not act on it again. The files it mentions are in /workspace as they were left.',
    '<conversation_so_far>',
    transcript,
    '</conversation_so_far>',
    '',
    'The new message from the user:',
    prompt,
  ].join('\n');
}

/** What an agent cannot find out by looking around, and needs to know to be useful here. */
export function workspaceInstructions(packageMirror: boolean): string {
  return [
    'You are working in an isolated sandbox. Keep the project in /workspace.',
    `The user sees a live preview of whatever listens on port ${PREVIEW_PORT}. To show an app, serve it on 0.0.0.0:${PREVIEW_PORT} and leave it running in the background.`,
    packageMirror
      ? 'There is no internet access. npm and pnpm can install published packages through a read-only mirror that is already configured; git, URL and GitHub dependencies, downloads and publishing do not work. Say so when a request needs something you cannot fetch.'
      : 'There is no internet access and no package registry: npm install and similar commands fail. Build with Node.js and what is already installed, and say so when a request needs a package you cannot install.',
  ].join('\n');
}

/**
 * Runs a turn with a real coding agent in the chat's OpenSandbox sandbox, through the AI SDK
 * harness.
 *
 * Nothing is kept in memory between turns: each turn reattaches to the sandbox and resumes
 * the agent session from the state saved with the chat, so a turn after an API restart
 * continues the same conversation. The provider credential is placed with the egress broker
 * when the turn starts and removed when it ends.
 */
@Injectable()
export class HarnessAgentRunner implements AgentRunner {
  constructor(
    @Inject(OpenSandboxService) private readonly sandboxes: OpenSandboxService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(PROVIDER_DESTINATIONS) private readonly destinations: ProviderDestinations,
    // Only the hand-over is used here; filling and emptying the pool is not a turn's business.
    @Inject(SandboxPool) private readonly pool: Pick<SandboxPool, 'take'>,
  ) {}

  async run(request: AgentTurnRequest): Promise<AgentTurnOutcome> {
    const { selection, abortSignal } = request;
    // Decided before anything exists that could make a request.
    const { standIn, credentialPolicy } = resolveDestination(this.destinations, selection.provider, request.apiKey);
    const access: SandboxAccess = { allowedHosts: [credentialPolicy.host], credentialPolicy };

    const { sandbox, resumed, pooled } = await this.openSandbox(request, access);
    request.onSandboxReady(!resumed, pooled);
    try {
      const resumeFrom = resumed && isResumeState(request.agentSession) ? request.agentSession : undefined;
      // A session that starts now knows nothing of what was said before in this chat.
      const transcript = resumeFrom === undefined ? await request.transcript() : undefined;
      const agent = new HarnessAgent({
        harness: this.harness(selection, request.apiKey, standIn, request.runtime),
        model: selection.agent.id === 'opencode' ? `${selection.provider.id}/${selection.model.id}` : selection.model.id,
        instructions: [workspaceInstructions(this.config.sandbox.packageRegistry !== undefined), request.instructions]
          .filter((part) => part !== undefined)
          .join('\n\n'),
        skills: request.runtime.skills.map(({ name, description, content, files }) => ({ name, description, content, files })),
      });
      const session = await agent.createSession({
        sandboxSession: sandbox,
        abortSignal,
        ...(resumeFrom === undefined ? {} : { resumeFrom }),
      });
      request.onPhase?.('agent_session');

      let usage: TokenUsage | undefined;
      let reportedCostUsd: number | undefined;
      let failure: { error: unknown } | undefined;
      let before: string | undefined;
      try {
        const message = await this.withAttachments(sandbox, request);
        const prompt = transcript === undefined ? message : withTranscript(transcript, message);
        // Taken after this turn's own files are in place, and before the agent is asked anything.
        if (request.verifyUnchanged) before = await workspaceFingerprint(sandbox);
        request.onPhase?.('prompt_ready');
        let result = await agent.stream({ session, prompt, abortSignal });
        request.onPhase?.('stream_open');
        for (;;) {
          const question = await this.forward(result.stream, request);
          abortSignal.throwIfAborted();
          usage = addUsage(usage, await result.usage);
          // The turn-level metadata is only exposed through this accessor in the pinned SDK.
          // eslint-disable-next-line @typescript-eslint/no-deprecated
          const cost = (await result.providerMetadata)?.['claude-code']?.['costUsd'];
          if (typeof cost === 'number') reportedCostUsd = (reportedCostUsd ?? 0) + cost;
          if (question === undefined) break;

          // The agent makes no model request while it waits, so nothing else may either: the
          // credential is taken away for the length of the wait.
          await sandbox.revokeCredentials();
          const answer = await request.askUser(question);
          await sandbox.restoreCredentials();
          result = await agent.continueStream({
            session,
            abortSignal,
            toolResultContinuations: [
              {
                type: 'tool-result',
                toolCallId: question.toolCallId,
                toolName: QUESTIONS_TOOL,
                output: { type: 'json', value: answer as never },
              },
            ],
          });
        }
      } catch (error) {
        failure = { error };
      } finally {
        // Keeps the agent process alive in the sandbox and returns what is needed to rejoin it.
        const state = await session.detach().catch(() => undefined);
        if (state !== undefined) request = { ...request, agentSession: state };
      }
      if (failure !== undefined) {
        // A stop is not a failure of the agent: the lifecycle knows why it stopped the turn.
        if (abortSignal.aborted) throw failure.error;
        const { kind, providerStatus } = classifyAgentError(failure.error);
        // Evidence, not assumption: the same files, sizes and times as before the agent was asked.
        const unchanged = kind === 'provider_unavailable' && before !== undefined ? (await workspaceFingerprint(sandbox)) === before : undefined;
        // The agent process is still in the sandbox, so the state to rejoin it goes with the error.
        throw new AgentRunFailed(kind, providerStatus, request.agentSession, unchanged);
      }
      return {
        agentSession: request.agentSession,
        usage,
        reportedCostMicroUsd: reportedCostUsd === undefined ? undefined : Math.round(reportedCostUsd * 1_000_000),
      };
    } finally {
      await sandbox.revokeCredentials().catch(() => undefined);
      // Not awaited: closing waits for the agent bridge's output stream, and the bridge is left
      // running in the sandbox on purpose so the next turn can rejoin it.
      void sandbox.close().catch(() => undefined);
    }
  }

  async revokeCredentials(sandboxId: string): Promise<void> {
    let sandbox: OpenSandboxSession;
    try {
      sandbox = await this.sandboxes.resume(sandboxId, { allowedHosts: [] });
    } catch (error) {
      // A sandbox that no longer exists took its credential rule with it.
      if (error instanceof SandboxApiException && error.statusCode === 404) return;
      throw error;
    }
    try {
      await sandbox.revokeCredentials();
    } finally {
      await sandbox.close();
    }
  }

  /**
   * Copies the user's attachments into the workspace and tells the agent where they are. Every
   * agent can read a file, whatever it does with images, so this works the same for all of them.
   */
  private async withAttachments(sandbox: OpenSandboxSession, request: AgentTurnRequest): Promise<string> {
    if (request.attachments.length === 0) return request.prompt;
    const paths: string[] = [];
    await sandbox.run({ command: `mkdir -p ${ATTACHMENTS_DIRECTORY}` });
    for (const file of request.attachments) {
      // Names were reduced to a safe character set when the file was uploaded.
      const path = `${ATTACHMENTS_DIRECTORY}/${file.id.slice(0, 8)}-${file.name}`;
      await sandbox.writeBinaryFile({ path, content: file.data });
      paths.push(path);
    }
    return `${request.prompt}\n\nThe user attached these files, saved in the workspace:\n${paths.map((path) => `- ${path}`).join('\n')}`;
  }

  destroySandbox(sandboxId: string): Promise<void> {
    return this.sandboxes.destroy(sandboxId);
  }

  /**
   * Reattaches to the chat's sandbox, or gives the chat a new one: when it has none, when the
   * one it had no longer exists, or when this attempt cannot run in it (`relocate`).
   *
   * A new sandbox starts with the chat's files: copied out of the sandbox it replaces, or, when
   * there is none, taken from the chat's saved workspace. The order matters. The old sandbox's
   * credential rule is removed before the new sandbox can be given one; the files are unpacked
   * and counted in the new sandbox before the chat is pointed at it; and the old sandbox is
   * removed only after that, so a failure on the way leaves the chat with what it had.
   */
  private async openSandbox(
    request: AgentTurnRequest,
    access: SandboxAccess,
  ): Promise<{ sandbox: OpenSandboxSession; resumed: boolean; pooled: boolean }> {
    let previous: OpenSandboxSession | undefined;
    if (request.sandboxId !== undefined) {
      try {
        if (!request.relocate) return { sandbox: await this.sandboxes.resume(request.sandboxId, access), resumed: true, pooled: false };
        // Read-only: no network access and no credential can be brokered through this handle.
        previous = await this.sandboxes.resume(request.sandboxId, { allowedHosts: [] });
      } catch (error) {
        if (!(error instanceof SandboxApiException) || error.statusCode !== 404) throw error;
      }
    }
    const limits = this.config.sandbox.archive;
    let sandbox: OpenSandboxSession | undefined;
    let pooled: boolean;
    try {
      let files: { archive: Uint8Array; sha256: string } | undefined;
      if (previous !== undefined) {
        const { archive, summary } = await exportWorkspace(previous, limits);
        files = { archive, sha256: summary.sha256 };
        await previous.revokeCredentials();
      } else {
        files = await request.restore();
      }
      // A sandbox made ahead of time for this destination, if one is ready; it has never held a
      // credential, a file or an agent. Otherwise one is created now.
      const warm = await this.pool.take(access);
      pooled = warm !== undefined;
      sandbox = warm ?? (await this.sandboxes.create(access, request.abortSignal));
      if (files !== undefined) await importWorkspace(sandbox, files.archive, files, limits);
      await request.onSandbox(sandbox.id);
    } catch (error) {
      // Nobody recorded the new sandbox, so nobody else would ever remove it. The old one stays.
      await sandbox?.destroy().catch(() => undefined);
      await previous?.close().catch(() => undefined);
      if (error instanceof WorkspaceArchiveError) throw new WorkspaceUnavailable(error.problem);
      throw error;
    }
    // The chat now points at the new sandbox, which has its files; the old one, and whatever
    // agent process it still ran, goes.
    await previous?.destroy().catch(() => undefined);
    return { sandbox, resumed: false, pooled };
  }

  /**
   * `auth` is always an explicit record. Left unset, the adapters would look for credentials in
   * this process's environment and in the local Claude configuration of whoever runs the API.
   */
  private harness(selection: AgentSelection, apiKey: string, standIn: string | undefined, runtime: RuntimeSettings) {
    const { credentialEnv, id: provider } = selection.provider;
    if (selection.agent.id === 'claude-code') {
      return createClaudeCode({
        auth: { [credentialEnv]: apiKey, ...(standIn === undefined ? {} : { ANTHROPIC_BASE_URL: standIn }) },
        ...(runtime.effort === undefined ? {} : { effort: runtime.effort as 'low' | 'medium' | 'high' | 'xhigh' | 'max' }),
        env: {
          ...(runtime.maxOutputTokens === undefined ? {} : { CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(runtime.maxOutputTokens) }),
          ...(runtime.providerRetries === undefined ? {} : { CLAUDE_CODE_MAX_RETRIES: String(runtime.providerRetries) }),
        },
      });
    }
    if (selection.agent.id === 'codex') {
      // `auth` as a record pins the direct route: the adapter then reads nothing from this
      // process's environment or from a Codex sign-in on this machine.
      return createCodex({
        auth: { [credentialEnv]: apiKey, ...(standIn === undefined ? {} : { OPENAI_BASE_URL: `${standIn}/v1` }) },
        ...(runtime.effort === undefined ? {} : { reasoningEffort: runtime.effort as 'low' | 'medium' | 'high' }),
        webSearch: false,
      });
    }
    const baseUrlEnv = provider === 'openai' ? 'OPENAI_BASE_URL' : 'ANTHROPIC_BASE_URL';
    return createOpenCode({
      provider,
      ...(runtime.effort === undefined ? {} : { reasoningVariant: runtime.effort }),
      // OpenCode names each session with a second model request. Nothing here shows that name.
      openCodeConfig: { agent: { title: { disable: true } } },
      auth: { [credentialEnv]: apiKey, ...(standIn === undefined ? {} : { [baseUrlEnv]: `${standIn}/v1` }) },
    });
  }

  /** Sends the agent's output on, and returns the question it is left waiting on, if any. */
  private async forward(
    stream: Parameters<typeof toUIMessageStream>[0]['stream'],
    request: AgentTurnRequest,
  ): Promise<PendingQuestion | undefined> {
    const asked = new Map<string, unknown>();
    // The turn lifecycle frames the message itself, across however many continuations it takes.
    for await (const chunk of toUIMessageStream({ stream, sendStart: false, sendFinish: false })) {
      if (chunk.type === 'tool-input-available' && chunk.toolName === QUESTIONS_TOOL && chunk.providerExecuted !== true) {
        asked.set(chunk.toolCallId, chunk.input);
      }
      if (chunk.type === 'tool-output-available' || chunk.type === 'tool-output-error') {
        asked.delete(chunk.toolCallId);
      }
      // How a turn ended is the lifecycle's to say, in its own words: the adapter's error text is not passed on.
      if (chunk.type === 'error') continue;
      await request.emit(chunk);
    }
    const [pending] = asked;
    return pending === undefined ? undefined : { toolCallId: pending[0], input: pending[1] };
  }
}

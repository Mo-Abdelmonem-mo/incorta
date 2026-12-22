import { expect, it } from 'vitest';
import { workspaceInstructions } from './harness-agent-runner.js';

// A server left attached to Codex's command kept the turn open until its time limit, although the answer was complete.
it.each([true, false])('tells every agent to detach the servers it starts (package mirror: %s)', (packageMirror) => {
  const instructions = workspaceInstructions(packageMirror);
  expect(instructions).toContain('0.0.0.0:8080');
  expect(instructions).toMatch(/detached/);
  expect(instructions).toMatch(/setsid nohup <command> .*<\/dev\/null &/);
});

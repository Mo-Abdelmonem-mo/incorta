// Prepares the sandbox image the way the pinned harness prepares a sandbox template.
//
// The harness keeps what an agent needs inside a sandbox (its bridge, the agent CLI and their
// dependencies) as a "bootstrap recipe": files to write and commands to run. It applies the
// recipe before an agent starts, and leaves a marker so that it is applied only once per
// sandbox. `createHarnessSandboxTemplate().prepare()` is the harness's own way to do that
// ahead of time, for sandbox providers that start sandboxes from a prepared snapshot.
//
// The sandbox image is that snapshot. `prepare()` is run here against a recorder instead of a
// sandbox: every file it writes, the marker included, goes into the image build context, and
// every command it runs is written to a script that the image build executes. Nothing about
// the recipe, the marker's name or its location is repeated here, so a harness upgrade that
// changes any of them changes the image with it. An agent's first turn then finds the marker
// and does not install its dependencies again.
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHarnessSandboxTemplate } from '@ai-sdk/harness/agent';
import { claudeCode } from '@ai-sdk/harness-claude-code';
import { codex } from '@ai-sdk/harness-codex';
import { openCode } from '@ai-sdk/harness-opencode';

/** The sandbox user's home in sandbox/Dockerfile, and the directory the image build works in. */
const HOME = '/home/node';
const STATE_DIRECTORY = `${HOME}/.ai-sdk-harness`;

const outputDir = fileURLToPath(new URL('../../../sandbox/.bootstrap/', import.meta.url));
const files = new Map<string, string>();
const commands: Array<{ directory: string; command: string }> = [];

/** A path inside the image's working directory, or an error: nothing is written anywhere else. */
function relative(path: string): string {
  const inside = posix.relative(STATE_DIRECTORY, posix.resolve(STATE_DIRECTORY, path));
  if (inside === '' || inside.startsWith('..') || posix.isAbsolute(inside)) {
    throw new Error(`The harness prepared a path outside ${STATE_DIRECTORY}: ${path}`);
  }
  return inside;
}

const ok = { exitCode: 0, stdout: '', stderr: '' };
const recorder = {
  description: 'Records what the harness does to prepare a sandbox.',
  run: ({ command, workingDirectory, env }: { command: string; workingDirectory?: string; env?: Record<string, string> }) => {
    // A command with a working directory is a recipe step, whatever it says: it goes into the
    // script the image build runs. Recipe steps carry no environment; one that did could not
    // be reproduced by that script, so it stops the build instead.
    if (workingDirectory !== undefined) {
      if (env !== undefined && Object.keys(env).length > 0) throw new Error(`A recipe step needs an environment, which the image build does not provide: ${command}`);
      commands.push({ directory: relative(workingDirectory), command });
      return Promise.resolve(ok);
    }
    // Without one, only the harness's own three probes are known, by their exact text.
    if (command === 'printf "%s" "$HOME"') return Promise.resolve({ ...ok, stdout: HOME });
    // "Not there yet", so that the whole recipe is produced.
    if (command === 'test -e "$SANDBOX_PATH"') return Promise.resolve({ ...ok, exitCode: 1 });
    if (command === 'mkdir -p "$BOOTSTRAP_DIR"') return Promise.resolve(ok);
    throw new Error(`The harness ran a command this script does not know: ${command}`);
  },
  writeTextFile: ({ path, content }: { path: string; content: string }) => {
    files.set(relative(path), content);
    return Promise.resolve();
  },
};

const harnesses = [claudeCode, openCode, codex];
// The adapters' tool types are narrower than the template's parameter admits; only their recipes are read.
const template = await createHarnessSandboxTemplate({ harnesses: harnesses as never });
if (template === undefined) throw new Error('The pinned harness adapters expose no bootstrap recipe.');
await template.prepare({ session: recorder as never });

const markers = [...files.keys()].filter((path) => /\/\.bootstrap-[0-9a-f]+\.ok$/.test(path));
if (markers.length !== harnesses.length || commands.length === 0) {
  throw new Error(`Expected one marker per harness and at least one command; got ${markers.length} marker(s), ${commands.length} command(s).`);
}

await rm(outputDir, { recursive: true, force: true });
for (const [path, content] of files) {
  const target = join(outputDir, path);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, content);
}
// Run by sandbox/Dockerfile. A failing step fails the image build, so an image that carries a
// marker has also run everything the marker stands for.
const quote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;
await writeFile(
  join(outputDir, 'prepare.sh'),
  ['#!/bin/sh', 'set -eu', ...commands.map(({ directory, command }) => `(cd ${quote(directory)} && ${command})`), ''].join('\n'),
);

console.log(`Prepared ${files.size} files (${markers.length} markers) and ${commands.length} commands:`);
for (const { directory, command } of commands) console.log(`  ${directory}: ${command}`);

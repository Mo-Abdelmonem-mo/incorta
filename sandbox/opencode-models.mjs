// Run by sandbox/Dockerfile: node opencode-models.mjs <opencode executable> <output file>
//
// OpenCode carries a catalogue of every model provider it knows (over 300) and works through all
// of it before its first request, which takes more than a second on a sandbox's one CPU. This
// writes the entries of the providers the product offers, unchanged and complete, to a file that
// OPENCODE_MODELS_PATH points at. They are read from the installed executable itself: nothing is
// downloaded, and a harness upgrade that brings another OpenCode brings its catalogue too.
//
// OpenCode silently goes back to its own catalogue when the file is not usable, so anything
// unexpected here stops the image build.
import { readFileSync, writeFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const PROVIDERS = ['anthropic', 'openai'];

const [executable, output] = process.argv.slice(2);
const program = readFileSync(executable, 'utf8');

/** The object literal that starts at `start`, up to its closing brace. */
function objectLiteral(start) {
  let depth = 0;
  let quote;
  for (let index = start; index < program.length; index += 1) {
    const character = program[index];
    if (quote !== undefined) {
      if (character === '\\') index += 1;
      else if (character === quote) quote = undefined;
    } else if (character === '"' || character === "'" || character === '`') quote = character;
    else if (character === '{') depth += 1;
    else if (character === '}' && --depth === 0) return program.slice(start, index + 1);
  }
  throw new Error('The catalogue in the OpenCode executable has no end.');
}

// The module that reads the catalogue tests for the built-in one with `typeof {...}`.
const reader = program.indexOf('ModelsDev.fetchApi');
const found = reader === -1 ? -1 : program.indexOf('typeof{', reader);
if (found === -1) throw new Error('This OpenCode executable does not carry its catalogue where it is expected.');
const catalogue = runInNewContext(`(${objectLiteral(found + 'typeof'.length)})`, {}, { timeout: 60_000 });

const kept = Object.fromEntries(PROVIDERS.map((id) => [id, catalogue[id]]));
for (const id of PROVIDERS) {
  const count = Object.keys(kept[id]?.models ?? {}).length;
  if (kept[id]?.id !== id || count === 0) throw new Error(`The catalogue has no models for ${id}.`);
  console.log(`${id}: ${count} models`);
}
writeFileSync(output, JSON.stringify(kept));

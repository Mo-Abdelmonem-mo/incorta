// Writes the bridge install recipes of the pinned harness adapters into the sandbox
// image build context, so the image carries exactly what the adapters expect at runtime.
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { claudeCode } from '@ai-sdk/harness-claude-code';
import { openCode } from '@ai-sdk/harness-opencode';

const outputDir = fileURLToPath(new URL('../../../sandbox/.bootstrap/', import.meta.url));

await rm(outputDir, { recursive: true, force: true });

for (const harness of [claudeCode, openCode]) {
  if (harness.getBootstrap === undefined) {
    throw new Error(`Harness ${harness.harnessId} does not expose a bootstrap recipe.`);
  }
  const recipe = await harness.getBootstrap();
  for (const file of recipe.files) {
    if (file.path.startsWith('/') || file.path.includes('..')) {
      throw new Error(`Unexpected bootstrap path for ${recipe.harnessId}: ${file.path}`);
    }
    const target = join(outputDir, file.path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, file.content);
  }
  console.log(`${recipe.harnessId}: ${recipe.files.length} files`);
}

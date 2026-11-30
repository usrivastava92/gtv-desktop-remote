import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { generateNotes as generateConventionalNotes } from '@semantic-release/release-notes-generator';

export async function generateNotes(config, context) {
  try {
    return await readFile(
      join(context.cwd, 'release-notes', `v${context.nextRelease.version}.md`),
      'utf8'
    );
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  return generateConventionalNotes(config, context);
}

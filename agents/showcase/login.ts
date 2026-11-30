import { chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { loadDataDir } from '../chat/config.js';
import { loginCodex } from '../chat/pi.js';

export async function loginShowcase(interaction: Parameters<typeof loginCodex>[1], env = process.env) {
  const dataDir = loadDataDir(env);
  // The Pi SDK creates auth.json with 0600 and retains the mode on updates.
  await chmod(join(dataDir, 'auth.json'), 0o600).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  await loginCodex(dataDir, {
    ...interaction,
    prompt: async prompt => prompt.type === 'select' ? 'browser' : interaction.prompt(prompt),
  });
}

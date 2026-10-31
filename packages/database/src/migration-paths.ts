import { access, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function resolveMigrationDirectory(moduleUrl: string): string {
  return resolve(fileURLToPath(new URL('../migrations/', moduleUrl)));
}

export function resolveRepositoryRoot(moduleUrl: string): string {
  return resolve(dirname(fileURLToPath(moduleUrl)), '../../..');
}

/** Loads a root .env only for names that the process did not explicitly provide. */
export async function loadRootEnv(moduleUrl: string): Promise<void> {
  const envPath = resolve(resolveRepositoryRoot(moduleUrl), '.env');
  try {
    await access(envPath);
  } catch {
    return;
  }
  const contents = await readFile(envPath, 'utf8');
  for (const line of contents.split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!match) continue;
    const [, name, rawValue] = match;
    if (!name || process.env[name] !== undefined) continue;
    process.env[name] = unquote(rawValue ?? '');
  }
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed.replace(/\s+#.*$/, '');
}

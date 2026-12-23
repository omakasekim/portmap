import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import type { DiscoveredFile } from '../core/scanner.ts';

const MAX_FILE_BYTES = 1024 * 1024;
const SKIP_DIRS = new Set(['node_modules', '.git', 'target', 'dist', '.next', '.turbo']);

export function parsePortArg(raw: string): number | null {
  if (!/^\d{1,5}$/.test(raw.trim())) return null;
  const n = Number(raw);
  return n >= 1 && n <= 65535 ? n : null;
}

/**
 * Finds .env*, compose*.yaml and docker-compose*.yml files up to two directories below rootDir.
 * relativePath is relative to rootDir (e.g. "api/.env"), so files in different
 * service folders stay distinct; serviceHint is the containing folder's name.
 */
export function scanLocalEnvFiles(rootDir: string, baseDir = rootDir, depth = 0): DiscoveredFile[] {
  if (depth > 2 || !existsSync(baseDir)) return [];
  const results: DiscoveredFile[] = [];
  let entries: string[] = [];
  try {
    entries = readdirSync(baseDir);
  } catch {
    return [];
  }
  for (const name of entries) {
    const full = join(baseDir, name);
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      if (!SKIP_DIRS.has(name) && !name.startsWith('.')) {
        results.push(...scanLocalEnvFiles(rootDir, full, depth + 1));
      }
      continue;
    }
    // A named pipe would block the read for ever.
    if (!st.isFile() || st.size > MAX_FILE_BYTES) continue;
    if (name === '.env' || name.startsWith('.env.')) {
      try {
        results.push({
          relativePath: relative(rootDir, full) || name,
          serviceHint: basename(baseDir) || 'root',
          kind: 'env',
          content: readFileSync(full, 'utf8'),
        });
      } catch {
        /* ignore unreadable */
      }
    } else if (/^(?:docker-)?compose(\..+)?\.ya?ml$/.test(name)) {
      try {
        results.push({
          relativePath: relative(rootDir, full) || name,
          serviceHint: basename(baseDir) || 'compose',
          kind: 'compose',
          content: readFileSync(full, 'utf8'),
        });
      } catch {
        /* ignore */
      }
    }
  }
  return results;
}

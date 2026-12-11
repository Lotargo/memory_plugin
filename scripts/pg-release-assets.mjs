import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  DEFAULT_PG_RELEASE_REPO, DEFAULT_PG_RELEASE_TAG, PG_MAJOR, PG_VERSION, PGVECTOR_VERSION,
  PG_RUNTIME_PLATFORMS, PG_RUNTIME_SCHEMA_VERSION,
} from '../mcp-server/db/pg_versions.js';

export function archiveName(platform) {
  if (!PG_RUNTIME_PLATFORMS.includes(platform)) throw new Error(`Unsupported release platform: ${platform}`);
  return `pg-runtime-${platform}.${platform.startsWith('win32-') ? 'zip' : 'tar.gz'}`;
}

export async function inspectRuntimeArchive(path, platform) {
  const file = archiveName(platform);
  if (basename(path) !== file) throw new Error(`Expected runtime file ${file}`);
  const [expected] = (await readFile(`${path}.sha256`, 'utf8')).trim().split(/\s+/);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  const sha256 = hash.digest('hex');
  if (sha256 !== expected) throw new Error(`SHA-256 mismatch for ${file}`);
  return { platform, file, sha256, size: (await stat(path)).size };
}

export function runtimeManifest(platforms) {
  return {
    schemaVersion: PG_RUNTIME_SCHEMA_VERSION, pgMajor: PG_MAJOR, pgVersion: PG_VERSION,
    pgvectorVersion: PGVECTOR_VERSION, tag: DEFAULT_PG_RELEASE_TAG, platforms,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (!process.argv[2]) throw new Error('Usage: node scripts/pg-release-assets.mjs <artifact-directory>');
  const dir = resolve(process.argv[2]);
  const platforms = {};
  for (const platform of PG_RUNTIME_PLATFORMS) {
    const entry = await inspectRuntimeArchive(join(dir, archiveName(platform)), platform);
    platforms[platform] = {
      ...entry,
      url: `https://github.com/${DEFAULT_PG_RELEASE_REPO}/releases/download/${DEFAULT_PG_RELEASE_TAG}/${entry.file}`,
    };
  }
  await writeFile(join(dir, 'pg-runtime-manifest.json'), JSON.stringify(runtimeManifest(platforms), null, 2) + '\n');
  console.log(`Verified and indexed ${Object.keys(platforms).length} platform archives for ${DEFAULT_PG_RELEASE_TAG}.`);
}

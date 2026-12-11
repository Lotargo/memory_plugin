import { realpathSync, existsSync } from "node:fs";
import { resolve, dirname, basename, sep } from "node:path";
import { getConfig } from "../config/config_manager.js";
import { MEMORY_DIR } from "../memory.js";

// Resolve a path to its real location, following symlinks/junctions.
// Falls back to the nearest existing ancestor when the target does not exist yet
// (needed for export targets that are about to be created).
export function realResolve(pathStr) {
  const abs = resolve(String(pathStr || "").trim());
  try {
    return realpathSync(abs);
  } catch {
    let parent = dirname(abs);
    const seen = new Set();
    while (parent && !seen.has(parent)) {
      seen.add(parent);
      if (existsSync(parent)) {
        try {
          return resolve(realpathSync(parent), abs.slice(parent.length + 1));
        } catch {
          break;
        }
      }
      const next = dirname(parent);
      if (next === parent) break;
      parent = next;
    }
    return abs;
  }
}

export function isWithin(resolvedPath, dir) {
  const root = realResolve(dir);
  return resolvedPath === root || resolvedPath.startsWith(root + sep);
}

// Roots the ingest pipeline is allowed to read from.
// Defaults to the current working directory (the project the agent is working in)
// plus the plugin's own data directory. Extendable via config.ingestAllowedPaths.
export function getIngestAllowedRoots() {
  const config = getConfig();
  const roots = [process.cwd(), MEMORY_DIR];
  if (Array.isArray(config.ingestAllowedPaths)) {
    for (const p of config.ingestAllowedPaths) {
      if (typeof p === "string" && p.trim()) roots.push(p.trim());
    }
  }
  return [...new Set(roots.map((r) => realResolve(r)))];
}

const SENSITIVE_MEMORY_FILES = new Set([
  "config.json",
  "pg-auth.json",
  "pg-runtime.json",
  "secrets.enc",
  "auth.json",
  ".snapshot.lock",
  ".snapshot.lock.reclaim",
  ".knowledge-journal.json",
]);

export function isBlockedInternalSecretPath(resolvedPath) {
  const memRoot = realResolve(MEMORY_DIR);
  const name = basename(resolvedPath).toLowerCase();
  if (/^(pg-auth\.json|secrets\.enc|\.env(?:\..+)?)$/i.test(name)) {
    return true;
  }
  if (!isWithin(resolvedPath, memRoot)) return false;
  if (SENSITIVE_MEMORY_FILES.has(name)) return true;
  for (const dirName of ["runtime", "pgdata", "web", "storage"]) {
    if (isWithin(resolvedPath, resolve(memRoot, dirName))) {
      return true;
    }
  }
  return false;
}

// Guard against arbitrary file reads (~/.ssh/id_rsa, .env, /etc/passwd) or
// internal plugin secret/runtime files reaching RAG and its ZIP checkpoints.
export function assertIngestPathAllowed(pathStr) {
  const resolved = realResolve(pathStr);
  if (isBlockedInternalSecretPath(resolved)) {
    throw new Error(`Ingestion blocked: '${pathStr}' points to a protected internal credential or runtime file.`);
  }
  const config = getConfig();
  if (config.ingestAllowAnyPath === true) return resolved;

  const roots = getIngestAllowedRoots();
  if (roots.some((root) => isWithin(resolved, root))) return resolved;

  throw new Error(
    `Ingestion blocked: '${pathStr}' is outside the allowed directories ` +
      `(${roots.join(", ")}). Add the directory to config.ingestAllowedPaths ` +
      `or set config.ingestAllowAnyPath = true to override.`
  );
}

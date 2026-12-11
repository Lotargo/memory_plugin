import { join, dirname, resolve } from "node:path";
import { MEMORY_DIR } from "../memory.js";
import { getConfig, assertStorageMode, assertLocalMemoryReady } from "../config/config_manager.js";
import { getPgDatabase, openEphemeralPgDatabase, closePgDatabase } from "./pg_database.js";

export const STORAGE_DIR = join(MEMORY_DIR, "storage");
export const BLOBS_DIR = join(STORAGE_DIR, "blobs");
export const MODELS_DIR = join(STORAGE_DIR, "models");
export const PGDATA_DIR = join(MEMORY_DIR, "pgdata");
export const DB_PATH = join(STORAGE_DIR, "memory.sqlite");

function normalizeDbTarget(customPath) {
  if (!customPath) return { kind: "default", target: null };
  const raw = String(customPath).trim();
  if (!raw) return { kind: "default", target: null };
  if (raw === ":memory:") return { kind: "ephemeral", target: null };
  if (/^(?:libsql|https?|wss?):/i.test(raw)) {
    throw new Error("Working databases must be local; use cloud-snapshots for cloud storage.");
  }

  const abs = resolve(raw);
  const absDefault = resolve(DB_PATH);
  const samePath = process.platform === "win32"
    ? abs.toLowerCase() === absDefault.toLowerCase()
    : abs === absDefault;
  if (samePath) return { kind: "default", target: null };

  if (/[\\/]storage[\\/]memory\.sqlite$/i.test(abs)) {
    return { kind: "custom", target: dirname(dirname(abs)) };
  }
  return { kind: "custom", target: abs };
}

// Snapshot preparation/recovery must inspect a former cloud-only cache while
// ordinary operations still report MIGRATION_REQUIRED.
export async function getMigrationDatabase(customPath = DB_PATH) {
  const { kind, target } = normalizeDbTarget(customPath);
  if (kind === "ephemeral") {
    return openEphemeralPgDatabase({ mode: "only-local" });
  }
  return getPgDatabase(target, { mode: "only-local", skipReadyCheck: true });
}

export async function getDatabase(customPath = null, forceMode = null) {
  const config = getConfig();
  const mode = forceMode || config.mode;
  assertStorageMode(mode);

  const { kind, target } = normalizeDbTarget(customPath);
  if (kind === "default") assertLocalMemoryReady(config);
  if (kind === "ephemeral") {
    return openEphemeralPgDatabase({ mode });
  }
  return getPgDatabase(target, { mode, skipReadyCheck: kind !== "default" });
}

export function closeDatabase() {
  return closePgDatabase();
}

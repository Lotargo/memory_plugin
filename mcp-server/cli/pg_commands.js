import { closeDatabase } from "../db/database.js";
import { ensurePgBinaries } from "../db/pg_binary_manager.js";
import {
  ensurePgRunning,
  getPgRuntimeStatus,
  stopPgRuntime,
} from "../db/pg_runtime.js";

const ALLOWED_CLI_FIELDS = [
  "mode",
  "managed",
  "reused",
  "source",
  "host",
  "port",
  "database",
  "user",
  "pid",
  "dataDir",
  "binDir",
  "binariesReady",
  "binariesMissing",
  "initialized",
  "running",
  "healthy",
  "stopped",
  "staleCleaned",
  "startedAt",
  "externalConfigured",
  "externalSource",
  "externalDatabase",
  "reason",
  "status",
  "sourcePath",
  "fileSizeBytes",
  "formatVersion",
  "stateHash",
  "sourceCounts",
  "targetCounts",
  "targetHasData",
  "requiresForce",
  "preserveBackup",
  "recoveredBlobsFromSqlite",
  "backupPath",
  "migratedCounts",
  "verified",
];

function sanitizeRuntimeResult(res) {
  if (!res || typeof res !== "object") return res;
  const out = {};
  for (const key of ALLOWED_CLI_FIELDS) {
    if (Object.hasOwn(res, key) && res[key] !== undefined) {
      out[key] = res[key];
    }
  }
  return out;
}

function printHelp() {
  console.log(`memory-cli pg - Manage the local PostgreSQL runtime

Usage:
  memory-cli pg status [--json]   Show binary, cluster and connection status
  memory-cli pg init [--json]     Ensure binaries, initialize pgdata if needed, and start Postgres
  memory-cli pg start [--json]    Start the managed PostgreSQL runtime
  memory-cli pg stop [--json]     Close pools and stop the managed PostgreSQL runtime
  memory-cli pg migrate-sqlite [--source <path>] [--apply] [--force] [--no-backup] [--json]
                                  Preview or execute one-time migration from legacy memory.sqlite to PostgreSQL
`);
}

export async function handlePgCommand(cliArgs = []) {
  const sub = String(cliArgs[0] || "status").toLowerCase();
  const asJson = cliArgs.includes("--json");

  if (sub === "help" || sub === "--help" || sub === "-h") {
    printHelp();
    return { handled: true };
  }

  if (sub === "status") {
    const status = sanitizeRuntimeResult(await getPgRuntimeStatus());
    if (asJson) {
      console.log(JSON.stringify(status, null, 2));
    } else {
      console.log("\n  PostgreSQL Runtime Status");
      console.log(`  - Mode:       ${status.mode}`);
      console.log(`  - Binaries:   ${status.binariesReady ? "ready" : `missing (${status.binariesMissing.join(", ")})`} (${status.binDir})`);
      console.log(`  - Data Dir:   ${status.dataDir} (${status.initialized ? "initialized" : "uninitialized"})`);
      console.log(`  - State:      ${status.running ? `running (pid=${status.pid}, port=${status.port}, healthy=${status.healthy})` : "stopped"}\n`);
    }
    return status;
  }

  if (sub === "init" || sub === "start") {
    const preStatus = await getPgRuntimeStatus();
    if (!preStatus.externalConfigured && !preStatus.binariesReady) {
      await ensurePgBinaries();
    }
    const started = sanitizeRuntimeResult(await ensurePgRunning());
    if (asJson) {
      console.log(JSON.stringify(started, null, 2));
    } else if (started.managed === false) {
      console.log(`\n  [OK] External PostgreSQL configured (${started.source}): ${started.database}\n`);
    } else {
      console.log(`\n  [OK] PostgreSQL ${started.reused ? "running" : "started"} on ${started.host}:${started.port} (pid=${started.pid}, db=${started.database})\n`);
    }
    return started;
  }

  if (sub === "stop") {
    await closeDatabase().catch(() => {});
    const stopped = sanitizeRuntimeResult(await stopPgRuntime());
    if (asJson) {
      console.log(JSON.stringify(stopped, null, 2));
    } else if (stopped.stopped) {
      console.log(`\n  [OK] Managed PostgreSQL stopped${stopped.staleCleaned ? " (stale PID cleaned)" : ""}.\n`);
    } else {
      console.log(`\n  [*] Managed PostgreSQL is not running.\n`);
    }
    return stopped;
  }

  if (sub === "migrate-sqlite") {
    const rest = cliArgs.slice(1);
    const sourceIdx = rest.indexOf("--source");
    const sourcePath = sourceIdx >= 0 && rest[sourceIdx + 1] ? rest[sourceIdx + 1] : null;
    const apply = rest.includes("--apply");
    const force = rest.includes("--force");
    const preserveBackup = !rest.includes("--no-backup");
    const { migrateSqliteToPostgres } = await import("../db/sqlite_migrator.js");
    const result = await migrateSqliteToPostgres({
      sourcePath,
      apply,
      force,
      preserveBackup,
    });
    if (asJson) {
      console.log(JSON.stringify(result, null, 2));
    } else if (result.status === "preview") {
      console.log("\n  SQLite -> PostgreSQL Migration Preview");
      console.log(`  - Source:   ${result.sourcePath} (format v${result.formatVersion})`);
      console.log(`  - Docs:     ${result.sourceCounts.documents} | Chunks: ${result.sourceCounts.micro_chunks} | Links: ${result.sourceCounts.knowledge_links} | Identities: ${result.sourceCounts.project_identities}`);
      console.log(`  - Blobs:    ${result.sourceCounts.blobs}${result.recoveredBlobsFromSqlite ? ` (${result.recoveredBlobsFromSqlite} recovered from sqlite rag_blobs)` : ""}`);
      console.log(`  - PG State: ${result.targetHasData ? "non-empty (requires --force to replace)" : "empty (safe to apply)"}`);
      console.log("  Pass --apply to execute migration.\n");
    } else {
      console.log("\n  [OK] SQLite -> PostgreSQL migration completed and verified");
      console.log(`  - Source preserved: ${result.sourcePath}`);
      if (result.backupPath) console.log(`  - Backup copy:      ${result.backupPath}`);
      console.log(`  - Docs: ${result.migratedCounts.documents} | Chunks: ${result.migratedCounts.micro_chunks} | Links: ${result.migratedCounts.knowledge_links}\n`);
    }
    return result;
  }

  printHelp();
  process.exitCode = 1;
  return { error: `Unknown pg subcommand: ${sub}` };
}

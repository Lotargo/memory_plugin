// Explicit, optional one-time legacy SQLite -> PostgreSQL migration helper.
// Dynamically imports node:sqlite ONLY when invoked by the migration command;
// normal runtime paths never load SQLite.
import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { MEMORY_DIR } from "../memory.js";
import { getConfig } from "../config/config_manager.js";
import { getDatabase, BLOBS_DIR } from "./database.js";
import { hasKnowledgeSchema } from "../storage/knowledge_schema.js";
import { getBlobPath } from "../storage/blob_store.js";
import { withSnapshotLock, atomicWrite } from "../storage/snapshot_lock.js";
import {
  TABLES,
  TABLES_V2,
  captureLocal,
  encodeRows,
  validatePayload,
  replaceLocal,
  stateHash,
  sha256,
} from "../admin/full_snapshot.js";

const HASH = /^[a-f0-9]{64}$/;
const MAX_BLOB_BYTES = 512 * 1024 * 1024;
const ALL_TARGET_TABLES = [...Object.keys(TABLES_V2), "graph_nodes"];
const FORCE_CHECK_TABLES = [...ALL_TARGET_TABLES, "sync_state"];
const VERIFY_TABLES = ALL_TARGET_TABLES;

function projectToV1Payload(recaptured) {
  const tables = {};
  for (const [table, cols] of Object.entries(TABLES)) {
    tables[table] = encodeRows(
      (recaptured.tables[table] || []).map((row) =>
        Object.fromEntries(cols.map((c) => [c, c === "vector" ? Buffer.from(row[c] || "", "base64") : row[c]]))
      )
    );
  }
  return {
    format: recaptured.format,
    version: 1,
    tables,
    notebooks: recaptured.notebooks,
    blobs: recaptured.blobs,
    settings: recaptured.settings,
    ...(recaptured.pg_extensions ? { pg_extensions: recaptured.pg_extensions } : {}),
  };
}

const sha256Text = (text) => createHash("sha256").update(text).digest("hex");
const fileSha256 = (file) => (fs.existsSync(file) ? createHash("sha256").update(fs.readFileSync(file)).digest("hex") : null);

function prepareBigInt(sqlite, sql) {
  const stmt = sqlite.prepare(sql);
  if (typeof stmt.setReadBigInts === "function") {
    stmt.setReadBigInts(true);
  }
  return stmt;
}

function inspectPendingSqliteJournal(memoryDir, sqlite, tableNames) {
  const jFile = path.join(memoryDir, ".knowledge-journal.json");
  if (!fs.existsSync(jFile)) return null;
  const bytes = fs.readFileSync(jFile);
  if (bytes.length > 64 * 1024 * 1024) {
    throw Object.assign(new Error("Knowledge recovery journal is too large. Inspect the local journal."), { code: "RECOVERY_REQUIRED" });
  }
  let journal;
  try {
    journal = JSON.parse(bytes);
  } catch {
    throw Object.assign(new Error("Knowledge recovery journal is corrupt. Inspect the local journal."), { code: "RECOVERY_REQUIRED" });
  }
  if (journal.version !== 1 || !Array.isArray(journal.files) || typeof journal.id !== "string") {
    throw Object.assign(new Error("Unsupported knowledge recovery journal."), { code: "RECOVERY_REQUIRED" });
  }
  if (journal.engine && journal.engine !== "sqlite") {
    throw Object.assign(
      new Error(`Pending .knowledge-journal.json belongs to engine '${journal.engine}', not legacy SQLite. Recover PostgreSQL before migrating SQLite.`),
      { code: "RECOVERY_REQUIRED" }
    );
  }
  const jHash = sha256Text(bytes);
  const op = tableNames.has("knowledge_operations")
    ? prepareBigInt(sqlite, "SELECT journal_hash FROM knowledge_operations WHERE id = ?").get(journal.id)
    : null;
  if (!op) {
    return { status: "uncommitted_in_sqlite", journalPath: jFile, journal };
  }
  if (op.journal_hash !== jHash) {
    throw Object.assign(new Error("Knowledge journal does not match its committed SQLite operation."), { code: "RECOVERY_REQUIRED" });
  }
  const overrides = new Map();
  for (const item of journal.files) {
    const safeName = /^[^\\/\x00-\x1f:]+\.md$/.test(item.file) || /^\.knowledge-backups\/[0-9a-f-]+\.zip\.report\.json$/.test(item.file);
    if (
      !safeName ||
      /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])\./i.test(item.file) ||
      (item.content !== null && typeof item.content !== "string") ||
      (item.content === null ? item.newHash !== null : sha256Text(item.content) !== item.newHash)
    ) {
      throw Object.assign(new Error("Invalid staged knowledge file in SQLite journal."), { code: "RECOVERY_REQUIRED" });
    }
    const current = fileSha256(path.join(memoryDir, item.file));
    if (current !== item.oldHash && current !== item.newHash) {
      throw Object.assign(new Error("A Notebook file changed outside the pending SQLite operation. Review before migrating."), { code: "RECOVERY_REQUIRED" });
    }
    if (/\.md$/.test(item.file)) {
      overrides.set(item.file, item.content);
    }
  }
  return { status: "committed_in_sqlite", journalPath: jFile, journal, overrides };
}

function fallbackColumnSql(table, col) {
  if (table === "micro_chunks") {
    if (col === "vector") return "zeroblob(0) AS vector";
    if (col === "retrieval_policy") return "'micro_chunk' AS retrieval_policy";
    if (col === "token_count") return "0 AS token_count";
  }
  if (table === "documents") {
    if (["revision", "content_revision", "index_revision"].includes(col)) return `1 AS ${col}`;
  }
  if (table === "knowledge_links") {
    if (col === "revision") return "1 AS revision";
    if (col === "status") return "'needs_review' AS status";
    if (col === "relation_type") return "'LINKS_TO' AS relation_type";
  }
  return `NULL AS ${col}`;
}

async function queryTableCounts(db, tableNames) {
  const existingRows = await db.all(
    "SELECT tablename FROM pg_tables WHERE schemaname = current_schema()"
  );
  const existing = new Set(existingRows.map((r) => r.tablename));
  const counts = {};
  for (const table of tableNames) {
    if (!existing.has(table)) {
      counts[table] = 0;
      continue;
    }
    const row = await db.get(`SELECT COUNT(*) AS n FROM ${table}`);
    counts[table] = Number(row?.n || 0);
  }
  return counts;
}

export async function inspectLegacySqlite(
  sourcePath,
  { memoryDir = MEMORY_DIR, blobDir = BLOBS_DIR, config = getConfig() } = {}
) {
  if (!sourcePath || typeof sourcePath !== "string") {
    throw new Error("Legacy SQLite source path is required.");
  }
  const resolvedSource = path.resolve(sourcePath);
  if (!fs.existsSync(resolvedSource)) {
    throw new Error(`Legacy SQLite database not found: ${resolvedSource}`);
  }
  const lstat = fs.lstatSync(resolvedSource);
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    throw new Error(`Legacy SQLite source must be a regular file: ${resolvedSource}`);
  }

  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import("node:sqlite"));
  } catch (err) {
    throw new Error(
      `Built-in node:sqlite is unavailable in this Node runtime (${err.message}). ` +
        `Export or restore via ZIP snapshot instead: memory-cli snapshots restore <id>`
    );
  }

  const sqlite = new DatabaseSync(resolvedSource, { readOnly: true, readBigInts: true });
  try {
    sqlite.exec("BEGIN");
    const tableRows = sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all();
    const tableNames = new Set(tableRows.map((r) => r.name));
    if (!tableNames.has("documents") || !tableNames.has("micro_chunks")) {
      throw new Error(`File does not appear to be a valid memory_plugin SQLite database: ${resolvedSource}`);
    }

    const pendingJournal = inspectPendingSqliteJournal(memoryDir, sqlite, tableNames);

    const colSet = (table) =>
      tableNames.has(table)
        ? new Set(sqlite.prepare(`PRAGMA table_info(${table})`).all().map((r) => r.name))
        : new Set();

    const docCols = colSet("documents");
    const linkCols = colSet("knowledge_links");
    const hasK2 =
      tableNames.has("knowledge_operations") &&
      tableNames.has("knowledge_scope_revisions") &&
      ["revision", "content_revision", "index_revision"].every((c) => docCols.has(c)) &&
      ["fact_id", "revision", "status", "source_revision"].every((c) => linkCols.has(c));

    const layout = hasK2 ? TABLES_V2 : TABLES;
    const tables = {};
    for (const [table, columns] of Object.entries(layout)) {
      if (!tableNames.has(table)) {
        tables[table] = [];
        continue;
      }
      const available = colSet(table);
      const projection = columns
        .map((c) => {
          if (available.has(c)) {
            if (table === "micro_chunks" && c === "vector") {
              return "COALESCE(vector, zeroblob(0)) AS vector";
            }
            return c;
          }
          return fallbackColumnSql(table, c);
        })
        .join(", ");
      const rows = prepareBigInt(sqlite, `SELECT ${projection} FROM ${table}`).all();
      tables[table] = encodeRows(rows);
    }

    if ((!tableNames.has("document_scopes") || tables.document_scopes.length === 0) && tables.documents.length > 0) {
      tables.document_scopes = encodeRows(
        tables.documents.map((d) => ({
          doc_id: d.id,
          scope_key: "global",
          created_at: d.created_at,
        }))
      );
    }

    const notebookMap = new Map(
      fs.existsSync(memoryDir)
        ? fs
            .readdirSync(memoryDir)
            .filter((f) => f.endsWith(".md"))
            .map((file) => [file, fs.readFileSync(path.join(memoryDir, file), "utf8")])
        : []
    );
    if (pendingJournal?.status === "committed_in_sqlite") {
      for (const [file, content] of pendingJournal.overrides.entries()) {
        if (content === null) notebookMap.delete(file);
        else notebookMap.set(file, content);
      }
    }
    const notebooks = [...notebookMap.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([file, content]) => ({ file, content }));

    const blobs = {};
    let recoveredBlobsFromSqlite = 0;
    const hasRagBlobs = tableNames.has("rag_blobs");
    const readSqliteBlob = hasRagBlobs
      ? sqlite.prepare("SELECT gzip_base64 FROM rag_blobs WHERE hash = ?")
      : null;

    for (const { blob_hash: hash } of tables.documents) {
      if (!HASH.test(hash)) {
        throw new Error(`Invalid document blob hash in SQLite source: ${hash}`);
      }
      if (Object.hasOwn(blobs, hash)) continue;

      const diskFile = getBlobPath(hash, blobDir);
      if (fs.existsSync(diskFile)) {
        const content = gunzipSync(fs.readFileSync(diskFile), { maxOutputLength: MAX_BLOB_BYTES }).toString("utf8");
        if (sha256(content) !== hash) {
          throw new Error(`Corrupt CAS blob ${hash} at ${diskFile}; migration aborted`);
        }
        blobs[hash] = content;
        continue;
      }

      if (readSqliteBlob) {
        const row = readSqliteBlob.get(hash);
        if (row?.gzip_base64) {
          const content = gunzipSync(Buffer.from(row.gzip_base64, "base64"), {
            maxOutputLength: MAX_BLOB_BYTES,
          }).toString("utf8");
          if (sha256(content) !== hash) {
            throw new Error(`Corrupt SQLite rag_blobs entry ${hash}; migration aborted`);
          }
          blobs[hash] = content;
          recoveredBlobsFromSqlite++;
          continue;
        }
      }

      throw new Error(`Missing blob ${hash} for SQLite document migration (checked ${diskFile} and rag_blobs)`);
    }

    const payload = {
      format: "memory-full",
      version: hasK2 ? 2 : 1,
      tables,
      notebooks,
      blobs,
      settings: {
        embeddingModel: config.embeddingModel,
        vectorDimension: config.vectorDimension,
      },
    };
    validatePayload(payload);

    const sourceCounts = {
      ...Object.fromEntries(ALL_TARGET_TABLES.map((table) => [table, (tables[table] || []).length])),
      notebooks: notebooks.length,
      blobs: Object.keys(blobs).length,
    };

    return {
      sourcePath: resolvedSource,
      fileSizeBytes: lstat.size,
      formatVersion: payload.version,
      stateHash: stateHash(payload),
      sourceCounts,
      recoveredBlobsFromSqlite,
      pendingJournal,
      payload,
    };
  } finally {
    try {
      sqlite.exec("ROLLBACK");
    } catch {}
    try {
      sqlite.close();
    } catch {}
  }
}

export async function migrateSqliteToPostgres({
  sourcePath = null,
  memoryDir = MEMORY_DIR,
  blobDir = null,
  db = null,
  config = null,
  apply = false,
  force = false,
  preserveBackup = true,
} = {}) {
  const resolvedConfig = config || getConfig();
  const resolvedSource = path.resolve(sourcePath || path.join(memoryDir, "storage", "memory.sqlite"));
  const resolvedBlobDir = blobDir || path.join(memoryDir, "storage", "blobs");

  return withSnapshotLock(memoryDir, async () => {
    const inspected = await inspectLegacySqlite(resolvedSource, {
      memoryDir,
      blobDir: resolvedBlobDir,
      config: resolvedConfig,
    });
    const targetDb = db || (await getDatabase());
    const targetCounts = await queryTableCounts(targetDb, FORCE_CHECK_TABLES);
    const nonEmptyTables = Object.entries(targetCounts)
      .filter(([, count]) => count > 0)
      .map(([table, count]) => `${table}=${count}`);
    const targetHasData = nonEmptyTables.length > 0;

    if (!apply) {
      return {
        status: "preview",
        sourcePath: inspected.sourcePath,
        fileSizeBytes: inspected.fileSizeBytes,
        formatVersion: inspected.formatVersion,
        stateHash: inspected.stateHash,
        sourceCounts: inspected.sourceCounts,
        targetCounts,
        targetHasData,
        requiresForce: targetHasData,
        preserveBackup,
        recoveredBlobsFromSqlite: inspected.recoveredBlobsFromSqlite,
      };
    }

    if (targetHasData && !force) {
      throw new Error(
        `Target PostgreSQL database already contains data (${nonEmptyTables.join(", ")}). ` +
          `Re-run with --force to overwrite existing PostgreSQL state after backing up memory.sqlite.`
      );
    }

    if (inspected.pendingJournal?.status === "uncommitted_in_sqlite" && (await hasKnowledgeSchema(targetDb))) {
      const pgOp = await targetDb.get("SELECT journal_hash FROM knowledge_operations WHERE id = $1", [
        inspected.pendingJournal.journal.id,
      ]);
      if (pgOp) {
        throw Object.assign(
          new Error("Pending .knowledge-journal.json is committed in PostgreSQL; recover PostgreSQL before migrating SQLite."),
          { code: "RECOVERY_REQUIRED" }
        );
      }
    }

    let backupPath = null;
    if (preserveBackup) {
      backupPath = path.join(
        path.dirname(resolvedSource),
        `memory.sqlite.pre-pg-backup-${Date.now()}-${randomUUID().slice(0, 8)}.bak`
      );
      if (fs.existsSync(backupPath)) {
        throw new Error(`Backup target already exists: ${backupPath}`);
      }
      const { DatabaseSync } = await import("node:sqlite");
      const backupSrc = new DatabaseSync(resolvedSource);
      try {
        backupSrc.exec(`VACUUM INTO '${backupPath.replace(/'/g, "''")}'`);
      } finally {
        try {
          backupSrc.close();
        } catch {}
      }
    }

    const frozen = backupPath
      ? await inspectLegacySqlite(backupPath, {
          memoryDir,
          blobDir: resolvedBlobDir,
          config: resolvedConfig,
        })
      : inspected;

    fs.mkdirSync(memoryDir, { recursive: true });
    fs.mkdirSync(resolvedBlobDir, { recursive: true });

    if (frozen.pendingJournal) {
      if (frozen.pendingJournal.status === "committed_in_sqlite") {
        for (const item of frozen.pendingJournal.journal.files) {
          const targetFile = path.join(memoryDir, item.file);
          if (item.content === null) {
            if (fs.existsSync(targetFile)) fs.unlinkSync(targetFile);
          } else {
            atomicWrite(targetFile, item.content);
          }
          if (fileSha256(targetFile) !== item.newHash) {
            throw new Error(`Failed to materialize committed SQLite journal entry ${item.file}`);
          }
        }
      }
      if (fs.existsSync(frozen.pendingJournal.journalPath)) {
        fs.unlinkSync(frozen.pendingJournal.journalPath);
      }
    }

    const restoreMarker = `sqlite-migration:${randomUUID()}`;
    await replaceLocal(
      frozen.payload,
      targetDb,
      memoryDir,
      resolvedBlobDir,
      restoreMarker,
      null,
      resolvedConfig,
      { requireEmptyTables: force ? null : FORCE_CHECK_TABLES }
    );

    const checkTables = frozen.payload.version === 2 ? VERIFY_TABLES : [...Object.keys(TABLES), "graph_nodes"];
    const migratedCounts = await queryTableCounts(targetDb, checkTables);
    for (const table of checkTables) {
      if (migratedCounts[table] !== (frozen.sourceCounts[table] || 0)) {
        throw new Error(
          `Migration verification mismatch on table ${table}: expected ${frozen.sourceCounts[table] || 0}, got ${migratedCounts[table]}`
        );
      }
    }
    const recaptured = await captureLocal(targetDb, memoryDir, resolvedBlobDir, resolvedConfig);
    if (frozen.payload.version === 1 && recaptured.version === 2) {
      const genMap = new Map(
        (recaptured.tables.knowledge_scope_revisions || []).map((r) => [r.scope_key, r.generation])
      );
      for (const sc of recaptured.tables.document_scopes || []) {
        const gen = genMap.get(sc.scope_key);
        if (gen === undefined || gen === null || BigInt(gen) < 1n) {
          throw new Error(`Migration failed to initialize K2 scope generation for '${sc.scope_key}'`);
        }
      }
    }
    const comparableTarget =
      frozen.payload.version === 1 && recaptured.version === 2
        ? projectToV1Payload(recaptured)
        : recaptured;
    const targetStateHash = stateHash(comparableTarget);
    if (targetStateHash !== frozen.stateHash) {
      throw new Error(
        `Migration target stateHash mismatch: expected ${frozen.stateHash}, got ${targetStateHash}`
      );
    }

    return {
      status: "migrated",
      sourcePath: inspected.sourcePath,
      backupPath,
      formatVersion: frozen.formatVersion,
      stateHash: frozen.stateHash,
      targetStateHash,
      ...(recaptured.version !== frozen.payload.version ? { recapturedStateHash: stateHash(recaptured) } : {}),
      migratedCounts,
      recoveredBlobsFromSqlite: frozen.recoveredBlobsFromSqlite,
      verified: true,
    };
  }, { recoverJournal: false });
}

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { DatabaseSync } from "node:sqlite";

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "memory-pg-mig-snap-"));
const sandboxMemory = path.join(sandbox, "memory");

function resolveHostDefaultPgBinDir() {
  if (process.env.MEMORY_PG_BIN_DIR) return process.env.MEMORY_PG_BIN_DIR;
  const legacyDir = path.join(os.homedir(), ".config", "opencode", "memory", "runtime", "postgres");
  if (fs.existsSync(legacyDir)) return legacyDir;
  if (process.platform === "win32") {
    const appData = process.env.LOCALAPPDATA || process.env.APPDATA || path.join(os.homedir(), "AppData", "Local");
    return path.join(appData, "opencode", "memory", "runtime", "postgres");
  }
  const configHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(configHome, "opencode", "memory", "runtime", "postgres");
}

function resolveHostDefaultMemoryDir() {
  if (process.platform === "win32") {
    const appData = process.env.LOCALAPPDATA || process.env.APPDATA || path.join(os.homedir(), "AppData", "Local");
    return path.join(appData, "opencode", "memory");
  }
  const configHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(configHome, "opencode", "memory");
}

const hostMemoryDir = resolveHostDefaultMemoryDir();
const hostPgdataPath = path.join(hostMemoryDir, "pgdata");
const hostPgdataExistedBefore = fs.existsSync(hostPgdataPath);
const defaultBinDir = resolveHostDefaultPgBinDir();
const externalTestUrl = process.env.MEMORY_PG_TEST_URL?.trim() || "";

process.env.MEMORY_DIR = sandboxMemory;
process.env.MEMORY_PG_BIN_DIR = defaultBinDir;
process.env.MEMORY_DISABLE_PERSONA_SYNC = "1";
process.env.MEMORY_DISABLE_BACKGROUND_SYNC = "1";
process.env.MEMORY_DISABLE_WEB_AUTOSTART = "1";
delete process.env.MEMORY_POSTGRES_URL;

const { ensurePgRunning, stopPgRuntime } = await import("../../mcp-server/db/pg_runtime.js");
const { getDatabase, closeDatabase, BLOBS_DIR } = await import("../../mcp-server/db/database.js");
assert.ok(BLOBS_DIR.startsWith(sandboxMemory), "test MUST be isolated inside sandboxMemory");

const { updateConfig, getConfig } = await import("../../mcp-server/config/config_manager.js");
const { saveBlob } = await import("../../mcp-server/storage/blob_store.js");
const { hybridQuery } = await import("../../mcp-server/retrieval/retriever.js");
const {
  unpackPayload,
  replaceLocal,
  captureLocal,
  stateHash,
  sha256,
} = await import("../../mcp-server/admin/full_snapshot.js");
const {
  inspectLegacySqlite,
  migrateSqliteToPostgres,
} = await import("../../mcp-server/db/sqlite_migrator.js");
const { CloudSnapshots } = await import("../../mcp-server/admin/cloud_snapshots.js");

let startedOwnRuntime = false;

function unitVec384(activeIdx) {
  const vec = new Float32Array(384);
  vec[activeIdx] = 1.0;
  return vec;
}

function f32Buffer(vec) {
  return Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength);
}

try {
  fs.mkdirSync(sandboxMemory, { recursive: true });
  updateConfig({ mode: "only-local" });

  if (!externalTestUrl) {
    await ensurePgRunning({ memoryDir: sandboxMemory, binDir: defaultBinDir });
    startedOwnRuntime = true;
  }

  const db = await getDatabase();

  // -------------------------------------------------------------------------
  // Part A: Real pre-wipe ZIP snapshot restore into isolated PostgreSQL
  // -------------------------------------------------------------------------
  const fixtureZip = process.env.MEMORY_TEST_LEGACY_SNAPSHOT;

  if (fixtureZip) {
    console.log("Part A: Testing restore of an explicitly supplied legacy snapshot ZIP...");
    const checksum = process.env.MEMORY_TEST_LEGACY_SNAPSHOT_SHA256;
    const expectedHash = process.env.MEMORY_TEST_LEGACY_SNAPSHOT_STATE_HASH;
    assert.match(checksum ?? "", /^[a-f0-9]{64}$/i);
    assert.match(expectedHash ?? "", /^[a-f0-9]{64}$/i);
    const zipBytes = fs.readFileSync(fixtureZip);
    const payload = await unpackPayload(zipBytes, checksum, expectedHash);

    updateConfig({
      embeddingModel: payload.settings.embeddingModel,
      vectorDimension: payload.settings.vectorDimension,
    });
    const cfg = getConfig();

    const t0 = Date.now();
    await replaceLocal(payload, db, sandboxMemory, BLOBS_DIR, "real-backup-verify", null, cfg);
    const elapsedSec = ((Date.now() - t0) / 1000).toFixed(2);
    console.log(`  Restored ${payload.tables.documents.length} docs / ${payload.tables.micro_chunks.length} chunks in ${elapsedSec}s`);

    const mdFiles = fs.readdirSync(sandboxMemory).filter((f) => f.endsWith(".md"));
    assert.equal(mdFiles.length, payload.notebooks.length, "Restored .md notebooks count must match the source");

    const docCount = Number((await db.get("SELECT COUNT(*) AS n FROM documents")).n);
    const idCount = Number((await db.get("SELECT COUNT(*) AS n FROM project_identities")).n);
    const linkCount = Number((await db.get("SELECT COUNT(*) AS n FROM knowledge_links")).n);
    const chunkCount = Number((await db.get("SELECT COUNT(*) AS n FROM micro_chunks")).n);
    const embCount = Number((await db.get("SELECT COUNT(*) AS n FROM micro_chunks WHERE embedding IS NOT NULL")).n);

    assert.equal(docCount, payload.tables.documents.length);
    assert.equal(idCount, payload.tables.project_identities.length);
    assert.equal(linkCount, payload.tables.knowledge_links.length);
    assert.equal(chunkCount, payload.tables.micro_chunks.length);

    const expectedEmbeddings = payload.tables.micro_chunks.filter((c) => Boolean(c.vector)).length;
    assert.equal(embCount, expectedEmbeddings, "Every non-empty chunk vector must populate pgvector embedding column");
    assert.ok(embCount > 0, "Expected non-zero pgvector embeddings in restored backup");

    const captured = await captureLocal(db, sandboxMemory, BLOBS_DIR, cfg);
    assert.equal(stateHash(captured), expectedHash, "Round-trip PG stateHash must equal the source state_hash");

    // Pick a real chunk + scope and verify live lexical search on the restored PG cluster
    const sampleChunk = await db.get(
      `SELECT m.content, ds.scope_key
       FROM micro_chunks m
       JOIN document_scopes ds ON ds.doc_id = m.doc_id
       WHERE length(m.content) > 40
       LIMIT 1`
    );
    assert.ok(sampleChunk, "Expected at least one chunk with scope");
    const tokens = sampleChunk.content.match(/[A-Za-zА-Яа-яЁё0-9]{5,}/g) || [];
    if (tokens.length > 0) {
      const hits = await hybridQuery({
        query: tokens.slice(0, 3).join(" "),
        limit: 5,
        customDb: db,
        fusionAlgorithm: "lexical_only",
        scopeKeys: [sampleChunk.scope_key],
      });
      assert.ok(hits.length > 0, "Lexical hybridQuery on restored real PG data should find matching chunk");
    }
    console.log("Part A PASSED: Legacy ZIP snapshot restored with exact counts and matching canonical hash.");
  } else {
    console.log("[SKIP] Optional real snapshot fixture not supplied. Synthetic migrations still run.");
  }

  // -------------------------------------------------------------------------
  // Part B: One-time SQLite -> PostgreSQL migrator (sqlite_migrator.js)
  // -------------------------------------------------------------------------
  console.log("Part B: Testing one-time SQLite -> PostgreSQL migrator...");
  const migMemoryDir = path.join(sandbox, "mig-memory");
  const migStorageDir = path.join(migMemoryDir, "storage");
  const migBlobDir = path.join(migStorageDir, "blobs");
  const migSqlitePath = path.join(migStorageDir, "memory.sqlite");
  fs.mkdirSync(migBlobDir, { recursive: true });

  const factId = "f_aabbccdd11223344aabbccdd11223344";
  fs.writeFileSync(
    path.join(migMemoryDir, "global.md"),
    `# Global Memory\n\n- [2026-12-01 10:00] **Postgres Rule** — Legacy project migrating to Postgres <!-- id:${factId} kind:fact -->\n`,
    "utf8"
  );

  const doc1Text = "# Legacy Design Doc\n\nQuantumFluxRouter handles distributed routing across nodes.\n";
  const doc2Text = "# Recovered Blob Doc\n\nResilient recovery from legacy rag_blobs table.\n";
  const blob1 = await saveBlob(doc1Text, migBlobDir);
  const blob2Hash = sha256(doc2Text);
  const blob2GzipBase64 = gzipSync(Buffer.from(doc2Text, "utf8")).toString("base64");
  const now = Date.now();
  const vec384 = f32Buffer(unitVec384(11));

  const legacySqlite = new DatabaseSync(migSqlitePath);
  try {
    legacySqlite.exec(`
      CREATE TABLE project_identities (key TEXT PRIMARY KEY, name TEXT NOT NULL, primary_remote TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE project_aliases (alias TEXT PRIMARY KEY, identity_key TEXT NOT NULL, kind TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE documents (id TEXT PRIMARY KEY, path TEXT UNIQUE NOT NULL, blob_hash TEXT NOT NULL, title TEXT, checksum TEXT NOT NULL, toc_json TEXT, metadata_json TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, revision INTEGER NOT NULL DEFAULT 1, content_revision INTEGER NOT NULL DEFAULT 1, index_revision INTEGER NOT NULL DEFAULT 1);
      CREATE TABLE sections (id TEXT PRIMARY KEY, doc_id TEXT NOT NULL, heading TEXT, breadcrumbs TEXT, content TEXT NOT NULL, token_count INTEGER NOT NULL);
      CREATE TABLE medium_chunks (id TEXT PRIMARY KEY, section_id TEXT NOT NULL, doc_id TEXT NOT NULL, content TEXT NOT NULL, block_type TEXT NOT NULL, token_count INTEGER NOT NULL, created_at INTEGER);
      CREATE TABLE micro_chunks (id TEXT PRIMARY KEY, section_id TEXT NOT NULL, doc_id TEXT NOT NULL, content TEXT NOT NULL, vector BLOB, token_count INTEGER NOT NULL, medium_id TEXT, retrieval_policy TEXT DEFAULT 'micro_chunk', policy_source_id TEXT);
      CREATE TABLE document_scopes (doc_id TEXT NOT NULL, scope_key TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (doc_id, scope_key));
      CREATE TABLE knowledge_links (id TEXT PRIMARY KEY, fact_key TEXT NOT NULL, fact_text TEXT NOT NULL, doc_id TEXT NOT NULL, section_id TEXT, start_line INTEGER, end_line INTEGER, relation_type TEXT DEFAULT 'LINKS_TO', metadata_json TEXT, created_at INTEGER NOT NULL, fact_id TEXT, revision INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL DEFAULT 'valid', source_revision INTEGER);
      CREATE TABLE graph_edges (source_id TEXT NOT NULL, target_id TEXT NOT NULL, relation_type TEXT NOT NULL, metadata_json TEXT, created_at INTEGER, PRIMARY KEY (source_id, target_id, relation_type));
      CREATE TABLE rag_document_tombstones (doc_id TEXT PRIMARY KEY, path TEXT, deleted_at INTEGER NOT NULL);
      CREATE TABLE knowledge_scope_revisions (scope_key TEXT PRIMARY KEY, generation INTEGER NOT NULL);
      CREATE TABLE knowledge_operations (id TEXT PRIMARY KEY, journal_hash TEXT NOT NULL, committed_at INTEGER NOT NULL);
      CREATE TABLE rag_blobs (hash TEXT PRIMARY KEY, gzip_base64 TEXT NOT NULL);
    `);

    legacySqlite
      .prepare("INSERT INTO project_identities VALUES (?, ?, ?, ?, ?)")
      .run("git:legacy-repo", "legacy-repo", "https://example.com/legacy.git", now, now);
    legacySqlite
      .prepare("INSERT INTO project_aliases VALUES (?, ?, ?, ?)")
      .run("/tmp/legacy-repo", "git:legacy-repo", "worktree", now);

    const cfg = getConfig();
    const meta1 = JSON.stringify({
      source_type: "text",
      embedding_provenance: { model: cfg.embeddingModel, dimension: 384 },
    });
    const meta2 = JSON.stringify({ source_type: "text" });

    legacySqlite
      .prepare("INSERT INTO documents VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, 1)")
      .run("doc_sql_1", "virtual://legacy/doc1.md", blob1.hash, "Legacy Design Doc", blob1.hash, "[]", meta1, now, now);
    legacySqlite
      .prepare("INSERT INTO documents VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, 1)")
      .run("doc_sql_2", "virtual://legacy/doc2.md", blob2Hash, "Recovered Blob Doc", blob2Hash, "[]", meta2, now + 1, now + 1);

    legacySqlite
      .prepare("INSERT INTO sections VALUES (?, ?, ?, ?, ?, ?)")
      .run("sec_sql_1", "doc_sql_1", "Legacy Design Doc", "Legacy Design Doc", doc1Text, 12);
    legacySqlite
      .prepare("INSERT INTO sections VALUES (?, ?, ?, ?, ?, ?)")
      .run("sec_sql_2", "doc_sql_2", "Recovered Blob Doc", "Recovered Blob Doc", doc2Text, 12);

    legacySqlite
      .prepare("INSERT INTO medium_chunks VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run("med_sql_1", "sec_sql_1", "doc_sql_1", doc1Text, "prose", 12, now);
    legacySqlite
      .prepare("INSERT INTO micro_chunks VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run("micro_sql_1", "sec_sql_1", "doc_sql_1", "QuantumFluxRouter handles distributed routing across nodes.", vec384, 8, "med_sql_1", "micro_chunk", null);
    legacySqlite
      .prepare("INSERT INTO micro_chunks VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run("micro_sql_2", "sec_sql_2", "doc_sql_2", "Resilient recovery from legacy rag_blobs table.", Buffer.alloc(0), 7, null, "micro_chunk", null);

    legacySqlite.prepare("INSERT INTO document_scopes VALUES (?, ?, ?)").run("doc_sql_1", "global", now);
    legacySqlite.prepare("INSERT INTO document_scopes VALUES (?, ?, ?)").run("doc_sql_2", "global", now);

    legacySqlite
      .prepare("INSERT INTO knowledge_links VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run("link_sql_1", "global", "Legacy project migrating to Postgres", "doc_sql_1", "sec_sql_1", 3, 3, "SUPPORTS", null, now, factId, 1, "valid", 1);

    legacySqlite
      .prepare("INSERT INTO graph_edges VALUES (?, ?, ?, ?, ?)")
      .run(
        `fact:global:id:${factId}`,
        "doc_sql_1:L3-3",
        "SUPPORTS",
        JSON.stringify({ knowledgeProjection: true, linkIds: ["link_sql_1"] }),
        now
      );

    legacySqlite.prepare("INSERT INTO knowledge_scope_revisions VALUES (?, ?)").run("global", 2);
    legacySqlite.prepare("INSERT INTO rag_blobs VALUES (?, ?)").run(blob2Hash, blob2GzipBase64);
  } finally {
    legacySqlite.close();
  }

  const originalSqliteSha256 = sha256(fs.readFileSync(migSqlitePath));
  const targetDb = await getDatabase("sqlite-migration-target");
  const inspectResult = await inspectLegacySqlite(migSqlitePath, {
    memoryDir: migMemoryDir,
    blobDir: migBlobDir,
    config: getConfig(),
  });
  assert.equal(inspectResult.formatVersion, 2);
  assert.equal(inspectResult.recoveredBlobsFromSqlite, 1);

  const previewRes = await migrateSqliteToPostgres({
    sourcePath: migSqlitePath,
    memoryDir: migMemoryDir,
    blobDir: migBlobDir,
    db: targetDb,
    apply: false,
  });
  assert.equal(previewRes.status, "preview");
  assert.equal(previewRes.targetHasData, false);
  assert.equal(Number((await targetDb.get("SELECT COUNT(*) AS n FROM documents")).n), 0);

  const applyRes = await migrateSqliteToPostgres({
    sourcePath: migSqlitePath,
    memoryDir: migMemoryDir,
    blobDir: migBlobDir,
    db: targetDb,
    apply: true,
  });
  assert.equal(applyRes.status, "migrated");
  assert.equal(applyRes.verified, true);
  assert.equal(applyRes.recoveredBlobsFromSqlite, 1);
  assert.ok(applyRes.backupPath && fs.existsSync(applyRes.backupPath), "Backup copy of memory.sqlite must be created");
  assert.equal(sha256(fs.readFileSync(migSqlitePath)), originalSqliteSha256, "Original memory.sqlite must remain untouched");
  assert.equal(fs.existsSync(`${applyRes.backupPath}-wal`), false, "VACUUM INTO backup must be standalone without -wal");
  const backupInspected = await inspectLegacySqlite(applyRes.backupPath, {
    memoryDir: migMemoryDir,
    blobDir: migBlobDir,
    config: getConfig(),
  });
  assert.equal(backupInspected.stateHash, inspectResult.stateHash, "VACUUM INTO backup stateHash must match original SQLite stateHash");

  assert.equal(Number((await targetDb.get("SELECT COUNT(*) AS n FROM documents")).n), 2);
  assert.equal(Number((await targetDb.get("SELECT COUNT(*) AS n FROM knowledge_links")).n), 1);
  assert.equal(Number((await targetDb.get("SELECT COUNT(*) AS n FROM project_identities")).n), 1);
  const migEmbRow = await targetDb.get("SELECT embedding::text AS emb FROM micro_chunks WHERE id = $1", ["micro_sql_1"]);
  assert.ok(migEmbRow?.emb && migEmbRow.emb.startsWith("["), "Migrated 384d vector must populate pgvector embedding");

  const migHits = await hybridQuery({
    query: "QuantumFluxRouter",
    limit: 5,
    customDb: targetDb,
    _precomputedVector: unitVec384(11),
    scopeKeys: ["global"],
  });
  assert.ok(migHits.some((h) => h.doc_id === "doc_sql_1"), "hybridQuery (FTS + vector) must hit migrated SQLite document");

  await assert.rejects(
    migrateSqliteToPostgres({
      sourcePath: migSqlitePath,
      memoryDir: migMemoryDir,
      blobDir: migBlobDir,
      db: targetDb,
      apply: true,
      force: false,
    }),
    /--force/i
  );

  const forcedRes = await migrateSqliteToPostgres({
    sourcePath: migSqlitePath,
    memoryDir: migMemoryDir,
    blobDir: migBlobDir,
    db: targetDb,
    apply: true,
    force: true,
  });
  assert.equal(forcedRes.status, "migrated");
  assert.equal(forcedRes.verified, true);
  assert.equal(forcedRes.targetStateHash, forcedRes.stateHash);

  // -------------------------------------------------------------------------
  // Part C: Uncheckpointed WAL SQLite backup parity & tombstone-only --force guard (H2)
  // -------------------------------------------------------------------------
  console.log("Part C: Testing WAL SQLite VACUUM INTO backup parity and tombstone --force guard...");
  const walDir = path.join(sandbox, "sqlite-wal-mig");
  const walMemDir = path.join(walDir, "memory");
  const walBlobDir = path.join(walMemDir, "storage", "blobs");
  const walSqlitePath = path.join(walDir, "wal_legacy.sqlite");
  fs.mkdirSync(walBlobDir, { recursive: true });
  fs.writeFileSync(path.join(walMemDir, "global.md"), "# Global Memory\n\n- [2026-12-01 10:00] **WAL Rule** — Uncheckpointed frame test <!-- id:f_11112222333344441111222233334444 kind:fact -->\n", "utf8");
  const walDocText = "# WAL Stream Doc\n\nUncheckpointed WAL frames must appear in backup copy.\n";
  const walBlob = await saveBlob(walDocText, walBlobDir);

  const walWriter = new DatabaseSync(walSqlitePath);
  let walHolder = null;
  try {
    walWriter.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;");
    walWriter.exec(`
      CREATE TABLE project_identities (key TEXT PRIMARY KEY, name TEXT NOT NULL, primary_remote TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE project_aliases (alias TEXT PRIMARY KEY, identity_key TEXT NOT NULL, kind TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE documents (id TEXT PRIMARY KEY, path TEXT UNIQUE NOT NULL, blob_hash TEXT NOT NULL, title TEXT, checksum TEXT NOT NULL, toc_json TEXT, metadata_json TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, revision INTEGER NOT NULL DEFAULT 1, content_revision INTEGER NOT NULL DEFAULT 1, index_revision INTEGER NOT NULL DEFAULT 1);
      CREATE TABLE sections (id TEXT PRIMARY KEY, doc_id TEXT NOT NULL, heading TEXT, breadcrumbs TEXT, content TEXT NOT NULL, token_count INTEGER NOT NULL);
      CREATE TABLE medium_chunks (id TEXT PRIMARY KEY, section_id TEXT NOT NULL, doc_id TEXT NOT NULL, content TEXT NOT NULL, block_type TEXT NOT NULL, token_count INTEGER NOT NULL, created_at INTEGER);
      CREATE TABLE micro_chunks (id TEXT PRIMARY KEY, section_id TEXT NOT NULL, doc_id TEXT NOT NULL, content TEXT NOT NULL, vector BLOB, token_count INTEGER NOT NULL, medium_id TEXT, retrieval_policy TEXT DEFAULT 'micro_chunk', policy_source_id TEXT);
      CREATE TABLE document_scopes (doc_id TEXT NOT NULL, scope_key TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (doc_id, scope_key));
      CREATE TABLE knowledge_links (id TEXT PRIMARY KEY, fact_key TEXT NOT NULL, fact_text TEXT NOT NULL, doc_id TEXT NOT NULL, section_id TEXT, start_line INTEGER, end_line INTEGER, relation_type TEXT DEFAULT 'LINKS_TO', metadata_json TEXT, created_at INTEGER NOT NULL, fact_id TEXT, revision INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL DEFAULT 'valid', source_revision INTEGER);
      CREATE TABLE graph_edges (source_id TEXT NOT NULL, target_id TEXT NOT NULL, relation_type TEXT NOT NULL, metadata_json TEXT, created_at INTEGER, PRIMARY KEY (source_id, target_id, relation_type));
      CREATE TABLE rag_document_tombstones (doc_id TEXT PRIMARY KEY, path TEXT, deleted_at INTEGER NOT NULL);
      CREATE TABLE knowledge_scope_revisions (scope_key TEXT PRIMARY KEY, generation INTEGER NOT NULL);
      CREATE TABLE knowledge_operations (id TEXT PRIMARY KEY, journal_hash TEXT NOT NULL, committed_at INTEGER NOT NULL);
    `);
    walHolder = new DatabaseSync(walSqlitePath, { readOnly: true });
    walHolder.prepare("SELECT COUNT(*) AS n FROM documents").get();
    walWriter.prepare("INSERT INTO documents VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, 1)")
      .run("doc_wal_1", "virtual://wal/doc.md", walBlob.hash, "WAL Stream Doc", walBlob.hash, "[]", "{}", now, now);
    walWriter.prepare("INSERT INTO sections VALUES (?, ?, ?, ?, ?, ?)")
      .run("sec_wal_1", "doc_wal_1", "WAL", "WAL", walDocText, 10);
    walWriter.prepare("INSERT INTO micro_chunks VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run("micro_wal_1", "sec_wal_1", "doc_wal_1", walDocText, Buffer.alloc(0), 10, null, "micro_chunk", null);
    walWriter.prepare("INSERT INTO document_scopes VALUES (?, ?, ?)")
      .run("doc_wal_1", "global", now);
    assert.ok(fs.existsSync(`${walSqlitePath}-wal`) && fs.statSync(`${walSqlitePath}-wal`).size > 0, "Expected live -wal frames before migration");
  } finally {
    walWriter.close();
  }

  const walTargetDb = await getDatabase("sqlite-wal-target");
  let walApplyRes;
  try {
    walApplyRes = await migrateSqliteToPostgres({
      sourcePath: walSqlitePath,
      memoryDir: walMemDir,
      blobDir: walBlobDir,
      db: walTargetDb,
      apply: true,
    });
  } finally {
    walHolder?.close();
  }
  assert.equal(walApplyRes.status, "migrated");
  assert.equal(walApplyRes.verified, true);
  assert.equal(walApplyRes.targetStateHash, walApplyRes.stateHash);
  assert.ok(fs.existsSync(walApplyRes.backupPath));
  assert.equal(fs.existsSync(`${walApplyRes.backupPath}-wal`), false, "VACUUM INTO backup must be standalone without -wal");
  const backupInspector = new DatabaseSync(walApplyRes.backupPath, { readOnly: true });
  try {
    const walRow = backupInspector.prepare("SELECT id FROM documents WHERE id = ?").get("doc_wal_1");
    assert.equal(walRow?.id, "doc_wal_1", "Standalone backup must contain previously uncheckpointed WAL row");
  } finally {
    backupInspector.close();
  }

  const tombTargetDb = await getDatabase("sqlite-tombstone-target");
  await tombTargetDb.run("INSERT INTO rag_document_tombstones (doc_id, path, deleted_at) VALUES ($1, $2, $3)", [
    "doc_tomb_only",
    "virtual://tomb/only.md",
    now,
  ]);
  await assert.rejects(
    migrateSqliteToPostgres({
      sourcePath: walSqlitePath,
      memoryDir: walMemDir,
      blobDir: walBlobDir,
      db: tombTargetDb,
      apply: true,
      force: false,
    }),
    /--force/i
  );

  // -------------------------------------------------------------------------
  // Part D: Committed SQLite .knowledge-journal.json preserved on preview & applied on apply (H2/H3)
  // -------------------------------------------------------------------------
  console.log("Part D: Testing committed SQLite .knowledge-journal.json preview preservation & apply...");
  const jDir = path.join(sandbox, "sqlite-journal-mig");
  const jMemDir = path.join(jDir, "memory");
  const jBlobDir = path.join(jMemDir, "storage", "blobs");
  const jSqlitePath = path.join(jDir, "journal_legacy.sqlite");
  fs.mkdirSync(jBlobDir, { recursive: true });
  const oldNb = "# Global Memory\n\n- [2026-12-01 10:00] Old fact <!-- id:f_99990000111122229999000011112222 kind:fact -->\n";
  const newNb = "# Global Memory\n\n- [2026-12-01 10:00] Committed journal fact <!-- id:f_99990000111122229999000011112222 kind:fact -->\n";
  fs.writeFileSync(path.join(jMemDir, "global.md"), oldNb, "utf8");
  const jJournalObj = {
    version: 1,
    id: "op_sqlite_journal_1",
    pruneLedger: true,
    files: [{ file: "global.md", content: newNb, oldHash: sha256(oldNb), newHash: sha256(newNb) }],
  };
  const jJournalBytes = JSON.stringify(jJournalObj);
  fs.writeFileSync(path.join(jMemDir, ".knowledge-journal.json"), jJournalBytes, "utf8");

  const jDocText = "# Journal Doc\n\nCommitted journal doc body.\n";
  const jBlob = await saveBlob(jDocText, jBlobDir);
  const jSqlite = new DatabaseSync(jSqlitePath);
  try {
    jSqlite.exec(`
      CREATE TABLE project_identities (key TEXT PRIMARY KEY, name TEXT NOT NULL, primary_remote TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE project_aliases (alias TEXT PRIMARY KEY, identity_key TEXT NOT NULL, kind TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE documents (id TEXT PRIMARY KEY, path TEXT UNIQUE NOT NULL, blob_hash TEXT NOT NULL, title TEXT, checksum TEXT NOT NULL, toc_json TEXT, metadata_json TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, revision INTEGER NOT NULL DEFAULT 1, content_revision INTEGER NOT NULL DEFAULT 1, index_revision INTEGER NOT NULL DEFAULT 1);
      CREATE TABLE sections (id TEXT PRIMARY KEY, doc_id TEXT NOT NULL, heading TEXT, breadcrumbs TEXT, content TEXT NOT NULL, token_count INTEGER NOT NULL);
      CREATE TABLE medium_chunks (id TEXT PRIMARY KEY, section_id TEXT NOT NULL, doc_id TEXT NOT NULL, content TEXT NOT NULL, block_type TEXT NOT NULL, token_count INTEGER NOT NULL, created_at INTEGER);
      CREATE TABLE micro_chunks (id TEXT PRIMARY KEY, section_id TEXT NOT NULL, doc_id TEXT NOT NULL, content TEXT NOT NULL, vector BLOB, token_count INTEGER NOT NULL, medium_id TEXT, retrieval_policy TEXT DEFAULT 'micro_chunk', policy_source_id TEXT);
      CREATE TABLE document_scopes (doc_id TEXT NOT NULL, scope_key TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (doc_id, scope_key));
      CREATE TABLE knowledge_links (id TEXT PRIMARY KEY, fact_key TEXT NOT NULL, fact_text TEXT NOT NULL, doc_id TEXT NOT NULL, section_id TEXT, start_line INTEGER, end_line INTEGER, relation_type TEXT DEFAULT 'LINKS_TO', metadata_json TEXT, created_at INTEGER NOT NULL, fact_id TEXT, revision INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL DEFAULT 'valid', source_revision INTEGER);
      CREATE TABLE graph_edges (source_id TEXT NOT NULL, target_id TEXT NOT NULL, relation_type TEXT NOT NULL, metadata_json TEXT, created_at INTEGER, PRIMARY KEY (source_id, target_id, relation_type));
      CREATE TABLE rag_document_tombstones (doc_id TEXT PRIMARY KEY, path TEXT, deleted_at INTEGER NOT NULL);
      CREATE TABLE knowledge_scope_revisions (scope_key TEXT PRIMARY KEY, generation INTEGER NOT NULL);
      CREATE TABLE knowledge_operations (id TEXT PRIMARY KEY, journal_hash TEXT NOT NULL, committed_at INTEGER NOT NULL);
    `);
    jSqlite.prepare("INSERT INTO documents VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, 1)")
      .run("doc_j_1", "virtual://j/doc.md", jBlob.hash, "Journal Doc", jBlob.hash, "[]", "{}", now, now);
    jSqlite.prepare("INSERT INTO sections VALUES (?, ?, ?, ?, ?, ?)")
      .run("sec_j_1", "doc_j_1", "Journal Doc", "Journal Doc", jDocText, 6);
    jSqlite.prepare("INSERT INTO micro_chunks VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run("micro_j_1", "sec_j_1", "doc_j_1", jDocText, Buffer.alloc(0), 6, null, "micro_chunk", null);
    jSqlite.prepare("INSERT INTO document_scopes VALUES (?, ?, ?)")
      .run("doc_j_1", "global", now);
    jSqlite.prepare("INSERT INTO knowledge_operations VALUES (?, ?, ?)")
      .run("op_sqlite_journal_1", sha256(jJournalBytes), now);
  } finally {
    jSqlite.close();
  }

  const jTargetDb = await getDatabase("sqlite-journal-target");
  const jPreview = await migrateSqliteToPostgres({
    sourcePath: jSqlitePath,
    memoryDir: jMemDir,
    blobDir: jBlobDir,
    db: jTargetDb,
    apply: false,
  });
  assert.equal(jPreview.status, "preview");
  assert.equal(fs.existsSync(path.join(jMemDir, ".knowledge-journal.json")), true, "Preview must NOT delete SQLite .knowledge-journal.json");
  assert.equal(fs.readFileSync(path.join(jMemDir, "global.md"), "utf8"), oldNb, "Preview must NOT mutate Notebook markdown on disk");

  const jApply = await migrateSqliteToPostgres({
    sourcePath: jSqlitePath,
    memoryDir: jMemDir,
    blobDir: jBlobDir,
    db: jTargetDb,
    apply: true,
  });
  assert.equal(jApply.status, "migrated");
  assert.equal(jApply.verified, true);
  assert.equal(jApply.targetStateHash, jApply.stateHash);
  assert.equal(fs.existsSync(path.join(jMemDir, ".knowledge-journal.json")), false, "Apply must materialize and retire committed SQLite journal");
  assert.equal(fs.readFileSync(path.join(jMemDir, "global.md"), "utf8"), newNb, "Apply must materialize committed journal content into Notebook markdown");

  // -------------------------------------------------------------------------
  // Part E: CloudSnapshots.enable() captures legacy memory.sqlite when PG is empty (H2/H3)
  // -------------------------------------------------------------------------
  console.log("Part E: Testing CloudSnapshots.enable() legacy SQLite capture when PG is empty...");
  for (const t of [
    "graph_nodes",
    "knowledge_links",
    "graph_edges",
    "document_scopes",
    "micro_chunks",
    "medium_chunks",
    "sections",
    "documents",
    "rag_document_tombstones",
    "knowledge_scope_revisions",
    "knowledge_operations",
    "project_aliases",
    "project_identities",
    "sync_state",
  ]) {
    const existsRow = await db.get("SELECT to_regclass($1) IS NOT NULL AS exists", [t]);
    if (existsRow?.exists) await db.exec(`DELETE FROM ${t}`);
  }
  fs.mkdirSync(path.join(sandboxMemory, "storage"), { recursive: true });
  fs.copyFileSync(migSqlitePath, path.join(sandboxMemory, "storage", "memory.sqlite"));
  fs.copyFileSync(path.join(migMemoryDir, "global.md"), path.join(sandboxMemory, "global.md"));
  await saveBlob(doc1Text, BLOBS_DIR);
  updateConfig({ mode: "only-local", legacyCloudBackupRequired: false, legacyCloudRestoreRequired: false });

  const cs = new CloudSnapshots({ memoryDir: sandboxMemory, blobDir: BLOBS_DIR });
  const enRes = await cs.enable();
  assert.equal(enRes.status, "enabled");
  assert.ok(enRes.localBackupId);
  const loadedBackup = await cs.load(enRes.localBackupId, "local");
  assert.ok(
    loadedBackup.payload.tables.documents.some((d) => d.id === "doc_sql_1"),
    "CloudSnapshots.enable() must preserve legacy SQLite documents when PG is empty"
  );

  // H2 mixed PG + legacy SQLite: even standalone graph_edges must count as non-empty PG
  await db.run(
    "INSERT INTO graph_edges (source_id, target_id, relation_type, created_at) VALUES ($1, $2, $3, $4)",
    ["standalone_src", "standalone_dst", "RELATES_TO", now]
  );
  updateConfig({ mode: "only-local", legacyCloudBackupRequired: false, legacyCloudRestoreRequired: false });
  const enEdgeOnly = await cs.enable();
  assert.equal(enEdgeOnly.status, "enabled");
  assert.ok(enEdgeOnly.localBackupId && enEdgeOnly.legacySqliteBackupId, "Standalone PG graph_edges + SQLite must produce both pinned backups");
  assert.ok((await cs.load(enEdgeOnly.localBackupId, "local")).payload.tables.graph_edges.some((e) => e.source_id === "standalone_src"));
  assert.ok((await cs.load(enEdgeOnly.legacySqliteBackupId, "local")).payload.tables.documents.some((d) => d.id === "doc_sql_1"));
  await db.exec("DELETE FROM graph_edges");

  // H2 mixed PG + legacy SQLite with documents: both backups must be preserved as separate pinned archives
  const pgExistingBlob = await saveBlob("# PG Existing\n\nLive PG record.\n", BLOBS_DIR);
  await db.run(
    `INSERT INTO documents (id, path, blob_hash, title, checksum, toc_json, metadata_json, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    ["doc_pg_existing", "virtual://pg/existing.md", pgExistingBlob.hash, "PG Existing", pgExistingBlob.hash, "[]", "{}", now, now]
  );
  await db.run("INSERT INTO document_scopes (doc_id, scope_key, created_at) VALUES ($1, $2, $3)", ["doc_pg_existing", "global", now]);
  updateConfig({ mode: "only-local", legacyCloudBackupRequired: false, legacyCloudRestoreRequired: false });
  const enMixed = await cs.enable();
  assert.equal(enMixed.status, "enabled");
  assert.ok(enMixed.localBackupId && enMixed.legacySqliteBackupId, "Mixed enable must produce separate localBackupId and legacySqliteBackupId");
  assert.ok((await cs.load(enMixed.localBackupId, "local")).payload.tables.documents.some((d) => d.id === "doc_pg_existing"));
  assert.ok((await cs.load(enMixed.legacySqliteBackupId, "local")).payload.tables.documents.some((d) => d.id === "doc_sql_1"));
  fs.rmSync(path.join(sandboxMemory, "storage", "memory.sqlite"), { force: true });

  // Part F: PG-origin .knowledge-journal.json preserved & blocks SQLite migrate; sync_state-only --force guard; pre-K2 v1 + >MAX_SAFE_INTEGER INT8 -> K2 PG
  console.log("Part F: Testing PG-origin journal protection, sync_state --force guard & pre-K2 v1 + large INT8 -> K2 PG...");
  const pgJDir = path.join(sandbox, "pg-journal-guard");
  const pgJMemDir = path.join(pgJDir, "memory");
  fs.mkdirSync(pgJMemDir, { recursive: true });
  const pgJournalPath = path.join(pgJMemDir, ".knowledge-journal.json");
  fs.writeFileSync(
    pgJournalPath,
    JSON.stringify({ version: 1, id: "op_from_pg", engine: "postgres", files: [] }),
    "utf8"
  );
  await assert.rejects(
    migrateSqliteToPostgres({ sourcePath: migSqlitePath, memoryDir: pgJMemDir, blobDir: migBlobDir, db: await getDatabase("pgj-target"), apply: true }),
    /engine 'postgres'|RECOVERY_REQUIRED/i
  );
  assert.equal(fs.existsSync(pgJournalPath), true, "SQLite migration must NEVER unlink a PG-owned .knowledge-journal.json");

  const syncOnlyTarget = await getDatabase("sqlite-syncstate-target");
  await syncOnlyTarget.run("INSERT INTO sync_state (key, value, updated_at) VALUES ($1, $2, $3)", ["existing_sync_marker", "v", now]);
  await assert.rejects(
    migrateSqliteToPostgres({ sourcePath: migSqlitePath, memoryDir: migMemoryDir, blobDir: migBlobDir, db: syncOnlyTarget, apply: true, force: false }),
    /--force/i
  );

  // H3: Concurrent non-cooperating writer (without advisory lock) committing during SQLite migration must block empty-target overwrite
  const concTarget = await getDatabase("sqlite-conc-writer-target");
  const concBlob = await saveBlob("# Concurrent Writer Doc\n\nCommitted concurrently.\n", migBlobDir);
  let resolveInserted, rejectInserted;
  const inserted = new Promise((res, rej) => {
    resolveInserted = res;
    rejectInserted = rej;
  });
  const concTxPromise = (async () => {
    const c = await concTarget.pool.connect();
    try {
      await c.query("BEGIN");
      if (concTarget.schema && concTarget.schema !== "public") {
        await c.query(`SET LOCAL search_path TO "${concTarget.schema}", public`);
      }
      await c.query(
        "INSERT INTO documents (id, path, blob_hash, title, checksum, toc_json, metadata_json, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)",
        ["doc_concurrent_non_advisory", "virtual://conc/doc.md", concBlob.hash, "Conc Doc", concBlob.hash, "[]", "{}", now, now]
      );
      resolveInserted();
      await new Promise((r) => setTimeout(r, 150));
      await c.query("COMMIT");
    } catch (err) {
      rejectInserted(err);
      throw err;
    } finally {
      c.release();
    }
  })();
  await inserted;
  await assert.rejects(
    migrateSqliteToPostgres({ sourcePath: migSqlitePath, memoryDir: migMemoryDir, blobDir: migBlobDir, db: concTarget, apply: true, force: false }),
    /--force/i
  );
  await concTxPromise;
  const concRow = await concTarget.get("SELECT id FROM documents WHERE id = $1", ["doc_concurrent_non_advisory"]);
  assert.equal(concRow?.id, "doc_concurrent_non_advisory", "Non-cooperating concurrent writer row must never be overwritten without --force");

  const v1Dir = path.join(sandbox, "v1-int8-mig");
  const v1MemDir = path.join(v1Dir, "memory");
  const v1BlobDir = path.join(v1MemDir, "storage", "blobs");
  const v1SqlitePath = path.join(v1Dir, "legacy_v1.sqlite");
  fs.mkdirSync(v1BlobDir, { recursive: true });
  fs.writeFileSync(path.join(v1MemDir, "global.md"), "# Global\n", "utf8");
  const v1DocText = "# Pre-K2 Large Int8\n\nMigrating pre-K2 SQLite into K2 PG cleanly.\n";
  const v1Blob = await saveBlob(v1DocText, v1BlobDir);
  const v1Sqlite = new DatabaseSync(v1SqlitePath);
  const bigSqliteTs = 9007199254740993n;
  try {
    v1Sqlite.exec(`
      CREATE TABLE project_identities (key TEXT PRIMARY KEY, name TEXT NOT NULL, primary_remote TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE project_aliases (alias TEXT PRIMARY KEY, identity_key TEXT NOT NULL, kind TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE documents (id TEXT PRIMARY KEY, path TEXT UNIQUE NOT NULL, blob_hash TEXT NOT NULL, title TEXT, checksum TEXT NOT NULL, toc_json TEXT, metadata_json TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE sections (id TEXT PRIMARY KEY, doc_id TEXT NOT NULL, heading TEXT, breadcrumbs TEXT, content TEXT NOT NULL, token_count INTEGER NOT NULL);
      CREATE TABLE medium_chunks (id TEXT PRIMARY KEY, section_id TEXT NOT NULL, doc_id TEXT NOT NULL, content TEXT NOT NULL, block_type TEXT NOT NULL, token_count INTEGER NOT NULL, created_at INTEGER);
      CREATE TABLE micro_chunks (id TEXT PRIMARY KEY, section_id TEXT NOT NULL, doc_id TEXT NOT NULL, content TEXT NOT NULL, vector BLOB, token_count INTEGER NOT NULL, medium_id TEXT, retrieval_policy TEXT DEFAULT 'micro_chunk', policy_source_id TEXT);
      CREATE TABLE document_scopes (doc_id TEXT NOT NULL, scope_key TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (doc_id, scope_key));
      CREATE TABLE knowledge_links (id TEXT PRIMARY KEY, fact_key TEXT NOT NULL, fact_text TEXT NOT NULL, doc_id TEXT NOT NULL, section_id TEXT, start_line INTEGER, end_line INTEGER, relation_type TEXT DEFAULT 'LINKS_TO', metadata_json TEXT, created_at INTEGER NOT NULL);
      CREATE TABLE graph_edges (source_id TEXT NOT NULL, target_id TEXT NOT NULL, relation_type TEXT NOT NULL, metadata_json TEXT, created_at INTEGER, PRIMARY KEY (source_id, target_id, relation_type));
      CREATE TABLE rag_document_tombstones (doc_id TEXT PRIMARY KEY, path TEXT, deleted_at INTEGER NOT NULL);
    `);
    v1Sqlite.prepare("INSERT INTO documents VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run("doc_v1_int8", "virtual://v1/int8.md", v1Blob.hash, "V1 Large Int8", v1Blob.hash, "[]", "{}", bigSqliteTs, bigSqliteTs);
    v1Sqlite.prepare("INSERT INTO sections VALUES (?, ?, ?, ?, ?, ?)")
      .run("sec_v1_1", "doc_v1_int8", "H", "H", v1DocText, 8);
    v1Sqlite.prepare("INSERT INTO micro_chunks VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run("micro_v1_1", "sec_v1_1", "doc_v1_int8", v1DocText, Buffer.alloc(0), 8, null, "micro_chunk", null);
    v1Sqlite.prepare("INSERT INTO document_scopes VALUES (?, ?, ?)")
      .run("doc_v1_int8", "global", bigSqliteTs);
  } finally {
    v1Sqlite.close();
  }
  const k2TargetForV1 = await getDatabase("sqlite-k2-target-for-v1");
  const { createPgKnowledgeSchema } = await import("../../mcp-server/db/pg_migrations.js");
  await createPgKnowledgeSchema(k2TargetForV1);
  const v1MigRes = await migrateSqliteToPostgres({
    sourcePath: v1SqlitePath,
    memoryDir: v1MemDir,
    blobDir: v1BlobDir,
    db: k2TargetForV1,
    apply: true,
    force: true,
  });
  assert.equal(v1MigRes.status, "migrated");
  assert.equal(v1MigRes.formatVersion, 1);
  assert.equal(v1MigRes.verified, true);
  assert.equal(v1MigRes.targetStateHash, v1MigRes.stateHash);
  const pgV1Doc = await k2TargetForV1.get("SELECT updated_at FROM documents WHERE id = $1", ["doc_v1_int8"]);
  assert.equal(String(pgV1Doc?.updated_at), "9007199254740993", "SQLite readBigInts must preserve > MAX_SAFE_INTEGER INT8");
  const pgV1Gen = await k2TargetForV1.get("SELECT generation FROM knowledge_scope_revisions WHERE scope_key = $1", ["global"]);
  assert.equal(Number(pgV1Gen?.generation), 1, "N3: V1 -> K2 SQLite migration must initialize knowledge_scope_revisions");

  console.log("ALL pg_migration_and_real_snapshot CHECKS PASSED!");
} finally {
  await closeDatabase().catch(() => {});
  if (startedOwnRuntime) {
    await stopPgRuntime({ memoryDir: sandboxMemory }).catch(() => {});
  }
  fs.rmSync(sandbox, { recursive: true, force: true });
  if (!hostPgdataExistedBefore) {
    assert.equal(fs.existsSync(hostPgdataPath), false, "Host MEMORY_DIR must NEVER receive a leaked pgdata directory");
  }
}

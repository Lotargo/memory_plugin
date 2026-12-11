import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { gzipSync, gunzipSync } from "node:zlib";

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "memory-pg-services-snap-"));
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

function hostDefaultMemoryPgdata() {
  if (process.platform === "win32") {
    const appData = process.env.LOCALAPPDATA || process.env.APPDATA || path.join(os.homedir(), "AppData", "Local");
    return path.join(appData, "opencode", "memory", "pgdata");
  }
  const configHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(configHome, "opencode", "memory", "pgdata");
}

const hostPgdataPath = hostDefaultMemoryPgdata();
const hostPgdataExistedBefore = fs.existsSync(hostPgdataPath);
const defaultBinDir = resolveHostDefaultPgBinDir();
const externalTestUrl = process.env.MEMORY_PG_TEST_URL?.trim() || "";

process.env.MEMORY_DIR = sandboxMemory;
process.env.MEMORY_PG_BIN_DIR = defaultBinDir;
process.env.MEMORY_DISABLE_PERSONA_SYNC = "1";
process.env.MEMORY_DISABLE_BACKGROUND_SYNC = "1";
process.env.MEMORY_DISABLE_WEB_AUTOSTART = "1";
process.env.OPENCODE_CONFIG_DIR = path.join(sandbox, "opencode-cfg");
delete process.env.MEMORY_POSTGRES_URL;

const { ensurePgRunning, stopPgRuntime } = await import("../../mcp-server/db/pg_runtime.js");
const { getDatabase, closeDatabase, BLOBS_DIR } = await import("../../mcp-server/db/database.js");
assert.ok(BLOBS_DIR.startsWith(sandboxMemory), "test MUST be isolated inside sandboxMemory");

const { updateConfig, getConfig } = await import("../../mcp-server/config/config_manager.js");
const { saveBlob, readBlob, getBlobPath } = await import("../../mcp-server/storage/blob_store.js");
const { bufferToVectorLiteral } = await import("../../mcp-server/db/pg_vectors.js");
const { prepareIngestion } = await import("../../mcp-server/ingest/staged.js");
const { ingestDocument } = await import("../../mcp-server/ingest/pipeline.js");
const { exportDocumentData, exportDocumentToJsonString } = await import("../../mcp-server/ingest/exporter.js");
const { hybridQuery } = await import("../../mcp-server/retrieval/retriever.js");
const { mutateNotebook, readNotebook } = await import("../../mcp-server/services/notebook_service.js");
const { migrateKnowledge, manageKnowledgeLinks } = await import("../../mcp-server/services/knowledge_links_service.js");
const { inspectKnowledge } = await import("../../mcp-server/services/knowledge_service.js");
const { searchKnowledge } = await import("../../mcp-server/services/knowledge_search_service.js");
const { readKnowledgeGraph } = await import("../../mcp-server/services/knowledge_graph_service.js");
const { manageKnowledgeContent } = await import("../../mcp-server/services/knowledge_content_service.js");
const { manageKnowledgeRemoval } = await import("../../mcp-server/services/knowledge_removal_service.js");
const { listKnowledgeDocuments } = await import("../../mcp-server/tools/core/knowledge_read_core.js");
const { ragMaintenanceRequest } = await import("../../mcp-server/services/rag_maintenance_service.js");
const { diagnosticsRequest } = await import("../../mcp-server/services/diagnostics_service.js");
const { deleteKnowledgeDocument, getKnowledgeStats, readKnowledgeDocument } = await import("../../mcp-server/tools/core/knowledge_read_core.js");
const { memoryInfo } = await import("../../mcp-server/tools/core/memory_core.js");
const { captureLocal, packPayload, unpackPayload, replaceLocal, validatePayload, isValidInt64Value, stateHash, sha256 } = await import("../../mcp-server/admin/full_snapshot.js");
const { exportSnapshot, importSnapshot, hardResetDatabase } = await import("../../mcp-server/admin/snapshot.js");
const { handlePgCommand } = await import("../../mcp-server/cli/pg_commands.js");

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
  const config = getConfig();

  // 1. Seed Notebook + RAG doc with real 384d vector + malformed JSON metadata row
  console.log("1. Testing knowledge_links_service + knowledge_service (PG 17 IS JSON OBJECT)...");
  const initialNb = await readNotebook({ key: "global" });
  const factCreate = await mutateNotebook({
    key: "global",
    action: "create",
    expectedVersion: initialNb.version,
    fields: { title: "Postgres Rule", body: "Use PostgreSQL 17 with pgvector", kind: "fact" },
  });
  assert.equal(factCreate.status, "saved");
  const nbAfter = await readNotebook({ key: "global" });
  const factRef = nbAfter.records[0].ref;

  const docContent = "# Vector Engine Spec\n\nPostgreSQL 17 stores pgvector HNSW embeddings and FTS indexes.\n\n## Details\n\nAdvisory locks guard concurrent writes cleanly.\n";
  const preparedDoc = await prepareIngestion(
    {
      docId: "doc_vec_spec",
      title: "Vector Engine Spec",
      path: "virtual://spec/vector-engine.md",
      type: "text",
      content: docContent,
      generateEmbeddings: true,
      metadataOverrides: { tags: ["postgres", "pgvector"] },
    },
    { embed: async (texts) => texts.map(() => unitVec384(7)) }
  );
  await ingestDocument({ customDb: db, projectScope: "global", prepared: preparedDoc });
  const firstMicroId = preparedDoc.hierarchy.microChunks[0].id;

  // Migrate K2 schema BEFORE creating a link
  const migResult = await migrateKnowledge();
  assert.ok(["migrated", "already-migrated"].includes(migResult.status));

  const linkPreview = await manageKnowledgeLinks({
    action: "preview",
    operation: "create",
    scopeKey: "global",
    fields: { factRef, docId: "doc_vec_spec", startLine: 3, endLine: 3, relationType: "SUPPORTS" },
  });
  const linkApply = await manageKnowledgeLinks({
    action: "apply",
    operation: "create",
    scopeKey: "global",
    fields: { factRef, docId: "doc_vec_spec", startLine: 3, endLine: 3, relationType: "SUPPORTS" },
    previewToken: linkPreview.previewToken,
  });
  assert.equal(linkApply.status, "saved");

  // Also test malformed metadata_json with IS JSON OBJECT filter (must never throw JSON syntax error)
  const badMetaContent = "# Broken Meta Doc\n\nFallback path test.\n";
  const badMetaHash = await saveBlob(badMetaContent, BLOBS_DIR);
  const now = Date.now();
  await db.run(
    `INSERT INTO documents (id, path, blob_hash, title, checksum, toc_json, metadata_json, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    ["doc_bad_meta", "virtual://bad-meta.md", badMetaHash, "Broken Meta", sha256(badMetaContent), "[]", "{not-valid-json", now, now]
  );
  await db.run(
    `INSERT INTO document_scopes (doc_id, scope_key, created_at) VALUES ($1, $2, $3)`,
    ["doc_bad_meta", "global", now]
  );

  const listSources = await inspectKnowledge({ action: "list", scopeKey: "global", sourceType: "source" });
  assert.equal(listSources.total, 2, "source filter must handle malformed metadata_json safely via IS JSON OBJECT");
  const listNotes = await inspectKnowledge({ action: "list", scopeKey: "global", sourceType: "note" });
  assert.equal(listNotes.total, 0);

  const readDoc = await inspectKnowledge({ action: "read", scopeKey: "global", docId: "doc_vec_spec" });
  assert.equal(readDoc.raw.state, "available");
  const hierarchy = await inspectKnowledge({ action: "hierarchy", scopeKey: "global", docId: "doc_vec_spec", level: "micro" });
  assert.ok(hierarchy.items.length >= 1);
  assert.equal(hierarchy.items[0].vector.present, true);
  assert.equal(hierarchy.items[0].vector.dimension, 384);
  const chunkView = await inspectKnowledge({ action: "chunk", scopeKey: "global", docId: "doc_vec_spec", level: "micro", chunkId: firstMicroId });
  assert.ok(chunkView.text.includes("pgvector"));
  const linksView = await inspectKnowledge({ action: "links", scopeKey: "global", docId: "doc_vec_spec" });
  assert.equal(linksView.items.length, 1);
  assert.equal(linksView.items[0].status, "valid");

  // 2. Test searchKnowledge, readKnowledgeGraph, knowledge_content_service, knowledge_removal_service
  console.log("2. Testing knowledge_search_service, knowledge_graph_service, content & removal services...");
  const searchRes = await searchKnowledge({
    scopeKey: "global",
    query: "pgvector HNSW embeddings",
    searchMode: "lexical",
    resultMode: "snippet",
  });
  assert.ok(searchRes.items.some((item) => item.docId === "doc_vec_spec"), "searchKnowledge should find doc_vec_spec");

  const graphRes = await readKnowledgeGraph({ scopeKey: "global" });
  assert.ok(graphRes.edges.length >= 1, "readKnowledgeGraph should expose link projection edge");

  const notePrep = await manageKnowledgeContent({
    action: "prepare",
    operation: "create-note",
    scopeKey: "global",
    fields: {
      title: "Temp Service Note",
      content: "# Temp Service Note\n\nTemporary note body.\n",
      kind: "note",
      indexMode: "lexical",
    },
  });
  assert.equal(notePrep.state, "ready");
  const noteApplied = await manageKnowledgeContent({
    action: "apply",
    scopeKey: "global",
    operationId: notePrep.operationId,
    previewToken: notePrep.preview.previewToken,
  });
  assert.equal(noteApplied.state, "saved");
  const noteDocId = noteApplied.result.docId;

  // Delete temporary malformed doc via manageKnowledgeRemoval
  const remPrev = await manageKnowledgeRemoval({
    action: "preview",
    operation: "delete",
    scopeKey: "global",
    docId: "doc_bad_meta",
  });
  const remApply = await manageKnowledgeRemoval({
    action: "apply",
    operation: "delete",
    scopeKey: "global",
    docId: "doc_bad_meta",
    previewToken: remPrev.previewToken,
    confirm: true,
  });
  assert.equal(remApply.status, "saved");

  // 3. Test knowledge_read_core & memory_core.memoryInfo
  console.log("3. Testing knowledge_read_core (string_agg) and memoryInfo...");
  const listedCore = await listKnowledgeDocuments({ scope: "global" });
  assert.equal(listedCore.length, 2);
  const specCore = listedCore.find((d) => d.id === "doc_vec_spec");
  assert.deepEqual(specCore.scopes, ["global"]);
  const readCore = await readKnowledgeDocument({ docId: "doc_vec_spec", scope: "global" });
  assert.ok(readCore.content.includes("Advisory locks"));
  const infoText = await memoryInfo();
  assert.ok(infoText.includes("PostgreSQL:"), `memoryInfo must report PostgreSQL:, got:\n${infoText}`);

  // 4. Test full_snapshot (captureLocal -> packPayload -> unpackPayload -> replaceLocal)
  console.log("4. Testing full_snapshot captureLocal / packPayload / unpackPayload / replaceLocal...");
  const cap1 = await captureLocal(db, sandboxMemory, BLOBS_DIR, config);
  assert.equal(cap1.version, 2);
  assert.equal(cap1.tables.documents.length, 2);
  assert.equal(cap1.tables.micro_chunks[0] && Object.keys(cap1.tables.micro_chunks[0]).length, 9, "snapshot micro_chunks must have exact 9 columns");

  const expectedHash = stateHash(cap1);
  const zipBytes = await packPayload(cap1);
  const unpacked = await unpackPayload(zipBytes, sha256(zipBytes), expectedHash);
  assert.equal(stateHash(unpacked), expectedHash);

  // Mutate DB and notebook, then restore via replaceLocal
  await db.run("DELETE FROM knowledge_links");
  const curAfterDelete = await captureLocal(db, sandboxMemory, BLOBS_DIR, config);
  await replaceLocal(unpacked, db, sandboxMemory, BLOBS_DIR, "marker_restore_1", stateHash(curAfterDelete), config);

  const capAfterRestore = await captureLocal(db, sandboxMemory, BLOBS_DIR, config);
  assert.equal(stateHash(capAfterRestore), expectedHash, "replaceLocal must restore identical canonical state");
  const restoredVecRow = await db.get("SELECT embedding::text AS emb, breadcrumbs FROM micro_chunks WHERE id = $1", [firstMicroId]);
  assert.ok(restoredVecRow.emb && restoredVecRow.emb.startsWith("["), "replaceLocal must repopulate pgvector embedding column");
  assert.ok(restoredVecRow.breadcrumbs.includes("Vector Engine Spec"), "replaceLocal must repopulate breadcrumbs for FTS");

  const hybridPostRestore = await hybridQuery({
    query: "pgvector HNSW embeddings",
    limit: 5,
    customDb: db,
    _precomputedVector: unitVec384(7),
    scopeKeys: ["global"],
  });
  assert.ok(hybridPostRestore.some((h) => h.doc_id === "doc_vec_spec"), "hybridQuery (FTS + pgvector) must work right after replaceLocal");

  // 5. Test admin/snapshot (exportSnapshot -> importSnapshot into custom schema -> hardResetDatabase)
  console.log("5. Testing admin/snapshot exportSnapshot / importSnapshot / hardResetDatabase...");
  const customDbA = await getDatabase("custom-snap-source");
  const customBlobs = path.join(sandbox, "custom-blobs");
  await ingestDocument({
    customDb: customDbA,
    customBlobDir: customBlobs,
    projectScope: "global",
    content: "# Custom Snap\n\nCustom snapshot roundtrip body.\n",
    title: "Custom Snap",
    path: "virtual://custom/snap.md",
    generateEmbeddings: false,
  });
  const snapOutPath = path.join(sandbox, "exports", "custom_snap.json.gz");
  fs.mkdirSync(path.dirname(snapOutPath), { recursive: true });
  const exportedCustom = await exportSnapshot({ customDb: customDbA, customBlobDir: customBlobs, outputPath: snapOutPath });
  assert.equal(exportedCustom.snapshot.micro_chunks[0] && Object.keys(exportedCustom.snapshot.micro_chunks[0]).length, 9);

  const customDbB = await getDatabase("custom-snap-dest");
  const importedCustom = await importSnapshot({ customDb: customDbB, customBlobDir: customBlobs, snapshotPathOrData: snapOutPath });
  assert.equal(importedCustom.documents, 1);
  const importedHit = await customDbB.get("SELECT id, breadcrumbs FROM micro_chunks LIMIT 1");
  assert.ok(importedHit && importedHit.breadcrumbs.includes("Custom Snap"));

  const resetCustom = await hardResetDatabase({ customDb: customDbB, customBlobDir: path.join(sandbox, "empty-blobs-reset") });
  assert.equal(resetCustom.purgedDocuments, 1);
  const afterReset = await customDbB.get("SELECT COUNT(*) AS n FROM documents");
  assert.equal(Number(afterReset.n), 0);

  // Also test cleaning up noteDocId removed earlier or now before rag_maintenance
  const delNotePrev = await manageKnowledgeRemoval({
    action: "preview",
    operation: "delete",
    scopeKey: "global",
    docId: noteDocId,
  });
  await manageKnowledgeRemoval({
    action: "apply",
    operation: "delete",
    scopeKey: "global",
    docId: noteDocId,
    previewToken: delNotePrev.previewToken,
    confirm: true,
  });

  // 6. Test rag_maintenance_service (status, export, preview/apply reset, import merge/replace via ephemeral PG)
  console.log("6. Testing rag_maintenance_service (ephemeral PG validateDesired, reset, import, receipt)...");
  const rmStatus = await ragMaintenanceRequest({ action: "status" });
  assert.equal(rmStatus.counts.documents, 1);
  assert.equal(rmStatus.migrationRequired, false);

  const rmExport = await ragMaintenanceRequest({ action: "export" });
  assert.ok(rmExport.snapshotId);

  const resetPrev = await ragMaintenanceRequest({ action: "preview", operation: "reset" });
  assert.equal(resetPrev.changed, true);
  assert.equal(resetPrev.before.documents, 1);
  assert.equal(resetPrev.after.documents, 0);

  const resetRec = await ragMaintenanceRequest({
    action: "apply",
    operation: "reset",
    previewToken: resetPrev.previewToken,
    confirm: true,
  });
  assert.equal(resetRec.status, "saved");

  const rmReceipt = await ragMaintenanceRequest({ action: "receipt", operationId: resetRec.operationId });
  assert.equal(rmReceipt.operationId, resetRec.operationId);

  const impPrev = await ragMaintenanceRequest({
    action: "preview",
    operation: "import",
    mode: "replace",
    snapshotId: rmExport.snapshotId,
  });
  assert.equal(impPrev.after.documents, 1);
  const impRec = await ragMaintenanceRequest({
    action: "apply",
    operation: "import",
    mode: "replace",
    snapshotId: rmExport.snapshotId,
    previewToken: impPrev.previewToken,
    confirm: true,
  });
  assert.equal(impRec.status, "saved");
  const restoredCount = await db.get("SELECT COUNT(*) AS n FROM documents");
  assert.equal(Number(restoredCount.n), 1);

  // 7. Test cli/pg_commands status
  console.log("7. Testing cli/pg_commands status...");
  const pgStatus = await handlePgCommand(["status", "--json"]);
  assert.ok(pgStatus && typeof pgStatus.mode === "string");
  assert.ok(path.resolve(pgStatus.dataDir).startsWith(path.resolve(sandboxMemory)) || Boolean(externalTestUrl));
  assert.ok(!JSON.stringify(pgStatus).includes("password"));

  // 8. Test diagnostics_service diagnosticsRequest() isolated subprocess
  console.log("8. Testing diagnostics_service.diagnosticsRequest({ action: 'run', operation: 'graph-check' }) end-to-end...");
  const diag = await diagnosticsRequest({ action: "run", operation: "graph-check" });
  assert.equal(diag.status, "passed", `diagnosticsRequest failed: ${JSON.stringify(diag)}`);
  assert.equal(diag.checks.length, 5);
  assert.equal(diag.temporaryCleanup, "completed", `diagnostic temp cleanup failed: ${JSON.stringify(diag)}`);

  // 9. Test H10 + M5: pg_extensions (graph_nodes + vector + HNSW, hierarchy_path ltree, weight), lossless INT8, strict settings
  console.log("9. Testing H10 & M5 (pg_extensions roundtrip, HNSW graph_nodes, lossless INT8, strict settings allowlist)...");
  const bigIntTs = "9007199254740993";
  assert.equal(isValidInt64Value(bigIntTs), true);
  assert.equal(isValidInt64Value("9223372036854775808"), false);
  const specSection = await db.get("SELECT id FROM sections WHERE doc_id = $1 LIMIT 1", ["doc_vec_spec"]);
  assert.ok(specSection?.id);
  await db.run("UPDATE sections SET hierarchy_path = 'root.arch.pg'::ltree WHERE id = $1", [specSection.id]);
  await db.run(
    "INSERT INTO graph_edges (source_id, target_id, relation_type, weight, created_at) VALUES ($1, $2, $3, $4, $5)",
    ["doc_vec_spec", "node_pg_target_1", "DEPENDS_ON", 0.85, bigIntTs]
  );
  await db.run(
    `INSERT INTO graph_nodes (id, scope_key, node_type, label, doc_id, metadata_json, embedding, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7::vector, $8, $9)`,
    [
      "node_pg_target_1",
      "global",
      "component",
      "Postgres Extension Router",
      "doc_vec_spec",
      JSON.stringify({ kind: "subsystem" }),
      bufferToVectorLiteral(f32Buffer(unitVec384(9))),
      bigIntTs,
      bigIntTs,
    ]
  );

  const capExt = await captureLocal(db, sandboxMemory, BLOBS_DIR, getConfig());
  assert.equal(capExt.pg_extensions?.graph_nodes?.length, 1);
  assert.equal(capExt.pg_extensions.graph_nodes[0].created_at, bigIntTs, "Lossless INT8 > MAX_SAFE_INTEGER must roundtrip as string");
  assert.ok(capExt.pg_extensions.graph_nodes[0].embedding, "graph_nodes embedding must be captured");
  assert.equal(capExt.pg_extensions?.section_hierarchy_paths?.[0]?.hierarchy_path, "root.arch.pg");
  assert.equal(capExt.pg_extensions?.graph_edge_weights?.[0]?.weight, 0.85);
  assert.equal(
    capExt.tables.graph_edges.find((e) => e.target_id === "node_pg_target_1")?.created_at,
    bigIntTs
  );
  assert.throws(
    () => validatePayload({ ...capExt, settings: { ...capExt.settings, postgresUrl: "postgres://leak:pass@host/db" } }),
    /Invalid embedding settings/i,
    "Strict settings allowlist must reject extra secret keys"
  );

  await db.exec("DELETE FROM graph_nodes; UPDATE sections SET hierarchy_path = NULL; UPDATE graph_edges SET weight = 1.0;");
  await replaceLocal(
    capExt,
    db,
    sandboxMemory,
    BLOBS_DIR,
    "marker_ext_roundtrip",
    stateHash(await captureLocal(db, sandboxMemory, BLOBS_DIR, getConfig())),
    getConfig()
  );
  const capExtRestored = await captureLocal(db, sandboxMemory, BLOBS_DIR, getConfig());
  assert.deepEqual(capExtRestored, capExt, "replaceLocal must losslessly restore pg_extensions and INT8");
  assert.equal(stateHash(capExtRestored), stateHash(capExt), "replaceLocal must losslessly restore pg_extensions and INT8");

  const rmExtExport = await ragMaintenanceRequest({ action: "export" });
  const rmExtResetPrev = await ragMaintenanceRequest({ action: "preview", operation: "reset" });
  await ragMaintenanceRequest({
    action: "apply",
    operation: "reset",
    previewToken: rmExtResetPrev.previewToken,
    confirm: true,
  });
  assert.equal(Number((await db.get("SELECT COUNT(*) AS n FROM graph_nodes")).n), 0);

  const rmExtImpPrev = await ragMaintenanceRequest({
    action: "preview",
    operation: "import",
    mode: "replace",
    snapshotId: rmExtExport.snapshotId,
  });
  assert.equal(rmExtImpPrev.changed, true);
  await ragMaintenanceRequest({
    action: "apply",
    operation: "import",
    mode: "replace",
    snapshotId: rmExtExport.snapshotId,
    previewToken: rmExtImpPrev.previewToken,
    confirm: true,
  });
  const extNodeAfterRm = await db.get("SELECT label, embedding::text AS emb, created_at FROM graph_nodes WHERE id = $1", ["node_pg_target_1"]);
  assert.equal(extNodeAfterRm?.label, "Postgres Extension Router");
  assert.ok(extNodeAfterRm?.emb?.startsWith("["));
  assert.equal(String(extNodeAfterRm?.created_at), bigIntTs);
  assert.equal((await db.get("SELECT hierarchy_path::text AS hp FROM sections WHERE id = $1", [specSection.id]))?.hp, "root.arch.pg");
  assert.equal(Number((await db.get("SELECT weight FROM graph_edges WHERE target_id = $1", ["node_pg_target_1"]))?.weight), 0.85);

  await db.run(
    `INSERT INTO graph_nodes (id, scope_key, node_type, label, doc_id, metadata_json, embedding, created_at, updated_at)
     VALUES ($1, $2, $3, $4, NULL, NULL, NULL, $5, $5)`,
    ["node_local_keep", "global", "concept", "Local Unlinked Concept", Date.now()]
  );
  const rmMergePrev = await ragMaintenanceRequest({
    action: "preview",
    operation: "import",
    mode: "merge",
    snapshotId: rmExtExport.snapshotId,
  });
  await ragMaintenanceRequest({
    action: "apply",
    operation: "import",
    mode: "merge",
    snapshotId: rmExtExport.snapshotId,
    previewToken: rmMergePrev.previewToken,
    confirm: true,
  });
  const keptNode = await db.get("SELECT id FROM graph_nodes WHERE id = $1", ["node_local_keep"]);
  assert.equal(keptNode?.id, "node_local_keep", "rag_maintenance merge must preserve untouched graph_nodes");

  const customExtA = await getDatabase("custom-ext-src");
  const customExtB = await getDatabase("custom-ext-dest");
  const customExtBlobs = path.join(sandbox, "custom-ext-blobs");
  const extDocIng = await ingestDocument({
    customDb: customExtA,
    customBlobDir: customExtBlobs,
    projectScope: "global",
    content: "# Custom Ext Snapshot\n\nEntity graph and ltree roundtrip body.\n",
    title: "Custom Ext Snapshot",
    path: "virtual://custom/ext-snap.md",
    generateEmbeddings: false,
  });
  const extSec = await customExtA.get("SELECT id FROM sections WHERE doc_id = $1 LIMIT 1", [extDocIng.docId]);
  await customExtA.run("UPDATE sections SET hierarchy_path = 'custom.ext.path'::ltree WHERE id = $1", [extSec.id]);
  await customExtA.run(
    "INSERT INTO graph_edges (source_id, target_id, relation_type, weight, created_at) VALUES ($1, $2, $3, $4, $5)",
    [extDocIng.docId, "node_ext_64", "MENTIONS", 0.72, Date.now()]
  );
  const vec64 = new Float32Array(64);
  vec64[0] = 1.0;
  await customExtA.run(
    `INSERT INTO graph_nodes (id, scope_key, node_type, label, doc_id, metadata_json, embedding, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, NULL, $6::vector, $7, $7)`,
    ["node_ext_64", "global", "entity", "Entity64", extDocIng.docId, bufferToVectorLiteral(f32Buffer(vec64)), Date.now()]
  );
  const extSnapPath = path.join(sandbox, "exports", "custom_ext_snap.json.gz");
  await exportSnapshot({ customDb: customExtA, customBlobDir: customExtBlobs, outputPath: extSnapPath });
  await importSnapshot({ customDb: customExtB, customBlobDir: customExtBlobs, snapshotPathOrData: extSnapPath });
  assert.equal((await customExtB.get("SELECT hierarchy_path::text AS hp FROM sections WHERE id = $1", [extSec.id]))?.hp, "custom.ext.path");
  assert.equal(Number((await customExtB.get("SELECT weight FROM graph_edges WHERE target_id = $1", ["node_ext_64"]))?.weight), 0.72);
  const bSchema = (await customExtB.get("SELECT current_schema() AS s")).s;
  const hnswNodeIdx = await customExtB.get(
    "SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = $1 AND tablename = 'graph_nodes' AND indexname = 'idx_graph_nodes_embedding_hnsw_64'",
    [bSchema]
  );
  assert.ok(hnswNodeIdx && hnswNodeIdx.indexdef.includes("vector(64)"), `Expected 64-dim HNSW index on graph_nodes, got: ${JSON.stringify(hnswNodeIdx)}`);
  await hardResetDatabase({ customDb: customExtB, customBlobDir: path.join(sandbox, "empty-ext-reset") });
  assert.equal(Number((await customExtB.get("SELECT COUNT(*) AS n FROM graph_nodes")).n), 0);

  // 10. Test H11: Blob atomicWrite + self-healing overwrite on corrupt existing blob
  console.log("10. Testing H11 blob self-healing on corrupt existing file...");
  const healContent = "Self-healing content-addressed blob payload";
  const healSaved = await saveBlob(healContent, customBlobs);
  const healBlobPath = getBlobPath(healSaved.hash, customBlobs);
  fs.writeFileSync(healBlobPath, Buffer.from("corrupt-truncated-bytes"));
  await assert.rejects(readBlob(healSaved.hash, customBlobs));
  await saveBlob(healContent, customBlobs);
  assert.equal(await readBlob(healSaved.hash, customBlobs), healContent);

  // 11. Test M1: OpenCode plugin adapters (index.js & main.js) using shared knowledge_read_core
  console.log("11. Testing M1 opencode-plugin adapters (stats, list, read_document, delete)...");
  const { default: V1Plugin } = await import("../../opencode-plugin/index.js");
  const { default: V2Plugin } = await import("../../opencode-plugin/main.js");
  const dispDoc = await ingestDocument({
    projectScope: "global",
    content: "# Disposable Adapter Doc\n\nTemporary content for adapter delete test.\n",
    title: "Disposable Adapter Doc",
    path: "virtual://adapter/disposable.md",
    generateEmbeddings: false,
  });
  const v1 = await V1Plugin({ directory: sandbox, worktree: sandbox, client: {} });
  const v1Stats = JSON.parse(await v1.tool.manage_knowledge_base.execute({ action: "stats", scope: "global" }, { directory: sandbox }));
  assert.ok(v1Stats.documents >= 2);
  const v1Read = JSON.parse(await v1.tool.manage_knowledge_base.execute({ action: "read_document", docId: "doc_vec_spec", scope: "global" }, { directory: sandbox }));
  assert.ok(v1Read.content.includes("Advisory locks"));

  const v2Tools = new Map();
  await V2Plugin.setup({
    location: { directory: sandbox },
    session: { hook: async () => {} },
    tool: { transform: async (cb) => cb({ add: (spec) => v2Tools.set(spec.name, spec) }) },
  });
  const v2Manage = v2Tools.get("manage_knowledge_base");
  assert.ok(v2Manage);
  const v2List = JSON.parse((await v2Manage.execute({ action: "list", scope: "global" })).content);
  assert.ok(Array.isArray(v2List) && v2List.some((d) => d.id === dispDoc.docId));
  const v2Del = JSON.parse((await v2Manage.execute({ action: "delete", docId: dispDoc.docId, scope: "global" })).content);
  assert.equal(v2Del.deleted, true);

  // 12. Test H12: hybridQuery REPEATABLE READ + strict scopeKeys isolation on detail query
  console.log("12. Testing H12 hybridQuery REPEATABLE READ & scopeKeys detail isolation...");
  const isoA = await ingestDocument({
    projectScope: "project:iso-alpha",
    content: "# Alpha Scope Doc\n\nQuantumIsolateToken belongs exclusively to alpha project.\n",
    title: "Alpha Scope Doc",
    path: "virtual://iso/alpha.md",
    generateEmbeddings: false,
  });
  const isoB = await ingestDocument({
    projectScope: "project:iso-beta",
    content: "# Beta Scope Doc\n\nQuantumIsolateToken secret leaked if unscoped.\n",
    title: "Beta Scope Doc",
    path: "virtual://iso/beta.md",
    generateEmbeddings: false,
  });
  const isoHits = await hybridQuery({
    query: "QuantumIsolateToken",
    scopeKeys: ["project:iso-alpha"],
    limit: 10,
    _precomputedVector: unitVec384(3),
  });
  assert.ok(isoHits.some((h) => h.doc_id === isoA.docId), "Must return matching in-scope document");
  assert.ok(isoHits.every((h) => h.doc_id !== isoB.docId), "Must never leak out-of-scope document");

  // 13. Test Wave 3 Regressions: independent breadcrumbs/embeddings (Reg #1), merge resets + pg_extensions validation (H10),
  // graph_nodes stats/delete (Reg #2), scope generation init on RAG import (Reg #3), M5 INT8 edges, and boot.js pg CLI (Reg #4)
  console.log("13. Testing Wave 3 Regressions (independent chunk overrides, H10 merge reset, graph_nodes stats/del, scope init, M5 INT8, boot pg CLI)...");

  // Reg #1: Independent micro_chunks.breadcrumbs and embedding differ from parent section / vector
  const mc0 = await db.get("SELECT id, doc_id, section_id FROM micro_chunks WHERE doc_id = $1 LIMIT 1", ["doc_vec_spec"]);
  assert.ok(mc0?.id);
  const capBeforeIndep = await captureLocal(db, sandboxMemory, BLOBS_DIR, getConfig());
  const indepLit = bufferToVectorLiteral(f32Buffer(unitVec384(15)));
  await db.exec("SET LOCAL memory.skip_revision_triggers = 'on'").catch(() => {});
  await db.withTransaction(async (tx) => {
    await tx.exec("SET LOCAL memory.skip_revision_triggers = 'on'");
    await tx.run("UPDATE micro_chunks SET breadcrumbs = $1, embedding = $2::vector WHERE id = $3", [
      "Override > Custom > Breadcrumb",
      indepLit,
      mc0.id,
    ]);
  });
  const capAfterIndep = await captureLocal(db, sandboxMemory, BLOBS_DIR, getConfig());
  assert.notEqual(stateHash(capAfterIndep), stateHash(capBeforeIndep), "Independent chunk breadcrumb/embedding change must alter stateHash");
  assert.equal(capAfterIndep.pg_extensions?.micro_chunk_breadcrumbs?.find((b) => b.id === mc0.id)?.breadcrumbs, "Override > Custom > Breadcrumb");
  assert.ok(capAfterIndep.pg_extensions?.micro_chunk_embeddings?.some((e) => e.id === mc0.id));

  await db.withTransaction(async (tx) => {
    await tx.exec("SET LOCAL memory.skip_revision_triggers = 'on'");
    await tx.run("UPDATE micro_chunks SET breadcrumbs = 'corrupted', embedding = NULL WHERE id = $1", [mc0.id]);
  });
  await replaceLocal(
    capAfterIndep,
    db,
    sandboxMemory,
    BLOBS_DIR,
    "marker_indep_restore",
    stateHash(await captureLocal(db, sandboxMemory, BLOBS_DIR, getConfig())),
    getConfig()
  );
  const capIndepRestored = await captureLocal(db, sandboxMemory, BLOBS_DIR, getConfig());
  assert.equal(stateHash(capIndepRestored), stateHash(capAfterIndep), "replaceLocal must restore independent chunk breadcrumbs and embedding losslessly");
  assert.equal((await db.get("SELECT breadcrumbs FROM micro_chunks WHERE id = $1", [mc0.id]))?.breadcrumbs, "Override > Custom > Breadcrumb");

  // H10: unknown pg_extensions rejected & same-ID merge resets hierarchy_path / weight / owned graph_node edges
  await assert.rejects(
    ragMaintenanceRequest({
      action: "stage",
      fileName: "bad-ext.json",
      data: Buffer.from(
        JSON.stringify({
          version: 4,
          documents: [],
          sections: [],
          medium_chunks: [],
          micro_chunks: [],
          document_scopes: [],
          knowledge_links: [],
          graph_edges: [],
          blobs: [],
          pg_extensions: { bogus_field: [] },
        })
      ).toString("base64"),
    }),
    /Unknown pg_extensions field/i
  );

  const mergeResetDoc = await ingestDocument({
    projectScope: "global",
    content: "# Merge Reset Doc\n\nInitial clean text.\n",
    title: "Merge Reset Doc",
    path: "virtual://merge/reset-ext.md",
    generateEmbeddings: false,
  });
  const cleanExp = await ragMaintenanceRequest({ action: "export" });
  const mergeSec = await db.get("SELECT id FROM sections WHERE doc_id = $1 LIMIT 1", [mergeResetDoc.docId]);
  await db.withTransaction(async (tx) => {
    await tx.exec("SET LOCAL memory.skip_revision_triggers = 'on'");
    await tx.run("UPDATE sections SET hierarchy_path = 'stale.old.path'::ltree WHERE id = $1", [mergeSec.id]);
  });
  await db.run(
    "INSERT INTO graph_edges (source_id, target_id, relation_type, weight, created_at) VALUES ($1, $2, $3, $4, $5)",
    [mergeResetDoc.docId, "node_merge_target", "STALE_REL", 0.42, Date.now()]
  );
  await db.run(
    `INSERT INTO graph_nodes (id, scope_key, node_type, label, doc_id, metadata_json, embedding, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, NULL, NULL, $6, $6)`,
    ["node_merge_owned", "global", "concept", "Owned Node", mergeResetDoc.docId, Date.now()]
  );
  await db.run(
    "INSERT INTO graph_edges (source_id, target_id, relation_type, weight, created_at) VALUES ($1, $2, $3, $4, $5)",
    ["node_merge_owned", "node_other_ext", "OWNED_EDGE", 1.0, Date.now()]
  );
  const mergePrev = await ragMaintenanceRequest({
    action: "preview",
    operation: "import",
    mode: "merge",
    snapshotId: cleanExp.snapshotId,
  });
  await ragMaintenanceRequest({
    action: "apply",
    operation: "import",
    mode: "merge",
    snapshotId: cleanExp.snapshotId,
    previewToken: mergePrev.previewToken,
    confirm: true,
  });
  assert.equal((await db.get("SELECT hierarchy_path::text AS hp FROM sections WHERE id = $1", [mergeSec.id]))?.hp, null, "merge back to NULL must clear stale hierarchy_path");
  assert.equal(await db.get("SELECT * FROM graph_edges WHERE source_id = $1", ["node_merge_owned"]), undefined, "merge must prune edges attached to removed owned graph_nodes");

  // Reg #2: getKnowledgeStats counts graph_nodes edges and deleteKnowledgeDocument cleans them up
  const statDelDoc = await ingestDocument({
    projectScope: "global",
    content: "# Graph Node Delete Doc\n\nTesting owned graph node edge deletion.\n",
    title: "Graph Node Delete Doc",
    path: "virtual://graph-node-del.md",
    generateEmbeddings: false,
  });
  const statsBeforeEdge = await getKnowledgeStats({ scope: "global" });
  await db.run(
    `INSERT INTO graph_nodes (id, scope_key, node_type, label, doc_id, metadata_json, embedding, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, NULL, NULL, $6, $6)`,
    ["node_stat_owned", "global", "entity", "Stat Owned Entity", statDelDoc.docId, Date.now()]
  );
  await db.run(
    "INSERT INTO graph_edges (source_id, target_id, relation_type, weight, created_at) VALUES ($1, $2, $3, $4, $5)",
    ["node_stat_owned", "external_entity_99", "ATTACHED_TO", 1.0, Date.now()]
  );
  const statsAfterEdge = await getKnowledgeStats({ scope: "global" });
  assert.equal(statsAfterEdge.graph_edges, statsBeforeEdge.graph_edges + 1, "getKnowledgeStats must count edges attached to owned graph_nodes");
  const delStatRes = await deleteKnowledgeDocument({ docId: statDelDoc.docId, scope: "global" });
  assert.equal(delStatRes.deleted, true);
  assert.equal(await db.get("SELECT * FROM graph_edges WHERE source_id = $1", ["node_stat_owned"]), undefined, "delete must clean edges attached to owned graph_nodes");

  // Reg #3: RAG import initializes knowledge_scope_revisions for newly imported scopes
  const brandNewSnapRaw = JSON.parse(gunzipSync(Buffer.from((await ragMaintenanceRequest({ action: "download", snapshotId: cleanExp.snapshotId })).data, "base64")).toString("utf8"));
  brandNewSnapRaw.document_scopes.push({ doc_id: mergeResetDoc.docId, scope_key: "project:brand-new-rev-scope", created_at: Date.now() });
  const stagedNewScope = await ragMaintenanceRequest({
    action: "stage",
    fileName: "new-scope.json",
    data: Buffer.from(JSON.stringify(brandNewSnapRaw)).toString("base64"),
  });
  const newScopePrev = await ragMaintenanceRequest({ action: "preview", operation: "import", mode: "merge", snapshotId: stagedNewScope.snapshotId });
  await ragMaintenanceRequest({
    action: "apply",
    operation: "import",
    mode: "merge",
    snapshotId: stagedNewScope.snapshotId,
    previewToken: newScopePrev.previewToken,
    confirm: true,
  });
  const newScopeRev = await db.get("SELECT generation FROM knowledge_scope_revisions WHERE scope_key = $1", ["project:brand-new-rev-scope"]);
  assert.equal(Number(newScopeRev?.generation), 1, "RAG import must initialize knowledge_scope_revisions for newly imported scopes");

  // M5: committed_at out-of-range validation, custom exportSnapshot BigInt, RAG reset with INT64_MAX updated_at
  assert.throws(
    () =>
      validatePayload({
        ...capAfterIndep,
        tables: {
          ...capAfterIndep.tables,
          knowledge_operations: [{ id: "op_bad_ts", journal_hash: "a".repeat(64), committed_at: "9223372036854775808" }],
        },
      }),
    /Invalid int64/i
  );
  const customM5Db = await getDatabase("custom-m5-bigint");
  const m5Blobs = path.join(sandbox, "m5-blobs");
  const m5Ing = await ingestDocument({
    customDb: customM5Db,
    customBlobDir: m5Blobs,
    projectScope: "global",
    content: "# M5 BigInt Export\n\nTesting BigInt export safely.\n",
    title: "M5 BigInt Export",
    path: "virtual://m5/bigint.md",
    generateEmbeddings: false,
  });
  await customM5Db.withTransaction(async (tx) => {
    await tx.exec("SET LOCAL memory.skip_revision_triggers = 'on'").catch(() => {});
    await tx.run("UPDATE documents SET created_at = $1, updated_at = $2 WHERE id = $3", ["9007199254740993", "9223372036854775807", m5Ing.docId]);
  });
  const m5SnapPath = path.join(sandbox, "exports", "m5_bigint.json");
  const m5Exp = await exportSnapshot({ customDb: customM5Db, customBlobDir: m5Blobs, outputPath: m5SnapPath });
  assert.equal(m5Exp.snapshot.documents[0].created_at, "9007199254740993");
  assert.equal(m5Exp.snapshot.documents[0].updated_at, "9223372036854775807");

  // 14. Wave 4 checks: N1 (custom reset preserves primary blobs), N2 (BigInt ordinary ops),
  // N4 (v3/v4 scope guard), N5 (empty blob + missing blob guards), N6 (hyphenated & empty ltree),
  // H3 (zero timestamps), H10 (standalone edge weight reset), M5 (extension array & NaN guards), Reg #1 (sibling NULL & exporter)
  console.log("14. Testing Wave 4 checks (N1, N2, N4, N5, N6, H3, H10, M5, Reg #1)...");

  // N1: custom reset without customBlobDir must NOT touch primary BLOBS_DIR
  const primaryDocBeforeReset = await db.get("SELECT blob_hash FROM documents WHERE id = $1", ["doc_vec_spec"]);
  assert.ok(primaryDocBeforeReset?.blob_hash);
  const customOnlyDbReset = await getDatabase("custom-reset-primary-blob-safe");
  await ingestDocument({
    customDb: customOnlyDbReset,
    projectScope: "global",
    content: "# Custom Only Doc\n\nSeparate DB target.\n",
    title: "Custom Only Doc",
    path: "virtual://n1/custom.md",
    generateEmbeddings: false,
  });
  const n1ResetRes = await hardResetDatabase({ customDb: customOnlyDbReset });
  assert.equal(n1ResetRes.purgedBlobs, 0);
  assert.equal(n1ResetRes.blobsRetained, true);
  assert.ok((await readBlob(primaryDocBeforeReset.blob_hash)).includes("PostgreSQL"));

  // N2: restored > MAX_SAFE_INTEGER INT8 must not break search, inspect, graph, read_core, exporter, or re-ingest
  const n2Doc = await ingestDocument({
    projectScope: "global",
    content: "# N2 BigInt Live Doc\n\nBigIntSearchToken unique payload.\n",
    title: "N2 BigInt Live Doc",
    path: "virtual://n2/bigint-live.md",
    generateEmbeddings: false,
  });
  await db.withTransaction(async (tx) => {
    await tx.exec("SET LOCAL memory.skip_revision_triggers = 'on'");
    await tx.run("UPDATE documents SET created_at = $1, updated_at = $2 WHERE id = $3", ["9007199254740993", "9223372036854775806", n2Doc.docId]);
  });
  const n2Search = await searchKnowledge({ scopeKey: "global", query: "BigIntSearchToken", searchMode: "lexical", resultMode: "snippet" });
  assert.ok(n2Search.items.some((i) => i.docId === n2Doc.docId));
  const n2InspectList = await inspectKnowledge({ action: "list", scopeKey: "global" });
  assert.ok(n2InspectList.items.some((i) => i.docId === n2Doc.docId));
  const n2InspectRead = await inspectKnowledge({ action: "read", scopeKey: "global", docId: n2Doc.docId });
  assert.equal(n2InspectRead.docId, n2Doc.docId);
  const n2Graph = await readKnowledgeGraph({ scopeKey: "global", docId: n2Doc.docId });
  assert.equal(n2Graph.docId, n2Doc.docId);
  const n2ListedDocs = await listKnowledgeDocuments({ scope: "global" });
  assert.ok(n2ListedDocs.some((d) => d.docId === n2Doc.docId));
  const n2Json = JSON.parse(await exportDocumentToJsonString(n2Doc.docId, db));
  assert.equal(n2Json.document.created_at, "9007199254740993");
  const n2Reingest = await ingestDocument({
    projectScope: "global",
    content: "# N2 BigInt Live Doc\n\nBigIntSearchToken unique payload.\n",
    title: "N2 BigInt Live Doc Refreshed",
    path: "virtual://n2/bigint-live.md",
    generateEmbeddings: false,
  });
  assert.equal(n2Reingest.docId, n2Doc.docId);

  // Reg #1 (exporter): independent chunk breadcrumbs & embedding exported directly
  const expDocData = await exportDocumentData("doc_vec_spec", db);
  const expChunk = expDocData.micro_chunks.find((c) => c.id === mc0.id);
  assert.equal(expChunk?.breadcrumbs, "Override > Custom > Breadcrumb");
  assert.ok(expChunk?.embedding && Buffer.from(expChunk.embedding, "base64").length === 384 * 4);

  // Reg #1 (maintenance): sibling compatible chunk keeps explicit NULL embedding override when sibling chunk fails dim check
  const okDim = getConfig().vectorDimension > 0 ? getConfig().vectorDimension : 4;
  const badDim = okDim + 1;
  const regText = "# Sibling Doc\n\nFirst section sentence one.\n\nSecond paragraph content here.\n";
  const regHash = sha256(regText);
  const vecOkB64 = Buffer.from(new Float32Array(okDim).fill(0.5).buffer).toString("base64");
  const vecBadB64 = Buffer.from(new Float32Array(badDim).fill(0.25).buffer).toString("base64");
  const stagedSibling = await ragMaintenanceRequest({
    action: "stage",
    fileName: "sibling-null.json",
    data: Buffer.from(
      JSON.stringify({
        version: 4,
        documents: [
          {
            id: "doc_reg_sib",
            path: "virtual://reg1/sibling.md",
            blob_hash: regHash,
            title: "Sibling Doc",
            checksum: regHash,
            toc_json: "[]",
            metadata_json: JSON.stringify({
              index_state: "dense",
              embedding_provenance: { model: getConfig().embeddingModel, dimension: okDim },
            }),
            created_at: Date.now(),
            updated_at: Date.now(),
            revision: 1,
            content_revision: 1,
            index_revision: 1,
          },
        ],
        sections: [{ id: "sec_sib_1", doc_id: "doc_reg_sib", heading: "Sibling", breadcrumbs: "Sibling", content: regText, token_count: 10 }],
        medium_chunks: [],
        micro_chunks: [
          {
            id: "mc_sib_bad",
            section_id: "sec_sib_1",
            doc_id: "doc_reg_sib",
            content: "Bad dim chunk",
            vector: vecBadB64,
            token_count: 3,
            medium_id: null,
            retrieval_policy: "micro_chunk",
            policy_source_id: null,
          },
          {
            id: "mc_sib_ok",
            section_id: "sec_sib_1",
            doc_id: "doc_reg_sib",
            content: "Compatible sibling with explicit null embedding",
            vector: vecOkB64,
            token_count: 6,
            medium_id: null,
            retrieval_policy: "micro_chunk",
            policy_source_id: null,
          },
        ],
        document_scopes: [{ doc_id: "doc_reg_sib", scope_key: "global", created_at: Date.now() }],
        knowledge_links: [],
        graph_edges: [],
        blobs: [{ hash: regHash, content: regText }],
        pg_extensions: {
          micro_chunk_embeddings: [{ id: "mc_sib_ok", embedding: null }],
        },
      })
    ).toString("base64"),
  });
  await ragMaintenanceRequest({
    action: "apply",
    operation: "import",
    mode: "merge",
    snapshotId: stagedSibling.snapshotId,
    previewToken: (await ragMaintenanceRequest({ action: "preview", operation: "import", mode: "merge", snapshotId: stagedSibling.snapshotId })).previewToken,
    confirm: true,
  });
  const sibRow = await db.get("SELECT embedding::text AS emb, octet_length(vector) AS vlen FROM micro_chunks WHERE id = $1", ["mc_sib_ok"]);
  assert.equal(sibRow?.vlen, okDim * 4, "Compatible sibling keeps raw vector bytes");
  assert.equal(sibRow?.emb, null, "Reg #1: compatible sibling must preserve explicit NULL embedding override");
  const regBlob = { hash: regHash };

  // H10: merging unchanged standalone-to-standalone edge with non-default weight resets weight back to 1.0 cleanly
  const cleanBeforeEdgeReset = await ragMaintenanceRequest({ action: "export" });
  const cleanEdgeSnap = JSON.parse(gunzipSync(Buffer.from((await ragMaintenanceRequest({ action: "download", snapshotId: cleanBeforeEdgeReset.snapshotId })).data, "base64")).toString("utf8"));
  cleanEdgeSnap.graph_edges.push({
    source_id: "standalone_src_a",
    target_id: "standalone_dst_b",
    relation_type: "RELATES_TO",
    metadata_json: null,
    created_at: 0,
  });
  const stagedEdgeWeight = await ragMaintenanceRequest({
    action: "stage",
    fileName: "standalone-edge.json",
    data: Buffer.from(JSON.stringify(cleanEdgeSnap)).toString("base64"),
  });
  await ragMaintenanceRequest({
    action: "apply",
    operation: "import",
    mode: "merge",
    snapshotId: stagedEdgeWeight.snapshotId,
    previewToken: (await ragMaintenanceRequest({ action: "preview", operation: "import", mode: "merge", snapshotId: stagedEdgeWeight.snapshotId })).previewToken,
    confirm: true,
  });
  await db.run(
    "UPDATE graph_edges SET weight = 0.42 WHERE source_id = $1 AND target_id = $2 AND relation_type = $3",
    ["standalone_src_a", "standalone_dst_b", "RELATES_TO"]
  );
  const edgeResetPrev = await ragMaintenanceRequest({ action: "preview", operation: "import", mode: "merge", snapshotId: stagedEdgeWeight.snapshotId });
  await ragMaintenanceRequest({
    action: "apply",
    operation: "import",
    mode: "merge",
    snapshotId: stagedEdgeWeight.snapshotId,
    previewToken: edgeResetPrev.previewToken,
    confirm: true,
  });
  const restoredEdgeWeight = await db.get(
    "SELECT weight, created_at FROM graph_edges WHERE source_id = $1 AND target_id = $2 AND relation_type = $3",
    ["standalone_src_a", "standalone_dst_b", "RELATES_TO"]
  );
  assert.equal(Number(restoredEdgeWeight?.weight), 1.0, "H10: merge must reset standalone-to-standalone edge weight back to 1.0");
  assert.equal(Number(restoredEdgeWeight?.created_at), 0, "created_at = 0 preserved through maintenance");

  // N6: legal PG17 hyphenated & empty zero-label ltree paths survive captureLocal -> validatePayload -> replaceLocal
  await db.withTransaction(async (tx) => {
    await tx.exec("SET LOCAL memory.skip_revision_triggers = 'on'");
    await tx.run("UPDATE sections SET hierarchy_path = 'docs-v1.sec-2.sub_3'::ltree WHERE id = $1", [mergeSec.id]);
    await tx.run("UPDATE sections SET hierarchy_path = ''::ltree WHERE doc_id = $1 AND id <> $2", [mergeResetDoc.docId, mergeSec.id]);
  });
  const n6SecEmptyCheck = await db.get("SELECT id FROM sections WHERE hierarchy_path = ''::ltree LIMIT 1");
  const capN6 = await captureLocal(db, sandboxMemory, BLOBS_DIR, getConfig());
  validatePayload(capN6);
  await replaceLocal(
    capN6,
    db,
    sandboxMemory,
    BLOBS_DIR,
    "marker_n6_ltree",
    stateHash(capN6),
    getConfig()
  );
  assert.equal((await db.get("SELECT hierarchy_path::text AS hp FROM sections WHERE id = $1", [mergeSec.id]))?.hp, "docs-v1.sec-2.sub_3");
  if (n6SecEmptyCheck?.id) {
    assert.equal((await db.get("SELECT hierarchy_path::text AS hp FROM sections WHERE id = $1", [n6SecEmptyCheck.id]))?.hp, "");
  }

  // N4, N5, M5, H3 on custom snapshot export/import
  const n4CustomDb = await getDatabase("n4-n5-custom-target");
  const n4Blobs = path.join(sandbox, "n4-blobs");
  await assert.rejects(
    importSnapshot({
      customDb: n4CustomDb,
      customBlobDir: n4Blobs,
      snapshotPathOrData: {
        version: 4,
        documents: [
          {
            id: "doc_n4",
            path: "virtual://n4/doc.md",
            blob_hash: regBlob.hash,
            title: "N4",
            checksum: regBlob.hash,
            toc_json: "[]",
            metadata_json: "{}",
            created_at: 0,
            updated_at: 0,
            revision: 1,
            content_revision: 1,
            index_revision: 1,
          },
        ],
        sections: [],
        medium_chunks: [],
        micro_chunks: [],
        document_scopes: [],
        knowledge_links: [],
        graph_edges: [],
        blobs: [{ hash: regBlob.hash, content: regText }],
      },
    }),
    /explicit scope|document_scopes/i
  );

  // N5: empty string blob import succeeds & missing blob fails export/import
  const emptyHash = sha256("");
  const n5Res = await importSnapshot({
    customDb: n4CustomDb,
    customBlobDir: n4Blobs,
    snapshotPathOrData: {
      version: 4,
      documents: [
        {
          id: "doc_n5_empty",
          path: "virtual://n5/empty.md",
          blob_hash: emptyHash,
          title: "Empty",
          checksum: emptyHash,
          toc_json: "[]",
          metadata_json: "{}",
          created_at: 0,
          updated_at: 0,
          revision: 1,
          content_revision: 1,
          index_revision: 1,
        },
      ],
      sections: [{ id: "sec_n5_1", doc_id: "doc_n5_empty", heading: "H", breadcrumbs: "H", content: "", token_count: 0 }],
      medium_chunks: [{ id: "med_n5_1", section_id: "sec_n5_1", doc_id: "doc_n5_empty", content: "", block_type: "text", token_count: 0, created_at: 0 }],
      micro_chunks: [],
      document_scopes: [{ doc_id: "doc_n5_empty", scope_key: "project:n5", created_at: 0 }],
      knowledge_links: [],
      graph_edges: [{ source_id: "s0", target_id: "t0", relation_type: "ZERO_TS", metadata_json: null, created_at: 0 }],
      blobs: [{ hash: emptyHash, content: "" }],
    },
  });
  assert.equal(n5Res.blobs, 1, "Empty-string blob must be restored and counted");
  assert.equal(await readBlob(emptyHash, n4Blobs), "");
  assert.equal(Number((await n4CustomDb.get("SELECT created_at FROM document_scopes WHERE doc_id = $1", ["doc_n5_empty"]))?.created_at), 0, "H3: created_at=0 preserved");
  assert.equal(Number((await n4CustomDb.get("SELECT created_at FROM medium_chunks WHERE id = $1", ["med_n5_1"]))?.created_at), 0);
  assert.equal(Number((await n4CustomDb.get("SELECT created_at FROM graph_edges WHERE source_id = $1", ["s0"]))?.created_at), 0);

  // N5: missing blob aborts custom export and import
  fs.unlinkSync(getBlobPath(emptyHash, n4Blobs));
  await assert.rejects(exportSnapshot({ customDb: n4CustomDb, customBlobDir: n4Blobs }), /Blob not found/i);
  await assert.rejects(
    importSnapshot({
      customDb: n4CustomDb,
      customBlobDir: n4Blobs,
      snapshotPathOrData: {
        version: 4,
        documents: [
          {
            id: "doc_missing_blob",
            path: "virtual://n5/missing.md",
            blob_hash: "b".repeat(64),
            title: "Missing",
            checksum: "b".repeat(64),
            toc_json: "[]",
            metadata_json: "{}",
            created_at: 1,
            updated_at: 1,
            revision: 1,
            content_revision: 1,
            index_revision: 1,
          },
        ],
        sections: [],
        medium_chunks: [],
        micro_chunks: [],
        document_scopes: [{ doc_id: "doc_missing_blob", scope_key: "global", created_at: 1 }],
        knowledge_links: [],
        graph_edges: [],
        blobs: [],
      },
    }),
    /Missing blob/i
  );

  // M5: validatePayload rejects non-array pg_extensions & nonfinite float32 bytes
  assert.throws(
    () => validatePayload({ ...capN6, pg_extensions: { graph_nodes: false } }),
    /Invalid pg_extensions\.graph_nodes array/i
  );
  const nanB64 = Buffer.from(new Float32Array([Number.NaN, 1, 2, 3]).buffer).toString("base64");
  assert.throws(
    () =>
      validatePayload({
        ...capN6,
        pg_extensions: {
          micro_chunk_embeddings: [{ id: mc0.id, embedding: nanB64 }],
        },
      }),
    /Nonfinite float/i
  );
  await assert.rejects(
    importSnapshot({
      customDb: n4CustomDb,
      customBlobDir: n4Blobs,
      snapshotPathOrData: {
        version: 4,
        documents: [],
        sections: [],
        medium_chunks: [],
        micro_chunks: [],
        document_scopes: [],
        knowledge_links: [],
        graph_edges: [],
        blobs: [],
        pg_extensions: { graph_nodes: false },
      },
    }),
    /Invalid pg_extensions/i
  );
  await n4CustomDb.close().catch(() => {});

  await db.withTransaction(async (tx) => {
    await tx.exec("SET LOCAL memory.skip_revision_triggers = 'on'");
    await tx.run("UPDATE documents SET updated_at = $1 WHERE id = $2", ["9223372036854775807", "doc_vec_spec"]);
  });
  const maxResetPrev = await ragMaintenanceRequest({ action: "preview", operation: "reset" });
  assert.equal(maxResetPrev.changed, true);
  const maxResetRec = await ragMaintenanceRequest({
    action: "apply",
    operation: "reset",
    previewToken: maxResetPrev.previewToken,
    confirm: true,
  });
  assert.equal(maxResetRec.status, "saved");
  const tombRow = await db.get("SELECT deleted_at FROM rag_document_tombstones WHERE doc_id = $1", ["doc_vec_spec"]);
  assert.equal(String(tombRow?.deleted_at), "9223372036854775807");

  // Reg #4: boot.js pg status --json parity with memory-cli
  const bootPgOut = execFileSync(process.execPath, ["mcp-server/boot.js", "pg", "status", "--json"], {
    encoding: "utf8",
    env: process.env,
    windowsHide: true,
    timeout: 15_000,
  });
  const bootPgStatus = JSON.parse(bootPgOut);
  assert.equal(typeof bootPgStatus.mode, "string");

  console.log("ALL pg_services_and_snapshots CHECKS PASSED!");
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

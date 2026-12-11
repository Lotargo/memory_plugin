import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "memory-pg-core-cutover-"));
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

const defaultBinDir = resolveHostDefaultPgBinDir();

const externalTestUrl = process.env.MEMORY_PG_TEST_URL?.trim() || "";
process.env.MEMORY_DIR = sandboxMemory;
process.env.MEMORY_PG_BIN_DIR = defaultBinDir;
process.env.MEMORY_DISABLE_PERSONA_SYNC = "1";
process.env.MEMORY_DISABLE_BACKGROUND_SYNC = "1";
process.env.MEMORY_DISABLE_WEB_AUTOSTART = "1";
delete process.env.MEMORY_POSTGRES_URL;

const { ensurePgRunning, stopPgRuntime } = await import("../../mcp-server/db/pg_runtime.js");
const { getDatabase, getMigrationDatabase, closeDatabase, DB_PATH, BLOBS_DIR } = await import("../../mcp-server/db/database.js");
assert.ok(BLOBS_DIR.startsWith(sandboxMemory), "test MUST be isolated inside sandboxMemory");
const { updateConfig } = await import("../../mcp-server/config/config_manager.js");
const { memoryFileName } = await import("../../mcp-server/memory.js");
const { buildTripleHierarchy } = await import("../../mcp-server/ingest/chunker.js");
const { ingestDocument, ingestNote, deleteDocument, reindexEmbeddings } = await import("../../mcp-server/ingest/pipeline.js");
const { exportDocumentData } = await import("../../mcp-server/ingest/exporter.js");
const { bm25Search, vectorSearch, hybridQuery, sanitizeFtsQuery, toVectorBytes } = await import("../../mcp-server/retrieval/retriever.js");
const { addDocumentScope, removeDocumentScopes, scopeFilterSql } = await import("../../mcp-server/rag_scope.js");
const {
  upsertIdentity,
  registerAlias,
  unregisterAlias,
  lookupByCandidates,
  listIdentities,
  removeIdentity,
} = await import("../../mcp-server/identity.js");
const {
  linkFactToDocument,
  getLinksForFact,
  getLinksForDoc,
  listAllLinks,
  moveKnowledgeScope,
  deleteLinksForFacts,
} = await import("../../mcp-server/graph/knowledge_linker.js");
const { retryBlobCleanup } = await import("../../mcp-server/storage/knowledge_removal.js");
const {
  hasKnowledgeSchema,
  createKnowledgeSchema,
  restoreKnowledgeRevisions,
  rebuildLinkProjections,
  factNode,
} = await import("../../mcp-server/storage/knowledge_schema.js");
const {
  commitKnowledge,
  recoverKnowledge,
  journalPath,
} = await import("../../mcp-server/storage/knowledge_recovery.js");

let startedOwnRuntime = false;

function unitVec384(activeIdx, secondaryIdx = null, secondaryWeight = 0) {
  const vec = new Float32Array(384);
  vec[activeIdx] = 1.0;
  if (secondaryIdx !== null) {
    vec[secondaryIdx] = secondaryWeight;
  }
  return vec;
}

function f32Buffer(vec) {
  return Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength);
}

try {
  if (!externalTestUrl) {
    await ensurePgRunning({ memoryDir: sandboxMemory, binDir: defaultBinDir });
    startedOwnRuntime = true;
  }

  // 1. Database wrapper contracts: getDatabase, getMigrationDatabase(DB_PATH), ephemeral :memory:, URL guards
  updateConfig({ embeddingModel: "Test/model-384" });
  const db = await getDatabase();
  const migDb = await getMigrationDatabase(DB_PATH);
  assert.equal(db, migDb, "getMigrationDatabase(DB_PATH) must share default schema connection");
  assert.equal(db.engine, "postgres");

  await assert.rejects(() => getDatabase("libsql://example.com"), /Working databases must be local/);
  await assert.rejects(() => getDatabase("https://example.com"), /Working databases must be local/);

  const ephemDb = await getMigrationDatabase(":memory:");
  assert.notEqual(ephemDb.schema, db.schema);
  assert.ok(ephemDb.schema.startsWith("mem_ephem_"));
  const ephemSchema = ephemDb.schema;
  await ephemDb.run(
    `INSERT INTO sync_state (key, value, updated_at) VALUES ($1, $2, $3)`,
    ["ephem_probe", "1", Date.now()]
  );
  await ephemDb.close();
  const schemaAfterClose = await db.get(
    "SELECT 1 AS present FROM information_schema.schemata WHERE schema_name = $1",
    [ephemSchema]
  );
  assert.equal(schemaAfterClose, undefined, "ephemeral :memory: schema must be dropped on close");

  // 2. Identity CRUD
  await upsertIdentity(db, { key: "git:github.com/org/app", name: "app", primaryRemote: "github.com/org/app" });
  await registerAlias(db, { alias: "/tmp/app-worktree", identityKey: "git:github.com/org/app", kind: "path" });
  assert.equal(await lookupByCandidates(db, ["/tmp/other", "/tmp/app-worktree"]), "git:github.com/org/app");
  const identities = await listIdentities(db);
  assert.equal(identities.length, 1);
  assert.equal(identities[0].aliases[0].alias, "/tmp/app-worktree");
  await unregisterAlias(db, "/tmp/app-worktree");
  assert.equal(await lookupByCandidates(db, ["/tmp/app-worktree"]), null);
  await removeIdentity(db, "git:github.com/org/app");
  assert.equal((await listIdentities(db)).length, 0);

  // 3. Ingestion (dense prepared with code block, lexical-only, deduplication, re-ingest replacement, ingestNote)
  const docId = "doc_core_arch";
  const docPath = "docs/core-arch.md";
  const docTitle = "Core Architecture Guide";
  const docBody = [
    "# Architecture",
    "",
    "## Auth Gateway",
    "",
    "Onlyoldterm token validation and Поиск архитектурных модулей happen here.",
    "",
    "```js",
    "export async function authenticateUserToken(token) {",
    "  return token && token.startsWith('tok_');",
    "}",
    "```",
    "",
    "| Component | Responsibility |",
    "| --- | --- |",
    "| Gateway | Verifies request signatures |",
    "| Store | Persists PostgreSQL chunks |",
  ].join("\n");

  const hierarchy = buildTripleHierarchy(docBody, docId, docTitle);
  assert.ok(hierarchy.microChunks.length >= 3, "expected narrative + code_signature + table_summary micro_chunks");
  for (const mc of hierarchy.microChunks) {
    if (mc.content.includes("Onlyoldterm") || mc.retrieval_policy === "code_signature" || mc.retrieval_policy === "table_summary") {
      mc.vector = f32Buffer(unitVec384(0));
    } else {
      mc.vector = f32Buffer(unitVec384(1));
    }
  }

  const scopeA = "git:local:project-a";
  const scopeB = "git:local:project-b";

  const ingRes = await ingestDocument({
    path: docPath,
    title: docTitle,
    customDb: db,
    projectScope: scopeA,
    prepared: {
      docId,
      path: docPath,
      markdown: docBody,
      title: docTitle,
      metadata: {
        source_type: "text",
        index_state: "dense",
        embedding_provenance: { model: "Test/model-384", dimension: 384, recordedAt: Date.now() },
      },
      hierarchy,
    },
  });
  assert.equal(ingRes.docId, docId);
  assert.equal(ingRes.projectScope, scopeA);

  // Deduplication fast path + multi-scope attachment
  const dedupRes = await ingestDocument({
    content: docBody,
    type: "text",
    path: docPath,
    title: docTitle,
    customDb: db,
    generateEmbeddings: false,
    projectScope: scopeB,
  });
  assert.equal(dedupRes.deduplicated, true);
  assert.equal(dedupRes.projectScope, scopeB);

  const scopesAfterDedup = await db.all("SELECT scope_key FROM document_scopes WHERE doc_id = $1 ORDER BY scope_key", [docId]);
  assert.deepEqual(scopesAfterDedup.map(r => r.scope_key), [scopeA, scopeB]);

  // Lexical-only doc in scopeB only
  const lexDoc = await ingestDocument({
    content: "# Legacy Notes\n\nPrivate isolated deployment steps for scopeB only.",
    type: "text",
    path: "docs/scope-b-only.md",
    title: "Scope B Only",
    customDb: db,
    generateEmbeddings: false,
    projectScope: scopeB,
  });
  assert.equal(lexDoc.projectScope, scopeB);

  // Ingest Note
  const noteRes = await ingestNote({
    title: "Engine Cutover Note",
    content: "PostgreSQL engine note with uppercase Поиск term and Onlynoteonly marker.",
    kind: "decision",
    tags: ["Postgres", "Engine", "postgres"],
    customDb: db,
    generateEmbeddings: false,
    projectScope: scopeA,
  });
  assert.equal(noteRes.noteKind, "decision");
  assert.deepEqual(noteRes.tags, ["engine", "postgres"]);

  // 4. Retriever contracts & bm25Search (English, uppercase Cyrillic, scope isolation, negative fts_rank, exact non-fuzzy match)
  assert.equal(sanitizeFtsQuery("hello world!"), "hello OR world");
  assert.equal(toVectorBytes(null), null);
  assert.equal(toVectorBytes(undefined), null);

  const oldTermHits = await bm25Search(db, "Onlyoldterm", 10, [scopeA]);
  assert.ok(oldTermHits.length >= 1);
  assert.ok(oldTermHits[0].fts_rank < 0, "fts_rank must be negative for rsfFusion");
  assert.equal((await bm25Search(db, "Onlynewterm", 10, [scopeA])).length, 0, "must not fuzzy-match Onlyoldterm");

  const ruUpperHits = await bm25Search(db, "ПОИСК архитектурных", 10, [scopeA]);
  assert.ok(ruUpperHits.length >= 1, "uppercase Cyrillic FTS must match");

  const scopeBOnlyFromA = await bm25Search(db, "Private isolated", 10, [scopeA]);
  assert.equal(scopeBOnlyFromA.length, 0);
  const scopeBOnlyFromB = await bm25Search(db, "Private isolated", 10, [scopeB]);
  assert.equal(scopeBOnlyFromB.length, 1);

  const sf = scopeFilterSql([scopeA], "ds.scope_key", 1);
  assert.equal(sf.clause, "ds.scope_key = ANY($1::text[])");
  assert.deepEqual(sf.params, [[scopeA]]);

  // 5. vectorSearch: cosine similarity, scope isolation, embedding_provenance filter
  const vecHits = await vectorSearch(db, unitVec384(0), 10, 0.25, [scopeA], "Test/model-384");
  assert.ok(vecHits.length >= 1);
  assert.ok(vecHits[0].cosine_sim > 0.99);
  assert.equal(
    (await vectorSearch(db, unitVec384(0), 10, -1, [scopeA], "Wrong/model")).length,
    0,
    "mismatched embedding_provenance model must be excluded"
  );

  // 6. hybridQuery across algorithms + policyExpansion + defined_symbols
  const hyLex = await hybridQuery({
    query: "authenticateUserToken",
    limit: 5,
    customDb: db,
    generateEmbeddings: false,
    scopeKeys: [scopeA],
  });
  assert.ok(hyLex.length >= 1);
  assert.ok(
    hyLex.some(h => h.defined_symbols.includes("authenticateUserToken")),
    "graph_extractor symbols must appear in hybridQuery defined_symbols"
  );

  const hyPolicyOn = await hybridQuery({
    query: "Persists PostgreSQL chunks",
    limit: 5,
    customDb: db,
    fusionAlgorithm: "semantic_only",
    embeddingModel: "Test/model-384",
    policyExpansion: true,
    scopeKeys: [scopeA],
    _precomputedVector: unitVec384(0),
  });
  assert.ok(hyPolicyOn.some(h => h.retrieval_policy === "table_summary" && h.fragment.level === "medium"));

  const hyRrf = await hybridQuery({
    query: "Onlyoldterm",
    limit: 5,
    customDb: db,
    fusionAlgorithm: "rrf",
    embeddingModel: "Test/model-384",
    scopeKeys: [scopeA],
    _precomputedVector: unitVec384(0),
  });
  assert.ok(hyRrf.length >= 1 && hyRrf[0].rrf_score > 0);

  const hyRsf = await hybridQuery({
    query: "Onlyoldterm",
    limit: 5,
    customDb: db,
    fusionAlgorithm: "rsf",
    embeddingModel: "Test/model-384",
    scopeKeys: [scopeA],
    _precomputedVector: unitVec384(0),
  });
  assert.ok(hyRsf.length >= 1 && hyRsf[0].rsf_score > 0);

  // Check re-ingest replacement updates content & clears old tokens (with managed beforePublish hook)
  const docBodyV2 = "# Architecture\n\n## Auth Gateway\n\nOnlynewterm token validation in Postgres.";
  await ingestDocument({
    path: docPath,
    title: docTitle,
    customDb: db,
    projectScope: scopeA,
    forceReindex: true,
    beforePublish: async (tx) => {
      assert.ok(tx && tx._client, "beforePublish must receive transaction client");
    },
    prepared: {
      docId,
      path: docPath,
      markdown: docBodyV2,
      title: docTitle,
      metadata: {
        source_type: "text",
        index_state: "dense",
        embedding_provenance: { model: "Test/model-384", dimension: 384, recordedAt: Date.now() },
      },
      hierarchy: (() => {
        const h2 = buildTripleHierarchy(docBodyV2, docId, docTitle);
        for (const mc of h2.microChunks) mc.vector = f32Buffer(unitVec384(0));
        return h2;
      })(),
    },
  });
  assert.equal((await bm25Search(db, "Onlyoldterm", 10, [scopeA])).length, 0);
  assert.equal((await bm25Search(db, "Onlynewterm", 10, [scopeA])).length, 1);

  // 7. reindexEmbeddings with 4-d vectors -> updates vector BYTEA & embedding vector + creates dim-4 HNSW index
  const reindexRes = await reindexEmbeddings({
    model: "Test/model-4",
    dimension: 4,
    customDb: db,
    embedFn: async (texts) => texts.map((_, i) => new Float32Array([1, i * 0.1, 0, 0])),
  });
  assert.ok(reindexRes.reindexed >= 3);
  const idx4 = await db.get(
    "SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'idx_micro_chunks_embedding_hnsw_4'"
  );
  assert.ok(idx4, "HNSW index for 4-d vectors must be created after reindexEmbeddings");
  const vec4Hits = await vectorSearch(db, new Float32Array([1, 0, 0, 0]), 5, 0.5, [scopeA], "Test/model-4");
  assert.ok(vec4Hits.length >= 1, "vectorSearch must match newly reindexed 4-d vectors");

  // 8 & 9. knowledge_linker (legacy mode before K2 activation) + exportDocumentData starts_with(:L) check
  const linkRes = await linkFactToDocument({
    factKey: scopeA,
    factText: "PostgreSQL uses single transaction pool.",
    docId,
    startLine: 1,
    endLine: 3,
    relationType: "DOCUMENTS",
  });
  assert.ok(linkRes.linkId.startsWith("link_"));

  const linksByFact = await getLinksForFact(scopeA, "PostgreSQL uses single transaction pool.");
  assert.equal(linksByFact.length, 1);
  assert.equal(linksByFact[0].status, "needs_review");

  const linksByDoc = await getLinksForDoc(docId, [scopeA]);
  assert.equal(linksByDoc.length, 1);

  const exported = await exportDocumentData(docId, db);
  assert.equal(exported.format_version, 1);
  assert.ok(
    exported.graph_edges.some(e => e.target_id === `${docId}:L1-3` && e.relation_type === "DOCUMENTS"),
    "exportDocumentData must include line-range edge via starts_with"
  );
  assert.ok(exported.micro_chunks[0].vector.length > 0, "exported micro_chunk must encode base64 vector");

  // moveKnowledgeScope in legacy mode
  const scopeC = "git:local:project-c";
  const moved = await moveKnowledgeScope(db, scopeA, scopeC);
  assert.equal(moved.movedLinks, 1);
  assert.equal((await listAllLinks(scopeA)).length, 0);
  assert.equal((await listAllLinks(scopeC)).length, 1);

  const delLinksRes = await deleteLinksForFacts(db, scopeC, ["PostgreSQL uses single transaction pool."]);
  assert.equal(delLinksRes.deletedLinks, 1);

  // 10. rag_scope + knowledge_removal: multi-scope unlink vs purge + deleteDocument + retryBlobCleanup
  await addDocumentScope(db, docId, scopeA);
  const unlinkRes = await removeDocumentScopes(db, docId, [scopeA]);
  assert.equal(unlinkRes.unlinked, true);
  assert.equal(unlinkRes.deleted, false);

  // Unlink last remaining scope -> purge + blob cleanup
  const purgeRes = await removeDocumentScopes(db, docId, [scopeB, scopeC]);
  assert.equal(purgeRes.deleted, true);
  assert.equal(await db.get("SELECT id FROM documents WHERE id = $1", [docId]), undefined);

  const delNoteRes = await deleteDocument(noteRes.docId, db, BLOBS_DIR);
  assert.equal(delNoteRes.deleted, true);
  const blobRetry = await retryBlobCleanup(db, BLOBS_DIR);
  assert.equal(blobRetry.pending, 0);

  // 11. knowledge_schema + knowledge_recovery: K2 triggers, skip_revision_triggers, commitKnowledge fault replay, rebuildLinkProjections
  assert.equal(await hasKnowledgeSchema(db), false);
  await db.withTransaction(async (tx) => {
    await createKnowledgeSchema(tx);
  });
  assert.equal(await hasKnowledgeSchema(db), true);

  const fileName = memoryFileName("global");
  fs.writeFileSync(
    path.join(sandboxMemory, fileName),
    "# Global Memory\n\n- [2026-12-02] Initial fact <!-- id: f_pgtest123 -->\n",
    "utf8"
  );
  const stagedDoc = await ingestDocument({
    content: "# K2 Test\n\nRevision tracked content.",
    type: "text",
    path: "docs/k2-test.md",
    title: "K2 Test",
    customDb: db,
    generateEmbeddings: false,
    projectScope: "global",
  });

  // Trigger test: updating content_revision/revision automatically increments on UPDATE
  const beforeUpd = await db.get("SELECT revision FROM documents WHERE id = $1", [stagedDoc.docId]);
  await db.run("UPDATE documents SET title = $1 WHERE id = $2", ["K2 Test Updated", stagedDoc.docId]);
  const afterUpd = await db.get("SELECT revision FROM documents WHERE id = $1", [stagedDoc.docId]);
  assert.equal(afterUpd.revision, beforeUpd.revision + 1);

  // restoreKnowledgeRevisions bypasses revision bump via SET LOCAL memory.skip_revision_triggers
  await restoreKnowledgeRevisions(db, [{ id: stagedDoc.docId, revision: 7, content_revision: 3, index_revision: 2 }], [], true);
  const restoredDoc = await db.get("SELECT revision, content_revision, index_revision FROM documents WHERE id = $1", [stagedDoc.docId]);
  assert.deepEqual(restoredDoc, { revision: 7, content_revision: 3, index_revision: 2 });

  // Insert K2 link + test commitKnowledge fault injection + recoverKnowledge replay
  const kLinkId = "link_k2_001";
  await db.run(
    `INSERT INTO knowledge_links (id, fact_key, fact_text, fact_id, doc_id, relation_type, status, source_revision, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [kLinkId, "global", "Updated fact", "f_pgtest123", stagedDoc.docId, "REFERENCES", "valid", 3, Date.now()]
  );

  await assert.rejects(
    () => commitKnowledge(
      sandboxMemory,
      db,
      [{ file: fileName, content: "# Global\n- Updated fact <!-- id: f_pgtest123 -->\n" }],
      async (tx) => {
        await rebuildLinkProjections(tx);
      },
      {
        afterCommit: async () => {
          throw new Error("SIMULATED_CRASH_BEFORE_FILE_SWAP");
        },
      }
    ),
    /SIMULATED_CRASH_BEFORE_FILE_SWAP/
  );
  assert.equal(fs.existsSync(journalPath(sandboxMemory)), true, "journal must still exist right after simulated post-SQL crash");
  const recoveryRes = await recoverKnowledge(sandboxMemory, db);
  assert.equal(recoveryRes.status, "recovered");
  assert.equal(fs.existsSync(journalPath(sandboxMemory)), false, "journal must be removed after recovery");
  assert.ok(fs.readFileSync(path.join(sandboxMemory, fileName), "utf8").includes("Updated fact"));

  const projectedEdge = await db.get(
    "SELECT * FROM graph_edges WHERE source_id = $1 AND target_id = $2 AND relation_type = $3",
    [factNode("global", "f_pgtest123"), stagedDoc.docId, "REFERENCES"]
  );
  assert.ok(projectedEdge, "rebuildLinkProjections must project K2 edge to graph_edges");

  // Manual edge conflict detection in rebuildLinkProjections
  await db.run(
    "UPDATE graph_edges SET metadata_json = $1 WHERE source_id = $2 AND target_id = $3 AND relation_type = $4",
    [JSON.stringify({ manual: true }), factNode("global", "f_pgtest123"), stagedDoc.docId, "REFERENCES"]
  );
  await assert.rejects(
    () => db.withTransaction((tx) => rebuildLinkProjections(tx)),
    (err) => err?.code === "CONFLICT"
  );

  console.log("PG CORE CUTOVER TESTS PASSED");
} finally {
  await closeDatabase().catch(() => {});
  if (startedOwnRuntime) {
    await stopPgRuntime({ memoryDir: sandboxMemory }).catch(() => {});
  }
  fs.rmSync(sandbox, { recursive: true, force: true });
}

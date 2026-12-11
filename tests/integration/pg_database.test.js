import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "memory-pg-database-test-"));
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

process.env.MEMORY_DIR = sandboxMemory;
process.env.MEMORY_PG_BIN_DIR = defaultBinDir;
process.env.MEMORY_DISABLE_PERSONA_SYNC = "1";
process.env.MEMORY_DISABLE_BACKGROUND_SYNC = "1";
process.env.MEMORY_DISABLE_WEB_AUTOSTART = "1";
delete process.env.MEMORY_POSTGRES_URL;
delete process.env.MEMORY_PG_TEST_URL;

const { ensurePgRunning, stopPgRuntime } = await import("../../mcp-server/db/pg_runtime.js");
const {
  getPgDatabase,
  openPgDatabase,
  openEphemeralPgDatabase,
  closePgDatabase,
  resolveSchemaName,
  buildSchemaConnectionConfig,
} = await import("../../mcp-server/db/pg_database.js");
const {
  runPgMigrations,
  hasPgKnowledgeSchema,
  createPgKnowledgeSchema,
  LATEST_PG_SCHEMA_VERSION,
} = await import("../../mcp-server/db/pg_migrations.js");
const {
  toVectorBytes,
  bufferToVectorLiteral,
  floatArrayToVectorLiteral,
  vectorLiteralToBuffer,
  ensureVectorHnswIndex,
} = await import("../../mcp-server/db/pg_vectors.js");

function makeVec(dim, activeIndex) {
  const arr = new Float32Array(dim);
  arr[activeIndex] = 1.0;
  return arr;
}

try {
  // 1. Vector helper round-trip tests
  const f32 = new Float32Array([0.25, -0.5, 1.0]);
  const buf = toVectorBytes(f32);
  assert.equal(buf.byteLength, 12);
  const literal = bufferToVectorLiteral(buf);
  assert.equal(literal, "[0.25,-0.5,1]");
  const roundTrip = vectorLiteralToBuffer(literal);
  assert.equal(Buffer.compare(buf, roundTrip), 0);
  assert.equal(bufferToVectorLiteral(Buffer.alloc(0)), null);
  assert.equal(bufferToVectorLiteral(Buffer.from([1, 2, 3])), null);
  assert.throws(() => bufferToVectorLiteral(Buffer.from([1, 2, 3]), { strict: true }), /Invalid float32/);
  assert.throws(() => floatArrayToVectorLiteral([1, Number.NaN]), /non-finite/);

  // 2. Start one disposable PG 17.12 server and share it via MEMORY_PG_TEST_URL across isolated schemas
  const runtime = await ensurePgRunning({ memoryDir: sandboxMemory, binDir: defaultBinDir });
  process.env.MEMORY_PG_TEST_URL = runtime.connectionString;

  const dbA = await getPgDatabase(path.join(sandbox, "storeA"));
  const dbB = await getPgDatabase(path.join(sandbox, "storeB"));
  assert.notEqual(dbA.schema, dbB.schema);
  assert.equal(dbA.schema, resolveSchemaName(path.join(sandbox, "storeA")));

  // 3. Migration idempotency + INT8 parser check
  await runPgMigrations(dbA);
  const verRow = await dbA.get("SELECT MAX(version) AS v FROM schema_migrations");
  assert.equal(verRow.v, LATEST_PG_SCHEMA_VERSION);
  assert.equal(typeof verRow.v, "number");

  const nowTs = Date.now();
  await dbA.run(
    `INSERT INTO documents (id, path, blob_hash, title, checksum, toc_json, metadata_json, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    ["doc_1", "docs/arch.md", "a".repeat(64), "Architecture", "a".repeat(64), "[]", "{}", nowTs, nowTs]
  );

  // Isolated schema check: storeB must not see doc_1 in storeA
  const countA = await dbA.get("SELECT COUNT(*) AS n FROM documents");
  const countB = await dbB.get("SELECT COUNT(*) AS n FROM documents");
  assert.equal(countA.n, 1);
  assert.equal(typeof countA.n, "number");
  assert.equal(countB.n, 0);

  // BIGINT timestamp roundtrip as JS Number
  const docRow = await dbA.get("SELECT created_at FROM documents WHERE id = $1", ["doc_1"]);
  assert.equal(typeof docRow.created_at, "number");
  assert.equal(docRow.created_at, nowTs);

  // 4. Generated Russian/English FTS, pg_trgm, ltree, and 384-d pgvector HNSW query
  await dbA.run(
    `INSERT INTO document_scopes (doc_id, scope_key, created_at) VALUES ($1, $2, $3)`,
    ["doc_1", "global", nowTs]
  );
  await dbA.run(
    `INSERT INTO sections (id, doc_id, heading, breadcrumbs, content, token_count, hierarchy_path)
     VALUES ($1, $2, $3, $4, $5, $6, $7::ltree)`,
    ["sec_1", "doc_1", "Engine", "Architecture > Engine", "Поиск по базе документов PostgreSQL pgvector", 12, "root.arch.engine"]
  );

  const vec384A = floatArrayToVectorLiteral(makeVec(384, 0));
  const vec384B = floatArrayToVectorLiteral(makeVec(384, 1));
  await dbA.run(
    `INSERT INTO micro_chunks (id, section_id, doc_id, content, breadcrumbs, vector, embedding, token_count)
     VALUES ($1, $2, $3, $4, $5, $6, $7::vector, $8),
            ($9, $10, $11, $12, $13, $14, $15::vector, $16)`,
    [
      "mc_1",
      "sec_1",
      "doc_1",
      "Поиск по базе документов и памяти агента",
      "Architecture > Engine",
      Buffer.from(makeVec(384, 0).buffer),
      vec384A,
      10,
      "mc_2",
      "sec_1",
      "doc_1",
      "Completely unrelated gardening topic",
      "Other",
      Buffer.from(makeVec(384, 1).buffer),
      vec384B,
      6,
    ]
  );

  const ruHit = await dbA.get(
    `SELECT id FROM micro_chunks WHERE fts_ru @@ plainto_tsquery('russian', $1)`,
    ["поиска документам"]
  );
  assert.equal(ruHit?.id, "mc_1");

  const enHit = await dbA.get(
    `SELECT id FROM micro_chunks WHERE fts_en @@ plainto_tsquery('english', $1)`,
    ["gardens"]
  );
  assert.equal(enHit?.id, "mc_2");

  const trgmHit = await dbA.get(
    `SELECT id FROM micro_chunks WHERE word_similarity($1, content) > 0.4 ORDER BY word_similarity($1, content) DESC LIMIT 1`,
    ["память"]
  );
  assert.equal(trgmHit?.id, "mc_1");

  const vecHit = await dbA.get(
    `SELECT id, 1 - (embedding::vector(384) <=> $1::vector(384)) AS sim
     FROM micro_chunks
     WHERE embedding IS NOT NULL AND vector_dims(embedding) = 384
     ORDER BY embedding::vector(384) <=> $1::vector(384)
     LIMIT 1`,
    [vec384A]
  );
  assert.equal(vecHit?.id, "mc_1");
  assert.ok(Number(vecHit.sim) > 0.99);

  // Verify dynamic HNSW index helper for custom dimension (e.g. 768)
  const customIdx = await ensureVectorHnswIndex(dbA, "micro_chunks", "embedding", 768);
  assert.equal(customIdx, "idx_micro_chunks_embedding_hnsw_768");

  // 5. Graph nodes + weighted edges + WITH RECURSIVE 2-hop traversal
  await dbA.run(
    `INSERT INTO graph_nodes (id, scope_key, node_type, label, doc_id, metadata_json, embedding, created_at, updated_at)
     VALUES ($1, 'global', 'concept', 'PostgreSQL', $2, '{}', $3::vector, $4, $4),
            ($5, 'global', 'concept', 'pgvector', $2, '{}', $6::vector, $4, $4),
            ($7, 'global', 'concept', 'HNSW', $2, '{}', $8::vector, $4, $4)`,
    ["node:pg", "doc_1", vec384A, nowTs, "node:pgvec", vec384A, "node:hnsw", vec384B]
  );
  await dbA.run(
    `INSERT INTO graph_edges (source_id, target_id, relation_type, weight, created_at)
     VALUES ('node:pg', 'node:pgvec', 'USES', 0.9, $1),
            ('node:pgvec', 'node:hnsw', 'INDEXES_WITH', 0.8, $1)`,
    [nowTs]
  );
  const hop2 = await dbA.all(
    `WITH RECURSIVE walk AS (
       SELECT target_id AS node_id, 1 AS hop, weight AS path_weight
       FROM graph_edges
       WHERE source_id = $1
       UNION ALL
       SELECT e.target_id, w.hop + 1, w.path_weight * e.weight
       FROM graph_edges e
       JOIN walk w ON e.source_id = w.node_id
       WHERE w.hop < 2
     )
     SELECT node_id, hop, path_weight FROM walk ORDER BY hop ASC`,
    ["node:pg"]
  );
  assert.deepEqual(
    hop2.map((r) => ({ node_id: r.node_id, hop: r.hop })),
    [
      { node_id: "node:pgvec", hop: 1 },
      { node_id: "node:hnsw", hop: 2 },
    ]
  );

  // 6. Transactions: rollback, nested SAVEPOINT rollback, withDryRunTransaction, advisoryLock
  await assert.rejects(
    dbA.withTransaction(async (tx) => {
      await tx.run("INSERT INTO sync_state (key, value, updated_at) VALUES ($1, $2, $3)", ["tx_rollback", "1", nowTs]);
      throw new Error("boom");
    }),
    /boom/
  );
  assert.equal(await dbA.get("SELECT value FROM sync_state WHERE key = $1", ["tx_rollback"]), undefined);

  await dbA.withTransaction(async (tx) => {
    await tx.run("INSERT INTO sync_state (key, value, updated_at) VALUES ($1, $2, $3)", ["tx_outer", "ok", nowTs]);
    await assert.rejects(
      tx.withTransaction(async (inner) => {
        await inner.run("INSERT INTO sync_state (key, value, updated_at) VALUES ($1, $2, $3)", ["tx_inner", "no", nowTs]);
        throw new Error("inner boom");
      }),
      /inner boom/
    );
  });
  assert.equal((await dbA.get("SELECT value FROM sync_state WHERE key = $1", ["tx_outer"]))?.value, "ok");
  assert.equal(await dbA.get("SELECT value FROM sync_state WHERE key = $1", ["tx_inner"]), undefined);

  const dryRes = await dbA.withDryRunTransaction(async (tx) => {
    await tx.run("INSERT INTO sync_state (key, value, updated_at) VALUES ($1, $2, $3)", ["tx_dry", "tmp", nowTs]);
    return (await tx.get("SELECT value FROM sync_state WHERE key = $1", ["tx_dry"]))?.value;
  });
  assert.equal(dryRes, "tmp");
  assert.equal(await dbA.get("SELECT value FROM sync_state WHERE key = $1", ["tx_dry"]), undefined);

  // Advisory lock serialization across two concurrent transactions
  const events = [];
  let resolveT1Started, rejectT1Started;
  const t1Started = new Promise((res, rej) => {
    resolveT1Started = res;
    rejectT1Started = rej;
  });
  await Promise.all([
    dbA.withTransaction(
      async (tx) => {
        events.push("t1:start");
        resolveT1Started();
        await new Promise((r) => setTimeout(r, 120));
        events.push("t1:end");
      },
      { advisoryLockKey: "shared-lock-test" }
    ).catch((err) => {
      rejectT1Started(err);
      throw err;
    }),
    (async () => {
      await t1Started;
      await dbA.withTransaction(
        async () => {
          events.push("t2:start");
          events.push("t2:end");
        },
        { advisoryLockKey: "shared-lock-test" }
      );
    })(),
  ]);
  assert.deepEqual(events, ["t1:start", "t1:end", "t2:start", "t2:end"]);

  // 7. K2 schema activation + revision triggers + ON DELETE CASCADE safety
  assert.equal(await hasPgKnowledgeSchema(dbA), false);
  await dbA.withTransaction(async (tx) => {
    await createPgKnowledgeSchema(tx);
  });
  assert.equal(await hasPgKnowledgeSchema(dbA), true);
  // Idempotent second call
  await dbA.withTransaction(async (tx) => {
    await createPgKnowledgeSchema(tx);
  });

  const beforeDoc = await dbA.get("SELECT revision, content_revision, index_revision FROM documents WHERE id = $1", ["doc_1"]);
  assert.deepEqual(beforeDoc, { revision: 1, content_revision: 1, index_revision: 1 });

  // Title update bumps revision only (not content_revision)
  await dbA.run("UPDATE documents SET title = $1 WHERE id = $2", ["Architecture v2", "doc_1"]);
  const afterTitle = await dbA.get("SELECT revision, content_revision, index_revision FROM documents WHERE id = $1", ["doc_1"]);
  assert.deepEqual(afterTitle, { revision: 2, content_revision: 1, index_revision: 1 });

  // Blob/checksum update bumps both revision and content_revision
  await dbA.run("UPDATE documents SET blob_hash = $1, checksum = $1 WHERE id = $2", ["b".repeat(64), "doc_1"]);
  const afterBlob = await dbA.get("SELECT revision, content_revision, index_revision FROM documents WHERE id = $1", ["doc_1"]);
  assert.deepEqual(afterBlob, { revision: 3, content_revision: 2, index_revision: 1 });

  // Scope insert/delete bumps knowledge_scope_revisions and documents.revision
  await dbA.run("INSERT INTO document_scopes (doc_id, scope_key, created_at) VALUES ($1, $2, $3)", ["doc_1", "proj:x", nowTs]);
  const scopeRev1 = await dbA.get("SELECT generation FROM knowledge_scope_revisions WHERE scope_key = $1", ["proj:x"]);
  assert.equal(scopeRev1.generation, 1);
  await dbA.run("DELETE FROM document_scopes WHERE doc_id = $1 AND scope_key = $2", ["doc_1", "proj:x"]);
  const scopeRev2 = await dbA.get("SELECT generation FROM knowledge_scope_revisions WHERE scope_key = $1", ["proj:x"]);
  assert.equal(scopeRev2.generation, 2);

  // Micro chunk insert/delete bumps documents.revision and index_revision
  const docBeforeChunk = await dbA.get("SELECT revision, index_revision FROM documents WHERE id = $1", ["doc_1"]);
  await dbA.run(
    `INSERT INTO micro_chunks (id, section_id, doc_id, content, token_count) VALUES ($1, $2, $3, $4, $5)`,
    ["mc_3", "sec_1", "doc_1", "Extra chunk", 2]
  );
  const docAfterChunk = await dbA.get("SELECT revision, index_revision FROM documents WHERE id = $1", ["doc_1"]);
  assert.equal(docAfterChunk.revision, docBeforeChunk.revision + 1);
  assert.equal(docAfterChunk.index_revision, docBeforeChunk.index_revision + 1);

  // Full document delete cascades cleanly through sections, medium_chunks, micro_chunks, document_scopes, graph_nodes
  await dbA.run("DELETE FROM documents WHERE id = $1", ["doc_1"]);
  assert.equal((await dbA.get("SELECT COUNT(*) AS n FROM documents")).n, 0);
  assert.equal((await dbA.get("SELECT COUNT(*) AS n FROM micro_chunks")).n, 0);
  assert.equal((await dbA.get("SELECT COUNT(*) AS n FROM graph_nodes")).n, 0);

  // 8. Connection URL options stripping + ephemeral schema enforcement + savepoint release + commitUncertain
  const urlWithOptions = new URL(runtime.connectionString);
  urlWithOptions.searchParams.set("options", "-c statement_timeout=15000 -c search_path=public");
  const builtCfg = buildSchemaConnectionConfig(urlWithOptions.toString(), "mem_ephem_test01");
  assert.match(builtCfg.options, /statement_timeout=15000/);
  assert.match(builtCfg.options, /-c search_path=mem_ephem_test01,public/);
  assert.equal(new URL(builtCfg.connectionString).searchParams.has("options"), false);

  const isolatedEphem = await openPgDatabase({
    connectionString: urlWithOptions.toString(),
    schema: "mem_ephem_test01",
    max: 2,
    runMigrations: true,
    ephemeral: true,
  });
  try {
    const cur = await isolatedEphem.withDryRunTransaction(async (tx) => {
      await tx.run("INSERT INTO sync_state (key, value, updated_at) VALUES ($1, $2, $3)", ["ephem_dry", "1", nowTs]);
      return (await tx.get("SELECT current_schema() AS schema, setting AS timeout FROM pg_settings WHERE name = 'statement_timeout'"));
    });
    assert.equal(cur.schema, "mem_ephem_test01", "ephemeral schema must never be hijacked by URL ?options");
    assert.equal(await isolatedEphem.get("SELECT value FROM sync_state WHERE key = $1", ["ephem_dry"]), undefined);
  } finally {
    await isolatedEphem.close();
  }

  // Nested savepoint rollback must release the savepoint cleanly so subsequent savepoints reuse and commit.
  await dbA.withTransaction(async (tx) => {
    await assert.rejects(
      tx.withTransaction(async (sp1) => {
        await sp1.run("INSERT INTO sync_state (key, value, updated_at) VALUES ($1, $2, $3)", ["sp_fail", "1", nowTs]);
        throw new Error("sp1 abort");
      }),
      /sp1 abort/
    );
    await tx.run("INSERT INTO sync_state (key, value, updated_at) VALUES ($1, $2, $3)", ["sp_after_ok", "1", nowTs]);
  });
  assert.equal((await dbA.get("SELECT value FROM sync_state WHERE key = $1", ["sp_after_ok"]))?.value, "1");

  // Failed COMMIT after PG already committed sets commitUncertain = true and preserves knowledge journal
  await assert.rejects(
    dbA.withTransaction(async (tx) => {
      const origQuery = tx._client.query.bind(tx._client);
      tx._client.query = async (sqlText, params) => {
        if (typeof sqlText === "string" && sqlText.trim().toUpperCase() === "COMMIT") {
          await origQuery(sqlText, params);
          throw new Error("Simulated socket drop after COMMIT");
        }
        return origQuery(sqlText, params);
      };
      await tx.run(
        "INSERT INTO sync_state (key, value, updated_at) VALUES ($1, $2, $3) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at",
        ["uncertain_commit_key", "committed", nowTs]
      );
    }),
    (err) => err?.commitUncertain === true && /Simulated socket drop/.test(err.message)
  );
  assert.equal((await dbA.get("SELECT value FROM sync_state WHERE key = $1", ["uncertain_commit_key"]))?.value, "committed");

  // M2 regressions: poisoned savepoint cleanup, simulated ROLLBACK on COMMIT, dry-run rollback failure, checked-out error
  await assert.rejects(
    dbA.withTransaction(async (tx) => {
      const origQuery = tx._client.query.bind(tx._client);
      tx._client.query = async (sqlText, params) => {
        if (typeof sqlText === "string" && sqlText.trim().toUpperCase().startsWith("ROLLBACK TO SAVEPOINT")) {
          throw new Error("Simulated savepoint cleanup failure");
        }
        return origQuery(sqlText, params);
      };
      try {
        await tx.withTransaction(async () => {
          throw new Error("inner work fail");
        });
      } catch {
        // Caller intentionally catches inner error; poisoned outer tx must still refuse COMMIT.
      }
      await tx.run("INSERT INTO sync_state (key, value, updated_at) VALUES ($1, $2, $3)", ["poisoned_commit_key", "bad", nowTs]);
    }),
    /poisoned|Simulated savepoint cleanup failure/i
  );
  assert.equal(await dbA.get("SELECT value FROM sync_state WHERE key = $1", ["poisoned_commit_key"]), undefined);

  await assert.rejects(
    dbA.withTransaction(async (tx) => {
      const origQuery = tx._client.query.bind(tx._client);
      tx._client.query = async (sqlText, params) => {
        if (typeof sqlText === "string" && sqlText.trim().toUpperCase() === "COMMIT") {
          await origQuery("ROLLBACK");
          return { command: "ROLLBACK", rows: [], rowCount: null };
        }
        return origQuery(sqlText, params);
      };
      await tx.run("INSERT INTO sync_state (key, value, updated_at) VALUES ($1, $2, $3)", ["noncommit_rb_key", "nope", nowTs]);
    }),
    (err) => err?.commitUncertain !== true && /did not commit/i.test(err.message)
  );
  assert.equal(await dbA.get("SELECT value FROM sync_state WHERE key = $1", ["noncommit_rb_key"]), undefined);

  await assert.rejects(
    dbA.withDryRunTransaction(async (tx) => {
      const origQuery = tx._client.query.bind(tx._client);
      tx._client.query = async (sqlText, params) => {
        if (typeof sqlText === "string" && sqlText.trim().toUpperCase() === "ROLLBACK") {
          await origQuery(sqlText, params);
          throw new Error("Simulated dry-run rollback error");
        }
        return origQuery(sqlText, params);
      };
      return "ok";
    }),
    /Simulated dry-run rollback error/
  );

  await assert.rejects(
    dbA.withTransaction(async (tx) => {
      tx._client.emit("error", new Error("Simulated checked-out client socket error"));
      return "should-not-succeed";
    }),
    /Simulated checked-out client socket error/
  );

  // M2: dry-run must reject when callback catches a poisoned nested savepoint error even if outer ROLLBACK succeeds
  await assert.rejects(
    dbA.withDryRunTransaction(async (tx) => {
      const origQuery = tx._client.query.bind(tx._client);
      tx._client.query = async (sqlText, params) => {
        if (typeof sqlText === "string" && sqlText.trim().toUpperCase().startsWith("ROLLBACK TO SAVEPOINT")) {
          throw new Error("Simulated dry-run savepoint cleanup failure");
        }
        return origQuery(sqlText, params);
      };
      try {
        await tx.withTransaction(async () => {
          throw new Error("inner dry-run work fail");
        });
      } catch {
        // Caller catches inner failure; poisoned dry-run tx must still reject instead of returning success.
      }
      return "should-not-succeed";
    }),
    /poisoned/i
  );

  // Critical #1: openEphemeralPgDatabase automatically enforces non-superuser ephemeral role + search_path without public
  await dbA.exec('CREATE TABLE IF NOT EXISTS "public"."_crit1_probe" (id INTEGER)');
  const isoRoleDb = await openEphemeralPgDatabase({ runMigrations: true });
  try {
    assert.ok(isoRoleDb._ephemeralRole, "openEphemeralPgDatabase must provision a restricted ephemeral role");
    await dbA.exec(`REVOKE ALL ON "${dbA.schema}"."documents" FROM PUBLIC`);
    await dbA.exec('REVOKE ALL ON "public"."_crit1_probe" FROM PUBLIC');
    await isoRoleDb.withDryRunTransaction(async (tx) => {
      const who = await tx.get("SELECT current_user AS u, current_setting('search_path') AS sp");
      assert.equal(who.u, isoRoleDb._ephemeralRole);
      assert.equal(/\bpublic\b/i.test(String(who.sp || "")), false, `Ephemeral search_path must exclude public: ${who.sp}`);
      const roleRow = await tx.get("SELECT rolsuper FROM pg_roles WHERE rolname = current_user");
      assert.equal(roleRow?.rolsuper, false, "Ephemeral role must NOT be superuser");
      await createPgKnowledgeSchema(tx);
      await tx.run(`DELETE FROM "${isoRoleDb.schema}"."documents"`);
      await assert.rejects(
        tx.withTransaction(() => tx.run(`DELETE FROM "${dbA.schema}"."documents"`)),
        (e) => e?.code === "42501"
      );
      await assert.rejects(
        tx.withTransaction(() => tx.run('DELETE FROM "public"."_crit1_probe"')),
        (e) => e?.code === "42501"
      );
    });
  } finally {
    await isoRoleDb.close().catch(() => {});
    await dbA.exec('DROP TABLE IF EXISTS "public"."_crit1_probe"').catch(() => {});
  }

  // H1: uncertain commit preserves .knowledge-journal.json & advisory-locked recovery serializes behind delayed commit
  const { commitKnowledge, recoverKnowledgeWithDb, prepareKnowledge, journalPath } = await import(
    "../../mcp-server/storage/knowledge_recovery.js"
  );
  const { sha256, captureLocal, replaceLocal } = await import("../../mcp-server/admin/full_snapshot.js");
  const { getConfig } = await import("../../mcp-server/config/config_manager.js");
  await createPgKnowledgeSchema(dbA);
  const h1Dir = path.join(sandbox, "h1-recovery");
  fs.mkdirSync(h1Dir, { recursive: true });
  fs.writeFileSync(path.join(h1Dir, "global.md"), "# Initial\n", "utf8");

  await assert.rejects(
    commitKnowledge(
      h1Dir,
      dbA,
      [{ file: "global.md", content: "# Uncertain Committed\n" }],
      async (tx) => {
        const origQuery = tx._client.query.bind(tx._client);
        tx._client.query = async (sqlText, params) => {
          if (typeof sqlText === "string" && sqlText.trim().toUpperCase() === "COMMIT") {
            await origQuery(sqlText, params);
            throw new Error("Simulated delayed drop after COMMIT");
          }
          return origQuery(sqlText, params);
        };
      }
    ),
    (err) => err?.commitUncertain === true
  );
  assert.equal(fs.existsSync(journalPath(h1Dir)), true, "commitUncertain must NEVER delete .knowledge-journal.json");
  const recH1 = await recoverKnowledgeWithDb(h1Dir, dbA);
  assert.equal(recH1?.status, "recovered");
  assert.equal(fs.readFileSync(path.join(h1Dir, "global.md"), "utf8"), "# Uncertain Committed\n");

  const delayedPrepared = prepareKnowledge(
    h1Dir,
    [{ file: "global.md", content: "# Serialized Delayed Commit\n" }],
    { engine: "postgres", schema: dbA.schema }
  );
  let resolveLocked1, rejectLocked1;
  const locked1 = new Promise((res, rej) => {
    resolveLocked1 = res;
    rejectLocked1 = rej;
  });
  const delayedPromise = dbA.withTransaction(async (tx) => {
    await tx.advisoryLock("memory_agent:knowledge_commit");
    resolveLocked1();
    await new Promise((r) => setTimeout(r, 250));
    await tx.run(
      "INSERT INTO knowledge_operations (id, journal_hash, committed_at) VALUES ($1, $2, $3)",
      [delayedPrepared.journal.id, sha256(delayedPrepared.bytes), Date.now()]
    );
  }).catch((err) => {
    rejectLocked1(err);
    throw err;
  });
  await locked1;
  const recDelayed = await recoverKnowledgeWithDb(h1Dir, dbA);
  await delayedPromise;
  assert.equal(recDelayed?.status, "recovered", "recoverKnowledgeWithDb must wait on advisory lock instead of prematurely discarding");
  assert.equal(fs.readFileSync(path.join(h1Dir, "global.md"), "utf8"), "# Serialized Delayed Commit\n");

  // H1 (first K2 activation race + foreign-schema/engine guard + pre-K2 Notebook atomicity)
  const h1FirstDb = await openPgDatabase({
    connectionString: runtime.connectionString,
    schema: `mem_h1_first_${Date.now().toString(16)}`,
    runMigrations: true,
  });
  const h1FirstDir = path.join(sandbox, "h1-first-k2");
  const h1FirstBlobs = path.join(h1FirstDir, "blobs");
  fs.mkdirSync(h1FirstBlobs, { recursive: true });
  fs.writeFileSync(path.join(h1FirstDir, "global.md"), "# Initial Pre-K2\n", "utf8");
  try {
    const preK2Cap = await captureLocal(h1FirstDb, h1FirstDir, h1FirstBlobs, getConfig());
    preK2Cap.notebooks = [{ file: "global.md", content: "# Should Not Write On Rollback\n" }];
    await assert.rejects(
      replaceLocal(
        {
          ...preK2Cap,
          tables: {
            ...preK2Cap.tables,
            sync_state: undefined,
          },
        },
        h1FirstDb,
        h1FirstDir,
        h1FirstBlobs,
        "marker-bad-pre-k2",
        null,
        { ...getConfig(), __unused: 1 }
      ).catch(async () => {
        // Trigger COMMIT failure via db wrapper on real payload
        throw new Error("skip");
      })
    );
    const origPreCommit = h1FirstDb.pool.connect.bind(h1FirstDb.pool);
    h1FirstDb.pool.connect = async () => {
      const c = await origPreCommit();
      const q = c.query.bind(c);
      c.query = async (sqlText, params) => {
        if (typeof sqlText === "string" && sqlText.trim().toUpperCase() === "COMMIT") {
          throw new Error("Simulated pre-K2 commit failure");
        }
        return q(sqlText, params);
      };
      return c;
    };
    await assert.rejects(
      replaceLocal(preK2Cap, h1FirstDb, h1FirstDir, h1FirstBlobs, "marker-prek2-fail", null, getConfig()),
      /Simulated pre-K2 commit failure/
    );
    h1FirstDb.pool.connect = origPreCommit;
    assert.equal(
      fs.readFileSync(path.join(h1FirstDir, "global.md"), "utf8"),
      "# Initial Pre-K2\n",
      "pre-K2 replaceLocal must never touch Notebook files before SQL COMMIT"
    );

    const foreignSchemaPrep = prepareKnowledge(
      h1FirstDir,
      [{ file: "global.md", content: "# Foreign Schema\n" }],
      { engine: "postgres", schema: "mem_other_schema_999" }
    );
    assert.ok(foreignSchemaPrep.journal.id);
    await assert.rejects(recoverKnowledgeWithDb(h1FirstDir, h1FirstDb), /belongs to schema|RECOVERY_REQUIRED/i);
    assert.equal(fs.existsSync(journalPath(h1FirstDir)), true, "Foreign-schema journal must be preserved");
    fs.unlinkSync(journalPath(h1FirstDir));

    prepareKnowledge(h1FirstDir, [{ file: "global.md", content: "# Foreign Engine\n" }], { engine: "sqlite" });
    await assert.rejects(recoverKnowledgeWithDb(h1FirstDir, h1FirstDb), /belongs to engine|RECOVERY_REQUIRED/i);
    assert.equal(fs.existsSync(journalPath(h1FirstDir)), true, "Foreign-engine journal must be preserved");
    fs.unlinkSync(journalPath(h1FirstDir));

    const firstK2Prep = prepareKnowledge(
      h1FirstDir,
      [{ file: "global.md", content: "# First K2 Activation\n" }],
      { engine: "postgres", schema: h1FirstDb.schema }
    );
    let resolveLocked2, rejectLocked2;
    const locked2 = new Promise((res, rej) => {
      resolveLocked2 = res;
      rejectLocked2 = rej;
    });
    const firstK2Delayed = h1FirstDb.withTransaction(async (tx) => {
      await tx.advisoryLock("memory_agent:knowledge_commit");
      resolveLocked2();
      await new Promise((r) => setTimeout(r, 250));
      await createPgKnowledgeSchema(tx);
      await tx.run(
        `INSERT INTO "${h1FirstDb.schema}"."knowledge_operations" (id, journal_hash, committed_at) VALUES ($1, $2, $3)`,
        [firstK2Prep.journal.id, sha256(firstK2Prep.bytes), Date.now()]
      );
    }).catch((err) => {
      rejectLocked2(err);
      throw err;
    });
    await locked2;
    const recFirstK2 = await recoverKnowledgeWithDb(h1FirstDir, h1FirstDb);
    await firstK2Delayed;
    assert.equal(recFirstK2?.status, "recovered", "recoverKnowledgeWithDb must lock BEFORE checking hasKnowledgeSchema on first K2 activation");
    assert.equal(fs.readFileSync(path.join(h1FirstDir, "global.md"), "utf8"), "# First K2 Activation\n");
  } finally {
    await h1FirstDb.close().catch(() => {});
  }

  console.log(
    "PASS pg_database: vector round-trip, schema isolation, INT8 parser, PG migrations, Russian/English FTS, pg_trgm, ltree, 384-d HNSW, recursive graph, nested savepoints, dry-run rollback, advisory locks, K2 triggers, search_path guard & commitUncertain."
  );
} finally {
  delete process.env.MEMORY_PG_TEST_URL;
  await closePgDatabase().catch(() => {});
  await stopPgRuntime({ memoryDir: sandboxMemory, binDir: defaultBinDir }).catch(() => {});
  fs.rmSync(sandbox, { recursive: true, force: true });
}

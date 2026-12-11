import { readFileSync, writeFileSync, existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { join, resolve } from "node:path";
import { getDatabase, BLOBS_DIR } from "../db/database.js";
import { readBlob, saveBlob } from "../storage/blob_store.js";
import { ensureExportsDir } from "../ingest/exporter.js";
import { realResolve, isWithin } from "../security/path_guard.js";
import { toVectorBytes } from "../retrieval/retriever.js";
import { safeGunzip } from "../storage/blob_store.js";
import { MEMORY_DIR } from "../memory.js";
import { withSnapshotLock } from "../storage/snapshot_lock.js";
import { hasKnowledgeSchema, createKnowledgeSchema, restoreKnowledgeRevisions, rebuildLinkProjections } from "../storage/knowledge_schema.js";
import {
  encodeRows,
  isValidInt64Value,
  TABLES,
  TABLES_V2,
  validatePgExtensions,
  assertValidFloat32Base64,
  sha256,
  canonical,
} from "./full_snapshot.js";
import { safeJsonStringify } from "../db/pg_database.js";
import { bufferToVectorLiteral, vectorLiteralToBuffer, ensureVectorHnswIndex } from "../db/pg_vectors.js";
import { randomUUID } from "node:crypto";
import { assertRagHistoryAccess, HISTORY_COLUMNS, historyError, historyState, publishRagChanges, rebaseRagContentRevisions } from "../storage/knowledge_history.js";
import { insertHistorySnapshot, validateHistorySnapshot } from "../storage/knowledge_history_snapshot.js";

function isSamePath(a, b) {
  const ra = resolve(String(a || ""));
  const rb = resolve(String(b || ""));
  return process.platform === "win32" ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

function normalizeSnapshotBigInts(rows) {
  return rows.map((row) =>
    Object.fromEntries(
      Object.entries(row).map(([k, v]) => {
        if (typeof v === "bigint") {
          const asNum = Number(v);
          return [k, Number.isSafeInteger(asNum) ? asNum : v.toString()];
        }
        return [k, v];
      })
    )
  );
}

const ALLOWED_SNAPSHOT_DIRS = new Set();

export function registerSnapshotDir(dir) {
  ALLOWED_SNAPSHOT_DIRS.add(realResolve(dir));
}

export function validateSnapshotPath(pathStr, isExport = false) {
  if (typeof pathStr !== "string" || !pathStr.trim()) {
    throw new Error("Snapshot path cannot be empty.");
  }
  // realResolve follows symlinks/junctions, so a link inside the exports dir
  // cannot be used to escape the allowlist.
  const resolved = realResolve(pathStr.trim());
  if (!resolved.endsWith(".json") && !resolved.endsWith(".json.gz")) {
    throw new Error(`Invalid snapshot file extension for path '${pathStr}'. Path must end with .json or .json.gz`);
  }
  if (!isExport && !existsSync(resolved)) {
    throw new Error(`Snapshot file not found: ${pathStr}`);
  }
  if (ALLOWED_SNAPSHOT_DIRS.size > 0) {
    const allowed = [...ALLOWED_SNAPSHOT_DIRS].some((dir) => isWithin(resolved, dir));
    if (!allowed) {
      throw new Error(`Snapshot path '${pathStr}' is outside the allowed directories.`);
    }
  }
  return resolved;
}

export function listAvailableSnapshots() {
  const exportsDir = ensureExportsDir();
  if (!existsSync(exportsDir)) return [];

  const files = readdirSync(exportsDir);
  const snapshotFiles = [];

  for (const f of files) {
    if (f.endsWith(".json") || f.endsWith(".json.gz")) {
      const fullPath = join(exportsDir, f);
      try {
        const st = statSync(fullPath);
        if (st.isFile()) {
          snapshotFiles.push({
            name: f,
            path: fullPath,
            sizeBytes: st.size,
            sizeMB: Number((st.size / (1024 * 1024)).toFixed(2)),
            mtime: st.mtime,
            dateStr: st.mtime.toISOString().substring(0, 16).replace("T", " "),
          });
        }
      } catch {}
    }
  }

  snapshotFiles.sort((a, b) => b.mtime - a.mtime);
  return snapshotFiles;
}

export async function exportSnapshot({ customDb = null, customBlobDir = null, outputPath = null } = {}) {
  if (!customDb && (!customBlobDir || isSamePath(customBlobDir, BLOBS_DIR))) {
    const { ragMaintenanceRequest } = await import("../services/rag_maintenance_service.js");
    const record = await ragMaintenanceRequest({ action: "export" });
    const { data } = await ragMaintenanceRequest({ action: "download", snapshotId: record.snapshotId });
    const bytes = Buffer.from(data, "base64");
    const snapshot = JSON.parse(safeGunzip(bytes).toString("utf8"));
    if (outputPath) {
      const file = validateSnapshotPath(outputPath, true);
      writeFileSync(file, file.endsWith(".gz") ? bytes : JSON.stringify(snapshot, null, 2), { flag: "wx" });
      return { snapshot, outputPath: file, snapshotId: record.snapshotId };
    }
    return { snapshot, outputPath: record.outputPath, snapshotId: record.snapshotId };
  }
  return withSnapshotLock(MEMORY_DIR, () => exportSnapshotLocked({ customDb, customBlobDir: customBlobDir || BLOBS_DIR, outputPath }));
}

async function exportSnapshotLocked({ customDb = null, customBlobDir = BLOBS_DIR, outputPath = null } = {}) {
  const db = customDb || (await getDatabase());
  const readConsistent = async (exec) => {
    const modern = await hasKnowledgeSchema(exec);
    const meta = await historyState(exec);
    const history = meta ? {
      meta: encodeRows([meta])[0],
      events: encodeRows(await exec.all(`SELECT ${HISTORY_COLUMNS.join(',')} FROM knowledge_history WHERE entity IN ('document', 'scope')`)),
    } : null;
    const layout = modern ? TABLES_V2 : TABLES;

    const documents = normalizeSnapshotBigInts(await exec.all(`SELECT ${layout.documents.join(",")} FROM documents`));
    const sections = normalizeSnapshotBigInts(await exec.all(`SELECT ${layout.sections.join(",")} FROM sections`));
    const mediumChunks = normalizeSnapshotBigInts(await exec.all(`SELECT ${layout.medium_chunks.join(",")} FROM medium_chunks`));
    const rawMicroChunks = await exec.all(`SELECT ${layout.micro_chunks.join(",")} FROM micro_chunks`);
    const graphEdges = normalizeSnapshotBigInts(await exec.all(`SELECT ${layout.graph_edges.join(",")} FROM graph_edges`));
    const knowledgeLinks = normalizeSnapshotBigInts(await exec.all(`SELECT ${layout.knowledge_links.join(",")} FROM knowledge_links`));
    const documentScopes = normalizeSnapshotBigInts(await exec.all(`SELECT ${layout.document_scopes.join(",")} FROM document_scopes`));
    const scopeRevisions = modern
      ? normalizeSnapshotBigInts(
          await exec.all(`SELECT ${TABLES_V2.knowledge_scope_revisions.join(",")} FROM knowledge_scope_revisions`)
        )
      : null;
    const rawNodes = await exec.all(
      "SELECT id, scope_key, node_type, label, doc_id, metadata_json, embedding::text AS embedding, created_at, updated_at FROM graph_nodes"
    );
    const rawHierarchy = await exec.all(
      "SELECT id, hierarchy_path::text AS hierarchy_path FROM sections WHERE hierarchy_path IS NOT NULL"
    );
    const rawWeights = await exec.all(
      "SELECT source_id, target_id, relation_type, weight FROM graph_edges WHERE weight IS NOT NULL AND weight <> 1.0"
    );
    const rawChunkBreadcrumbs = await exec.all(
      `SELECT m.id, m.breadcrumbs
       FROM micro_chunks m
       LEFT JOIN sections s ON s.id = m.section_id
       WHERE m.breadcrumbs IS DISTINCT FROM COALESCE(s.breadcrumbs, '')`
    );
    const rawChunkEmbRows = await exec.all(
      "SELECT id, vector, embedding::text AS embedding FROM micro_chunks WHERE embedding IS NOT NULL OR octet_length(vector) > 0"
    );
    return {
      modern,
      history,
      documents,
      sections,
      mediumChunks,
      rawMicroChunks,
      graphEdges,
      knowledgeLinks,
      documentScopes,
      scopeRevisions,
      rawNodes,
      rawHierarchy,
      rawWeights,
      rawChunkBreadcrumbs,
      rawChunkEmbRows,
    };
  };

  const {
    modern,
    history,
    documents,
    sections,
    mediumChunks,
    rawMicroChunks,
    graphEdges,
    knowledgeLinks,
    documentScopes,
    scopeRevisions,
    rawNodes,
    rawHierarchy,
    rawWeights,
    rawChunkBreadcrumbs,
    rawChunkEmbRows,
  } = db._client
    ? await readConsistent(db)
    : await db.withTransaction(readConsistent, { isolation: "REPEATABLE READ" });

  const rawChunkEmbeddings = [];
  for (const row of rawChunkEmbRows) {
    const vecLit = bufferToVectorLiteral(row.vector);
    const embLit = row.embedding ? bufferToVectorLiteral(vectorLiteralToBuffer(row.embedding)) : null;
    if (vecLit !== embLit) {
      rawChunkEmbeddings.push({ id: row.id, embedding: row.embedding ?? null });
    }
  }
  const pgExt = {};
  if (rawNodes.length) pgExt.graph_nodes = encodeRows(rawNodes);
  if (rawHierarchy.length) pgExt.section_hierarchy_paths = encodeRows(rawHierarchy);
  if (rawWeights.length) pgExt.graph_edge_weights = encodeRows(rawWeights);
  if (rawChunkBreadcrumbs.length) pgExt.micro_chunk_breadcrumbs = encodeRows(rawChunkBreadcrumbs);
  if (rawChunkEmbeddings.length) pgExt.micro_chunk_embeddings = encodeRows(rawChunkEmbeddings);

  const microChunks = normalizeSnapshotBigInts(rawMicroChunks.map((mc) => {
    let vecBase64 = "";
    const vecBytes = toVectorBytes(mc.vector);
    if (vecBytes && vecBytes.byteLength) {
      vecBase64 = Buffer.from(vecBytes.buffer, vecBytes.byteOffset, vecBytes.byteLength).toString("base64");
    }
    return {
      ...mc,
      vector: vecBase64,
    };
  }));

  const uniqueBlobHashes = [...new Set([...documents, ...(history?.events.filter(row => row.blob_hash) || [])].map(row => row.blob_hash))];
  const blobs = [];
  for (const hash of uniqueBlobHashes) {
    if (!hash || !/^[a-f0-9]{64}$/.test(hash)) {
      throw new Error(`Invalid document blob_hash during snapshot export: ${hash}`);
    }
    const content = await readBlob(hash, customBlobDir);
    if (sha256(content) !== hash) {
      throw new Error(`Corrupt blob ${hash} during snapshot export`);
    }
    blobs.push({ hash, content });
  }

  const snapshot = {
    version: history ? 5 : modern ? 4 : 3,
    created_at: new Date().toISOString(),
    documents,
    sections,
    medium_chunks: mediumChunks,
    micro_chunks: microChunks,
    graph_edges: graphEdges,
    knowledge_links: knowledgeLinks,
    document_scopes: documentScopes,
    blobs,
  };
  if (snapshot.version >= 4) {
    snapshot.knowledge_scope_revisions = scopeRevisions || [];
    // RAG-only imports never replay Notebook journal operations.
  }
  if (history) snapshot.history = history;
  if (Object.keys(pgExt).length) {
    snapshot.pg_extensions = pgExt;
  }

  const jsonStr = safeJsonStringify(snapshot, 2);
  const targetPath = outputPath
    ? validateSnapshotPath(outputPath, true)
    : join(ensureExportsDir(), `rag_snapshot_${Date.now()}.json.gz`);

  if (targetPath.endsWith(".gz")) {
    const gzipped = gzipSync(Buffer.from(jsonStr, "utf-8"));
    writeFileSync(targetPath, gzipped);
  } else {
    writeFileSync(targetPath, jsonStr, "utf-8");
  }

  return { snapshot, outputPath: targetPath };
}

export async function importSnapshot({ customDb = null, customBlobDir = null, snapshotPathOrData } = {}) {
  if (!customDb && (!customBlobDir || isSamePath(customBlobDir, BLOBS_DIR))) {
    const { ragMaintenanceRequest, stageRagFile } = await import("../services/rag_maintenance_service.js");
    const staged =
      typeof snapshotPathOrData === "string"
        ? await stageRagFile(snapshotPathOrData)
        : await ragMaintenanceRequest({
            action: "stage",
            fileName: "legacy-input.json",
            data: Buffer.from(safeJsonStringify(snapshotPathOrData)).toString("base64"),
          });
    const fields = { operation: "import", snapshotId: staged.snapshotId, mode: "merge" };
    const preview = await ragMaintenanceRequest({ action: "preview", ...fields });
    const result = await ragMaintenanceRequest({ action: "apply", ...fields, previewToken: preview.previewToken, confirm: true });
    return {
      ...result,
      ...Object.fromEntries(
        ["documents", "sections", "medium_chunks", "micro_chunks", "graph_edges", "knowledge_links", "document_scopes", "blobs"].map(
          (key) => [key, staged.counts[key] || 0]
        )
      ),
    };
  }
  return withSnapshotLock(MEMORY_DIR, () => importSnapshotLocked({ customDb, customBlobDir: customBlobDir || BLOBS_DIR, snapshotPathOrData }));
}

async function importSnapshotLocked({ customDb = null, customBlobDir = BLOBS_DIR, snapshotPathOrData } = {}) {
  const db = customDb || (await getDatabase());
  let snapshot;

  if (typeof snapshotPathOrData === "string") {
    const validPath = validateSnapshotPath(snapshotPathOrData, false);
    const raw = readFileSync(validPath);
    if (validPath.endsWith(".gz")) {
      const decompressed = safeGunzip(raw);
      snapshot = JSON.parse(decompressed.toString("utf-8"));
    } else {
      snapshot = JSON.parse(raw.toString("utf-8"));
    }
  } else {
    snapshot = snapshotPathOrData;
  }

  if (!snapshot || ![1, 2, 3, 4, 5].includes(snapshot.version)) {
    throw new Error("Invalid snapshot format");
  }
  if (snapshot.blobs !== undefined && !Array.isArray(snapshot.blobs)) {
    throw new Error("Invalid snapshot blobs section");
  }
  const blobMap = new Map();
  for (const b of snapshot.blobs || []) {
    if (!b || typeof b !== "object" || typeof b.content !== "string") {
      throw new Error("Invalid snapshot blob entry");
    }
    const actual = sha256(b.content);
    if (b.hash !== undefined && b.hash !== null) {
      if (typeof b.hash !== "string" || !/^[a-f0-9]{64}$/.test(b.hash) || b.hash !== actual) {
        throw new Error(`Blob integrity check failed for ${b.hash}`);
      }
    }
    blobMap.set(actual, b.content);
  }
  for (const d of snapshot.documents || []) {
    if (!d || typeof d !== "object" || typeof d.blob_hash !== "string" || !/^[a-f0-9]{64}$/.test(d.blob_hash)) {
      throw new Error(`Invalid document blob_hash for ${d?.id || d?.path || "unknown"}`);
    }
    if (!blobMap.has(d.blob_hash)) {
      let existingContent;
      try {
        existingContent = await readBlob(d.blob_hash, customBlobDir);
      } catch {
        throw new Error(`Missing blob ${d.blob_hash} for imported document ${d.id || d.path || ""}`);
      }
      if (sha256(existingContent) !== d.blob_hash) {
        throw new Error(`Corrupt local blob ${d.blob_hash} for imported document ${d.id || d.path || ""}`);
      }
    }
  }
  if (snapshot.version >= 3) {
    if (!Array.isArray(snapshot.document_scopes)) {
      throw new Error("Incomplete modern snapshot: missing document_scopes");
    }
    const scopedDocs = new Set();
    for (const sc of snapshot.document_scopes) {
      if (!sc || typeof sc !== "object" || typeof sc.doc_id !== "string" || !sc.doc_id || typeof sc.scope_key !== "string" || !sc.scope_key) {
        throw new Error("Invalid document_scopes entry in modern snapshot");
      }
      scopedDocs.add(sc.doc_id);
    }
    for (const d of snapshot.documents || []) {
      if (!scopedDocs.has(d.id)) {
        throw new Error(`Modern snapshot document ${d.id} has no explicit scope`);
      }
    }
  }
  if (snapshot.version >= 4) {
    if (!Array.isArray(snapshot.documents) || !Array.isArray(snapshot.knowledge_links)) {
      throw new Error("Incomplete K2 snapshot");
    }
    for (const doc of snapshot.documents) {
      if (["revision", "content_revision", "index_revision"].some((key) => !isValidInt64Value(doc[key]) || BigInt(doc[key]) < 1n)) {
        throw new Error("Invalid document revision");
      }
    }
    for (const link of snapshot.knowledge_links) {
      if (
        !["valid", "needs_review", "orphaned"].includes(link.status) ||
        !isValidInt64Value(link.revision) ||
        BigInt(link.revision) < 1n ||
        (link.source_revision !== null && (!isValidInt64Value(link.source_revision) || BigInt(link.source_revision) < 1n)) ||
        (link.fact_id !== null && typeof link.fact_id !== "string")
      ) {
        throw new Error("Invalid link state");
      }
    }
  }
  const history = snapshot.version === 5 ? validateHistorySnapshot(snapshot.history, new Set(blobMap.keys()), { ragOnly: true }) : null;
  if (snapshot.version < 5 && snapshot.history !== undefined) throw historyError('INVALID', 'History requires RAG snapshot version 5.');
  const active = await historyState(db);
  if (history && !active) throw historyError('MIGRATION_REQUIRED', 'Activate knowledge history before importing RAG history.');
  for (const mc of snapshot.micro_chunks || []) {
    if (mc?.vector !== undefined && mc?.vector !== null && mc.vector !== "") {
      assertValidFloat32Base64(mc.vector, "micro_chunks.vector");
    }
  }
  if (snapshot.pg_extensions !== undefined) {
    const docIds = new Set((snapshot.documents || []).map((d) => d.id));
    const secIds = new Set((snapshot.sections || []).map((s) => s.id));
    const microIds = new Set((snapshot.micro_chunks || []).map((m) => m.id));
    const edgeKeys = new Set((snapshot.graph_edges || []).map((e) => canonical([e.source_id, e.target_id, e.relation_type])));
    validatePgExtensions(snapshot.pg_extensions, { docIds, secIds, microIds, edgeKeys });
  }

  // 1. Restore Blobs
  let blobCount = 0;
  if (Array.isArray(snapshot.blobs)) {
    for (const b of snapshot.blobs) {
      if (typeof b?.content === "string") {
        await saveBlob(b.content, customBlobDir);
        blobCount++;
      }
    }
  }

  // 2. Database Inserts
  const insertDocSql = `
    INSERT INTO documents (id, path, blob_hash, title, checksum, toc_json, metadata_json, created_at, updated_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
    ON CONFLICT(id) DO UPDATE SET
      path=EXCLUDED.path,
      blob_hash=EXCLUDED.blob_hash,
      title=EXCLUDED.title,
      checksum=EXCLUDED.checksum,
      toc_json=EXCLUDED.toc_json,
      metadata_json=EXCLUDED.metadata_json,
      updated_at=EXCLUDED.updated_at
  `;

  const insertSectionSql = `
    INSERT INTO sections (id, doc_id, heading, breadcrumbs, content, token_count)
    VALUES ($1, $2, $3, $4, $5, $6)
    ON CONFLICT(id) DO UPDATE SET
      heading=EXCLUDED.heading,
      breadcrumbs=EXCLUDED.breadcrumbs,
      content=EXCLUDED.content,
      token_count=EXCLUDED.token_count
  `;

  const insertMediumSql = `
    INSERT INTO medium_chunks (id, section_id, doc_id, content, block_type, token_count, created_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7)
    ON CONFLICT(id) DO UPDATE SET
      content=EXCLUDED.content,
      block_type=EXCLUDED.block_type,
      token_count=EXCLUDED.token_count
  `;

  const insertChunkSql = `
    INSERT INTO micro_chunks (id, section_id, doc_id, content, vector, embedding, breadcrumbs, token_count, medium_id, retrieval_policy, policy_source_id)
    VALUES ($1, $2, $3, $4, $5, $6::public.vector, $7, $8, $9, $10, $11)
    ON CONFLICT(id) DO UPDATE SET
      content=EXCLUDED.content,
      vector=EXCLUDED.vector,
      embedding=EXCLUDED.embedding,
      breadcrumbs=EXCLUDED.breadcrumbs,
      token_count=EXCLUDED.token_count,
      medium_id=EXCLUDED.medium_id,
      retrieval_policy=EXCLUDED.retrieval_policy,
      policy_source_id=EXCLUDED.policy_source_id
  `;

  const insertEdgeSql = `
    INSERT INTO graph_edges (source_id, target_id, relation_type, metadata_json, created_at)
    VALUES ($1, $2, $3, $4, $5)
    ON CONFLICT(source_id, target_id, relation_type) DO UPDATE SET
      metadata_json=EXCLUDED.metadata_json,
      created_at=EXCLUDED.created_at
  `;
  const insertScopeSql = `
    INSERT INTO document_scopes (doc_id, scope_key, created_at)
    VALUES ($1, $2, $3)
    ON CONFLICT(doc_id, scope_key) DO NOTHING
  `;
  const insertLinkSql = `
    INSERT INTO knowledge_links
      (id, fact_key, fact_text, doc_id, section_id, start_line, end_line, relation_type, metadata_json, created_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
    ON CONFLICT(id) DO UPDATE SET
      fact_key=EXCLUDED.fact_key,
      fact_text=EXCLUDED.fact_text,
      doc_id=EXCLUDED.doc_id,
      section_id=EXCLUDED.section_id,
      start_line=EXCLUDED.start_line,
      end_line=EXCLUDED.end_line,
      relation_type=EXCLUDED.relation_type,
      metadata_json=EXCLUDED.metadata_json,
      created_at=EXCLUDED.created_at
  `;

  const sectionBreadcrumbs = new Map((snapshot.sections || []).map((s) => [s.id, s.breadcrumbs || ""]));
  const chunkBreadcrumbs = new Map((snapshot.pg_extensions?.micro_chunk_breadcrumbs || []).map((x) => [x.id, x.breadcrumbs]));
  const chunkEmbeddings = new Map((snapshot.pg_extensions?.micro_chunk_embeddings || []).map((x) => [x.id, x.embedding ?? null]));
  const restoredDims = new Set();
  const restoredNodeDims = new Set();

  const historyTables = ['documents', 'document_scopes', 'knowledge_links'];
  const historyRows = async tx => Object.fromEntries(await Promise.all(historyTables.map(async table =>
    [table, encodeRows(await tx.all(`SELECT ${TABLES_V2[table].join(',')} FROM ${table}`))])));
  await db.withTransaction(async (tx) => {
    if (snapshot.version >= 4) await createKnowledgeSchema(tx);
    const previous = active ? await historyRows(tx) : null;
    if (active) {
      const scopes = snapshot.version < 3 && !snapshot.document_scopes?.length
        ? (snapshot.documents || []).map(row => ({ doc_id: row.id, scope_key: 'global' }))
        : snapshot.document_scopes || [];
      await assertRagHistoryAccess(tx, snapshot.documents || [], scopes, history);
      await tx.exec("SET LOCAL memory.skip_history = 'on'");
    }
    await tx.exec("SET LOCAL memory.skip_revision_triggers = 'on'");
    try {
      if (Array.isArray(snapshot.documents)) {
        for (const d of snapshot.documents) {
          await tx.run(insertDocSql, [
            d.id,
            d.path,
            d.blob_hash,
            d.title,
            d.checksum,
            d.toc_json,
            d.metadata_json,
            d.created_at,
            d.updated_at,
          ]);
        }
      }

      if (Array.isArray(snapshot.sections)) {
        for (const s of snapshot.sections) {
          await tx.run(insertSectionSql, [s.id, s.doc_id, s.heading, s.breadcrumbs, s.content, s.token_count]);
        }
      }

      if (snapshot.version >= 3) {
        for (const scope of snapshot.document_scopes || []) {
          await tx.run(insertScopeSql, [scope.doc_id, scope.scope_key, scope.created_at ?? Date.now()]);
        }
      } else if (Array.isArray(snapshot.document_scopes) && snapshot.document_scopes.length > 0) {
        for (const scope of snapshot.document_scopes) {
          await tx.run(insertScopeSql, [scope.doc_id, scope.scope_key || "global", scope.created_at ?? Date.now()]);
        }
      } else if (Array.isArray(snapshot.documents)) {
        // v1/v2 snapshots predate project-scoped RAG and retain their historical
        // globally-visible behavior after import.
        for (const d of snapshot.documents) {
          await tx.run(insertScopeSql, [d.id, "global", d.created_at ?? Date.now()]);
        }
      }

      if (Array.isArray(snapshot.medium_chunks)) {
        for (const m of snapshot.medium_chunks) {
          await tx.run(insertMediumSql, [m.id, m.section_id, m.doc_id, m.content, m.block_type, m.token_count, m.created_at ?? Date.now()]);
        }
      }

      if (Array.isArray(snapshot.micro_chunks)) {
        for (const mc of snapshot.micro_chunks) {
          let vecBuf = Buffer.alloc(0);
          if (mc.vector) {
            vecBuf = Buffer.from(mc.vector, "base64");
          }
          let vecLit;
          if (chunkEmbeddings.has(mc.id)) {
            const rawEmb = chunkEmbeddings.get(mc.id);
            const embBuf = rawEmb ? Buffer.from(rawEmb, "base64") : Buffer.alloc(0);
            vecLit = embBuf.length > 0 ? bufferToVectorLiteral(embBuf, { strict: true }) : null;
            if (vecLit && embBuf.length > 0) restoredDims.add(embBuf.length / 4);
          } else {
            vecLit = bufferToVectorLiteral(vecBuf, { strict: true });
            if (vecLit && vecBuf.length > 0) restoredDims.add(vecBuf.length / 4);
          }
          const breadcrumbs = chunkBreadcrumbs.has(mc.id)
            ? chunkBreadcrumbs.get(mc.id)
            : (mc.breadcrumbs || sectionBreadcrumbs.get(mc.section_id) || "");
          await tx.run(insertChunkSql, [
            mc.id,
            mc.section_id,
            mc.doc_id,
            mc.content,
            vecBuf,
            vecLit,
            breadcrumbs,
            mc.token_count,
            mc.medium_id ?? null,
            mc.retrieval_policy || "micro_chunk",
            mc.policy_source_id ?? null,
          ]);
        }
      }

      if (Array.isArray(snapshot.graph_edges)) {
        for (const e of snapshot.graph_edges) {
          await tx.run(insertEdgeSql, [e.source_id, e.target_id, e.relation_type, e.metadata_json ?? null, e.created_at ?? null]);
        }
      }
      if (Array.isArray(snapshot.knowledge_links)) {
        for (const link of snapshot.knowledge_links) {
          await tx.run(insertLinkSql, [
            link.id,
            link.fact_key,
            link.fact_text,
            link.doc_id,
            link.section_id ?? null,
            link.start_line ?? null,
            link.end_line ?? null,
            link.relation_type || "LINKS_TO",
            link.metadata_json ?? null,
            link.created_at ?? Date.now(),
          ]);
        }
      }
      for (const item of snapshot.pg_extensions?.section_hierarchy_paths || []) {
        await tx.run("UPDATE sections SET hierarchy_path = $1::public.ltree WHERE id = $2", [item.hierarchy_path, item.id]);
      }
    } finally {
      await tx.exec("SET LOCAL memory.skip_revision_triggers = 'off'").catch(() => {});
    }

    const documentRevisions = structuredClone(snapshot.documents || []);
    const linkRevisions = structuredClone(snapshot.knowledge_links || []);
    if (active) {
      if (snapshot.version < 4) {
        for (const doc of documentRevisions) Object.assign(doc, { revision: 1, content_revision: 1, index_revision: 1 });
        for (const link of linkRevisions) Object.assign(link, { fact_id: null, revision: 1, status: 'needs_review', source_revision: null });
      }
      rebaseRagContentRevisions(previous.documents, documentRevisions, linkRevisions);
    }
    await restoreKnowledgeRevisions(tx, documentRevisions, linkRevisions, active || snapshot.version >= 4);
    if (await hasKnowledgeSchema(tx)) {
      for (const item of snapshot.knowledge_scope_revisions || []) {
        if (typeof item.scope_key !== "string" || !isValidInt64Value(item.generation) || BigInt(item.generation) < 1n) {
          throw new Error("Invalid scope generation");
        }
        await tx.run(
          "INSERT INTO knowledge_scope_revisions (scope_key, generation) VALUES ($1, $2) ON CONFLICT (scope_key) DO UPDATE SET generation = GREATEST(knowledge_scope_revisions.generation, EXCLUDED.generation)",
          [item.scope_key, item.generation]
        );
      }
      await tx.run(
        "INSERT INTO knowledge_scope_revisions (scope_key, generation) SELECT DISTINCT scope_key, 1 FROM document_scopes ON CONFLICT (scope_key) DO NOTHING"
      );
      await rebuildLinkProjections(tx);
      const operationId = randomUUID();
      if (history) await insertHistorySnapshot(tx, history);
      if (previous) await publishRagChanges(tx, previous, await historyRows(tx), operationId);
      await tx.run(
        "INSERT INTO sync_state (key, value, updated_at) VALUES ('knowledge_import_epoch', $1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at",
        [operationId, Date.now()]
      );
    }
    if (snapshot.pg_extensions && typeof snapshot.pg_extensions === "object") {
      for (const item of snapshot.pg_extensions.graph_edge_weights || []) {
        await tx.run(
          "UPDATE graph_edges SET weight = $1 WHERE source_id = $2 AND target_id = $3 AND relation_type = $4",
          [item.weight, item.source_id, item.target_id, item.relation_type]
        );
      }
      for (const node of snapshot.pg_extensions.graph_nodes || []) {
        const embBuf = node.embedding ? Buffer.from(node.embedding, "base64") : Buffer.alloc(0);
        const embLit = bufferToVectorLiteral(embBuf, { strict: true });
        if (embLit && embBuf.length > 0) restoredNodeDims.add(embBuf.length / 4);
        await tx.run(
          `INSERT INTO graph_nodes (id, scope_key, node_type, label, doc_id, metadata_json, embedding, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7::public.vector, $8, $9)
           ON CONFLICT(id) DO UPDATE SET
             scope_key=EXCLUDED.scope_key,
             node_type=EXCLUDED.node_type,
             label=EXCLUDED.label,
             doc_id=EXCLUDED.doc_id,
             metadata_json=EXCLUDED.metadata_json,
             embedding=EXCLUDED.embedding,
             updated_at=EXCLUDED.updated_at`,
          [node.id, node.scope_key, node.node_type, node.label, node.doc_id ?? null, node.metadata_json ?? null, embLit, node.created_at, node.updated_at]
        );
      }
    }
  });

  for (const dim of restoredDims) {
    if (dim !== 384 && Number.isInteger(dim) && dim >= 1 && dim <= 2000) {
      await ensureVectorHnswIndex(db, "micro_chunks", "embedding", dim);
    }
  }
  for (const dim of restoredNodeDims) {
    if (dim !== 384 && Number.isInteger(dim) && dim >= 1 && dim <= 2000) {
      await ensureVectorHnswIndex(db, "graph_nodes", "embedding", dim);
    }
  }

  return {
    documents: snapshot.documents ? snapshot.documents.length : 0,
    sections: snapshot.sections ? snapshot.sections.length : 0,
    medium_chunks: snapshot.medium_chunks ? snapshot.medium_chunks.length : 0,
    micro_chunks: snapshot.micro_chunks ? snapshot.micro_chunks.length : 0,
    graph_edges: snapshot.graph_edges ? snapshot.graph_edges.length : 0,
    knowledge_links: snapshot.knowledge_links ? snapshot.knowledge_links.length : 0,
    document_scopes: snapshot.document_scopes ? snapshot.document_scopes.length : 0,
    blobs: blobCount,
  };
}

export async function hardResetDatabase({ customDb = null, customBlobDir = null } = {}) {
  if (!customDb && (!customBlobDir || isSamePath(customBlobDir, BLOBS_DIR))) {
    const { ragMaintenanceRequest } = await import("../services/rag_maintenance_service.js");
    const preview = await ragMaintenanceRequest({ action: "preview", operation: "reset" });
    const result = await ragMaintenanceRequest({
      action: "apply",
      operation: "reset",
      previewToken: preview.previewToken,
      confirm: true,
    });
    return {
      ...result,
      purgedDocuments: preview.before.documents,
      purgedChunks: preview.before.micro_chunks,
      purgedBlobs: 0,
      blobsRetained: true,
    };
  }
  return withSnapshotLock(MEMORY_DIR, () => hardResetLocked({ customDb, customBlobDir }));
}

async function hardResetLocked({ customDb = null, customBlobDir = null } = {}) {
  const db = customDb || (await getDatabase());
  const retainPrimaryBlobs = !customBlobDir || isSamePath(customBlobDir, BLOBS_DIR);

  let docCount = 0;
  let chunkCount = 0;
  let blobCount = 0;

  try {
    const docRow = await db.get("SELECT COUNT(*) as cnt FROM documents");
    docCount = docRow ? Number(docRow.cnt) : 0;
    const chunkRow = await db.get("SELECT COUNT(*) as cnt FROM micro_chunks");
    chunkCount = chunkRow ? Number(chunkRow.cnt) : 0;
  } catch {}

  await db.withTransaction(async (tx) => {
    await tx.exec("DELETE FROM graph_nodes");
    await tx.exec("DELETE FROM micro_chunks");
    await tx.exec("DELETE FROM medium_chunks");
    await tx.exec("DELETE FROM sections");
    await tx.exec("DELETE FROM graph_edges");
    await tx.exec("DELETE FROM knowledge_links");
    await tx.exec("DELETE FROM document_scopes");
    await tx.exec("DELETE FROM documents");
  });

  // Never delete primary BLOBS_DIR when resetting a custom database.
  if (!retainPrimaryBlobs && existsSync(customBlobDir)) {
    try {
      const files = readdirSync(customBlobDir, { recursive: true });
      for (const f of files) {
        const fullPath = join(customBlobDir, f);
        try {
          const st = statSync(fullPath);
          if (st.isFile()) {
            rmSync(fullPath, { force: true });
            blobCount++;
          }
        } catch {}
      }
    } catch {}
  }

  try {
    await db.exec("VACUUM;");
  } catch {}

  return {
    purgedDocuments: docCount,
    purgedChunks: chunkCount,
    purgedBlobs: blobCount,
    blobsRetained: retainPrimaryBlobs,
  };
}

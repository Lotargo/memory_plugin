import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { gzipSync, gunzipSync } from "node:zlib";
import JSZip from "jszip";
import { getBlobPath } from "../storage/blob_store.js";
import { atomicWrite } from "../storage/snapshot_lock.js";
import { hasKnowledgeSchema, createKnowledgeSchema, KNOWLEDGE_COLUMNS, KNOWLEDGE_TABLES, restoreKnowledgeRevisions, rebuildLinkProjections } from '../storage/knowledge_schema.js';
import { prepareKnowledge, recordKnowledgeCommit, recoverKnowledgeWithDb, journalPath } from '../storage/knowledge_recovery.js';
import { bufferToVectorLiteral, vectorLiteralToBuffer, ensureVectorHnswIndex } from '../db/pg_vectors.js';
import { HISTORY_COLUMNS, historyState } from '../storage/knowledge_history.js';
import { assertHistoryRestoreAllowed, insertHistorySnapshot, validateHistorySnapshot } from '../storage/knowledge_history_snapshot.js';

export const TABLES = {
  project_identities: ["key", "name", "primary_remote", "created_at", "updated_at"],
  project_aliases: ["alias", "identity_key", "kind", "created_at"],
  documents: ["id", "path", "blob_hash", "title", "checksum", "toc_json", "metadata_json", "created_at", "updated_at"],
  sections: ["id", "doc_id", "heading", "breadcrumbs", "content", "token_count"],
  medium_chunks: ["id", "section_id", "doc_id", "content", "block_type", "token_count", "created_at"],
  micro_chunks: ["id", "section_id", "doc_id", "content", "vector", "token_count", "medium_id", "retrieval_policy", "policy_source_id"],
  document_scopes: ["doc_id", "scope_key", "created_at"],
  knowledge_links: ["id", "fact_key", "fact_text", "doc_id", "section_id", "start_line", "end_line", "relation_type", "metadata_json", "created_at"],
  graph_edges: ["source_id", "target_id", "relation_type", "metadata_json", "created_at"],
  rag_document_tombstones: ["doc_id", "path", "deleted_at"],
};
const HASH = /^[a-f0-9]{64}$/;
export const TABLES_V2 = { ...TABLES,
  documents: [...TABLES.documents, ...KNOWLEDGE_COLUMNS.documents],
  knowledge_links: [...TABLES.knowledge_links, ...KNOWLEDGE_COLUMNS.knowledge_links], ...KNOWLEDGE_TABLES };
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const INT64_MIN = -9223372036854775808n;
const INT64_MAX = 9223372036854775807n;
const BIGINT_COLUMNS = new Set([
  "created_at",
  "updated_at",
  "deleted_at",
  "committed_at",
  "revision",
  "content_revision",
  "index_revision",
  "source_revision",
]);
export function isValidLtreePath(value) {
  if (typeof value !== "string") return false;
  if (value === "") return true;
  const labels = value.split(".");
  if (labels.length > 65535) return false;
  return labels.every((label) => label.length >= 1 && label.length <= 1000 && /^[\p{L}\p{N}_-]+$/u.test(label));
}

export function assertValidFloat32Base64(b64, label = "vector") {
  if (typeof b64 !== "string" || !BASE64.test(b64)) {
    throw new Error(`Invalid ${label} encoding`);
  }
  const buf = Buffer.from(b64, "base64");
  if (buf.length % 4 !== 0) {
    throw new Error(`Invalid ${label} encoding`);
  }
  for (let i = 0; i < buf.length; i += 4) {
    if (!Number.isFinite(buf.readFloatLE(i))) {
      throw new Error(`Nonfinite float in ${label}`);
    }
  }
  return buf;
}

const PG_EXTENSION_KEYS = new Set([
  "graph_nodes",
  "section_hierarchy_paths",
  "graph_edge_weights",
  "micro_chunk_breadcrumbs",
  "micro_chunk_embeddings",
]);

export function isValidInt64Value(value) {
  if (typeof value === "number") return Number.isSafeInteger(value);
  if (typeof value === "string" && /^-?(?:0|[1-9]\d{0,18})$/.test(value)) {
    try {
      const bi = BigInt(value);
      return bi >= INT64_MIN && bi <= INT64_MAX;
    } catch {
      return false;
    }
  }
  return false;
}

export const sha256 = value => createHash("sha256").update(value).digest("hex");
export function canonical(value) {
  if (typeof value === "bigint") {
    const n = Number(value);
    return JSON.stringify(Number.isSafeInteger(n) ? n : value.toString());
  }
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
  return JSON.stringify(value);
}
export const stateHash = payload => sha256(canonical(payload));
export function encodeRows(rows) {
  return rows.map(row => Object.fromEntries(Object.entries(row).map(([k, v]) => {
    if (k === "vector") return [k, Buffer.from(v || Buffer.alloc(0)).toString("base64")];
    if (k === "embedding") {
      if (v === null || v === undefined) return [k, null];
      if (Buffer.isBuffer(v) || ArrayBuffer.isView(v)) return [k, Buffer.from(v).toString("base64")];
      const buf = vectorLiteralToBuffer(String(v));
      return [k, buf ? buf.toString("base64") : null];
    }
    if (typeof v === "bigint") {
      const asNum = Number(v);
      return [k, Number.isSafeInteger(asNum) ? asNum : v.toString()];
    }
    return [k, v];
  }))).sort((a, b) => canonical(a).localeCompare(canonical(b), "en"));
}

export async function captureLocal(db, memoryDir, blobDir, config, transaction = true) {
  if (!db) throw new Error("Full local snapshot requires a local database");
  const collect = async (exec) => {
    const tables = {};
    const modern = await hasKnowledgeSchema(exec);
    const historyMeta = await historyState(exec);
    const history = historyMeta ? {
      meta: encodeRows([historyMeta])[0],
      events: encodeRows(await exec.all(`SELECT ${HISTORY_COLUMNS.join(',')} FROM knowledge_history`)),
    } : null;
    const layout = modern ? TABLES_V2 : TABLES;
    for (const [table, columns] of Object.entries(layout)) {
      tables[table] = encodeRows(await exec.all(`SELECT ${columns.join(",")} FROM ${table}`));
    }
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
    const notebooks = fs.readdirSync(memoryDir).filter(f => f.endsWith(".md")).sort().map(file => ({
      file, content: fs.readFileSync(path.join(memoryDir, file), "utf8"),
    }));
    const blobs = {};
    for (const { blob_hash: hash } of [...tables.documents, ...(history?.events.filter(row => row.blob_hash) || [])]) {
      if (!HASH.test(hash)) throw new Error("Invalid document blob hash");
      if (!(hash in blobs)) {
        const content = gunzipSync(fs.readFileSync(getBlobPath(hash, blobDir)), { maxOutputLength: 512 * 1024 * 1024 }).toString("utf8");
        if (sha256(content) !== hash) throw new Error(`Corrupt blob ${hash}; snapshot aborted`);
        blobs[hash] = content;
      }
    }
    return {
      format: "memory-full",
      version: history ? 3 : modern ? 2 : 1,
      tables,
      notebooks,
      blobs,
      settings: { embeddingModel: config.embeddingModel, vectorDimension: config.vectorDimension },
      ...(history ? { history } : {}),
      ...(Object.keys(pgExt).length ? { pg_extensions: pgExt } : {}),
    };
  };
  if (transaction && !db._client) {
    return db.withTransaction((tx) => collect(tx), { isolation: "REPEATABLE READ" });
  }
  return collect(db);
}

export function validatePgExtensions(pgExt, { docIds, secIds, microIds, edgeKeys } = {}) {
  if (!pgExt || typeof pgExt !== "object" || Array.isArray(pgExt)) {
    throw new Error("Invalid pg_extensions section");
  }
  for (const [key, val] of Object.entries(pgExt)) {
    if (!PG_EXTENSION_KEYS.has(key)) throw new Error(`Unknown pg_extensions key: ${key}`);
    if (!Array.isArray(val)) throw new Error(`Invalid pg_extensions.${key} array`);
  }
  const seenNodes = new Set();
  for (const node of pgExt.graph_nodes || []) {
    if (!node || typeof node !== "object" || typeof node.id !== "string" || !node.id || typeof node.scope_key !== "string" || typeof node.node_type !== "string" || typeof node.label !== "string") {
      throw new Error("Invalid graph_nodes entry");
    }
    if (seenNodes.has(node.id)) throw new Error(`Duplicate graph_nodes id: ${node.id}`);
    seenNodes.add(node.id);
    if (node.doc_id !== null && node.doc_id !== undefined && docIds && !docIds.has(node.doc_id)) {
      throw new Error(`Invalid graph_nodes.doc_id reference: ${node.doc_id}`);
    }
    if (node.metadata_json !== null && node.metadata_json !== undefined && typeof node.metadata_json !== "string") {
      throw new Error("Invalid graph_nodes.metadata_json");
    }
    if (node.embedding !== null && node.embedding !== undefined) {
      assertValidFloat32Base64(node.embedding, "graph_nodes.embedding");
    }
    if (!isValidInt64Value(node.created_at) || !isValidInt64Value(node.updated_at)) {
      throw new Error("Invalid graph_nodes timestamps");
    }
  }
  const seenPaths = new Set();
  for (const item of pgExt.section_hierarchy_paths || []) {
    if (!item || typeof item !== "object" || (secIds && !secIds.has(item.id)) || typeof item.hierarchy_path !== "string" || !isValidLtreePath(item.hierarchy_path)) {
      throw new Error("Invalid section_hierarchy_paths entry");
    }
    if (seenPaths.has(item.id)) throw new Error(`Duplicate section_hierarchy_paths id: ${item.id}`);
    seenPaths.add(item.id);
  }
  const seenWeights = new Set();
  for (const item of pgExt.graph_edge_weights || []) {
    if (
      !item ||
      typeof item !== "object" ||
      typeof item.weight !== "number" ||
      !Number.isFinite(item.weight) ||
      (edgeKeys && !edgeKeys.has(canonical([item.source_id, item.target_id, item.relation_type])))
    ) {
      throw new Error("Invalid graph_edge_weights entry");
    }
    const edgeKey = canonical([item.source_id, item.target_id, item.relation_type]);
    if (seenWeights.has(edgeKey)) throw new Error("Duplicate graph_edge_weights edge");
    seenWeights.add(edgeKey);
  }
  const seenChunkBc = new Set();
  for (const item of pgExt.micro_chunk_breadcrumbs || []) {
    if (!item || typeof item !== "object" || (microIds && !microIds.has(item.id)) || typeof item.breadcrumbs !== "string") {
      throw new Error("Invalid micro_chunk_breadcrumbs entry");
    }
    if (seenChunkBc.has(item.id)) throw new Error(`Duplicate micro_chunk_breadcrumbs id: ${item.id}`);
    seenChunkBc.add(item.id);
  }
  const seenChunkEmb = new Set();
  for (const item of pgExt.micro_chunk_embeddings || []) {
    if (!item || typeof item !== "object" || (microIds && !microIds.has(item.id))) {
      throw new Error("Invalid micro_chunk_embeddings entry");
    }
    if (seenChunkEmb.has(item.id)) throw new Error(`Duplicate micro_chunk_embeddings id: ${item.id}`);
    seenChunkEmb.add(item.id);
    if (item.embedding !== null && item.embedding !== undefined) {
      assertValidFloat32Base64(item.embedding, "micro_chunk_embeddings.embedding");
    }
  }
}

export function validatePayload(payload) {
  if (payload?.format !== "memory-full" || ![1, 2, 3].includes(payload.version)) throw new Error("Unsupported full snapshot format");
  if (!payload.tables || !Array.isArray(payload.notebooks) || !payload.blobs || !payload.settings) throw new Error("Incomplete snapshot");
  const files = new Set();
  for (const store of payload.notebooks) {
    if (typeof store.file !== "string" || !/^[^\\/\x00-\x1f:]+\.md$/.test(store.file) || /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])\./i.test(store.file) || store.file === ".md" || typeof store.content !== "string") throw new Error("Invalid Notebook file");
    const name = store.file.toLowerCase();
    if (files.has(name)) throw new Error("Duplicate Notebook file");
    files.add(name);
  }
  const layout = payload.version >= 2 ? TABLES_V2 : TABLES;
  if (Object.keys(payload.tables).some(name => !Object.hasOwn(layout, name))) throw new Error('Unknown snapshot table');
  for (const [table, columns] of Object.entries(layout)) {
    if (!Array.isArray(payload.tables[table])) throw new Error(`Missing table ${table}`);
    for (const row of payload.tables[table]) {
      if (!row || Object.keys(row).length !== columns.length || columns.some(k => !(k in row))) throw new Error(`Invalid row in ${table}`);
      for (const [key, value] of Object.entries(row)) {
        if (value !== null && typeof value !== "string" && typeof value !== "number") throw new Error(`Invalid ${table}.${key}`);
        if (typeof value === "number" && !Number.isSafeInteger(value)) throw new Error(`Invalid integer ${table}.${key}`);
        if (BIGINT_COLUMNS.has(key) && value !== null && !isValidInt64Value(value)) throw new Error(`Invalid int64 ${table}.${key}`);
      }
      if (table === "micro_chunks") assertValidFloat32Base64(row.vector, "vector");
      if (payload.version >= 2 && table === 'documents' && KNOWLEDGE_COLUMNS.documents.some(key => !isValidInt64Value(row[key]) || BigInt(row[key]) < 1n)) throw new Error('Invalid document revision');
      if (payload.version >= 2 && table === 'knowledge_links' && (!['valid', 'needs_review', 'orphaned'].includes(row.status) || !isValidInt64Value(row.revision) || BigInt(row.revision) < 1n || (row.fact_id !== null && typeof row.fact_id !== 'string') || (row.source_revision !== null && (!isValidInt64Value(row.source_revision) || BigInt(row.source_revision) < 1n)))) throw new Error('Invalid link state');
    }
  }
  for (const [hash, content] of Object.entries(payload.blobs)) {
    if (!HASH.test(hash) || typeof content !== "string" || sha256(content) !== hash) throw new Error("Blob integrity check failed");
  }
  for (const row of payload.tables.documents) if (!(row.blob_hash in payload.blobs)) throw new Error("Missing document blob");
  if (payload.version === 3) validateHistorySnapshot(payload.history, new Set(Object.keys(payload.blobs)));
  else if (payload.history !== undefined) throw new Error('History requires full snapshot version 3');
  const settingsKeys = Object.keys(payload.settings);
  if (
    Array.isArray(payload.settings) ||
    settingsKeys.length !== 2 ||
    !settingsKeys.every(k => ["embeddingModel", "vectorDimension"].includes(k)) ||
    typeof payload.settings.embeddingModel !== "string" ||
    !Number.isSafeInteger(payload.settings.vectorDimension) ||
    payload.settings.vectorDimension < 0
  ) {
    throw new Error("Invalid embedding settings");
  }
  if (payload.pg_extensions !== undefined) {
    const docIds = new Set(payload.tables.documents.map(d => d.id));
    const secIds = new Set(payload.tables.sections.map(s => s.id));
    const microIds = new Set(payload.tables.micro_chunks.map(m => m.id));
    const edgeKeys = new Set(payload.tables.graph_edges.map(e => canonical([e.source_id, e.target_id, e.relation_type])));
    validatePgExtensions(payload.pg_extensions, { docIds, secIds, microIds, edgeKeys });
  }
  return payload;
}

export async function packPayload(payload) {
  validatePayload(payload);
  const zip = new JSZip();
  zip.file("memory.json", canonical(payload), { date: new Date("1980-01-01T00:00:00Z") });
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE", compressionOptions: { level: 9 } });
}
export async function unpackPayload(bytes, checksum, expectedHash, maxBytes = 512 * 1024 * 1024) {
  if (sha256(bytes) !== checksum) throw new Error("ZIP checksum mismatch");
  const zip = await JSZip.loadAsync(bytes);
  if (Object.keys(zip.files).length !== 1 || !zip.file("memory.json")) throw new Error("Unexpected ZIP entries");
  const content = await new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    const stream = zip.file("memory.json").internalStream("nodebuffer");
    stream.on("data", chunk => {
      size += chunk.length;
      if (size > maxBytes) { stream.pause(); reject(new Error("Unpacked snapshot exceeds local safety limit")); }
      else chunks.push(chunk);
    }).on("error", reject).on("end", () => resolve(Buffer.concat(chunks))).resume();
  });
  const payload = validatePayload(JSON.parse(content.toString("utf8")));
  if (stateHash(payload) !== expectedHash) throw new Error("Snapshot state hash mismatch");
  return payload;
}

const RESTORE_BATCH_SIZE = 100;

function quotedTxSchema(tx) {
  const s = String(tx?.schema || "public").trim();
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(s)) {
    throw new Error(`Invalid PostgreSQL schema identifier: ${s}`);
  }
  return `"${s}"`;
}

async function insertBatchedRows(tx, table, columns, rows, { casts = {}, suffix = "" } = {}) {
  const safeTxSchema = quotedTxSchema(tx);
  for (let start = 0; start < rows.length; start += RESTORE_BATCH_SIZE) {
    const batch = rows.slice(start, start + RESTORE_BATCH_SIZE);
    const valuesSql = [];
    const params = [];
    let paramIdx = 1;
    for (const values of batch) {
      const tuple = columns.map((col, idx) => {
        params.push(values[idx]);
        const cast = casts[col] ? `::${casts[col]}` : "";
        return `$${paramIdx++}${cast}`;
      });
      valuesSql.push(`(${tuple.join(",")})`);
    }
    await tx.run(
      `INSERT INTO ${safeTxSchema}."${table}" (${columns.join(",")}) VALUES ${valuesSql.join(",")}${suffix}`,
      params
    );
  }
}

// The caller owns the shared file lock. K2 restores publish Notebook files
// through the same committed journal as edits; immutable blobs may be staged
// earlier, but no mixed Notebook/SQL state becomes readable after a crash.
export async function replaceLocal(payload, db, memoryDir, blobDir, restoreMarker, expectedHash, config, { afterCommit, requireEmptyTables = null } = {}) {
  validatePayload(payload);
  const oldFiles = new Map(fs.readdirSync(memoryDir).filter(f => f.endsWith(".md")).map(f => [f, fs.readFileSync(path.join(memoryDir, f))]));
  const checkNotebookBytes = () => {
    const files = fs.readdirSync(memoryDir).filter(f => f.endsWith(".md"));
    if (files.length !== oldFiles.size || files.some(file => !oldFiles.get(file)?.equals(fs.readFileSync(path.join(memoryDir, file))))) {
      throw Object.assign(new Error('Notebook changed before restore publication.'), { code: 'CONFLICT' });
    }
  };
  const addedBlobs = [];
  const restoredDims = new Set();
  const restoredNodeDims = new Set();
  const sectionBreadcrumbs = new Map((payload.tables.sections || []).map(s => [s.id, s.breadcrumbs || ""]));
  const chunkBreadcrumbs = new Map((payload.pg_extensions?.micro_chunk_breadcrumbs || []).map(x => [x.id, x.breadcrumbs]));
  const chunkEmbeddings = new Map((payload.pg_extensions?.micro_chunk_embeddings || []).map(x => [x.id, x.embedding ?? null]));
  let prepared, committed = false, preK2NotebooksPending = false;
  try {
    await db.withTransaction(async (tx) => {
      const safeTxSchema = quotedTxSchema(tx);
      if (Array.isArray(requireEmptyTables) && requireEmptyTables.length > 0) {
        const existingRows = await tx.all("SELECT tablename FROM pg_tables WHERE schemaname = current_schema()");
        const existingSet = new Set(existingRows.map(r => r.tablename));
        const targetTables = [...new Set(requireEmptyTables)]
          .filter(t => existingSet.has(t) && /^[a-z_][a-z0-9_]{0,62}$/.test(t))
          .sort();
        if (targetTables.length > 0) {
          await tx.exec("SET LOCAL lock_timeout = '15000ms'");
          const lockedList = targetTables.map(t => `${safeTxSchema}."${t}"`).join(", ");
          await tx.exec(`LOCK TABLE ${lockedList} IN EXCLUSIVE MODE`);
        }
        const nonEmpty = [];
        for (const t of targetTables) {
          const row = await tx.get(`SELECT COUNT(*) AS n FROM ${safeTxSchema}."${t}"`);
          const count = Number(row?.n || 0);
          if (count > 0) nonEmpty.push(`${t}=${count}`);
        }
        if (nonEmpty.length > 0) {
          throw new Error(
            `Target PostgreSQL database already contains data (${nonEmpty.join(", ")}). ` +
              `Re-run with --force to overwrite existing PostgreSQL state after backing up memory.sqlite.`
          );
        }
      }
      if (expectedHash && stateHash(await captureLocal(tx, memoryDir, blobDir, config, false)) !== expectedHash) {
        throw new Error("Memory changed during backup; preview restore again");
      }
      await assertHistoryRestoreAllowed(tx, payload.history, await historyState(tx));
      for (const [hash, content] of Object.entries(payload.blobs)) {
        const file = getBlobPath(hash, blobDir);
        if (!fs.existsSync(file)) { atomicWrite(file, gzipSync(content)); addedBlobs.push(file); }
        else if (sha256(gunzipSync(fs.readFileSync(file), { maxOutputLength: 512 * 1024 * 1024 })) !== hash) throw new Error(`Corrupt existing blob ${hash}`);
      }
      if (payload.version >= 2) await createKnowledgeSchema(tx);
      const modernDb = await hasKnowledgeSchema(tx);
      const layout = payload.version >= 2 ? TABLES_V2 : TABLES;

      await tx.exec("SET LOCAL memory.skip_revision_triggers = 'on'");
      await tx.exec("SET LOCAL memory.skip_history = 'on'");
      try {
        await tx.exec(`DELETE FROM ${safeTxSchema}."graph_nodes"`);
        for (const table of Object.keys(modernDb ? TABLES_V2 : TABLES).reverse()) {
          await tx.exec(`DELETE FROM ${safeTxSchema}."${table}"`);
        }
        for (const [table, columns] of Object.entries(layout)) {
          if (table === "micro_chunks") {
            const microColumns = [
              "id",
              "section_id",
              "doc_id",
              "content",
              "vector",
              "embedding",
              "breadcrumbs",
              "token_count",
              "medium_id",
              "retrieval_policy",
              "policy_source_id",
            ];
            const microRows = payload.tables[table].map((row) => {
              const vecBuf = row.vector ? Buffer.from(row.vector, "base64") : Buffer.alloc(0);
              let embLit;
              if (chunkEmbeddings.has(row.id)) {
                const rawEmb = chunkEmbeddings.get(row.id);
                const embBuf = rawEmb ? Buffer.from(rawEmb, "base64") : Buffer.alloc(0);
                embLit = embBuf.length > 0 ? bufferToVectorLiteral(embBuf, { strict: true }) : null;
                if (embLit && embBuf.length > 0) restoredDims.add(embBuf.length / 4);
              } else {
                embLit = bufferToVectorLiteral(vecBuf, { strict: true });
                if (embLit && vecBuf.length > 0) restoredDims.add(vecBuf.length / 4);
              }
              const breadcrumbs = chunkBreadcrumbs.has(row.id)
                ? chunkBreadcrumbs.get(row.id)
                : (sectionBreadcrumbs.get(row.section_id) || "");
              return [
                row.id,
                row.section_id,
                row.doc_id,
                row.content,
                vecBuf,
                embLit,
                breadcrumbs,
                row.token_count,
                row.medium_id ?? null,
                row.retrieval_policy ?? "micro_chunk",
                row.policy_source_id ?? null,
              ];
            });
            await insertBatchedRows(tx, "micro_chunks", microColumns, microRows, {
              casts: { embedding: "public.vector" },
            });
            continue;
          }
          const suffix = table === "knowledge_scope_revisions"
            ? " ON CONFLICT (scope_key) DO UPDATE SET generation = EXCLUDED.generation"
            : "";
          const rowValues = payload.tables[table].map(row => columns.map(k => row[k]));
          await insertBatchedRows(tx, table, columns, rowValues, { suffix });
        }
        for (const item of payload.pg_extensions?.section_hierarchy_paths || []) {
          await tx.run(`UPDATE ${safeTxSchema}."sections" SET hierarchy_path = $1::public.ltree WHERE id = $2`, [item.hierarchy_path, item.id]);
        }
      } finally {
        await tx.exec("SET LOCAL memory.skip_revision_triggers = 'off'").catch(() => {});
      }

      await restoreKnowledgeRevisions(tx, payload.tables.documents, payload.tables.knowledge_links, payload.version >= 2);
      if (modernDb) {
        if (payload.version < 2) {
          await tx.run(
            `INSERT INTO ${safeTxSchema}."knowledge_scope_revisions" (scope_key, generation)
             SELECT DISTINCT scope_key, 1 FROM ${safeTxSchema}."document_scopes"
             ON CONFLICT (scope_key) DO NOTHING`
          );
        }
        await rebuildLinkProjections(tx);
      }
      if (payload.pg_extensions) {
        for (const item of payload.pg_extensions.graph_edge_weights || []) {
          await tx.run(
            `UPDATE ${safeTxSchema}."graph_edges" SET weight = $1 WHERE source_id = $2 AND target_id = $3 AND relation_type = $4`,
            [item.weight, item.source_id, item.target_id, item.relation_type]
          );
        }
        if (payload.pg_extensions.graph_nodes?.length) {
          const nodeCols = ["id", "scope_key", "node_type", "label", "doc_id", "metadata_json", "embedding", "created_at", "updated_at"];
          const nodeRows = payload.pg_extensions.graph_nodes.map((n) => {
            const embBuf = n.embedding ? Buffer.from(n.embedding, "base64") : Buffer.alloc(0);
            const embLit = bufferToVectorLiteral(embBuf, { strict: true });
            if (embLit && embBuf.length > 0) restoredNodeDims.add(embBuf.length / 4);
            return [
              n.id,
              n.scope_key,
              n.node_type,
              n.label,
              n.doc_id ?? null,
              n.metadata_json ?? null,
              embLit,
              n.created_at,
              n.updated_at,
            ];
          });
          await insertBatchedRows(tx, "graph_nodes", nodeCols, nodeRows, { casts: { embedding: "public.vector" } });
        }
      }
      if (payload.history) await insertHistorySnapshot(tx, payload.history, { replace: true });
      await tx.exec(`DELETE FROM ${safeTxSchema}."sync_state"`);
      await tx.run(`INSERT INTO ${safeTxSchema}."sync_state" (key, value, updated_at) VALUES ('snapshot_restore_id', $1, $2)`, [restoreMarker, Date.now()]);

      const keep = new Set(payload.notebooks.map(n => n.file.toLowerCase()));
      checkNotebookBytes();
      if (modernDb) {
        const files = [...payload.notebooks, ...[...oldFiles.keys()].filter(file => !keep.has(file.toLowerCase())).map(file => ({ file, content: null }))];
        prepared = prepareKnowledge(memoryDir, files, {
          pruneLedger: true,
          engine: db?.engine || "postgres",
          schema: db?.schema || null,
        });
        checkNotebookBytes();
        await recordKnowledgeCommit(tx, prepared);
      } else {
        preK2NotebooksPending = true;
      }
    }, { advisoryLockKey: "memory_agent:restore" });
    committed = true;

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
    if (afterCommit) await afterCommit();
    if (prepared) {
      await recoverKnowledgeWithDb(memoryDir, db);
    } else if (preK2NotebooksPending) {
      const keep = new Set(payload.notebooks.map(n => n.file.toLowerCase()));
      for (const store of payload.notebooks) atomicWrite(path.join(memoryDir, store.file), store.content);
      for (const file of oldFiles.keys()) if (!keep.has(file.toLowerCase())) fs.unlinkSync(path.join(memoryDir, file));
    }
  } catch (error) {
    if (committed) throw error; // committed journal owns recovery; never undo SQL
    if (error?.commitUncertain) {
      // Preserve staged journal, notebooks, and blobs until advisory-locked recovery verifies outcome.
      throw error;
    }
    if (prepared && fs.existsSync(journalPath(memoryDir))) fs.unlinkSync(journalPath(memoryDir));
    for (const file of addedBlobs) if (fs.existsSync(file)) fs.unlinkSync(file);
    throw error;
  }
}

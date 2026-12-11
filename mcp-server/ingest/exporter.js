import { getDatabase } from "../db/database.js";
import { normalizeBigIntForJson, runBoundedRead, safeJsonStringify } from "../db/pg_database.js";
import { vectorLiteralToBuffer } from "../db/pg_vectors.js";
import { writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { MEMORY_DIR } from "../memory.js";
import { toVectorBytes } from "../retrieval/retriever.js";
import { hasKnowledgeSchema } from '../storage/knowledge_schema.js';
import { withSnapshotLock } from '../storage/snapshot_lock.js';

export const EXPORTS_DIR = join(MEMORY_DIR, "exports");

export function ensureExportsDir() {
  if (!existsSync(EXPORTS_DIR)) {
    mkdirSync(EXPORTS_DIR, { recursive: true });
  }
  return EXPORTS_DIR;
}

export async function exportDocumentData(docIdOrPath, customDb = null) {
  return withSnapshotLock(MEMORY_DIR, () => exportDocumentDataLocked(docIdOrPath, customDb));
}
async function exportDocumentDataLocked(docIdOrPath, customDb = null) {
  const db = customDb || await getDatabase();
  return runBoundedRead(db, async (tx) => {
    const doc = await tx.get("SELECT * FROM documents WHERE id = $1 OR path = $1", [docIdOrPath]);
    if (!doc) {
      throw new Error(`Document not found for ID or path: ${docIdOrPath}`);
    }

    let toc = null;
    try {
      toc = doc.toc_json ? JSON.parse(doc.toc_json) : null;
    } catch {
      toc = doc.toc_json;
    }

    let metadata = null;
    try {
      metadata = doc.metadata_json ? JSON.parse(doc.metadata_json) : null;
    } catch {
      metadata = doc.metadata_json;
    }

    const sections = await tx.all(
      "SELECT id, heading, breadcrumbs, content, token_count FROM sections WHERE doc_id = $1",
      [doc.id]
    );
    const mediumChunks = await tx.all(
      "SELECT id, section_id, content, block_type, token_count, created_at FROM medium_chunks WHERE doc_id = $1",
      [doc.id]
    );
    const rawMicroChunks = await tx.all(
      `SELECT m.id, m.medium_id, m.section_id, m.content, m.vector, m.embedding::text AS embedding,
              m.token_count, m.retrieval_policy, m.policy_source_id, m.breadcrumbs
       FROM micro_chunks m
       WHERE m.doc_id = $1`,
      [doc.id]
    );
    const microChunks = rawMicroChunks.map((chunk) => {
      const bytes = toVectorBytes(chunk.vector);
      const embBytes = chunk.embedding ? vectorLiteralToBuffer(chunk.embedding) : null;
      return {
        ...chunk,
        vector: bytes && bytes.byteLength
          ? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64")
          : "",
        embedding: embBytes && embBytes.byteLength ? embBytes.toString("base64") : null,
      };
    });
    const ownedRows = await tx.all(
      `SELECT id FROM sections WHERE doc_id = $1
       UNION SELECT id FROM medium_chunks WHERE doc_id = $1
       UNION SELECT id FROM micro_chunks WHERE doc_id = $1
       UNION SELECT id FROM graph_nodes WHERE doc_id = $1`,
      [doc.id]
    );
    const ownedIds = [doc.id, ...ownedRows.map((row) => row.id)];
    const graphEdges = await tx.all(
      `SELECT source_id, target_id, relation_type, metadata_json, created_at
       FROM graph_edges
       WHERE source_id = ANY($1::text[])
          OR target_id = ANY($1::text[])
          OR starts_with(target_id, $2)`,
      [ownedIds, `${doc.id}:L`]
    );
    const knowledgeLinks = await tx.all("SELECT * FROM knowledge_links WHERE doc_id = $1", [doc.id]);
    const documentScopes = await tx.all("SELECT scope_key, created_at FROM document_scopes WHERE doc_id = $1", [doc.id]);
    const modern = await hasKnowledgeSchema(tx);

    return normalizeBigIntForJson({
      format_version: modern ? 2 : 1,
      document: {
        id: doc.id,
        path: doc.path,
        title: doc.title,
        blob_hash: doc.blob_hash,
        checksum: doc.checksum,
        toc_json: doc.toc_json,
        metadata_json: doc.metadata_json,
        toc,
        metadata,
        created_at: doc.created_at,
        updated_at: doc.updated_at,
        ...(modern ? { revision: doc.revision, content_revision: doc.content_revision, index_revision: doc.index_revision } : {}),
      },
      counts: {
        sections: sections.length,
        medium_chunks: mediumChunks.length,
        micro_chunks: microChunks.length,
        graph_edges: graphEdges.length,
      },
      sections,
      medium_chunks: mediumChunks,
      micro_chunks: microChunks,
      graph_edges: graphEdges,
      knowledge_links: knowledgeLinks,
      document_scopes: documentScopes,
    });
  }, { isolation: "REPEATABLE READ" });
}

export async function exportDocumentToJsonString(docIdOrPath, customDb = null) {
  const data = await exportDocumentData(docIdOrPath, customDb);
  return safeJsonStringify(data, 2);
}

export async function exportDocumentToFile(docIdOrPath, outputPath = null, customDb = null) {
  const targetDir = ensureExportsDir();
  const db = customDb || await getDatabase();
  const data = await exportDocumentData(docIdOrPath, db);
  const jsonStr = safeJsonStringify(data, 2);

  const finalPath = outputPath || join(targetDir, `doc_export_${data.document.id}.json`);
  writeFileSync(finalPath, jsonStr, "utf-8");
  return finalPath;
}

import { getDatabase } from "../../db/database.js";
import { normalizeBigIntForJson, runBoundedRead } from "../../db/pg_database.js";
import { resolveManageRagScopeKeys, removeDocumentScopes } from "../../rag_scope.js";
import { readBlob } from "../../storage/blob_store.js";
import { parseDocumentMetadata } from "../../retrieval/retriever.js";

function normalizeTags(tags) {
  if (Array.isArray(tags)) {
    return [...new Set(tags.map((tag) => String(tag).trim().toLowerCase()).filter(Boolean))].sort();
  }
  if (typeof tags === "string") {
    return [...new Set(tags.split(",").map((tag) => tag.trim().toLowerCase()).filter(Boolean))].sort();
  }
  return [];
}

function normalizeScopes(scopes) {
  if (Array.isArray(scopes)) return [...new Set(scopes.filter(Boolean))];
  if (typeof scopes === "string") return [...new Set(scopes.split(",").map((scope) => scope.trim()).filter(Boolean))];
  return [];
}

export function normalizeKnowledgeDocumentMetadata(doc) {
  const metadata = parseDocumentMetadata(doc?.metadata_json);
  const sourceType = metadata.source_type || (String(doc?.path || "").startsWith("memory://note/") ? "note" : null);
  const noteKind = sourceType === "note" ? (metadata.note_kind || "note") : null;
  const tags = normalizeTags(metadata.tags);

  return {
    metadata,
    sourceType,
    noteKind,
    tags,
  };
}

function resolveEffectiveDirectory(directory, project, ctx) {
  return directory || project || ctx.directory || null;
}

/**
 * List scoped RAG documents/notes with normalized metadata.
 */
export async function listKnowledgeDocuments(
  { scope = null, directory = null, project = null } = {},
  ctx = {}
) {
  const db = await getDatabase();
  const scopeKeys = await resolveManageRagScopeKeys("list", scope, {
    worktree: ctx.worktree ?? null,
    directory: resolveEffectiveDirectory(directory, project, ctx),
  });
  const docs = await runBoundedRead(db, (tx) => tx.all(`
    SELECT d.id, d.title, d.path, d.blob_hash, d.metadata_json,
           d.created_at, d.updated_at,
           string_agg(DISTINCT ds.scope_key, ',') AS scopes
    FROM documents d
    JOIN document_scopes ds ON ds.doc_id = d.id
    WHERE ds.scope_key = ANY($1::text[])
    GROUP BY d.id, d.title, d.path, d.blob_hash, d.metadata_json, d.created_at, d.updated_at
    ORDER BY d.created_at DESC
  `, [scopeKeys]));

  return docs.map((doc) => {
    const { metadata, sourceType, noteKind, tags } = normalizeKnowledgeDocumentMetadata(doc);
    return {
      id: doc.id,
      docId: doc.id,
      title: doc.title,
      path: doc.path,
      blob_hash: doc.blob_hash,
      source_type: sourceType,
      note_kind: noteKind,
      tags,
      metadata,
      scopes: normalizeScopes(doc.scopes),
      created_at: normalizeBigIntForJson(doc.created_at ?? null),
      updated_at: normalizeBigIntForJson(doc.updated_at ?? null),
    };
  });
}

/**
 * Read the authoritative raw content for a scoped RAG document/note.
 *
 * In Turso-backed modes a missing local content-addressed blob is restored from
 * the portable `rag_blobs` table and integrity-checked before use.
 */
export async function readKnowledgeDocument(
  { docId, scope = null, directory = null, project = null },
  ctx = {}
) {
  if (!docId) throw new Error("docId parameter is required for read_document action");

  const db = await getDatabase();
  const scopeKeys = await resolveManageRagScopeKeys("read_document", scope, {
    worktree: ctx.worktree ?? null,
    directory: resolveEffectiveDirectory(directory, project, ctx),
  });
  const doc = await runBoundedRead(db, (tx) => tx.get(`
    SELECT d.id, d.title, d.path, d.blob_hash, d.metadata_json,
           d.created_at, d.updated_at
    FROM documents d
    WHERE (d.id = $1 OR d.path = $1 OR d.title = $1)
      AND EXISTS (
        SELECT 1 FROM document_scopes ds
        WHERE ds.doc_id = d.id
          AND ds.scope_key = ANY($2::text[])
      )
  `, [docId, scopeKeys]));

  if (!doc) {
    throw new Error(`Document not found in knowledge base for docId: ${docId}`);
  }

  const rawContent = await readBlob(doc.blob_hash);
  const { metadata, sourceType, noteKind, tags } = normalizeKnowledgeDocumentMetadata(doc);

  return {
    id: doc.id,
    docId: doc.id,
    title: doc.title,
    path: doc.path,
    source_type: sourceType,
    note_kind: noteKind,
    tags,
    metadata,
    created_at: normalizeBigIntForJson(doc.created_at ?? null),
    updated_at: normalizeBigIntForJson(doc.updated_at ?? null),
    content: rawContent,
  };
}

export async function getKnowledgeStats(
  { scope = null, directory = null, project = null } = {},
  ctx = {}
) {
  const db = await getDatabase();
  const scopeKeys = await resolveManageRagScopeKeys("stats", scope, {
    worktree: ctx.worktree ?? null,
    directory: resolveEffectiveDirectory(directory, project, ctx),
  });

  const collect = async (tx) => {
    const scopeFilter =
      "EXISTS (SELECT 1 FROM document_scopes ds WHERE ds.doc_id = d.id AND ds.scope_key = ANY($1::text[]))";
    const docCountRow = await tx.get(
      `SELECT COUNT(*) AS cnt FROM documents d WHERE ${scopeFilter}`,
      [scopeKeys]
    );
    const secCountRow = await tx.get(
      `SELECT COUNT(*) AS cnt FROM sections s JOIN documents d ON d.id = s.doc_id WHERE ${scopeFilter}`,
      [scopeKeys]
    );
    const chunkCountRow = await tx.get(
      `SELECT COUNT(*) AS cnt FROM micro_chunks m JOIN documents d ON d.id = m.doc_id WHERE ${scopeFilter}`,
      [scopeKeys]
    );
    const visibleDocIds = await tx.all(
      `SELECT d.id FROM documents d WHERE ${scopeFilter}`,
      [scopeKeys]
    );
    let edgeCount = 0;
    if (visibleDocIds.length > 0) {
      const docIds = visibleDocIds.map((row) => row.id);
      const ownedRows = await tx.all(
        `SELECT id FROM sections WHERE doc_id = ANY($1::text[])
         UNION SELECT id FROM medium_chunks WHERE doc_id = ANY($1::text[])
         UNION SELECT id FROM micro_chunks WHERE doc_id = ANY($1::text[])
         UNION SELECT id FROM graph_nodes WHERE doc_id = ANY($1::text[])`,
        [docIds]
      );
      const ownedIds = [...docIds, ...ownedRows.map((row) => row.id)];
      const edgeCountRow = await tx.get(
        `SELECT COUNT(*) AS cnt FROM graph_edges WHERE source_id = ANY($1::text[]) OR target_id = ANY($1::text[])`,
        [ownedIds]
      );
      edgeCount = edgeCountRow ? Number(edgeCountRow.cnt) : 0;
    }
    return {
      documents: docCountRow ? Number(docCountRow.cnt) : 0,
      sections: secCountRow ? Number(secCountRow.cnt) : 0,
      micro_chunks: chunkCountRow ? Number(chunkCountRow.cnt) : 0,
      graph_edges: edgeCount,
    };
  };

  if (db._client) return collect(db);
  return runBoundedRead(db, collect, { isolation: "REPEATABLE READ" });
}

export async function deleteKnowledgeDocument(
  { docId, scope = null, directory = null, project = null },
  ctx = {}
) {
  if (!docId) throw new Error("docId parameter is required for delete action");
  const db = await getDatabase();
  const scopeKeys = await resolveManageRagScopeKeys("delete", scope, {
    worktree: ctx.worktree ?? null,
    directory: resolveEffectiveDirectory(directory, project, ctx),
  });
  const visible = await db.get(
    `SELECT d.id FROM documents d
     WHERE (d.id = $1 OR d.path = $1 OR d.title = $1)
       AND EXISTS (SELECT 1 FROM document_scopes ds WHERE ds.doc_id = d.id AND ds.scope_key = ANY($2::text[]))`,
    [docId, scopeKeys]
  );
  if (!visible) throw new Error(`Document not found in the selected RAG scope for docId: ${docId}`);
  const scopeRemoval = await removeDocumentScopes(db, visible.id, scopeKeys);
  if (scopeRemoval.remainingScopes > 0) {
    return {
      deleted: false,
      unlinked: true,
      docId: visible.id,
      removedScopes: scopeRemoval.removedScopes,
      remainingScopes: scopeRemoval.remainingScopes,
    };
  }
  return scopeRemoval;
}

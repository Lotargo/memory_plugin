// Explicit K2 schema activation. Opening the panel never migrates Notebook
// identities. A migration service creates a full backup before calling this.
import { hasPgKnowledgeSchema, createPgKnowledgeSchema } from '../db/pg_migrations.js';

export const KNOWLEDGE_COLUMNS = {
  documents: ['revision', 'content_revision', 'index_revision'],
  knowledge_links: ['fact_id', 'revision', 'status', 'source_revision'],
};
export const KNOWLEDGE_TABLES = {
  knowledge_scope_revisions: ['scope_key', 'generation'],
  knowledge_operations: ['id', 'journal_hash', 'committed_at'],
};

export async function hasKnowledgeSchema(db) {
  return hasPgKnowledgeSchema(db);
}

export async function createKnowledgeSchema(dbOrTx) {
  return createPgKnowledgeSchema(dbOrTx);
}

export function factNode(key, id) {
  return `fact:${encodeURIComponent(key)}:id:${encodeURIComponent(id)}`;
}

function qualifiedSchema(dbOrTx) {
  const s = String(dbOrTx?.schema || 'public').trim();
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(s)) {
    throw new Error(`Invalid PostgreSQL schema identifier: ${s}`);
  }
  return `"${s}"`;
}

export async function restoreKnowledgeRevisions(dbOrTx, documents, links, modern = true) {
  if (!(await hasKnowledgeSchema(dbOrTx))) return;

  const run = async (tx) => {
    const schema = qualifiedSchema(tx);
    await tx.exec("SET LOCAL memory.skip_revision_triggers = 'on'");
    try {
      for (const doc of documents) {
        await tx.run(
          `UPDATE ${schema}."documents" SET revision = $1, content_revision = $2, index_revision = $3 WHERE id = $4`,
          [modern ? doc.revision : 1, modern ? doc.content_revision : 1, modern ? doc.index_revision : 1, doc.id]
        );
      }
      for (const link of links) {
        await tx.run(
          `UPDATE ${schema}."knowledge_links" SET fact_id = $1, revision = $2, status = $3, source_revision = $4 WHERE id = $5`,
          [modern ? link.fact_id : null, modern ? link.revision : 1, modern ? link.status : 'needs_review', modern ? link.source_revision : null, link.id]
        );
      }
    } finally {
      await tx.exec("SET LOCAL memory.skip_revision_triggers = 'off'").catch(() => {});
    }
  };

  if (dbOrTx._client) return run(dbOrTx);
  return dbOrTx.withTransaction(run);
}

export async function rebuildLinkProjections(tx) {
  const schema = qualifiedSchema(tx);
  // Only edges positively marked as our projection are replaced. Structural
  // and independently authored graph edges are never candidates for cleanup.
  const edges = await tx.all(`SELECT source_id, target_id, relation_type, metadata_json FROM ${schema}."graph_edges"`);
  for (const edge of edges) {
    let meta;
    try { meta = JSON.parse(edge.metadata_json || '{}'); } catch { continue; }
    if (meta.knowledgeProjection === true) {
      await tx.run(
        `DELETE FROM ${schema}."graph_edges" WHERE source_id = $1 AND target_id = $2 AND relation_type = $3`,
        [edge.source_id, edge.target_id, edge.relation_type]
      );
    }
  }
  const groups = new Map();
  const links = await tx.all(`SELECT * FROM ${schema}."knowledge_links" WHERE fact_id IS NOT NULL ORDER BY id`);
  for (const link of links) {
    const source = factNode(link.fact_key, link.fact_id);
    const target = link.start_line
      ? `${link.doc_id}:L${link.start_line}-${link.end_line || link.start_line}`
      : link.section_id || link.doc_id;
    const key = JSON.stringify([source, target, link.relation_type]);
    if (!groups.has(key)) groups.set(key, { source, target, relation: link.relation_type, ids: [], created: link.created_at });
    groups.get(key).ids.push(link.id);
  }
  for (const group of groups.values()) {
    const existing = await tx.get(
      `SELECT metadata_json FROM ${schema}."graph_edges" WHERE source_id = $1 AND target_id = $2 AND relation_type = $3`,
      [group.source, group.target, group.relation]
    );
    if (existing) {
      throw Object.assign(new Error('A manually authored edge occupies this projection. Review the graph before changing links.'), { code: 'CONFLICT' });
    }
    await tx.run(
      `INSERT INTO ${schema}."graph_edges" (source_id, target_id, relation_type, metadata_json, created_at) VALUES ($1, $2, $3, $4, $5)`,
      [group.source, group.target, group.relation, JSON.stringify({ knowledgeProjection: true, linkIds: group.ids }), group.created]
    );
  }
}

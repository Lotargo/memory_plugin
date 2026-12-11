import { getDatabase } from "../db/database.js";
import { randomUUID } from "node:crypto";
import { GLOBAL_KEY, MEMORY_DIR, readMemory } from "../memory.js";
import { hasKnowledgeSchema, rebuildLinkProjections } from '../storage/knowledge_schema.js';
import { factMeta, factBody, parseFactEntry } from '../fact_format.js';
import { withSnapshotLock } from "../storage/snapshot_lock.js";

export async function touchDocument(db, docId) {
  await db.run("UPDATE documents SET updated_at = $1 WHERE id = $2", [Date.now(), docId]);
}

export async function linkFactToDocument(args) {
  return withSnapshotLock(MEMORY_DIR, async () => {
    const db = await getDatabase();
    if (!(await hasKnowledgeSchema(db))) return linkFactToDocumentLocked(args);
    const entries = await readMemory(args.factKey);
    const matches = entries.filter(line => factBody(line) === args.factText || parseFactEntry(line)?.text === args.factText);
    if (matches.length !== 1 || entries.filter(line => factMeta(line).id === factMeta(matches[0]).id).length !== 1) throw Object.assign(new Error('Fact text is missing or ambiguous. Use a stable factRef to create a link.'), { code: 'CONFLICT' });
    const { manageKnowledgeLinks } = await import('../services/knowledge_links_service.js');
    const docs = await db.all(
      `SELECT d.id FROM documents d
       WHERE (id = $1 OR path = $1 OR title = $1)
         AND EXISTS (
           SELECT 1 FROM document_scopes ds
           WHERE ds.doc_id = d.id AND ds.scope_key = ANY($2::text[])
         )`,
      [args.docId, [args.factKey, 'global']]
    );
    if (docs.length !== 1) throw Object.assign(new Error('Document address is missing or ambiguous. Use docId.'), { code: 'CONFLICT' });
    const request = { operation: 'create', scopeKey: args.factKey, fields: { factRef: `id:${factMeta(matches[0]).id}`, docId: docs[0].id,
      sectionId: args.sectionId ?? null, startLine: args.startLine == null ? null : Number(args.startLine), endLine: args.endLine == null ? null : Number(args.endLine), relationType: args.relationType || 'LINKS_TO' } };
    if (request.fields.startLine && request.fields.endLine == null) request.fields.endLine = request.fields.startLine;
    const preview = await manageKnowledgeLinks({ ...request, action: 'preview' });
    const result = await manageKnowledgeLinks({ ...request, action: 'apply', previewToken: preview.previewToken });
    return { ...result.link, docTitle: docs[0].id };
  });
}

async function linkFactToDocumentLocked({
  factKey,
  factText,
  docId,
  sectionId = null,
  startLine = null,
  endLine = null,
  relationType = "LINKS_TO",
  metadata = null,
}) {
  const db = await getDatabase();
  const id = `link_${randomUUID().substring(0, 12)}`;
  const now = Date.now();

  const allowedScopes = factKey === GLOBAL_KEY ? [GLOBAL_KEY] : [GLOBAL_KEY, factKey];
  const doc = await db.get(
    `SELECT d.id, d.title, d.path
     FROM documents d
     WHERE (d.id = $1 OR d.path = $1 OR d.title = $1)
       AND EXISTS (
         SELECT 1 FROM document_scopes ds
         WHERE ds.doc_id = d.id AND ds.scope_key = ANY($2::text[])
       )`,
    [docId, allowedScopes]
  );

  if (!doc) {
    throw new Error(`Target document not found in knowledge base for link: ${docId}`);
  }

  await db.run(
    `INSERT INTO knowledge_links (id, fact_key, fact_text, doc_id, section_id, start_line, end_line, relation_type, metadata_json, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      id,
      factKey,
      factText,
      doc.id,
      sectionId || null,
      startLine ? Number(startLine) : null,
      endLine ? Number(endLine) : null,
      relationType || "LINKS_TO",
      metadata ? JSON.stringify(metadata) : null,
      now,
    ]
  );

  const targetSpec = startLine ? `${doc.id}:L${startLine}-${endLine || startLine}` : doc.id;
  await db.run(
    `INSERT INTO graph_edges (source_id, target_id, relation_type, metadata_json, created_at)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (source_id, target_id, relation_type) DO NOTHING`,
    [`fact:${factKey}:${factText.substring(0, 30)}`, targetSpec, relationType, JSON.stringify({ linkId: id }), now]
  );
  await touchDocument(db, doc.id);

  return {
    linkId: id,
    factKey,
    factText,
    docId: doc.id,
    docTitle: doc.title || doc.path,
    startLine,
    endLine,
    relationType,
  };
}

export async function getLinksForFact(factKey, factText) {
  return withSnapshotLock(MEMORY_DIR, () => linksForFactLocked(factKey, factText));
}
async function linksForFactLocked(factKey, factText) {
  const db = await getDatabase();
  if (await hasKnowledgeSchema(db)) {
    const entries = await readMemory(factKey);
    const matches = entries.filter(line => factBody(line) === factText || parseFactEntry(line)?.text === factText);
    if (matches.length !== 1 || entries.filter(line => factMeta(line).id === factMeta(matches[0]).id).length !== 1) return [];
    const rows = await db.all(
      `SELECT k.*, d.title AS doc_title, d.path AS doc_path
       FROM knowledge_links k
       JOIN documents d ON d.id = k.doc_id
       WHERE k.fact_key = $1 AND k.fact_id = $2
         AND EXISTS (SELECT 1 FROM document_scopes ds WHERE ds.doc_id = d.id AND ds.scope_key = ANY($3::text[]))
       ORDER BY k.id`,
      [factKey, factMeta(matches[0]).id, [factKey, 'global']]
    );
    const { resolvedLinkState } = await import('../services/knowledge_links_service.js');
    const resolved = [];
    for (const row of rows) {
      resolved.push({ ...row, ...(await resolvedLinkState(db, row)) });
    }
    return resolved;
  }
  const rows = await db.all(
    `SELECT k.*, d.title AS doc_title, d.path AS doc_path
     FROM knowledge_links k
     JOIN documents d ON k.doc_id = d.id
     WHERE k.fact_key = $1 AND k.fact_text = $2
     ORDER BY k.created_at DESC`,
    [factKey, factText]
  );
  return rows.map(row => ({ ...row, status: 'needs_review', coordinatesConfirmed: false }));
}

export async function getLinksForDoc(docId, scopeKeys = null) {
  return withSnapshotLock(MEMORY_DIR, () => linksForDocLocked(docId, scopeKeys));
}
async function linksForDocLocked(docId, scopeKeys = null) {
  const db = await getDatabase();
  const scoped = Array.isArray(scopeKeys) && scopeKeys.length > 0;
  const params = [docId];
  let scopeClause = "";
  if (scoped) {
    params.push(scopeKeys);
    scopeClause = `AND k.fact_key = ANY($2::text[])
      AND EXISTS (
        SELECT 1 FROM document_scopes ds
        WHERE ds.doc_id = d.id AND ds.scope_key = ANY($2::text[])
      )`;
  }
  const rows = await db.all(
    `SELECT k.*, d.title AS doc_title, d.path AS doc_path
     FROM knowledge_links k
     JOIN documents d ON k.doc_id = d.id
     WHERE (k.doc_id = $1 OR d.path = $1 OR d.title = $1)
     ${scopeClause}
     ORDER BY k.created_at DESC`,
    params
  );
  if (!(await hasKnowledgeSchema(db))) {
    return rows.map(row => ({ ...row, status: 'needs_review', coordinatesConfirmed: false }));
  }
  const { resolvedLinkState } = await import('../services/knowledge_links_service.js');
  const resolved = [];
  for (const row of rows) {
    resolved.push({ ...row, ...(await resolvedLinkState(db, row)) });
  }
  return resolved;
}

export async function listAllLinks(factKey = null) {
  return withSnapshotLock(MEMORY_DIR, () => allLinksLocked(factKey));
}
async function allLinksLocked(factKey = null) {
  const db = await getDatabase();
  let sql = `
    SELECT k.*, d.title AS doc_title, d.path AS doc_path
    FROM knowledge_links k
    JOIN documents d ON k.doc_id = d.id
  `;
  const params = [];
  if (factKey) {
    sql += " WHERE k.fact_key = $1";
    params.push(factKey);
  }
  sql += " ORDER BY k.created_at DESC";
  const rows = await db.all(sql, params);
  if (!(await hasKnowledgeSchema(db))) {
    return rows.map(row => ({ ...row, status: 'needs_review', coordinatesConfirmed: false }));
  }
  const { resolvedLinkState } = await import('../services/knowledge_links_service.js');
  const resolved = [];
  for (const row of rows) {
    resolved.push({ ...row, ...(await resolvedLinkState(db, row)) });
  }
  return resolved;
}

export async function moveKnowledgeScope(db, sourceKey, targetKey) {
  return withSnapshotLock(MEMORY_DIR, () => moveScopeLocked(db, sourceKey, targetKey));
}
async function moveScopeLocked(db, sourceKey, targetKey) {
  if (!sourceKey || !targetKey || sourceKey === targetKey) {
    return { movedLinks: 0, movedDocuments: 0 };
  }

  const links = await db.all("SELECT * FROM knowledge_links WHERE fact_key = $1", [sourceKey]);
  const scopedDocs = await db.all("SELECT doc_id, created_at FROM document_scopes WHERE scope_key = $1", [sourceKey]);
  const docIds = new Set([...scopedDocs.map((row) => row.doc_id), ...links.map((link) => link.doc_id)]);
  if (await hasKnowledgeSchema(db)) {
    const target = await readMemory(targetKey), mapping = new Map();
    for (const link of links) {
      if (!link.fact_id) { mapping.set(link.id, null); continue; }
      const exactId = target.filter(line => factMeta(line).id === link.fact_id && factBody(line) === link.fact_text);
      const matches = exactId.length === 1 ? exactId : target.filter(line => factBody(line) === link.fact_text);
      const id = matches.length === 1 && factMeta(matches[0]).id;
      if (!id || target.filter(line => factMeta(line).id === id).length !== 1) throw Object.assign(new Error('Scope move has an ambiguous target fact. Review the merged Notebook before moving links.'), { code: 'CONFLICT' });
      mapping.set(link.id, id);
    }
    const { commitKnowledge } = await import('../storage/knowledge_recovery.js');
    await commitKnowledge(MEMORY_DIR, db, [], async (tx) => {
      for (const docId of docIds) {
        await tx.run(
          'INSERT INTO document_scopes (doc_id, scope_key, created_at) VALUES ($1, $2, $3) ON CONFLICT (doc_id, scope_key) DO NOTHING',
          [docId, targetKey, Date.now()]
        );
      }
      await tx.run('DELETE FROM document_scopes WHERE scope_key = $1', [sourceKey]);
      for (const link of links) {
        await tx.run('UPDATE knowledge_links SET fact_key = $1, fact_id = $2 WHERE id = $3', [targetKey, mapping.get(link.id), link.id]);
      }
      await rebuildLinkProjections(tx);
    });
    return { movedLinks: links.length, movedDocuments: docIds.size };
  }

  await db.withTransaction(async (tx) => {
    for (const docId of docIds) {
      await tx.run(
        "INSERT INTO document_scopes (doc_id, scope_key, created_at) VALUES ($1, $2, $3) ON CONFLICT (doc_id, scope_key) DO NOTHING",
        [docId, targetKey, Date.now()]
      );
    }
    await tx.run("DELETE FROM document_scopes WHERE scope_key = $1", [sourceKey]);

    for (const link of links) {
      const oldSource = `fact:${sourceKey}:${link.fact_text.substring(0, 30)}`;
      const targetSpec = link.start_line
        ? `${link.doc_id}:L${link.start_line}-${link.end_line || link.start_line}`
        : link.doc_id;
      await tx.run(
        "DELETE FROM graph_edges WHERE source_id = $1 AND target_id = $2 AND relation_type = $3",
        [oldSource, targetSpec, link.relation_type || "LINKS_TO"]
      );
      const newSource = `fact:${targetKey}:${link.fact_text.substring(0, 30)}`;
      await tx.run(
        `INSERT INTO graph_edges (source_id, target_id, relation_type, metadata_json, created_at)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (source_id, target_id, relation_type) DO NOTHING`,
        [
          newSource,
          targetSpec,
          link.relation_type || "LINKS_TO",
          JSON.stringify({ linkId: link.id }),
          link.created_at || Date.now(),
        ]
      );
    }
    await tx.run("UPDATE knowledge_links SET fact_key = $1 WHERE fact_key = $2", [targetKey, sourceKey]);

    for (const docId of docIds) {
      await touchDocument(tx, docId);
    }
  });

  return { movedLinks: links.length, movedDocuments: docIds.size };
}

export async function deleteLinksForFacts(db, factKey, factTexts) {
  // Migrated Notebook writes already journal exact fact-ID removals. A second
  // text-based cleanup could remove a different fact with the same body.
  if (await hasKnowledgeSchema(db)) return { deletedLinks: 0, affectedDocuments: 0 };
  const texts = [...new Set((factTexts || []).filter(Boolean))];
  if (!factKey || texts.length === 0) return { deletedLinks: 0, affectedDocuments: 0 };
  const links = await db.all(
    "SELECT * FROM knowledge_links WHERE fact_key = $1 AND fact_text = ANY($2::text[])",
    [factKey, texts]
  );
  const docIds = [...new Set(links.map((link) => link.doc_id))];
  await db.withTransaction(async (tx) => {
    for (const link of links) {
      const source = `fact:${factKey}:${link.fact_text.substring(0, 30)}`;
      const target = link.start_line
        ? `${link.doc_id}:L${link.start_line}-${link.end_line || link.start_line}`
        : link.doc_id;
      await tx.run(
        "DELETE FROM graph_edges WHERE source_id = $1 AND target_id = $2 AND relation_type = $3",
        [source, target, link.relation_type || "LINKS_TO"]
      );
    }
    await tx.run(
      "DELETE FROM knowledge_links WHERE fact_key = $1 AND fact_text = ANY($2::text[])",
      [factKey, texts]
    );
    for (const docId of docIds) await touchDocument(tx, docId);
  });
  return { deletedLinks: links.length, affectedDocuments: docIds.length };
}

import { readFile, stat } from 'node:fs/promises';
import { sha256 } from '../admin/full_snapshot.js';
import { factBody, factText } from '../fact_format.js';
import { getBlobPath, safeGunzip } from '../storage/blob_store.js';
import { HASH, historyError } from '../storage/knowledge_history.js';

const MAX_SOURCE_BYTES = 32 * 1024 * 1024;
const MAX_EXCERPT = 1200;

export async function reviewLinks(db, scopeKey, factId, line) {
  return db.all(`
    SELECT k.id, k.fact_id, k.doc_id, k.revision::text AS link_revision, k.status, k.source_revision,
      k.section_id, k.start_line, k.end_line, k.relation_type, d.title, d.blob_hash,
      d.revision::text AS document_revision, d.content_revision,
      EXISTS (SELECT 1 FROM document_scopes ds WHERE ds.doc_id = k.doc_id AND ds.scope_key IN ($1, 'global')) AS visible,
      (k.section_id IS NULL OR s.id IS NOT NULL) AS section_valid,
      evidence.event_id AS source_event_id
    FROM knowledge_links k
    LEFT JOIN documents d ON d.id = k.doc_id
    LEFT JOIN sections s ON s.id = k.section_id AND s.doc_id = k.doc_id
    LEFT JOIN LATERAL (
      SELECT event_id FROM knowledge_history
      WHERE entity = 'document' AND scope_key = '' AND subject_id = d.id AND blob_hash = d.blob_hash
        AND payload->>'content_revision' = d.content_revision::text
      ORDER BY position DESC LIMIT 1
    ) evidence ON true
    WHERE k.fact_key = $1 AND (k.fact_id = $2 OR (k.fact_id IS NULL AND k.fact_text IN ($3, $4)))
    ORDER BY k.id
  `, [scopeKey, factId, factBody(line), factText(line)]);
}

function isBound(link) {
  return link?.visible && link.fact_id && link.section_valid && link.status === 'valid' &&
    link.source_event_id && link.source_revision === link.content_revision && HASH.test(link.blob_hash || '');
}

export function describeReviewLink(link) {
  const { id: linkId, visible } = link;
  if (!visible) return { linkId, status: 'unavailable' };
  return {
    linkId, status: isBound(link) ? 'bound' : 'needs_review', docId: link.doc_id, title: link.title,
    sourceRevision: link.source_revision, sectionId: link.section_id,
    startLine: link.start_line, endLine: link.end_line, relationType: link.relation_type,
  };
}

async function sourceText(hash) {
  try {
    const file = getBlobPath(hash);
    if ((await stat(file)).size > MAX_SOURCE_BYTES) throw new Error('size');
    const bytes = safeGunzip(await readFile(file), MAX_SOURCE_BYTES);
    if (sha256(bytes) !== hash) throw new Error('hash');
    return bytes.toString('utf8');
  } catch {
    throw historyError('CONFLICT', 'A selected saved source is unavailable or cannot be verified.');
  }
}

export async function reviewEvidence(db, links, { linkIds, operation }) {
  const result = [];
  const sources = new Map(links.map(link => [link.id, link]));
  for (const id of linkIds) {
    const link = sources.get(id);
    if (!isBound(link)) throw historyError('CONFLICT', 'Select evidence linked to this fact at a visible saved source revision.');
    if (operation === 'verify' && link.relation_type === 'CONTRADICTS') {
      throw historyError('INVALID', 'A contradicting link cannot be used to confirm this assertion.');
    }
    const text = await sourceText(link.blob_hash);
    let excerpt = text;
    if (link.start_line !== null || link.end_line !== null) {
      const end = link.end_line ?? link.start_line;
      if (link.section_id || !Number.isSafeInteger(link.start_line) || link.start_line < 1 ||
        !Number.isSafeInteger(end) || end < link.start_line) {
        throw historyError('CONFLICT', 'The saved evidence range is ambiguous. Review the source link first.');
      }
      const lines = text.split(/\r?\n/);
      if (end > lines.length) throw historyError('CONFLICT', 'The evidence range is outside the saved source.');
      excerpt = lines.slice(link.start_line - 1, end).join('\n');
    } else if (link.section_id) {
      const section = await db.get('SELECT LEFT(content, $3) AS content FROM sections WHERE id = $1 AND doc_id = $2',
        [link.section_id, link.doc_id, MAX_EXCERPT + 1]);
      if (!section) throw historyError('CONFLICT', 'The saved evidence section is unavailable.');
      excerpt = section.content;
    }
    const ref = {
      linkId: id, linkRevision: link.link_revision, docId: link.doc_id, sourceRevision: link.source_revision,
      sourceEventId: link.source_event_id, sectionId: link.section_id, startLine: link.start_line, endLine: link.end_line,
    };
    result.push({ ref, title: link.title, excerpt: excerpt.slice(0, MAX_EXCERPT), truncated: excerpt.length > MAX_EXCERPT });
  }
  return result;
}

export function evidenceRemainsBound(ref, links) {
  return links.some(link => isBound(link) && link.id === ref.linkId &&
    link.link_revision === ref.linkRevision && link.source_event_id === ref.sourceEventId);
}

export async function exposeReviewEvidence(db, scopeKey, references) {
  if (!references?.length) return [];
  const ids = [...new Set(references.map(ref => ref.docId))];
  const allowed = await db.all(`
    SELECT DISTINCT d.id, d.content_revision FROM documents d JOIN document_scopes ds ON ds.doc_id = d.id
    WHERE d.id = ANY($2::text[]) AND ds.scope_key IN ($1, 'global')
  `, [scopeKey, ids]);
  const visible = new Map(allowed.map(row => [row.id, row.content_revision]));
  return references.map(ref => visible.has(ref.docId)
    ? { ...ref, status: visible.get(ref.docId) === ref.sourceRevision ? 'visible' : 'historical' }
    : { status: 'unavailable' });
}

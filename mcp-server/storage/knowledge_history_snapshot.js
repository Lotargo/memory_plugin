import { createHistorySchema, EVENT_ID, HASH, HISTORY_COLUMNS, HISTORY_META_COLUMNS, HISTORY_VERSION, REVIEW_OPERATIONS, historyError, historyState } from './knowledge_history.js';
import { isDeepStrictEqual } from 'node:util';
import { normalizeBigIntForJson } from '../db/pg_database.js';

const eventKinds = {
  fact: ['baseline_observed', 'revision_created', 'observation_gap', 'identity_ambiguous', 'moved', 'purged'],
  document: ['baseline_observed', 'revision_created', 'metadata_changed', 'purged'],
  link: ['baseline_observed', 'revision_created', 'unlinked'],
  scope: ['baseline_observed', 'access_granted', 'access_revoked'],
  operation: ['activated', 'proposed', 'approved', 'refused', 'attempted', 'succeeded', 'failed', 'review_decision', 'review_delivery'],
};

const positiveInt = value => (typeof value === 'string' || Number.isSafeInteger(value)) &&
  /^[1-9]\d{0,18}$/.test(String(value)) && BigInt(value) < 9223372036854775807n;
const address = value => typeof value === 'string' && value.length > 0;
const plainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasColumns = (value, columns) => plainObject(value) &&
  Object.keys(value).length === columns.length && columns.every(key => Object.hasOwn(value, key));

function validReviewEvidence(evidence) {
  return Array.isArray(evidence) && evidence.length <= 12 && evidence.every(ref =>
    plainObject(ref) && address(ref.linkId) && address(ref.docId) && positiveInt(ref.linkRevision) &&
    positiveInt(ref.sourceRevision) && EVENT_ID.test(ref.sourceEventId));
}

function validReviewAssessment(assessment) {
  return plainObject(assessment) && ['unverified', 'supported', 'disputed', 'needs_review'].includes(assessment.verification) &&
    (assessment.applicability === null || plainObject(assessment.applicability)) && validReviewEvidence(assessment.evidence);
}

function validReviewPayload(row) {
  const { payload } = row;
  if (row.kind === 'review_decision') {
    return row.event_id === row.operation_id && (payload === null || (
      REVIEW_OPERATIONS.includes(payload.operation) && address(payload.reason) && payload.reason.length <= 4000 &&
      plainObject(payload.actor) && address(payload.actor.channel) &&
      ['agent', 'local-operator'].includes(payload.actor.authority) &&
      EVENT_ID.test(payload.revisionId) && EVENT_ID.test(payload.previousRevisionId) &&
      HASH.test(payload.requestHash) && HASH.test(payload.previewToken) && Array.isArray(payload.epoch) &&
      validReviewAssessment(payload.assessment) && validReviewAssessment(payload.previousAssessment) && validReviewEvidence(payload.evidence)
    ));
  }
  if (row.kind === 'review_delivery') {
    return payload === null || (Array.isArray(payload.persona) && payload.persona.every(item => plainObject(item) && address(item.status)));
  }
  return true;
}

export function validateHistorySnapshot(history, blobs, { ragOnly = false } = {}) {
  if (!history || !hasColumns(history.meta, HISTORY_META_COLUMNS) || history.meta.singleton !== 1 ||
    history.meta.version !== HISTORY_VERSION || !EVENT_ID.test(history.meta.activation_id) ||
    !HASH.test(history.meta.manifest_hash) || !positiveInt(history.meta.baseline_at) || !Array.isArray(history.events)) {
    throw historyError('INVALID', 'Invalid knowledge history snapshot.');
  }
  const ids = new Map(), positions = new Set();
  for (const row of history.events) {
    if (!hasColumns(row, HISTORY_COLUMNS) || !EVENT_ID.test(row.event_id) || typeof row.operation_id !== 'string' ||
      !EVENT_ID.test(row.operation_id.replace(/^operation_/, '')) ||
      !positiveInt(row.position) || !positiveInt(row.recorded_at) || !address(row.subject_id) ||
      typeof row.scope_key !== 'string' || (row.doc_id !== null && !address(row.doc_id)) ||
      (row.fact_id !== null && !address(row.fact_id)) || !Object.hasOwn(eventKinds, row.entity) ||
      !eventKinds[row.entity].includes(row.kind) || (row.payload !== null && !plainObject(row.payload)) ||
      (row.blob_hash !== null && (row.entity !== 'document' || !HASH.test(row.blob_hash) || !blobs.has(row.blob_hash))) ||
      (ragOnly && !['document', 'scope'].includes(row.entity)) ||
      ids.has(row.event_id) || positions.has(String(row.position))) {
      throw historyError('INVALID', 'Invalid or duplicate history event.');
    }
    if ((row.entity === 'document' || row.entity === 'scope') && row.doc_id !== row.subject_id ||
      row.entity === 'fact' && (row.fact_id !== row.subject_id || !row.scope_key || row.doc_id !== null) ||
      row.entity === 'link' && (!row.scope_key || !row.doc_id) ||
      ['review_decision', 'review_delivery'].includes(row.kind) &&
        (row.fact_id !== row.subject_id || !row.scope_key || row.doc_id !== null) ||
      row.kind === 'purged' && (row.payload !== null || row.blob_hash !== null) || !validReviewPayload(row)) {
      throw historyError('INVALID', 'History event has an invalid address or payload.');
    }
    ids.set(row.event_id, row);
    positions.add(String(row.position));
  }
  for (const row of history.events) {
    const sourceId = row.entity === 'link' && row.payload?.sourceEventId;
    if (!sourceId) continue;
    const source = ids.get(sourceId);
    if (source?.entity !== 'document' || source.doc_id !== row.doc_id ||
      String(source.payload?.content_revision) !== String(row.payload.source_revision) || !source.blob_hash) {
      throw historyError('INVALID', 'History evidence points to an invalid source revision.');
    }
  }
  return history;
}

export async function assertHistoryRestoreAllowed(tx, incoming, current) {
  if (!current) return;
  if (!incoming) throw historyError('CONFLICT', 'Restore a history-free ZIP in a separate profile while history is active.');
  const events = new Map(incoming.events.map(row => [row.event_id, row]));
  const local = await tx.all('SELECT * FROM knowledge_history');
  for (const { position: _position, ...row } of local) {
    const replacement = events.get(row.event_id);
    if (['purged', 'access_revoked', 'moved'].includes(row.kind) && replacement?.kind !== row.kind) {
      throw historyError('CONFLICT', 'Snapshot predates a local privacy decision. Restore into a separate profile after reviewing access.');
    }
    if (!replacement) continue;
    const { position: _incomingPosition, ...incomingRow } = replacement;
    if (!isDeepStrictEqual(normalizeBigIntForJson(row), incomingRow)) {
      throw historyError('CONFLICT', 'The same history event ID identifies different data.');
    }
  }
}

export async function insertHistorySnapshot(tx, incoming, { replace = false } = {}) {
  const current = await historyState(tx);
  if (!current) {
    await createHistorySchema(tx, {
      activationId: incoming.meta.activation_id, baselineAt: incoming.meta.baseline_at, manifestHash: incoming.meta.manifest_hash,
    });
  } else if (replace) {
    await tx.exec('DELETE FROM knowledge_history');
    await tx.run('UPDATE knowledge_history_meta SET activation_id = $1, baseline_at = $2, manifest_hash = $3 WHERE singleton = 1',
      [incoming.meta.activation_id, incoming.meta.baseline_at, incoming.meta.manifest_hash]);
  }
  const columns = replace ? HISTORY_COLUMNS : HISTORY_COLUMNS.slice(1);
  const placeholders = columns.map((col, i) => `$${i + 1}${col === 'payload' ? '::jsonb' : ''}`);
  const ordered = [...incoming.events].sort((a, b) => BigInt(a.position) < BigInt(b.position) ? -1 : 1);
  for (const row of ordered) {
    const params = columns.map(col => col === 'payload' && row.payload !== null ? JSON.stringify(row.payload) : row[col]);
    const saved = await tx.get(`INSERT INTO knowledge_history (${columns.join(', ')})
      VALUES (${placeholders.join(', ')}) ON CONFLICT (event_id) DO NOTHING RETURNING event_id`, params);
    if (saved) continue;
    const same = await tx.get(`SELECT 1 FROM knowledge_history WHERE ${columns.map((col, i) =>
      `${col} IS NOT DISTINCT FROM ${placeholders[i]}`).join(' AND ')}`, params);
    if (!same) throw historyError('CONFLICT', 'The same history event ID identifies different data.');
  }
  if (replace) {
    const next = ordered.length ? BigInt(ordered.at(-1).position) + 1n : 1n;
    await tx.exec(`ALTER TABLE knowledge_history ALTER COLUMN position RESTART WITH ${next}`);
  }
}

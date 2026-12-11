import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { captureLocal, canonical, packPayload, sha256, stateHash, TABLES_V2, unpackPayload } from '../admin/full_snapshot.js';
import { getConfig, assertLocalMemoryReady } from '../config/config_manager.js';
import { BLOBS_DIR, getDatabase } from '../db/database.js';
import { normalizeBigIntForJson, readExistingPg } from '../db/pg_database.js';
import { MEMORY_DIR, parseMeta, storeFilePath } from '../memory.js';
import { readBlob } from '../storage/blob_store.js';
import {
  appendHistory, createHistorySchema, EVENT_ID, HASH, historyEpoch, historyError, historyState, notebookOwnsFile, notebookRecords,
} from '../storage/knowledge_history.js';
import { journalPath } from '../storage/knowledge_recovery.js';
import { hasKnowledgeSchema } from '../storage/knowledge_schema.js';
import { atomicWrite, withSnapshotLock } from '../storage/snapshot_lock.js';

function notebookManifest(notebooks) {
  return notebooks.map(({ file, content }) => {
    const bytes = fs.readFileSync(path.join(MEMORY_DIR, file));
    if (!bytes.equals(Buffer.from(content))) throw historyError('CONFLICT', 'Notebook bytes changed or are not valid UTF-8.');
    return { file, sha256: sha256(bytes) };
  });
}

function baselineReport(snapshot) {
  const keys = new Map(), omissions = [], blocked = new Set();
  let facts = 0;
  for (const { file, content } of snapshot.notebooks) {
    const scopeKey = notebookScope(file, content);
    if (keys.has(scopeKey) || (fs.existsSync(storeFilePath(scopeKey)) &&
      path.basename(storeFilePath(scopeKey)).toLowerCase() !== file.toLowerCase())) {
      omissions.push({ scopeKey, file, reason: 'AMBIGUOUS_NOTEBOOK' });
      blocked.add(scopeKey);
      continue;
    }
    keys.set(scopeKey, content);
  }
  for (const [scopeKey, content] of keys) {
    if (blocked.has(scopeKey)) continue;
    const { records, noId } = notebookRecords(content);
    if (noId) omissions.push({ scopeKey, count: noId, reason: 'FACT_ID_MISSING' });
    for (const [factId, record] of records) {
      if (record) facts++;
      else omissions.push({ scopeKey, factId, reason: 'FACT_ID_AMBIGUOUS' });
    }
  }
  const sourceVersions = new Map(snapshot.tables.documents.map(doc => [doc.id, doc.content_revision]));
  for (const link of snapshot.tables.knowledge_links) {
    if (!link.fact_id || !link.source_revision || sourceVersions.get(link.doc_id) !== link.source_revision) {
      omissions.push({ linkId: link.id, reason: 'EVIDENCE_REVISION_UNKNOWN' });
    }
  }
  return {
    status: omissions.length ? 'PARTIAL' : 'OK', beforeBaseline: 'UNKNOWN',
    facts, documents: snapshot.tables.documents.length, links: snapshot.tables.knowledge_links.length, omissions,
  };
}

function notebookScope(file, content) {
  return file.toLowerCase() === 'global.md' ? 'global' : parseMeta(content).key || file.slice(0, -3);
}

async function activationInputs(db, operationId) {
  if (!(await hasKnowledgeSchema(db))) throw historyError('MIGRATION_REQUIRED', 'Run the separate knowledge migrate command (K2) first.');
  let snapshot;
  try { snapshot = await captureLocal(db, MEMORY_DIR, BLOBS_DIR, getConfig(), false); }
  catch { throw historyError('RECOVERY_REQUIRED', 'The complete input snapshot is unavailable. Check Notebook and saved source integrity.'); }
  const epoch = await historyEpoch(db);
  const report = baselineReport(snapshot);
  const manifest = { snapshotHash: stateHash(snapshot), notebooks: notebookManifest(snapshot.notebooks), epoch };
  const manifestHash = stateHash(manifest);
  return { snapshot, epoch, report, manifest, manifestHash, previewToken: stateHash(['activate-history-v1', operationId, manifestHash]) };
}

async function seedBaseline(tx, snapshot, operationId, recordedAt, report) {
  const blocked = new Set(report.omissions.filter(item => item.reason === 'AMBIGUOUS_NOTEBOOK').map(item => item.scopeKey));
  const append = (data) => appendHistory(tx, { operationId, recordedAt, kind: 'baseline_observed', ...data });
  for (const { file, content } of snapshot.notebooks) {
    const scopeKey = notebookScope(file, content);
    if (blocked.has(scopeKey)) continue;
    for (const [factId, payload] of notebookRecords(content).records) {
      await append({ entity: 'fact', subjectId: factId, scopeKey, factId, payload,
        kind: payload ? 'baseline_observed' : 'identity_ambiguous' });
    }
  }
  const sources = new Map();
  for (const doc of snapshot.tables.documents) {
    const eventId = await append({ entity: 'document', subjectId: doc.id, docId: doc.id, blobHash: doc.blob_hash, payload: doc });
    sources.set(doc.id, { eventId, revision: doc.content_revision });
  }
  for (const row of snapshot.tables.document_scopes) {
    await append({ entity: 'scope', scopeKey: row.scope_key, subjectId: row.doc_id, docId: row.doc_id });
  }
  for (const link of snapshot.tables.knowledge_links) {
    const { fact_text: _text, ...fields } = link;
    const source = sources.get(link.doc_id);
    const payload = { ...fields, sourceEventId: source?.revision === link.source_revision ? source.eventId : null };
    await append({ entity: 'link', scopeKey: link.fact_key, subjectId: link.id, docId: link.doc_id, factId: link.fact_id, payload });
  }
}

export async function activateKnowledgeHistory(input, { afterCommit, beforeCommit } = {}) {
  assertLocalMemoryReady();
  if (!['preview', 'activate'].includes(input.action)) throw historyError('INVALID', 'Select preview or activate.');
  if (input.action === 'preview') {
    const result = await readExistingPg(async (db) => {
      if (fs.existsSync(journalPath(MEMORY_DIR))) throw historyError('BUSY', 'Notebook publication is pending.');
      const state = await historyState(db);
      if (state) return { status: 'active', activationId: state.activation_id };
      const operationId = randomUUID();
      const { report, manifest, manifestHash, previewToken } = await activationInputs(db, operationId);
      if (fs.existsSync(journalPath(MEMORY_DIR))) throw historyError('BUSY', 'Notebook publication is pending.');
      return { status: 'preview', operationId, previewToken, manifestHash, manifest, report };
    });
    if (!result) throw historyError('MIGRATION_REQUIRED', 'An existing K2 database is required.');
    return result;
  }
  const { operationId, previewToken, confirm } = input;
  if (!EVENT_ID.test(operationId || '') || !HASH.test(previewToken || '')) throw historyError('INVALID', 'Use the operation ID and token from preview.');
  if (confirm !== true) throw historyError('CONFIRMATION', 'Review and explicitly confirm history activation.');
  return withSnapshotLock(MEMORY_DIR, async () => {
    const db = await getDatabase();
    const state = await historyState(db);
    if (state) {
      const previous = await db.get(
        "SELECT payload FROM knowledge_history WHERE entity = 'operation' AND kind = 'activated' AND operation_id = $1", [operationId]);
      if (previous?.payload?.previewToken !== previewToken || canonical(previous.payload.epoch) !== canonical(await historyEpoch(db))) {
        throw historyError('CONFLICT', 'This activation receipt belongs to a different operation or storage generation.');
      }
      return previous.payload.receipt;
    }
    const prepared = await db.withTransaction(tx => activationInputs(tx, operationId), { isolation: 'REPEATABLE READ' });
    if (prepared.previewToken !== previewToken) throw historyError('CONFLICT', 'Activation inputs changed. Review a new preview.');
    const backup = `.knowledge-backups/${operationId}.zip`;
    const backupPath = path.join(MEMORY_DIR, backup);
    const bytes = await packPayload(prepared.snapshot);
    const checksum = sha256(bytes);
    atomicWrite(backupPath, bytes, { renameRetries: 10 });
    await unpackPayload(fs.readFileSync(backupPath), checksum, prepared.manifest.snapshotHash);
    const receipt = {
      status: 'active', operationId, backup, backupSha256: checksum, manifestHash: prepared.manifestHash,
      baselineAt: Date.now(), report: prepared.report,
    };
    await db.withTransaction(async (tx) => {
      await tx.advisoryLock('memory_agent:knowledge_commit');
      await tx.advisoryLock('memory_agent:restore');
      await tx.exec("SET LOCAL lock_timeout = '15000ms'");
      await tx.exec(`LOCK TABLE ${[...Object.keys(TABLES_V2), 'graph_nodes', 'sync_state'].join(', ')} IN SHARE ROW EXCLUSIVE MODE`);
      if (await historyState(tx) || (await activationInputs(tx, operationId)).previewToken !== previewToken) {
        throw historyError('CONFLICT', 'Activation inputs changed during backup. Review a new preview.');
      }
      await createHistorySchema(tx, {
        activationId: operationId, baselineAt: receipt.baselineAt, manifestHash: prepared.manifestHash,
      });
      await seedBaseline(tx, prepared.snapshot, operationId, receipt.baselineAt, prepared.report);
      await appendHistory(tx, {
        operationId, entity: 'operation', subjectId: operationId, kind: 'activated', recordedAt: receipt.baselineAt,
        payload: { receipt, previewToken, epoch: prepared.epoch },
      });
      if (beforeCommit) await beforeCommit();
      if (canonical(notebookManifest(prepared.snapshot.notebooks)) !== canonical(prepared.manifest.notebooks) ||
        canonical(fs.readdirSync(MEMORY_DIR).filter(file => file.endsWith('.md')).sort()) !==
        canonical(prepared.snapshot.notebooks.map(row => row.file))) {
        throw historyError('CONFLICT', 'Notebook changed before activation.');
      }
    });
    if (afterCommit) await afterCommit();
    return receipt;
  });
}

export async function readKnowledgeTimeline(input) {
  assertLocalMemoryReady();
  const { scopeKey, subjectId, entity, eventId, cursor } = input;
  const limit = Number(input.limit ?? 30);
  const textOffset = Number(input.textOffset ?? 0);
  if (![scopeKey, subjectId].every(value => typeof value === 'string' && value.length && value.length <= 2048 && !/[\x00-\x1f]/.test(value)) ||
    !['fact', 'document', 'link'].includes(entity) || !Number.isInteger(limit) || limit < 1 || limit > 100 ||
    (eventId !== undefined && !EVENT_ID.test(eventId)) || (cursor !== undefined && typeof cursor !== 'string') || (eventId && cursor) ||
    (input.textOffset !== undefined && (!eventId || entity !== 'document' || !Number.isSafeInteger(textOffset) || textOffset < 0))) {
    throw historyError('INVALID', 'Provide a scope, entity, ID and a limit between 1 and 100.');
  }
  const result = await readExistingPg(async (db) => {
    if (fs.existsSync(journalPath(MEMORY_DIR))) throw historyError('BUSY', 'Notebook publication is pending.');
    const state = await historyState(db);
    if (!state) return { status: 'UNKNOWN', reason: 'HISTORY_INACTIVE' };
    const key = entity === 'document' ? '' : scopeKey;
    const match = [entity, key, subjectId];
    const selection = stateHash([scopeKey, match, state.activation_id, await historyEpoch(db)]);
    let before = null;
    if (cursor) {
      const [stamp, offset] = cursor.split('.');
      if (stamp !== selection || !/^[1-9]\d{0,17}$/.test(offset || '') || cursor !== `${stamp}.${offset}`) {
        throw historyError('CONFLICT', 'Timeline cursor belongs to a different selection or storage generation.');
      }
      before = offset;
    }
    const visible = async (docId) => Boolean(await db.get(
      'SELECT 1 FROM document_scopes WHERE doc_id = $1 AND scope_key IN ($2, $3) LIMIT 1', [docId, scopeKey, 'global']));
    let allowed = true, record = null, known = null;
    if (entity === 'document') {
      allowed = await visible(subjectId);
      if (!allowed) known = await db.get(
        "SELECT kind FROM knowledge_history WHERE entity = 'scope' AND scope_key IN ($1, 'global') AND doc_id = $2 ORDER BY position DESC LIMIT 1",
        [scopeKey, subjectId]);
    } else {
      const current = entity === 'link' ? await db.get(
        'SELECT fact_id, doc_id FROM knowledge_links WHERE fact_key = $1 AND id = $2', [scopeKey, subjectId]) : { fact_id: subjectId };
      const file = storeFilePath(scopeKey);
      const content = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
      const ownsNotebook = content !== null && notebookOwnsFile(path.basename(file), content, scopeKey);
      record = current?.fact_id && ownsNotebook ? notebookRecords(content).records.get(current.fact_id) : undefined;
      allowed = Boolean(record && (entity !== 'link' || await visible(current.doc_id)));
      known = await db.get(
        'SELECT kind, payload FROM knowledge_history WHERE entity = $1 AND scope_key = $2 AND subject_id = $3 ORDER BY position DESC LIMIT 1', match);
      if (entity === 'fact') {
        if (record === null) return { status: 'UNKNOWN', reason: 'AMBIGUOUS_ID', beforeBaseline: 'UNKNOWN' };
        if (record?.sha256 !== known?.payload?.sha256) {
          return { status: 'UNKNOWN', reason: 'OBSERVATION_GAP', beforeBaseline: 'UNKNOWN' };
        }
      }
    }
    if (!allowed) {
      if (!known) throw historyError('NOT_FOUND', 'No accessible timeline for this address.');
      const tombstone = entity === 'document' && await db.get(
        "SELECT kind FROM knowledge_history WHERE entity = 'document' AND subject_id = $1 ORDER BY position DESC LIMIT 1", [subjectId]);
      return {
        status: 'UNKNOWN', beforeBaseline: 'UNKNOWN',
        reason: known.kind === 'purged' || tombstone?.kind === 'purged' ? 'PURGED'
          : known.kind === 'identity_ambiguous' ? 'AMBIGUOUS_ID' : 'ACCESS_OR_CONTENT_UNAVAILABLE',
      };
    }
    const rows = await db.all(`
      SELECT * FROM knowledge_history WHERE entity = $1 AND scope_key = $2 AND subject_id = $3
        AND ($4::text IS NULL OR event_id = $4) AND ($5::bigint IS NULL OR position < $5)
        AND position >= COALESCE((
          SELECT MAX(ambiguous.position) FROM knowledge_history ambiguous
          WHERE ambiguous.entity = 'fact' AND ambiguous.entity = $1 AND ambiguous.scope_key = $2
            AND ambiguous.subject_id = $3 AND ambiguous.kind = 'identity_ambiguous'
        ), 0)
      ORDER BY position DESC LIMIT $6
    `, [...match, eventId || null, before, limit + 1]);
    const items = [];
    for (const row of rows.slice(0, limit)) {
      const exposed = normalizeBigIntForJson(row);
      if (row.entity === 'link' && !(await visible(row.doc_id))) {
        exposed.payload = null;
        exposed.reason = 'SOURCE_ACCESS_REVOKED';
      }
      if (row.entity === 'fact' && row.kind === 'moved') exposed.payload = null;
      if (eventId && row.blob_hash) {
        try {
          const text = await readBlob(row.blob_hash, BLOBS_DIR);
          if (sha256(text) !== row.blob_hash) throw new Error('Stored content failed integrity validation.');
          const textEnd = textOffset + 12000;
          exposed.normalizedText = text.slice(textOffset, textEnd);
          exposed.nextTextOffset = text.length > textEnd ? textEnd : null;
          exposed.artifact = 'normalized_text';
        } catch { exposed.reason = 'SOURCE_COPY_UNAVAILABLE'; }
      }
      items.push(exposed);
    }
    if (eventId && !items.length) throw historyError('NOT_FOUND', 'Revision is unavailable at this address.');
    return {
      status: items.some(item => item.reason || /gap|ambiguous/.test(item.kind)) ? 'PARTIAL' : 'OK',
      baselineAt: Number(state.baseline_at), beforeBaseline: 'UNKNOWN', items,
      nextCursor: rows.length > limit ? `${selection}.${rows[limit - 1].position}` : null,
    };
  });
  if (fs.existsSync(journalPath(MEMORY_DIR))) throw historyError('BUSY', 'Notebook publication is pending.');
  return result ?? { status: 'UNKNOWN', reason: 'STORAGE_UNAVAILABLE' };
}

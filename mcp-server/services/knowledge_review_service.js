import { readFileSync, statSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { sha256, stateHash } from '../admin/full_snapshot.js';
import { assertLocalMemoryReady, readConfig } from '../config/config_manager.js';
import { getDatabase } from '../db/database.js';
import { readExistingPg } from '../db/pg_database.js';
import { factBody, factMeta, factTitle, isDirectiveFact, isDisabledFact, isExpiredLine, isRetractedFact, isSuperseded, withMeta } from '../fact_format.js';
import { extractFacts, GLOBAL_KEY, MEMORY_DIR, memoryFileName, storeFilePath } from '../memory.js';
import { syncPersonaPrompts } from '../prompt_manager.js';
import { appendHistory, EVENT_ID, HASH, REVIEW_OPERATIONS, historyEpoch, historyError, historyState, notebookOwnsFile, notebookRecords } from '../storage/knowledge_history.js';
import { commitKnowledge, journalPath } from '../storage/knowledge_recovery.js';
import { rebuildLinkProjections } from '../storage/knowledge_schema.js';
import { withSnapshotLock } from '../storage/snapshot_lock.js';
import { insertFactLink } from './knowledge_links_service.js';
import { describeReviewLink, evidenceRemainsBound, exposeReviewEvidence, reviewEvidence, reviewLinks } from './knowledge_review_evidence.js';
import { planNotebookSupersede } from './notebook_service.js';

const authorities = { cli: 'local-operator', dashboard: 'local-operator', tui: 'local-operator', mcp: 'agent', opencode: 'agent' };
const MAX_NOTEBOOK_BYTES = 16 * 1024 * 1024;
const MAX_LINKS_SHOWN = 100;
const CONTEXT_NOTICE = 'Refresh existing client sessions to pick up changes to active context.';
const defaultAssessment = () => ({ verification: 'unverified', applicability: null, evidence: [] });

function text(value, label, max) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) {
    throw historyError('INVALID', `${label} requires nonempty text of up to ${max} characters.`);
  }
  return value.trim();
}

function object(value, keys, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) {
    throw historyError('INVALID', `Invalid ${label} fields.`);
  }
  return value;
}

function time(value, label) {
  const raw = text(value, label, 32);
  const parsed = new Date(raw);
  if (!/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z)?$/.test(raw) ||
    !Number.isFinite(parsed.getTime()) || !parsed.toISOString().startsWith(raw.replace(/Z$/, ''))) {
    throw historyError('INVALID', `${label} requires an ISO date or UTC timestamp.`);
  }
  return parsed.toISOString();
}

function reviewInput(input) {
  const { action, scopeKey, factRef, operationId, previewToken, expectedVersion } = input;
  if (!['inspect', 'preview', 'apply', 'receipt'].includes(action) ||
    typeof scopeKey !== 'string' || !scopeKey.trim() || scopeKey.length > 2048 || /[\x00-\x1f]/.test(scopeKey) ||
    typeof factRef !== 'string' || !/^id:[^\x00-\x20]{1,2048}$/.test(factRef)) {
    throw historyError('INVALID', 'Select a review action, an explicit scope and a stable id: fact reference.');
  }
  const target = { scopeKey, factId: factRef.slice(3) };
  if (action === 'inspect') return { ...target, cursor: input.cursor };
  if ((action !== 'preview' || operationId !== undefined) && !EVENT_ID.test(operationId || '')) {
    throw historyError('INVALID', 'Use the operation ID from preview.');
  }
  if (action === 'receipt') return { ...target, operationId };
  if (action === 'apply' && !HASH.test(previewToken || '')) {
    throw historyError('INVALID', 'Use the exact preview token.');
  }
  if (action === 'apply' && input.confirm !== true) throw historyError('CONFIRMATION', 'Review and explicitly confirm the decision.');
  if (expectedVersion !== undefined && !HASH.test(expectedVersion)) throw historyError('INVALID', 'Invalid review version.');
  const { operation } = input;
  if (!REVIEW_OPERATIONS.includes(operation)) throw historyError('INVALID', 'Unknown review operation.');
  const raw = object(input.fields, ['reason', 'observedAt', 'applicability', 'linkIds', 'replacement', 'decisionId'], 'decision');
  const reason = text(raw.reason, 'Reason', 4000);
  const observedAt = raw.observedAt === undefined ? null : time(raw.observedAt, 'Observed at');
  if (Object.hasOwn(raw, 'applicability') && !['verify', 'set-applicability'].includes(operation)) {
    throw historyError('INVALID', 'Use verify or set-applicability to change recorded conditions.');
  }
  let applicability = null;
  if (raw.applicability != null) {
    const fields = object(raw.applicability, ['environment', 'version', 'conditions', 'validFrom', 'validTo'], 'applicability');
    applicability = {
      environment: fields.environment == null ? null : text(fields.environment, 'Environment', 160),
      version: fields.version == null ? null : text(fields.version, 'Version', 160),
      conditions: fields.conditions == null ? null : text(fields.conditions, 'Conditions', 1200),
      validFrom: fields.validFrom == null ? null : time(fields.validFrom, 'Valid from'),
      validTo: fields.validTo == null ? null : time(fields.validTo, 'Valid to'),
    };
    if (applicability.validFrom && applicability.validTo && applicability.validFrom > applicability.validTo) {
      throw historyError('INVALID', 'Valid from must precede or equal valid to.');
    }
    if (!Object.values(applicability).some(Boolean)) applicability = null;
  }
  const linkIds = raw.linkIds ?? [];
  if (!Array.isArray(linkIds) || linkIds.length > 12 || !linkIds.every(id => typeof id === 'string' && /^[^\x00-\x20]{1,2048}$/.test(id)) ||
    new Set(linkIds).size !== linkIds.length) throw historyError('INVALID', 'Select up to 12 distinct linked sources.');
  if (operation === 'verify' && !linkIds.length) throw historyError('INVALID', 'Confirmation requires a saved source revision as evidence.');
  if (operation === 'set-applicability' && !Object.hasOwn(raw, 'applicability')) {
    throw historyError('INVALID', 'Set applicability conditions or explicitly clear them with null.');
  }
  let replacement = null;
  if (operation === 'supersede') {
    const fields = object(raw.replacement, ['title', 'body'], 'replacement');
    replacement = {
      title: fields.title === undefined ? null : text(fields.title, 'Replacement title', 500),
      body: text(fields.body, 'Replacement body', 50000),
    };
  } else if (raw.replacement !== undefined) throw historyError('INVALID', 'Only supersede takes replacement text.');
  if (operation === 'reverse' ? !EVENT_ID.test(raw.decisionId || '') || linkIds.length || raw.applicability !== undefined
    : raw.decisionId !== undefined) throw historyError('INVALID', 'Reverse requires the exact decision ID and a reason.');
  return {
    ...target, operation, operationId: operationId ?? randomUUID(), expectedVersion: expectedVersion ?? null,
    fields: { reason, observedAt, applicability, hasApplicability: Object.hasOwn(raw, 'applicability'),
      linkIds: [...linkIds].sort(), replacement, decisionId: raw.decisionId ?? null },
  };
}

function loadNotebook(scopeKey) {
  const file = storeFilePath(scopeKey);
  let bytes;
  try {
    if (statSync(file).size > MAX_NOTEBOOK_BYTES) throw historyError('INVALID', 'The Notebook is too large for a review preview.');
    bytes = readFileSync(file);
  } catch (error) {
    if (error.code === 'ENOENT') throw historyError('NOT_FOUND', 'No accessible Notebook at this address.');
    throw error;
  }
  const content = bytes.toString('utf8');
  if (!bytes.equals(Buffer.from(content)) || !notebookOwnsFile(memoryFileName(scopeKey), content, scopeKey)) {
    throw historyError('CONFLICT', 'Notebook encoding or ownership could not be verified.');
  }
  return content;
}

function requireRecord(content, factId) {
  const record = notebookRecords(content).records.get(factId);
  if (record === null) throw historyError('CONFLICT', 'The fact ID is ambiguous.');
  if (!record) throw historyError('NOT_FOUND', 'No accessible fact at this address.');
  return record;
}

const latestRevision = (db, scopeKey, factId) => db.get(`
  SELECT event_id, payload FROM knowledge_history WHERE entity = 'fact' AND scope_key = $1 AND subject_id = $2
  ORDER BY position DESC LIMIT 1
`, [scopeKey, factId]);

const latestDecision = (db, scopeKey, factId) => db.get(`
  SELECT event_id, payload FROM knowledge_history WHERE entity = 'operation' AND kind = 'review_decision'
    AND scope_key = $1 AND subject_id = $2 ORDER BY position DESC LIMIT 1
`, [scopeKey, factId]);

async function reviewEpoch(db) {
  const state = await historyState(db);
  if (!state) throw historyError('MIGRATION_REQUIRED', 'Activate knowledge history for this profile first.');
  return [state.activation_id, ...await historyEpoch(db)];
}

function currentAssessment(assessment, links) {
  if (!assessment) return defaultAssessment();
  if (assessment.verification === 'supported' &&
    (!assessment.evidence.length || assessment.evidence.some(ref => !evidenceRemainsBound(ref, links)))) {
    return { ...assessment, verification: 'needs_review' };
  }
  return assessment;
}

async function reviewState(db, request, content) {
  const { scopeKey, factId } = request;
  const record = requireRecord(content, factId);
  const epoch = await reviewEpoch(db);
  const revision = await latestRevision(db, scopeKey, factId);
  if (revision?.payload?.sha256 !== record.sha256) {
    throw historyError('CONFLICT', 'The current text has a history observation gap. Reconcile the Notebook before reviewing it.');
  }
  const decision = await latestDecision(db, scopeKey, factId);
  const links = await reviewLinks(db, scopeKey, factId, record.record);
  const assessment = currentAssessment(decision?.payload?.revisionId === revision.event_id ? decision.payload.assessment : null, links);
  return {
    epoch, line: record.record, revisionId: revision.event_id, decision, links, assessment,
    version: stateHash([epoch, sha256(content), revision.event_id, decision?.event_id ?? null, links]),
  };
}

function describeFact(line) {
  return {
    factRef: `id:${factMeta(line).id}`, title: factTitle(line), body: factBody(line),
    kind: isDirectiveFact(line) ? 'directive' : 'fact', disabled: isDisabledFact(line),
    lifecycle: isRetractedFact(line) ? 'retracted' : isSuperseded(line) ? 'superseded' : 'current',
  };
}

async function readOnly(request, work) {
  const requireIdle = () => {
    try { statSync(journalPath(MEMORY_DIR)); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    throw historyError('BUSY', 'Notebook publication is pending. Retry after recovery.');
  };
  requireIdle();
  const result = await readExistingPg(async db => {
    const content = loadNotebook(request.scopeKey);
    const result = await work(db, content);
    requireIdle();
    if (sha256(loadNotebook(request.scopeKey)) !== sha256(content)) {
      throw historyError('CONFLICT', 'Notebook changed during reading. Reload before continuing.');
    }
    return result;
  });
  if (!result) throw historyError('UNAVAILABLE', 'Open the existing PostgreSQL runtime to read saved reviews.');
  return result;
}

async function describeDecision(db, row) {
  const { payload, scope_key: scopeKey } = row;
  const { assessment, evidence, ...decision } = payload;
  return {
    ...decision, operationId: row.operation_id, recordedAt: Number(row.recorded_at),
    assessment: await describeAssessment(db, scopeKey, assessment),
    evidence: await exposeReviewEvidence(db, scopeKey, evidence),
  };
}

async function describeAssessment(db, scopeKey, assessment) {
  return { ...assessment, evidence: await exposeReviewEvidence(db, scopeKey, assessment.evidence) };
}

async function inspect(db, request, content) {
  const state = await reviewState(db, request, content);
  const selection = stateHash([state.epoch, request.scopeKey, request.factId]);
  const cursor = request.cursor ?? null;
  const before = typeof cursor === 'string' && cursor.startsWith(`${selection}.`) ? cursor.slice(65) : null;
  if (cursor !== null && !/^[1-9]\d{0,17}$/.test(before || '')) {
    throw historyError('CONFLICT', 'Review cursor belongs to another record or storage generation.');
  }
  const rows = await db.all(`
    SELECT * FROM knowledge_history WHERE entity = 'operation' AND kind = 'review_decision'
      AND scope_key = $1 AND subject_id = $2 AND payload IS NOT NULL AND ($3::bigint IS NULL OR position < $3)
    ORDER BY position DESC LIMIT 21
  `, [request.scopeKey, request.factId, before]);
  const decisions = [];
  for (const row of rows.slice(0, 20)) {
    const { requestHash, previewToken, epoch, previousAssessment, ...decision } = await describeDecision(db, row);
    decisions.push(decision);
  }
  const canReverse = state.decision?.payload?.revisionId === state.revisionId && state.decision.payload.operation !== 'reverse';
  return {
    scopeKey: request.scopeKey, fact: describeFact(state.line), version: state.version, revisionId: state.revisionId,
    assessment: await describeAssessment(db, request.scopeKey, state.assessment), decisions,
    reversibleDecisionId: canReverse ? state.decision.event_id : null,
    links: state.links.slice(0, MAX_LINKS_SHOWN).map(describeReviewLink), linkCount: state.links.length,
    nextCursor: rows.length > 20 ? `${selection}.${rows[19].position}` : null,
  };
}

function changeNotebook(content, edits, addition) {
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const changed = content.split('\n').map(line => !edits.has(line) ? line :
    edits.get(line) + (line.endsWith('\r') ? '\r' : '')).join('\n');
  return addition ? changed + (changed.endsWith('\n') ? '' : eol) + addition + eol : changed;
}

function retainedDirective(line, patch) {
  return withMeta(line, { ...patch, ...(isDirectiveFact(line) ? { disabled: '1' } : {}) });
}

async function plan(db, request, actor, content) {
  const { operation, operationId, scopeKey, fields } = request;
  const state = await reviewState(db, request, content);
  if (request.expectedVersion && request.expectedVersion !== state.version) {
    throw historyError('CONFLICT', 'The fact, review, or evidence changed. Review a new preview.');
  }
  const directive = isDirectiveFact(state.line);
  if (directive && actor.authority !== 'local-operator' && operation !== 'request-review') {
    throw historyError('CONFIRMATION', 'A directive decision requires explicit confirmation from the local operator.');
  }
  const before = describeFact(state.line);
  if (before.lifecycle !== 'current' && ['retract', 'supersede'].includes(operation)) {
    throw historyError('CONFLICT', 'This fact has already been withdrawn or replaced.');
  }
  const evidence = await reviewEvidence(db, state.links, { ...fields, operation });
  let line = state.line, addedLine = null, reversedReplacement = null, replacementVersion = null;
  let assessment = { ...state.assessment };
  if (fields.hasApplicability) {
    if (stateHash(assessment.applicability) !== stateHash(fields.applicability) && assessment.verification === 'supported') {
      assessment.verification = 'needs_review';
    }
    assessment.applicability = fields.applicability;
  }
  const status = { verify: 'supported', dispute: 'disputed', 'request-review': 'needs_review' }[operation];
  if (status) {
    assessment.verification = status;
    assessment.evidence = evidence.map(item => item.ref);
  }

  if (operation === 'retract') line = withMeta(line, { retracted: '1' });
  if (operation === 'supersede') {
    const meta = factMeta(line);
    const replacementId = `f_${operationId.replaceAll('-', '')}`;
    const replacement = planNotebookSupersede(extractFacts(content), line, {
      title: fields.replacement.title ?? before.title, body: fields.replacement.body,
      kind: before.kind, tags: meta.tags, ttl: meta.ttl, keep: meta.keep === '1',
      disabled: directive && (isDisabledFact(line) || isExpiredLine(line)),
    }, replacementId);
    line = replacement.retired;
    addedLine = replacement.replacement;
  }
  if (operation === 'reverse') {
    const { event_id: decisionId, payload: decision } = state.decision ?? {};
    if (decisionId !== fields.decisionId || decision?.revisionId !== state.revisionId || decision.operation === 'reverse') {
      throw historyError('CONFLICT', 'Reverse the latest decision for this exact revision.');
    }
    assessment = currentAssessment(decision.previousAssessment, state.links);
    if (decision.operation === 'retract') line = retainedDirective(line, { retracted: null });
    if (decision.operation === 'supersede') {
      const replacement = await reviewState(db, { scopeKey, factId: decision.replacementId }, content);
      if (replacement.revisionId !== decision.replacementRevisionId ||
        replacement.decision?.payload?.revisionId === replacement.revisionId || !isSuperseded(line)) {
        throw historyError('CONFLICT', 'The replacement has changed. Review it separately.');
      }
      replacementVersion = replacement.version;
      reversedReplacement = { before: replacement.line, after: withMeta(replacement.line, { retracted: '1' }) };
      line = retainedDirective(line, { supersededBy: null });
    }
  }
  const edits = new Map();
  if (state.line !== line) edits.set(state.line, line);
  if (reversedReplacement) edits.set(reversedReplacement.before, reversedReplacement.after);
  const fileChanged = edits.size > 0 || addedLine !== null;
  const files = fileChanged ? [{ scopeKey, file: memoryFileName(scopeKey), content: changeNotebook(content, edits, addedLine) }] : [];
  const after = describeFact(line);
  const replacement = addedLine ? describeFact(addedLine) : null;
  const withdrawnReplacement = reversedReplacement ? describeFact(reversedReplacement.after) : null;
  const previewToken = stateHash(['review-v1', request, actor, state.version, replacementVersion, after, replacement,
    withdrawnReplacement, evidence, assessment]);
  const view = {
    status: 'preview', scopeKey, operation, operationId, previewToken, version: state.version, revisionId: state.revisionId,
    actor, before, after, replacement, withdrawnReplacement, reason: fields.reason, observedAt: fields.observedAt,
    reverses: fields.decisionId,
    previousAssessment: await describeAssessment(db, scopeKey, state.assessment),
    assessment: await describeAssessment(db, scopeKey, assessment),
    links: state.links.slice(0, MAX_LINKS_SHOWN).map(describeReviewLink), linkCount: state.links.length, evidence,
    effects: { copyEvidenceToReplacement: replacement ? evidence.map(item => item.ref.linkId) : [],
      activeContextChanged: fileChanged, syncPersona: fileChanged && directive && scopeKey === GLOBAL_KEY },
  };
  return { view, state, files, addedLine, assessment, evidence: evidence.map(item => item.ref) };
}

const findReceipt = (db, operationId) => db.get(`
  SELECT * FROM knowledge_history WHERE entity = 'operation' AND kind = 'review_decision' AND event_id = $1
`, [operationId]);

async function publicReceipt(db, row) {
  const delivery = row.payload.syncPersona ? await db.get(`
    SELECT payload FROM knowledge_history WHERE entity = 'operation' AND kind = 'review_delivery'
      AND operation_id = $1 AND scope_key = $2 AND subject_id = $3 ORDER BY position DESC LIMIT 1
  `, [row.operation_id, row.scope_key, row.subject_id]) : null;
  const { requestHash, previewToken, epoch, previousAssessment, syncPersona, ...decision } = await describeDecision(db, row);
  const persona = delivery?.payload?.persona ?? [];
  const pending = syncPersona && !delivery;
  return {
    ...decision, scopeKey: row.scope_key, factRef: `id:${row.subject_id}`, persona,
    deliveryPending: pending, status: pending || persona.some(item => item.status === 'failed') ? 'partial' : 'saved',
    ...(decision.activeContextChanged ? { contextNotice: CONTEXT_NOTICE } : {}),
  };
}

function requireReceipt(row, request) {
  if (!row?.payload || row.scope_key !== request.scopeKey || row.subject_id !== request.factId) {
    throw historyError('NOT_FOUND', 'No accessible receipt for this operation.');
  }
}

async function finishApply(db, row, deliverPersona) {
  const receipt = await publicReceipt(db, row);
  if (!receipt.deliveryPending) return receipt;
  let persona = [{ status: 'disabled_by_environment' }];
  if (process.env.MEMORY_DISABLE_PERSONA_SYNC !== '1') {
    try {
      persona = (await deliverPersona()).map(({ name, status }) => ({ ...(name ? { name } : {}), status }));
    } catch { persona = [{ status: 'failed' }]; }
  }
  try {
    await db.withTransaction(async tx => {
      await tx.advisoryLock('memory_agent:knowledge_commit');
      await tx.advisoryLock('memory_agent:restore');
      if (stateHash(await reviewEpoch(tx)) !== stateHash(row.payload.epoch)) {
        throw historyError('CONFLICT', 'Storage changed after the review was saved.');
      }
      await appendHistory(tx, {
        entity: 'operation', kind: 'review_delivery', operationId: row.operation_id,
        scopeKey: row.scope_key, factId: row.subject_id, subjectId: row.subject_id, payload: { persona },
      });
    });
  } catch {
    return { ...receipt, persona };
  }
  return publicReceipt(db, row);
}

async function apply(db, request, actor, input, { afterCommit, deliverPersona }) {
  const { scopeKey, factId, operationId, operation, fields } = request;
  const requestHash = stateHash([request, actor]);
  const content = loadNotebook(scopeKey);
  requireRecord(content, factId);
  const previous = await findReceipt(db, operationId);
  if (previous) {
    if (previous.scope_key !== scopeKey || previous.subject_id !== factId ||
      previous.payload?.requestHash !== requestHash || previous.payload?.previewToken !== input.previewToken ||
      stateHash(previous.payload.epoch) !== stateHash(await reviewEpoch(db))) {
      throw historyError('CONFLICT', 'The operation ID has already been used with different data or storage state.');
    }
    return finishApply(db, previous, deliverPersona);
  }
  const prepared = await plan(db, request, actor, content);
  if (prepared.view.previewToken !== input.previewToken) throw historyError('CONFLICT', 'The review preview is stale. Review a fresh preview.');
  await commitKnowledge(MEMORY_DIR, db, prepared.files, async tx => {
    const revision = await latestRevision(tx, scopeKey, factId);
    const replacementId = prepared.addedLine ? factMeta(prepared.addedLine).id : null;
    const replacementRevision = replacementId ? await latestRevision(tx, scopeKey, replacementId) : null;
    if (replacementId && prepared.evidence.length) {
      for (const source of prepared.evidence) {
        await insertFactLink(tx, {
          key: scopeKey, id: `link_${randomUUID()}`, fact: { id: replacementId, line: prepared.addedLine },
          fields: { ...source, relationType: 'SUPPORTS' }, sourceRevision: source.sourceRevision,
        });
      }
      await rebuildLinkProjections(tx);
    }
    await appendHistory(tx, {
      entity: 'operation', kind: 'review_decision', eventId: operationId, operationId, scopeKey, factId, subjectId: factId,
      payload: {
        requestHash, previewToken: input.previewToken, epoch: prepared.state.epoch, operation, actor,
        reason: fields.reason, observedAt: fields.observedAt, reverses: fields.decisionId,
        previousRevisionId: prepared.state.revisionId, revisionId: revision.event_id,
        replacementId, replacementRevisionId: replacementRevision?.event_id ?? null,
        previousAssessment: prepared.state.assessment, assessment: prepared.assessment, evidence: prepared.evidence,
        activeContextChanged: prepared.view.effects.activeContextChanged, syncPersona: prepared.view.effects.syncPersona,
      },
    });
  }, {
    afterCommit,
    async beforeRecord(tx) {
      await tx.exec("SET LOCAL lock_timeout = '5000ms'");
      await tx.advisoryLock('memory_agent:restore');
      if (await findReceipt(tx, operationId) ||
        (await plan(tx, request, actor, loadNotebook(scopeKey))).view.previewToken !== input.previewToken) {
        throw historyError('CONFLICT', 'Review inputs changed during publication.');
      }
    },
  });
  return finishApply(db, await findReceipt(db, operationId), deliverPersona);
}

export async function manageKnowledgeReview(input, { channel, afterCommit, deliverPersona = syncPersonaPrompts } = {}) {
  if (!Object.hasOwn(authorities, channel)) throw historyError('INVALID', 'Unknown review channel.');
  assertLocalMemoryReady(readConfig());
  const request = reviewInput(input);
  const actor = { channel, authority: authorities[channel] };
  if (input.action === 'inspect') return readOnly(request, (db, content) => inspect(db, request, content));
  if (input.action === 'preview') return readOnly(request, async (db, content) => (await plan(db, request, actor, content)).view);
  if (input.action === 'receipt') return readOnly(request, async (db, content) => {
    requireRecord(content, request.factId);
    await reviewEpoch(db);
    const row = await findReceipt(db, request.operationId);
    requireReceipt(row, request);
    return publicReceipt(db, row);
  });
  try {
    return await withSnapshotLock(MEMORY_DIR, async () =>
      apply(await getDatabase(), request, actor, input, { afterCommit, deliverPersona }));
  } catch (error) {
    if (['55P03', '57014', '40P01'].includes(error?.code)) throw historyError('BUSY', 'Storage is publishing another operation. Retry shortly.');
    throw error;
  }
}

import { createHash } from 'node:crypto';
import { lstat, open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';
import { assertLocalMemoryReady, readConfig } from '../config/config_manager.js';
import { BLOBS_DIR } from '../db/database.js';
import { readExistingPg } from '../db/pg_database.js';
import { factBody, isDisabledFact, isExpiredLine, isKeepFact, parseFactEntry } from '../fact_format.js';
import { extractFacts, GLOBAL_KEY, MEMORY_DIR, parseMeta, storeFilePath } from '../memory.js';
import { getBlobPath, safeGunzip } from '../storage/blob_store.js';
import { journalPath } from '../storage/knowledge_recovery.js';
import { AUDIT_RULESET, auditReasonCodes, auditRuleDetails } from './knowledge_audit_rules.js';

const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_BLOB_BYTES = 2 * 1024 * 1024;
const MAX_PAGE_BLOB_BYTES = 16 * 1024 * 1024;
const maxPage = 100;
const sha256 = value => createHash('sha256').update(value).digest('hex');
const digest = value => sha256(JSON.stringify(value));
const error = (code, message) => Object.assign(new Error(message), { code });
const issue = (reasonCode, target = null) => ({ reasonCode, target });
const blobId = hash => typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash);

function parsePage(input) {
  const { scopeKey, includeGlobal = false, environment, majorVersion } = input;
  if (typeof scopeKey !== 'string' || !scopeKey.trim() || scopeKey.length > 1000 || typeof includeGlobal !== 'boolean') {
    throw error('INVALID', 'An explicit scope key and a boolean includeGlobal are required.');
  }
  const limit = Number(input.limit ?? 30);
  if (!/^\d+$/.test(String(input.limit ?? 30)) || !Number.isInteger(limit) || limit < 1 || limit > maxPage) {
    throw error('INVALID', `Audit limit must be between 1 and ${maxPage}.`);
  }
  const requested = {};
  if (environment !== undefined) {
    if (typeof environment !== 'string' || !environment.trim() || environment.length > 100) throw error('INVALID', 'Invalid environment.');
    requested.environment = environment;
  }
  if (majorVersion !== undefined) {
    if (!/^\d+$/.test(String(majorVersion)) || !Number.isSafeInteger(Number(majorVersion))) throw error('INVALID', 'Invalid major version.');
    requested.majorVersion = Number(majorVersion);
  }
  const keys = [scopeKey];
  if (includeGlobal && scopeKey !== GLOBAL_KEY) keys.push(GLOBAL_KEY);
  const selection = digest([AUDIT_RULESET, keys, requested]);
  let cursor;
  if (input.cursor !== undefined) {
    try {
      if (typeof input.cursor !== 'string' || !/^[\w-]{1,512}$/.test(input.cursor)) throw new Error();
      cursor = JSON.parse(Buffer.from(input.cursor, 'base64url').toString('utf8'));
      if (cursor.selection !== selection || !blobId(cursor.snapshot) || !Number.isSafeInteger(cursor.offset)
        || cursor.offset < 1 || !Number.isSafeInteger(cursor.asOf)) throw new Error();
    } catch { throw error('INVALID', 'Audit cursor is invalid for this selection.'); }
  }
  if (input.asOf !== undefined && (typeof input.asOf !== 'string' || !/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(input.asOf))) {
    throw error('INVALID', 'asOf must be an ISO timestamp with a timezone.');
  }
  const asOf = input.asOf !== undefined ? Date.parse(input.asOf) : cursor?.asOf ?? Date.now();
  if (!Number.isFinite(asOf) || Math.abs(asOf) > 8640000000000000 || (cursor && asOf !== cursor.asOf)) {
    throw error('INVALID', 'Invalid audit time or a different asOf from the cursor.');
  }
  return { scopeKey, keys, requested, limit, selection, cursor, asOf, offset: cursor?.offset ?? 0 };
}

async function fileState(path) {
  try {
    const stat = await lstat(path, { bigint: true });
    return { stamp: `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`, size: stat.size, regular: stat.isFile() };
  } catch (failure) {
    if (failure.code === 'ENOENT') return null;
    throw failure;
  }
}

async function readFileBounded(path, maximum, state) {
  const before = state ?? await fileState(path);
  if (!before) return null;
  if (!before.regular) throw error('UNREADABLE', 'Expected a regular local file.');
  if (before.size > BigInt(maximum)) throw error('LIMIT', 'Audit file exceeds the read budget.');
  const handle = await open(path, constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW));
  try {
    const buffer = Buffer.alloc(Number(before.size) + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length !== Number(before.size) || (await fileState(path))?.stamp !== before.stamp) {
      throw error('CONFLICT', 'Local file changed during capture.');
    }
    return buffer.subarray(0, length);
  } finally { await handle.close(); }
}

async function captureFiles(keys, parse = false) {
  if (await fileState(journalPath(MEMORY_DIR))) throw error('BUSY', 'Notebook publication is pending.');
  const issues = [];
  async function bytes(path, target, reason) {
    try { return await readFileBounded(path, MAX_FILE_BYTES); }
    catch (failure) {
      if (failure.code === 'CONFLICT') throw failure;
      issues.push(issue(failure.code === 'LIMIT' ? `${reason}_LIMIT` : `${reason}_UNREADABLE`, target));
      return null;
    }
  }
  const catalog = await bytes(join(MEMORY_DIR, 'storage', 'snapshots', 'state.json'), null, 'RESTORE_CATALOG');
  if (catalog) {
    let state;
    try { state = JSON.parse(catalog.toString('utf8')); } catch { /* Report the invalid catalog below. */ }
    if (!state || state.version !== 1 || !Array.isArray(state.records)) issues.push(issue('RESTORE_CATALOG_INVALID'));
    if (state?.restoreJournal) throw error('BUSY', 'Snapshot restore is pending.');
  }
  const config = await bytes(join(MEMORY_DIR, 'config.json'), null, 'CONFIG');
  const notebooks = new Map();
  for (const key of keys) {
    const target = { scopeKey: key, kind: 'notebook' };
    const data = await bytes(storeFilePath(key), target, 'NOTEBOOK');
    const rows = [];
    if (data && parse) {
      const text = data.toString('utf8');
      const declaredKey = parseMeta(text.split(/\r?\n/, 3).join('\n')).key;
      if (declaredKey !== key && !(key === GLOBAL_KEY && declaredKey === null)) {
        issues.push(issue('NOTEBOOK_SCOPE_UNVERIFIED', target));
      } else {
        for (const line of extractFacts(text)) {
          const entry = parseFactEntry(line);
          if (entry) rows.push({ ...entry, scopeKey: key, position: rows.length });
          else if (!issues.some(item => item.reasonCode === 'NOTEBOOK_ENTRY_INVALID' && item.target?.scopeKey === key)) {
            issues.push(issue('NOTEBOOK_ENTRY_INVALID', target));
          }
        }
      }
    }
    notebooks.set(key, { rows, present: Boolean(data), digest: data && sha256(data), bytes: data?.length ?? 0 });
  }
  if (await fileState(journalPath(MEMORY_DIR))) throw error('BUSY', 'Notebook publication began during capture.');
  const version = digest([config && sha256(config), catalog && sha256(catalog), [...notebooks].map(([key, item]) => [key, item.digest])]);
  return { notebooks, issues, version };
}

const visibleDocument = `EXISTS (SELECT 1 FROM document_scopes ds WHERE ds.doc_id = d.id AND ds.scope_key = ANY($1::text[]))`;
const linkDocumentJoin = `LEFT JOIN documents d ON d.id = l.doc_id AND EXISTS (
  SELECT 1 FROM document_scopes ds WHERE ds.doc_id = d.id AND ds.scope_key IN (l.fact_key, 'global')
    AND ds.scope_key = ANY($1::text[])
)`;
const sectionExists = `(l.section_id IS NULL OR EXISTS (SELECT 1 FROM sections s WHERE s.doc_id = d.id AND s.id = l.section_id))`;

async function capturePostgres(keys, offset, limit) {
  return readExistingPg(async tx => {
    const { k2 } = await tx.get("SELECT to_regclass('knowledge_scope_revisions') IS NOT NULL AS k2");
    const sources = await tx.get(`SELECT COUNT(*) AS count, md5(COALESCE(string_agg(md5(jsonb_build_array(
        d.id, d.checksum, d.blob_hash, d.updated_at, md5(d.metadata_json),
        to_jsonb(d)->>'revision', to_jsonb(d)->>'content_revision', to_jsonb(d)->>'index_revision'
      )::text), '' ORDER BY d.id COLLATE "C"), '')) AS version FROM documents d WHERE ${visibleDocument}`, [keys]);
    const links = await tx.get(`SELECT COUNT(*) AS count, md5(COALESCE(string_agg(md5(jsonb_build_array(
        to_jsonb(l), d.id, to_jsonb(d)->>'content_revision', ${sectionExists},
        EXISTS(SELECT 1 FROM documents known WHERE known.id = l.doc_id),
        EXISTS(SELECT 1 FROM document_scopes ds WHERE ds.doc_id = l.doc_id AND ds.scope_key = 'global')
      )::text), '' ORDER BY l.id COLLATE "C"), '')) AS version
      FROM knowledge_links l ${linkDocumentJoin} WHERE l.fact_key = ANY($1::text[])`, [keys]);
    const scope = k2 ? await tx.all('SELECT scope_key, generation FROM knowledge_scope_revisions WHERE scope_key = ANY($1::text[]) ORDER BY scope_key', [keys]) : [];
    const epoch = await tx.all("SELECT key, value FROM sync_state WHERE key IN ('snapshot_restore_id', 'knowledge_import_epoch') ORDER BY key");
    const sourceCount = Number(sources.count), linkCount = Number(links.count);
    const { present } = await tx.get(`SELECT $1 = 'global'
      OR EXISTS(SELECT 1 FROM project_identities WHERE key = $1)
      OR EXISTS(SELECT 1 FROM document_scopes WHERE scope_key = $1)
      OR EXISTS(SELECT 1 FROM knowledge_links WHERE fact_key = $1) AS present`, [keys[0]]);
    const version = digest([k2, sources.version, links.version, scope, epoch, present]);
    const linkLimit = Math.min(Math.max(0, linkCount - offset), limit);
    const linkRows = !linkLimit ? [] : await tx.all(`SELECT l.id, l.fact_key, l.fact_text, l.section_id, l.start_line, l.end_line,
      to_jsonb(l)->>'fact_id' AS fact_id, to_jsonb(l)->>'revision' AS revision,
      to_jsonb(l)->>'source_revision' AS source_revision,
      d.id AS visible_id, to_jsonb(d)->>'content_revision' AS content_revision,
      ${sectionExists} AS section_exists,
      EXISTS (SELECT 1 FROM documents known WHERE known.id = l.doc_id) AS target_exists,
      EXISTS (SELECT 1 FROM document_scopes ds WHERE ds.doc_id = l.doc_id AND ds.scope_key = 'global') AS shared_globally
      FROM knowledge_links l ${linkDocumentJoin} WHERE l.fact_key = ANY($1::text[])
      ORDER BY l.id COLLATE "C" OFFSET $2 LIMIT $3`, [keys, offset, linkLimit]);
    const sourceRows = limit === linkLimit ? [] : await tx.all(`SELECT d.id, d.blob_hash,
      to_jsonb(d)->>'content_revision' AS content_revision,
      CASE WHEN octet_length(d.metadata_json) <= 32768 THEN d.metadata_json END AS metadata_json,
      octet_length(d.metadata_json) > 32768 AS metadata_too_large,
      ARRAY(SELECT ds.scope_key FROM document_scopes ds WHERE ds.doc_id = d.id AND ds.scope_key = ANY($1::text[]) ORDER BY ds.scope_key) AS visible_scopes
      FROM documents d WHERE ${visibleDocument}
      ORDER BY d.id COLLATE "C" OFFSET $2 LIMIT $3`, [keys, Math.max(0, offset - linkCount), limit - linkLimit]);
    return { version, present, linkRows, sourceRows, linkCount, sourceCount };
  });
}

function findingsFor(target, observedVersion, reasons, evidenceRefs, extra = {}) {
  return reasons.map(reasonCode => {
    const [reason, proposedNextCheck] = auditRuleDetails(reasonCode);
    return {
      findingId: digest([AUDIT_RULESET, target, reasonCode]), target, observedVersion,
      ruleId: `${AUDIT_RULESET}/${reasonCode}`, reasonCode, reason, evidenceRefs, proposedNextCheck,
      affectedModes: target.kind === 'fact' ? ['current'] : ['current', 'research', 'history'], coverage: 'observed', ...extra,
    };
  });
}

function notebookFindings(entry, asOf, duplicateId) {
  const { line, scopeKey, position, meta } = entry;
  const id = meta.id && !duplicateId ? `id:${meta.id}` : `legacy:${position}`;
  const target = { kind: 'fact', scopeKey, id };
  const reasons = auditReasonCodes({ supersededBy: meta.supersededBy, expired: isExpiredLine(line, asOf), disabled: isDisabledFact(line) }, asOf);
  return findingsFor(target, sha256(line), reasons, [target], { excerpt: entry.text.slice(0, 240), keep: isKeepFact(line), supersededBy: meta.supersededBy ?? null });
}

function inspectLink(row, page, factsByScope, issues) {
  const target = { kind: 'link', scopeKey: row.fact_key, id: row.id };
  if (!row.visible_id && row.shared_globally && !page.keys.includes(GLOBAL_KEY)) {
    issues.push(issue('GLOBAL_SOURCE_NOT_SELECTED', target));
    return [];
  }
  const entries = factsByScope.get(row.fact_key);
  const matchCount = row.fact_id ? entries.ids.get(row.fact_id) || 0 : entries.texts.get(row.fact_text) || 0;
  const observation = {
    targetExists: row.target_exists, visible: Boolean(row.visible_id), sectionExists: row.section_exists,
    sourceRevision: row.source_revision, savedContentRevision: row.content_revision,
    matchCount, factUnverified: !row.fact_id || matchCount === 0,
  };
  const evidenceRefs = [target];
  if (row.visible_id) evidenceRefs.push({ kind: 'document', id: row.visible_id,
    contentRevision: row.content_revision, linkedRevision: row.source_revision, sectionId: row.section_id,
    savedRange: row.start_line == null ? null : [row.start_line, row.end_line ?? row.start_line] });
  return findingsFor(target, digest([row.id, row.revision, observation]), auditReasonCodes(observation, page.asOf), evidenceRefs);
}

async function checkSource(row, page, issues, blobs, metrics) {
  const target = { kind: 'document', id: row.id, visibleScopes: row.visible_scopes };
  let metadata;
  try { metadata = JSON.parse(row.metadata_json || '{}'); } catch { issues.push(issue('SOURCE_METADATA_INVALID', target)); }
  if (row.metadata_too_large) issues.push(issue('SOURCE_METADATA_LIMIT', target));
  const declaration = metadata?.knowledge_audit;
  const values = Array.isArray(declaration?.values) ? declaration.values.slice(0, 32) : [];
  if (declaration?.values?.length > values.length) issues.push(issue('SOURCE_DECLARATIONS_LIMIT', target));
  const reasons = auditReasonCodes({ assertedReviewAfter: declaration?.reviewAfter, applicable: declaration?.applicable, requested: page.requested, values }, page.asOf);
  const hash = row.blob_hash;
  if (!blobId(hash)) issues.push(issue('SOURCE_BLOB_INVALID', target));
  else {
    if (!blobs.has(hash)) {
      const path = getBlobPath(hash, BLOBS_DIR);
      const stamp = await fileState(path).catch(() => undefined);
      const budget = MAX_PAGE_BLOB_BYTES - metrics.blobBytes;
      let reason;
      try {
        if (stamp === undefined) throw error('UNREADABLE', 'Blob unavailable.');
        const compressed = await readFileBounded(path, Math.min(MAX_BLOB_BYTES, budget), stamp);
        if (!compressed) reason = 'SOURCE_BLOB_MISSING';
        else {
          metrics.blobBytes += compressed.length;
          const remaining = MAX_PAGE_BLOB_BYTES - metrics.blobBytes;
          if (remaining <= 0) throw error('LIMIT', 'Audit page exhausted its blob budget.');
          const raw = safeGunzip(compressed, Math.min(MAX_BLOB_BYTES, remaining));
          metrics.blobBytes += raw.length;
          if (sha256(raw) !== hash) reason = 'SOURCE_BLOB_INVALID';
        }
      } catch (failure) {
        if (failure.code === 'CONFLICT') throw failure;
        reason = failure.code === 'LIMIT' || failure.code === 'ERR_BUFFER_TOO_LARGE' ? 'SOURCE_BLOB_LIMIT' : 'SOURCE_BLOB_UNREADABLE';
      }
      blobs.set(hash, { path, stamp: stamp?.stamp ?? null, reason });
    }
    const { reason } = blobs.get(hash);
    if (reason) issues.push(issue(reason, target));
  }
  return findingsFor(target, digest([row.content_revision, hash, declaration ?? null]), reasons, [target]);
}

export async function auditKnowledge(input) {
  const page = parsePage(input);
  const report = { status: 'OK', ruleset: AUDIT_RULESET, scopeKey: page.scopeKey, scopes: page.keys,
    asOf: new Date(page.asOf).toISOString(), inputVersion: null, findings: [], omissions: [], nextCursor: null,
    counts: { facts: 0, links: 0, sources: 0, inspected: 0 }, bytesRead: { notebookBytes: 0, blobBytes: 0 } };
  const stopped = (status, reasonCode) => ({ ...report, status, findings: [], omissions: [issue(reasonCode)], nextCursor: null });
  try {
    const before = await captureFiles(page.keys, true);
    try { assertLocalMemoryReady(readConfig()); }
    catch (failure) { return stopped('PARTIAL', failure.code === 'MIGRATION_REQUIRED' ? failure.code : 'CONFIG_UNAVAILABLE'); }
    report.omissions.push(...before.issues);
    const facts = [...before.notebooks.values()].flatMap(item => item.rows);
    const selectedFacts = facts.slice(page.offset, page.offset + page.limit);
    const readLimit = page.limit - selectedFacts.length;
    const pg = await capturePostgres(page.keys, Math.max(0, page.offset - facts.length), readLimit).catch(() => null);
    if (!pg) report.omissions.push(issue('POSTGRES_UNAVAILABLE'));
    else if (!pg.present && !before.notebooks.get(page.scopeKey).present) report.omissions.push(issue('SCOPE_UNAVAILABLE'));
    report.inputVersion = digest([before.version, pg?.version ?? null]);
    if (page.cursor && page.cursor.snapshot !== report.inputVersion) return stopped('CONFLICT', 'AUDIT_INPUT_CHANGED');
    const factsByScope = new Map();
    for (const [key, notebook] of before.notebooks) {
      const ids = new Map(), texts = new Map();
      for (const entry of notebook.rows) {
        const id = entry.meta.id;
        if (id) ids.set(id, (ids.get(id) || 0) + 1);
        if (pg?.linkRows.length) {
          for (const text of new Set([entry.text, factBody(entry.line)])) texts.set(text, (texts.get(text) || 0) + 1);
        }
      }
      factsByScope.set(key, { ids, texts });
    }
    for (const entry of selectedFacts) {
      report.findings.push(...notebookFindings(entry, page.asOf, factsByScope.get(entry.scopeKey).ids.get(entry.meta.id) > 1));
    }
    const blobs = new Map();
    for (const row of pg?.linkRows ?? []) report.findings.push(...inspectLink(row, page, factsByScope, report.omissions));
    for (const row of pg?.sourceRows ?? []) report.findings.push(...await checkSource(row, page, report.omissions, blobs, report.bytesRead));
    const afterPg = await capturePostgres(page.keys, 0, 0).catch(() => null);
    const after = await captureFiles(page.keys);
    if (before.version !== after.version || pg?.version !== afterPg?.version) return stopped('CONFLICT', 'AUDIT_INPUT_CHANGED');
    for (const { path, stamp } of blobs.values()) {
      const now = await fileState(path).catch(() => null);
      if (stamp !== (now?.stamp ?? null)) return stopped('CONFLICT', 'AUDIT_INPUT_CHANGED');
    }
    report.counts = { facts: facts.length, links: pg?.linkCount ?? null, sources: pg?.sourceCount ?? null,
      inspected: selectedFacts.length + (pg?.linkRows.length ?? 0) + (pg?.sourceRows.length ?? 0) };
    report.bytesRead.notebookBytes = [...before.notebooks.values(), ...after.notebooks.values()].reduce((sum, item) => sum + item.bytes, 0);
    const offset = page.offset + report.counts.inspected;
    const total = facts.length + (pg?.linkCount ?? 0) + (pg?.sourceCount ?? 0);
    if (offset < total) report.nextCursor = Buffer.from(JSON.stringify({ offset, snapshot: report.inputVersion, selection: page.selection, asOf: page.asOf })).toString('base64url');
    report.status = report.omissions.length ? 'PARTIAL' : 'OK';
    return report;
  } catch (failure) {
    if (failure.code === 'BUSY' || failure.code === 'CONFLICT') return stopped(failure.code, failure.code === 'BUSY' ? 'PUBLICATION_PENDING' : 'AUDIT_INPUT_CHANGED');
    throw failure;
  }
}

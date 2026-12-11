import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { createKnowledgeFixture } from '../fixtures/knowledge_fixture.js';

const corpus = JSON.parse(readFileSync(new URL('../fixtures/knowledge_revision_cases.json', import.meta.url), 'utf8'));
const root = mkdtempSync(join(tmpdir(), 'memory-knowledge-audit-'));
process.env.MEMORY_DIR = join(root, 'memory');
process.env.OPENCODE_CONFIG_DIR = join(root, 'opencode');
process.env.MEMORY_DISABLE_PERSONA_SYNC = '1';
process.env.MEMORY_DISABLE_BACKGROUND_SYNC = '1';

const { auditReasonCodes } = await import('../../mcp-server/services/knowledge_audit_rules.js');
const { auditKnowledge } = await import('../../mcp-server/services/knowledge_audit_service.js');
const { memoryFileName, storeFilePath } = await import('../../mcp-server/memory.js');
const { ttlMs } = await import('../../mcp-server/fact_format.js');
const { createKnowledgeSchema, hasKnowledgeSchema } = await import('../../mcp-server/storage/knowledge_schema.js');
const { closeDatabase } = await import('../../mcp-server/db/database.js');
const { getBlobPath } = await import('../../mcp-server/storage/blob_store.js');
const { resolveSchemaName } = await import('../../mcp-server/db/pg_database.js');

const asOf = Date.parse(corpus.asOf);
const cli = (args, env = process.env) => execFileSync(process.execPath,
  ['mcp-server/cli_boot.js', 'knowledge', 'audit', ...args], { encoding: 'utf8', env });
const nativeFetch = globalThis.fetch;
let networkCalls = 0;

function tree(path) {
  return readdirSync(path, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).map(entry => {
    const file = join(path, entry.name);
    return [entry.name, entry.isDirectory() ? tree(file) : readFileSync(file).toString('base64')];
  });
}

try {
  let tp = 0, fp = 0, fn = 0;
  for (const test of [...corpus.findingCases, ...corpus.negativeControls]) {
    const { input, expected } = test;
    const elapsed = asOf - Date.parse(input.createdAt);
    const actual = auditReasonCodes({ ...input, matchCount: input.localMatches?.length,
      expired: Boolean(input.ttl && elapsed > ttlMs(input.ttl)) }, asOf);
    tp += actual.filter(item => expected.findings.includes(item)).length;
    fp += actual.filter(item => !expected.findings.includes(item)).length;
    fn += expected.findings.filter(item => !actual.includes(item)).length;
    assert.deepEqual(actual.toSorted(), expected.findings.toSorted(), test.id);
  }
  assert.deepEqual({ tp, fp, fn }, { tp: 13, fp: 0, fn: 0 });

  const f = await createKnowledgeFixture();
  const db = f.db;
  globalThis.fetch = async () => { networkCalls++; throw new Error('Audit must not fetch external content.'); };
  const base = { scopeKey: f.a, asOf: corpus.asOf };
  const legacy = await auditKnowledge(base);
  assert.equal(legacy.status, 'OK');
  assert.ok(legacy.findings.some(item => item.reasonCode === 'SOURCE_REVISION_UNKNOWN'));
  assert.equal(await hasKnowledgeSchema(db), false, 'audit must not install K2');

  await db.withTransaction(tx => createKnowledgeSchema(tx));
  const notebook = storeFilePath(f.a);
  const original = readFileSync(notebook, 'utf8');
  writeFileSync(notebook, original + [
    '- [2025-01-01 10:00] Older workspace command <!-- id:old, supersededBy:new -->',
    '- [2025-01-01 10:01] Keep this expired instruction <!-- id:expired, ttl:7d, keep:1, kind:directive -->',
    '- [2025-01-01 10:02] Disabled directive <!-- id:off, disabled:1, kind:directive -->',
    '- [2025-01-01 10:03] Historic constant and similar text <!-- id:stable -->', '',
  ].join('\n'));
  const link = (id, docId, sourceRevision, section = null) => db.run(`INSERT INTO knowledge_links
    (id, fact_key, fact_text, doc_id, created_at, fact_id, source_revision, section_id, status)
    VALUES ($1, $2, '', $3, 0, 'same', $4, $5, 'valid')`, [id, f.a, docId, sourceRevision, section]);
  const { content_revision: revision } = await db.get('SELECT content_revision FROM documents WHERE id = $1', [f.shared]);
  await link('link-private', f.privateB, 1);
  await link('link-global', f.global, 1);
  await link('link-revision', f.shared, revision + 1);
  await link('link-section', f.shared, revision, 'section-not-present');
  await link('link-index-only', f.shared, revision);
  await db.run('UPDATE documents SET index_revision = index_revision + 1 WHERE id = $1', [f.shared]);
  await db.run(`UPDATE documents SET metadata_json = (metadata_json::jsonb || $2::jsonb)::text WHERE id = $1`, [f.note, JSON.stringify({
    knowledge_audit: { reviewAfter: '2026-12-01T00:00:00Z', applicable: { environment: 'windows', majorVersion: 2 }, values: corpus.findingCases.find(item => item.id === 'F10').input.values },
  })]);
  const versions = () => Promise.all([
    db.all('SELECT id, revision, content_revision, index_revision FROM documents ORDER BY id'),
    db.all('SELECT * FROM knowledge_links ORDER BY id'),
    db.all('SELECT * FROM project_identities ORDER BY key'),
  ]);
  const filesBefore = tree(root), dbBefore = await versions();
  const selection = { ...base, environment: 'linux', majorVersion: 2, limit: 3 };
  const pages = [];
  let cursor;
  do {
    const page = await auditKnowledge({ ...selection, cursor });
    pages.push(page);
    assert.ok(pages.length <= 8, 'pagination must terminate');
    assert.ok(page.counts.inspected <= selection.limit);
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  const started = performance.now();
  const one = await auditKnowledge({ ...selection, limit: 100 });
  const milliseconds = Math.round(performance.now() - started);
  assert.deepEqual(pages.flatMap(page => page.findings), one.findings);
  assert.ok(pages.every(page => page.inputVersion === one.inputVersion));
  assert.equal(pages.reduce((sum, page) => sum + page.counts.inspected, 0), one.counts.inspected);
  assert.deepEqual(await auditKnowledge({ ...selection, limit: 100 }), one);
  const found = (id, code) => one.findings.some(item => item.target.id === id && item.reasonCode === code);
  for (const [id, code] of [['id:old', 'FACT_SUPERSEDED'], ['id:expired', 'TTL_EXPIRED'], ['id:off', 'DIRECTIVE_DISABLED'],
    ['link-private', 'SOURCE_NOT_VISIBLE'], ['link-revision', 'SOURCE_REVISION_CHANGED'], ['link-section', 'SECTION_MISSING'],
    ['link-ambiguous', 'AMBIGUOUS_FACT'], [f.note, 'REVIEW_DUE'], [f.note, 'DECLARED_CONFLICT'], [f.note, 'APPLICABILITY_MISMATCH']]) assert.ok(found(id, code), `${id}: ${code}`);
  assert.equal(one.findings.find(item => item.target.id === 'id:expired').keep, true);
  assert.ok(!one.findings.some(item => ['id:stable', 'link-index-only', 'link-b'].includes(item.target.id)));
  assert.ok(!JSON.stringify(one).includes(f.privateB));
  assert.ok(one.omissions.some(item => item.reasonCode === 'GLOBAL_SOURCE_NOT_SELECTED'));
  const global = await auditKnowledge({ ...base, includeGlobal: true });
  assert.ok(global.scopes.includes('global'));
  assert.ok(!global.omissions.some(item => item.reasonCode === 'GLOBAL_SOURCE_NOT_SELECTED'));
  const ragOnly = await auditKnowledge({ ...base, scopeKey: f.ragOnly });
  assert.equal(ragOnly.status, 'OK');
  assert.deepEqual(ragOnly.counts, { facts: 0, links: 0, sources: 1, inspected: 1 });

  const cliJson = JSON.parse(cli(['--scope-key', f.a, '--as-of', corpus.asOf, '--limit', '3']));
  assert.equal(cliJson.inputVersion, one.inputVersion);
  assert.match(cli(['--scope-key', f.a, '--as-of', corpus.asOf, '--format', 'text']), /FACT_SUPERSEDED/);
  const cliEmpty = join(root, 'uninitialized');
  const partial = JSON.parse(cli(['--scope-key', 'global'], { ...process.env, MEMORY_DIR: cliEmpty }));
  assert.equal(partial.status, 'PARTIAL');
  assert.ok(partial.omissions.some(item => item.reasonCode === 'POSTGRES_UNAVAILABLE'));
  assert.equal(existsSync(cliEmpty), false);
  assert.equal(await db.get('SELECT 1 FROM pg_namespace WHERE nspname = $1', [resolveSchemaName(cliEmpty)]), undefined);
  assert.equal(networkCalls, 0);
  assert.deepEqual(tree(root), filesBefore);
  assert.deepEqual(await versions(), dbBefore);

  const marker = join(process.env.MEMORY_DIR, '.knowledge-journal.json');
  writeFileSync(marker, 'pending journal');
  assert.equal((await auditKnowledge(base)).status, 'BUSY');
  assert.equal(readFileSync(marker, 'utf8'), 'pending journal');
  rmSync(marker);
  const catalogDir = join(process.env.MEMORY_DIR, 'storage', 'snapshots');
  mkdirSync(catalogDir, { recursive: true });
  const catalog = join(catalogDir, 'state.json');
  writeFileSync(catalog, JSON.stringify({ version: 1, records: [], restoreJournal: { marker: 'restoring' } }));
  assert.equal((await auditKnowledge(base)).status, 'BUSY');
  rmSync(catalog);

  const { blob_hash: hash } = await db.get('SELECT blob_hash FROM documents WHERE id = $1', [f.note]);
  const blob = getBlobPath(hash);
  const blobBytes = readFileSync(blob);
  writeFileSync(blob, 'corrupt saved blob');
  const corrupt = await auditKnowledge(base);
  assert.equal(corrupt.status, 'PARTIAL');
  assert.ok(corrupt.omissions.some(item => item.reasonCode === 'SOURCE_BLOB_UNREADABLE' && item.target.id === f.note));
  assert.equal(readFileSync(blob, 'utf8'), 'corrupt saved blob');
  writeFileSync(blob, blobBytes);

  const first = await auditKnowledge({ ...base, limit: 1 });
  assert.ok(first.nextCursor);
  await assert.rejects(auditKnowledge({ ...base, cursor: first.nextCursor, scopeKey: f.b }), { code: 'INVALID' });
  writeFileSync(notebook, readFileSync(notebook, 'utf8') + '\nChanged during pagination.\n');
  const stale = await auditKnowledge({ ...base, cursor: first.nextCursor });
  assert.equal(stale.status, 'CONFLICT');
  assert.deepEqual(stale.findings, []);

  await db.withTransaction(async tx => {
    await tx.exec('LOCK TABLE knowledge_links IN ACCESS EXCLUSIVE MODE');
    const inProgress = auditKnowledge(base);
    for (let attempt = 0; ; attempt++) {
      const waiting = await tx.get("SELECT 1 FROM pg_locks WHERE relation = 'knowledge_links'::regclass AND NOT granted");
      if (waiting) break;
      assert.ok(attempt < 50, 'audit did not reach the blocked SQL scan');
      await pause(20);
    }
    writeFileSync(notebook, readFileSync(notebook, 'utf8') + '\nChanged during capture.\n');
    // Let the lock release before awaiting the blocked read.
    return { inProgress };
  }).then(async ({ inProgress }) => {
    const conflicted = await inProgress;
    assert.equal(conflicted.status, 'CONFLICT');
    assert.deepEqual(conflicted.findings, []);
  });

  assert.ok(!existsSync(join(process.env.MEMORY_DIR, '.snapshot.lock')));
  assert.ok(existsSync(join(process.env.MEMORY_DIR, memoryFileName(f.a))));
  console.log(`PASS E1 audit: ${tp} expected findings, zero false positives or misses across 24 corpus cases. Snapshot omissions, pagination, scope isolation and zero writes verified.`);
  console.log(`Fixture audit timing: ${milliseconds} ms, ${one.counts.inspected} entries, ${one.bytesRead.notebookBytes} Notebook bytes, ${one.bytesRead.blobBytes} blob bytes.`);
} finally {
  globalThis.fetch = nativeFetch;
  await closeDatabase();
  rmSync(root, { recursive: true, force: true, maxRetries: 10 });
}

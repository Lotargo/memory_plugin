import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createKnowledgeFixture } from '../fixtures/knowledge_fixture.js';

const root = fs.mkdtempSync(join(tmpdir(), 'memory-knowledge-history-'));
process.env.MEMORY_DIR = join(root, 'memory');
process.env.OPENCODE_CONFIG_DIR = join(root, 'opencode');
process.env.MEMORY_DISABLE_PERSONA_SYNC = '1';
process.env.MEMORY_DISABLE_BACKGROUND_SYNC = '1';
const { closeDatabase, BLOBS_DIR } = await import('../../mcp-server/db/database.js');
const { openEphemeralPgDatabase } = await import('../../mcp-server/db/pg_database.js');
const { readMemory, writeMemory, storeFilePath, MEMORY_DIR } = await import('../../mcp-server/memory.js');
const { activateKnowledgeHistory, readKnowledgeTimeline } = await import('../../mcp-server/services/knowledge_history_service.js');
const { migrateKnowledge, manageKnowledgeLinks } = await import('../../mcp-server/services/knowledge_links_service.js');
const { manageKnowledgeContent } = await import('../../mcp-server/services/knowledge_content_service.js');
const { historyState, maintenanceHistoryStatus, recordMaintenanceHistory } = await import('../../mcp-server/storage/knowledge_history.js');
const { ragMaintenanceRequest } = await import('../../mcp-server/services/rag_maintenance_service.js');
const { diagnosticsRequest } = await import('../../mcp-server/services/diagnostics_service.js');
const { manageKnowledgeRemoval } = await import('../../mcp-server/services/knowledge_removal_service.js');
const { directiveTransferRequest } = await import('../../mcp-server/services/directive_transfer_service.js');
const { readNotebook } = await import('../../mcp-server/services/notebook_service.js');
const { commitKnowledge, journalPath } = await import('../../mcp-server/storage/knowledge_recovery.js');
const { withSnapshotLock } = await import('../../mcp-server/storage/snapshot_lock.js');
const { ingestDocument, deleteDocument } = await import('../../mcp-server/ingest/pipeline.js');
const { getBlobPath } = await import('../../mcp-server/storage/blob_store.js');
const { captureLocal, packPayload, unpackPayload, replaceLocal, sha256, stateHash } = await import('../../mcp-server/admin/full_snapshot.js');
const { getConfig } = await import('../../mcp-server/config/config_manager.js');

const cli = (...args) => JSON.parse(execFileSync(process.execPath, ['mcp-server/cli_boot.js', 'knowledge', 'history', ...args], { encoding: 'utf8' }));
const activate = (preview, hooks) => activateKnowledgeHistory({
  action: 'activate', operationId: preview.operationId, previewToken: preview.previewToken, confirm: true,
}, hooks);
const stop = () => { throw new Error('test interruption'); };
const config = getConfig();
let restored;
try {
  const f = await createKnowledgeFixture(), db = f.db;
  const snapshot = () => withSnapshotLock(MEMORY_DIR, () => captureLocal(db, MEMORY_DIR, BLOBS_DIR, config));
  const timeline = (entity, subjectId, scopeKey = f.a, extra = {}) => readKnowledgeTimeline({ entity, subjectId, scopeKey, ...extra });
  const count = async () => Number((await db.get('SELECT count(*) AS n FROM knowledge_history')).n);
  const oldZipPayload = await snapshot();
  assert.equal(oldZipPayload.version, 1);
  await assert.rejects(activateKnowledgeHistory({ action: 'preview' }), { code: 'MIGRATION_REQUIRED' });
  await migrateKnowledge();
  const preview = cli('preview');
  assert.equal(preview.status, 'preview');
  assert.ok(preview.report.omissions.some(item => item.reason === 'EVIDENCE_REVISION_UNKNOWN'));
  await assert.rejects(activate(preview, { beforeCommit: stop }), /test interruption/);
  assert.equal(await historyState(db), null);
  const bytesBefore = fs.readFileSync(storeFilePath(f.a));
  await assert.rejects(activate(preview, { afterCommit: stop }), /test interruption/);
  const receipt = await activate(preview);
  assert.deepEqual(await activate(preview), receipt);
  assert.deepEqual(fs.readFileSync(storeFilePath(f.a)), bytesBefore);
  const backup = fs.readFileSync(join(MEMORY_DIR, receipt.backup));
  assert.equal((await unpackPayload(backup, receipt.backupSha256, preview.manifest.snapshotHash)).version, 2);
  const collision = f.a.replace('example.test', 'example_test');
  assert.equal(storeFilePath(collision), storeFilePath(f.a));
  await assert.rejects(writeMemory(collision, await readMemory(collision)), { code: 'CONFLICT' });
  assert.deepEqual(fs.readFileSync(storeFilePath(f.a)), bytesBefore);

  const proposal = { scopeKey: f.a, operationId: randomUUID(), fingerprint: sha256('maintenance fixture'), actor: { type: 'agent' } };
  const record = (db, kind, eventId = randomUUID(), extra = {}) => db.withTransaction(tx =>
    recordMaintenanceHistory(tx, { ...proposal, kind, eventId, ...extra }));
  await record(db, 'proposed');
  await assert.rejects(record(db, 'attempted'), { code: 'CONFLICT' });
  const approval = randomUUID(), decision = { actor: { type: 'user' }, evidence: { confirmation: 'fixture' } };
  assert.deepEqual(await record(db, 'approved', approval, decision), await record(db, 'approved', approval, decision));
  await record(db, 'attempted');
  await record(db, 'succeeded');
  const maintenance = await maintenanceHistoryStatus(db, f.a, proposal.operationId);
  assert.equal(maintenance.decision.event_id, approval);
  assert.ok(maintenance.lastAttempt && maintenance.lastSuccess);

  const fact = await readMemory(f.a);
  fact[0] = fact[0].replace('Same private fact text', 'First published correction');
  await writeMemory(f.a, fact);
  const page = cli('timeline', '--scope-key', f.a, '--entity', 'fact', '--id', 'same', '--limit', '1');
  assert.equal(page.items[0].kind, 'revision_created');
  const baseline = await timeline('fact', 'same', f.a, { cursor: page.nextCursor, limit: 1 });
  assert.match(baseline.items[0].payload.record, /Same private fact text/);
  assert.equal((await timeline('fact', 'same', f.b)).items.length, 1);

  const corrected = fs.readFileSync(storeFilePath(f.a), 'utf8').replace('First published correction', 'Second correction');
  const beforeDuplicate = fs.readFileSync(storeFilePath(f.a), 'utf8');
  fs.writeFileSync(storeFilePath(f.a), `${beforeDuplicate}${fact[0]}\n`);
  assert.equal((await timeline('fact', 'same')).reason, 'AMBIGUOUS_ID');
  fs.writeFileSync(storeFilePath(f.a), beforeDuplicate);
  const before = await count();
  const file = { file: 'global.md', scopeKey: 'global', content: '# Global Memory\n' };
  await assert.rejects(withSnapshotLock(MEMORY_DIR,
    () => commitKnowledge(MEMORY_DIR, db, [file], stop)), /test interruption/);
  assert.equal(await count(), before);
  assert.equal(fs.existsSync(journalPath(MEMORY_DIR)), false);
  assert.throws(() => execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { MEMORY_DIR } from './mcp-server/memory.js';
    import { withSnapshotLock } from './mcp-server/storage/snapshot_lock.js';
    import { persistNotebookKnowledge } from './mcp-server/services/knowledge_links_service.js';
    await withSnapshotLock(MEMORY_DIR, () => persistNotebookKnowledge(process.argv[1], process.argv[2], {
      afterCommit() { process.exit(44); },
    }));
  `, f.a, corrected]), { status: 44 });
  await assert.rejects(timeline('fact', 'same'), { code: 'BUSY' });
  const pendingOldText = fs.readFileSync(storeFilePath(f.a), 'utf8');
  const outsideWrite = pendingOldText.replace('First published correction', 'Edit during recovery');
  fs.writeFileSync(storeFilePath(f.a), outsideWrite);
  await assert.rejects(withSnapshotLock(MEMORY_DIR, () => {}), { code: 'RECOVERY_REQUIRED' });
  assert.equal(fs.readFileSync(storeFilePath(f.a), 'utf8'), outsideWrite);
  fs.writeFileSync(storeFilePath(f.a), pendingOldText);
  await withSnapshotLock(MEMORY_DIR, () => {});
  assert.match((await timeline('fact', 'same')).items[0].payload.record, /Second correction/);
  execFileSync(process.execPath, ['-e', 'require("node:fs").writeFileSync(process.argv[1], process.argv[2])',
    storeFilePath(f.a), corrected.replace('Second correction', 'External edit')]);
  assert.equal((await timeline('fact', 'same')).reason, 'OBSERVATION_GAP');
  await writeMemory(f.a, await readMemory(f.a));
  assert.equal((await timeline('fact', 'same')).items[0].kind, 'observation_gap');

  const original = (await timeline('document', f.note)).items[0];
  const linkInput = { scopeKey: f.a, operation: 'create',
    fields: { factRef: 'id:same', docId: f.note, startLine: 3, endLine: 3, relationType: 'SUPPORTS' } };
  const linkPreview = await manageKnowledgeLinks({ ...linkInput, action: 'preview' });
  const link = await manageKnowledgeLinks({ ...linkInput, action: 'apply', previewToken: linkPreview.previewToken });
  assert.equal((await timeline('link', link.linkId)).items[0].payload.sourceEventId, original.event_id);

  const currentNote = await manageKnowledgeContent({ action: 'read', scopeKey: f.a, docId: f.note });
  const draft = await manageKnowledgeContent({ action: 'prepare', scopeKey: f.a, docId: f.note, operation: 'update-note',
    expectedVersion: currentNote.version, fields: { content: '# Editor\n\nIntermediate revision.', indexMode: 'lexical' } });
  const applyNote = () => manageKnowledgeContent({ action: 'apply', scopeKey: f.a,
    operationId: draft.operationId, previewToken: draft.preview.previewToken });
  await applyNote();
  const editorCount = await count();
  await applyNote();
  assert.equal(await count(), editorCount);
  assert.equal((await timeline('document', f.note)).items[0].operation_id, draft.operationId);
  assert.ok((await timeline('link', link.linkId)).items.some(row => row.payload?.sourceEventId === original.event_id));

  await ingestDocument({
    path: 'memory://note/fixture-note', title: 'Updated note', content: '# Corrected\n\nRetain history.',
    projectScope: f.a, metadataOverrides: { source_type: 'note' }, generateEmbeddings: false,
  });
  const revisions = await timeline('document', f.note);
  assert.equal(revisions.items.filter(row => row.blob_hash).length, 3);
  const historical = await timeline('document', f.note, f.a, { eventId: original.event_id });
  assert.match(historical.items[0].normalizedText, /Use explicit scope keys/);
  assert.equal(historical.items[0].artifact, 'normalized_text');
  assert.ok(fs.existsSync(getBlobPath(original.blob_hash)));
  const cleanup = await diagnosticsRequest({ action: 'preview', operation: 'cleanup-blobs' });
  assert.ok(!cleanup.files.some(item => item.hash === original.blob_hash));
  const gzip = fs.readFileSync(getBlobPath(original.blob_hash));
  fs.writeFileSync(getBlobPath(original.blob_hash), 'corrupt');
  const corrupt = await timeline('document', f.note, f.a, { eventId: original.event_id });
  assert.equal(corrupt.status, 'PARTIAL');
  assert.equal(corrupt.items[0].reason, 'SOURCE_COPY_UNAVAILABLE');
  fs.writeFileSync(getBlobPath(original.blob_hash), gzip);
  const afterContent = await count();
  await db.run('UPDATE documents SET index_revision = index_revision + 1 WHERE id = $1', [f.note]);
  assert.equal(await count(), afterContent);
  await db.run('DELETE FROM document_scopes WHERE doc_id = $1 AND scope_key = $2', [f.shared, f.b]);
  assert.equal((await timeline('document', f.shared, f.b)).status, 'UNKNOWN');
  assert.equal((await timeline('link', 'link-b', f.b)).status, 'UNKNOWN');
  assert.equal((await timeline('document', f.shared)).status, 'OK');

  const rag = await ragMaintenanceRequest({ action: 'export' });
  const ragBytes = JSON.parse((await import('node:zlib')).gunzipSync(fs.readFileSync(rag.outputPath)).toString('utf8'));
  assert.equal(ragBytes.version, 5);
  assert.ok(ragBytes.history.events.every(row => ['document', 'scope'].includes(row.entity)));
  assert.ok(ragBytes.blobs.some(row => row.hash === original.blob_hash));
  const ragImport = { operation: 'import', mode: 'merge', snapshotId: rag.snapshotId };
  const ragPreview = await ragMaintenanceRequest({ action: 'preview', ...ragImport });
  const foreignEvent = structuredClone(ragBytes.history.events.find(row => row.blob_hash === original.blob_hash));
  foreignEvent.event_id = randomUUID();
  foreignEvent.operation_id = randomUUID();
  foreignEvent.position = Math.max(...ragBytes.history.events.map(row => Number(row.position))) + 1;
  ragBytes.history.events.push(foreignEvent);
  const newRag = await ragMaintenanceRequest({ action: 'stage', fileName: 'foreign.json',
    data: Buffer.from(JSON.stringify(ragBytes)).toString('base64') });
  const merge = { ...ragImport, snapshotId: newRag.snapshotId };
  const mergePreview = await ragMaintenanceRequest({ action: 'preview', ...merge });
  assert.equal(ragPreview.historyEventsAdded, 0);
  assert.equal(mergePreview.historyEventsAdded, 1);
  await ragMaintenanceRequest({ action: 'apply', ...merge, previewToken: mergePreview.previewToken, confirm: true });
  const replay = await ragMaintenanceRequest({ action: 'preview', ...merge });
  assert.equal(replay.historyEventsAdded, 0);
  assert.equal(Number((await db.get('SELECT count(*) AS n FROM knowledge_history WHERE event_id = $1', [foreignEvent.event_id])).n), 1);
  await assert.rejects(activate(preview), { code: 'CONFLICT' });
  foreignEvent.payload.title = 'Conflicting event content';
  const conflictingRag = await ragMaintenanceRequest({ action: 'stage', fileName: 'conflict.json',
    data: Buffer.from(JSON.stringify(ragBytes)).toString('base64') });
  await assert.rejects(ragMaintenanceRequest({ action: 'preview', ...merge, snapshotId: conflictingRag.snapshotId }), { code: 'CONFLICT' });

  const complete = await snapshot();
  assert.equal(complete.version, 3);
  const packed = await packPayload(complete);
  const fromZip = await unpackPayload(packed, sha256(packed), stateHash(complete));
  const targetDir = join(root, 'restored'), targetBlobs = join(targetDir, 'storage', 'blobs');
  fs.mkdirSync(targetDir, { recursive: true });
  restored = await openEphemeralPgDatabase({ runMigrations: true });
  await withSnapshotLock(targetDir, () => replaceLocal(fromZip, restored, targetDir, targetBlobs, randomUUID(), null, config));
  const roundtrip = await captureLocal(restored, targetDir, targetBlobs, config);
  assert.deepEqual(roundtrip.history, complete.history);
  assert.deepEqual(roundtrip.notebooks, complete.notebooks);
  assert.deepEqual(roundtrip.blobs, complete.blobs);
  assert.deepEqual(await maintenanceHistoryStatus(restored, f.a, proposal.operationId), maintenance);
  await assert.rejects(record(restored, 'approved', approval, decision), { code: 'CONFLICT' });

  const update = (await readMemory(f.a)).filter(line => !line.includes('id:same'));
  await writeMemory(f.a, update);
  const purged = await db.all("SELECT payload FROM knowledge_history WHERE scope_key = $1 AND fact_id = 'same'", [f.a]);
  assert.ok(purged.length > 1 && purged.every(row => row.payload === null));
  assert.ok((await timeline('fact', 'same', f.b)).items[0].payload.record);
  const duplicate = await ingestDocument({ path: 'dedup.md', title: 'Deduplicated source',
    content: historical.items[0].normalizedText, projectScope: f.b, generateEmbeddings: false });
  assert.equal(duplicate.blobHash, original.blob_hash);
  const removal = { operation: 'delete', docId: f.note, scopeKey: f.a };
  const removalPreview = await manageKnowledgeRemoval({ ...removal, action: 'preview' });
  assert.equal(removalPreview.historyImpact.sourceCopies, 3);
  await manageKnowledgeRemoval({ ...removal, action: 'apply', previewToken: removalPreview.previewToken, confirm: true });
  assert.ok(fs.existsSync(getBlobPath(original.blob_hash)));
  await deleteDocument(duplicate.docId);
  assert.equal(fs.existsSync(getBlobPath(original.blob_hash)), false);
  assert.equal((await timeline('document', f.note)).status, 'UNKNOWN');
  await assert.rejects(withSnapshotLock(MEMORY_DIR,
    () => replaceLocal(fromZip, db, MEMORY_DIR, BLOBS_DIR, randomUUID(), null, config)), { code: 'CONFLICT' });
  await assert.rejects(withSnapshotLock(MEMORY_DIR,
    () => replaceLocal(oldZipPayload, db, MEMORY_DIR, BLOBS_DIR, randomUUID(), null, config)), { code: 'CONFLICT' });

  const directive = '- [2026-10-03 10:00] Keep the original revision <!-- id:move, kind:directive -->';
  await writeMemory(f.a, [...await readMemory(f.a), directive]);
  const transfer = { sourceKey: f.a, targetKey: f.b, ref: 'id:move',
    expectedSourceVersion: (await readNotebook({ key: f.a })).version,
    expectedTargetVersion: (await readNotebook({ key: f.b })).version };
  const transferPreview = await directiveTransferRequest({ ...transfer, action: 'preview' });
  await directiveTransferRequest({ ...transfer, action: 'apply', previewToken: transferPreview.previewToken, confirm: true });
  assert.equal((await timeline('fact', 'move')).status, 'UNKNOWN');
  const movedId = transferPreview.idChange.to;
  assert.equal((await timeline('fact', movedId, f.b)).status, 'OK');
  await writeMemory(f.b, (await readMemory(f.b)).filter(line => !line.includes(`id:${movedId}`)));
  const sourceVersions = await db.all('SELECT payload FROM knowledge_history WHERE scope_key = $1 AND fact_id = $2', [f.a, 'move']);
  assert.ok(sourceVersions.length > 1 && sourceVersions.every(row => row.payload === null));
  console.log('PASS knowledge history: activation, replay, Notebook recovery, scope access, CAS, ZIP and purge');
} finally {
  await restored?.close();
  await closeDatabase();
  const { stopPgRuntime } = await import('../../mcp-server/db/pg_runtime.js');
  await stopPgRuntime({ memoryDir: process.env.MEMORY_DIR }).catch(() => {});
  fs.rmSync(root, { recursive: true, force: true });
}

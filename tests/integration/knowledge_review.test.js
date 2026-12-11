import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createKnowledgeFixture } from '../fixtures/knowledge_fixture.js';

const temp = realpathSync(tmpdir());
const root = mkdtempSync(join(temp, 'memory-knowledge-review-'));
process.env.MEMORY_DIR = join(root, 'memory');
process.env.OPENCODE_CONFIG_DIR = join(root, 'opencode');
process.env.MEMORY_DISABLE_PERSONA_SYNC = '1';
process.env.MEMORY_DISABLE_BACKGROUND_SYNC = '1';
const { closeDatabase, BLOBS_DIR } = await import('../../mcp-server/db/database.js');
const { readMemory, writeMemory, MEMORY_DIR } = await import('../../mcp-server/memory.js');
const { readNotebook, mutateNotebook } = await import('../../mcp-server/services/notebook_service.js');
const { migrateKnowledge, manageKnowledgeLinks } = await import('../../mcp-server/services/knowledge_links_service.js');
const { activateKnowledgeHistory } = await import('../../mcp-server/services/knowledge_history_service.js');
const { manageKnowledgeReview } = await import('../../mcp-server/services/knowledge_review_service.js');
const { captureLocal, packPayload, unpackPayload, replaceLocal, sha256, stateHash } = await import('../../mcp-server/admin/full_snapshot.js');
const { compilePersona } = await import('../../mcp-server/context/persona_context.js');
const { recallFacts } = await import('../../mcp-server/tools/core/memory_core.js');
const { getConfig } = await import('../../mcp-server/config/config_manager.js');
const { journalPath } = await import('../../mcp-server/storage/knowledge_recovery.js');
const { withSnapshotLock } = await import('../../mcp-server/storage/snapshot_lock.js');

const run = (input, options) => manageKnowledgeReview(input, { channel: 'cli', ...options });
const receipt = ({ operationId }, target) => run({ ...target, action: 'receipt', operationId });
const applyInput = (input, preview, confirm = true) => ({
  ...input, action: 'apply', operationId: preview.operationId, previewToken: preview.previewToken, confirm,
});
const publish = async (input, options) => run(applyInput(input, await run({ ...input, action: 'preview' }, options)), options);
const cli = (...args) => JSON.parse(execFileSync(process.execPath, ['mcp-server/cli_boot.js', 'knowledge', 'review', ...args], { encoding: 'utf8' }));
let app;
try {
  const { a, b, note, shared, privateB, db } = await createKnowledgeFixture();
  const target = { scopeKey: a, factRef: 'id:same' };
  const directive = { scopeKey: 'global', factRef: 'id:directive' };
  const entries = await readMemory('global');
  entries.push('- [2026-10-03 10:00] **Directive** — Keep this instruction until review. <!-- id:directive, kind:directive, keep:1 -->');
  await writeMemory('global', entries);
  const inspect = (address = target) => run({ ...address, action: 'inspect' });
  const decision = (operation, fields = {}, address = target) =>
    ({ ...address, operation, fields: { reason: 'Reviewed the saved knowledge.', ...fields } });
  await assert.rejects(inspect(), { code: 'MIGRATION_REQUIRED' });
  await migrateKnowledge();
  const activation = await activateKnowledgeHistory({ action: 'preview' });
  await activateKnowledgeHistory({ ...activation, action: 'activate', confirm: true });

  const createLink = async docId => {
    const request = { scopeKey: a, operation: 'create', fields: { factRef: target.factRef, docId, startLine: 3, endLine: 3, relationType: 'SUPPORTS' } };
    const preview = await manageKnowledgeLinks({ ...request, action: 'preview' });
    return (await manageKnowledgeLinks({ ...request, action: 'apply', previewToken: preview.previewToken })).linkId;
  };
  const linkId = await createLink(note), sharedId = await createLink(shared);
  await assert.rejects(createLink(privateB), { code: 'NOT_FOUND' });
  const start = await inspect();
  assert.equal(start.assessment.verification, 'unverified');
  assert.equal(start.fact.body, 'Same private fact text');
  assert.ok(start.links.some(link => link.linkId === linkId && link.status === 'bound'));
  await assert.rejects(run({ ...decision('verify'), action: 'preview' }), { code: 'INVALID' });
  await assert.rejects(run({ ...decision('set-applicability', { applicability: { validFrom: '2026-02-31' } }), action: 'preview' }), { code: 'INVALID' });
  await assert.rejects(run({ ...decision('request-review', { applicability: { environment: 'Agent suggestion' } }, directive),
    action: 'preview' }, { channel: 'mcp' }), { code: 'INVALID' });
  const verify = { ...decision('verify', { linkIds: [linkId], applicability: { environment: 'Windows', version: '17.x', validFrom: '2026-05-01' } }),
    expectedVersion: start.version };
  const preview = await run({ ...verify, action: 'preview' });
  assert.equal(preview.assessment.verification, 'supported');
  assert.equal(preview.evidence[0].ref.docId, note);
  assert.match(preview.evidence[0].excerpt, /Use explicit scope keys/);
  assert.ok(!existsSync(journalPath(MEMORY_DIR)));
  await assert.rejects(run(applyInput(verify, preview, false)), { code: 'CONFIRMATION' });
  const request = applyInput(verify, preview);
  const [verified, retried] = await Promise.all([run(request), run(request)]);
  assert.deepEqual(retried, verified);
  assert.deepEqual(await receipt(preview, target), verified);
  await assert.rejects(run({ ...request, fields: { ...request.fields, reason: 'Different decision' } }), { code: 'CONFLICT' });
  await assert.rejects(receipt(preview, { ...target, scopeKey: b }), { code: 'NOT_FOUND' });
  assert.equal((await inspect({ ...target, scopeKey: b })).assessment.verification, 'unverified');

  const dispute = decision('dispute', { reason: 'Saved sources disagree.' });
  let stale = await run({ ...dispute, action: 'preview' });
  await db.run("UPDATE knowledge_links SET relation_type = 'LINKS_TO' WHERE id = $1", [linkId]);
  await assert.rejects(run(applyInput(dispute, stale)), { code: 'CONFLICT' });
  assert.equal((await inspect()).assessment.verification, 'needs_review');
  stale = await run({ ...dispute, action: 'preview' });
  await db.run('DELETE FROM document_scopes WHERE doc_id = $1 AND scope_key = $2', [note, a]);
  await assert.rejects(run(applyInput(dispute, stale)), { code: 'CONFLICT' });
  const withoutAccess = await receipt(preview, target);
  assert.deepEqual(withoutAccess.evidence, [{ status: 'unavailable' }]);
  await db.run('INSERT INTO document_scopes (doc_id, scope_key, created_at) VALUES ($1, $2, $3)', [note, a, Date.now()]);
  stale = await run({ ...dispute, action: 'preview' });
  await db.run('UPDATE documents SET checksum = $1 WHERE id = $2', ['fixture-content-revision', note]);
  await assert.rejects(run(applyInput(dispute, stale)), { code: 'CONFLICT' });
  await db.run('UPDATE documents SET checksum = blob_hash WHERE id = $1', [note]);
  const contested = await publish(dispute);
  assert.equal(contested.assessment.verification, 'disputed');
  assert.equal((await inspect()).fact.lifecycle, 'current');
  const limited = await publish(decision('set-applicability', { applicability: { environment: 'Linux', validTo: '2026-10-31' } }));
  assert.equal(limited.assessment.applicability.environment, 'Linux');
  const reversed = await publish(decision('reverse', { decisionId: limited.operationId, reason: 'Correct the recorded environment.' }));
  assert.equal(reversed.reverses, limited.operationId);
  assert.equal(reversed.assessment.verification, 'disputed');

  const supersede = decision('supersede', { replacement: { title: 'Corrected fact', body: 'Corrected with saved evidence.' }, linkIds: [sharedId] });
  const old = await run({ ...supersede, action: 'preview' });
  const replacing = applyInput(supersede, old);
  const replacement = await run(replacing);
  const replacementTarget = { ...target, factRef: `id:${replacement.replacementId}` };
  assert.equal(old.replacement.factRef, replacementTarget.factRef);
  assert.equal((await inspect()).fact.lifecycle, 'superseded');
  assert.equal((await inspect(replacementTarget)).assessment.verification, 'unverified');
  assert.deepEqual((await inspect(replacementTarget)).links.map(link => link.docId), [shared]);
  assert.ok((await inspect()).links.some(link => link.linkId === linkId));
  assert.deepEqual(await run(replacing), replacement);
  await publish(decision('reverse', { decisionId: replacement.operationId }));
  assert.equal((await inspect()).fact.lifecycle, 'current');
  assert.equal((await inspect(replacementTarget)).fact.lifecycle, 'retracted');

  const baseArgs = ['--scope-key', a, '--fact-ref', target.factRef];
  assert.equal(cli('inspect', ...baseArgs).revisionId, (await inspect()).revisionId);
  const cliFields = JSON.stringify({ reason: 'Check the review command.' });
  const cliOperation = ['--operation', 'request-review', '--fields-json', cliFields];
  const cliPreview = cli('preview', ...baseArgs, ...cliOperation);
  assert.equal(cli('apply', ...baseArgs, ...cliOperation, '--operation-id', cliPreview.operationId,
    '--preview-token', cliPreview.previewToken, '--confirm').status, 'saved');
  assert.equal(cli('receipt', ...baseArgs, '--operation-id', cliPreview.operationId).operationId, cliPreview.operationId);

  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const client = new Client({ name: 'review-test', version: '1' });
  const toolName = 'manage_knowledge_review';
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: ['mcp-server/index.js'], env: process.env, stderr: 'pipe' }));
    const call = async args => {
      const response = await client.callTool({ name: toolName, arguments: args });
      return JSON.parse(response.content[0].text);
    };
    assert.ok((await client.listTools()).tools.some(tool => tool.name === toolName));
    const mcpRequest = { ...target, action: 'preview', operation: 'dispute', fieldsJson: cliFields };
    const result = await call(mcpRequest);
    assert.equal(result.actor.authority, 'agent');
    assert.equal((await call(applyInput(mcpRequest, result))).actor.channel, 'mcp');
    assert.equal((await call({ ...mcpRequest, ...directive })).code, 'CONFIRMATION');
  } finally { await client.close(); }
  const opencode = await import('../../opencode-plugin/main.js');
  const legacyPlugin = await opencode.MemoryPlugin({ directory: root, worktree: null, client: {} });
  const nativeTools = new Map();
  await opencode.default.setup({
    location: { directory: root }, session: { hook: async () => {} }, tool: { transform: async use => use({ add: tool => nativeTools.set(tool.name, tool) }) },
  });
  const openCodeInspect = { ...target, action: 'inspect' };
  assert.equal(JSON.parse(await legacyPlugin.tool[toolName].execute(openCodeInspect)).revisionId, (await inspect()).revisionId);
  assert.equal(JSON.parse((await nativeTools.get(toolName).execute(openCodeInspect)).content).revisionId, (await inspect()).revisionId);
  for (const call of [
    async input => JSON.parse(await legacyPlugin.tool[toolName].execute(input)),
    async input => JSON.parse((await nativeTools.get(toolName).execute(input)).content),
  ]) {
    const request = { ...openCodeInspect, action: 'preview', operation: 'request-review', fieldsJson: cliFields };
    const preview = await call(request);
    const result = await call(applyInput(request, preview));
    assert.equal(result.actor.channel, 'opencode');
    assert.equal(result.assessment.verification, 'needs_review');
  }
  const { browseNotebookFacts } = await import('../../mcp-server/cli/notebook.js');
  const menu = [target.factRef, 'review', 'dispute', 'back'];
  const prompts = ['TUI review of conflicting evidence.', '', 'y'];
  const terminalLog = [];
  await browseNotebookFacts(a, 'Review fixture', {
    selectSimpleMenu: async ({ items }) => {
      const value = menu.shift();
      assert.ok(items.some(item => item.value === value));
      return { action: 'select', value };
    },
    promptText: async () => prompts.shift(),
    waitForEnter: async () => {},
    clear: () => {},
    log: message => terminalLog.push(message),
  });
  assert.ok(terminalLog.some(message => /\[SAVED\] Review saved/.test(message)));
  assert.equal((await inspect()).decisions[0].actor.channel, 'tui');

  const competing = [decision('dispute'), decision('request-review')];
  const ready = await Promise.all(competing.map(input => run({ ...input, action: 'preview' })));
  const concurrent = await Promise.allSettled(competing.map((input, index) => run(applyInput(input, ready[index]))));
  assert.equal(concurrent.filter(item => item.status === 'fulfilled').length, 1);
  assert.equal(concurrent.find(item => item.status === 'rejected')?.reason.code, 'CONFLICT');

  const { startDashboard } = await import('../../mcp-server/dashboard/server.js');
  app = await startDashboard();
  const headers = { Authorization: `Bearer ${new URL(app.url).hash.slice(1)}`, Origin: app.origin, 'Content-Type': 'application/json' };
  const post = (body, options = {}) => fetch(app.origin + '/api/knowledge-review', { method: 'POST', headers, body: JSON.stringify(body), ...options });
  assert.equal((await post(openCodeInspect, { headers: { ...headers, Authorization: '' } })).status, 401);
  assert.equal((await post(openCodeInspect, { headers: { ...headers, Origin: 'https://other.invalid' } })).status, 403);
  assert.equal((await post({ ...openCodeInspect, actor: 'user' })).status, 400);
  const withdrawing = decision('retract');
  const localPreview = await (await post({ ...withdrawing, action: 'preview' })).json();
  assert.equal(localPreview.after.lifecycle, 'retracted');
  assert.equal((await post(applyInput(withdrawing, localPreview, false))).status, 400);
  assert.equal((await post(applyInput(withdrawing, localPreview))).status, 200);
  assert.equal((await inspect()).fact.lifecycle, 'retracted');

  const withdrawDirective = decision('retract', { reason: 'Withdraw the test directive.' }, directive);
  const directivePreview = await run({ ...withdrawDirective, action: 'preview' });
  assert.equal(directivePreview.effects.syncPersona, true);
  assert.equal((await run({ ...withdrawDirective, action: 'preview' }, { channel: 'opencode' }).catch(error => error)).code, 'CONFIRMATION');
  const directiveApply = applyInput(withdrawDirective, directivePreview);
  assert.throws(() => execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { manageKnowledgeReview } from './mcp-server/services/knowledge_review_service.js';
    await manageKnowledgeReview(JSON.parse(process.argv[1]), { channel: 'cli', afterCommit() { process.exit(44); } });
  `, JSON.stringify(directiveApply)], { encoding: 'utf8' }), { status: 44 });
  assert.ok(existsSync(journalPath(MEMORY_DIR)));
  await assert.rejects(receipt(directivePreview, directive), { code: 'BUSY' });
  delete process.env.MEMORY_DISABLE_PERSONA_SYNC;
  const partial = await run(directiveApply, { deliverPersona: async () => [{ name: 'Codex test', status: 'failed' }] });
  process.env.MEMORY_DISABLE_PERSONA_SYNC = '1';
  assert.equal(partial.status, 'partial');
  assert.equal(partial.deliveryPending, false);
  assert.deepEqual(await run(directiveApply), partial);
  assert.deepEqual(await receipt(directivePreview, directive), partial);
  assert.equal(compilePersona(await readMemory('global')).active.length, 0);
  assert.doesNotMatch(await recallFacts({ scope: 'global' }, {}), /Keep this instruction until review/);
  assert.match(await recallFacts({ scope: 'global', includeSuperseded: true }, {}), /RETRACTED/);
  await publish(decision('reverse', { decisionId: partial.operationId }, directive));
  assert.equal((await inspect(directive)).fact.disabled, true);
  assert.equal(compilePersona(await readMemory('global')).active.length, 0);

  const snapshot = await withSnapshotLock(MEMORY_DIR, () => captureLocal(db, MEMORY_DIR, BLOBS_DIR, getConfig()));
  const malformed = structuredClone(snapshot);
  malformed.history.events.find(row => row.kind === 'review_decision').payload.assessment.evidence = null;
  await assert.rejects(packPayload(malformed), { code: 'INVALID' });
  const zip = await packPayload(snapshot);
  const unpacked = await unpackPayload(zip, sha256(zip), stateHash(snapshot));
  const beforeRestore = await run({ ...dispute, action: 'preview' });
  await replaceLocal(unpacked, db, MEMORY_DIR, BLOBS_DIR, 'review-test-restore', null, getConfig());
  await assert.rejects(run(applyInput(dispute, beforeRestore)), { code: 'CONFLICT' });
  await assert.rejects(run(directiveApply), { code: 'CONFLICT' });
  assert.equal((await receipt(directivePreview, directive)).status, 'partial');
  assert.equal((await inspect(directive)).fact.disabled, true);

  const store = await readNotebook({ key: a });
  await mutateNotebook({ key: a, ref: target.factRef, expectedVersion: store.version, action: 'delete', confirmDelete: true });
  await assert.rejects(receipt(preview, target), { code: 'NOT_FOUND' });
  assert.ok((await db.all("SELECT payload FROM knowledge_history WHERE kind = 'review_decision' AND scope_key = $1", [a])).every(row => !row.payload));
  console.log('E3 PASS: review evidence and scopes, stale inputs, concurrent and interrupted apply, reversals, directive delivery, restore and CLI/TUI/MCP/OpenCode/HTTP.');
} finally {
  if (app) await app.close();
  await closeDatabase();
  if (!process.env.MEMORY_PG_TEST_URL) {
    const { stopPgRuntime } = await import('../../mcp-server/db/pg_runtime.js');
    await stopPgRuntime({ memoryDir: process.env.MEMORY_DIR }).catch(() => {});
  }
  assert.equal(dirname(realpathSync(root)), temp);
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}

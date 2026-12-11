// Terminal adapter for the same scoped Notebook contract as the dashboard.
import { readNotebook, mutateNotebook } from '../services/notebook_service.js';
import { manageKnowledgeReview } from '../services/knowledge_review_service.js';
import { REVIEW_OPERATIONS } from '../storage/knowledge_history.js';
import { memoryFileName } from '../memory.js';
import { selectSimpleMenu, promptText, waitForEnter } from './ui.js';

const terminalUi = { selectSimpleMenu, promptText, waitForEnter,
  clear: () => console.clear(), log: message => console.log(message) };
const accepted = answer => /^(y|yes)$/i.test(answer.trim());
const back = answer => answer.action === 'back' || answer.value === 'back' || answer.value === 'cancel';
const label = record => record.title ? `**${record.title}** — ${record.body}` : record.body;
const badges = record => [record.meta?.keep === '1' && 'KEEP', record.kind === 'directive' && 'DIRECTIVE',
  ...(record.reasons || []).map(reason => reason.toUpperCase())].filter(Boolean);

function reportSaved(result, ui) {
  if (result.status === 'partial') {
    ui.log('\n  [PARTIAL] Notebook saved; client persona synchronization failed.');
    for (const target of result.persona.filter(target => target.status === 'failed')) {
      ui.log(`  - ${target.name || 'Persona'}: ${target.error || 'Synchronization failed; retry sync-persona.'}`);
    }
  } else ui.log('\n  [OK] Notebook change saved.');
  ui.log(`  ${result.contextNotice}\n`);
}

const reviewLabels = {
  verify: 'Confirm with evidence', dispute: 'Record a dispute', 'request-review': 'Request review',
  'set-applicability': 'Set applicability', retract: 'Withdraw', supersede: 'Replace', reverse: 'Reverse the latest decision',
};

function visibleText(value) {
  return String(value ?? '').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, ' ');
}

async function reviewRecord(key, record, ui) {
  const target = { scopeKey: key, factRef: record.ref };
  const run = input => manageKnowledgeReview({ ...target, ...input }, { channel: 'tui' });
  const inspection = await run({ action: 'inspect' });
  ui.log(`\n  ${visibleText(key)} | ${record.ref} | ${inspection.assessment.verification}\n  ${visibleText(record.body)}`);
  for (const decision of inspection.decisions) {
    ui.log(`  ${new Date(decision.recordedAt).toISOString()} ${reviewLabels[decision.operation]}  ${visibleText(decision.reason)}`);
  }
  const operations = REVIEW_OPERATIONS.filter(operation =>
    operation === 'reverse' ? inspection.reversibleDecisionId
      : !['retract', 'supersede'].includes(operation) || inspection.fact.lifecycle === 'current');
  const action = await ui.selectSimpleMenu({
    title: 'REVIEW KNOWLEDGE',
    items: [...operations.map(value => ({ label: reviewLabels[value], value })), { label: '< Cancel', value: 'cancel' }],
  });
  if (back(action) || action.action !== 'select') return;
  const operation = action.value;
  const reason = await ui.promptText('Reason for this decision (ENTER cancels):');
  if (!reason) return;
  const fields = { reason };
  if (operation === 'reverse') fields.decisionId = inspection.reversibleDecisionId;
  if (operation === 'supersede') {
    const title = await ui.promptText('Replacement title (ENTER uses current title):');
    const body = await ui.promptText('Replacement body (ENTER cancels):');
    if (!body) return;
    fields.replacement = { body, ...(title ? { title } : {}) };
  }
  if (['set-applicability', 'verify'].includes(operation)) {
    const environment = await ui.promptText('Environment (optional):');
    const version = await ui.promptText('Version or range (optional):');
    const conditions = await ui.promptText('Other conditions (optional):');
    const validFrom = await ui.promptText('Valid from date, YYYY-MM-DD (optional):');
    const validTo = await ui.promptText('Valid to date, YYYY-MM-DD (optional):');
    if (operation === 'set-applicability' || [environment, version, conditions, validFrom, validTo].some(Boolean)) {
      fields.applicability = {
        environment: environment || null, version: version || null, conditions: conditions || null,
        validFrom: validFrom || null, validTo: validTo || null,
      };
    }
  }
  const evidence = inspection.links.filter(link => link.status === 'bound' && (operation !== 'verify' || link.relationType !== 'CONTRADICTS'));
  if (operation !== 'reverse' && evidence.length) {
    for (const [index, link] of evidence.entries()) {
      ui.log(`  ${index + 1}. ${visibleText(link.title ?? link.docId)} · revision ${link.sourceRevision}${link.startLine ? ` · lines ${link.startLine}-${link.endLine ?? link.startLine}` : ''}`);
    }
    const selected = await ui.promptText('Evidence numbers separated by commas (optional for decisions other than confirm):');
    if (selected) {
      const indices = selected.split(',').map(item => Number(item.trim()) - 1);
      if (indices.some(index => !Number.isInteger(index) || !evidence[index])) throw Object.assign(new Error('Invalid evidence number.'), { code: 'INVALID' });
      fields.linkIds = indices.map(index => evidence[index].linkId);
    }
  }
  const request = { operation, fields, expectedVersion: inspection.version };
  const preview = await run({ ...request, action: 'preview' });
  ui.log(`\n  ${reviewLabels[operation]} in ${visibleText(key)}`);
  ui.log(`  Before [${preview.before.lifecycle}/${preview.previousAssessment.verification}] ${visibleText(preview.before.title)}\n  ${visibleText(preview.before.body)}`);
  const result = preview.replacement ?? preview.after;
  ui.log(`  After [${preview.after.lifecycle}/${preview.assessment.verification}] ${visibleText(result.title)}\n  ${visibleText(result.body)}`);
  if (preview.withdrawnReplacement) ui.log(`  Withdraw replacement ${visibleText(preview.withdrawnReplacement.title)}`);
  if (preview.after.disabled && preview.after.kind === 'directive') ui.log('  Instruction will be disabled.');
  ui.log(`  Reason: ${visibleText(preview.reason)}\n  Applicability: ${JSON.stringify(preview.assessment.applicability)}\n  Existing links: ${preview.linkCount}`);
  for (const item of preview.evidence) {
    ui.log(`  Evidence [${item.ref.sourceEventId}]: ${visibleText(item.title)}\n  ${visibleText(item.excerpt)}`);
  }
  if (preview.effects.syncPersona) ui.log('  Saving updates the configured global instruction files.');
  if (!accepted(await ui.promptText('Apply this reviewed decision? (y/N):'))) return;
  const saved = await run({ ...request, action: 'apply', operationId: preview.operationId, previewToken: preview.previewToken, confirm: true });
  ui.log(`\n  [${saved.status.toUpperCase()}] Review saved · receipt ${saved.operationId}`);
  if (saved.contextNotice) ui.log(`  ${saved.contextNotice}`);
}

// UI injection exercises the actual menu adapter against an isolated engine,
// without replacing storage, link maintenance, confirmation or conflict rules.
export async function browseNotebookFacts(key, title, ui = terminalUi) {
  if (!key) {
    ui.log('\n  [UNAVAILABLE] Current directory has no Git project. Select global memory or a known store.\n');
    await ui.waitForEnter();
    return;
  }
  while (true) {
    let notebook;
    try { notebook = await readNotebook({ key }); }
    catch (error) {
      ui.log(`\n  [${error.code || 'ERROR'}] ${error.message}\n`);
      await ui.waitForEnter();
      return;
    }
    if (notebook.readOnly || !notebook.records.length) {
      ui.clear();
      ui.log(`\n  [*] Notebook [${key}]: ${notebook.readOnly ? 'knowledge-only scope; Notebook unavailable' : 'no saved facts'}.\n`);
      await ui.waitForEnter();
      return;
    }
    const selected = await ui.selectSimpleMenu({
      title: `NOTEBOOK FACTS [${title}]`, subtitle: `Store: ${key} | Total facts: ${notebook.records.length}`,
      items: [...notebook.records.map((record, index) => ({ label: `${index + 1}. ${label(record)}`,
        value: record.ref, badge: badges(record).join(' ') || undefined,
        info: `Manage ${record.ref} from ${memoryFileName(key)}; ${record.links?.length || 0} source link(s)` })),
      { label: '< Back', value: 'back' }],
    });
    if (back(selected)) return;
    const matches = notebook.records.filter(record => record.ref === selected.value);
    if (matches.length !== 1) {
      ui.log('\n  [CONFLICT] Record reference is missing or ambiguous. Reload and review the store.\n');
      await ui.waitForEnter();
      continue;
    }
    const record = matches[0], protectedRecord = record.meta?.keep === '1';
    const action = await ui.selectSimpleMenu({ title: 'FACT ACTION',
      subtitle: `Store: ${key} | ${record.ref} | ${label(record)} [${badges(record).join('] [')}]`,
      items: [
        ...(!record.invalid ? [
          { label: '[UPDATE] Edit fact title and body', value: 'update', info: 'Keep date, metadata and source identity' },
          ...(record.id ? [{ label: '[REVIEW] Review knowledge and evidence', value: 'review' }] : []),
          { label: protectedRecord ? '[UNPROTECT] Remove keep protection' : '[PROTECT] Mark as important (keep)',
            value: protectedRecord ? 'unprotect' : 'protect', info: 'Change protection through the shared Notebook service' },
        ] : []),
        { label: '[DELETE] Delete this fact from store', value: 'delete', info: 'Review store, record and source links before confirming' },
        { label: '< Cancel / Back', value: 'cancel' },
      ],
    });
    if (back(action)) return;
    if (action.action !== 'select') continue;
    const request = { key, ref: record.ref, expectedVersion: notebook.version };
    try {
      if (action.value === 'review') {
        await reviewRecord(key, record, ui);
        await ui.waitForEnter();
        continue;
      } else if (action.value === 'update') {
        const title = await ui.promptText('New title (ENTER keeps the current title):');
        const body = await ui.promptText('New body (ENTER cancels the edit):');
        if (!body) continue;
        Object.assign(request, { action: 'update', fields: { body, ...(title ? { title } : {}) } });
      } else if (['protect', 'unprotect'].includes(action.value)) {
        Object.assign(request, { action: 'update', fields: { keep: action.value === 'protect' } });
      } else if (action.value === 'delete') {
        ui.log(`\n  Delete ${record.ref} from [${key}]: ${label(record)}`);
        ui.log(`  This removes the record and its ${record.links?.length || 0} source link(s); documents remain.\n`);
        if (!accepted(await ui.promptText('Confirm deletion of this record from this store? (y/N):'))) continue;
        if (protectedRecord && !accepted(await ui.promptText('This record has KEEP protection. Separately confirm protected deletion? (y/N):'))) continue;
        Object.assign(request, { action: 'delete', confirmDelete: true, confirmProtected: protectedRecord });
      } else continue;
      const result = await mutateNotebook(request);
      ui.clear();
      reportSaved(result, ui);
    } catch (error) {
      ui.log(`\n  [${error.code || 'ERROR'}] ${error.message}`);
      ui.log('  Reload and review the current record and its links before trying again.\n');
    }
    await ui.waitForEnter();
  }
}

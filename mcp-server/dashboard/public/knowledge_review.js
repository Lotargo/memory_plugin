import { dateText, formatText, joinText, setAttr, setText, t } from './i18n.js';

const operationLabels = {
  verify: 'reviewVerify', dispute: 'reviewDispute', 'request-review': 'reviewRequest', 'set-applicability': 'reviewSetApplicability',
  retract: 'reviewRetract', supersede: 'm810', reverse: 'reviewReverse',
};
const verificationLabels = {
  unverified: 'reviewUnverified', supported: 'reviewSupported', disputed: 'reviewDisputed', needs_review: 'reviewNeedsReview',
};
const lifecycleLabels = { current: 'reviewCurrent', retracted: 'reviewRetracted', superseded: 'm6' };
const conditions = {
  environment: 'Environment', version: 'Version', validFrom: 'From', validTo: 'To', conditions: 'Conditions',
};

export function createKnowledgeReview({ api, node, openDialog, errorText, onSaved }) {
  const field = name => document.getElementById(`knowledgeReview${name}`);
  const dialog = field('Dialog'), form = field('Form'), operation = field('Operation');
  let session = null, busy = false;
  const send = (target, input) => api('/api/knowledge-review', { ...target, ...input });
  const selectedLinks = () => [...field('Sources').querySelectorAll('input:checked')].map(input => input.value);
  const isCurrent = current => current === session && dialog.open;

  function setBusy(value) {
    busy = value;
    dialog.setAttribute('aria-busy', String(value));
    for (const name of ['Close', 'Reload', 'Preview', 'Back', 'Apply', 'Older']) field(name).disabled = value;
    form.inert = value;
  }

  function showError(error = null) {
    const message = error?.code === 'MIGRATION_REQUIRED' ? t('reviewRequiresHistory')
      : ['INVALID', 'UNAVAILABLE', 'CONFIRMATION'].includes(error?.code) ? error.message
        : error ? errorText(error) : '';
    setText(field('Error'), message);
    field('Error').hidden = !message;
    field('Reload').hidden = error?.code !== 'CONFLICT';
  }

  function renderFields(checked = selectedLinks()) {
    const mode = operation.value;
    field('Replacement').hidden = mode !== 'supersede';
    field('Body').required = mode === 'supersede';
    field('Applicability').hidden = !['verify', 'set-applicability'].includes(mode);
    field('Evidence').hidden = mode === 'reverse';
    const list = field('Sources');
    list.replaceChildren();
    const eligible = session.inspection.links.filter(
      link => link.status === 'bound' && (mode !== 'verify' || link.relationType !== 'CONTRADICTS')
    );
    for (const link of eligible) {
      const input = node('input');
      input.type = 'checkbox';
      input.value = link.linkId;
      input.checked = checked.includes(link.linkId);
      const position = link.startLine ? formatText` · ${t('m72')} ${link.startLine}–${link.endLine ?? link.startLine}`
        : link.sectionId ? formatText` · ${link.sectionId}` : '';
      const label = node('label', null, 'check-option');
      label.append(input, node('span', formatText`${link.title || link.docId} · ${t('reviewSourceRevision', link.sourceRevision)}${position}`));
      list.append(label);
    }
    if (!eligible.length) list.append(node('p', t('reviewNoEvidence'), 'caption'));
  }

  function renderHistory(inspection, append = false) {
    if (!append) field('Decisions').replaceChildren();
    for (const item of inspection.decisions) {
      const entry = node('li');
      entry.append(
        node('strong', t(operationLabels[item.operation])),
        node('p', formatText`${dateText(new Date(item.recordedAt), 'toLocaleString')} · ${item.actor.channel}`, 'caption'),
        node('div', item.reason, 'knowledge-text'),
        node('p', item.operationId, 'caption identifier')
      );
      field('Decisions').append(entry);
    }
    session.cursor = inspection.nextCursor;
    field('History').hidden = !field('Decisions').children.length;
    field('Older').hidden = !session.cursor;
  }

  async function load({ keepDraft = false } = {}) {
    const current = session;
    const oldOperation = operation.value, checked = keepDraft ? selectedLinks() : [];
    setBusy(true);
    showError();
    field('Compare').hidden = true;
    form.hidden = true;
    current.proposal = null;
    setText(field('Status'), t('reviewLoading'));
    try {
      const inspection = await send(current.target, { action: 'inspect' });
      if (!isCurrent(current)) return;
      current.inspection = inspection;
      setText(field('Status'), formatText`${inspection.fact.title} · ${t(verificationLabels[inspection.assessment.verification])}`);
      operation.replaceChildren();
      for (const [value, label] of Object.entries(operationLabels)) {
        if (value === 'reverse' && !inspection.reversibleDecisionId) continue;
        if (['retract', 'supersede'].includes(value) && inspection.fact.lifecycle !== 'current') continue;
        const option = node('option', t(label));
        option.value = value;
        operation.append(option);
      }
      operation.value = keepDraft && [...operation.options].some(option => option.value === oldOperation)
        ? oldOperation : 'request-review';
      if (!keepDraft) {
        for (const [key, name] of Object.entries(conditions)) field(name).value = inspection.assessment.applicability?.[key] ?? '';
      }
      renderFields(checked);
      renderHistory(inspection);
      form.hidden = false;
    } catch (error) {
      if (isCurrent(current)) {
        setText(field('Status'), '');
        showError(error);
      }
    } finally {
      if (isCurrent(current)) {
        setBusy(false);
        if (!field('Reload').hidden) field('Reload').focus();
        else if (!form.hidden) field(keepDraft ? 'Reason' : 'Operation').focus();
      }
    }
  }

  function renderPreview(preview) {
    const changes = field('Changes');
    changes.replaceChildren();
    const pair = node('div', null, 'change-values');
    for (const [fact, assessment, label] of [
      [preview.before, preview.previousAssessment, 'm96'], [preview.after, preview.assessment, 'm97'],
    ]) {
      const value = node('div', null, `change-value${label === 'm97' ? ' after' : ''}`);
      value.append(node('strong', t(label)),
        node('span', formatText`${t(lifecycleLabels[fact.lifecycle])} · ${t(verificationLabels[assessment.verification])}${fact.disabled ? formatText` · ${t('m7')}` : ''}`, 'caption'));
      const applies = Object.values(assessment.applicability ?? {}).filter(Boolean);
      if (applies.length) value.append(node('p', joinText(applies, ' · '), 'caption'));
      pair.append(value);
    }
    const showRecord = (fact, isReplacement = false) => {
      const card = node('div', null, `change-value${isReplacement ? ' after' : ''}`);
      if (isReplacement) card.append(node('span', t('reviewReplacement'), 'caption'));
      const body = node('div', fact.body, 'review-record-content');
      if (fact.body.length > 200) {
        body.tabIndex = 0;
        body.setAttribute('role', 'region');
        setAttr(body, 'aria-label', fact.title);
      }
      card.append(node('strong', fact.title), body);
      changes.append(card);
    };
    changes.append(pair);
    showRecord(preview.before);
    if (preview.replacement) {
      showRecord(preview.replacement, true);
    }
    changes.append(node('p', preview.reason, 'knowledge-text'));
    if (preview.withdrawnReplacement) changes.append(node('p', t('reviewWithdrawsReplacement', preview.withdrawnReplacement.title)));
    if (preview.reverses) changes.append(node('p', t('reviewReversesDecision', preview.reverses)));
    changes.append(node('p', preview.replacement
      ? t('reviewLinkEffects', preview.linkCount, preview.effects.copyEvidenceToReplacement.length)
      : t('reviewLinkCount', preview.linkCount), 'caption'));
    for (const evidence of preview.evidence) {
      const source = node('div', null, 'change-value');
      source.append(node('strong', evidence.title || evidence.ref.docId),
        node('span', formatText`${t('reviewSourceRevision', evidence.ref.sourceRevision)} · ${evidence.ref.sourceEventId}`, 'caption'),
        node('div', evidence.excerpt + (evidence.truncated ? '…' : '')));
      changes.append(source);
    }
    if (preview.effects.syncPersona) changes.append(node('p', t('reviewPersonaEffect'), 'notice'));
    if (preview.effects.activeContextChanged) changes.append(node('p', t('reviewRefreshContext'), 'caption'));
  }

  function backToDraft() {
    if (busy) return;
    session.proposal = null;
    field('Compare').hidden = true;
    form.hidden = false;
    showError();
    field('Preview').focus();
  }

  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (!session?.inspection || busy) return;
    const current = session, mode = operation.value;
    const fields = { reason: field('Reason').value };
    if (mode === 'reverse') fields.decisionId = current.inspection.reversibleDecisionId;
    else fields.linkIds = selectedLinks();
    if (mode === 'supersede') {
      fields.replacement = { body: field('Body').value, ...(field('Title').value.trim() ? { title: field('Title').value } : {}) };
    }
    if (!field('Applicability').hidden) {
      const applicability = Object.fromEntries(Object.entries(conditions).map(([key, name]) => [key, field(name).value.trim() || null]));
      if (mode === 'set-applicability' || current.inspection.assessment.applicability || Object.values(applicability).some(Boolean)) {
        fields.applicability = applicability;
      }
    }
    const request = { operation: mode, fields, expectedVersion: current.inspection.version };
    setBusy(true);
    showError();
    try {
      const preview = await send(current.target, { ...request, action: 'preview' });
      if (!isCurrent(current)) return;
      current.proposal = { ...request, operationId: preview.operationId, previewToken: preview.previewToken };
      renderPreview(preview);
      form.hidden = true;
      field('Compare').hidden = false;
      field('CompareTitle').focus();
    } catch (error) { if (isCurrent(current)) showError(error); }
    finally {
      if (isCurrent(current)) {
        setBusy(false);
        if (!field('Reload').hidden) field('Reload').focus();
      }
    }
  });

  field('Apply').addEventListener('click', async () => {
    if (busy || !session?.proposal) return;
    const current = session;
    setBusy(true);
    showError();
    try {
      const saved = await send(current.target, { ...current.proposal, action: 'apply', confirm: true });
      if (!isCurrent(current)) return;
      setBusy(false);
      dialog.close();
      await onSaved(current.target, saved);
    } catch (error) {
      if (isCurrent(current)) {
        showError(error);
        if (error.code === 'CONFLICT') current.proposal = null;
      }
    } finally {
      if (isCurrent(current)) {
        setBusy(false);
        field('Apply').disabled = !current.proposal;
        if (!current.proposal) field('Reload').focus();
      }
    }
  });

  field('Older').addEventListener('click', async () => {
    if (busy || !session?.cursor) return;
    const current = session;
    setBusy(true);
    try {
      const inspection = await send(current.target, { action: 'inspect', cursor: current.cursor });
      if (isCurrent(current)) renderHistory(inspection, true);
    } catch (error) { if (isCurrent(current)) showError(error); }
    finally { if (isCurrent(current)) setBusy(false); }
  });
  operation.addEventListener('change', () => renderFields());
  field('Back').addEventListener('click', backToDraft);
  field('Reload').addEventListener('click', () => { if (!busy) void load({ keepDraft: true }); });
  dialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
  dialog.addEventListener('close', () => { session = null; setBusy(false); });

  return {
    async open(target) {
      if (dialog.open) return;
      session = { target };
      form.reset();
      field('History').hidden = true;
      setText(field('Scope'), formatText`${target.scopeKey} · ${target.factRef}`);
      openDialog(dialog.id);
      await load();
    },
  };
}

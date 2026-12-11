export const AUDIT_RULESET = 'knowledge-audit/1';

const definitions = {
  FACT_SUPERSEDED: ['An explicit replacement was recorded.', 'Open the replacement and the historical entry.'],
  TTL_EXPIRED: ['The Notebook TTL has elapsed.', 'Check whether the entry should be renewed or kept as history.'],
  DIRECTIVE_DISABLED: ['The user setting disables this directive.', 'Inspect the directive in Notebook history.'],
  SOURCE_MISSING: ['The linked document is absent from the local database.', 'Check the link and its saved source.'],
  SOURCE_NOT_VISIBLE: ['The source is unavailable in the link owner’s scope.', 'Check the source visibility and link ownership.'],
  SOURCE_REVISION_CHANGED: ['The saved content revision differs from the revision used by the link.', 'Verify the saved coordinates against the current content.'],
  SOURCE_REVISION_UNKNOWN: ['The link or source has no recorded content revision.', 'Verify the source and record its current revision.'],
  SECTION_MISSING: ['The saved section is absent from the linked document.', 'Locate the original passage in the saved document.'],
  AMBIGUOUS_FACT: ['More than one Notebook entry matches the link.', 'Identify the intended entry in this Notebook.'],
  FACT_REFERENCE_UNVERIFIED: ['The link has no uniquely resolvable stable Notebook ID.', 'Find the intended entry before relying on the link.'],
  REVIEW_DUE: ['An explicitly recorded review date has arrived.', 'Check the document’s evidence at the recorded review date.'],
  DECLARED_CONFLICT: ['Two different declared values overlap in the same conditions.', 'Inspect both declarations and their applicable periods.'],
  APPLICABILITY_MISMATCH: ['A declared applicability constraint differs from the requested context.', 'Verify the stated constraints before applying this knowledge.'],
};

export const auditRuleDetails = code => definitions[code];

function epoch(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}(?:$|T.*(?:Z|[+-]\d{2}:\d{2})$)/.test(value)
    ? Date.parse(value) : NaN;
}

function declaredConflict(values = []) {
  // Only structured declarations with the same explicit property, environment
  // and version can conflict. An unrecorded period endpoint is open-ended.
  const declarations = values.filter(item => item && typeof item.property === 'string' && item.property
    && typeof item.environment === 'string' && item.environment && typeof item.version === 'string' && item.version
    && ['string', 'number', 'boolean'].includes(typeof item.value)).map(item => ({
    ...item, from: item.validFrom == null ? -Infinity : epoch(item.validFrom),
    to: item.validTo == null ? Infinity : epoch(item.validTo),
  })).filter(item => item.from < item.to);
  return declarations.some((left, index) => declarations.slice(index + 1).some(right =>
    left.property === right.property && left.environment === right.environment && left.version === right.version
    && left.value !== right.value && Math.max(left.from, right.from) < Math.min(left.to, right.to)));
}

export function auditReasonCodes(input, asOf) {
  const reasons = [];
  if (input.supersededBy) reasons.push('FACT_SUPERSEDED');
  if (input.expired) reasons.push('TTL_EXPIRED');
  if (input.disabled) reasons.push('DIRECTIVE_DISABLED');

  if (input.targetExists === false) return [...reasons, 'SOURCE_MISSING'];
  if (input.visible === false) return [...reasons, 'SOURCE_NOT_VISIBLE'];
  if (input.targetExists || input.docId || Object.hasOwn(input, 'sourceRevision')) {
    if (input.matchCount > 1) reasons.push('AMBIGUOUS_FACT');
    else if (input.factUnverified) reasons.push('FACT_REFERENCE_UNVERIFIED');
    if (input.sectionExists === false) reasons.push('SECTION_MISSING');
    if (input.sourceRevision == null || input.savedContentRevision == null) reasons.push('SOURCE_REVISION_UNKNOWN');
    else if (input.sourceRevision !== input.savedContentRevision) reasons.push('SOURCE_REVISION_CHANGED');
  }
  if (epoch(input.assertedReviewAfter) <= asOf) reasons.push('REVIEW_DUE');
  if (input.values && declaredConflict(input.values)) reasons.push('DECLARED_CONFLICT');
  if (input.applicable && Object.keys(input.requested || {}).some(key =>
    Object.hasOwn(input.applicable, key) && input.applicable[key] !== input.requested[key])) reasons.push('APPLICABILITY_MISMATCH');
  return reasons;
}

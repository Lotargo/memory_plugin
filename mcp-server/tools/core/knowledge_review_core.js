import { manageKnowledgeReview } from '../../services/knowledge_review_service.js';
import { historyError, REVIEW_OPERATIONS } from '../../storage/knowledge_history.js';

export const KNOWLEDGE_REVIEW_DESCRIPTION = 'Review one Notebook fact at an explicit scope and stable ID. Inspect shows review history and eligible source links. Preview binds the fact, evidence, operation and versions. Apply repeats the fields with operationId, previewToken and confirm=true. Receipt reads a saved decision. Verify requires selected saved evidence. Directive decisions require local operator confirmation; agents can request review.';
export const KNOWLEDGE_REVIEW_FIELDS = {
  action: { type: 'string', enum: ['inspect', 'preview', 'apply', 'receipt'] },
  scopeKey: { type: 'string', description: 'Exact owning Notebook scope key' },
  factRef: { type: 'string', description: 'Stable id: fact reference in that scope' },
  operation: { type: 'string', enum: REVIEW_OPERATIONS },
  fieldsJson: { type: 'string', description: 'JSON with reason, optional ISO observedAt, linkIds, applicability {environment,version,conditions,validFrom,validTo}, replacement {title,body}, or decisionId for reverse' },
  expectedVersion: { type: 'string', description: 'Version from inspect when starting a decision against an observed record' },
  operationId: { type: 'string', description: 'Operation ID from preview; required for apply and receipt' },
  previewToken: { type: 'string', description: 'Exact token returned by preview' },
  confirm: { type: 'boolean', description: 'Explicit confirmation of the reviewed decision' },
  cursor: { type: 'string', description: 'Next review-history cursor from inspect' },
};

export async function knowledgeReviewRequest(input, channel) {
  if (Object.keys(input).some(key => key !== 'fields' && !Object.hasOwn(KNOWLEDGE_REVIEW_FIELDS, key))) {
    throw historyError('INVALID', 'Unknown review parameter.');
  }
  let { fields } = input;
  if (input.fieldsJson !== undefined) {
    if (fields !== undefined || typeof input.fieldsJson !== 'string') throw historyError('INVALID', 'Use either fields or fieldsJson.');
    try { fields = JSON.parse(input.fieldsJson); }
    catch { throw historyError('INVALID', 'fieldsJson must be a JSON object.'); }
  }
  return manageKnowledgeReview({ ...input, fields }, { channel });
}

export async function knowledgeReviewTool(input, channel = 'mcp') {
  try { return { content: [{ type: 'text', text: JSON.stringify(await knowledgeReviewRequest(input, channel), null, 2) }] }; }
  catch (error) {
    const known = ['INVALID', 'CONFLICT', 'NOT_FOUND', 'UNSUPPORTED', 'CONFIRMATION', 'BUSY', 'MIGRATION_REQUIRED',
      'RECOVERY_REQUIRED', 'UNAVAILABLE'].includes(error.code);
    return { isError: true, content: [{ type: 'text', text: JSON.stringify({
      code: known ? error.code : 'STORAGE_UNAVAILABLE', error: known ? error.message : 'Local knowledge storage is unavailable.',
    }) }] };
  }
}

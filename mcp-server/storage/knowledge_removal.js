// All adapters share exact ownership cleanup. Blob removal is a post-commit
// side effect with a durable retry entry; a cleanup error never reverses saved SQL.
import { deleteBlob } from './blob_store.js';
import { hasKnowledgeSchema, rebuildLinkProjections } from './knowledge_schema.js';
import { blobIsReferenced, historyState } from './knowledge_history.js';

export async function ownedDocumentIds(dbOrTx, docId) {
  const owned = [docId];
  for (const table of ['sections', 'medium_chunks', 'micro_chunks', 'graph_nodes']) {
    const rows = await dbOrTx.all(`SELECT id FROM ${table} WHERE doc_id = $1 ORDER BY id`, [docId]);
    for (const row of rows) owned.push(row.id);
  }
  return owned;
}

export function isDocumentEndpoint(id, docId, owned) {
  return owned.has(id) || (id.startsWith(`${docId}:L`) && /^\d+-\d+$/.test(id.slice(docId.length + 2)));
}

export async function removalState(dbOrTx, docId, scopeKeys = null) {
  const row = await dbOrTx.get('SELECT * FROM documents WHERE id = $1', [docId]);
  if (!row) return null;
  const scopes = await dbOrTx.all('SELECT * FROM document_scopes WHERE doc_id = $1 ORDER BY scope_key', [docId]);
  const removedScopes = scopeKeys === null
    ? scopes.map(item => item.scope_key)
    : scopes.filter(item => scopeKeys.includes(item.scope_key)).map(item => item.scope_key);
  const remaining = scopes.filter(item => !removedScopes.includes(item.scope_key)).map(item => item.scope_key);
  const links = await dbOrTx.all('SELECT * FROM knowledge_links WHERE doc_id = $1 ORDER BY id', [docId]);
  const removedLinks = links.filter(link => !remaining.length || (!remaining.includes('global') && !remaining.includes(link.fact_key)));
  const ids = await ownedDocumentIds(dbOrTx, docId);
  const owned = new Set(ids);
  const allEdges = await dbOrTx.all('SELECT * FROM graph_edges ORDER BY source_id, target_id, relation_type');
  const edges = allEdges.filter(edge => isDocumentEndpoint(edge.source_id, docId, owned) || isDocumentEndpoint(edge.target_id, docId, owned));
  const epochs = await dbOrTx.all(
    "SELECT key, value FROM sync_state WHERE key IN ('snapshot_restore_id', 'knowledge_import_epoch') ORDER BY key"
  );
  const hasK2 = await hasKnowledgeSchema(dbOrTx);
  const generations = hasK2
    ? (await dbOrTx.all('SELECT * FROM knowledge_scope_revisions ORDER BY scope_key'))
      .filter(item => scopes.some(scope => scope.scope_key === item.scope_key))
    : [];
  const counts = {};
  for (const table of ['sections', 'medium_chunks', 'micro_chunks']) {
    const c = await dbOrTx.get(`SELECT COUNT(*) AS n FROM ${table} WHERE doc_id = $1`, [docId]);
    counts[table] = Number(c?.n || 0);
  }
  const history = await historyState(dbOrTx) ? await dbOrTx.get(`
    SELECT count(*) FILTER (WHERE payload IS NOT NULL) AS revisions,
           count(DISTINCT blob_hash) AS source_copies,
           max(position) AS position
    FROM knowledge_history WHERE doc_id = $1
  `, [docId]) : null;
  return { row, scopes, removedScopes, remaining, links, removedLinks, ids, edges, epochs, generations, counts, history, purge: remaining.length === 0 };
}

export async function retryBlobCleanup(db, blobDir, { removeBlob = deleteBlob } = {}) {
  const queue = await db.all(
    "SELECT key FROM sync_state WHERE key LIKE 'knowledge_blob_cleanup:%' ORDER BY key LIMIT 100"
  );
  for (const item of queue) {
    const hash = item.key.slice('knowledge_blob_cleanup:'.length);
    if (!/^[a-f0-9]{64}$/.test(hash)) continue;
    try {
      if (!(await blobIsReferenced(db, hash))) {
        await removeBlob(hash, blobDir);
      }
      await db.run('DELETE FROM sync_state WHERE key = $1', [item.key]);
    } catch { /* Keep the durable entry for another attempt. */ }
  }
  const remaining = await db.get(
    "SELECT COUNT(*) AS n FROM sync_state WHERE key LIKE 'knowledge_blob_cleanup:%'"
  );
  return { pending: Number(remaining?.n || 0), attempted: queue.length };
}

export async function publishRemoval(db, state, blobDir, { removeBlob = deleteBlob, beforeCommit = null } = {}) {
  await db.withTransaction(async (tx) => {
    if (beforeCommit) await beforeCommit(tx);
    for (const link of state.removedLinks) {
      await tx.run('DELETE FROM knowledge_links WHERE id = $1', [link.id]);
    }
    if (state.purge) {
      for (const edge of state.edges) {
        await tx.run(
          'DELETE FROM graph_edges WHERE source_id = $1 AND target_id = $2 AND relation_type = $3',
          [edge.source_id, edge.target_id, edge.relation_type]
        );
      }
      await tx.run('DELETE FROM documents WHERE id = $1', [state.row.id]);
      if (/^[a-f0-9]{64}$/.test(state.row.blob_hash || '')) {
        await tx.run(
          `INSERT INTO sync_state (key, value, updated_at)
           VALUES ($1, $2, $3)
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
          [`knowledge_blob_cleanup:${state.row.blob_hash}`, 'pending', Date.now()]
        );
      }
    } else {
      for (const key of state.removedScopes) {
        await tx.run('DELETE FROM document_scopes WHERE doc_id = $1 AND scope_key = $2', [state.row.id, key]);
      }
      await tx.run('UPDATE documents SET updated_at = $1 WHERE id = $2', [Date.now(), state.row.id]);
    }
    if (await hasKnowledgeSchema(tx)) {
      await rebuildLinkProjections(tx);
    } else {
      // Legacy projections have explicit linkId metadata. Never guess ownership
      // from a fact prefix or remove an independently authored edge.
      const removed = new Set(state.removedLinks.map(link => link.id));
      for (const edge of await tx.all('SELECT * FROM graph_edges')) {
        let meta; try { meta = JSON.parse(edge.metadata_json || '{}'); } catch { continue; }
        if (removed.has(meta.linkId)) {
          await tx.run(
            'DELETE FROM graph_edges WHERE source_id = $1 AND target_id = $2 AND relation_type = $3',
            [edge.source_id, edge.target_id, edge.relation_type]
          );
        }
      }
    }
  }, { advisoryLockKey: 'memory_agent:write' });

  const cleanup = await retryBlobCleanup(db, blobDir, { removeBlob }).catch(() => ({ pending: 1, attempted: 0 }));
  return {
    status: 'saved',
    deleted: state.purge,
    unlinked: !state.purge,
    docId: state.row.id,
    title: state.row.title,
    removedScopes: state.removedScopes,
    remainingScopes: state.remaining.length,
    linksRemoved: state.removedLinks.length,
    linksCleaned: true,
    syncPending: false,
    cleanupPending: cleanup.pending > 0,
    ...(cleanup.pending ? { warning: 'Knowledge was saved; local blob cleanup is pending and can be retried.' } : {}),
  };
}

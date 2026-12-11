import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { atomicWrite } from './snapshot_lock.js';
import { getDatabase } from '../db/database.js';
import { hasKnowledgeSchema } from './knowledge_schema.js';
import { historyState, notebookOwnsFile, recordNotebookChanges, setHistoryOperation } from './knowledge_history.js';
import { parseMeta } from '../memory.js';

export const journalPath = directory => path.join(directory, '.knowledge-journal.json');
const hash = text => createHash('sha256').update(text).digest('hex');
const fileHash = file => fs.existsSync(file) ? hash(fs.readFileSync(file)) : null;
const failure = message => Object.assign(new Error(message), { code: 'RECOVERY_REQUIRED' });

export async function recoverKnowledge(directory, db = null) {
  if (!fs.existsSync(journalPath(directory))) return;
  return recoverKnowledgeWithDb(directory, db || await getDatabase());
}

function safeQuotedSchema(db) {
  const s = String(db?.schema || 'public').trim();
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(s)) throw failure(`Invalid PostgreSQL schema identifier: ${s}`);
  return `"${s}"`;
}

export async function recoverKnowledgeWithDb(directory, db) {
  const file = journalPath(directory);
  if (!fs.existsSync(file)) return;
  const bytes = fs.readFileSync(file);
  if (bytes.length > 64 * 1024 * 1024) throw failure('Knowledge recovery journal is too large. Inspect the local journal.');
  let journal;
  try { journal = JSON.parse(bytes); } catch { throw failure('Knowledge recovery journal is corrupt. Inspect the local journal.'); }
  if (journal.version !== 1 || !Array.isArray(journal.files) || typeof journal.id !== 'string') throw failure('Unsupported knowledge recovery journal.');
  if (journal.engine && journal.engine !== (db?.engine || 'postgres')) {
    throw failure(`Pending knowledge recovery journal belongs to engine '${journal.engine}', not '${db?.engine || 'postgres'}'.`);
  }
  if (journal.schema && db?.schema && journal.schema !== db.schema) {
    throw failure(`Pending knowledge recovery journal belongs to schema '${journal.schema}', not '${db.schema}'.`);
  }
  const queryOp = async (exec) => {
    const qSchema = safeQuotedSchema(exec);
    if (exec._client) {
      await exec.exec("SET LOCAL lock_timeout = '15000ms'");
      await exec.advisoryLock('memory_agent:knowledge_commit');
      await exec.advisoryLock('memory_agent:restore');
    }
    const hasSchema = await hasKnowledgeSchema(exec);
    if (!hasSchema) return null;
    return exec.get(`SELECT journal_hash FROM ${qSchema}."knowledge_operations" WHERE id = $1`, [journal.id]);
  };
  let operation = null;
  try {
    operation = db._client
      ? await queryOp(db)
      : await db.withTransaction(queryOp, { isolation: 'READ COMMITTED' });
  } catch (err) {
    if (err?.code === '55P03' || err?.code === '57014') {
      throw failure('Previous PostgreSQL commit is still finalizing; retry recovery shortly.');
    }
    throw err;
  }
  if (!operation) { fs.unlinkSync(file); return { status: 'discarded', operationId: journal.id }; }
  if (operation.journal_hash !== hash(bytes)) throw failure('Knowledge journal does not match its committed SQL operation.');
  // Validate every file before replacing any. An unexpected external edit is
  // preserved and blocks further operations instead of silently losing data.
  for (const item of journal.files) {
    const safeName = /^[^\\/\x00-\x1f:]+\.md$/.test(item.file) || /^\.knowledge-backups\/[0-9a-f-]+\.zip\.report\.json$/.test(item.file);
    if (!safeName || /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])\./i.test(item.file) || (item.content !== null && typeof item.content !== 'string') || (item.content === null ? item.newHash !== null : hash(item.content) !== item.newHash)) throw failure('Invalid staged knowledge file.');
    const current = fileHash(path.join(directory, item.file));
    if (current !== item.oldHash && current !== item.newHash) throw failure('A Notebook file changed outside the pending operation. Review the file and journal before recovery.');
  }
  for (const item of journal.files) {
    const target = path.join(directory, item.file);
    if (fileHash(target) !== item.newHash) {
      if (item.content === null) fs.unlinkSync(target); else atomicWrite(target, item.content);
    }
    if (fileHash(target) !== item.newHash) throw failure('Notebook replacement verification failed. Retry recovery.');
  }
  if (journal.pruneLedger === true) {
    const qSchema = safeQuotedSchema(db);
    await db.run(`DELETE FROM ${qSchema}."knowledge_operations" WHERE id = $1`, [journal.id]);
  }
  fs.unlinkSync(file);
  return { status: 'recovered', operationId: journal.id };
}

export function prepareKnowledge(directory, files, { pruneLedger = false, engine = 'postgres', schema = null } = {}) {
  if (fs.existsSync(journalPath(directory))) throw failure('Recover the pending knowledge operation before preparing another one.');
  const originals = new Map(files.map(({ file }) => {
    const target = path.join(directory, file);
    return [file, fs.existsSync(target) ? fs.readFileSync(target) : null];
  }));
  const journal = {
    version: 1,
    id: randomUUID(),
    pruneLedger,
    ...(engine ? { engine } : {}),
    ...(schema ? { schema } : {}),
    files: files.map(({ file, content }) => ({
      file,
      content,
      oldHash: originals.get(file) === null ? null : hash(originals.get(file)),
      newHash: content === null ? null : hash(content),
    })),
  };
  const bytes = JSON.stringify(journal);
  if (Buffer.byteLength(bytes) > 64 * 1024 * 1024) throw Object.assign(new Error('Combined Notebook operation exceeds the 64 MiB journal limit.'), { code: 'INVALID' });
  atomicWrite(journalPath(directory), bytes);
  return { journal, bytes, originals };
}

export async function recordKnowledgeCommit(tx, { journal, bytes }) {
  await tx.run(
    'INSERT INTO knowledge_operations (id, journal_hash, committed_at) VALUES ($1, $2, $3)',
    [journal.id, hash(bytes), Date.now()]
  );
}

// Call under withSnapshotLock. All model/network/preparation work and backups
// happen before this function.
export async function commitKnowledge(directory, db, files, apply, { beforeRecord, afterCommit } = {}) {
  const prepared = prepareKnowledge(directory, files, {
    engine: db?.engine || 'postgres',
    schema: db?.schema || null,
  });
  const { journal } = prepared;
  try {
    await db.withTransaction(async (tx) => {
      await tx.advisoryLock('memory_agent:knowledge_commit');
      if (beforeRecord) await beforeRecord(tx);
      const active = await historyState(tx);
      if (active) {
        await setHistoryOperation(tx, journal.id);
        const notebooks = files.filter(item => item.file.endsWith('.md')).map(item => {
          const before = prepared.originals.get(item.file)?.toString('utf8') ?? null;
          const scopeKey = item.scopeKey ?? (item.file.toLowerCase() === 'global.md'
            ? 'global' : parseMeta(item.content ?? before ?? '').key ?? item.file.slice(0, -3));
          if ([before, item.content].some(content => content !== null && !notebookOwnsFile(item.file, content, scopeKey))) {
            throw Object.assign(new Error('Notebook filename and scope do not identify the same store.'), { code: 'CONFLICT' });
          }
          return { ...item, scopeKey, before };
        });
        await recordNotebookChanges(tx, notebooks, journal.id);
      }
      await apply(tx);
      for (const item of journal.files) {
        if (fileHash(path.join(directory, item.file)) !== item.oldHash) {
          throw Object.assign(new Error('A staged file changed before publication.'), { code: 'CONFLICT' });
        }
      }
      await recordKnowledgeCommit(tx, prepared);
    });
  } catch (error) {
    if (error?.commitUncertain) {
      // Never delete .knowledge-journal.json on uncertain commit outcome: wait
      // on advisory-locked recovery to serialize behind any in-flight PG commit.
      throw error;
    }
    try { fs.unlinkSync(journalPath(directory)); } catch {}
    throw error;
  }
  if (afterCommit) await afterCommit(); // fault injection in isolated acceptance tests
  await recoverKnowledgeWithDb(directory, db);
  return journal.id;
}

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'memory-pg-bindings-'));
process.env.MEMORY_DIR = join(root, 'memory');
process.env.OPENCODE_CONFIG_DIR = join(root, 'opencode');
process.env.MEMORY_DISABLE_WEB_AUTOSTART = '1';

const { getDatabase, closeDatabase } = await import('../../mcp-server/db/database.js');
const { bufferToVectorLiteral, vectorLiteralToBuffer } = await import('../../mcp-server/db/pg_vectors.js');

let db;
try {
  db = await getDatabase(':memory:');
  await db.exec("CREATE TABLE binding_roundtrip (id INTEGER PRIMARY KEY, vector BYTEA NOT NULL, optional BYTEA); INSERT INTO binding_roundtrip VALUES (1, ''::bytea, NULL);");

  const empty = (await db.get('SELECT vector FROM binding_roundtrip WHERE id = 1')).vector;
  assert.equal(Buffer.isBuffer(empty), true);
  assert.equal(empty.byteLength, 0);

  await db.run('UPDATE binding_roundtrip SET vector = $1 WHERE id = 1', [empty]);
  const value = await db.get('SELECT pg_typeof(vector)::text AS kind, octet_length(vector) AS bytes, optional FROM binding_roundtrip WHERE id = 1');
  assert.equal(value.kind, 'bytea');
  assert.equal(Number(value.bytes), 0);
  assert.equal(value.optional, null);

  assert.equal((await db.get('SELECT pg_typeof($1::bytea)::text AS kind', [empty])).kind, 'bytea');
  await db.run('INSERT INTO binding_roundtrip (id, vector) VALUES ($1, $2)', [2, empty]);
  assert.equal((await db.get('SELECT vector FROM binding_roundtrip WHERE id = 2')).vector.byteLength, 0);

  const nonempty = Buffer.from([0, 1, 255, 128]);
  await db.run('INSERT INTO binding_roundtrip (id, vector) VALUES ($1, $2)', [3, nonempty]);
  assert.deepEqual(Buffer.from((await db.get('SELECT vector FROM binding_roundtrip WHERE id = 3')).vector), nonempty);

  await assert.rejects(db.run('INSERT INTO binding_roundtrip (id, vector) VALUES ($1, $2)', [4, null]), (err) => err?.code === '23502');

  const lit = bufferToVectorLiteral(Buffer.from(new Float32Array([0.5, -0.25, 1, 0]).buffer));
  assert.equal(lit, '[0.5,-0.25,1,0]');
  const roundBuf = vectorLiteralToBuffer(lit);
  assert.deepEqual(Array.from(new Float32Array(roundBuf.buffer, roundBuf.byteOffset, roundBuf.byteLength / 4)), [0.5, -0.25, 1, 0]);
  assert.equal(bufferToVectorLiteral(Buffer.alloc(0)), null);

  console.log('PASS PostgreSQL BYTEA & pgvector bindings round trip: empty vectors, non-empty bytes, NULL rejection and pgvector literal round-trips preserved.');
} finally {
  await db?.close().catch(() => {});
  await closeDatabase().catch(() => {});
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}

const SAFE_VECTOR_TABLES = new Set(["micro_chunks", "graph_nodes"]);
const SAFE_VECTOR_COLUMNS = new Set(["embedding"]);

export function toVectorBytes(value) {
  if (value === null || value === undefined) return Buffer.alloc(0);
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return Buffer.alloc(0);
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      return vectorLiteralToBuffer(trimmed);
    }
    return Buffer.from(trimmed, "base64");
  }
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  if (ArrayBuffer.isView(value)) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  if (value.type === "Buffer" && Array.isArray(value.data)) {
    return Buffer.from(value.data);
  }
  if (Array.isArray(value)) return Buffer.from(value);
  return Buffer.alloc(0);
}

export function floatArrayToVectorLiteral(arr) {
  if (!arr || typeof arr.length !== "number" || arr.length === 0) {
    throw new Error("Vector array must not be empty.");
  }
  const parts = new Array(arr.length);
  for (let i = 0; i < arr.length; i++) {
    const val = Number(arr[i]);
    if (!Number.isFinite(val)) {
      throw new Error(`Vector contains non-finite value at index ${i}.`);
    }
    parts[i] = String(val);
  }
  return `[${parts.join(",")}]`;
}

export function bufferToVectorLiteral(value, { strict = false } = {}) {
  const buf = toVectorBytes(value);
  if (!buf || buf.byteLength === 0) return null;
  if (buf.byteLength % 4 !== 0) {
    if (strict) throw new Error(`Invalid float32 vector byte length: ${buf.byteLength}`);
    return null;
  }
  const count = buf.byteLength / 4;
  const parts = new Array(count);
  for (let i = 0; i < count; i++) {
    const val = buf.readFloatLE(i * 4);
    if (!Number.isFinite(val)) {
      if (strict) throw new Error(`Vector buffer contains non-finite float at index ${i}`);
      return null;
    }
    parts[i] = String(val);
  }
  return `[${parts.join(",")}]`;
}

export function vectorLiteralToBuffer(text) {
  if (text === null || text === undefined) return Buffer.alloc(0);
  const trimmed = String(text).trim();
  if (!trimmed) return Buffer.alloc(0);
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) {
    throw new Error("Invalid pgvector literal format.");
  }
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return Buffer.alloc(0);
  const parts = inner.split(",");
  const buf = Buffer.allocUnsafe(parts.length * 4);
  for (let i = 0; i < parts.length; i++) {
    const val = Number(parts[i].trim());
    if (!Number.isFinite(val)) {
      throw new Error(`Invalid numeric component in pgvector literal at index ${i}`);
    }
    buf.writeFloatLE(val, i * 4);
  }
  return buf;
}

export async function ensureVectorHnswIndex(db, tableName, columnName, dimension) {
  if (!SAFE_VECTOR_TABLES.has(tableName)) {
    throw new Error(`Unsupported HNSW table: ${tableName}`);
  }
  if (!SAFE_VECTOR_COLUMNS.has(columnName)) {
    throw new Error(`Unsupported HNSW column: ${columnName}`);
  }
  const dim = Number(dimension);
  if (!Number.isInteger(dim) || dim < 1 || dim > 2000) {
    throw new Error(`HNSW vector dimension must be an integer between 1 and 2000; got ${dimension}`);
  }
  const schema = String(db?.schema || "public").trim();
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(schema)) {
    throw new Error(`Invalid PostgreSQL schema identifier: ${schema}`);
  }
  const indexName = `idx_${tableName}_${columnName}_hnsw_${dim}`;
  const exists = await db.get(
    "SELECT 1 FROM pg_indexes WHERE schemaname = $1 AND indexname = $2 LIMIT 1",
    [schema, indexName]
  );
  if (exists) return indexName;
  try {
    await db.exec(
      `CREATE INDEX IF NOT EXISTS ${indexName} ON "${schema}"."${tableName}" USING hnsw ((${columnName}::public.vector(${dim})) public.vector_cosine_ops) WHERE ${columnName} IS NOT NULL AND public.vector_dims(${columnName}) = ${dim};`
    );
  } catch (err) {
    if (err?.code !== "42P07" && err?.code !== "23505") {
      throw err;
    }
  }
  return indexName;
}

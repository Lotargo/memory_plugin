import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import pg from "pg";
import { MEMORY_DIR } from "../memory.js";
import { getConfig, readConfig, assertLocalMemoryReady } from "../config/config_manager.js";
import { ensurePgRunning, readPublishedPgConnectionString } from "./pg_runtime.js";
import { runPgMigrations } from "./pg_migrations.js";

const { Client, Pool, types } = pg;

// Register INT8 (COUNT(*), BIGINT timestamps) parser once so safe integers return as JS Number.
const INT8_OID = 20;
let typeParserRegistered = false;
function registerTypeParsers() {
  if (typeParserRegistered) return;
  typeParserRegistered = true;
  types.setTypeParser(INT8_OID, (val) => {
    if (val === null || val === undefined) return null;
    const n = Number(val);
    return Number.isSafeInteger(n) ? n : BigInt(val);
  });
}

const SAFE_SCHEMA_NAME = /^[a-z_][a-z0-9_]{0,62}$/;
const SAFE_ISOLATION = new Set(["READ COMMITTED", "REPEATABLE READ", "SERIALIZABLE"]);
const PG_BUSY_CODES = new Set(["55P03", "40001", "40P01", "53300", "57P03"]);
const dbCache = new Map();
const dbInitPromises = new Map();
const ephemeralDbs = new Set();

export function jsonBigIntReplacer(_key, value) {
  return typeof value === "bigint" ? value.toString() : value;
}

export function safeJsonStringify(value, space) {
  return JSON.stringify(value, jsonBigIntReplacer, space);
}

export function normalizeBigIntForJson(value) {
  if (typeof value === "bigint") {
    const n = Number(value);
    return Number.isSafeInteger(n) ? n : value.toString();
  }
  if (Array.isArray(value)) return value.map(normalizeBigIntForJson);
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, normalizeBigIntForJson(v)]));
  }
  return value;
}

function readLockTimeoutMs() {
  const raw = process.env.MEMORY_PG_READ_LOCK_TIMEOUT_MS;
  if (raw === undefined || raw === null || raw === "") return 3000;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return 3000;
  return Math.min(60000, Math.max(10, Math.trunc(parsed)));
}

export async function runBoundedRead(db, work, { isolation = "REPEATABLE READ" } = {}) {
  if (db?._client) {
    return work(db);
  }
  const timeoutMs = readLockTimeoutMs();
  try {
    return await db.withTransaction(async (tx) => {
      await tx.get("SELECT set_config('lock_timeout', $1, true)", [`${timeoutMs}ms`]);
      return work(tx);
    }, { isolation });
  } catch (error) {
    if (error && (PG_BUSY_CODES.has(error.code) || /timeout exceeded when trying to connect/i.test(error.message || ""))) {
      const busy = new Error("Storage is publishing another operation. Retry shortly.");
      busy.code = "BUSY";
      throw busy;
    }
    throw error;
  }
}

function stripSearchPathOption(optionsText) {
  return String(optionsText || "")
    .replace(
      /(?:^|\s)(?:-c\s*(?:'[^']*search_path[^']*'|search_path\s*=\s*(?:'[^']*'|\S+))|--search_path(?:=(?:'[^']*'|\S+)|\s+(?:'[^']*'|\S+)))/gi,
      " "
    )
    .replace(/\s+/g, " ")
    .trim();
}

export function buildSchemaConnectionConfig(connectionString, safeSchema, { includePublic = true } = {}) {
  const parsed = new URL(connectionString);
  const urlOptions = parsed.searchParams.get("options") || "";
  if (parsed.searchParams.has("options")) {
    parsed.searchParams.delete("options");
  }
  const cleaned = stripSearchPathOption(urlOptions);
  const schemaOption =
    safeSchema !== "public"
      ? (includePublic ? `-c search_path=${safeSchema},public` : `-c search_path=${safeSchema}`)
      : "";
  const mergedOptions = [cleaned, schemaOption].filter(Boolean).join(" ").trim();
  return {
    connectionString: parsed.toString(),
    ...(mergedOptions ? { options: mergedOptions } : {}),
  };
}

function attachPoolErrorHandler(pool, label = "pg pool") {
  pool.on("error", (err) => {
    if (process.env.MEMORY_PG_DEBUG === "1") {
      console.warn(`[${label}] idle client error:`, err?.message || err);
    }
  });
}

export function resolveSchemaName(targetKey) {
  if (!targetKey || targetKey === "public") return "public";
  const normalized = path.resolve(String(targetKey)).replace(/\\/g, "/").toLowerCase();
  return `mem_${createHash("sha256").update(normalized).digest("hex").slice(0, 16)}`;
}

function assertSafeSchema(schema) {
  const value = String(schema || "public").trim();
  if (!SAFE_SCHEMA_NAME.test(value)) {
    throw new Error(`Invalid PostgreSQL schema name: ${value}`);
  }
  return value;
}

class PgExecutor {
  constructor(executor, schema = "public") {
    this._executor = executor;
    this.schema = schema;
    this.engine = "postgres";
  }

  async query(sql, params = []) {
    return this._executor.query(sql, params);
  }

  async get(sql, params = []) {
    const res = await this._executor.query(sql, params);
    return res.rows[0];
  }

  async all(sql, params = []) {
    const res = await this._executor.query(sql, params);
    return res.rows;
  }

  async run(sql, params = []) {
    const res = await this._executor.query(sql, params);
    return {
      rowCount: res.rowCount ?? 0,
      changes: res.rowCount ?? 0,
    };
  }

  async exec(sql) {
    return this._executor.query(sql);
  }
}

export async function readExistingPg(work) {
  registerTypeParsers();
  const config = readConfig();
  assertLocalMemoryReady(config);
  const testUrl = process.env.MEMORY_PG_TEST_URL?.trim();
  const connectionString = testUrl || await readPublishedPgConnectionString(config);
  if (!connectionString) return null;

  const schema = testUrl ? resolveSchemaName(MEMORY_DIR) : "public";
  const client = new Client({
    ...buildSchemaConnectionConfig(connectionString, schema, { includePublic: false }),
    connectionTimeoutMillis: 2500,
    statement_timeout: 2500,
  });
  client.on("error", () => {});
  try {
    await client.connect();
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await client.query(`SET LOCAL search_path TO "${schema}"`);
    return await work(new PgExecutor(client, schema));
  } finally {
    await client.end().catch(() => {});
  }
}

export class PgTransaction extends PgExecutor {
  constructor(client, schema = "public") {
    super(client, schema);
    this._client = client;
    this._savepointCounter = 0;
    this._poisoned = false;
  }

  async advisoryLock(lockKey) {
    await this._client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [String(lockKey)]);
  }

  async withTransaction(fn, { advisoryLockKey = null } = {}) {
    const sp = `sp_${++this._savepointCounter}`;
    await this._client.query(`SAVEPOINT ${sp}`);
    try {
      if (advisoryLockKey !== null && advisoryLockKey !== undefined) {
        await this.advisoryLock(advisoryLockKey);
      }
      const result = await fn(this);
      await this._client.query(`RELEASE SAVEPOINT ${sp}`);
      return result;
    } catch (err) {
      try {
        await this._client.query(`ROLLBACK TO SAVEPOINT ${sp}`);
        await this._client.query(`RELEASE SAVEPOINT ${sp}`);
      } catch {
        this._poisoned = true;
      }
      throw err;
    }
  }
}

export class PgDatabase extends PgExecutor {
  constructor(pool, { connectionString, schema = "public", runtime = null, mode = null, ephemeral = false, ephemeralRole = null, cacheKey = null } = {}) {
    super(pool, schema);
    this.pool = pool;
    this.connectionString = connectionString;
    this.runtime = runtime;
    this.mode = mode;
    this.cloudClient = null;
    this.isDefault = false;
    this._ephemeral = Boolean(ephemeral);
    this._ephemeralRole = ephemeralRole || null;
    this._cacheKey = cacheKey;
    this._closed = false;
  }

  async withTransaction(fn, { isolation = null, advisoryLockKey = null } = {}) {
    const client = await this.pool.connect();
    let discardClient = false;
    let commitAttempted = false;
    let lastClientError = null;
    const onClientError = (err) => {
      discardClient = true;
      lastClientError = err;
    };
    client.on("error", onClientError);
    let tx = null;
    try {
      let beginSql = "BEGIN";
      if (isolation) {
        const level = String(isolation).trim().toUpperCase();
        if (!SAFE_ISOLATION.has(level)) {
          throw new Error(`Unsupported transaction isolation level: ${isolation}`);
        }
        beginSql = `BEGIN ISOLATION LEVEL ${level}`;
      }
      await client.query(beginSql);
      if (this.schema !== "public") {
        await client.query(
          this._ephemeral
            ? `SET LOCAL search_path TO "${this.schema}"`
            : `SET LOCAL search_path TO "${this.schema}", public`
        );
      }
      if (this._ephemeral) {
        const check = await client.query("SELECT current_schema() AS schema, current_setting('search_path') AS sp");
        const activeSp = String(check.rows[0]?.sp || "");
        if (check.rows[0]?.schema !== this.schema || /\bpublic\b/i.test(activeSp)) {
          throw new Error(`Ephemeral schema mismatch: expected ${this.schema} without public, got ${check.rows[0]?.schema} (${activeSp})`);
        }
        if (this._ephemeralRole) {
          await client.query(`SET LOCAL ROLE "${this._ephemeralRole}"`);
        }
      }
      tx = new PgTransaction(client, this.schema);
      try {
        if (advisoryLockKey !== null && advisoryLockKey !== undefined) {
          await tx.advisoryLock(advisoryLockKey);
        }
        const result = await fn(tx);
        if (tx._poisoned) {
          throw new Error("PostgreSQL transaction is poisoned after failed savepoint cleanup; cannot commit.");
        }
        commitAttempted = true;
        const commitRes = await client.query("COMMIT");
        commitAttempted = false;
        if (commitRes?.command && commitRes.command !== "COMMIT") {
          discardClient = true;
          const nonCommitErr = new Error(`PostgreSQL COMMIT did not commit (returned ${commitRes.command}).`);
          nonCommitErr.commitRejected = true;
          throw nonCommitErr;
        }
        if (lastClientError) {
          lastClientError.commitUncertain = true;
          throw lastClientError;
        }
        return result;
      } catch (err) {
        if (commitAttempted) {
          if (err && typeof err === "object") err.commitUncertain = true;
          discardClient = true;
        } else if (!err?.commitRejected) {
          try {
            await client.query("ROLLBACK");
          } catch {
            discardClient = true;
          }
          if (tx._poisoned) discardClient = true;
        }
        throw err;
      }
    } catch (err) {
      if (!tx) discardClient = true;
      throw err;
    } finally {
      client.off("error", onClientError);
      client.release(discardClient || tx?._poisoned ? true : undefined);
    }
  }

  async withDryRunTransaction(fn) {
    const client = await this.pool.connect();
    let discardClient = false;
    let bodyErr = null;
    let rollbackErr = null;
    let lastClientError = null;
    const onClientError = (err) => {
      discardClient = true;
      lastClientError = err;
    };
    client.on("error", onClientError);
    let tx = null;
    try {
      await client.query("BEGIN");
      if (this.schema !== "public") {
        await client.query(
          this._ephemeral
            ? `SET LOCAL search_path TO "${this.schema}"`
            : `SET LOCAL search_path TO "${this.schema}", public`
        );
      }
      if (this._ephemeral) {
        if (!this.schema || this.schema === "public" || !this.schema.startsWith("mem_ephem_")) {
          throw new Error(`Invalid ephemeral dry-run schema: ${this.schema}`);
        }
        const check = await client.query("SELECT current_schema() AS schema, current_setting('search_path') AS sp");
        const activeSp = String(check.rows[0]?.sp || "");
        if (check.rows[0]?.schema !== this.schema || /\bpublic\b/i.test(activeSp)) {
          throw new Error(`Ephemeral schema mismatch: expected ${this.schema} without public, got ${check.rows[0]?.schema} (${activeSp})`);
        }
        const tblCheck = await client.query("SELECT to_regclass($1) AS reg", [`"${this.schema}"."documents"`]);
        if (!tblCheck.rows[0]?.reg) {
          throw new Error(`Ephemeral dry-run schema ${this.schema} is missing documents table.`);
        }
        if (this._ephemeralRole) {
          await client.query(`SET LOCAL ROLE "${this._ephemeralRole}"`);
        }
      }
      tx = new PgTransaction(client, this.schema);
      const result = await fn(tx);
      if (tx._poisoned) {
        throw new Error("PostgreSQL dry-run transaction is poisoned after failed savepoint cleanup.");
      }
      if (lastClientError) throw lastClientError;
      return result;
    } catch (err) {
      bodyErr = err;
      if (!tx) discardClient = true;
      throw err;
    } finally {
      try {
        const rbRes = await client.query("ROLLBACK");
        if (rbRes?.command && rbRes.command !== "ROLLBACK") {
          rollbackErr = new Error(`Dry-run ROLLBACK returned unexpected command: ${rbRes.command}`);
          discardClient = true;
        }
      } catch (err) {
        rollbackErr = err;
        discardClient = true;
      }
      if (tx?._poisoned) discardClient = true;
      client.off("error", onClientError);
      client.release(discardClient ? true : undefined);
      if (!bodyErr && rollbackErr) {
        throw rollbackErr;
      }
    }
  }

  async close() {
    if (this._closed) return;
    this._closed = true;
    if (this._cacheKey && dbCache.get(this._cacheKey) === this) {
      dbCache.delete(this._cacheKey);
    }
    ephemeralDbs.delete(this);
    try {
      if (this._ephemeral && this.schema && this.schema !== "public") {
        await this.pool.query(`DROP SCHEMA IF EXISTS "${this.schema}" CASCADE`).catch(() => {});
        if (this._ephemeralRole) {
          await this.pool.query(`REVOKE ALL ON SCHEMA public FROM "${this._ephemeralRole}"`).catch(() => {});
          await this.pool.query(`DROP OWNED BY "${this._ephemeralRole}"`).catch(() => {});
          await this.pool.query(`DROP ROLE IF EXISTS "${this._ephemeralRole}"`).catch(() => {});
        }
      }
    } finally {
      await this.pool.end().catch(() => {});
    }
  }
}

export async function openPgDatabase({
  connectionString,
  schema = "public",
  max = 10,
  runMigrations = true,
  runtime = null,
  mode = null,
  ephemeral = false,
  cacheKey = null,
} = {}) {
  registerTypeParsers();
  const safeSchema = assertSafeSchema(schema);
  if (!connectionString) {
    throw new Error("openPgDatabase requires a PostgreSQL connectionString.");
  }

  let ephemeralRole = null;
  if (safeSchema !== "public") {
    const bootConfig = buildSchemaConnectionConfig(connectionString, "public");
    const bootstrapPool = new Pool({
      ...bootConfig,
      max: 1,
      idleTimeoutMillis: 5000,
      connectionTimeoutMillis: 10_000,
      allowExitOnIdle: true,
    });
    attachPoolErrorHandler(bootstrapPool, "pg bootstrap pool");
    try {
      const bootClient = await bootstrapPool.connect();
      let discardBootClient = false;
      const onBootError = () => {
        discardBootClient = true;
      };
      bootClient.on("error", onBootError);
      try {
        await bootClient.query("BEGIN");
        await bootClient.query("SELECT pg_advisory_xact_lock(hashtextextended('memory_agent:pg_schema_bootstrap', 0))");
        for (const ext of ["vector", "pg_trgm", "ltree"]) {
          const extRow = await bootClient.query("SELECT 1 FROM pg_extension WHERE extname = $1", [ext]);
          if (extRow.rowCount === 0) {
            await bootClient.query(`CREATE EXTENSION IF NOT EXISTS ${ext} SCHEMA public`);
          }
        }
        if (ephemeral) {
          const candidateRole = assertSafeSchema(`mem_erole_${safeSchema.replace(/^mem_ephem_/, "")}`);
          await bootClient.query("SAVEPOINT sp_ephem_role");
          try {
            await bootClient.query(
              `CREATE ROLE "${candidateRole}" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`
            );
            await bootClient.query(`GRANT USAGE ON SCHEMA public TO "${candidateRole}"`);
            await bootClient.query(`CREATE SCHEMA IF NOT EXISTS "${safeSchema}" AUTHORIZATION "${candidateRole}"`);
            await bootClient.query(`SET LOCAL ROLE "${candidateRole}"`);
            await bootClient.query("RESET ROLE");
            await bootClient.query("RELEASE SAVEPOINT sp_ephem_role");
            ephemeralRole = candidateRole;
          } catch (roleErr) {
            if (roleErr?.code !== "42501") {
              throw roleErr;
            }
            await bootClient.query("ROLLBACK TO SAVEPOINT sp_ephem_role");
            await bootClient.query("RELEASE SAVEPOINT sp_ephem_role");
            try {
              await bootClient.query(`CREATE SCHEMA IF NOT EXISTS "${safeSchema}"`);
            } catch (err) {
              if (err?.code !== "42P06" && err?.code !== "23505") throw err;
            }
          }
        } else {
          try {
            await bootClient.query(`CREATE SCHEMA IF NOT EXISTS "${safeSchema}"`);
          } catch (err) {
            if (err?.code !== "42P06" && err?.code !== "23505") throw err;
          }
        }
        await bootClient.query("COMMIT");
      } catch (err) {
        try {
          await bootClient.query("ROLLBACK");
        } catch {
          discardBootClient = true;
        }
        throw err;
      } finally {
        bootClient.off("error", onBootError);
        bootClient.release(discardBootClient ? true : undefined);
      }
    } finally {
      await bootstrapPool.end();
    }
  }

  const schemaConn = buildSchemaConnectionConfig(connectionString, safeSchema, { includePublic: !ephemeral });
  const pool = new Pool({
    ...schemaConn,
    max,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    allowExitOnIdle: true,
  });
  attachPoolErrorHandler(pool, `pg pool:${safeSchema}`);

  const db = new PgDatabase(pool, {
    connectionString: schemaConn.connectionString,
    schema: safeSchema,
    runtime,
    mode,
    ephemeral,
    ephemeralRole,
    cacheKey,
  });
  try {
    const schemaCheck = await pool.query("SELECT current_schema() AS schema");
    if (schemaCheck.rows[0]?.schema !== safeSchema) {
      throw new Error(`PostgreSQL search_path verification failed: expected ${safeSchema}, got ${schemaCheck.rows[0]?.schema}`);
    }
    if (runMigrations) {
      await runPgMigrations(db);
    }
    return db;
  } catch (err) {
    await db.close().catch(() => {});
    throw err;
  }
}

export async function openEphemeralPgDatabase(options = {}) {
  const testUrl = process.env.MEMORY_PG_TEST_URL?.trim() || "";
  let connectionString;
  let runtime = null;

  if (testUrl) {
    connectionString = testUrl;
  } else {
    runtime = await ensurePgRunning({
      memoryDir: options.memoryDir || MEMORY_DIR,
      binDir: options.binDir || null,
      database: options.database || undefined,
    });
    connectionString = runtime.connectionString;
  }

  const schema = assertSafeSchema(`mem_ephem_${randomUUID().replace(/-/g, "").slice(0, 16)}`);
  const db = await openPgDatabase({
    connectionString,
    schema,
    max: options.max || 4,
    runMigrations: options.runMigrations !== false,
    runtime,
    mode: options.mode || "only-local",
    ephemeral: true,
  });
  db.isDefault = false;
  ephemeralDbs.add(db);
  return db;
}

export async function getPgDatabase(customTarget = null, options = {}) {
  const testUrl = process.env.MEMORY_PG_TEST_URL?.trim() || "";
  const config = getConfig();
  if (!options.skipReadyCheck && !customTarget && !testUrl) {
    assertLocalMemoryReady(config);
  }

  let connectionString;
  let schema;
  let runtime = null;

  if (testUrl) {
    connectionString = testUrl;
    schema = options.schema
      ? assertSafeSchema(options.schema)
      : resolveSchemaName(customTarget || MEMORY_DIR);
  } else {
    runtime = await ensurePgRunning({
      memoryDir: options.memoryDir || MEMORY_DIR,
      binDir: options.binDir || null,
      database: options.database || undefined,
    });
    connectionString = runtime.connectionString;
    schema = options.schema
      ? assertSafeSchema(options.schema)
      : customTarget
        ? resolveSchemaName(customTarget)
        : "public";
  }

  const cacheKey = `${connectionString}::${schema}`;
  const resolvedMode = options.mode || config.mode;
  const cached = dbCache.get(cacheKey);
  if (cached && !cached._closed) {
    if (options.mode) cached.mode = options.mode;
    return cached;
  }

  if (!dbInitPromises.has(cacheKey)) {
    const promise = openPgDatabase({
      connectionString,
      schema,
      max: options.max || 10,
      runMigrations: options.runMigrations !== false,
      runtime,
      mode: resolvedMode,
      cacheKey,
    })
      .then((db) => {
        db.isDefault = !customTarget;
        dbCache.set(cacheKey, db);
        return db;
      })
      .finally(() => {
        dbInitPromises.delete(cacheKey);
      });
    dbInitPromises.set(cacheKey, promise);
  }

  return dbInitPromises.get(cacheKey);
}

export async function closePgDatabase() {
  dbInitPromises.clear();
  const instances = [...dbCache.values(), ...ephemeralDbs];
  dbCache.clear();
  ephemeralDbs.clear();
  await Promise.all(instances.map((db) => db.close().catch(() => {})));
}

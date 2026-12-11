import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import pg from "pg";
import { MEMORY_DIR } from "../memory.js";
import { getConfig } from "../config/config_manager.js";
import { withSnapshotLock, atomicWrite, restrictOwnerOnlyPermissions } from "../storage/snapshot_lock.js";
import { ensurePgBinaries, getPgBinaryStatus, getPgExecutable, resolvePgBinaryDir } from "./pg_binary_manager.js";

const { Client } = pg;
const DEFAULT_USER = "memory_agent";
const DEFAULT_DATABASE = "memory_agent";
const MAX_LOG_BYTES = 5 * 1024 * 1024;
const SAFE_DB_NAME = /^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/;
const PG_ENV_VARS = [
  "PGHOST",
  "PGHOSTADDR",
  "PGPORT",
  "PGUSER",
  "PGPASSWORD",
  "PGPASSFILE",
  "PGDATABASE",
  "PGDATA",
  "PGOPTIONS",
  "PGSERVICE",
  "PGSERVICEFILE",
  "PGSSLMODE",
];

function cleanPgEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of PG_ENV_VARS) delete env[key];
  return { ...env, ...extra };
}

function validateDatabaseName(name) {
  const value = String(name || DEFAULT_DATABASE).trim();
  if (!SAFE_DB_NAME.test(value)) {
    throw new Error(`Invalid PostgreSQL database identifier: ${value}`);
  }
  return value;
}

export function resolveExternalPostgresUrl(config = getConfig()) {
  const envRaw = process.env.MEMORY_POSTGRES_URL;
  const cfgRaw = config?.postgresUrl;
  const raw = (envRaw && envRaw.trim()) || (cfgRaw && String(cfgRaw).trim()) || "";
  if (!raw) return null;

  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("Invalid external PostgreSQL URL (expected postgres:// or postgresql://).");
  }
  if (!["postgres:", "postgresql:"].includes(parsed.protocol) || !parsed.hostname) {
    throw new Error("External PostgreSQL URL must use postgres:// or postgresql:// with a hostname.");
  }
  return {
    connectionString: parsed.toString(),
    source: envRaw && envRaw.trim() ? "env" : "config",
    database: parsed.pathname && parsed.pathname !== "/" ? decodeURIComponent(parsed.pathname.slice(1)) : DEFAULT_DATABASE,
  };
}

export function buildConnectionString({
  host = "127.0.0.1",
  port,
  user = DEFAULT_USER,
  password,
  database = DEFAULT_DATABASE,
}) {
  if (!port || !Number.isInteger(Number(port))) {
    throw new Error("PostgreSQL connection requires a valid TCP port.");
  }
  return `postgresql://${encodeURIComponent(user)}:${encodeURIComponent(password || "")}@${host}:${port}/${encodeURIComponent(database)}`;
}

function runtimePaths(memoryDir = MEMORY_DIR) {
  const runtimeDir = path.join(memoryDir, "runtime");
  return {
    memoryDir,
    runtimeDir,
    dataDir: path.join(memoryDir, "pgdata"),
    runtimeFile: path.join(runtimeDir, "pg-runtime.json"),
    authFile: path.join(runtimeDir, "pg-auth.json"),
    logFile: path.join(runtimeDir, "postgres.log"),
    ctlLogFile: path.join(runtimeDir, "pg_ctl.log"),
  };
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function pathVariants(target) {
  const out = new Set();
  const raw = String(target || "").trim();
  if (!raw) return out;
  const resolved = path.resolve(raw);
  const add = (val) => {
    const clean = String(val).replace(/\\/g, "/").replace(/\/+$/, "");
    out.add(process.platform === "win32" ? clean.toLowerCase() : clean);
  };
  add(resolved);
  try {
    const real = fs.realpathSync.native ? fs.realpathSync.native(resolved) : fs.realpathSync(resolved);
    add(real);
  } catch {}
  return out;
}

function normalizeComparePath(raw) {
  const clean = String(raw || "")
    .trim()
    .replace(/^['"]|['"]$/g, "")
    .replace(/\\/g, "/")
    .replace(/\/+$/, "");
  if (!clean) return "";
  try {
    const resolved = path.resolve(clean).replace(/\\/g, "/").replace(/\/+$/, "");
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  } catch {
    return process.platform === "win32" ? clean.toLowerCase() : clean;
  }
}

export function tokenizeCommandLine(commandLine) {
  const text = String(commandLine || "");
  const tokens = [];
  let cur = "";
  let quote = null;
  let inToken = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(cur);
        cur = "";
        inToken = false;
      }
      continue;
    }
    cur += ch;
    inToken = true;
  }
  if (inToken) tokens.push(cur);
  return tokens;
}

export function commandLineMatchesDataDir(commandLine, expectedDataDir) {
  if (!commandLine) return false;
  const variants = pathVariants(expectedDataDir);
  if (!variants.size) return false;
  const isArgvArray = Array.isArray(commandLine);
  const tokens = isArgvArray ? commandLine.map((t) => String(t ?? "")) : tokenizeCommandLine(commandLine);
  let lastCandidates = null;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === "-D" || tok === "--pgdata" || tok === "--data-directory") {
      if (i + 1 < tokens.length) {
        if (isArgvArray) {
          lastCandidates = [tokens[++i]];
        } else {
          const span = [];
          let j = i + 1;
          while (j < tokens.length && !tokens[j].startsWith("-")) {
            span.push(tokens[j]);
            j++;
          }
          lastCandidates = span.length > 1 ? [span[0], span.join(" ")] : [span[0]];
          i = j - 1;
        }
      }
      continue;
    }
    if (tok.startsWith("-D") && tok.length > 2) {
      lastCandidates = [tok.slice(2)];
      continue;
    }
    if (tok.startsWith("--pgdata=")) {
      lastCandidates = [tok.slice("--pgdata=".length)];
      continue;
    }
    if (tok.startsWith("--data-directory=")) {
      lastCandidates = [tok.slice("--data-directory=".length)];
      continue;
    }
    if (tok === "-c" && i + 1 < tokens.length && tokens[i + 1].startsWith("data_directory=")) {
      lastCandidates = [tokens[++i].slice("data_directory=".length)];
      continue;
    }
    if (tok.startsWith("-cdata_directory=")) {
      lastCandidates = [tok.slice("-cdata_directory=".length)];
      continue;
    }
  }
  if (!lastCandidates) return false;
  for (const cand of lastCandidates) {
    const norm = normalizeComparePath(cand);
    if (norm && variants.has(norm)) return true;
  }
  return false;
}

export function inspectOwnedPostmaster(pid, expectedDataDir, expectedStartEpochSec = null) {
  if (!Number.isInteger(pid) || pid <= 0 || !isPidAlive(pid)) {
    return { alive: false, owned: false, verified: true, isPostgres: false };
  }
  try {
    if (process.platform === "win32") {
      const script =
        "$p = Get-CimInstance Win32_Process -Filter ('ProcessId=' + [int]$env:MEMORY_PG_INSPECT_PID) -ErrorAction SilentlyContinue; " +
        "if ($null -eq $p) { '' } else { " +
        "$st = if ($p.CreationDate) { [long][DateTimeOffset]::new($p.CreationDate.ToUniversalTime()).ToUnixTimeSeconds() } else { $null }; " +
        "[pscustomobject]@{ Name = $p.Name; CommandLine = $p.CommandLine; StartEpochSec = $st } | ConvertTo-Json -Compress }";
      const out = execFileSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", script],
        {
          encoding: "utf8",
          windowsHide: true,
          timeout: 15_000,
          env: { ...process.env, MEMORY_PG_INSPECT_PID: String(pid) },
        }
      ).trim();
      if (!out) {
        return isPidAlive(pid)
          ? { alive: true, owned: false, verified: false, isPostgres: false }
          : { alive: false, owned: false, verified: true, isPostgres: false };
      }
      const parsed = JSON.parse(out);
      const name = String(parsed?.Name || "");
      if (!/postgres(\.exe)?$/i.test(name)) {
        return { alive: true, owned: false, verified: true, isPostgres: false };
      }
      const procStartSec = Number(parsed?.StartEpochSec);
      if (
        Number.isFinite(expectedStartEpochSec) &&
        expectedStartEpochSec > 0 &&
        Number.isFinite(procStartSec) &&
        procStartSec > 0 &&
        Math.abs(procStartSec - expectedStartEpochSec) > 120
      ) {
        return { alive: true, owned: false, verified: true, isPostgres: true, reason: "start-time-mismatch" };
      }
      const cmd = parsed?.CommandLine ? String(parsed.CommandLine) : "";
      if (!cmd) {
        return { alive: true, owned: false, verified: false, isPostgres: true };
      }
      return {
        alive: true,
        owned: commandLineMatchesDataDir(cmd, expectedDataDir),
        verified: true,
        isPostgres: true,
      };
    }

    const comm = execFileSync("ps", ["-ww", "-p", String(pid), "-o", "comm="], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 5000,
    }).trim();
    if (!comm) {
      return isPidAlive(pid)
        ? { alive: true, owned: false, verified: false, isPostgres: false }
        : { alive: false, owned: false, verified: true, isPostgres: false };
    }
    if (!/(?:^|\/)postgres$/i.test(comm)) {
      return { alive: true, owned: false, verified: true, isPostgres: false };
    }
    if (Number.isFinite(expectedStartEpochSec) && expectedStartEpochSec > 0) {
      try {
        const lstart = execFileSync("ps", ["-p", String(pid), "-o", "lstart="], {
          encoding: "utf8",
          windowsHide: true,
          timeout: 3000,
        }).trim();
        const procStartMs = lstart ? Date.parse(lstart) : NaN;
        if (Number.isFinite(procStartMs) && procStartMs > 0) {
          const procStartSec = Math.round(procStartMs / 1000);
          if (Math.abs(procStartSec - expectedStartEpochSec) > 120) {
            return { alive: true, owned: false, verified: true, isPostgres: true, reason: "start-time-mismatch" };
          }
        }
      } catch {}
    }
    let argvOrArgs = null;
    try {
      const procCmdline = fs.readFileSync(`/proc/${pid}/cmdline`);
      if (procCmdline && procCmdline.length > 0) {
        const parts = procCmdline.toString("utf8").split("\0");
        if (parts.length && parts[parts.length - 1] === "") parts.pop();
        if (parts.length > 0) argvOrArgs = parts;
      }
    } catch {}
    if (!argvOrArgs) {
      // BSD ps can truncate long profile paths unless explicitly run wide.
      const argsOut = execFileSync("ps", ["-ww", "-p", String(pid), "-o", "args="], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 5000,
      }).trim();
      if (argsOut) argvOrArgs = argsOut;
    }
    if (!argvOrArgs) {
      return { alive: true, owned: false, verified: false, isPostgres: true };
    }
    return {
      alive: true,
      owned: commandLineMatchesDataDir(argvOrArgs, expectedDataDir),
      verified: true,
      isPostgres: true,
    };
  } catch {
    return { alive: isPidAlive(pid), owned: false, verified: false, isPostgres: false };
  }
}

function readPostmasterPid(dataDir) {
  const pidFile = path.join(dataDir, "postmaster.pid");
  let contents;
  try {
    contents = fs.readFileSync(pidFile, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  const lines = contents.split(/\r?\n/);
  const pid = Number.parseInt((lines[0] || "").trim(), 10);
  const recordedDir = (lines[1] || "").trim();
  const startEpochSec = Number.parseInt((lines[2] || "").trim(), 10);
  const port = Number.parseInt((lines[3] || "").trim(), 10);
  return {
    pidFile,
    pid: Number.isInteger(pid) ? pid : null,
    recordedDir: recordedDir || null,
    startEpochSec: Number.isInteger(startEpochSec) ? startEpochSec : null,
    port: Number.isInteger(port) ? port : null,
  };
}

function readRuntimeState(runtimeFile) {
  if (!fs.existsSync(runtimeFile)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(runtimeFile, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export function readAuthFile(authFile) {
  if (!authFile || !fs.existsSync(authFile)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(authFile, "utf8"));
    if (parsed?.user && parsed?.password) return parsed;
    return null;
  } catch {
    return null;
  }
}

export function loadOrCreateAuth(authFile, { clusterInitialized = false } = {}) {
  if (fs.existsSync(authFile)) {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(authFile, "utf8"));
    } catch (err) {
      throw new Error(`Existing PostgreSQL auth file ${authFile} is unreadable or corrupt: ${err?.message || err}`);
    }
    if (!parsed?.user || !parsed?.password) {
      throw new Error(`Existing PostgreSQL auth file ${authFile} is missing required credentials.`);
    }
    restrictOwnerOnlyPermissions(authFile, { strict: true });
    return parsed;
  }
  if (clusterInitialized) {
    throw new Error(
      `PostgreSQL data directory is already initialized, but auth file ${authFile} is missing; refusing to regenerate mismatched credentials.`
    );
  }
  const auth = {
    user: DEFAULT_USER,
    password: randomBytes(24).toString("hex"),
  };
  atomicWrite(authFile, JSON.stringify(auth, null, 2) + "\n", {
    mode: 0o600,
    renameRetries: 10,
    strictPermissions: true,
  });
  return auth;
}

async function allocateFreePort(preferredPort = 0) {
  if (Number.isInteger(preferredPort) && preferredPort > 0) {
    return preferredPort;
  }
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => {
        if (err) reject(err);
        else if (!port) reject(new Error("Failed to allocate loopback port for PostgreSQL."));
        else resolve(port);
      });
    });
  });
}

async function probePostgresConnection({ host = "127.0.0.1", port, user, password, database = "postgres" }) {
  if (!port) return false;
  const client = new Client({
    host,
    port,
    user,
    password,
    database,
    connectionTimeoutMillis: 2500,
    query_timeout: 2500,
  });
  try {
    await client.connect();
    await client.query("SELECT 1");
    return true;
  } catch {
    return false;
  } finally {
    await client.end().catch(() => {});
  }
}

function runCommandToFile(exe, args, logPath, { timeoutMs = 45_000 } = {}) {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    const outFd = fs.openSync(logPath, "w");
    let settled = false;
    const child = spawn(exe, args, {
      stdio: ["ignore", outFd, outFd],
      env: cleanPgEnv(),
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill("SIGKILL");
      } catch {}
      try {
        fs.closeSync(outFd);
      } catch {}
      reject(new Error(`${path.basename(exe)} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        fs.closeSync(outFd);
      } catch {}
      reject(err);
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        fs.closeSync(outFd);
      } catch {}
      if (code === 0) {
        resolve();
      } else {
        let output = "";
        try {
          output = fs.readFileSync(logPath, "utf8").trim().slice(-1500);
        } catch {}
        reject(new Error(`${path.basename(exe)} exited with code ${code}${output ? `: ${output}` : ""}`));
      }
    });
  });
}

function rotateLogIfNeeded(logFile) {
  if (!fs.existsSync(logFile)) return;
  try {
    if (fs.statSync(logFile).size > MAX_LOG_BYTES) {
      const backup = `${logFile}.1`;
      if (fs.existsSync(backup)) fs.unlinkSync(backup);
      fs.renameSync(logFile, backup);
    }
  } catch {}
}

function writeManagedClusterConfig(dataDir) {
  const hbaPath = path.join(dataDir, "pg_hba.conf");
  atomicWrite(hbaPath, "host    all             all             127.0.0.1/32            scram-sha-256\n", {
    mode: 0o600,
    renameRetries: 10,
  });

  const managedConfPath = path.join(dataDir, "memory_agent.conf");
  const managedConf = [
    "# Managed by @lotargo/memory_plugin",
    "listen_addresses = '127.0.0.1'",
    "unix_socket_directories = ''",
    "max_connections = 64",
    "shared_buffers = 64MB",
    "work_mem = 8MB",
    "synchronous_commit = on",
    "wal_level = minimal",
    "max_wal_senders = 0",
    "logging_collector = off",
    "",
  ].join("\n");
  atomicWrite(managedConfPath, managedConf, { mode: 0o600, renameRetries: 10 });

  const mainConfPath = path.join(dataDir, "postgresql.conf");
  const existing = fs.existsSync(mainConfPath) ? fs.readFileSync(mainConfPath, "utf8") : "";
  if (!existing.includes("include_if_exists = 'memory_agent.conf'")) {
    const suffix = existing.endsWith("\n") || existing === "" ? "" : "\n";
    atomicWrite(mainConfPath, `${existing}${suffix}include_if_exists = 'memory_agent.conf'\n`, {
      mode: 0o600,
      renameRetries: 10,
    });
  }
}

async function initializeCluster(paths, binDir, auth) {
  fs.mkdirSync(paths.dataDir, { recursive: true });
  fs.mkdirSync(paths.runtimeDir, { recursive: true });
  const pwFile = path.join(paths.runtimeDir, `.pw-${randomUUID()}.tmp`);
  const initLog = path.join(paths.runtimeDir, "initdb.log");
  try {
    const fd0 = fs.openSync(pwFile, "wx", 0o600);
    try {
      fs.fchmodSync(fd0, 0o600);
    } finally {
      fs.closeSync(fd0);
    }
    restrictOwnerOnlyPermissions(pwFile, { strict: true });
    const fd = fs.openSync(pwFile, "w", 0o600);
    try {
      fs.writeFileSync(fd, auth.password, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    const initdbExe = getPgExecutable("initdb", binDir);
    await runCommandToFile(
      initdbExe,
      [
        "-D",
        paths.dataDir,
        "-U",
        auth.user,
        "--auth=scram-sha-256",
        "--auth-local=scram-sha-256",
        "--auth-host=scram-sha-256",
        "--encoding=UTF8",
        "--locale-provider=builtin",
        "--builtin-locale=C.UTF-8",
        `--pwfile=${pwFile}`,
      ],
      initLog,
      { timeoutMs: 60_000 }
    );
    writeManagedClusterConfig(paths.dataDir);
  } finally {
    if (fs.existsSync(pwFile)) fs.unlinkSync(pwFile);
  }
}

async function ensureDatabaseAndExtensions({ host = "127.0.0.1", port, user, password, database }) {
  const maint = new Client({
    host,
    port,
    user,
    password,
    database: "postgres",
    connectionTimeoutMillis: 5000,
    query_timeout: 10_000,
  });
  maint.on("error", () => {});
  await maint.connect();
  try {
    const exists = await maint.query("SELECT 1 FROM pg_database WHERE datname = $1", [database]);
    if (exists.rowCount === 0) {
      await maint.query(`CREATE DATABASE "${database}" ENCODING 'UTF8'`);
    }
  } finally {
    await maint.end().catch(() => {});
  }

  const target = new Client({
    host,
    port,
    user,
    password,
    database,
    connectionTimeoutMillis: 5000,
    query_timeout: 15_000,
  });
  target.on("error", () => {});
  await target.connect();
  try {
    await target.query("CREATE EXTENSION IF NOT EXISTS vector;");
    await target.query("CREATE EXTENSION IF NOT EXISTS pg_trgm;");
    await target.query("CREATE EXTENSION IF NOT EXISTS ltree;");
  } finally {
    await target.end().catch(() => {});
  }
}

async function reusePublishedRuntime(paths, state, database, binDir) {
  if (!state?.port || !isPidAlive(state.pid)) return null;

  const pidInfo = readPostmasterPid(paths.dataDir);
  if (
    !pidInfo?.startEpochSec ||
    pidInfo.pid !== state.pid ||
    pidInfo.port !== state.port ||
    pidInfo.startEpochSec !== state.startEpochSec ||
    !pathVariants(paths.dataDir).has(normalizeComparePath(pidInfo.recordedDir))
  ) {
    return null;
  }

  const auth = readAuthFile(paths.authFile);
  if (!auth) return null;
  const endpoint = {
    host: "127.0.0.1",
    port: state.port,
    user: auth.user,
    password: auth.password,
    database,
  };
  if (!(await probePostgresConnection(endpoint))) return null;

  return {
    managed: true,
    reused: true,
    host: endpoint.host,
    port: state.port,
    pid: state.pid,
    user: auth.user,
    database,
    dataDir: paths.dataDir,
    binDir: state.binDir || binDir,
    connectionString: buildConnectionString(endpoint),
  };
}

export async function readPublishedPgConnectionString(config) {
  const external = resolveExternalPostgresUrl(config);
  if (external) return external.connectionString;
  if (!config.postgresManageLocal) return null;

  const paths = runtimePaths();
  const state = readRuntimeState(paths.runtimeFile);
  const runtime = await reusePublishedRuntime(paths, state, DEFAULT_DATABASE, null);
  return runtime?.connectionString ?? null;
}

export async function ensurePgRunning(options = {}) {
  const config = getConfig();
  const external = options.ignoreExternal ? null : resolveExternalPostgresUrl(config);
  if (external) {
    return {
      managed: false,
      source: external.source,
      connectionString: external.connectionString,
      database: external.database,
    };
  }

  if (!options.ignoreManageFlag && config.postgresManageLocal === false) {
    throw new Error(
      "Local PostgreSQL management is disabled (postgresManageLocal=false) and no external MEMORY_POSTGRES_URL / postgresUrl is configured."
    );
  }

  const memoryDir = options.memoryDir || MEMORY_DIR;
  const database = validateDatabaseName(options.database || DEFAULT_DATABASE);
  const paths = runtimePaths(memoryDir);
  const binDir = resolvePgBinaryDir(options.binDir || null, memoryDir);
  const preferredPort = Number(options.port ?? config.postgresPort ?? 0) || 0;

  const fastState = readRuntimeState(paths.runtimeFile);
  const ready = await reusePublishedRuntime(paths, fastState, database, binDir);
  if (ready) return ready;

  return withSnapshotLock(paths.runtimeDir, async () => {
    // A previous holder may have completed startup while this caller waited.
    const published = readRuntimeState(paths.runtimeFile);
    if (published?.database === database) {
      const reused = await reusePublishedRuntime(paths, published, database, binDir);
      if (reused) return reused;
    }

    let status = getPgBinaryStatus(binDir);
    if (
      !status.ready &&
      options.autoProvision !== false &&
      process.env.MEMORY_PG_NO_AUTO_PROVISION !== "1" &&
      !options.binDir &&
      !process.env.MEMORY_PG_BIN_DIR
    ) {
      await ensurePgBinaries({ destDir: binDir, memoryDir });
      status = getPgBinaryStatus(binDir);
    }
    if (!status.ready) {
      throw new Error(
        `PostgreSQL runtime binaries are missing at ${binDir} (missing: ${status.missing.join(", ")}). ` +
          `Run ensurePgBinaries() or scripts/build-pg-runtime-local.mjs first.`
      );
    }

    const pgVersionFile = path.join(paths.dataDir, "PG_VERSION");
    const clusterInitialized = fs.existsSync(pgVersionFile);
    const auth = loadOrCreateAuth(paths.authFile, { clusterInitialized });
    if (!clusterInitialized) {
      await initializeCluster(paths, binDir, auth);
    } else {
      writeManagedClusterConfig(paths.dataDir);
    }

    // Re-check runtime or postmaster.pid after acquiring the lock.
    const existingPidInfo = readPostmasterPid(paths.dataDir);
    const existingState = readRuntimeState(paths.runtimeFile);
    const candidatePort = existingPidInfo?.port || existingState?.port || null;

    if (existingPidInfo) {
      const expectedStartSec = existingPidInfo.startEpochSec || existingState?.startEpochSec || null;
      const proc = existingPidInfo.pid
        ? inspectOwnedPostmaster(existingPidInfo.pid, paths.dataDir, expectedStartSec)
        : { alive: false, owned: false, verified: true };
      if (proc.alive && !proc.verified) {
        throw new Error(
          `Existing process PID ${existingPidInfo.pid} in ${existingPidInfo.pidFile} could not be verified; refusing to start or clean up.`
        );
      }
      if (proc.owned && candidatePort) {
        let healthy = await probePostgresConnection({
          port: candidatePort,
          user: auth.user,
          password: auth.password,
          database: "postgres",
        });
        if (!healthy) {
          await new Promise((r) => setTimeout(r, 400));
          healthy = await probePostgresConnection({
            port: candidatePort,
            user: auth.user,
            password: auth.password,
            database: "postgres",
          });
        }
        if (healthy) {
          await ensureDatabaseAndExtensions({ port: candidatePort, user: auth.user, password: auth.password, database });
          const adopted = {
            pid: existingPidInfo.pid,
            startEpochSec: existingPidInfo.startEpochSec || existingState?.startEpochSec || null,
            port: candidatePort,
            host: "127.0.0.1",
            database,
            user: auth.user,
            dataDir: paths.dataDir,
            binDir,
            startedAt: existingState?.startedAt || new Date().toISOString(),
          };
          atomicWrite(paths.runtimeFile, JSON.stringify(adopted, null, 2) + "\n", { mode: 0o600, renameRetries: 10 });
          return {
            managed: true,
            reused: true,
            ...adopted,
            connectionString: buildConnectionString({
              host: "127.0.0.1",
              port: candidatePort,
              user: auth.user,
              password: auth.password,
              database,
            }),
          };
        }
        throw new Error(
          `Existing PostgreSQL process (PID ${existingPidInfo.pid}) holds ${paths.dataDir} but did not accept connections on port ${candidatePort}.`
        );
      }

      if (proc.alive && proc.verified && !proc.owned) {
        if (proc.isPostgres) {
          throw new Error(
            `Live postgres process PID ${existingPidInfo.pid} did not match ownership for ${paths.dataDir}; refusing to delete postmaster.pid.`
          );
        }
        const portLive =
          candidatePort &&
          (await probePostgresConnection({
            port: candidatePort,
            user: auth.user,
            password: auth.password,
            database: "postgres",
          }));
        if (portLive) {
          throw new Error(
            `PostgreSQL port ${candidatePort} is still accepting cluster credentials; refusing to delete postmaster.pid.`
          );
        }
      }

      // Stale postmaster.pid from a dead/crashed or non-postgres recycled process -> clean up safely.
      fs.unlinkSync(existingPidInfo.pidFile);
      if (fs.existsSync(paths.runtimeFile)) fs.unlinkSync(paths.runtimeFile);
    }

    const pgCtlExe = getPgExecutable("pg_ctl", binDir);
    const maxStartAttempts = preferredPort > 0 ? 1 : 3;
    let allocatedPort = 0;
    for (let attempt = 1; attempt <= maxStartAttempts; attempt++) {
      allocatedPort = await allocateFreePort(preferredPort);
      rotateLogIfNeeded(paths.logFile);
      const logOffset = fs.existsSync(paths.logFile) ? fs.statSync(paths.logFile).size : 0;
      try {
        await runCommandToFile(
          pgCtlExe,
          ["-D", paths.dataDir, "-o", `-p ${allocatedPort} -h 127.0.0.1`, "-l", paths.logFile, "-w", "start"],
          paths.ctlLogFile,
          { timeoutMs: 45_000 }
        );
        break;
      } catch (err) {
        let pgDelta = "";
        try {
          if (fs.existsSync(paths.logFile)) {
            const size = fs.statSync(paths.logFile).size;
            if (size > logOffset) {
              const rfd = fs.openSync(paths.logFile, "r");
              try {
                const readLen = Math.min(4096, size - logOffset);
                const buf = Buffer.allocUnsafe(readLen);
                const bytesRead = fs.readSync(rfd, buf, 0, readLen, Math.max(logOffset, size - readLen));
                pgDelta = buf.subarray(0, bytesRead).toString("utf8");
              } finally {
                fs.closeSync(rfd);
              }
            }
          }
        } catch {}
        let ctlTail = "";
        try {
          if (fs.existsSync(paths.ctlLogFile)) ctlTail = fs.readFileSync(paths.ctlLogFile, "utf8").slice(-2000);
        } catch {}
        const bindConflict = /could not bind|address already in use|is already in use|could not create any TCP\/IP sockets/i.test(
          `${err.message}\n${pgDelta}\n${ctlTail}`
        );
        if (attempt >= maxStartAttempts || !bindConflict) {
          throw err;
        }
      }
    }

    const pidInfo = readPostmasterPid(paths.dataDir);
    const activePort = pidInfo?.port || allocatedPort;
    const pid = pidInfo?.pid || null;

    await ensureDatabaseAndExtensions({
      port: activePort,
      user: auth.user,
      password: auth.password,
      database,
    });

    const state = {
      pid,
      startEpochSec: pidInfo?.startEpochSec || null,
      port: activePort,
      host: "127.0.0.1",
      database,
      user: auth.user,
      dataDir: paths.dataDir,
      binDir,
      startedAt: new Date().toISOString(),
    };
    atomicWrite(paths.runtimeFile, JSON.stringify(state, null, 2) + "\n", { mode: 0o600, renameRetries: 10 });

    return {
      managed: true,
      reused: false,
      ...state,
      connectionString: buildConnectionString({
        host: "127.0.0.1",
        port: activePort,
        user: auth.user,
        password: auth.password,
        database,
      }),
    };
  });
}

export async function stopPgRuntime(options = {}) {
  const memoryDir = options.memoryDir || MEMORY_DIR;
  const paths = runtimePaths(memoryDir);
  const binDir = resolvePgBinaryDir(options.binDir || null, memoryDir);

  return withSnapshotLock(paths.runtimeDir, async () => {
    const pidInfo = readPostmasterPid(paths.dataDir);
    const state = readRuntimeState(paths.runtimeFile);
    if (!pidInfo && !state) {
      return { stopped: false, reason: "not-running" };
    }

    const targetPid = pidInfo?.pid || state?.pid || null;
    if (!targetPid) {
      if (pidInfo && fs.existsSync(pidInfo.pidFile)) fs.unlinkSync(pidInfo.pidFile);
      if (fs.existsSync(paths.runtimeFile)) fs.unlinkSync(paths.runtimeFile);
      return { stopped: true, staleCleaned: true };
    }

    const proc = inspectOwnedPostmaster(targetPid, paths.dataDir, pidInfo?.startEpochSec || state?.startEpochSec || null);
    if (proc.alive && !proc.verified) {
      throw new Error(
        `Cannot verify ownership of live PID ${targetPid} for ${paths.dataDir}; refusing to signal or delete state.`
      );
    }
    if (proc.alive && proc.verified && !proc.owned) {
      if (proc.isPostgres) {
        throw new Error(
          `Live postgres process PID ${targetPid} did not match ownership for ${paths.dataDir}; refusing to delete PID/state or confirm shutdown.`
        );
      }
      const auth = readAuthFile(paths.authFile);
      const candidatePort = pidInfo?.port || state?.port;
      if (
        auth &&
        candidatePort &&
        (await probePostgresConnection({
          port: candidatePort,
          user: auth.user,
          password: auth.password,
          database: "postgres",
        }))
      ) {
        throw new Error(
          `Local PostgreSQL port ${candidatePort} is still accepting cluster credentials; refusing to delete PID/state or confirm shutdown.`
        );
      }
    }
    if (!proc.alive || (proc.verified && !proc.owned)) {
      if (pidInfo && fs.existsSync(pidInfo.pidFile)) fs.unlinkSync(pidInfo.pidFile);
      if (fs.existsSync(paths.runtimeFile)) fs.unlinkSync(paths.runtimeFile);
      return { stopped: true, staleCleaned: true };
    }

    const pgCtlExe = getPgExecutable("pg_ctl", state?.binDir || binDir);
    if (!fs.existsSync(path.join(paths.dataDir, "PG_VERSION"))) {
      throw new Error(`Owned PostgreSQL process PID ${targetPid} is alive, but PG_VERSION is missing at ${paths.dataDir}.`);
    }
    if (!fs.existsSync(pgCtlExe)) {
      throw new Error(`Cannot stop running PostgreSQL process PID ${targetPid}: pg_ctl executable not found at ${pgCtlExe}.`);
    }

    await runCommandToFile(pgCtlExe, ["-D", paths.dataDir, "-m", "fast", "-w", "stop"], paths.ctlLogFile, {
      timeoutMs: 30_000,
    });

    const waitDeadline = Date.now() + 10_000;
    while (isPidAlive(targetPid) && Date.now() < waitDeadline) {
      await new Promise((r) => setTimeout(r, 100));
    }
    if (isPidAlive(targetPid)) {
      throw new Error(`PostgreSQL process PID ${targetPid} for ${paths.dataDir} did not exit cleanly after pg_ctl stop.`);
    }

    if (fs.existsSync(paths.runtimeFile)) {
      fs.unlinkSync(paths.runtimeFile);
    }
    return {
      stopped: true,
      pid: targetPid,
    };
  });
}

export async function getPgRuntimeStatus(options = {}) {
  const config = getConfig();
  const external = resolveExternalPostgresUrl(config);
  const memoryDir = options.memoryDir || MEMORY_DIR;
  const paths = runtimePaths(memoryDir);
  const binDir = resolvePgBinaryDir(options.binDir || null, memoryDir);
  const binaries = getPgBinaryStatus(binDir);
  const pidInfo = readPostmasterPid(paths.dataDir);
  const state = readRuntimeState(paths.runtimeFile);
  const pid = pidInfo?.pid || state?.pid || null;
  const proc = pid
    ? inspectOwnedPostmaster(pid, paths.dataDir, pidInfo?.startEpochSec || state?.startEpochSec || null)
    : { owned: false };
  const running = Boolean(proc.owned);

  let healthy = false;
  if (running && (pidInfo?.port || state?.port) && fs.existsSync(paths.authFile)) {
    const auth = readAuthFile(paths.authFile);
    if (auth) {
      healthy = await probePostgresConnection({
        port: pidInfo?.port || state?.port,
        user: auth.user,
        password: auth.password,
        database: options.database || DEFAULT_DATABASE,
      });
    }
  }

  return {
    mode: external ? "external" : "managed-local",
    externalConfigured: Boolean(external),
    externalSource: external?.source || null,
    externalDatabase: external?.database || null,
    binariesReady: binaries.ready,
    binariesMissing: binaries.missing,
    binDir,
    dataDir: paths.dataDir,
    initialized: fs.existsSync(path.join(paths.dataDir, "PG_VERSION")),
    running,
    healthy,
    pid: running ? pid : null,
    port: running ? pidInfo?.port || state?.port || null : null,
    host: running ? "127.0.0.1" : null,
  };
}

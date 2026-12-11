import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import { execFile, execFileSync, spawn } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";

const execFileAsync = promisify(execFile);
const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "memory-pg-runtime-test-"));
const sandboxMemory = path.join(sandbox, "memory");
const workerEnv = {
  ...process.env,
  TMPDIR: sandbox,
  TMP: sandbox,
  TEMP: sandbox,
  MEMORY_DIR: sandboxMemory,
  OPENCODE_CONFIG_DIR: path.join(sandbox, "opencode"),
  MEMORY_WEB_STARTUP_DIR: path.join(sandbox, "startup"),
  MEMORY_DISABLE_PERSONA_SYNC: "1",
  MEMORY_DISABLE_BACKGROUND_SYNC: "1",
  MEMORY_DISABLE_WEB_AUTOSTART: "1",
};
delete workerEnv.MEMORY_POSTGRES_URL;

function resolveHostDefaultPgBinDir() {
  if (process.env.MEMORY_PG_BIN_DIR) return process.env.MEMORY_PG_BIN_DIR;
  const legacyDir = path.join(os.homedir(), ".config", "opencode", "memory", "runtime", "postgres");
  if (fs.existsSync(legacyDir)) return legacyDir;
  if (process.platform === "win32") {
    const appData = process.env.LOCALAPPDATA || process.env.APPDATA || path.join(os.homedir(), "AppData", "Local");
    return path.join(appData, "opencode", "memory", "runtime", "postgres");
  }
  const configHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(configHome, "opencode", "memory", "runtime", "postgres");
}

const defaultBinDir = resolveHostDefaultPgBinDir();
workerEnv.MEMORY_PG_BIN_DIR = defaultBinDir;

process.env.MEMORY_DIR = sandboxMemory;
process.env.MEMORY_PG_BIN_DIR = defaultBinDir;
process.env.MEMORY_DISABLE_PERSONA_SYNC = "1";
process.env.MEMORY_DISABLE_BACKGROUND_SYNC = "1";
process.env.MEMORY_DISABLE_WEB_AUTOSTART = "1";
delete process.env.MEMORY_POSTGRES_URL;

const pg = (await import("pg")).default;
const {
  getPgBinaryStatus,
  assertSafeArchiveEntry,
} = await import("../../mcp-server/db/pg_binary_manager.js");
const {
  ensurePgRunning,
  stopPgRuntime,
  getPgRuntimeStatus,
  resolveExternalPostgresUrl,
} = await import("../../mcp-server/db/pg_runtime.js");

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== "ESRCH";
  }
}

try {
  // 0. Archive path traversal guards and installed PG binary verification.
  assert.throws(() => assertSafeArchiveEntry("../evil.dll"), /Path traversal/);
  assert.throws(() => assertSafeArchiveEntry("/etc/passwd"), /Absolute path/);
  assert.throws(() => assertSafeArchiveEntry("C:\\Windows\\evil.dll"), /Absolute path/);
  assert.equal(assertSafeArchiveEntry("bin/postgres.exe"), "bin/postgres.exe");

  const binStatus = getPgBinaryStatus(defaultBinDir);
  assert.equal(
    binStatus.ready,
    true,
    `Expected portable PostgreSQL + pgvector binaries at ${defaultBinDir}; missing: ${binStatus.missing.join(", ")}`
  );

  // 1. External URL override takes precedence over local supervisor.
  process.env.MEMORY_POSTGRES_URL = "postgresql://extuser:extpass@127.0.0.1:59999/extdb";
  const ext = resolveExternalPostgresUrl();
  assert.equal(ext.source, "env");
  assert.equal(ext.database, "extdb");
  const extRuntime = await ensurePgRunning({ memoryDir: sandboxMemory });
  assert.equal(extRuntime.managed, false);
  assert.equal(extRuntime.source, "env");
  assert.equal(extRuntime.database, "extdb");
  delete process.env.MEMORY_POSTGRES_URL;

  // 2. Race 3 independent child Node processes on cold uninitialized memoryDir.
  const runtimeModuleUrl = pathToFileURL(path.join(ROOT, "mcp-server", "db", "pg_runtime.js")).href;
  const childScript = `
    import { ensurePgRunning } from ${JSON.stringify(runtimeModuleUrl)};
    const info = await ensurePgRunning();
    process.stdout.write(JSON.stringify({ managed: info.managed, port: info.port, pid: info.pid, database: info.database }));
  `;
  const children = await Promise.all(
    [0, 1, 2].map(() =>
      execFileAsync(process.execPath, ["--input-type=module", "-e", childScript], {
        cwd: ROOT,
        env: workerEnv,
        timeout: 60_000,
        windowsHide: true,
      })
    )
  );
  const results = children.map((res) => JSON.parse(res.stdout.trim()));
  for (const res of results) {
    assert.equal(res.managed, true);
    assert.equal(res.database, "memory_agent");
    assert.ok(Number.isInteger(res.port) && res.port > 0);
    assert.ok(Number.isInteger(res.pid) && res.pid > 0);
  }
  assert.equal(new Set(results.map((r) => r.port)).size, 1, "all racing clients must converge on same port");
  assert.equal(new Set(results.map((r) => r.pid)).size, 1, "all racing clients must converge on same PID");

  const active = await ensurePgRunning({ memoryDir: sandboxMemory, binDir: defaultBinDir });
  assert.equal(active.port, results[0].port);
  assert.equal(active.pid, results[0].pid);

  // 3. Verify pgvector (HNSW + <=>), pg_trgm, ltree, and Russian FTS.
  const client = new pg.Client({ connectionString: active.connectionString });
  await client.connect();
  try {
    await client.query("CREATE TEMP TABLE vec_probe (id INT PRIMARY KEY, body TEXT, emb vector(3));");
    await client.query("CREATE INDEX vec_probe_hnsw ON vec_probe USING hnsw (emb vector_cosine_ops);");
    await client.query(
      "INSERT INTO vec_probe (id, body, emb) VALUES (1, 'alpha', '[1,0,0]'), (2, 'beta', '[0,1,0]');"
    );
    const vecRes = await client.query(
      "SELECT id, 1 - (emb <=> '[0.9,0.1,0]'::vector) AS sim FROM vec_probe ORDER BY emb <=> '[0.9,0.1,0]'::vector LIMIT 1;"
    );
    assert.equal(vecRes.rows[0].id, 1);
    assert.ok(Number(vecRes.rows[0].sim) > 0.9);

    const trgmRes = await client.query("SELECT similarity('memory_agent', 'memry_agent') AS s;");
    assert.ok(Number(trgmRes.rows[0].s) > 0.4);

    const ltreeRes = await client.query("SELECT 'root.docs.arch'::ltree <@ 'root.docs'::ltree AS ok;");
    assert.equal(ltreeRes.rows[0].ok, true);

    const ftsRes = await client.query(
      "SELECT to_tsvector('russian', 'поиск по базе документов и моделей') @@ plainto_tsquery('russian', 'поиска документам') AS matched;"
    );
    assert.equal(ftsRes.rows[0].matched, true);
  } finally {
    await client.end();
  }

  // 4. Clean stop + verify postgres process exited.
  const stopped = await stopPgRuntime({ memoryDir: sandboxMemory, binDir: defaultBinDir });
  assert.equal(stopped.stopped, true);
  assert.equal(isAlive(active.pid), false, "postgres process must exit after stopPgRuntime");

  // 5. Stale postmaster.pid recovery after crash.
  const stalePidFile = path.join(sandboxMemory, "pgdata", "postmaster.pid");
  fs.writeFileSync(
    stalePidFile,
    `999999\n${path.join(sandboxMemory, "pgdata")}\n1700000000\n54321\n127.0.0.1\n`,
    "utf8"
  );
  const recovered = await ensurePgRunning({ memoryDir: sandboxMemory, binDir: defaultBinDir });
  assert.equal(recovered.managed, true);
  assert.ok(recovered.pid > 0 && recovered.pid !== 999999);

  const statusAfter = await getPgRuntimeStatus({ memoryDir: sandboxMemory, binDir: defaultBinDir });
  assert.equal(statusAfter.running, true);
  assert.equal(statusAfter.healthy, true);
  assert.equal(statusAfter.binariesReady, true);
  assert.equal("password" in statusAfter, false, "getPgRuntimeStatus must never expose password");

  const finalStop = await stopPgRuntime({ memoryDir: sandboxMemory, binDir: defaultBinDir });
  assert.equal(finalStop.stopped, true);
  assert.equal(isAlive(recovered.pid), false);

  // 6. Recycled unrelated PID in postmaster.pid must never be signaled by stopPgRuntime.
  const decoy = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  try {
    fs.writeFileSync(
      stalePidFile,
      `${decoy.pid}\n${path.join(sandboxMemory, "pgdata")}\n1700000000\n54321\n127.0.0.1\n`,
      "utf8"
    );
    const cleaned = await stopPgRuntime({ memoryDir: sandboxMemory, binDir: defaultBinDir });
    assert.equal(cleaned.stopped, true);
    assert.equal(cleaned.staleCleaned, true);
    assert.equal(isAlive(decoy.pid), true, "stopPgRuntime must NEVER kill an unrelated recycled PID");
    assert.equal(fs.existsSync(stalePidFile), false);
  } finally {
    try { decoy.kill("SIGKILL"); } catch {}
  }

  // 7. Manifest safety & ingestion path guard against internal credential files.
  const { ensurePgBinaries, getPlatformKey, verifyFileSha256 } = await import("../../mcp-server/db/pg_binary_manager.js");
  const { assertIngestPathAllowed } = await import("../../mcp-server/security/path_guard.js");
  await assert.rejects(verifyFileSha256(path.join(sandboxMemory, "runtime", "pg-auth.json"), "   "), /Invalid expected SHA-256/);
  assert.throws(
    () => assertIngestPathAllowed(path.join(sandboxMemory, "runtime", "pg-auth.json")),
    /Ingestion blocked.*protected internal/i
  );
  assert.throws(
    () => assertIngestPathAllowed(path.join(sandboxMemory, "config.json")),
    /Ingestion blocked.*protected internal/i
  );

  const pKey = getPlatformKey();
  const fakeManifest = {
    schemaVersion: 1,
    pgMajor: 17,
    pgVersion: "17.12",
    pgvectorVersion: "0.8.7",
    platforms: {
      [pKey]: {
        file: "../../escape.zip",
        url: "http://127.0.0.1:9/bad.zip",
        sha256: "   ",
      },
    },
  };
  let servedManifest = fakeManifest;
  const { createHash } = await import("node:crypto");
  const JSZip = (await import("jszip")).default;
  let servedArchiveBuf = Buffer.alloc(0);
  const srv = http.createServer((req, res) => {
    if (req.url === "/runtime.zip") {
      res.writeHead(200, { "Content-Type": "application/zip", "Content-Length": servedArchiveBuf.length });
      res.end(servedArchiveBuf);
      return;
    }
    if (req.url === "/runtime.tar.gz") {
      res.writeHead(200, { "Content-Type": "application/gzip", "Content-Length": servedArchiveBuf.length });
      res.end(servedArchiveBuf);
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(servedManifest));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const emptyBinTarget = path.join(sandbox, "empty-pg-bin");
  try {
    const port = srv.address().port;
    await assert.rejects(
      ensurePgBinaries({
        destDir: emptyBinTarget,
        memoryDir: sandboxMemory,
        manifestUrl: `http://127.0.0.1:${port}/manifest.json`,
      }),
      /Invalid or incomplete PostgreSQL/
    );
    assert.equal(fs.existsSync(path.join(os.tmpdir(), "escape.zip")), false, "untrusted manifest entry.file must not escape staging");

    servedManifest = { ...fakeManifest, schemaVersion: 99 };
    await assert.rejects(
      ensurePgBinaries({ destDir: emptyBinTarget, memoryDir: sandboxMemory, manifestUrl: `http://127.0.0.1:${port}/manifest.json` }),
      /Unsupported PostgreSQL download manifest schema/i
    );

    // H9: Incompatible pgVersion / pgvectorVersion manifest rejected cleanly even with valid SHA-256
    servedManifest = { ...fakeManifest, pgVersion: "17.99", platforms: { [pKey]: { url: `http://127.0.0.1:${port}/runtime.zip`, sha256: "a".repeat(64) } } };
    await assert.rejects(
      ensurePgBinaries({ destDir: emptyBinTarget, memoryDir: sandboxMemory, manifestUrl: `http://127.0.0.1:${port}/manifest.json` }),
      /Incompatible PostgreSQL manifest version/i
    );
    servedManifest = { ...fakeManifest, pgvectorVersion: "9.9.9", platforms: { [pKey]: { url: `http://127.0.0.1:${port}/runtime.zip`, sha256: "a".repeat(64) } } };
    await assert.rejects(
      ensurePgBinaries({ destDir: emptyBinTarget, memoryDir: sandboxMemory, manifestUrl: `http://127.0.0.1:${port}/manifest.json` }),
      /Incompatible pgvector manifest version/i
    );

    // H9: Staged partial binary dir without valid runtime-manifest.json must report ready === false
    const badLocalBin = path.join(sandbox, "bad-manifest-bin");
    fs.mkdirSync(path.join(badLocalBin, "bin"), { recursive: true });
    fs.mkdirSync(path.join(badLocalBin, "lib"), { recursive: true });
    fs.mkdirSync(path.join(badLocalBin, "share", "extension"), { recursive: true });
    for (const exe of ["initdb", "pg_ctl", "postgres", "pg_isready"]) {
      fs.writeFileSync(path.join(badLocalBin, "bin", process.platform === "win32" ? `${exe}.exe` : exe), "");
    }
    fs.writeFileSync(path.join(badLocalBin, "lib", process.platform === "win32" ? "vector.dll" : process.platform === "darwin" ? "vector.dylib" : "vector.so"), "");
    for (const ext of ["vector", "pg_trgm", "ltree"]) {
      fs.writeFileSync(path.join(badLocalBin, "share", "extension", `${ext}.control`), "");
    }
    assert.equal(getPgBinaryStatus(badLocalBin).ready, false, "Missing runtime-manifest.json must not report ready");
    fs.writeFileSync(path.join(badLocalBin, "runtime-manifest.json"), JSON.stringify({ platform: pKey, pgMajor: 17, pgVersion: "16.0", pgvectorVersion: "0.8.7" }));
    const incompatibleStatus = getPgBinaryStatus(badLocalBin);
    assert.equal(incompatibleStatus.ready, false);
    assert.equal(incompatibleStatus.manifestValid, false);

    // H9: Manifest missing binary digests must be rejected, and binary tampering invalidates ready status
    const { validateRuntimeManifest } = await import("../../mcp-server/db/pg_binary_manager.js");
    assert.equal(
      validateRuntimeManifest({ schemaVersion: 1, platform: pKey, pgMajor: 17, pgVersion: "17.12", pgvectorVersion: "0.8.7" }, pKey),
      false,
      "validateRuntimeManifest must reject manifests missing postgresExeSha256/vectorExtensionSha256"
    );
    const tamperedBinDir = path.join(sandbox, "tampered-bin");
    fs.cpSync(defaultBinDir, tamperedBinDir, { recursive: true });
    assert.equal(getPgBinaryStatus(tamperedBinDir).ready, true);
    const tamperedVec = path.join(
      tamperedBinDir,
      "lib",
      process.platform === "win32" ? "vector.dll" : process.platform === "darwin" ? "vector.dylib" : "vector.so"
    );
    fs.appendFileSync(tamperedVec, Buffer.from([0xff]));
    const tamperedStatus = getPgBinaryStatus(tamperedBinDir);
    assert.equal(tamperedStatus.ready, false, "Tampered vector binary must fail checksum verification");
    assert.ok(tamperedStatus.missing.some((m) => m.includes("checksum mismatch")));

    // H4: strict data-dir argument matching & live foreign postgres rejection
    const { commandLineMatchesDataDir, inspectOwnedPostmaster, readAuthFile, loadOrCreateAuth } = await import(
      "../../mcp-server/db/pg_runtime.js"
    );
    const sampleDataDir = path.join(sandboxMemory, "pgdata");
    assert.equal(commandLineMatchesDataDir(`postgres.exe -D "${sampleDataDir}-other"`, sampleDataDir), false, "sibling prefix dir must NOT match");
    assert.equal(commandLineMatchesDataDir(`postgres.exe -D "/other/pgdata" --extra "${sampleDataDir}"`, sampleDataDir), false, "non-data-dir flag must NOT match");
    assert.equal(commandLineMatchesDataDir(`postgres.exe -D "${sampleDataDir}" -p 5555`, sampleDataDir), true);
    assert.equal(
      commandLineMatchesDataDir(["/opt/pg/bin/postgres", "-D", "/tmp/dir with spaces/pgdata"], "/tmp/dir with spaces/pgdata"),
      true
    );
    if (process.platform !== "win32") {
      assert.equal(
        commandLineMatchesDataDir("/opt/pg/bin/postgres -D /tmp/dir with spaces/pgdata -p 5555", "/tmp/dir with spaces/pgdata"),
        true
      );
    }

    const startedForStartCheck = await ensurePgRunning({ memoryDir: sandboxMemory, binDir: defaultBinDir });
    try {
      const startMismatch = inspectOwnedPostmaster(startedForStartCheck.pid, sampleDataDir, 1000);
      assert.equal(startMismatch.alive, true);
      assert.equal(startMismatch.owned, false, "startEpochSec mismatch must reject PID reuse ownership");
      assert.equal(startMismatch.verified, true);
      assert.equal(startMismatch.isPostgres, true);

      // Mismatched live postgres PID must refuse cleanup and throw in stopPgRuntime
      const foreignMem = path.join(sandbox, "foreign-pg-mem");
      const foreignPgdata = path.join(foreignMem, "pgdata");
      fs.mkdirSync(foreignPgdata, { recursive: true });
      fs.writeFileSync(path.join(foreignPgdata, "postmaster.pid"), `${startedForStartCheck.pid}\n${foreignPgdata}\n${startedForStartCheck.startEpochSec || 1700000000}\n54321\n`, "utf8");
      await assert.rejects(
        stopPgRuntime({ memoryDir: foreignMem, binDir: defaultBinDir }),
        /Live postgres process PID.*refusing/i
      );
      assert.equal(fs.existsSync(path.join(foreignPgdata, "postmaster.pid")), true, "stopPgRuntime must keep postmaster.pid when live postgres mismatches");
    } finally {
      await stopPgRuntime({ memoryDir: sandboxMemory, binDir: defaultBinDir });
    }

    // H6: Owner-only permissions on pg-auth.json and config.json (Windows DACL / POSIX 0600) + read-only status + no silent overwrite
    const { saveConfig, getConfig } = await import("../../mcp-server/config/config_manager.js");
    saveConfig({ ...getConfig(), mode: "only-local" });
    const { restrictOwnerOnlyPermissions } = await import("../../mcp-server/storage/snapshot_lock.js");
    const extraAclFile = path.join(sandbox, "extra-explicit-acl.json");
    fs.writeFileSync(extraAclFile, '{"ok":true}', "utf8");
    if (process.platform === "win32") {
      await execFileAsync("icacls", [extraAclFile, "/grant", "*S-1-1-0:(R)"], { windowsHide: true });
      restrictOwnerOnlyPermissions(extraAclFile, { strict: true });
    } else {
      fs.chmodSync(extraAclFile, 0o644);
      restrictOwnerOnlyPermissions(extraAclFile, { strict: true });
    }
    for (const secretFile of [path.join(sandboxMemory, "runtime", "pg-auth.json"), path.join(sandboxMemory, "config.json"), extraAclFile]) {
      assert.ok(fs.existsSync(secretFile));
      if (process.platform === "win32") {
        const psAclOut = (
          await execFileAsync(
            "powershell.exe",
            [
              "-NoProfile",
              "-NonInteractive",
              "-Command",
              "$a = Get-Acl -LiteralPath $env:CHK_ACL; $me = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value; [pscustomobject]@{ prot = $a.AreAccessRulesProtected; count = $a.Access.Count; soleSid = ($a.Access | Select-Object -First 1).IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value; me = $me } | ConvertTo-Json -Compress",
            ],
            { env: { ...process.env, CHK_ACL: secretFile }, windowsHide: true }
          )
        ).stdout.trim();
        const aclInfo = JSON.parse(psAclOut);
        assert.equal(aclInfo.prot, true, `${secretFile} must disable ACL inheritance`);
        assert.equal(aclInfo.count, 1, `${secretFile} must contain ONLY owner ACE (no Everyone/explicit extras): ${psAclOut}`);
        assert.equal(aclInfo.soleSid, aclInfo.me, `${secretFile} sole ACE must be current user SID`);
      } else {
        assert.equal(fs.statSync(secretFile).mode & 0o777, 0o600);
      }
    }

    const noAuthMem = path.join(sandbox, "no-auth-status");
    fs.mkdirSync(path.join(noAuthMem, "runtime"), { recursive: true });
    await getPgRuntimeStatus({ memoryDir: noAuthMem, binDir: defaultBinDir });
    assert.equal(fs.existsSync(path.join(noAuthMem, "runtime", "pg-auth.json")), false, "getPgRuntimeStatus must never create pg-auth.json");
    const corruptAuth = path.join(noAuthMem, "runtime", "pg-auth.json");
    fs.writeFileSync(corruptAuth, "{corrupt", "utf8");
    assert.throws(() => loadOrCreateAuth(corruptAuth), /unreadable or corrupt/i);
    assert.equal(fs.readFileSync(corruptAuth, "utf8"), "{corrupt", "loadOrCreateAuth must never overwrite corrupt pg-auth.json");
    const missingAuthInit = path.join(noAuthMem, "runtime", "pg-auth-missing.json");
    assert.equal(readAuthFile(missingAuthInit), null);
    assert.throws(() => loadOrCreateAuth(missingAuthInit, { clusterInitialized: true }), /refusing to regenerate mismatched credentials/i);

    // H7 / N7: Clean first-use provisioning (.zip on Windows, .tar.gz with +x modes on POSIX)
    let archiveUrl;
    if (process.platform === "win32") {
      const zip = new JSZip();
      const walkZip = (dir, rel = "") => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          const relPath = rel ? `${rel}/${entry.name}` : entry.name;
          if (entry.isDirectory()) walkZip(full, relPath);
          else if (entry.isFile()) zip.file(relPath, fs.readFileSync(full));
        }
      };
      walkZip(defaultBinDir);
      servedArchiveBuf = await zip.generateAsync({ type: "nodebuffer", compression: "STORE" });
      archiveUrl = `http://127.0.0.1:${port}/runtime.zip`;
    } else {
      const tgzPath = path.join(sandbox, "runtime-fixture.tar.gz");
      execFileSync("tar", ["-czhf", tgzPath, "-C", defaultBinDir, "."], { windowsHide: true });
      servedArchiveBuf = fs.readFileSync(tgzPath);
      archiveUrl = `http://127.0.0.1:${port}/runtime.tar.gz`;
    }
    const zipSha = createHash("sha256").update(servedArchiveBuf).digest("hex");
    servedManifest = {
      schemaVersion: 1,
      pgMajor: 17,
      pgVersion: "17.12",
      pgvectorVersion: "0.8.7",
      platforms: { [pKey]: { url: archiveUrl, sha256: zipSha } },
    };
    const autoMemDir = path.join(sandbox, "auto-prov-mem");
    fs.mkdirSync(autoMemDir, { recursive: true });
    const prevManifestEnv = process.env.MEMORY_PG_MANIFEST_URL;
    const prevBinEnv = process.env.MEMORY_PG_BIN_DIR;
    const prevNoAuto = process.env.MEMORY_PG_NO_AUTO_PROVISION;
    process.env.MEMORY_PG_MANIFEST_URL = `http://127.0.0.1:${port}/manifest.json`;
    delete process.env.MEMORY_PG_BIN_DIR;
    delete process.env.MEMORY_PG_NO_AUTO_PROVISION;
    try {
      const autoStarted = await ensurePgRunning({ memoryDir: autoMemDir, ignoreExternal: true });
      assert.equal(autoStarted.managed, true);
      assert.ok(fs.existsSync(path.join(autoMemDir, "runtime", "postgres", "runtime-manifest.json")));
      const autoStop = await stopPgRuntime({ memoryDir: autoMemDir });
      assert.equal(autoStop.stopped, true);
    } finally {
      if (prevManifestEnv === undefined) delete process.env.MEMORY_PG_MANIFEST_URL;
      else process.env.MEMORY_PG_MANIFEST_URL = prevManifestEnv;
      if (prevBinEnv === undefined) delete process.env.MEMORY_PG_BIN_DIR;
      else process.env.MEMORY_PG_BIN_DIR = prevBinEnv;
      if (prevNoAuto === undefined) delete process.env.MEMORY_PG_NO_AUTO_PROVISION;
      else process.env.MEMORY_PG_NO_AUTO_PROVISION = prevNoAuto;
    }
  } finally {
    await new Promise((r) => srv.close(r));
  }

  console.log(
    "PASS pg_runtime: external URL override, 3-way cold start race, pgvector HNSW, pg_trgm, ltree, Russian FTS, stale postmaster.pid & unrelated-PID guard, binary manifest & secret guard, clean stop."
  );
} finally {
  try {
    await stopPgRuntime({ memoryDir: sandboxMemory, binDir: defaultBinDir });
  } catch {}
  fs.rmSync(sandbox, { recursive: true, force: true });
}

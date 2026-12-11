import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);

const WORKER_COUNT = 5;
const ROUNDS_PER_WORKER = 8;
const LOCK_KEY = "memory_agent:stress_sigkill";
const VICTIM_STATE_KEY = "stress:uncommitted_victim";

function resolveHostDefaultPgBinDir() {
  if (process.env.MEMORY_PG_BIN_DIR) return path.resolve(process.env.MEMORY_PG_BIN_DIR);
  const legacyDir = path.join(os.homedir(), ".config", "opencode", "memory", "runtime", "postgres");
  if (fs.existsSync(legacyDir)) return legacyDir;
  if (process.platform === "win32") {
    const appData = process.env.LOCALAPPDATA || process.env.APPDATA || path.join(os.homedir(), "AppData", "Local");
    return path.join(appData, "opencode", "memory", "runtime", "postgres");
  }
  const configHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(configHome, "opencode", "memory", "runtime", "postgres");
}

function getArgValue(flag) {
  const idx = process.argv.indexOf(flag);
  if (idx === -1 || idx + 1 >= process.argv.length) return null;
  return process.argv[idx + 1];
}

async function runWorker(workerId) {
  const { getDatabase, closeDatabase } = await import("../../mcp-server/db/database.js");
  const { upsertIdentity } = await import("../../mcp-server/identity.js");
  const { readNotebook, mutateNotebook } = await import("../../mcp-server/services/notebook_service.js");
  const { ingestDocument } = await import("../../mcp-server/ingest/pipeline.js");
  const { hybridQuery } = await import("../../mcp-server/retrieval/retriever.js");
  const { linkFactToDocument } = await import("../../mcp-server/graph/knowledge_linker.js");

  const db = await getDatabase();
  const scopeKey = `git:example.test/stress/worker-${workerId}`;
  await upsertIdentity(db, {
    key: scopeKey,
    name: `stress-worker-${workerId}`,
    primaryRemote: `example.test/stress/worker-${workerId}`,
  });

  let notebook = await readNotebook({ key: scopeKey });

  for (let round = 0; round < ROUNDS_PER_WORKER; round++) {
    const token = `stress_w${workerId}_r${round}_tok`;
    const title = `Stress W${workerId} R${round}`;
    const body = `Concurrent worker ${workerId} round ${round} token ${token}`;

    const mutated = await mutateNotebook({
      key: scopeKey,
      expectedVersion: notebook.version,
      action: "create",
      fields: { title, body, kind: "fact" },
    });
    assert.equal(mutated.status, "saved");
    notebook = mutated.notebook;

    const content = [
      `# ${title}`,
      "",
      `## Section W${workerId} R${round}`,
      "",
      `Documentation payload for ${token} validating concurrent PostgreSQL ingestion and search.`,
    ].join("\n");

    const ing = await ingestDocument({
      content,
      type: "text",
      path: `stress/worker-${workerId}/round-${round}.md`,
      title,
      projectScope: scopeKey,
      generateEmbeddings: false,
    });
    assert.ok(ing.docId, `worker ${workerId} round ${round} must return docId`);

    const hits = await hybridQuery({
      query: token,
      limit: 5,
      customDb: db,
      generateEmbeddings: false,
      scopeKeys: [scopeKey],
    });
    assert.ok(
      hits.some((hit) => hit.doc_id === ing.docId),
      `worker ${workerId} round ${round} hybridQuery must find ${ing.docId}`
    );

    const link = await linkFactToDocument({
      factKey: scopeKey,
      factText: body,
      docId: ing.docId,
      startLine: 1,
      endLine: 5,
    });
    assert.ok(link?.linkId, `worker ${workerId} round ${round} link must be created`);
  }

  await closeDatabase();
  process.stdout.write(`WORKER_${workerId}_DONE\n`);
}

async function runCrashVictim() {
  const { getDatabase } = await import("../../mcp-server/db/database.js");
  const db = await getDatabase();
  await db.withTransaction(async (tx) => {
    await tx.advisoryLock(LOCK_KEY);
    await tx.run(
      `INSERT INTO sync_state (key, value, updated_at)
       VALUES ($1, $2, $3)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
      [VICTIM_STATE_KEY, "should_rollback", Date.now()]
    );
    process.stdout.write("VICTIM_LOCK_HELD\n");
    await new Promise(() => {});
  });
}

async function runLockRacer(lockDir, racerId) {
  const { withSnapshotLock } = await import("../../mcp-server/storage/snapshot_lock.js");
  const activeFile = path.join(lockDir, "active.txt");
  const timelineFile = path.join(lockDir, "timeline.jsonl");
  await withSnapshotLock(lockDir, async () => {
    const startMs = Date.now();
    if (fs.existsSync(activeFile)) {
      throw new Error(`Mutual exclusion violated for racer ${racerId}: ${fs.readFileSync(activeFile, "utf8")}`);
    }
    fs.writeFileSync(activeFile, `racer-${racerId}`, "utf8");
    fs.appendFileSync(timelineFile, JSON.stringify({ racerId, event: "enter", at: startMs }) + "\n", "utf8");
    await new Promise((r) => setTimeout(r, 150));
    fs.appendFileSync(timelineFile, JSON.stringify({ racerId, event: "exit", at: Date.now() }) + "\n", "utf8");
    fs.unlinkSync(activeFile);
  });
}

function spawnChild(args, env) {
  return spawn(process.execPath, [__filename, ...args], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function collectChildOutput(child) {
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (chunk) => { stdout += chunk.toString(); });
  child.stderr?.on("data", (chunk) => { stderr += chunk.toString(); });
  const done = new Promise((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
  return { getStdout: () => stdout, getStderr: () => stderr, done };
}

async function waitForSubstring(getText, substring, timeoutMs, label) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (getText().includes(substring)) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for "${substring}" from ${label}`);
}

async function runCoordinator() {
  const sandboxRoot = fs.mkdtempSync(path.join(os.tmpdir(), "memory-pg-stress-"));
  const sandboxMemory = path.join(sandboxRoot, "memory");
  const binDir = resolveHostDefaultPgBinDir();

  // Exercise cold concurrent startup against a real managed Postgres cluster (never host PG/test URL).
  const childEnv = {
    ...process.env,
    MEMORY_DIR: sandboxMemory,
    HOME: sandboxRoot,
    USERPROFILE: sandboxRoot,
    OPENCODE_CONFIG_DIR: path.join(sandboxRoot, "opencode"),
    CODEX_HOME: path.join(sandboxRoot, "codex"),
    CLAUDE_CONFIG_DIR: path.join(sandboxRoot, "claude"),
    XDG_CONFIG_HOME: path.join(sandboxRoot, "config"),
    MEMORY_PG_BIN_DIR: binDir,
    MEMORY_DISABLE_PERSONA_SYNC: "1",
    MEMORY_DISABLE_BACKGROUND_SYNC: "1",
    MEMORY_DISABLE_WEB_AUTOSTART: "1",
  };
  delete childEnv.MEMORY_PG_TEST_URL;
  delete childEnv.MEMORY_POSTGRES_URL;

  process.env.MEMORY_DIR = sandboxMemory;
  process.env.HOME = sandboxRoot;
  process.env.USERPROFILE = sandboxRoot;
  process.env.OPENCODE_CONFIG_DIR = path.join(sandboxRoot, "opencode");
  process.env.MEMORY_PG_BIN_DIR = binDir;
  process.env.MEMORY_DISABLE_PERSONA_SYNC = "1";
  process.env.MEMORY_DISABLE_BACKGROUND_SYNC = "1";
  process.env.MEMORY_DISABLE_WEB_AUTOSTART = "1";
  delete process.env.MEMORY_PG_TEST_URL;
  delete process.env.MEMORY_POSTGRES_URL;

  const { getDatabase, closeDatabase } = await import("../../mcp-server/db/database.js");
  const { stopPgRuntime } = await import("../../mcp-server/db/pg_runtime.js");
  const { readMemory } = await import("../../mcp-server/memory.js");
  const { diagnosticsRequest } = await import("../../mcp-server/services/diagnostics_service.js");

  console.log("--- Starting pg_multiprocess_stress (5 workers x 8 rounds + SIGKILL advisory lock recovery) ---");

  let victimKilled = false;
  let victim = null;
  let primaryErr = null;
  try {
    // Launch all 5 workers and the crash-victim cold at the same time (Postgres is NOT pre-started).
    const workers = [];
    for (let i = 0; i < WORKER_COUNT; i++) {
      const child = spawnChild(["--worker", String(i)], childEnv);
      workers.push({ id: i, child, io: collectChildOutput(child) });
    }

    victim = spawnChild(["--crash-victim"], childEnv);
    const victimIo = collectChildOutput(victim);

    await waitForSubstring(victimIo.getStdout, "VICTIM_LOCK_HELD", 60_000, `crash-victim (stderr: ${victimIo.getStderr()})`);
    victimKilled = victim.kill("SIGKILL");
    assert.ok(victimKilled, "Coordinator must send SIGKILL to crash-victim");

    const victimResult = await victimIo.done;
    assert.notEqual(victimResult.code, 0, "SIGKILLed crash-victim must not exit cleanly");

    const workerResults = await Promise.all(workers.map(async (w) => ({ id: w.id, ...(await w.io.done) })));
    for (const res of workerResults) {
      assert.equal(res.code, 0, `Worker ${res.id} failed (code=${res.code}, signal=${res.signal}):\n${res.stderr}\n${res.stdout}`);
      assert.ok(res.stdout.includes(`WORKER_${res.id}_DONE`), `Worker ${res.id} missing completion marker`);
    }

    const db = await getDatabase();

    // 1. Advisory lock from SIGKILLed client must be released cleanly (bounded wait).
    const lockAcquired = await db.withTransaction(async (tx) => {
      await tx.get("SELECT set_config('lock_timeout', '5000ms', true)");
      await tx.advisoryLock(LOCK_KEY);
      return true;
    });
    assert.equal(lockAcquired, true, "advisory lock held by SIGKILLed client must be immediately acquirable");

    // 2. Uncommitted row from SIGKILLed client must be rolled back.
    const victimRow = await db.get("SELECT * FROM sync_state WHERE key = $1", [VICTIM_STATE_KEY]);
    assert.equal(victimRow, undefined, "uncommitted transaction from SIGKILLed process must roll back");

    // 3. Verify all committed counts across workers.
    const docCount = (await db.get("SELECT COUNT(*)::int AS n FROM documents")).n;
    const linkCount = (await db.get("SELECT COUNT(*)::int AS n FROM knowledge_links")).n;
    const identityCount = (await db.get("SELECT COUNT(*)::int AS n FROM project_identities")).n;
    assert.equal(docCount, WORKER_COUNT * ROUNDS_PER_WORKER, `expected ${WORKER_COUNT * ROUNDS_PER_WORKER} docs, got ${docCount}`);
    assert.equal(linkCount, WORKER_COUNT * ROUNDS_PER_WORKER, `expected ${WORKER_COUNT * ROUNDS_PER_WORKER} links, got ${linkCount}`);
    assert.ok(identityCount >= WORKER_COUNT, `expected >= ${WORKER_COUNT} identities, got ${identityCount}`);

    for (let i = 0; i < WORKER_COUNT; i++) {
      const entries = await readMemory(`git:example.test/stress/worker-${i}`);
      assert.equal(entries.length, ROUNDS_PER_WORKER, `worker-${i} notebook entries intact`);
    }

    // 4. Two concurrent waiters reclaiming the same dead .snapshot.lock must serialize strictly,
    // including recovering from a stale/corrupt .reclaim guard and recycled live PID.
    const { withSnapshotLock } = await import("../../mcp-server/storage/snapshot_lock.js");
    const lockRaceDir = path.join(sandboxRoot, "stale-lock-race");
    fs.mkdirSync(lockRaceDir, { recursive: true });
    fs.writeFileSync(
      path.join(lockRaceDir, ".snapshot.lock"),
      JSON.stringify({ pid: 99999999, token: "dead-owner-token" }),
      "utf8"
    );
    const deadReclaimPath = path.join(lockRaceDir, ".snapshot.lock.reclaim");
    fs.writeFileSync(deadReclaimPath, "", "utf8");
    const past = new Date(Date.now() - 10_000);
    fs.utimesSync(deadReclaimPath, past, past);
    const racerA = spawnChild(["--lock-racer", lockRaceDir, "A"], childEnv);
    const racerB = spawnChild(["--lock-racer", lockRaceDir, "B"], childEnv);
    const racerAOut = collectChildOutput(racerA);
    const racerBOut = collectChildOutput(racerB);
    const [resA, resB] = await Promise.all([racerAOut.done, racerBOut.done]);
    assert.equal(resA.code, 0, `Lock racer A failed:\n${resA.stderr}`);
    assert.equal(resB.code, 0, `Lock racer B failed:\n${resB.stderr}`);
    const events = fs
      .readFileSync(path.join(lockRaceDir, "timeline.jsonl"), "utf8")
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line));
    assert.equal(events.length, 4);
    assert.equal(events[0].event, "enter");
    assert.equal(events[1].event, "exit");
    assert.equal(events[0].racerId, events[1].racerId);
    assert.equal(events[2].event, "enter");
    assert.equal(events[3].event, "exit");
    assert.equal(events[2].racerId, events[3].racerId);
    assert.notEqual(events[0].racerId, events[2].racerId);

    const recycledDir = path.join(sandboxRoot, "recycled-lock");
    fs.mkdirSync(recycledDir, { recursive: true });
    fs.writeFileSync(
      path.join(recycledDir, ".snapshot.lock"),
      JSON.stringify({ pid: process.pid, token: "old-recycled", at: 1_000_000_000_000, procStartMs: 1_000_000_000_000 }),
      "utf8"
    );
    const recycledOk = await withSnapshotLock(recycledDir, async () => true, { recoverJournal: false });
    assert.equal(recycledOk, true, "withSnapshotLock must reclaim lock held by recycled PID whose start time is newer");

    // H5: Contended 4-way expired .reclaim guard recovery must never break mutual exclusion or unlink a live replacement guard
    const multiReclaimDir = path.join(sandboxRoot, "multi-reclaim-race");
    fs.mkdirSync(multiReclaimDir, { recursive: true });
    fs.writeFileSync(
      path.join(multiReclaimDir, ".snapshot.lock"),
      JSON.stringify({ pid: 99999998, token: "dead-owner-4way" }),
      "utf8"
    );
    const expiredGuard = path.join(multiReclaimDir, ".snapshot.lock.reclaim");
    fs.writeFileSync(
      expiredGuard,
      JSON.stringify({ pid: 99999997, token: "dead-reclaim-4way", at: 1_000_000_000_000 }),
      "utf8"
    );
    const pastReclaim = new Date(Date.now() - 10_000);
    fs.utimesSync(expiredGuard, pastReclaim, pastReclaim);
    const racers = ["R1", "R2", "R3", "R4"].map((id) => collectChildOutput(spawnChild(["--lock-racer", multiReclaimDir, id], childEnv)));
    const racerResults = await Promise.all(racers.map((r) => r.done));
    for (let i = 0; i < racerResults.length; i++) {
      assert.equal(racerResults[i].code, 0, `4-way lock racer ${i} failed:\n${racerResults[i].stderr}`);
    }
    const events4 = fs
      .readFileSync(path.join(multiReclaimDir, "timeline.jsonl"), "utf8")
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line));
    assert.equal(events4.length, 8);
    for (let i = 0; i < 8; i += 2) {
      assert.equal(events4[i].event, "enter");
      assert.equal(events4[i + 1].event, "exit");
      assert.equal(events4[i].racerId, events4[i + 1].racerId);
    }

    // 5. Verify diagnostics graph-check completes with explicit passed checks.
    const diag = await diagnosticsRequest({ action: "run", operation: "graph-check" });
    assert.equal(diag.operation, "graph-check");
    assert.equal(diag.status, "passed", `Expected diagnostics passed, got: ${JSON.stringify(diag)}`);
    assert.ok(Array.isArray(diag.checks) && diag.checks.length >= 5, "diagnostics must include checks array");
    assert.ok(diag.checks.every((c) => c.status === "passed"), `Expected all checks passed: ${JSON.stringify(diag.checks)}`);
    const requiredCheckNames = [
      "isolated-store",
      "notebook-write-readback",
      "scoped-link-graph-projection",
      "saved-source-lines",
      "lexical-retrieval-without-models",
    ];
    const seenNames = new Set(diag.checks.map((c) => c.name));
    for (const reqName of requiredCheckNames) {
      assert.ok(seenNames.has(reqName), `Missing required diagnostics check: ${reqName}`);
    }
    assert.equal(diag.workingMemoryTouched, false);

    console.log(
      `PASS pg_multiprocess_stress: ${docCount} docs, ${linkCount} links, ${identityCount} identities, cold concurrent startup + SIGKILL advisoryLock recovery verified.`
    );
  } catch (err) {
    primaryErr = err;
    throw err;
  } finally {
    if (victim && victim.exitCode === null && !victimKilled) {
      try { victim.kill("SIGKILL"); } catch {}
    }
    await closeDatabase().catch(() => {});
    try {
      await stopPgRuntime({ memoryDir: sandboxMemory, binDir });
    } catch (stopErr) {
      console.error("stopPgRuntime failed during pg_multiprocess_stress cleanup:", stopErr);
      if (!primaryErr) throw stopErr;
    }
    fs.rmSync(sandboxRoot, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 });
  }
}

const workerArg = getArgValue("--worker");
if (workerArg !== null) {
  const id = Number(workerArg);
  runWorker(id).catch((err) => {
    console.error(`Worker ${workerArg} failed:`, err);
    process.exit(1);
  });
} else if (process.argv.includes("--lock-racer")) {
  const lockDir = getArgValue("--lock-racer");
  const racerId = process.argv[process.argv.indexOf("--lock-racer") + 2] || "X";
  runLockRacer(lockDir, racerId).catch((err) => {
    console.error(`Lock racer ${racerId} failed:`, err);
    process.exit(1);
  });
} else if (process.argv.includes("--crash-victim")) {
  runCrashVictim().catch((err) => {
    console.error("Crash victim failed:", err);
    process.exit(1);
  });
} else {
  runCoordinator().catch((err) => {
    console.error("Stress coordinator failed:", err);
    process.exit(1);
  });
}

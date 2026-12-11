import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";

const ownedLocks = new AsyncLocalStorage();
const isWinTransient = (err) => process.platform === "win32" && ["EPERM", "EACCES", "EBUSY"].includes(err?.code);
const pauseJitter = () => new Promise(resolve => setTimeout(resolve, 25 + Math.floor(Math.random() * 25)));

let cachedCurrentProcStartMs;

export function restrictOwnerOnlyPermissions(filePath, { strict = false } = {}) {
  if (!filePath || !fs.existsSync(filePath)) return { ok: true, error: null };
  try {
    if (process.platform === "win32") {
      const psScript = [
        "$p = $env:MEMORY_ACL_FILE;",
        "$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User;",
        "$acl = [System.Security.AccessControl.FileSecurity]::new();",
        "$acl.SetAccessRuleProtection($true, $false);",
        "$acl.SetAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($sid, [System.Security.AccessControl.FileSystemRights]::FullControl, [System.Security.AccessControl.AccessControlType]::Allow));",
        "[System.IO.FileInfo]::new($p).SetAccessControl($acl);",
      ].join(" ");
      execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", psScript], {
        stdio: "ignore",
        windowsHide: true,
        timeout: 15_000,
        env: { ...process.env, MEMORY_ACL_FILE: filePath },
      });
    } else {
      fs.chmodSync(filePath, 0o600);
    }
    return { ok: true, error: null };
  } catch (err) {
    if (strict && process.env.MEMORY_ALLOW_INHERITED_ACL !== "1") {
      throw new Error(`Failed to enforce owner-only permissions on ${filePath}: ${err?.message || err}`);
    }
    return { ok: false, error: err };
  }
}

export function getProcessStartMs(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    if (process.platform === "win32") {
      const script =
        "try { $p = [System.Diagnostics.Process]::GetProcessById([int]$env:MEMORY_LOCK_PID); " +
        "if ($p -and $p.StartTime) { [DateTimeOffset]::new($p.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds() } } catch {}";
      const out = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 10_000,
        env: { ...process.env, MEMORY_LOCK_PID: String(pid) },
      }).trim();
      const ms = Number(out);
      return Number.isFinite(ms) && ms > 0 ? ms : null;
    }
    const out = execFileSync("ps", ["-p", String(pid), "-o", "lstart="], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 3000,
    }).trim();
    const ms = out ? Date.parse(out) : NaN;
    return Number.isFinite(ms) && ms > 0 ? ms : null;
  } catch {
    return null;
  }
}

function getCurrentProcStartMs() {
  if (cachedCurrentProcStartMs === undefined) {
    cachedCurrentProcStartMs = getProcessStartMs(process.pid);
  }
  return cachedCurrentProcStartMs;
}

function isPidDead(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return err?.code === "ESRCH";
  }
}

const ownerStartProbeCache = new Map();

function isOwnerProcessAlive(owner) {
  if (!owner || !Number.isInteger(owner.pid) || owner.pid <= 0) return false;
  if (isPidDead(owner.pid)) return false;
  if (
    Number.isFinite(owner.procStartMs) &&
    (!Number.isFinite(owner.at) || Date.now() - owner.at > 5000)
  ) {
    const probeKey = `${owner.pid}:${owner.token || ""}`;
    const now = Date.now();
    const cached = ownerStartProbeCache.get(probeKey);
    if (cached && now - cached.at < 2000) {
      return cached.alive;
    }
    const actualStartMs = getProcessStartMs(owner.pid);
    const alive = !(actualStartMs !== null && actualStartMs > owner.procStartMs + 5000);
    if (ownerStartProbeCache.size > 128) ownerStartProbeCache.clear();
    ownerStartProbeCache.set(probeKey, { at: now, alive });
    return alive;
  }
  return true;
}

function createExclusiveFileWithPayload(filePath, payloadStr) {
  const stagePath = `${filePath}.${randomUUID()}.stage`;
  const sfd = fs.openSync(stagePath, "wx", 0o600);
  try {
    fs.writeFileSync(sfd, payloadStr, "utf8");
    fs.fsyncSync(sfd);
  } finally {
    fs.closeSync(sfd);
  }
  try {
    fs.linkSync(stagePath, filePath);
    return { created: true };
  } catch (err) {
    if (err?.code === "EXDEV" || err?.code === "ENOTSUP") {
      try {
        const xfd = fs.openSync(filePath, "wx", 0o600);
        try {
          fs.writeFileSync(xfd, payloadStr, "utf8");
          fs.fsyncSync(xfd);
        } finally {
          fs.closeSync(xfd);
        }
        return { created: true };
      } catch (fbErr) {
        return { created: false, error: fbErr };
      }
    }
    return { created: false, error: err };
  } finally {
    try { fs.unlinkSync(stagePath); } catch {}
  }
}

function parseGuardFile(targetPath) {
  const stat = fs.statSync(targetPath);
  const age = Date.now() - stat.mtimeMs;
  const raw = fs.readFileSync(targetPath, "utf8");
  let meta = null;
  let corrupt = false;
  try {
    meta = raw.trim() ? JSON.parse(raw) : null;
    if (!meta || typeof meta !== "object") corrupt = true;
  } catch {
    corrupt = true;
  }
  return { age, meta, corrupt };
}

function trySweepDeadFile(targetPath, expectedToken, wasCorrupt, ageThresholdMs = 5000) {
  const deadPath = `${targetPath}.dead.${randomUUID()}`;
  try {
    fs.renameSync(targetPath, deadPath);
  } catch {
    return;
  }
  try {
    const moved = parseGuardFile(deadPath);
    const matchesExpected = wasCorrupt
      ? moved.corrupt && moved.age > ageThresholdMs
      : moved.meta && moved.meta.token === expectedToken && !isOwnerProcessAlive(moved.meta) && moved.age > ageThresholdMs;
    if (matchesExpected) {
      fs.unlinkSync(deadPath);
      return;
    }
  } catch {}
  try {
    fs.linkSync(deadPath, targetPath);
  } catch {}
  try {
    fs.unlinkSync(deadPath);
  } catch {}
}

function tryEvictStaleReclaimGuard(reclaimFile) {
  let initial;
  try {
    initial = parseGuardFile(reclaimFile);
  } catch {
    return;
  }
  const initialStale = initial.age > 5000 && (initial.corrupt || !isOwnerProcessAlive(initial.meta));
  if (!initialStale) return;

  const cleanFile = `${reclaimFile}.clean`;
  const cleanToken = randomUUID();
  const cleanPayload = JSON.stringify({
    pid: process.pid,
    token: cleanToken,
    at: Date.now(),
    procStartMs: getCurrentProcStartMs(),
  });
  const cleanRes = createExclusiveFileWithPayload(cleanFile, cleanPayload);
  if (!cleanRes.created) {
    if (cleanRes.error?.code === "EEXIST") {
      try {
        const cleanInfo = parseGuardFile(cleanFile);
        if (cleanInfo.age > 15000 && (cleanInfo.corrupt || !isOwnerProcessAlive(cleanInfo.meta))) {
          trySweepDeadFile(cleanFile, cleanInfo.meta?.token ?? null, cleanInfo.corrupt, 15000);
        }
      } catch {}
    }
    return;
  }
  try {
    const recheck = parseGuardFile(reclaimFile);
    const matchesExpected = initial.corrupt
      ? recheck.corrupt && recheck.age > 5000
      : recheck.meta && recheck.meta.token === initial.meta?.token && !isOwnerProcessAlive(recheck.meta) && recheck.age > 5000;
    if (!matchesExpected) return;
    trySweepDeadFile(reclaimFile, initial.meta?.token ?? null, initial.corrupt, 5000);
  } catch {
  } finally {
    try {
      const ownClean = JSON.parse(fs.readFileSync(cleanFile, "utf8"));
      if (ownClean?.token === cleanToken) {
        fs.unlinkSync(cleanFile);
      }
    } catch {}
  }
}

function tryReclaimStaleLock(file, expectedOwner) {
  const reclaimFile = `${file}.reclaim`;
  const reclaimToken = randomUUID();
  const guardPayload = JSON.stringify({
    pid: process.pid,
    token: reclaimToken,
    at: Date.now(),
    procStartMs: getCurrentProcStartMs(),
  });
  const res = createExclusiveFileWithPayload(reclaimFile, guardPayload);
  if (!res.created) {
    if (res.error?.code === "EEXIST") {
      tryEvictStaleReclaimGuard(reclaimFile);
    }
    return false;
  }
  try {
    let guard;
    try {
      guard = JSON.parse(fs.readFileSync(reclaimFile, "utf8"));
    } catch {
      return false;
    }
    if (guard?.token !== reclaimToken) return false;

    let current;
    try {
      current = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (readErr) {
      if (readErr?.code === "ENOENT") return true;
      return false;
    }
    if (current?.token !== expectedOwner?.token || current?.pid !== expectedOwner?.pid) {
      return false;
    }
    if (isOwnerProcessAlive(current)) return false;

    const sweptFile = `${file}.swept.${randomUUID()}`;
    try {
      fs.renameSync(file, sweptFile);
    } catch (renErr) {
      if (renErr?.code === "ENOENT") return true;
      if (isWinTransient(renErr)) return false;
      throw renErr;
    }
    let sweptMeta = null;
    try {
      sweptMeta = JSON.parse(fs.readFileSync(sweptFile, "utf8"));
    } catch {}
    if (
      sweptMeta &&
      sweptMeta.token === expectedOwner?.token &&
      sweptMeta.pid === expectedOwner?.pid &&
      !isOwnerProcessAlive(sweptMeta)
    ) {
      try {
        fs.unlinkSync(sweptFile);
      } catch (uErr) {
        if (uErr?.code !== "ENOENT") throw uErr;
      }
      return true;
    }
    try {
      fs.linkSync(sweptFile, file);
    } catch {}
    try {
      fs.unlinkSync(sweptFile);
    } catch {}
    return false;
  } finally {
    try {
      const currentGuard = JSON.parse(fs.readFileSync(reclaimFile, "utf8"));
      if (currentGuard?.token === reclaimToken) {
        fs.unlinkSync(reclaimFile);
      }
    } catch {}
  }
}

// Shared by Notebook writes and full snapshots. OS process liveness, rather
// than elapsed time, prevents a slow upload from losing its lock.
export async function withSnapshotLock(directory, work, { recoverJournal = true } = {}) {
  const lockKey = path.resolve(directory);
  if (ownedLocks.getStore()?.get(lockKey)?.active) {
    if (recoverJournal !== false && fs.existsSync(path.join(directory, '.knowledge-journal.json'))) {
      const { recoverKnowledge } = await import('./knowledge_recovery.js'); await recoverKnowledge(directory);
    }
    return work();
  }
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, ".snapshot.lock");
  const token = randomUUID();
  const started = Date.now();
  let winTransientAttempts = 0;
  const lockPayload = JSON.stringify({
    pid: process.pid,
    token,
    at: Date.now(),
    procStartMs: getCurrentProcStartMs(),
  });
  for (;;) {
    const acquired = createExclusiveFileWithPayload(file, lockPayload);
    if (acquired.created) break;
    const error = acquired.error;
    if (isWinTransient(error)) {
      winTransientAttempts++;
      if (Date.now() - started > 30_000 || winTransientAttempts > 80) throw error;
      await pauseJitter();
      continue;
    }
    if (error.code !== "EEXIST") throw error;
    winTransientAttempts = 0;
    try {
      const owner = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!isOwnerProcessAlive(owner)) {
        tryReclaimStaleLock(file, owner);
      }
    } catch (readError) {
      // A just-created or delete-pending lock file may temporarily fail reads. Never steal a live lock.
      if (readError.code !== "ENOENT" && !isWinTransient(readError)) {
        let modified;
        try { modified = fs.statSync(file).mtimeMs; }
        catch (statError) { if (statError.code === 'ENOENT' || isWinTransient(statError)) continue; throw statError; }
        if (Date.now() - modified > 60_000) throw new Error("Invalid snapshot lock; inspect it before retrying");
      }
    }
    if (Date.now() - started > 30_000) throw new Error("Memory snapshot operation is busy; retry later");
    await pauseJitter();
  }
  const ownership = { active: true };
  const inherited = new Map(ownedLocks.getStore() || []);
  inherited.set(lockKey, ownership);
  let workFailed = false;
  try {
    return await ownedLocks.run(inherited, async () => {
      if (recoverJournal !== false && fs.existsSync(path.join(directory, '.knowledge-journal.json'))) {
        const { recoverKnowledge } = await import('./knowledge_recovery.js');
        await recoverKnowledge(directory);
      }
      return work();
    });
  } catch (err) {
    workFailed = true;
    throw err;
  } finally {
    ownership.active = false;
    let releaseErr = null;
    for (let attempt = 0; attempt < 40; attempt++) {
      try {
        if (JSON.parse(fs.readFileSync(file, "utf8")).token === token) fs.unlinkSync(file);
        releaseErr = null;
        break;
      } catch (err) {
        if (err?.code === "ENOENT") {
          releaseErr = null;
          break;
        }
        if (!isWinTransient(err)) {
          if (!workFailed) throw err;
          releaseErr = null;
          break;
        }
        releaseErr = err;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
    }
    if (releaseErr && !workFailed) throw releaseErr;
  }
}

export function atomicWrite(file, data, { renameRetries = 0, mode, strictPermissions = false } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  const ownerOnly = mode !== undefined && (mode & 0o077) === 0;
  try {
    if (ownerOnly) {
      const initFd = fs.openSync(temp, 'wx', mode);
      try {
        fs.fchmodSync(initFd, mode);
      } finally {
        fs.closeSync(initFd);
      }
      restrictOwnerOnlyPermissions(temp, { strict: strictPermissions });
      const writeFd = fs.openSync(temp, 'w', mode);
      try {
        fs.writeFileSync(writeFd, data);
        fs.fsyncSync(writeFd);
      } finally {
        fs.closeSync(writeFd);
      }
    } else {
      const fd = fs.openSync(temp, 'wx', mode);
      try {
        if (mode !== undefined) fs.fchmodSync(fd, mode);
        fs.writeFileSync(fd, data); fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
    }
    for (let attempt=0;;attempt++) {
      try {fs.renameSync(temp, file);break;}
      catch(error) {
        if(process.platform!=='win32' || !['EPERM','EACCES','EBUSY'].includes(error.code) || attempt>=renameRetries)throw error;
        // A short native read/antivirus handle can deny Windows replacement.
        // Keep the same durable staged file; never remove the destination.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10);
      }
    }
    if (ownerOnly && process.platform !== "win32") {
      restrictOwnerOnlyPermissions(file, { strict: strictPermissions });
    }
  }
  finally { if (fs.existsSync(temp)) fs.unlinkSync(temp); }
}

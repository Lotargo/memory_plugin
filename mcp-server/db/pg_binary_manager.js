import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import JSZip from "jszip";
import { MEMORY_DIR } from "../memory.js";
import { withSnapshotLock } from "../storage/snapshot_lock.js";
import { getDefaultManifestUrl, PG_MAJOR, PG_VERSION, PGVECTOR_VERSION, PG_RUNTIME_PLATFORMS, PG_RUNTIME_SCHEMA_VERSION } from "./pg_versions.js";

const REQUIRED_EXECUTABLES = ["initdb", "pg_ctl", "postgres", "pg_isready"];
const SHA256_HEX = /^[a-f0-9]{64}$/;

function sha256FileSync(filePath) {
  return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

export function getPlatformKey(platform = process.platform, arch = process.arch) {
  return `${platform}-${arch}`;
}

export function resolvePgBinaryDir(customDir = null, memoryDir = MEMORY_DIR) {
  if (customDir) return path.resolve(customDir);
  if (process.env.MEMORY_PG_BIN_DIR) return path.resolve(process.env.MEMORY_PG_BIN_DIR);
  return path.join(memoryDir, "runtime", "postgres");
}

export function getPgExecutable(name, binDir = resolvePgBinaryDir()) {
  const file = process.platform === "win32" ? `${name}.exe` : name;
  return path.join(binDir, "bin", file);
}

export function resolveVectorLibraryPath(binDir = resolvePgBinaryDir(), platform = process.platform) {
  const libDir = path.join(binDir, "lib");
  const candidates =
    platform === "win32"
      ? ["vector.dll"]
      : platform === "darwin"
        ? ["vector.dylib", "vector.so"]
        : ["vector.so"];
  for (const name of candidates) {
    const full = path.join(libDir, name);
    if (fs.existsSync(full)) return full;
  }
  return path.join(libDir, candidates[0]);
}

export function validateRuntimeManifest(manifest, expectedPlatform = getPlatformKey()) {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    return false;
  }
  const pgSha = String(manifest.postgresExeSha256 || "").trim().toLowerCase();
  const vecSha = String(manifest.vectorExtensionSha256 || "").trim().toLowerCase();
  return (
    manifest.schemaVersion === PG_RUNTIME_SCHEMA_VERSION &&
    manifest.platform === expectedPlatform &&
    Number(manifest.pgMajor) === PG_MAJOR &&
    String(manifest.pgVersion || "") === PG_VERSION &&
    String(manifest.pgvectorVersion || "") === PGVECTOR_VERSION &&
    SHA256_HEX.test(pgSha) &&
    SHA256_HEX.test(vecSha)
  );
}

export function getPgBinaryStatus(binDir = resolvePgBinaryDir(), platform = process.platform) {
  const missing = [];
  const executables = {};
  for (const name of REQUIRED_EXECUTABLES) {
    const file = process.platform === "win32" && platform === "win32" ? `${name}.exe` : name;
    const full = path.join(binDir, "bin", file);
    const exists = fs.existsSync(full) && fs.statSync(full).isFile();
    executables[name] = { path: full, exists };
    if (!exists) missing.push(`bin/${file}`);
  }

  const vectorLib = resolveVectorLibraryPath(binDir, platform);
  const hasVectorLib = fs.existsSync(vectorLib) && fs.statSync(vectorLib).isFile();
  if (!hasVectorLib) missing.push(path.relative(binDir, vectorLib).replace(/\\/g, "/"));

  const requiredExtensions = ["vector", "pg_trgm", "ltree"];
  const extensions = {};
  for (const ext of requiredExtensions) {
    const ctrl = path.join(binDir, "share", "extension", `${ext}.control`);
    const exists = fs.existsSync(ctrl) && fs.statSync(ctrl).isFile();
    extensions[ext] = { controlPath: ctrl, exists };
    if (!exists) missing.push(`share/extension/${ext}.control`);
  }

  const platformKey = getPlatformKey(platform, process.arch);
  let manifest = null;
  let manifestValid = false;
  const manifestFile = path.join(binDir, "runtime-manifest.json");
  if (!fs.existsSync(manifestFile)) {
    missing.push("runtime-manifest.json");
  } else {
    try {
      manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
      manifestValid = validateRuntimeManifest(manifest, platformKey);
      if (!manifestValid) {
        missing.push("runtime-manifest.json (incompatible version/platform/checksums)");
      } else if (executables.postgres?.exists && hasVectorLib) {
        try {
          const expectedPgSha = String(manifest.postgresExeSha256 || "").trim().toLowerCase();
          const expectedVecSha = String(manifest.vectorExtensionSha256 || "").trim().toLowerCase();
          if (sha256FileSync(executables.postgres.path) !== expectedPgSha) {
            missing.push(`bin/${path.basename(executables.postgres.path)} (checksum mismatch)`);
            manifestValid = false;
          }
          if (sha256FileSync(vectorLib) !== expectedVecSha) {
            missing.push(`${path.relative(binDir, vectorLib).replace(/\\/g, "/")} (checksum mismatch)`);
            manifestValid = false;
          }
        } catch {
          missing.push("runtime binary checksum verification failed");
          manifestValid = false;
        }
      }
    } catch {
      missing.push("runtime-manifest.json (corrupt)");
    }
  }

  return {
    ready: missing.length === 0,
    binDir,
    platformKey,
    executables,
    vectorLib,
    extensions,
    manifest,
    manifestValid,
    missing,
  };
}

export async function verifyFileSha256(filePath, expectedSha256) {
  const normalizedExpected = String(expectedSha256 || "").trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(normalizedExpected)) {
    throw new Error(`Invalid expected SHA-256 checksum: expected 64 hexadecimal characters.`);
  }
  const hash = createHash("sha256");
  await new Promise((resolve, reject) => {
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", resolve);
  });
  const actual = hash.digest("hex");
  if (actual !== normalizedExpected) {
    throw new Error(`PostgreSQL runtime checksum mismatch: expected ${normalizedExpected}, got ${actual}`);
  }
  return actual;
}

export function assertSafeArchiveEntry(entryPath) {
  const raw = String(entryPath || "");
  if (!raw || /[\x00-\x1f]/.test(raw)) {
    throw new Error(`Unsafe archive entry path: ${raw}`);
  }
  const normalized = raw.replace(/\\/g, "/");
  if (normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized)) {
    throw new Error(`Absolute path is not allowed in runtime archive: ${raw}`);
  }
  const segments = normalized.split("/");
  if (segments.some((seg) => seg === "..")) {
    throw new Error(`Path traversal is not allowed in runtime archive: ${raw}`);
  }
  return normalized;
}

function isZipSymlink(zipEntry) {
  const unixMode = (zipEntry.unixPermissions >>> 16) & 0o170000;
  return unixMode === 0o120000;
}

async function extractSafeZip(archivePath, destDir) {
  const bytes = fs.readFileSync(archivePath);
  const zip = await JSZip.loadAsync(bytes);
  const resolvedDest = path.resolve(destDir);
  fs.mkdirSync(resolvedDest, { recursive: true });

  for (const [name, entry] of Object.entries(zip.files)) {
    const rel = assertSafeArchiveEntry(name).replace(/^\.\//, "");
    if (!rel || rel === ".") continue;
    if (isZipSymlink(entry)) {
      throw new Error(`Symlink entries are forbidden in PostgreSQL runtime archives: ${name}`);
    }
    const target = path.resolve(resolvedDest, rel);
    if (target !== resolvedDest && !target.startsWith(`${resolvedDest}${path.sep}`)) {
      throw new Error(`Archive entry escaped destination directory: ${name}`);
    }
    if (entry.dir) {
      fs.mkdirSync(target, { recursive: true });
      continue;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const content = await entry.async("nodebuffer");
    fs.writeFileSync(target, content);
    if (process.platform !== "win32" && entry.unixPermissions) {
      const mode = entry.unixPermissions & 0o777;
      if (mode) fs.chmodSync(target, mode);
    }
  }
}

function extractSafeTarGz(archivePath, destDir) {
  const listRaw = execFileSync("tar", ["-tzf", archivePath], { encoding: "utf8", windowsHide: true });
  for (const line of listRaw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    assertSafeArchiveEntry(line.trim());
  }
  const verboseRaw = execFileSync("tar", ["-tvzf", archivePath], { encoding: "utf8", windowsHide: true });
  for (const line of verboseRaw.split(/\r?\n/)) {
    if (/^[lh]/.test(line.trim())) {
      throw new Error(`Links are forbidden in PostgreSQL runtime archives: ${line}`);
    }
  }
  fs.mkdirSync(destDir, { recursive: true });
  execFileSync("tar", ["-xzf", archivePath, "-C", destDir], { stdio: "pipe", windowsHide: true });
}

function swapDirectoryAtomically(stageDir, destDir) {
  fs.mkdirSync(path.dirname(destDir), { recursive: true });
  const backupDir = `${destDir}.old-${randomUUID()}`;
  let movedOld = false;
  try {
    if (fs.existsSync(destDir)) {
      fs.renameSync(destDir, backupDir);
      movedOld = true;
    }
    fs.renameSync(stageDir, destDir);
    if (movedOld) {
      fs.rmSync(backupDir, { recursive: true, force: true });
    }
  } catch (err) {
    if (!fs.existsSync(destDir) && movedOld && fs.existsSync(backupDir)) {
      try {
        fs.renameSync(backupDir, destDir);
      } catch {}
    }
    throw err;
  }
}

async function downloadFile(url, destFile) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Invalid PostgreSQL runtime download URL: ${url}`);
  }
  if (!["https:", "http:"].includes(parsed.protocol)) {
    throw new Error(`Unsupported download protocol: ${parsed.protocol}`);
  }
  const res = await fetch(parsed.toString(), {
    headers: { "User-Agent": "memory-agent-pg-runtime/1.0" },
    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok) {
    throw new Error(`Failed to download ${url}: HTTP ${res.status} ${res.statusText}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  fs.mkdirSync(path.dirname(destFile), { recursive: true });
  fs.writeFileSync(destFile, buf);
}

export async function ensurePgBinaries({
  destDir = null,
  memoryDir = MEMORY_DIR,
  manifestUrl = null,
  archivePath = null,
  expectedSha256 = null,
  onProgress = null,
} = {}) {
  const targetDir = resolvePgBinaryDir(destDir, memoryDir);
  const current = getPgBinaryStatus(targetDir);
  if (current.ready) {
    return { ...current, installedNow: false };
  }

  const runtimeRoot = path.dirname(targetDir);
  return withSnapshotLock(runtimeRoot, async () => {
    const recheck = getPgBinaryStatus(targetDir);
    if (recheck.ready) {
      return { ...recheck, installedNow: false };
    }

    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "memory-pg-install-"));
    const stageDir = path.join(runtimeRoot, `.postgres-stage-${randomUUID()}`);
    try {
      let localArchive = archivePath ? path.resolve(archivePath) : null;
      let expectedHash = expectedSha256 || null;
      let archiveName = localArchive ? path.basename(localArchive) : null;

      if (!localArchive) {
        const key = getPlatformKey();
        const overrideUrl = manifestUrl || process.env.MEMORY_PG_MANIFEST_URL;
        if (!overrideUrl && !PG_RUNTIME_PLATFORMS.includes(key)) {
          throw new Error(`No managed PostgreSQL archive for ${key}. Supported: ${PG_RUNTIME_PLATFORMS.join(", ")}. ` +
            "Use MEMORY_POSTGRES_URL for an existing PostgreSQL server with pgvector, pg_trgm and ltree.");
        }
        const resolvedManifestUrl = overrideUrl || getDefaultManifestUrl();
        onProgress?.({ stage: "manifest", url: resolvedManifestUrl });
        const manifestRes = await fetch(resolvedManifestUrl, {
          headers: { "User-Agent": "memory-agent-pg-runtime/1.0" },
          signal: AbortSignal.timeout(30_000),
        });
        if (!manifestRes.ok) {
          throw new Error(
            `PostgreSQL runtime binaries are not installed at ${targetDir} and manifest fetch failed (${manifestRes.status} from ${resolvedManifestUrl}). ` +
            "Check your network access to the release assets, or set MEMORY_PG_BIN_DIR / MEMORY_POSTGRES_URL."
          );
        }
        const manifest = await manifestRes.json();
        if (Number(manifest?.pgMajor) !== PG_MAJOR) {
          throw new Error(`Incompatible PostgreSQL manifest major version: expected ${PG_MAJOR}, got ${manifest?.pgMajor}.`);
        }
        if (String(manifest?.pgVersion || "") !== PG_VERSION) {
          throw new Error(`Incompatible PostgreSQL manifest version: expected ${PG_VERSION}, got ${manifest?.pgVersion}.`);
        }
        if (String(manifest?.pgvectorVersion || "") !== PGVECTOR_VERSION) {
          throw new Error(`Incompatible pgvector manifest version: expected ${PGVECTOR_VERSION}, got ${manifest?.pgvectorVersion}.`);
        }
        if (manifest.schemaVersion !== PG_RUNTIME_SCHEMA_VERSION) {
          throw new Error(`Unsupported PostgreSQL download manifest schema: ${manifest.schemaVersion}.`);
        }
        const entry = manifest?.platforms?.[key];
        const entryDigest = String(entry?.sha256 || "").trim().toLowerCase();
        if (!entry?.url || !/^[a-f0-9]{64}$/.test(entryDigest)) {
          throw new Error(`Invalid or incomplete PostgreSQL ${PG_MAJOR} + pgvector ${PGVECTOR_VERSION} binary entry for platform ${key}.`);
        }
        if (entry.platform !== undefined && entry.platform !== null && entry.platform !== key) {
          throw new Error(`PostgreSQL runtime manifest entry platform mismatch: expected ${key}, got ${entry.platform}.`);
        }
        archiveName = key.startsWith("win32") ? `pg-runtime-${key}.zip` : `pg-runtime-${key}.tar.gz`;
        const resolvedWorkDir = path.resolve(workDir);
        localArchive = path.resolve(resolvedWorkDir, archiveName);
        if (!localArchive.startsWith(`${resolvedWorkDir}${path.sep}`)) {
          throw new Error(`Unsafe archive staging path for ${archiveName}`);
        }
        expectedHash = entryDigest;
        onProgress?.({ stage: "download", url: entry.url, size: entry.size || null });
        await downloadFile(entry.url, localArchive);
      }

      if (!fs.existsSync(localArchive)) {
        throw new Error(`PostgreSQL runtime archive not found: ${localArchive}`);
      }

      if (expectedHash !== null && expectedHash !== undefined && String(expectedHash).trim() !== "") {
        onProgress?.({ stage: "verify", archive: archiveName });
        await verifyFileSha256(localArchive, expectedHash);
      } else if (!archivePath) {
        throw new Error("Missing expected SHA-256 checksum for downloaded PostgreSQL runtime archive.");
      }

      onProgress?.({ stage: "extract", destDir: targetDir });
      if (localArchive.endsWith(".zip")) {
        await extractSafeZip(localArchive, stageDir);
      } else if (localArchive.endsWith(".tar.gz") || localArchive.endsWith(".tgz")) {
        extractSafeTarGz(localArchive, stageDir);
      } else {
        throw new Error(`Unsupported PostgreSQL runtime archive extension: ${localArchive}`);
      }

      const stagedStatus = getPgBinaryStatus(stageDir);
      if (!stagedStatus.ready || !stagedStatus.manifestValid) {
        throw new Error(`Extracted PostgreSQL runtime is incomplete or invalid: missing ${stagedStatus.missing.join(", ")}`);
      }
      await verifyFileSha256(getPgExecutable("postgres", stageDir), stagedStatus.manifest.postgresExeSha256);
      await verifyFileSha256(resolveVectorLibraryPath(stageDir), stagedStatus.manifest.vectorExtensionSha256);

      swapDirectoryAtomically(stageDir, targetDir);
      return { ...getPgBinaryStatus(targetDir), installedNow: true };
    } finally {
      if (fs.existsSync(stageDir)) fs.rmSync(stageDir, { recursive: true, force: true });
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  });
}

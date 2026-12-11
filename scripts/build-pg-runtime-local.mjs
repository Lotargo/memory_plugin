#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { MEMORY_DIR } from "../mcp-server/memory.js";
import {
  PG_MAJOR,
  PG_VERSION,
  PG_EDB_BUILD,
  PG_EDB_WIN64_SHA256,
  PGVECTOR_TAG,
  PGVECTOR_COMMIT,
  PGVECTOR_VERSION,
  PG_RUNTIME_SCHEMA_VERSION,
  getEdbWindowsUrl,
} from "../mcp-server/db/pg_versions.js";

if (process.platform !== "win32" || process.arch !== "x64") {
  console.error("scripts/build-pg-runtime-local.mjs targets Windows x64.");
  process.exit(1);
}

function parseArgs(argv) {
  const opts = {
    out: path.join(MEMORY_DIR, "runtime", "postgres"),
    cache: path.join(os.tmpdir(), "memory-pg-build-cache"),
    archive: null,
    skipTrim: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--out" && argv[i + 1]) opts.out = path.resolve(argv[++i]);
    else if (arg === "--cache" && argv[i + 1]) opts.cache = path.resolve(argv[++i]);
    else if (arg === "--archive" && argv[i + 1]) opts.archive = path.resolve(argv[++i]);
    else if (arg === "--skip-trim") opts.skipTrim = true;
    else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: node scripts/build-pg-runtime-local.mjs [--out <dir>] [--cache <dir>] [--archive <zipPath>] [--skip-trim]"
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown or incomplete flag: ${arg}`);
    }
  }
  return opts;
}

function sha256File(filePath) {
  const hash = createHash("sha256");
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let bytesRead;
    while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

function findVcvars64() {
  const vswhere = "C:\\Program Files (x86)\\Microsoft Visual Studio\\Installer\\vswhere.exe";
  if (!fs.existsSync(vswhere)) {
    throw new Error("vswhere.exe not found; Visual Studio C++ Build Tools are required to compile pgvector.");
  }
  const raw = execFileSync(vswhere, ["-all", "-products", "*", "-format", "json"], {
    encoding: "utf8",
    windowsHide: true,
  });
  const instances = JSON.parse(raw);
  // Prefer VS 2022 (17.x) first for ABI compatibility with EDB PostgreSQL 17 binaries, then fall back to others.
  const sorted = [...instances].sort((a, b) => {
    const a17 = String(a.installationVersion || "").startsWith("17.") ? 0 : 1;
    const b17 = String(b.installationVersion || "").startsWith("17.") ? 0 : 1;
    return a17 - b17;
  });
  for (const inst of sorted) {
    const base = inst.installationPath;
    if (!base) continue;
    const candidate = path.join(base, "VC", "Auxiliary", "Build", "vcvars64.bat");
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error("Could not locate VC\\Auxiliary\\Build\\vcvars64.bat via vswhere.exe.");
}

function ensureEdbArchive(cacheDir) {
  fs.mkdirSync(cacheDir, { recursive: true });
  const zipName = `postgresql-${PG_VERSION}-${PG_EDB_BUILD}-windows-x64-binaries.zip`;
  const zipPath = path.join(cacheDir, zipName);
  const url = getEdbWindowsUrl();

  if (fs.existsSync(zipPath)) {
    const existingHash = sha256File(zipPath);
    if (existingHash === PG_EDB_WIN64_SHA256) {
      console.log(`[pg-build] Reusing verified cached archive: ${zipPath}`);
      return zipPath;
    }
    console.warn(`[pg-build] Cached archive checksum mismatch (${existingHash}); re-downloading...`);
    fs.unlinkSync(zipPath);
  }

  const tmpZip = `${zipPath}.${randomUUID()}.part`;
  console.log(`[pg-build] Downloading ${url} ...`);
  try {
    execFileSync("curl.exe", ["-fSL", "--retry", "3", "--retry-delay", "2", "-o", tmpZip, url], {
      stdio: "inherit",
      windowsHide: true,
    });
    const downloadedHash = sha256File(tmpZip);
    if (downloadedHash !== PG_EDB_WIN64_SHA256) {
      throw new Error(
        `EDB archive SHA-256 mismatch! Expected ${PG_EDB_WIN64_SHA256}, got ${downloadedHash}`
      );
    }
    fs.renameSync(tmpZip, zipPath);
    console.log(`[pg-build] Verified SHA-256: ${downloadedHash}`);
    return zipPath;
  } catch (err) {
    if (fs.existsSync(tmpZip)) fs.rmSync(tmpZip, { force: true });
    throw err;
  }
}

function trimNonRuntime(pgsqlDir) {
  const removeDirs = ["pgAdmin 4", "StackBuilder", "doc", "symbols", "include", "installer", "pgbouncer"];
  for (const rel of removeDirs) {
    const target = path.join(pgsqlDir, rel);
    if (fs.existsSync(target)) {
      fs.rmSync(target, { recursive: true, force: true });
    }
  }
  const libDir = path.join(pgsqlDir, "lib");
  if (fs.existsSync(libDir)) {
    for (const entry of fs.readdirSync(libDir, { withFileTypes: true })) {
      const full = path.join(libDir, entry.name);
      if (entry.isDirectory() && entry.name === "pkgconfig") {
        fs.rmSync(full, { recursive: true, force: true });
      } else if (entry.isFile() && /\.(?:lib|a|pdb|exp)$/i.test(entry.name)) {
        fs.unlinkSync(full);
      }
    }
  }
  const binDir = path.join(pgsqlDir, "bin");
  if (fs.existsSync(binDir)) {
    for (const entry of fs.readdirSync(binDir, { withFileTypes: true })) {
      if (entry.isFile() && /\.pdb$/i.test(entry.name)) {
        fs.unlinkSync(path.join(binDir, entry.name));
      }
    }
  }
}

function addAppLocalCrt(pgsqlDir, redistDir) {
  const archDir = path.join(redistDir, "x64");
  const crt = fs.readdirSync(archDir).find((dir) => /^Microsoft\.VC\d+\.CRT$/i.test(dir));
  if (!crt) throw new Error("MSVC x64 app-local redistributable libraries are missing.");
  const crtDir = path.join(archDir, crt);
  for (const file of fs.readdirSync(crtDir).filter((name) => /\.dll$/i.test(name))) {
    fs.copyFileSync(path.join(crtDir, file), path.join(pgsqlDir, "bin", file));
  }
  for (const file of ["vcruntime140.dll", "vcruntime140_1.dll", "msvcp140.dll"]) {
    if (!fs.existsSync(path.join(pgsqlDir, "bin", file))) throw new Error(`Missing app-local ${file}.`);
  }
}

function replaceDirAtomically(srcDir, destDir) {
  fs.mkdirSync(path.dirname(destDir), { recursive: true });
  const stageDir = `${destDir}.stage-${randomUUID()}`;
  const backupDir = `${destDir}.old-${randomUUID()}`;
  fs.cpSync(srcDir, stageDir, { recursive: true });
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
    if (fs.existsSync(stageDir)) fs.rmSync(stageDir, { recursive: true, force: true });
    throw err;
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const zipPath = ensureEdbArchive(opts.cache);
  const vcvars64 = findVcvars64();
  console.log(`[pg-build] Using MSVC environment: ${vcvars64}`);

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "memory-pg-work-"));
  try {
    const extractDir = path.join(workDir, "extract");
    fs.mkdirSync(extractDir, { recursive: true });
    console.log(`[pg-build] Extracting PostgreSQL ${PG_VERSION}...`);
    execFileSync("tar.exe", ["-xf", zipPath, "-C", extractDir], {
      stdio: "inherit",
      windowsHide: true,
    });

    const pgsqlDir = path.join(extractDir, "pgsql");
    const postgresExe = path.join(pgsqlDir, "bin", "postgres.exe");
    if (!fs.existsSync(postgresExe)) {
      throw new Error(`Expected ${postgresExe} after extracting EDB archive.`);
    }

    const pgvectorDir = path.join(workDir, "pgvector");
    console.log(`[pg-build] Cloning pgvector ${PGVECTOR_TAG}...`);
    execFileSync(
      "git",
      ["clone", "--depth", "1", "--branch", PGVECTOR_TAG, "https://github.com/pgvector/pgvector.git", pgvectorDir],
      { stdio: "inherit", windowsHide: true }
    );
    const vectorRevision = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: pgvectorDir, encoding: "utf8", windowsHide: true,
    }).trim();
    if (vectorRevision !== PGVECTOR_COMMIT) throw new Error("pgvector source revision does not match the pinned commit.");

    console.log("[pg-build] Building pgvector with nmake /F Makefile.win...");
    const buildScriptPath = path.join(workDir, "build_pgvector.cmd");
    const redistPathFile = path.join(workDir, "redist-path.txt");
    const buildScript = [
      "@echo off",
      `call "${vcvars64}" || exit /b 1`,
      "if not defined VCToolsRedistDir exit /b 2",
      `> "${redistPathFile}" echo(%VCToolsRedistDir%`,
      `set "PGROOT=${pgsqlDir}"`,
      "nmake /F Makefile.win || exit /b 1",
      "nmake /F Makefile.win install || exit /b 1",
    ].join("\r\n") + "\r\n";
    fs.writeFileSync(buildScriptPath, buildScript, "utf8");
    execFileSync("cmd.exe", ["/d", "/c", buildScriptPath], {
      cwd: pgvectorDir,
      stdio: "inherit",
      windowsHide: true,
    });

    addAppLocalCrt(pgsqlDir, fs.readFileSync(redistPathFile, "utf8").trim());
    const licenses = path.join(pgsqlDir, "licenses");
    fs.mkdirSync(licenses, { recursive: true });
    fs.copyFileSync(path.join(pgvectorDir, "LICENSE"), path.join(licenses, "pgvector.txt"));

    const vectorDll = path.join(pgsqlDir, "lib", "vector.dll");
    const vectorControl = path.join(pgsqlDir, "share", "extension", "vector.control");
    if (!fs.existsSync(vectorDll) || !fs.existsSync(vectorControl)) {
      throw new Error("pgvector build finished, but lib/vector.dll or share/extension/vector.control is missing.");
    }

    if (!opts.skipTrim) {
      console.log("[pg-build] Trimming non-runtime files (pgAdmin, docs, headers, symbols)...");
      trimNonRuntime(pgsqlDir);
    }

    const requiredFiles = [
      "bin/postgres.exe",
      "bin/initdb.exe",
      "bin/pg_ctl.exe",
      "bin/pg_isready.exe",
      "lib/vector.dll",
      "lib/pg_trgm.dll",
      "lib/ltree.dll",
      "share/extension/vector.control",
      "share/extension/pg_trgm.control",
      "share/extension/ltree.control",
      "share/tsearch_data/russian.stop",
    ];
    for (const rel of requiredFiles) {
      const full = path.join(pgsqlDir, rel);
      if (!fs.existsSync(full)) {
        throw new Error(`Missing required runtime file after packaging: ${rel}`);
      }
    }

    const manifest = {
      schemaVersion: PG_RUNTIME_SCHEMA_VERSION,
      platform: "win32-x64",
      pgMajor: PG_MAJOR,
      pgVersion: PG_VERSION,
      pgvectorVersion: PGVECTOR_VERSION,
      postgresExeSha256: sha256File(postgresExe),
      vectorExtensionSha256: sha256File(vectorDll),
      builtAt: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(pgsqlDir, "runtime-manifest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");

    console.log(`[pg-build] Installing runtime into ${opts.out}...`);
    replaceDirAtomically(pgsqlDir, opts.out);

    const ver = execFileSync(path.join(opts.out, "bin", "postgres.exe"), ["--version"], {
      encoding: "utf8",
      windowsHide: true,
    }).trim();
    console.log(`[pg-build] Installed: ${ver}`);

    if (opts.archive) {
      fs.mkdirSync(path.dirname(opts.archive), { recursive: true });
      if (fs.existsSync(opts.archive)) fs.unlinkSync(opts.archive);
      console.log(`[pg-build] Creating release archive ${opts.archive}...`);
      // Listing the top-level entries avoids a "./" root record in the ZIP.
      // JSZip normalizes that directory record to "/", which the installer rejects.
      const members = fs.readdirSync(opts.out).sort();
      execFileSync("tar.exe", ["-a", "-c", "-f", opts.archive, "-C", opts.out, "--", ...members], {
        stdio: "inherit",
        windowsHide: true,
      });
      const archiveSha = sha256File(opts.archive);
      fs.writeFileSync(`${opts.archive}.sha256`, `${archiveSha}  ${path.basename(opts.archive)}\n`, "utf8");
      console.log(`[pg-build] Archive SHA-256: ${archiveSha}`);
    }
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

main();

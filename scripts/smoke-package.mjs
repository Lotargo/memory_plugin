// Install a real tarball into a fresh directory; no client setup or user data access.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createReadStream, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';
import { mkdtemp, realpath, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { inspectRuntimeArchive, runtimeManifest } from './pg-release-assets.mjs';
const run = promisify(execFile);
const tarball = process.argv[2];
const verifying = tarball === '--verify';
if (!verifying) assert.ok(tarball?.endsWith('.tgz'), 'Usage: npm run smoke:package -- /path/package.tgz [--runtime-archive /path/runtime]');
assert.ok(process.env.npm_execpath, 'Run through npm run smoke:package.');
// On macOS TMPDIR can start with /var, but Node resolves imported modules via /private/var.
const tempRoot = await realpath(tmpdir());
const root = verifying ? await realpath(resolve(process.argv[3])) : await mkdtemp(join(tempRoot, 'memory release smoke-'));
assert.ok(root.startsWith(tempRoot + sep), 'The release test must use a disposable temporary directory');
const pkgRoot = join(root, 'node_modules', '@lotargo', 'memory_plugin');
const archiveArg = !verifying && process.argv[3] === '--runtime-archive' ? process.argv[4] : null;
if (!verifying && process.argv.length > 3) assert.ok(archiveArg && process.argv.length === 5, 'Expected one --runtime-archive path');
// Chrome needs real OS profile discovery even when the plugin's HOME is
// redirected. Playwright still supplies its own disposable user-data-dir.
const browserProfileEnv = process.env.MEMORY_BROWSER_PROFILE_ENV || JSON.stringify(Object.fromEntries(
  ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA'].filter(key => process.env[key]).map(key => [key, process.env[key]])
));
const env = { ...process.env, CI: '1', MEMORY_DIR: join(root, 'memory'), OPENCODE_CONFIG_DIR: join(root, 'opencode'),
  HOME: root, USERPROFILE: root, APPDATA: join(root, 'appdata'), LOCALAPPDATA: join(root, 'local'),
  XDG_CONFIG_HOME: join(root, 'config'), XDG_DATA_HOME: join(root, 'data'), XDG_CACHE_HOME: join(root, 'cache'),
  CODEX_HOME: join(root, 'codex'), CLAUDE_CONFIG_DIR: join(root, 'claude'), MEMORY_WEB_STARTUP_DIR: join(root, 'startup'),
  MEMORY_DISABLE_PERSONA_SYNC: '1', MEMORY_DISABLE_BACKGROUND_SYNC: '1', MEMORY_DISABLE_WEB_AUTOSTART: '1',
  MEMORY_WEB_AUTOSTART: '0', MEMORY_CLIENT_PROBE: '1', MEMORY_PLUGIN_DISABLE_NATIVE_CLI: '1',
  MEMORY_BROWSER_PROFILE_ENV: browserProfileEnv };
delete env.MEMORY_POSTGRES_URL;
delete env.MEMORY_PG_TEST_URL;
delete env.MEMORY_PG_BIN_DIR;
delete env.MEMORY_PG_NO_AUTO_PROVISION;
delete env.TURSO_API_TOKEN;
if (!verifying) delete env.MEMORY_PG_MANIFEST_URL;
if (process.env.MEMORY_SMOKE_PG_BIN_DIR) {
  assert.ok(!archiveArg, 'Choose a runtime archive or a preinstalled binary directory, not both');
  env.MEMORY_PG_BIN_DIR = resolve(process.env.MEMORY_SMOKE_PG_BIN_DIR);
}
let client, app, closeDatabase, browser, server, primaryError = null;
const requests = [];
try {
  if (!verifying) {
  if (archiveArg) {
    const archive = resolve(archiveArg);
    const platform = `${process.platform}-${process.arch}`;
    const entry = await inspectRuntimeArchive(archive, platform);
    server = createServer((req, res) => {
      requests.push(req.url);
      if (req.url === '/pg-runtime-manifest.json') {
        const url = `http://127.0.0.1:${server.address().port}/${entry.file}`;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(runtimeManifest({ [platform]: { ...entry, url } })));
      } else if (req.url === '/' + entry.file) {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': entry.size });
        createReadStream(archive).on('error', error => res.destroy(error)).pipe(res);
      } else {
        res.writeHead(404).end();
      }
    });
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    env.MEMORY_PG_MANIFEST_URL = `http://127.0.0.1:${server.address().port}/pg-runtime-manifest.json`;
  }
  const install = await run(process.execPath, [process.env.npm_execpath, 'install', '--prefix', root, '--foreground-scripts', '--no-audit', '--no-fund', resolve(tarball)],
    { cwd: root, env, windowsHide: true, timeout: 300000, maxBuffer: 4 * 1024 * 1024 });
  assert.match(install.stdout, /memory_plugin@[^\s]+ postinstall/, 'npm must run the package install lifecycle');
  assert.ok(existsSync(join(root, 'node_modules', '.bin', process.platform === 'win32' ? 'memory-plugin.cmd' : 'memory-plugin')));
  assert.ok(!existsSync(join(env.MEMORY_DIR, 'pgdata')), 'npm install must not start a database in the background');
  console.log('PASS plain npm install: lifecycle ran, CLI bin installed, no cluster initialized.');
  const audit = await run(process.execPath, [process.env.npm_execpath, 'audit', '--prefix', root, '--omit=dev', '--json'],
    { env, windowsHide: true, timeout: 60000, maxBuffer: 4 * 1024 * 1024 });
  assert.equal(JSON.parse(audit.stdout).metadata.vulnerabilities.total, 0, 'the consumer install must also have a clean audit');
  console.log('PASS consumer production dependency audit: zero vulnerabilities.');
  // Native libraries can stay locked on Windows. The separate verification child
  // releases its handles before the parent removes the disposable installation.
  const result = await run(process.execPath, [fileURLToPath(import.meta.url), '--verify', root],
    { cwd: root, env, windowsHide: true, timeout: 240000, maxBuffer: 4 * 1024 * 1024 });
  process.stdout.write(result.stdout);
  if (archiveArg) {
    assert.deepEqual(requests, ['/pg-runtime-manifest.json', '/' + resolve(archiveArg).split(sep).at(-1)],
      'a fresh package must fetch the manifest and archive once, then reuse the installed runtime');
    console.log('PASS automatic PostgreSQL download during setup, checksum verification and cached reuse.');
  }
  } else {
  const { createDocxFixture } = await import('../tests/fixtures/docx_fixture.js');
  const { normalizeContent } = await import(pathToFileURL(join(pkgRoot, 'mcp-server/ingest/normalizer.js')).href);
  const consumerRequire = createRequire(join(pkgRoot, 'package.json'));
  const docx = await normalizeContent({ content: await createDocxFixture(consumerRequire('jszip')), type: 'file', path: 'synthetic.docx' });
  for (const text of ['# Release decision', 'Пример DOCX: SKU-123', 'Metric', 'Samples', '42']) assert.ok(docx.markdown.includes(text), `installed DOCX: ${text}`);
  console.log('PASS installed DOCX runtime: real OOXML heading, Unicode, identifiers and table text.');
  const imported = path => import(pathToFileURL(join(root, 'node_modules', path)).href);
  const { Client } = await imported('@modelcontextprotocol/sdk/dist/esm/client/index.js');
  const { StdioClientTransport } = await imported('@modelcontextprotocol/sdk/dist/esm/client/stdio.js');
  const pkg = JSON.parse(await readFile(join(pkgRoot, 'package.json'), 'utf8'));
  const boot = join(pkgRoot, pkg.bin['memory-plugin']);
  const setup = await run(process.execPath, [boot, 'setup'], { cwd: root, env, windowsHide: true, timeout: 160000 });
  assert.match(setup.stdout, /Configured 5 environment\(s\)/);
  if (!env.MEMORY_PG_BIN_DIR) assert.match(setup.stdout, /portable runtime verified and installed/);
  assert.ok(!existsSync(join(env.MEMORY_DIR, 'pgdata')), 'setup should provision binaries without starting a cluster');
  const { resolveClientPaths } = await import(pathToFileURL(join(pkgRoot, 'mcp-server/client_paths.js')).href);
  const paths = resolveClientPaths();
  const json = async file => JSON.parse(await readFile(file, 'utf8'));
  const spec = pkg.version.includes('-') ? `${pkg.name}@${pkg.version}` : pkg.name;
  assert.ok((await json(paths.opencodeConfigPath)).plugin.includes(spec));
  assert.deepEqual((await json(paths.geminiSettingsPath)).mcpServers['memory-agent'].args, ['-y', spec]);
  assert.deepEqual((await json(join(paths.geminiConfigDir, 'mcp_config.json'))).mcpServers['memory-agent'].args, ['-y', spec]);
  assert.deepEqual((await json(paths.claudeConfigPath)).mcpServers['memory-agent'].args, [boot]);
  assert.ok((await readFile(paths.codexConfigPath, 'utf8')).includes(boot.replaceAll('\\', '\\\\')));
  console.log('PASS npm-installed setup: all five clients use the selected package, not the stable dist-tag.');

  const connect = async () => {
    client = new Client({ name: 'release-smoke', version: '1.0.0' });
    const transport = new StdioClientTransport({ command: process.execPath, args: [boot], cwd: root, env, stderr: 'inherit' });
    await client.connect(transport);
  };
  await connect();
  const tools = (await client.listTools()).tools;
  assert.ok(tools.some(tool => tool.name === 'remember'));
  const recalled = await client.callTool({ name: 'recall', arguments: { scope: 'all' } });
  assert.match(JSON.stringify(recalled), /empty/i);
  const saved = await client.callTool({ name: 'remember', arguments: { title: 'Release smoke', fact: 'Synthetic package validation record.', kind: 'fact', scope: 'global' } });
  assert.ok(!saved.isError, JSON.stringify(saved));
  const readback = await client.callTool({ name: 'recall', arguments: { scope: 'all' } });
  assert.match(JSON.stringify(readback), /Synthetic package validation record/);
  const info = await client.callTool({ name: 'memory_info', arguments: {} });
  assert.ok(JSON.stringify(info).includes(pkg.version));
  await client.close(); client = null;
  Object.assign(process.env, env);
  const database = await import(pathToFileURL(join(pkgRoot, 'mcp-server/db/database.js')).href);
  ({ closeDatabase } = database);
  const db = await database.getDatabase();
  assert.equal((await db.get('SHOW server_version')).server_version.split(' ')[0], runtimeManifest({}).pgVersion);
  const extensions = await db.get(`SELECT '[1,2,3]'::vector(3)::text AS vec, text2ltree('a.b')::text AS tree,
    word_similarity('pg', 'pgvector') AS trgm, to_tsvector('russian', 'Хранилище')::text AS fts`);
  assert.equal(extensions.vec, '[1,2,3]');
  assert.equal(extensions.tree, 'a.b');
  assert.ok(Number(extensions.trgm) > 0);
  assert.match(extensions.fts, /хранилищ/u);
  await db.exec("CREATE TABLE IF NOT EXISTS release_blob_probe (value BYTEA NOT NULL); DELETE FROM release_blob_probe; INSERT INTO release_blob_probe VALUES (''::bytea)");
  const emptyBlob = (await db.get('SELECT value FROM release_blob_probe')).value;
  await db.run('UPDATE release_blob_probe SET value = $1', [emptyBlob]);
  assert.equal((await db.get('SELECT pg_typeof(value)::text AS kind FROM release_blob_probe')).kind, 'bytea');
  const { startDashboard } = await import(pathToFileURL(join(pkgRoot, 'mcp-server/dashboard/server.js')).href);
  app = await startDashboard();
  const url = new URL(app.url), headers = { Authorization: `Bearer ${url.hash.slice(1)}` };
  for (const path of ['/', '/app.js', '/i18n.js', '/locales.js', '/style.css', '/favicon.svg', '/vendor/marked/marked.esm.js', '/vendor/katex/katex.min.css', '/api/overview']) {
    const response = await fetch(new URL(path, url), { headers });
    assert.equal(response.status, 200, path);
  }
  const i18n = await import(pathToFileURL(join(pkgRoot, 'mcp-server/dashboard/public/i18n.js')).href);
  assert.equal(i18n.locale(), 'en');
  for (const [language, label] of [['en','All records'], ['ru','Все записи'], ['zh-CN','全部记录']]) {
    i18n.setLanguage(language, {persist:false});
    assert.equal(String(i18n.t('m1')), label);
  }
  if (process.env.MEMORY_BROWSER_DEPS) {
    const require = createRequire(join(resolve(process.env.MEMORY_BROWSER_DEPS), 'package.json'));
    const { chromium } = require('playwright');
    browser = await chromium.launch({headless:true, env:{...process.env,...JSON.parse(browserProfileEnv)},
      ...(process.env.MEMORY_BROWSER_EXECUTABLE ? {executablePath:process.env.MEMORY_BROWSER_EXECUTABLE} : {})});
    const context = await browser.newContext({locale:'ru-RU'});
    const page = await context.newPage(), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(app.url);
    await page.waitForFunction(() => !document.getElementById('create').disabled);
    assert.equal(await page.locator('html').getAttribute('lang'), 'en');
    for (const [language, label] of [['ru','Все записи'], ['en','All records'], ['zh-CN','全部记录']]) {
      await page.locator('#language').selectOption(language);
      assert.equal(await page.locator('#viewTitle').textContent(), label);
    }
    await page.reload();
    await page.waitForFunction(() => !document.getElementById('create').disabled);
    assert.equal(await page.locator('#language').inputValue(), 'zh-CN');
    await page.locator('.record-row').click();
    assert.equal(await page.locator('#recordRaw').textContent(), 'Synthetic package validation record.');
    assert.deepEqual(errors, []);
    await browser.close(); browser = null;
    console.log('PASS installed dashboard in Chrome: English default, en/ru/zh-CN switching, saved choice and unchanged record text.');
  }
  await app.close(); app = null;
  await closeDatabase(); closeDatabase = null;
  const pgRuntime = await import(pathToFileURL(join(pkgRoot, 'mcp-server/db/pg_runtime.js')).href);
  const stopped = await pgRuntime.stopPgRuntime({ memoryDir: env.MEMORY_DIR });
  assert.equal(stopped.stopped, true, 'explicit stop must stop the managed server');
  assert.ok(!existsSync(join(env.MEMORY_DIR, 'pgdata', 'postmaster.pid')));
  await connect();
  const restarted = await client.callTool({ name: 'recall', arguments: { scope: 'all' } });
  assert.match(JSON.stringify(restarted), /Synthetic package validation record/);
  console.log(`PASS installed tarball ${pkg.version}: ${tools.length} MCP tools, PostgreSQL extensions and Cyrillic FTS, Notebook write/read, dashboard, clean PostgreSQL stop and restart.`);
  console.log('Native client executables and panel autostart were isolated; no model weights were downloaded.');
  }
} catch (err) {
  primaryError = err;
  if (err.stdout) process.stdout.write(err.stdout);
  if (err.stderr) process.stderr.write(err.stderr);
  throw err;
} finally {
  let teardownError = null;
  const runStep = async (fn) => {
    try { await fn(); }
    catch (err) { if (!teardownError) teardownError = err; }
  };
  await runStep(() => browser?.close());
  await runStep(() => client?.close());
  await runStep(() => app?.close());
  await runStep(() => closeDatabase?.());
  if (server) await runStep(() => new Promise(resolve => server.close(resolve)));
  if (verifying) {
    await runStep(async () => {
      const { stopPgRuntime } = await import(pathToFileURL(join(pkgRoot, 'mcp-server/db/pg_runtime.js')).href);
      await stopPgRuntime({ memoryDir: env.MEMORY_DIR, ...(env.MEMORY_PG_BIN_DIR ? { binDir: env.MEMORY_PG_BIN_DIR } : {}) });
    });
  }
  if (!verifying) {
    const bootScript = join(pkgRoot, 'mcp-server/boot.js');
    if (existsSync(bootScript)) {
      await runStep(() =>
        run(process.execPath, [bootScript, 'pg', 'stop'], {
          env,
          windowsHide: true,
          timeout: 30000,
          maxBuffer: 4 * 1024 * 1024,
        })
      );
    }
    await runStep(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
    if (!teardownError) console.log('PASS temporary install/profile cleanup after the runtime child exited.');
  }
  if (!primaryError && teardownError) throw teardownError;
}

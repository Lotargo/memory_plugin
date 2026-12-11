// A small installed plugin adapter. The immutable, prepared runtime lives
// outside the host's plugin cache, and user data lives outside both.
const { readFileSync, existsSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { pathToFileURL } = require('node:url');

(async () => {
  const receipt = JSON.parse(readFileSync(join(__dirname, '..', 'runtime.json'), 'utf8'));
  if (!['codex', 'claude'].includes(receipt.client)) throw new Error('Invalid memory plugin client');
  const runtime = receipt.runtime;
  const pkg = JSON.parse(readFileSync(join(runtime, 'package.json'), 'utf8'));
  if (pkg.name !== '@lotargo/memory_plugin' || pkg.version !== receipt.version || !existsSync(join(runtime, 'node_modules'))) {
    throw new Error('Memory runtime is missing or has changed. Rebuild and reinstall the local marketplace.');
  }
  process.env.MEMORY_DIR = receipt.memoryDir;
  const integration = await import(pathToFileURL(join(runtime, 'mcp-server', 'plugin_integration.js')));
  const action = process.argv[2];
  if (action === 'hook') {
    let input = '';
    for await (const chunk of process.stdin) {
      input += chunk;
      if (input.length > 100000) throw new Error('Hook input is too large');
    }
    const payload = JSON.parse(input || '{}');
    const cwd = resolve(payload.cwd || process.cwd());
    // Read-only SessionStart injection from local Notebook files and optional
    // already-running Postgres identity status (never mutates storage or starts Postgres).
    const status = await integration.integrationStatus(receipt.client, { cwd });
    if (status.direct || status.foreignDirect || status.projectDirect) throw new Error('Direct memory-agent is still registered; migrate the integration before loading plugin instructions.');
    const { buildSessionStartContext, formatHookOutput } = await import(pathToFileURL(join(runtime, 'mcp-server', 'context', 'session_hook.js')));
    const memoryContext = await buildSessionStartContext({
      cwd,
      client: receipt.client,
      toolNamespace: 'memory',
    });
    const context = memoryContext
      + '\n\nIf this <MEMORY> block is already present in the conversation, do not repeat initialization merely because this hook ran on resume.\n';
    process.stdout.write(JSON.stringify(formatHookOutput({ client: receipt.client, context })) + '\n');
  } else if (action === 'mcp') {
    await integration.assertPluginLaunchAllowed(receipt.client);
    const boot = join(runtime, 'mcp-server', 'boot.js');
    process.argv = [process.execPath, boot];
    await import(pathToFileURL(boot));
  } else throw new Error('Expected mcp or hook');
})().catch(error => { process.stderr.write(`Memory plugin: ${error.message}\n`); process.exitCode = 1; });

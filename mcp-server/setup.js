import { readFile, writeFile, mkdir, cp, readdir } from "fs/promises";
import { existsSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { resolveClientPaths } from "./client_paths.js";
import { cliFailureMessage, nodeExecutable, runClientCli } from "./client_cli.js";
import { MEMORY_MCP_ENTRY, isMemoryMcpServerEntry, isMemoryPluginEntry, readJsonConfig } from "./client_registration.js";

async function configureJsonMcpClient({ label, cliName, cliArgs, configPath, entry = MEMORY_MCP_ENTRY }) {
  let config = await readJsonConfig(configPath);
  const existing = config.mcpServers?.["memory-agent"];
  if (existing && !isMemoryMcpServerEntry(existing)) {
    throw new Error(`Existing mcpServers.memory-agent in ${configPath} is not owned by this plugin`);
  }
  if (existing) {
    if (entry !== MEMORY_MCP_ENTRY && (existing.command !== entry.command || JSON.stringify(existing.args) !== JSON.stringify(entry.args))) {
      config.mcpServers['memory-agent'] = { ...existing, ...entry };
      await writeFile(configPath, JSON.stringify(config, null, 2) + '\n', 'utf8');
      return { method: 'fallback', configPath, nativeReason: 'normalized owned launcher to this installed runtime' };
    }
    return { method: "existing", configPath };
  }

  const native = runClientCli(cliName, cliArgs);
  if (native.ok) {
    config = await readJsonConfig(configPath);
    const installed = config.mcpServers?.["memory-agent"];
    if (isMemoryMcpServerEntry(installed) &&
      (entry === MEMORY_MCP_ENTRY || (installed.command === entry.command && JSON.stringify(installed.args) === JSON.stringify(entry.args)))) {
      return { method: "native", configPath };
    }
  }

  // Compatibility fallback for older/missing clients, and for wrappers that
  // report success without writing the expected user-scope configuration.
  config = await readJsonConfig(configPath);
  const afterNative = config.mcpServers?.["memory-agent"];
  if (afterNative && !isMemoryMcpServerEntry(afterNative)) {
    throw new Error(`Native ${label} setup created an unrecognized memory-agent entry in ${configPath}`);
  }
  if (!config.mcpServers || typeof config.mcpServers !== "object" || Array.isArray(config.mcpServers)) {
    config.mcpServers = {};
  }
  config.mcpServers["memory-agent"] = entry;
  await mkdir(dirname(configPath), { recursive: true });
  await writeFile(configPath, JSON.stringify(config, null, 2) + "\n", "utf-8");
  return {
    method: "fallback",
    configPath,
    nativeReason: native.ok ? "native command did not create the expected entry" : cliFailureMessage(native),
  };
}

export async function runSetup(args = process.argv.slice(2)) {
  const lowerArgs = args.map((arg) => String(arg).toLowerCase());
  const hasSpecificFlag = lowerArgs.some((a) =>
    ["--opencode", "--claude", "--codex", "--antigravity", "--gemini"].includes(a.toLowerCase())
  );

  const doOpenCode = !hasSpecificFlag || lowerArgs.includes("--opencode");
  const doClaude = !hasSpecificFlag || lowerArgs.includes("--claude");
  const doAntigravity = !hasSpecificFlag || lowerArgs.includes("--antigravity");
  const doGemini = !hasSpecificFlag || lowerArgs.includes("--gemini");
  const doCodex = !hasSpecificFlag || lowerArgs.includes("--codex");

  // npm defaults to latest even when setup itself was launched from a beta.
  const { version } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  const packageName = MEMORY_MCP_ENTRY.args[1];
  const packageSpec = version.includes("-") ? `${packageName}@${version}` : packageName;
  const npxEntry = packageSpec === packageName ? MEMORY_MCP_ENTRY : { command: "npx", args: ["-y", packageSpec] };

  const { assertDirectSetupAllowed } = await import('./plugin_integration.js');
  await assertDirectSetupAllowed([...(doCodex ? ['codex'] : []), ...(doClaude ? ['claude'] : [])]);

  // Validate before authentication or writing any client configuration.
  const { STORAGE_MODES: VALID_MODES, assertStorageMode } = await import("./config/config_manager.js");
  const apiKeyArg = flagValue(args, "--api-key") || flagValue(args, "--api-token") || flagValue(args, "--token");
  const modeArg = flagValue(args, "--mode");
  if (modeArg) assertStorageMode(modeArg);

  console.log("\nSetting up @lotargo/memory_plugin...\n");
  const clientPaths = resolveClientPaths();
  const { home } = clientPaths;
  let configuredCount = 0;

  // 0. Headless cloud authentication (Google Jules / CI / VPS)
  if (apiKeyArg || process.env.TURSO_API_TOKEN) {
    try {
      const { resolveSecret } = await import("./cli/secret_input.js");
      const apiKey = await resolveSecret({
        argvValue: apiKeyArg,
        envKeys: ["TURSO_API_TOKEN"],
        promptLabel: "Turso API token",
        interactive: false,
      });
      if (!apiKey) throw new Error("Missing API token. Set TURSO_API_TOKEN or pass --api-key <TOKEN> (--api-token, --token also work).");
      const { loginWithApiToken } = await import("./admin/auth.js");
      const secrets = await loginWithApiToken({ token: apiKey });
      if (modeArg && VALID_MODES.includes(modeArg)) {
        const { updateConfig } = await import("./config/config_manager.js");
        if (modeArg === "cloud-snapshots") {
          const { manageSnapshots } = await import("./admin/cloud_snapshots.js");
          const result = await manageSnapshots({ action: "enable" });
          if (result.status === "restore-required") console.log(`  [PENDING] Cloud archive downloaded. Preview and confirm: ${result.restoreCommand}`);
        } else updateConfig({ mode: modeArg });
      }
      console.log(`  [OK] Cloud: authorized as "${secrets.username}" via API token. Endpoint: ${secrets.dbUrl}`);
      configuredCount++;
    } catch (err) {
      console.log("  [FAIL] Cloud setup failed:", err.message);
    }
  } else if (modeArg && VALID_MODES.includes(modeArg)) {
    try {
      const { updateConfig } = await import("./config/config_manager.js");
      if (modeArg === "cloud-snapshots") {
        const { manageSnapshots } = await import("./admin/cloud_snapshots.js");
        const result = await manageSnapshots({ action: "enable" });
        if (result.status === "restore-required") console.log(`  [PENDING] Cloud archive downloaded. Preview and confirm: ${result.restoreCommand}`);
        else console.log(`  [OK] Cloud: storage mode set to "${modeArg}"`);
      } else {
        updateConfig({ mode: modeArg });
        console.log(`  [OK] Local storage mode selected.`);
      }
    } catch (err) {
      console.log("  [SKIP] Cloud mode update skipped:", err.message);
    }
  }

  // 1. OpenCode (~/.config/opencode/opencode.json)
  if (doOpenCode) {
    try {
      const { opencodeDir, opencodeConfigPath } = clientPaths;
      await mkdir(opencodeDir, { recursive: true });

      const config = await readJsonConfig(opencodeConfigPath);
      if (!Array.isArray(config.plugin)) config.plugin = [];
      // Clean up legacy / obsolete / duplicate entries of OUR plugin only
      config.plugin = config.plugin.filter((entry) => !isMemoryPluginEntry(entry));
      config.plugin.push(packageSpec);
      // Clean up legacy mcp-helper.js standalone file plugin if present
      const legacyPluginFile = join(opencodeDir, "plugins", "mcp-helper.js");
      if (existsSync(legacyPluginFile)) {
        try { const { unlink } = await import("fs/promises"); await unlink(legacyPluginFile); } catch (e) {}
      }

      // Purge stale OpenCode cache entries for this plugin before the next launch.
      const opencodeCachePackages = clientPaths.opencodeCachePackages;
      if (existsSync(opencodeCachePackages)) {
        try {
          const { rm } = await import("fs/promises");
          const targets = [
            packageSpec,
            join("@lotargo", "memory_plugin"),
            join("@lotargo", "memory_plugin@latest"),
            "memory_plugin",
            "memory_plugin@latest",
            "opencode-memory-plugin",
            "opencode-memory-plugin@latest",
          ];
          for (const t of targets) {
            const p = join(opencodeCachePackages, t);
            if (existsSync(p)) await rm(p, { recursive: true, force: true });
          }
        } catch (e) {}
      }

      await writeFile(opencodeConfigPath, JSON.stringify(config, null, 2));
      console.log("  [OK] OpenCode: configured plugin in ~/.config/opencode/opencode.json and cleared stale cache");
      configuredCount++;
    } catch (err) {
      console.log("  [SKIP] OpenCode setup skipped:", err.message);
    }
  }

  // 2. Claude Code (native user-scope MCP lifecycle, JSON fallback)
  if (doClaude) {
    try {
      const bootPath = fileURLToPath(new URL('./boot.js', import.meta.url));
      const nodePath = nodeExecutable();
      const result = await configureJsonMcpClient({
        label: "Claude Code",
        cliName: "claude",
        cliArgs: ["mcp", "add", "--scope", "user", "memory-agent", "--", nodePath, bootPath],
        entry: { command: nodePath, args: [bootPath] },
        configPath: clientPaths.claudeConfigPath,
      });
      console.log(`  [OK] Claude Code: configured MCP server via ${result.method === "native" ? "claude mcp add" : result.method === "existing" ? "existing owned registration" : "ownership-checked JSON fallback"}`);
      if (result.nativeReason) console.log(`  [INFO] Claude Code fallback: ${result.nativeReason}`);
      configuredCount++;
    } catch (err) {
      console.log("  [SKIP] Claude Code setup skipped:", err.message);
    }
  }

  // 3. Antigravity (~/.gemini/config/mcp_config.json & .agents/mcp_config.json)
  if (doAntigravity) {
    try {
      // Global Antigravity config
      const geminiConfigDir = clientPaths.geminiConfigDir;
      await mkdir(geminiConfigDir, { recursive: true });
      const geminiConfigFile = join(geminiConfigDir, "mcp_config.json");

      const config = await readJsonConfig(geminiConfigFile);
      if (!config.mcpServers) config.mcpServers = {};
      const existingGlobal = config.mcpServers["memory-agent"];
      if (existingGlobal && !isMemoryMcpServerEntry(existingGlobal)) {
        throw new Error(`Existing Antigravity mcpServers.memory-agent in ${geminiConfigFile} is not owned by this plugin`);
      }
      config.mcpServers["memory-agent"] = npxEntry;
      await writeFile(geminiConfigFile, JSON.stringify(config, null, 2) + "\n", "utf-8");

      // Local workspace config (.agents/mcp_config.json) only if .agents exists or --local flag is set
      const cwd = clientPaths.cwd;
      const hasAgentsDir = existsSync(join(cwd, ".agents"));
      const isLocalRequested = args.includes("--local");

      if (hasAgentsDir || isLocalRequested) {
        const localAgentsDir = join(cwd, ".agents");
        await mkdir(localAgentsDir, { recursive: true });
        const localMcpFile = join(localAgentsDir, "mcp_config.json");
        const localConfig = await readJsonConfig(localMcpFile);
        if (!localConfig.mcpServers) localConfig.mcpServers = {};
        const existingLocal = localConfig.mcpServers["memory-agent"];
        if (existingLocal && !isMemoryMcpServerEntry(existingLocal)) {
          throw new Error(`Existing Antigravity mcpServers.memory-agent in ${localMcpFile} is not owned by this plugin`);
        }
        localConfig.mcpServers["memory-agent"] = npxEntry;
        await writeFile(localMcpFile, JSON.stringify(localConfig, null, 2) + "\n", "utf-8");
        console.log("  [OK] Antigravity: configured MCP server in ~/.gemini/config/mcp_config.json and .agents/mcp_config.json");
      } else {
        console.log("  [OK] Antigravity: configured MCP server in ~/.gemini/config/mcp_config.json");
      }
      configuredCount++;
    } catch (err) {
      console.log("  [SKIP] Antigravity setup skipped:", err.message);
    }
  }

  // 4. Gemini CLI (native user-scope MCP lifecycle, settings.json fallback)
  if (doGemini) {
    try {
      const result = await configureJsonMcpClient({
        label: "Gemini CLI",
        cliName: "gemini",
        cliArgs: ["mcp", "add", "--scope", "user", "memory-agent", "npx", "--", ...npxEntry.args],
        entry: npxEntry,
        configPath: clientPaths.geminiSettingsPath,
      });
      console.log(`  [OK] Gemini CLI: configured MCP server via ${result.method === "native" ? "gemini mcp add" : result.method === "existing" ? "existing owned registration" : "ownership-checked settings.json fallback"}`);
      if (result.nativeReason) console.log(`  [INFO] Gemini CLI fallback: ${result.nativeReason}`);
      configuredCount++;
    } catch (err) {
      console.log("  [SKIP] Gemini CLI setup skipped:", err.message);
    }
  }

  // 5. Codex (~/.codex/config.toml)
  if (doCodex) {
    try {
      const {
        updateCodexMemoryAgentConfig,
        validateCodexRuntime,
      } = await import("./codex_config.js");
      const codexDir = clientPaths.codexDir;
      const codexConfig = clientPaths.codexConfigPath;
      const nodePath = nodeExecutable();
      const bootPath = fileURLToPath(new URL("./boot.js", import.meta.url));
      const runtime = validateCodexRuntime({ nodePath, nodeVersion: process.versions.node, bootPath });
      if (!runtime.ok) {
        throw new Error(`Codex direct launcher validation failed: ${runtime.errors.join("; ")}`);
      }

      await mkdir(codexDir, { recursive: true });
      let content = existsSync(codexConfig) ? await readFile(codexConfig, "utf-8") : "";
      let update = updateCodexMemoryAgentConfig(content, { nodePath, bootPath });
      if (update.status === "conflict") {
        throw new Error(update.reason);
      }
      let nativeReason = null;
      if (update.status === "added") {
        const native = runClientCli("codex", ["mcp", "add", "memory-agent", "--", nodePath, bootPath]);
        if (native.ok) {
          content = existsSync(codexConfig) ? await readFile(codexConfig, "utf-8") : "";
          update = updateCodexMemoryAgentConfig(content, { nodePath, bootPath });
          if (update.status === "conflict") throw new Error(update.reason);
        } else {
          nativeReason = cliFailureMessage(native);
        }
      }
      if (update.changed) {
        await writeFile(codexConfig, update.content, "utf-8");
        console.log(
          update.status === "added"
            ? "  [OK] Codex: added direct Node.js memory-agent launcher via ownership-checked TOML fallback"
            : "  [OK] Codex: normalized memory-agent registration after native setup"
        );
      } else {
        console.log("  [INFO] Codex: direct Node.js memory-agent launcher configured via codex mcp add or already present");
      }
      if (nativeReason) console.log(`  [INFO] Codex fallback: ${nativeReason}`);
      configuredCount++;
    } catch (err) {
      console.log("  [FAIL] Codex setup failed:", err.message);
    }
  }

  // 6. Global Prompt Instructions
  try {
    const { enableGlobalPrompt } = await import("./prompt_manager.js");
    const promptTargets = [];
    if (doAntigravity) promptTargets.push("Antigravity");
    if (doGemini) promptTargets.push("Gemini CLI");
    if (doCodex) promptTargets.push("Codex");
    if (doClaude) promptTargets.push("Claude Code");
    const promptResults = await enableGlobalPrompt(promptTargets);
    promptResults.forEach((r) => {
      if (r.status === "enabled") {
        console.log(`  [OK] ${r.name}: enabled global prompt instruction in ${r.filePath}`);
      } else if (r.status === "created_new_file") {
        console.log(`  [OK] ${r.name}: created ${r.filePath} with global prompt instruction`);
      } else if (r.status === "up_to_date") {
        console.log(`  [OK] ${r.name}: global prompt already up to date (${r.filePath})`);
      } else if (r.status === "failed") {
        console.log(`  [WARN] ${r.name}: failed to enable global prompt (${r.error})`);
      }
    });
    const { initializeNativePersona } = await import('./services/persona_delivery_service.js');
    const personality = await initializeNativePersona([...promptTargets, ...(doOpenCode ? ['OpenCode'] : [])]);
    for (const item of personality) console.log(`  [OK] ${item.name}: personality ${item.status} (${item.mode})`);
  } catch (err) {
    console.log("  [SKIP] Global prompt setup skipped:", err.message);
  }

  // 7. Global & Local Skill Installation
  try {
    const packageDir = dirname(dirname(fileURLToPath(import.meta.url)));
    const packageSkillsDir = join(packageDir, "skills");
    if (existsSync(packageSkillsDir)) {
      const opencodeDir = clientPaths.opencodeDir;
      const targets = [];
      if (doOpenCode) targets.push({ name: "OpenCode", dir: join(opencodeDir, "skills") });
      if (doAntigravity) targets.push({ name: "Antigravity", dir: join(home, ".gemini", "config", "skills") });
      if (doGemini) targets.push({ name: "Gemini CLI", dir: clientPaths.geminiSkillsDir });
      if (doCodex) {
        targets.push({ name: "Codex", dir: join(clientPaths.codexDir, "skills") });
        targets.push({ name: "Codex shared agents", dir: join(home, ".agents", "skills") });
      }
      if (doClaude) targets.push({ name: "Claude Code", dir: join(clientPaths.claudeDir, "skills") });
      const cwd = clientPaths.cwd;
      if (doAntigravity && existsSync(join(cwd, ".agents"))) {
        targets.push({ name: "Antigravity (local)", dir: join(cwd, ".agents", "skills") });
      }

      for (const target of targets) {
        try {
          await mkdir(target.dir, { recursive: true });
          const entries = await readdir(packageSkillsDir, { withFileTypes: true });
          for (const entry of entries) {
            if (entry.isDirectory()) {
              const src = join(packageSkillsDir, entry.name);
              const dest = join(target.dir, entry.name);
              await cp(src, dest, { recursive: true });
            }
          }
          console.log(`  [OK] ${target.name}: installed skills to ${target.dir}`);
        } catch (e) {
          console.log(`  [SKIP] ${target.name} skill installation skipped:`, e.message);
        }
      }
    }
  } catch (err) {
    console.log("  [SKIP] Skill installation skipped:", err.message);
  }

  const initPgRequested = lowerArgs.includes("--init-pg");
  const prefetchPg = !lowerArgs.includes("--defer-pg") &&
    process.env.MEMORY_PG_NO_AUTO_PROVISION !== "1" &&
    !process.env.MEMORY_PG_BIN_DIR;
  try {
    const { getPgRuntimeStatus, ensurePgRunning } = await import("./db/pg_runtime.js");
    const status = await getPgRuntimeStatus();
    if (!status.externalConfigured && !status.binariesReady && (initPgRequested || prefetchPg)) {
      // Fetch while the user is in setup, rather than spending the first MCP
      // request's deadline on downloading and unpacking a runtime.
      const { ensurePgBinaries } = await import("./db/pg_binary_manager.js");
      console.log("  [INFO] PostgreSQL: downloading the portable runtime for this platform...");
      await ensurePgBinaries();
      console.log("  [OK] PostgreSQL: portable runtime verified and installed.");
    }
    if (initPgRequested) {
      const pg = await ensurePgRunning();
      console.log(
        pg.managed === false
          ? `  [OK] PostgreSQL (${pg.source}): ${pg.database}`
          : `  [OK] PostgreSQL runtime ready on ${pg.host}:${pg.port} (pid=${pg.pid})`
      );
    } else {
      if (status.externalConfigured) console.log(`  [INFO] PostgreSQL: external (${status.externalSource})`);
      else if (status.binariesReady) console.log(`  [INFO] PostgreSQL: binaries ready; cluster ${status.running ? `running on port ${status.port}` : status.initialized ? "initialized" : "uninitialized"}`);
      else if (!prefetchPg) console.log("  [INFO] PostgreSQL: runtime provisioning deferred.");
    }
  } catch (err) {
    if (initPgRequested) {
      console.error("  [FAIL] PostgreSQL initialization failed:", err.message);
      process.exitCode = 1;
      throw err;
    }
    console.log("  [WARN] PostgreSQL runtime is not ready:", err.message);
    console.log("  [INFO] Retry with setup --init-pg before opening the client.");
  }

  try {
    const { autoStartWeb } = await import('./dashboard/runtime.js');
    const panel = await autoStartWeb();
    if (!panel.skipped) console.log(`  [OK] Memory panel: ${panel.url}`);
  } catch (error) { console.log(`  [WARN] Memory panel: ${error.message}. Retry with memory-plugin web.`); }
  console.log(`\nSetup complete. Configured ${configuredCount} environment(s).\n`);
}

// Read the value following --flag, or null when absent / followed by another flag.
function flagValue(args, flag) {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return null;
  const value = args[idx + 1];
  if (value.startsWith("--")) return null;
  return value;
}


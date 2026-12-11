import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os, { tmpdir } from "node:os";
import path, { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

function resolveDefaultPgBinDir() {
  if (process.env.MEMORY_PG_BIN_DIR) return path.resolve(process.env.MEMORY_PG_BIN_DIR);
  const legacyDir = path.join(os.homedir(), ".config", "opencode", "memory", "runtime", "postgres");
  if (existsSync(legacyDir)) return legacyDir;
  if (process.platform === "win32") {
    const appData = process.env.LOCALAPPDATA || process.env.APPDATA || path.join(os.homedir(), "AppData", "Local");
    return path.join(appData, "opencode", "memory", "runtime", "postgres");
  }
  const configHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(configHome, "opencode", "memory", "runtime", "postgres");
}

const testSuites = [
  // --- 1. UNIT TESTS ---
  { category: "Unit", name: "package_policy", file: "tests/unit/package_policy.test.js" },
  { category: "Unit", name: "sqlite_bindings", file: "tests/unit/sqlite_bindings.test.js" },
  { category: "Unit", name: "fact_format", file: "tests/unit/fact_format.test.js" },
  { category: "Unit", name: "identity", file: "tests/unit/identity.test.js" },
  { category: "Unit", name: "background_launch", file: "tests/unit/background_launch.test.js" },
  { category: "Unit", name: "web_startup", file: "tests/unit/web_startup.test.js" },
  { category: "Unit", name: "codex_compat", file: "tests/unit/codex_compat.test.js" },
  { category: "Unit", name: "prompt_manager", file: "tests/unit/prompt_manager.test.js" },
  { category: "Unit", name: "client_cli", file: "tests/unit/client_cli.test.js" },
  { category: "Unit", name: "uninstall", file: "tests/unit/uninstall.test.js" },
  { category: "Unit", name: "persona_migration", file: "tests/unit/persona_migration.test.js" },
  { category: "Unit", name: "dev_link", file: "tests/unit/dev_link.test.js" },
  { category: "Unit", name: "opencode_memory_context", file: "tests/unit/opencode_memory_context.test.js" },
  { category: "Unit", name: "session_hook", file: "tests/unit/session_hook.test.js" },
  { category: "Unit", name: "rag_integrity", file: "tests/unit/rag_integrity.test.js" },
  { category: "Unit", name: "rag_memory_notes", file: "tests/unit/rag_memory_notes.test.js" },
  { category: "Unit", name: "project_identity", file: "tests/unit/project_identity.test.js" },
  { category: "Unit", name: "notebook_targeting", file: "tests/unit/notebook_targeting.test.js" },
  { category: "Unit", name: "recall_window", file: "tests/unit/recall_window.test.js" },
  { category: "Unit", name: "long_fact_hint", file: "tests/unit/long_fact_hint.test.js" },
  { category: "Unit", name: "unit_audit_fixes", file: "tests/unit/unit_audit_fixes.test.js" },
  { category: "Unit", name: "benchmark_report", file: "tests/unit/benchmark_report.test.js" },
  { category: "Unit", name: "chunker", file: "tests/unit/chunker.test.js" },
  { category: "Unit", name: "policy_retrieval", file: "tests/unit/policy_retrieval.test.js" },
  { category: "Unit", name: "spreadsheet_parser", file: "tests/unit/spreadsheet_parser.test.js" },
  { category: "Unit", name: "model_control", file: "tests/unit/model_control.test.js" },
  { category: "Unit", name: "resources", file: "tests/unit/resources.test.js" },
  { category: "Unit", name: "resources_ui", file: "tests/unit/resources_ui.test.js" },
  { category: "Unit", name: "dashboard_i18n", file: "tests/unit/dashboard_i18n.test.js" },
  { category: "Unit", name: "notebook_filters", file: "tests/unit/notebook_filters.test.js" },

  // --- 2. INTEGRATION TESTS ---
  { category: "Integration", name: "pg_runtime", file: "tests/integration/pg_runtime.test.js", ownPgRuntime: true },
  { category: "Integration", name: "pg_database", file: "tests/integration/pg_database.test.js" },
  { category: "Integration", name: "pg_core_cutover", file: "tests/integration/pg_core_cutover.test.js" },
  { category: "Integration", name: "pg_services_and_snapshots", file: "tests/integration/pg_services_and_snapshots.test.js" },
  { category: "Integration", name: "pg_migration_and_real_snapshot", file: "tests/integration/pg_migration_and_real_snapshot.test.js" },
  { category: "Integration", name: "pg_multiprocess_stress", file: "tests/integration/pg_multiprocess_stress.test.js", ownPgRuntime: true },
  { category: "Integration", name: "marketplace", file: "tests/integration/marketplace.test.js" },
  { category: "Integration", name: "dashboard", file: "tests/integration/dashboard.test.js" },
  { category: "Integration", name: "notebook_collection", file: "tests/integration/notebook_collection.test.js" },
  { category: "Integration", name: "notebook_tui", file: "tests/integration/notebook_tui.test.js" },
  { category: "Integration", name: "directive_transfer", file: "tests/integration/directive_transfer.test.js" },
  { category: "Integration", name: "persona_preview", file: "tests/integration/persona_preview.test.js" },
  { category: "Integration", name: "persona_delivery", file: "tests/integration/persona_delivery.test.js" },
  { category: "Integration", name: "prompt_service", file: "tests/integration/prompt_service.test.js" },
  { category: "Integration", name: "maintenance", file: "tests/integration/maintenance.test.js" },
  { category: "Integration", name: "rag_maintenance", file: "tests/integration/rag_maintenance.test.js" },
  { category: "Integration", name: "diagnostics", file: "tests/integration/diagnostics.test.js" },
  { category: "Integration", name: "uninstall_service", file: "tests/integration/uninstall_service.test.js" },
  { category: "Integration", name: "client_service", file: "tests/integration/client_service.test.js" },
  { category: "Integration", name: "settings", file: "tests/integration/settings.test.js" },
  { category: "Integration", name: "models", file: "tests/integration/models.test.js" },
  { category: "Integration", name: "resources", file: "tests/integration/resources.test.js" },
  { category: "Integration", name: "project_service", file: "tests/integration/project_service.test.js" },
  { category: "Integration", name: "project_registration", file: "tests/integration/project_registration.test.js" },
  { category: "Integration", name: "knowledge_service", file: "tests/integration/knowledge_service.test.js" },
  { category: "Integration", name: "knowledge_audit", file: "tests/integration/knowledge_audit.test.js" },
  { category: "Integration", name: "knowledge_history", file: "tests/integration/knowledge_history.test.js" },
  { category: "Integration", name: "knowledge_review", file: "tests/integration/knowledge_review.test.js" },
  { category: "Integration", name: "knowledge_links", file: "tests/integration/knowledge_links.test.js" },
  { category: "Integration", name: "knowledge_content", file: "tests/integration/knowledge_content.test.js" },
  { category: "Integration", name: "knowledge_removal", file: "tests/integration/knowledge_removal.test.js" },
  { category: "Integration", name: "knowledge_graph", file: "tests/integration/knowledge_graph.test.js" },
  { category: "Integration", name: "knowledge_search", file: "tests/integration/knowledge_search.test.js" },
  { category: "Integration", name: "web_commands", file: "tests/integration/web_commands.test.js" },
  { category: "Integration", name: "web_runtime", file: "tests/integration/web_runtime.test.js" },
  { category: "Integration", name: "web_orphan", file: "tests/integration/web_orphan.test.js" },
  { category: "Integration", name: "cloud_snapshots", file: "tests/integration/cloud_snapshots.test.js" },
  { category: "Integration", name: "expanded_features", file: "tests/integration/expanded_features.test.js" },
  { category: "Integration", name: "docx_ingestion", file: "tests/integration/docx_ingestion.test.js" },
  { category: "Integration", name: "memory_verification", file: "tests/integration/memory_verification.test.js" },
  { category: "Integration", name: "mcp_tools", file: "tests/integration/mcp_tools.test.js" },
  { category: "Integration", name: "persona_sync", file: "tests/integration/persona_sync.test.js" },
  { category: "Integration", name: "codex_mcp_smoke", file: "tests/integration/codex_mcp_smoke.test.js" },
  { category: "Integration", name: "storage_mode_migration", file: "tests/integration/storage_mode_migration.test.js" },
  { category: "Integration", name: "rag_mcp_tools", file: "tests/integration/rag_mcp_tools.test.js" },
  { category: "Integration", name: "rag_memory_notes", file: "tests/integration/rag_memory_notes.test.js" },
  { category: "Integration", name: "rag_memory_notes_mcp", file: "tests/integration/rag_memory_notes_mcp.test.js" },
  { category: "Integration", name: "only_cloud_migration", file: "tests/integration/only_cloud_migration.test.js" },
  { category: "Integration", name: "rag_deletion", file: "tests/integration/rag_deletion.test.js" },

  // --- 3. CLOUD TESTS ---
  { category: "Cloud", name: "phase1_cloud", file: "tests/cloud/phase1_cloud.test.js" },
];

async function main() {
  console.log("=================================================");
  console.log("   MEMORY PLUGIN UNIFIED TEST SUITE RUNNER       ");
  console.log("=================================================\n");

  const startTime = Date.now();
  const binDir = resolveDefaultPgBinDir();
  const runnerPgRoot = mkdtempSync(join(tmpdir(), "memory-test-pg-"));
  const runnerPgMemory = join(runnerPgRoot, "memory");

  const prevMemoryDir = process.env.MEMORY_DIR;
  const prevBinDir = process.env.MEMORY_PG_BIN_DIR;
  const prevPgUrl = process.env.MEMORY_POSTGRES_URL;
  process.env.MEMORY_DIR = runnerPgMemory;
  process.env.MEMORY_PG_BIN_DIR = binDir;
  process.env.MEMORY_DISABLE_PERSONA_SYNC = "1";
  process.env.MEMORY_DISABLE_BACKGROUND_SYNC = "1";
  process.env.MEMORY_DISABLE_WEB_AUTOSTART = "1";
  delete process.env.MEMORY_POSTGRES_URL;

  let stopPgRuntimeFn = null;
  let startedSharedPg = false;
  let sharedTestUrl = process.env.MEMORY_PG_TEST_URL?.trim() || "";

  try {
    if (!sharedTestUrl) {
      const pgRuntime = await import("../mcp-server/db/pg_runtime.js");
      stopPgRuntimeFn = pgRuntime.stopPgRuntime;
      const runtime = await pgRuntime.ensurePgRunning({ memoryDir: runnerPgMemory, binDir });
      sharedTestUrl = runtime.connectionString;
      startedSharedPg = true;
      console.log(`Shared disposable PostgreSQL ready on ${runtime.host}:${runtime.port} (pid=${runtime.pid})`);
    } else {
      console.log("Using caller-provided MEMORY_PG_TEST_URL for shared PostgreSQL test cluster");
    }

    let currentCategory = "";
    for (const suite of testSuites) {
      if (suite.category !== currentCategory) {
        currentCategory = suite.category;
        console.log(`\nRunning ${currentCategory} Test Suite...`);
      }

      const filePath = join(ROOT, suite.file);
      const sandbox = mkdtempSync(join(tmpdir(), "memory-suite-"));
      const childEnv = {
        ...process.env,
        TMPDIR: sandbox,
        TMP: sandbox,
        TEMP: sandbox,
        MEMORY_DIR: join(sandbox, "memory"),
        OPENCODE_CONFIG_DIR: join(sandbox, "opencode"),
        MEMORY_WEB_STARTUP_DIR: join(sandbox, "startup"),
        MEMORY_PG_BIN_DIR: binDir,
        MEMORY_DISABLE_PERSONA_SYNC: "1",
        MEMORY_DISABLE_BACKGROUND_SYNC: "1",
        MEMORY_DISABLE_WEB_AUTOSTART: "1",
      };
      delete childEnv.MEMORY_POSTGRES_URL;
      if (suite.ownPgRuntime) {
        delete childEnv.MEMORY_PG_TEST_URL;
      } else {
        childEnv.MEMORY_PG_TEST_URL = sharedTestUrl;
      }

      try {
        execFileSync(process.execPath, [filePath], {
          stdio: "inherit",
          env: childEnv,
        });
      } catch {
        console.error(`\nTEST SUITE FAILED: ${suite.name} (${suite.file})`);
        process.exitCode = 1;
        return;
      } finally {
        rmSync(sandbox, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 });
      }
    }

    const duration = ((Date.now() - startTime) / 1000).toFixed(2);
    console.log("\n=================================================");
    console.log(`ALL TEST SUITES PASSED IN ${duration}s!`);
    console.log("=================================================\n");
  } finally {
    if (startedSharedPg && stopPgRuntimeFn) {
      await stopPgRuntimeFn({ memoryDir: runnerPgMemory, binDir }).catch(() => {});
    }
    try {
      rmSync(runnerPgRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {}
    if (prevMemoryDir === undefined) delete process.env.MEMORY_DIR;
    else process.env.MEMORY_DIR = prevMemoryDir;
    if (prevBinDir === undefined) delete process.env.MEMORY_PG_BIN_DIR;
    else process.env.MEMORY_PG_BIN_DIR = prevBinDir;
    if (prevPgUrl === undefined) delete process.env.MEMORY_POSTGRES_URL;
    else process.env.MEMORY_POSTGRES_URL = prevPgUrl;
  }
}

main();

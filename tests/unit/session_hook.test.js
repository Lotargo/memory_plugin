import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, unlinkSync, writeFileSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tempDir = mkdtempSync(join(tmpdir(), "memory-session-hook-test-"));
const memoryDir = join(tempDir, "memory");
const workspaceDir = join(tempDir, "workspace");
mkdirSync(memoryDir, { recursive: true });
mkdirSync(workspaceDir, { recursive: true });

process.env.MEMORY_DIR = memoryDir;
process.env.MEMORY_WEB_AUTOSTART = "0";

writeFileSync(
  join(memoryDir, "global.md"),
  [
    "# Global Memory",
    "- [2026-12-01 10:00] Always keep responses concise <!-- kind:directive id:d_test1 -->",
    "- [2026-12-01 10:05] User prefers PostgreSQL <!-- id:f_test1 -->",
  ].join("\n") + "\n",
  "utf-8"
);

const { buildSessionStartContext, formatHookOutput } = await import("../../mcp-server/context/session_hook.js");

try {
  const agyContext = await buildSessionStartContext({ cwd: workspaceDir, client: "antigravity" });
  assert.ok(agyContext.includes("<MEMORY>"), "should wrap output in <MEMORY>");
  assert.ok(agyContext.includes("Do NOT call `recall` merely to initialize this Antigravity session"));
  assert.ok(agyContext.includes("outside a Git repository"), "should report no-git status");
  assert.ok(agyContext.includes("Always keep responses concise"), "should include global directive");
  assert.ok(agyContext.includes("User prefers PostgreSQL"), "should include global fact");
  assert.ok(agyContext.includes("MEMORY ROUTING DIRECTIVE:"), "should include routing policy");

  const agyPayload = formatHookOutput({ client: "antigravity", context: agyContext });
  assert.equal(agyPayload.injectSteps?.[0]?.systemMessage?.systemMessage, agyContext);

  const codexContext = await buildSessionStartContext({ cwd: workspaceDir, client: "codex", toolNamespace: "memory" });
  assert.ok(codexContext.includes("Do NOT call `recall` merely to initialize this Codex session"));
  assert.ok(codexContext.includes("Use the memory plugin MCP tools"));

  const codexPayload = formatHookOutput({ client: "codex", context: codexContext });
  assert.equal(codexPayload.hookSpecificOutput?.hookEventName, "SessionStart");
  assert.equal(codexPayload.hookSpecificOutput?.additionalContext, codexContext);

  const configPath = join(memoryDir, "config.json");
  assert.equal(existsSync(configPath), false, "reading memory does not create config");

  const journal = join(memoryDir, ".knowledge-journal.json");
  writeFileSync(journal, "pending test journal");
  const pending = await buildSessionStartContext({ cwd: workspaceDir, client: "codex" });
  assert.doesNotMatch(pending, /User prefers PostgreSQL/);
  assert.equal(readFileSync(journal, "utf8"), "pending test journal");
  assert.equal(existsSync(configPath), false);
  unlinkSync(journal);

  execFileSync("git", ["init", "-q", workspaceDir]);
  execFileSync("git", ["-C", workspaceDir, "remote", "add", "origin", "https://example.test/team/session-hook.git"]);
  const { bustIdentityCache, upsertIdentity } = await import("../../mcp-server/identity.js");
  bustIdentityCache();
  const testUrl = process.env.MEMORY_PG_TEST_URL;
  if (testUrl) {
    const { default: pg } = await import("pg");
    const { resolveSchemaName } = await import("../../mcp-server/db/pg_database.js");
    const { getDatabase, closeDatabase } = await import("../../mcp-server/db/database.js");
    const client = new pg.Client({ connectionString: testUrl });
    const schema = resolveSchemaName(memoryDir);
    async function schemaExists() {
      const { rowCount } = await client.query("SELECT 1 FROM pg_namespace WHERE nspname = $1", [schema]);
      return rowCount > 0;
    }

    try {
      await client.connect();
      assert.equal(await schemaExists(), false);
      const uninitialized = await buildSessionStartContext({ cwd: workspaceDir, client: "codex" });
      assert.match(uninitialized, /User prefers PostgreSQL/);
      assert.doesNotMatch(uninitialized, /Project identity is (UNLINKED|already verified)/);
      assert.equal(existsSync(configPath), false);
      assert.equal(await schemaExists(), false, "SessionStart must not bootstrap the project schema");

      const db = await getDatabase();
      const unlinked = await buildSessionStartContext({ cwd: workspaceDir, client: "codex" });
      assert.match(unlinked, /Project identity is UNLINKED/);
      await upsertIdentity(db, {
        key: "git:example.test/team/session-hook",
        name: "session-hook",
        primaryRemote: "example.test/team/session-hook",
      });
      const linked = await buildSessionStartContext({ cwd: workspaceDir, client: "codex" });
      assert.match(linked, /Project identity is already verified/);
    } finally {
      await client.end();
      await closeDatabase();
    }
  }

  console.log("✅ SESSION HOOK UNIT TESTS PASSED!");
} finally {
  rmSync(tempDir, { recursive: true, force: true });
}

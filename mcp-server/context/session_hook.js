import { resolve } from "node:path";
import { GLOBAL_KEY, readMemory } from "../memory.js";
import { resolveProjectIdentity } from "../identity.js";
import { buildMemoryContext, withMemoryRoutingPolicy } from "./opencode_context.js";

const CLIENT_LABELS = {
  antigravity: "Antigravity",
  codex: "Codex",
  claude: "Claude Code",
  opencode: "OpenCode",
};

const DEFAULT_PROJECT_INJECT_LIMIT = 10;

async function resolveIdentityStatus(identity) {
  if (!identity) {
    return { status: "no-git", summary: "" };
  }
  const summary = identity.primaryRemote
    ? `${identity.key} | remote: ${identity.primaryRemote}`
    : identity.key;

  try {
    const { readExistingPg } = await import("../db/pg_database.js");
    const linked = await readExistingPg(async (db) => Boolean(
      await db.get("SELECT 1 FROM project_identities WHERE key = $1", [identity.key])
    ));
    if (linked !== null) return { status: linked ? "linked" : "unlinked", summary };
  } catch {
    // The registry can be unavailable or awaiting initialization.
  }
  return { status: "unknown", summary };
}

export async function buildSessionStartContext({ cwd = process.cwd(), client = "antigravity", toolNamespace = "" } = {}) {
  const resolvedCwd = resolve(cwd || process.cwd());
  const clientName = CLIENT_LABELS[String(client).toLowerCase()] || client;

  let identity = null;
  try {
    identity = await resolveProjectIdentity(resolvedCwd);
  } catch {
    identity = null;
  }

  const projectKey = identity?.key || null;
  const [globalFacts, projectFacts, identityInfo] = await Promise.all([
    readMemory(GLOBAL_KEY, { readOnly: true }).catch(() => []),
    projectKey ? readMemory(projectKey, { readOnly: true }).catch(() => []) : Promise.resolve([]),
    resolveIdentityStatus(identity),
  ]);

  const raw = buildMemoryContext(
    globalFacts,
    projectFacts,
    projectKey,
    null,
    Date.now(),
    {
      clientName,
      identityStatus: identityInfo.status,
      identitySummary: identityInfo.summary,
      cwd: resolvedCwd,
      toolNamespace,
      globalLimit: null,
      projectLimit: DEFAULT_PROJECT_INJECT_LIMIT,
    }
  );

  return withMemoryRoutingPolicy(raw);
}

export function formatHookOutput({ client = "antigravity", context }) {
  const normalized = String(client).toLowerCase();
  if (normalized === "antigravity") {
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: context,
          },
        },
      ],
    };
  }
  return {
    hookSpecificOutput: {
      hookEventName: "SessionStart",
      additionalContext: context,
    },
  };
}

async function readStdinJson(limitBytes = 100000) {
  if (process.stdin.isTTY) return {};
  let input = "";
  for await (const chunk of process.stdin) {
    input += chunk;
    if (input.length > limitBytes) {
      throw new Error("Hook input is too large");
    }
  }
  const trimmed = input.trim();
  if (!trimmed) return {};
  return JSON.parse(trimmed);
}

export async function runSessionHookCli(args = []) {
  const clientIdx = args.indexOf("--client");
  const client = clientIdx !== -1 && args[clientIdx + 1] ? args[clientIdx + 1] : "antigravity";
  const payload = await readStdinJson();
  const rawCwd =
    payload.cwd ||
    (Array.isArray(payload.workspacePaths) && payload.workspacePaths[0]) ||
    process.cwd();
  const context = await buildSessionStartContext({
    cwd: rawCwd,
    client,
  });
  process.stdout.write(`${JSON.stringify(formatHookOutput({ client, context }))}\n`);
}

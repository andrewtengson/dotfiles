/**
 * Opt-in MCP servers: servers that connect only in the sessions that ask for them.
 *
 * Servers under `mcpServers` in mcp.json connect in every session, and enabling one
 * through /mcp is saved to the file. This extension reads a second top-level key,
 * `optInMcpServers`, in the same mcp.json. Pi's MCP loader ignores that key, so its
 * servers never start on their own. The extension registers them on request with
 * pi.registerMcpServer(), whose registrations last for the current process only.
 *
 *   pi --mcp ops-agent-nonprod             connect one server for this session
 *   pi --mcp ops-agent-nonprod,ops-agent-prod
 *   /mcp-on <name...>                       connect servers mid-session (Tab completes)
 *   /mcp-off <name...|all>                  disconnect them
 *   /mcp-on, /mcp-off                       list opt-in servers and their state
 *
 * Entries use the `mcpServers` shape. An opt-in name that `mcpServers` also defines
 * is skipped, because pi lets the mcp.json entry win over a registered server.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type ExtensionAPI,
  type ExtensionContext,
  getAgentDir,
  type McpServerConfig,
} from "@earendil-works/pi-coding-agent";
import {
  type Catalog,
  type CompletionCandidate,
  completeNames,
  OPT_IN_KEY,
  parseCatalog,
  parseServerNames,
  resolveServers,
} from "./lib/mcp-optin.js";

const FLAG = "mcp";

type Level = "info" | "warning" | "error";

interface LoadedCatalog {
  servers: Catalog;
  conflicts: string[];
}

function report(ctx: ExtensionContext, message: string, level: Level): void {
  if (ctx.hasUI) {
    ctx.ui.notify(message, level);
  } else if (level !== "info") {
    console.error(`mcp-optin: ${message}`);
  }
}

function describe(config: Record<string, unknown>): string | undefined {
  return typeof config.description === "string"
    ? config.description
    : undefined;
}

export default function (pi: ExtensionAPI) {
  const configPath = join(getAgentDir(), "mcp.json");
  // Servers this extension registered in this process. /reload re-runs the
  // factory and clears it; the --mcp servers are registered again then.
  const active = new Set<string>();

  pi.registerFlag(FLAG, {
    description: `Connect MCP servers from ${OPT_IN_KEY} in mcp.json for this session (comma-separated names)`,
    type: "string",
  });

  // Read on every use so edits to mcp.json apply without /reload.
  function readCatalog(): LoadedCatalog | { error: string } {
    let text: string;
    try {
      text = readFileSync(configPath, "utf-8");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return { servers: {}, conflicts: [] };
      return { error: `cannot read ${configPath}: ${(err as Error).message}` };
    }
    const parsed = parseCatalog(text);
    return "error" in parsed
      ? { error: `${configPath}: ${parsed.error}` }
      : parsed;
  }

  function loadCatalog(ctx: ExtensionContext): LoadedCatalog | undefined {
    const loaded = readCatalog();
    if ("error" in loaded) {
      report(ctx, loaded.error, "error");
      return undefined;
    }
    return loaded;
  }

  function enable(names: readonly string[], ctx: ExtensionContext): void {
    if (names.length === 0) return;
    const catalog = loadCatalog(ctx);
    if (!catalog) return;
    const { found, missing } = resolveServers(names, catalog.servers);
    if (missing.length > 0) {
      const known = Object.keys(catalog.servers).join(", ") || "none";
      report(
        ctx,
        `not in ${OPT_IN_KEY}: ${missing.join(", ")} (known: ${known})`,
        "error",
      );
    }
    const connected: string[] = [];
    for (const { name, config } of found) {
      if (catalog.conflicts.includes(name)) {
        report(
          ctx,
          `"${name}" is also under mcpServers in mcp.json, which takes precedence; rename one of them`,
          "error",
        );
        continue;
      }
      try {
        // registerMcpServer validates the entry and throws on an invalid one.
        pi.registerMcpServer(name, config as unknown as McpServerConfig);
        active.add(name);
        connected.push(name);
      } catch (err) {
        report(
          ctx,
          `cannot register "${name}": ${(err as Error).message}`,
          "error",
        );
      }
    }
    if (connected.length > 0) {
      report(ctx, `MCP connecting: ${connected.join(", ")}`, "info");
    }
  }

  function disable(names: readonly string[], ctx: ExtensionContext): void {
    const targets = names.includes("all") ? [...active] : names;
    const stopped: string[] = [];
    for (const name of targets) {
      if (!active.has(name)) {
        report(ctx, `"${name}" was not enabled by --mcp or /mcp-on`, "warning");
        continue;
      }
      pi.unregisterMcpServer(name);
      active.delete(name);
      stopped.push(name);
    }
    if (stopped.length > 0) {
      report(ctx, `MCP disconnected: ${stopped.join(", ")}`, "info");
    }
  }

  function showState(ctx: ExtensionContext): void {
    const catalog = loadCatalog(ctx);
    if (!catalog) return;
    const names = Object.keys(catalog.servers);
    if (names.length === 0) {
      report(ctx, `No servers under ${OPT_IN_KEY} in ${configPath}`, "info");
      return;
    }
    const lines = names.map(
      (name) => `${active.has(name) ? "on " : "off"}  ${name}`,
    );
    report(ctx, `Opt-in MCP servers:\n${lines.join("\n")}`, "info");
  }

  // Completions get no context, so errors here just mean no suggestions.
  function candidates(
    filter: (name: string) => boolean,
  ): CompletionCandidate[] {
    const loaded = readCatalog();
    if ("error" in loaded) return [];
    return Object.entries(loaded.servers)
      .filter(([name]) => !loaded.conflicts.includes(name) && filter(name))
      .map(([name, config]) => ({ name, description: describe(config) }));
  }

  pi.on("session_start", (_event, ctx) => {
    // session_start also fires on /new, /resume and /fork in the same process;
    // servers registered earlier stay connected, so skip them.
    const requested = parseServerNames(pi.getFlag(FLAG));
    enable(
      requested.filter((name) => !active.has(name)),
      ctx,
    );
  });

  pi.registerCommand("mcp-on", {
    description: `Connect MCP servers from ${OPT_IN_KEY} for this session; no args lists them`,
    getArgumentCompletions: (prefix) =>
      completeNames(
        prefix,
        candidates((name) => !active.has(name)),
      ),
    handler: async (args, ctx) => {
      const names = parseServerNames(args);
      if (names.length === 0) {
        showState(ctx);
        return;
      }
      enable(names, ctx);
    },
  });

  pi.registerCommand("mcp-off", {
    description:
      "Disconnect MCP servers enabled with --mcp or /mcp-on (names or all)",
    getArgumentCompletions: (prefix) =>
      completeNames(prefix, [
        { name: "all", description: "Every server enabled in this session" },
        ...candidates((name) => active.has(name)),
      ]),
    handler: async (args, ctx) => {
      const names = parseServerNames(args);
      if (names.length === 0) {
        showState(ctx);
        return;
      }
      disable(names, ctx);
    },
  });
}

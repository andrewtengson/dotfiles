/**
 * Pure helpers for the mcp-optin extension: parse the --mcp flag value, read
 * the opt-in servers from mcp.json, match requested names, and build slash
 * command completions. Config validation itself is left to
 * pi.registerMcpServer(), which throws on an invalid entry.
 */

/**
 * Top-level mcp.json key holding servers that connect only on request. Pi's
 * loader reads `mcpServers` and ignores other top-level keys, so these never
 * start on their own.
 */
export const OPT_IN_KEY = "optInMcpServers";

export type ServerConfig = Record<string, unknown>;
export type Catalog = Record<string, ServerConfig>;

export interface ResolvedServer {
  name: string;
  config: ServerConfig;
}

export interface CompletionCandidate {
  name: string;
  description?: string;
}

export interface CompletionItem {
  value: string;
  label: string;
  description?: string;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Pi's server identity: names differing only in `-` and `_` are one server. */
function namespaceOf(name: string): string {
  return name.replace(/-/g, "_");
}

/** Server names from a `--mcp a,b` value. A bare `--mcp` arrives as `true`. */
export function parseServerNames(
  value: string | boolean | undefined,
): string[] {
  if (typeof value !== "string") return [];
  const names = value.split(/[\s,]+/).filter((name) => name.length > 0);
  return [...new Set(names)];
}

/**
 * The opt-in servers of an mcp.json file. `conflicts` lists opt-in names that
 * `mcpServers` also defines: pi lets the mcp.json entry win over a registered
 * server, even a disabled one, so registering them would do nothing.
 */
export function parseCatalog(
  text: string,
): { servers: Catalog; conflicts: string[] } | { error: string } {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (err) {
    return { error: `invalid JSON: ${(err as Error).message}` };
  }
  if (!isObject(data)) return { error: "expected a JSON object" };
  const servers = data[OPT_IN_KEY] ?? {};
  if (!isObject(servers))
    return { error: `expected an object at ${OPT_IN_KEY}` };
  for (const [name, config] of Object.entries(servers)) {
    if (!isObject(config))
      return { error: `server "${name}" must be an object` };
  }
  const always = isObject(data.mcpServers) ? Object.keys(data.mcpServers) : [];
  const alwaysIds = new Set(always.map(namespaceOf));
  const conflicts = Object.keys(servers).filter((name) =>
    alwaysIds.has(namespaceOf(name)),
  );
  return { servers: servers as Catalog, conflicts };
}

/** Requested names split into catalog entries and names the catalog lacks. */
export function resolveServers(
  names: readonly string[],
  catalog: Catalog,
): { found: ResolvedServer[]; missing: string[] } {
  const found: ResolvedServer[] = [];
  const missing: string[] = [];
  for (const name of names) {
    if (Object.hasOwn(catalog, name)) {
      found.push({ name, config: catalog[name] });
    } else {
      missing.push(name);
    }
  }
  return { found, missing };
}

/**
 * Completions for a space-separated list of names: completes the last word,
 * keeps the words before it, and skips names already typed.
 */
export function completeNames(
  prefix: string,
  candidates: readonly CompletionCandidate[],
): CompletionItem[] | null {
  const head = prefix.slice(0, prefix.lastIndexOf(" ") + 1);
  const last = prefix.slice(head.length);
  const typed = new Set(head.split(" ").filter((word) => word.length > 0));
  const items = candidates
    .filter(({ name }) => name.startsWith(last) && !typed.has(name))
    .map(({ name, description }) => ({
      value: head + name,
      label: name,
      ...(description ? { description } : {}),
    }));
  return items.length > 0 ? items : null;
}

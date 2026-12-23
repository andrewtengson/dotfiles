import { describe, expect, test } from "bun:test";
import {
  completeNames,
  OPT_IN_KEY,
  parseCatalog,
  parseServerNames,
  resolveServers,
} from "../extensions/mcp-optin/config.js";

describe("parseServerNames", () => {
  test("returns nothing when the flag is absent", () => {
    expect(parseServerNames(undefined)).toEqual([]);
  });

  test("returns nothing for a bare flag without a value", () => {
    expect(parseServerNames(true)).toEqual([]);
  });

  test("splits on commas and whitespace, trims, and drops duplicates", () => {
    expect(parseServerNames(" a, b  c,a ,")).toEqual(["a", "b", "c"]);
  });
});

describe("parseCatalog", () => {
  test("reads opt-in servers from their own key in mcp.json", () => {
    const text = JSON.stringify({
      mcpServers: { always: { command: "x" } },
      [OPT_IN_KEY]: { one: { command: "uvx", args: ["x"] } },
    });
    expect(parseCatalog(text)).toEqual({
      servers: { one: { command: "uvx", args: ["x"] } },
      conflicts: [],
    });
  });

  test("treats a file without opt-in servers as an empty catalog", () => {
    expect(parseCatalog('{"mcpServers":{}}')).toEqual({
      servers: {},
      conflicts: [],
    });
  });

  test("reports opt-in names that mcpServers also defines, as pi matches them", () => {
    // Pi treats names differing only in - and _ as the same server.
    const text = JSON.stringify({
      mcpServers: { "ops-agent": { command: "x" }, other: { command: "y" } },
      [OPT_IN_KEY]: { ops_agent: { command: "z" }, fresh: { command: "w" } },
    });
    const result = parseCatalog(text);
    expect("conflicts" in result && result.conflicts).toEqual(["ops_agent"]);
  });

  test("reports invalid JSON", () => {
    const result = parseCatalog("{");
    expect("error" in result && result.error).toContain("invalid JSON");
  });

  test("reports a non-object opt-in key", () => {
    expect(parseCatalog(`{"${OPT_IN_KEY}":[]}`)).toEqual({
      error: `expected an object at ${OPT_IN_KEY}`,
    });
  });

  test("reports a server entry that is not an object", () => {
    expect(parseCatalog(`{"${OPT_IN_KEY}":{"bad":"x"}}`)).toEqual({
      error: 'server "bad" must be an object',
    });
  });
});

describe("resolveServers", () => {
  const catalog = { a: { command: "a" }, b: { url: "https://b" } };

  test("splits requested names into known and unknown", () => {
    expect(resolveServers(["b", "zzz", "a"], catalog)).toEqual({
      found: [
        { name: "b", config: { url: "https://b" } },
        { name: "a", config: { command: "a" } },
      ],
      missing: ["zzz"],
    });
  });

  test("does not match inherited object keys", () => {
    expect(resolveServers(["toString"], catalog).missing).toEqual(["toString"]);
  });
});

describe("completeNames", () => {
  const candidates = [
    { name: "ops-agent-nonprod", description: "Non-production" },
    { name: "ops-agent-prod", description: "Production" },
    { name: "jira" },
  ];

  test("suggests every candidate for an empty prefix, with descriptions", () => {
    expect(completeNames("", candidates)).toEqual([
      {
        value: "ops-agent-nonprod",
        label: "ops-agent-nonprod",
        description: "Non-production",
      },
      {
        value: "ops-agent-prod",
        label: "ops-agent-prod",
        description: "Production",
      },
      { value: "jira", label: "jira" },
    ]);
  });

  test("filters by prefix", () => {
    const items = completeNames("ops-agent-p", candidates);
    expect(items?.map((item) => item.value)).toEqual(["ops-agent-prod"]);
  });

  test("completes only the last name and keeps the earlier ones", () => {
    const items = completeNames("jira ops-agent-n", candidates);
    expect(items?.map((item) => item.value)).toEqual([
      "jira ops-agent-nonprod",
    ]);
  });

  test("skips names already typed", () => {
    const items = completeNames("jira ", candidates);
    expect(items?.map((item) => item.label)).toEqual([
      "ops-agent-nonprod",
      "ops-agent-prod",
    ]);
  });

  test("returns null when nothing matches", () => {
    expect(completeNames("zzz", candidates)).toBeNull();
  });
});

import { describe, expect, mock, test } from "bun:test";
import { realpathSync } from "node:fs";
import { dirname } from "node:path";
import { renderBar } from "../extensions/usage/bar.js";

// Pi supplies pi-tui at runtime; resolve it from the installed host for tests.
const piExecutable = Bun.which("pi");
if (!piExecutable) throw new Error("Install Pi before running usage tests");
const hostDirectory = dirname(realpathSync(piExecutable));
const tui = await import(
  Bun.resolveSync("@earendil-works/pi-tui", hostDirectory)
);
mock.module("@earendil-works/pi-tui", () => tui);
const { fetchOpenCodeGoUsage, fetchOpenCodeZenUsage } = await import(
  "../extensions/usage/index.js"
);

describe("renderBar", () => {
  const theme = { fg: (_color: string, text: string) => text };

  test("renders no filled cells at 0% usage", () => {
    expect(renderBar(0, 12, theme)).toBe("\u2591".repeat(12));
  });
});

type Call = { url: string; auth: string | null };

function fakeFetch(
  status: number,
  body: unknown,
  calls: Call[] = [],
): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(input),
      auth: new Headers(init?.headers).get("authorization"),
    });
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;
}

describe("fetchOpenCodeGoUsage", () => {
  test("maps rolling, weekly and monthly windows", async () => {
    const calls: Call[] = [];
    // Mid-minute offset keeps the floored countdown stable while the test runs.
    const resetsAt = new Date(Date.now() + 2 * 3600_000 + 30_000).toISOString();
    const snapshot = await fetchOpenCodeGoUsage(
      "sk-go",
      fakeFetch(
        200,
        {
          usage: {
            rolling: { status: "ok", percent: 37, resetsAt },
            weekly: { status: "ok", percent: 59, resetsAt },
            monthly: { status: "rate-limited", percent: 100, resetsAt },
          },
        },
        calls,
      ),
    );
    expect(calls).toEqual([
      { url: "https://opencode.ai/zen/go/v1/usage", auth: "Bearer sk-go" },
    ]);
    expect(snapshot.error).toBeUndefined();
    expect(snapshot.windows.map((w) => [w.label, w.usedPercent])).toEqual([
      ["5h", 37],
      ["Week", 59],
      ["Month", 100],
    ]);
    expect(snapshot.windows[0]?.detail).toBe("resets 2h 0m");
    expect(snapshot.windows[2]?.detail).toContain("rate limited");
  });

  test("explains a workspace without Go", async () => {
    const snapshot = await fetchOpenCodeGoUsage(
      "sk-zen",
      fakeFetch(403, { error: { type: "EntitlementError" } }),
    );
    expect(snapshot.windows).toEqual([]);
    expect(snapshot.error).toBe("No OpenCode Go subscription on this key");
  });

  test("reports anonymous access without calling the API", async () => {
    const calls: Call[] = [];
    const snapshot = await fetchOpenCodeGoUsage(
      undefined,
      fakeFetch(200, {}, calls),
    );
    expect(calls).toEqual([]);
    expect(snapshot.error).toBe("Not logged in");
  });
});

describe("fetchOpenCodeZenUsage", () => {
  test("converts micro-cent balances to dollars", async () => {
    const calls: Call[] = [];
    const snapshot = await fetchOpenCodeZenUsage(
      "sk-read",
      fakeFetch(
        200,
        {
          billingMode: "prepaid",
          balanceMicroCents: "4250000000",
          availableMicroCents: "4250000000",
          creditLimitMicroCents: null,
        },
        calls,
      ),
    );
    expect(calls).toEqual([
      {
        url: "https://opencode.ai/console/api/billing/status",
        auth: "Bearer sk-read",
      },
    ]);
    expect(snapshot.windows).toEqual([
      { label: "Balance", usedPercent: 0, detail: "$42.50 available" },
    ]);
    expect(snapshot.plan).toBe("prepaid");
  });

  test("shows credit-limit consumption when the workspace has one", async () => {
    const snapshot = await fetchOpenCodeZenUsage(
      "sk-read",
      fakeFetch(200, {
        balanceMicroCents: "-2500000000",
        availableMicroCents: "7500000000",
        creditLimitMicroCents: "10000000000",
      }),
    );
    expect(snapshot.windows).toEqual([
      {
        label: "Credit",
        usedPercent: 25,
        detail: "$75.00 available, $100.00 limit",
      },
    ]);
  });

  test("explains the read-only key requirement on 403", async () => {
    const snapshot = await fetchOpenCodeZenUsage(
      "sk-default",
      fakeFetch(403, { _tag: "Forbidden" }),
    );
    expect(snapshot.error).toBe(
      "Key cannot read billing; set OPENCODE_READ_KEY to a Read only key",
    );
  });

  test("treats the public key as anonymous free access", async () => {
    const calls: Call[] = [];
    const snapshot = await fetchOpenCodeZenUsage(
      "public",
      fakeFetch(200, {}, calls),
    );
    expect(calls).toEqual([]);
    expect(snapshot.error).toBe("Anonymous free tier; no usage data");
  });
});

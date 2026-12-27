import { describe, expect, test } from "bun:test";
import { shouldAutoSummarize } from "../extensions/session-summary/policy.js";
import { resolveSummaryModel } from "../extensions/session-summary/resolve-model.js";

describe("shouldAutoSummarize", () => {
  test("skips automatic summaries without UI", () => {
    expect(shouldAutoSummarize({ hasUI: false })).toBe(false);
  });

  test("keeps automatic summaries for UI sessions", () => {
    expect(shouldAutoSummarize({ hasUI: true })).toBe(true);
  });
});

describe("resolveSummaryModel", () => {
  test("falls back to the current model for providers without a tier map", () => {
    const current = { provider: "opencode", id: "deepseek-v4.1-flash-free" };
    const result = resolveSummaryModel(current, () => {
      throw new Error("should not look up a tier model");
    });
    expect(result?.model).toBe(current);
    expect(result?.label).toBe("opencode/deepseek-v4.1-flash-free");
  });

  test("uses the fast tier model when the active provider has one", () => {
    const current = { provider: "anthropic", id: "claude-opus-5-5" };
    const fast = { provider: "anthropic", id: "claude-haiku-5-5" };
    const result = resolveSummaryModel(current, (provider, id) =>
      provider === "anthropic" && id === "claude-haiku-5-5" ? fast : undefined,
    );
    expect(result?.model).toBe(fast);
    expect(result?.label).toBe("anthropic/claude-haiku-5-5");
  });

  test("falls back to the current model when the fast tier is unavailable", () => {
    const current = { provider: "anthropic", id: "claude-opus-5-5" };
    const result = resolveSummaryModel(current, () => undefined);
    expect(result?.model).toBe(current);
    expect(result?.label).toBe("anthropic/claude-opus-5-5");
  });

  test("returns undefined without an active model", () => {
    expect(resolveSummaryModel(undefined, () => undefined)).toBeUndefined();
  });
});

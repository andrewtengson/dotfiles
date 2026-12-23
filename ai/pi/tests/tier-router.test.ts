import { describe, expect, test } from "bun:test";
import type { Message } from "@earendil-works/pi-ai";
import { type ProviderKey, TIER_MAP } from "../extensions/lib/model-tiers.js";
import {
  buildClassifierState,
  classifierFailureReason,
  decideTier,
  initialTierFromBranch,
  ROUTED_TIERS,
  readTierAnswer,
  TIER_QUESTION,
  tierForModel,
} from "../extensions/tier-router/routing.js";

function user(text: string): Message {
  return { role: "user", content: text, timestamp: 0 };
}

function assistant(text: string): Message {
  return {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "internal" },
      { type: "text", text },
    ],
    api: "anthropic-messages",
    provider: "kiro",
    model: "claude-opus-5-5",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: 0,
  } as Message;
}

describe("decideTier", () => {
  test("picks the most likely tier when there is no current tier", () => {
    expect(
      decideTier(undefined, { heavy: 0.2, default: 0.5, light: 0.3 }),
    ).toBe("default");
  });

  test("moves up when the higher tier reaches the threshold", () => {
    expect(
      decideTier("default", { heavy: 0.61, default: 0.22, light: 0.17 }),
    ).toBe("heavy");
  });

  test("stays when an upgrade is not confident enough", () => {
    expect(
      decideTier("default", { heavy: 0.56, default: 0.35, light: 0.09 }),
    ).toBe("default");
  });

  test("upgrades on the combined probability of stronger tiers", () => {
    // Neither stronger tier reaches the threshold alone, but together they do.
    expect(
      decideTier("light", { heavy: 0.29, default: 0.35, light: 0.36 }),
    ).toBe("default");
    expect(decideTier("light", { heavy: 0.4, default: 0.3, light: 0.3 })).toBe(
      "heavy",
    );
  });

  test("downgrades on the combined probability of weaker tiers", () => {
    // Follow-ups like "commit" split between default and light; together they leave heavy.
    expect(
      decideTier("heavy", { heavy: 0.28, default: 0.4, light: 0.32 }),
    ).toBe("default");
    expect(decideTier("heavy", { heavy: 0.1, default: 0.2, light: 0.7 })).toBe(
      "light",
    );
  });

  test("stays when a downgrade is not confident enough", () => {
    expect(
      decideTier("heavy", { heavy: 0.44, default: 0.5, light: 0.06 }),
    ).toBe("heavy");
    expect(
      decideTier("default", { heavy: 0.2, default: 0.25, light: 0.55 }),
    ).toBe("default");
  });

  test("ignores unknown or missing probabilities", () => {
    expect(decideTier("default", { other: 0.99 })).toBe("default");
    expect(decideTier(undefined, {})).toBe("default");
  });
});

describe("readTierAnswer", () => {
  test("returns probabilities from a choice answer", () => {
    const probs = { heavy: 0.1, default: 0.8, light: 0.1 };
    expect(
      readTierAnswer({
        stopReason: "stop",
        answers: {
          tier: {
            type: "choice",
            choice: "default",
            probabilities: probs,
            confidence: 0.7,
          },
        },
      }),
    ).toEqual(probs);
  });

  test("returns undefined for errors or unexpected answers", () => {
    expect(
      readTierAnswer({ stopReason: "error", answers: {} }),
    ).toBeUndefined();
    expect(
      readTierAnswer({
        stopReason: "stop",
        answers: { tier: { type: "bool", probability: 0.9 } },
      }),
    ).toBeUndefined();
  });
});

describe("buildClassifierState", () => {
  test("includes the prompt, recent user messages, and last assistant text only", () => {
    const messages: Message[] = [
      { role: "system", content: "system prompt" } as unknown as Message,
      user("first"),
      assistant("a1"),
      user("second"),
      assistant("a2"),
      user("third"),
      assistant("here is the plan"),
      user("do it"),
    ];
    const state = buildClassifierState(messages, "heavy");
    expect(state).toEqual({
      current_tier: "heavy",
      recent_user_messages: ["second", "third"],
      last_assistant_reply: "here is the plan",
      prompt: "do it",
    });
  });

  test("truncates long content and handles a fresh conversation", () => {
    const state = buildClassifierState([user("x".repeat(20_000))], undefined);
    expect(state.current_tier).toBe("none");
    expect(state.recent_user_messages).toEqual([]);
    expect(state.last_assistant_reply).toBe("");
    expect(String(state.prompt).length).toBe(8_000);
  });
});

describe("tierForModel", () => {
  test("maps each tier's model and thinking level back to that tier", () => {
    for (const provider of Object.keys(TIER_MAP) as ProviderKey[]) {
      const tiers = TIER_MAP[provider];
      for (const tier of ROUTED_TIERS) {
        const { modelId, thinkingLevel } = tiers[tier];
        expect(
          tierForModel(tiers, modelId, thinkingLevel),
          `${provider} ${tier}`,
        ).toBe(tier);
      }
      expect(tierForModel(tiers, "something-else", "high")).toBeUndefined();
    }
  });

  test("prefers default when a shared model has an unknown thinking level", () => {
    const tiers = TIER_MAP.kiro;
    expect(tierForModel(tiers, tiers.default.modelId, undefined)).toBe(
      "default",
    );
  });
});

describe("initialTierFromBranch", () => {
  const tiers = TIER_MAP.kiro;
  const heavy = tiers.heavy;
  const light = tiers.light;
  const STATE = "pi.virtual-model-state";
  const stateEntry = (provider: string, tier: string) => ({
    type: "custom",
    customType: STATE,
    data: { provider, modelId: "router", state: { tier } },
  });
  const reply = (
    provider: string,
    model: string,
    thinkingLevel: string,
    stopReason = "stop",
  ) => ({
    type: "message",
    message: { role: "assistant", provider, model, thinkingLevel, stopReason },
  });

  test("prefers the latest stored router state for this provider", () => {
    const branch = [
      stateEntry("kiro", "light"),
      stateEntry("kiro", "heavy"),
      stateEntry("xai", "light"),
      reply("kiro", light.modelId, light.thinkingLevel),
    ];
    expect(initialTierFromBranch(branch, "kiro", "router", STATE, tiers)).toBe(
      "heavy",
    );
  });

  test("falls back to the last successful reply from this provider", () => {
    const branch = [
      reply("kiro", heavy.modelId, heavy.thinkingLevel),
      reply("kiro", light.modelId, light.thinkingLevel, "error"),
      reply("xai", "grok-4.7", "low"),
    ];
    expect(initialTierFromBranch(branch, "kiro", "router", STATE, tiers)).toBe(
      "heavy",
    );
  });

  test("defaults when nothing on the branch identifies a tier", () => {
    expect(initialTierFromBranch([], "kiro", "router", STATE, tiers)).toBe(
      "default",
    );
    expect(
      initialTierFromBranch(
        [reply("kiro", "claude-haiku-4-5", "off")],
        "kiro",
        "router",
        STATE,
        tiers,
      ),
    ).toBe("default");
  });
});

describe("classifierFailureReason", () => {
  test("names a timeout instead of the generic abort text", () => {
    expect(classifierFailureReason("Request aborted", true, 3_000)).toBe(
      "classifier timed out after 3000ms",
    );
  });

  test("keeps the original error when the timeout did not fire", () => {
    expect(classifierFailureReason("HTTP 500", false, 3_000)).toBe("HTTP 500");
  });
});

describe("TIER_QUESTION", () => {
  test("routes investigation and review to heavy and git steps to light", () => {
    expect(TIER_QUESTION.criteria.heavy).toContain(
      "Investigating why something fails",
    );
    expect(TIER_QUESTION.criteria.heavy).toContain("reviewing code");
    expect(TIER_QUESTION.criteria.default).toContain("already known");
    expect(TIER_QUESTION.criteria.light).toContain("git commit/push/MR steps");
  });
});

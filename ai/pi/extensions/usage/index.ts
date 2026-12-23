/**
 * /usage - Show AI provider usage (Claude, Kiro, Gemini, Codex, xAI, OpenCode)
 */

import { execSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import {
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { renderBar } from "./bar.js";

// ============================================================================
// Types
// ============================================================================

interface RateWindow {
  label: string;
  usedPercent: number;
  detail?: string;
}

interface UsageSnapshot {
  provider: string;
  windows: RateWindow[];
  plan?: string;
  error?: string;
}

// ============================================================================
// Region helpers
// ============================================================================

const KIRO_API_REGIONS: Record<string, string> = {
  "ap-southeast-1": "us-east-1",
  "ap-southeast-2": "us-east-1",
  "ap-northeast-1": "us-east-1",
  "ap-south-1": "us-east-1",
  "us-west-1": "us-east-1",
  "us-west-2": "us-east-1",
  "us-east-2": "us-east-1",
  "eu-west-1": "eu-central-1",
  "eu-west-2": "eu-central-1",
  "eu-west-3": "eu-central-1",
  "eu-north-1": "eu-central-1",
  "eu-south-1": "eu-central-1",
  "eu-south-2": "eu-central-1",
  "eu-central-2": "eu-central-1",
};

function readPiAuth(): Record<string, Record<string, unknown>> {
  try {
    return JSON.parse(
      readFileSync(join(homedir(), ".pi/agent/auth.json"), "utf8"),
    );
  } catch {
    return {};
  }
}

function formatReset(date: Date): string {
  const diffMs = date.getTime() - Date.now();
  if (diffMs < 0) return "now";
  const mins = Math.floor(diffMs / 60000);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ${mins % 60}m`;
  const days = Math.floor(hours / 24);
  return `${days}d`;
}

// ============================================================================
// Kiro
// ============================================================================

// Kiro migrated off the legacy `q.<region>.amazonaws.com` surface to the
// management control plane kiro-cli now uses. GetUsageLimits is a GET on
// `management.<region>.kiro.dev/Get-Usage-Limits` with query parameters and
// `origin=KIRO_CLI`. Some accounts require a profileArn; resolve it lazily
// via ListAvailableProfiles only when a profile-less request is forbidden.
async function resolveKiroProfileArn(
  managementHost: string,
  token: string,
): Promise<string | undefined> {
  const resp = await fetch(managementHost, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-amz-json-1.0",
      "X-Amz-Target": "AmazonCodeWhispererService.ListAvailableProfiles",
      Authorization: `Bearer ${token}`,
    },
    body: "{}",
  });
  if (!resp.ok) return undefined;
  const data = (await resp.json()) as { profiles?: Array<{ arn?: string }> };
  return data.profiles?.find((p) => p.arn)?.arn;
}

async function fetchKiroUsageLimits(
  region: string,
  token: string,
): Promise<unknown> {
  const managementHost = `https://management.${region}.kiro.dev/`;
  const buildUrl = (profileArn?: string): string => {
    const url = new URL("Get-Usage-Limits", managementHost);
    if (profileArn) url.searchParams.set("profileArn", profileArn);
    url.searchParams.set("origin", "KIRO_CLI");
    url.searchParams.set("resourceType", "CREDIT");
    url.searchParams.set("isEmailRequired", "false");
    return url.toString();
  };
  const get = (profileArn?: string): Promise<Response> =>
    fetch(buildUrl(profileArn), {
      method: "GET",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${token}`,
        "User-Agent": "pi-usage-extension",
      },
    });

  // A profile-less request is rejected with 400 ("Invalid profileArn.") or
  // 403 on accounts that scope usage to a profile; resolve one and retry.
  let resp = await get();
  if (resp.status === 400 || resp.status === 403) {
    const profileArn = await resolveKiroProfileArn(managementHost, token);
    if (profileArn) resp = await get(profileArn);
  }
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  return resp.json();
}

// auth.json holds the token as last persisted; after an idle session it is
// expired and Kiro answers 400. Resolving through pi's model registry
// refreshes expired OAuth credentials first.
async function fetchKiroUsage(
  resolveToken?: () => Promise<string | undefined>,
): Promise<UsageSnapshot> {
  const auth = readPiAuth();
  let token: string | undefined;
  try {
    token = await resolveToken?.();
  } catch {
    // fall back to the persisted token
  }
  token ??= auth.kiro?.access as string | undefined;
  if (!token) return { provider: "Kiro", windows: [], error: "Not logged in" };

  const ssoRegion = (auth.kiro?.region as string) || "us-east-1";
  const region = KIRO_API_REGIONS[ssoRegion] ?? ssoRegion;

  try {
    // biome-ignore lint/suspicious/noExplicitAny: untyped API response
    const data = (await fetchKiroUsageLimits(region, token)) as any;
    const bucket = data.usageBreakdownList?.[0] ?? data.usageBreakdown;
    if (!bucket) return { provider: "Kiro", windows: [], error: "No data" };

    const used = bucket.currentUsageWithPrecision ?? bucket.currentUsage ?? 0;
    const limit = bucket.usageLimitWithPrecision ?? bucket.usageLimit ?? 0;
    const overages =
      bucket.currentOveragesWithPrecision ?? bucket.currentOverages ?? 0;
    const pct = limit > 0 ? (used / limit) * 100 : 0;
    const resetDate = data.nextDateReset
      ? new Date(data.nextDateReset * 1000)
      : undefined;

    const windows: RateWindow[] = [
      {
        label: "Credits",
        usedPercent: Math.min(pct, 100),
        detail: `${used.toFixed(1)}/${limit}${resetDate ? ` resets ${formatReset(resetDate)}` : ""}`,
      },
    ];
    if (overages > 0) {
      const cap = bucket.overageCapWithPrecision ?? bucket.overageCap ?? 0;
      const overagePct = cap > 0 ? (overages / cap) * 100 : 50;
      windows.push({
        label: "Overage",
        usedPercent: Math.min(overagePct, 100),
        detail: `${overages.toFixed(1)} extra ($${(bucket.overageCharges ?? 0).toFixed(2)})`,
      });
    }

    const plan =
      (data.subscriptionInfo?.subscriptionTitle as string) ?? undefined;
    return { provider: "Kiro", windows, plan };
  } catch (e) {
    return {
      provider: "Kiro",
      windows: [],
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

// ============================================================================
// Claude (Anthropic)
// ============================================================================

interface ClaudeUtilization {
  utilization?: number | null;
  resets_at?: string | null;
}

interface ClaudeExtraUsage {
  is_enabled?: boolean;
  monthly_limit?: number | null;
  used_credits?: number | null;
  utilization?: number | null;
  decimal_places?: number;
}

function claudeWindow(
  label: string,
  bucket: ClaudeUtilization | null | undefined,
): RateWindow | undefined {
  if (typeof bucket?.utilization !== "number") return undefined;
  const reset = bucket.resets_at
    ? formatReset(new Date(bucket.resets_at))
    : undefined;
  return {
    label,
    usedPercent: bucket.utilization,
    detail: reset ? `resets ${reset}` : undefined,
  };
}

// Accounts on usage-based billing have null 5h/weekly buckets; only the
// extra_usage spend cap is populated. Amounts are in minor currency units.
function claudeExtraUsageWindow(
  extra: ClaudeExtraUsage | null | undefined,
): RateWindow | undefined {
  if (!extra?.is_enabled || typeof extra.monthly_limit !== "number")
    return undefined;
  const divisor = 10 ** (extra.decimal_places ?? 2);
  const used = (extra.used_credits ?? 0) / divisor;
  const limit = extra.monthly_limit / divisor;
  const pct =
    typeof extra.utilization === "number"
      ? extra.utilization
      : limit > 0
        ? (used / limit) * 100
        : 0;
  return {
    label: "Extra",
    usedPercent: Math.min(pct, 100),
    detail: `$${used.toFixed(2)}/$${limit.toFixed(2)}`,
  };
}

async function fetchClaudeUsage(
  resolveToken?: () => Promise<string | undefined>,
): Promise<UsageSnapshot> {
  const auth = readPiAuth();
  let token: string | undefined;
  try {
    token = await resolveToken?.();
  } catch {
    // fall back to the persisted token
  }
  token ??= auth.anthropic?.access as string | undefined;

  if (!token) {
    try {
      const keychain = execSync(
        'security find-generic-password -s "Claude Code-credentials" -w 2>/dev/null',
        { encoding: "utf-8" },
      ).trim();
      if (keychain) {
        const parsed = JSON.parse(keychain);
        token = parsed.claudeAiOauth?.accessToken;
      }
    } catch {
      // no keychain
    }
  }

  if (!token)
    return { provider: "Claude", windows: [], error: "Not logged in" };

  try {
    const resp = await fetch("https://api.anthropic.com/api/oauth/usage", {
      headers: {
        Authorization: `Bearer ${token}`,
        "anthropic-beta": "oauth-2025-04-20",
      },
    });
    if (!resp.ok)
      return { provider: "Claude", windows: [], error: `HTTP ${resp.status}` };

    // biome-ignore lint/suspicious/noExplicitAny: untyped API response
    const data = (await resp.json()) as any;
    const windows: RateWindow[] = [
      claudeWindow("5h", data.five_hour),
      claudeWindow("Week", data.seven_day),
      claudeWindow("Opus", data.seven_day_opus),
      claudeWindow("Sonnet", data.seven_day_sonnet),
      claudeExtraUsageWindow(data.extra_usage),
    ].filter((w): w is RateWindow => w !== undefined);

    if (windows.length === 0)
      return { provider: "Claude", windows: [], error: "No data" };

    return { provider: "Claude", windows };
  } catch (e) {
    return {
      provider: "Claude",
      windows: [],
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

// ============================================================================
// Gemini
// ============================================================================

async function fetchGeminiUsage(): Promise<UsageSnapshot> {
  const auth = readPiAuth();
  let token = auth["google-gemini-cli"]?.access as string | undefined;

  if (!token) {
    const credPath = join(homedir(), ".gemini/oauth_creds.json");
    try {
      if (existsSync(credPath)) {
        const data = JSON.parse(readFileSync(credPath, "utf8"));
        token = data.access_token;
      }
    } catch {
      // no creds
    }
  }

  if (!token)
    return { provider: "Gemini", windows: [], error: "Not logged in" };

  try {
    const resp = await fetch(
      "https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: "{}",
      },
    );
    if (!resp.ok)
      return { provider: "Gemini", windows: [], error: `HTTP ${resp.status}` };

    // biome-ignore lint/suspicious/noExplicitAny: untyped API response
    const data = (await resp.json()) as any;
    let proMin = 1;
    let flashMin = 1;
    let hasPro = false;
    let hasFlash = false;

    for (const bucket of data.buckets || []) {
      const model = (bucket.modelId || "").toLowerCase();
      const frac = bucket.remainingFraction ?? 1;
      if (model.includes("pro")) {
        hasPro = true;
        if (frac < proMin) proMin = frac;
      }
      if (model.includes("flash")) {
        hasFlash = true;
        if (frac < flashMin) flashMin = frac;
      }
    }

    const windows: RateWindow[] = [];
    if (hasPro) windows.push({ label: "Pro", usedPercent: (1 - proMin) * 100 });
    if (hasFlash)
      windows.push({ label: "Flash", usedPercent: (1 - flashMin) * 100 });

    return { provider: "Gemini", windows };
  } catch (e) {
    return {
      provider: "Gemini",
      windows: [],
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

// ============================================================================
// Codex (OpenAI)
// ============================================================================

async function fetchCodexUsage(): Promise<UsageSnapshot> {
  const auth = readPiAuth();
  const token = (auth["openai-codex"]?.access ?? auth.openai?.access) as
    | string
    | undefined;

  if (!token) return { provider: "Codex", windows: [], error: "Not logged in" };

  try {
    const resp = await fetch("https://chatgpt.com/backend-api/wham/usage", {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!resp.ok)
      return { provider: "Codex", windows: [], error: `HTTP ${resp.status}` };

    // biome-ignore lint/suspicious/noExplicitAny: untyped API response
    const data = (await resp.json()) as any;
    const windows: RateWindow[] = [];

    if (data.rate_limit?.primary_window) {
      const pw = data.rate_limit.primary_window;
      const hours = Math.round((pw.limit_window_seconds || 10800) / 3600);
      const reset = pw.reset_at
        ? formatReset(new Date(pw.reset_at * 1000))
        : undefined;
      windows.push({
        label: `${hours}h`,
        usedPercent: pw.used_percent || 0,
        detail: reset ? `resets ${reset}` : undefined,
      });
    }
    if (data.rate_limit?.secondary_window) {
      const sw = data.rate_limit.secondary_window;
      const hours = Math.round((sw.limit_window_seconds || 86400) / 3600);
      const label = hours >= 168 ? "Week" : hours >= 24 ? "Day" : `${hours}h`;
      const reset = sw.reset_at
        ? formatReset(new Date(sw.reset_at * 1000))
        : undefined;
      windows.push({
        label,
        usedPercent: sw.used_percent || 0,
        detail: reset ? `resets ${reset}` : undefined,
      });
    }

    return { provider: "Codex", windows, plan: data.plan_type };
  } catch (e) {
    return {
      provider: "Codex",
      windows: [],
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

// ============================================================================
// xAI (Grok)
// ============================================================================

function xaiCents(value: unknown): number | undefined {
  if (value == null) return undefined;
  if (typeof value === "number") return value;
  if (typeof value !== "object") return undefined;
  const val = (value as { val?: unknown }).val;
  if (val === undefined) return 0;
  return typeof val === "number" ? val : undefined;
}

function xaiUsageHeaders(
  token: string,
  userId?: string,
): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    "X-XAI-Token-Auth": "xai-grok-cli",
    "x-grok-client-version": "pi-usage",
    "x-grok-client-mode": "interactive",
    ...(userId ? { "x-userid": userId } : {}),
  };
}

async function fetchXaiUsage(): Promise<UsageSnapshot> {
  const auth = readPiAuth();
  const token = (auth.xai?.access ?? auth["xai-auth"]?.access) as
    | string
    | undefined;
  if (!token) return { provider: "xAI", windows: [], error: "Not logged in" };

  try {
    const userResp = await fetch("https://cli-chat-proxy.grok.com/v1/user", {
      headers: xaiUsageHeaders(token),
    });
    if (!userResp.ok)
      return { provider: "xAI", windows: [], error: `HTTP ${userResp.status}` };

    const identity = (await userResp.json()) as { userId?: unknown };
    const userId =
      typeof identity.userId === "string" ? identity.userId : undefined;
    if (!userId)
      return { provider: "xAI", windows: [], error: "No account identity" };

    const resp = await fetch(
      "https://cli-chat-proxy.grok.com/v1/billing?format=credits",
      { headers: xaiUsageHeaders(token, userId) },
    );
    if (!resp.ok)
      return { provider: "xAI", windows: [], error: `HTTP ${resp.status}` };

    // biome-ignore lint/suspicious/noExplicitAny: untyped API response
    const data = (await resp.json()) as any;
    const config = data.config ?? {};
    const windows: RateWindow[] = [];

    const used = xaiCents(config.used);
    const limit = xaiCents(config.monthlyLimit);
    const percent =
      typeof config.creditUsagePercent === "number"
        ? config.creditUsagePercent
        : limit && limit > 0 && used != null
          ? (used / limit) * 100
          : undefined;
    const periodEnd =
      (config.currentPeriod?.end as string | undefined) ??
      (config.billingPeriodEnd as string | undefined);
    const reset = periodEnd ? formatReset(new Date(periodEnd)) : undefined;

    if (percent !== undefined) {
      const creditDetail =
        used != null && limit != null
          ? `$${(used / 100).toFixed(2)}/$${(limit / 100).toFixed(2)}`
          : undefined;
      windows.push({
        label: "Credits",
        usedPercent: Math.min(percent, 100),
        detail:
          [creditDetail, reset ? `resets ${reset}` : undefined]
            .filter(Boolean)
            .join(" ") || undefined,
      });
    }

    const onDemandUsed = xaiCents(config.onDemandUsed);
    const onDemandCap = xaiCents(config.onDemandCap);
    if (onDemandUsed != null || onDemandCap != null) {
      const onDemandPct =
        onDemandCap && onDemandCap > 0 && onDemandUsed != null
          ? (onDemandUsed / onDemandCap) * 100
          : 0;
      const onDemandDetail =
        onDemandUsed != null && onDemandCap != null
          ? `$${(onDemandUsed / 100).toFixed(2)}/$${(onDemandCap / 100).toFixed(2)}`
          : undefined;
      windows.push({
        label: "On-demand",
        usedPercent: Math.min(onDemandPct, 100),
        detail: onDemandDetail,
      });
    }

    const prepaid = xaiCents(config.prepaidBalance);
    if (prepaid != null && prepaid > 0) {
      windows.push({
        label: "Prepaid",
        usedPercent: 0,
        detail: `$${(prepaid / 100).toFixed(2)} remaining`,
      });
    }

    if (windows.length === 0)
      return { provider: "xAI", windows: [], error: "No data" };

    const plan =
      typeof data.subscriptionTier === "string"
        ? data.subscriptionTier
        : undefined;
    return { provider: "xAI", windows, plan };
  } catch (e) {
    return {
      provider: "xAI",
      windows: [],
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

// ============================================================================
// OpenCode (Zen and Go)
// ============================================================================

// Zen (provider "opencode") is a prepaid wallet: GET /console/api/billing/status
// returns micro-cent strings and needs a key with Read only (or Full) access;
// the default personal key gets 403. Go (provider "opencode-go") is a
// subscription: GET /zen/go/v1/usage returns used percentages per window.
// Source: https://github.com/anomalyco/opencode/issues/10448
const ZEN_BILLING_URL = "https://opencode.ai/console/api/billing/status";
const GO_USAGE_URL = "https://opencode.ai/zen/go/v1/usage";
const MICRO_CENTS_PER_USD = 100_000_000;
// opencode-free substitutes this sentinel when no key is configured.
const ANONYMOUS_KEY = "public";

const GO_WINDOWS: ReadonlyArray<[key: string, label: string]> = [
  ["rolling", "5h"],
  ["weekly", "Week"],
  ["monthly", "Month"],
];

function microCentsToUsd(value: unknown): number | undefined {
  if (value == null) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed / MICRO_CENTS_PER_USD : undefined;
}

export async function fetchOpenCodeZenUsage(
  key: string | undefined,
  fetchImpl: typeof fetch = fetch,
): Promise<UsageSnapshot> {
  const provider = "OpenCode Zen";
  if (!key) return { provider, windows: [], error: "Not logged in" };
  if (key === ANONYMOUS_KEY)
    return {
      provider,
      windows: [],
      error: "Anonymous free tier; no usage data",
    };

  try {
    const resp = await fetchImpl(ZEN_BILLING_URL, {
      headers: { Accept: "application/json", Authorization: `Bearer ${key}` },
    });
    if (resp.status === 403)
      return {
        provider,
        windows: [],
        error:
          "Key cannot read billing; set OPENCODE_READ_KEY to a Read only key",
      };
    if (!resp.ok)
      return { provider, windows: [], error: `HTTP ${resp.status}` };

    const data = (await resp.json()) as Record<string, unknown>;
    const balance = microCentsToUsd(data.balanceMicroCents);
    const available = microCentsToUsd(data.availableMicroCents) ?? balance;
    const limit = microCentsToUsd(data.creditLimitMicroCents);
    if (available === undefined)
      return { provider, windows: [], error: "No data" };

    const window: RateWindow =
      limit && limit > 0
        ? {
            label: "Credit",
            usedPercent: Math.min(
              100,
              Math.max(0, ((limit - available) / limit) * 100),
            ),
            detail: `$${available.toFixed(2)} available, $${limit.toFixed(2)} limit`,
          }
        : {
            label: "Balance",
            usedPercent: 0,
            detail: `$${available.toFixed(2)} available`,
          };
    const plan =
      typeof data.billingMode === "string" ? data.billingMode : undefined;
    return { provider, windows: [window], plan };
  } catch (e) {
    return {
      provider,
      windows: [],
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

export async function fetchOpenCodeGoUsage(
  key: string | undefined,
  fetchImpl: typeof fetch = fetch,
): Promise<UsageSnapshot> {
  const provider = "OpenCode Go";
  if (!key || key === ANONYMOUS_KEY)
    return { provider, windows: [], error: "Not logged in" };

  try {
    const resp = await fetchImpl(GO_USAGE_URL, {
      headers: { Accept: "application/json", Authorization: `Bearer ${key}` },
    });
    if (resp.status === 401)
      return { provider, windows: [], error: "API key rejected" };
    if (resp.status === 403)
      return {
        provider,
        windows: [],
        error: "No OpenCode Go subscription on this key",
      };
    if (!resp.ok)
      return { provider, windows: [], error: `HTTP ${resp.status}` };

    const data = (await resp.json()) as {
      usage?: Record<
        string,
        { status?: unknown; percent?: unknown; resetsAt?: unknown } | undefined
      >;
    };
    const windows: RateWindow[] = [];
    for (const [key, label] of GO_WINDOWS) {
      const bucket = data.usage?.[key];
      if (typeof bucket?.percent !== "number") continue;
      const reset =
        typeof bucket.resetsAt === "string"
          ? `resets ${formatReset(new Date(bucket.resetsAt))}`
          : undefined;
      const limited =
        bucket.status === "rate-limited" ? "rate limited" : undefined;
      windows.push({
        label,
        usedPercent: Math.min(100, Math.max(0, bucket.percent)),
        detail: [limited, reset].filter(Boolean).join(", ") || undefined,
      });
    }
    if (windows.length === 0)
      return { provider, windows: [], error: "No data" };
    return { provider, windows };
  } catch (e) {
    return {
      provider,
      windows: [],
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

// ============================================================================
// UI
// ============================================================================

class UsageComponent {
  private usages: UsageSnapshot[] = [];
  private loading = true;
  // biome-ignore lint/suspicious/noExplicitAny: pi TUI type
  private tui: any;
  // biome-ignore lint/suspicious/noExplicitAny: pi theme type
  private theme: any;
  private done: () => void;

  constructor(
    // biome-ignore lint/suspicious/noExplicitAny: pi TUI types not exported
    tui: any,
    // biome-ignore lint/suspicious/noExplicitAny: pi theme type
    theme: any,
    done: () => void,
    provider: string,
    resolveToken: (provider: string) => Promise<string | undefined>,
  ) {
    this.tui = tui;
    this.theme = theme;
    this.done = done;
    this.load(provider, resolveToken);
  }

  private async load(
    provider: string,
    resolveToken: (provider: string) => Promise<string | undefined>,
  ) {
    const safeResolve = (id: string): Promise<string | undefined> =>
      resolveToken(id).catch(() => undefined);
    const fetchers: Record<string, () => Promise<UsageSnapshot>> = {
      kiro: () => fetchKiroUsage(() => resolveToken("kiro")),
      anthropic: () => fetchClaudeUsage(() => resolveToken("anthropic")),
      "google-gemini-cli": fetchGeminiUsage,
      "openai-codex": fetchCodexUsage,
      openai: fetchCodexUsage,
      xai: fetchXaiUsage,
      "xai-auth": fetchXaiUsage,
      // The default Zen key cannot read billing; OPENCODE_READ_KEY lets a
      // Read only key handle /usage without widening the inference key.
      opencode: async () =>
        fetchOpenCodeZenUsage(
          process.env.OPENCODE_READ_KEY ?? (await safeResolve("opencode")),
        ),
      "opencode-go": async () =>
        fetchOpenCodeGoUsage(await safeResolve("opencode-go")),
    };

    const fetcher = fetchers[provider];
    if (fetcher) {
      try {
        this.usages = [await fetcher()];
      } catch {
        this.usages = [];
      }
    } else {
      this.usages = [
        { provider, windows: [], error: "No usage API for this provider" },
      ];
    }

    this.loading = false;
    this.tui.requestRender();
  }

  handleInput(_data: string): void {
    this.done();
  }

  invalidate(): void {}
  dispose(): void {}

  render(width: number): string[] {
    const t = this.theme;
    const dim = (s: string) => t.fg("muted", s);
    const bold = (s: string) => t.bold(s);
    const accent = (s: string) => t.fg("accent", s);

    const boxW = Math.min(56, width - 2);
    const innerW = boxW - 4;
    const hLine = "\u2500".repeat(boxW - 2);

    const box = (content: string) => {
      // Truncate as a backstop so no line can push the right border out.
      const fitted = truncateToWidth(content, innerW);
      const pad = Math.max(0, innerW - visibleWidth(fitted));
      return `${dim("\u2502")} ${fitted}${" ".repeat(pad)} ${dim("\u2502")}`;
    };

    const lines: string[] = [];
    lines.push(dim(`\u256d${hLine}\u256e`));
    lines.push(box(bold(accent("Provider Usage"))));
    lines.push(dim(`\u251c${hLine}\u2524`));

    if (this.loading) {
      lines.push(box("Loading..."));
    } else if (this.usages.length === 0) {
      lines.push(box(dim("No providers configured")));
    } else {
      for (const u of this.usages) {
        const planStr = u.plan ? dim(` (${u.plan})`) : "";
        lines.push(box(bold(u.provider) + planStr));

        if (u.error) {
          for (const line of wrapTextWithAnsi(u.error, innerW - 2)) {
            lines.push(box(dim(`  ${line}`)));
          }
        } else {
          const labelWidth = Math.max(
            8,
            ...u.windows.map((w) => w.label.length),
          );
          for (const w of u.windows) {
            const bar = renderBar(w.usedPercent, 12, t);
            const pctStr = `${Math.round(w.usedPercent)}%`.padStart(4);
            const detail = w.detail ? dim(` ${w.detail}`) : "";
            lines.push(
              box(`  ${w.label.padEnd(labelWidth)} ${bar} ${pctStr}${detail}`),
            );
          }
        }
        lines.push(box(""));
      }
    }

    lines.push(dim(`\u251c${hLine}\u2524`));
    lines.push(box(dim("Press any key to close")));
    lines.push(dim(`\u2570${hLine}\u256f`));

    return lines;
  }
}

// ============================================================================
// Extension
// ============================================================================

export default function (pi: ExtensionAPI) {
  pi.registerCommand("usage", {
    description: "Show AI provider usage",
    handler: async (_args: string, ctx: ExtensionCommandContext) => {
      if (!ctx.hasUI) return;
      const provider = String(ctx.model?.provider ?? "");
      await ctx.ui.custom((_tui, theme, _kb, done) => {
        return new UsageComponent(
          _tui,
          theme,
          () => done(),
          provider,
          (id) => ctx.modelRegistry.getApiKeyForProvider(id),
        );
      });
    },
  });
}

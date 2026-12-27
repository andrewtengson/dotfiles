import { createHash, randomBytes } from "node:crypto";
import {
  getCurrentTools,
  type ModelCost,
  normalizeContext,
  type StreamOptions,
  type Tool,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
// The explicit entry point avoids Bun's incomplete built-in undici shim in tests.
import { EnvHttpProxyAgent, fetch as undiciFetch } from "undici/index.js";

// Match the Bun/OpenCode TLS offer without changing Node's global transport.
const ciphers = [
  "TLS_AES_128_GCM_SHA256",
  "TLS_AES_256_GCM_SHA384",
  "TLS_CHACHA20_POLY1305_SHA256",
  "ECDHE-ECDSA-AES128-GCM-SHA256",
  "ECDHE-RSA-AES128-GCM-SHA256",
  "ECDHE-ECDSA-AES256-GCM-SHA384",
  "ECDHE-RSA-AES256-GCM-SHA384",
  "ECDHE-ECDSA-CHACHA20-POLY1305",
  "ECDHE-RSA-CHACHA20-POLY1305",
  "ECDHE-ECDSA-AES128-SHA",
  "ECDHE-RSA-AES128-SHA",
  "ECDHE-ECDSA-AES256-SHA",
  "ECDHE-RSA-AES256-SHA",
  "AES128-GCM-SHA256",
  "AES256-GCM-SHA384",
  "AES128-SHA",
  "AES256-SHA",
].join(":");

function isFree(cost: ModelCost): boolean {
  return [cost, ...(cost.tiers ?? [])].every((rates) =>
    [rates.input, rates.output, rates.cacheRead, rates.cacheWrite].every(
      (rate) => rate === 0,
    ),
  );
}

function isOpenCode(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).origin === "https://opencode.ai";
  } catch {
    return false;
  }
}

function withEnvironment(
  context: TranscriptContext,
  directory: string,
  pi: ExtensionAPI,
): { context: TranscriptContext; injectedRead: boolean } {
  const normalized = normalizeContext(context);
  const [head, ...tail] = normalized.messages;
  if (head?.role !== "system")
    throw new Error("OpenCode requires a leading system message");
  const tools = getCurrentTools(normalized.messages);
  let readTool = tools.find((tool) => tool.name === "read");
  let injectedRead = false;
  if (!readTool && tools.length === 0) {
    // Pi's internal one-shot requests (compaction and session summaries) carry no
    // tools, but OpenCode's free tier rejects any request without a real read tool.
    const registered = pi.getAllTools().find((tool) => tool.name === "read");
    if (registered) {
      readTool = {
        name: registered.name,
        description: registered.description,
        parameters: JSON.parse(
          JSON.stringify(registered.parameters),
        ) as Tool["parameters"],
      };
      injectedRead = true;
    }
  }
  if (!readTool) {
    throw new Error(
      "Enable Pi's read tool to use OpenCode free models; no placeholder tool is injected.",
    );
  }
  return {
    injectedRead,
    context: {
      ...normalized,
      messages: [
        {
          ...head,
          sections: {
            ...head.sections,
            "opencode-env": `<env>\n  Working directory: ${directory}\n</env>`,
          },
          ...(injectedRead ? { toolsAdded: [readTool] } : {}),
        },
        ...tail,
      ],
    },
  };
}

export default function opencodeFree(pi: ExtensionAPI): void {
  const provider = builtinProviders().find((entry) => entry.id === "opencode");
  if (!provider)
    throw new Error("This Pi version does not include the opencode provider");
  let configuredKey: string | undefined;
  const apiKey = provider.auth.apiKey;
  if (!apiKey)
    throw new Error("OpenCode API-key authentication is unavailable");

  let directory = process.cwd();
  pi.on("session_start", (_event, ctx) => {
    directory = ctx.cwd;
  });

  let dispatcher: EnvHttpProxyAgent | undefined;
  const opencodeFetch: typeof globalThis.fetch = async (input, init) => {
    if (!dispatcher) {
      const settings = pi.getSettings();
      const configuredTimeout: unknown = settings.httpIdleTimeoutMs;
      const timeout =
        configuredTimeout === "disabled"
          ? 0
          : Number(configuredTimeout ?? 300000);
      if (!Number.isFinite(timeout) || timeout < 0)
        throw new Error("Invalid Pi HTTP idle timeout");
      dispatcher = new EnvHttpProxyAgent({
        allowH2: false,
        proxyTunnel: true,
        httpProxy:
          process.env.http_proxy ??
          process.env.HTTP_PROXY ??
          settings.httpProxy,
        httpsProxy:
          process.env.https_proxy ??
          process.env.HTTPS_PROXY ??
          settings.httpProxy,
        bodyTimeout: timeout,
        headersTimeout: timeout,
        connect: { ciphers, autoSelectFamilyAttemptTimeout: 2000 },
        requestTls: { ciphers, autoSelectFamilyAttemptTimeout: 2000 },
      });
    }
    return (await undiciFetch(input as Parameters<typeof undiciFetch>[0], {
      ...(init as Parameters<typeof undiciFetch>[1]),
      dispatcher,
    })) as unknown as Response;
  };
  pi.on("session_shutdown", async () => {
    await dispatcher?.destroy();
    dispatcher = undefined;
  });

  const sessions = new Map<string, string>();
  const sessionFor = (id = "default"): string => {
    let session = sessions.get(id);
    if (!session) {
      const time = (~(BigInt(Date.now()) * 0x1000n + 1n) & 0xffffffffffffn)
        .toString(16)
        .padStart(12, "0");
      session = `ses_${time}${randomBytes(7).toString("hex")}`;
      sessions.set(id, session);
    }
    return session;
  };
  const optionsFor = <T extends StreamOptions>(
    options: T | undefined,
    injectedRead: boolean,
  ): T =>
    Object.assign({}, options, {
      fetch: options?.fetch ?? opencodeFetch,
      headers: {
        ...Object.fromEntries(
          Object.entries(options?.headers ?? {}).filter(
            ([name]) =>
              ![
                "user-agent",
                "x-opencode-project",
                "x-opencode-session",
              ].includes(name.toLowerCase()),
          ),
        ),
        "User-Agent": "opencode/latest/2.0.30/cli",
        "x-opencode-project": createHash("sha256")
          .update(`directory:${directory}`)
          .digest("hex"),
        "x-opencode-session": sessionFor(options?.sessionId),
      },
      ...(injectedRead ? { toolChoice: "none" as const } : {}),
    });

  pi.registerProvider({
    ...provider,
    filterModels(models, credential) {
      const key =
        credential?.type === "api_key"
          ? (credential.key ?? configuredKey)
          : configuredKey;
      return key && key !== "public"
        ? models
        : models.filter((model) => isFree(model.cost));
    },
    filterAllModels(models, credential) {
      const key =
        credential?.type === "api_key"
          ? (credential.key ?? configuredKey)
          : configuredKey;
      return key && key !== "public"
        ? models
        : models.filter((model) => isFree(model.cost));
    },
    streamSimple(model, context, options) {
      const free = isFree(model.cost);
      if (!free && isOpenCode(model.baseUrl) && options?.apiKey === "public")
        throw new Error(`${model.id} requires an OpenCode API key`);
      const compatible = free && isOpenCode(model.baseUrl);
      const environment = compatible
        ? withEnvironment(context, directory, pi)
        : undefined;
      return provider.streamSimple(
        model,
        environment?.context ?? context,
        compatible
          ? optionsFor(options, environment?.injectedRead ?? false)
          : options,
      );
    },
    stream(model, context, options) {
      const free = isFree(model.cost);
      if (!free && isOpenCode(model.baseUrl) && options?.apiKey === "public")
        throw new Error(`${model.id} requires an OpenCode API key`);
      const compatible = free && isOpenCode(model.baseUrl);
      const environment = compatible
        ? withEnvironment(context, directory, pi)
        : undefined;
      return provider.stream(
        model,
        environment?.context ?? context,
        compatible
          ? optionsFor(options, environment?.injectedRead ?? false)
          : options,
      );
    },
    auth: {
      ...provider.auth,
      apiKey: {
        ...apiKey,
        async resolve(input) {
          const resolved = await apiKey.resolve(input);
          configuredKey = resolved?.auth.apiKey;
          return (
            resolved ?? {
              auth: { apiKey: "public" },
              source: "OpenCode anonymous access",
            }
          );
        },
      },
    },
  });
}

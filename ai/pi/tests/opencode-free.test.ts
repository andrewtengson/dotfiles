import { expect, mock, setSystemTime, test } from "bun:test";
import { realpathSync } from "node:fs";
import { createServer } from "node:http";
import { dirname } from "node:path";
import type { Tool, TranscriptContext } from "@earendil-works/pi-ai";
import type { Provider } from "@earendil-works/pi-ai/models";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Pi supplies these imports in production; test against the installed host too.
const piExecutable = Bun.which("pi");
if (!piExecutable)
  throw new Error("Install Pi before running OpenCode extension tests");
const hostDirectory = dirname(realpathSync(piExecutable));
for (const name of [
  "@earendil-works/pi-ai",
  "@earendil-works/pi-ai/providers/all",
]) {
  const actual = await import(Bun.resolveSync(name, hostDirectory));
  mock.module(name, () => actual);
}
const { createModels } = await import(
  Bun.resolveSync("@earendil-works/pi-ai/models", hostDirectory)
);
const extensionPath = "../extensions/opencode-free/provider.ts";
const { default: extension } = await import(extensionPath);

function load(
  handlers: Map<string, () => Promise<void>> = new Map(),
  cwd?: string,
  readTool?: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  },
): Provider {
  let registered: Provider | undefined;
  extension({
    registerProvider(provider: Provider) {
      registered = provider;
    },
    getSettings() {
      return {};
    },
    getAllTools() {
      return readTool ? [readTool] : [];
    },
    on(event: string, handler: (...args: unknown[]) => Promise<void>) {
      handlers.set(event, handler);
      if (event === "session_start" && cwd) void handler({}, { cwd });
    },
  } as unknown as ExtensionAPI);
  if (!registered) throw new Error("No provider registered");
  return registered;
}

const responseBody =
  'data: {"choices":[{"index":0,"delta":{"content":"Hello"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';

const context: TranscriptContext = {
  messages: [
    {
      role: "system",
      content: "You are a coding assistant.",
      toolsAdded: [
        {
          name: "read",
          description: "Read a file",
          parameters: { type: "object", properties: {} },
        } as Tool,
      ],
      timestamp: 1,
    },
    { role: "user", content: "Hello", timestamp: 2 },
  ],
};

test("makes the existing opencode provider available without credentials", async () => {
  const provider = load();
  expect(provider.id).toBe("opencode");
  const result = await provider.auth.apiKey?.resolve({
    ctx: { env: async () => undefined, fileExists: async () => false },
    signal: new AbortController().signal,
  });
  expect(result?.auth.apiKey).toBe("public");
  expect(provider.getModels().some((model) => model.id === "big-pickle")).toBe(
    true,
  );
});

test("anonymous availability excludes paid models without replacing the native catalog", async () => {
  const provider = load();
  const runtime = createModels({
    authContext: { env: async () => undefined, fileExists: async () => false },
  });
  runtime.setProvider(provider);
  const catalog = runtime.getModels("opencode");
  const available = await runtime.getAvailable("opencode");
  expect(available.some((model) => model.id === "big-pickle")).toBe(true);
  expect(
    available.every(
      (model) => model.cost.input === 0 && model.cost.output === 0,
    ),
  ).toBe(true);
  expect(catalog.some((model) => model.cost.input > 0)).toBe(true);
});

test("preserves stored credentials and the native environment-key fallback", async () => {
  const provider = load();
  const input = {
    ctx: { env: async () => "environment-key", fileExists: async () => false },
    signal: new AbortController().signal,
  };
  const stored = await provider.auth.apiKey?.resolve({
    ...input,
    credential: { type: "api_key", key: "stored-key" },
  });
  expect(stored?.auth.apiKey).toBe("stored-key");
  expect((await provider.auth.apiKey?.resolve(input))?.auth.apiKey).toBe(
    "environment-key",
  );
});

test("rejects explicit paid-model dispatch with the anonymous public key", () => {
  const provider = load();
  const model = provider.getModels().find((entry) => entry.cost.input > 0);
  if (!model) throw new Error("Missing paid model");
  expect(() =>
    provider.streamSimple(model, context, { apiKey: "public" }),
  ).toThrow("requires an OpenCode API key");
});

test("paid requests keep native headers and prompt, even without read", async () => {
  const provider = load();
  const model = provider.getModels().find((entry) => entry.id === "big-pickle");
  if (!model) throw new Error("Missing Big Pickle");
  let headers = new Headers();
  let payload = "";
  const result = await provider
    .stream(
      { ...model, cost: { ...model.cost, output: 1 } },
      {
        messages: [
          { role: "system", content: "Original prompt", timestamp: 1 },
        ],
      },
      {
        apiKey: "paid-key",
        sessionId: "native-pi-session",
        headers: { "user-agent": "pi" },
        fetch: (async (_input, init) => {
          headers = new Headers(init?.headers);
          payload = String(init?.body);
          return new Response(responseBody, {
            headers: { "content-type": "text/event-stream" },
          });
        }) as typeof fetch,
      },
    )
    .result();
  expect(result.errorMessage).toBeUndefined();
  expect(headers.get("user-agent")).toBe("pi");
  expect(headers.get("x-opencode-session")).toBe("native-pi-session");
  expect(headers.get("authorization")).toBe("Bearer paid-key");
  expect(payload).toContain("Original prompt");
  expect(payload).not.toContain("Working directory:");
});

test("session IDs use OpenCode's descending timestamp prefix", async () => {
  setSystemTime(0);
  try {
    const provider = load();
    const model = provider
      .getModels()
      .find((entry) => entry.id === "big-pickle");
    if (!model) throw new Error("Missing Big Pickle");
    let session: string | null = null;
    await provider
      .streamSimple(model, context, {
        apiKey: "public",
        fetch: (async (_input, init) => {
          session = new Headers(init?.headers).get("x-opencode-session");
          return new Response(responseBody, {
            headers: { "content-type": "text/event-stream" },
          });
        }) as typeof fetch,
      })
      .result();
    expect(session).toStartWith("ses_fffffffffffe");
  } finally {
    setSystemTime();
  }
});

test("zero-priced tiers still receive free-model compatibility", async () => {
  const provider = load();
  const model = provider.getModels().find((entry) => entry.id === "big-pickle");
  if (!model) throw new Error("Missing Big Pickle");
  let session: string | null = null;
  await provider
    .streamSimple(
      {
        ...model,
        cost: {
          ...model.cost,
          tiers: [
            {
              inputTokensAbove: 200000,
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
            },
          ],
        },
      },
      context,
      {
        apiKey: "public",
        sessionId: "native-pi-session",
        fetch: (async (_input, init) => {
          session = new Headers(init?.headers).get("x-opencode-session");
          return new Response(responseBody, {
            headers: { "content-type": "text/event-stream" },
          });
        }) as typeof fetch,
      },
    )
    .result();
  expect(session).toMatch(/^ses_/);
});

test("custom endpoints retain native behavior without OpenCode metadata or read requirements", async () => {
  const provider = load();
  const model = provider.getModels().find((entry) => entry.id === "big-pickle");
  if (!model) throw new Error("Missing Big Pickle");
  let payload = "";
  let headers = new Headers();
  await provider
    .streamSimple(
      { ...model, baseUrl: "https://gateway.example/v1" },
      {
        messages: [{ role: "system", content: "Custom gateway", timestamp: 1 }],
      },
      {
        apiKey: "public",
        sessionId: "native-session",
        fetch: (async (_input, init) => {
          payload = String(init?.body);
          headers = new Headers(init?.headers);
          return new Response(responseBody, {
            headers: { "content-type": "text/event-stream" },
          });
        }) as typeof fetch,
      },
    )
    .result();
  expect(payload).not.toContain("Working directory:");
  expect(headers.get("x-opencode-project")).toBeNull();
  expect(headers.get("x-opencode-session")).toBe("native-session");
});

test("free-model transport honors HTTPS_PROXY instead of connecting directly", async () => {
  const previous = { ...process.env };
  const handlers = new Map<string, () => Promise<void>>();
  const provider = load(handlers);
  const model = provider.getModels().find((entry) => entry.id === "big-pickle");
  if (!model) throw new Error("Missing Big Pickle");
  const server = createServer();
  let destination: string | undefined;
  const controller = new AbortController();
  server.on("connect", (request, socket) => {
    destination = request.url;
    socket.destroy();
    controller.abort();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("Missing proxy address");
    process.env.HTTPS_PROXY = `http://127.0.0.1:${address.port}`;
    delete process.env.https_proxy;
    process.env.NO_PROXY = "";
    delete process.env.no_proxy;
    const timeout = setTimeout(() => controller.abort(), 300);
    try {
      await provider
        .streamSimple(model, context, {
          apiKey: "public",
          signal: controller.signal,
        })
        .result();
    } finally {
      clearTimeout(timeout);
    }
    expect(destination).toBe("opencode.ai:443");
  } finally {
    for (const name of ["HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy"]) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
    await handlers.get("session_shutdown")?.();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("native HTTP transport streams custom endpoints and shuts down cleanly", async () => {
  const handlers = new Map<string, () => Promise<void>>();
  const provider = load(handlers);
  const model = provider.getModels().find((entry) => entry.id === "big-pickle");
  if (!model) throw new Error("Missing Big Pickle");
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(responseBody);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("Missing test server address");
    const result = await provider
      .streamSimple(
        {
          ...model,
          baseUrl: `http://127.0.0.1:${address.port}/v1`,
        },
        context,
        { apiKey: "public", signal: AbortSignal.timeout(2000) },
      )
      .result();
    expect(result.errorMessage).toBeUndefined();
    expect(result.content).toContainEqual({ type: "text", text: "Hello" });
    expect(handlers.has("session_shutdown")).toBe(true);
    await handlers.get("session_shutdown")?.();
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

test("refuses free requests without a real read tool instead of advertising a stub", () => {
  const provider = load();
  const model = provider.getModels().find((entry) => entry.id === "big-pickle");
  if (!model) throw new Error("Missing Big Pickle");
  expect(() =>
    provider.streamSimple(
      model,
      {
        messages: [{ role: "system", content: "Hello", timestamp: 1 }],
      },
      { apiKey: "public" },
    ),
  ).toThrow("Enable Pi's read tool");
});

const registeredReadTool = {
  name: "read",
  description: "Read the contents of a file.",
  parameters: {
    type: "object",
    properties: { path: { type: "string" } },
    required: ["path"],
  },
};

test("tool-less internal requests declare Pi's registered read tool", async () => {
  const provider = load(new Map(), undefined, registeredReadTool);
  const model = provider.getModels().find((entry) => entry.id === "big-pickle");
  if (!model) throw new Error("Missing Big Pickle");
  let payload = "";
  const result = await provider
    .streamSimple(
      model,
      {
        messages: [
          {
            role: "system",
            content: "You are a context summarization assistant.",
            timestamp: 1,
          },
          {
            role: "user",
            content: "Summarize this conversation.",
            timestamp: 2,
          },
        ],
      },
      {
        apiKey: "public",
        fetch: (async (_input, init) => {
          payload = String(init?.body);
          return new Response(responseBody, {
            headers: { "content-type": "text/event-stream" },
          });
        }) as typeof fetch,
      },
    )
    .result();
  expect(result.errorMessage).toBeUndefined();
  const body = JSON.parse(payload) as {
    tool_choice?: string;
    tools?: { function?: { name?: string; parameters?: unknown } }[];
  };
  expect(body.tool_choice).toBe("none");
  expect(body.tools?.some((tool) => tool.function?.name === "read")).toBe(true);
  expect(
    body.tools?.find((tool) => tool.function?.name === "read")?.function
      ?.parameters,
  ).toEqual(registeredReadTool.parameters);
});

test("session-summary raw Context requests are normalized and declare read", async () => {
  const provider = load(new Map(), "/work/session-project", registeredReadTool);
  const model = provider.getModels().find((entry) => entry.id === "big-pickle");
  if (!model) throw new Error("Missing Big Pickle");
  let payload = "";
  const result = await provider
    .streamSimple(
      model,
      {
        systemPrompt: "You are a concise summarizer.",
        messages: [
          {
            role: "user",
            content: [{ type: "text", text: "Summarize this session." }],
            timestamp: 1,
          },
        ],
      } as unknown as TranscriptContext,
      {
        apiKey: "public",
        fetch: (async (_input, init) => {
          payload = String(init?.body);
          return new Response(responseBody, {
            headers: { "content-type": "text/event-stream" },
          });
        }) as typeof fetch,
      },
    )
    .result();
  expect(result.errorMessage).toBeUndefined();
  const body = JSON.parse(payload) as {
    tool_choice?: string;
    tools?: { function?: { name?: string } }[];
    messages?: { role?: string; content?: string }[];
  };
  expect(body.tool_choice).toBe("none");
  expect(body.tools?.some((tool) => tool.function?.name === "read")).toBe(true);
  expect(body.messages?.[0]?.role).toBe("system");
  expect(JSON.stringify(body.messages?.[0]?.content)).toContain(
    "You are a concise summarizer.",
  );
  expect(JSON.stringify(body.messages?.[0]?.content)).toContain(
    "Working directory:",
  );
});

test("free requests carry the session working directory without changing the transcript", async () => {
  const provider = load(new Map(), "/work/session-project");
  const model = provider.getModels().find((entry) => entry.id === "big-pickle");
  if (!model) throw new Error("Missing Big Pickle");
  const before = structuredClone(context);
  let headers = new Headers();
  let payload = "";
  const result = await provider
    .streamSimple(model, context, {
      apiKey: "public",
      sessionId: "pi-session-uuid",
      identity: { attribution: { name: "pi", url: "https://pi.dev" } },
      headers: { "user-agent": "pi", "X-OpenCode-Session": "another-pi-uuid" },
      fetch: (async (_input, init) => {
        headers = new Headers(init?.headers);
        payload = String(init?.body);
        return new Response(responseBody, {
          headers: { "content-type": "text/event-stream" },
        });
      }) as typeof fetch,
    })
    .result();
  expect(result.errorMessage).toBeUndefined();
  expect(headers.get("x-opencode-session")).toMatch(
    /^ses_[0-9a-f]{12}[A-Za-z0-9]{14}$/,
  );
  expect(headers.get("user-agent")).toMatch(/^opencode\//);
  expect(headers.get("x-opencode-client")).toBe("pi");
  expect(headers.get("x-opencode-project")).toMatch(/^[0-9a-f]{64}$/);
  expect(payload).toContain("Working directory:");
  expect(payload).toContain("/work/session-project");
  expect(context).toEqual(before);
});

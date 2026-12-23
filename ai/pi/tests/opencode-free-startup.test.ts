import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const piExecutable = Bun.which("pi");
if (!piExecutable) throw new Error("Install Pi before running startup tests");
const hostDirectory = dirname(realpathSync(piExecutable));
const undiciDirectory = dirname(
  Bun.resolveSync("undici/package.json", hostDirectory),
);
const extensionDirectory = fileURLToPath(
  new URL("../extensions/opencode-free/", import.meta.url),
);

function fixture(installDelay = 0): {
  directory: string;
  extension: string;
  log: string;
  bin: string;
} {
  const directory = mkdtempSync(join(tmpdir(), "pi-opencode-startup-"));
  const extension = join(directory, "extension");
  const bin = join(directory, "bin");
  const log = join(directory, "npm-calls.jsonl");
  cpSync(extensionDirectory, extension, {
    recursive: true,
    filter: (path) =>
      !path.includes("node_modules") && !path.endsWith(".install-lock"),
  });
  mkdirSync(bin);
  const npm = join(bin, "npm");
  writeFileSync(
    npm,
    `#!/usr/bin/env node
const { appendFileSync, cpSync, mkdirSync } = require("node:fs");
const { join } = require("node:path");
appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + "\\n");
setTimeout(() => {
  mkdirSync(join(process.cwd(), "node_modules"), { recursive: true });
  cpSync(${JSON.stringify(undiciDirectory)}, join(process.cwd(), "node_modules", "undici"), { recursive: true });
}, ${installDelay});
`,
  );
  chmodSync(npm, 0o755);
  return { directory, extension, log, bin };
}

function invocation(
  value: ReturnType<typeof fixture>,
  extraArgs: string[] = [],
) {
  const env = { ...process.env, PATH: `${value.bin}:${process.env.PATH}` };
  delete env.OPENCODE_API_KEY;
  delete env.PI_OFFLINE;
  const args = [
    ...extraArgs,
    "--agent-dir",
    join(value.directory, "agent"),
    "--no-extensions",
    "--no-mcp",
    "--no-skills",
    "--no-prompt-templates",
    "--no-context-files",
    "--no-themes",
    "--no-session",
    "-e",
    value.extension,
    "--list-models",
    "big-pickle",
  ];
  return {
    args,
    options: {
      cwd: value.directory,
      env,
      encoding: "utf8" as const,
      timeout: 15000,
    },
  };
}

function startPi(value: ReturnType<typeof fixture>, extraArgs: string[] = []) {
  const { args, options } = invocation(value, extraArgs);
  return spawnSync(piExecutable as string, args, options);
}

test("Pi installs missing locked dependencies once and skips npm on later startups", () => {
  const value = fixture();
  try {
    const first = startPi(value);
    expect(first.error).toBeUndefined();
    expect(first.stderr).not.toContain("Failed to load extension");
    expect(first.stdout).toContain("big-pickle");
    const calls = readFileSync(value.log, "utf8");
    expect(JSON.parse(calls.trim())).toEqual([
      "ci",
      "--ignore-scripts",
      "--omit=dev",
      "--no-audit",
      "--no-fund",
    ]);
    const second = startPi(value);
    expect(second.error).toBeUndefined();
    expect(second.stderr).not.toContain("Failed to load extension");
    expect(second.stdout).toContain("big-pickle");
    expect(readFileSync(value.log, "utf8")).toBe(calls);
  } finally {
    rmSync(value.directory, { recursive: true, force: true });
  }
}, 30000);

test("failed installation is reported, cleaned up, and retried on the next startup", () => {
  const value = fixture();
  try {
    const npm = join(value.bin, "npm");
    const installer = readFileSync(npm, "utf8");
    writeFileSync(
      npm,
      `#!/usr/bin/env node
const { mkdirSync, writeFileSync } = require("node:fs");
mkdirSync("node_modules/undici", { recursive: true });
writeFileSync("node_modules/undici/index.js", "");
process.exit(23);
`,
    );
    const failed = startPi(value);
    expect(failed.error).toBeUndefined();
    expect(failed.stderr).toContain("Failed to load extension");
    expect(failed.stdout).toContain('No models matching "big-pickle"');
    expect(failed.stderr).toContain("OpenCode dependency installation failed");
    expect(failed.stderr).toContain("npm ci --ignore-scripts --prefix");
    expect(existsSync(join(value.extension, "node_modules"))).toBe(false);
    expect(existsSync(join(value.extension, ".install-lock"))).toBe(false);
    writeFileSync(npm, installer);
    const retried = startPi(value);
    expect(retried.status).toBe(0);
    expect(retried.stdout).toContain("big-pickle");
  } finally {
    rmSync(value.directory, { recursive: true, force: true });
  }
}, 30000);

test("offline startup explains missing dependencies without invoking npm", () => {
  const value = fixture();
  try {
    const result = startPi(value, ["--offline"]);
    expect(result.error).toBeUndefined();
    expect(result.stdout).toContain('No models matching "big-pickle"');
    expect(result.stderr).toContain(
      "dependencies are missing and Pi is offline",
    );
    expect(existsSync(value.log)).toBe(false);
    expect(existsSync(join(value.extension, ".install-lock"))).toBe(false);
  } finally {
    rmSync(value.directory, { recursive: true, force: true });
  }
}, 30000);

test("concurrent Pi startups share one dependency installation", () => {
  const value = fixture(250);
  try {
    const { args, options } = invocation(value);
    const result = spawnSync(
      "bash",
      [
        "-c",
        '"$@" & first=$!; "$@" & second=$!; wait "$first"; a=$?; wait "$second"; b=$?; test "$a" -eq 0 && test "$b" -eq 0',
        "bash",
        piExecutable as string,
        ...args,
      ],
      options,
    );
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.stderr).not.toContain("Failed to load extension");
    expect(readFileSync(value.log, "utf8").trim().split("\n")).toHaveLength(1);
  } finally {
    rmSync(value.directory, { recursive: true, force: true });
  }
}, 30000);

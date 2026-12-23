import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const execute = promisify(execFile);
const directory = dirname(fileURLToPath(import.meta.url));
const dependency = join(directory, "node_modules/undici/index.js");
const lock = join(directory, ".install-lock");

async function installDependencies(): Promise<void> {
  const deadline = Date.now() + 125000;
  while (true) {
    try {
      await mkdir(lock);
      break;
    } catch (error) {
      if (
        !(error instanceof Error) ||
        !("code" in error) ||
        error.code !== "EEXIST"
      )
        throw error;
      if (Date.now() >= deadline) {
        throw new Error(
          `Timed out waiting for OpenCode dependency installation. If no installer is running, remove ${lock} and restart Pi.`,
        );
      }
      await delay(100);
    }
  }

  try {
    if (existsSync(dependency)) return;
    const manualInstall = `npm ci --ignore-scripts --prefix ${JSON.stringify(directory)}`;
    if (process.env.PI_OFFLINE === "1" || process.argv.includes("--offline")) {
      throw new Error(
        `OpenCode dependencies are missing and Pi is offline. Run: ${manualInstall}`,
      );
    }
    console.error("[opencode-free] Installing missing dependencies...");
    try {
      await execute(
        "npm",
        ["ci", "--ignore-scripts", "--omit=dev", "--no-audit", "--no-fund"],
        {
          cwd: directory,
          timeout: 120000,
          maxBuffer: 1024 * 1024,
        },
      );
    } catch (error) {
      await rm(join(directory, "node_modules"), {
        recursive: true,
        force: true,
      });
      throw new Error(
        `OpenCode dependency installation failed. Run: ${manualInstall}`,
        { cause: error },
      );
    }
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
}

export default async function opencodeFree(pi: ExtensionAPI): Promise<void> {
  if (!existsSync(dependency) || existsSync(lock)) await installDependencies();
  const { default: register } = await import("./provider.js");
  register(pi);
}

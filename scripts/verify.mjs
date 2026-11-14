#!/usr/bin/env node
/**
 * One command that mirrors CI: backend static+unit, then frontend
 * lint / typecheck / build / unit+coverage / e2e.
 *
 * Usage:
 *   node scripts/verify.mjs            # everything CI runs
 *   node scripts/verify.mjs backend
 *   node scripts/verify.mjs frontend
 *   node scripts/verify.mjs e2e
 *   node scripts/verify.mjs load       # opt-in backend soak
 *   node scripts/verify.mjs visual     # opt-in visual regression (RUN_VISUAL=1)
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import process from "node:process";

const root = path.resolve(import.meta.dirname, "..");
const backend = path.join(root, "main", "app", "backend");
const frontend = path.join(root, "main", "app", "frontend");
const isWindows = process.platform === "win32";

function pythonPath() {
  const venv = path.join(backend, ".venv", isWindows ? "Scripts" : "bin", isWindows ? "python.exe" : "python");
  return existsSync(venv) ? venv : isWindows ? "python" : "python3";
}

const steps = {
  backend: [
    [pythonPath(), ["-m", "pytest", "-m", "not integration and not load", "-q",
      "--cov=.", "--cov-report=term", "--cov-report=xml", "--cov-report=json", "--cov-fail-under=80"], backend],
  ],
  build: [
    ["npm", ["ci"], frontend],
  ],
  frontend: [
    ["npm", ["run", "lint"], frontend],
    ["npm", ["run", "typecheck"], frontend],
    ["npm", ["run", "build"], frontend],
    ["npx", ["vitest", "run", "--coverage"], frontend],
  ],
  e2e: [
    ["npx", ["playwright", "install", "chromium"], frontend],
    ["npx", ["playwright", "test", "--config", "e2e/playwright.config.js"], frontend],
  ],
  load: [
    [pythonPath(), ["-m", "pytest", "-m", "load", "-q", "-s", "tests/load"], backend],
  ],
  visual: [
    ["npx", ["playwright", "test", "--config", "e2e/playwright.config.js", "e2e/specs/visual.spec.js"], frontend],
  ],
};

function run(command, args, cwd) {
  return new Promise((resolve, reject) => {
    const quote = (value) => (/\s/.test(value) ? `"${value}"` : value);
    const line = [command, ...args].map(quote).join(" ");
    console.log(`\n▶ ${line}  (${path.relative(root, cwd) || "."})`);
    const child = spawn(line, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      shell: true,
      env: { ...process.env, CI: process.env.CI ?? "" },
    });
    child.stdout.on("data", (chunk) => process.stdout.write(chunk));
    child.stderr.on("data", (chunk) => process.stderr.write(chunk));
    child.on("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(`${line} exited with ${code}`)),
    );
    child.on("error", reject);
  });
}

const target = process.argv[2] ?? "all";

async function main() {
  if (target === "all") {
    // A clean clone has no node_modules; a local rerun should not churn it
    // (and Windows locks esbuild.exe while Vite is running).
    const needsInstall = !existsSync(path.join(frontend, "node_modules")) || process.env.CI;
    if (needsInstall) await run(...steps.build[0]);
    await run(...steps.backend[0]);
    for (const step of steps.frontend) await run(...step);
    await run(...steps.e2e[0]);
    await run(...steps.e2e[1]);
    return;
  }
  const list = steps[target];
  if (!list) {
    console.error(`Unknown target '${target}'. Use: all | backend | build | frontend | e2e | load | visual`);
    process.exit(2);
  }
  for (const step of list) await run(...step);
}

main().catch((error) => {
  console.error(`\n✖ ${error.message}`);
  process.exit(1);
});

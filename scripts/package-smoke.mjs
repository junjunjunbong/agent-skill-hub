#!/usr/bin/env node
/**
 * Packaged-CLI smoke test (Phase 6 §P6-E). Verifies, on the current OS:
 *  1. `npm pack` produces a tarball containing only the allowlisted files —
 *     dist, package.json, README, LICENSE, NOTICE, THIRD_PARTY_NOTICES.md —
 *     and none of src/tests/fixtures/docs/local state.
 *  2. The tarball installs into a fresh temp project.
 *  3. `npx agent-skill-hub --version` prints the package version.
 *  4. `npx agent-skill-hub --no-open` under a fresh temp home serves the UI
 *     shell and health endpoint, keeps the API session-gated, and completes
 *     its initial scan.
 * Exits non-zero with a reason on any failure. Never touches the real home.
 */
import { execFile, spawn } from "node:child_process";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const npmCommand = process.platform === "win32" ? "npm.cmd" : "npm";
const npxCommand = process.platform === "win32" ? "npx.cmd" : "npx";
// Windows .cmd shims need a shell to execute.
const useShell = process.platform === "win32";
/** Every child command gets a hard deadline so CI fails loud, never hangs. */
const EXEC_TIMEOUT_MS = 10 * 60_000;

const cleanups = [];
function fail(message) {
  console.error(`\npackage-smoke: FAIL — ${message}`);
  process.exitCode = 1;
}

// Absolute backstop: if teardown ever wedges (orphaned grandchildren holding
// pipes kept earlier CI runs alive for an hour), report and exit non-zero.
const watchdog = setTimeout(
  () => {
    console.error("\npackage-smoke: FAIL — global watchdog hit (15 minutes); forcing exit");
    process.exit(1);
  },
  15 * 60_000,
);

async function main() {
  const packageJson = JSON.parse(
    await fs.readFile(path.join(repoRoot, "package.json"), "utf8"),
  );
  const version = packageJson.version;

  // --- 1. Pack and validate the file list. -------------------------------
  console.log("package-smoke: packing tarball...");
  const packDestination = await fs.mkdtemp(path.join(os.tmpdir(), "ash-pack-"));
  cleanups.push(() => fs.rm(packDestination, { recursive: true, force: true }));
  const { stdout: packJson } = await execFileAsync(
    npmCommand,
    ["pack", "--json", "--foreground-scripts=false", "--pack-destination", packDestination],
    { cwd: repoRoot, shell: useShell, maxBuffer: 16 * 1024 * 1024, timeout: EXEC_TIMEOUT_MS },
  );
  // Lifecycle script output can precede the JSON; parse from the first '['.
  const jsonStart = packJson.indexOf("[");
  if (jsonStart === -1) {
    return fail(`npm pack produced no JSON output:\n${packJson}`);
  }
  const packInfo = JSON.parse(packJson.slice(jsonStart))[0];
  const tarballPath = path.join(packDestination, packInfo.filename);

  const allowedExact = new Set([
    "package.json",
    "README.md",
    "LICENSE",
    "NOTICE",
    "THIRD_PARTY_NOTICES.md",
  ]);
  const forbiddenPrefixes = [
    "src/",
    "tests/",
    "fixtures/",
    "docs/",
    "scripts/",
    ".github/",
    ".agent-skill-hub/",
    "snapshots/",
    "node_modules/",
  ];
  const forbiddenNames = ["HANDOFF.md", ".env"];
  for (const file of packInfo.files) {
    const p = file.path;
    if (allowedExact.has(p) || p.startsWith("dist/")) {
      if (forbiddenNames.some((name) => p.endsWith(name))) {
        return fail(`tarball contains forbidden file: ${p}`);
      }
      continue;
    }
    return fail(`tarball contains unexpected file outside the allowlist: ${p}`);
  }
  for (const prefix of forbiddenPrefixes) {
    if (packInfo.files.some((file) => file.path.startsWith(prefix))) {
      return fail(`tarball contains forbidden tree: ${prefix}`);
    }
  }
  const filePaths = packInfo.files.map((file) => file.path);
  for (const required of [
    "dist/node/cli/index.js",
    "dist/web/index.html",
    "package.json",
    "README.md",
    "LICENSE",
    "NOTICE",
    "THIRD_PARTY_NOTICES.md",
  ]) {
    if (!filePaths.includes(required)) {
      return fail(`tarball is missing required file: ${required}`);
    }
  }
  console.log(
    `package-smoke: tarball ok (${packInfo.files.length} files, ${packInfo.size} bytes)`,
  );

  // --- 2. Install into a fresh temp project. -----------------------------
  console.log("package-smoke: installing tarball into a clean temp project...");
  const tempProject = await fs.mkdtemp(path.join(os.tmpdir(), "ash-smoke-proj-"));
  cleanups.push(() => fs.rm(tempProject, { recursive: true, force: true }));
  await fs.writeFile(
    path.join(tempProject, "package.json"),
    JSON.stringify({ name: "ash-smoke", private: true }),
    "utf8",
  );
  await execFileAsync(npmCommand, ["install", "--no-audit", "--no-fund", tarballPath], {
    cwd: tempProject,
    shell: useShell,
    maxBuffer: 16 * 1024 * 1024,
    timeout: EXEC_TIMEOUT_MS,
  });

  // --- 3. --version through the installed bin. ---------------------------
  const { stdout: versionOut } = await execFileAsync(
    npxCommand,
    ["--no-install", "agent-skill-hub", "--version"],
    { cwd: tempProject, shell: useShell, timeout: EXEC_TIMEOUT_MS },
  );
  if (versionOut.trim() !== version) {
    return fail(`--version printed "${versionOut.trim()}", expected "${version}"`);
  }
  console.log(`package-smoke: version ok (${version})`);

  // --- 4. Start against a fresh temp home; check UI, health, gate, scan. --
  const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "ash-smoke-home-"));
  cleanups.push(() => fs.rm(tempHome, { recursive: true, force: true }));
  const port = await freePort();
  console.log(`package-smoke: starting server on 127.0.0.1:${port}...`);
  // detached on POSIX puts npx + the sh shim + the node server into one
  // process group we can kill as a tree; earlier CI runs orphaned the server
  // (npx does not always forward signals), which kept our stdout pipe open
  // and the job alive for an hour. Windows uses taskkill /T for the same.
  const child = spawn(
    npxCommand,
    ["--no-install", "agent-skill-hub", "start", "--no-open", "--port", String(port)],
    {
      cwd: tempProject,
      shell: useShell,
      detached: process.platform !== "win32",
      env: { ...process.env, AGENT_SKILL_HUB_HOME: tempHome },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let childOutput = "";
  child.stdout.on("data", (chunk) => {
    childOutput += String(chunk);
  });
  child.stderr.on("data", (chunk) => {
    childOutput += String(chunk);
  });
  const killTree = (signal) => {
    if (child.pid === undefined) {
      return;
    }
    try {
      if (process.platform === "win32") {
        execFile("taskkill", ["/pid", String(child.pid), "/T", "/F"], () => {});
      } else {
        process.kill(-child.pid, signal);
      }
    } catch {
      // Tree already gone.
    }
  };
  let childStopped = false;
  const stopChild = () =>
    new Promise((resolve) => {
      if (childStopped) {
        resolve(undefined);
        return;
      }
      const finish = (how) => {
        if (childStopped) {
          return;
        }
        childStopped = true;
        // Destroy our pipe read ends: a surviving grandchild writer can then
        // no longer keep this process's event loop alive.
        child.stdout.destroy();
        child.stderr.destroy();
        console.log(`package-smoke: server stopped (${how}, exitCode=${String(child.exitCode)})`);
        resolve(undefined);
      };
      // Never wait on the child forever — npx signal forwarding differs per
      // OS; after 10s we hard-kill the tree and move on regardless.
      const deadline = setTimeout(() => {
        killTree("SIGKILL");
        finish("deadline");
      }, 10_000);
      if (child.exitCode !== null) {
        clearTimeout(deadline);
        killTree("SIGKILL");
        finish("already-exited");
        return;
      }
      child.once("exit", () => {
        clearTimeout(deadline);
        killTree("SIGKILL");
        finish("exit-event");
      });
      killTree("SIGTERM");
      setTimeout(() => killTree("SIGKILL"), 3000).unref();
    });
  cleanups.push(stopChild);

  try {
    await waitFor(() => childOutput.includes("listening on"), 30_000, () => childOutput);

    const base = `http://127.0.0.1:${port}`;
    const health = await fetch(`${base}/api/v1/health`);
    if (health.status !== 200) {
      return fail(`health returned ${health.status}`);
    }
    const shell = await fetch(base);
    const shellBody = await shell.text();
    if (shell.status !== 200 || !shellBody.includes("<div id=\"root\">")) {
      return fail(`UI shell not served (status ${shell.status})`);
    }
    const gated = await fetch(`${base}/api/v1/platforms`);
    if (gated.status !== 401) {
      return fail(`expected 401 for unauthenticated API, got ${gated.status}`);
    }
    // The one-time link is printed by --no-open; exchanging it must work.
    await waitFor(() => /#bootstrap=[A-Za-z0-9_-]+/.test(childOutput), 10_000, () => childOutput);
    const token = childOutput.match(/#bootstrap=([A-Za-z0-9_-]+)/)?.[1];
    const exchange = await fetch(`${base}/api/v1/session/exchange`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token }),
    });
    if (exchange.status !== 200) {
      return fail(`bootstrap exchange failed with ${exchange.status}`);
    }
    const cookie = String(exchange.headers.get("set-cookie")).split(";", 1)[0];
    const authed = await fetch(`${base}/api/v1/platforms`, { headers: { cookie } });
    if (authed.status !== 200) {
      return fail(`authenticated platforms read failed with ${authed.status}`);
    }
    await waitFor(() => childOutput.includes("initial scan done"), 60_000, () => childOutput);
    console.log("package-smoke: server, session gate and initial scan ok");
  } finally {
    await stopChild();
  }

  console.log("package-smoke: PASS");
}

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.once("error", reject);
    probe.listen({ port: 0, host: "127.0.0.1" }, () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

async function waitFor(predicate, timeoutMs, context) {
  const start = Date.now();
  for (;;) {
    if (predicate()) {
      return;
    }
    if (Date.now() - start > timeoutMs) {
      throw new Error(`timed out after ${timeoutMs}ms; output so far:\n${context()}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

try {
  await main();
} catch (error) {
  fail(error instanceof Error ? (error.stack ?? error.message) : String(error));
} finally {
  for (const cleanup of cleanups.reverse()) {
    try {
      await cleanup();
    } catch {
      // Best-effort cleanup of temp directories.
    }
  }
  clearTimeout(watchdog);
  // Deterministic exit: leftover handles (orphaned pipes, pooled fetch
  // sockets) must never keep a finished smoke run alive on any OS.
  process.exit(process.exitCode ?? 0);
}

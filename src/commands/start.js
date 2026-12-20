import fsSync from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DEFAULT_PORT, MINDROOT_DIR, ensureConfig } from "../paths.js";
import { UNIT, journalTail, systemctl, unitLoaded, unitStatus } from "../systemd.js";
import { open } from "../store/db.js";
import { createServer } from "../server.js";

const BIN_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "bin",
  "mindroot.js",
);
const PID_FILE = path.join(MINDROOT_DIR, "mindroot.pid");
const LOG_FILE = path.join(MINDROOT_DIR, "mindroot.log");
const START_TIMEOUT_MS = 15_000;
// The systemd unit sets MINDROOT_SYSTEMD: systemd tracks the process it starts, so no pidfile is
// kept for it.
const PID_ENABLED = !process.env.MINDROOT_SYSTEMD;

function readPid() {
  if (!PID_ENABLED) return null;
  try {
    const pid = Number(fsSync.readFileSync(PID_FILE, "utf8").trim());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function clearPid() {
  if (!PID_ENABLED) return;
  try {
    fsSync.unlinkSync(PID_FILE);
  } catch {}
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function healthy(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000) });
    return res.ok;
  } catch {
    return false;
  }
}

// Polls /health until it answers or `ms` passes, and gives up early once `starting()` reports
// that nothing is starting anymore.
async function waitFor(port, ms, starting = () => true, healthyFn = healthy) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await healthyFn(port)) return true;
    if (!starting()) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

export function isRunning() {
  const pid = readPid();
  return pid !== null && pidAlive(pid) ? pid : null;
}

// The service runs one of two ways: as the systemd user unit installed by `mindroot install
// systemd`, or as a detached process started here. While the unit is loaded, systemd owns the
// process and the port, so every command acts through systemctl.

// A unit that gave up restarting (start limit) must be reset before it starts again.
function act(run, action) {
  try {
    run([action, UNIT]);
  } catch (error) {
    run(["reset-failed", UNIT]);
    try {
      run([action, UNIT]);
    } catch {
      throw error;
    }
  }
}

// Reports the unit's service once it is active and answers /health; gives up as soon as systemd
// reports the unit failed or is no longer starting.
async function reportUnit(cfg, run, healthyFn, journal) {
  const gone = () => ["failed", "inactive"].includes(unitStatus(run).ActiveState);
  if (await waitFor(cfg.port, START_TIMEOUT_MS, () => !gone(), healthyFn)) {
    const { ActiveState, MainPID } = unitStatus(run);
    if (ActiveState === "active") {
      console.log(`started (pid ${MainPID}, ${UNIT})`);
      console.log(`dashboard: http://127.0.0.1:${cfg.port}/`);
      console.log(`logs: journalctl --user -u ${UNIT}`);
      return true;
    }
  }
  console.error(`failed to start ${UNIT} — last journal lines:`);
  console.error(journal());
  process.exitCode = 1;
  return false;
}

export async function start(argv = [], { managed = unitLoaded, run = systemctl, healthyFn = healthy, journal = journalTail } = {}) {
  if (argv.some((arg) => arg !== "--foreground")) {
    throw new Error("usage: mindroot start [--foreground]");
  }
  const { cfg } = ensureConfig();

  if (argv.includes("--foreground")) {
    return runForeground(cfg);
  }

  if (managed()) {
    const { ActiveState, MainPID } = unitStatus(run);
    if (ActiveState === "active") {
      console.log(`mindroot already running (pid ${MainPID}, ${UNIT})`);
      return;
    }
    console.log(`starting mindroot on http://127.0.0.1:${cfg.port} ...`);
    act(run, "start");
    if (await reportUnit(cfg, run, healthyFn, journal)) console.log("stop: mindroot stop");
    return;
  }

  const existing = isRunning();
  if (existing) {
    console.log(`mindroot already running (pid ${existing})`);
    return;
  }

  fsSync.mkdirSync(MINDROOT_DIR, { recursive: true });
  const out = fsSync.openSync(LOG_FILE, "a");
  const child = spawn(process.execPath, [BIN_PATH, "start", "--foreground"], {
    detached: true,
    stdio: ["ignore", out, out],
  });
  child.unref();
  fsSync.writeFileSync(PID_FILE, String(child.pid));

  console.log(`starting mindroot on http://127.0.0.1:${cfg.port} ...`);
  if (await waitFor(cfg.port, START_TIMEOUT_MS) && pidAlive(child.pid)) {
    console.log(`started (pid ${child.pid})`);
    console.log(`dashboard: http://127.0.0.1:${cfg.port}/`);
    console.log(`logs: ${LOG_FILE}`);
    console.log(`stop: mindroot stop`);
  } else {
    console.error(`failed to start — last log lines:`);
    try {
      const log = fsSync.readFileSync(LOG_FILE, "utf8").trimEnd();
      console.error(log.split("\n").slice(-10).join("\n"));
    } catch {}
    clearPid();
    process.exitCode = 1;
  }
}

function runForeground(cfg) {
  if (PID_ENABLED) fsSync.writeFileSync(PID_FILE, String(process.pid));
  const db = open();
  const server = createServer(db, cfg);
  server.on("error", (err) => {
    if (err.code === "EADDRINUSE") {
      console.error(`port ${cfg.port} is already in use — is mindroot already running? (port config: ${MINDROOT_DIR}/config.json)`);
      process.exit(1);
    }
    throw err;
  });
  server.listen(cfg.port, "127.0.0.1", () => {
    console.log(`mindroot listening on http://127.0.0.1:${cfg.port}`);
    console.log(`press Ctrl+C to stop`);
  });
  const shutdown = () => {
    server.close(() => process.exit(0));
    clearPid();
    setTimeout(() => process.exit(0), 1500).unref();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

// Stops a detached instance through its pidfile; returns its pid, or null when none was running.
async function stopDetached() {
  const pid = readPid();
  if (pid === null || !pidAlive(pid)) {
    clearPid();
    return null;
  }
  process.kill(pid, "SIGTERM");
  for (let i = 0; i < 30 && pidAlive(pid); i++) {
    await new Promise((r) => setTimeout(r, 100));
  }
  if (pidAlive(pid)) {
    process.kill(pid, "SIGKILL");
  }
  clearPid();
  return pid;
}

export async function stop({ managed = unitLoaded, run = systemctl } = {}) {
  if (managed()) {
    act(run, "stop");
    clearPid();
    console.log(`stopped (${UNIT})`);
    return;
  }
  const pid = await stopDetached();
  console.log(pid === null ? "mindroot is not running" : `stopped (pid ${pid})`);
}

export async function restart(options = {}) {
  const { managed = unitLoaded, run = systemctl, healthyFn = healthy, journal = journalTail } = options;
  if (managed()) {
    const { cfg } = ensureConfig();
    console.log(`restarting ${UNIT} ...`);
    act(run, "restart");
    if (await reportUnit(cfg, run, healthyFn, journal)) console.log("stop: mindroot stop");
    return;
  }
  if (isRunning()) await stop(options);
  else clearPid();
  return start([], options);
}

async function probe(port, cfg) {
  const ok = await healthy(port);
  let auth = "unknown";
  if (ok) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/projects`, {
        headers: { authorization: `Bearer ${cfg.apiKey}` },
        signal: AbortSignal.timeout(2000),
      });
      auth = res.ok ? "key ok" : "KEY MISMATCH — update your MCP client's Bearer key from ~/.mindroot/config.json";
    } catch {
      auth = "check failed";
    }
  }
  return `http://127.0.0.1:${port}, health: ${ok ? "ok" : "unreachable"}, auth: ${auth}`;
}

export async function status({ managed = unitLoaded, run = systemctl } = {}) {
  const { cfg } = ensureConfig();
  const port = cfg.port ?? DEFAULT_PORT;
  if (managed()) {
    const { ActiveState, MainPID } = unitStatus(run);
    if (ActiveState !== "active") {
      const hint = ActiveState === "failed" ? ` — see journalctl --user -u ${UNIT}` : "";
      console.log(`mindroot is not running (${UNIT}: ${ActiveState}${hint})`);
      return;
    }
    console.log(`mindroot is running (pid ${MainPID}, ${UNIT}, ${await probe(port, cfg)})`);
    return;
  }
  const pid = isRunning();
  if (pid === null) {
    console.log("mindroot is not running");
    return;
  }
  console.log(`mindroot is running (pid ${pid}, ${await probe(port, cfg)})`);
}

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mindroot-systemd-"));
process.env.MINDROOT_DIR = path.join(dir, "store");
const { UNIT, systemctl, unitLoaded } = await import("../src/systemd.js");
const { CONFIG_PATH, MINDROOT_DIR } = await import("../src/paths.js");
const { start, stop, restart, status } = await import("../src/commands/start.js");
const { installSystemd, systemdUnit } = await import("../src/commands/install.js");

// Stands in for the service: answers /health and the authenticated probe like the real one.
const stub = http.createServer((req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end("{}");
});

before(async () => {
  await new Promise((resolve) => stub.listen(0, "127.0.0.1", resolve));
  fs.mkdirSync(MINDROOT_DIR, { recursive: true });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify({ apiKey: "test-only-key", port: stub.address().port }));
});

after(() => new Promise((resolve) => stub.close(resolve)));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

// Stands in for `systemctl --user`: records every call, moves the unit to the state each action
// implies, and answers `show` with that state.
function fakeSystemd(initial = "inactive", transitions = { start: "active", restart: "active", stop: "inactive" }) {
  const calls = [];
  let state = initial;
  const run = (args) => {
    calls.push(args);
    state = transitions[args[0]] ?? state;
    if (args[0] === "show") return `ActiveState=${state}\nMainPID=${state === "active" ? 4242 : 0}`;
    return "";
  };
  return { calls, actions: () => calls.filter((args) => args[0] !== "show"), run };
}

// Stands in for the system tools `install systemd` runs; `commands()` lists them without the
// unit state queries.
function fakeExec(systemd, { lingerFails = false, systemdMissing = false } = {}) {
  const calls = [];
  const exec = (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd === "systemctl" && systemdMissing) throw Object.assign(new Error("spawn systemctl ENOENT"), { code: "ENOENT" });
    if (cmd === "loginctl" && lingerFails) throw new Error("Interactive authentication required.");
    return cmd === "systemctl" && args[0] === "--user" ? systemd.run(args.slice(1)) : "";
  };
  const commands = () => calls.filter(([cmd, ...args]) => !(cmd === "systemctl" && args[1] === "show"));
  return { commands, exec };
}

const managed = (systemd, extra = {}) => ({ managed: () => true, run: systemd.run, journal: () => "", ...extra });
const install = (tools, home, loaded = () => false) =>
  installSystemd({ run: tools.exec, home, loaded, initialize: async () => {} });

test("systemd unit always restarts the foreground service", () => {
  const unit = systemdUnit({ nodeBin: "/opt/node/bin/node", mindrootBin: "/home/user/mindroot space/bin/mindroot.js", mindrootDir: "" });
  assert.ok(unit.includes('ExecStart="/opt/node/bin/node" "/home/user/mindroot space/bin/mindroot.js" start --foreground'));
  // systemd tracks the process, so the service keeps no pidfile.
  assert.ok(unit.includes('Environment="MINDROOT_SYSTEMD=1"'));
  assert.ok(unit.includes("Restart=always"));
  assert.ok(unit.includes("RestartSec=2"));
  // A start that keeps failing must stop looping instead of retrying forever.
  assert.ok(unit.includes("StartLimitIntervalSec=60"));
  assert.ok(unit.includes("StartLimitBurst=10"));
  assert.ok(unit.includes("WantedBy=default.target"));
  assert.ok(!unit.includes("MINDROOT_DIR"));
});

test("systemd unit pins MINDROOT_DIR when installed with one", () => {
  assert.ok(systemdUnit({ mindrootDir: "/custom/mindroot dir" }).includes('Environment="MINDROOT_DIR=/custom/mindroot dir"'));
  assert.ok(systemdUnit({ mindrootDir: '/custom/mind"root' }).includes(String.raw`Environment="MINDROOT_DIR=/custom/mind\"root"`));
});

test("start, stop and restart act through the user unit when it is loaded", async (t) => {
  const logged = [];
  t.mock.method(console, "log", (line) => logged.push(line));
  const systemd = fakeSystemd();
  await start([], managed(systemd));
  await stop(managed(systemd));
  await restart(managed(systemd));
  assert.deepEqual(systemd.actions(), [["start", UNIT], ["stop", UNIT], ["restart", UNIT]]);
  assert.ok(logged.includes(`started (pid 4242, ${UNIT})`));
  assert.ok(logged.includes(`stopped (${UNIT})`));
});

test("start leaves an active unit alone", async (t) => {
  const logged = [];
  t.mock.method(console, "log", (line) => logged.push(line));
  const systemd = fakeSystemd("active", {});
  await start([], managed(systemd));
  assert.deepEqual(systemd.actions(), []);
  assert.ok(logged.includes(`mindroot already running (pid 4242, ${UNIT})`));
});

test("a unit that gave up restarting is reset before the retry", async (t) => {
  t.mock.method(console, "log", () => {});
  const calls = [];
  let attempts = 0;
  await restart({
    managed: () => true,
    run: (args) => {
      calls.push(args);
      if (args[0] === "restart" && ++attempts === 1) throw new Error("Start limit hit.");
      if (args[0] === "show") return "ActiveState=active\nMainPID=4242";
      return "";
    },
  });
  assert.deepEqual(calls, [["restart", UNIT], ["reset-failed", UNIT], ["restart", UNIT], ["show", UNIT, "-p", "ActiveState", "-p", "MainPID"]]);
});

test("a failed unit is reported with its journal tail and a non-zero exit", async (t) => {
  t.after(() => { process.exitCode = undefined; });
  const errors = [];
  t.mock.method(console, "error", (line) => errors.push(line));
  t.mock.method(console, "log", () => {});
  const systemd = fakeSystemd("failed", {});
  await start([], managed(systemd, { healthyFn: async () => false, journal: () => "Error: bind EADDRINUSE 127.0.0.1:7620" }));
  assert.equal(process.exitCode, 1);
  assert.deepEqual(errors, [`failed to start ${UNIT} — last journal lines:`, "Error: bind EADDRINUSE 127.0.0.1:7620"]);
  assert.deepEqual(systemd.actions(), [["start", UNIT]]);
});

test("start rejects unknown options", async () => {
  await assert.rejects(start(["--bogus"]), /usage: mindroot start \[--foreground\]/);
  await assert.rejects(start(["--foreground", "extra"]), /usage: mindroot start \[--foreground\]/);
});

test("status reports the unit state instead of the pidfile", async (t) => {
  const logged = [];
  t.mock.method(console, "log", (line) => logged.push(line));
  await status(managed(fakeSystemd("active", {})));
  await status(managed(fakeSystemd("inactive", {})));
  await status(managed(fakeSystemd("failed", {})));
  assert.deepEqual(logged, [
    `mindroot is running (pid 4242, ${UNIT}, http://127.0.0.1:${stub.address().port}, health: ok, auth: key ok)`,
    `mindroot is not running (${UNIT}: inactive)`,
    `mindroot is not running (${UNIT}: failed — see journalctl --user -u ${UNIT})`,
  ]);
});

test("unitLoaded reports whether the user manager has the unit", { skip: process.platform !== "linux" }, (t) => {
  try {
    assert.equal(systemctl(["show", "default.target", "-p", "LoadState", "--value"]), "loaded");
  } catch (error) {
    t.skip(`no systemd user manager available: ${error.message}`);
    return;
  }
  assert.equal(unitLoaded("default.target"), true);
  assert.equal(unitLoaded("mindroot-missing-unit.service"), false);
});

const SETUP = [
  ["systemctl", "--version"],
  ["loginctl", "enable-linger"],
  ["systemctl", "--user", "daemon-reload"],
  ["systemctl", "--user", "enable", UNIT],
];

test("install systemd writes the unit, enables lingering and starts the unit", async (t) => {
  t.mock.method(console, "log", () => {});
  const tools = fakeExec(fakeSystemd());
  const home = path.join(dir, "home");
  const unitPath = await install(tools, home);
  assert.equal(unitPath, path.join(home, ".config", "systemd", "user", UNIT));
  assert.equal(await fs.promises.readFile(unitPath, "utf8"), systemdUnit());
  if (process.platform !== "win32") assert.equal(fs.statSync(unitPath).mode & 0o777, 0o600);
  assert.deepEqual(tools.commands(), [...SETUP, ["systemctl", "--user", "start", UNIT]]);
});

test("re-running install systemd restarts an active unit only when the unit file changed", async (t) => {
  t.mock.method(console, "log", () => {});
  const home = path.join(dir, "home-again");
  const unitPath = path.join(home, ".config", "systemd", "user", UNIT);
  const run = async () => {
    const tools = fakeExec(fakeSystemd("active", {}));
    await install(tools, home, () => true);
    return tools.commands();
  };
  await run();
  assert.equal(await fs.promises.readFile(unitPath, "utf8"), systemdUnit());
  await fs.promises.writeFile(unitPath, "# stale unit\n");
  assert.deepEqual(await run(), [...SETUP, ["systemctl", "--user", "restart", UNIT]]);
  assert.deepEqual(await run(), SETUP);
});

test("a lingering failure is a warning: the unit is still enabled and started", async (t) => {
  const errors = [];
  t.mock.method(console, "error", (line) => errors.push(line));
  t.mock.method(console, "log", () => {});
  const tools = fakeExec(fakeSystemd(), { lingerFails: true });
  const unitPath = await install(tools, path.join(dir, "home-linger"));
  assert.ok(fs.existsSync(unitPath));
  assert.match(errors[0], /warning: could not enable lingering; mindroot will start on login instead of boot/);
  assert.deepEqual(tools.commands(), [...SETUP, ["systemctl", "--user", "start", UNIT]]);
});

test("install systemd explains when systemd is missing and writes nothing", async () => {
  const home = path.join(dir, "home-missing");
  const tools = fakeExec(fakeSystemd(), { systemdMissing: true });
  await assert.rejects(install(tools, home), /systemd is required: .*spawn systemctl ENOENT/);
  assert.ok(!fs.existsSync(home));
});

test("install systemd hands the port over from a running detached instance", async (t) => {
  t.mock.method(console, "log", () => {});
  const detached = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000);"], { stdio: "ignore" });
  const exited = new Promise((resolve) => detached.once("exit", resolve));
  const pidFile = path.join(MINDROOT_DIR, "mindroot.pid");
  fs.writeFileSync(pidFile, String(detached.pid));
  const tools = fakeExec(fakeSystemd());
  await install(tools, path.join(dir, "home-handover"));
  await exited;
  assert.equal(fs.existsSync(pidFile), false);
  assert.deepEqual(tools.commands(), [...SETUP, ["systemctl", "--user", "start", UNIT]]);
});

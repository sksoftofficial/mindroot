import { execFileSync } from "node:child_process";
import fs from "node:fs";

// The user unit written by `mindroot install systemd`. While it is loaded, systemd owns the
// service process and the port: the CLI must act through it, because a detached process started
// beside it only races the unit for the port and leaves it failing in a restart loop.
export const UNIT = "mindroot.service";

// systemctl --user needs the per-user runtime directory to find the user manager's bus, which a
// process started outside a login session may lack.
export function userManagerEnv() {
  const uid = process.getuid?.();
  const runtime = process.env.XDG_RUNTIME_DIR ?? (uid !== undefined && fs.existsSync(`/run/user/${uid}`) ? `/run/user/${uid}` : undefined);
  return runtime ? { ...process.env, XDG_RUNTIME_DIR: runtime } : process.env;
}

export function run(cmd, args, env = userManagerEnv()) {
  try {
    return execFileSync(cmd, args, { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch (err) {
    const detail = String(err.stderr || err.message).trim().split("\n").pop();
    throw new Error(`${cmd} ${args.join(" ")} failed${detail ? `: ${detail}` : ""}`);
  }
}

export function systemctl(args, env = userManagerEnv()) {
  return run("systemctl", ["--user", ...args], env);
}

// True when the unit file is loaded in the user manager. A missing, broken or masked unit, or no
// user manager at all, means the CLI runs the service itself.
export function unitLoaded(unit = UNIT) {
  if (process.platform !== "linux") return false;
  try {
    return systemctl(["show", unit, "-p", "LoadState", "--value"]) === "loaded";
  } catch {
    return false;
  }
}

// ActiveState (active, inactive, failed, activating, ...) and MainPID as the user manager
// reports them; "unknown" when systemd cannot be asked.
export function unitStatus(run = systemctl, unit = UNIT) {
  try {
    return Object.fromEntries(run(["show", unit, "-p", "ActiveState", "-p", "MainPID"])
      .split("\n").map((line) => line.split("=", 2)));
  } catch {
    return { ActiveState: "unknown", MainPID: "0" };
  }
}

export function journalTail(lines = 10, unit = UNIT) {
  try {
    return run("journalctl", ["--user", "-u", unit, "-n", String(lines), "--no-pager", "-o", "cat"]);
  } catch {
    return "";
  }
}

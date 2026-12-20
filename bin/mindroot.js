#!/usr/bin/env node

import { call, tools } from "../src/commands/mcp.js";
import { dashboard } from "../src/commands/dashboard.js";

const [command, ...rest] = process.argv.slice(2);

const usage = `mindroot — persistent memory for AI agents

Usage:
  mindroot init                             Initialize store and download model
  mindroot install <opencode|claude|codex>  Initialize, start, and configure a coding agent globally
  mindroot install systemd                  Install an auto-starting systemd user service (Linux)
  mindroot start [--foreground]             Start the service in the background (or foreground)
  mindroot stop                             Stop the running service
  mindroot restart                          Restart the service (stop + start)
  mindroot status                           Show whether the service is running
  mindroot dashboard                        Open the dashboard in your browser
  mindroot call <tool> ['<json arguments>' | -]
                                                 Call a tool exactly as a model does: same endpoint, same arguments, same text back
  mindroot tools [<name>] [--pretty]        Print the tool catalog the model receives, as the service sends it
`;

// The service commands load below, on demand: they pull in the database driver, whose startup
// warning must not land on `call` and `tools`, where the CLI's output is the tool's output.
async function main() {
  switch (command) {
    case undefined:
    case "--help":
    case "-h":
    case "help":
      return console.log(usage);
    case "init":
      return (await import("../src/commands/init.js")).init();
    case "install":
      return (await import("../src/commands/install.js")).install(rest);
    case "start":
      return (await import("../src/commands/start.js")).start(rest);
    case "stop":
      return (await import("../src/commands/start.js")).stop();
    case "restart":
      return (await import("../src/commands/start.js")).restart();
    case "status":
      return (await import("../src/commands/start.js")).status();
    case "dashboard":
      return dashboard();
    case "call": {
      // The text is what the model would read; a failed tool call goes to stderr and sets the exit code.
      const out = await call(rest);
      (out.ok ? process.stdout : process.stderr).write(out.text + "\n");
      if (!out.ok) process.exitCode = 1;
      return;
    }
    case "tools":
      return console.log(await tools(rest));
    default:
      console.log(`unknown command: ${command}\n\n${usage}`);
      process.exit(1);
  }
}

main().catch((err) => {
  console.error(`error: ${err.message ?? err}`);
  process.exit(1);
});

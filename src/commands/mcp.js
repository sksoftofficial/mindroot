import { rpc } from "./cli-api.js";

const CALL_USAGE = "usage: mindroot call <tool> ['<json arguments>' | -]   (- reads the arguments from stdin)";

function readStdin() {
  return new Promise((resolve, reject) => {
    let input = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      input += chunk;
    });
    process.stdin.on("end", () => resolve(input));
    process.stdin.on("error", reject);
  });
}

// Runs one tool exactly as a model's client does: the same endpoint, the same arguments object,
// and the same text back. A failed call returns the message the model would read, with ok false.
export async function call(argv, readInput = readStdin) {
  const [name, raw] = argv;
  if (!name) throw new Error(CALL_USAGE);
  let args;
  try {
    args = JSON.parse(raw === undefined ? "{}" : raw === "-" ? await readInput() : raw);
  } catch (err) {
    throw new Error(`${CALL_USAGE}\narguments must be a JSON object: ${err.message}`);
  }
  if (args === null || typeof args !== "object" || Array.isArray(args)) {
    throw new Error(`${CALL_USAGE}\narguments must be a JSON object`);
  }
  const res = await rpc("tools/call", { name, arguments: args });
  if (res.error) throw new Error(res.error.message);
  return { ok: !res.result.isError, text: res.result.content[0].text };
}

// The tool catalog exactly as the running service sends it to models: asked from the service,
// never rebuilt here, so it cannot drift from what a model's client receives.
export async function tools(argv) {
  const pretty = argv.includes("--pretty");
  const [name] = argv.filter((arg) => arg !== "--pretty");
  const res = await rpc("tools/list", {});
  if (res.error) throw new Error(res.error.message);
  const catalog = res.result.tools;
  const selected = name === undefined ? catalog : catalog.filter((tool) => tool.name === name);
  if (!selected.length) throw new Error(`unknown tool: ${name}. Tools: ${catalog.map((tool) => tool.name).join(", ")}`);
  return JSON.stringify(selected.length === 1 ? selected[0] : selected, null, pretty ? 2 : undefined);
}

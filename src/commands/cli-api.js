import { loadConfig } from "../paths.js";

function base() {
  const cfg = loadConfig();
  return `http://127.0.0.1:${cfg.port ?? 7620}`;
}

export async function api(method, pathname, body) {
  let res;
  try {
    res = await fetch(base() + pathname, {
      method,
      headers: {
        authorization: `Bearer ${loadConfig().apiKey ?? ""}`,
        "content-type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (err) {
    if (err.cause?.code === "ECONNREFUSED") {
      throw new Error("mindroot service is not running — start it with: mindroot start");
    }
    throw err;
  }
  const data = await res.json().catch(() => ({}));
  // The service adds a hint to some errors (a changed API key, for one); keep it.
  if (!res.ok) throw new Error(data.hint ? `${data.error}: ${data.hint}` : (data.error ?? `HTTP ${res.status}`));
  return data;
}

// One JSON-RPC request on the MCP endpoint a model's client uses, so the CLI sees exactly what a model sees.
export async function rpc(method, params) {
  return api("POST", "/mcp", { jsonrpc: "2.0", id: 1, method, params });
}

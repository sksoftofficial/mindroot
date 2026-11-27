import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

let handleRpc, createServer, open, call, tools, CONFIG_PATH, db, server, port;

before(async () => {
  process.env.MINDROOT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "mindroot-cli-"));
  ({ handleRpc } = await import("../src/mcp.js"));
  ({ createServer } = await import("../src/server.js"));
  ({ open } = await import("../src/store/db.js"));
  ({ CONFIG_PATH } = await import("../src/paths.js"));
  ({ call, tools } = await import("../src/commands/mcp.js"));
  db = open();
  server = createServer(db, { port: 0, apiKey: "test-key" });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  port = server.address().port;
  // The CLI reads the port and key from the store's config file, exactly as it does for the real one.
  writeConfig("test-key", port);
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  db.close();
  delete process.env.MINDROOT_DIR;
});

function writeConfig(apiKey, configPort) {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify({ apiKey, port: configPort }));
}

const modelSees = (name, args) =>
  handleRpc(db, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }).then(
    (res) => res.body.result.content[0].text,
  );

test("call returns exactly the text a model receives for the same arguments", async () => {
  const args = { project: "p", path: "n.md", content: "# T\n\n## A\n\na1\n" };
  const saved = await call(["save_note", JSON.stringify(args)]);
  assert.equal(saved.ok, true);
  assert.deepEqual(JSON.parse(saved.text), { path: "n.md", result: "created" });

  // A read is repeatable, so both sides can be compared on the very same call.
  const listed = await call(["list_notes", JSON.stringify({ project: "p" })]);
  assert.equal(listed.text, await modelSees("list_notes", { project: "p" }));
  assert.deepEqual(JSON.parse(listed.text), [{ path: "n.md", title: "T", sections: ["A"] }]);
});

test("call without arguments sends an empty object, and '-' reads the arguments from stdin", async () => {
  assert.deepEqual(JSON.parse((await call(["list_projects"])).text), [{ slug: "p", docs: 1, memories: 0, skills: 0 }]);
  const fromStdin = await call(["read_note", "-"], async () => JSON.stringify({ project: "p", path: "n.md", section: "A" }));
  assert.deepEqual(JSON.parse(fromStdin.text), { path: "n.md", section: "A", content: "a1" });
});

test("a failed call returns the model's error text with ok false", async () => {
  const missing = await call(["read_note", JSON.stringify({ project: "p", path: "x.md" })]);
  assert.deepEqual(missing, { ok: false, text: "note not found: x.md in project p. Did you mean: n.md? Notes: n.md." });
  assert.equal(missing.text, await modelSees("read_note", { project: "p", path: "x.md" }));

  const miss = await call([
    "update_section",
    JSON.stringify({ project: "p", path: "n.md", heading_path: "A", old_string: "nope", new_string: "x" }),
  ]);
  assert.equal(miss.ok, false);
  assert.match(
    miss.text,
    /^old_string not found in section 'A' of n\.md\. It must match the current text exactly, including whitespace and indentation\.$/,
  );
  assert.deepEqual(await call(["nope"]), { ok: false, text: "unknown tool: nope" });
});

test("call rejects arguments that are not a JSON object before sending anything", async () => {
  await assert.rejects(call([]), /usage: mindroot call <tool>/);
  await assert.rejects(call(["list_projects", "{oops"]), /arguments must be a JSON object/);
  await assert.rejects(call(["list_projects", "[1]"]), /arguments must be a JSON object/);
  await assert.rejects(call(["list_projects", "null"]), /arguments must be a JSON object/);
});

test("tools prints the catalog exactly as the service sends it", async () => {
  const sent = (await handleRpc(db, { jsonrpc: "2.0", id: 1, method: "tools/list" })).body.result.tools;
  const text = await tools([]);
  assert.equal(text, JSON.stringify(sent));
  assert.equal(text.includes("\n"), false);
  assert.ok((await tools(["--pretty"])).startsWith("[\n  {\n    \"name\": \"list_projects\""));

  const expected = sent.find((tool) => tool.name === "update_section");
  assert.equal(await tools(["update_section"]), JSON.stringify(expected));
  assert.deepEqual(JSON.parse(await tools(["update_section", "--pretty"])), expected);
  assert.deepEqual(JSON.parse(await tools(["--pretty", "update_section"])), expected);
  await assert.rejects(tools(["nope"]), { message: /^unknown tool: nope\. Tools: list_projects, / });
});

test("a wrong API key is reported with the service's hint", async () => {
  writeConfig("wrong-key", port);
  try {
    await assert.rejects(call(["list_projects"]), { message: /^unauthorized: the apiKey in .*config\.json changed/ });
  } finally {
    writeConfig("test-key", port);
  }
});

test("a stopped service is reported with the command that starts it", async () => {
  // Grab a port nothing listens on: open one, close it, point the CLI at it.
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const closed = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  writeConfig("test-key", closed);
  await assert.rejects(call(["list_projects"]), /mindroot service is not running — start it with: mindroot start/);
});

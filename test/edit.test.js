import { test, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let handleRpc, createServer, open, db, dir;

const BULLET =
  "- `core.updateSection` replaces a whole section: old_content must be the exact body (measured on mcp/redmine-integration.md).";
const NEW = "- `update_section` edits a section by exact search/replace: old_string must match once, and nothing else changes.";
const NOTE = [
  "# T",
  "",
  "## Model",
  "",
  BULLET,
  "- The CLI calls `searchMemories` first, then `read_note`.",
  "- Shared: the word token appears here.",
  "- Shared: the word token appears again.",
  "",
  "## Gotchas",
  "",
  "- Notes use “smart quotes” and 1–3 dashes.",
  "- `searchMemories` is gone from Gotchas too.",
  "",
].join("\n");
const MISS = "old_string not found in section 'Model' of n.md. It must match the current text exactly, including whitespace and indentation.";
// Longer than the whole-note read limit in both sections.
const longSection = () => Array.from({ length: 120 }, (_, i) => `- Line ${i} ${"x".repeat(70)}`).join("\n");
const bigNote = () => `# Big\n\n## Model\n\n${longSection()}\n\n## Gotchas\n\n${longSection()}\n`;

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "mindroot-edit-"));
  process.env.MINDROOT_DIR = dir;
  ({ handleRpc } = await import("../src/mcp.js"));
  ({ createServer } = await import("../src/server.js"));
  ({ open } = await import("../src/store/db.js"));
  db = open();
});

const call = (name, args) => handleRpc(db, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });

async function data(name, args) {
  const res = await call(name, args);
  assert.equal(res.body.result.isError, undefined, `expected success: ${res.body.result?.content?.[0]?.text}`);
  return JSON.parse(res.body.result.content[0].text);
}

async function error(name, args) {
  const res = await call(name, args);
  assert.equal(res.body.result.isError, true, "expected error");
  return res.body.result.content[0].text;
}

const body = async (file, section) => (await data("read_note", { project: "p", path: file, section })).content;
const edit = (file, heading_path, extra) => call("update_section", { project: "p", path: file, heading_path, ...extra });

test("search/replace edits one bullet, returns a receipt, and leaves every other line byte-identical", async () => {
  assert.deepEqual(await data("save_note", { project: "p", path: "n.md", content: NOTE }), { path: "n.md", result: "created" });
  const res = await edit("n.md", "Model", { old_string: "`searchMemories` first", new_string: "`search` first" });
  assert.equal(res.body.result.isError, undefined, res.body.result?.content?.[0]?.text);
  assert.deepEqual(JSON.parse(res.body.result.content[0].text), { path: "n.md", section: "Model", result: "replaced", count: 1 });
  assert.deepEqual((await body("n.md", "Model")).split("\n"), [
    BULLET,
    "- The CLI calls `search` first, then `read_note`.",
    "- Shared: the word token appears here.",
    "- Shared: the word token appears again.",
  ]);
  // Scoped to the section: the same text in another section is untouched.
  assert.match(await body("n.md", "Gotchas"), /`searchMemories` is gone/);
});

test("an ambiguous old_string is rejected with the count and writes nothing; replace_all takes every occurrence", async () => {
  const args = { project: "p", path: "n.md", heading_path: "Model", old_string: "the word token appears", new_string: "a term occurs" };
  assert.match(await error("update_section", args), /^Found 2 matches for old_string in section 'Model' of n\.md, but expected exactly one\. Include more surrounding text to make it unique, or set replace_all: true to replace every occurrence$/);
  assert.equal((await body("n.md", "Model")).split("\n").filter((line) => line.includes("a term occurs")).length, 0);
  const all = JSON.parse((await edit("n.md", "Model", { ...args, replace_all: true })).body.result.content[0].text);
  assert.deepEqual(all, { path: "n.md", section: "Model", result: "replaced", count: 2 });
  assert.equal((await body("n.md", "Model")).split("\n").filter((line) => line.includes("a term occurs")).length, 2);
});

test("a miss fails without writing and shows the closest current lines to copy", async () => {
  const before = await body("n.md", "Model");
  const err = await error("update_section", {
    project: "p",
    path: "n.md",
    heading_path: "Model",
    old_string: BULLET.replace("replaces", "overwrites"),
    new_string: NEW,
  });
  assert.equal(err, `${MISS}\n\nThe closest lines in the section:\n${BULLET}`);
  assert.equal(await body("n.md", "Model"), before);
});

test("a retried edit is recognised as already applied", async () => {
  const args = {
    project: "p",
    path: "n.md",
    heading_path: "Model",
    old_string: "`search` first",
    new_string: "`search` returns skills and memories in one call, then",
  };
  assert.equal(JSON.parse((await edit("n.md", "Model", args)).body.result.content[0].text).count, 1);
  assert.equal(
    await error("update_section", args),
    `${MISS}\n\nnew_string is already in this section, so this edit may already be applied.`,
  );
});

test("typographic quotes and dashes still match", async () => {
  const res = await edit("n.md", "Gotchas", { old_string: 'Notes use "smart quotes" and 1-3 dashes.', new_string: "Quotes and dashes vary." });
  assert.deepEqual(JSON.parse(res.body.result.content[0].text), { path: "n.md", section: "Gotchas", result: "replaced", count: 1 });
  // old_string started after the bullet marker, so the "- " is untouched.
  assert.deepEqual((await body("n.md", "Gotchas")).split("\n"), ["- Quotes and dashes vary.", "- `searchMemories` is gone from Gotchas too."]);
});

test("editing the wrong section names the section that has the text", async () => {
  await data("save_note", { project: "p", path: "fresh.md", content: NOTE });
  const err = await error("update_section", {
    project: "p",
    path: "fresh.md",
    heading_path: "Model",
    old_string: "`searchMemories` is gone from Gotchas too",
    new_string: "gone",
  });
  assert.equal(
    err,
    "old_string not found in section 'Model' of fresh.md. It must match the current text exactly, including whitespace and indentation.\n\nIt does occur in section 'Gotchas' of this note: retry with that heading_path.",
  );
});

test("invalid edits are rejected before anything is read or written", async () => {
  const before = await body("n.md", "Model");
  const base = { project: "p", path: "n.md", heading_path: "Model" };
  const cases = [
    [{ old_string: "`search`", new_string: "`search`" }, /No changes to apply: old_string and new_string are identical/],
    [{ old_string: "", new_string: "x" }, /old_string must be a non-empty string.*pass content instead/],
    [{ old_string: "`search`", content: "x" }, /pass either old_string with new_string, or content, not both/],
    [{ old_string: "`search`", new_string: "x", old_content: "" }, /old_content is not used with old_string.*Drop old_content and retry/],
    [{ old_string: "`search`" }, /new_string is required/],
    [{}, /pass old_string and new_string to edit part of the section, or content to set its whole body/],
  ];
  for (const [extra, expected] of cases) {
    assert.match(await error("update_section", { ...base, ...extra }), expected);
  }
  assert.match(await error("update_section", { project: "p", path: "n.md", old_string: "`search`", new_string: "x" }), /heading_path is required/);
  assert.match(
    await error("update_section", { project: "p", path: "n.md", heading_path: "Nope", old_string: "`search`", new_string: "x" }),
    /section not found: 'Nope' in n\.md\. Sections: Model, Gotchas\. To add it as a new section, pass heading_path and content only\./,
  );
  assert.equal(await body("n.md", "Model"), before);
});

test("a traversal project slug is rejected before any file is written outside the notes root", async () => {
  // NOTES_DIR is <dir>/notes, so this slug would resolve to <dir>/escape.
  assert.match(await error("save_note", { project: "../escape", path: "x.md", content: "# x" }), /invalid project slug/);
  assert.match(
    await error("update_section", { project: "../escape", path: "x.md", heading_path: "A", old_string: "a", new_string: "b" }),
    /invalid project slug/,
  );
  assert.equal(fs.existsSync(path.join(dir, "escape")), false);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM projects WHERE slug LIKE '%escape%'").get().n, 0);
});

test("content adds a missing section, and a misspelt heading points at the section it resembles", async () => {
  assert.deepEqual(JSON.parse((await edit("fresh.md", "Storage", { content: "- facts" })).body.result.content[0].text), {
    path: "fresh.md",
    section: "Storage",
    result: "appended",
  });
  assert.equal(await body("fresh.md", "Storage"), "- facts");
  const typo = JSON.parse((await edit("fresh.md", "Modle", { content: "- facts" })).body.result.content[0].text);
  assert.equal(typo.result, "appended");
  assert.match(typo.hint, /A similar section already exists: 'Model'\. If that is the one you meant, edit it with old_string and new_string\./);
});

test("parallel search/replace edits to one section both land", async () => {
  const results = await Promise.all([
    edit("fresh.md", "Model", { old_string: "the word token appears here", new_string: "the word token appeared here" }),
    edit("fresh.md", "Model", { old_string: "the word token appears again", new_string: "the word token appeared again" }),
  ]);
  for (const res of results) assert.equal(res.body.result.isError, undefined, res.body.result?.content?.[0]?.text);
  const lines = (await body("fresh.md", "Model")).split("\n");
  assert.deepEqual(lines.slice(2), ["- Shared: the word token appeared here.", "- Shared: the word token appeared again."]);
});

test("not-found errors name what exists instead", async () => {
  assert.match(
    await error("read_note", { project: "p", path: "fresh.md", section: "Project::Stoarge" }),
    /section not found: 'Project::Stoarge' in fresh\.md\. Did you mean: Storage\? Sections: Model, Gotchas, Storage, Modle\./,
  );
  await data("save_note", { project: "traderlex-ui", path: "overview.md", content: "# T\n" });
  assert.equal(await error("list_notes", { project: "traderlex-u" }), "unknown project: traderlex-u. Did you mean: traderlex-ui?");
  // Two-letter names get no typo tolerance, so this one falls back to naming the lookup tools.
  assert.equal(
    await error("list_notes", { project: "pp" }),
    "unknown project: pp. Call search_projects or list_projects for every slug.",
  );
  assert.equal(await error("read_note", { project: "p", path: "m.md" }), "note not found: m.md in project p. Did you mean: n.md? Notes: fresh.md, n.md.");

  const pid = db.prepare("SELECT id FROM projects WHERE slug = 'p'").get().id;
  db.prepare(
    "INSERT INTO skills (project_id, name, description, content, revision, created_at, updated_at) VALUES (?, 'add-mcp-tool', 'd', 'c', 1, 1, 1)",
  ).run(pid);
  assert.equal(
    await error("read_skill", { project: "p", name: "add-mcp-toool" }),
    "skill not found: add-mcp-toool. Did you mean: add-mcp-tool? Skills: add-mcp-tool.",
  );
  assert.equal(
    await error("delete_memory", { project: "p", id: 99 }),
    "memory not found: 99 in project p. It was deleted already or belongs to another project; search again for current ids",
  );
});

test("results stay small: receipts, capped reads, and no bookkeeping fields", async () => {
  const projects = await data("list_projects");
  assert.deepEqual(projects.find((row) => row.slug === "p"), { slug: "p", docs: 2, memories: 0, skills: 1 });
  assert.deepEqual(Object.keys(await data("read_note", { project: "p", path: "n.md" })), ["path", "content"]);
  assert.deepEqual(Object.keys(await data("read_note", { project: "p", path: "n.md", section: "Model" })), ["path", "section", "content"]);
  assert.deepEqual(Object.keys(await data("read_skill", { project: "p", name: "add-mcp-tool" })).sort(), [
    "content",
    "current_revision",
    "description",
    "name",
    "revision",
  ]);
  assert.deepEqual(Object.keys((await data("list_skills", { project: "p" }))[0]), ["name", "description", "revision"]);

  // A whole note over the limit is outlined, never returned whole.
  const filler = longSection();
  const big = bigNote();
  await data("save_note", { project: "p", path: "big.md", content: big });
  const outline = await data("read_note", { project: "p", path: "big.md" });
  assert.deepEqual(Object.keys(outline), ["path", "title", "chars", "sections", "note"]);
  assert.equal(outline.title, "Big");
  assert.deepEqual(outline.sections, [
    { path: "Model", chars: filler.length },
    { path: "Gotchas", chars: filler.length },
  ]);
  assert.match(outline.note, /longer than 8000 characters.*one call each with section, and edit them with update_section/);
  assert.deepEqual(await data("list_notes", { project: "p", path: "big.md" }), {
    path: "big.md",
    title: "Big",
    chars: big.length,
    sections: outline.sections,
  });

  // A small project lists notes with sections; a large one lists paths and says how to get sections.
  assert.deepEqual((await data("list_notes", { project: "p" })).map((doc) => doc.path), ["big.md", "fresh.md", "n.md"]);
  const sectioned = `# N\n\n${Array.from({ length: 20 }, (_, i) => `## Section${i}\n\ntext ${i}\n`).join("\n")}`;
  for (let i = 0; i < 30; i++) {
    await data("save_note", { project: "many", path: `n${String(i).padStart(2, "0")}.md`, content: sectioned });
  }
  const many = await data("list_notes", { project: "many" });
  assert.equal(many.paths.length, 30);
  assert.equal(many.paths[0], "n00.md");
  assert.match(many.note, /This project has 30 notes.*Call list_notes again with path to see one note's sections\./);
});

test("REST accepts the same search/replace body and outlines a single note", async (t) => {
  // Self-contained: this test creates everything it reads.
  await data("save_note", { project: "rest", path: "big.md", content: bigNote() });
  await data("save_note", { project: "rest", path: "n.md", content: NOTE });
  const server = createServer(db, { port: 0, apiKey: "test-key" });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api/projects/rest`;
  const headers = { Authorization: "Bearer test-key", "Content-Type": "application/json" };
  const replaced = await fetch(`${base}/sections`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      path: "n.md",
      heading_path: "Gotchas",
      old_string: "`searchMemories` is gone",
      new_string: "`search` replaced it",
    }),
  });
  assert.deepEqual(await replaced.json(), { path: "n.md", section: "Gotchas", result: "replaced", count: 1 });
  const outline = await fetch(`${base}/docs?path=big.md`, { headers });
  assert.equal((await outline.json()).sections.length, 2);
  // REST keeps the full record; only the model-facing view trims it.
  const note = await (await fetch(`${base}/doc?path=n.md`, { headers })).json();
  assert.equal(note.updated_at > 0, true);
  // The `# T` title parses as an empty section, so look for a body that has text.
  assert.ok(note.sections.some((section) => section.path === "Model" && section.chars > 0));
});

test("deleting a note reports how many memories it unlinked", async () => {
  const pid = db.prepare("SELECT id FROM projects WHERE slug = 'p'").get().id;
  const insert = db.prepare(
    "INSERT INTO memories (project_id, text, target_type, target_path, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 1)",
  );
  insert.run(pid, "section fact", "section", "fresh.md::Model");
  insert.run(pid, "note fact", "doc", "fresh.md");
  assert.deepEqual(await data("delete_note", { project: "p", path: "fresh.md" }), { deleted: "fresh.md", memories_unlinked: 2 });
});

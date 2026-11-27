import { test, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let open;

function vec(arr) {
  const f = new Float32Array(arr);
  return Buffer.from(f.buffer, f.byteOffset, f.byteLength);
}

async function freshDb(name) {
  process.env.MINDROOT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "mindroot-search-"));
  ({ open } = await import("../src/store/db.js"));
  return open();
}

before(freshDb);

test("rankMemories blends vector and keyword scores, respects limit", async () => {
  const { rankMemories } = await import("../src/search.js");
  const db = open();
  db.prepare("INSERT INTO projects (slug, created_at) VALUES ('p1', 1)").run();
  const pid = db.prepare("SELECT id FROM projects WHERE slug='p1'").get().id;

  const ins = db.prepare(
    "INSERT INTO memories (project_id, text, target_type, created_at, updated_at) VALUES (?, ?, 'standalone', 1, 1)",
  );
  const m1 = Number(ins.run(pid, "deploy by tag push to production").lastInsertRowid);
  const m2 = Number(ins.run(pid, "unrelated note about cooking pasta").lastInsertRowid);
  const emb = db.prepare(
    "INSERT INTO embeddings (owner_type, owner_id, dim, model, vec) VALUES ('memory', ?, ?, 'm', ?)",
  );
  emb.run(m1, 2, vec([1, 0]));
  emb.run(m2, 2, vec([0, 1]));

  // query vector aligned with m1; keywords also match m1
  const hits = rankMemories(db, pid, new Float32Array([1, 0]), "deploy production", 8);
  assert.equal(hits[0].id, m1);
  assert.ok(hits[0].score > 0.75);
  assert.equal(hits.length, 2);

  assert.equal(rankMemories(db, pid, new Float32Array([1, 0]), "x", 1).length, 1);

  // embeddings with wrong dim are skipped, not crashed on
  emb.run(Number(ins.run(pid, "dim mismatch").lastInsertRowid), 3, vec([1, 0, 0]));
  assert.equal(rankMemories(db, pid, new Float32Array([1, 0]), "x", 10).some((h) => h.text === "dim mismatch"), false);
});

test("rankSearch returns top skills then top memories, labelled and limited per kind", async () => {
  const { hasSearchable, rankSearch } = await import("../src/search.js");
  const db = open();
  db.prepare("INSERT INTO projects (slug, created_at) VALUES ('p2', 2)").run();
  const pid = db.prepare("SELECT id FROM projects WHERE slug='p2'").get().id;
  const qvec = new Float32Array([1, 0]);

  // nothing searchable -> no hits and no ranking work
  assert.equal(hasSearchable(db, pid), false);
  assert.deepEqual(rankSearch(db, pid, qvec, "deploy", 3, 6), []);

  const skill = Number(
    db.prepare(
      "INSERT INTO skills (project_id, name, description, content, revision, created_at, updated_at) VALUES (?, 'deploy', 'Deploy by tag', 'x', 1, 1, 1)",
    ).run(pid).lastInsertRowid,
  );
  db.prepare("INSERT INTO skill_embeddings (skill_id, dim, model, vec) VALUES (?, 2, 'm', ?)").run(skill, vec([1, 0]));

  const ins = db.prepare(
    "INSERT INTO memories (project_id, text, target_type, target_path, created_at, updated_at) VALUES (?, ?, 'section', 'notes.md::Deploy', 1, 1)",
  );
  const emb = db.prepare(
    "INSERT INTO embeddings (owner_type, owner_id, dim, model, vec) VALUES ('memory', ?, 2, 'm', ?)",
  );
  const m1 = Number(ins.run(pid, "deploy by tag push to production").lastInsertRowid);
  emb.run(m1, vec([1, 0]));
  for (const text of ["unrelated pasta note", "another unrelated note"]) {
    emb.run(Number(ins.run(pid, text).lastInsertRowid), vec([0, 1]));
  }
  // another project's memory must not leak in
  db.prepare("INSERT INTO projects (slug, created_at) VALUES ('p3', 3)").run();
  const pid3 = db.prepare("SELECT id FROM projects WHERE slug='p3'").get().id;
  const foreign = Number(
    db.prepare("INSERT INTO memories (project_id, text, target_type, created_at, updated_at) VALUES (?, 'deploy elsewhere', 'standalone', 1, 1)").run(pid3).lastInsertRowid,
  );
  emb.run(foreign, vec([1, 0]));

  const hits = rankSearch(db, pid, qvec, "deploy", 1, 2);
  assert.deepEqual(hits.map((h) => h.kind), ["skill", "memory", "memory"]);
  assert.equal(hits[0].name, "deploy");
  assert.equal(hits[0].description, "Deploy by tag");
  assert.ok(hits[0].score > 0.75);
  assert.equal(hits[1].id, m1);
  assert.equal(hits[1].target, "notes.md::Deploy");
  assert.ok(hits[1].score > hits[2].score);
  assert.equal(rankSearch(db, pid, qvec, "deploy", 3, 6).length, 4);

  // internal fields never reach the caller
  for (const hit of rankSearch(db, pid, qvec, "deploy", 3, 6)) {
    assert.equal(hit.fts, undefined);
    assert.equal(hit.doc_title, undefined);
    assert.equal(hit.revision, undefined);
  }
});

test("rankProjects applies token-overlap bonus and threshold", async () => {
  const { rankProjects } = await import("../src/search.js");
  const db = open();
  db.prepare("INSERT INTO projects (slug, created_at) VALUES ('proper-agent-memory', 3)").run();
  db.prepare("INSERT INTO projects (slug, created_at) VALUES ('zzz', 3)").run();

  const hits = rankProjects(db, new Float32Array([1, 0]), "mem-agent-mcp");
  const top = hits.find((h) => h.project === "proper-agent-memory");
  assert.ok(top, "fuzzy name should match");
  assert.ok(Math.abs(top.score - (0.55 + 0.4 * (2 / 3))) < 1e-9);

  // no token overlap + no vector => excluded
  assert.equal(hits.some((h) => h.project === "zzz"), false);
});

import fs from "node:fs/promises";
import path from "node:path";
import {
  projectDir,
  safeJoin,
  validSlug,
  ensureProject,
  getProjectRow,
  verifyAndLoadDoc,
  reindexDoc,
  httpError,
} from "./indexer.js";
import { appendSection, parseMarkdown, replaceSectionBody, docTitle } from "./markdown.js";
import { findMatches, foundElsewhere, missHint, replaceMatches } from "./edit.js";
import { didYouMean, listing, suggest } from "./suggest.js";
import { embedDoc, embedQuery } from "./embedder.js";
import { ONNX_MODEL_ID } from "./paths.js";
import { searchProjects, hasSearchable, rankSearch } from "./search.js";

export { searchProjects };
export { listSkills, readSkill, saveSkill, deleteSkill } from "./skills.js";

export async function listProjects(db) {
  return db
    .prepare(
      `SELECT p.slug, p.created_at,
              (SELECT COUNT(*) FROM docs d WHERE d.project_id = p.id) AS docs,
              (SELECT COUNT(*) FROM memories m WHERE m.project_id = p.id) AS memories,
              (SELECT COUNT(*) FROM skills s WHERE s.project_id = p.id) AS skills
       FROM projects p ORDER BY p.slug`,
    )
    .all();
}

export function getProject(db, slug) {
  return getProjectRow(db, slug);
}

export async function deleteProject(db, slug) {
  const project = getProjectRow(db, slug);
  await fs.rm(projectDir(slug), { recursive: true, force: true });
  db.prepare("DELETE FROM projects WHERE id = ?").run(project.id);
  return { deleted: slug };
}

export async function renameProject(db, from, to) {
  const project = getProjectRow(db, from);
  if (to === from) throw httpError(400, `project is already named: ${from}`);
  if (!validSlug(to)) throw httpError(400, `invalid project slug: ${to}`);
  if (db.prepare("SELECT id FROM projects WHERE slug = ?").get(to)) {
    throw httpError(409, `project already exists: ${to}`);
  }
  const targetDir = projectDir(to);
  if (await fs.stat(targetDir).then(() => true, () => false)) {
    throw httpError(409, `directory already exists: ${to}`);
  }
  // A project containing only skills or memories may have no notes directory.
  const hasNotes = await fs.stat(projectDir(from)).then(() => true, (err) => {
    if (err.code === "ENOENT") return false;
    throw err;
  });
  if (hasNotes) await fs.rename(projectDir(from), targetDir);
  db.prepare("UPDATE projects SET slug = ? WHERE id = ?").run(to, project.id);
  db.prepare("DELETE FROM project_embeddings WHERE project_id = ?").run(project.id);
  return { renamed: { from, to } };
}

export async function listDocs(db, slug, relPath) {
  if (relPath !== undefined && relPath !== null && relPath !== "") return outlineNote(db, slug, relPath);
  const project = getProjectRow(db, slug);
  const docs = db
    .prepare("SELECT id, rel_path, title, indexed_at FROM docs WHERE project_id = ? ORDER BY rel_path")
    .all(project.id);
  const result = [];
  for (const doc of docs) {
    const sections = db
      .prepare("SELECT heading_path FROM sections WHERE doc_id = ? ORDER BY id")
      .all(doc.id)
      .map((r) => r.heading_path);
    result.push({ path: doc.rel_path, title: doc.title, sections });
  }
  return result;
}

// One note's headings with body sizes: enough to choose sections before paying to read them.
// A bare `# Title` parses as an empty section and is left out, as it is in the index.
async function outlineNote(db, slug, relPath) {
  const { content } = await verifyAndLoadDoc(db, slug, relPath);
  const parsed = parseMarkdown(content);
  return {
    path: relPath,
    title: docTitle(parsed, path.basename(relPath)),
    chars: content.length,
    sections: parsed.sections.filter((s) => s.body.trim()).map((s) => ({ path: s.path, chars: s.body.length })),
  };
}

// The section list doubles as the map of where to look instead. Only sections that hold text
// are listed, because an empty one (a bare `# Title`) is not addressable.
function sectionNotFound(relPath, section, sections, hint) {
  const paths = sections.filter((s) => s.body.trim()).map((s) => s.path);
  return httpError(
    404,
    [
      `section not found: '${section}' in ${relPath}.${didYouMean(paths, section)}`,
      paths.length ? listing("Sections", paths) : "It has no sections yet.",
      hint,
    ]
      .filter(Boolean)
      .join(" "),
  );
}

export async function readNote(db, slug, relPath, section) {
  await verifyAndLoadDoc(db, slug, relPath);
  const project = getProjectRow(db, slug);
  const doc = db
    .prepare("SELECT * FROM docs WHERE project_id = ? AND rel_path = ?")
    .get(project.id, relPath);
  const content = await fs.readFile(safeJoin(slug, relPath), "utf8");
  const parsed = parseMarkdown(content);
  if (section !== undefined && section !== null) {
    const sec = parsed.sections.find((s) => s.path === section);
    if (!sec) throw sectionNotFound(relPath, section, parsed.sections);
    return {
      path: relPath,
      title: doc.title,
      section,
      updated_at: doc.indexed_at,
      content: sec.body,
    };
  }
  return {
    path: relPath,
    title: doc.title,
    updated_at: doc.indexed_at,
    sections: parsed.sections.map((s) => ({ path: s.path, level: s.level, chars: s.body.length })),
    content,
  };
}

// Serializes read-modify-write cycles per note file so concurrent calls
// (parallel tool batches, overlapping sessions) interleave safely.
const noteWrites = new Map();

function withNoteWrite(full, fn) {
  const prev = noteWrites.get(full) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  noteWrites.set(full, run.then(
    () => {},
    () => {},
  ));
  return run;
}

async function readRawNote(full) {
  try {
    return await fs.readFile(full, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
}

// Writes return a receipt, never the note: the caller already knows what it wrote.
async function writeNote(db, slug, relPath, content) {
  const full = safeJoin(slug, relPath);
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, content, "utf8");
  const stat = await fs.stat(full);
  await reindexDoc(db, slug, relPath, content, Math.floor(stat.mtimeMs));
}

export function saveNote(db, slug, relPath, content, oldContent) {
  if (!validSlug(slug)) throw httpError(400, `invalid project slug: ${slug}`);
  if (typeof content !== "string") throw httpError(400, "content is required: the note's full markdown");
  const full = safeJoin(slug, relPath);
  return withNoteWrite(full, async () => {
    const current = await readRawNote(full);
    if (current === null) {
      if (oldContent) throw httpError(400, `note does not exist yet: ${relPath} (create it without old_content)`);
      await writeNote(db, slug, relPath, content);
      return { path: relPath, result: "created" };
    }
    if (typeof oldContent !== "string") {
      throw httpError(
        400,
        `old_content required to overwrite existing note: '${relPath}'. To change part of it, use update_section instead; to replace the whole note, pass its exact current content from read_note`,
      );
    }
    if (oldContent !== current) {
      throw httpError(
        409,
        `conflict: note '${relPath}' changed since read (expected ${oldContent.length} chars, current ${current.length}). Re-read the note, merge your changes, and retry with its current content as old_content, or change just the section you need with update_section`,
      );
    }
    await writeNote(db, slug, relPath, content);
    return { path: relPath, result: "overwritten" };
  });
}

export async function deleteNote(db, slug, relPath) {
  const full = safeJoin(slug, relPath);
  const project = getProjectRow(db, slug);
  try {
    await fs.unlink(full);
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  const doc = db
    .prepare("SELECT id FROM docs WHERE project_id = ? AND rel_path = ?")
    .get(project.id, relPath);
  if (doc) {
    const ids = db.prepare("SELECT id FROM sections WHERE doc_id = ?").all(doc.id).map((r) => r.id);
    for (const sid of ids) {
      db.prepare("DELETE FROM embeddings WHERE owner_type = 'section' AND owner_id = ?").run(sid);
    }
    db.prepare("DELETE FROM docs WHERE id = ?").run(doc.id);
  }
  const unlinked = db.prepare(
    "UPDATE memories SET target_path = NULL, updated_at = ? WHERE project_id = ? AND (target_path = ? OR target_path LIKE ?)",
  ).run(Date.now(), project.id, relPath, relPath + "::%").changes;
  return { deleted: relPath, memories_unlinked: unlinked };
}

// Two ways to change one section. `old_string`/`new_string` replace exact text inside it:
// the match itself proves the text is current, so untouched lines can never be lost and no
// `old_content` is needed. `content` sets the whole body instead, and appends the section as
// a new `##` heading when it does not exist yet.
export function updateSection(db, slug, relPath, headingPath, edit = {}) {
  // The slug becomes part of the file path below, so it must be validated before anything else.
  if (!validSlug(slug)) throw httpError(400, `invalid project slug: ${slug}`);
  if (typeof headingPath !== "string") throw httpError(400, "heading_path is required");
  const {
    old_string: oldString,
    new_string: newString,
    replace_all: replaceAll,
    old_content: oldContent,
    content: body,
  } = edit;
  const replacing = oldString !== undefined && oldString !== null;
  const setting = body !== undefined && body !== null;
  if (replacing && setting) throw httpError(400, "pass either old_string with new_string, or content, not both");
  if (!replacing && !setting) {
    throw httpError(400, "pass old_string and new_string to edit part of the section, or content to set its whole body");
  }
  if (replacing) {
    if (typeof oldString !== "string" || !oldString) {
      throw httpError(
        400,
        "old_string must be a non-empty string: the exact text to replace, copied from read_note. To set a section's whole body or add a new section, pass content instead",
      );
    }
    if (typeof newString !== "string") {
      throw httpError(400, 'new_string is required: the text that replaces old_string ("" to delete it)');
    }
    if (oldString === newString) throw httpError(400, "No changes to apply: old_string and new_string are identical");
    if (oldContent !== undefined && oldContent !== null) {
      throw httpError(
        400,
        "old_content is not used with old_string: matching old_string already proves the text is current. Drop old_content and retry",
      );
    }
  }
  const full = safeJoin(slug, relPath);
  return withNoteWrite(full, async () => {
    const { content } = await verifyAndLoadDoc(db, slug, relPath);
    const parsed = parseMarkdown(content);
    const sec = parsed.sections.find((s) => s.path === headingPath);
    if (replacing) {
      if (!sec) {
        throw sectionNotFound(relPath, headingPath, parsed.sections, "To add it as a new section, pass heading_path and content only.");
      }
      const matches = findMatches(sec.body, oldString);
      if (!matches.length) {
        // A miss means the model's copy of the section is off: show the real text so it can retry without a re-read.
        const hint = missHint(sec.body, oldString, newString) ?? foundElsewhere(parsed.sections, headingPath, oldString);
        throw httpError(
          409,
          [
            `old_string not found in section '${headingPath}' of ${relPath}. It must match the current text exactly, including whitespace and indentation.`,
            hint,
          ]
            .filter(Boolean)
            .join("\n\n"),
        );
      }
      if (matches.length > 1 && replaceAll !== true) {
        throw httpError(
          400,
          `Found ${matches.length} matches for old_string in section '${headingPath}' of ${relPath}, but expected exactly one. Include more surrounding text to make it unique, or set replace_all: true to replace every occurrence`,
        );
      }
      const selected = replaceAll === true ? matches : matches.slice(0, 1);
      await writeNote(db, slug, relPath, replaceSectionBody(content, sec, replaceMatches(sec.body, selected, newString)));
      return { path: relPath, section: headingPath, result: "replaced", count: selected.length };
    }
    if (typeof body !== "string") throw httpError(400, "content must be a string: the section's whole new body");
    if (!sec) {
      if (oldContent) {
        throw sectionNotFound(relPath, headingPath, parsed.sections, "To add it as a new section, pass content without old_content.");
      }
      if (!headingPath) throw httpError(400, "cannot add a section without a heading: heading_path is the new section's title");
      await writeNote(db, slug, relPath, appendSection(content, headingPath, body));
      // A near-duplicate heading is nearly always a misspelt existing section.
      const near = suggest(parsed.sections.map((s) => s.path), headingPath, 1)[0];
      return {
        path: relPath,
        section: headingPath,
        result: "appended",
        ...(near ? { hint: `A similar section already exists: '${near}'. If that is the one you meant, edit it with old_string and new_string.` } : {}),
      };
    }
    if (typeof oldContent !== "string") {
      throw httpError(
        400,
        `old_content required: pass the exact current body of section '${headingPath}' from read_note, or change part of it with old_string and new_string`,
      );
    }
    if (sec.body !== oldContent) {
      throw httpError(
        409,
        `conflict: section '${headingPath}' in '${relPath}' changed since read (expected ${oldContent.length} chars, current ${sec.body.length}). Re-read the section and retry, or apply the change with old_string and new_string, which leaves every other line untouched`,
      );
    }
    await writeNote(db, slug, relPath, replaceSectionBody(content, sec, body));
    return { path: relPath, section: headingPath, result: "rewritten" };
  });
}

export async function listMemories(db, slug) {
  const project = getProjectRow(db, slug);
  return db
    .prepare(
      "SELECT id, text, target_type, target_path, created_at, updated_at FROM memories WHERE project_id = ? ORDER BY id",
    )
    .all(project.id);
}

export async function addMemory(db, slug, text, targetPath) {
  if (!text?.trim()) throw httpError(400, "memory text is required");
  let targetType = "standalone";
  if (targetPath) {
    if (!targetPath.includes(".md")) throw httpError(400, "target_path must reference a note (.md or .md::Heading)");
    targetType = targetPath.includes("::") ? "section" : "doc";
  }
  const project = getProjectRow(db, slug) ?? ensureProject(db, slug);
  const now = Date.now();
  const res = db
    .prepare(
      "INSERT INTO memories (project_id, text, target_type, target_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .run(project.id, text.trim(), targetType, targetPath ?? null, now, now);
  const id = Number(res.lastInsertRowid);
  const vec = await embedDoc(text.trim());
  db.prepare(
    "INSERT INTO embeddings (owner_type, owner_id, dim, model, vec) VALUES ('memory', ?, ?, ?, ?)",
  ).run(id, vec.length, ONNX_MODEL_ID, Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength));
  return { id, target_type: targetType };
}

export async function deleteMemory(db, slug, id) {
  const project = getProjectRow(db, slug);
  const row = db
    .prepare("SELECT id FROM memories WHERE project_id = ? AND id = ?")
    .get(project.id, id);
  if (!row) {
    throw httpError(
      404,
      `memory not found: ${id} in project ${slug}. It was deleted already or belongs to another project; search again for current ids`,
    );
  }
  db.prepare("DELETE FROM embeddings WHERE owner_type = 'memory' AND owner_id = ?").run(id);
  db.prepare("DELETE FROM memories WHERE id = ?").run(id);
  return { deleted: id };
}

function scopedProject(db, slug) {
  if (!slug) throw httpError(400, "project is required");
  return getProjectRow(db, slug).id;
}

function cleanLimit(limit, fallback) {
  const n = limit === undefined || limit === null ? NaN : Number(limit);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.floor(n), 1), 100);
}

export async function search(db, slug, query, skillLimit, memoryLimit) {
  if (!slug) throw httpError(400, "project is required");
  if (typeof query !== "string" || !query.trim()) throw httpError(400, "query is required");
  const projectId = scopedProject(db, slug);
  if (!hasSearchable(db, projectId)) return [];
  const qvec = await embedQuery(query);
  return rankSearch(db, projectId, qvec, query, cleanLimit(skillLimit, 3), cleanLimit(memoryLimit, 6));
}

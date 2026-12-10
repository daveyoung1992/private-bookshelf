import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { CleanupProfileError, CleanupProfiles } from "../src/cleanup-profiles.ts";
import type { CleanupRule } from "../src/txt-cleanup.ts";

function rule(overrides: Partial<CleanupRule> = {}): CleanupRule {
  return {
    name: "Remove banner",
    find: "[banner]",
    replacement: "",
    regex: false,
    multiline: false,
    crossline: false,
    enabled: true,
    target: "text",
    chapter_ordinal: null,
    ...overrides,
  };
}

function profileError(status: number, message?: RegExp) {
  return (error: unknown) => error instanceof CleanupProfileError && error.status === status
    && (message === undefined || message.test(error.message));
}

test("cleanup profiles persist across reopening and keep an independent, ordered snapshot", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "pbs-cleanup-profiles-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "books.db");
  const rules = [rule(), rule({ name: "Title formatting", target: "title", find: "^Title: (.+)$", replacement: "$1",
    regex: true, multiline: true, crossline: true })];
  const original = (() => {
    using db = new DatabaseSync(path);
    const profiles = new CleanupProfiles(db);
    assert.deepEqual(profiles.list(), []);
    return profiles.create({ name: "  Formatting  ", rules });
  })();
  assert.deepEqual(original, {
    id: original.id, name: "Formatting", description: "", enabled: true, rules, revision: 1,
    created_at: original.created_at, updated_at: original.created_at,
  });
  assert.equal(new Date(original.created_at).toISOString(), original.created_at);

  using reopened = new DatabaseSync(path);
  const profiles = new CleanupProfiles(reopened);
  assert.deepEqual(profiles.list(), [original]);
  const snapshot = profiles.get(original.id);
  assert.deepEqual(snapshot, original);
  const edited = profiles.update(original.id, {
    revision: original.revision, description: "Reusable\nformatting", enabled: false, rules: [...rules].reverse(),
  });
  assert.deepEqual(edited, {
    ...original, description: "Reusable\nformatting", enabled: false, rules: [...rules].reverse(), revision: 2,
    updated_at: edited.updated_at,
  });
  assert.deepEqual(profiles.get(original.id), edited);
  const renamed = profiles.update(original.id, { revision: edited.revision, name: "Renamed" });
  assert.deepEqual(renamed, { ...edited, name: "Renamed", revision: 3, updated_at: renamed.updated_at });
  profiles.remove(original.id, renamed.revision);
  assert.deepEqual(profiles.list(), []);
  assert.deepEqual(snapshot.rules, rules);
  assert.throws(() => profiles.get(original.id), profileError(404));
});

test("cleanup profile updates and deletes reject stale revisions across connections", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "pbs-cleanup-profiles-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "books.db");
  using db = new DatabaseSync(path);
  using otherDb = new DatabaseSync(path);
  const profiles = new CleanupProfiles(db);
  const another = new CleanupProfiles(otherDb);
  const saved = profiles.create({ name: "Imported", enabled: false, rules: [rule()] });
  assert.equal(saved.enabled, false);
  const edited = another.update(saved.id, { revision: saved.revision, enabled: true });
  assert.throws(() => profiles.update(saved.id, { revision: saved.revision, enabled: false }), profileError(409));
  assert.throws(() => profiles.remove(saved.id, saved.revision), profileError(409));
  assert.throws(() => profiles.update(saved.id, { name: "No revision" }), profileError(400, /revision/));
  assert.throws(() => profiles.remove(saved.id, String(edited.revision)), profileError(400, /revision/));
  assert.throws(() => profiles.remove(saved.id, 0), profileError(400, /revision/));
  assert.deepEqual(profiles.get(saved.id), edited);
  profiles.remove(saved.id, edited.revision);
  assert.throws(() => another.update(saved.id, { revision: edited.revision, enabled: false }), profileError(404));
  assert.throws(() => another.remove(saved.id, edited.revision), profileError(404));
});

test("cleanup profile writes validate reusable rule shape, regex syntax and JSON limits", () => {
  using db = new DatabaseSync(":memory:");
  const profiles = new CleanupProfiles(db);
  const create = (rules: unknown) => profiles.create({ name: "Formatting", rules });
  assert.throws(() => profiles.create({ name: " ", rules: [] }), profileError(400, /name/));
  assert.throws(() => profiles.create({ name: "Formatting", description: "x".repeat(1001), rules: [] }),
    profileError(400, /description/));
  assert.throws(() => profiles.create({ name: "Formatting", enabled: null, rules: [] }), profileError(400, /enabled/));
  assert.throws(() => profiles.create({ name: "Formatting", rules: [], chapter_text: "sample" }), profileError(400, /fields/));
  assert.throws(() => create(undefined), profileError(400, /array/));
  assert.throws(() => create([rule({ chapter_ordinal: 1 })]), profileError(400, /chapter_ordinal/));
  assert.throws(() => create([{ ...rule(), sample: "sample" }]), profileError(400, /rule 1 fields/));
  assert.throws(() => create([rule({ find: "(", regex: true, enabled: false })]), profileError(400, /invalid regex/));
  assert.throws(() => create([rule({ find: "\\a", regex: true })]), profileError(400, /invalid regex/));
  const ordered = Array.from({ length: 20 }, (_, index) => rule({ find: `(${index}` }));
  assert.throws(() => create([...ordered, rule()]), profileError(400, /20 rules/));
  const wide = rule({ find: "字".repeat(300), replacement: "字".repeat(1000) });
  assert.throws(() => create(ordered.map(() => wide)), profileError(400, /JSON exceeds/));
  assert.deepEqual(profiles.list(), []);

  const saved = create(ordered);
  assert.deepEqual(saved.rules, ordered);
  assert.throws(() => profiles.update(saved.id, { revision: saved.revision, rules: [rule({ find: "", regex: true })] }),
    profileError(400, /invalid cleanup rule/));
  assert.deepEqual(profiles.get(saved.id), saved);
  assert.throws(() => profiles.update(saved.id, { revision: saved.revision, rules: [] }), profileError(400, /at least one/));
  assert.deepEqual(profiles.get(saved.id), saved);
});

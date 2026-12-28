import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { findDuplicateEntries } from "../scripts/duplicate-finder.js";
import { applyCleanup, previewCleanup } from "../scripts/duplicate-cleanup.js";
import { inspectReferences } from "../scripts/duplicate-references.js";
import { categorizeGroups, compareFields, loadReview, setIgnored } from "../scripts/duplicate-review.js";
import { reviewHtml } from "../scripts/duplicate-view.js";
import { OperationProgress } from "../scripts/progress.js";

let a, b, downloads, writes, progress;
const item = id => ({ _id: id, name: "Rope", type: "gear", system: { price: 2 } });
const target = "Compendium.world.b.Item.copy";
const replacement = "Compendium.world.a.Item.keep";
const accept = async () => true;
const scan = () => findDuplicateEntries(undefined, { includeInternal: true, management: true, showProgress: false });

function assign(row, patch) {
  for (const [path, value] of Object.entries(patch)) {
    const keys = path.split(".");
    const last = keys.pop();
    keys.reduce((obj, key) => obj[key], row)[last] = structuredClone(value);
  }
}

function doc(data) {
  return {
    id: data._id, toObject: () => structuredClone(data),
    async update(patch) { writes.push("update:" + data._id); assign(data, patch); },
    getEmbeddedDocument(type, id) {
      const field = { Item: "items", TableResult: "results", JournalEntryPage: "pages" }[type];
      const child = data[field]?.find(entry => entry._id === id);
      return child && doc(child);
    },
    async updateEmbeddedDocuments(type, [patch]) {
      await this.getEmbeddedDocument(type, patch._id).update(patch);
    }
  };
}

function pack(collection, values, documentName = "Item") {
  const data = new Map(values.map(value => [value._id, value]));
  const result = {
    collection, data, folders: [], documentName, locked: false, title: collection,
    async getDocument(id) { return data.has(id) ? doc(data.get(id)) : null; },
    async getDocuments() { return Array.from(data.values(), doc); },
    async getIndex() { return [...data.values()]; },
    configure: () => assert.fail("Should never unlock"),
    documentClass: {
      async updateDocuments([patch], opts) {
        assert.equal(opts.pack, collection);
        await doc(data.get(patch._id)).update(patch);
      },
      async createDocuments([row], opts) {
        assert.equal(opts.keepId, true);
        writes.push("create:" + row._id);
        data.set(row._id, row);
      },
      async deleteDocuments([id], opts) {
        assert.equal(opts.pack, collection);
        writes.push("delete:" + id);
        data.delete(id);
      }
    }
  };
  game.packs.set(collection, result);
  return result;
}

beforeEach(() => {
  let ignored = [];
  globalThis.game = {
    user: { isGM: true }, packs: new Map(), actors: new Map(), journal: new Map(),
    items: new Map(), tables: new Map(), macros: new Map(), world: { id: "test" },
    settings: { get: () => ignored, set: async (_module, _key, value) => { ignored = value; } }
  };
  globalThis.CONFIG = { Folder: { documentClass: {
    async createDocuments([data], options) {
      const folder = { ...data, _id: "archive" };
      game.packs.get(options.pack).folders.push(folder);
      return [folder];
    }
  } } };
  downloads = [];
  writes = [];
  globalThis.foundry = { utils: {
    deepClone: structuredClone,
    saveDataToFile(data, type, filename) { downloads.push({ data: JSON.parse(data), type, filename }); }
  } };
  progress = new OperationProgress("cleanup", { showProgress: false });
  a = pack("world.a", [item("keep")]);
  b = pack("world.b", [item("copy")]);
});

async function choose(kind = "exact") {
  const group = (await scan())[kind][0];
  const review = await loadReview({ ...group, kind });
  review.selected.add(1);
  return review;
}

async function preview(mode = "consolidate") {
  return previewCleanup(await choose(), mode, progress);
}

test("single-pack copies are opt-in for macros; ignored groups return after changes", async () => {
  game.packs.delete("world.a");
  b.data.set("second", item("second"));
  assert.deepEqual((await findDuplicateEntries()).exact, []);
  const report = await scan();
  assert.equal(report.exact.length, 1);
  const review = await choose();
  assert.match(reviewHtml(review), /Identical content/);
  await setIgnored(review.group, true);
  assert.equal(categorizeGroups(report, new Set()).ignored.length, 1);
  for (const value of b.data.values()) value.system.price = 3;
  assert.equal(categorizeGroups(await scan(), new Set()).exact.length, 1);
  await setIgnored(review.group, false);
  assert.equal(categorizeGroups(report, new Set()).ignored.length, 0);
});

test("possible matches require one-at-a-time review and comparison escapes untrusted fields", async () => {
  b.data.get("copy").system.price = "<script>";
  b.data.set("second", { ...item("second"), system: { price: 4 } });
  const review = await choose("possible");
  assert.deepEqual(compareFields(review.copies[0], review.copies[1]), [
    { path: "system.price", a: 2, b: "<script>" }
  ]);
  assert.match(reviewHtml(review), /&lt;script&gt;/);
  review.selected.add(2);
  await assert.rejects(previewCleanup(review, "delete", progress), /individually/);
  assert.deepEqual(writes, []);
});

test("consolidation backs up original documents, redirects all occurrences including embedded ones and verifies before deleting", async () => {
  a.locked = true;
  const world = { _id: "map", system: { description: `@UUID[ ${target}#top ]{Keep label} and @Compendium[world.b.copy]{Rope}`,
    other: "Compendium.world.b.Item.copycat", array: [target, "untouched"] }, flags: { core: { sourceId: target } } };
  const actor = { _id: "actor", items: [{ _id: "one", system: { ref: target } }, { _id: "two" }] };
  const journal = { _id: "j", pages: [{ _id: "page", text: { content: `@UUID[${target}]` } }] };
  const table = { _id: "table", results: [{ _id: "result", documentUuid: target },
    { _id: "legacy", documentCollection: "world.b", documentId: "copy" }] };
  game.items.set("map", doc(world));
  game.actors.set("actor", doc(actor));
  game.journal.set("j", doc(journal));
  game.tables.set("table", doc(table));
  const other = pack("module.outside", [{ _id: "entry", name: "Other", system: { ref: target } }]);
  const original = structuredClone(actor);
  const plan = await preview();
  assert.deepEqual(plan.blockers, []);
  assert.equal(plan.refs.sources.length, 5);
  assert.deepEqual(writes, []);
  const result = await applyCleanup(plan, progress, async name => {
    assert.equal(downloads[0].filename, name);
    assert.deepEqual(writes, []);
    assert.deepEqual(downloads[0].data.documents.find(d => d.id === "actor").data, original);
    assert.deepEqual(downloads[0].data.documents.find(d => d.id === "copy").data, item("copy"));
    return true;
  });
  assert.deepEqual(result, { redirected: 8, deleted: 1, archived: 0 });
  assert.equal(writes.at(-1), "delete:copy");
  assert.equal(b.data.size, 0);
  assert.equal(world.system.description, `@UUID[ ${replacement}#top ]{Keep label} and @Compendium[world.a.keep]{Rope}`);
  assert.deepEqual(world.system.array, [replacement, "untouched"]);
  assert.equal(world.system.other, "Compendium.world.b.Item.copycat");
  assert.equal(world.flags.core.sourceId, target);
  assert.equal(actor.items[0].system.ref, replacement);
  assert.equal(journal.pages[0].text.content, `@UUID[${replacement}]`);
  assert.equal(table.results[0].documentUuid, replacement);
  assert.deepEqual(table.results[1], { _id: "legacy", documentCollection: "world.a", documentId: "keep" });
  assert.equal(other.data.get("entry").system.ref, replacement);
});

test("a read-only incoming link or incomplete scan blocks removal, not same-pack archiving", async () => {
  const locked = pack("module.locked", [{ _id: "item", name: "Key", description: target }]);
  locked.locked = true;
  const review = await choose();
  const blocked = await previewCleanup(review, "consolidate", progress);
  assert.match(blocked.blockers.join(), /Read-only/);
  await assert.rejects(applyCleanup(blocked, progress, accept));
  locked.getDocuments = async () => { throw new Error("Offline"); };
  const incomplete = await previewCleanup(review, "delete", progress);
  assert.match(incomplete.blockers.join(), /Offline/);
  const archive = await previewCleanup(review, "archive", progress);
  assert.deepEqual(archive.blockers, []);
  await applyCleanup(archive, progress, accept);
  assert.equal(b.data.get("copy").folder, "archive");
  assert.equal(b.folders.length, 1);
  game.packs.delete(locked.collection);
  assert.equal((await scan()).exact.length, 0);
  assert.equal(locked.data.get("item").description, target);
});

test("plain delete refuses incoming references; redirect leaves a locked duplicate in place", async () => {
  const row = { _id: "world", system: { ref: target } };
  game.items.set("world", doc(row));
  assert.match((await preview("delete")).blockers.join(), /Incoming/);
  b.locked = true;
  assert.match((await preview("archive")).blockers.join(), /Read-only/);
  assert.match((await preview()).blockers.join(), /Read-only/);
  const result = await applyCleanup(await preview("redirect"), progress, accept);
  assert.equal(result.redirected, 1);
  assert.equal(row.system.ref, replacement);
  assert.equal(b.data.size, 1);
});

test("a missing embedded target or macro code is reported, not silently redirected", async () => {
  game.items.set("world", doc({ _id: "world", system: { ref: target + ".ActiveEffect.unknown" } }));
  game.macros.set("m", doc({ _id: "m", command: `console.log("${target}")` }));
  const plan = await preview();
  assert.equal(plan.blockers.length, 2);
  await assert.rejects(applyCleanup(plan, progress, accept));
  assert.deepEqual(writes, []);
});

test("new references, changed content, changed permissions, or a failed download invalidate approval", async () => {
  const plan = await preview("delete");
  assert.equal(await applyCleanup(plan, progress, async () => false), null);
  game.items.set("new", doc({ _id: "new", ref: target }));
  await assert.rejects(applyCleanup(plan, progress, accept), /changed/);
  game.items.clear();
  b.data.get("copy").name = "Edited";
  await assert.rejects(applyCleanup(plan, progress, accept), /changed/);
  b.data.get("copy").name = "Rope";
  b.locked = true;
  await assert.rejects(applyCleanup(plan, progress, accept));
  b.locked = false;
  game.user.isGM = false;
  await assert.rejects(applyCleanup(plan, progress, accept), /Only the GM/);
  await assert.rejects(inspectReferences([], null, progress), /Only the GM/);
  await assert.rejects(setIgnored(plan.review.group, true), /Only the GM/);
  game.user.isGM = true;
  foundry.utils.saveDataToFile = () => { throw new Error("Download failed"); };
  await assert.rejects(applyCleanup(plan, progress, accept), /Download failed/);
  assert.deepEqual(writes, []);
});

test("failed verification stops deletes and restores already changed fields", async () => {
  const row = { _id: "world", ref: target };
  const other = doc({ _id: "other", ref: target });
  other.update = async () => {};
  game.items.set("world", doc(row));
  game.items.set("other", other);
  await assert.rejects(applyCleanup(await preview(), progress, accept), /rolled back/);
  assert.equal(row.ref, target);
  assert.deepEqual(writes, ["update:world", "update:world"]);
  assert.equal(b.data.size, 1);
});

test("bulk exact cleanup restores deleted IDs and incoming links if a later deletion fails", async () => {
  const other = pack("world.c", [item("third")]);
  const row = { _id: "world", ref: target };
  game.items.set("world", doc(row));
  const review = await choose();
  review.selected.add(2);
  const plan = await previewCleanup(review, "consolidate", progress);
  other.documentClass.deleteDocuments = async () => { throw new Error("Interrupted"); };
  await assert.rejects(applyCleanup(plan, progress, accept), /rolled back/);
  assert.deepEqual(writes, ["update:world", "delete:copy", "create:copy", "update:world"]);
  assert.deepEqual(b.data.get("copy"), item("copy"));
  assert.equal(row.ref, target);
  assert.equal(other.data.size, 1);
});

test("cancellation during the write phase restores the initial reference", async () => {
  const row = { _id: "world", ref: target };
  const source = doc(row);
  const update = source.update;
  source.update = async change => { await update(change); progress.cancel(); };
  game.items.set("world", source);
  await assert.rejects(applyCleanup(await preview(), progress, accept), /rolled back/);
  assert.equal(row.ref, target);
  assert.equal(b.data.size, 1);
});

test("a new incoming reference created by a deletion hook triggers rollback", async () => {
  const remove = b.documentClass.deleteDocuments;
  b.documentClass.deleteDocuments = async (...args) => {
    await remove(...args);
    game.items.set("late", doc({ _id: "late", ref: target }));
  };
  await assert.rejects(applyCleanup(await preview("delete"), progress, accept), /rolled back/);
  assert.deepEqual(writes, ["delete:copy", "create:copy"]);
  assert.deepEqual(b.data.get("copy"), item("copy"));
});

test("supports a keeper referencing a selected copy, but rejects unrelated keeper changes", async () => {
  for (const data of [a.data.get("keep"), b.data.get("copy")]) data.system.link = target;
  const update = a.documentClass.updateDocuments;
  a.documentClass.updateDocuments = async (...args) => {
    await update(...args);
    a.data.get("keep").system.price = 3;
  };
  await assert.rejects(applyCleanup(await preview(), progress, accept), /rolled back/);
  assert.equal(a.data.get("keep").system.link, target);
  assert.equal(a.data.get("keep").system.price, 3);
  assert.equal(b.data.size, 1);
  a.documentClass.updateDocuments = update;
  a.data.get("keep").system.price = 2;
  await applyCleanup(await preview(), progress, accept);
  assert.equal(a.data.get("keep").system.link, replacement);
  assert.equal(b.data.size, 0);
});

test("a stale cached document cannot authorize deletion when the database version has changed", async () => {
  const plan = await preview("delete");
  b.getDocument = async () => doc(item("copy"));
  b.data.get("copy").system.price = 100;
  await assert.rejects(applyCleanup(plan, progress, accept), /changed/);
  assert.deepEqual(writes, []);
});

test("missing index members block destructive cleanup", async () => {
  const other = pack("world.empty", []);
  other.index = new Map([["absent", { _id: "absent" }]]);
  const plan = await preview("delete");
  assert.match(plan.blockers.join(), /could not be read/);
  assert.deepEqual(writes, []);
});

test("a failed restore is reported as incomplete, never as a successful rollback", async t => {
  t.mock.method(console, "error", () => {});
  const remove = b.documentClass.deleteDocuments;
  b.documentClass.deleteDocuments = async (...args) => {
    await remove(...args);
    throw new Error("After deletion");
  };
  b.documentClass.createDocuments = async () => { throw new Error("Cannot recover"); };
  await assert.rejects(applyCleanup(await preview("delete"), progress, accept), /recovery was incomplete/);
  assert.deepEqual(downloads[0].data.documents[0].data, item("copy"));
});

test("single pack cleanup rewrites only the selected ID even with equal names and a shared pack", async () => {
  game.packs.delete("world.a");
  b.data.set("second", item("second"));
  const row = { _id: "world", text: "@UUID[Compendium.world.b.Item.second]{Copy} " + target };
  game.items.set("world", doc(row));
  await applyCleanup(await preview(), progress, accept);
  assert.equal(row.text, "@UUID[" + target + "]{Copy} " + target);
  assert.deepEqual([...b.data.keys()], ["copy"]);
});

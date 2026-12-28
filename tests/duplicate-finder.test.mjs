import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { findDuplicateEntries } from "../scripts/duplicate-finder.js";

let reads, errors, warnings;
beforeEach(() => {
  reads = [];
  errors = [];
  warnings = [];
  globalThis.game = { user: { isGM: true }, packs: new Map() };
  globalThis.foundry = { utils: { deepClone: structuredClone } };
  globalThis.ui = { notifications: {
    error: message => errors.push(message), warn: message => warnings.push(message)
  } };
});

function pack(collection, entries, documentName = "Item") {
  const unexpected = () => assert.fail("A duplicate scan must not write or unlock packs");
  const result = {
    collection, documentName, title: "Shared title", locked: true,
    configure: unexpected, documentClass: {
      createDocuments: unexpected, updateDocuments: unexpected, deleteDocuments: unexpected
    },
    async getDocuments() { reads.push(collection); return entries; }
  };
  game.packs.set(collection, result);
  return result;
}

test("exact matches ignore root identity and placement, retain paths, and leave the sources untouched", async () => {
  const source = Object.freeze({
    _id: "a", name: "Rope", type: "gear", folder: { id: "child" }, sort: 4, _stats: { modifiedTime: 123 },
    system: { price: 2, tags: ["gear", "tool"] }
  });
  const copy = { id: "b", name: "Rope", type: "gear", system: { tags: ["gear", "tool"], price: 2 } };
  const before = structuredClone([source, copy]);
  const first = pack("world.first", [{ toObject: () => source }]);
  first.folders = [{ _id: "child", folder: "root", name: "Tools" }, { id: "root", name: "Equipment" }];
  const second = pack("world.second", [{ toJSON: () => copy }]);
  second.metadata = { type: "Item" };
  delete second.documentName;
  const report = await findDuplicateEntries([first, second.collection, first.collection]);
  assert.deepEqual(reads, ["world.first", "world.second"]);
  assert.equal(report.exact.length, 1);
  assert.equal(report.exact[0].documentName, "Item");
  assert.deepEqual(report.exact[0].entries.map(e => [e.id, e.packId, e.packTitle, e.folderId, e.folderPath]), [
    ["a", "world.first", "Shared title", "child", "Equipment / Tools"],
    ["b", "world.second", "Shared title", null, ""]
  ]);
  assert.deepEqual(report.possible, []);
  assert.deepEqual([source, copy], before);
  assert.equal(first.locked && second.locked, true);
});

test("same names with different content are possible, not exact, even when IDs coincide", async () => {
  pack("a", [
    { _id: "same", name: "Bow", system: { damage: 2 } },
    { _id: "b", name: " Old  Axe ", items: [1, 2] }
  ]);
  pack("b", [
    { _id: "same", name: "Bow", system: { damage: 3 } },
    { _id: "c", name: "old axe", items: [2, 1] }
  ]);
  const report = await findDuplicateEntries();
  assert.deepEqual(report.exact, []);
  assert.deepEqual(report.possible.map(group => group.entries.map(entry => entry.name)), [
    ["Bow", "Bow"], [" Old  Axe ", "old axe"]
  ]);
});

test("no cross-type, cross-subtype, blank-name or single-pack false positives", async () => {
  pack("a", [
    { name: "Guard" }, { name: "Guard" }, { name: "Sword", type: "weapon" }, { name: "" }
  ]);
  pack("b", [{ name: "Sword", type: "spell" }, { name: "" }]);
  pack("c", [{ name: "Guard" }], "Actor");
  pack("d", [{ name: "Mage" }], "Actor");
  assert.deepEqual(await findDuplicateEntries(), { exact: [], possible: [] });
  assert.equal(reads.length, 4);
});

test("a third variant does not hide an exact cluster or lose its source locations", async () => {
  for (const [id, value] of [["a", 1], ["b", 1], ["c", 2]]) pack(id, [{ _id: id, name: "Gold", value }]);
  const report = await findDuplicateEntries();
  assert.deepEqual(report.exact.map(g => g.entries.map(e => e.packId)), [["a", "b"]]);
  assert.deepEqual(report.possible.map(g => g.entries.map(e => e.packId)), [["a", "b", "c"]]);
});

test("failed, missing and cancelled reads never return a partial or clean report", async () => {
  const first = pack("a", Array.from({ length: 201 }, (_, i) => ({ _id: String(i), name: "Rope" })));
  const other = pack("b", [{ name: "Rope" }]);
  assert.equal(await findDuplicateEntries([first, "missing"]), null);
  assert.deepEqual(reads, []);
  const controller = new AbortController();
  assert.equal(await findDuplicateEntries(undefined, {
    signal: controller.signal,
    onProgress: ({ completed }) => { if (completed === 100) controller.abort(); }
  }), null);
  assert.deepEqual(reads, ["a"]);
  assert.match(warnings.at(-1), /cancelled/);
  other.getDocuments = async () => { throw new Error("Read failed"); };
  assert.equal(await findDuplicateEntries(), null);
  assert.match(errors[0], /No partial duplicate report/);
});

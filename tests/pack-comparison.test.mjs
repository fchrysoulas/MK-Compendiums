import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { comparePacks } from "../scripts/pack-comparison.js";

let reads, warnings, errors;
beforeEach(() => {
  reads = [];
  warnings = [];
  errors = [];
  globalThis.game = { user: { isGM: true }, packs: new Map() };
  globalThis.foundry = { utils: { deepClone: structuredClone } };
  globalThis.ui = { notifications: {
    warn: message => warnings.push(message), error: message => errors.push(message)
  } };
});

function pack(collection, documents, type = "Item") {
  const unexpected = () => assert.fail("Comparison must not write, unlock or render packs");
  const result = {
    collection, documentName: type, locked: true,
    configure: unexpected, render: unexpected,
    documentClass: { createDocuments: unexpected, updateDocuments: unexpected, deleteDocuments: unexpected },
    async getDocuments() { reads.push(collection); return documents; }
  };
  game.packs.set(collection, result);
  return result;
}

test("identical packs ignore key order, ID aliases, folder representation and root Foundry metadata", async () => {
  const source = Object.freeze({
    _id: "a", name: "Shield", folder: { id: "folder" }, system: { ac: 3, effects: [1, 2] },
    _stats: { modifiedTime: 123 }, _key: "x", pack: "world.base", uuid: "Compendium.world.base.Item.a"
  });
  const other = { id: "a", name: "Shield", system: { effects: [1, 2], ac: 3 }, folder: "folder", _stats: {} };
  const original = structuredClone([source, other]);
  const base = pack("world.base", [{ toObject: () => source }, { _id: "b" }]);
  const copy = pack("world.copy", [{ id: "b", folder: null }, { toJSON: () => other }]);
  copy.metadata = { type: "Item" };
  delete copy.documentName;
  assert.deepEqual(await comparePacks(base.collection, copy.collection), {
    basePack: "world.base", otherPack: "world.copy", documentName: "Item",
    added: [], removed: [], changed: [], uncertain: [], unchanged: 2
  });
  assert.deepEqual([source, other], original);
  assert.deepEqual(reads, ["world.base", "world.copy"]);
  assert.equal(base.locked && copy.locked, true);
});

test("IDs take priority over names and separate renames, nested changes, additions and removals", async () => {
  const base = pack("world.base", [
    { _id: "a", name: "Dagger" }, { _id: "b", name: "Rope", system: { length: 10, cost: 1 } },
    { _id: "c", name: "Bow", items: [{ _id: "i", name: "Arrow" }] }, { _id: "gone", name: "Shield" }
  ]);
  const copy = pack("world.copy", [
    { _id: "new", name: "Dagger" }, { _id: "a", name: "Knife" },
    { _id: "b", name: "Rope", system: { length: 20, price: 1 } },
    { _id: "c", name: "Bow", items: [{ _id: "i", name: "Bolt" }] }
  ]);
  const report = await comparePacks(base, copy);
  assert.deepEqual(report.added.map(d => d.id), ["new"]);
  assert.deepEqual(report.removed.map(d => d.id), ["gone"]);
  assert.deepEqual(report.changed.map(d => [d.before.name, d.after.name, d.fields]), [
    ["Dagger", "Knife", ["name"]],
    ["Rope", "Rope", ["system.length", "system.cost", "system.price"]],
    ["Bow", "Bow", ["items.0.name"]]
  ]);
  assert.deepEqual(report.uncertain, []);
  const reversed = await comparePacks(copy, base);
  assert.deepEqual(reversed.removed, report.added);
  assert.deepEqual(reversed.added, report.removed);
});

test("missing and duplicate IDs and ambiguous names are flagged once per document, not guessed", async () => {
  const base = pack("a", [
    { name: " Old  axe ", type: "weapon" }, { _id: "x", name: "Torch" }, { _id: "y", name: "Torch" },
    { _id: "dup", name: "One" }, { _id: "dup", name: "Two" }, { _id: " ", name: "No counterpart" }
  ]);
  const copy = pack("b", [
    { _id: "axe", name: "old axe", type: "weapon" }, { _id: "z", name: "Torch" }, { id: "dup", name: "One" }
  ]);
  const report = await comparePacks(base, copy);
  assert.deepEqual([report.changed, report.added, report.removed, report.unchanged], [[], [], [], 0]);
  assert.equal(report.uncertain.length, 9);
  assert.equal(report.uncertain.filter(d => d.side === "base").length, 6);
  assert.equal(report.uncertain.filter(d => d.reason === "Duplicate ID").length, 3);
  assert.equal(report.uncertain.filter(d => d.reason === "Missing ID").length, 1);
  assert.equal(report.uncertain.filter(d => d.reason.startsWith("Same name")).length, 5);
});

test("incompatible, unknown and identical destinations are rejected before reads", async () => {
  const base = pack("a", []);
  const actor = pack("b", [], "Actor");
  for (const other of [base, actor, "missing", { collection: "x", documentName: "Item" }]) {
    assert.equal(await comparePacks(base, other), null);
  }
  assert.deepEqual(reads, []);
  assert.equal(warnings.length, 4);
});

test("cancelled or failed comparisons never return partial results", async () => {
  const base = pack("a", Array.from({ length: 201 }, (_, i) => ({ _id: String(i) })));
  const other = pack("b", []);
  const controller = new AbortController();
  assert.equal(await comparePacks(base, other, {
    signal: controller.signal,
    onProgress: ({ completed }) => { if (completed === 100) controller.abort(); }
  }), null);
  assert.deepEqual(reads, ["a"]);
  assert.match(warnings[0], /cancelled/);
  other.getDocuments = async () => { throw new Error("Read failed"); };
  assert.equal(await comparePacks(base, other), null);
  assert.match(errors[0], /No partial comparison/);
});

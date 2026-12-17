import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { importCompendiumDirectoryFolderFromPayload, importPackFromPayload } from "../scripts/importer.js";
import { applyBrokenLinkFix, findBrokenLinksInPacks, findBrokenLinksInWorld, findUuidReferencesInSource } from "../scripts/link-checker.js";

const missing = "Compendium.pkg.items.Item.Missing";
const replacement = "Compendium.pkg.items.Item.Replacement";

beforeEach(() => {
  let nextId = 0;
  globalThis.foundry = { utils: { randomID: () => String(++nextId).padStart(16, "0") } };
  globalThis.CONFIG = {};
  globalThis.ui = {};
  globalThis.game = {
    user: { isGM: true },
    modules: new Map(),
    actors: new Map(),
    items: new Map(),
    packs: new Map([["pkg.items", {
      collection: "pkg.items", documentName: "Item",
      getIndex: async () => [{ _id: "Replacement" }]
    }]])
  };
});

function worldItem(text) {
  const source = { _id: "item", system: { text } };
  game.items.set(source._id, {
    toObject: () => structuredClone(source),
    update: async patch => {
      source.system.text = patch["system.text"];
      return source;
    }
  });
  return source.system;
}

test("scan finds one occurrence per token and ignores trailing prose and link labels", () => {
  const source = {
    inline: "@UUID[" + missing + "]{Label}",
    direct: missing + " is described here.",
    label: "@UUID[Item.WorldItem]{" + missing + "}",
    bare: "  pkg.items.Replacement  ",
    legacy: "@Compendium[pkg.items.Missing]{Label}"
  };
  assert.deepEqual(findUuidReferencesInSource(source).map(({ pathLabel, normalizedUuid }) => [pathLabel, normalizedUuid]), [
    ["inline", missing], ["direct", missing], ["bare", "Compendium.pkg.items.Replacement"], ["legacy", "Compendium.pkg.items.Missing"]
  ]);
});

test("repair affects only the selected occurrence; stale clear cannot change other text", async () => {
  const text = worldItem("See " + missing + " and " + missing + ". @UUID[" + missing + "2]{Other}");
  const links = await findBrokenLinksInWorld();
  assert.equal(links.length, 3);
  const repeated = links.filter(link => link.normalizedUuid === missing);
  assert.ok(await applyBrokenLinkFix(repeated[1], { replacementUuid: replacement }));
  assert.equal(text.text, "See " + missing + " and " + replacement + ". @UUID[" + missing + "2]{Other}");
  text.text = "<pre>Column A  Column B</pre>";
  assert.equal(await applyBrokenLinkFix(repeated[0], { clear: true }), null);
  assert.equal(text.text, "<pre>Column A  Column B</pre>");
});

test("repair accepts padded legacy inline links and preserves labels and spacing", async () => {
  const text = worldItem("Read @Compendium[ pkg.items.Missing ]{Sword}  next");
  const [link] = await findBrokenLinksInWorld();
  assert.ok(await applyBrokenLinkFix(link, { replacementUuid: "@UUID[" + replacement + "]{Existing}" }));
  assert.equal(text.text, "Read @UUID[ " + replacement + " ]{Sword}  next");

  text.text = "@UUID[" + missing + "]{Sword}  next";
  const [broken] = await findBrokenLinksInWorld();
  assert.ok(await applyBrokenLinkFix(broken, { clear: true }));
  assert.equal(text.text, "Sword  next");
});

test("compendium Actor repair updates the embedded Item by ID after reordering", async () => {
  const first = { _id: "first", system: { links: [missing, "untouched"] } };
  const second = { _id: "second", system: { links: [missing, "untouched"] } };
  const actor = { _id: "actor", items: [first, second] };
  const updates = [];
  const pack = {
    collection: "world.guards", documentName: "Actor",
    getIndex: async () => [actor],
    getDocument: async () => ({
      items: new Map(actor.items.map(item => [item._id, { toObject: () => structuredClone(item) }])),
      updateEmbeddedDocuments: async (name, data) => {
        updates.push({ name, data });
        return data;
      }
    })
  };
  game.packs.set(pack.collection, pack);
  const scanned = await findBrokenLinksInPacks([pack]);
  actor.items.reverse();
  assert.ok(await applyBrokenLinkFix(scanned.find(link => link.itemId === "first"), { replacementUuid: replacement }));
  assert.deepEqual(updates, [{ name: "Item", data: [{ _id: "first", "system.links": [replacement, "untouched"] }] }]);
});

test("embedded targets fall back to a parent fetch and distinguish missing from unverified", async () => {
  const page = "Compendium.pkg.journals.JournalEntry.Entry.JournalEntryPage.";
  let fetched = 0;
  const pack = {
    collection: "pkg.journals", documentName: "JournalEntry",
    getIndex: async options => {
      if (options) throw new Error("Deep index is unavailable");
      return [{ _id: "Entry" }];
    },
    getDocument: async () => {
      fetched += 1;
      return { pages: [{ _id: "Page" }] };
    }
  };
  game.packs.set(pack.collection, pack);
  worldItem("@UUID[" + page + "Page#heading] @UUID[" + page + "Deleted]");
  const [broken] = await findBrokenLinksInWorld({ includeUnverified: true });
  assert.equal(fetched, 1);
  assert.equal(broken.normalizedUuid, page + "Deleted");
  assert.equal(broken.resolutionUnverified, false);

  pack.getDocument = async () => { throw new Error("Document did not load"); };
  assert.deepEqual(await findBrokenLinksInWorld(), []);
  const unverified = await findBrokenLinksInWorld({ includeUnverified: true });
  assert.equal(unverified.length, 2);
  assert.ok(unverified.every(link => link.resolutionUnverified));
  assert.equal(await applyBrokenLinkFix(unverified[0], { clear: true }), null);
});

function importTarget(collection, { name, folder } = {}) {
  const created = [];
  const pack = {
    collection, title: collection, documentName: "Actor", metadata: { name, folder },
    getIndex: async () => [],
    documentClass: {
      fromSource: () => ({}),
      createDocuments: async (entries, options) => {
        assert.equal(options.keepId, true);
        assert.equal(options.keepEmbeddedIds, true);
        created.push(...entries);
        return entries;
      }
    }
  };
  game.packs.set(collection, pack);
  return { pack, created };
}

test("single-pack import rebases exported targets, not external or omitted documents", async () => {
  const { pack, created } = importTarget("world.copy");
  const result = await importPackFromPayload(pack, {
    pack: { id: "pkg.actors", documentName: "Actor" },
    entries: [{
      _id: "Shared",
      items: [{ _id: "Shared", name: "Embedded Item" }],
      system: {
        documentId: "Shared",
        related: [
          "@Compendium[pkg.actors.Actor.Shared.Item.Shared]{Child}",
          "Compendium.pkg.external.Actor.Shared",
          "Compendium.pkg.actors.Actor.Omitted"
        ]
      }
    }]
  }, { mode: "upsert", preserveIds: false });
  assert.equal(result.created, 1);
  const [actor] = created;
  assert.notEqual(actor._id, "Shared");
  assert.equal(actor.items[0]._id, "Shared");
  assert.equal(actor.system.documentId, actor._id);
  assert.deepEqual(actor.system.related, [
    "@Compendium[world.copy.Actor." + actor._id + ".Item.Shared]{Child}",
    "Compendium.pkg.external.Actor.Shared",
    "Compendium.pkg.actors.Actor.Omitted"
  ]);
});

test("directory import uses the IDs of the target pack even when source packs share IDs", async () => {
  const first = importTarget("world.first", { name: "first", folder: "group" });
  const second = importTarget("world.second", { name: "second", folder: "group" });
  const folder = { dataset: { folderId: "group" } };
  const result = await importCompendiumDirectoryFolderFromPayload(folder, {
    packs: [
      {
        pack: { id: "pkg.first", documentName: "Actor", name: "first" },
        entries: [{ _id: "Shared", system: { reference: "@UUID[Compendium.pkg.second.Actor.Shared]{Other}" } }]
      },
      {
        pack: { id: "pkg.second", documentName: "Actor", name: "second" },
        entries: [{ _id: "Shared", system: { reference: "pkg.first.Shared" } }]
      }
    ]
  }, { mode: "new", createMissingPacks: false });
  assert.equal(result.importedPacks, 2);
  const [a] = first.created;
  const [b] = second.created;
  assert.notEqual(a._id, b._id);
  assert.equal(a.system.reference, "@UUID[Compendium.world.second.Actor." + b._id + "]{Other}");
  assert.equal(b.system.reference, "world.first." + a._id);
});

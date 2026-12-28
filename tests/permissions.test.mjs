import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";

const moduleRecord = {};
globalThis.foundry = { applications: { api: { ApplicationV2: class {
  render() { return this; }
} } } };
globalThis.game = { modules: new Map([["mk-compendiums", moduleRecord]]) };
globalThis.Hooks = {
  once(name, init) { if (name === "init") init(); },
  on() {}
};
await import("../scripts/main.js");
const api = moduleRecord.api;

beforeEach(() => {
  game.user = { isGM: false };
  game.packs = new Map();
  game.items = new Map();
  game.actors = new Map();
  globalThis.ui = { notifications: { warn() {} } };
});

test("players cannot invoke GM macros directly, read audit data or open repair dialogs", async () => {
  const unexpected = () => assert.fail("Restricted data or dialog accessed");
  const warnings = [];
  ui.notifications.warn = message => warnings.push(message);
  Hooks.callAll = unexpected;
  const pack = { getIndex: unexpected, getDocuments: unexpected, documentName: "Item" };
  game.packs.set("world.items", pack);
  game.packs.get = unexpected;
  game.items.set("item", { toObject: unexpected });
  foundry.documents = { collections: { CompendiumCollection: { createCompendium: unexpected } } };
  foundry.applications.api.DialogV2 = { wait: unexpected, confirm: unexpected };
  for (const [method, args] of Object.entries({
    comparePacks: ["world.items", "world.other"],
    findDuplicateEntries: [["world.items", "world.other"]],
    findBrokenLinksInPacks: [[pack]],
    findBrokenLinksInWorld: [],
    applyBrokenLinkFix: [{ packId: "world.items" }],
    openBrokenLinkFixDialog: [{}],
    createWorldCompendiumForExportBlock: [{ pack: { documentName: "Item" } }],
    importPackFromPayload: ["world.items", {}],
    importCompendiumDirectoryFolderFromPayload: [{}, {}],
    openImportDialog: ["world.items"],
    openCompendiumDirectoryFolderImportDialog: [{}],
    backupPacks: [["world.items"]],
    exportPackToJson: ["world.items"],
    exportPackFolderToJson: ["world.items", "folder"],
    exportCompendiumDirectoryFolderToJson: [{}]
  })) {
    assert.equal(await api[method](...args), null, method);
    assert.match(warnings.pop(), /Only the GM/, method);
  }
  assert.equal(await api.importPackFromPayload("world.items", {}, { previewOnly: true }), null);
  assert.equal(await api.importCompendiumDirectoryFolderFromPayload({}, {}, { previewOnly: true }), null);
  assert.equal(warnings.length, 2);
});

test("players can search visible packs but not hidden packs", async () => {
  for (const visible of [true, false]) {
    const collection = visible ? "world.visible" : "world.hidden";
    game.packs.set(collection, {
      collection, visible, documentName: "Item", getDocuments() {},
      getIndex: async () => [{ _id: "item", name: collection }]
    });
  }
  const browser = api.openCompendiumBrowser();
  await browser.runSearch({ render: false });
  assert.deepEqual(browser.browserState.results.map(row => row.packId), ["world.visible"]);
  assert.doesNotMatch(browser.buildHtml(), /data-action="manage"|find-duplicates|compare-pack|check-links|export-pack|import-pack|world\.hidden/);
});

test("GM macros still audit and create packs without silently unlocking them", async () => {
  game.user.isGM = true;
  const pack = { locked: true, configure() { assert.fail("Unexpected unlock"); } };
  foundry.documents = { collections: { CompendiumCollection: { createCompendium: async () => pack } } };
  assert.equal(await api.createWorldCompendiumForExportBlock({ pack: { documentName: "Item" } }), pack);
  assert.deepEqual(await api.findBrokenLinksInPacks([]), []);
  assert.deepEqual(await api.findBrokenLinksInWorld(), []);
});

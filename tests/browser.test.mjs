import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { importPackFromPayload } from "../scripts/importer.js";
import { saveLinkAuditReport } from "../scripts/audit-export.js";

class ApplicationV2 {
  rendered = false;
  async close() { this.rendered = false; }
  renders = 0;
  render() { this.rendered = true; this.renders += 1; return Promise.resolve(this); }
}
globalThis.foundry = { applications: { api: { ApplicationV2 } } };
const { MkCompendiumBrowser, openCompendiumBrowser } = await import("../scripts/browser.js");
const { CompendiumManagement, openManagement } = await import("../scripts/management.js");
const { registerCompendiumContextMenu } = await import("../scripts/hooks.js");

let pendingHooks;
beforeEach(() => {
  globalThis.foundry = { utils: { deepClone: structuredClone }, applications: { api: { ApplicationV2 } } };
  globalThis.CONFIG = {};
  globalThis.ui = { notifications: { info() {}, warn() {}, error() {} } };
  globalThis.game = { user: { isGM: true }, packs: new Map(), items: new Map(), actors: new Map(), folders: new Map() };
  const handlers = new Map();
  pendingHooks = [];
  globalThis.Hooks = {
    on(name, callback) { handlers.set(name, [...(handlers.get(name) ?? []), callback]); },
    callAll(name, ...args) {
      for (const callback of handlers.get(name) ?? []) pendingHooks.push(Promise.resolve(callback(...args)));
    }
  };
  registerCompendiumContextMenu();
});

function addPack(collection = "world.items") {
  const sources = [{ _id: "initial", name: "Initial", type: "weapon", system: { description: "Original description" } }];
  class ItemDocument {
    constructor(source) { this.source = source; }
    static async createDocuments(data) { sources.push(...structuredClone(data)); return data; }
    static async updateDocuments(data) {
      for (const entry of data) Object.assign(sources.find(source => source._id === entry._id), structuredClone(entry));
      return data;
    }
  }
  const pack = {
    collection,
    title: collection,
    documentName: "Item",
    metadata: { packageType: "world", packageName: "world" },
    folders: [],
    getIndex: async () => structuredClone(sources),
    getDocuments: async () => structuredClone(sources),
    documentClass: ItemDocument
  };
  game.packs.set(collection, pack);
  return { pack, sources };
}

function openBrowser(pack) {
  const browser = openCompendiumBrowser({ packId: pack.collection, folderId: "" });
  browser.indexCache.clear();
  browser._indexCacheVersions.clear();
  Object.assign(browser.browserState, {
    query: "", entryType: "", documentName: "", packageName: "",
    searched: false, loading: false, results: []
  });
  return browser;
}

test("API imports refresh active results and invalidate basic and deep caches", async () => {
  const { pack } = addPack();
  const browser = openBrowser(pack);
  await browser.runSearch({ render: false });
  browser.browserState.query = "Original";
  await browser.runSearch({ render: false });
  browser.browserState.query = "";
  const renders = browser.renders;

  assert.equal((await importPackFromPayload(pack, { entries: [
    { _id: "added", name: "Added", type: "spell", system: { description: "New description" } }
  ] }, { mode: "add", preserveFolders: false })).created, 1);
  await Promise.all(pendingHooks);

  assert.deepEqual(browser.browserState.results.map(entry => entry.id).sort(), ["added", "initial"]);
  assert.deepEqual(browser.browserState.availableEntryTypes, ["spell", "weapon"]);
  assert.ok(browser.renders > renders);
  browser.browserState.query = "New description";
  await browser.runSearch({ render: false });
  assert.deepEqual(browser.browserState.results.map(entry => entry.id), ["added"]);
});

test("imports update cached state without reopening a closed browser", async () => {
  const { pack } = addPack();
  const browser = openBrowser(pack);
  await browser.runSearch({ render: false });
  browser.rendered = false;
  const renders = browser.renders;
  await importPackFromPayload(pack, { entries: [{ _id: "added", name: "Added" }] }, { mode: "add", preserveFolders: false });
  await Promise.all(pendingHooks);
  assert.equal(browser.browserState.results.length, 2);
  assert.equal(browser.renders, renders);
  assert.equal(browser.rendered, false);
});

test("imports into another pack invalidate its cache without replacing the active view", async () => {
  const { pack } = addPack();
  const { pack: otherPack } = addPack("world.other");
  const browser = openBrowser(pack);
  await browser.getIndexForPack(otherPack);
  await browser.runSearch({ render: false });
  const renders = browser.renders;
  await importPackFromPayload(otherPack, { entries: [{ _id: "added", name: "Added" }] }, { mode: "add", preserveFolders: false });
  await Promise.all(pendingHooks);
  assert.deepEqual(browser.browserState.results.map(entry => entry.id), ["initial"]);
  assert.equal(browser.renders, renders);
  assert.equal((await browser.getIndexForPack(otherPack)).length, 2);
});

test("a pre-import index response cannot overwrite refreshed results or caches", async () => {
  const { pack, sources } = addPack();
  const browser = new MkCompendiumBrowser({ packId: pack.collection });
  let finishOldIndex;
  const oldSources = structuredClone(sources);
  let firstRequest = true;
  pack.getIndex = () => {
    if (!firstRequest) return Promise.resolve(structuredClone(sources));
    firstRequest = false;
    return new Promise(resolve => { finishOldIndex = () => resolve(oldSources); });
  };
  const oldSearch = browser.runSearch({ render: false });
  sources.push({ _id: "added", name: "Added" });
  await browser.refreshAfterPackImport(pack);
  finishOldIndex();
  await oldSearch;
  assert.equal(browser.browserState.results.length, 2);
  assert.equal((await browser.getIndexForPack(pack)).length, 2);
});

test("cancelling an audit discards partial findings, reports remaining work and permits retry", async () => {
  const { pack, sources } = addPack();
  sources[0].system.reference = "Compendium.world.items.missing";
  sources.push({ _id: "second", name: "Second" });
  const browser = new CompendiumManagement({ packId: pack.collection });
  const controller = new AbortController();
  await browser.scanBoth({
    render: false, signal: controller.signal,
    onProgress({ completed }) { if (completed === 1) controller.abort(); }
  });
  assert.match(browser.browserState.message, /cancelled.*1\/2 documents, 1 remaining/);
  assert.equal(browser.browserState.loading, false);
  assert.equal(browser.browserState.linkAuditActive, false);
  assert.deepEqual(browser.browserState.linkResults, []);
  assert.equal(browser.canExportLinkAudit, false);
  await browser.scanBoth({ render: false });
  assert.equal(browser.browserState.linkResults.length, 1);
  assert.equal(browser.canExportLinkAudit, true);
});

test("audit downloads include every page and distinguish broken links from unverified embedded links without rescanning", async t => {
  const { pack, sources } = addPack();
  const target = "Compendium.world.unknown.lost";
  sources[0].system.description = "Private prose " + Array(100).fill(`@UUID[${target}]{Lost}`).join(" ");
  const reads = t.mock.method(pack, "getIndex");
  game.packs.set("world.offline", {
    collection: "world.offline", documentName: "Item",
    getIndex: async () => { throw new Error("Offline"); }
  });
  const actor = {
    _id: "actor", name: "Héro", items: [{
      _id: "sword", name: 'Blade, "silver"', system: { description: "@Compendium[world.offline.sword]{Label}" }
    }]
  };
  game.actors.set("actor", actor);
  const original = structuredClone({ sources, actor });
  const browser = new CompendiumManagement();
  const controls = attachResultControls(browser);
  await browser.scanBoth({ render: false });
  assert.match(browser.buildHtml(), /export-audit-json/);
  assert.match(browser.buildHtml(), /export-audit-csv/);
  await controls.click("last");
  assert.equal(browser.browserState.page, 2);
  const downloads = [];
  foundry.utils.saveDataToFile = (data, type, filename) => downloads.push({ data, type, filename });
  await controls.rowAction("export-audit-json");
  await controls.rowAction("export-audit-csv");
  const [json, csv] = downloads;
  assert.equal(json.type, "application/json");
  assert.match(json.filename, /-link-audit-.*\.json$/);
  const report = JSON.parse(json.data);
  assert.equal(report.broken, 100);
  assert.equal(report.unverified, 1);
  assert.equal(report.incomplete, false);
  assert.equal(report.findings.length, 101);
  const [first, second] = report.findings;
  assert.equal(first.status, "broken");
  assert.equal(first.sourceUuid, "Compendium.world.items.initial");
  assert.equal(first.fieldPath, "system.description");
  assert.equal(first.targetUuid, target);
  assert.notEqual(first.offset, second.offset);
  const last = report.findings.at(-1);
  assert.equal(last.status, "unverified");
  assert.equal(last.sourceUuid, "Actor.actor.Item.sword");
  assert.equal(last.fieldPath, "items[0].system.description");
  assert.equal(last.targetUuid, "Compendium.world.offline.sword");
  assert.match(last.reason, /could not be verified/);
  assert.match(csv.type, /^text\/csv/);
  assert.equal(csv.filename, json.filename.replace(/\.json$/, ".csv"));
  assert.equal(csv.data.match(/^"finding",/gm).length, 101);
  assert.match(csv.data, /"Actor.actor.Item.sword","items\[0\].system.description","Compendium.world.offline.sword","unverified","Blade, ""silver""","Héro"/);
  for (const { data } of downloads) assert.doesNotMatch(data, /Private prose|sourceValue|itemImg|referencePath/);
  assert.equal(reads.mock.callCount(), 1);
  assert.equal(browser.browserState.page, 2);
  assert.deepEqual({ sources, actor }, original);
});

test("clean empty reports have no findings; incomplete scans retain source warnings in both formats", async t => {
  t.mock.method(console, "warn", () => {});
  const downloads = [];
  globalThis.saveDataToFile = data => downloads.push(data);
  t.after(() => { delete globalThis.saveDataToFile; });
  const browser = new CompendiumManagement();
  const controls = attachResultControls(browser);
  const download = async () => {
    await browser.scanBoth({ render: false });
    await controls.rowAction("export-audit-json");
    await controls.rowAction("export-audit-csv");
    return [JSON.parse(downloads.shift()), downloads.shift()];
  };
  const [empty, header] = await download();
  assert.deepEqual(empty.findings, []);
  assert.deepEqual(empty.notes, []);
  assert.equal(empty.incomplete, false);
  assert.equal(header.trim(), "recordType,sourceUuid,fieldPath,targetUuid,status,sourceName,actorName,packTitle,offset,reason");
  rejectDescriptionFields(t, addPack("world.basic").pack);
  addPack("world.failed").pack.getIndex = () => { throw new Error("Offline"); };
  delete addPack("world.noIndex").pack.getIndex;
  const [partial, csv] = await download();
  assert.equal(partial.incomplete, true);
  assert.deepEqual(partial.findings, []);
  assert.equal(partial.notes.length, 3);
  assert.ok(csv.startsWith(header));
  assert.equal(csv.match(/^"note",/gm).length, 3);
  assert.doesNotMatch(csv, /"finding"/);
  for (const note of partial.notes) assert.ok(csv.includes(note));
  assert.match(csv, /basic index.*world\.basic/);
  assert.match(csv, /Could not check.*world\.failed/);
  assert.match(csv, /Could not check.*world\.noIndex/);
});

test("CSV quotes delimiters and line breaks and neutralizes spreadsheet formulas without changing JSON", async () => {
  const values = ['=SUM(1,2)', '  +1', '-2', '@name', '\ttext', '\rtext', '\ntext', '\uFEFF=1', '\u200B@name', '＝1'];
  const name = 'Two "quotes",\r\nand a second line';
  const links = values.map(value => Object.freeze({
    sourceUuid: "Item.source", pathLabel: "system.description", normalizedUuid: "Compendium.world.pack.target",
    sourceName: value, actorName: name, packTitle: "@pack", start: 0, reason: "=1"
  }));
  const summary = { scannedAt: new Date().toISOString(), notes: [" +note"] };
  let download;
  foundry.utils.saveDataToFile = data => { download = data; };
  await saveLinkAuditReport("csv", links, summary);
  for (const value of values) {
    assert.ok(download.includes(`"'${value}","Two ""quotes"",\r\nand a second line","'@pack","0","'=1"\r\n`));
  }
  assert.ok(download.endsWith(`"' +note"\r\n`));
  await saveLinkAuditReport("json", links, summary);
  assert.deepEqual(JSON.parse(download).findings.map(row => row.sourceName), values);
});

test("only GMs can export a completed, current audit, including through stale controls", async t => {
  const { pack } = addPack();
  const browser = new CompendiumManagement();
  const controls = attachResultControls(browser);
  let downloads = 0;
  foundry.utils.saveDataToFile = () => { downloads++; };
  await controls.rowAction("export-audit-csv");
  await browser.scanBoth({ render: false });
  game.user.isGM = false;
  assert.doesNotMatch(browser.buildHtml(), /export-audit/);
  await controls.rowAction("export-audit-json");
  assert.equal(await saveLinkAuditReport("csv", [], browser.browserState.linkAuditSummary), null);
  game.user.isGM = true;
  browser.packChanged(pack);
  await controls.rowAction("export-audit-csv");
  const pending = browser.scanBoth({ render: false });
  await controls.rowAction("export-audit-json");
  await pending;
  assert.equal(browser.canExportLinkAudit, true);
  browser.packChanged(pack);
  await controls.rowAction("export-audit-csv");
  t.mock.method(console, "error", () => {});
  game.items.set("bad", { toObject() { throw new Error("Unreadable world item"); } });
  await browser.scanBoth({ render: false });
  assert.match(browser.browserState.message, /failed/);
  assert.doesNotMatch(browser.buildHtml(), /export-audit/);
  await controls.rowAction("export-audit-json");
  assert.equal(downloads, 0);
});

test("imports refresh active broken-link audits", async t => {
  const { pack, sources } = addPack();
  sources[0].system.reference = "Compendium.world.items.added";
  const browser = await openManagement({ packId: pack.collection });
  t.after(() => browser.close());

  assert.equal(browser.browserState.linkResults.length, 1);
  await importPackFromPayload(pack, { entries: [{ _id: "added", name: "Added" }] }, { mode: "add", preserveFolders: false });
  await Promise.all(pendingHooks);
  assert.equal(browser.browserState.linkAuditActive, true);
  assert.deepEqual(browser.browserState.linkResults, []);
});

function rejectDescriptionFields(t, pack) {
  const original = pack.getIndex;
  return t.mock.method(pack, "getIndex", async options => {
    if (options?.fields?.includes("system")) throw new Error("Deep index unavailable");
    const entries = await original(options);
    return entries.map(({ _id, name, type }) => ({ _id, name, type }));
  });
}

test("quoted phrases and exclusions combine across metadata and descriptions without changing plain searches", async () => {
  const { pack, sources } = addPack();
  pack.folders = [{ _id: "gear", name: "Rare Gear" }];
  sources.splice(0, 1,
    { _id: "a", name: "Silver Sword", type: "weapon", folder: "gear", system: { description: "<p>Fire <b>damage</b></p>" } },
    { _id: "b", name: "Silver Sword", type: "weapon", system: { description: "Fire damage, once per day" } },
    { _id: "c", name: "Silver Long Sword", type: "weapon", system: { description: "Fire damage" } },
    { _id: "d", name: "Fire-resistant 6\" shield", type: "armor", system: { description: "Silver sword motif" } }
  );
  const browser = new MkCompendiumBrowser();
  const ids = async (query, searchScope = "all") => {
    Object.assign(browser.browserState, { query, searchScope });
    await browser.runSearch({ render: false });
    return browser.browserState.results.map(row => row.id).sort();
  };
  assert.deepEqual(await ids("silver sword"), ["a", "b", "d"]);
  assert.deepEqual(await ids("sword weapon"), ["a", "b", "c"]);
  assert.deepEqual(await ids('"sword weapon"'), []);
  assert.deepEqual(await ids('"SILVER sword" fire -"once per day" -shield'), ["a"]);
  assert.deepEqual(await ids('weapon "fire damage" -long'), ["a", "b"]);
  assert.deepEqual(await ids('"rare gear" -"cold damage"'), ["a"]);
  assert.deepEqual(await ids('-"silver sword"'), ["c"]);
  assert.deepEqual(await ids('fire-resistant 6"'), ["d"]);
  assert.deepEqual(await ids('"silver sword" -fire', "name"), ["a", "b"]);
  assert.deepEqual(await ids('"silver sword" -fire', "description"), ["d"]);
  assert.deepEqual(await ids('"fire damage" -day', "description"), ["a", "c"]);
  assert.deepEqual(await ids("world.items", "description"), []);
  assert.deepEqual(await ids("weapon", "name"), []);
});

test("scope changes search the draft text and name-only and empty queries use only basic indexes", async t => {
  const { pack } = addPack();
  const reads = t.mock.method(pack, "getIndex");
  const browser = new MkCompendiumBrowser();
  let change;
  const scope = { name: "searchScope", value: "name", addEventListener(event, callback) { change = callback; } };
  const query = { value: '"Init" -original', addEventListener() {} };
  browser.activateBrowserListeners({
    querySelector: selector => ({ '[name="query"]': query, '[name="searchScope"]': scope })[selector],
    querySelectorAll: () => [scope],
    addEventListener() {}
  });
  await change();
  assert.equal(browser.browserState.results.length, 1);
  assert.match(browser.buildFiltersHtml(), /value="&quot;Init&quot; -original"/);
  assert.equal(reads.mock.calls[0].arguments[0].fields.includes("system"), false);
  assert.equal(browser.indexCache.has("world.items:deep"), false);
  scope.value = "description";
  for (const empty of ["", "  ", '""', '-"" - "  "']) {
    query.value = empty;
    await change();
    assert.equal(browser.browserState.results.length, 1);
  }
  assert.equal(reads.mock.callCount(), 1);
  query.value = '"" original -""';
  await change();
  assert.equal(browser.browserState.results.length, 1);
  assert.equal(reads.mock.calls[1].arguments[0].fields.includes("system"), true);
  scope.value = "name";
  await change();
  assert.equal(browser.browserState.results.length, 0);
  assert.equal(reads.mock.callCount(), 2);
});

test("unavailable descriptions do not match by name or incorrectly satisfy exclusions", async t => {
  t.mock.method(console, "warn", () => {});
  const { pack } = addPack("world.degraded");
  const reads = rejectDescriptionFields(t, pack);
  const healthy = addPack("world.healthy").pack;
  const browser = new MkCompendiumBrowser();
  const search = async (query, searchScope) => {
    Object.assign(browser.browserState, { query, searchScope });
    await browser.runSearch({ render: false });
    return browser.browserState.results.map(row => row.packId).sort();
  };
  assert.deepEqual(await search("Initial", "description"), []);
  assert.match(browser.browserState.message, /1 pack.*skipped.*description indexes/);
  assert.deepEqual(await search("-absent", "description"), [healthy.collection]);
  assert.deepEqual(await search("Initial -absent", "all"), [healthy.collection]);
  assert.deepEqual(await search('"Initial"', "all"), [pack.collection, healthy.collection]);
  assert.match(browser.browserState.message, /description matches may be incomplete/);
  assert.equal(reads.mock.callCount(), 2);
  assert.deepEqual(await search("Initial -original", "name"), [pack.collection, healthy.collection]);
  assert.doesNotMatch(browser.browserState.message, /incomplete|skipped/);
  assert.equal(reads.mock.callCount(), 3);
});

test("cached fallback warnings follow the selected packs and only appear for text searches", async t => {
  const warnings = t.mock.method(console, "warn", () => {});
  const first = addPack("world.first").pack;
  const second = addPack("world.second").pack;
  const healthy = addPack("world.healthy").pack;
  const reads = [first, second].map(pack => rejectDescriptionFields(t, pack));
  const browser = new MkCompendiumBrowser();
  const search = async (query, packId = "") => {
    Object.assign(browser.browserState, { query, packId });
    await browser.runSearch({ render: false });
    return browser.browserState.message;
  };
  assert.match(await search("Initial"), /3 result.*2 pack\(s\) used a basic index/);
  assert.match(await search("missing"), /No matching.*2 pack\(s\) used a basic index/);
  assert.match(await search("Initial", first.collection), /1 pack\(s\) used a basic index/);
  assert.match(browser.buildHtml(), /description matches may be incomplete/);
  assert.doesNotMatch(await search("Original", healthy.collection), /incomplete/);
  assert.deepEqual(reads.map(read => read.mock.callCount()), [2, 2]);
  assert.doesNotMatch(await search(""), /incomplete/);
  assert.match(await search("Original"), /1 result.*2 pack\(s\) used a basic index/);
  assert.equal(warnings.mock.callCount(), 2);
});

test("a successful deep retry replaces both the stale rows and the cached warning", async t => {
  t.mock.method(console, "warn", () => {});
  const { pack } = addPack();
  const reads = rejectDescriptionFields(t, pack);
  const browser = new MkCompendiumBrowser();
  browser.browserState.query = "Original description";
  await browser.runSearch({ render: false });
  assert.match(browser.browserState.message, /incomplete/);
  reads.mock.restore();
  await browser.runSearch({ render: false, force: true });
  assert.equal(browser.browserState.results.length, 1);
  assert.doesNotMatch(browser.browserState.message, /incomplete/);
  const retry = t.mock.method(pack, "getIndex");
  await browser.runSearch({ render: false });
  assert.doesNotMatch(browser.browserState.message, /incomplete/);
  assert.equal(retry.mock.callCount(), 0);
});

test("a late deep fallback cannot add a warning to a newer in-flight search", async t => {
  t.mock.method(console, "warn", () => {});
  const { pack, sources } = addPack();
  const browser = new MkCompendiumBrowser();
  let rejectOld;
  let finishNew;
  let requests = 0;
  pack.getIndex = options => {
    if (!options) return [{ _id: "initial", name: "Basic only" }];
    requests++;
    if (requests === 1) return new Promise((_, reject) => { rejectOld = reject; });
    if (requests === 2) return new Promise(resolve => { finishNew = resolve; });
    return sources;
  };
  browser.browserState.query = "first";
  const old = browser.runSearch({ render: false });
  browser.browserState.query = "Original";
  const current = browser.runSearch({ render: false });
  rejectOld(new Error("Late rejection"));
  await old;
  finishNew(sources);
  await current;
  assert.doesNotMatch(browser.browserState.message, /incomplete/);
  await browser.runSearch({ render: false });
  assert.equal(browser.browserState.results[0].name, "Initial");
  assert.equal(requests, 2);
});

test("a late basic response cannot replace a full index cached by a newer search", async t => {
  t.mock.method(console, "warn", () => {});
  const { pack, sources } = addPack();
  const browser = new MkCompendiumBrowser();
  let finishFallback;
  const fallbackStarted = new Promise(resolve => {
    pack.getIndex = async options => {
      if (options) throw new Error("Deep index unavailable");
      return new Promise(finish => { finishFallback = finish; resolve(); });
    };
  });
  browser.browserState.query = "Initial";
  const old = browser.runSearch({ render: false });
  await fallbackStarted;
  pack.getIndex = async () => sources;
  browser.browserState.query = "Original";
  await browser.runSearch({ render: false });
  finishFallback([{ _id: "initial", name: "Basic only" }]);
  await old;
  const reads = t.mock.method(pack, "getIndex");
  await browser.runSearch({ render: false });
  assert.equal(reads.mock.callCount(), 0);
  assert.equal(browser.browserState.results[0].name, "Initial");
  assert.doesNotMatch(browser.browserState.message, /incomplete/);
});

test("a failed basic fallback counts as a failed pack, not a partially searched one", async t => {
  t.mock.method(console, "warn", () => {});
  const { pack } = addPack();
  pack.getIndex = async () => { throw new Error("Offline"); };
  const browser = new MkCompendiumBrowser();
  browser.browserState.query = "Initial";
  await browser.runSearch({ render: false });
  assert.match(browser.browserState.message, /1 pack\(s\) could not be searched/);
  assert.doesNotMatch(browser.browserState.message, /incomplete/);
  assert.equal(browser.indexCache.size, 0);
});

function mockRefreshDelay(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  return async () => {
    t.mock.timers.tick(1000);
    await new Promise(resolve => setImmediate(resolve));
  };
}

test("native pack bursts invalidate both indexes and refresh only changed packs once", async t => {
  const flush = mockRefreshDelay(t);
  const { pack, sources } = addPack();
  const other = addPack("world.other");
  const browser = openBrowser(pack);
  browser.browserState.packId = "";
  await browser.runSearch({ render: false });
  browser.browserState.query = "description";
  await browser.runSearch({ render: false });
  const reads = t.mock.method(pack, "getIndex");
  const otherReads = t.mock.method(other.pack, "getIndex");
  const renders = browser.renders;
  const added = { _id: "added", name: "Added", system: { description: "New description" } };
  sources.push(added);
  Hooks.callAll("updateCompendium", pack, [added], {}, "another-user");
  added.name = "Renamed";
  Hooks.callAll("updateCompendium", pack, [added], {}, "another-user");
  Hooks.callAll("updateCompendium", pack, sources.splice(0, 1), {}, "another-user");
  assert.equal(browser.indexCache.has("world.items:basic"), false);
  assert.equal(browser.indexCache.has("world.items:deep"), false);
  assert.equal(reads.mock.callCount(), 0);
  await flush();
  assert.equal(reads.mock.callCount(), 1);
  assert.equal(otherReads.mock.callCount(), 0);
  assert.equal(browser.renders, renders + 1);
  assert.deepEqual(browser.browserState.results.map(row => row.name), ["Initial", "Renamed"]);
  assert.deepEqual((await browser.getIndexForPack(pack)).map(row => row.id), ["added"]);
});

test("native folder hooks handle pack IDs, operation options and collections, but ignore world folders", async t => {
  const flush = mockRefreshDelay(t);
  const { pack, sources } = addPack();
  const browser = openBrowser(pack);
  await browser.runSearch({ render: false });
  const renders = browser.renders;
  Hooks.callAll("updateFolder", { id: "world" }, { name: "Ignored" }, {});
  await flush();
  assert.equal(browser.renders, renders);
  pack.folders.push({ id: "folder", name: "Weapons" });
  sources[0].folder = "folder";
  Hooks.callAll("createFolder", { pack: pack.collection }, {});
  await flush();
  assert.equal(browser.browserState.results[0].folderPath, "Weapons");
  browser.browserState.folderId = "folder";
  pack.folders[0].name = "Armory";
  Hooks.callAll("updateFolder", {}, { name: "Armory" }, { pack: pack.collection });
  await flush();
  assert.equal(browser.browserState.results[0].folderPath, "Armory");
  pack.folders.length = 0;
  sources[0].folder = null;
  Hooks.callAll("deleteFolder", { compendium: pack }, {});
  await flush();
  assert.equal(browser.browserState.folderId, "");
  assert.equal(browser.browserState.results[0].folderPath, "");
});

test("a stale native response cannot populate rows or the cache even before debounce expires", async t => {
  const flush = mockRefreshDelay(t);
  const { pack, sources } = addPack();
  const browser = openBrowser(pack);
  const original = pack.getIndex;
  let resolveOld;
  pack.getIndex = () => new Promise(resolve => { resolveOld = resolve; });
  const searching = browser.runSearch({ render: false });
  pack.getIndex = original;
  Hooks.callAll("updateCompendium", pack);
  resolveOld([{ _id: "old", name: "Stale" }]);
  await searching;
  assert.deepEqual(browser.browserState.results, []);
  assert.equal(browser.indexCache.size, 0);
  await flush();
  assert.equal(browser.browserState.results[0].name, sources[0].name);
  assert.equal(browser.browserState.loading, false);
});

test("hidden and unrelated pack edits do not trigger reads or replace player results", async t => {
  const flush = mockRefreshDelay(t);
  game.user.isGM = false;
  const { pack } = addPack();
  const other = addPack("world.other").pack;
  const hidden = addPack("world.hidden").pack;
  pack.visible = other.visible = true;
  hidden.visible = false;
  const browser = openBrowser(pack);
  await browser.runSearch({ render: false });
  await browser.getIndexForPack(other);
  const renders = browser.renders;
  const hiddenReads = t.mock.method(hidden, "getIndex");
  Hooks.callAll("updateCompendium", hidden);
  Hooks.callAll("updateCompendium", other);
  await flush();
  assert.equal(browser.indexCache.has("world.other:basic"), false);
  assert.equal(hiddenReads.mock.callCount(), 0);
  assert.equal(browser.renders, renders);
  const reads = t.mock.method(pack, "getIndex");
  pack.visible = false;
  Hooks.callAll("updateCompendium", pack);
  await flush();
  assert.equal(reads.mock.callCount(), 0);
  assert.deepEqual(browser.browserState.results, []);
  assert.doesNotMatch(browser.buildHtml(), /world\.items|world\.hidden/);
});

test("losing visibility during a native index read discards the response", async t => {
  const flush = mockRefreshDelay(t);
  const { pack } = addPack();
  game.user.isGM = false;
  pack.visible = true;
  const browser = openBrowser(pack);
  await browser.runSearch({ render: false });
  let finish;
  pack.getIndex = () => new Promise(resolve => { finish = resolve; });
  Hooks.callAll("updateCompendium", pack);
  await flush();
  pack.visible = false;
  finish([{ _id: "hidden", name: "Hidden entry" }]);
  await flush();
  assert.deepEqual(browser.browserState.results, []);
  assert.equal(browser.indexCache.size, 0);
  assert.doesNotMatch(browser.buildHtml(), /Hidden entry/);
});

test("a new manual search supersedes the queued native refresh", async t => {
  const flush = mockRefreshDelay(t);
  const { pack } = addPack();
  const other = addPack("world.other");
  const browser = openBrowser(pack);
  await browser.runSearch({ render: false });
  const reads = t.mock.method(pack, "getIndex");
  Hooks.callAll("updateCompendium", pack);
  browser.browserState.packId = other.pack.collection;
  await browser.runSearch({ render: false });
  const renders = browser.renders;
  await flush();
  assert.equal(browser.renders, renders);
  assert.equal(reads.mock.callCount(), 0);
  assert.equal(browser.browserState.results[0].packId, other.pack.collection);
});

test("closing before a native refresh defers reads until reopen and retains a valid page", async t => {
  const flush = mockRefreshDelay(t);
  const { pack, sources } = addPack();
  sources.push(...Array.from({ length: 100 }, (_, i) => ({ _id: String(i), name: "Entry " + i })));
  const browser = openBrowser(pack);
  await browser.runSearch({ render: false });
  browser.browserState.page = 2;
  const reads = t.mock.method(pack, "getIndex");
  const renders = browser.renders;
  Hooks.callAll("updateCompendium", pack);
  browser.rendered = false;
  sources[0].name = "Updated";
  Hooks.callAll("updateCompendium", pack);
  await flush();
  assert.equal(browser.renders, renders);
  assert.equal(reads.mock.callCount(), 0);
  assert.equal(browser.indexCache.size, 0);
  openCompendiumBrowser();
  await flush();
  assert.equal(reads.mock.callCount(), 1);
  assert.equal(browser.browserState.page, 2);
  assert.match(browser.buildResultsHtml(), /Updated/);
  sources.pop();
  Hooks.callAll("updateCompendium", pack);
  await flush();
  assert.equal(browser.browserState.page, 1);
});

test("a completed import consumes its queued native events without a second refresh", async t => {
  const flush = mockRefreshDelay(t);
  const { pack } = addPack();
  const browser = openBrowser(pack);
  await browser.runSearch({ render: false });
  const reads = t.mock.method(pack, "getIndex");
  Hooks.callAll("updateCompendium", pack);
  Hooks.callAll("mk-compendiums.importPack", pack);
  await Promise.all(pendingHooks);
  assert.equal(reads.mock.callCount(), 1);
  await flush();
  assert.equal(reads.mock.callCount(), 1);
});

test("native changes to a target outside the selected source pack refresh an active audit", async t => {
  const flush = mockRefreshDelay(t);
  const { pack, sources } = addPack();
  const target = addPack("world.target");
  sources[0].system.reference = "Compendium.world.target.added";
  const browser = await openManagement({ packId: pack.collection });
  t.after(() => browser.close());

  assert.equal(browser.browserState.linkResults.length, 1);
  target.sources.push({ _id: "added", name: "Added" });
  Hooks.callAll("updateCompendium", target.pack);
  await flush();
  assert.equal(browser.browserState.linkAuditActive, true);
  assert.deepEqual(browser.browserState.linkResults, []);
});

function attachResultControls(browser) {
  const events = {};
  const range = {};
  const input = { matches: () => true, reportValidity: () => true };
  const buttons = ["first", "previous", "next", "last"].map(page => ({
    dataset: { action: "result-page", page }, matches: () => false
  }));
  const nav = {
    querySelector: selector => selector === "span" ? range : input,
    querySelectorAll: () => buttons
  };
  const list = { scrollTop: 500, classList: { toggle(_name, enabled) { list.icons = enabled; } } };
  const view = { name: "resultsView", addEventListener(event, fn) { events[event] = fn; } };
  const root = {
    querySelector: selector => ({ ".mkcm-results-list": list, ".mkcm-pagination": nav })[selector],
    querySelectorAll: () => [view],
    addEventListener(event, fn) { events[event] = fn; }
  };
  browser.activateBrowserListeners(root);
  return {
    list, range, buttons,
    rowAction(action, packId, folderId) {
      const row = { dataset: { packId, folderId } };
      const button = { dataset: { action }, closest: selector => selector === ".mkcm-result-row" ? null : row };
      return events.click({ target: { closest: () => button }, preventDefault() {}, stopPropagation() {} });
    },
    click: page => events.click({
      target: { closest: () => buttons.find(button => button.dataset.page === page) },
      preventDefault() {}, stopPropagation() {}
    }),
    jump: valueAsNumber => events.keydown({ key: "Enter", target: { ...input, valueAsNumber }, preventDefault() {} }),
    changeView(value) { view.value = value; return events.change(); },
    open: dataset => events.dblclick({ target: { closest: selector => selector === ".mkcm-result-row" ? { dataset } : null }, preventDefault() {}, stopPropagation() {} }),
    drag(dataset) {
      let payload;
      events.dragstart({ target: { closest: () => ({ dataset }) }, dataTransfer: {
        setData(type, data) { assert.equal(type, "text/plain"); payload = JSON.parse(data); }
      } });
      return payload;
    }
  };
}

function reportControls(keys) {
  const button = category => ({
    dataset: { category }, setAttribute(key, value) { this[key] = value; },
    addEventListener(event, callback) { this[event] = callback; }
  });
  const categories = keys.map(button);
  const list = {}, status = {}, next = button(), previous = button();
  const root = {
    querySelectorAll: () => categories,
    querySelector: selector => ({ ul: list, "[role=status]": status, "[data-next]": next, "[data-previous]": previous })[selector]
  };
  return { categories, list, status, next, previous, root };
}

test("search ignores legacy user preferences and rechecks access before displaying or opening entries", async () => {
  const { pack } = addPack();
  game.user = { isGM: false, getFlag: () => assert.fail("Read a retired user flag") };
  game.settings = { get: () => assert.fail("Read a retired browser setting") };
  pack.visible = true;
  const browser = new MkCompendiumBrowser({ packId: pack.collection });
  await browser.runSearch({ render: false });
  assert.match(browser.buildHtml(), /Initial/);
  assert.doesNotMatch(browser.buildHtml(), /favorite|saved-search|fa-star|data-action="manage"/i);
  pack.getDocument = async () => ({ sheet: { render: () => assert.fail("Opened a hidden entry") } });
  const opening = browser.openResultDocument(pack.collection, "initial");
  pack.visible = false;
  await opening;
  assert.doesNotMatch(browser.buildHtml(), /Initial|world\.items/);
  pack.visible = true;
  pack.getIndex = async () => { pack.visible = false; return [{ _id: "id", name: "Secret" }]; };
  await browser.runSearch({ render: false, force: true });
  assert.deepEqual(browser.browserState.results, []);
});

test("one failed check does not discard the other report or advertise a clean scan", async t => {
  t.mock.method(console, "error", () => {});
  addPack("world.base");
  const { pack } = addPack("world.copy");
  const app = new CompendiumManagement();
  game.items.set("bad", { toObject() { throw new Error("Unreadable item"); } });
  await app.scanBoth({ render: false });
  assert.equal(app.browserState.duplicates.exact.length, 1);
  assert.equal(app.canExportLinkAudit, false);
  assert.match(app.browserState.message, /failed/);
  game.items.clear();
  pack.getDocuments = async () => { throw new Error("Unreadable pack"); };
  await app.scanBoth({ render: false });
  assert.equal(app.canExportLinkAudit, true);
  assert.equal(app.browserState.duplicates, null);
  assert.match(app.buildHtml(), /No partial duplicate report/);
  game.packs.delete(pack.collection);
  await app.scanBoth({ render: false });
  assert.match(app.buildHtml(), /Exact groups: 0.*Possible groups: 0/);
  assert.equal(app.canExportLinkAudit, true);
});

test("cancel during duplicate detection discards both reports, and closing cancels pending reads", async () => {
  addPack("world.first");
  const { pack } = addPack("world.second");
  const app = new CompendiumManagement();
  const controller = new AbortController();
  await app.scanBoth({
    render: false, signal: controller.signal,
    onProgress({ phase }) { if (phase === "Grouping duplicates") controller.abort(); }
  });
  assert.match(app.browserState.duplicateMessage, /cancelled/);
  assert.equal(app.browserState.duplicates, null);
  assert.equal(app.canExportLinkAudit, false);
  const started = Promise.withResolvers();
  const read = Promise.withResolvers();
  pack.getDocuments = () => { started.resolve(); return read.promise; };
  const pending = app.scanBoth();
  await started.promise;
  await app.close();
  read.resolve([]);
  await pending;
  assert.equal(app.rendered, false);
  assert.equal(app.browserState.duplicates, null);
  assert.equal(app.canExportLinkAudit, false);
});

test("a stale management window cannot scan or open a source after GM access is lost", async () => {
  const { pack } = addPack("world.base");
  const app = new CompendiumManagement();
  game.items.set("item", { _id: "item", name: "Sword", system: { ref: "Compendium.world.base.missing" } });
  await app.scanBoth({ render: false });
  assert.equal(app.browserState.linkResults.length, 1);
  game.user.isGM = false;
  app.openBrokenLinkSource = () => assert.fail("Opened a GM-only source");
  pack.getIndex = () => assert.fail("Re-read a GM-only index");
  await app.openRow({ linkIndex: "0" });
  await app.handleAction("scan-both");
  await app.scanBoth({ render: false });
  assert.equal(app.buildHtml(), "");
});

test("management can review a single pack, select a keeper, preview, and cancel without writing", async () => {
  const { pack, sources } = addPack();
  sources.push({ ...sources[0], _id: "copy" });
  pack.getDocument = async id => structuredClone(sources.find(row => row._id === id));
  const app = new CompendiumManagement();
  await app.scanBoth();
  const panel = { querySelector() { return null; } };
  const root = { querySelector: selector => selector === '[data-panel="duplicates"]' ? panel : null };
  const click = (action, dataset = {}) => app.handleAction(action, { dataset }, root);
  assert.match(app.buildHtml(), /Exact groups: 1/);
  await click("dup-review", { categoryKey: "exact", group: "0", copy: "1" });
  assert.equal(app.report.review.preferred, 1);
  assert.match(panel.innerHTML, /Identical content/);
  await click("dup-select", { copy: "0" });
  await click("dup-keep", { copy: "0" });
  assert.equal(app.report.review.selected.size, 0);
  await click("dup-all");
  await click("dup-preview", { mode: "delete" });
  assert.match(panel.innerHTML, /Permanently delete/);
  assert.equal(app.report.review.plan.blockers.length, 0);
  let downloads = 0, confirmations = 0;
  foundry.utils.saveDataToFile = () => { downloads++; };
  foundry.applications.api.DialogV2 = { confirm(options) {
    confirmations++;
    assert.equal(options.no.default, true);
    assert.match(options.content, /recovery/);
    return false;
  } };
  game.user.isGM = false;
  await click("dup-apply");
  assert.equal(downloads, 0);
  game.user.isGM = true;
  await click("dup-apply");
  assert.equal(downloads, 1);
  assert.equal(confirmations, 1);
  assert.equal(sources.length, 2);
  assert.equal(app.report.review, null);
});

test("archived copies stay accessible through their folder but out of ordinary search and duplicate review", async () => {
  const { pack, sources } = addPack();
  pack.folders.push({ _id: "archive", name: "Archived", flags: { "mk-compendiums": { duplicateArchive: true } } });
  sources.push({ ...sources[0], _id: "other", folder: "archive" });
  const browser = new MkCompendiumBrowser({ packId: pack.collection });
  await browser.runSearch({ render: false });
  assert.deepEqual(browser.browserState.results.map(row => row.id), ["initial"]);
  browser.browserState.folderId = "archive";
  await browser.runSearch({ render: false });
  assert.deepEqual(browser.browserState.results.map(row => row.id), ["other"]);
  const app = new CompendiumManagement();
  await app.scanBoth({ render: false });
  assert.deepEqual(app.browserState.duplicates.exact, []);
});

test("Manage runs both scans, respects scope, escapes locations and pages large groups", async t => {
  const first = addPack("world.base");
  first.pack.folders = [{ _id: "f", name: "<Gear>" }];
  first.sources[0].folder = "f";
  const other = addPack("world.copy");
  other.pack.title = "<Other>";
  other.sources.push(...Array.from({ length: 49 }, (_, i) => ({ ...other.sources[0], _id: String(i) })));
  other.sources.push({ ...other.sources[0], _id: "variant", system: { damage: 5 } });
  const excluded = addPack("system.other").pack;
  excluded.metadata.packageName = "system";
  excluded.getDocuments = () => assert.fail("Excluded pack read");
  const browser = new MkCompendiumBrowser({ packId: first.pack.collection });
  Object.assign(browser.browserState, { packageName: "world", query: "unrelated" });
  const original = structuredClone(browser.browserState);
  assert.equal(browser.buildHtml().match(/data-action="manage"/g).length, 1);
  assert.doesNotMatch(browser.buildHtml(), /check-links|find-duplicates|toggle-favorite|fa-star|saved-search/);
  const controls = attachResultControls(browser);
  const { categories, list, status, next, root } = reportControls(["exact", "possible"]);
  game.items.set("sword", { _id: "sword", name: "Sword", system: { ref: "Compendium.world.base.missing" } });
  const app = await controls.rowAction("manage");
  t.after(() => app.close());
  assert.ok(app instanceof CompendiumManagement);
  assert.equal(app.rendered, true);
  assert.match(app.buildHtml(), /Exact groups: 1.*Possible groups: 1/);
  assert.match(app.buildHtml(), /data-action="scan-both"/);
  assert.equal(app.browserState.linkResults.length, 1);
  assert.equal(app.browserState.duplicates.exact.length, 1);
  const tabs = ["links", "duplicates"].map(action => ({
    dataset: { action }, setAttribute(_name, value) { this.pressed = value; }
  }));
  const panels = tabs.map(tab => ({ dataset: { panel: tab.dataset.action } }));
  const element = {
    querySelector: selector => selector === ".mkcm-comparison" ? root : null,
    querySelectorAll: selector => selector === "[data-panel]" ? panels : tabs,
    addEventListener() {}
  };
  app.activateBrowserListeners(element);
  app.handleAction("duplicates", tabs[1], element);
  assert.deepEqual(panels.map(panel => panel.hidden), [true, false]);
  assert.equal(tabs[1].pressed, "true");
  const firstPage = list.innerHTML;
  assert.equal(list.innerHTML.match(/<li>/g).length, 50);
  next.click();
  assert.equal(status.textContent, "Exact: 51–51 of 51");
  assert.match(list.innerHTML, /Group 1/);
  assert.match(firstPage + list.innerHTML, /world\.base.*&lt;Gear&gt;/);
  assert.match(firstPage + list.innerHTML, /&lt;Other&gt; \(world\.copy\).*Pack root/);
  categories[1].click();
  assert.equal(status.textContent, "Possible: 1–50 of 52");
  app.handleAction("links", tabs[0], element);
  assert.deepEqual(panels.map(panel => panel.hidden), [false, true]);
  assert.equal(app.browserState.linkResults.length, 1);
  game.items.clear();
  await app.handleAction("scan-both");
  assert.deepEqual(app.browserState.linkResults, []);
  assert.equal(app.browserState.duplicates.possible.length, 1);
  assert.deepEqual(browser.browserState, original);
  game.user.isGM = false;
  assert.equal(await controls.rowAction("manage"), undefined);
  assert.equal(await openManagement({}), null);
  assert.equal(app.buildHtml(), "");
});

test("the GM compare action filters candidates, escapes names and pages reports without changing the search", async () => {
  const { pack } = addPack("world.base");
  const other = addPack("world.copy");
  other.pack.title = "<Other>";
  other.sources[0].name = "<Knife>";
  other.sources.push(...Array.from({ length: 51 }, (_, i) => ({ _id: "item" + i, name: "Entry " + i })));
  addPack("world.actors").pack.documentName = "Actor";
  const browser = new MkCompendiumBrowser({ packId: other.pack.collection });
  await browser.runSearch({ render: false });
  const original = structuredClone(browser.browserState);
  assert.match(browser.buildHtml(), /data-action="compare-pack"/);
  const controls = attachResultControls(browser);
  const { categories, list, status, next, previous, root } = reportControls(["changed", "added", "removed", "uncertain"]);
  foundry.applications.api.DialogV2 = { wait: async dialog => {
    if (dialog.window.title === "Compare Compendium Packs") {
      assert.match(dialog.content, /Base:.*world\.base/);
      assert.match(dialog.content, /value="world.copy".*&lt;Other&gt;/);
      assert.doesNotMatch(dialog.content, /value="world.base"|world\.actors/);
      return dialog.buttons[0].callback({}, { form: { elements: { otherPack: { value: "world.copy" } } } });
    }
    assert.match(dialog.content, /Changed \(1\).*Added \(51\)/s);
    dialog.render({}, { element: { querySelector: () => root } });
    assert.match(list.innerHTML, /Initial → &lt;Knife&gt;/);
    assert.match(list.innerHTML, /Changed: name/);
    categories[1].click();
    assert.equal(list.innerHTML.match(/<li>/g).length, 50);
    assert.equal(previous.disabled, true);
    next.click();
    assert.equal(next.disabled, true);
    assert.match(list.innerHTML, /Entry 50/);
    assert.equal(status.textContent, "Added: 51–51 of 51");
    categories[0].click();
    assert.equal(status.textContent, "Changed: 1–1 of 1");
  } };
  const report = await controls.rowAction("compare-pack", pack.collection);
  assert.equal(report.basePack, "world.base");
  assert.deepEqual(browser.browserState, original);
  game.user.isGM = false;
  foundry.applications.api.DialogV2.wait = () => assert.fail("Player opened comparison");
  await controls.rowAction("compare-pack", pack.collection);
});

test("internal folder controls use the clicked subtree, not the selected folder, and never offer Replace", async () => {
  const { pack, sources } = addPack();
  pack.visible = true;
  pack.folders = [
    { _id: "root", name: "Root" }, { _id: "child", folder: "root", name: "Child" },
    { _id: "leaf", folder: { id: "child" }, name: "Leaf" }
  ];
  sources[0].folder = "root";
  sources.push({ _id: "childDoc", folder: "child" }, { _id: "leafDoc", folder: "leaf" });
  const browser = new MkCompendiumBrowser({ packId: pack.collection, folderId: "root" });
  assert.equal(browser.buildHtml().match(/data-action="export-folder"/g).length, 3);
  assert.equal(browser.buildHtml().match(/data-action="import-folder"/g).length, 3);
  const controls = attachResultControls(browser);
  const downloads = [];
  globalThis.saveDataToFile = data => downloads.push(JSON.parse(data));
  const prompts = [];
  foundry.applications.api.DialogV2 = {
    confirm: async dialog => { prompts.push(dialog.content); return true; },
    wait: async dialog => {
      assert.match(dialog.content, /Target folder:.*Child/);
      assert.doesNotMatch(dialog.content, /value="replace"/);
      return { file: { text: async () => '[{"_id":"imported"}]' }, mode: "add", preserveFolders: true };
    }
  };
  await controls.rowAction("export-folder", pack.collection, "child");
  assert.deepEqual(downloads[0].entries.map(row => row._id), ["childDoc", "leafDoc"]);
  assert.deepEqual(downloads[0].folders.map(row => row.folder), [null, "child"]);
  const result = await controls.rowAction("import-folder", pack.collection, "child");
  assert.equal(result.targetFolder, "child");
  assert.equal(sources.at(-1).folder, "child");
  assert.match(prompts[1], /Root \/ Child/);
  assert.equal(await importPackFromPayload(pack, [{ _id: "no" }], { mode: "replace", targetFolderId: "child" }), null);
  assert.equal(sources.length, 4);
  game.user.isGM = false;
  assert.doesNotMatch(browser.buildHtml(), /export-folder|import-folder/);
  await controls.rowAction("export-folder", pack.collection, "child");
  await controls.rowAction("import-folder", pack.collection, "child");
  assert.equal(prompts.length, 2);
  assert.equal(downloads.length, 1);
});

for (const generation of [13, 14]) {
  test(`v${generation} directory actions resolve the clicked header and only transfer its nested packs`, async () => {
    const root = { id: "group", name: "Group", type: "Compendium" };
    const child = { id: "child", name: "Child", folder: root, type: "Compendium" };
    game.folders.set(root.id, root);
    game.folders.set(child.id, child);
    game.folders.set("items", { id: "items", type: "Item" });
    const { pack, sources } = addPack();
    pack.folder = generation === 13 ? "child" : child;
    const other = addPack("world.other");
    other.pack.folder = "elsewhere";
    const row = { dataset: { folderId: "group" } };
    const header = { closest: () => row };
    const options = [];
    ui.compendium = {};
    Hooks.callAll("getFolderContextOptions", { collection: pack }, options);
    assert.equal(options.length, 0);
    const hook = generation === 13 ? "getCompendiumDirectoryFolderContext" : "getFolderContextOptions";
    const register = () => Hooks.callAll(hook, ui.compendium, options);
    register();
    register();
    assert.equal(options.length, 2);
    const [exportAction, importAction] = options;
    const invoke = action => generation === 13 ? action.callback([header]) : action.onClick({}, header);
    assert.equal(exportAction.condition([header]), true);
    assert.equal(exportAction.visible({ dataset: { folderId: "items" } }), false);
    const downloads = [];
    globalThis.saveDataToFile = data => downloads.push(JSON.parse(data));
    foundry.applications.api.DialogV2 = {
      confirm: async () => true,
      wait: async dialog => {
        assert.match(dialog.content, /Target compendium folder:.*Group/);
        const payload = downloads[0];
        payload.packs[0].entries[0].name = "Restored";
        return { file: { text: async () => JSON.stringify(payload) }, mode: "upsert", preserveFolders: true };
      }
    };
    await invoke(exportAction);
    assert.deepEqual(downloads[0].packs.map(block => block.pack.id), [pack.collection]);
    const result = await invoke(importAction);
    assert.equal(result.folder, "group");
    assert.equal(result.results[0].updated, 1);
    assert.equal(sources[0].name, "Restored");
    assert.equal(other.sources[0].name, "Initial");
    game.user.isGM = false;
    assert.equal(exportAction.visible(header), false);
    assert.equal(await invoke(importAction), null);
    options.length = 0;
    register();
    assert.deepEqual(options, []);
  });
}

test("large searches page sorted rows, retain the current page on view changes and reset on filtering", async () => {
  const { pack } = addPack();
  let requests = 0;
  pack.getIndex = async () => {
    requests++;
    return Array.from({ length: 10003 }, (_, i) => ({
      _id: "id" + i, name: "Entry " + String(i).padStart(5, "0"), type: i < 100 ? "spell" : "weapon"
    })).reverse();
  };
  const browser = new MkCompendiumBrowser();
  await browser.runSearch({ render: false });
  const first = browser.buildHtml();
  assert.match(first, /10003 result/);
  assert.match(first, /1–100 of 10003/);
  assert.equal(first.match(/loading="lazy"/g).length, 100);
  assert.match(first, /data-entry-id="id0"/);
  assert.doesNotMatch(first, /data-entry-id="id100"/);

  const controls = attachResultControls(browser);
  await controls.click("next");
  assert.equal(controls.range.textContent, "101–200 of 10003");
  assert.equal(controls.list.scrollTop, 0);
  await controls.changeView("icons");
  assert.ok(controls.list.icons);
  assert.match(browser.buildHtml(), /mkcm-results-icons/);
  assert.equal(browser.browserState.page, 2);
  await controls.click("last");
  assert.equal(controls.range.textContent, "10001–10003 of 10003");
  assert.deepEqual(controls.buttons.map(b => b.disabled), [false, false, true, true]);
  const ids = [...controls.list.innerHTML.matchAll(/data-entry-id="([^"]+)"/g)].map(match => match[1]);
  assert.deepEqual(ids, ["id10000", "id10001", "id10002"]);
  const row = { entryId: ids[2], packId: pack.collection };
  let opened;
  pack.getDocument = async id => ({ sheet: { render() { opened = id; } } });
  await controls.open(row);
  assert.equal(opened, "id10002");
  assert.deepEqual(controls.drag(row), { type: "Item", uuid: "Compendium.world.items.id10002" });

  await controls.click("previous");
  assert.equal(browser.browserState.page, 100);
  await controls.click("first");
  assert.deepEqual(controls.buttons.map(b => b.disabled), [true, true, false, false]);
  for (const page of [0, 1.5, 102, NaN]) controls.jump(page);
  assert.equal(browser.browserState.page, 1);
  controls.jump(56);
  await controls.changeView("list");
  assert.equal(controls.list.icons, false);
  assert.equal(controls.range.textContent, "5501–5600 of 10003");
  assert.equal(requests, 1);
  browser.browserState.entryType = "spell";
  await browser.runSearch({ render: false });
  assert.equal(browser.browserState.page, 1);
  assert.equal(browser.browserState.results.length, 100);
  assert.doesNotMatch(browser.buildHtml(), /mkcm-pagination/);
  browser.browserState.entryType = "missing";
  await browser.runSearch({ render: false });
  assert.match(browser.buildResultsHtml(), /No matching/);
  assert.doesNotMatch(browser.buildHtml(), /mkcm-pagination/);
});

test("paged audits retain absolute source indexes and restart on a new check", async () => {
  const browser = new CompendiumManagement();
  const linkResults = Array.from({ length: 101 }, (_, i) => ({
    sourceScope: "world", documentId: "item" + i, sourceName: "Item " + i
  }));
  Object.assign(browser.browserState, { searched: true, linkAuditActive: true, linkResults, resultsView: "icons" });
  const controls = attachResultControls(browser);
  await controls.click("next");
  assert.equal(controls.range.textContent, "101–101 of 101");
  assert.doesNotMatch(browser.buildHtml(), /mkcm-results-icons/);
  const html = controls.list.innerHTML;
  assert.equal(html.match(/loading="lazy"/g).length, 1);
  const linkIndex = html.match(/data-link-index="(\d+)"/)[1];
  assert.equal(linkIndex, "100");
  let opened;
  browser.openBrokenLinkSource = link => { opened = link; };
  await controls.open({ linkIndex });
  assert.equal(opened, linkResults[100]);
  await browser.scanBoth({ render: false });
  assert.equal(browser.browserState.page, 1);
  assert.doesNotMatch(browser.buildHtml(), /mkcm-pagination/);
});

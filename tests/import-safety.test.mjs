import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  importCompendiumDirectoryFolderFromPayload, importPackFromPayload,
  openCompendiumDirectoryFolderImportDialog, openImportDialog
} from "../scripts/importer.js";
import { backupPacks, exportCompendiumDirectoryFolderToJson, exportPackFolderToJson, exportPackToJson } from "../scripts/exporter.js";
import { findTargetPackForExportBlock } from "../scripts/utils.js";
import { preparePackImport, previewImport } from "../scripts/import-plan.js";
import { executePackImport } from "../scripts/import-write.js";
import { OperationProgress } from "../scripts/progress.js";

const directory = { dataset: { folderId: "group" } };
let writes, errors, hooks, backups, prompts, notices;

beforeEach(() => {
  writes = [];
  errors = [];
  hooks = [];
  backups = [];
  prompts = [];
  notices = [];
  globalThis.CONFIG = {};
  globalThis.game = { user: { isGM: true }, packs: new Map(), folders: new Map() };
  globalThis.ui = { notifications: {
    info(message) { notices.push(message); },
    warn(message) { notices.push(message); },
    error(message) { errors.push(message); }
  } };
  globalThis.Hooks = { callAll(name) { hooks.push(name); } };
  globalThis.saveDataToFile = data => backups.push(JSON.parse(data));
  globalThis.foundry = {
    utils: { deepClone: structuredClone },
    applications: { api: { DialogV2: { confirm: async options => { prompts.push(options); return true; } } } }
  };
});

function block(name = "items", entries = [{ _id: "a" }, { _id: "b" }]) {
  return { pack: { id: "source." + name, name, label: "Items", documentName: "Item" }, entries };
}

function addPack(name = "items", label = "Items") {
  const pack = {
    collection: "world." + name, documentName: "Item", title: label, folder: "group",
    metadata: { name, label, packageType: "world" },
    folders: [], records: [{ _id: "old", name: "Original", folder: null }],
    async getIndex() { return structuredClone(this.records); },
    async getDocuments() { return structuredClone(this.records); },
    async configure({ locked }) { writes.push("lock:" + locked); this.locked = locked; },
    documentClass: class {
      constructor(source) { if (source.invalid) throw new Error("Invalid model"); }
      static async createDocuments(data) {
        writes.push("create:" + name);
        pack.records.push(...structuredClone(data));
        return data;
      }
      static async updateDocuments(data) {
        writes.push("update:" + name);
        for (const entry of data) Object.assign(pack.records.find(row => row._id === entry._id), structuredClone(entry));
        return data;
      }
      static async deleteDocuments(ids) {
        writes.push("delete:" + name);
        pack.records = pack.records.filter(entry => !ids.includes(entry._id));
        return ids;
      }
    }
  };
  game.packs.set(pack.collection, pack);
  return pack;
}

test("planning and preview do not prompt or unlock; execution consumes the prepared sources", async () => {
  const pack = addPack();
  pack.locked = true;
  const source = { ...block("items", [{ _id: "a", name: "Original plan" }]), folders: [] };
  const progress = new OperationProgress("Import", { showProgress: false });
  const plan = await preparePackImport(pack, source, {}, progress);
  const preview = await previewImport([{ target: pack, plan }], [], null, {}, progress);
  assert.equal(preview.packs[0].documents.created, 1);
  assert.deepEqual([writes, prompts, backups, hooks], [[], [], [], []]);
  source.entries[0].name = "Modified later";
  const result = await executePackImport(pack, plan, {}, progress);
  assert.equal(result.created, preview.packs[0].documents.created);
  assert.equal(pack.records.at(-1).name, "Original plan");
  assert.deepEqual(writes, ["lock:false", "create:items", "lock:true"]);
  assert.equal(prompts.length, 1);
});

test("directory matching ranks collection, technical name, then unique compatible label in either order", () => {
  const other = addPack("other");
  const items = addPack();
  const ids = [...game.packs.keys()];
  for (const order of [ids, ids.toReversed()]) {
    const source = block();
    assert.equal(findTargetPackForExportBlock(source, order), items);
    source.pack.id = other.collection;
    assert.equal(findTargetPackForExportBlock(source, order), other);
    assert.throws(() => findTargetPackForExportBlock(block("unknown"), order), /Ambiguous/);
  }
  other.documentName = "Actor";
  assert.equal(findTargetPackForExportBlock(block("unknown"), ids), items);
});

test("Replace rejects ambiguous names, labels and reused destinations before confirmation or writes", async () => {
  addPack();
  const other = addPack("other");
  const replace = packs => importCompendiumDirectoryFolderFromPayload(directory, { packs }, { mode: "replace" });
  assert.equal(await replace([block("unknown")]), null);
  other.metadata.name = "items";
  assert.equal(await replace([block()]), null);
  other.metadata.name = "other";
  const alias = block("different");
  alias.pack.id = "world.items";
  assert.equal(await replace([block(), alias]), null);
  assert.match(errors[2], /Multiple source packs/);
  assert.deepEqual(prompts, []);
  assert.deepEqual(writes, []);
});

function mockFolders(pack) {
  CONFIG.Folder = { documentClass: class {
    static async updateDocuments(data) {
      for (const folder of data) Object.assign(pack.folders.find(row => row._id === folder._id), structuredClone(folder));
      return data;
    }
    static async deleteDocuments(ids) {
      pack.folders = pack.folders.filter(folder => !ids.includes(folder._id));
      return ids;
    }
    static async createDocuments(data) {
      if (data[0]._id === "cancelled") return [];
      if (!data[0]._id) data[0]._id = "generated-" + pack.folders.length;
      pack.folders.push(...structuredClone(data));
      return data;
    }
  } };
}

function manyEntries() {
  return Array.from({ length: 205 }, (_, i) => ({ _id: "item" + i, folder: null }));
}

for (const mode of ["add", "replace"]) {
  test(mode + " finishes an in-flight batch before stopping, reports counts and re-locks", async () => {
    const pack = addPack();
    pack.locked = true;
    const original = structuredClone(pack.records);
    const controller = new AbortController();
    const counts = [];
    const create = pack.documentClass.createDocuments;
    pack.documentClass.createDocuments = async batch => {
      controller.abort();
      return create(batch);
    };
    const result = await importPackFromPayload(pack, block("items", manyEntries()), {
      mode, signal: controller.signal,
      onProgress({ phase, completed, remaining }) {
        if (phase === "Creating documents") counts.push([completed, remaining]);
      }
    });
    assert.equal(result, null);
    assert.deepEqual(counts, [[0, 205], [100, 105]]);
    assert.equal(pack.locked, true);
    assert.deepEqual(errors, []);
    assert.deepEqual(hooks, []);
    if (mode === "replace") {
      assert.deepEqual(pack.records, original);
      assert.deepEqual(backups[0].entries, original);
    } else {
      const expected = original.concat(manyEntries().slice(0, 100));
      assert.deepEqual(pack.records.map(d => d._id), expected.map(d => d._id));
    }
  });
}

test("stopping Replace before deletion never rewrites the original pack", async () => {
  const pack = addPack();
  const controller = new AbortController();
  assert.equal(await importPackFromPayload(pack, block(), {
    mode: "replace", signal: controller.signal,
    onProgress({ phase }) { if (phase === "Deleting documents") controller.abort(); }
  }), null);
  assert.deepEqual(writes, []);
  assert.deepEqual(errors, []);
});

test("cancelling during deletion restores every original batch without further cancellation", async () => {
  const pack = addPack();
  pack.records = manyEntries();
  const controller = new AbortController();
  assert.equal(await importPackFromPayload(pack, block(), {
    mode: "replace", signal: controller.signal,
    onProgress({ phase, completed }) { if (phase === "Deleting documents" && completed === 100) controller.abort(); }
  }), null);
  assert.deepEqual(pack.records, manyEntries());
  assert.deepEqual(errors, []);
  assert.deepEqual(hooks, []);
});

test("a failed rollback after cancellation reports failure and still restores the lock", async () => {
  const pack = addPack();
  pack.locked = true;
  pack.documentClass.createDocuments = async () => [];
  const controller = new AbortController();
  const result = await importCompendiumDirectoryFolderFromPayload(directory, { packs: [block()] }, {
    mode: "replace", signal: controller.signal,
    onProgress({ phase, completed }) { if (phase === "Deleting documents" && completed) controller.abort(); }
  });
  assert.deepEqual(result.failed, ["world.items"]);
  assert.deepEqual(result.cancelled, []);
  assert.equal(pack.locked, true);
  assert.match(errors[0], /downloaded recovery JSON/);
  assert.equal(backups[0].entries[0]._id, "old");
});

test("folder cancellation stops the import rather than falling back to unfiled documents", async () => {
  const pack = addPack();
  mockFolders(pack);
  const controller = new AbortController();
  const source = { ...block(), folders: [{ _id: "first" }, { _id: "second" }] };
  assert.equal(await importPackFromPayload(pack, source, {
    signal: controller.signal,
    onProgress({ phase, completed }) { if (phase === "Processing folders" && completed === 1) controller.abort(); }
  }), null);
  assert.deepEqual(pack.folders.map(f => f._id), ["first"]);
  assert.deepEqual(writes, []);
  assert.deepEqual(errors, []);
});

test("directory preflight cancellation stops before any pack is changed or unlocked", async () => {
  addPack().locked = true;
  addPack("second", "Second");
  const controller = new AbortController();
  const result = await importCompendiumDirectoryFolderFromPayload(directory, { packs: [block(), block("second")] }, {
    mode: "replace", signal: controller.signal,
    onProgress({ context }) { if (context.includes("world.second")) controller.abort(); }
  });
  assert.equal(result, null);
  assert.deepEqual(prompts, []);
  assert.deepEqual(writes, []);
  assert.deepEqual(errors, []);
});

test("directory cancellation retains earlier successes and distinguishes untouched packs", async () => {
  addPack();
  const second = addPack("second", "Second");
  second.locked = true;
  addPack("third", "Third");
  const controller = new AbortController();
  const result = await importCompendiumDirectoryFolderFromPayload(directory, {
    packs: [block(), block("second", manyEntries()), block("third")]
  }, {
    mode: "replace", signal: controller.signal,
    onProgress({ phase, completed }) { if (phase === "Creating documents" && completed === 100) controller.abort(); }
  });
  assert.equal(result.importedPacks, 1);
  assert.deepEqual(result.cancelled, ["world.second"]);
  assert.deepEqual(result.notStarted, ["world.third"]);
  assert.deepEqual(result.failed, []);
  assert.equal(second.locked, true);
  assert.deepEqual(second.records, backups[1].entries);
  assert.deepEqual(hooks, ["mk-compendiums.importPack"]);
  assert.deepEqual(errors, []);
});

test("backups request timestamped, importable JSON once per selected pack without unlocking or prompting", async t => {
  game.world = { id: "Test World" };
  const locked = addPack();
  locked.locked = true;
  locked.folders = [{ _id: "folder", name: "Equipment" }];
  locked.records[0].folder = "folder";
  const empty = addPack("empty");
  empty.records = [];
  const unselected = t.mock.method(addPack("other"), "getDocuments");
  const downloads = [];
  foundry.utils.saveDataToFile = (data, type, filename) => downloads.push({ payload: JSON.parse(data), type, filename });
  const report = await backupPacks([locked.collection, empty, locked, " world.empty "], { showProgress: false });
  assert.equal(report.requested, 2);
  assert.equal(report.failed, 0);
  assert.equal(report.cancelled, false);
  assert.deepEqual(report.results.map(result => result.packId), ["world.items", "world.empty"]);
  assert.equal(downloads.length, 2);
  const stamp = new Date(report.startedAt).toISOString().replaceAll(":", "-").toLowerCase();
  for (const [index, { payload, type, filename }] of downloads.entries()) {
    const result = report.results[index];
    assert.equal(result.status, "requested");
    assert.equal(type, "application/json");
    assert.ok(filename.startsWith(`backup-${stamp}-${index + 1}-test-world-${result.packId}-`));
    assert.ok(filename.endsWith(".json"));
    assert.equal(result.filename, filename);
    assert.equal(payload.pack.id, result.packId);
    assert.equal(payload.exportScope, "pack");
    assert.equal(result.documents, payload.entries.length);
    assert.equal(result.folders, payload.folders.length);
    assert.equal("entries" in result, false);
  }
  assert.deepEqual(downloads[0].payload.entries, locked.records);
  assert.deepEqual(downloads[0].payload.folders, locked.folders);
  assert.equal(report.results[1].documents, 0);
  assert.equal(unselected.mock.callCount(), 0);
  assert.equal(locked.locked, true);
  assert.deepEqual(writes, []);
  assert.deepEqual(prompts, []);
});

test("backups report missing, unreadable, incomplete and rejected downloads without skipping later packs", async () => {
  addPack("unreadable").getDocuments = async () => { throw new Error("Read failed"); };
  addPack("incomplete").getDocuments = async () => [];
  addPack("blocked");
  addPack("last");
  globalThis.saveDataToFile = async data => {
    const payload = JSON.parse(data);
    if (payload.pack.id === "world.blocked") throw new Error("Download rejected");
    backups.push(payload);
  };
  const report = await backupPacks(["world.missing", "world.unreadable", "world.incomplete", "world.blocked", "world.last"]);
  assert.equal(report.requested, 1);
  assert.equal(report.failed, 4);
  assert.deepEqual(report.results.map(r => r.status), ["failed", "failed", "failed", "failed", "requested"]);
  assert.match(report.results[0].error, /not found/);
  assert.match(report.results[1].error, /Read failed/);
  assert.match(report.results[2].error, /verify pack documents/);
  assert.match(report.results[3].error, /Download rejected/);
  assert.deepEqual(backups.map(payload => payload.pack.id), ["world.last"]);
  assert.deepEqual(writes, []);
});

test("backups never default to all packs and cancellation preserves earlier download results", async t => {
  const first = addPack("first");
  const second = addPack("second");
  const last = addPack("last");
  const reads = t.mock.method(last, "getDocuments");
  assert.equal(await backupPacks(), null);
  assert.equal(await backupPacks([]), null);
  assert.equal(await backupPacks("world.first"), null);
  assert.deepEqual(backups, []);
  const controller = new AbortController();
  const report = await backupPacks([first, second, last], {
    signal: controller.signal,
    onProgress({ context, phase }) {
      if (context.includes("world.second") && phase === "Preparing export") controller.abort();
    }
  });
  assert.equal(report.cancelled, true);
  assert.equal(report.requested, 1);
  assert.equal(report.failed, 0);
  assert.deepEqual(report.results.map(r => r.status), ["requested", "cancelled", "notStarted"]);
  assert.deepEqual(backups.map(payload => payload.pack.id), ["world.first"]);
  assert.equal(reads.mock.callCount(), 0);
});

test("losing GM access before a backup download stops the run", async t => {
  const first = addPack("first");
  const last = addPack("last");
  const reads = t.mock.method(last, "getDocuments");
  const report = await backupPacks([first, last], {
    onProgress({ phase }) { if (phase === "Requesting backup download") game.user.isGM = false; }
  });
  assert.deepEqual(report.results.map(r => r.status), ["cancelled", "notStarted"]);
  assert.equal(reads.mock.callCount(), 0);
  assert.deepEqual(backups, []);
});

test("a rejected asynchronous recovery download stops Replace before deletion", async () => {
  const pack = addPack();
  foundry.utils.saveDataToFile = async () => { throw new Error("Download rejected"); };
  assert.equal(await importPackFromPayload(pack, block(), { mode: "replace" }), null);
  assert.deepEqual(writes, []);
  assert.deepEqual(backups, []);
});

test("folder export counts documents inspected but saves only matches across batches", async () => {
  const pack = addPack();
  pack.folders = [{ _id: "folder", name: "Folder" }];
  pack.records = manyEntries();
  pack.records[0].folder = pack.records[204].folder = "folder";
  const counts = [];
  const result = await exportPackFolderToJson(pack, "folder", {
    onProgress({ phase, completed, remaining }) {
      if (phase === "Preparing export") counts.push([completed, remaining]);
    }
  });
  assert.deepEqual(counts, [[0, 205], [100, 105], [200, 5], [205, 0]]);
  assert.deepEqual(result.entries.map(d => d._id), ["item0", "item204"]);
  assert.equal(backups.length, 1);
  assert.deepEqual(backups[0].entries, result.entries);
});

for (const scope of ["pack", "folder", "directory"]) {
  test("cancelled " + scope + " export does not download partial data or read the next pack", async () => {
    const pack = addPack();
    pack.folders = [{ _id: "folder", name: "Folder" }];
    pack.records = manyEntries();
    let reads = 0;
    addPack("second", "Second").getDocuments = async () => { reads++; return []; };
    const controller = new AbortController();
    const counts = [];
    const options = {
      signal: controller.signal,
      onProgress({ phase, completed, remaining }) {
        if (phase !== "Preparing export") return;
        counts.push([completed, remaining]);
        if (completed === 100) controller.abort();
      }
    };
    const result = scope === "pack" ? await exportPackToJson(pack, options)
      : scope === "folder" ? await exportPackFolderToJson(pack, "folder", options)
        : await exportCompendiumDirectoryFolderToJson(directory, options);
    assert.equal(result, null);
    assert.deepEqual(counts, [[0, 205], [100, 105]]);
    assert.deepEqual(backups, []);
    assert.deepEqual(errors, []);
    assert.equal(reads, 0);
  });
}

test("Replace refuses an incomplete snapshot without deleting anything", async () => {
  const pack = addPack();
  pack.getDocuments = async () => [];
  assert.equal(await importPackFromPayload(pack, block(), { mode: "replace" }), null);
  assert.deepEqual(writes, []);
  assert.deepEqual(backups, []);
  assert.deepEqual(hooks, []);
});

for (const failure of ["short batch", "wrong ID", "missing from index", "folder cancelled"]) {
  test("Replace restores documents, folder hierarchy and lock after " + failure, async () => {
    const pack = addPack();
    pack.locked = true;
    mockFolders(pack);
    pack.folders = [{ _id: "parent", folder: null, type: "Item" }, { _id: "child", folder: "parent", type: "Item" }];
    pack.records[0].folder = "child";
    const original = structuredClone(pack.records);
    const folders = structuredClone(pack.folders);
    const create = pack.documentClass.createDocuments;
    pack.documentClass.createDocuments = async batch => {
      if (batch[0]._id === "old") return create(batch);
      if (failure === "short batch") return create(batch.slice(0, 1));
      if (failure === "wrong ID") return create([{ _id: "wrong" }, batch[1]]);
      return batch;
    };
    const source = block();
    if (failure === "folder cancelled") source.folders = [{ _id: "cancelled" }];
    assert.equal(await importPackFromPayload(pack, source, { mode: "replace" }), null);
    assert.deepEqual(backups[0].entries, original);
    assert.deepEqual(pack.records, original);
    assert.deepEqual(pack.folders, folders);
    assert.ok(notices.some(message => message.includes("Attempting automatic rollback")));
    assert.ok(notices.some(message => message.includes("Restored")));
    assert.ok(!notices.some(message => message.includes("Import complete")));
    assert.equal(pack.locked, true);
    assert.deepEqual(hooks, []);
    assert.equal(errors.length, 1);
  });
}

test("a short second batch and failed rollback explicitly request manual recovery", async () => {
  const pack = addPack();
  pack.locked = true;
  const create = pack.documentClass.createDocuments;
  pack.documentClass.createDocuments = async batch => batch.length === 100 ? create(batch) : [];
  const entries = Array.from({ length: 101 }, (_, i) => ({ _id: "item" + i }));
  assert.equal(await importPackFromPayload(pack, block("items", entries), { mode: "replace" }), null);
  assert.match(errors[0], /rollback also failed/);
  assert.match(errors[0], /recovery JSON/);
  assert.equal(pack.locked, true);
  assert.deepEqual(pack.records, []);
  assert.ok(!notices.some(message => message.includes("Restored")));
  assert.equal(backups[0].entries[0]._id, "old");
  assert.deepEqual(hooks, []);
});

test("verified Replace reports folder deletions even without incoming folders", async () => {
  const pack = addPack();
  mockFolders(pack);
  pack.folders = [{ _id: "gone", folder: null }];
  const result = await importPackFromPayload(pack, block(), { mode: "replace" });
  assert.equal(result.created, 2);
  assert.equal(result.folders.deleted, 1);
  assert.deepEqual(pack.records.map(entry => entry._id), ["a", "b"]);
  assert.deepEqual(hooks, ["mk-compendiums.importPack"]);
});

function mockPackCreation() {
  CONFIG.Item = { documentClass: class {
    constructor(source) { if (source.invalid) throw new Error("Invalid new pack document"); }
    static async createDocuments() { throw new Error("Use the created pack class for writes"); }
  } };
  foundry.documents = { collections: { CompendiumCollection: {
    async createCompendium(metadata) {
      writes.push("pack:" + metadata.name);
      const pack = addPack(metadata.name, metadata.label);
      pack.records = [];
      pack.setFolder = async id => { pack.folder = id; };
      return pack;
    }
  } } };
}

function missingBlock(name = "missing") {
  const source = block(name);
  source.pack.label = name;
  return source;
}

function chooseImport(payload, mode) {
  foundry.applications.api.DialogV2.wait = async dialog => {
    assert.equal(dialog.buttons[0].label, "Preview Import");
    return { file: { text: async () => JSON.stringify(payload) }, mode, preserveFolders: true, createMissingPacks: true };
  };
}

for (const [mode, created, updated, skipped, deleted] of [
  ["upsert", 1, 1, 0, 0], ["add", 1, 0, 1, 0], ["new", 2, 0, 0, 0], ["replace", 2, 0, 0, 1]
]) {
  test(mode + " preview and cancellation are read-only and agree with confirmed writes", async () => {
    const pack = addPack();
    pack.locked = true;
    mockFolders(pack);
    pack.folders = [{ _id: "existing", name: "Original" }];
    const payload = block("items", [
      { _id: "old", name: "Updated", folder: "existing" }, { _id: "added", name: "Added", folder: "child" }
    ]);
    payload.folders = [{ _id: "existing", name: "Updated" }, { _id: "child", name: "Child", folder: "existing" }];
    const original = structuredClone([pack.records, pack.folders]);
    const expected = { created, updated, skipped, deleted };
    const preview = await importPackFromPayload(pack, payload, { mode, previewOnly: true });
    assert.deepEqual(preview.packs[0].documents, expected);
    assert.deepEqual(preview.packs[0].folders, expected);
    assert.equal(preview.packs[0].pack, pack.collection);
    assert.match(preview.packs[0].warnings[0], /Locked/);
    assert.deepEqual(prompts, []);
    chooseImport(payload, mode);
    const dialogs = foundry.applications.api.DialogV2;
    const approve = dialogs.confirm;
    dialogs.confirm = async dialog => {
      assert.equal(dialog.window.title, "Preview Compendium Import");
      assert.match(dialog.content, /world\.items/);
      assert.match(dialog.content, /Documents.*Folders/s);
      return false;
    };
    assert.equal(await openImportDialog(pack), null);
    assert.deepEqual([pack.records, pack.folders], original);
    assert.deepEqual([writes, backups, hooks, notices, errors], [[], [], [], [], []]);
    dialogs.confirm = approve;
    const result = await openImportDialog(pack);
    assert.deepEqual(result.folders, expected);
    assert.equal(result.created, created);
    assert.equal(result.updated, updated);
    assert.equal(result.skipped, skipped);
    assert.equal(pack.locked, true);
    assert.equal(backups.length, deleted);
    assert.equal(prompts.filter(prompt => prompt.window.title.includes("Unlock")).length, 1);
    assert.equal(pack.records.length, 1 + created - deleted);
    assert.equal(pack.folders.length, 1 + created - deleted);
    const child = pack.folders.find(folder => folder.name === "Child");
    assert.equal(pack.records.find(row => row.name === "Added").folder, child._id);
    assert.equal(child.folder, pack.folders.find(folder => folder.name === (mode === "add" ? "Original" : "Updated"))._id);
    assert.deepEqual(hooks, ["mk-compendiums.importPack"]);
    assert.ok(notices.some(message => message.includes("Import complete")));
  });
}

test("directory preview lists new, skipped and locked packs; rejecting any prompt prevents all writes", async () => {
  const pack = addPack();
  pack.locked = true;
  pack.title = "<Unsafe>";
  pack.metadata.packageType = "module";
  mockPackCreation();
  const payload = { packs: [missingBlock(), block(), block("empty", [])] };
  const preview = await importCompendiumDirectoryFolderFromPayload(directory, payload, { previewOnly: true, mode: "replace" });
  assert.deepEqual(preview.packs.map(p => [p.pack, p.createPack, p.documents.deleted]),
    [["world.missing", true, 0], ["world.items", false, 1]]);
  assert.deepEqual(preview.skipped, ["source.empty"]);
  assert.deepEqual(prompts, []);
  chooseImport(payload, "replace");
  for (const rejectAt of [1, 2, 3, 4]) {
    let prompt = 0;
    foundry.applications.api.DialogV2.confirm = async dialog => {
      if (++prompt === 1) {
        assert.match(dialog.content, /world\.missing.*New world pack.*&lt;Unsafe&gt;.*Package updates.*source\.empty/s);
        assert.doesNotMatch(dialog.content, /<Unsafe>/);
      }
      return prompt < rejectAt;
    };
    assert.equal(await openCompendiumDirectoryFolderImportDialog(directory), null);
    assert.equal(prompt, rejectAt);
    assert.deepEqual([...game.packs.keys()], ["world.items"]);
    assert.deepEqual([writes, backups, hooks, notices, errors], [[], [], [], [], []]);
  }
});

test("a changed destination invalidates a Replace preview before unlock or backup", async () => {
  const pack = addPack();
  pack.locked = true;
  chooseImport(block(), "replace");
  foundry.applications.api.DialogV2.confirm = async dialog => {
    if (dialog.window.title.startsWith("Preview")) pack.records.push({ _id: "newer" });
    return true;
  };
  assert.equal(await openImportDialog(pack), null);
  assert.match(errors[0], /preflight failed/);
  assert.deepEqual([writes, backups, hooks], [[], [], []]);
  assert.deepEqual(pack.records.map(row => row._id), ["old", "newer"]);
});

test("upserting a folder beneath itself or an existing descendant fails before writing; new copies are safe", async () => {
  const pack = addPack();
  mockFolders(pack);
  pack.folders = [{ _id: "root", name: "Root" }, { _id: "child", folder: "root", name: "Child" }];
  const payload = block();
  payload.folders = [pack.folders[0]];
  payload.entries[0].folder = "root";
  for (const targetFolderId of ["root", "child"]) {
    assert.equal(await importPackFromPayload(pack, payload, { targetFolderId, confirmPreview: true }), null);
    assert.match(errors.at(-1), /Circular folder hierarchy/);
  }
  assert.deepEqual([prompts, writes, hooks], [[], [], []]);
  const result = await importPackFromPayload(pack, payload, { targetFolderId: "child", mode: "new", confirmPreview: true });
  assert.equal(result.folders.created, 1);
  assert.equal(pack.folders.at(-1).folder, "child");
  assert.equal(pack.records[1].folder, pack.folders.at(-1)._id);
  assert.equal(pack.records[2].folder, "child");
});

for (const [problem, change] of [
  ["model", source => { source.entries[0].invalid = true; }],
  ["duplicate document", source => { source.entries[1]._id = "a"; }],
  ["entry count", source => { source.count = 3; }],
  ["missing folder", source => { source.entries[0].folder = "missing"; }],
  ["folder cycle", source => { source.folders = [{ _id: "x", folder: "y" }, { _id: "y", folder: "x" }]; }],
  ["wrong type", source => { source.pack.id = "world.last"; source.pack.documentName = "Actor"; }],
  ["duplicate source", source => { source.pack.id = "source.items"; }]
]) {
  test("invalid final directory block prevents all writes: " + problem, async () => {
    const first = addPack();
    first.locked = true;
    addPack("last", "Last");
    mockPackCreation();
    const last = block("last");
    change(last);
    const packs = [block(), missingBlock(), last];
    assert.equal(await importCompendiumDirectoryFolderFromPayload(directory, { packs }, { mode: "replace" }), null);
    assert.match(errors[0], /preflight failed/);
    assert.deepEqual(prompts, []);
    assert.deepEqual(writes, []);
    assert.deepEqual(backups, []);
    assert.deepEqual(hooks, []);
  });
}

test("missing pack document models are validated before creation", async () => {
  addPack();
  mockPackCreation();
  const missing = missingBlock();
  missing.entries[0].invalid = true;
  const result = await importCompendiumDirectoryFolderFromPayload(directory, { packs: [block(), missing] });
  assert.equal(result, null);
  assert.match(errors[0], /Invalid new pack document/);
  assert.deepEqual(writes, []);
});

test("missing packs reserve distinct names and use the exact preflight reference map", async () => {
  const pack = addPack();
  mockPackCreation();
  const first = missingBlock("new-one");
  const second = missingBlock("new-two");
  first.pack.name = second.pack.name = "new";
  const source = block();
  source.entries[0].system = { ref: "Compendium.source.new-two.Item.b" };
  const result = await importCompendiumDirectoryFolderFromPayload(directory, { packs: [source, first, second] }, { mode: "new" });
  assert.equal(result.importedPacks, 3);
  assert.equal(result.createdPacks, 2);
  assert.equal(game.packs.get("world.new").folder, "group");
  const destination = game.packs.get("world.new-2");
  assert.equal(pack.records[1].system.ref, "Compendium.world.new-2.Item." + destination.records[1]._id);
});

for (const outcome of ["failed", "cancelled"]) {
  test("directory summary distinguishes " + outcome + ", skipped and untouched packs", async () => {
    const first = addPack();
    addPack("second", "Second");
    if (outcome === "failed") first.documentClass.createDocuments = async () => { throw new Error("Write failed"); };
    else {
      first.locked = true;
      foundry.applications.api.DialogV2.confirm = async () => false;
    }
    const result = await importCompendiumDirectoryFolderFromPayload(directory, {
      packs: [block(), block("second"), missingBlock(), block("empty", [])]
    }, { createMissingPacks: false });
    assert.equal(result.importedPacks, 0);
    assert.equal(result.skippedPacks, 2);
    assert.deepEqual(result[outcome], ["world.items"]);
    assert.deepEqual(result.notStarted, ["world.second"]);
    assert.deepEqual(hooks, []);
    assert.deepEqual(writes, []);
  });
}

test("directory Replace only changes the technical match and re-locks it", async () => {
  const unrelated = addPack("other");
  const target = addPack();
  target.locked = true;
  const result = await importCompendiumDirectoryFolderFromPayload(directory, { packs: [block()] }, { mode: "replace" });
  assert.equal(result.importedPacks, 1);
  assert.deepEqual(writes, ["lock:false", "delete:items", "create:items", "lock:true"]);
  assert.equal(target.locked, true);
  assert.equal(unrelated.records[0]._id, "old");
  assert.deepEqual(target.records.map(entry => entry._id), ["a", "b"]);
  assert.equal(prompts.length, 2);
});

test("Replace detects when rollback returns all IDs but does not restore the index", async () => {
  const pack = addPack();
  pack.documentClass.createDocuments = async batch => batch[0]._id === "old" ? batch : [];
  assert.equal(await importPackFromPayload(pack, block(), { mode: "replace" }), null);
  assert.match(errors[0], /rollback also failed/);
  assert.deepEqual(hooks, []);
});

test("Replace allows Foundry-generated IDs and verifies the returned folders", async () => {
  const pack = addPack();
  mockFolders(pack);
  CONFIG.Folder.documentClass.createDocuments = async () => {
    pack.folders.push({ _id: "assigned" });
    return pack.folders;
  };
  const create = pack.documentClass.createDocuments;
  pack.documentClass.createDocuments = async data => create(data.map(entry => ({ ...entry, _id: "assigned-document" })));
  const source = block("items", [{ name: "New", folder: "original" }]);
  source.folders = [{ _id: "original" }];
  const result = await importPackFromPayload(pack, source, { mode: "replace", preserveFolderIds: false });
  assert.equal(result.created, 1);
  assert.equal(pack.records[0].folder, "assigned");
  assert.equal(pack.records[0]._id, "assigned-document");
});

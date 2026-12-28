import { MODULE_ID } from "./constants.js";
import { t } from "./i18n.js";
import { isArchiveFolder } from "./duplicate-finder.js";
import { entryUuid, readCopy, requireGM, selection } from "./duplicate-review.js";
import { embeddedDocument, inspectReferences, readSource } from "./duplicate-references.js";
import {
  collectionValues, deepClone, documentIdOf, getDocumentClassForPack, getDocumentSource,
  getFolderDocumentClass, getPackIndexIds, normalizeFolderReference, resolvePack, slugifyFilePart
} from "./utils.js";

const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const removes = action => action === "delete" || action === "consolidate";
const redirects = action => action === "redirect" || action === "consolidate";
const stale = () => new Error(t("Cleanup.Stale"));

function writablePack(packId) {
  requireGM();
  const pack = resolvePack(packId);
  if (!pack || pack.locked) throw new Error(t("Cleanup.Locked", { pack: packId }));
  return pack;
}

async function checkCopy(copy, fresh = false) {
  const live = await readCopy(copy, copy.documentName, { fresh });
  if (!equal(live.source, copy.source)) throw stale();
  return live;
}

export async function previewCleanup(review, action, progress) {
  if (!["archive", "delete", "redirect", "consolidate"].includes(action)) throw stale();
  const { keep, remove } = selection(review);
  for (const copy of [keep, ...remove]) {
    progress.check();
    await checkCopy(copy);
  }
  const refs = await inspectReferences(remove, keep, progress, { deleting: removes(action) });
  const blockers = [];
  if (action !== "redirect") {
    for (const copy of remove) {
      if (resolvePack(copy.packId)?.locked) blockers.push(t("Cleanup.Locked", { pack: copy.packId }));
    }
  }
  if (action !== "archive") {
    blockers.push(...refs.issues);
    if (action === "delete" && refs.sources.length) blockers.push(t("Cleanup.HasLinks"));
    if (action === "redirect" && !refs.sources.length) blockers.push(t("Cleanup.NoLinks"));
    for (const source of refs.sources) {
      if (source.locked) blockers.push(t("Cleanup.Locked", { pack: source.packId }));
      for (const change of source.changes) {
        if (change.reason || equal(change.before, change.after)) blockers.push(change.reason || t("Cleanup.Unsupported"));
      }
    }
  }
  return { review, action, keep, remove, refs, blockers: [...new Set(blockers)] };
}

async function requestRecovery(plan) {
  requireGM();
  const documents = new Map();
  function add({ packId, documentName, id }, data) {
    documents.set(JSON.stringify([packId, documentName, id]), { packId, documentName, id, data });
  }
  if (plan.action !== "redirect") for (const copy of plan.remove) add(copy, copy.source);
  if (redirects(plan.action)) for (const source of plan.refs.sources) add(source, source.before);
  const createdAt = new Date().toISOString();
  const recovery = {
    schema: `${MODULE_ID}.consolidation-recovery.v1`, createdAt, world: game.world?.id,
    action: plan.action, keep: entryUuid(plan.keep), documents: [...documents.values()]
  };
  const filename = `${slugifyFilePart(game.world?.id)}-duplicate-recovery-${createdAt.replaceAll(":", "-")}.json`;
  const save = foundry.utils?.saveDataToFile ?? globalThis.saveDataToFile;
  if (!save) throw new Error(t("Cleanup.NoBackup"));
  if (await save(JSON.stringify(recovery, null, 2), "application/json", filename) === false) {
    throw new Error(t("Cleanup.NoBackup"));
  }
  return filename;
}

function readValue(data, change) {
  if (change.pair) return { documentCollection: data.documentCollection, documentId: data.documentId };
  return change.path.reduce((value, key) => value?.[key], data);
}

function fieldUpdate(data, change, next) {
  if (change.pair) return next;
  const path = change.path;
  const index = path.findIndex(key => typeof key === "number");
  if (index < 0) return { [path.join(".")]: next };
  const container = path.slice(0, index);
  const array = deepClone(container.reduce((value, key) => value[key], data));
  const parent = path.slice(index, -1).reduce((value, key) => value[key], array);
  parent[path.at(-1)] = next;
  return { [container.join(".")]: array };
}

async function fieldContext(source, change) {
  const root = await readSource(source);
  let doc = root, parent;
  for (const part of change.chain) {
    parent = doc;
    doc = embeddedDocument(parent, part);
    if (!doc || documentIdOf(doc) !== part.id) throw stale();
  }
  const data = getDocumentSource(doc);
  return { doc, parent, data, value: readValue(data, change) };
}

// Re-read every field, including during recovery. Never undo someone else's edit.
async function updateReference(source, change, { undo = false, beforeWrite } = {}) {
  const { doc, parent, data, value } = await fieldContext(source, change);
  const expected = undo ? change.after : change.before;
  const next = undo ? change.before : change.after;
  if (undo && equal(value, next)) return;
  if (!equal(value, expected)) throw stale();
  const patch = fieldUpdate(data, change, next);
  requireGM();
  const pack = source.packId && writablePack(source.packId);
  beforeWrite?.();
  if (parent) {
    await parent.updateEmbeddedDocuments(change.chain.at(-1).type, [{ _id: documentIdOf(doc), ...patch }]);
  } else if (pack) {
    await getDocumentClassForPack(pack).updateDocuments([{ _id: source.id, ...patch }], { pack: pack.collection });
  } else {
    await doc.update(patch);
  }
  if (!equal((await fieldContext(source, change)).value, next)) throw new Error(t("Cleanup.Verify"));
}

async function archiveCopy(copy, undo, progress) {
  progress.check();
  const pack = writablePack(copy.packId);
  let folder = collectionValues(pack.folders).find(isArchiveFolder);
  if (!folder) {
    const folderClass = getFolderDocumentClass();
    if (!folderClass?.createDocuments) throw new Error(t("Validation.FolderClassMissing"));
    [folder] = await folderClass.createDocuments([{
      name: t("Cleanup.ArchiveName"), type: copy.documentName, folder: null,
      flags: { [MODULE_ID]: { duplicateArchive: true } }
    }], { pack: pack.collection });
  }
  const folderId = documentIdOf(folder);
  if (!folderId || !isArchiveFolder(folder)) throw new Error(t("Cleanup.Verify"));
  const previous = normalizeFolderReference(copy.source.folder);
  const currentFolder = async () => {
    const doc = await readSource(copy);
    return normalizeFolderReference(getDocumentSource(doc).folder);
  };
  const move = async id => {
    const cls = getDocumentClassForPack(writablePack(copy.packId));
    await cls.updateDocuments([{ _id: copy.id, folder: id }], { pack: copy.packId });
    if (await currentFolder() !== id) throw new Error(t("Cleanup.Verify"));
  };
  await checkCopy(copy, true);
  progress.check();
  undo.push(async () => {
    const current = await currentFolder();
    if (current === previous) return;
    if (current !== folderId) throw stale();
    await move(previous);
  });
  await move(folderId);
}

async function deleteCopy(copy, undo, progress) {
  await checkCopy(copy, true);
  progress.check();
  const pack = writablePack(copy.packId);
  const cls = getDocumentClassForPack(pack);
  if (!cls?.deleteDocuments || !cls?.createDocuments || !pack.getIndex) throw new Error(t("Cleanup.Unsupported"));
  undo.push(async () => {
    writablePack(copy.packId);
    if ((await getPackIndexIds(pack)).has(copy.id)) {
      await checkCopy(copy);
      return;
    }
    writablePack(copy.packId);
    await cls.createDocuments([deepClone(copy.source)], { pack: copy.packId, keepId: true, keepEmbeddedIds: true });
    const restored = await readCopy(copy, copy.documentName);
    if (restored.content !== copy.content || restored.source.folder !== copy.source.folder) throw stale();
  });
  await cls.deleteDocuments([copy.id], { pack: copy.packId });
  if ((await getPackIndexIds(pack)).has(copy.id) || await pack.getDocument(copy.id)) throw new Error(t("Cleanup.Verify"));
}

// Updating a keeper's own links must not mask unrelated concurrent edits.
function matchesRewrittenSource(source, actual) {
  const expected = deepClone(source.before);
  for (const change of source.changes) {
    let node = expected;
    for (const { key, id } of change.chain) node = node[key].find(row => documentIdOf(row) === id);
    if (change.pair) Object.assign(node, change.after);
    else {
      for (const key of change.path.slice(0, -1)) node = node[key];
      node[change.path.at(-1)] = change.after;
    }
  }
  const serialize = value => JSON.stringify(value, (key, entry) => key === "_stats" ? undefined : entry);
  return serialize(expected) === serialize(actual);
}

let applying = false;

// Only the reviewed selection is eligible. A new source or changed reference invalidates the plan.
export async function applyCleanup(plan, progress, confirmBackup) {
  requireGM();
  if (applying || plan.blockers.length) throw stale();
  applying = true;
  const undo = [];
  try {
    progress.check();
    const filename = await requestRecovery(plan);
    if (!await confirmBackup(filename)) return null;
    progress.check();
    const current = await previewCleanup(plan.review, plan.action, progress);
    if (current.blockers.length || !equal(plan.remove, current.remove) || !equal(plan.keep, current.keep)
      || !equal(plan.refs.sources, current.refs.sources)) throw stale();

    const { action, keep, remove, refs } = current;
    await checkCopy(keep, true);
    for (const copy of remove) {
      progress.check();
      await checkCopy(copy, true);
    }
    let redirected = 0;
    if (redirects(action)) {
      for (const source of refs.sources) {
        if (!equal(getDocumentSource(await readSource(source)), source.before)) throw stale();
        for (const change of source.changes) {
          progress.check();
          await updateReference(source, change, { beforeWrite() {
            progress.check();
            undo.push(() => updateReference(source, change, { undo: true }));
          } });
          redirected += change.targets.length;
        }
      }
      const remaining = await inspectReferences(remove, keep, progress, { deleting: removes(action) });
      if (remaining.issues.length || remaining.sources.length) throw new Error(t("Cleanup.Verify"));
    }
    // The keeper may itself contain a reference that we just redirected.
    const changedKeeper = redirects(action) && refs.sources.find(s => s.packId === keep.packId && s.id === keep.id);
    const verifiedKeep = changedKeeper ? await readCopy({ ...keep, token: null }, keep.documentName) : keep;
    if (changedKeeper && !matchesRewrittenSource(changedKeeper, verifiedKeep.source)) throw stale();
    await checkCopy(verifiedKeep, true);
    if (action !== "redirect") {
      for (const [i, copy] of remove.entries()) {
        await progress.checkpoint(action === "archive" ? "Updating documents" : "Deleting documents", i, remove.length);
        await checkCopy(verifiedKeep, true);
        if (action === "archive") await archiveCopy(copy, undo, progress);
        else await deleteCopy(copy, undo, progress);
      }
    }
    // A hook or a second GM may have added a link during the deletion batch.
    if (removes(action)) {
      const after = await inspectReferences(remove, keep, progress);
      if (after.issues.length || after.sources.length) throw new Error(t("Cleanup.Verify"));
      await checkCopy(verifiedKeep, true);
    }
    progress.check();
    return { redirected, deleted: removes(action) ? remove.length : 0, archived: action === "archive" ? remove.length : 0 };
  } catch (err) {
    if (!undo.length) throw err;
    progress.recovering();
    let failed = false;
    for (const restore of undo.reverse()) {
      try { await restore(); }
      catch (failure) { failed = true; console.error(MODULE_ID, failure); }
    }
    throw new Error(t(failed ? "Cleanup.RecoveryFailed" : "Cleanup.Recovered", { error: err.message }));
  } finally {
    applying = false;
  }
}

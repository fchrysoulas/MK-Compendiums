import { t } from "./i18n.js";
import { MODULE_ID, getModuleVersion } from './constants.js';
import { buildExportPayload, saveExportPayload } from './exporter.js';
import { OperationCancelled, runProgressBatches } from './progress.js';
import {
  deepClone,
  documentIdOf,
  error,
  getCompendiumCollectionClass,
  getDocumentClassForPack,
  getDocumentSource,
  getFolderDocumentClass,
  getFolderName,
  getPackCreateOptions,
  getPackFolderIds,
  getPackFoldersSource,
  getPackIndexIds,
  normalizeFolderReference,
  notifyInfo,
  verifyIds,
  verifyPackContents,
  warn
} from './utils.js';
import { importAction, prepareFolderQueue, rewriteEntryFolderReference } from './import-plan.js';
import { confirmPackWrite } from './import-dialogs.js';

async function beginPackWriteSession(pack, options, progress) {
  if (!await confirmPackWrite(pack, options, progress)) return null;
  const session = { originalLocked: !!pack.locked, unlockedByModule: false };
  if (pack.locked) {
    progress.check();
    if (typeof pack.configure !== "function") {
      throw new Error(t("Validation.CannotUnlock", { pack: pack.title }));
    }

    try {
      await pack.configure({ locked: false });
    } catch (err) {
      console.warn(`${MODULE_ID} v${getModuleVersion()} | Could not unlock compendium`, err);
    }

    if (pack.locked) {
      throw new Error(t("Validation.UnlockFailed", { pack: pack.title }));
    }

    session.unlockedByModule = true;
  }

  return session;
}

async function restorePackWriteSession(pack, session) {
  if (!session?.originalLocked || !session.unlockedByModule || pack?.locked || typeof pack?.configure !== "function") return;
  try {
    await pack.configure({ locked: true });
  } catch (err) {
    console.warn(`${MODULE_ID} v${getModuleVersion()} | Could not restore compendium lock`, err);
    warn(t("Notifications.RelockFailed", { pack: pack.title }));
  }
}

export async function deleteExistingPackDocuments(pack, documentClass, progress, onDelete) {
  const existingIds = Array.from(await getPackIndexIds(pack));
  if (!existingIds.length) return [];
  return runProgressBatches(existingIds, batch => {
    onDelete?.();
    return documentClass.deleteDocuments(batch, { pack: pack.collection });
  }, progress, "Deleting documents");
}

export async function deleteExistingPackFolders(pack, progress, onDelete) {
  const folderClass = getFolderDocumentClass();
  if (!folderClass?.deleteDocuments) return [];

  const existingFolderIds = Array.from(getPackFolderIds(pack));
  if (!existingFolderIds.length) return [];
  return runProgressBatches(existingFolderIds, batch => {
    onDelete?.();
    return folderClass.deleteDocuments(batch, { pack: pack.collection });
  }, progress, "Deleting folders", "folders");
}

export async function importFoldersToPack(pack, folders, { mode = "upsert", preserveIds = true, targetFolderId = null, progress } = {}) {
  const idMap = new Map();
  const createdIds = [];
  const targetId = normalizeFolderReference(targetFolderId);

  if (!folders?.length) return { created: 0, updated: 0, deleted: 0, skipped: 0, idMap, createdIds };

  const folderClass = getFolderDocumentClass();
  if (!folderClass?.createDocuments) throw new Error(t("Validation.FolderClassMissing"));

  const existingIds = getPackFolderIds(pack);
  const importedFolderIds = new Set(folders.map(folder => documentIdOf(folder)).filter(Boolean));
  const preparedFolders = prepareFolderQueue(folders, pack, { preserveIds });

  let created = 0;
  let updated = 0;
  let skipped = 0;

  for (const [index, prepared] of preparedFolders.entries()) {
    await progress?.checkpoint("Processing folders", index, preparedFolders.length, "folders");
    const { oldId, parentOldId } = prepared;
    const data = deepClone(prepared.data);

    if (parentOldId) {
      const mappedParentId = idMap.get(parentOldId);
      if (mappedParentId) data.folder = mappedParentId;
      else if (targetId && !importedFolderIds.has(parentOldId)) data.folder = targetId;
      else data.folder = existingIds.has(parentOldId) ? parentOldId : (targetId ?? null);
    } else {
      data.folder = targetId ?? null;
    }

    const action = importAction(oldId, existingIds, mode, preserveIds);
    if (action !== "created") {
      data._id = oldId;
      idMap.set(oldId, oldId);

      if (action === "skipped") {
        skipped += 1;
        continue;
      }

      const result = await folderClass.updateDocuments([data], { pack: pack.collection });
      updated += result?.length ?? 0;
      continue;
    }

    if (!preserveIds) delete data._id;

    const result = await folderClass.createDocuments([data], getPackCreateOptions(pack, { keepId: preserveIds }));
    const createdId = documentIdOf(result?.[0]);
    if (result?.length !== 1 || !createdId || (preserveIds && oldId && createdId !== oldId)) {
      throw new Error(t("Validation.FolderCreationFailed", { folder: getFolderName(data) }));
    }
    createdIds.push(createdId);
    created += 1;
    if (oldId) idMap.set(oldId, createdId);
  }

  await progress?.checkpoint("Processing folders", preparedFolders.length, preparedFolders.length, "folders");
  return { created, updated, deleted: 0, skipped, idMap, createdIds };
}

async function createVerifiedDocuments(pack, documentClass, entries, progress) {
  // Both preserved and freshly planned root IDs must be used; embedded UUID tails keep their IDs.
  const options = { ...getPackCreateOptions(pack, { keepId: true }), keepEmbeddedIds: true };
  return runProgressBatches(entries, async batch => {
    const expected = batch.map(documentIdOf);
    const result = await documentClass.createDocuments(batch, options);
    const actual = (result ?? []).map(documentIdOf);
    // Raw imports may lack IDs. Foundry must still return one unique ID per source.
    verifyIds(expected, actual, t("Import.CreatedDocuments"), { allowGenerated: true });
    return result;
  }, progress, "Creating documents");
}

async function capturePackRecoverySnapshot(pack, progress) {
  await progress.checkpoint("Reading original pack");
  const documents = await pack.getDocuments();
  progress.check();
  const entries = await runProgressBatches(documents, batch => batch.map(getDocumentSource).filter(Boolean),
    progress, "Preparing recovery backup");
  const folders = getPackFoldersSource(pack);
  await verifyPackContents(pack, entries.map(documentIdOf), folders.map(documentIdOf));
  progress.check();
  const payload = buildExportPayload(pack, entries, folders, { scope: "pre-replace-recovery" });
  const filename = await saveExportPayload(payload, pack, { prefix: "pre-replace-recovery" });
  return { entries, folders, payload, filename };
}

function cleanRecoveryDocumentData(input) {
  const data = deepClone(input);
  delete data._key;
  delete data.pack;
  delete data.compendium;
  delete data.uuid;
  if (!data._id && data.id) data._id = data.id;
  delete data.id;
  data.folder = normalizeFolderReference(data.folder);
  return data;
}

async function restorePackRecoverySnapshot(pack, snapshot, documentClass) {
  if (!snapshot) return false;

  try {
    await deleteExistingPackDocuments(pack, documentClass);
    await deleteExistingPackFolders(pack);

    if (snapshot.folders?.length) {
      await importFoldersToPack(pack, snapshot.folders, { mode: "upsert", preserveIds: true });
    }

    const entries = (snapshot.entries ?? []).map(cleanRecoveryDocumentData);
    await createVerifiedDocuments(pack, documentClass, entries);
    await verifyPackContents(pack, snapshot.entries.map(documentIdOf), snapshot.folders.map(documentIdOf));
    notifyInfo(t("Notifications.Restored", { pack: pack.title }));
    return true;
  } catch (rollbackError) {
    console.error(`${MODULE_ID} v${getModuleVersion()} | Automatic rollback failed`, rollbackError);
    error(t("Notifications.RollbackFailed", { pack: pack.title }), rollbackError);
    return false;
  }
}

export async function executePackImport(pack, plan, options, progress) {
  const { mode, preserveFolderIds, targetFolderId, targetFolder, folders, documentClass, entries, documentIdMap } = plan;
  let { preserveFolders } = plan;

  await progress.checkpoint("Preparing import");
  const writeSession = await beginPackWriteSession(pack, plan.approval ?? options, progress);
  if (!writeSession) return null;

  let recoverySnapshot = null;
  let replaceWriteStarted = false;

  try {
    progress.check();
    notifyInfo(targetFolder
      ? t("Import.StartFolder", { count: entries.length, folder: getFolderName(targetFolder), pack: pack.title })
      : t("Import.StartPack", { count: entries.length, pack: pack.title }));

    let folderStats = { created: 0, updated: 0, deleted: 0, skipped: 0, idMap: new Map(), createdIds: [] };
    let preDeletedFolderCount = 0;

    if (mode === "replace") {
      recoverySnapshot = await capturePackRecoverySnapshot(pack, progress);
      progress.check();
      notifyInfo(t("Notifications.RecoverySaved", { pack: pack.title }));

      // Cancelling before the first deletion must not trigger destructive rollback.
      const markWrite = () => { replaceWriteStarted = true; };
      const deleted = await deleteExistingPackDocuments(pack, documentClass, progress, markWrite);
      preDeletedFolderCount = (await deleteExistingPackFolders(pack, progress, markWrite)).length;
      await verifyPackContents(pack, [], []);
      progress.check();
      markWrite(); // Empty destinations also need recovery if creation fails.
      notifyInfo(t("Notifications.DeletedContents", { documents: deleted.length, preDeletedFolderCount, pack: pack.title }));
    }

    if (folders.length) {
      try {
        folderStats = await importFoldersToPack(pack, folders, {
          mode: mode === "replace" ? "upsert" : mode,
          preserveIds: preserveFolderIds,
          targetFolderId,
          progress
        });
      } catch (err) {
        if (mode === "replace" || err instanceof OperationCancelled) throw err;
        preserveFolders = false;
        console.warn(`${MODULE_ID} v${getModuleVersion()} | Folder import failed. Documents will be imported without folder assignments.`, err);
        warn(t("Notifications.FolderImportFailed"));
      }
    }

    const cleanedEntries = entries.map(entry => rewriteEntryFolderReference(entry, folderStats.idMap, { preserveFolders, targetFolderId }));

    let created = [];
    let updated = [];
    let skipped = 0;

    if (mode === "replace" || mode === "new") {
      created = await createVerifiedDocuments(pack, documentClass, cleanedEntries, progress);
    } else {
      const existingIds = await getPackIndexIds(pack);
      const creates = [];
      const updates = [];

      for (const entry of cleanedEntries) {
        const action = importAction(documentIdOf(entry), existingIds, mode);
        if (action === "skipped") skipped++;
        else if (action === "updated") updates.push(entry);
        else creates.push(entry);
      }

      created = await createVerifiedDocuments(pack, documentClass, creates, progress);
      updated = await runProgressBatches(updates, batch => documentClass.updateDocuments(batch, { pack: pack.collection }), progress, "Updating documents");
    }

    if (mode === "replace") {
      await progress.checkpoint("Verifying replacement");
      await verifyPackContents(pack, created.map(documentIdOf), folderStats.createdIds);
      progress.check();
      // Rendering or notification errors must not undo a verified replacement.
      replaceWriteStarted = false;
    } else {
      await pack.getIndex();
      progress.check();
    }
    pack.render?.({ force: false });
    ui.compendium?.render?.({ force: false });

    const result = {
      pack: pack.collection,
      mode,
      schema: plan.schema,
      targetFolder: targetFolderId,
      created: created.length,
      updated: updated.length,
      skipped,
      recoveryBackup: recoverySnapshot?.filename ?? null,
      references: {
        remappedDocumentIds: Array.from(documentIdMap.entries()).filter(([oldId, newId]) => oldId && newId && oldId !== newId).length,
        crossPackPlanSize: plan.referencePlanSize
      },
      folders: {
        created: folderStats.created,
        updated: folderStats.updated,
        deleted: preDeletedFolderCount,
        skipped: folderStats.skipped
      }
    };

    notifyInfo(t("Import.Complete", {
      created: result.created, updated: result.updated, skipped,
      foldersCreated: result.folders.created, foldersUpdated: result.folders.updated,
      references: result.references.remappedDocumentIds
    }));
    globalThis.Hooks?.callAll?.(`${MODULE_ID}.importPack`, pack, result);
    return result;
  } catch (err) {
    if (mode === "replace" && replaceWriteStarted && recoverySnapshot) {
      progress.recovering();
      warn(t(err instanceof OperationCancelled ? "Import.RollbackCancelled" : "Import.RollbackFailed", { pack: pack.title }));
      const restored = await restorePackRecoverySnapshot(pack, recoverySnapshot, documentClass);
      if (!restored && err instanceof OperationCancelled) {
        throw new Error(t("Validation.RestoreCancelledFailed"), { cause: err });
      }
    } else if (err instanceof OperationCancelled && mode !== "replace") {
      err.message += " " + t("Import.AnyCompletedWritesWereKept");
    }

    throw err;
  } finally {
    await restorePackWriteSession(pack, writeSession);
  }
}

export async function createPlannedCompendium(target, targetFolder) {
  const pack = await getCompendiumCollectionClass().createCompendium(target.metadata);
  if (targetFolder && typeof pack?.setFolder === "function") await pack.setFolder(targetFolder);
  ui.compendium?.render?.({ force: false });
  return pack;
}

export async function executeDirectoryImport(directoryPlan, folderId, matched, options, progress) {
  const { pairs, skipped, referencePlanSize } = directoryPlan;

  const results = [];
  const failed = [];
  const cancelled = [];
  let createdPacks = 0;
  let active;
  try {
    // Resolve every planned collection before writing any cross-pack references.
    for (const pair of pairs) {
      if (!pair.missing) continue;
      active = pair.target.collection;
      progress.context = active;
      await progress.checkpoint("Creating packs", createdPacks, pairs.length - matched, "packs");
      const pack = await createPlannedCompendium(pair.target, folderId);
      if (pack) createdPacks++;
      if (pack?.collection !== active || pack.documentName !== pair.target.documentName) {
        throw new Error(t("Validation.UnexpectedPack", { active }));
      }
      pair.target = pack;
      pair.plan.documentClass = getDocumentClassForPack(pack);
      await progress.checkpoint("Creating packs", createdPacks, pairs.length - matched, "packs");
    }

    for (const [index, { target, plan }] of pairs.entries()) {
      active = target.collection;
      progress.setPackContext(index + 1, pairs.length, active);
      const result = await executePackImport(target, plan, options, progress);
      if (!result) {
        cancelled.push(active);
        break;
      }
      results.push(result);
    }
  } catch (err) {
    if (err instanceof OperationCancelled) {
      cancelled.push(active);
      warn(err.message);
    } else {
      failed.push(active);
      error(t("Notifications.DirectoryStopped", { active, message: err.message }), err);
    }
  }

  const finished = new Set([...results.map(result => result.pack), ...failed, ...cancelled]);
  const notStarted = pairs.map(pair => pair.target.collection).filter(id => !finished.has(id));
  const incomplete = failed.length || cancelled.length;
  const summary = t("Import.DirectorySummary", {
    imported: results.length, created: createdPacks, skipped: skipped.length,
    failed: failed.length, cancelled: cancelled.length, notStarted: notStarted.length
  });
  if (incomplete) warn(t("Notifications.FolderImportStopped", { summary }));
  else notifyInfo(t("Notifications.FolderImportComplete", { summary }));
  ui.compendium?.render?.({ force: false });
  return {
    folder: folderId, importedPacks: results.length, createdPacks, skippedPacks: skipped.length,
    skipped, failed, cancelled, notStarted, referencePlanSize, results
  };
}

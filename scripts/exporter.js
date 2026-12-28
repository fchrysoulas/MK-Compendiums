import { t } from "./i18n.js";
import { MODULE_ID, getModuleVersion, EXPORT_SCHEMA } from './constants.js';
import { confirmDialog } from './dialogs.js';
import { OperationCancelled, OperationProgress, runProgressBatches, withProgress } from './progress.js';
import {
  buildExporterMetadata,
  collectPackFolderTree,
  documentIdOf,
  error,
  escapeHtml,
  getDirectoryFolderDataFromElement,
  getDocumentFolderIdFromSource,
  getDocumentSource,
  getFolderName,
  getPackFoldersSource,
  getPackFoldersSubsetSource,
  getPackIdsFromDirectoryFolderElement,
  getPackMetadata,
  notifyInfo,
  resolveFolderInPack,
  resolvePack,
  slugifyFilePart,
  verifyPackContents,
  warn
} from './utils.js';

export function buildExportPayload(pack, entries, folders, { scope = "pack", rootFolder = null } = {}) {
  const exportedAt = new Date().toISOString();

  return {
    schema: EXPORT_SCHEMA,
    exportedWith: {
      moduleId: MODULE_ID,
      moduleTitle: "MK-Compendiums",
      moduleVersion: getModuleVersion()
    },
    exportedVersion: getModuleVersion(),
    exportedAt,
    exportScope: scope,
    exporter: buildExporterMetadata(exportedAt, scope),
    pack: getPackMetadata(pack, { rootFolder }),
    folders,
    count: entries.length,
    entries
  };
}

export function buildCompendiumDirectoryFolderExportPayload(folder, packs) {
  const exportedAt = new Date().toISOString();
  const folderId = documentIdOf(folder) ?? null;
  const folderName = getFolderName(folder);
  const documentCount = packs.reduce((total, packExport) => total + (packExport.count ?? 0), 0);
  const folderCount = packs.reduce((total, packExport) => total + (packExport.folders?.length ?? 0), 0);

  return {
    schema: EXPORT_SCHEMA,
    exportedWith: {
      moduleId: MODULE_ID,
      moduleTitle: "MK-Compendiums",
      moduleVersion: getModuleVersion()
    },
    exportedVersion: getModuleVersion(),
    exportedAt,
    exportScope: "compendium-directory-folder",
    exporter: buildExporterMetadata(exportedAt, "compendium-directory-folder"),
    compendiumFolder: {
      id: folderId,
      name: folderName,
      packCount: packs.length,
      documentCount,
      folderCount
    },
    packCount: packs.length,
    count: documentCount,
    folderCount,
    packs
  };
}

export async function saveExportPayload(payload, pack, { folder = null, prefix = "" } = {}) {
  const packId = pack.collection ?? pack.metadata?.id ?? pack.metadata?.name ?? "unknown-pack";
  const scopePart = folder ? `folder-${slugifyFilePart(getFolderName(folder))}` : "pack";
  const prefixPart = prefix ? `${slugifyFilePart(prefix)}-` : "";
  const filename = `${prefixPart}${slugifyFilePart(game.world?.id)}-${slugifyFilePart(packId)}-${scopePart}-mk-compendiums-v${getModuleVersion()}.json`;

  const save = foundry.utils?.saveDataToFile ?? globalThis.saveDataToFile;
  await save(JSON.stringify(payload, null, 2), "application/json", filename);
  return filename;
}

export function saveCompendiumDirectoryFolderExportPayload(payload, folder) {
  const folderName = getFolderName(folder);
  const filename = `${slugifyFilePart(game.world?.id)}-compendium-folder-${slugifyFilePart(folderName)}-mk-compendiums-v${getModuleVersion()}.json`;

  saveDataToFile(JSON.stringify(payload, null, 2), "application/json", filename);
  return filename;
}

export function packHasDocumentExportApi(pack) {
  return !!pack && typeof pack.getDocuments === "function";
}

function checkExportAccess() {
  if (!game.user?.isGM) throw new OperationCancelled(t("Validation.GMAccessLost"));
}

async function collectExportEntries(pack, progress, folderIds = null) {
  await progress?.checkpoint("Reading pack");
  checkExportAccess();
  const documents = await pack.getDocuments();
  progress?.check();
  return runProgressBatches(documents, batch => {
    const entries = batch.map(getDocumentSource).filter(Boolean);
    return folderIds ? entries.filter(entry => folderIds.has(getDocumentFolderIdFromSource(entry))) : entries;
  }, progress, "Preparing export");
}

export async function getPackExportBlock(pack, progress) {
  if (!packHasDocumentExportApi(pack)) return null;

  const entries = await collectExportEntries(pack, progress);
  const folders = getPackFoldersSource(pack);

  return {
    pack: getPackMetadata(pack),
    folders,
    count: entries.length,
    entries
  };
}

// One pack at a time: do not retain all document payloads in the macro result.
async function backupPack(target, prefix, progress) {
  const pack = resolvePack(target);
  if (!packHasDocumentExportApi(pack)) throw new Error(t("Validation.PackUnavailable"));
  const entries = await collectExportEntries(pack, progress);
  checkExportAccess();
  const folders = getPackFoldersSource(pack);
  if (typeof pack.getIndex === "function") {
    await verifyPackContents(pack, entries.map(documentIdOf), folders.map(documentIdOf));
  }
  await progress.checkpoint("Requesting backup download");
  checkExportAccess();
  const payload = buildExportPayload(pack, entries, folders);
  const filename = await saveExportPayload(payload, pack, { prefix });
  // Foundry requests a browser download; it cannot confirm the file reached disk.
  return { status: "requested", filename, documents: entries.length, folders: folders.length };
}

export async function backupPacks(packIdsOrPacks, options = {}) {
  if (!game.user?.isGM) {
    warn(t("Notifications.GmBackup"));
    return null;
  }
  if (!Array.isArray(packIdsOrPacks) || !packIdsOrPacks.length) {
    warn(t("Notifications.SelectBackupPack"));
    return null;
  }

  const selected = new Map();
  for (const target of packIdsOrPacks) {
    const rawId = typeof target === "string" ? target : target?.collection;
    const id = typeof rawId === "string" ? rawId.trim() : "";
    if (!selected.has(id)) selected.set(id, typeof target === "string" ? id : target);
  }
  const startedAt = new Date().toISOString();
  const timestamp = startedAt.replaceAll(":", "-");
  const results = [...selected.keys()].map(packId => ({ packId, status: "notStarted" }));
  const progress = new OperationProgress(t("Progress.CompendiumBackup"), options);
  let cancelled = false;
  try {
    for (const [index, result] of results.entries()) {
      const { packId } = result;
      progress.setPackContext(index + 1, results.length, packId);
      try {
        progress.check();
        checkExportAccess();
        if (!packId) throw new Error(t("Validation.MissingCompendiumCollectionID"));
        const prefix = `backup-${timestamp}-${index + 1}`;
        Object.assign(result, await backupPack(selected.get(packId), prefix, progress));
      } catch (err) {
        if (err instanceof OperationCancelled) {
          cancelled = true;
          result.status = "cancelled";
          result.error = err.message;
          break;
        }
        result.status = "failed";
        result.error = err?.message ?? String(err);
      }
    }
  } finally {
    progress.close();
  }

  const requested = results.filter(result => result.status === "requested").length;
  const failed = results.filter(result => result.status === "failed").length;
  const message = t(cancelled ? "Export.BackupCancelled" : "Export.BackupSummary", { requested, total: results.length, failed });
  if (cancelled || failed) warn(message);
  else notifyInfo(message);
  return { startedAt, requested, failed, cancelled, results };
}

export async function confirmExportAction({ title = t("Export.ConfirmExport"), message = t("Export.ConfirmQuestion") } = {}) {
  return confirmDialog({
    title,
    content: `<p>${escapeHtml(message)}</p>`,
    yesLabel: t("Common.Export"),
    noLabel: t("Common.Cancel"),
    yesIcon: "fa-solid fa-file-export",
    noIcon: "fa-solid fa-xmark",
    defaultYes: true
  });
}

export async function exportCompendiumDirectoryFolderToJson(element, options = {}) {
  if (!game.user?.isGM) {
    warn(t("Notifications.GmExportFolders"));
    return null;
  }

  const folder = getDirectoryFolderDataFromElement(element);
  const folderName = getFolderName(folder);
  const packIds = getPackIdsFromDirectoryFolderElement(element);

  if (!packIds.length) {
    warn(t("Notifications.DirectoryEmpty", { folderName }));
    return null;
  }

  try {
    if (options.signal?.aborted || !await confirmExportAction({
      title: t("Export.ExportCompendiumDirectoryFolder"),
      message: t("Export.ConfirmDirectory", { folder: folderName, count: packIds.length })
    })) return null;

    return await withProgress(t("Progress.FolderExport"), options, async progress => {
      const packs = [];
      for (const [index, packId] of packIds.entries()) {
        const pack = resolvePack(packId);
        if (!packHasDocumentExportApi(pack)) continue;
        progress.setPackContext(index + 1, packIds.length, pack.title ?? packId);
        const packExport = await getPackExportBlock(pack, progress);
        if (packExport) packs.push(packExport);
      }

      if (!packs.length) {
        warn(t("Notifications.NoExportablePacks", { folderName }));
        return null;
      }
      progress.context = folderName;
      await progress.checkpoint("Preparing download", packIds.length, packIds.length, "packs checked");
      const payload = buildCompendiumDirectoryFolderExportPayload(folder, packs);
      saveCompendiumDirectoryFolderExportPayload(payload, folder);
      notifyInfo(t("Notifications.DirectoryExported", { documents: payload.count, packs: payload.packCount, folderName }));
      return payload;
    });
  } catch (err) {
    error(t("Notifications.DirectoryExportFailed", { folderName }), err);
    return null;
  }
}

export async function exportPackToJson(packIdOrPack, options = {}) {
  if (!game.user?.isGM) {
    warn(t("Notifications.GmExportPacks"));
    return null;
  }
  const pack = resolvePack(packIdOrPack);

  if (!pack || !packHasDocumentExportApi(pack)) {
    warn(t("Validation.PackUnavailable"));
    return null;
  }

  try {
    const title = pack.title ?? pack.metadata?.label ?? pack.collection ?? t("Common.Compendium");

    return await withProgress(t("Progress.PackExport"), options, async progress => {
      progress.context = title;
      const entries = await collectExportEntries(pack, progress);
      const folders = getPackFoldersSource(pack);
      const payload = buildExportPayload(pack, entries, folders, { scope: "pack" });
      progress.check();
      await saveExportPayload(payload, pack);
      notifyInfo(t("Notifications.PackExported", { documents: entries.length, folders: folders.length, title }));
      return payload;
    });
  } catch (err) {
    error(t("Notifications.PackExportFailed", { pack: pack.title ?? pack.collection ?? "unknown" }), err);
    return null;
  }
}

export async function exportPackFolderToJson(packIdOrPack, folderIdOrFolder, options = {}) {
  if (!game.user?.isGM) {
    warn(t("Notifications.GmExportFolders"));
    return null;
  }
  const pack = resolvePack(packIdOrPack);

  if (!pack || !packHasDocumentExportApi(pack)) {
    warn(t("Validation.PackUnavailable"));
    return null;
  }

  const folder = resolveFolderInPack(pack, folderIdOrFolder);

  if (!folder) {
    warn(t("Notifications.CompendiumFolderNotFound"));
    return null;
  }

  try {
    const folderId = documentIdOf(folder);
    const folderName = getFolderName(folder);
    const title = pack.title ?? pack.metadata?.label ?? pack.collection ?? t("Common.Compendium");

    return await withProgress(t("Progress.FolderExport"), options, async progress => {
      progress.context = `${title} / ${folderName}`;
      const folderIds = collectPackFolderTree(pack, folderId);
      const entries = await collectExportEntries(pack, progress, folderIds);
      const folders = getPackFoldersSubsetSource(pack, folderIds);
      const payload = buildExportPayload(pack, entries, folders, {
        scope: "folder",
        rootFolder: { id: folderId, name: folderName, folderCount: folders.length, documentCount: entries.length }
      });
      progress.check();
      await saveExportPayload(payload, pack, { folder });
      notifyInfo(t("Notifications.FolderExported", { documents: entries.length, folders: folders.length, folderName }));
      return payload;
    });
  } catch (err) {
    error(t("Notifications.FolderExportFailed", { folder: getFolderName(folder) }), err);
    return null;
  }
}

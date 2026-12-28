import { t } from "./i18n.js";
import { waitFormDialog } from './dialogs.js';
import { importPreviewHtml } from './import-preview.js';
import { OperationCancelled, withProgress } from './progress.js';
import {
  documentIdOf,
  error,
  getDirectoryFolderDataFromElement,
  getFolderName,
  getPackIdsFromDirectoryFolderElement,
  normalizeImportPayload,
  normalizeDirectoryImportPayload,
  resolveFolderInPack,
  resolvePack,
  verifyPackContents,
  warn
} from './utils.js';
import { planDirectoryImport, planWorldCompendium, preparePackImport, previewImport } from './import-plan.js';
import { createPlannedCompendium, executeDirectoryImport, executePackImport } from './import-write.js';
import {
  confirmImportAction, confirmPackWrite, confirmReplaceDirectoryPacks, confirmReplacePack,
  getDirectoryImportDialogContent, getImportDialogContent
} from './import-dialogs.js';

// Preserve existing imports for callers of the original helper exports.
export { prepareFolderQueue, rewriteEntryFolderReference } from './import-plan.js';
export { deleteExistingPackDocuments, deleteExistingPackFolders, importFoldersToPack } from './import-write.js';
export { confirmImportAction, confirmReplaceDirectoryPacks, confirmReplacePack, getDirectoryImportDialogContent, getImportDialogContent };

async function approvePreview(pairs, preview, options, progress, directoryElement = null) {
  if (!await confirmImportAction({ title: t("Import.PreviewCompendiumImport"), content: importPreviewHtml(preview) })) return false;
  progress.check();
  if (preview.mode === "replace") {
    const matched = pairs.filter(pair => !pair.missing);
    if (matched.length) {
      const approved = directoryElement
        ? await confirmReplaceDirectoryPacks(getDirectoryFolderDataFromElement(directoryElement), matched.length)
        : await confirmReplacePack(matched[0].target);
      if (!approved) return false;
    }
  }
  // Collect every permission before creating even the first missing directory pack.
  for (const { target, plan, missing } of pairs) {
    progress.check();
    if (missing) continue;
    plan.approval = await confirmPackWrite(target, options, progress);
    if (!plan.approval) return false;
  }
  const available = directoryElement && new Set(getPackIdsFromDirectoryFolderElement(directoryElement));
  for (const { target, plan, missing } of pairs) {
    progress.check();
    if (missing) {
      if (game.packs.get(target.collection)) throw new Error(t("Validation.DestinationExists", { pack: target.collection }));
      continue;
    }
    if (available && (!available.has(target.collection) || game.packs.get(target.collection) !== target)) {
      throw new Error(t("Validation.DestinationChanged", { pack: target.collection }));
    }
    const { documents, folders } = plan.previewIds;
    await verifyPackContents(target, [...documents], [...folders]);
    progress.check();
  }
  return true;
}

export async function importPackFromPayload(packIdOrPack, jsonTextOrPayload, options = {}) {
  if (!game.user?.isGM) {
    warn(t("Notifications.GmImportPacks"));
    return null;
  }
  const pack = resolvePack(packIdOrPack);
  if (!pack) {
    warn(t("Notifications.CompendiumPackNotFound"));
    return null;
  }

  return withProgress(t("Progress.PackImport"), options, progress => importSinglePack(pack, jsonTextOrPayload, options, progress));
}

async function importSinglePack(pack, jsonTextOrPayload, options, progress) {
  progress.context = pack.title ?? pack.collection;
  let plan;
  try {
    plan = await preparePackImport(pack, normalizeImportPayload(jsonTextOrPayload), options, progress);
    if (options.previewOnly || options.confirmPreview) {
      const pairs = [{ target: pack, plan }];
      const preview = await previewImport(pairs, [], null, options, progress);
      if (options.previewOnly) return preview;
      if (!await approvePreview(pairs, preview, options, progress)) return null;
    }
  } catch (err) {
    if (err instanceof OperationCancelled) throw err;
    error(t("Notifications.PreflightFailed", { pack: pack.title ?? pack.collection, message: err.message }), err);
    return null;
  }
  try {
    return await executePackImport(pack, plan, options, progress);
  } catch (err) {
    if (err instanceof OperationCancelled) throw err;
    error(t("Notifications.PackImportFailed", { pack: pack.title ?? pack.collection ?? "unknown" }), err);
    return null;
  }
}

function readPackImportForm(form) {
  if (!form) return null;
  const formData = new FormData(form);
  return {
    file: form.querySelector?.('input[name="jsonFile"]')?.files?.[0] ?? null,
    mode: String(formData.get("mode") ?? "upsert"),
    preserveFolders: formData.get("preserveFolders") === "on",
    allowTypeMismatch: formData.get("allowTypeMismatch") === "on"
  };
}

export async function openImportDialog(packIdOrPack, { targetFolderId = null } = {}) {
  if (!game.user?.isGM) {
    warn(t("Notifications.GmImportPacks"));
    return null;
  }
  const pack = resolvePack(packIdOrPack);
  if (!pack) {
    warn(t("Notifications.CompendiumPackNotFound"));
    return null;
  }

  const targetFolder = targetFolderId ? resolveFolderInPack(pack, targetFolderId) : null;
  if (targetFolderId && !targetFolder) {
    warn(t("Validation.TargetCompendiumFolderNotFound"));
    return null;
  }

  const formResult = await waitFormDialog({
    title: targetFolder ? t("Import.FolderTitle", { folder: getFolderName(targetFolder) }) : t("Import.IntoPack", { pack: pack.title ?? pack.collection }),
    content: getImportDialogContent(pack, { targetFolder }),
    submitLabel: t("Import.PreviewImport"),
    submitIcon: "fa-solid fa-magnifying-glass",
    getResult: readPackImportForm
  });

  if (!formResult) return null;
  if (!formResult.file) {
    warn(t("Notifications.ChooseFile"));
    return null;
  }

  let payload;
  try {
    payload = normalizeImportPayload(await formResult.file.text());
  } catch (err) {
    error(t("Notifications.InvalidPackFile"), err);
    return null;
  }

  return importPackFromPayload(pack, payload, {
    confirmPreview: true,
    mode: formResult.mode,
    preserveFolders: formResult.preserveFolders,
    allowTypeMismatch: formResult.allowTypeMismatch,
    preserveIds: formResult.mode !== "new",
    preserveFolderIds: formResult.mode !== "new",
    targetFolderId
  });
}

export async function createWorldCompendiumForExportBlock(packExport, targetFolder) {
  if (!game.user?.isGM) {
    warn(t("Notifications.GmCreatePacks"));
    return null;
  }
  return createPlannedCompendium(planWorldCompendium(packExport), targetFolder);
}

export async function importCompendiumDirectoryFolderFromPayload(element, jsonTextOrPayload, options = {}) {
  if (!game.user?.isGM) {
    warn(t("Notifications.GmImportFolders"));
    return null;
  }

  return withProgress(t("Progress.DirectoryImport"), options, progress => importDirectory(element, jsonTextOrPayload, options, progress));
}

async function importDirectory(element, jsonTextOrPayload, options, progress) {
  const folder = getDirectoryFolderDataFromElement(element);
  const folderId = documentIdOf(folder);
  let directoryPlan;
  try {
    directoryPlan = await planDirectoryImport(normalizeDirectoryImportPayload(jsonTextOrPayload),
      getPackIdsFromDirectoryFolderElement(element), folderId, options, progress);
    if (options.previewOnly || options.confirmPreview) {
      const { pairs, skipped } = directoryPlan;
      const preview = await previewImport(pairs, skipped, folder, options, progress);
      if (options.previewOnly) return preview;
      if (!await approvePreview(pairs, preview, options, progress, element)) return null;
    }
  } catch (err) {
    if (err instanceof OperationCancelled) throw err;
    error(t("Notifications.DirectoryPreflightFailed", { message: err.message }), err);
    return null;
  }

  const { pairs } = directoryPlan;
  const matched = pairs.filter(pair => !pair.missing).length;
  if (!options.confirmPreview && options.mode === "replace" && matched && !await confirmReplaceDirectoryPacks(folder, matched)) return null;
  return executeDirectoryImport(directoryPlan, folderId, matched, options, progress);
}

function readDirectoryImportForm(form) {
  if (!form) return null;
  const formData = new FormData(form);
  return {
    file: form.querySelector?.('input[name="jsonFile"]')?.files?.[0] ?? null,
    mode: String(formData.get("mode") ?? "upsert"),
    preserveFolders: formData.get("preserveFolders") === "on",
    allowTypeMismatch: formData.get("allowTypeMismatch") === "on",
    createMissingPacks: formData.get("createMissingPacks") === "on"
  };
}

export async function openCompendiumDirectoryFolderImportDialog(element) {
  if (!game.user?.isGM) {
    warn(t("Notifications.GmImportFolders"));
    return null;
  }

  const folder = getDirectoryFolderDataFromElement(element);
  const formResult = await waitFormDialog({
    title: t("Import.IntoDirectory", { folder: getFolderName(folder) }),
    content: getDirectoryImportDialogContent(folder),
    submitLabel: t("Import.PreviewImport"),
    submitIcon: "fa-solid fa-magnifying-glass",
    getResult: readDirectoryImportForm
  });

  if (!formResult) return null;
  if (!formResult.file) {
    warn(t("Notifications.ChooseFile"));
    return null;
  }

  let payload;
  try {
    payload = normalizeDirectoryImportPayload(await formResult.file.text());
  } catch (err) {
    error(t("Notifications.InvalidDirectoryFile"), err);
    return null;
  }

  return importCompendiumDirectoryFolderFromPayload(element, payload, {
    confirmPreview: true,
    mode: formResult.mode,
    preserveFolders: formResult.preserveFolders,
    allowTypeMismatch: formResult.allowTypeMismatch,
    createMissingPacks: formResult.createMissingPacks,
    preserveIds: formResult.mode !== "new",
    preserveFolderIds: formResult.mode !== "new"
  });
}

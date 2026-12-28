import { t, th } from "./i18n.js";
import { confirmDialog } from './dialogs.js';
import { escapeHtml, getFolderName, getPackPackageName } from './utils.js';
import { isWorldPack } from './import-plan.js';

export async function confirmPackWrite(pack, { packageWriteConfirmed = false, unlockConfirmed = false }, progress) {
  const packageOwned = !isWorldPack(pack);
  const packageName = getPackPackageName(pack);

  if (packageOwned && !packageWriteConfirmed) {
    const approved = await confirmDialog({
      title: t("Import.ModifyPackageCompendium"),
      content: `
        <p>${th("Import.PackageWarning", { pack: pack.title ?? pack.collection, packageName })}</p>
        <p>${th("Import.PackageRisk")}</p>
        <p>${th("Import.ContinueWithThisImport")}</p>
      `,
      yesLabel: t("Common.Continue"),
      noLabel: t("Common.Cancel"),
      yesIcon: "fa-solid fa-triangle-exclamation",
      defaultYes: false
    });
    if (!approved) return null;
    progress.check();
  }

  if (pack.locked && !unlockConfirmed) {
    unlockConfirmed = await confirmDialog({
      title: t("Import.TemporarilyUnlockCompendium"),
      content: `
        <p>${th("Import.Locked", { pack: pack.title ?? pack.collection })}</p>
        <p>${th("Import.UnlockHelp")}</p>
      `,
      yesLabel: t("Import.UnlockImport"),
      noLabel: t("Common.Cancel"),
      yesIcon: "fa-solid fa-lock-open",
      defaultYes: false
    });
    if (!unlockConfirmed) return null;
  }
  progress.check();
  return { packageWriteConfirmed: packageOwned, unlockConfirmed };
}

export function getImportDialogContent(pack, { targetFolder = null } = {}) {
  const targetPackName = escapeHtml(pack.title ?? pack.collection);
  const folderNote = targetFolder ? `<p><strong>${th("Import.TargetFolder")}</strong> ${escapeHtml(getFolderName(targetFolder))}</p>` : "";
  const replaceOption = targetFolder ? "" : `<option value="replace">${th("Import.ReplaceOption")}</option>`;
  const folderHelp = targetFolder
    ? th("Import.FolderHelp")
    : th("Import.PreserveHelp");

  return `
    <form class="mk-compendiums-import-form">
      <p><strong>${th("Import.TargetPack")}</strong> ${targetPackName}</p>
      ${folderNote}
      <div class="form-group">
        <label>${th("Import.JSONFile")}</label>
        <input type="file" name="jsonFile" accept="application/json,.json" required />
      </div>
      <div class="form-group">
        <label>${th("Import.ImportMode")}</label>
        <select name="mode">
          <option value="upsert" selected>${th("Import.UpsertOption")}</option>
          <option value="add">${th("Import.AddOption")}</option>
          <option value="new">${th("Import.NewOption")}</option>
          ${replaceOption}
        </select>
      </div>
      <div class="form-group">
        <label><input type="checkbox" name="preserveFolders" checked /> ${th("Import.PreserveFolders")}</label>
      </div>
      <div class="form-group">
        <label><input type="checkbox" name="allowTypeMismatch" /> ${th("Import.AllowMismatch")}</label>
      </div>
      <p class="notes">
        ${th("Import.ModeHint")}
        ${th("Import.RecoveryHint")}
        ${folderHelp}
      </p>
    </form>
  `;
}

export async function confirmImportAction({ title = t("Import.ConfirmImport"), content = `<p>${th("Import.ImportQuestion")}</p>` } = {}) {
  return confirmDialog({
    title,
    content,
    yesLabel: t("Common.Import"),
    noLabel: t("Common.Cancel"),
    yesIcon: "fa-solid fa-file-import",
    defaultYes: false
  });
}

export async function confirmReplacePack(pack) {
  return confirmDialog({
    title: t("Import.ReplaceCompendiumPack"),
    content: `
      <p>${th("Import.ReplaceQuestion", { pack: pack.title ?? pack.collection })}</p>
      <p>${th("Import.RecoveryNotice")}</p>
    `,
    yesLabel: t("Import.ReplacePack"),
    noLabel: t("Common.Cancel"),
    yesIcon: "fa-solid fa-rotate",
    defaultYes: false
  });
}

export function getDirectoryImportDialogContent(folder) {
  const folderName = escapeHtml(getFolderName(folder));

  return `
    <form class="mk-compendiums-directory-import-form">
      <p><strong>${th("Import.TargetCompendiumFolder")}</strong> ${folderName}</p>
      <div class="form-group">
        <label>${th("Import.JSONFile")}</label>
        <input type="file" name="jsonFile" accept="application/json,.json" required />
      </div>
      <div class="form-group">
        <label>${th("Import.ImportMode")}</label>
        <select name="mode">
          <option value="upsert" selected>${th("Import.UpsertOption")}</option>
          <option value="add">${th("Import.AddOption")}</option>
          <option value="new">${th("Import.NewOption")}</option>
          <option value="replace">${th("Import.DirectoryReplaceOption")}</option>
        </select>
      </div>
      <div class="form-group"><label><input type="checkbox" name="preserveFolders" checked /> ${th("Import.PreserveDirectoryFolders")}</label></div>
      <div class="form-group"><label><input type="checkbox" name="allowTypeMismatch" /> ${th("Import.AllowDirectoryMismatch")}</label></div>
      <div class="form-group"><label><input type="checkbox" name="createMissingPacks" checked /> ${th("Import.CreateMissingWorldCompendiumPacks")}</label></div>
      <p class="notes">
        ${th("Import.DirectoryHint")}
        ${th("Import.DirectoryRecoveryHint")}
      </p>
    </form>
  `;
}

export async function confirmReplaceDirectoryPacks(folder, packCount) {
  return confirmDialog({
    title: t("Import.ReplaceMatchingCompendiumPacks"),
    content: `
      <p>${th("Import.ReplaceDirectoryQuestion", { count: packCount, folder: getFolderName(folder) })}</p>
      <p>${th("Import.DirectoryRecoveryNotice")}</p>
    `,
    yesLabel: t("Import.ReplacePacks"),
    noLabel: t("Common.Cancel"),
    yesIcon: "fa-solid fa-rotate",
    defaultYes: false
  });
}

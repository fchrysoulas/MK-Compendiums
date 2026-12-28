import { EXPORT_SCHEMA, MODULE_ID } from './constants.js';
import { registerCompendiumBrowserSceneControl, registerCompendiumContextMenu } from './hooks.js';
import { openCompendiumBrowser } from './browser.js';
import { comparePacks } from './pack-comparison.js';
import { registerDuplicateSettings } from "./duplicate-review.js";
import { findDuplicateEntries } from './duplicate-finder.js';
import {
  backupPacks,
  exportCompendiumDirectoryFolderToJson,
  exportPackFolderToJson,
  exportPackToJson
} from './exporter.js';
import {
  createWorldCompendiumForExportBlock,
  importCompendiumDirectoryFolderFromPayload,
  importPackFromPayload,
  openCompendiumDirectoryFolderImportDialog,
  openImportDialog
} from './importer.js';
import {
  applyBrokenLinkFix,
  findBrokenLinksInPacks,
  findBrokenLinksInWorld,
  openBrokenLinkFixDialog
} from './link-checker.js';
import { log } from './utils.js';

Hooks.once("init", () => {
  log("Initializing");
  registerDuplicateSettings();
  registerCompendiumContextMenu();
  registerCompendiumBrowserSceneControl();

  const module = game.modules.get(MODULE_ID);
  if (module) {
    module.api = {
      EXPORT_SCHEMA,
      comparePacks,
      findDuplicateEntries,
      backupPacks,
      exportPackToJson,
      exportPackFolderToJson,
      exportCompendiumDirectoryFolderToJson,
      importPackFromPayload,
      importCompendiumDirectoryFolderFromPayload,
      createWorldCompendiumForExportBlock,
      openImportDialog,
      openCompendiumDirectoryFolderImportDialog,
      findBrokenLinksInPacks,
      findBrokenLinksInWorld,
      applyBrokenLinkFix,
      openBrokenLinkFixDialog,
      openCompendiumBrowser
    };
  }
});

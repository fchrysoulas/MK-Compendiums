import { t } from "./i18n.js";
import { MODULE_ID } from './constants.js';
import { getFolderIdFromContextElement, getPackIdFromContextElement, optionAlreadyRegistered } from './utils.js';
import { exportCompendiumDirectoryFolderToJson } from './exporter.js';
import { openCompendiumDirectoryFolderImportDialog } from './importer.js';
import { openCompendiumBrowser, openCompendiumBrowserFromControl, queueCompendiumBrowserRefresh, refreshCompendiumBrowserAfterImport } from './browser.js';

// v13 calls callback(target); v14 calls onClick(event, target).
function addContextAction(options, label, icon, visible, callback) {
  if (optionAlreadyRegistered(options, label)) return;
  options.push({
    name: label, label, icon: `<i class="fas ${icon}"></i>`,
    condition: visible, visible, callback,
    onClick: (_event, target) => callback(target)
  });
}

function directoryFolderRow(target) {
  const element = target?.[0] ?? target;
  const row = element?.closest?.("[data-folder-id], [data-folder], li.folder, .folder") ?? element;
  const folder = game.folders?.get?.(getFolderIdFromContextElement(row));
  return ["Compendium", "CompendiumCollection"].includes(folder?.type ?? folder?._source?.type) ? row : null;
}

function addDirectoryTransfers(app, options) {
  if (!game.user?.isGM) return;
  // The folder hook also fires for world document directories and open packs.
  if (app !== ui.compendium && app?.constructor?.tabName !== "compendium" && app?.constructor?.name !== "CompendiumDirectory") return;
  const visible = target => game.user?.isGM && !!directoryFolderRow(target);
  const transfer = action => target => {
    const row = game.user?.isGM && directoryFolderRow(target);
    return row ? action(row) : null;
  };
  addContextAction(options, t("Browser.ExportCompendiumFolderToJSON"), "fa-file-export", visible, transfer(exportCompendiumDirectoryFolderToJson));
  addContextAction(options, t("Browser.ImportJSONIntoCompendiumFolder"), "fa-file-import", visible, transfer(openCompendiumDirectoryFolderImportDialog));
}

export function registerCompendiumContextMenu() {
  Hooks.on(`${MODULE_ID}.importPack`, pack => refreshCompendiumBrowserAfterImport(pack));
  // Foundry v13/v14 emit this for pack content changes on every connected client.
  Hooks.on("updateCompendium", pack => queueCompendiumBrowserRefresh(pack));
  const folderChanged = (folder, options) => {
    const pack = folder?.pack ?? options?.pack ?? folder?.compendium;
    if (pack) queueCompendiumBrowserRefresh(pack);
  };
  Hooks.on("createFolder", folderChanged);
  Hooks.on("updateFolder", (folder, _changes, options) => folderChanged(folder, options));
  Hooks.on("deleteFolder", folderChanged);
  Hooks.on("getFolderContextOptions", addDirectoryTransfers);
  Hooks.on("getCompendiumDirectoryFolderContext", (_html, options) => addDirectoryTransfers(ui.compendium, options));
  const addBrowser = (_app, options) => addContextAction(options, t("Browser.OpenMKCompendiumBrowser"), "fa-search",
    () => true, li => openCompendiumBrowser({ packId: getPackIdFromContextElement(li) }));
  Hooks.on("getCompendiumContextOptions", addBrowser);
  Hooks.on("getCompendiumDirectoryEntryContext", addBrowser);
}

function getBrowserSceneTool(order = 0) {
  return {
    name: `${MODULE_ID}-browser`,
    title: t("Browser.Title"),
    icon: "fa-solid fa-search",
    order,
    button: true,
    visible: true,
    onClick: openCompendiumBrowserFromControl,
    onChange: openCompendiumBrowserFromControl
  };
}

function addToolToControl(control) {
  if (!control) return false;
  const toolName = `${MODULE_ID}-browser`;

  if (Array.isArray(control.tools)) {
    if (!control.tools.some(tool => tool?.name === toolName)) control.tools.push(getBrowserSceneTool(control.tools.length));
    return true;
  }

  if (control.tools && typeof control.tools === "object") {
    if (!control.tools[toolName]) control.tools[toolName] = getBrowserSceneTool(Object.keys(control.tools).length);
    return true;
  }

  control.tools = [getBrowserSceneTool(0)];
  return true;
}

export function registerCompendiumBrowserSceneControl() {
  Hooks.on("getSceneControlButtons", controls => {
    const tokenControl = controls?.tokens ?? controls?.token;
    if (addToolToControl(tokenControl)) return;

    const toolName = `${MODULE_ID}-browser`;
    if (!controls[MODULE_ID]) {
      controls[MODULE_ID] = {
        name: MODULE_ID,
        title: "MK-Compendiums",
        icon: "fa-solid fa-book",
        order: 99,
        visible: true,
        activeTool: toolName,
        tools: {
          [toolName]: getBrowserSceneTool(0)
        }
      };
    }
  });
}

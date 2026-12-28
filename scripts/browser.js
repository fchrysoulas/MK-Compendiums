import { t } from "./i18n.js";
import {
  collectPackFolderTree,
  collectionValues,
  documentIdOf,
  error,
  getBrowserPackIndex,
  getFolderName,
  getFolderPathForBrowser,
  getPackTitle,
  isBrowsablePack,
  normalizeFolderReference,
  readBrowserStateFromForm,
  resolveFolderInPack,
  resolvePack,
  runWithConcurrency,
  warn
} from './utils.js';
import { confirmExportAction, exportPackFolderToJson, exportPackToJson } from './exporter.js';
import { openImportDialog } from './importer.js';
import { openComparisonDialog } from "./comparison-dialog.js";
import { isArchiveFolder } from "./duplicate-finder.js";
import { ResultsWindow } from "./results-window.js";
import { openManagement, refreshManagement } from "./management.js";
import { MODULE_ID, getModuleVersion } from './constants.js';
import { compileBrowserSearch } from './browser-search.js';
import * as presentation from './browser-view.js';

function getBrowserWindowTitle() { return t("Browser.WindowTitle", { version: getModuleVersion() }); }
const PACK_REFRESH_DELAY_MS = 100;
const DEFAULT_FILTERS = {
  query: "", searchScope: "all", documentName: "", entryType: "",
  packageName: "", packId: "", folderId: ""
};

export class MkCompendiumBrowser extends ResultsWindow {
  static DEFAULT_OPTIONS = {
    id: "mk-compendiums-browser",
    classes: ["mk-compendiums-browser"],
    window: { title: `${MODULE_ID}.Browser.Title`, icon: "fa-solid fa-book", resizable: true },
    position: { width: 980, height: 720 }
  };

  constructor(options = {}) {
    super(options);
    this._browserState = {
      ...DEFAULT_FILTERS,
      packId: typeof options.packId === "string" ? options.packId : "",
      folderId: typeof options.folderId === "string" ? options.folderId : "",
      availableEntryTypes: [],
      results: [],
      page: 1,
      resultsView: "list",
      searched: false,
      loading: false,
      message: t("Browser.InitialMessage")
    };
    this.indexCache = new Map();
    this._indexCacheVersions = new Map();
    this._searchRequest = 0;
    this._searchedPackIds = new Set();
    this._refreshTimer = null;
    this._refreshPending = false;
    this._sidebarScrollTop = 0;
    this._searchFailurePacks = new Set();
  }

  get title() { return getBrowserWindowTitle(); }

  get documentNames() { return Array.from(new Set(this.packMetas.map(pack => pack.documentName).filter(Boolean))).sort(); }
  get packageNames() { return Array.from(new Set(this.packMetas.map(pack => pack.packageName).filter(Boolean))).sort(); }
  get entryTypes() { return Array.from(this.browserState.availableEntryTypes ?? []); }

  invalidatePackCache(pack) {
    const packId = this.getPackCacheKey(pack);
    if (!packId) return;
    this.indexCache.delete(`${packId}:basic`);
    this.indexCache.delete(`${packId}:deep`);
    this._indexCacheVersions.set(packId, (this._indexCacheVersions.get(packId) ?? 0) + 1);
  }

  beginSearch(packs, refresh) {
    clearTimeout(this._refreshTimer);
    this._refreshTimer = null;
    this._refreshPending = false;
    this._searchedPackIds = new Set(packs.map(pack => this.getPackCacheKey(pack)));
    if (!refresh) this.browserState.page = 1;
    return ++this._searchRequest;
  }

  packChanged(pack, { immediate = false } = {}) {
    const id = this.getPackCacheKey(pack);
    if (!id) return;
    // Invalidate immediately: an older index may resolve during the debounce window.
    this.invalidatePackCache(id);
    const state = this.browserState;
    const current = resolvePack(id);
    const visible = isBrowsablePack(current);
    const wasSearched = this._searchedPackIds.has(id);
    if (!visible && !wasSearched) return;
    if (!state.searched && state.packId !== id) return;
    if (state.searched && !wasSearched && !this.matchesPackFilters(current)) return;

    ++this._searchRequest;
    this._refreshPending = true;
    clearTimeout(this._refreshTimer);
    if (immediate) return this.refreshChangedPacks();
    this._refreshTimer = setTimeout(() => {
      // Leave closed windows dirty until their next explicit open.
      if (this.rendered) return this.refreshChangedPacks();
    }, PACK_REFRESH_DELAY_MS);
  }

  async refreshChangedPacks({ opening = false } = {}) {
    if (!this._refreshPending) return;
    this._refreshPending = false;
    const state = this.browserState;
    try {
      if (state.folderId) {
        const pack = resolvePack(state.packId);
        if (!isBrowsablePack(pack) || !resolveFolderInPack(pack, state.folderId)) state.folderId = "";
      }
      if (!state.searched) {
        if (opening || this.rendered) await this.render({ force: opening, packRefresh: true });
        return;
      }
      const options = { render: opening || this.rendered, refresh: true };
      await this.runSearch(options);
    } catch (err) {
      error(t("Notifications.RefreshFailed"), err);
    }
  }

  refreshAfterPackImport(pack) {
    return this.packChanged(pack, { immediate: true });
  }

  notePackSearchFailure(pack, err) {
    const packKey = this.getPackCacheKey(pack) || getPackTitle(pack);
    if (!this._searchFailurePacks.has(packKey)) {
      this._searchFailurePacks.add(packKey);
      warn(t("Notifications.PackSearchFailed", { pack: getPackTitle(pack) }));
    }
    console.warn(err);
  }

  async getIndexForPack(pack, options) {
    return (await this.getPackIndexResult(pack, options)).entries;
  }

  async getPackIndexResult(pack, { force = false, deep = false } = {}) {
    const packId = this.getPackCacheKey(pack);
    if (!packId) return { entries: [], degraded: false };
    const cacheKey = `${packId}:${deep ? "deep" : "basic"}`;
    if (force) this.invalidatePackCache(pack);
    if (this.indexCache.has(cacheKey)) return this.indexCache.get(cacheKey);

    const version = this._indexCacheVersions.get(packId) ?? 0;
    const requestId = this._searchRequest;
    let degraded = false;
    let fallbackError;
    const entries = await getBrowserPackIndex(pack, {
      force,
      deep,
      onFallback: deep ? err => {
        degraded = true;
        fallbackError = err;
      } : null
    });
    const result = { entries, degraded };
    if (requestId === this._searchRequest && version === (this._indexCacheVersions.get(packId) ?? 0) && isBrowsablePack(pack)) {
      this.indexCache.set(cacheKey, result);
      if (degraded) console.warn(`MK-Compendiums | "${getPackTitle(pack)}" returned a basic index; description matches may be incomplete.`, fallbackError);
    }
    return result;
  }

  async runSearch({ render = true, force = false, refresh = false } = {}) {
    const packs = this.getCandidatePacks();
    const requestId = this.beginSearch(packs, refresh);
    this.browserState.results = [];
    this.browserState.loading = true;
    this.browserState.searched = true;
    this.browserState.message = t("Browser.SearchingCompendiumEntries");

    if (render && (!refresh || !this.rendered)) await this.render(true);
    if (requestId !== this._searchRequest) return;

    try {
      const search = compileBrowserSearch(this.browserState);
      const results = [];
      const availableEntryTypes = new Set();
      let failedPacks = 0;
      let degradedPacks = 0;
      const packResults = await runWithConcurrency(packs, async pack => {
        if (requestId !== this._searchRequest || !isBrowsablePack(pack)) return null;
        try {
          const index = await this.getPackIndexResult(pack, { force, deep: search.deep });
          if (requestId === this._searchRequest) this._searchFailurePacks.delete(this.getPackCacheKey(pack));
          return { pack, ...index, failed: false };
        } catch (err) {
          if (requestId === this._searchRequest) this.notePackSearchFailure(pack, err);
          return { pack, entries: [], failed: true };
        }
      });

      if (requestId !== this._searchRequest) return;
      for (const result of packResults) {
        if (!result || !isBrowsablePack(result.pack) || resolvePack(this.getPackCacheKey(result.pack)) !== result.pack) continue;
        const { pack, entries, failed } = result;
        if (failed) {
          failedPacks += 1;
          continue;
        }
        if (result.degraded) degradedPacks += 1;
        const folderFilter = this.browserState.packId && this.browserState.folderId
          ? collectPackFolderTree(pack, this.browserState.folderId)
          : null;

        const archived = new Set(collectionValues(pack.folders).filter(isArchiveFolder).map(documentIdOf));
        for (const entry of entries) {
          if (!folderFilter && archived.has(normalizeFolderReference(entry.folder))) continue;
          if (entry.type) availableEntryTypes.add(entry.type);
          if (this.browserState.entryType && entry.type !== this.browserState.entryType) continue;
          if (folderFilter && !folderFilter.has(normalizeFolderReference(entry.folder))) continue;
          if (result.degraded && search.needsFullIndex) continue;
          const folderPath = search.needsFolderPath ? getFolderPathForBrowser(pack, entry.folder) : null;
          if (!search.matches(entry, folderPath)) continue;
          results.push({ ...entry, folderPath: folderPath ?? getFolderPathForBrowser(pack, entry.folder) });
        }
      }

      results.sort((a, b) => a.name.localeCompare(b.name) || a.packTitle.localeCompare(b.packTitle));
      this.browserState.availableEntryTypes = Array.from(availableEntryTypes).sort();
      this.browserState.results = results;

      const notes = [];
      if (this.browserState.entryType && !availableEntryTypes.has(this.browserState.entryType)) {
        notes.push(t("Browser.UnavailableEntryType"));
      }
      if (failedPacks) notes.push(t("Browser.FailedSearch", { count: failedPacks }));
      if (degradedPacks) notes.push(search.needsFullIndex
        ? t("Browser.MissingDescriptions", { count: degradedPacks })
        : t("Browser.BasicIndex", { count: degradedPacks }));
      const summary = results.length
        ? t("Browser.ResultCount", { count: results.length })
        : t("Browser.NoMatchingCompendiumEntriesFound");
      this.browserState.message = [summary, ...notes].join(" ");
    } catch (err) {
      if (requestId !== this._searchRequest) return;
      this.browserState.availableEntryTypes = [];
      this.browserState.results = [];
      this.browserState.message = t("Browser.SearchFailed");
      error(t("Notifications.SearchFailed"), err);
    } finally {
      if (requestId === this._searchRequest) {
        this.browserState.loading = false;
        this.browserState.page = this.resultPage.page;
        if (render && this.rendered) await this.render({ force: false, packRefresh: refresh });
      }
    }
  }

  captureSidebarScroll(root) {
    const sidebar = root?.querySelector?.(".mkcm-browser-sidebar");
    if (sidebar) this._sidebarScrollTop = sidebar.scrollTop ?? 0;
  }

  restoreSidebarScroll(root, listenerOptions = {}) {
    const sidebar = root?.querySelector?.(".mkcm-browser-sidebar");
    if (!sidebar) return;
    sidebar.scrollTop = this._sidebarScrollTop ?? 0;
    sidebar.addEventListener("scroll", () => { this._sidebarScrollTop = sidebar.scrollTop ?? 0; }, listenerOptions);
  }

  buildFiltersHtml() { return presentation.buildFiltersHtml(this); }
  buildPackFolderTreeHtml(pack) { return presentation.buildPackFolderTreeHtml(this, pack); }
  buildPackListHtml() { return presentation.buildPackListHtml(this); }
  buildHtml() { return presentation.buildHtml(this); }

  openRow({ packId, entryId }) {
    return this.openResultDocument(packId, entryId);
  }

  activateBrowserListeners(root) {
    if (!root) return;
    const listenerOptions = super.activateBrowserListeners(root);
    this.restoreSidebarScroll(root, listenerOptions);

    root.querySelector('[data-action="search"]')?.addEventListener("click", async event => {
      event.preventDefault(); readBrowserStateFromForm(root, this.browserState); await this.runSearch();
    }, listenerOptions);

    root.querySelector('[name="query"]')?.addEventListener("keydown", async event => {
      if (event.key !== "Enter") return;
      event.preventDefault(); readBrowserStateFromForm(root, this.browserState); await this.runSearch();
    }, listenerOptions);

    for (const select of root.querySelectorAll("select")) select.addEventListener("change", async () => {
      if (select.name === "resultsView") {
        this.browserState.resultsView = select.value === "icons" ? "icons" : "list";
        root.querySelector(".mkcm-results-list")?.classList.toggle("mkcm-results-icons", this.browserState.resultsView === "icons");
        return;
      }
      readBrowserStateFromForm(root, this.browserState);
      if (["documentName", "packageName"].includes(select.name)) {
        this.browserState.entryType = "";
        this.browserState.packId = "";
        this.browserState.folderId = "";
      }
      await this.runSearch();
    }, listenerOptions);

    root.addEventListener("dragstart", event => {
      const row = event.target?.closest?.('.mkcm-result-row[draggable="true"]');
      if (!row) return;
      const pack = resolvePack(row.dataset.packId);
      const entryId = row.dataset.entryId;
      if (!isBrowsablePack(pack) || !entryId) return;
      event.dataTransfer?.setData("text/plain", JSON.stringify({ type: pack.documentName ?? row.dataset.documentName ?? "Document", uuid: `Compendium.${pack.collection}.${entryId}` }));
    }, listenerOptions);
  }

  async handleAction(action, button, root) {
    const packRow = button.closest("[data-pack-id]");
    const resultRow = button.closest(".mkcm-result-row");
    const folderRow = button.closest("[data-folder-id]");
    const packId = resultRow?.dataset?.packId ?? packRow?.dataset?.packId ?? this.browserState.packId;
    const pack = resolvePack(packId);
    const folderId = folderRow?.dataset?.folderId ?? this.browserState.folderId;

    switch (action) {
      case "select-pack":
        this.captureSidebarScroll(root); this.browserState.packId = packId ?? ""; this.browserState.folderId = ""; await this.runSearch(); return;
      case "select-folder":
        this.captureSidebarScroll(root); this.browserState.packId = packId ?? this.browserState.packId ?? ""; this.browserState.folderId = folderId ?? ""; await this.runSearch(); return;
      case "view-pack":
        if (!isBrowsablePack(pack)) return;
        try { pack.render?.({ force: true }); } catch (err) { error(t("Notifications.OpenPackFailed"), err); }
        return;
      case "open-source":
        return this.openRow(resultRow?.dataset ?? {});
      case "manage":
        if (!this.canManageCompendiums) return;
        return this.runSingleBrowserAction(action, button, () => openManagement(this.browserState));
      case "compare-pack":
        if (!this.canManageCompendiums || !pack) return;
        return this.runSingleBrowserAction(`compare-pack:${packId}`, button, () => openComparisonDialog(pack));
      case "export-folder":
      case "import-folder": {
        if (!this.canManageCompendiums || !folderRow?.dataset.folderId || !folderRow.dataset.packId) return;
        const folder = resolveFolderInPack(pack, folderId);
        if (!folder) return warn(t("Notifications.CompendiumFolderNotFound"));
        return this.runSingleBrowserAction(`${action}:${packId}:${folderId}`, button, async () => {
          if (action === "import-folder") return openImportDialog(pack, { targetFolderId: folderId });
          if (!await confirmExportAction({
            title: t("Browser.ExportCompendiumFolder"),
            message: t("Export.ConfirmFolder", { folder: getFolderName(folder), pack: getPackTitle(pack) })
          })) return null;
          return exportPackFolderToJson(pack, folderId);
        });
      }
      case "export-pack":
        if (!this.canManageCompendiums) return;
        return this.runSingleBrowserAction(`export-pack:${packId ?? ""}`, button, async () => {
          if (pack && await confirmExportAction({ title: t("Browser.ExportCompendiumPack"), message: t("Export.ConfirmPack", { pack: getPackTitle(pack) }) })) return exportPackToJson(pack);
          return null;
        });
      case "import-pack":
        return this.runSingleBrowserAction(`import-pack:${packId ?? ""}`, button, async () => openImportDialog(pack));
    }
  }
}

let mkCompendiumBrowserApp = null;

export function queueCompendiumBrowserRefresh(pack) {
  mkCompendiumBrowserApp?.packChanged(pack);
  refreshManagement(pack);
}

export async function refreshCompendiumBrowserAfterImport(pack) {
  try {
    await Promise.all([
      refreshManagement(pack, { immediate: true }),
      mkCompendiumBrowserApp?.refreshAfterPackImport(pack)
    ]);
  } catch (err) {
    error(t("Notifications.RefreshAfterImportFailed"), err);
  }
}

function renderBrowserApplication(app) {
  try {
    const result = app.render({ force: true });
    if (result?.catch) result.catch(err => error(t("Notifications.RenderFailed"), err));
    return result;
  } catch (err) {
    error(t("Notifications.RenderFailed"), err);
    return null;
  }
}

export function openCompendiumBrowser(options = {}) {
  if (!mkCompendiumBrowserApp) mkCompendiumBrowserApp = new MkCompendiumBrowser(options);
  else Object.assign(mkCompendiumBrowserApp.browserState, {
    packId: options.packId ?? mkCompendiumBrowserApp.browserState.packId,
    folderId: options.folderId ?? mkCompendiumBrowserApp.browserState.folderId
  });
  if (mkCompendiumBrowserApp._refreshPending) mkCompendiumBrowserApp.refreshChangedPacks({ opening: true });
  else renderBrowserApplication(mkCompendiumBrowserApp);
  return mkCompendiumBrowserApp;
}

export function openCompendiumBrowserFromControl(event) {
  event?.preventDefault?.();
  openCompendiumBrowser();
  return false;
}

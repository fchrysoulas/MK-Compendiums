import { t } from "./i18n.js";
import { collectPackFolderTree, error, normalizeFolderReference, resolvePack, resolveFolderInPack, warn } from "./utils.js";
import { ResultsWindow } from "./results-window.js";
import { buildManagementHtml } from "./browser-view.js";
import { DuplicatePanel } from "./duplicate-panel.js";
import { findDuplicateEntries } from "./duplicate-finder.js";
import { findBrokenLinksInPacks, findBrokenLinksInWorld } from './link-checker.js';
import { saveLinkAuditReport } from './audit-export.js';
import { MODULE_ID } from "./constants.js";
import { OperationCancelled, OperationProgress } from './progress.js';

export class CompendiumManagement extends ResultsWindow {
  static DEFAULT_OPTIONS = {
    id: "mk-compendiums-management",
    classes: ["mk-compendiums-browser"],
    window: { title: `${MODULE_ID}.Management.Title`, icon: "fa-solid fa-toolbox", resizable: true },
    position: { width: 820, height: 660 }
  };

  constructor(scope = {}) {
    super();
    this._browserState = {
      tab: "links", page: 1, results: [], linkResults: [], loading: false,
      message: "", duplicateMessage: "", packCount: 0
    };
    this.setScope(scope);
  }

  setScope({ documentName = "", packageName = "", packId = "", folderId = "" }) {
    Object.assign(this.browserState, { documentName, packageName, packId, folderId });
  }

  get title() { return t("Management.Title"); }
  buildHtml() { return buildManagementHtml(this); }

  cancelScan() {
    clearTimeout(this._refreshTimer);
    this._progress?.cancel();
    this._progress?.close();
    this._progress = null;
  }

  async close(options) {
    this.cancelScan();
    this.report?.cancel();
    this.report = null;
    this.browserState.linkAuditActive = false;
    this.browserState.linkAuditSummary = null;
    this._listenerController?.abort();
    if (management === this) management = null;
    return super.close(options);
  }

  packChanged(pack, { immediate = false } = {}) {
    // Even edits outside the selected source pack can change a target or duplicate group.
    if (!pack || !this.browserState.linkAuditActive || !this.canManageCompendiums) return;
    if (this.report?.applying) return;
    this.cancelScan();
    this.report?.cancel();
    this._refreshPending = true;
    const refresh = () => this.scanBoth({ render: this.rendered, refresh: true })
      .catch(err => error(t("Notifications.RefreshFailed"), err));
    if (immediate) return refresh();
    this._refreshTimer = setTimeout(refresh, 100);
  }

  async scanBoth({ render = true, refresh = false, signal, onProgress } = {}) {
    if (!this.canManageCompendiums || this.report?.applying) return;
    this.report?.cancel();
    this.cancelScan();
    const state = this.browserState;
    if (state.folderId && !resolveFolderInPack(resolvePack(state.packId), state.folderId)) state.folderId = "";
    const packs = this.filteredPackMetas;
    const progress = new OperationProgress(this.title, { signal, onProgress, showProgress: render });
    this._progress = progress;
    this._refreshPending = false;
    this.report = null;
    Object.assign(state, {
      page: refresh ? state.page : 1, loading: true, linkAuditActive: true, packCount: packs.length,
      linkResults: [], linkAuditSummary: null, duplicates: null,
      message: t("Management.Scanning"), duplicateMessage: t("Management.Scanning")
    });

    try {
      if (render) await this.render({ force: !refresh });
      progress.check();
      let audit;
      try {
        audit = await this.scanLinks(progress);
      } catch (err) {
        progress.check();
        error(t("Notifications.LinkCheckFailed"), err);
        audit = { message: t("Audit.Failed") };
      }
      progress.check();
      if (!this.canManageCompendiums) return;
      let duplicates = null;
      let duplicateMessage = t("Browser.NoMatchingCompendiumPacks");
      if (packs.length) {
        duplicateMessage = t("Notifications.DuplicateScanFailed");
        try {
          duplicates = await findDuplicateEntries(packs.map(pack => pack.id), { includeInternal: true, management: true }, progress);
        } catch (err) {
          progress.check();
          error(duplicateMessage, err);
        }
      }
      // Publish only the current, uncancelled run. A failed check does not hide the other report.
      progress.check();
      if (!this.canManageCompendiums) return;
      Object.assign(state, audit, { duplicates, duplicateMessage });
      if (duplicates) this.report = new DuplicatePanel(duplicates);
    } catch (err) {
      if (this._progress !== progress) return;
      if (!(err instanceof OperationCancelled)) throw err;
      state.message = state.duplicateMessage = err.message;
      state.linkAuditActive = false;
    } finally {
      progress.close();
      if (this._progress === progress) {
        this._progress = null;
        state.loading = false;
        state.page = this.resultPage.page;
        if (render && this.rendered) await this.render({ force: false });
      }
    }
  }

  get canExportLinkAudit() {
    const state = this.browserState;
    return this.canManageCompendiums && state.linkAuditActive && !!state.linkAuditSummary && !state.loading && !this._refreshPending;
  }

  getCandidateItemSourcePacks() {
    return this.getCandidatePacks().filter(pack => ["Item", "Actor"].includes(pack.documentName ?? pack.metadata?.type));
  }

  canIncludeWorldItemSources() {
    return !this.browserState.documentName || ["Item", "Actor"].includes(this.browserState.documentName);
  }

  getWorldItemSourceOptions() {
    if (!this.canIncludeWorldItemSources()) return { includeWorld: false, includeItems: false, includeActors: false };
    return {
      includeWorld: true,
      includeItems: !this.browserState.documentName || this.browserState.documentName === "Item",
      includeActors: !this.browserState.documentName || this.browserState.documentName === "Actor"
    };
  }

  async scanLinks(progress) {
    if (!this.canManageCompendiums) return;
    const packs = this.getCandidateItemSourcePacks();
    const worldOptions = this.getWorldItemSourceOptions();
    const includeWorld = worldOptions.includeWorld;
    const folderFilters = new Map();

    if (this.browserState.packId && this.browserState.folderId) {
      for (const pack of packs) folderFilters.set(this.getPackCacheKey(pack), collectPackFolderTree(pack, this.browserState.folderId));
    }

    if (!packs.length && !includeWorld) {
      const message = t("Audit.NoSources");
      const linkAuditSummary = {
        scannedAt: new Date().toISOString(), broken: 0, unverified: 0, incomplete: false, notes: [message]
      };
      return { message, linkAuditSummary, linkResults: [] };
    }

    let failedPacks = 0;
    let degradedPacks = 0;
    const notes = [];
    const resolutionCache = new Map();
    const compendiumLinkResults = await findBrokenLinksInPacks(packs, {
      shouldScanDocument: (_document, source, pack) => {
        const folderFilter = folderFilters.get(this.getPackCacheKey(pack));
        return !folderFilter || folderFilter.has(normalizeFolderReference(source?.folder));
      },
      onPackScanned: (pack, result) => {
        if (result.failed) {
          failedPacks += 1;
          notes.push(t("Audit.Unavailable", { pack: pack.collection }));
        } else if (result.degraded) {
          degradedPacks += 1;
          notes.push(t("Audit.Incomplete", { pack: pack.collection }));
        }
      },
      includeUnverified: true,
      resolutionCache
    }, progress);
    progress.check();
    const worldLinkResults = includeWorld ? await findBrokenLinksInWorld({
      includeItems: worldOptions.includeItems,
      includeActors: worldOptions.includeActors,
      includeUnverified: true,
      resolutionCache
    }, progress) : [];
    const linkResults = [...compendiumLinkResults, ...worldLinkResults].sort((a, b) =>
      (a.sourceScope ?? "").localeCompare(b.sourceScope ?? "")
      || (a.packTitle ?? "").localeCompare(b.packTitle ?? "")
      || (a.sourceName ?? "").localeCompare(b.sourceName ?? "")
      || (a.pathLabel ?? "").localeCompare(b.pathLabel ?? "")
      || (a.normalizedUuid ?? "").localeCompare(b.normalizedUuid ?? "")
    );

    progress.check();
    const unverified = linkResults.filter(link => link.resolutionUnverified).length;
    const broken = linkResults.length - unverified;
    const linkAuditSummary = {
      scannedAt: new Date().toISOString(), broken, unverified, incomplete: notes.length > 0, notes
    };
    const auditNotes = [
      unverified ? t("Browser.Unverified", { count: unverified }) : "",
      failedPacks ? t("Browser.FailedAudit", { count: failedPacks }) : "",
      degradedPacks ? t("Browser.BasicAudit", { count: degradedPacks }) : ""
    ].filter(Boolean).join(" ");
    const message = broken
      ? [t("Audit.BrokenCount", { count: broken }), auditNotes].filter(Boolean).join(" ")
      : auditNotes
        ? t("Audit.NoBroken") + " " + auditNotes
        : t("Audit.Clean");
    return { linkResults, linkAuditSummary, message };
  }

  async openBrokenLinkSource(link) {
    if (!this.canManageCompendiums || !link) return;
    if (link.sourceScope === "world") {
      const document = link.actorId ? game.actors?.get?.(link.actorId) : game.items?.get?.(link.documentId);
      if (!document) { warn(t("Notifications.LinkSourceMissing")); return; }
      document.sheet?.render?.(true);
      return;
    }
    await this.openResultDocument(link.packId, link.documentId);
  }

  activateBrowserListeners(root) {
    super.activateBrowserListeners(root);
    const list = root.querySelector(".mkcm-comparison");
    if (list && this.canManageCompendiums) this.report?.render(list);
  }

  openRow({ linkIndex }) {
    if (!this.canManageCompendiums || !this.browserState.linkAuditActive || this._refreshPending || this.browserState.loading) return;
    return this.openBrokenLinkSource(this.browserState.linkResults[Number(linkIndex)]);
  }

  handleAction(action, button, root) {
    if (!this.canManageCompendiums) return;
    if (action.startsWith("dup-")) return this.report?.handle(action, button, root, this);
    if (action === "scan-both" && !this.browserState.loading) return this.scanBoth();
    if (action === "links" || action === "duplicates") {
      this.browserState.tab = action;
      // Keep both panels mounted so switching tabs retains each page and scroll position.
      for (const panel of root.querySelectorAll("[data-panel]")) panel.hidden = panel.dataset.panel !== action;
      for (const tab of root.querySelectorAll(".mkcm-browser-search-row button[aria-pressed][data-action]")) {
        tab.setAttribute("aria-pressed", String(tab.dataset.action === action));
      }
      return;
    }
    if (action === "open-source") return this.openRow(button.closest(".mkcm-result-row").dataset);
    if (action === "export-audit-json" || action === "export-audit-csv") {
      if (!this.canExportLinkAudit) return;
      const format = action === "export-audit-json" ? "json" : "csv";
      return this.runSingleBrowserAction(action, button, () =>
        saveLinkAuditReport(format, this.browserState.linkResults, this.browserState.linkAuditSummary));
    }
  }
}

let management = null;

export async function openManagement(scope) {
  if (!game.user?.isGM) return null;
  const app = management ??= new CompendiumManagement();
  app.setScope(scope);
  await app.scanBoth();
  return app;
}

export function refreshManagement(pack, options) {
  return management?.packChanged(pack, options);
}

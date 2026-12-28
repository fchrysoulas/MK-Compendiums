import { t } from "./i18n.js";
import { error, getBrowserPackMeta, getExportablePacks, getPackPackageName, isBrowsablePack, resolvePack } from "./utils.js";
import * as presentation from './browser-view.js';

const FoundryApplicationV2 = foundry.applications?.api?.ApplicationV2;
if (!FoundryApplicationV2) throw new Error(t("Validation.UnsupportedVersion"));

export class ResultsWindow extends FoundryApplicationV2 {
  _listenerController = null;
  _busyActions = new Set();

  get browserState() { return this._browserState; }
  get canManageCompendiums() { return game.user?.isGM === true; }

  async _renderHTML(_context, _options) { return this.buildHtml(); }

  _getRenderContentElement(content) {
    if (content instanceof Element) return content;
    if (Array.isArray(content) && content[0] instanceof Element) return content[0];
    if (content?.[0] instanceof Element) return content[0];
    if (content?.element instanceof Element) return content.element;
    if (content?.element?.[0] instanceof Element) return content.element[0];
    if (this.element instanceof Element) return this.element;
    if (this.element?.[0] instanceof Element) return this.element[0];
    return null;
  }

  _replaceHTML(result, content, options) {
    const html = typeof result === "string" ? result : String(result ?? "");
    const template = document.createElement("template");
    template.innerHTML = html.trim();
    const target = this._getRenderContentElement(content);
    if (!target) {
      error(t("Notifications.RenderTargetMissing"));
      return;
    }
    // A remote edit can finish while the user is typing an unsubmitted search.
    const draft = options?.packRefresh && target.querySelector('[name="query"]');
    const selection = draft && draft === document.activeElement ? [draft.selectionStart, draft.selectionEnd] : null;
    const scrollTop = options?.packRefresh && target.querySelector(".mkcm-results-list")?.scrollTop;
    const nodes = Array.from(template.content.childNodes);
    if (typeof target.replaceChildren === "function") target.replaceChildren(...nodes);
    else {
      while (target.firstChild) target.removeChild(target.firstChild);
      for (const node of nodes) target.appendChild(node);
    }
    this.activateBrowserListeners(target);
    if (draft) {
      const input = target.querySelector('[name="query"]');
      input.value = draft.value;
      if (selection) {
        input.focus({ preventScroll: true });
        input.setSelectionRange(...selection);
      }
    }
    if (scrollTop) target.querySelector(".mkcm-results-list").scrollTop = scrollTop;
  }

  get packs() { return getExportablePacks(); }
  get packMetas() { return this.packs.map(getBrowserPackMeta); }

  get filteredPackMetas() {
    return this.packMetas.filter(pack => {
      if (this.browserState.documentName && pack.documentName !== this.browserState.documentName) return false;
      if (this.browserState.packageName && pack.packageName !== this.browserState.packageName) return false;
      return true;
    });
  }

  getPackCacheKey(pack) {
    return typeof pack === "string" ? pack : pack?.collection ?? pack?.metadata?.id ?? pack?.metadata?.name ?? "";
  }

  matchesPackFilters(pack) {
    const { packId, documentName, packageName } = this.browserState;
    return (!packId || this.getPackCacheKey(pack) === packId)
      && (!documentName || (pack.documentName ?? pack.metadata?.type) === documentName)
      && (!packageName || getPackPackageName(pack) === packageName);
  }

  getCandidatePacks() {
    return this.packs.filter(pack => this.matchesPackFilters(pack));
  }

  get resultPage() { return presentation.resultPage(this); }
  buildPaginationHtml(page) { return presentation.buildPaginationHtml(this, page); }
  buildResultsHtml(page) { return presentation.buildResultsHtml(this, page); }

  showResultPage(root, page) {
    const { pages } = this.resultPage;
    if (this.browserState.loading || !Number.isInteger(page) || page < 1 || page > pages) return;
    const list = root.querySelector(".mkcm-results-list");
    const nav = root.querySelector(".mkcm-pagination");
    if (!list || !nav) return;
    this.browserState.page = page;
    // Keep filters, draft search text and sidebar DOM intact while paging.
    const current = this.resultPage;
    list.innerHTML = this.buildResultsHtml(current);
    list.scrollTop = 0;
    nav.querySelector("span").textContent = current.range;
    const input = nav.querySelector("input");
    input.value = String(page);
    for (const button of nav.querySelectorAll("button")) {
      const disabled = current.targets[button.dataset.page] === page;
      if (disabled && button.matches(":focus")) input.focus({ preventScroll: true });
      button.disabled = disabled;
    }
  }

  async runSingleBrowserAction(actionKey, button, callback) {
    if (this._busyActions.has(actionKey)) return null;
    this._busyActions.add(actionKey);
    const previousDisabled = button?.disabled ?? false;
    if (button) button.disabled = true;
    try { return await callback(); }
    finally {
      this._busyActions.delete(actionKey);
      if (button) button.disabled = previousDisabled;
    }
  }

  async openResultDocument(packIdOrPack, entryId) {
    const pack = resolvePack(packIdOrPack);
    if (!isBrowsablePack(pack) || !entryId) return;
    try {
      const document = await pack.getDocument(entryId);
      if (isBrowsablePack(pack) && resolvePack(this.getPackCacheKey(pack)) === pack) document?.sheet?.render?.(true);
    }
    catch (err) { error(t("Notifications.OpenEntryFailed"), err); }
  }

  activateBrowserListeners(root) {
    this._listenerController?.abort();
    this._listenerController = new AbortController();
    const listenerOptions = { signal: this._listenerController.signal };
    root.addEventListener("keydown", event => {
      if (event.key !== "Enter" || !event.target.matches?.(".mkcm-pagination input")) return;
      event.preventDefault();
      const input = event.target;
      if (input.reportValidity()) this.showResultPage(root, input.valueAsNumber);
    }, listenerOptions);

    root.addEventListener("click", async event => {
      const button = event.target?.closest?.("button[data-action]");
      if (!button) return;
      const action = button.dataset.action;
      if (action === "search") return;
      event.preventDefault(); event.stopPropagation();
      if (action === "result-page") return this.showResultPage(root, this.resultPage.targets[button.dataset.page]);
      return this.handleAction(action, button, root);
    }, listenerOptions);

    root.addEventListener("dblclick", async event => {
      if (event.target?.closest?.("button")) return;
      const row = event.target?.closest?.(".mkcm-result-row");
      if (!row) return;
      event.preventDefault(); event.stopPropagation();
      return this.openRow(row.dataset);
    }, listenerOptions);
    return listenerOptions;
  }
}

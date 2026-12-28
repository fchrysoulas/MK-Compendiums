import { t, th } from "./i18n.js";
import {
  escapeHtml,
  getBrowserFolderRows,
  getFolderPathForBrowser,
  isBrowsablePack,
  resolvePack
} from './utils.js';

const RESULTS_PER_PAGE = 100;

export function buildFiltersHtml(view) {
  const documentOptions = view.documentNames.map(name => `<option value="${escapeHtml(name)}" ${view.browserState.documentName === name ? "selected" : ""}>${escapeHtml(name)}</option>`).join("");
  const packageOptions = view.packageNames.map(name => `<option value="${escapeHtml(name)}" ${view.browserState.packageName === name ? "selected" : ""}>${escapeHtml(name)}</option>`).join("");
  const entryTypeOptions = view.entryTypes.map(name => `<option value="${escapeHtml(name)}" ${view.browserState.entryType === name ? "selected" : ""}>${escapeHtml(name)}</option>`).join("");
  const missingType = view.browserState.entryType && !view.entryTypes.includes(view.browserState.entryType)
    ? `<option selected value="${escapeHtml(view.browserState.entryType)}">${view.browserState.loading ? th("Browser.CheckingType") : th("Browser.UnavailableType")}</option>` : "";
  return `
    <form class="mkcm-browser-filters">
      <div class="mkcm-browser-search-row">
        <select name="documentName" aria-label="${th("Browser.DocumentType")}" title="${th("Browser.FilterByDocumentType")}"><option value="">${th("Browser.AllDocuments")}</option>${documentOptions}</select>
        <select name="entryType" aria-label="${th("Browser.EntryType")}" title="${th("Browser.FilterByEntryType")}"><option value="">${th("Browser.AllEntryTypes")}</option>${missingType}${entryTypeOptions}</select>
        <select name="packageName" aria-label="${th("Browser.Package")}" title="${th("Browser.FilterByPackage")}"><option value="">${th("Browser.AllPackages")}</option>${packageOptions}</select>
        <select name="searchScope" aria-label="${th("Browser.SearchScope")}" title="${th("Browser.ChooseWhichFieldsToSearch")}">
          <option value="all" ${view.browserState.searchScope === "all" ? "selected" : ""}>${th("Browser.AllFields")}</option>
          <option value="name" ${view.browserState.searchScope === "name" ? "selected" : ""}>${th("Browser.NameOnly")}</option>
          <option value="description" ${view.browserState.searchScope === "description" ? "selected" : ""}>${th("Browser.DescriptionOnly")}</option>
        </select>
        <input type="search" name="query" aria-label="${th("Browser.SearchCompendiumEntries")}" value="${escapeHtml(view.browserState.query)}" placeholder='${th("Browser.SearchHint")}' title="${th("Browser.SearchHelp")}" autocomplete="off" />
        <button type="button" data-action="search"><i class="fas fa-search"></i> ${th("Common.Search")}</button>
        ${view.canManageCompendiums ? `<button type="button" data-action="manage" title="${th("Management.Help")}"><i class="fas fa-toolbox"></i> ${th("Management.Manage")}</button>` : ""}
      </div>
    </form>`;
}

export function buildPackFolderTreeHtml(view, packMeta) {
  if (!packMeta?.id || view.browserState.packId !== packMeta.id) return "";
  const pack = resolvePack(packMeta.id);
  if (!pack) return "";
  const rows = getBrowserFolderRows(pack);
  if (!rows.length) return `<div class="mkcm-pack-folder-tree"><div class="mkcm-empty mkcm-tree-empty">${th("Browser.NoInternalFolders")}</div></div>`;
  return `<div class="mkcm-pack-folder-tree" data-pack-id="${escapeHtml(packMeta.id)}">
    ${rows.map(folder => `<div class="mkcm-folder-row-wrap ${view.browserState.folderId === folder.id ? "active" : ""}" data-pack-id="${escapeHtml(packMeta.id)}" data-folder-id="${escapeHtml(folder.id)}" style="--mkcm-folder-depth:${folder.depth};${folder.color ? `--mkcm-folder-color:${escapeHtml(folder.color)};` : ""}">
      <button type="button" class="mkcm-folder-main" data-action="select-folder" title="${th("Browser.BrowseThisFolder")}"><span><i class="fas fa-folder mkcm-folder-icon"></i> ${escapeHtml(folder.name)}</span></button>
      ${view.canManageCompendiums ? `<div class="mkcm-row-tools">
        <button type="button" data-action="export-folder" title="${th("Browser.ExportFolderHelp")}" aria-label="${th("Browser.ExportFolder")}"><i class="fas fa-file-export"></i></button>
        <button type="button" data-action="import-folder" title="${th("Browser.ImportJSONIntoThisFolder")}" aria-label="${th("Browser.ImportIntoFolder")}"><i class="fas fa-file-import"></i></button>
      </div>` : ""}
    </div>`).join("")}</div>`;
}

export function buildPackListHtml(view) {
  const packs = view.filteredPackMetas;
  if (!packs.length) return `<div class="mkcm-empty">${th("Browser.NoMatchingCompendiumPacks")}</div>`;
  return packs.map(pack => `<div class="mkcm-pack-block ${view.browserState.packId === pack.id ? "active" : ""}" data-pack-id="${escapeHtml(pack.id)}">
    <div class="mkcm-pack-row ${view.browserState.packId === pack.id && !view.browserState.folderId ? "active" : ""}">
      <button type="button" class="mkcm-pack-main" data-action="select-pack" title="${th("Browser.BrowseThisPack")}">
        <span class="mkcm-pack-title"><i class="fas fa-book"></i> ${escapeHtml(pack.title)}</span>
      </button>
      <div class="mkcm-row-tools">
        <button type="button" data-action="view-pack" title="${th("Browser.OpenThisCompendium")}"><i class="fas fa-eye"></i></button>
        ${view.canManageCompendiums ? `
          <button type="button" data-action="compare-pack" title="${th("Browser.CompareHelp")}" aria-label="${th("Browser.ComparePacks")}"><i class="fas fa-code-compare"></i></button>
          <button type="button" data-action="export-pack" title="${th("Browser.ExportThisPack")}"><i class="fas fa-file-export"></i></button>
          <button type="button" data-action="import-pack" title="${th("Browser.ImportJSONIntoThisPack")}"><i class="fas fa-file-import"></i></button>` : ""}
      </div>
    </div>${buildPackFolderTreeHtml(view, pack)}</div>`).join("");
}

export function resultPage(view) {
  const state = view.browserState;
  const audit = state.linkAuditActive && view.canManageCompendiums;
  const rows = audit ? state.linkResults : state.results;
  const total = rows.length;
  const pages = Math.max(1, Math.ceil(total / RESULTS_PER_PAGE));
  const page = Math.min(pages, Math.max(1, state.page));
  const start = (page - 1) * RESULTS_PER_PAGE;
  const end = Math.min(start + RESULTS_PER_PAGE, total);
  const targets = { first: 1, previous: Math.max(1, page - 1), next: Math.min(pages, page + 1), last: pages };
  return { audit, rows, page, pages, start, end, targets, range: t("Browser.Range", { start: start + 1, end, total }) };
}

export function buildPaginationHtml(view, { page, pages, targets, range } = resultPage(view)) {
  if (view.browserState.loading || pages === 1) return "";
  const button = (key, label, icon) => `<button type="button" data-action="result-page" data-page="${key}"
    aria-label="${label}" title="${label}" ${targets[key] === page ? "disabled" : ""}><i class="fas fa-${icon}" aria-hidden="true"></i></button>`;
  return `<nav class="mkcm-pagination" aria-label="${th("Browser.ResultPages")}">
    <span aria-live="polite">${escapeHtml(range)}</span>
    <div class="mkcm-page-controls">
      ${button("first", th("Browser.FirstPage"), "angles-left")}
      ${button("previous", th("Browser.PreviousPage"), "chevron-left")}
      <label>${th("Browser.Page")} <input type="number" required aria-label="${th("Browser.GoToPage")}" title="${th("Browser.PageHelp")}" min="1" max="${pages}" value="${page}" /> ${th("Browser.OfPages", { pages })}</label>
      ${button("next", th("Browser.NextPage"), "chevron-right")}
      ${button("last", th("Browser.LastPage"), "angles-right")}
    </div>
  </nav>`;
}

export function buildResultsHtml(view, { audit, rows, start, end } = resultPage(view)) {
  if (audit) return buildBrokenLinkResultsHtml(view, rows.slice(start, end), start);
  if (view.browserState.loading) return `<div class="mkcm-loading"><i class="fas fa-spinner fa-spin"></i> ${th("Browser.LoadingCompendiumIndexes")}</div>`;
  if (!view.browserState.searched || !view.browserState.results.length) return `<div class="mkcm-empty">${escapeHtml(view.browserState.message)}</div>`;
  return rows.slice(start, end).filter(entry => isBrowsablePack(resolvePack(entry.packId))).map(entry => {
    return `<div class="mkcm-result-row" draggable="true" data-pack-id="${escapeHtml(entry.packId)}" data-entry-id="${escapeHtml(entry.id)}" data-document-name="${escapeHtml(entry.documentName)}">
    <div class="mkcm-result-image"><img class="mkcm-result-img" loading="lazy" decoding="async" draggable="false" src="${escapeHtml(entry.img)}" alt="" /></div>
    <div class="mkcm-result-main"><div class="mkcm-result-title">${escapeHtml(entry.name)}</div><div class="mkcm-result-meta">${escapeHtml(entry.type)} · ${escapeHtml(entry.packTitle)}${entry.folderPath ? ` · ${escapeHtml(entry.folderPath)}` : ""}</div></div>
  </div>`;
  }).join("");
}

export function buildBrokenLinkResultsHtml(view, links, start) {
  if (view.browserState.loading) return `<div class="mkcm-loading"><i class="fas fa-spinner fa-spin"></i> ${th("Management.Scanning")}</div>`;
  if (!view.browserState.linkResults?.length) return `<div class="mkcm-empty">${escapeHtml(view.browserState.message)}</div>`;
  return links.map((link, offset) => {
    const index = start + offset;
    const isWorldSource = link.sourceScope === "world";
    const pack = isWorldSource ? null : resolvePack(link.packId);
    const folderPath = isWorldSource ? (link.folderName ?? "") : (pack && link.folderId ? getFolderPathForBrowser(pack, link.folderId) : "");
    const assignedActor = link.actorName ? `${link.actorName}${link.actorType ? ` (${link.actorType})` : ""}` : t("Audit.NoneStandaloneItem");
    const sourceKind = link.actorName ? (isWorldSource ? t("Audit.WorldActorItem") : t("Audit.EmbeddedItem")) : (isWorldSource ? t("Audit.WorldItem") : t("Audit.CompendiumItem"));
    const sourceGroupLabel = isWorldSource ? t("Common.Source") : t("Common.Pack");
    const folderLabel = isWorldSource ? t("Audit.WorldFolder") : t("Audit.PackFolder");
    const openTitle = link.actorName ? t("Audit.OpenAssignedActor") : t("Audit.OpenSourceItem");
    return `<div class="mkcm-result-row mkcm-broken-link-row" data-source-scope="${escapeHtml(link.sourceScope ?? "compendium")}" data-pack-id="${escapeHtml(link.packId)}" data-entry-id="${escapeHtml(link.documentId)}" data-document-name="${escapeHtml(link.documentName)}" data-link-index="${index}">
      <div class="mkcm-result-image"><img class="mkcm-result-img" loading="lazy" decoding="async" draggable="false" src="${escapeHtml(link.sourceImg)}" alt="" /></div>
      <div class="mkcm-result-main">
        <div class="mkcm-broken-link-header"><div class="mkcm-broken-link-title"><i class="fas fa-unlink"></i> ${escapeHtml(link.itemName ?? link.sourceName)}</div><div class="mkcm-broken-link-badges"><span class="mkcm-broken-link-badge">${escapeHtml(link.itemType ?? link.sourceType ?? "Item")}</span><span class="mkcm-broken-link-badge">${escapeHtml(sourceKind)}</span></div></div>
        <div class="mkcm-broken-link-target"><span>${link.resolutionUnverified ? th("Audit.UnverifiedTarget") : th("Audit.MissingTarget")}</span><code title="${escapeHtml(link.normalizedUuid)}">${escapeHtml(link.normalizedUuid)}</code></div>
        <div class="mkcm-broken-link-details">
          <div><span>${th("Common.AssignedActor")}</span><strong title="${escapeHtml(link.actorUuid ?? "")}">${escapeHtml(assignedActor)}</strong></div>
          <div><span>${escapeHtml(sourceGroupLabel)}</span><strong>${escapeHtml(link.packTitle)}</strong></div>
          <div><span>${escapeHtml(folderLabel)}</span><strong>${escapeHtml(folderPath || t("Common.NoFolder"))}</strong></div>
          <div><span>${th("Common.Field")}</span><code title="${escapeHtml(link.pathLabel)}">${escapeHtml(link.pathLabel)}</code></div>
          <div><span>${th("Common.SourceUUID")}</span><code title="${escapeHtml(link.sourceUuid)}">${escapeHtml(link.sourceUuid)}</code></div>
          <div><span>${th("Browser.Reason")}</span><strong>${escapeHtml(link.reason ?? t("Audit.TargetDocumentWasNotFound"))}</strong></div>
        </div>
      </div><div class="mkcm-row-tools"><button type="button" data-action="open-source" title="${escapeHtml(openTitle)}"><i class="fas fa-eye"></i></button></div>
    </div>`;
  }).join("");
}

export function buildHtml(view) {
  const page = resultPage(view);
  const resultsListClass = view.browserState.resultsView === "icons" ? " mkcm-results-icons" : "";
  return `<div class="mkcm-browser">${buildFiltersHtml(view)}<div class="mkcm-browser-body">
    <aside class="mkcm-browser-sidebar"><section><h3>${th("Browser.CompendiumPacks")}</h3><div class="mkcm-pack-list">${buildPackListHtml(view)}</div></section></aside>
    <main class="mkcm-browser-results"><div class="mkcm-results-header"><div class="mkcm-results-heading"><strong>${th("Browser.Results")}</strong><span class="mkcm-results-status">${escapeHtml(view.browserState.message)}</span></div>
      <label class="mkcm-results-view" title="${th("Browser.ViewHelp")}"><i class="fas fa-table-cells-large" aria-hidden="true"></i><span>${th("Browser.View")}</span><select name="resultsView" aria-label="${th("Browser.ResultsDisplay")}"><option value="list" ${view.browserState.resultsView === "list" ? "selected" : ""}>${th("Browser.List")}</option><option value="icons" ${view.browserState.resultsView === "icons" ? "selected" : ""}>${th("Browser.Icons")}</option></select></label>
    </div><div class="mkcm-results-list${resultsListClass}">${buildResultsHtml(view, page)}</div>${buildPaginationHtml(view, page)}</main>
  </div></div>`;
}

export function buildManagementHtml(view) {
  if (!view.canManageCompendiums) return "";
  const state = view.browserState;
  const page = resultPage(view);
  const duplicates = state.tab === "duplicates";
  const pack = resolvePack(state.packId);
  const scope = [state.documentName || t("Browser.AllDocuments"), state.packageName || t("Browser.AllPackages")];
  const source = [pack?.title || state.packId, state.folderId && (getFolderPathForBrowser(pack, state.folderId) || state.folderId)].filter(Boolean);
  const linkCount = state.linkAuditSummary ? ` (${state.linkResults.length})` : "";
  const groupCount = view.report ? ` (${view.report.groups.exact.length + view.report.groups.possible.length})` : "";
  return `<div class="mkcm-browser mkcm-management">
    <header class="mkcm-browser-filters">
      <div class="mkcm-browser-search-row">
        <button type="button" data-action="links" aria-pressed="${!duplicates}"><i class="fas fa-unlink"></i> ${th("Browser.LinkAudit")}${linkCount}</button>
        <button type="button" data-action="duplicates" aria-pressed="${duplicates}"><i class="fas fa-clone"></i> ${th("Browser.Duplicates")}<span data-duplicate-count>${groupCount}</span></button>
        <button type="button" data-action="scan-both" ${state.loading ? "disabled" : ""}><i class="fas fa-rotate"></i> ${th("Management.ScanBoth")}</button>
      </div>
      <div class="mkcm-scan-scope">${escapeHtml(scope.join(" / "))} &middot; ${th("Management.Scope", { count: state.packCount })}
        ${view.canIncludeWorldItemSources() ? th("Management.Source", { source: source.join(" / ") || t("Management.MatchingPacks") }) : ""}
      </div>
    </header>
    <section class="mkcm-browser-results" data-panel="links" ${duplicates ? "hidden" : ""}>
      ${state.linkResults.length || view.canExportLinkAudit ? `<div class="mkcm-results-header">
        <span class="mkcm-results-status" role="status">${state.linkResults.length ? escapeHtml(state.message) : th("Browser.LinkAudit")}</span>
      ${view.canExportLinkAudit ? `<div class="mkcm-audit-exports" role="group" aria-label="${th("Browser.ExportAllAuditResults")}">
        <button type="button" data-action="export-audit-json" title="${th("Browser.ExportAuditJSON")}"><i class="fas fa-download" aria-hidden="true"></i> ${th("Browser.JSON")}</button>
        <button type="button" data-action="export-audit-csv" title="${th("Browser.ExportAuditCSV")}"><i class="fas fa-download" aria-hidden="true"></i> ${th("Browser.CSV")}</button>
      </div>` : ""}
      </div>` : ""}
      <div class="mkcm-results-list">${buildBrokenLinkResultsHtml(view, page.rows.slice(page.start, page.end), page.start)}</div>
      ${buildPaginationHtml(view, page)}
    </section>
    <section class="mkcm-browser-results" data-panel="duplicates" ${duplicates ? "" : "hidden"}>
      ${view.report?.html ?? `<div class="mkcm-empty" role="status">${escapeHtml(state.duplicateMessage)}</div>`}
    </section>
  </div>`;
}

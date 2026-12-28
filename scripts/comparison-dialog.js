import { t, th } from "./i18n.js";
import { waitFormDialog } from "./dialogs.js";
import { canComparePacks, comparePacks } from "./pack-comparison.js";
import { escapeHtml, getExportablePacks, getPackTitle, warn } from "./utils.js";

const PAGE_SIZE = 50;

function packLabel(pack) {
  const title = getPackTitle(pack);
  return escapeHtml(title === pack.collection ? title : `${title} (${pack.collection})`);
}

function entryRow(category, entry) {
  const { name, id, type } = entry.after ?? entry;
  const renamed = entry.before && entry.before.name !== name;
  const title = renamed ? `${entry.before.name || t("Common.Unnamed")} → ${name || t("Common.Unnamed")}` : name || t("Common.Unnamed");
  const meta = [type, id || t("Common.NoID")].filter(Boolean).join(" · ");
  let detail = "";
  if (category === "changed") {
    const fields = entry.fields.slice(0, 8).join(", ");
    detail = t("Comparison.ChangedFields", { fields })
      + (entry.fields.length > 8 ? t("Comparison.MoreFields", { count: entry.fields.length - 8 }) : "");
  } else if (category === "uncertain") {
    detail = `${entry.side === "base" ? t("Comparison.Base") : t("Comparison.Comparison")} · ${entry.reason}`;
  }
  return `<li><strong>${escapeHtml(title)}</strong> <small>${escapeHtml(meta)}</small>
    ${detail ? `<div>${escapeHtml(detail)}</div>` : ""}</li>`;
}

function renderReport(root, { rows, labels, renderRow, empty }) {
  const categories = root.querySelectorAll("[data-category]");
  const previous = root.querySelector("[data-previous]");
  const next = root.querySelector("[data-next]");
  const list = root.querySelector("ul");
  const status = root.querySelector("[role=status]");
  const filter = root.querySelector("[data-duplicate-filter]");
  let category = Object.keys(labels).find(key => rows[key].length);
  let start = 0;
  function display() {
    const query = filter?.value?.trim().toLowerCase();
    const entries = query ? (rows[category] ?? []).filter(({ entry }) =>
      [entry.name, entry.packTitle, entry.packId, entry.folderPath, entry.id].some(value => value?.toLowerCase().includes(query))
    ) : rows[category] ?? [];
    for (const button of categories) button.setAttribute("aria-pressed", String(button.dataset.category === category));
    const end = Math.min(start + PAGE_SIZE, entries.length);
    list.innerHTML = entries.slice(start, end).map(entry => renderRow(category, entry)).join("");
    list.scrollTop = 0;
    status.textContent = query && !entries.length ? t("Cleanup.NoMatches") : category ? t("Comparison.Range", { category: labels[category], start: start + 1, end, total: entries.length }) : empty;
    previous.disabled = start === 0;
    next.disabled = end === entries.length;
  }
  filter?.addEventListener("input", () => { start = 0; display(); });
  for (const button of categories) {
    button.addEventListener("click", () => { category = button.dataset.category; start = 0; display(); });
  }
  previous.addEventListener("click", () => { start -= PAGE_SIZE; display(); });
  next.addEventListener("click", () => { start += PAGE_SIZE; display(); });
  display();
}

export async function openComparisonDialog(base) {
  if (!game.user?.isGM || !base) return null;
  const packs = getExportablePacks().filter(pack => canComparePacks(base, pack));
  if (!packs.length) {
    warn(t("Notifications.NoComparablePack"));
    return null;
  }
  const id = await waitFormDialog({
    title: t("Comparison.CompareCompendiumPacks"),
    content: `<form>
      <p><strong>${th("Comparison.BaseLabel")}</strong> ${packLabel(base)}</p>
      <label>${th("Comparison.CompareWith")}
        <select name="otherPack">${packs.map(pack => `<option value="${escapeHtml(pack.collection)}">${packLabel(pack)}</option>`).join("")}</select>
      </label>
      <p class="notes">${th("Comparison.CompareHelp")}</p>
    </form>`,
    submitLabel: t("Comparison.Compare"),
    submitIcon: "fa-solid fa-code-compare",
    getResult: form => form?.elements?.otherPack?.value
  });
  const other = packs.find(pack => pack.collection === id);
  if (!other) return null;
  const report = await comparePacks(base.collection, id);
  if (!report || !game.user?.isGM) return null;

  await showReport({
    title: t("Comparison.PackComparison"), rows: report, labels: { changed: t("Comparison.Changed"), added: t("Comparison.Added"), removed: t("Comparison.Removed"), uncertain: t("Comparison.Uncertain") }, renderRow: entryRow,
    empty: t("Comparison.NoDocumentDifferences"),
    header: `<div><strong>${th("Comparison.BaseLabel")}</strong> ${packLabel(base)}<br><strong>${th("Comparison.ComparisonLabel")}</strong> ${packLabel(other)}</div>
      <p class="notes">${th("Comparison.Summary", { count: report.unchanged })}</p>`
  });
  return report;
}

function reportHtml({ labels, rows, header }) {
  return `<section class="mkcm-comparison">
      ${header}
      <div class="mkcm-comparison-categories">${Object.entries(labels).map(([key, label]) =>
        `<button type="button" data-category="${key}" ${rows[key].length ? "" : "disabled"}>${th("Comparison.CategoryCount", { label, count: rows[key].length })}</button>`
      ).join("")}</div>
      <ul></ul>
      <nav><button type="button" data-previous>${th("Common.Previous")}</button><span role="status"></span><button type="button" data-next>${th("Common.Next")}</button></nav>
    </section>`;
}

function showReport(config) {
  const { title } = config;
  return foundry.applications.api.DialogV2.wait({
    window: { title },
    position: { width: 580 },
    rejectClose: false,
    content: reportHtml(config),
    render: (_event, dialog) => renderReport(dialog.element.querySelector(".mkcm-comparison"), config),
    buttons: [{ action: "done", label: t("Common.Close"), icon: "fa-solid fa-xmark" }]
  });
}

function duplicateRows(groups) {
  // Page by source, not group, so even one very large group stays bounded.
  return groups.flatMap(({ documentName, entries }, index) =>
    entries.map((entry, copy) => ({ documentName, group: index + 1, entry, copy })));
}

function duplicateRow(category, { documentName, group, entry, copy }) {
  const { name, type, id, packTitle, packId, folderPath, folderId } = entry;
  const folder = folderPath || (folderId ? t("Comparison.FolderUnknown", { id: folderId }) : t("Comparison.PackRoot"));
  const meta = [documentName, type, id || t("Common.NoID")].filter(Boolean).join(" · ");
  const ignored = category === "ignored";
  return `<li><button type="button" class="mkcm-review-btn" data-action="${ignored ? "dup-restore" : "dup-review"}" data-category-key="${category}" data-group="${group - 1}" data-copy="${copy}">${ignored ? th("Cleanup.Restore") : th("Cleanup.Review")}</button>
    <strong>${th("Comparison.Group", { number: group, name })}</strong> <small>${escapeHtml(meta)}</small>
    <div>${packLabel({ title: packTitle, collection: packId })} · ${escapeHtml(folder)}</div></li>`;
}

export function duplicateReport(report) {
  const config = {
    labels: { exact: t("Comparison.Exact"), possible: t("Comparison.Possible"), ignored: t("Cleanup.Ignored") },
    rows: { exact: duplicateRows(report.exact), possible: duplicateRows(report.possible), ignored: duplicateRows(report.ignored) },
    renderRow: duplicateRow, empty: t("Comparison.NoCrossPackDuplicatesFound"),
    header: `<strong>${th("Comparison.GroupCounts", { exact: report.exact.length, possible: report.possible.length })}</strong>
      <p class="notes">${th("Comparison.DuplicatesHelp")}</p>
      <input type="search" data-duplicate-filter placeholder="${th("Cleanup.Filter")}" aria-label="${th("Cleanup.Filter")}" />`
  };
  return { html: reportHtml(config), render: root => renderReport(root, config) };
}

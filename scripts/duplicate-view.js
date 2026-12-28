import { escapeHtml as esc, t, th } from "./i18n.js";
import { compareFields, entryUuid } from "./duplicate-review.js";

const actions = { archive: "Cleanup.Archive", delete: "Cleanup.Delete", redirect: "Cleanup.Redirect", consolidate: "Cleanup.Consolidate" };

function button(action, label, attrs = "", cls = "") {
  return `<button type="button" class="${cls}" data-action="dup-${action}" ${attrs}>${th(label)}</button>`;
}

function copyLabel(copy) {
  return `<strong>${esc(copy.packTitle)}</strong> ${copy.locked ? `<i class="fas fa-lock" title="${th("Cleanup.ReadOnly")}"></i>` : ""}
    <small>${esc(copy.folderPath || t("Comparison.PackRoot"))}</small><code>${esc(entryUuid(copy))}</code>`;
}

function copyList(review) {
  const { preferred, compared, copies, selected } = review;
  const exact = review.group.kind === "exact";
  return `<div class="mkcm-cleanup-list">
    <div class="mkcm-cleanup-bar"><strong>${th("Cleanup.Copies", { count: copies.length })}</strong>
      ${exact ? button("all", "Cleanup.SelectOthers") : ""}</div>
    <p class="notes">${th(exact ? "Cleanup.ExactHint" : "Cleanup.PossibleHint")}</p>
    ${copies.map((copy, i) => {
      const keep = preferred === i;
      const attrs = `data-copy="${i}"`;
      return `<article class="${keep ? "is-keeper" : selected.has(i) ? "is-selected" : ""}">
        <div class="mkcm-copy-title">${copyLabel(copy)}</div>
        <div class="mkcm-cleanup-bar">
          ${button("keep", keep ? "Cleanup.Keeping" : "Cleanup.Keep", `${attrs} aria-pressed="${keep}"`)}
          ${!keep ? button("select", selected.has(i) ? "Cleanup.Selected" : "Cleanup.Select", `${attrs} aria-pressed="${selected.has(i)}"`) : ""}
          ${!keep ? button("compare", "Cleanup.Compare", `${attrs} aria-pressed="${compared === i}"`) : ""}
          ${button("open", "Cleanup.Open", attrs)}
        </div></article>`;
    }).join("")}
  </div>`;
}

function comparison(review) {
  const left = review.copies[review.preferred], right = review.copies[review.compared];
  const rows = compareFields(left, right, review.differences);
  const title = copy => `<div>${copy.source.img ? `<img alt="" src="${esc(copy.source.img)}"/>` : ""}
    <strong>${esc(copy.packTitle)}</strong><small>${esc(copy.id)}</small></div>`;
  const value = v => v === undefined ? "—" : esc(typeof v === "string" ? v : JSON.stringify(v));
  return `<div class="mkcm-inspect">
    <div class="mkcm-cleanup-bar"><strong>${th("Cleanup.Compare")}</strong>
      ${button("fields", review.differences ? "Cleanup.AllFields" : "Cleanup.ChangesOnly")}</div>
    <div class="mkcm-compare-copies">${title(left)}${title(right)}</div>
    ${rows.length ? `<table><thead><tr><th>${th("Common.Field")}</th><th>${th("Cleanup.Keeping")}</th><th>${th("Cleanup.Other")}</th></tr></thead>
      <tbody>${rows.map(({ path, a, b }) => `<tr class="${a !== b ? "is-changed" : ""}"><td>${esc(path)}</td><td>${value(a)}</td><td>${value(b)}</td></tr>`).join("")}</tbody></table>`
      : `<p>${th("Cleanup.Identical")}</p>`}
  </div>`;
}

function references(refs) {
  const count = refs.sources.reduce((n, source) => n + source.changes.reduce((i, c) => i + c.targets.length, 0), 0);
  return `<h4>${th("Cleanup.RefCount", { count, scanned: refs.scanned })}</h4>
    <p class="notes">${th("Cleanup.Coverage")}</p>
    ${refs.issues.map(issue => `<p class="mkcm-blocker">${esc(issue)}</p>`).join("")}
    ${refs.sources.map((source, i) => `<article>
      <div class="mkcm-cleanup-bar"><strong>${esc(source.name)}</strong>
        ${button("source", "Cleanup.Open", `data-source="${i}"`)}</div>
      <code>${esc(source.packId ? entryUuid(source) : source.documentName + "." + source.id)}</code>
      ${source.locked ? `<span class="mkcm-blocker">${th("Cleanup.ReadOnly")}</span>` : ""}
      ${source.changes.map(c => `<div>${esc(c.label)} → ${esc(c.targets.map(entryUuid).join(", "))}
        ${c.reason ? `<span class="mkcm-blocker">${esc(c.reason)}</span>` : ""}</div>`).join("")}
    </article>`).join("")}`;
}

function preview(plan) {
  const { action, keep, remove, blockers, refs } = plan;
  return `<div class="mkcm-cleanup-plan">
    <h3>${th(actions[action])}</h3>
    <p>${th("Cleanup." + action)}</p>
    <strong>${th("Cleanup.Keeping")}</strong><code>${esc(entryUuid(keep))}</code>
    <strong>${th("Cleanup.SelectedCopies", { count: remove.length })}</strong>
    ${remove.map(copy => `<code>${esc(entryUuid(copy))}</code>`).join("")}
    ${blockers.map(reason => `<p class="mkcm-blocker">${esc(reason)}</p>`).join("")}
    ${!blockers.length ? `<p>${th("Cleanup.BackupHint")}</p>` : ""}
    ${references(refs)}
  </div>`;
}

export function reviewHtml(review) {
  const plan = review.plan;
  const select = review.selected.size > 0;
  const heading = review.copies[review.preferred];
  return `<section class="mkcm-cleanup">
    <header class="mkcm-cleanup-bar">
      ${button(plan || review.refs ? "back" : "list", plan || review.refs ? "Cleanup.Back" : "Cleanup.Groups")}
      <strong>${esc(heading.name)} · ${th(review.group.kind === "exact" ? "Comparison.Exact" : "Comparison.Possible")}</strong>
      ${!plan && !review.refs ? button("references", "Cleanup.References") : ""}
    </header>
    ${plan ? preview(plan) : review.refs ? `<div class="mkcm-cleanup-plan">${references(review.refs)}</div>`
      : `<div class="mkcm-cleanup-columns">${copyList(review)}${comparison(review)}</div>`}
    <footer class="mkcm-cleanup-bar">
      ${plan ? button("apply", "Cleanup.Download", plan.blockers.length ? "disabled" : "", "mkcm-apply")
        : review.refs ? "" : `${button("hide", "Cleanup.Hide")}${button("ignore", "Cleanup.Ignore")}
        <span class="mkcm-spacer"></span>
        ${Object.entries(actions).map(([action, key]) => button("preview", key,
          `data-mode="${action}" ${select ? "" : "disabled"}`, action === "consolidate" ? "mkcm-apply" : "")).join("")}`}
    </footer>
  </section>`;
}

export function confirmCleanupHtml(plan, filename) {
  return `<p>${th("Cleanup.ConfirmFile", { filename })}</p>
    <p><strong>${th(actions[plan.action])}</strong> · ${th("Cleanup.SelectedCopies", { count: plan.remove.length })}</p>
    <p>${th("Cleanup." + plan.action)}</p>
    <p>${th("Cleanup.Keeping")}: ${esc(entryUuid(plan.keep))}</p>`;
}

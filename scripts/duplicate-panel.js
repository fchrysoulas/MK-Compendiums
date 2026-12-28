import { t } from "./i18n.js";
import { confirmDialog } from "./dialogs.js";
import { duplicateReport } from "./comparison-dialog.js";
import { categorizeGroups, groupKey, loadReview, requireGM, setIgnored } from "./duplicate-review.js";
import { inspectReferences, readSource } from "./duplicate-references.js";
import { applyCleanup, previewCleanup } from "./duplicate-cleanup.js";
import { confirmCleanupHtml, reviewHtml } from "./duplicate-view.js";
import { OperationCancelled, OperationProgress } from "./progress.js";
import { error, notifyInfo, warn } from "./utils.js";

export class DuplicatePanel {
  constructor(report) {
    this.report = report;
    this.hidden = new Set();
    this.showList();
  }

  showList() {
    this.review = null;
    this.groups = categorizeGroups(this.report, this.hidden);
    this.list = duplicateReport(this.groups);
  }

  get html() { return this.review ? reviewHtml(this.review) : this.list.html; }
  render(element) { this.list.render(element); }

  refresh(root) {
    requireGM();
    const panel = root.querySelector('[data-panel="duplicates"]');
    const scroll = panel.querySelector(".mkcm-cleanup-list")?.scrollTop ?? 0;
    panel.innerHTML = this.html;
    const count = root.querySelector("[data-duplicate-count]");
    if (count) count.textContent = ` (${this.groups.exact.length + this.groups.possible.length})`;
    if (!this.review) this.render(panel.querySelector(".mkcm-comparison"));
    const list = panel.querySelector(".mkcm-cleanup-list");
    if (list) list.scrollTop = scroll;
  }

  cancel() { this.progress?.cancel(); }

  async operate(title, work) {
    const progress = this.progress = new OperationProgress(t(title));
    try { return await work(progress); }
    finally { progress.close(); this.progress = null; }
  }

  async handle(action, button, root, app) {
    if (this.busy || !app.canManageCompendiums || app._refreshPending || app.report !== this) return;
    this.busy = true;
    const valid = () => app.canManageCompendiums && app.report === this && !app._refreshPending;
    try {
      const review = this.review;
      const index = Number(button.dataset.copy);
      if (action === "dup-review" || action === "dup-restore") {
        const group = this.groups[button.dataset.categoryKey]?.[Number(button.dataset.group)];
        if (!group || !group.entries[index]) return;
        if (action === "dup-restore") {
          await setIgnored(group, false);
          this.showList();
        } else {
          this.review = await this.operate("Cleanup.Review", progress => loadReview(group, index, progress));
        }
      } else if (!review) return;
      else if (action === "dup-list") this.showList();
      else if (action === "dup-back") {
        review.plan = review.refs = null;
      } else if (action === "dup-source") {
        const refs = review.plan?.refs ?? review.refs;
        const doc = await readSource(refs.sources[Number(button.dataset.source)]);
        if (valid()) doc.sheet?.render?.(true);
        return;
      } else if (action === "dup-apply" && review.plan && !review.plan.blockers.length) {
        this.applying = true;
        try {
          const result = await this.operate("Cleanup.Apply", progress => applyCleanup(review.plan, progress, async filename => {
            if (!valid()) return false;
            const accepted = await confirmDialog({
              title: t("Cleanup.Confirm"), content: confirmCleanupHtml(review.plan, filename),
              yesLabel: t("Cleanup.Apply"), yesIcon: "fa-solid fa-check"
            });
            return accepted && valid();
          }));
          if (result) notifyInfo(t("Cleanup.Completed", result));
        } finally {
          this.applying = false;
          if (app.report === this && app.rendered && app.canManageCompendiums) await app.scanBoth();
        }
        return;
      } else if (review.plan || review.refs) return;
      else if (action === "dup-open") {
        const copy = review.copies[index];
        return await app.openResultDocument(copy.packId, copy.id);
      } else if (action === "dup-hide" || action === "dup-ignore") {
        if (action === "dup-hide") this.hidden.add(groupKey(review.group));
        else await setIgnored(review.group, true);
        this.showList();
      } else if (action === "dup-references") {
        review.refs = await this.operate("Cleanup.References", progress => inspectReferences(review.copies, null, progress));
      } else if (action === "dup-preview") {
        review.plan = await this.operate("Cleanup.Preview", progress => previewCleanup(review, button.dataset.mode, progress));
      } else if (action === "dup-fields") review.differences = !review.differences;
      else if (action === "dup-all" && review.group.kind === "exact") {
        review.selected = new Set(review.copies.map((_, i) => i).filter(i => i !== review.preferred && !review.copies[i].locked));
      } else if (review.copies[index] && index !== review.preferred) {
        if (action === "dup-keep") {
          review.compared = review.preferred;
          review.preferred = index;
          review.selected.clear();
        } else if (action === "dup-compare" || action === "dup-select") {
          const selected = review.selected.has(index);
          if (review.group.kind !== "exact") review.selected.clear();
          review.compared = index;
          if (action === "dup-select") {
            if (selected) review.selected.delete(index);
            else review.selected.add(index);
          }
        }
      }
      if (valid()) this.refresh(root);
    } catch (err) {
      if (err instanceof OperationCancelled) warn(err.message);
      else error(err.message || t("Cleanup.Failed"), err);
    } finally {
      this.busy = false;
    }
  }
}

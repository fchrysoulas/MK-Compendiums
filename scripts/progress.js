import { t, th } from "./i18n.js";
import { runBatched, warn } from "./utils.js";

// Phase and unit strings are part of the macro callback contract. Translate only for display.
const stepKeys = new Map([
  ["Reading pack", "Steps.ReadingPack"],
  ["Preparing export", "Steps.PreparingExport"],
  ["Requesting backup download", "Steps.RequestingBackupDownload"],
  ["Preparing download", "Steps.PreparingDownload"],
  ["Validating folders", "Steps.ValidatingFolders"],
  ["Validating documents", "Steps.ValidatingDocuments"],
  ["Previewing changes", "Steps.PreviewingChanges"],
  ["Planning import", "Steps.PlanningImport"],
  ["Reading document data", "Steps.ReadingDocumentData"],
  ["Comparing IDs", "Steps.ComparingIDs"],
  ["Checking unmatched names", "Steps.CheckingUnmatchedNames"],
  ["Reading index", "Steps.ReadingIndex"],
  ["Checking links", "Steps.CheckingLinks"],
  ["Grouping duplicates", "Steps.GroupingDuplicates"],
  ["Deleting documents", "Steps.DeletingDocuments"],
  ["Deleting folders", "Steps.DeletingFolders"],
  ["Processing folders", "Steps.ProcessingFolders"],
  ["Creating documents", "Steps.CreatingDocuments"],
  ["Reading original pack", "Steps.ReadingOriginalPack"],
  ["Preparing recovery backup", "Steps.PreparingRecoveryBackup"],
  ["Preparing import", "Steps.PreparingImport"],
  ["Updating documents", "Steps.UpdatingDocuments"],
  ["Verifying replacement", "Steps.VerifyingReplacement"],
  ["Creating packs", "Steps.CreatingPacks"],
  ["documents", "Steps.Documents"],
  ["folders", "Steps.Folders"],
  ["packs", "Steps.Packs"],
  ["packs checked", "Steps.PacksChecked"],
  ["IDs", "Steps.IDs"],
  ["groups", "Steps.Groups"],
  ["names", "Steps.Names"]
]);

function stepLabel(value) {
  const key = stepKeys.get(value);
  return key ? t(key) : value;
}

export class OperationCancelled extends Error {}

// Cancellation is cooperative. Never race an outstanding Foundry write against an abort.
export class OperationProgress {
  constructor(title, { signal, onProgress, showProgress = true } = {}) {
    this.title = title;
    this.signal = signal;
    this.onProgress = onProgress;
    this.context = "";
    this.cancelled = false;
    this.summary = "";
    this.lastYield = performance.now();
    if (!showProgress || !globalThis.document?.body) return;

    const panel = document.createElement("section");
    panel.className = "mkcm-operation";
    panel.innerHTML = `<header><strong></strong><button type="button">${th("Common.Cancel")}</button></header>
      <span role="status"></span><progress></progress>`;
    panel.querySelector("strong").textContent = title;
    this.button = panel.querySelector("button");
    this.button.addEventListener("click", () => this.cancel());
    this.status = panel.querySelector("span");
    this.bar = panel.querySelector("progress");
    this.bar.setAttribute("aria-label", title);
    let stack = document.querySelector(".mkcm-operations");
    if (!stack) {
      stack = document.createElement("div");
      stack.className = "mkcm-operations";
      document.body.append(stack);
    }
    stack.append(panel);
    this.panel = panel;
  }

  set context(value) {
    this._context = value;
    this.displayContext = value;
  }

  get context() { return this._context; }

  setPackContext(index, total, pack) {
    this.context = `Pack ${index} of ${total}: ${pack}`;
    this.displayContext = t("Progress.PackContext", { index, total, pack });
  }

  cancel() {
    this.cancelled = true;
    if (this.button) {
      this.button.disabled = true;
      this.button.textContent = t("Progress.Stopping");
    }
  }

  check() {
    if (this.cancelled || this.signal?.aborted) {
      throw new OperationCancelled(t("Progress.Cancelled", { title: this.title, summary: this.summary }).trim());
    }
  }

  async checkpoint(phase, completed = 0, total = null, unit = "documents") {
    const remaining = total == null ? null : total - completed;
    const label = stepLabel(phase);
    const status = total == null ? label : t("Progress.Counts", {
      phase: label, completed, total, unit: stepLabel(unit), remaining
    });
    this.summary = [this.displayContext, status].filter(Boolean).join(" · ");
    // Keep callbacks exact without rewriting the DOM for every cached audit row.
    if (this.panel && (!completed || completed === total || performance.now() - this.lastPaint >= 50)) {
      this.lastPaint = performance.now();
      this.status.textContent = this.summary;
      if (total == null) this.bar.removeAttribute("value");
      else {
        this.bar.max = total || 1;
        this.bar.value = total ? completed : 1;
      }
    }
    if (this.onProgress) {
      try { this.onProgress({ phase, context: this.context, completed, total, remaining, unit }); }
      catch (err) { console.warn("MK-Compendiums | Progress callback failed", err); }
    }
    await this.yieldIfNeeded();
  }

  async yieldIfNeeded() {
    this.check();
    // Cached reads and model validation can otherwise starve paint and click events.
    if (!globalThis.document?.body || performance.now() - this.lastYield < 40) return;
    await new Promise(resolve => setTimeout(resolve, 0));
    this.lastYield = performance.now();
    this.check();
  }

  recovering() {
    if (!this.panel) return;
    this.button.disabled = true;
    this.button.textContent = t("Progress.Restoring");
    this.status.textContent = t("Progress.RestoringMessage");
    this.bar.removeAttribute("value");
  }

  close() {
    const stack = this.panel?.parentElement;
    this.panel?.remove();
    if (stack && !stack.childElementCount) stack.remove();
  }
}

// Recovery uses the same batch workers without a cancellable operation.
export async function runProgressBatches(items, worker, progress, phase, unit = "documents") {
  if (!progress || !items.length) return runBatched(items, worker);
  await progress.checkpoint(phase, 0, items.length, unit);
  return runBatched(items, async (batch, start) => {
    progress.check();
    const result = await worker(batch, start);
    await progress.checkpoint(phase, start + batch.length, items.length, unit);
    return result;
  });
}

export async function withProgress(title, options, work) {
  const progress = new OperationProgress(title, options);
  try {
    progress.check();
    return await work(progress);
  } catch (err) {
    if (!(err instanceof OperationCancelled)) throw err;
    warn(err.message);
    return null;
  } finally {
    progress.close();
  }
}

import { escapeHtml, th } from "./i18n.js";

export { describeImport, importAction } from "./import-plan.js";

export function importPreviewHtml({ mode, folderName, packs, skipped }) {
  const labels = { upsert: th("Import.Upsert"), add: th("Import.AddOnly"), new: th("Import.CreateAsNew"), replace: th("Import.ReplaceMode") };
  const row = (label, stats) => `<tr><th scope="row">${label}</th><td>${stats.created}</td><td>${stats.updated}</td><td>${stats.skipped}</td><td>${stats.deleted}</td></tr>`;
  return `<p><strong>${labels[mode]}</strong>${folderName ? ` · ${th("Import.Directory", { folder: folderName })}` : ""}</p>
    <div class="mkcm-import-preview">
      ${packs.map(pack => `<section>
        <p>${escapeHtml(pack.source)} → <strong>${escapeHtml(pack.title)}</strong> (${escapeHtml(pack.pack)})${pack.createPack ? " · " + th("Import.NewWorldPack") : ""}
          ${pack.folderPath ? `<br>${th("Import.IntoFolder", { folder: pack.folderPath })}` : ""}</p>
        <table>
          <thead><tr><th>${th("Import.Planned")}</th><th>${th("Import.Create")}</th><th>${th("Import.Update")}</th><th>${th("Import.Skip")}</th><th>${th("Import.Delete")}</th></tr></thead>
          <tbody>${row(th("Common.Documents"), pack.documents)}${row(th("Common.Folders"), pack.folders)}</tbody>
        </table>
        ${pack.warnings.map(message => `<p><strong>${th("Import.Warning")}</strong> ${escapeHtml(message)}</p>`).join("")}
      </section>`).join("")}
      ${skipped.length ? `<p><strong>${th("Import.SkippedPacksEmptyOrUnmatched")}</strong> ${skipped.map(escapeHtml).join(", ")}</p>` : ""}
    </div>
    <p class="notes">${th("Import.NoChanges")}${packs.length > 1 ? " " + th("Import.PartialWarning") : ""}</p>`;
}

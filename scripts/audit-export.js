import { t } from "./i18n.js";
import { MODULE_ID } from "./constants.js";
import { error, slugifyFilePart, warn } from "./utils.js";

// Export the checklist, not the underlying source field contents or repair data.
function finding(link) {
  return {
    sourceUuid: link.sourceUuid,
    fieldPath: link.pathLabel,
    targetUuid: link.normalizedUuid,
    status: link.resolutionUnverified ? "unverified" : "broken",
    sourceName: link.sourceName,
    actorName: link.actorName ?? "",
    packTitle: link.packTitle,
    offset: link.start,
    reason: link.reason
  };
}

function csvCell(value) {
  const text = String(value ?? "");
  // Quoting handles delimiters, but spreadsheets may still evaluate a quoted
  // formula, even following whitespace or invisible control characters.
  const prefix = /^[\s\p{Cc}\p{Cf}]*[=+@＝＋－＠\t\r\n-]/u.test(text) ? "'" : "";
  return `"${prefix}${text.replaceAll('"', '""')}"`;
}

function auditCsv(links, notes) {
  const columns = ["recordType", "sourceUuid", "fieldPath", "targetUuid", "status", "sourceName", "actorName", "packTitle", "offset", "reason"];
  const rows = [columns.join(",")];
  const append = row => rows.push(columns.map(key => csvCell(row[key])).join(","));
  for (const link of links) append({ recordType: "finding", ...finding(link) });
  // Keep warnings even when there were no findings, without inventing a broken link.
  for (const reason of notes) append({ recordType: "note", reason });
  return "\uFEFF" + rows.join("\r\n") + "\r\n";
}

export async function saveLinkAuditReport(format, links, summary) {
  if (game.user?.isGM !== true) {
    warn(t("Notifications.GmExportAudit"));
    return null;
  }
  if (!summary || !["json", "csv"].includes(format)) return null;
  try {
    const csv = format === "csv";
    const data = csv ? auditCsv(links, summary.notes) : JSON.stringify({
      schema: `${MODULE_ID}.link-audit.v1`,
      ...summary,
      findings: links.map(finding)
    }, null, 2);
    const filename = `${slugifyFilePart(game.world?.id)}-link-audit-${summary.scannedAt.replaceAll(":", "-")}.${format}`;
    const save = foundry.utils?.saveDataToFile ?? globalThis.saveDataToFile;
    await save(data, csv ? "text/csv;charset=utf-8" : "application/json", filename);
    return filename;
  } catch (err) {
    error(t("Notifications.ExportAuditFailed"), err);
    return null;
  }
}

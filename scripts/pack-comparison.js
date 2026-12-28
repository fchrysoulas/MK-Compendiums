import { t } from "./i18n.js";
import { runProgressBatches, withProgress } from "./progress.js";
import {
  cleanSystemManagedFields, collectionValues, documentIdOf, error, getDocumentSource,
  getPackTitle, normalizeFolderReference, packHasDocumentExportApi, resolvePack, warn
} from "./utils.js";

export function canComparePacks(base, other) {
  const type = base?.documentName ?? base?.metadata?.type;
  return !!type && type === (other?.documentName ?? other?.metadata?.type)
    && packHasDocumentExportApi(base) && packHasDocumentExportApi(other)
    && !!base.collection && !!other.collection && base.collection !== other.collection;
}

export function describeDocument(document) {
  const source = getDocumentSource(document);
  if (!source || typeof source !== "object" || Array.isArray(source)) throw new Error(t("Validation.UnreadableDocumentSource"));
  // Some serializers return their backing object. Only normalize a private root copy.
  const data = cleanSystemManagedFields({ ...source });
  const rawId = documentIdOf(data) ?? documentIdOf(document);
  const id = typeof rawId === "string" && rawId.trim() ? rawId : null;
  delete data._id;
  delete data.id;
  data.folder = normalizeFolderReference(data.folder);
  return { data, summary: { id, name: String(data.name ?? ""), type: String(data.type ?? "") } };
}

export async function scanPackDocuments(pack, progress, visit) {
  progress.context = getPackTitle(pack);
  await progress.checkpoint("Reading pack");
  const documents = await pack.getDocuments();
  progress.check();
  if (!documents) throw new Error(t("Validation.CouldNotReadPack", { pack: pack.collection }));
  await runProgressBatches(collectionValues(documents), batch => {
    for (const document of batch) visit(describeDocument(document));
  }, progress, "Reading document data");
}

// Compare serialized data by key, not insertion order. Arrays retain their order.
function changedFields(before, after, path = "", fields = []) {
  if (before === after) return fields;
  if (!before || !after || typeof before !== "object" || typeof after !== "object"
    || Array.isArray(before) !== Array.isArray(after)) {
    fields.push(path);
    return fields;
  }
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const key of keys) {
    const child = path ? `${path}.${key}` : key;
    if (!Object.hasOwn(before, key) || !Object.hasOwn(after, key)) fields.push(child);
    else changedFields(before[key], after[key], child, fields);
  }
  return fields;
}

function groupBy(map, key, side, entry) {
  if (!map.has(key)) map.set(key, { base: [], other: [] });
  map.get(key)[side].push(entry);
}

function flagGroup(report, group, reason) {
  for (const side of ["base", "other"]) {
    for (const entry of group[side]) report.uncertain.push({ ...entry.summary, side, reason });
  }
}

export function entryNameKey({ name, type }) {
  const normalized = name.trim().replace(/\s+/g, " ").toLowerCase();
  return normalized ? JSON.stringify([type, normalized]) : null;
}

function groupUnmatched(byName, side, entry) {
  // Never pair anonymous records simply because both have no name.
  groupBy(byName, entryNameKey(entry.summary) ?? entry, side, entry);
}

async function compareDocuments(base, other, progress) {
  const report = {
    basePack: base.collection, otherPack: other.collection, documentName: base.documentName ?? base.metadata.type,
    added: [], removed: [], changed: [], uncertain: [], unchanged: 0
  };
  const byId = new Map();
  const byName = new Map();
  for (const [side, pack] of [["base", base], ["other", other]]) {
    await scanPackDocuments(pack, progress, entry => {
      if (entry.summary.id) groupBy(byId, entry.summary.id, side, entry);
      else groupUnmatched(byName, side, entry);
    });
  }

  progress.context = `${getPackTitle(base)} → ${getPackTitle(other)}`;
  await runProgressBatches([...byId.values()], batch => {
    for (const group of batch) {
      const [before] = group.base;
      const [after] = group.other;
      if (group.base.length > 1 || group.other.length > 1) flagGroup(report, group, t("Comparison.DuplicateID"));
      else if (!before) groupUnmatched(byName, "other", after);
      else if (!after) groupUnmatched(byName, "base", before);
      else {
        const fields = changedFields(before.data, after.data);
        if (fields.length) report.changed.push({ before: before.summary, after: after.summary, fields });
        else report.unchanged++;
      }
    }
  }, progress, "Comparing IDs", "IDs");

  // Only unmatched entries participate here. A name match is a hint, never proof.
  await runProgressBatches([...byName.values()], batch => {
    for (const group of batch) {
      if (group.base.length && group.other.length) {
        flagGroup(report, group, t("Comparison.DifferentIds"));
        continue;
      }
      const side = group.base.length ? "base" : "other";
      for (const { summary } of group[side]) {
        if (!summary.id) report.uncertain.push({ ...summary, side, reason: t("Comparison.MissingID") });
        else report[side === "base" ? "removed" : "added"].push(summary);
      }
    }
  }, progress, "Checking unmatched names", "groups");
  progress.check();
  return report;
}

export async function comparePacks(baseIdOrPack, otherIdOrPack, options = {}) {
  if (!game.user?.isGM) {
    warn(t("Notifications.GmCompare"));
    return null;
  }
  const base = resolvePack(baseIdOrPack);
  const other = resolvePack(otherIdOrPack);
  if (!canComparePacks(base, other)) {
    warn(t("Notifications.IncompatiblePacks"));
    return null;
  }
  try {
    return await withProgress(t("Progress.PackComparison"), options, progress => compareDocuments(base, other, progress));
  } catch (err) {
    error(t("Notifications.ComparisonFailed"), err);
    return null;
  }
}

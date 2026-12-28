import { MODULE_ID } from "./constants.js";
import { contentKey, isArchiveFolder, reviewToken } from "./duplicate-finder.js";
import { describeDocument, entryNameKey } from "./pack-comparison.js";
import { t } from "./i18n.js";
import { documentIdOf, getDocumentSource, resolveFolderInPack, resolvePack } from "./utils.js";

const IGNORED = "ignoredDuplicateGroups";

export function registerDuplicateSettings() {
  game.settings?.register?.(MODULE_ID, IGNORED, {
    scope: "world", config: false, type: Array, default: []
  });
}

export function requireGM() {
  if (game.user?.isGM !== true) throw new Error(t("Notifications.GmFindDuplicates"));
}

export function groupKey(group) {
  const members = group.entries.map(({ packId, id, token }) => JSON.stringify([packId, id, token])).sort();
  return reviewToken(JSON.stringify([group.documentName, members]));
}

function ignoredKeys() {
  return new Set(game.settings?.get?.(MODULE_ID, IGNORED) ?? []);
}

export async function setIgnored(group, ignore) {
  requireGM();
  const keys = ignoredKeys();
  if (ignore) keys.add(groupKey(group));
  else keys.delete(groupKey(group));
  await game.settings.set(MODULE_ID, IGNORED, [...keys]);
}

export function categorizeGroups(report, hidden) {
  const ignored = ignoredKeys();
  const groups = { exact: [], possible: [], ignored: [] };
  for (const kind of ["exact", "possible"]) {
    for (const group of report[kind]) {
      const key = groupKey(group);
      if (hidden.has(key)) continue;
      groups[ignored.has(key) ? "ignored" : kind].push({ ...group, kind });
    }
  }
  return groups;
}

export function entryUuid({ packId, id, documentName }) {
  return `Compendium.${packId}.${documentName}.${id}`;
}

export async function readCopy(entry, documentName, { fresh = false } = {}) {
  requireGM();
  const pack = resolvePack(entry.packId);
  // getDocument can serve a cached instance. Re-check the database at the write boundary.
  const document = fresh && pack?.getDocuments && entry.id
    ? (await pack.getDocuments({ _id: entry.id })).find(doc => documentIdOf(doc) === entry.id)
    : entry.id && await pack?.getDocument?.(entry.id);
  requireGM();
  const source = getDocumentSource(document);
  if (!source || documentIdOf(source) !== entry.id || pack !== resolvePack(entry.packId)
    || (pack.documentName ?? pack.metadata?.type) !== documentName
    || isArchiveFolder(resolveFolderInPack(pack, source.folder))) throw new Error(t("Cleanup.Stale"));
  const { data, summary } = describeDocument(source);
  const content = contentKey(data);
  if (entry.token && reviewToken(content) !== entry.token) throw new Error(t("Cleanup.Stale"));
  return { ...entry, documentName, source, content, match: entryNameKey(summary), locked: !!pack.locked };
}

export async function loadReview(group, preferred = 0, progress) {
  requireGM();
  const copies = [];
  for (const entry of group.entries) {
    await progress?.checkpoint("Reading document data", copies.length, group.entries.length);
    copies.push(await readCopy(entry, group.documentName));
  }
  progress?.check();
  return { group, copies, preferred, compared: preferred === 0 ? 1 : 0, selected: new Set(), differences: true };
}

export function selection(review) {
  requireGM();
  const keep = review.copies[review.preferred];
  const remove = [...review.selected].map(index => review.copies[index]);
  if (!keep || !remove.length || (review.group.kind !== "exact" && remove.length > 1)
    || new Set([keep, ...remove].map(entryUuid)).size !== remove.length + 1
    || remove.some(copy => !copy.match || copy.match !== keep.match || copy.documentName !== keep.documentName
      || (review.group.kind === "exact" && copy.content !== keep.content))) {
    throw new Error(t("Cleanup.Selection"));
  }
  return { keep, remove };
}

// Flatten for display only. Preserve absent values separately from explicit nulls.
export function compareFields(left, right, differences = true) {
  const rows = [];
  function visit(a, b, path) {
    if (differences && JSON.stringify(a) === JSON.stringify(b)) return;
    if (a && b && typeof a === "object" && typeof b === "object" && Array.isArray(a) === Array.isArray(b)) {
      const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
      if (keys.size) {
        for (const key of keys) {
          const label = Array.isArray(a) ? `${path}[${key}]` : [path, key].filter(Boolean).join(".");
          visit(Object.hasOwn(a, key) ? a[key] : undefined, Object.hasOwn(b, key) ? b[key] : undefined, label);
        }
        return;
      }
    }
    rows.push({ path, a, b });
  }
  visit(JSON.parse(left.content), JSON.parse(right.content), "");
  return rows;
}

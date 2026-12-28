import { t } from "./i18n.js";
import { MODULE_ID } from "./constants.js";
import { entryNameKey, scanPackDocuments } from "./pack-comparison.js";
import { runProgressBatches, withProgress } from "./progress.js";
import {
  collectionValues, documentIdOf, error, getExportablePacks, getFolderPathForBrowser, getPackTitle, packHasDocumentExportApi, resolvePack, warn
} from "./utils.js";

// Use the full serialized content as the key. Sort object keys, but not arrays.
export function contentKey(data) {
  const { folder, sort, ...content } = data;
  return JSON.stringify(content, (_key, value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
  });
}

function spansPacks(entries) {
  return entries.some(entry => entry.packId !== entries[0].packId);
}

export function isArchiveFolder(folder) {
  return folder?.flags?.[MODULE_ID]?.duplicateArchive === true;
}

// Small change tokens for dismissals only. Writes compare full live snapshots instead.
export function reviewToken(text) {
  let a = 0, b = 0;
  for (let i = 0; i < text.length; i++) {
    a = Math.imul(a ^ text.charCodeAt(i), 16777619);
    b = Math.imul(b, 31) + text.charCodeAt(i) | 0;
  }
  return (a >>> 0).toString(36) + "-" + (b >>> 0).toString(36);
}

async function scanType(documentName, packs, report, progress, options) {
  const byName = new Map();
  for (const pack of packs) {
    const paths = new Map();
    const archived = new Set(collectionValues(pack.folders).filter(isArchiveFolder).map(documentIdOf));
    await scanPackDocuments(pack, progress, ({ data, summary }) => {
      if (options.management && archived.has(data.folder)) return;
      const key = entryNameKey(summary);
      if (!key) return;
      if (!byName.has(key)) byName.set(key, new Map());
      const variants = byName.get(key);
      const content = contentKey(data);
      if (!variants.has(content)) variants.set(content, []);
      if (!paths.has(data.folder)) paths.set(data.folder, getFolderPathForBrowser(pack, data.folder));
      variants.get(content).push({
        ...summary, ...(options.management ? { token: reviewToken(content) } : {}),
        packId: pack.collection, packTitle: getPackTitle(pack),
        folderId: data.folder, folderPath: paths.get(data.folder)
      });
    });
  }

  progress.context = documentName;
  await runProgressBatches([...byName.values()], batch => {
    for (const variants of batch) {
      for (const entries of variants.values()) {
        if (entries.length > 1 && (options.includeInternal || spansPacks(entries))) report.exact.push({ documentName, entries });
      }
      if (variants.size < 2) continue;
      // Retain every location when an exact cluster also has a different variant.
      const entries = [...variants.values()].flat();
      if (entries.length > 1 && (options.includeInternal || spansPacks(entries))) report.possible.push({ documentName, entries });
    }
  }, progress, "Grouping duplicates", "names");
}

export async function findDuplicateEntries(packIdsOrPacks, options = {}, sharedProgress = null) {
  if (!game.user?.isGM) {
    warn(t("Notifications.GmFindDuplicates"));
    return null;
  }
  const byType = new Map();
  for (const target of packIdsOrPacks ?? getExportablePacks()) {
    const pack = resolvePack(target);
    const type = pack?.documentName ?? pack?.metadata?.type;
    if (!pack?.collection || !type || !packHasDocumentExportApi(pack)) {
      warn(t("Notifications.UnreadablePack"));
      return null;
    }
    if (!byType.has(type)) byType.set(type, new Map());
    byType.get(type).set(pack.collection, pack);
  }
  const scan = async progress => {
    const report = { exact: [], possible: [] };
    // Release full content keys between document types, and skip isolated packs.
    for (const [type, packs] of byType) {
      if (options.includeInternal || packs.size > 1) await scanType(type, packs.values(), report, progress, options);
    }
    return report;
  };
  if (sharedProgress) return scan(sharedProgress);
  try {
    return await withProgress(t("Progress.FindDuplicates"), options, scan);
  } catch (err) {
    error(t("Notifications.DuplicateScanFailed"), err);
    return null;
  }
}

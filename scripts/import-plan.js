import { t } from "./i18n.js";
import { OperationCancelled, runProgressBatches } from './progress.js';
import {
  buildDocumentIdMap,
  cleanDocumentData,
  cleanFolderData,
  collectionValues,
  deepClone,
  documentIdOf,
  findTargetPackForExportBlock,
  getAvailableWorldPackName,
  getCompendiumCollectionClass,
  getDocumentClassForPack,
  getFolderDocumentClass,
  getFolderName,
  getFolderPathForBrowser,
  getPackFolderIds,
  getPackIndexIds,
  getPackPackageName,
  getPackTitle,
  normalizeFolderReference,
  resolveFolderInPack,
  rewriteDocumentReferences
} from './utils.js';

function getPackPackageType(pack) {
  const explicit = String(pack?.metadata?.packageType ?? "").toLowerCase();
  if (explicit) return explicit;
  const packageName = getPackPackageName(pack);
  return packageName === "world" ? "world" : "package";
}

export function isWorldPack(pack) {
  return getPackPackageType(pack) === "world" || getPackPackageName(pack) === "world";
}

export function prepareFolderQueue(folders, pack, { preserveIds = true } = {}) {
  const byOldId = new Map();
  const withoutIds = [];

  for (const folder of folders ?? []) {
    const oldId = documentIdOf(folder);
    const data = cleanFolderData(folder, pack, { preserveIds });
    const parentOldId = normalizeFolderReference(folder?.folder ?? data.folder);
    const prepared = { oldId, parentOldId, data };

    if (oldId) byOldId.set(oldId, prepared);
    else withoutIds.push(prepared);
  }

  const ordered = [];
  const pending = new Map(byOldId);
  const resolved = new Set();

  while (pending.size) {
    let moved = false;

    for (const [oldId, prepared] of Array.from(pending.entries())) {
      if (!prepared.parentOldId || !pending.has(prepared.parentOldId) || resolved.has(prepared.parentOldId)) {
        ordered.push(prepared);
        resolved.add(oldId);
        pending.delete(oldId);
        moved = true;
      }
    }

    if (!moved) {
      for (const [oldId, prepared] of Array.from(pending.entries())) {
        prepared.parentOldId = null;
        prepared.data.folder = null;
        ordered.push(prepared);
        resolved.add(oldId);
        pending.delete(oldId);
      }
    }
  }

  return [...ordered, ...withoutIds];
}

export function rewriteEntryFolderReference(entry, folderIdMap, { preserveFolders = true, targetFolderId = null } = {}) {
  const data = deepClone(entry);
  const targetId = normalizeFolderReference(targetFolderId);

  if (!preserveFolders) {
    data.folder = targetId ?? null;
    return data;
  }

  const oldFolderId = normalizeFolderReference(data.folder);
  if (!oldFolderId) {
    data.folder = targetId ?? null;
    return data;
  }

  data.folder = folderIdMap.get(oldFolderId) ?? (targetId ?? oldFolderId);
  return data;
}

function prepareEntrySources(rawEntries, {
  preserveIds,
  preserveFolders,
  documentIdMap,
  referencePlan = []
} = {}) {
  return (rawEntries ?? []).map(entry => {
    const oldDocumentId = documentIdOf(entry);
    const mappedDocumentId = oldDocumentId ? documentIdMap.get(oldDocumentId) : null;
    const cleaned = cleanDocumentData(entry, { preserveIds, preserveFolders });
    const rewritten = rewriteDocumentReferences(cleaned, documentIdMap, referencePlan);
    // Folder IDs belong to a separate namespace and are resolved after folder creation.
    rewritten.folder = cleaned.folder;
    if (mappedDocumentId) rewritten._id = mappedDocumentId;
    return rewritten;
  });
}

function preflightModelSource(modelClass, source, context, label) {
  if (!modelClass || !source) return;

  try {
    if (typeof modelClass.fromSource === "function") {
      const model = modelClass.fromSource(deepClone(source), { ...context, strict: true });
      model?.validate?.({ strict: true });
      return;
    }

    const model = new modelClass(deepClone(source), context);
    model?.validate?.({ strict: true });
  } catch (err) {
    throw new Error(t("Validation.InvalidModel", { label, message: err?.message ?? err }), { cause: err });
  }
}

function preflightImportSources(pack, documentClass, entries, folders, { preserveFolderIds = true } = {}) {
  const context = { pack: pack.collection };
  const folderClass = getFolderDocumentClass();

  for (const folder of folders ?? []) {
    const source = cleanFolderData(folder, pack, { preserveIds: preserveFolderIds });
    preflightModelSource(folderClass, source, context, t("Import.FolderLabel", { name: getFolderName(folder) }));
  }

  for (const entry of entries ?? []) {
    const label = entry?.name ?? documentIdOf(entry) ?? t("Import.UnnamedDocument");
    preflightModelSource(documentClass, entry, context, t("Import.DocumentLabel", { name: label }));
  }
}

function validateSources(sources, label) {
  const ids = new Set();
  for (const source of sources) {
    if (!source || typeof source !== "object" || Array.isArray(source)) throw new Error(t("Validation.InvalidSource", { label }));
    const id = documentIdOf(source);
    if (id == null) continue;
    if (typeof id !== "string" || !id.trim() || ids.has(id)) throw new Error(t("Validation.DuplicateId", { label, id }));
    ids.add(id);
  }
  return ids;
}

function validateFolderTree(pack, folders, entries, mode, targetFolderId, preserveFolderIds) {
  const ids = validateSources(folders, t("Import.FolderSource"));
  const existing = mode === "replace" ? new Set() : getPackFolderIds(pack);
  const parents = new Map();
  for (const source of [...folders, ...entries]) {
    const parent = normalizeFolderReference(source.folder);
    if (parent && !ids.has(parent) && !existing.has(parent) && !targetFolderId) {
      throw new Error(t("Validation.UnknownFolder", { parent }));
    }
  }
  // Upsert can move existing folders. Include their destination ancestors in the
  // cycle check; the exported tree alone can be valid even when that move isn't.
  if (ids.size && preserveFolderIds && mode !== "replace" && mode !== "add") {
    for (const folder of collectionValues(pack.folders)) {
      parents.set(documentIdOf(folder), normalizeFolderReference(folder.folder));
    }
  }
  for (const folder of folders) {
    const parent = normalizeFolderReference(folder.folder);
    const reparent = preserveFolderIds && mode !== "add" && targetFolderId && !ids.has(parent);
    parents.set(documentIdOf(folder), reparent ? targetFolderId : parent);
  }
  for (const id of ids) {
    const path = new Set();
    for (let current = id; current; current = parents.get(current)) {
      if (path.has(current)) throw new Error(t("Validation.FolderCycle", { current }));
      path.add(current);
    }
  }
}

export async function preparePackImport(pack, payload, options, progress) {
  const mode = options.mode ?? "upsert";
  if (!["upsert", "add", "new", "replace"].includes(mode)) throw new Error(t("Validation.UnknownMode", { mode }));
  const preserveIds = options.preserveIds ?? mode !== "new";
  const preserveFolderIds = options.preserveFolderIds ?? mode !== "new";
  const preserveFolders = options.preserveFolders ?? true;
  const targetFolderId = normalizeFolderReference(options.targetFolderId);
  const targetFolder = targetFolderId ? resolveFolderInPack(pack, targetFolderId) : null;
  if (targetFolderId && !targetFolder) throw new Error(t("Validation.TargetCompendiumFolderNotFound"));
  if (targetFolderId && mode === "replace") throw new Error(t("Validation.ReplaceInFolder"));

  const sourceType = payload.pack?.documentName ?? payload.pack?.type;
  const targetType = pack.documentName ?? pack.metadata?.type;
  const typeMismatch = !!(sourceType && targetType && sourceType !== targetType);
  if (typeMismatch && !options.allowTypeMismatch) {
    throw new Error(t("Validation.TypeMismatch", { sourceType, targetType }));
  }
  const documentClass = getDocumentClassForPack(pack);
  if (!documentClass?.createDocuments) throw new Error(t("Validation.UnknownDocumentClass", { targetType }));
  const rawEntries = payload.entries;
  if (!rawEntries.length) throw new Error(t("Validation.NoEntries"));
  validateSources(rawEntries, t("Import.DocumentSource"));
  const folders = preserveFolders ? payload.folders : [];
  if (preserveFolders) validateFolderTree(pack, folders, rawEntries, mode, targetFolderId, preserveFolderIds);
  if (folders.length && !getFolderDocumentClass()?.createDocuments) throw new Error(t("Validation.FolderClassMissing"));

  const documentIdMap = options.documentIdMap instanceof Map ? options.documentIdMap : buildDocumentIdMap(rawEntries, { preserveIds });
  const localPlan = buildPackReferencePlan(payload, pack, documentIdMap);
  const referencePlan = (options.referencePlan ?? []).filter(entry => entry.sourcePackId !== localPlan.sourcePackId);
  if (localPlan.sourcePackId) referencePlan.push(localPlan);
  await runProgressBatches(folders, batch => {
    preflightImportSources(pack, documentClass, [], batch, { preserveFolderIds });
  }, progress, "Validating folders", "folders");
  const entries = await runProgressBatches(rawEntries, batch => {
    const prepared = prepareEntrySources(batch, { preserveIds, preserveFolders, documentIdMap, referencePlan });
    preflightImportSources(pack, documentClass, prepared, []);
    return prepared;
  }, progress, "Validating documents");
  return {
    mode, preserveFolderIds, preserveFolders, targetFolderId, targetFolder,
    source: sourcePackIdForExportBlock(payload) ?? payload.pack?.title ?? payload.pack?.label ?? payload.pack?.name ?? t("Import.JSONExport"),
    sourceType, typeMismatch, packageOwned: !isWorldPack(pack),
    schema: payload.schema, folders, documentClass, entries, documentIdMap, referencePlanSize: referencePlan.length
  };
}

// The writer uses the same ID rules for both documents and folders.
export function importAction(id, existing, mode, preserveIds = true) {
  if (mode === "replace" || !preserveIds || !id || !existing.has(id)) return "created";
  return mode === "add" ? "skipped" : "updated";
}

function counts(sources, existing, mode, preserveIds) {
  const result = { created: 0, updated: 0, skipped: 0, deleted: mode === "replace" ? existing.size : 0 };
  for (const source of sources) result[importAction(documentIdOf(source), existing, mode, preserveIds)]++;
  return result;
}

export function describeImport(pack, plan, { documents, folders }, missing) {
  const warnings = [];
  if (pack.locked) warnings.push(t("Import.UnlockRequired"));
  if (plan.packageOwned) warnings.push(t("Import.PackageUpdates"));
  if (plan.typeMismatch) warnings.push(t("Import.TypeWarning", { source: plan.sourceType, target: pack.documentName }));
  if (!plan.preserveFolders) warnings.push(t("Import.IgnoreFolders"));
  if (plan.mode === "replace" && !missing) warnings.push(t("Import.ReplaceWarning"));
  const folderCounts = counts(plan.folders, folders, plan.mode, plan.preserveFolderIds);
  const documentCounts = counts(plan.entries, documents, plan.mode, plan.mode !== "new");
  if (plan.targetFolderId && (folderCounts.updated || folderCounts.skipped || documentCounts.updated)) {
    warnings.push(t("Import.PackWideIds"));
  }
  return {
    source: plan.source, pack: pack.collection, title: getPackTitle(pack), createPack: missing,
    targetFolder: plan.targetFolderId, folderPath: getFolderPathForBrowser(pack, plan.targetFolderId),
    documents: documentCounts, folders: folderCounts, warnings
  };
}

export async function previewImport(pairs, skipped, folder, options, progress) {
  const packs = [];
  for (const { target, plan, missing = false } of pairs) {
    progress.context = target.collection;
    await progress.checkpoint("Previewing changes");
    const documents = missing ? new Set() : await getPackIndexIds(target);
    progress.check();
    const folders = getPackFolderIds(target);
    plan.previewIds = { documents, folders };
    packs.push(describeImport(target, plan, plan.previewIds, missing));
  }
  return { mode: options.mode ?? "upsert", folderName: folder ? getFolderName(folder) : null, packs, skipped };
}

export function planWorldCompendium(packExport, reserved) {
  const exportedPack = packExport?.pack ?? {};
  const documentName = exportedPack.documentName ?? exportedPack.type ?? null;

  if (!documentName) throw new Error(t("Validation.NoDocumentType"));

  const compendiumClass = getCompendiumCollectionClass();
  if (!compendiumClass?.createCompendium) throw new Error(t("Validation.PackCreationUnsupported"));

  const label = exportedPack.label ?? exportedPack.title ?? exportedPack.name ?? "Imported Compendium";
  const name = getAvailableWorldPackName(exportedPack.name ?? label, reserved);
  reserved?.add(name);
  const metadata = {
    name,
    label,
    type: documentName,
    package: "world",
    system: game.system?.id ?? undefined
  };

  return { metadata, title: label, documentName, collection: `world.${name}` };
}

function sourcePackIdForExportBlock(packExport) {
  const metadata = packExport?.pack ?? {};
  return metadata.id ?? metadata.collection ?? (metadata.packageName && metadata.name ? `${metadata.packageName}.${metadata.name}` : null);
}

function buildPackReferencePlan(packExport, targetPack, documentIdMap) {
  return {
    sourcePackId: sourcePackIdForExportBlock(packExport),
    targetPackId: targetPack.collection,
    documentName: packExport?.pack?.documentName ?? targetPack.documentName ?? targetPack.metadata?.type ?? "",
    documentIdMap
  };
}

export async function planDirectoryImport(payload, availablePackIds, folderId, options, progress) {
  const pairs = [];
  const skipped = [];
  const destinations = new Set();
  const sources = new Set();
  const reserved = new Set();
  const preserveIds = options.preserveIds ?? options.mode !== "new";

  for (const [index, block] of payload.packs.entries()) {
    await progress.checkpoint("Planning import", index, payload.packs.length, "packs");
    if (!block?.pack || !Array.isArray(block.entries) || (block.folders != null && !Array.isArray(block.folders))) {
      throw new Error(t("Validation.InvalidBlock"));
    }
    const sourceId = sourcePackIdForExportBlock(block);
    const label = block.pack.title ?? sourceId ?? block.pack.name ?? t("Import.UnknownPack");
    if (block.count != null && block.count !== block.entries.length) throw new Error(t("Validation.IncorrectCount", { label }));
    const existing = findTargetPackForExportBlock(block, availablePackIds);
    // Empty exports are legitimate, but must never erase a destination.
    if (!block.entries.length || (!existing && options.createMissingPacks === false)) {
      skipped.push(label);
      continue;
    }
    if (sourceId && sources.has(sourceId)) throw new Error(t("Validation.DuplicateSource", { sourceId }));
    sources.add(sourceId);
    if (!existing && !folderId) throw new Error(t("Validation.MissingDestination"));
    const target = existing ?? planWorldCompendium(block, reserved);
    if (destinations.has(target.collection)) throw new Error(t("Validation.MultipleSources", { pack: target.collection }));
    destinations.add(target.collection);
    const documentIdMap = buildDocumentIdMap(block.entries, { preserveIds });
    const packPayload = { ...block, schema: payload.schema, exporter: payload.exporter, folders: block.folders ?? [] };
    pairs.push({ target, missing: !existing, packPayload, documentIdMap });
  }

  await progress.checkpoint("Planning import", payload.packs.length, payload.packs.length, "packs");
  const referencePlan = pairs.map(({ packPayload, target, documentIdMap }) =>
    buildPackReferencePlan(packPayload, target, documentIdMap)
  ).filter(entry => entry.sourcePackId);

  for (const [index, pair] of pairs.entries()) {
    progress.setPackContext(index + 1, pairs.length, pair.target.collection);
    try {
      pair.plan = await preparePackImport(pair.target, pair.packPayload, {
        ...options, referencePlan, documentIdMap: pair.documentIdMap
      }, progress);
    } catch (err) {
      if (err instanceof OperationCancelled) throw err;
      throw new Error(`${pair.target.collection}: ${err.message}`, { cause: err });
    }
  }
  return { pairs, skipped, referencePlanSize: referencePlan.length };
}

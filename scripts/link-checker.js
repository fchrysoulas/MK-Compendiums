import { waitFormDialog } from './dialogs.js';
import { findCompendiumReferences, isPotentialCompendiumUuid, normalizeReferenceUuid } from './compendium-references.js';
import {
  collectionValues,
  documentIdOf,
  ensurePackWritable,
  error,
  escapeHtml,
  getDocumentClassForPack,
  getDocumentSource,
  getFolderName,
  getPackTitle,
  getRawCompendiumIndex,
  normalizeFolderReference,
  notifyInfo,
  resetCompendiumIndexCache,
  resolvePack,
  warn
} from './utils.js';

export { isPotentialCompendiumUuid, normalizeReferenceUuid } from './compendium-references.js';


function getPackDocumentName(pack) {
  return pack?.documentName ?? pack?.metadata?.type ?? "Document";
}

function packCanContainItems(pack) {
  return ["Item", "Actor"].includes(getPackDocumentName(pack));
}

function getEmbeddedItems(source) {
  if (Array.isArray(source?.items)) return source.items;
  if (Array.isArray(source?.items?.contents)) return source.items.contents;
  return [];
}

function getEmbeddedDocumentsByName(source, documentName) {
  const collectionKeys = {
    ActiveEffect: "effects",
    AmbientLight: "lights",
    Card: "cards",
    Combatant: "combatants",
    Drawing: "drawings",
    Item: "items",
    JournalEntryPage: "pages",
    MeasuredTemplate: "templates",
    Note: "notes",
    PlaylistSound: "sounds",
    Region: "regions",
    RegionBehavior: "behaviors",
    TableResult: "results",
    Tile: "tiles",
    Token: "tokens",
    TokenDocument: "tokens",
    Wall: "walls"
  };
  const key = collectionKeys[documentName] ?? `${String(documentName ?? "").toLocaleLowerCase()}s`;
  const collection = source?.[key];
  if (Array.isArray(collection)) return collection;
  if (Array.isArray(collection?.contents)) return collection.contents;
  return [];
}

function getItemSourceUuid(pack, documentId, itemId, { actorId = null } = {}) {
  if (actorId && itemId) return `Compendium.${pack.collection}.${actorId}.Item.${itemId}`;
  return `Compendium.${pack.collection}.${documentId}`;
}

function getWorldItemSourceUuid(documentId, itemId, { actorId = null } = {}) {
  if (actorId && itemId) return `Actor.${actorId}.Item.${itemId}`;
  return `Item.${documentId}`;
}

function getWorldFolderName(folderId) {
  if (!folderId) return "";
  const folder = game.folders?.get?.(folderId);
  return folder ? getFolderName(folder) : String(folderId);
}

function getItemContexts(pack, document, source, documentId) {
  const documentName = getPackDocumentName(pack);

  if (documentName === "Item") {
    const itemId = documentIdOf(source) ?? documentId;
    return [{
      itemSource: source,
      itemPath: [],
      itemId,
      actorId: null,
      actorName: "",
      actorType: "",
      actorUuid: "",
      containerName: "",
      containerType: "Compendium Item"
    }];
  }

  if (documentName !== "Actor") return [];

  const actorId = documentIdOf(source) ?? documentId;
  const actorName = source?.name ?? document?.name ?? "(Unnamed Actor)";
  const actorType = source?.type ?? "Actor";
  const actorUuid = `Compendium.${pack.collection}.${actorId}`;

  return getEmbeddedItems(source)
    .map((itemSource, index) => ({
      itemSource,
      itemPath: ["items", index],
      itemId: documentIdOf(itemSource),
      actorId,
      actorName,
      actorType,
      actorUuid,
      containerName: actorName,
      containerType: actorType
    }))
    .filter(context => context.itemSource && context.itemId);
}

function getWorldItemContexts(document, source, documentName) {
  const documentId = documentIdOf(source) ?? documentIdOf(document);
  if (!documentId) return [];

  if (documentName === "Item") {
    return [{
      itemSource: source,
      itemPath: [],
      itemId: documentId,
      actorId: null,
      actorName: "",
      actorType: "",
      actorUuid: "",
      containerName: "",
      containerType: "World Item"
    }];
  }

  if (documentName !== "Actor") return [];

  const actorName = source?.name ?? document?.name ?? "(Unnamed Actor)";
  const actorType = source?.type ?? "Actor";
  const actorUuid = `Actor.${documentId}`;

  return getEmbeddedItems(source)
    .map((itemSource, index) => ({
      itemSource,
      itemPath: ["items", index],
      itemId: documentIdOf(itemSource),
      actorId: documentId,
      actorName,
      actorType,
      actorUuid,
      containerName: actorName,
      containerType: actorType
    }))
    .filter(context => context.itemSource && context.itemId);
}


function formatReferencePath(path) {
  if (!Array.isArray(path) || !path.length) return "(root)";

  return path.map((part, index) => {
    if (typeof part === "number") return `[${part}]`;
    const key = String(part);
    if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)) return index ? `.${key}` : key;
    return `[${JSON.stringify(key)}]`;
  }).join("");
}

function getValueAtPath(source, path) {
  let current = source;
  for (const part of path ?? []) current = current?.[part];
  return current;
}

function setValueAtPath(source, path, value) {
  if (!source || !Array.isArray(path) || !path.length) return false;

  let current = source;
  for (let i = 0; i < path.length - 1; i += 1) {
    current = current?.[path[i]];
    if (!current) return false;
  }

  current[path[path.length - 1]] = value;
  return true;
}

function getRepairData(item, path, nextValue) {
  const hasLiteralDot = path.some(part => typeof part === "string" && part.includes("."));
  // Send nested data for literal dots, or the complete containing array for numeric paths.
  const boundary = hasLiteralDot ? 0 : path.findIndex(part => typeof part === "number");
  if (boundary < 0) return { [path.join(".")]: nextValue };

  setValueAtPath(item, path, nextValue);
  if (boundary === 0) return item;
  const containerPath = path.slice(0, boundary);
  return { [containerPath.join(".")]: getValueAtPath(item, containerPath) };
}

function pathPartEquals(value, expected) {
  return String(value ?? "").toLowerCase() === expected;
}

function shouldSkipPath(path) {
  if (!Array.isArray(path) || !path.length) return false;
  if (pathPartEquals(path[0], "_stats")) return true;

  const isFlagsPath = pathPartEquals(path[0], "flags");
  if (isFlagsPath && pathPartEquals(path[1], "scene-packer")) return true;
  if (isFlagsPath && pathPartEquals(path[1], "core") && pathPartEquals(path[path.length - 1], "sourceid")) return true;
  return false;
}

export function findUuidReferencesInSource(source) {
  const references = [];
  const seenObjects = new Set();

  const walk = (value, path = []) => {
    if (value == null || shouldSkipPath(path)) return;
    if (typeof value === "string") {
      const pathLabel = formatReferencePath(path);
      for (const reference of findCompendiumReferences(value)) {
        references.push({ ...reference, path, pathLabel, sourceValue: value });
      }
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((entry, index) => walk(entry, [...path, index]));
      return;
    }
    if (typeof value === "object") {
      if (seenObjects.has(value)) return;
      seenObjects.add(value);
      for (const [key, child] of Object.entries(value)) walk(child, [...path, key]);
    }
  };

  walk(source);
  return references;
}

function findEmbeddedTarget(source, path) {
  for (let i = 0; source && i < path.length; i += 2) {
    source = getEmbeddedDocumentsByName(source, path[i]).find(entry => documentIdOf(entry) === path[i + 1]);
  }
  return source;
}

function resolveOnce(cache, key, resolve) {
  if (!cache?.has(key)) {
    const result = Promise.resolve().then(resolve);
    if (!cache) return result;
    cache.set(key, result);
  }
  return cache.get(key);
}

async function resolveCompendiumUuid(uuid, cache) {
  const [documentUuid] = uuid.split("#", 1);
  const packs = collectionValues(game.packs)
    .filter(pack => pack?.collection)
    .sort((a, b) => b.collection.length - a.collection.length);
  const pack = packs.find(candidate => documentUuid.startsWith(`Compendium.${candidate.collection}.`));
  if (!pack) return { found: false, reason: "Target compendium pack was not found." };

  const remainder = documentUuid.slice(`Compendium.${pack.collection}.`.length).split(".");
  const documentName = getPackDocumentName(pack);
  if (remainder[0] === documentName) remainder.shift();

  const documentId = remainder.shift();
  if (!documentId) return { found: false, reason: "Target document ID is missing." };
  if (remainder.length % 2) return { found: false, reason: "Target UUID has an incomplete embedded document path." };

  try {
    const index = await resolveOnce(cache, `index:${pack.collection}`, async () => {
      if (!pack.getIndex) throw new Error("Target pack has no index.");
      const entries = await getRawCompendiumIndex(pack, { linkAudit: true });
      return new Map(entries.map(entry => [documentIdOf(entry), entry]));
    });
    const indexEntry = index.get(documentId);
    if (!indexEntry) return { found: false, reason: "Target document was not found." };
    if (findEmbeddedTarget(indexEntry, remainder)) return { found: true };
  } catch {
    // If even the basic index is unavailable, try loading the parent directly.
  }

  const unverified = {
    found: false, unverified: true, degraded: true,
    reason: "The target could not be verified because its compendium document could not be loaded."
  };
  try {
    const source = await resolveOnce(cache, `document:${pack.collection}.${documentId}`, async () =>
      getDocumentSource(await pack.getDocument?.(documentId))
    );
    if (!source) return unverified;
    if (!findEmbeddedTarget(source, remainder)) {
      return { found: false, reason: "Target embedded document was not found." };
    }
    return { found: true };
  } catch {
    return unverified;
  }
}

async function resolveUuid(uuid, cache) {
  if (!uuid) return { found: false, reason: "Empty UUID." };
  if (!isPotentialCompendiumUuid(uuid)) return { found: false, reason: "UUID is not a compendium UUID." };
  return resolveOnce(cache, uuid, () => resolveCompendiumUuid(uuid, cache));
}

async function collectBrokenLinksForItemContext({
  brokenLinks,
  resolutionCache,
  includeUnverified,
  sourceScope,
  itemContext,
  documentId,
  documentName,
  folderId = null,
  folderName = "",
  pack = null,
  packTitle = "",
  worldCollection = ""
}) {
  const itemSource = itemContext.itemSource;
  const itemId = itemContext.itemId;
  const itemName = itemSource?.name ?? "(Unnamed Item)";
  const itemType = itemSource?.type ?? "Item";
  const itemImg = itemSource?.img ?? itemSource?.thumb ?? itemSource?.thumbnail ?? "icons/svg/item-bag.svg";

  for (const reference of findUuidReferencesInSource(itemSource)) {
    const fullPath = [...itemContext.itemPath, ...reference.path];
    const fullPathLabel = formatReferencePath(fullPath);
    const resolution = await resolveUuid(reference.normalizedUuid, resolutionCache);
    if (resolution.found || (resolution.unverified && !includeUnverified)) continue;

    const sourceUuid = sourceScope === "world"
      ? getWorldItemSourceUuid(documentId, itemId, { actorId: itemContext.actorId })
      : getItemSourceUuid(pack, documentId, itemId, { actorId: itemContext.actorId });

    brokenLinks.push({
      id: `${sourceScope}:${pack?.collection ?? worldCollection}:${documentId}:${itemId}:${fullPathLabel}:${reference.normalizedUuid}:${reference.start ?? 0}`,
      sourceScope,
      packId: pack?.collection ?? "",
      packTitle: packTitle || (sourceScope === "world" ? "World" : getPackTitle(pack)),
      worldCollection,
      documentName,
      documentId,
      folderId,
      folderName,
      itemId,
      itemName,
      itemType,
      itemImg,
      actorId: itemContext.actorId,
      actorName: itemContext.actorName,
      actorType: itemContext.actorType,
      actorUuid: itemContext.actorUuid,
      containerName: itemContext.containerName,
      containerType: itemContext.containerType,
      sourceName: itemName,
      sourceType: itemType,
      sourceImg: itemImg,
      sourceUuid,
      reason: resolution.reason,
      resolutionDegraded: resolution.degraded === true,
      resolutionUnverified: resolution.unverified === true,
      ...reference,
      path: fullPath,
      pathLabel: fullPathLabel,
      referencePath: reference.path,
      referencePathLabel: reference.pathLabel,
      itemPath: itemContext.itemPath,
      itemPathLabel: formatReferencePath(itemContext.itemPath)
    });
  }
}

function sortBrokenLinks(brokenLinks) {
  return brokenLinks.sort((a, b) =>
    (a.sourceScope ?? "").localeCompare(b.sourceScope ?? "")
    || (a.packTitle ?? "").localeCompare(b.packTitle ?? "")
    || (a.sourceName ?? "").localeCompare(b.sourceName ?? "")
    || (a.pathLabel ?? "").localeCompare(b.pathLabel ?? "")
    || (a.normalizedUuid ?? "").localeCompare(b.normalizedUuid ?? "")
  );
}

export async function findBrokenLinksInPacks(packs, { shouldScanDocument = null, onPackScanned = null, resolutionCache = new Map(), includeUnverified = false } = {}) {
  const brokenLinks = [];

  for (const pack of packs ?? []) {
    if (!pack?.getIndex || !packCanContainItems(pack)) continue;

    let documents = [];
    let degraded = false;
    try {
      documents = await getRawCompendiumIndex(pack, {
        linkAudit: true,
        onFallback: err => {
          degraded = true;
          console.warn(`MK-Compendiums | ${getPackTitle(pack)} rejected the deep link-audit index. Falling back to the basic index.`, err);
        }
      });
    } catch (err) {
      console.warn(`MK-Compendiums | Could not load index data for link check in ${getPackTitle(pack)}.`, err);
      onPackScanned?.(pack, { failed: true, degraded: false });
      continue;
    }

    for (const document of documents) {
      const source = getDocumentSource(document);
      const documentId = documentIdOf(source) ?? documentIdOf(document);
      if (!source || !documentId) continue;
      if (shouldScanDocument && !shouldScanDocument(document, source, pack)) continue;

      for (const itemContext of getItemContexts(pack, document, source, documentId)) {
        await collectBrokenLinksForItemContext({
          brokenLinks,
          resolutionCache,
          includeUnverified,
          sourceScope: "compendium",
          itemContext,
          documentId,
          documentName: getPackDocumentName(pack),
          folderId: normalizeFolderReference(source?.folder),
          pack,
          packTitle: getPackTitle(pack)
        });
      }
    }

    onPackScanned?.(pack, { failed: false, degraded });
  }

  return sortBrokenLinks(brokenLinks);
}

export async function findBrokenLinksInWorld({ includeItems = true, includeActors = true, resolutionCache = new Map(), includeUnverified = false } = {}) {
  const brokenLinks = [];
  const worldDocuments = [];

  if (includeItems) {
    for (const document of collectionValues(game.items)) worldDocuments.push({ document, documentName: "Item", worldCollection: "World Items" });
  }
  if (includeActors) {
    for (const document of collectionValues(game.actors)) worldDocuments.push({ document, documentName: "Actor", worldCollection: "World Actors" });
  }

  for (const { document, documentName, worldCollection } of worldDocuments) {
    const source = getDocumentSource(document);
    const documentId = documentIdOf(source) ?? documentIdOf(document);
    if (!source || !documentId) continue;

    const folderId = normalizeFolderReference(source?.folder);
    const folderName = getWorldFolderName(folderId);

    for (const itemContext of getWorldItemContexts(document, source, documentName)) {
      await collectBrokenLinksForItemContext({
        brokenLinks,
        resolutionCache,
        includeUnverified,
        sourceScope: "world",
        itemContext,
        documentId,
        documentName,
        folderId,
        folderName,
        packTitle: worldCollection,
        worldCollection
      });
    }
  }

  return sortBrokenLinks(brokenLinks);
}

function getFixedStringValue(text, link, { replacementUuid, clear }) {
  if (typeof text !== "string" || (link.sourceValue != null && text !== link.sourceValue)) return text;

  const matches = findCompendiumReferences(text).filter(reference =>
    reference.syntax === link.syntax && reference.normalizedUuid === link.normalizedUuid
    && (link.start == null || reference.start === link.start)
  );
  if (matches.length !== 1) return text;

  const { syntax, start, end, targetStart, targetEnd, label } = matches[0];
  if (clear) return text.slice(0, start) + label + text.slice(end);
  if (syntax === "inline-compendium") {
    return text.slice(0, start) + "@UUID[" + text.slice(start + "@Compendium[".length, targetStart)
      + replacementUuid + text.slice(targetEnd);
  }
  return text.slice(0, targetStart) + replacementUuid + text.slice(targetEnd);
}

async function validateReplacementUuid(replacementUuid, { clear = false } = {}) {
  if (clear) return "";
  const normalizedReplacement = normalizeReferenceUuid(replacementUuid);

  if (!isPotentialCompendiumUuid(normalizedReplacement)) {
    warn("Enter a valid compendium UUID, such as Compendium.package.pack.documentId.");
    return null;
  }

  const resolution = await resolveUuid(normalizedReplacement, new Map());
  if (!resolution.found) {
    warn(`Replacement compendium UUID could not be resolved: ${normalizedReplacement}. ${resolution.reason}`);
    return null;
  }
  return normalizedReplacement;
}

export async function applyBrokenLinkFix(link, { replacementUuid = "", clear = false } = {}) {
  if (!game.user?.isGM) {
    warn("Only the GM can fix compendium links.");
    return null;
  }
  if (!link || link.resolutionUnverified) return null;

  const isWorld = link.sourceScope === "world";
  const pack = isWorld ? null : resolvePack(link.packId);
  if (!isWorld && !pack) {
    warn("Compendium pack not found.");
    return null;
  }

  const normalizedReplacement = await validateReplacementUuid(replacementUuid, { clear });
  if (normalizedReplacement === null || (pack && !await ensurePackWritable(pack))) return null;

  try {
    const parent = pack
      ? await pack.getDocument(link.documentId)
      : link.actorId ? game.actors?.get?.(link.actorId) : game.items?.get?.(link.documentId);
    const item = link.actorId ? parent?.items?.get?.(link.itemId) : parent;
    if (!item) {
      warn("Source item not found.");
      return null;
    }

    // Older scan results also carry itemPath; never use its array index to address an Actor's Item.
    const path = link.referencePath ?? (link.actorId && pack ? link.path?.slice(2) : link.path);
    if (!path?.length) return null;
    const source = getDocumentSource(item);
    const currentValue = getValueAtPath(source, path);
    const nextValue = getFixedStringValue(currentValue, link, { replacementUuid: normalizedReplacement, clear });
    if (nextValue === currentValue) {
      warn("The link or its field has changed. Re-run the link check before repairing it.");
      return null;
    }

    const updateData = getRepairData(source, path, nextValue);
    let updated;
    if (link.actorId) {
      [updated] = await parent.updateEmbeddedDocuments("Item", [{ ...updateData, _id: link.itemId }]);
    } else if (pack) {
      const documentClass = getDocumentClassForPack(pack);
      [updated] = await documentClass.updateDocuments([{ ...updateData, _id: link.documentId }], { pack: pack.collection });
    } else {
      delete updateData._id;
      updated = await item.update(updateData);
    }

    if (!updated) {
      warn("Foundry did not apply the link repair.");
      return null;
    }

    if (pack) {
      resetCompendiumIndexCache(pack);
      pack.render?.({ force: false });
      ui.compendium?.render?.({ force: false });
    }

    notifyInfo("Broken compendium UUID " + (clear ? "cleared" : "replaced") + " in " + link.sourceName + ".");
    return {
      ...(pack ? { packId: pack.collection } : { sourceScope: "world", itemId: link.itemId, actorId: link.actorId }),
      documentId: link.documentId,
      path: link.pathLabel,
      replacementUuid: normalizedReplacement,
      cleared: clear
    };
  } catch (err) {
    error("Failed to fix broken compendium UUID.", err);
    return null;
  }
}

export function getBrokenLinkFixDialogContent(link) {
  const assignedActor = link.actorName
    ? `${link.actorName}${link.actorType ? ` (${link.actorType})` : ""}`
    : "None - standalone item";
  const sourceLabel = link.sourceScope === "world" ? "Source" : "Pack";

  return `
    <form class="mkcm-broken-link-form">
      <p><strong>Item:</strong> ${escapeHtml(link.itemName ?? link.sourceName)}${link.itemType ? ` (${escapeHtml(link.itemType)})` : ""}</p>
      <p><strong>Assigned Actor:</strong> ${escapeHtml(assignedActor)}</p>
      <p><strong>${sourceLabel}:</strong> ${escapeHtml(link.packTitle)}</p>
      <p><strong>Source UUID:</strong> <code>${escapeHtml(link.sourceUuid)}</code></p>
      <p><strong>Field:</strong> <code>${escapeHtml(link.pathLabel)}</code></p>
      <p><strong>Broken compendium UUID:</strong> <code>${escapeHtml(link.normalizedUuid)}</code></p>
      <div class="form-group">
        <label>Replacement compendium UUID</label>
        <input type="text" name="replacementUuid" value="" placeholder="Compendium.package.pack.documentId" autocomplete="off" />
      </div>
      <div class="form-group">
        <label><input type="checkbox" name="clearLink" /> Clear the broken link instead of replacing it</label>
      </div>
      <p class="notes">Replacement UUIDs are resolved before any update is written. Locked compendiums must be unlocked explicitly before using the fixer.</p>
    </form>
  `;
}

export async function openBrokenLinkFixDialog(link) {
  if (!link) return null;

  const formResult = await waitFormDialog({
    title: "Fix Broken Compendium UUID",
    content: getBrokenLinkFixDialogContent(link),
    submitLabel: "Apply Fix",
    submitIcon: "fa-solid fa-wrench",
    getResult: form => {
      if (!form) return null;
      const data = new FormData(form);
      return {
        replacementUuid: String(data.get("replacementUuid") ?? ""),
        clear: data.get("clearLink") === "on"
      };
    }
  });

  if (!formResult) return null;
  return applyBrokenLinkFix(link, formResult);
}

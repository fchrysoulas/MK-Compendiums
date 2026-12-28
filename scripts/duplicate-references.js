import { t } from "./i18n.js";
import { findEmbeddedTarget, findUuidReferencesInSource } from "./link-checker.js";
import { rewriteStringReferences, collectionValues, documentIdOf, getDocumentSource, getPackTitle, resolvePack } from "./utils.js";
import { requireGM } from "./duplicate-review.js";

// Only scan content collections. Never search user records, settings, or chat history.
const WORLD = {
  Actor: "actors", Item: "items", JournalEntry: "journal", RollTable: "tables",
  Scene: "scenes", Macro: "macros", Playlist: "playlists", Cards: "cards",
  Combat: "combats", Adventure: "adventures"
};

const EMBEDDED = {
  Actor: { Item: "items", ActiveEffect: "effects" }, Item: { ActiveEffect: "effects" },
  JournalEntry: { JournalEntryPage: "pages" }, RollTable: { TableResult: "results" },
  Cards: { Card: "cards" }, Playlist: { PlaylistSound: "sounds" }, Combat: { Combatant: "combatants" }
};

export function worldCollection(type) {
  return game.collections?.get?.(type) ?? game[WORLD[type]];
}

export function embeddedDocument(parent, { type, key, id }) {
  return parent?.getEmbeddedDocument?.(type, id) ?? parent?.[key]?.get?.(id);
}

export async function readSource(source) {
  requireGM();
  const doc = source.packId ? await resolvePack(source.packId)?.getDocument?.(source.id)
    : worldCollection(source.documentName)?.get?.(source.id);
  if (!doc || documentIdOf(doc) !== source.id) throw new Error(t("Cleanup.Stale"));
  return doc;
}

function targetOf(uuid, targets) {
  const [base] = uuid.split("#");
  const [, pkg, name, ...parts] = base.split(".");
  const pack = targets.get(pkg + "." + name);
  if (!pack) return null;
  if (parts[0] === pack.documentName) parts.shift();
  const copy = pack.copies.get(parts.shift());
  return copy ? { copy, tail: parts } : null;
}

function safePath(path) {
  return path.length && path.every(key => typeof key === "number" ||
    (key && !key.includes(".") && !key.startsWith("-=") && !["__proto__", "constructor", "prototype"].includes(key)));
}

function identity({ documentName, packId, id }) {
  return { documentName, packId, id };
}

function scanFields(data, type, chain, source, targets, plan, keep) {
  const fields = { ...data };
  const embedded = { ...EMBEDDED[type], ...globalThis.CONFIG?.[type]?.documentClass?.metadata?.embedded };
  for (const [childType, key] of Object.entries(embedded)) {
    if (!Array.isArray(fields[key])) continue;
    for (const child of fields[key]) {
      scanFields(child, childType, [...chain, { type: childType, key, id: documentIdOf(child) }], source, targets, plan, keep);
    }
    delete fields[key];
  }
  const prefix = chain.map(part => `${part.type}[${part.id}].`).join("");
  const byField = new Map();
  for (const ref of findUuidReferencesInSource(fields)) {
    const target = targetOf(ref.normalizedUuid, targets);
    if (!target) continue;
    const { copy, tail } = target;
    let change = byField.get(ref.pathLabel);
    if (!change) {
      change = {
        chain, path: ref.path, label: prefix + ref.pathLabel, before: ref.sourceValue,
        after: keep ? rewriteStringReferences(ref.sourceValue, null, { plan }) : null, targets: []
      };
      byField.set(ref.pathLabel, change);
    }
    change.targets.push(identity(copy));
    if (!safePath(ref.path) || chain.some(part => !part.id)
      || (type === "Macro" && ref.path[0] === "command") || source.documentName === "Adventure"
      || ref.path.some(key => ["_id", "_stats", "ownership", "script"].includes(key))) {
      change.reason = t("Cleanup.Unsupported");
    } else if (keep && (tail.length % 2 || !findEmbeddedTarget(keep.source, tail)
      || (ref.normalizedUuid.includes("#") && copy.content !== keep.content))) {
      change.reason = t("Cleanup.Embedded");
    }
  }
  source.changes.push(...byField.values());

  // Some table results store a collection/id pair instead of documentUuid.
  if (type === "TableResult") {
    const copy = targets.get(data.documentCollection)?.copies.get(data.documentId);
    if (copy) {
      source.changes.push({
        chain, label: prefix + "documentId", targets: [identity(copy)], pair: true,
        before: { documentCollection: data.documentCollection, documentId: data.documentId },
        after: keep ? { documentCollection: keep.packId, documentId: keep.id } : null,
        reason: source.documentName === "Adventure" || chain.some(part => !part.id) ? t("Cleanup.Unsupported") : ""
      });
    }
  }
}

export async function inspectReferences(copies, keep, progress, { deleting = false } = {}) {
  requireGM();
  const targets = new Map();
  const plan = new Map();
  for (const copy of copies) {
    const { packId, documentName, id } = copy;
    if (!targets.has(packId)) {
      targets.set(packId, { documentName, copies: new Map() });
      if (keep) plan.set(packId, { documentName, targetPackId: keep.packId, documentIdMap: new Map() });
    }
    targets.get(packId).copies.set(id, copy);
    if (keep) plan.get(packId).documentIdMap.set(id, keep.id);
  }

  const result = { sources: [], issues: [], scanned: 0 };
  async function scan(collection, documentName, pack = null) {
    const packId = pack?.collection ?? "";
    const label = pack ? getPackTitle(pack) : documentName;
    progress.context = label;
    await progress.checkpoint("Reading document data");
    try {
      const loaded = pack ? await pack.getDocuments() : collection;
      if (!loaded || collection?.invalidDocumentIds?.size || pack?.invalidDocumentIds?.size) {
        throw new Error(t("Cleanup.Unreadable"));
      }
      const documents = collectionValues(loaded);
      if (pack?.index?.size) {
        const ids = new Set(documents.map(documentIdOf));
        if (collectionValues(pack.index).some(entry => !ids.has(documentIdOf(entry)))) {
          result.issues.push(`${label}: ${t("Cleanup.Unreadable")}`);
        }
      }
      for (const [index, document] of documents.entries()) {
        requireGM();
        await progress.checkpoint("Checking links", index, documents.length);
        const data = getDocumentSource(document);
        const id = documentIdOf(data);
        if (!id || document.invalid) throw new Error(t("Cleanup.Unreadable"));
        if (deleting && targets.get(packId)?.copies.has(id)) continue;
        const source = { packId, documentName, id, name: data.name || id, changes: [], locked: !!pack?.locked };
        scanFields(data, documentName, [], source, targets, plan, keep);
        result.scanned++;
        if (!source.changes.length) continue;
        source.before = data;
        result.sources.push(source);
      }
    } catch (err) {
      progress.check();
      requireGM();
      result.issues.push(`${label}: ${err.message}`);
    }
  }

  // Never apply the duplicate list's package, folder or type filters to incoming links.
  for (const pack of collectionValues(game.packs)) {
    await scan(null, pack.documentName ?? pack.metadata?.type, pack);
  }
  for (const type of Object.keys(WORLD)) {
    const collection = worldCollection(type);
    if (collection) await scan(collection, type);
  }
  progress.check();
  requireGM();
  return result;
}

const UUID_PATH = String.raw`[\w-]+(?:\.[\w-]+){2,}(?:#[\w%~-]+)?`;
const VALID_PATH = new RegExp(`^${UUID_PATH}$`);
const REFERENCE_PATTERN = new RegExp(
  String.raw`@(UUID|Compendium)\[([^\]\r\n]+)\](?:\{([^}]*)\})?|(?<![\w.@/-])(Compendium\.${UUID_PATH})(?![\w/#-]|\.[\w-])`,
  "dg"
);

function isRegisteredPack(packId) {
  return !!globalThis.game?.packs?.get?.(packId);
}

function normalizeTarget(rawUuid, legacy, isKnownPack) {
  const prefixed = rawUuid.startsWith("Compendium.");
  const path = prefixed ? rawUuid.slice("Compendium.".length) : rawUuid;
  if (!VALID_PATH.test(path)) return "";
  if (prefixed) return rawUuid;
  const packId = path.split(".", 2).join(".");
  return legacy || isKnownPack(packId) ? `Compendium.${path}` : "";
}

export function findCompendiumReferences(text, isKnownPack = isRegisteredPack) {
  const references = [];
  for (const match of text.matchAll(REFERENCE_PATTERN)) {
    const [token, command, inlineTarget, label, directTarget] = match;
    const target = inlineTarget ?? directTarget;
    const rawUuid = target.trim();
    const normalizedUuid = normalizeTarget(rawUuid, command === "Compendium", isKnownPack);
    if (!normalizedUuid) continue;

    const targetIndex = match.indices[command ? 2 : 4][0] + target.length - target.trimStart().length;
    references.push({
      syntax: command ? (command === "Compendium" ? "inline-compendium" : "inline-uuid") : "direct",
      rawUuid,
      normalizedUuid,
      label: label ?? "",
      start: match.index,
      end: match.index + token.length,
      targetStart: targetIndex,
      targetEnd: targetIndex + rawUuid.length
    });
  }

  // An old unprefixed UUID is only recognizable as a bare reference when it fills the field.
  const trimmed = text.trim();
  if (!references.length && !trimmed.startsWith("Compendium.")) {
    const normalizedUuid = normalizeTarget(trimmed, false, isKnownPack);
    if (normalizedUuid) {
      const start = text.length - text.trimStart().length;
      const end = start + trimmed.length;
      references.push({
        syntax: "direct", rawUuid: trimmed, normalizedUuid, label: "", start, end,
        targetStart: start, targetEnd: end
      });
    }
  }
  return references;
}

export function normalizeReferenceUuid(value, { legacyCompendium = false } = {}) {
  let text = String(value ?? "").trim();
  if (!text.startsWith("@")) text = text.replace(/[.,;:!?)}\]]+$/, "");
  const [reference] = findCompendiumReferences(text);
  if (reference?.start === 0 && reference.end === text.length) return reference.normalizedUuid;
  return legacyCompendium ? normalizeTarget(text, true, isRegisteredPack) || text : text;
}

export function isPotentialCompendiumUuid(value) {
  const uuid = normalizeReferenceUuid(value);
  return uuid.startsWith("Compendium.") && VALID_PATH.test(uuid.slice("Compendium.".length));
}

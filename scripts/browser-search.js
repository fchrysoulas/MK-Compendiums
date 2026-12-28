export function normalizeSearchScope(scope) {
  return scope === "name" || scope === "description" ? scope : "all";
}

function parseTerms(query) {
  // Preserve plain queries verbatim, including spaces within document names.
  if (!/(?:^|\s)["-]/u.test(query)) return { required: query ? [query] : [], excluded: [] };
  const required = [];
  const excluded = [];
  let hasPhrase = false;
  // Recognize operators only at word boundaries. Keep embedded hyphens and
  // unmatched quotes literal, including measurements such as 6".
  for (const [, minus, phrase, word] of query.matchAll(/(?:^|\s)(-?)(?:"([^"]*)"(?=\s|$)|(\S+))/gu)) {
    const term = (phrase ?? word).trim();
    if (!term || word === "-") continue;
    if (phrase !== undefined) hasPhrase = true;
    (minus ? excluded : required).push(term);
  }
  // Plain multi-word queries historically matched one contiguous substring.
  if (!hasPhrase && !excluded.length && required.length > 1) return { required: [required.join(" ")], excluded };
  return { required, excluded, hasPhrase };
}

export function compileBrowserSearch({ query = "", searchScope }) {
  const scope = normalizeSearchScope(searchScope);
  const { required, excluded, hasPhrase } = parseTerms(query.toLocaleLowerCase().trim());
  const active = required.length > 0 || excluded.length > 0;
  const deep = active && scope !== "name";
  return {
    deep,
    needsFolderPath: active && scope === "all",
    // Missing descriptions cannot establish that an excluded term is absent.
    needsFullIndex: deep && (scope === "description" || excluded.length > 0),
    matches(entry, folderPath) {
      if (!active) return true;
      const description = deep ? entry.descriptionSearchText ?? "" : "";
      let metadata = "";
      if (scope === "name") metadata = entry.name.toLocaleLowerCase();
      if (scope === "all") {
        // A phrase must not span the end of one field and the start of another.
        metadata = [entry.name, entry.type, entry.packTitle, entry.packageName, folderPath].join(hasPhrase ? "\n" : " ").toLocaleLowerCase();
      }
      const includes = term => metadata.includes(term) || description.includes(term);
      return required.every(includes) && !excluded.some(includes);
    }
  };
}

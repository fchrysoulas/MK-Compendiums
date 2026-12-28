import english from "../lang/en.json" with { type: "json" };
import { MODULE_ID } from "./constants.js";

// Resolve at render time: Foundry may not have initialized translations at module load.
export function t(key, data) {
  const id = `${MODULE_ID}.${key}`;
  const i18n = globalThis.game?.i18n;
  try {
    const value = data ? i18n?.format?.(id, data) : i18n?.localize?.(id);
    if (typeof value === "string" && value && value !== id) return value;
  } catch {
    // A localization failure must not interrupt a write or its recovery.
  }

  const [section, name] = key.split(".");
  const fallback = english[MODULE_ID][section]?.[name] ?? key;
  return fallback.replace(/\{(\w+)\}/g, (token, field) =>
    Object.hasOwn(data ?? {}, field) ? String(data[field]) : token);
}

export function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

// Translations are plain text. Escape once, after interpolation, for markup and attributes.
export function th(key, data) {
  return escapeHtml(t(key, data));
}

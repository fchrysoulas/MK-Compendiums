import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { MODULE_ID } from "../scripts/constants.js";
import { t, th } from "../scripts/i18n.js";
import { buildFiltersHtml, buildPaginationHtml } from "../scripts/browser-view.js";
import { confirmReplaceDirectoryPacks, getImportDialogContent } from "../scripts/import-dialogs.js";
import { OperationProgress } from "../scripts/progress.js";
import { exportPackToJson } from "../scripts/exporter.js";

beforeEach(() => {
  globalThis.game = { user: {} };
});

test("the manifest registers English and all UI translation keys have nonempty text", () => {
  const manifest = JSON.parse(readFileSync(new URL("../module.json", import.meta.url)));
  const { path } = manifest.languages.find(language => language.lang === "en");
  const english = JSON.parse(readFileSync(new URL("../" + path, import.meta.url)))[MODULE_ID];
  const scripts = new URL("../scripts/", import.meta.url);
  for (const file of readdirSync(scripts).filter(file => file.endsWith(".js"))) {
    const source = readFileSync(new URL(file, scripts), "utf8");
    // Include keys selected by ternaries and the progress phase lookup table.
    for (const [, section, name] of source.matchAll(/"([A-Z]\w+)\.(\w+)"/g)) {
      assert.ok(english[section]?.[name]?.trim(), `${file}: ${section}.${name}`);
    }
  }
});

test("English works before init, for missing keys, and if Foundry formatting fails", () => {
  assert.equal(t("Common.Search"), "Search");
  game.i18n = { localize: key => key, format: key => key };
  assert.equal(t("Common.Search"), "Search");
  assert.equal(t("Browser.ResultCount", { count: 0 }), "0 result(s).");
  assert.equal(t("Export.ConfirmPack", { pack: "$& {pack}" }), 'Export "$& {pack}" to JSON?');
  game.i18n.format = () => { throw new Error("not ready"); };
  assert.equal(th("Import.Locked", { pack: "<&>" }), "&lt;&amp;&gt; is locked.");
});

test("browser labels and ranges use Foundry localization without changing control identifiers", () => {
  game.i18n = {
    localize: key => key === "mk-compendiums.Common.Search" ? 'Find <entry> & "more"' : key,
    format: (key, data) => key === "mk-compendiums.Browser.Range"
      ? `${data.total} entries <${data.start}–${data.end}>` : key
  };
  const view = {
    browserState: { page: 2, results: Array(102) },
    documentNames: [], packageNames: [], entryTypes: []
  };
  assert.match(buildFiltersHtml(view), /data-action="search".*Find &lt;entry&gt; &amp; &quot;more&quot;/);
  assert.match(buildPaginationHtml(view), /102 entries &lt;101–102&gt;/);
});

test("translated import dialogs escape names and translations once, keeping mode values intact", async () => {
  game.i18n = {
    localize: key => key === "mk-compendiums.Import.UpsertOption" ? "Add & update" : key,
    format: (key, data) => key === "mk-compendiums.Import.ReplaceDirectoryQuestion"
      ? `${data.folder}: replace <${data.count}>?` : key
  };
  assert.match(getImportDialogContent({ title: "Test" }), /value="upsert" selected>Add &amp; update/);
  let prompt;
  globalThis.foundry = { applications: { api: { DialogV2: {
    confirm(options) { prompt = options; return false; }
  } } } };
  await confirmReplaceDirectoryPacks({ name: 'A & "B" <img>' }, 3);
  assert.match(prompt.content, /A &amp; &quot;B&quot; &lt;img&gt;: replace &lt;3&gt;/);
  assert.doesNotMatch(prompt.content, /<img>|&amp;amp;/);
});

test("notifications use translated plain text and still enforce the GM guard", async () => {
  let warning;
  globalThis.ui = { notifications: { warn(value) { warning = value; } } };
  game.i18n = { localize: key => key === "mk-compendiums.Notifications.GmExportPacks" ? "<GM> only" : key };
  assert.equal(await exportPackToJson("world.test"), null);
  assert.equal(warning, "&lt;GM&gt; only");
});

test("progress translates the visible counts but not callback fields", async () => {
  game.i18n = {
    localize: key => ({ "mk-compendiums.Steps.ReadingPack": "Loading", "mk-compendiums.Steps.Documents": "docs" })[key] ?? key,
    format: (key, data) => key === "mk-compendiums.Progress.Counts"
      ? `${data.phase}: ${data.remaining} ${data.unit} left` : key
  };
  let event;
  const progress = new OperationProgress("Test", { showProgress: false, onProgress: value => { event = value; } });
  progress.setPackContext(1, 2, "Items");
  await progress.checkpoint("Reading pack", 2, 5);
  assert.match(progress.summary, /Loading: 3 docs left/);
  assert.deepEqual(event, {
    phase: "Reading pack", context: "Pack 1 of 2: Items", completed: 2, total: 5, remaining: 3, unit: "documents"
  });
});

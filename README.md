# MK-Compendiums

Browse and search compendiums in **Foundry VTT v13 and v14**, regardless of game system. Players can use any pack they can see in Foundry. GMs can also compare packs, consolidate duplicates, check links, and transfer or back up content.

[Install](#installation) · [Browse and search](#browse-and-search) · [GM tools](#gm-tools) · [Macro API](#macro-api) · [Development](#development) · [Changelog](./CHANGELOG.md)

## Installation

1. In Foundry **Setup → Add-on Modules → Install Module**, paste this manifest URL and select **Install**:

   ```text
   https://github.com/fchrysoulas/MK-Compendiums/releases/latest/download/module.json
   ```

2. Open your world, enable **MK-Compendiums** under **Manage Modules**, and save.
3. Open **MK Compendium Browser** from the left Scene Controls toolbar, or right-click a pack in the Compendium Directory and choose **Open MK Compendium Browser**.

**Manual installation:** Download `mk-compendiums.zip` from the [latest release](https://github.com/fchrysoulas/MK-Compendiums/releases/latest). Extract it so the manifest is at `Data/modules/mk-compendiums/module.json`, restart Foundry, then follow steps 2 and 3.

## Browse and search

Select a pack or folder in the sidebar, or search across all visible packs. Filter by document type, entry type, or package. Open a result to view the document, or drag it to a Foundry field that accepts compendium UUIDs.

Search results and link audits show **100 entries per page**. Use the arrows or enter a page number and press **Enter**. Switching between **List** and **Icons** keeps your page. Pack and folder edits refresh the results, including changes made while the browser was closed.

### Search syntax

Searches ignore case. **All fields** checks names, entry types, pack titles, package names, folder paths, and descriptions. **Name only** and **Description only** apply to both matches and exclusions.

| Query | What it finds |
| --- | --- |
| `silver sword` | The words together, in that order. |
| `"silver sword" fire -cursed` | Both “silver sword” and “fire”, possibly in different fields, but not “cursed”. |
| `-"once per day"` | Any entry without that phrase. |

Empty quotes and a lone minus sign are ignored. **Name only** never requests descriptions. If a pack supplies only a basic index, **All fields** warns that matches may be incomplete. **Description only** and **All fields** with exclusions skip that pack rather than guess what its descriptions contain.

## GM tools

[Compare packs](#compare-packs) · [Find duplicates](#find-duplicates) · [Check links](#check-links) · [Import and export](#import-and-export) · [Back up selected packs](#back-up-selected-packs)

Select **Manage** beside Search to open the **Compendium Management** window. It runs both checks without changing your browser search. Switch between **Link Audit** and **Duplicates** to review the reports, or select **Scan both** to repeat the checks. To change scope, adjust the browser filters and select **Manage** again.

### Compare packs

Hover over or tab to a pack row, select **Compare packs**, and choose another pack of the same document type. The first pack is the **base**. Neither pack is changed or unlocked.

| Category | Meaning |
| --- | --- |
| **Added** | Only in the second pack. |
| **Removed** | Only in the base pack. |
| **Changed** | Same unique ID, different content. The report lists renames and changed field paths. |
| **Uncertain** | Missing or duplicate IDs, or unmatched entries with the same name and subtype but different IDs. These are not counted in the other categories. |

The comparison reads full documents, ignores root-level Foundry bookkeeping such as modification timestamps, and compares folder assignments by ID rather than folder definitions. Each category shows 50 entries per page.

### Find duplicates

Open **Manage → Duplicates**. The report finds copies **within and across** packs matching the browser's document type and package. Selecting a single pack, folder, entry type, or search term does not narrow this scan. Use the report's search box to filter its 50-entry pages by name, pack, folder, or ID.

- **Exact** copies match after ignoring root IDs, Foundry bookkeeping, folders, and sort order. Object key order does not matter; array order does.
- **Possible** matches share a document type, subtype, and name but differ in content. Names ignore case and extra whitespace. An identical pair and a third variant appear together under Possible, with the pair also under Exact. Blank names are excluded.

Select **Review** on the copy you intend to keep. **Keep** changes that choice and clears the selection. Compare the fields side by side, toggle **Show all fields**, or **Open** the original sheet. **Select** marks other copies for an action. Exact groups support multiple selections; possible matches are reviewed one at a time.

| Action | Effect |
| --- | --- |
| **References** | Inspect incoming links to every copy. Open the source sheet to check the field. |
| **Hide this scan** / **Ignore in world** | Dismiss this group until the next scan or for all GMs in this world. **Ignored → Restore** brings it back. Changed group membership or compared content prompts a new review. |
| **Archive** | Move selected copies into the module's archive folder in each original pack, keeping IDs and links. Archived entries are hidden from ordinary browser results and management scans. Select the archive folder to see them, or move them out in Foundry to restore them. |
| **Redirect only** | Point supported incoming links at the kept copy without deleting anything. |
| **Delete** | Remove selected copies only when the scan finds no supported incoming references from surviving documents. |
| **Consolidate** | Redirect supported links, verify the edits, then delete the selected copies. This does not merge their properties. |

**Scope and limits.** The dependency check reads full documents across packs, regardless of browser filters. It also checks available world Items, Actors and inventories, Journals and pages, Roll Tables, Scenes, Macros, Playlists, Cards, Combats, and Adventures. It recognizes compendium UUIDs, legacy inline links, and table result collection/ID pairs. Independent embedded copies are not automatically replaced. Provenance metadata, custom IDs, dynamically constructed references, external content, and other worlds are not covered. No matches is not proof that nothing uses an entry.

**Before changing documents**, check the preview and save the recovery JSON. The window asks for confirmation because Foundry cannot verify the browser download. Locked packs are never unlocked. Incomplete scans, unverified embedded destinations, and links that cannot be safely edited block redirects and deletion. Archive does not change links. Avoid concurrent edits while applying changes.

The tool rechecks the preview, verifies writes, and rescans. If interrupted during writes, it attempts to restore affected fields and documents. This is not a database transaction. If recovery is incomplete, stop and check the downloaded originals against the affected documents. The recovery JSON contains the original data and IDs of affected pack and world documents for manual recovery; it is **not** a normal pack import. Store it privately.

### Check links

The **Link Audit** tab checks Item and Actor packs, world Items, and Actor inventories for broken compendium UUIDs. Pack and folder filters narrow the compendium scan, not world data. Use the document type filter to limit world data to Items or Actor inventories.

**Broken** means the target is missing or invalid. **Unverified** means the target could not be checked. Open the source to investigate. The audit is read-only. Repairs are available through the [GM macro API](#macro-api).

Select **JSON** or **CSV** in the Link Audit header to download **all pages** of the completed scan without rescanning. Each finding includes the source UUID, field path, target UUID, status, reason, and character offset, but not the surrounding field contents.

**Check the scan notes even if there are no findings.** A pack may have been unreadable or supplied only a basic index. JSON includes counts, `incomplete`, and `notes`. In CSV, filter `recordType` to `finding` or `note`. A clean empty CSV has only a header. CSV prefixes formula-like cells with an apostrophe; JSON preserves the original text.

### Import and export

| Scope | Where to start | What transfers |
| --- | --- | --- |
| Entire pack | Hover over or tab to a pack in the browser. | Documents and the pack’s folder tree. |
| Internal folder | Select a pack, then hover over or tab to a folder. | The folder and its descendants. On import, root folders and unfiled documents go under the selected folder. |
| Multiple packs | Right-click a folder header in Foundry’s **Compendium Directory**. | Packs in that directory folder and its subfolders. New world packs go directly in the selected folder. |

Choose **Export** to download JSON. To restore or copy content, choose **Import**, select the JSON file, and pick a mode.

| Mode | What happens |
| --- | --- |
| **Upsert** | Update entries with matching IDs and create the rest. |
| **Add only** | Skip entries with matching IDs and create the rest. |
| **Create as new** | Give every imported entry a fresh ID, leaving existing entries untouched. |
| **Replace pack** | Back up the destination, delete its contents, then restore the export. |

**IDs match across the entire pack**, even when importing into an internal folder. Choose **Create as new** for a separate copy. **Replace pack** is not available for internal folders.

1. Select **Preview Import**. Review the source and destination, warnings, and planned creates, updates, skips, and deletions. Counts reflect IDs, not field-level differences.
2. Confirm the plan. You can decline the preview or any follow-up prompt before writes begin. The module warns about system- and module-owned packs and asks before temporarily unlocking a pack.
3. Check the result. The importer preserves folder structure and remaps references to imported documents where possible. It attempts to restore the original lock afterward.

**Replace recovery:** The importer checks the recovery snapshot against the pack index before requesting a JSON download. It verifies document and folder IDs after replacement and attempts rollback if the write fails. Keep the recovery file for manual restoration if rollback cannot be verified.

**Directory matching:** The importer looks for a collection ID first, then a unique technical name, then a unique label among compatible packs. It skips empty exports and validates all selected packs before creating or modifying any pack. Ambiguous matches or multiple sources targeting one pack stop the import. When IDs change, the importer remaps cross-pack links between imported documents and leaves links to omitted documents alone.

### Cancellation and partial imports

**Cancel** lets the current Foundry request finish. The progress panel shows the pack, phase, and counts when available.

- **Replace** attempts to restore the active pack if writes have started. Other modes keep completed writes.
- **Directory imports** stop on failure or cancellation. Earlier imports and newly created packs remain. Review the summary and check cross-pack links before retrying.
- **Exports** do not download partial files. Cancelled or failed audits, comparisons, and duplicate scans discard partial reports.

### Back up selected packs

Create a Foundry **Script** macro and replace the example collection IDs with your own:

```js
const api = game.modules.get("mk-compendiums").api;
const report = await api.backupPacks(["world.items", "world.actors"], {
  showProgress: false
});
if (report) console.table(report.results);
```

The macro reads each distinct pack once in selection order without unlocking it, checks IDs when an index is available, and requests one importable JSON download per pack. Filenames include the UTC run timestamp, sequence number, world, and pack ID. A failed pack does not stop the next one.

**Verify the files in your downloads folder.** A `requested` result does not prove the file was saved. Browsers can prompt, rename files, or block multiple downloads. Test manually before using an external scheduler. Run on one connected GM client after the world is ready. The module does not schedule backups or write them to the server.

## Macro API

Use `game.modules.get("mk-compendiums").api` in a Foundry **Script** macro. Replace the example pack and folder IDs with your own. Players can call `openCompendiumBrowser()`; the other operations require a GM and return `null` for players.

<details>
<summary><strong>Open the browser or an import dialog</strong></summary>

```js
const api = game.modules.get("mk-compendiums").api;
api.openCompendiumBrowser();
```

For a GM import dialog, use `await api.openImportDialog("world.items")`. Pass `{ targetFolderId: "folderIdHere" }` as the second argument to target an internal folder. For a Compendium Directory folder, pass its HTML element to `api.openCompendiumDirectoryFolderImportDialog(element)`.

</details>

<details>
<summary><strong>Compare packs and find duplicates</strong></summary>

```js
const api = game.modules.get("mk-compendiums").api;
const report = await api.comparePacks("world.base", "world.copy");
if (report) console.table(report.changed);

const duplicates = await api.findDuplicateEntries(["world.base", "world.copy"]);
if (duplicates) console.log(duplicates.exact, duplicates.possible);
```

Both methods accept pack IDs or pack objects. A failed or cancelled scan returns `null`.

- `comparePacks` returns `added`, `removed`, `changed` (before/after summaries and field paths), `uncertain` (side and reason), and an `unchanged` count. Incompatible pairs return `null`.
- `findDuplicateEntries` scans all available packs if you omit the list. It remains read-only and cross-pack by default; pass `{ includeInternal: true }` as the second argument to include same-pack matches. Each group contains a `documentName` and an `entries` array with IDs, names, pack details, and folder paths.

</details>

<details>
<summary><strong>Export JSON and interpret backup results</strong></summary>

```js
const api = game.modules.get("mk-compendiums").api;
await api.exportPackToJson("world.items");
// To export only an internal folder instead:
// await api.exportPackFolderToJson("world.items", "folderIdHere");
```

For a directory export, pass the folder’s HTML element to `api.exportCompendiumDirectoryFolderToJson(element)`.

The [backup macro](#back-up-selected-packs) requires a nonempty array of collection IDs or pack objects. An empty or omitted list returns `null`, never “all packs”. The report includes `startedAt`, counts for `requested` and `failed`, a `cancelled` flag, and ordered `results`. Each result contains a `packId` and a status:

| Status | Meaning |
| --- | --- |
| `requested` | Foundry requested the download. See `filename`, `documents`, and `folders`. |
| `failed` | See `error` for the reason. |
| `cancelled` | The run stopped during this pack. Earlier download requests remain active. |
| `notStarted` | The run stopped before reaching this pack. |

</details>

<details>
<summary><strong>Preview and import JSON</strong></summary>

Supply `payload` as JSON text or a parsed export. For directory imports, `folderHtmlElement` is the target folder row in the Compendium Directory. Modes are `upsert`, `add`, `new`, and `replace`.

```js
const api = game.modules.get("mk-compendiums").api;
const plan = await api.importPackFromPayload("world.items", payload, {
  mode: "upsert",
  preserveFolders: true,
  allowTypeMismatch: false,
  previewOnly: true
});
if (plan) console.table(plan.packs);
```

For either import method, `previewOnly: true` validates without prompts, downloads, or writes. The plan includes `mode`, `folderName`, `skipped`, and `packs`. Each pack lists its source, destination, whether it will be created, document and folder counts, and warnings. **Omitting both preview options allows writes without a preview.**

Use **`confirmPreview: true` instead of `previewOnly`** to review and approve the import interactively:

```js
const api = game.modules.get("mk-compendiums").api;
const summary = await api.importCompendiumDirectoryFolderFromPayload(
  folderHtmlElement, payload, {
    mode: "upsert",
    preserveFolders: true,
    createMissingPacks: true,
    confirmPreview: true
  }
);
if (summary) console.log(summary);
```

A rejected preflight returns `null`. The directory execution summary lists successful `results`, skipped source names or IDs in `skipped`, and destination IDs in `failed`, `cancelled`, and `notStarted`.

</details>

<details>
<summary><strong>Audit and repair links</strong></summary>

```js
const api = game.modules.get("mk-compendiums").api;
const pack = game.packs.get("world.items");
const links = await api.findBrokenLinksInPacks([pack]);
const worldLinks = await api.findBrokenLinksInWorld();
```

Both methods return only confirmed broken links by default. Pass `{ includeUnverified: true }` as the second argument for packs or the first argument for world data. Check `resolutionUnverified` on each finding.

Only confirmed broken links can be repaired. Pass a fresh finding to `api.openBrokenLinkFixDialog(link)` or `api.applyBrokenLinkFix(link, { replacementUuid })`. Rescan after a repair before changing another link in the same field.

</details>

<details>
<summary><strong>Progress and cancellation options</strong></summary>

Comparisons, duplicate scans, payload imports, exports, backups, and link scans accept these options:

- `signal`: an `AbortSignal` for cancellation.
- `showProgress: false`: hide the progress panel.
- `onProgress({ context, phase, completed, total, remaining, unit })`: receive per-phase counts. Unknown totals and remaining counts are `null`.

Cancellation returns `null` except for backups and directory imports that have started execution, which return a summary. See [Cancellation and partial imports](#cancellation-and-partial-imports).

</details>

## Development

Run `node --test` on Node 24. Pull requests also run `node --check` on each runtime script. No dependency installation or build step is needed.

**Localization:** Copy the [English catalog](./lang/en.json), translate the values, and register the new language in [module.json](./module.json). Keep keys and named placeholders such as `{count}` intact. Values are plain text, not HTML. Missing translations fall back to English. Macro names, import modes, and progress callback phases and units remain unchanged.

<details>
<summary><strong>Live smoke tests for Foundry v13 and v14</strong></summary>

Use a disposable world on each supported version. The Node tests use mocks and do not replace these checks.

- [ ] As a player, open the browser from scene controls and the pack context menu. Search and drag visible entries. Hidden packs, transfers and GM audits should not be available.
- [ ] As a GM, export a nested internal folder and import it into a different folder. Verify descendants, unfiled entries, and UUID links after reopening the pack. Check that Replace is absent.
- [ ] Right-click a directory folder containing nested packs. Export and preview it with a locked match and a missing pack. Cancel each prompt in turn; check that nothing was created, unlocked or downloaded.
- [ ] Compare the preview with completed writes in all four modes. Check that ambiguous destinations and an invalid final block stop the entire directory import before writes.
- [ ] On a test pack, cancel Replace after deletion starts. Check the recovery download, restored entries, folder hierarchy and lock after reload. Confirm failed imports emit no success hook.
- [ ] With the browser open, edit a pack natively and verify results refresh. Cancel a long export and a link audit; neither should present partial output as complete.
- [ ] Compare a locked pack with a copy containing a rename, an addition and a removal. Verify the direction, changed fields and unchanged locks. Confirm players cannot access Compare.
- [ ] Open **Manage** and check **Duplicates** on packs with an identical copy and a same-name variant in different folders. Check both categories and source paths, cancel a scan, and confirm the packs stay locked and players cannot scan.
- [ ] In a disposable world, review an exact group, archive and restore a copy, then consolidate copies referenced from an Actor and a Journal. Confirm that the download contains the originals and re-scan for broken links.
- [ ] Switch between **Link Audit** and **Duplicates**. Verify that both reports keep their page and the original browser search is unchanged.
- [ ] Search for a quoted name plus a word from its description. Check all three scopes and exclude the description word with a minus sign.
- [ ] As a GM, export a multi-page link audit from the last page in both formats. Compare counts, source paths and warnings with the audit. Open the CSV in a spreadsheet and verify a name starting with `=` stays text. Confirm players have no audit download controls.
- [ ] Run the backup macro with a locked pack, a missing ID and a second valid pack. Confirm the lock is unchanged, the missing pack is reported and both JSON files arrive with timestamped names. Preview each file in the import dialog. Check that running as a player requests no downloads.
- [ ] With a partial translation, check the browser, pagination, a folder import preview and a notification. Verify translated counts, English fallback and literal display of names containing quotes, `&` and `<`.

</details>

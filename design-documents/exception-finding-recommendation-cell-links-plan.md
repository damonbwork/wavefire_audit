# Linking Exceptions, Findings and Recommendations to Testwork Grid cells (none, one or many)

Status: DESIGN — not built. Written 2026-12-04 at D's request, after the multi-select / bulk Pass-Fail work on the Testwork Grid.
Related: `exceptions-table-plan.md` (the table this extends), `pass-fail-override-and-sync-plan.md` (override + annotation sync), `testwork-grid-cell-interaction-plan.md` (cell popups, bulk override), `manual-testwork-grid-plan.md`.

## 1. Goal

Today every Exception, Finding or Recommendation ("item") can point at **at most one** grid cell (one attribute x one sample). We want an item to be tied to **none, one, or several** cells, with the link visible in both directions:

- from the **cell** to its item(s): "this Fail has exception E12";
- from the **item** to its cell(s): "E12 covers attribute 4 on samples 1, 3 and 7".

Typical cases: one root cause that fails the same attribute on 12 samples (one exception, 12 cells); one finding that spans several attributes of one sample; a general finding or recommendation about the whole workpaper (no cells); a bulk Fail from the new multi-select (one exception for all the selected Fail cells).

## 2. How it works today (verified in code)

- DB table `workpaper_exceptions` has `attribute_index INTEGER`, `sample_row_index INTEGER` and `attr_ref TEXT`: **one** cell per item. Item types: `exception | finding | recommendation`; refs `E#`, `F#`, `R#`; tenant-wide `master_item`; `workpaper_id` NULL = master-list copy. Anything not in a column rides in the `extra` JSONB. Server mapping: `_exceptionToRow` / `_rowToException`, `_EXC_MAPPED_KEYS`, `_EXC_INSERT_SQL`, `_EXC_UPDATE_SQL` (x3 places), `_excInferOrigin` (an item is "from Analyze" if it has an attribute link).
- `attribute_index` / `sample_row_index` are **plain integer positions**, not stable ids (server comment above `ensureAttributeSampleResultsTable`; same convention as overrides, embeddings, reference-file scopes). Nothing remaps them if an attribute or sample is deleted or reordered.
- Everything that assumes one cell per item (all in `public/index.html`):
  - grid cell ref tag: `exceptions.find(e => e.attributeIndex === ai && e.sampleRowIndex === fi)` (shows one `[E#]`);
  - `_lookupExceptionRefMap` (key `sample-attr` -> one ref) used by all four annotation mechanisms to put the exception number on a mark;
  - `_maybeOfferLinkedException` (offers a new exception unless one already exists for the exact cell);
  - bulk-Fail warning count (`hasExc`);
  - reclassification (`hasAttrLink`): an item can only become an **Exception** if it has an attribute+sample link, because an Exception drives that cell's Pass/Fail; guidance append uses `item.attributeIndex`;
  - the "Attr" column in the Exceptions grid (display, sort/filter, Excel export, `ex.attrRef`).
- Findings and Recommendations are drawn on PDFs by their own `sourceFile`, not by cell.

## 3. Requirements

1. An item has a **set of cells**: 0..N, no duplicates; any item type.
2. Cells are always shown **by label, never by index**: attribute reference (the number shown in the grid header) and sample (number + description).
3. From the grid, a cell shows **all** linked items (a cell may carry E, F and R); clicking a tag goes to the item.
4. From an item, its cells are shown as chips; clicking a chip selects and scrolls to that cell in the grid.
5. Editing links is possible from **both sides**: pick cells for an item, or pick an item for the selected cells.
6. Existing items keep working with no manual migration.
7. A Fail cell with no linked exception is allowed but is **flagged**, never silently accepted.

### Requirements added 2026-12-04 (from the owner's notes)

- **Links are optional for every type.** Exceptions, Findings and Recommendations may each have no cells, one cell or many. Items created by AI (Analyze) will normally have a cell; user-entered items may or may not. The relationship is managed by the application (picker, action bar, chips; section 6).
- **AI-created exception means the cell is Fail.** The user may later override the cell to Pass.
- **Fail -> Pass warning (built 2026-12-04; fires for any linked Exception, Finding or Recommendation).** Changing a cell that has linked items from Fail to Pass must warn the user and be allowed only after confirmation. It applies to the single-cell popup **and** to bulk changes. The warning must name each affected cell (attribute reference and sample) together with the linked item refs (for example `Attr 4 · Sample 3 - E12, F3`), not just a count. Today the bulk window only shows a count and the single-cell popup shows nothing. The links themselves are never removed by the change; after confirming, the item shows the "linked cell is now Pass" chip (section 6F).

## 4. Data model

**Recommended: a `cells` JSONB column on `workpaper_exceptions`** (not hidden in `extra`, so it is visible and indexable in SQL):

```json
"cells": [
  { "a": 3, "s": 0, "aid": "a_9f2c01", "sid": "s_41be77", "attrRef": "4", "sample": "Sample 1" },
  { "a": 3, "s": 2, "aid": "a_9f2c01", "sid": "s_c03a19", "attrRef": "4", "sample": "Sample 3" }
]
```

- `a` / `s` are the positions the grid already uses (so the grid, overrides and annotations need no translation). `attrRef` and `sample` are **labels captured when the link is made** (see section 5).
- Items with no cells: `"cells": []` (general item).
- The legacy columns `attribute_index`, `sample_row_index`, `attr_ref` are **kept and written as a mirror of the first cell** during a transition period, exactly like the earlier JSONB -> table move (dual write), so old code paths, reports and the master list keep working. Removed in a later cleanup once nothing reads them.
- Migration (idempotent `ALTER` + backfill in `initDB`): `ADD COLUMN IF NOT EXISTS cells JSONB NOT NULL DEFAULT '[]'`; then for rows with `attribute_index IS NOT NULL AND sample_row_index IS NOT NULL AND cells = '[]'` set `cells` to the single-cell array built from the legacy columns.
- Per-field saves (`saveException(ref, i, field, value)`) get a `cells` field that replaces the whole array (the picker edits it atomically; the existing per-workpaper row lock already serializes writers).

**Alternative: a join table** `workpaper_item_cells(item_id, attribute_index, sample_row_index)` with `ON DELETE CASCADE`. Cleaner for SQL like "all items for attribute 4 across the tenant", but every item write must also diff and sync the join rows inside the lock transaction, and the browser already holds the full item list in memory for every cell lookup. Not worth it now; the JSONB array can be exploded or moved to a join table later without changing the API shape.

Frontend model: `ex.cells` (array). One helper layer so no call site reads the raw columns again:

- `_itemCells(ex)` -> `ex.cells`, falling back to the legacy single cell for data not yet migrated;
- `_itemsForCell(ref, ai, fi, {type})` -> all items covering a cell;
- `_cellsLabel(ex, {max})` -> compact text (section 5);
- `_setItemCells(ref, idx, cells)` -> normalizes, de-duplicates, mirrors the first cell into the legacy fields, saves.

## 5. Referencing cells: permanent ids (decided 2026-12-04)

Positions drift when attributes or samples are deleted or reordered, and labels change when someone renumbers or renames them. So a link does **not** depend on either:

- Every **attribute** gets a permanent `uid` (stored in the workpaper's `test_attributes` JSON) and every **sample row** gets a permanent `uid` (new column `sample_data_rows.uid`). They are assigned once, never reused, and kept through edits, reorders and deletions of other rows.
- A cell link stores `aid` / `sid` (those ids) plus the positions `a` / `s` and the labels `attrRef` / `sample` captured at link time. The ids are the identity; positions and labels are only a fallback when ids are not available yet.
- On screen the app resolves each id to the **current** position and label, so renumbering, renaming and reordering update everywhere and never break a link. The user sees the readable form (`Attr 4 · Sample 3`); ids are never shown.
- A link goes stale only when its attribute or sample row is actually **deleted**. It then shows as `removed` and matches no grid cell. It is never silently re-pointed (decision 6: warn only).
- Existing data: on startup the server gives every existing attribute and sample row an id, converts each existing single-cell item into a one-cell list, and fills in the ids. Cells with `a` or `s` = null mean "all samples" / "all attributes".
- Overrides, embeddings and reference-file scopes still use plain positions (separate, pre-existing limitation).

**Human-readable notation**, used in chips, the Excel export, tooltips and the master list:

| Covers | Shown as |
|---|---|
| one cell | `Attr 4 · Sample 3` |
| one attribute, every sample | `Attr 4 · all samples` |
| one sample, every attribute | `Sample 3 · all attributes` |
| a few cells | `4·S1, 4·S3, 5·S3` (up to 3, then `+N more`; full list in a tooltip/popover) |
| none | `General (no cells)` |

Compact form `4·S3` = attribute reference 4, sample number 3.

## 6. User interface

**A. Grid -> items.** The cell tag shows every linked item ref (`[E129]`, stacked, at most 2 then `+n`); the tooltip lists all with type and name; clicking a tag scrolls to that row in Exceptions, Findings and Recommendations. A cell's notes triangle and override tag stay as they are.

**B. Item -> cells.** In the Exceptions / Findings / Recommendations grid, the "Attr" column becomes **"Linked cells"** (chips as in section 5; click a chip to select it in the grid). The attribute reference(s) are still derived from the cells for sorting, filtering and export. An **Edit links** button opens a picker:
- a mini grid (samples x attributes) with the same Ctrl/Cmd+click, Shift+click and header-click selection as the Testwork Grid;
- buttons **Use current grid selection**, **Select all Fail cells**, **Clear (no cells)**;
- OK saves; Cancel discards.

**C. Selection -> item.** When cells are selected in the Testwork Grid, the action bar gains **Link to item...**: choose an existing item (any type) to add the cells to, or **New exception / finding / recommendation** pre-linked to the selection.

**D. Bulk Fail.** In the confirm step of the bulk Pass/Fail window, when the result is Fail and some cells have no exception, add a choice:
- *Do not create exceptions* (current behaviour; the warning stays);
- *One exception for all these cells* (**recommended default**: one root cause, one item, N cells);
- *One exception per cell*.
The text is prefilled from the user's reason; the user can edit it before creating.

**E. Single-cell Fail.** The existing "create an exception?" prompt (`_maybeOfferLinkedException`) gains **Add to existing...** (pick an item) next to **Create new**, so a repeat of the same root cause joins one item.

**F. Flags.**
- **Fail cells with no linked exception**: a count chip on the Exceptions header ("3 failed cells have no linked exception"); clicking selects those cells in the grid. This is the standing version of today's bulk-Fail heads-up.
- **Linked cell is now Pass** (an exception whose every linked cell was later changed to Pass): an informational chip on the item. Never auto-removed.

## 7. Rules and edge cases

- A cell can belong to several items; an item holds a given cell once.
- **Exceptions with no cells are allowed** (a general exception). This relaxes today's rule that an Exception must be tied to a cell because it drives that cell's Pass/Fail. New rule: an Exception drives the Pass/Fail **tick tag** of every cell it covers; a no-cell exception drives none and is labelled "General". Reclassifying to Exception no longer refuses for lack of a link; it just warns "this exception is not tied to any cell".
- Reclassification between types keeps the cells unchanged. Guidance append (`_offerClassificationGuidanceAppend`) runs for the item's first cell only, or once per distinct attribute if the user prefers (open decision 5).
- Changing a cell's result never edits links. Links are removed only by the user (chip x, picker, or deleting the item).
- Deleting an item removes its tags from all its cells. Deleting or reordering attributes or samples: if the app has such an action, it must remap or flag `cells` (verify the delete/reorder paths during build; today nothing remaps overrides either).
- Re-running Analyze: auto-created exceptions stay **one cell each**. De-duplication that reuses an existing item now checks "any item whose `cells` contains this cell". Analyze never merges items.
- Duplicating a workpaper or restoring a snapshot copies `cells` as is; undo/redo snapshots already store the whole item.
- Locked (review) workpapers: link edits go through the same `_guardWpEdit` as every other edit.
- Permissions and tenant scoping are unchanged (the column lives on the existing tenant-scoped table).

## 8. Effects on annotations, exports and the master list

- **Annotated PDFs.** `_lookupExceptionRefMap` becomes `cell -> [refs]`. A mark shows the refs of the exception-type items covering it, comma-separated (e.g. `E3, E7`). Findings and Recommendations are still placed by their own `sourceFile`; with cell links they can also be placed on the evidence of each linked cell (phase 4, optional). A multi-cell exception repeats its number and explanation on each linked mark; the truncation rule for burned-in text (still an open decision from the guidance work) applies equally. Re-burn is needed after link changes, as it is after other edits.
- **Excel export.** The "Attr" column is replaced by **Linked cells** (text from section 5) plus a derived **Attributes** column (unique attribute refs). One row per item, as today.
- **Master Findings / Recommendations view** (items with `workpaper_id` NULL, `wp_ref`): shows workpaper ref + Linked cells text. The master copy carries `cells` so the link text survives; clicking it opens that workpaper with those cells selected.
- **Ask-AI / reasoning log**: the reference text (`Attr 4 · Sample 3`) is the stable way to cite a cell; no index is ever shown.

## 9. Build plan (phases; each ships on its own)

1. **Data + read paths, no visible change. (built 2026-12-04)** Column + backfill + legacy mirror; server mapping and the three SQL statements; `_itemCells`, `_itemsForCell`, `_cellsLabel`; switch the call sites listed in section 2 to the helpers; grid tag shows all linked items. Existing behaviour must be identical on existing data.
2. **Item -> cells.** "Linked cells" column, chips, click-to-select-in-grid, Edit links picker, "General" items, relaxed Exception rule.
3. **Cells -> item.** Action-bar "Link to item...", bulk-Fail option (section 6D), "Add to existing" on single Fail.
4. **Output + checks.** Annotation ref map with multiple refs; Excel export columns; master-list text; removed-link check; Fail-with-no-exception and linked-cell-now-Pass flags.

Tests: migration backfill on a copy of production data; one-cell items behave exactly as before; multi-cell create/edit/remove with two users editing different items at once; re-run Analyze with multi-cell items present (no duplicates, no lost links); reclassify each way; lock enforcement; Excel and annotated-PDF output on a multi-cell exception; label-mismatch warning after deleting an attribute.

## 10. Decisions (all settled 2026-12-04)

1. **Store:** `cells` JSONB column on `workpaper_exceptions` with legacy mirror. (Join table rejected.)
2. **Bulk Fail default:** one exception for all selected cells.
3. **Marks for multi-cell exceptions:** repeat the explanation on every linked mark.
4. **Findings and Recommendations on PDFs:** no full stamp on each linked cell's sample PDF. They keep their own evidence-file stamp (if any), and every sample PDF whose cell is linked to a Finding or Recommendation gets a small reference note on its first page (for example `Linked: F2, R1`); an Exception mark that belongs to a Finding also shows `E3 -> F2`. (Phase 4.)
5. **Guidance append on reclassification** for multi-cell items: first cell only.
6. **Stale links:** warn only (`removed`), no auto re-pointing. Permanent ids (section 5) make this rare.

## 11. Later: reconcile the Testwork Grid with the supporting PDFs (note, 2026-12-04)

Goal: find and fix differences between the grid and every supporting PDF type: pass/fail result, E/F/R tags, and each tick mark explanation (not the guidance).

Recommended: **both automatic and user-triggered, with different jobs.**
- **Automatic, read-only, cheap:** flag a file as "may be out of step" when the grid changes in a way that touches it (result, link or explanation edit, or a failed PDF sync after a bulk change), and on viewer close. Never rewrite a PDF on its own. A file fingerprint check and a toast on viewer close already exist (`_checkSyncOnViewerClose`, `_checkFileSyncStatus`); extend them to also compare E/F/R tags.
- **User-triggered:** a **Reconcile with PDFs** button on the grid reads every supporting PDF, lists each difference by cell and file (grid says X, PDF says Y), and lets the user fix all or pick per item. Default direction: **the grid is the source of truth and the PDF is updated.** Marks that were hand-edited in the PDF are flagged, not overwritten.
- **Gate:** run the same check automatically before a workpaper is submitted for review or locked, and show the differences as a warning the user must acknowledge.

Why not fully automatic: reading PDFs is heavy, and a silent rewrite could overwrite a reviewer's hand edits.

Depends on: permanent cell ids, multi-ref E/F/R tags and the first-page Finding/Recommendation reference note (phase 4).

### 11.1 Fix everything vs choose per item (note, 2026-12-04)

An existing report (`_openSyncReport`) already lists differences per mark with three per-item choices: *Use WaveFire's version*, *Use PDF's version*, *Save edited value*. Nothing is applied automatically. Extend it, do not replace it:

- **Group by kind of difference, with a batch button only where it is safe:**
  1. *PDF is behind the grid* (the file is unchanged since WaveFire wrote it; the grid changed afterwards or a sync failed). Safe to fix in one click: **Update all these PDFs**.
  2. *Someone edited the PDF* (file fingerprint changed and a mark's text or color differs). Never batch by default. Show grid text and PDF text side by side with removed words struck through. Batch buttons exist per group (**Use WaveFire's for all / Use PDF's for all**) but nothing is preselected and the user must choose.
  3. *Text removed or mark deleted* (the explanation is blank or the mark is gone). Highlighted as its own group, listed first. Default choice: restore from the grid. Because an empty explanation in the grid means "system generated" (the revert behaviour), accepting an emptied PDF mark reverts the cell to system generated; the app cannot hold a deliberately empty explanation.
  4. *Marks WaveFire did not author* (added by hand in the PDF) are listed as information only and never changed.
- Before any PDF is overwritten, keep the user's edited version as a prior version so it can be restored (a restore path already exists).
- What can be detected depends on how the PDF was marked: comment annotations (`sn`) give text and color (so result and explanation); form fields (`ff`) and stamps (`bi2`) give text only; burned-in marks (`bi`) are pictures, so only "the file changed" can be reported and the fix is to re-burn from the grid.

### 11.2 Several PDFs for the same sample (note, 2026-12-04)

A sample row is tested against all of its attached files together, so a cell's result belongs to the cell, not to one file; each mark records the file that evidenced it. The grid keeps **one explanation and one result per cell**. Rules:

- The report is grouped **sample -> cell -> files**, so each cell shows what the grid says and what every file says.
- **One winner per cell.** If two files disagree about the same cell (for example the invoice says A and the purchase order says B), the user picks one version; it becomes the grid's value and is applied to all of the cell's marks. Files are never allowed to keep different explanations for one cell.
- Per-file statuses: *in step*, *behind the grid*, *edited*, *mark missing* (the grid says a mark should be there), *mark not expected here* (the mark's cell no longer lists this file as evidence), *cannot be read* (burned-in or unreadable; changed-file flag only).
- Files of different kinds are checked at the level their marking method allows (see 11.1) and the report says so per file, so a "no differences" result on a burned-in file is not mistaken for a full check.

### 11.3 The reconciliation grid (owner's specification, 2026-12-04)

Decisions: when files disagree about a cell the user picks **one winner per cell**; the same cell never keeps different wording in different files.

Screen layout:
- **Rows:** one per Testwork Grid cell (attribute x sample) that has any difference, listed vertically and grouped by sample. Cells with no difference anywhere are not shown (a count of hidden "in step" cells is shown, with a toggle to show them).
- **Columns:** the Testwork Grid value first, then one column per supporting PDF file for that sample (none, one or many). A sample's files get their own column set (a block per sample), so different samples with different files do not create a wide, mostly empty table.
- **Cell contents:** result, E/F/R tags and tick mark explanation, but only the parts that differ from the grid are emphasized; matching values are dimmed. Text differences are shown at word level: removed words struck through in red, added words highlighted green, and "(text removed)", "(no mark)" or "(cannot be read)" shown as explicit states.
- **Winner:** one radio choice per row (Grid or one of the PDF columns), nothing preselected except rows whose only difference is that the PDF is behind the grid (preselected Grid). **Apply** is enabled when every shown row has a winner, and shows "N rows: X from the grid, Y from PDFs" before writing.
- **Shortcuts:** column-header and group buttons ("Grid wins for all rows", "Grid wins for all 'behind' rows") plus filter chips (all differences, edited in PDF, behind the grid, text removed, mark missing).
- **Applying:** if a PDF wins, its result and explanation are written to the grid (existing override write path) and then every other file's mark for that cell is rewritten to match. If the grid wins, all differing files are rewritten from it. E/F/R tags always come from the grid (they come from the linked items), so a PDF can never win a tag; tag differences are fixed in the files whichever column wins.
- **Limits:** a column that cannot be read (burned-in marks) is greyed, shows "file changed" only, and cannot be chosen as winner; picking Grid re-burns it. Choosing a PDF whose edit is only to one field (for example the explanation) while another file edited the result discards the other file's edit, and the row says so before Apply.- **After Apply:** a cell that no longer has any difference disappears from the screen immediately (decided 2026-12-04). The screen keeps a running count of rows applied and rows remaining, and shows a short summary when the last row is applied.


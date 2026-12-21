# Design: Import workpaper — guided, section-by-section import

Status: built (v1). This document describes what the import does and the decisions behind it.
Everything below is implemented in `public/index.html`; the only server pieces used are the existing
`import_sessions` routes and the normal workpaper, sample-data, risk and control save routes. No new tables.

## Purpose

Bring a prior-year or non-WaveFire workpaper into an audit as a **draft** WaveFire workpaper through a
guided question-and-answer session. The agent searches the uploaded files, proposes values, and asks the
user only what it must. The user confirms or edits every value. The agent never writes anything the user
has not confirmed.

Both modes (roll-forward, convert) bring in **structure only**: header, test attributes, test description,
narrative, controls (and through them risks), and optionally the sample list. They never bring in:
- findings, exceptions, recommendations
- tick marks, annotations, review notes, sign-offs
- prior results or conclusions
- the original source files (not attached to the new draft)
- any link back to the prior workpaper (no "rolled from" reference)

Mode changes defaults and wording only, not what is carried.

## Session shell

- Launched from the orange **Import workpaper** button on the "Workpapers" title bar of each audit's list.
- Its **own full-screen modal**: chat on the left, preview panel on the right, and a frozen banner of the source files across the top.
- **Back-and-forth chat.** The agent posts a request containing its form; the user answers it. The user
  can scroll the whole history, but only the agent's current request is editable; earlier requests are
  read-only summaries. The reply box and attach button are shown only on the first screen (see Layout, attach and reply).
- **Multiple files** can be attached at any time. Adding files while a request is open re-runs that
  request's search; values the user already edited are kept.
- **Non-PDF files are converted to PDF** (same converter as sample-file uploads) for viewing. The PDF
  copies live in the browser only. The native-text extraction is kept as a search aid, so every file is
  searched as text and shown as pages. Files that cannot be converted say so and are still searched.
- The agent **searches all attached files** for every field. Classification (what part of a workpaper
  each file holds) only decides which files are read first.
- **Source viewer** (right panel): "View pages" on each file, previous/next page, and every "Found in"
  note in a form is a link. With a page number it opens that page; without one it finds the page that
  contains the value; it highlights the matching text when it can.
- The session is saved continuously in `import_sessions` and resumable. After a resume the PDF copies
  are gone (files must be attached again to see pages); the confirmed work is not lost.
- AI calls are **client-orchestrated** through `_callAI` to `/api/ai/analyze`; each call is stateless and
  built from the section's prompt, the relevant file text, and what was already confirmed. The browser
  stays open during a section's AI call.

## Prompt model

Every request is a form the user can type into. Each field is one of three kinds:

| Kind | When | What the user sees |
|------|------|--------------------|
| **Gap** | Nothing found | Empty field, where it looked, "Not applicable" |
| **Choose** | Several values found | Candidates as options, each with its source link, plus free entry |
| **Confirm** | One proposed value | Pre-filled editable field with its source link |

Any value the user types is shown back in the same form before it is saved. "Not applicable" is valid
for any optional field and for whole sections. The reply box (a clue such as "the title is on the cover
sheet") is only on the first screen, so later forms are corrected by editing them directly.

## Sections (in order)

The draft is built one section at a time; each confirmed section is written straight away.
Sections that do not apply are skipped.

1. **Workpaper information** (creates the draft). Title, type, description, population, sample method
   and size, date started, plus the reference parts: **year** (defaults to the current year), **workpaper
   code** and **reference number**. **Dates are proposed from what is found in the uploaded workpaper**, not
   shifted by a fixed amount. Preparer, reviewers, status and sign-offs are never carried.
   - **Reference:** `WP-<year>-<code>-<number>` (for example `WP-2026-FIN-021`), shown live under the form.
   - **Code:** a select of your workpaper categories' codes (for example FIN), with "No code". If the source's
     own reference contains a known code (for example `WP-2025-FIN-012`), that code is proposed and
     the choice also sets the workpaper's category. New codes are created in Foundations.
   - **Number:** suggested as the highest number already used for that year and code, plus one, across the
     whole tenant; it updates when the year or code changes, until the user edits it. Duplicates are refused.
   - Saved through the same routine New Workpaper uses.
2. **Test attributes.** One card per attribute: reference, title, description and additional
   information (success and failure criteria are not carried over). Where a description has no reference the agent **suggests one**
   continuing the source's numbering (1, 2, 3 or 1A, 1B); the card says it is suggested. Rows can be
   edited, reordered, removed or added; references must be unique. Results and exceptions are ignored.
3. **Test description and narrative.** Two text boxes copied as written (line breaks kept). The test
   description is the high-level description of the test (objective, scope, approach); the specific steps
   are the test attributes and are not put here. It saves to the workpaper's Test Description, the narrative to its Narrative.
4. **Sample list (conditional).** Only shown when a sample list is found. The user chooses **keep the
   sample list** or **create without sample data**. If kept, an editable table appears: columns can be
   ticked off and renamed, rows removed or edited. Columns that look like results (pass/fail, exceptions,
   notes, tick marks, attribute results) are unticked by default. Saved through the sample-data route
   (first 100 rows). Sample files (evidence) are never imported.
5. **Risks.** Each proposed risk is matched to the risk library by id, then by name similarity (enough to
   propose). Every proposed risk starts as "Leave it out"; the user opts in by picking a match (best
   first), any library item, or adding it as new. Controls (step 6) also start as "Leave it out".
6. **Controls.** Same matching against the control library, with frequency, type and the risks the
   source ties each control to. **Several controls can be linked to the one workpaper.** Controls matched
   to the library are linked to the draft immediately.
7. **Add to the RCM library (separate step, only if something is new).** Lists the new risks and
   controls, re-checks the library for look-alikes at that moment, and lets the user edit each one or use
   an existing item instead. Creates risks first (`RSK-USER-nnn`), then controls (`CTRL-nn`, category
   Operations, no owners), links new controls to the draft and to their risks, and saves. If a save fails
   partway, items already created are kept and not created twice on retry. The library is never written
   without this step.

A workpaper links to **controls**; its risks come through each control's links in the library. That is why
risks are confirmed before controls but only take effect through the controls.

The import ends with a summary and **Open** / **Close import** buttons. A partly built draft shows in the
workpaper list as a draft until the session finishes; abandoning an import offers to delete it.

### File status table

Attaching files shows one table that updates live, one row per file, with three status columns:
**PDF Version of Source File** (converted, or the exact reason it was not, then whether the PDF is readable: how
many pages have text, and a warning for scanned pages), **Extracted Text (to capture field values and formulas)**
(what was read as text: sheets and rows, and for spreadsheets the formulas, cell comments and hidden sheets, which
do not appear in a PDF; for Word the comments and footnotes) and **Summary of Located Workpaper Elements** (the
classification, or why there is none). A step that failed is shown as
failed with its reason, and the file's text is still used for the questions.

The converted files can be **viewed or downloaded**: the PDF copy (View pages, Download PDF copy) and the text that
was read (Download text, a .txt with the values, formulas and comments). The buttons are in the table and in the
source file banner; the page viewer also has a Download PDF button. PDF copies live in the browser only, so after
resuming an import only the text download is available until the file is attached again.

### Earlier imports

The opening message lists the user's own earlier imports (the server only returns imports the same user
started), most recent first, up to 12. Each shows the title, the **audit name**, the workpaper reference
it created, whether it is **Imported** (finished) or **In progress**, and the date. Finished imports can be
opened to look back through the chat. A workpaper deleted since then is marked "no longer exists". Imports
whose draft was deleted from the leave prompt are not listed. The list query reads the reference and stage
from the saved state, so imports saved before this change are covered too.

### Frozen banner and preview panel

- **Banner:** once files are attached, the source files sit in a banner under the title bar that stays put while the
  chat scrolls and spans every step. Each file shows an overall status mark and Preview, PDF and Text buttons.
- **Earlier imports:** the list of earlier imports is shown only before a path is chosen. Once files are attached,
  a mode is chosen or an earlier import is loaded, it is no longer shown.
- **Right panel, two tabs:**
  - **WaveFire workpaper** (default): a mock-up of the section being answered (workpaper information, test
    attributes, test description and narrative, sample list, risks, controls), built from the data on screen and
    updated as the user types. It follows the current section and can be switched to any section reached so far.
    A selector shows **WaveFire and your entries** (each value tinted blue if proposed by WaveFire, orange if
    entered or changed by the user), **WaveFire proposed only**, or **Your entries only**. WaveFire's proposal is
    remembered the first time a section is shown.
  - **Source file:** the whole file when chosen from the banner (page by page, with a file selector and
    download), or the page with the value marked when opened from a "Found in" link. A file with no page images is
    shown as its text, with the matching line marked.

### Layout, attach and reply

The layout is always the Long Template; it is not asked. The attach button and the reply box (with Send) appear
only on the first screen, before any file is attached. After that, every answer is given in the forms. More files
can still be dropped anywhere on the page.

### Source preview

Every "Found in" note is a link followed by an eye icon. Clicking opens the full page in the side panel. Pointing at it (after a short
delay) shows a glimpse: the page cropped around the value, with the value marked in yellow, and the file name
and page number. If the note names no page, the page is found by searching the converted pages for the value.
Pointing at the link or the eye works the same way. Files with no PDF pages (not converted, or after resuming) show the text that was read around the value instead, with the value's line marked, and the reason there is no page.

### Back

Every section form after the first has a **Back** button next to Confirm. It re-opens the previous section's
form (a new current form; the old one stays in the history) with the answers already given. When the user
confirms it again, each later section comes up again with its earlier answers kept; nothing is searched for
again unless the user types a clue.

- **Workpaper information:** the reference (year, code, number) is fixed once the draft exists; the other
  fields can be changed and are saved to the same draft. No second workpaper is created.
- **Test attributes, test description and narrative:** confirming again replaces what was saved.
- **Sample list:** choosing "Create without sample data" after a list was saved removes the saved list.
- **Controls:** controls linked by this import are unlinked and linked again from the new answers.
- **Roll-forward or convert:** this is the first question on the first screen, before any file is attached
  (the attach button and file drop stay off until it is answered). **Back** on the workpaper information form returns to it.
  The files and every answer are kept; choosing again (the same or the other) re-opens the workpaper information form with its values.
  The choice only changes how the assistant is told to read the source, so it does not discard sections already confirmed.
- **Not available:** on the first question, and on the finished card. Once the
  library step has added items to the RCM library, the import cannot be rewound past it.

## Data

`import_sessions.state` holds the stage, files, hints, each section's rows and decisions, the pending
request and the draft's reference. Large source text is in `import_sessions.source`; chat is capped at the
last 200 messages. The draft's reference is kept in the session state (`workpapers.import_session_id`
exists but is not written by this version).

## Guardrails

- Nothing is created before the header is confirmed; the library is written only in step 7.
- Every proposal shows its source; values with no source are labelled as suggested.
- Prior results, exceptions, findings, notes, tick marks and sign-offs are excluded in every AI prompt
  and, for the sample list, by the result-column filter.
- Import sessions are per user; deleting one clears its source text.
- The file text sent to the AI is treated as untrusted data in every prompt.

## Known limits

- Scanned pages with no text layer are flagged and cannot be searched or read (no OCR).
- Sample lists are capped at 100 rows; attribute, risk and control lists share one AI response each
  (6,000 tokens), so very long lists may come back short.
- New controls are created with default category and no owners, objective or entities; complete them in
  Foundations.
- The duplicate-reference check uses the workpapers loaded in the browser; the server saves with insert-or-update on the reference, so a reference created elsewhere after the page loaded could be overwritten (New Workpaper has the same exposure).
- The PDF copies and the source highlight depend on PDF.js and the PDF converter loading in the browser.
- Excel-to-PDF can split wide sheets across pages; the native text keeps the search accurate.

## Testing done

Stubbed-AI browser tests cover every section's confirm, edit, validation, go-on and failure paths, the
mid-section file and clue re-runs, the viewer and its source links, and the library step end to end.
Not yet done: runs on real prior-year workpapers with the real AI, real Word/Excel conversion, and
resuming an interrupted import.

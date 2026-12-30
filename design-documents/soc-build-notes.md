# SOC Report Review — build notes

## Files
| File | Where it goes | What it is |
|---|---|---|
| `soc.js` | repo root | Backend module: migrations, `/api/soc/*` routes, sign-off, firm register, export |
| `soc-auditor.js` | `public/` | Client UI: menu item, start grid, review screens, viewer, extraction, export |
| `install-soc.js` | anywhere | Adds the `require('./soc')({...})` block to `server.js` (before "Serve the frontend HTML") and the script tag to `public/index.html`. Idempotent; leaves `*.bak-soc` copies — delete them, do not commit them |

Install: copy the two files, run `node install-soc.js <repo>`, review the diff in GitHub Desktop.

## Turning it on
Off unless `SOC_ENABLED=true`. When off, only `GET /api/soc/status` answers (`enabled:false`) and the menu item never appears. Set the variable in Railway yourself.

## Before pushing
- Migrations are additive (`CREATE TABLE/INDEX IF NOT EXISTS`, `soc_` prefix, no foreign keys to existing tables). **Test them on a production copy first.**
- The only write to an existing table is an INSERT into `assessment_entities` when a user adds an application, after explicit confirmation. Existing rows are never updated.
- Report PDFs use the same storage as PBC (`soc/<tenant>/<report>/<uuid>.ext`). Storage must be configured for upload.

## What was tested
- Backend: 131 assertions against a real Postgres cluster with stand-ins for express/multer/pg (tenant isolation, NA reason required, proposals not counted as mapped, bridge-letter states, RCM add, subservice linking, sign-off lifecycle and staleness, firm register, export, roll forward, filters).
- Client: headless Chromium against the real backend with a canned AI response and a generated sample PDF: menu insertion, import, extraction, linking, every tab, quote highlight in the viewer, NA with reason, proposals, XLSX export (opens in openpyxl).
- **Not tested:** real express/multer/pg behaviour, real S3, real AI extraction quality on real reports, the real index.html styling, wireframes were never rendered.

## Behaviour decisions (made while unattended)
Mapping applies to CUECs only: SOC controls and control objectives are recorded, scoped (in scope / Not applicable) and tested but are not mapped to the RCM, there is no "add control to the RCM" step, and the module writes nothing to `controls`, `control_objectives` or `risks` (it can still add an application assessment entity on request). CUEC mapping uses text-match proposals only (no AI mapping), with an optional assessment entity; one purpose per audit link; audit-year filter by through/as-of date; roll forward copies only contacts and CUEC mapping (as carried-forward proposals); reliance per control with objective rollup; bridge satisfied when gap ≤ limit (default 90 days, per link); fixed B1–B5/C1–C3 checklist, preparer required, reviewer optional per link and must differ from preparer; sign-off goes stale if the data changes; firm checks are recorded by hand with attached evidence; extraction runs in the browser (pdf.js text → `/api/ai/analyze` in sections, paced under the 20/min limit).

## Not built
OCR for scanned PDFs (flagged instead); automated lookups against CPAverify/AICPA/PCAOB (no documented APIs; links and recorded checks instead); AI refinement of mappings; malware scanning of uploads; per-audit permissions; emailing requests (records them and gives the text); server-side XLSX.

## Known limits
JSZip is loaded from cdnjs for XLSX; if blocked, the export falls back to CSV files. The PDF summary uses the browser print dialog. Large reports (hundreds of pages) take several minutes to read because of the AI rate limit.

## Update: extraction coverage, system numbers, year end and bridge letter
- Items keep the report's own numbering (`ref`) and also get a system number (OBJ-/CTL-/CUEC-n, `data.sysNo`). Exceptions and test results link back to their control (nested under the control or in a top-level `tests` array by `controlRef`; a placeholder control is created if the reference is missing).
- CUEC mapping works with no audit link (`soc_mappings.report_id`, `link_id` now nullable). Proposals run when the report is read and are copied into each audit link when one is made.
- `soc_reports.year_end`, `bridge_needed`, `bridge_needed_manual`: bridge letter needed when period-through + 3 calendar months is before the company year end. The checkbox is calculated; a manual setting overrides and can be reset. The facts bridge rule now uses calendar months.
- Client reading: 6-page / 24k-char chunks; truncated or unparseable answers are split and re-read; partial JSON is repaired; the finish screen shows counts and warns when no controls/objectives were found or pages were skipped.
- Migration: ALTER on soc_reports and soc_mappings (incl. DROP NOT NULL on link_id). Test on a production copy first.

## Update: no report requests; contacts and receipt
- "Request report" removed from the UI (start screen, Contacts tab). The `soc_requests` table and routes remain unused; the export no longer includes requests.
- Contacts (per service organization): first name, last name, company, department, email, secondary email, phone.
- `soc_reports.received_how` (note) and documents of kind `receipt` record how a report was obtained (forwarded email, screenshot, portal download).
- Import new report sits directly under the page header, above the filters.

## Update: header year end, risks, numbering
- Company year end and the Bridge letter needed checkbox live in the review header (saved on change); removed from Key elements.
- New item kind `risk` (extraction `risks[]`, optional `objectiveRef`; Risks tab; export sheet). Objectives, risks, controls and CUECs each get a system number starting at 1 (`data.sysNo`), shown as "No. n" under the report's own reference.

## Update: dedicated CUEC reading
- After the general pass, the client finds the pages with the CUEC heading (skipping the table of contents) and the pages that follow while they still look like a list or table, then reads them with a CUEC-only prompt. Table columns are kept apart (" | "). Reads follow a list that continues past the pages given.
- The earlier AI-read CUECs are cleared first (`POST /reports/:id/items/clear-ai`; edited and hand-added items stay).
- Checks: warns when the report's stated count is higher than what was read or printed CUEC numbers have gaps.
- CUECs tab: "Read CUECs from pages…" (page range such as 29-31, or blank to find by heading).

## Update: reading hints and feedback
- `soc-hints.md` (repo root, next to soc.js) holds curated hints by section (`## cuec` and so on); a bullet starting with `[Oracle]` applies only to service organizations whose name contains it. Hints saved from the app live in `soc_hints` (database) so they survive deploys; "Reading hints > Download hints as .md" merges both into a file to commit.
- Hints for the matching section and organization are appended to the AI instructions on every read (`GET /api/soc/hints`).
- Feedback: `soc_feedback` stores thumbs up/down with pages and counts. The finish screen of an import asks "Did it pick up the right material?"; thumbs down takes the section and a note, saves it as a hint, and offers a CUEC re-read. The CUEC dialog (Read CUECs from the report) takes a starting page, a range, or blank, plus guidance for this read; thumbs up can remember the pages and guidance for the organization.

## Update: bridge letters simplified
- The system decides whether a bridge letter is needed: period through + the gap limit < company year end. The gap limit is set in the report header next to the checkbox (number plus months or days, default 3 months): `soc_reports.bridge_limit_value`, `bridge_limit_unit`.
- The Bridge letters tab only attaches letters (documents of kind `bridge_letter`, as many as needed; `DELETE /documents/:id` removes one) and holds the Successful bridge checkbox (`soc_reports.bridge_ok`). Status: not required / required, not received / received, not marked successful / received.
- The per-link bridge limit (days) and the structured `soc_bridge` records are no longer used.

## Update: sign-off per item, per report
- The Sign-off tab no longer needs an audit link. The eight checklist questions (B1–B5, C1–C3) are always shown with their evidence, a conclusion and a comment (required unless "Met").
- Each question has its own Sign off button. Once signed it shows the signer and date/time, and a Remove sign-off button (with confirmation). Stored in `soc_report_signoffs` (report_id, item_key). Routes: `GET /reports/:id/signoff`, `POST /reports/:id/signoff/:key`, `DELETE /reports/:id/signoff/:key`.
- C3 cannot be signed until every CUEC is mapped (report-level or in an audit).
- CUEC mapping accepts a typed company control number (`free: true`); recorded as entered, no RCM match or audit link needed.
- The old link-based prepare/review/overall routes remain in soc.js but no longer have any UI.

## Update: period coverage and bridge letter are one sign-off item
- The report checklist has seven items: B1 service auditor, B2 report type and opinion, B3 period coverage and bridge letter, B4 subservice organizations, C1 to C3. Defaults: B2 Met for an unmodified opinion, Not met for qualified, adverse or disclaimer; B3 Met when the through date is within the gap limit of the year end, or when a bridge letter is attached and marked successful.
- Migration: `soc_report_signoffs` gets a `v` column, and sign-offs recorded under the earlier numbering (B3, B4, B5) are cleared once.

## Update: subservice report required, link a report, sign-off defaults (Dec 28, 2026)

- **Subservice tab**: new column "SOC report required?" with Required / Not required buttons (Not required asks for a reason). It is stored per report (`soc_report_sub_det`, new table, additive), no audit link needed. Route `PUT /reports/:id/subservice/:itemId`; the report detail returns `subFacts`. An existing audit-link determination for the same provider is kept in step and is used if no report-level one exists.
- **Link report column**: "Link report..." opens a picker with the same year, purpose, search and chip filters as the SOC Reports screen. Double click, or select and press Enter, links it. The linked report's name shows with Open and Clear link. Linking marks the provider Required. Clear link keeps Required.
- **Sign-off**: C1 "Assessment of internal control exceptions" replaces C1 and C2 (default Met). Six items. B4 (subservice) is greyed out and not counted when there are no carve-outs or all are marked not required; it defaults to Met when every required report is linked and fully signed off. Migration: report sign-offs for old C1/C2 are cleared once (`v` < 3).

- **CUEC sign-off (C3) default**: Met when every CUEC is mapped (report level or any audit link) or marked out of scope in an audit link. No default when there are no CUECs. Signing C3 is blocked only while CUECs are still open (not mapped and not out of scope).

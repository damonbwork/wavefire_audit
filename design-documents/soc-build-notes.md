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

# Document requests (PBC): build notes and review guide

Built unattended on 2026-12-24 from the plan doc "Document collection (PBC) mechanism: initial plan". **Nothing is committed or pushed.** Files are written to the working tree for you to review in GitHub Desktop.

## Files
| File | Change |
|---|---|
| `pbc.js` (new, repo root) | The whole backend: additive migrations, auditor API `/api/pbc/*`, recipient portal API `/pbc-portal/api/*`, page route `/pbc/:token`. |
| `server.js` | One block (7 lines) inserted just before "Serve the frontend HTML": `require('./pbc')({...})`. |
| `public/pbc-portal.html/.js/.css` (new) | Recipient portal. No inline script or style; served with a strict CSP. |
| `public/pbc-auditor.js` (new) | Auditor UI. Adds **Audit Requests** to the Audits left menu (between Audits and Audit Findings) at runtime, only when the feature is on. |
| `public/index.html` | One line: `<script src="/pbc-auditor.js" defer></script>` before `</body>`. |

## Turning it on
Off by default. Set `PBC_ENABLED=true` in Railway. Optional: `APP_BASE_URL` (already used for password setup) is used to build recipient links. Object storage must be configured (same `STORAGE_*` variables as sample files). No new npm packages.

## Before you push (required)
1. **Test the migrations on a production copy.** They are additive only: 15 new tables, all prefixed `pbc_`, `CREATE TABLE/INDEX IF NOT EXISTS`, no foreign keys to existing tables, nothing existing is altered. They run only when `PBC_ENABLED=true`, so pushing with the flag off changes nothing at runtime.
2. Turn the flag on in a staging environment first and walk the flow below.

## What I tested (here)
- Real PostgreSQL 16: migrations run twice (idempotent); ~50 end-to-end API checks pass (create list, issue guard, links, passcode and lockout, portal upload/response/submit, check-in, accept/return, resubmit, delegation, roll-forward, prior-year visibility, single-use downloads, revoked link, tenant isolation).
- Real Chromium: recipient portal under the strict CSP (sign-in, wrong passcode, upload, response, submit, show-submitted toggle); auditor UI (menu insertion, new list, paste import, recipient, assign, issue, link and passcode, documents view, check-in, accept).
- `pg`, `express` and `multer` are not installed in my sandbox, so I ran `pbc.js` against small stand-ins (SQL executed by real Postgres through psql). **It has not run under the real express/multer/pg.** The first staging run is the real test. Things most worth watching: multipart uploads (multer), DATE columns (I convert to plain `YYYY-MM-DD` strings), and the `X-Tenant-Id` header on `/api/pbc/*`.
- Not exercised: the look of the auditor UI inside the real app (tested on a stub page with the app's CSS variables), real S3 storage, large files.

## How it works (decisions I made)
- Request IDs `R-1001…` come from one counter per tenant, never reused. List IDs are `RL-0001…`.
- One link per recipient per list. Token is 256-bit random, only its hash is stored. Passcode (scrypt hash) is shown to the auditor once, to relay by another channel. First use asks for name + passcode and binds the name; every upload and action is attributed to it. 5 wrong passcodes lock the link 15 minutes. The portal session is tied to browser + IP and ends if either changes. Auditor can revoke or reissue at any time.
- Recipients see only items assigned to their recipient record. Delegates see only delegated items. Share mode keeps the original as owner; hand-off makes the new person owner and the original read-only.
- Prior-year files follow each item's roll-forward lineage (`source_item_id`). The original uploader (matched by recipient record or email) can see and download; other assignees see metadata only. Reuse creates a new submission flagged "reused".
- Downloads by recipients use a ticket valid 3 minutes, single use. Auditor downloads are logged. Uploads: 30 MB, executable/script/HTML/SVG extensions blocked, magic-byte check for common types, SHA-256, stored under `pbc/<tenant>/<list>/<uuid>` and size-verified after upload.
- A submitted item stays editable only after the recipient withdraws the submission; it locks when the auditor accepts. Returning an item reopens it. (Your earlier open question was whether submission should lock; I chose: recipient must withdraw to edit, auditor accept locks for good.)
- Reminders have no email: the Reminders queue groups due, overdue and unanswered items by recipient with a copyable message and a mailto link.
- The audit trail (`pbc_events`) records links, sign-ins, failed passcodes, uploads, removals, downloads, submissions, check-ins and permission changes, with IP.
- Tags (control, risk, objective, entity, FS account, workpaper) are stored as text on the item/list, and one generic `pbc_list_tags` table replaces the plan's separate per-kind tables.

## Not built (honest list)
- AI import of PDF, Word and screenshots (Excel, CSV and pasted rows are supported with synonym column matching).
- Agent check-in, prior-file comparison, parameter and sample-data checks (R30, R32, R37, R44, R49). Manual check-in with a checklist and exceptions is built.
- **Malware scanning** (files are marked `not_scanned` and the UI says so). Do not rely on this for untrusted external uploads until a scanner is wired in (the `scan_status` column and the one place to hook it, `storeFile`, are ready).
- Vault tier: second factor for vault links, content previews with watermarks, per-viewer access matrix beyond the uploader rule.
- Client storage connectors, inbound email, external-auditor reconciliation, `document_usage` workpaper tracking, saved views, auto-suggested audit links, hub link for recipients with several lists, per-item delegation caps.
- Server-side authorization is "any signed-in user in the tenant". There are no per-audit permissions yet (R28); I did not know which role names you want to gate on.
- Browser upload goes through the app server (multer, memory buffer), not direct-to-storage signed URLs.

## Contributor login accounts (added 2026-12-25)

A second kind of recipient: a real user (`users.role = 'contributor'`) who signs in normally and sees only Audit Requests assigned to them. They can upload, respond, ask questions, submit, view and download (same prior-year file rules as links). Links still exist for one-off recipients.

**Where to manage:** Audit Requests → **Contributors** (create, edit name, deactivate/reactivate, resend setup). They also show in Admin → Users with role `contributor` (new option in Add User); extra company environments are granted through the existing Admin tenant panel. A contributor created in the Admin tab gets its recipient record automatically the first time the Contributors screen (or its own sign-in via the list) is opened by an auditor in that environment.

**Onboarding:** account is created with the existing 7-day `initial_setup` token and the normal `/set-password` page. If SMTP is configured the setup email goes out; otherwise (or if sending fails) the creator is shown a one-time setup link to pass on.

**Enforcement (review this first):** `contributorGuard` (exported from `pbc.js`, mounted in `server.js` right after the session/tenant middleware, independent of `PBC_ENABLED`, fail-closed):
- contributors may only call `/api/auth/*`, `/api/pbc/my/*`, `/api/pbc/status`, `/api/default-tenant-id`; everything else returns 403
- their environment is forced from `user_tenants` (no fallback to the default tenant); no environment = 403
- the auditor API (`/api/pbc/*`) also rejects contributors itself
- a contributor cannot be a super admin (checked in Admin create/update)
Note: the rest of the app has no per-route role checks, so this guard is what keeps contributors out of it. Do not remove it. Existing non-contributor accounts are unaffected.

**Migrations (additive):** `pbc_recipients.user_id`, `pbc_download_tickets.link_id` now nullable, `pbc_download_tickets.actor`. Test on a production copy before pushing.

**Not built:** admin approval of contributor accounts (you said "nothing yet"; natural place is a `pending` state set in `POST /contributors`), per-audit scoping for non-contributor staff, MFA enforcement for contributors (uses whatever the main login does). A contributor can still "share/hand off" a request to another person by email (creates a link recipient) when the list allows delegation; turn delegation off per list in Settings if you do not want that.

**New/changed files:** `pbc.js`, `public/pbc-contributor.html` (new), `public/pbc-portal.js`, `public/pbc-auditor.js`, `server.js` (guard line, 5 extra ctx params, two super-admin checks), `public/index.html` (role option + role badge only).


## Audit Requests page, optional audits, synced controls (added 2026-12-25)

- **Full page:** Audit Requests is now a page in the Audits area (left menu, between Audits and Audit Findings), not a pop-up. The request-list workspace and the small dialogs are still pop-ups.
- **Audit is optional:** a request list no longer needs an audit to be issued. It can be linked to any number of audits, or to none ("No audit"). The "Needs audit link" pill, filter and warning are gone.
- **Audit picker (first field of New / Roll forward / Edit):** "No audit" checkbox plus the audits with the same filters as the Audits page (type, status, show archived, internal control) and a name search. Selections persist while filtering.
- **Header button:** on an audit's own page, **Audit Requests** opens the page filtered to that audit and pre-selects it in New list / Roll forward (changeable, including to No audit). Opening from the left menu pre-selects nothing.
- **Dropdowns:** workpapers, internal controls, entities and financial statement accounts use a searchable multi-select dropdown (select all shown, clear, add a typed value).
- **Internal controls sync:** new column `pbc_lists.sync_controls` (additive migration). When on, the list's internal controls are calculated live from the controls linked to the workpapers of its audits (`workpapers.linked_controls`), so they follow later changes. Turning it off keeps the controls as they were at that moment and stops further updates. Sync needs at least one audit. Roll forward keeps sync on if the source list had it and audits are chosen.
- **Server:** `POST /api/pbc/audit-controls` (preview), `syncControls` on create/update, `listTags()` overrides control tags for synced lists.
- **Limit:** the control calculation uses controls linked directly to workpapers (the same data the audit page aggregates, minus the demo-only static risk links). Test on a production copy before pushing.

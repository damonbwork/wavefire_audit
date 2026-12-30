/**
 * WaveFire Audit — SOC report review module.
 *
 * Mounted from server.js with a single call (after the auth middleware, before the static handler):
 *     require('./soc')({ app, pool, express, multer, crypto, path, fail, DEFAULT_TENANT_ID, STORAGE_CONFIGURED,
 *                        uploadFileToStorage, verifyFileInStorage, getFileFromStorage, deleteFileFromStorage });
 *
 * Off by default. Set SOC_ENABLED=true to turn on the migrations and routes.
 * Migrations are additive only (CREATE TABLE / INDEX IF NOT EXISTS). Every table is prefixed soc_ and nothing
 * references an existing table with a foreign key. The only writes to existing tables are the INSERTs into
 * risks / control_objectives / controls / assessment_entities that a user explicitly confirms (never an update
 * of an existing row).
 *
 * Everything is under /api/soc/*, behind the app's session and tenant middleware (req.currentTenantId,
 * req.currentUser). Contributor accounts are already kept out of every route except an allow-list, so they
 * cannot reach this API; it also rejects them itself.
 */
'use strict';

module.exports = function mountSoc(ctx) {
  const { app, pool, express, multer, crypto, fail } = ctx;
  const ENABLED = String(process.env.SOC_ENABLED || '').toLowerCase() === 'true';

  app.get('/api/soc/status', (req, res) => res.json({ enabled: ENABLED && !!pool, storage: !!ctx.STORAGE_CONFIGURED }));
  if (!ENABLED) { console.log('[SOC] disabled (set SOC_ENABLED=true to enable)'); return; }
  if (!pool) { console.error('[SOC] enabled but no database — not mounting'); return; }

  // ───────────────────────── Constants ─────────────────────────
  const PURPOSES = ['SOX', 'PCI', 'HITRUST', 'HIPAA Security', 'Other'];
  const STANDARDS = ['SOC 1', 'SOC 2', 'SOC 3'];
  const TYPES = ['Type 1', 'Type 2'];
  const OPINIONS = ['unmodified', 'qualified', 'adverse', 'disclaimer'];
  const OPINION_KINDS = ['description', 'design', 'operating'];
  const KINDS = ['objective', 'control', 'risk', 'cuec', 'subservice', 'app', 'basis', 'opinion'];
  const RESULTS = ['no_exceptions', 'exception', 'not_tested', 'not_applicable', 'other'];
  const SCOPE = ['in_scope', 'not_applicable', 'undecided'];
  const CONCLUSIONS = ['rely', 'rely_additional', 'cannot_rely', 'not_applicable'];
  const ITEM_CONCL = ['met', 'met_exceptions', 'not_met', 'not_applicable'];
  const DETERMINATIONS = ['required', 'not_required', 'undetermined'];
  const COVERAGE = ['full', 'partial', 'supports'];
  const MAP_STATES = ['proposed', 'confirmed', 'carried_forward'];
  const REQ_STATUS = ['draft', 'sent', 'acknowledged', 'received', 'cancelled'];
  const CHECK_SOURCES = ['license', 'peer_review', 'pcaob', 'independence', 'screening', 'other'];
  const CHECK_STATUS = ['met', 'flag', 'not_applicable', 'info'];
  const CLIENT_RESULTS = ['', 'effective', 'not_effective', 'not_tested'];
  const MAX_FILE_BYTES = 40 * 1024 * 1024;
  const SIGNOFF_ITEMS = [
    { key: 'B1', section: 'Service auditor and report scope', title: 'Competence and objectivity of the service auditor' },
    { key: 'B2', section: 'Service auditor and report scope', title: 'Report type and opinion' },
    { key: 'B3', section: 'Service auditor and report scope', title: 'Period coverage' },
    { key: 'B4', section: 'Service auditor and report scope', title: 'Bridge letter or alternative testing' },
    { key: 'B5', section: 'Service auditor and report scope', title: 'Subservice organizations' },
    { key: 'C1', section: 'Specific controls and exceptions', title: 'Control testing and effectiveness' },
    { key: 'C2', section: 'Specific controls and exceptions', title: 'Impact of exceptions' },
    { key: 'C3', section: 'Specific controls and exceptions', title: 'Complementary user entity controls (CUECs)' },
  ];
  // Report-level checklist: period coverage and the bridge letter are one item.
  const RS_ITEMS = [
    { key: 'B1', section: 'Service auditor and report scope', title: 'Competence and objectivity of the service auditor' },
    { key: 'B2', section: 'Service auditor and report scope', title: 'Report type and opinion' },
    { key: 'B3', section: 'Service auditor and report scope', title: 'Period coverage and bridge letter' },
    { key: 'B4', section: 'Service auditor and report scope', title: 'Subservice organizations' },
    { key: 'C1', section: 'Specific controls and exceptions', title: 'Assessment of internal control exceptions' },
    { key: 'C3', section: 'Specific controls and exceptions', title: 'Complementary user entity controls (CUECs)' },
  ];
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_FILE_BYTES, files: 1 } });
  const DOC_EXT = { pdf: [[0x25, 0x50, 0x44, 0x46]], png: [[0x89, 0x50, 0x4e, 0x47]], jpg: [[0xff, 0xd8, 0xff]], jpeg: [[0xff, 0xd8, 0xff]],
    docx: [[0x50, 0x4b]], xlsx: [[0x50, 0x4b]], doc: [[0xd0, 0xcf, 0x11, 0xe0]], xls: [[0xd0, 0xcf, 0x11, 0xe0]] };

  // ───────────────────────── Helpers ─────────────────────────
  const s = (v, max = 2000) => (v === undefined || v === null) ? '' : String(v).slice(0, max);
  const dstr = v => { if (!v) return null; if (v instanceof Date) return v.getFullYear() + '-' + String(v.getMonth() + 1).padStart(2, '0') + '-' + String(v.getDate()).padStart(2, '0'); return String(v).slice(0, 10); };
  const isDate = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) && !isNaN(Date.parse(String(v) + 'T00:00:00Z'));
  const dOrNull = v => (isDate(v) ? String(v) : null);
  const days = (a, b) => Math.round((Date.parse(dstr(b) + 'T00:00:00Z') - Date.parse(dstr(a) + 'T00:00:00Z')) / 86400000); // b - a
  const today = () => new Date().toISOString().slice(0, 10);
  const userName = u => ((u.first_name || '') + ' ' + (u.last_name || '')).trim() || u.email || 'Unknown';
  const clientIp = req => req.ip || (req.socket && req.socket.remoteAddress) || '';
  const oneOf = (v, list, dflt) => (list.includes(v) ? v : dflt);
  const int = (v, dflt, min, max) => { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : dflt; };
  const bool = v => v === true || v === 'true' || v === 1 || v === '1';
  const extOf = n => ((String(n).match(/\.([A-Za-z0-9]+)$/) || [])[1] || '').toLowerCase();
  const safeName = n => s(n, 255).replace(/[\u0000-\u001f\u007f"\\\/:*?<>|]+/g, '_').trim() || 'file';
  const sha256 = b => crypto.createHash('sha256').update(b).digest('hex');
  const isUuid = v => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(v || ''));
  const STOP = new Set('the a an and or of to in on for by with is are be as at that this it its from all any each such shall will must should can may not no per than into over under their there which who whom whose has have had been being was were upon via within without also other more most only both'.split(' '));
  const tokens = t => Array.from(new Set(String(t || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter(w => w.length > 2 && !STOP.has(w))));
  const similarity = (a, b) => { if (!a.length || !b.length) return 0; const B = new Set(b); let n = 0; for (const w of a) if (B.has(w)) n++; return n / Math.sqrt(a.length * b.length); };
  const norm = t => String(t || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

  function httpErr(status, msg) { const e = new Error(msg); e.status = status; return e; }
  const wrap = fn => async (req, res) => {
    try { await fn(req, res); }
    catch (e) { if (e && e.status) return res.status(e.status).json({ error: e.message }); return fail(res, e, 'SOC'); }
  };
  async function logEvent(t, reportId, linkId, actor, action, detail, req) {
    try {
      await pool.query(`INSERT INTO soc_events (tenant_id, report_id, link_id, actor, action, detail, ip) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [t, reportId || null, linkId || null, s(actor, 200), action, JSON.stringify(detail || {}), req ? clientIp(req) : '']);
    } catch (e) { console.error('[SOC] event log failed:', e.message); }
  }

  // ───────────────────────── Migrations (additive only) ─────────────────────────
  async function migrate() {
    const stmts = [
      `CREATE TABLE IF NOT EXISTS soc_counters (tenant_id TEXT NOT NULL, year INTEGER NOT NULL, next_no INTEGER NOT NULL DEFAULT 1, PRIMARY KEY (tenant_id, year))`,
      `CREATE TABLE IF NOT EXISTS soc_orgs (
         id UUID PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id TEXT NOT NULL, name TEXT NOT NULL, aliases JSONB NOT NULL DEFAULT '[]',
         contacts JSONB NOT NULL DEFAULT '[]', channel TEXT DEFAULT '', portal_url TEXT DEFAULT '', nda_status TEXT DEFAULT '', lead_time_days INTEGER,
         relationship_owner TEXT DEFAULT '', notes TEXT DEFAULT '', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
      `CREATE UNIQUE INDEX IF NOT EXISTS soc_orgs_name_idx ON soc_orgs (tenant_id, lower(name))`,
      `CREATE TABLE IF NOT EXISTS soc_firms (
         id UUID PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id TEXT NOT NULL, legal_name TEXT NOT NULL, aliases JSONB NOT NULL DEFAULT '[]',
         address TEXT DEFAULT '', licenses JSONB NOT NULL DEFAULT '[]', pcaob_id TEXT DEFAULT '', peer_review JSONB NOT NULL DEFAULT '{}',
         conclusion TEXT DEFAULT '', conclusion_basis TEXT DEFAULT '', concluded_by TEXT DEFAULT '', concluded_at TIMESTAMPTZ, valid_until DATE,
         created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
      `CREATE UNIQUE INDEX IF NOT EXISTS soc_firms_name_idx ON soc_firms (tenant_id, lower(legal_name))`,
      `CREATE TABLE IF NOT EXISTS soc_firm_checks (
         id UUID PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id TEXT NOT NULL, firm_id UUID NOT NULL, source TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'info',
         result TEXT NOT NULL DEFAULT '', source_url TEXT DEFAULT '', doc_id UUID, checked_by TEXT DEFAULT '', checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
      `CREATE INDEX IF NOT EXISTS soc_firm_checks_idx ON soc_firm_checks (tenant_id, firm_id)`,
      `CREATE TABLE IF NOT EXISTS soc_reports (
         id UUID PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id TEXT NOT NULL, ref_no TEXT NOT NULL, org_id UUID, org_name TEXT NOT NULL DEFAULT '',
         label TEXT DEFAULT '', soc_standard TEXT DEFAULT '', report_type TEXT DEFAULT '', file_doc_id UUID, uploaded_at TIMESTAMPTZ,
         processing_state TEXT NOT NULL DEFAULT 'none', processing_note TEXT DEFAULT '',
         from_date DATE, through_date DATE, as_of_date DATE, letter_date DATE, service_auditor TEXT DEFAULT '', signing_city TEXT DEFAULT '', firm_id UUID,
         prior_report_id UUID, superseded_by UUID, next_ss_no INTEGER NOT NULL DEFAULT 1, page_count INTEGER, archived BOOLEAN NOT NULL DEFAULT false,
         created_by TEXT DEFAULT '', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), UNIQUE (tenant_id, ref_no))`,
      `ALTER TABLE soc_reports ADD COLUMN IF NOT EXISTS opinion TEXT DEFAULT ''`,
      `ALTER TABLE soc_reports ADD COLUMN IF NOT EXISTS service_description TEXT DEFAULT ''`,
      `ALTER TABLE soc_reports ADD COLUMN IF NOT EXISTS service_description_page INTEGER`,
      `ALTER TABLE soc_reports ADD COLUMN IF NOT EXISTS service_description_quote TEXT DEFAULT ''`,
      `ALTER TABLE soc_reports ADD COLUMN IF NOT EXISTS received_how TEXT DEFAULT ''`,
      `ALTER TABLE soc_reports ADD COLUMN IF NOT EXISTS year_end DATE`,
      `ALTER TABLE soc_reports ADD COLUMN IF NOT EXISTS bridge_needed BOOLEAN`,
      `ALTER TABLE soc_reports ADD COLUMN IF NOT EXISTS bridge_needed_manual BOOLEAN NOT NULL DEFAULT false`,
      `ALTER TABLE soc_reports ADD COLUMN IF NOT EXISTS bridge_limit_value INTEGER NOT NULL DEFAULT 3`,
      `ALTER TABLE soc_reports ADD COLUMN IF NOT EXISTS bridge_limit_unit TEXT NOT NULL DEFAULT 'months'`,
      `ALTER TABLE soc_reports ADD COLUMN IF NOT EXISTS bridge_ok BOOLEAN NOT NULL DEFAULT false`,
      `CREATE INDEX IF NOT EXISTS soc_reports_tenant_idx ON soc_reports (tenant_id, archived)`,
      `CREATE TABLE IF NOT EXISTS soc_documents (
         id UUID PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id TEXT NOT NULL, report_id UUID, kind TEXT NOT NULL DEFAULT 'evidence', storage_key TEXT NOT NULL,
         name TEXT NOT NULL DEFAULT '', size BIGINT NOT NULL DEFAULT 0, sha256 TEXT DEFAULT '', mime TEXT DEFAULT '', uploaded_by TEXT DEFAULT '', uploaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
      `CREATE INDEX IF NOT EXISTS soc_documents_idx ON soc_documents (tenant_id, report_id)`,
      `CREATE TABLE IF NOT EXISTS soc_links (
         id UUID PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id TEXT NOT NULL, report_id UUID NOT NULL, audit_name TEXT NOT NULL, purpose TEXT NOT NULL DEFAULT 'SOX',
         period_start DATE, reference_date DATE, bridge_days INTEGER NOT NULL DEFAULT 90, reviewer_required BOOLEAN NOT NULL DEFAULT false,
         created_by TEXT DEFAULT '', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), UNIQUE (report_id, audit_name, purpose))`,
      `CREATE TABLE IF NOT EXISTS soc_items (
         id UUID PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id TEXT NOT NULL, report_id UUID NOT NULL, kind TEXT NOT NULL, ref TEXT DEFAULT '', parent_id UUID,
         title TEXT DEFAULT '', body TEXT DEFAULT '', page INTEGER, quote TEXT DEFAULT '', position INTEGER NOT NULL DEFAULT 0, data JSONB NOT NULL DEFAULT '{}',
         source TEXT NOT NULL DEFAULT 'manual', edited BOOLEAN NOT NULL DEFAULT false, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
      `CREATE INDEX IF NOT EXISTS soc_items_idx ON soc_items (tenant_id, report_id, kind)`,
      `CREATE TABLE IF NOT EXISTS soc_tests (
         id UUID PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id TEXT NOT NULL, report_id UUID NOT NULL, control_id UUID NOT NULL, test_performed TEXT DEFAULT '', sample TEXT DEFAULT '',
         result TEXT NOT NULL DEFAULT 'other', report_wording TEXT DEFAULT '', exception_detail TEXT DEFAULT '', mgmt_response TEXT DEFAULT '', summary TEXT DEFAULT '',
         page INTEGER, quote TEXT DEFAULT '', source TEXT NOT NULL DEFAULT 'manual', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
      `CREATE INDEX IF NOT EXISTS soc_tests_idx ON soc_tests (tenant_id, report_id)`,
      `CREATE TABLE IF NOT EXISTS soc_decisions (
         link_id UUID NOT NULL, item_id UUID NOT NULL, tenant_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'undecided', reason TEXT DEFAULT '', client_result TEXT DEFAULT '',
         decided_by TEXT DEFAULT '', decided_at TIMESTAMPTZ, PRIMARY KEY (link_id, item_id))`,
      `CREATE TABLE IF NOT EXISTS soc_mappings (
         id UUID PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id TEXT NOT NULL, link_id UUID NOT NULL, item_id UUID NOT NULL, target_type TEXT NOT NULL, target_id TEXT NOT NULL DEFAULT '',
         entity_ids JSONB NOT NULL DEFAULT '[]', coverage TEXT DEFAULT 'full', note TEXT DEFAULT '', state TEXT NOT NULL DEFAULT 'proposed', score NUMERIC, added_to_rcm BOOLEAN NOT NULL DEFAULT false,
         decided_by TEXT DEFAULT '', decided_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
      `ALTER TABLE soc_mappings ALTER COLUMN link_id DROP NOT NULL`,
      `ALTER TABLE soc_mappings ADD COLUMN IF NOT EXISTS report_id UUID`,
      `UPDATE soc_mappings m SET report_id = l.report_id FROM soc_links l WHERE m.link_id = l.id AND m.report_id IS NULL`,
      `CREATE INDEX IF NOT EXISTS soc_mappings_report_idx ON soc_mappings (tenant_id, report_id)`,
      `CREATE INDEX IF NOT EXISTS soc_mappings_idx ON soc_mappings (tenant_id, link_id)`,
      `CREATE TABLE IF NOT EXISTS soc_carry (
         id UUID PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id TEXT NOT NULL, report_id UUID NOT NULL, purpose TEXT NOT NULL, kind TEXT NOT NULL, ref TEXT DEFAULT '', text TEXT DEFAULT '',
         targets JSONB NOT NULL DEFAULT '[]', applied BOOLEAN NOT NULL DEFAULT false, from_report_id UUID)`,
      `CREATE INDEX IF NOT EXISTS soc_carry_idx ON soc_carry (tenant_id, report_id)`,
      `CREATE TABLE IF NOT EXISTS soc_sub_det (
         link_id UUID NOT NULL, item_id UUID NOT NULL, tenant_id TEXT NOT NULL, determination TEXT NOT NULL DEFAULT 'undetermined', reason TEXT DEFAULT '', matched_report_id UUID,
         decided_by TEXT DEFAULT '', decided_at TIMESTAMPTZ, PRIMARY KEY (link_id, item_id))`,
      `CREATE TABLE IF NOT EXISTS soc_conclusions (
         link_id UUID NOT NULL, item_id UUID NOT NULL, tenant_id TEXT NOT NULL, conclusion TEXT NOT NULL, note TEXT DEFAULT '', decided_by TEXT DEFAULT '', decided_at TIMESTAMPTZ, PRIMARY KEY (link_id, item_id))`,
      `CREATE TABLE IF NOT EXISTS soc_exception_docs (
         link_id UUID NOT NULL, test_id UUID NOT NULL, tenant_id TEXT NOT NULL, root_cause TEXT DEFAULT '', severity TEXT DEFAULT '', impact TEXT DEFAULT '', compensating TEXT DEFAULT '',
         procedures TEXT DEFAULT '', decided_by TEXT DEFAULT '', decided_at TIMESTAMPTZ, PRIMARY KEY (link_id, test_id))`,
      `CREATE TABLE IF NOT EXISTS soc_bridge (
         id UUID PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id TEXT NOT NULL, report_id UUID NOT NULL, link_id UUID, letter_date DATE, covers_through DATE, referred_report TEXT DEFAULT '',
         signer TEXT DEFAULT '', no_changes BOOLEAN NOT NULL DEFAULT true, no_exceptions BOOLEAN NOT NULL DEFAULT true, doc_id UUID, note TEXT DEFAULT '',
         created_by TEXT DEFAULT '', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
      `CREATE TABLE IF NOT EXISTS soc_hints (
         id UUID PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id TEXT NOT NULL, section TEXT NOT NULL, org_id UUID, text TEXT NOT NULL, active BOOLEAN NOT NULL DEFAULT true,
         created_by TEXT DEFAULT '', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
      `CREATE INDEX IF NOT EXISTS soc_hints_idx ON soc_hints (tenant_id, section)`,
      `CREATE TABLE IF NOT EXISTS soc_feedback (
         id UUID PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id TEXT NOT NULL, report_id UUID, section TEXT NOT NULL, rating TEXT NOT NULL, pages TEXT DEFAULT '', found INTEGER, note TEXT DEFAULT '',
         created_by TEXT DEFAULT '', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
      `CREATE TABLE IF NOT EXISTS soc_report_signoffs (
         tenant_id TEXT NOT NULL, report_id UUID NOT NULL, item_key TEXT NOT NULL, conclusion TEXT NOT NULL, comment TEXT DEFAULT '', signed_by TEXT DEFAULT '', signed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
         PRIMARY KEY (report_id, item_key))`,
      // Period coverage and the bridge letter became one item (B3) and Subservice became B4: clear the sign-offs made under the earlier numbering, once.
      `ALTER TABLE soc_report_signoffs ADD COLUMN IF NOT EXISTS v INT NOT NULL DEFAULT 1`,
      `DELETE FROM soc_report_signoffs WHERE v = 1 AND item_key IN ('B3','B4','B5')`,
      `DELETE FROM soc_report_signoffs WHERE v < 3 AND item_key IN ('C1','C2')`,
      `CREATE TABLE IF NOT EXISTS soc_report_sub_det (
         tenant_id TEXT NOT NULL, report_id UUID NOT NULL, item_id UUID PRIMARY KEY, determination TEXT NOT NULL, reason TEXT DEFAULT '', matched_report_id UUID, decided_by TEXT DEFAULT '', decided_at TIMESTAMPTZ DEFAULT NOW())`,
      `CREATE TABLE IF NOT EXISTS soc_requests (
         id UUID PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id TEXT NOT NULL, org_id UUID NOT NULL, report_id UUID, channel TEXT DEFAULT '', to_text TEXT DEFAULT '', status TEXT NOT NULL DEFAULT 'draft',
         sent_at TIMESTAMPTZ, expected_date DATE, notes TEXT DEFAULT '', created_by TEXT DEFAULT '', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
      `CREATE INDEX IF NOT EXISTS soc_requests_idx ON soc_requests (tenant_id, org_id)`,
      `CREATE TABLE IF NOT EXISTS soc_signoffs (
         id UUID PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id TEXT NOT NULL, link_id UUID NOT NULL UNIQUE, overall TEXT DEFAULT '', scope TEXT DEFAULT '', basis TEXT DEFAULT '',
         prepared_by TEXT DEFAULT '', prepared_at TIMESTAMPTZ, reviewed_by TEXT DEFAULT '', reviewed_at TIMESTAMPTZ, snapshot_hash TEXT DEFAULT '', snapshot JSONB,
         history JSONB NOT NULL DEFAULT '[]', updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
      `CREATE TABLE IF NOT EXISTS soc_signoff_items (
         link_id UUID NOT NULL, item_key TEXT NOT NULL, tenant_id TEXT NOT NULL, conclusion TEXT NOT NULL, comment TEXT DEFAULT '', suggested TEXT DEFAULT '', decided_by TEXT DEFAULT '', decided_at TIMESTAMPTZ,
         PRIMARY KEY (link_id, item_key))`,
      `CREATE TABLE IF NOT EXISTS soc_events (
         id BIGSERIAL PRIMARY KEY, tenant_id TEXT NOT NULL, report_id UUID, link_id UUID, actor TEXT, action TEXT NOT NULL, detail JSONB NOT NULL DEFAULT '{}', ip TEXT DEFAULT '',
         at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
      `CREATE INDEX IF NOT EXISTS soc_events_idx ON soc_events (tenant_id, report_id, at)`,
    ];
    for (const sql of stmts) await pool.query(sql);
    console.log('[SOC] migrations ready');
  }
  let _ready = false;
  migrate().then(() => { _ready = true; }).catch(e => console.error('[SOC] migrations FAILED — routes will return 503:', e.message));
  const gate = (req, res, next) => _ready ? next() : res.status(503).json({ error: 'SOC Reports are still starting up or failed to initialise. Check the server log.' });

  // ───────────────────────── Loading ─────────────────────────
  const itemOut = i => ({ id: i.id, kind: i.kind, ref: i.ref, parentId: i.parent_id, title: i.title, body: i.body, page: i.page, quote: i.quote, position: i.position, data: i.data || {}, source: i.source, edited: i.edited });
  const testOut = x => ({ id: x.id, controlId: x.control_id, testPerformed: x.test_performed, sample: x.sample, result: x.result, wording: x.report_wording, exceptionDetail: x.exception_detail, mgmtResponse: x.mgmt_response, summary: x.summary, page: x.page, quote: x.quote, source: x.source });
  const linkOut = l => ({ id: l.id, reportId: l.report_id, auditName: l.audit_name, purpose: l.purpose, periodStart: dstr(l.period_start), referenceDate: dstr(l.reference_date), bridgeDays: l.bridge_days, reviewerRequired: l.reviewer_required });
  const mapOut = m => ({ id: m.id, linkId: m.link_id, itemId: m.item_id, targetType: m.target_type, targetId: m.target_id, entityIds: m.entity_ids || [], coverage: m.coverage, note: m.note, state: m.state, score: m.score === null ? null : Number(m.score), addedToRcm: m.added_to_rcm, decidedBy: m.decided_by, decidedAt: m.decided_at });
  const bridgeOut = b => ({ id: b.id, linkId: b.link_id, letterDate: dstr(b.letter_date), coversThrough: dstr(b.covers_through), referredReport: b.referred_report, signer: b.signer, noChanges: b.no_changes, noExceptions: b.no_exceptions, docId: b.doc_id, note: b.note, createdBy: b.created_by, createdAt: b.created_at });
  const docOut = d => ({ id: d.id, reportId: d.report_id, kind: d.kind, name: d.name, size: Number(d.size), uploadedBy: d.uploaded_by, uploadedAt: d.uploaded_at });
  const orgOut = o => ({ id: o.id, name: o.name, aliases: o.aliases || [], contacts: o.contacts || [], channel: o.channel, portalUrl: o.portal_url, ndaStatus: o.nda_status, leadTimeDays: o.lead_time_days, relationshipOwner: o.relationship_owner, notes: o.notes });
  const reqOut = r => ({ id: r.id, orgId: r.org_id, reportId: r.report_id, channel: r.channel, to: r.to_text, status: r.status, sentAt: r.sent_at, expectedDate: dstr(r.expected_date), notes: r.notes, createdBy: r.created_by, createdAt: r.created_at });
  const firmOut = f => ({ id: f.id, legalName: f.legal_name, aliases: f.aliases || [], address: f.address, licenses: f.licenses || [], pcaobId: f.pcaob_id, peerReview: f.peer_review || {}, conclusion: f.conclusion, conclusionBasis: f.conclusion_basis, concludedBy: f.concluded_by, concludedAt: f.concluded_at, validUntil: dstr(f.valid_until) });

  async function loadBundles(t, ids) {
    const out = {};
    if (!ids.length) return out;
    const by = async (sql, params) => (await pool.query(sql, params)).rows;
    const [reports, items, tests, links, bridges, docs, reqs] = await Promise.all([
      by(`SELECT * FROM soc_reports WHERE tenant_id=$1 AND id = ANY($2::uuid[])`, [t, ids]),
      by(`SELECT * FROM soc_items WHERE tenant_id=$1 AND report_id = ANY($2::uuid[]) ORDER BY position, created_at`, [t, ids]),
      by(`SELECT * FROM soc_tests WHERE tenant_id=$1 AND report_id = ANY($2::uuid[]) ORDER BY created_at`, [t, ids]),
      by(`SELECT * FROM soc_links WHERE tenant_id=$1 AND report_id = ANY($2::uuid[]) ORDER BY created_at`, [t, ids]),
      by(`SELECT * FROM soc_bridge WHERE tenant_id=$1 AND report_id = ANY($2::uuid[]) ORDER BY created_at`, [t, ids]),
      by(`SELECT * FROM soc_documents WHERE tenant_id=$1 AND report_id = ANY($2::uuid[]) ORDER BY uploaded_at`, [t, ids]),
      by(`SELECT * FROM soc_requests WHERE tenant_id=$1 AND (report_id = ANY($2::uuid[]) OR org_id IN (SELECT org_id FROM soc_reports WHERE tenant_id=$1 AND id = ANY($2::uuid[]) AND org_id IS NOT NULL)) ORDER BY created_at DESC`, [t, ids]),
    ]);
    const linkIds = links.map(l => l.id);
    const orgIds = Array.from(new Set(reports.map(r => r.org_id).filter(Boolean)));
    const firmIds = Array.from(new Set(reports.map(r => r.firm_id).filter(Boolean)));
    const rsd = await by(`SELECT * FROM soc_report_sub_det WHERE tenant_id=$1 AND report_id = ANY($2::uuid[])`, [t, ids]);
    const rso = await by(`SELECT * FROM soc_report_signoffs WHERE tenant_id=$1 AND report_id = ANY($2::uuid[])`, [t, ids]);
    const rmaps = await by(`SELECT * FROM soc_mappings WHERE tenant_id=$1 AND link_id IS NULL AND report_id = ANY($2::uuid[]) ORDER BY created_at`, [t, ids]);
    const [decs, maps, dets, concl, exdocs, signoffs, soItems, orgs, firms] = await Promise.all([
      linkIds.length ? by(`SELECT * FROM soc_decisions WHERE tenant_id=$1 AND link_id = ANY($2::uuid[])`, [t, linkIds]) : [],
      linkIds.length ? by(`SELECT * FROM soc_mappings WHERE tenant_id=$1 AND link_id = ANY($2::uuid[]) ORDER BY created_at`, [t, linkIds]) : [],
      linkIds.length ? by(`SELECT * FROM soc_sub_det WHERE tenant_id=$1 AND link_id = ANY($2::uuid[])`, [t, linkIds]) : [],
      linkIds.length ? by(`SELECT * FROM soc_conclusions WHERE tenant_id=$1 AND link_id = ANY($2::uuid[])`, [t, linkIds]) : [],
      linkIds.length ? by(`SELECT * FROM soc_exception_docs WHERE tenant_id=$1 AND link_id = ANY($2::uuid[])`, [t, linkIds]) : [],
      linkIds.length ? by(`SELECT * FROM soc_signoffs WHERE tenant_id=$1 AND link_id = ANY($2::uuid[])`, [t, linkIds]) : [],
      linkIds.length ? by(`SELECT * FROM soc_signoff_items WHERE tenant_id=$1 AND link_id = ANY($2::uuid[])`, [t, linkIds]) : [],
      orgIds.length ? by(`SELECT * FROM soc_orgs WHERE tenant_id=$1 AND id = ANY($2::uuid[])`, [t, orgIds]) : [],
      firmIds.length ? by(`SELECT * FROM soc_firms WHERE tenant_id=$1 AND id = ANY($2::uuid[])`, [t, firmIds]) : [],
    ]);
    const orgMap = {}; orgs.forEach(o => { orgMap[o.id] = o; });
    const firmMap = {}; firms.forEach(f => { firmMap[f.id] = f; });
    reports.forEach(r => {
      out[r.id] = { r, org: r.org_id ? orgMap[r.org_id] || null : null, firm: r.firm_id ? firmMap[r.firm_id] || null : null,
        rmaps: rmaps.filter(m => m.report_id === r.id), rso: rso.filter(x => x.report_id === r.id), rsd: rsd.filter(x => x.report_id === r.id), items: items.filter(i => i.report_id === r.id), tests: tests.filter(x => x.report_id === r.id), links: links.filter(l => l.report_id === r.id),
        bridges: bridges.filter(x => x.report_id === r.id), docs: docs.filter(x => x.report_id === r.id),
        requests: reqs.filter(x => x.report_id === r.id || (r.org_id && x.org_id === r.org_id)), byLink: {} };
      out[r.id].links.forEach(l => {
        out[r.id].byLink[l.id] = { dec: {}, maps: [], det: {}, concl: {}, exdoc: {}, signoff: null, soItems: {} };
      });
    });
    const find = linkId => { for (const k in out) if (out[k].byLink[linkId]) return out[k].byLink[linkId]; return null; };
    decs.forEach(d => { const L = find(d.link_id); if (L) L.dec[d.item_id] = d; });
    maps.forEach(m => { const L = find(m.link_id); if (L) L.maps.push(m); });
    dets.forEach(d => { const L = find(d.link_id); if (L) L.det[d.item_id] = d; });
    concl.forEach(c => { const L = find(c.link_id); if (L) L.concl[c.item_id] = c; });
    exdocs.forEach(c => { const L = find(c.link_id); if (L) L.exdoc[c.test_id] = c; });
    signoffs.forEach(c => { const L = find(c.link_id); if (L) L.signoff = c; });
    soItems.forEach(c => { const L = find(c.link_id); if (L) L.soItems[c.item_key] = c; });
    return out;
  }

  // ───────────────────────── Facts: everything computed from stored data ─────────────────────────
  function addMonths(d, n) { // 'YYYY-MM-DD' + n calendar months, clamped to the month end
    const [y, m, dd] = String(d).slice(0, 10).split('-').map(Number); const t = new Date(Date.UTC(y, m - 1 + n, 1)); const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
    return t.getUTCFullYear() + '-' + String(t.getUTCMonth() + 1).padStart(2, '0') + '-' + String(Math.min(dd, last)).padStart(2, '0');
  }
  function addDays(d, n) { const [y, m, dd] = String(d).slice(0, 10).split('-').map(Number); return new Date(Date.UTC(y, m - 1, dd + n)).toISOString().slice(0, 10); }
  const addLimit = (r, d) => (r.bridge_limit_unit === 'days' ? addDays(d, r.bridge_limit_value || 90) : addMonths(d, r.bridge_limit_value || 3)); // the gap the company accepts, default 3 months
  const bridgeNeededCalc = r => (dstr(r.through_date) && dstr(r.year_end)) ? addLimit(r, dstr(r.through_date)) < dstr(r.year_end) : null;
  const effectiveDate = r => dstr(r.through_date); // Type 1: the single report date is held as the through date
  const subMethod = it => (it.data && (it.data.methodConfirmed || it.data.methodProposed)) || '';
  const normOp = v => { const x = String(v || '').trim().toLowerCase(); return x === 'unqualified' ? 'unmodified' : (OPINIONS.includes(x) ? x : ''); };
  const worstOpinion = ops => { const rank = { unmodified: 0, qualified: 1, disclaimer: 2, adverse: 3 }; let w = null; ops.forEach(o => { const v = (o.data || {}).opinion; if (v in rank && (w === null || rank[v] > rank[w])) w = v; }); return w; };

  function facts(b, link, allBundles) {
    const r = b.r, L = link ? b.byLink[link.id] : null;
    const byKind = k => b.items.filter(i => i.kind === k);
    const scopeOf = it => (L && L.dec[it.id] ? L.dec[it.id].status : 'undecided');
    const confirmed = new Set((L ? L.maps : (b.rmaps || [])).filter(m => m.state === 'confirmed').map(m => m.item_id)); // unlinked: report-level mappings
    const objectives = byKind('objective'), controls = byKind('control'), cuecs = byKind('cuec');
    const mappedItem = it => confirmed.has(it.id); // only CUECs are mapped to the RCM
    const count = (list, mapping) => {
      const out = list.filter(i => scopeOf(i) === 'not_applicable').length;
      const undecided = list.filter(i => scopeOf(i) === 'undecided').length;
      const inScope = list.filter(i => scopeOf(i) !== 'not_applicable');
      return { total: list.length, outOfScope: out, undecided, inScope: inScope.length, mapped: mapping ? inScope.filter(mappedItem).length : 0, unmapped: mapping ? inScope.filter(i => !mappedItem(i)).map(i => i.id) : [] };
    };
    const f = { controls: count(controls, false), cuecs: count(cuecs, true), objectives: count(objectives, false) };
    // opinion
    const ops = byKind('opinion');
    f.opinion = normOp(b.r.opinion) || worstOpinion(ops); // the report's own overall opinion field wins; otherwise the worst of the three
    f.opinions = ops.map(o => ({ kind: o.ref, opinion: (o.data || {}).opinion || '' }));
    // coverage and bridge
    const eff = effectiveDate(r);
    f.effectiveDate = eff;
    const ref = (link && dstr(link.reference_date)) || dstr(r.year_end) || null; // the audit's reference date, else the company's year end
    f.referenceDate = ref;
    f.gapDays = eff && ref ? days(eff, ref) : null;
    // Whether a bridge letter is needed is decided by the system from the period end, the year end and the gap limit set on the report
    let needed = r.bridge_needed; if (needed === null || needed === undefined) needed = (eff && ref) ? addLimit(r, eff) < ref : null;
    f.bridgeRequired = needed === true;
    const letters = (b.docs || []).filter(d => d.kind === 'bridge_letter').length;
    let bridge = needed === null ? 'unknown' : !needed ? 'not_required' : letters === 0 ? 'required_not_received' : r.bridge_ok ? 'received' : 'received_review';
    let bridgeBest = null;
    f.bridge = bridge;
    f.bridgeCovers = bridgeBest ? bridgeBest.d : null;
    // subservice
    const subs = byKind('subservice');
    f.subservice = subs.map(it => {
      // Report-level determination (no audit link needed); an audit link's own determination, when there is one, wins for that link.
      const rdet = (b.rsd || []).find(x => x.item_id === it.id) || Object.values(b.byLink).map(bl => bl.det[it.id]).find(Boolean) || null;
      const det = L && L.det[it.id] ? L.det[it.id] : rdet;
      const method = subMethod(it);
      let matched = null;
      if (det && det.matched_report_id && allBundles && allBundles[det.matched_report_id]) {
        const mb = allBundles[det.matched_report_id];
        matched = { id: mb.r.id, refNo: mb.r.ref_no, uploaded: !!mb.r.file_doc_id, uploadedAt: mb.r.uploaded_at };
      } else if (det && det.matched_report_id) matched = { id: det.matched_report_id, refNo: '', uploaded: false };
      return { id: it.id, no: (it.data || {}).no || '', name: it.title, method, methodConfirmed: !!(it.data || {}).methodConfirmed,
        determination: method === 'carve_out' ? (det ? det.determination : 'undetermined') : '', reason: det ? det.reason : '', matched };
    });
    const carve = f.subservice.filter(x => x.method === 'carve_out');
    f.subCounts = { total: subs.length, inclusive: f.subservice.filter(x => x.method === 'inclusive').length, carveOut: carve.length,
      unclassified: f.subservice.filter(x => !x.method).length,
      required: carve.filter(x => x.determination === 'required').length,
      obtained: carve.filter(x => x.determination === 'required' && x.matched && x.matched.uploaded).length,
      undetermined: carve.filter(x => x.determination === 'undetermined').length };
    // tests and exceptions (only for in-scope controls)
    const controlById = {}; controls.forEach(c => { controlById[c.id] = c; });
    const inScopeTests = b.tests.filter(x => controlById[x.control_id] && scopeOf(controlById[x.control_id]) !== 'not_applicable');
    f.exceptions = inScopeTests.filter(x => x.result === 'exception').map(x => ({ id: x.id, controlId: x.control_id, controlRef: controlById[x.control_id].ref, documented: !!(L && L.exdoc[x.id] && L.exdoc[x.id].root_cause && L.exdoc[x.id].impact) }));
    const testedControls = new Set(inScopeTests.filter(x => x.result !== 'not_tested').map(x => x.control_id));
    f.untested = controls.filter(c => scopeOf(c) !== 'not_applicable' && !testedControls.has(c.id)).map(c => c.id);
    // issues
    const issues = [];
    if (f.exceptions.length) issues.push({ key: 'exceptions', label: f.exceptions.length + ' exception' + (f.exceptions.length > 1 ? 's' : ''), count: f.exceptions.length });
    if (['required_not_received', 'received_gap', 'received_review'].includes(f.bridge)) issues.push({ key: 'bridge', label: 'Bridge letter ' + f.bridge.replace(/_/g, ' '), count: 1 });
    if (f.subCounts.undetermined) issues.push({ key: 'subservice', label: f.subCounts.undetermined + ' carve-out' + (f.subCounts.undetermined > 1 ? 's' : '') + ' undetermined', count: f.subCounts.undetermined });
    if (f.subCounts.required > f.subCounts.obtained) issues.push({ key: 'subreport', label: (f.subCounts.required - f.subCounts.obtained) + ' subservice report(s) outstanding', count: f.subCounts.required - f.subCounts.obtained });
    if (f.opinion && f.opinion !== 'unmodified') issues.push({ key: 'opinion', label: 'Opinion ' + f.opinion, count: 1 });
    f.issues = issues; f.issueCount = issues.reduce((n, x) => n + x.count, 0);
    // sign-off status
    if (L && L.signoff) {
      const so = L.signoff;
      f.signoff = so.reviewed_at ? 'reviewed' : so.prepared_at ? 'prepared' : (so.overall || Object.keys(L.soItems).length ? 'in_progress' : 'not_started');
    } else f.signoff = 'not_started';
    return f;
  }

  // Sign-off items: evidence and a suggested conclusion for each, from the stored data.
  function signoffItems(b, link, allBundles) {
    const r = b.r, L = b.byLink[link.id], f = facts(b, link, allBundles);
    const fmt = v => v || 'not recorded';
    const items = [];
    const add = (key, evidence, suggestion, reason, anchors) => items.push({ key, ...SIGNOFF_ITEMS.find(x => x.key === key), evidence, suggested: suggestion || '', reason: reason || '', anchors: anchors || [] });
    // B1
    const firm = b.firm;
    const firmValid = firm && firm.conclusion && (!firm.valid_until || dstr(firm.valid_until) >= today());
    add('B1', ['Service auditor: ' + fmt(r.service_auditor), firm ? 'Register: ' + firm.legal_name + (firm.conclusion ? ' · conclusion ' + firm.conclusion.replace('_', ' ') + (firm.valid_until ? ' valid until ' + dstr(firm.valid_until) : '') : ' · no conclusion yet') : 'Not linked to the service audit firm register'],
      firmValid ? firm.conclusion : '', firmValid ? 'From the register conclusion.' : 'The auditor attests to competence and objectivity.');
    // B2
    const stdOk = link.purpose === 'SOX' ? r.soc_standard === 'SOC 1' : true;
    const typeOk = r.report_type === 'Type 2';
    const opinionTxt = f.opinions.length ? f.opinions.map(o => o.kind + ': ' + (o.opinion || '?')).join('; ') : 'opinions not recorded';
    let s2 = '', why2 = '';
    if (!r.soc_standard || !r.report_type) { why2 = 'Report type is not recorded.'; }
    else if (!typeOk) { s2 = 'not_met'; why2 = 'A Type 1 report covers design only.'; }
    else if (!stdOk) { s2 = 'not_met'; why2 = 'A ' + r.soc_standard + ' report does not generally address financial reporting for a SOX audit.'; }
    else if (f.opinion && f.opinion !== 'unmodified') { s2 = 'met_exceptions'; why2 = 'The opinion is modified.'; }
    else if (f.opinion === 'unmodified') { s2 = 'met'; why2 = 'Type 2 with unmodified opinions.'; }
    add('B2', [fmt(r.soc_standard) + ' ' + fmt(r.report_type), 'Opinions: ' + opinionTxt, 'Audit purpose: ' + link.purpose], s2, why2, b.items.filter(i => i.kind === 'opinion').map(i => ({ id: i.id, page: i.page })));
    // B3
    const ps = dstr(link.period_start);
    const startGap = ps && dstr(r.from_date) ? Math.max(0, days(ps, r.from_date)) : 0;
    const endGap = f.gapDays !== null ? Math.max(0, f.gapDays) : null;
    let s3 = '', why3 = '';
    if (endGap === null) why3 = 'Dates are not recorded.';
    else if (endGap === 0 && startGap === 0) { s3 = 'met'; why3 = 'The report period covers the audit period.'; }
    else why3 = 'The report does not cover ' + (endGap ? endGap + ' day(s) at the end' : '') + (endGap && startGap ? ' and ' : '') + (startGap ? startGap + ' day(s) at the start' : '') + ' of the audit period.';
    add('B3', ['Report period: ' + fmt(dstr(r.from_date)) + ' to ' + fmt(effectiveDate(r)), 'Audit period: ' + fmt(ps) + ' to ' + fmt(dstr(link.reference_date))], s3, why3);
    // B4
    const bs = { not_required: ['not_applicable', 'No bridge letter is needed: the gap is within the limit of ' + (r.bridge_limit_value || 3) + ' ' + (r.bridge_limit_unit === 'days' ? 'days' : 'months') + '.'], required_not_received: ['not_met', 'A bridge letter is required and has not been received.'],
      received: ['met', 'A bridge letter was received and marked as a successful bridge.'], received_review: ['', 'A bridge letter was received and has not yet been marked as a successful bridge.'], unknown: ['', 'Dates are not recorded.'] }[f.bridge];
    add('B4', ['Gap from ' + fmt(f.effectiveDate) + ' to ' + fmt(f.referenceDate) + ': ' + (f.gapDays === null ? 'unknown' : f.gapDays + ' days'), 'Status: ' + f.bridge.replace(/_/g, ' ') + (f.bridgeCovers ? ' (letter covers through ' + f.bridgeCovers + ')' : '')], bs[0], bs[1]);
    // B5
    const sc = f.subCounts;
    let s5 = '', why5 = '';
    if (!sc.carveOut) { s5 = 'not_applicable'; why5 = sc.total ? 'No carve-out subservice organizations.' : 'No subservice organizations recorded.'; }
    else if (sc.undetermined || sc.required > sc.obtained) { s5 = 'not_met'; why5 = (sc.undetermined ? sc.undetermined + ' carve-out(s) undetermined. ' : '') + (sc.required > sc.obtained ? (sc.required - sc.obtained) + ' required report(s) not obtained.' : ''); }
    else { s5 = 'met'; why5 = 'Every carve-out is determined and every required report is obtained.'; }
    add('B5', ['Subservice organizations: ' + sc.total + ' (' + sc.inclusive + ' inclusive, ' + sc.carveOut + ' carve-out)', 'Reports required ' + sc.required + ', obtained ' + sc.obtained + ', undetermined ' + sc.undetermined].concat(f.subservice.filter(x => x.method === 'carve_out').map(x => x.no + ' ' + x.name + ': ' + (x.determination || 'undetermined') + (x.matched ? ' · ' + (x.matched.refNo || 'report') + (x.matched.uploaded ? ' obtained' : ' not uploaded') : ''))), s5, why5);
    // C1
    let s6 = '', why6 = '';
    if (!f.controls.inScope) why6 = 'No in-scope controls recorded.';
    else if (f.untested.length) { s6 = 'not_met'; why6 = f.untested.length + ' in-scope control(s) without a test result.'; }
    else if (f.exceptions.length) { s6 = 'met_exceptions'; why6 = f.exceptions.length + ' exception(s) in tested controls.'; }
    else { s6 = 'met'; why6 = 'Every in-scope control is tested without exceptions.'; }
    add('C1', ['In-scope controls: ' + f.controls.inScope + ' of ' + f.controls.total + ' (' + f.controls.outOfScope + ' out of scope, ' + f.controls.undecided + ' undecided)', 'Exceptions: ' + f.exceptions.length + ' · without a test result: ' + f.untested.length], s6, why6);
    // C2
    const undoc = f.exceptions.filter(x => !x.documented);
    let s7 = '', why7 = '';
    if (!f.exceptions.length && !(f.opinion && f.opinion !== 'unmodified')) { s7 = 'met'; why7 = 'No exceptions or modified opinion.'; }
    else if (undoc.length) why7 = undoc.length + ' of ' + f.exceptions.length + ' exception(s) need root cause, severity, impact and mitigation recorded.';
    else { s7 = 'met_exceptions'; why7 = 'Every exception is documented.'; }
    add('C2', ['Exceptions: ' + f.exceptions.length + ', documented ' + (f.exceptions.length - undoc.length)].concat(f.exceptions.map(x => x.controlRef + (x.documented ? ' documented' : ' not documented'))), s7, why7);
    // C3
    const inCuecs = b.items.filter(i => i.kind === 'cuec' && (L.dec[i.id] ? L.dec[i.id].status : 'undecided') !== 'not_applicable');
    const notEff = inCuecs.filter(i => L.dec[i.id] && L.dec[i.id].client_result === 'not_effective');
    const eff = inCuecs.filter(i => L.dec[i.id] && L.dec[i.id].client_result === 'effective');
    let s8 = '', why8 = '';
    if (!inCuecs.length) { s8 = 'not_applicable'; why8 = 'No in-scope CUECs.'; }
    else if (notEff.length) { s8 = 'not_met'; why8 = notEff.length + ' CUEC(s) not effective.'; }
    else if (f.cuecs.unmapped.length || eff.length < inCuecs.length) why8 = (f.cuecs.unmapped.length ? f.cuecs.unmapped.length + ' unmapped. ' : '') + (inCuecs.length - eff.length) + ' without an effective client test result.';
    else { s8 = 'met'; why8 = 'Every in-scope CUEC is mapped and tested effective.'; }
    add('C3', ['In-scope CUECs: ' + inCuecs.length + ' of ' + f.cuecs.total + ' (' + f.cuecs.outOfScope + ' out of scope)', 'Mapped: ' + f.cuecs.mapped + ' · tested effective: ' + eff.length + ' · not effective: ' + notEff.length], s8, why8);
    return { items, facts: f };
  }

  function overallSuggestion(items, concl) {
    const vals = items.map(i => (concl[i.key] ? concl[i.key].conclusion : ''));
    if (vals.some(v => !v)) return '';
    if (vals.includes('not_met')) return 'cannot_rely';
    if (vals.includes('met_exceptions')) return 'rely_additional';
    return 'rely';
  }
  function signoffHash(b, link, allBundles) {
    const so = signoffItems(b, link, allBundles);
    const L = b.byLink[link.id];
    const material = { f: { ...so.facts, issues: undefined, signoff: undefined }, items: so.items.map(i => [i.key, i.suggested]), c: Object.keys(L.soItems).sort().map(k => [k, L.soItems[k].conclusion]),
      maps: L.maps.map(m => [m.item_id, m.target_id, m.state]).sort(), dec: Object.keys(L.dec).sort().map(k => [k, L.dec[k].status]), tests: b.tests.map(x => [x.id, x.result]) };
    return sha256(JSON.stringify(material));
  }

  // ───────────────────────── Serializers ─────────────────────────
  const OP_RANK = { unmodified: 'Unqualified', qualified: 'Qualified', adverse: 'Adverse', disclaimer: 'Disclaimer' };
  function requestState(b) {
    const rs = b.requests.filter(x => x.report_id === b.r.id || (!x.report_id && b.r.org_id && x.org_id === b.r.org_id));
    const open = rs.find(x => ['sent', 'acknowledged'].includes(x.status)) || rs.find(x => x.status === 'draft');
    return open ? { status: open.status, sentAt: open.sent_at, expectedDate: dstr(open.expected_date) } : null;
  }
  function pickLink(b, q) {
    const ls = b.links;
    if (!ls.length) return null;
    if (q.purpose && PURPOSES.includes(q.purpose)) { const m = ls.find(l => l.purpose === q.purpose); if (m) return m; }
    if (q.audit_year) { const m = ls.find(l => dstr(l.reference_date) && dstr(l.reference_date).slice(0, 4) === String(q.audit_year)); if (m) return m; }
    return ls[0];
  }
  function reportRow(b, all, q) {
    const r = b.r, link = pickLink(b, q || {});
    const f = facts(b, link, all);
    const requiredBy = [];
    Object.values(all).forEach(ob => { if (ob.r.id === r.id) return; (ob.rsd || []).forEach(d => { if (d.matched_report_id === r.id && d.determination === 'required') requiredBy.push({ id: ob.r.id, refNo: ob.r.ref_no, orgName: ob.r.org_name }); }); ob.links.forEach(l => { const d = ob.byLink[l.id].det; Object.keys(d).forEach(k => { if (d[k].matched_report_id === r.id && d[k].determination === 'required') requiredBy.push({ id: ob.r.id, refNo: ob.r.ref_no, orgName: ob.r.org_name }); }); }); });
    const seen = new Set();
    return {
      id: r.id, refNo: r.ref_no, label: r.label, orgId: r.org_id, orgName: r.org_name, socStandard: r.soc_standard, reportType: r.report_type,
      report: r.file_doc_id ? { state: 'uploaded', uploadedAt: r.uploaded_at } : (r.processing_state === 'processing' ? { state: 'processing' } : { state: 'missing', request: requestState(b) }),
      processingState: r.processing_state,
      fromDate: dstr(r.from_date), throughDate: dstr(r.through_date), letterDate: dstr(r.letter_date),
      yearEnd: dstr(r.year_end), bridgeNeeded: r.bridge_needed, opinion: f.opinion ? OP_RANK[f.opinion] : '', links: b.links.map(linkOut), contextLink: link ? linkOut(link) : null,
      controls: f.controls.total ? { inScope: f.controls.inScope, outOfScope: f.controls.outOfScope, undecided: f.controls.undecided } : null,
      cuecs: f.cuecs.total ? { mapped: f.cuecs.mapped, inScope: f.cuecs.inScope, outOfScope: f.cuecs.outOfScope, undecided: f.cuecs.undecided } : null,
      subservice: f.subCounts, bridge: f.bridge, gapDays: f.gapDays, issueCount: f.issueCount, issues: f.issues, signoff: reportSignoffState(b),
      requiredBy: requiredBy.filter(x => !seen.has(x.id) && seen.add(x.id)), priorReportId: r.prior_report_id, supersededBy: r.superseded_by,
    };
  }
  async function bundlesWithMatches(t, ids) {
    const bundles = await loadBundles(t, ids);
    const all = { ...bundles };
    const extra = new Set();
    Object.values(bundles).forEach(b => Object.values(b.byLink).forEach(L => Object.values(L.det).forEach(d => { if (d.matched_report_id && !all[d.matched_report_id]) extra.add(d.matched_report_id); })));
    Object.values(bundles).forEach(b => (b.rsd || []).forEach(d => { if (d.matched_report_id && !all[d.matched_report_id]) extra.add(d.matched_report_id); }));
    if (extra.size) Object.assign(all, await loadBundles(t, Array.from(extra)));
    // reports that name these reports as matched, so "Required by" can be shown
    const { rows } = await pool.query(`SELECT DISTINCT l.report_id FROM soc_sub_det d JOIN soc_links l ON l.id = d.link_id WHERE d.tenant_id=$1 AND d.matched_report_id = ANY($2::uuid[]) UNION SELECT report_id FROM soc_report_sub_det WHERE tenant_id=$1 AND matched_report_id = ANY($2::uuid[])`, [t, ids]);
    const need = rows.map(x => x.report_id).filter(x => !all[x]);
    if (need.length) Object.assign(all, await loadBundles(t, need));
    return { bundles, all };
  }
  function reportDetail(b, all) {
    const r = b.r;
    const links = b.links.map(l => {
      const L = b.byLink[l.id], f = facts(b, l, all);
      const dec = {}; Object.keys(L.dec).forEach(k => { dec[k] = { status: L.dec[k].status, reason: L.dec[k].reason, clientResult: L.dec[k].client_result }; });
      const concl = {}; Object.keys(L.concl).forEach(k => { concl[k] = { conclusion: L.concl[k].conclusion, note: L.concl[k].note }; });
      const exdoc = {}; Object.keys(L.exdoc).forEach(k => { const x = L.exdoc[k]; exdoc[k] = { rootCause: x.root_cause, severity: x.severity, impact: x.impact, compensating: x.compensating, procedures: x.procedures }; });
      return { ...linkOut(l), facts: f, decisions: dec, mappings: L.maps.map(mapOut), conclusions: concl, exceptionDocs: exdoc };
    });
    return {
      report: { id: r.id, refNo: r.ref_no, label: r.label, orgId: r.org_id, orgName: r.org_name, socStandard: r.soc_standard, reportType: r.report_type, fileDocId: r.file_doc_id, uploadedAt: r.uploaded_at,
        processingState: r.processing_state, processingNote: r.processing_note, fromDate: dstr(r.from_date), throughDate: dstr(r.through_date), letterDate: dstr(r.letter_date),
        yearEnd: dstr(r.year_end), bridgeNeeded: r.bridge_needed, bridgeNeededManual: r.bridge_needed_manual, signoffState: reportSignoffState(b), bridgeNeededCalc: bridgeNeededCalc(r), bridgeLimitValue: r.bridge_limit_value || 3, bridgeLimitUnit: r.bridge_limit_unit || 'months', bridgeOk: !!r.bridge_ok,
        receivedHow: r.received_how || '', opinion: normOp(r.opinion), serviceDescription: { text: r.service_description || '', page: r.service_description_page, quote: r.service_description_quote || '' },
        serviceAuditor: r.service_auditor, firmId: r.firm_id, priorReportId: r.prior_report_id, supersededBy: r.superseded_by, pageCount: r.page_count, createdAt: r.created_at, createdBy: r.created_by },
      subFacts: facts(b, null, all).subservice, rmappings: (b.rmaps || []).map(mapOut), org: b.org ? orgOut(b.org) : null, firm: b.firm ? firmOut(b.firm) : null,
      items: b.items.map(itemOut), tests: b.tests.map(testOut), links, bridges: b.bridges.map(bridgeOut), docs: b.docs.map(docOut), requests: b.requests.map(reqOut),
    };
  }
  async function getBundle(t, id) {
    if (!isUuid(id)) throw httpErr(400, 'Bad report id');
    const { bundles, all } = await bundlesWithMatches(t, [id]);
    if (!bundles[id] || bundles[id].r.archived) throw httpErr(404, 'Report not found');
    return { b: bundles[id], all };
  }
  async function getLink(t, id) {
    if (!isUuid(id)) throw httpErr(400, 'Bad link id');
    const { rows } = await pool.query(`SELECT * FROM soc_links WHERE tenant_id=$1 AND id=$2`, [t, id]);
    if (!rows[0]) throw httpErr(404, 'Audit link not found');
    return rows[0];
  }
  async function getItem(t, id) {
    if (!isUuid(id)) throw httpErr(400, 'Bad item id');
    const { rows } = await pool.query(`SELECT * FROM soc_items WHERE tenant_id=$1 AND id=$2`, [t, id]);
    if (!rows[0]) throw httpErr(404, 'Item not found');
    return rows[0];
  }
  async function nextRef(t) {
    const year = new Date().getUTCFullYear();
    const { rows } = await pool.query(`INSERT INTO soc_counters (tenant_id, year, next_no) VALUES ($1,$2,2) ON CONFLICT (tenant_id, year) DO UPDATE SET next_no = soc_counters.next_no + 1 RETURNING next_no`, [t, year]);
    return 'SOC-' + year + '-' + String(rows[0].next_no - 1).padStart(3, '0');
  }
  // "Bridge letter needed": the report's through date is more than 3 months before the company's year end. Recalculated whenever either
  // date changes, unless the user has set the box by hand.
  async function recalcBridge(t, reportId) {
    const { rows } = await pool.query(`SELECT * FROM soc_reports WHERE tenant_id=$1 AND id=$2`, [t, reportId]); const r = rows[0]; if (!r || r.bridge_needed_manual) return;
    const v = bridgeNeededCalc(r); if (v === null) return;
    if (r.bridge_needed !== v) await pool.query(`UPDATE soc_reports SET bridge_needed=$3 WHERE tenant_id=$1 AND id=$2`, [t, reportId, v]);
  }
  async function ensureOrg(t, name, id) {
    if (id) { const { rows } = await pool.query(`SELECT * FROM soc_orgs WHERE tenant_id=$1 AND id=$2`, [t, id]); if (rows[0]) return rows[0]; }
    const nm = s(name, 200).trim(); if (!nm) throw httpErr(400, 'The service organization needs a name.');
    const ex = await pool.query(`SELECT * FROM soc_orgs WHERE tenant_id=$1 AND lower(name)=lower($2)`, [t, nm]);
    if (ex.rows[0]) return ex.rows[0];
    const { rows } = await pool.query(`INSERT INTO soc_orgs (tenant_id, name) VALUES ($1,$2) RETURNING *`, [t, nm]);
    return rows[0];
  }
  async function rcm(t) {
    const [c, o, r, e] = await Promise.all([
      pool.query(`SELECT id, name, description, objective_id, category FROM controls WHERE tenant_id=$1 ORDER BY id`, [t]),
      pool.query(`SELECT id, title, description FROM control_objectives WHERE tenant_id=$1 ORDER BY id`, [t]),
      pool.query(`SELECT id, name, description FROM risks WHERE tenant_id=$1 ORDER BY id`, [t]),
      pool.query(`SELECT id, name, type, category, description, app_purpose, sub FROM assessment_entities WHERE tenant_id=$1 ORDER BY name`, [t]),
    ]);
    return { controls: c.rows, objectives: o.rows, risks: r.rows, entities: e.rows };
  }
  const entityIsApp = e => /app|system|platform|software/i.test(String(e.type || '') + ' ' + String(e.category || ''));

  // ───────────────────────── Matching and proposals (text based, no AI) ─────────────────────────
  async function matchApps(t, reportId) {
    const { rows: apps } = await pool.query(`SELECT * FROM soc_items WHERE tenant_id=$1 AND report_id=$2 AND kind='app'`, [t, reportId]);
    if (!apps.length) return 0;
    const ents = (await rcm(t)).entities;
    let n = 0;
    for (const a of apps) {
      const d = a.data || {};
      if (d.matchState === 'confirmed' || d.matchState === 'unmatched') continue;
      const an = norm(a.title), at = tokens(a.title + ' ' + (d.purpose || ''));
      let best = null;
      for (const e of ents) {
        const en = norm(e.name);
        let sc = 0;
        if (en && an === en) sc = 0.98;
        else if (en && an && (an.includes(en) || en.includes(an)) && Math.min(en.length, an.length) >= 4) sc = 0.88;
        else sc = Math.min(0.8, similarity(tokens(a.title), tokens(e.name)) * 0.9 + similarity(at, tokens(e.name + ' ' + e.description + ' ' + e.app_purpose)) * 0.2);
        if (entityIsApp(e)) sc += 0.02;
        if (!best || sc > best.sc) best = { e, sc };
      }
      const nd = { ...d };
      if (best && best.sc >= 0.35) { nd.entityId = best.e.id; nd.entityName = best.e.name; nd.matchScore = Math.round(best.sc * 100) / 100; nd.matchState = 'proposed'; }
      else { delete nd.entityId; delete nd.entityName; nd.matchScore = 0; nd.matchState = 'none'; }
      await pool.query(`UPDATE soc_items SET data=$3::jsonb, updated_at=NOW() WHERE tenant_id=$1 AND id=$2`, [t, a.id, JSON.stringify(nd)]); n++;
    }
    return n;
  }
  async function proposeMappings(t, link, actor) {
    const { rows: items } = await pool.query(`SELECT * FROM soc_items WHERE tenant_id=$1 AND report_id=$2 AND kind='cuec'`, [t, link.report_id]);
    const { rows: apps } = await pool.query(`SELECT * FROM soc_items WHERE tenant_id=$1 AND report_id=$2 AND kind='app'`, [t, link.report_id]);
    const { rows: decs } = link.id ? await pool.query(`SELECT * FROM soc_decisions WHERE link_id=$1`, [link.id]) : { rows: [] };
    const { rows: maps } = link.id ? await pool.query(`SELECT item_id FROM soc_mappings WHERE link_id=$1`, [link.id]) : await pool.query(`SELECT item_id FROM soc_mappings WHERE tenant_id=$1 AND report_id=$2 AND link_id IS NULL`, [t, link.report_id]);
    const skip = new Set(decs.filter(d => d.status === 'not_applicable').map(d => d.item_id)); maps.forEach(m => skip.add(m.item_id));
    const R = await rcm(t);
    const cands = { control: R.controls.map(c => ({ id: c.id, tk: tokens(c.name + ' ' + c.description) })), objective: R.objectives.map(o => ({ id: o.id, tk: tokens(o.title + ' ' + o.description) })) };
    const matchedApps = apps.filter(a => (a.data || {}).entityId && ['proposed', 'confirmed'].includes((a.data || {}).matchState));
    const appFor = it => {
      const nm = norm((it.data || {}).application || '');
      if (nm) { const a = matchedApps.find(x => norm(x.title) === nm || norm(x.title).includes(nm) || nm.includes(norm(x.title))); if (a) return [a.data.entityId]; }
      return matchedApps.length === 1 ? [matchedApps[0].data.entityId] : [];
    };
    let created = 0;
    for (const it of items) {
      if (skip.has(it.id)) continue;
      const pool_ = cands.control;
      const tk = tokens((it.title || '') + ' ' + (it.body || ''));
      const scored = pool_.map(c => ({ id: c.id, sc: similarity(tk, c.tk) })).filter(x => x.sc >= 0.18).sort((a, b) => b.sc - a.sc).slice(0, 2);
      for (const m of scored) {
        await pool.query(`INSERT INTO soc_mappings (tenant_id, link_id, report_id, item_id, target_type, target_id, entity_ids, coverage, state, score) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,'full','proposed',$8)`,
          [t, link.id || null, link.report_id, it.id, 'control', m.id, JSON.stringify(appFor(it)), Math.round(m.sc * 100) / 100]);
        created++;
      }
    }
    return created;
  }
  // When a report is linked to an audit, the CUEC mappings already made at report level are copied into the link, keeping their state.
  async function copyReportMappings(t, link) {
    const { rows } = await pool.query(`SELECT * FROM soc_mappings WHERE tenant_id=$1 AND report_id=$2 AND link_id IS NULL`, [t, link.report_id]);
    let n = 0;
    for (const m of rows) {
      const ex = await pool.query(`SELECT 1 FROM soc_mappings WHERE link_id=$1 AND item_id=$2 AND target_type=$3 AND target_id=$4`, [link.id, m.item_id, m.target_type, m.target_id]); if (ex.rows.length) continue;
      await pool.query(`INSERT INTO soc_mappings (tenant_id, link_id, report_id, item_id, target_type, target_id, entity_ids, coverage, note, state, score, decided_by, decided_at) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11,$12,$13)`,
        [t, link.id, link.report_id, m.item_id, m.target_type, m.target_id, JSON.stringify(m.entity_ids || []), m.coverage, m.note, m.state, m.score, m.decided_by, m.decided_at]); n++;
    }
    return n;
  }
  async function applyCarry(t, reportId) {
    const { rows: carry } = await pool.query(`SELECT * FROM soc_carry WHERE tenant_id=$1 AND report_id=$2 AND applied=false`, [t, reportId]);
    if (!carry.length) return 0;
    const { rows: links } = await pool.query(`SELECT * FROM soc_links WHERE tenant_id=$1 AND report_id=$2`, [t, reportId]);
    const { rows: items } = await pool.query(`SELECT * FROM soc_items WHERE tenant_id=$1 AND report_id=$2 AND kind='cuec'`, [t, reportId]);
    let n = 0;
    for (const c of carry) {
      const link = links.find(l => l.purpose === c.purpose); if (!link) continue;
      const ctk = tokens(c.text);
      let best = null;
      for (const it of items.filter(x => x.kind === c.kind)) {
        const sc = similarity(ctk, tokens(it.title + ' ' + it.body));
        const sameRef = c.ref && it.ref && norm(c.ref) === norm(it.ref);
        const ok = (sameRef && sc >= 0.3) || sc >= 0.6;
        if (ok && (!best || sc > best.sc)) best = { it, sc };
      }
      if (!best) continue;
      const exists = await pool.query(`SELECT 1 FROM soc_mappings WHERE link_id=$1 AND item_id=$2 LIMIT 1`, [link.id, best.it.id]);
      if (!exists.rows.length) for (const tg of (c.targets || [])) {
        await pool.query(`INSERT INTO soc_mappings (tenant_id, link_id, report_id, item_id, target_type, target_id, entity_ids, coverage, note, state, score) VALUES ($1,$2,$10,$3,$4,$5,$6::jsonb,$7,$8,'carried_forward',$9)`,
          [t, link.id, best.it.id, s(tg.targetType, 20), s(tg.targetId, 100), JSON.stringify(Array.isArray(tg.entityIds) ? tg.entityIds : []), s(tg.coverage, 20) || 'full', s(tg.note, 1000), Math.round(best.sc * 100) / 100, reportId]);
      }
      await pool.query(`UPDATE soc_carry SET applied=true WHERE id=$1`, [c.id]); n++;
    }
    return n;
  }

  // ───────────────────────── Files ─────────────────────────
  async function storeFile(t, reportId, file, kind, actor, onlyPdf) {
    if (!ctx.STORAGE_CONFIGURED) throw httpErr(503, 'File storage is not configured on the server.');
    if (!file || !file.buffer || !file.buffer.length) throw httpErr(400, 'The file is empty.');
    const name = safeName(file.originalname || 'file'), ext = extOf(name);
    if (onlyPdf && ext !== 'pdf') throw httpErr(400, 'The SOC report must be a PDF.');
    const sig = DOC_EXT[ext];
    if (!sig) throw httpErr(400, 'Files of type .' + (ext || '?') + ' are not accepted. Use PDF, Word, Excel or an image.');
    if (!sig.some(m => m.every((b, i) => file.buffer[i] === b))) throw httpErr(400, 'The file does not look like a real .' + ext + ' file.');
    const key = `soc/${t}/${reportId || 'none'}/${crypto.randomUUID()}.${ext}`;
    await ctx.uploadFileToStorage(key, file.buffer, 'application/octet-stream');
    await ctx.verifyFileInStorage(key, file.buffer.length);
    const { rows } = await pool.query(`INSERT INTO soc_documents (tenant_id, report_id, kind, storage_key, name, size, sha256, mime, uploaded_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [t, reportId || null, kind, key, name, file.buffer.length, sha256(file.buffer), s(file.mimetype, 100), s(actor, 200)]);
    return rows[0];
  }

  // ═════════════════════════════ API ═════════════════════════════
  const S = express.Router();
  S.use(gate);
  S.use((req, res, next) => (req.currentUser && req.currentUser.role === 'contributor' && !req.currentUser.is_superadmin) ? res.status(403).json({ error: 'Your account cannot use SOC Reports.' }) : next());
  const T = req => req.currentTenantId;
  const A = req => userName(req.currentUser || {});

  S.get('/meta', (req, res) => res.json({ purposes: PURPOSES, standards: STANDARDS, types: TYPES, signoffItems: SIGNOFF_ITEMS }));
  S.get('/rcm', wrap(async (req, res) => res.json(await rcm(T(req)))));

  // ── Reports ──
  S.get('/reports', wrap(async (req, res) => {
    const t = T(req);
    const { rows } = await pool.query(`SELECT id FROM soc_reports WHERE tenant_id=$1 AND archived=false ORDER BY created_at DESC LIMIT 1000`, [t]);
    const { bundles, all } = await bundlesWithMatches(t, rows.map(r => r.id));
    const q = req.query || {};
    const yr = int(q.audit_year, 0, 1990, 2100);
    let out = Object.values(bundles).map(b => reportRow(b, all, { purpose: q.purpose, audit_year: yr || '' }));
    if (yr) out = out.filter(r => { const d = r.throughDate; return d && d.slice(0, 4) === String(yr); });
    if (q.purpose === 'Not linked') out = out.filter(r => !r.links.length);
    else if (q.purpose && PURPOSES.includes(q.purpose)) out = out.filter(r => r.links.some(l => l.purpose === q.purpose));
    if (q.q) { const n = norm(q.q); out = out.filter(r => norm(r.orgName + ' ' + r.refNo + ' ' + r.label).includes(n)); }
    const chip = String(q.chip || '');
    if (chip === 'carve') out = out.filter(r => r.subservice.carveOut > 0);
    if (chip === 'subreport') out = out.filter(r => r.subservice.required > r.subservice.obtained);
    if (chip === 'scoping') out = out.filter(r => (r.controls && r.controls.undecided) || (r.cuecs && r.cuecs.undecided));
    if (chip === 'request') out = out.filter(r => r.report.state === 'missing' && r.report.request);
    if (chip === 'missing') out = out.filter(r => r.report.state === 'missing');
    if (chip === 'signoff') out = out.filter(r => r.signoff !== 'signed');
    out.sort((a, b) => a.orgName.localeCompare(b.orgName) || String(b.throughDate || '').localeCompare(String(a.throughDate || '')));
    res.json({ reports: out });
  }));
  S.post('/reports', wrap(async (req, res) => {
    const t = T(req), b = req.body || {};
    // An imported report may start without a name: the service organization is then read from the report itself.
    const org = (!s(b.orgName).trim() && !b.orgId && b.identifyFromReport === true) ? { id: null, name: '' } : await ensureOrg(t, b.orgName, b.orgId);
    const ref = await nextRef(t);
    const { rows } = await pool.query(`INSERT INTO soc_reports (tenant_id, ref_no, org_id, org_name, label, soc_standard, report_type, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [t, ref, org.id, org.name, s(b.label, 200), oneOf(b.socStandard, STANDARDS, ''), oneOf(b.reportType, TYPES, ''), A(req)]);
    await logEvent(t, rows[0].id, null, A(req), 'report.create', { ref }, req);
    res.json({ id: rows[0].id, refNo: ref });
  }));
  S.get('/reports/:id', wrap(async (req, res) => { const { b, all } = await getBundle(T(req), req.params.id); res.json(reportDetail(b, all)); }));
  S.put('/reports/:id', wrap(async (req, res) => {
    const t = T(req), { b } = await getBundle(t, req.params.id), x = req.body || {};
    const set = []; const vals = [t, b.r.id];
    const add = (col, v) => { vals.push(v); set.push(col + '=$' + vals.length); };
    if ('socStandard' in x) add('soc_standard', oneOf(x.socStandard, STANDARDS, ''));
    if ('reportType' in x) add('report_type', oneOf(x.reportType, TYPES, ''));
    if ('label' in x) add('label', s(x.label, 200));
    if ('serviceAuditor' in x) add('service_auditor', s(x.serviceAuditor, 300));
    if ('yearEnd' in x) { if (x.yearEnd && !isDate(x.yearEnd)) throw httpErr(400, 'yearEnd must be a date (YYYY-MM-DD).'); add('year_end', x.yearEnd || null); }
    if ('bridgeLimitValue' in x || 'bridgeLimitUnit' in x) { const v = int(x.bridgeLimitValue, b.r.bridge_limit_value || 3, 1, 3650), u = oneOf(x.bridgeLimitUnit, ['months', 'days'], b.r.bridge_limit_unit || 'months'); add('bridge_limit_value', v); add('bridge_limit_unit', u); }
    if ('bridgeOk' in x) add('bridge_ok', !!x.bridgeOk);
    if ('bridgeNeeded' in x) { if (x.bridgeNeeded === null) { add('bridge_needed_manual', false); } else { add('bridge_needed', !!x.bridgeNeeded); add('bridge_needed_manual', true); } }
    if ('opinion' in x) { const o = normOp(x.opinion); if (x.opinion && !o) throw httpErr(400, 'Opinion must be unqualified, qualified, adverse or disclaimer.'); add('opinion', o); }
    if ('receivedHow' in x) add('received_how', s(x.receivedHow, 4000));
    if ('serviceDescription' in x) add('service_description', s(x.serviceDescription, 8000));
    if ('serviceDescriptionPage' in x) { const n = parseInt(x.serviceDescriptionPage, 10); add('service_description_page', Number.isFinite(n) && n > 0 && n < 5000 ? n : null); }
    for (const [k, col] of [['fromDate', 'from_date'], ['throughDate', 'through_date'], ['letterDate', 'letter_date']]) if (k in x) { if (x[k] && !isDate(x[k])) throw httpErr(400, k + ' must be a date (YYYY-MM-DD).'); add(col, x[k] || null); }
    if ('orgName' in x || 'orgId' in x) { const org = await ensureOrg(t, x.orgName, x.orgId); add('org_id', org.id); add('org_name', org.name); }
    if (!set.length) return res.json({ ok: true });
    await pool.query(`UPDATE soc_reports SET ${set.join(', ')}, updated_at=NOW() WHERE tenant_id=$1 AND id=$2`, vals);
    await recalcBridge(t, b.r.id);
    await logEvent(t, b.r.id, null, A(req), 'report.update', Object.keys(x), req);
    res.json({ ok: true });
  }));
  S.delete('/reports/:id', wrap(async (req, res) => {
    const t = T(req), { b } = await getBundle(t, req.params.id);
    const so = Object.values(b.byLink).some(L => L.signoff && L.signoff.prepared_at);
    if (so) throw httpErr(409, 'This report has a signed-off conclusion. It cannot be removed.');
    await pool.query(`UPDATE soc_reports SET archived=true, updated_at=NOW() WHERE tenant_id=$1 AND id=$2`, [t, b.r.id]);
    await logEvent(t, b.r.id, null, A(req), 'report.archive', {}, req);
    res.json({ ok: true });
  }));
  S.put('/reports/:id/processing', wrap(async (req, res) => {
    const t = T(req), { b } = await getBundle(t, req.params.id), x = req.body || {};
    const st = oneOf(x.state, ['none', 'processing', 'extracted', 'failed'], null); if (!st) throw httpErr(400, 'Bad state');
    await pool.query(`UPDATE soc_reports SET processing_state=$3, processing_note=$4, page_count=COALESCE($5,page_count), updated_at=NOW() WHERE tenant_id=$1 AND id=$2`, [t, b.r.id, st, s(x.note, 500), x.pageCount ? int(x.pageCount, null, 1, 5000) : null]);
    res.json({ ok: true });
  }));

  // ── Files ──
  S.post('/reports/:id/file', upload.single('file'), wrap(async (req, res) => {
    const t = T(req), { b } = await getBundle(t, req.params.id);
    const doc = await storeFile(t, b.r.id, req.file, 'report', A(req), true);
    await pool.query(`UPDATE soc_reports SET file_doc_id=$3, uploaded_at=NOW(), processing_state='none', processing_note='', updated_at=NOW() WHERE tenant_id=$1 AND id=$2`, [t, b.r.id, doc.id]);
    await pool.query(`UPDATE soc_requests SET status='received', updated_at=NOW() WHERE tenant_id=$1 AND status IN ('sent','acknowledged','draft') AND (report_id=$2)`, [t, b.r.id]);
    await logEvent(t, b.r.id, null, A(req), 'report.file', { name: doc.name, size: Number(doc.size), sha256: doc.sha256 }, req);
    res.json({ doc: docOut(doc) });
  }));
  S.post('/reports/:id/documents', upload.single('file'), wrap(async (req, res) => {
    const t = T(req), { b } = await getBundle(t, req.params.id);
    const kind = oneOf(req.body && req.body.kind, ['bridge_letter', 'evidence', 'receipt'], 'evidence');
    const doc = await storeFile(t, b.r.id, req.file, kind, A(req), false);
    await logEvent(t, b.r.id, null, A(req), 'document.add', { kind, name: doc.name }, req);
    res.json({ doc: docOut(doc) });
  }));
  S.delete('/documents/:docId', wrap(async (req, res) => {
    const t = T(req); if (!isUuid(req.params.docId)) throw httpErr(400, 'Bad id');
    const { rows } = await pool.query(`SELECT * FROM soc_documents WHERE tenant_id=$1 AND id=$2`, [t, req.params.docId]); const d = rows[0]; if (!d) throw httpErr(404, 'Not found');
    if (!['bridge_letter', 'receipt', 'evidence'].includes(d.kind)) throw httpErr(400, 'The report file cannot be removed here.');
    await pool.query(`DELETE FROM soc_documents WHERE tenant_id=$1 AND id=$2`, [t, d.id]);
    try { if (ctx.deleteFileFromStorage && d.storage_key) await ctx.deleteFileFromStorage(d.storage_key); } catch (e) { console.error('[SOC] file delete failed:', e.message); }
    await logEvent(t, d.report_id, null, A(req), 'document.delete', { kind: d.kind, name: d.name }, req); await recalcBridge(t, d.report_id); res.json({ ok: true });
  }));
  S.get('/documents/:docId/file', wrap(async (req, res) => {
    if (!isUuid(req.params.docId)) throw httpErr(400, 'Bad id');
    const { rows } = await pool.query(`SELECT * FROM soc_documents WHERE tenant_id=$1 AND id=$2`, [T(req), req.params.docId]);
    const d = rows[0]; if (!d) throw httpErr(404, 'Not found');
    const obj = await ctx.getFileFromStorage(d.storage_key);
    const pdf = extOf(d.name) === 'pdf';
    res.setHeader('Content-Type', pdf ? 'application/pdf' : 'application/octet-stream');
    res.setHeader('Content-Disposition', (pdf && req.query.inline ? 'inline' : 'attachment') + `; filename*=UTF-8''${encodeURIComponent(d.name)}`);
    res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Cache-Control', 'no-store'); res.setHeader('Content-Security-Policy', 'sandbox');
    if (obj.ContentLength) res.setHeader('Content-Length', String(obj.ContentLength));
    await logEvent(T(req), d.report_id, null, A(req), 'document.download', { id: d.id, name: d.name }, req);
    obj.Body.on('error', () => res.destroy()); obj.Body.pipe(res);
  }));

  // ── Extraction (the browser reads the PDF and sends structured results) ──
  S.post('/reports/:id/extraction', wrap(async (req, res) => {
    const t = T(req), { b } = await getBundle(t, req.params.id), x = req.body || {};
    const r = b.r;
    const clampList = (v, n) => (Array.isArray(v) ? v.slice(0, n) : []);
    const pg = v => { const n = parseInt(v, 10); return Number.isFinite(n) && n > 0 && n < 5000 ? n : null; };
    const exists = (kind, ref, title) => b.items.some(i => i.kind === kind && ((ref && norm(i.ref) === norm(ref)) || (!ref && norm(i.title) === norm(title))));
    let created = { objectives: 0, risks: 0, controls: 0, tests: 0, cuecs: 0, subservice: 0, apps: 0, opinions: 0, basis: 0 };
    // header fields: only fill what is empty
    const m = x.meta || {}; const set = []; const vals = [t, r.id];
    const fill = (col, cur, v) => { if (v && !cur) { vals.push(v); set.push(col + '=$' + vals.length); } };
    fill('soc_standard', r.soc_standard, oneOf(m.socStandard, STANDARDS, '')); fill('report_type', r.report_type, oneOf(m.reportType, TYPES, ''));
    fill('from_date', dstr(r.from_date), dOrNull(m.fromDate)); fill('through_date', dstr(r.through_date), dOrNull(m.throughDate) || dOrNull(m.asOfDate)); fill('letter_date', dstr(r.letter_date), dOrNull(m.letterDate));
    fill('label', r.label, s(m.systemName, 200)); fill('opinion', normOp(r.opinion), normOp(m.opinion));
    { const sd = m.serviceDescription || {}, txt = s(sd.text, 8000).trim(); if (!r.service_description && txt.length >= 40) { vals.push(txt); set.push('service_description=$' + vals.length); const pn = parseInt(sd.page, 10); vals.push(Number.isFinite(pn) && pn > 0 && pn < 5000 ? pn : null); set.push('service_description_page=$' + vals.length); vals.push(s(sd.quote, 400)); set.push('service_description_quote=$' + vals.length); } }
    if (!r.org_name && s(m.serviceOrganization).trim()) { const org = await ensureOrg(t, m.serviceOrganization, null); vals.push(org.id); set.push('org_id=$' + vals.length); vals.push(org.name); set.push('org_name=$' + vals.length); }
    fill('service_auditor', r.service_auditor, s(m.serviceAuditor, 300));
    if (set.length) await pool.query(`UPDATE soc_reports SET ${set.join(', ')}, updated_at=NOW() WHERE tenant_id=$1 AND id=$2`, vals);
    let pos = b.items.length;
    const ins = async (kind, f) => {
      const data = { ...(f.data || {}) }; if (SYS_PREFIX[kind]) data.sysNo = nextSysNo(b.items, kind);
      const { rows } = await pool.query(`INSERT INTO soc_items (tenant_id, report_id, kind, ref, parent_id, title, body, page, quote, position, data, source) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,'ai') RETURNING *`,
        [t, r.id, kind, s(f.ref, 100), f.parentId || null, s(f.title, 500), s(f.body, 6000), pg(f.page), s(f.quote, 1500), pos++, JSON.stringify(data)]);
      b.items.push(rows[0]); return rows[0];
    };
    for (const o of clampList(x.opinions, 10)) {
      const kind = oneOf(o.kind, OPINION_KINDS, null), op = oneOf(o.opinion, OPINIONS, null); if (!kind || !op) continue;
      if (b.items.some(i => i.kind === 'opinion' && i.ref === kind)) continue;
      await ins('opinion', { ref: kind, title: OP_RANK[op], body: o.wording, page: o.page, quote: o.quote, data: { opinion: op } }); created.opinions++;
    }
    for (const o of clampList(x.basis, 60)) {
      const text = s(o.text, 3000).trim(); if (!text) continue;
      await ins('basis', { ref: oneOf(o.opinionKind, OPINION_KINDS, 'operating'), title: s(o.testRef || o.objectiveRef, 200), body: text, page: o.page, quote: o.quote, data: { reasonType: oneOf(o.reasonType, ['control_failure', 'scope_limitation', 'description_misstatement', 'other'], 'other'), testRef: s(o.testRef, 100), objectiveRef: s(o.objectiveRef, 100) } }); created.basis++;
    }
    for (const o of clampList(x.apps, 60)) {
      const name = s(o.name, 300).trim(); if (!name || exists('app', '', name)) continue;
      await ins('app', { title: name, body: s(o.purpose, 1500), page: o.page, quote: o.quote, data: { purpose: s(o.purpose, 1500), hosting: s(o.hosting, 300), matchState: 'none' } }); created.apps++;
    }
    for (const o of clampList(x.subservice, 60)) {
      const name = s(o.name, 300).trim(); if (!name || isGenericSub(name) || exists('subservice', '', name)) continue;
      const nn = norm(name); if (nn.length >= 3 && b.items.some(i => i.kind === 'subservice' && (norm(i.title).includes(nn) || (norm(i.title).length >= 3 && nn.includes(norm(i.title)))))) continue; // same provider named twice
      const no = (await pool.query(`UPDATE soc_reports SET next_ss_no = next_ss_no + 1 WHERE tenant_id=$1 AND id=$2 RETURNING next_ss_no - 1 AS n`, [t, r.id])).rows[0].n;
      await ins('subservice', { title: name, body: s(o.services, 1500), page: o.page, quote: o.quote, data: { no: 'SS-' + no, methodProposed: oneOf(o.method, ['inclusive', 'carve_out'], ''), services: s(o.services, 1500) } }); created.subservice++;
    }
    for (const o of clampList(x.cuecs, 300)) {
      const text = s(o.text, 3000).trim(); if (!text || exists('cuec', o.ref, text)) continue;
      await ins('cuec', { ref: o.ref, title: text.slice(0, 200), body: text, page: o.page, quote: o.quote }); created.cuecs++;
    }
    const objByRef = {}; b.items.filter(i => i.kind === 'objective').forEach(i => { objByRef[norm(i.ref)] = i; });
    for (const o of clampList(x.objectives, 300)) {
      const text = s(o.text || o.title, 3000).trim(); if (!text || exists('objective', o.ref, text)) continue;
      const it = await ins('objective', { ref: o.ref, title: s(o.title || text, 300).slice(0, 300), body: text, page: o.page, quote: o.quote }); objByRef[norm(o.ref)] = it; created.objectives++;
    }
    for (const o of clampList(x.risks, 600)) {
      const text = s(o.text || o.title, 3000).trim(); if (!text || exists('risk', o.ref, text)) continue;
      const po = o.objectiveRef ? objByRef[norm(o.objectiveRef)] : null;
      await ins('risk', { ref: o.ref, parentId: po ? po.id : null, title: text.slice(0, 200), body: text, page: o.page, quote: o.quote }); created.risks++;
    }
    const addTest = async (ctl, tt) => {
      const res = oneOf(tt.result, RESULTS, 'other'), perf = s(tt.testPerformed, 3000);
      const dup = b.tests.some(y => y.control_id === ctl.id && ((norm(perf) && norm(y.test_performed) === norm(perf)) || (!norm(perf) && norm(y.exception_detail || y.report_wording) === norm(tt.exceptionDetail || tt.wording))));
      if (dup || (!norm(perf) && !norm(tt.wording) && !norm(tt.exceptionDetail) && res === 'other')) return;
      const { rows } = await pool.query(`INSERT INTO soc_tests (tenant_id, report_id, control_id, test_performed, sample, result, report_wording, exception_detail, mgmt_response, summary, page, quote, source) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'ai') RETURNING *`,
        [t, r.id, ctl.id, perf, s(tt.sample, 500), res, s(tt.wording, 3000), s(tt.exceptionDetail, 3000), s(tt.mgmtResponse, 3000), s(tt.summary, 500), pg(tt.page), s(tt.quote, 1500)]);
      b.tests.push(rows[0]); created.tests++;
    };
    for (const c of clampList(x.controls, 800)) {
      const text = s(c.text, 4000).trim(); if (!text) continue;
      let ctl = b.items.find(i => i.kind === 'control' && ((c.ref && norm(i.ref) === norm(c.ref)) || (!c.ref && norm(i.title) === norm(text.slice(0, 200)))));
      if (!ctl) {
        const parent = c.objectiveRef ? objByRef[norm(c.objectiveRef)] : null;
        ctl = await ins('control', { ref: c.ref, parentId: parent ? parent.id : null, title: text.slice(0, 200), body: text, page: c.page, quote: c.quote, data: { application: s(c.application, 300) } }); created.controls++;
      }
      for (const tt of clampList(c.tests, 10)) await addTest(ctl, tt);
    }
    // tests (and exceptions) reported apart from the control description: linked back to their control by reference
    for (const tt of clampList(x.tests, 600)) {
      const ref = s(tt.controlRef, 100).trim(); if (!ref) continue;
      let ctl = b.items.find(i => i.kind === 'control' && norm(i.ref) === norm(ref));
      if (!ctl) { const txt = s(tt.controlText, 4000).trim() || ('Control ' + ref); ctl = await ins('control', { ref, title: txt.slice(0, 200), body: txt, page: tt.page, quote: '', data: { application: '', fromTest: true } }); created.controls++; }
      await addTest(ctl, tt);
    }
    // firm register link, application matching, carried-forward mappings
    if (!r.firm_id && (s(m.serviceAuditor) || r.service_auditor)) {
      const nm = s(m.serviceAuditor || r.service_auditor).trim();
      const f = await pool.query(`SELECT id FROM soc_firms WHERE tenant_id=$1 AND (lower(legal_name)=lower($2) OR aliases @> $3::jsonb)`, [t, nm, JSON.stringify([nm])]);
      if (f.rows[0]) await pool.query(`UPDATE soc_reports SET firm_id=$3 WHERE tenant_id=$1 AND id=$2`, [t, r.id, f.rows[0].id]);
    }
    await matchApps(t, r.id);
    await recalcBridge(t, r.id);
    // the system maps CUECs at report level even when there is no linked audit yet; links pick the mappings up when they are made
    let proposed = 0; try { proposed = await proposeMappings(t, { id: null, report_id: r.id }, A(req)); } catch (e) { console.error('[SOC] propose failed:', e.message); }
    const carried = await applyCarry(t, r.id);
    await logEvent(t, r.id, null, A(req), 'report.extraction', { created, carried, proposed }, req);
    res.json({ created, carried });
  }));

  // ── Items and tests ──
  // System-assigned running number per kind within a report (the report's own numbering is kept in `ref`).
  // "a subservice organization", "the subservice organization for cloud hosting" and the like describe a kind of provider, not a named one
  const isGenericSub = n => { const x = String(n || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim(); return x.length < 3 || /^(the |a |an |our |its |certain |other )?(sub ?service|third party|cloud hosting|hosting|colocation|data center|vendors?|service providers?)( (organi[sz]ations?|providers?|vendors?|facilit(y|ies)|services?))*( for [a-z ]+)?$/.test(x) || /^(a|an|the) sub ?service/.test(x); };
  const SYS_PREFIX = { objective: 'OBJ', control: 'CTL', risk: 'RISK', cuec: 'CUEC' };
  const nextSysNo = (items, kind) => items.filter(i => i.kind === kind).reduce((m, i) => Math.max(m, parseInt((i.data || {}).sysNo, 10) || 0), 0) + 1;
  function cleanData(kind, d) {
    d = d && typeof d === 'object' ? d : {};
    if (kind === 'opinion') return { opinion: oneOf(d.opinion, OPINIONS, 'unmodified') };
    if (kind === 'basis') return { reasonType: oneOf(d.reasonType, ['control_failure', 'scope_limitation', 'description_misstatement', 'other'], 'other'), testRef: s(d.testRef, 100), objectiveRef: s(d.objectiveRef, 100) };
    if (kind === 'subservice') return { methodProposed: oneOf(d.methodProposed, ['inclusive', 'carve_out'], ''), methodConfirmed: oneOf(d.methodConfirmed, ['inclusive', 'carve_out'], ''), services: s(d.services, 1500) };
    if (kind === 'app') return { purpose: s(d.purpose, 1500), hosting: s(d.hosting, 300) };
    if (kind === 'control') return { application: s(d.application, 300) };
    return {};
  }
  S.post('/reports/:id/items', wrap(async (req, res) => {
    const t = T(req), { b } = await getBundle(t, req.params.id), x = req.body || {};
    const kind = oneOf(x.kind, KINDS, null); if (!kind) throw httpErr(400, 'Bad kind');
    if (!s(x.title).trim() && !s(x.body).trim() && kind !== 'opinion') throw httpErr(400, 'Enter some text.');
    let parent = null; if (x.parentId) { const p = await getItem(t, x.parentId); if (p.report_id !== b.r.id) throw httpErr(400, 'Bad parent'); parent = p.id; }
    const data = cleanData(kind, x.data); if (SYS_PREFIX[kind]) data.sysNo = nextSysNo(b.items, kind);
    if (kind === 'subservice') { const no = (await pool.query(`UPDATE soc_reports SET next_ss_no = next_ss_no + 1 WHERE tenant_id=$1 AND id=$2 RETURNING next_ss_no - 1 AS n`, [t, b.r.id])).rows[0].n; data.no = 'SS-' + no; if (data.methodProposed && !data.methodConfirmed) data.methodConfirmed = data.methodProposed; }
    if (kind === 'app') data.matchState = 'none';
    const { rows } = await pool.query(`INSERT INTO soc_items (tenant_id, report_id, kind, ref, parent_id, title, body, page, quote, position, data, source, edited) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,'manual',true) RETURNING *`,
      [t, b.r.id, kind, s(x.ref, 100), parent, s(x.title, 500), s(x.body, 6000), int(x.page, null, 1, 5000), s(x.quote, 1500), b.items.length, JSON.stringify(data)]);
    if (kind === 'app') await matchApps(t, b.r.id);
    await logEvent(t, b.r.id, null, A(req), 'item.create', { kind, id: rows[0].id }, req);
    res.json({ item: itemOut(rows[0]) });
  }));
  S.put('/items/:id', wrap(async (req, res) => {
    const t = T(req), it = await getItem(t, req.params.id), x = req.body || {};
    const d = { ...(it.data || {}) };
    if (x.data) {
      const nd = cleanData(it.kind, x.data);
      Object.assign(d, nd);
      if (it.kind === 'app') {
        const dd = x.data; // match decisions for applications
        if ('entityId' in dd) { d.entityId = s(dd.entityId, 100); d.entityName = s(dd.entityName, 300); d.matchState = oneOf(dd.matchState, ['proposed', 'confirmed', 'none', 'unmatched'], d.entityId ? 'confirmed' : 'none'); }
        else if (dd.matchState) d.matchState = oneOf(dd.matchState, ['proposed', 'confirmed', 'none', 'unmatched'], d.matchState);
      }
      if (it.kind === 'subservice' && nd.methodConfirmed === '' && x.data.methodConfirmed === '') d.methodConfirmed = '';
    }
    let parent = it.parent_id; if ('parentId' in x) { if (x.parentId) { const p = await getItem(t, x.parentId); if (p.report_id !== it.report_id) throw httpErr(400, 'Bad parent'); parent = p.id; } else parent = null; }
    await pool.query(`UPDATE soc_items SET ref=$3, title=$4, body=$5, page=$6, quote=$7, parent_id=$8, data=$9::jsonb, edited=true, updated_at=NOW() WHERE tenant_id=$1 AND id=$2`,
      [t, it.id, 'ref' in x ? s(x.ref, 100) : it.ref, 'title' in x ? s(x.title, 500) : it.title, 'body' in x ? s(x.body, 6000) : it.body, 'page' in x ? int(x.page, null, 1, 5000) : it.page, 'quote' in x ? s(x.quote, 1500) : it.quote, parent, JSON.stringify(d)]);
    await logEvent(t, it.report_id, null, A(req), 'item.update', { id: it.id, kind: it.kind }, req);
    res.json({ ok: true });
  }));
  S.delete('/items/:id', wrap(async (req, res) => {
    const t = T(req), it = await getItem(t, req.params.id);
    const so = await pool.query(`SELECT 1 FROM soc_signoffs s JOIN soc_links l ON l.id=s.link_id WHERE s.tenant_id=$1 AND l.report_id=$2 AND s.prepared_at IS NOT NULL LIMIT 1`, [t, it.report_id]);
    if (so.rows.length) throw httpErr(409, 'This report has a signed-off conclusion. Reopen the sign-off before removing items.');
    await pool.query(`DELETE FROM soc_decisions WHERE tenant_id=$1 AND item_id=$2`, [t, it.id]);
    await pool.query(`DELETE FROM soc_mappings WHERE tenant_id=$1 AND item_id=$2`, [t, it.id]);
    await pool.query(`DELETE FROM soc_sub_det WHERE tenant_id=$1 AND item_id=$2`, [t, it.id]);
    await pool.query(`DELETE FROM soc_conclusions WHERE tenant_id=$1 AND item_id=$2`, [t, it.id]);
    if (it.kind === 'control') {
      await pool.query(`DELETE FROM soc_exception_docs WHERE tenant_id=$1 AND test_id IN (SELECT id FROM soc_tests WHERE control_id=$2)`, [t, it.id]);
      await pool.query(`DELETE FROM soc_tests WHERE tenant_id=$1 AND control_id=$2`, [t, it.id]);
    }
    await pool.query(`UPDATE soc_items SET parent_id=NULL WHERE tenant_id=$1 AND parent_id=$2`, [t, it.id]);
    await pool.query(`DELETE FROM soc_items WHERE tenant_id=$1 AND id=$2`, [t, it.id]);
    await logEvent(t, it.report_id, null, A(req), 'item.delete', { id: it.id, kind: it.kind, ref: it.ref }, req);
    res.json({ ok: true });
  }));
  // ── Reading hints: curated ones live in soc-hints.md (in the repo); ones saved from feedback live in the database ──
  const HINT_SECTIONS = ['general', 'cuec', 'objective', 'risk', 'control', 'test', 'opinion', 'subservice'];
  function fileHints() {
    let txt = ''; try { txt = require('fs').readFileSync(require('path').join(__dirname, 'soc-hints.md'), 'utf8'); } catch (e) { return []; }
    const out = []; let sec = null;
    for (const line of txt.split(/\r?\n/)) {
      const h2 = line.match(/^##\s+(\w+)/); if (h2) { sec = HINT_SECTIONS.includes(h2[1].toLowerCase()) ? h2[1].toLowerCase() : null; continue; }
      const b = line.match(/^\s*[-*]\s+(?:\[([^\]]+)\]\s*)?(.+)$/); if (b && sec) out.push({ section: sec, org: (b[1] || '').trim(), text: b[2].trim().slice(0, 1500), origin: 'file' });
    }
    return out;
  }
  async function allHints(t) {
    const { rows } = await pool.query(`SELECT h.*, o.name AS org_name FROM soc_hints h LEFT JOIN soc_orgs o ON o.id=h.org_id WHERE h.tenant_id=$1 AND h.active ORDER BY h.created_at`, [t]);
    return fileHints().concat(rows.map(r => ({ id: r.id, section: r.section, org: r.org_name || '', text: r.text, origin: 'saved', by: r.created_by, at: r.created_at })));
  }
  S.get('/hints', wrap(async (req, res) => {
    const t = T(req), all = await allHints(t), org = s(req.query.org, 200).toLowerCase(), sec = s(req.query.section, 40);
    // for a read: the hints for that section that are for everyone or for this service organization
    const use = all.filter(h => (!sec || h.section === sec || h.section === 'general') && (!h.org || (org && org.includes(h.org.toLowerCase())) || (org && h.org.toLowerCase().includes(org))));
    res.json({ hints: req.query.all ? all : use });
  }));
  S.post('/hints', wrap(async (req, res) => {
    const t = T(req), x = req.body || {}, section = oneOf(x.section, HINT_SECTIONS, null), text = s(x.text, 1500).trim(); if (!section || text.length < 5) throw httpErr(400, 'Choose a section and write the hint.');
    let orgId = null; if (x.orgId) { const o = await pool.query(`SELECT id FROM soc_orgs WHERE tenant_id=$1 AND id=$2`, [t, x.orgId]); if (!o.rows[0]) throw httpErr(400, 'Bad service organization'); orgId = o.rows[0].id; }
    const { rows } = await pool.query(`INSERT INTO soc_hints (tenant_id, section, org_id, text, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING id`, [t, section, orgId, text, A(req)]);
    await logEvent(t, null, null, A(req), 'hint.add', { section, org: !!orgId }, req); res.json({ id: rows[0].id });
  }));
  S.delete('/hints/:id', wrap(async (req, res) => {
    const t = T(req); if (!isUuid(req.params.id)) throw httpErr(400, 'Bad id');
    await pool.query(`UPDATE soc_hints SET active=false WHERE tenant_id=$1 AND id=$2`, [t, req.params.id]); res.json({ ok: true });
  }));
  // a Markdown file to commit as soc-hints.md: the curated hints plus the saved ones
  S.get('/hints/export', wrap(async (req, res) => {
    const all = await allHints(T(req)); let md = '# SOC report reading hints\n\nOne bullet per hint under a section heading. Start a bullet with [Service organization] to limit it to that organization. These are added to the instructions the AI receives when a report is read.\n';
    for (const sec of HINT_SECTIONS) { md += '\n## ' + sec + '\n\n'; const hs = all.filter(h => h.section === sec); for (const h of hs) md += '- ' + (h.org ? '[' + h.org + '] ' : '') + h.text.replace(/\s+/g, ' ') + '\n'; }
    res.json({ fileName: 'soc-hints.md', content: md });
  }));
  S.post('/reports/:id/feedback', wrap(async (req, res) => {
    const t = T(req), { b } = await getBundle(t, req.params.id), x = req.body || {}, section = oneOf(x.section, HINT_SECTIONS, null), rating = oneOf(x.rating, ['up', 'down'], null); if (!section || !rating) throw httpErr(400, 'Bad feedback');
    await pool.query(`INSERT INTO soc_feedback (tenant_id, report_id, section, rating, pages, found, note, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [t, b.r.id, section, rating, s(x.pages, 100), int(x.found, null, 0, 100000), s(x.note, 1500), A(req)]);
    res.json({ ok: true });
  }));
  // Removes items of one kind that the AI read and nobody edited, so a better re-read can replace them. Edited and hand-added items stay.
  S.post('/reports/:id/items/clear-ai', wrap(async (req, res) => {
    const t = T(req), { b } = await getBundle(t, req.params.id), kind = oneOf((req.body || {}).kind, ['objective', 'risk', 'cuec'], null); if (!kind) throw httpErr(400, 'Only objectives, risks and CUECs can be cleared this way.');
    const so = await pool.query(`SELECT 1 FROM soc_signoffs s JOIN soc_links l ON l.id=s.link_id WHERE s.tenant_id=$1 AND l.report_id=$2 AND s.prepared_at IS NOT NULL LIMIT 1`, [t, b.r.id]);
    if (so.rows.length) throw httpErr(409, 'This report has a signed-off conclusion. Reopen the sign-off first.');
    const ids = b.items.filter(i => i.kind === kind && i.source === 'ai' && !i.edited).map(i => i.id);
    if (ids.length) {
      for (const tb of ['soc_decisions', 'soc_mappings', 'soc_sub_det', 'soc_conclusions']) await pool.query(`DELETE FROM ${tb} WHERE tenant_id=$1 AND item_id = ANY($2::uuid[])`, [t, ids]);
      await pool.query(`UPDATE soc_items SET parent_id=NULL WHERE tenant_id=$1 AND parent_id = ANY($2::uuid[])`, [t, ids]);
      await pool.query(`DELETE FROM soc_items WHERE tenant_id=$1 AND id = ANY($2::uuid[])`, [t, ids]);
    }
    await logEvent(t, b.r.id, null, A(req), 'items.clear_ai', { kind, removed: ids.length }, req);
    res.json({ removed: ids.length });
  }));
  function testFields(x) {
    return [oneOf(x.result, RESULTS, 'other'), s(x.testPerformed, 3000), s(x.sample, 500), s(x.wording, 3000), s(x.exceptionDetail, 3000), s(x.mgmtResponse, 3000), s(x.summary, 500), int(x.page, null, 1, 5000), s(x.quote, 1500)];
  }
  S.post('/reports/:id/tests', wrap(async (req, res) => {
    const t = T(req), { b } = await getBundle(t, req.params.id), x = req.body || {};
    const ctl = await getItem(t, x.controlId); if (ctl.report_id !== b.r.id || ctl.kind !== 'control') throw httpErr(400, 'Bad control');
    const f = testFields(x);
    const { rows } = await pool.query(`INSERT INTO soc_tests (tenant_id, report_id, control_id, result, test_performed, sample, report_wording, exception_detail, mgmt_response, summary, page, quote, source) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'manual') RETURNING *`, [t, b.r.id, ctl.id, ...f]);
    res.json({ test: testOut(rows[0]) });
  }));
  S.put('/tests/:id', wrap(async (req, res) => {
    const t = T(req); if (!isUuid(req.params.id)) throw httpErr(400, 'Bad id');
    const f = testFields(req.body || {});
    const { rowCount } = await pool.query(`UPDATE soc_tests SET result=$3, test_performed=$4, sample=$5, report_wording=$6, exception_detail=$7, mgmt_response=$8, summary=$9, page=$10, quote=$11, updated_at=NOW() WHERE tenant_id=$1 AND id=$2`, [t, req.params.id, ...f]);
    if (!rowCount) throw httpErr(404, 'Not found'); res.json({ ok: true });
  }));
  S.delete('/tests/:id', wrap(async (req, res) => {
    const t = T(req); if (!isUuid(req.params.id)) throw httpErr(400, 'Bad id');
    await pool.query(`DELETE FROM soc_exception_docs WHERE tenant_id=$1 AND test_id=$2`, [t, req.params.id]);
    await pool.query(`DELETE FROM soc_tests WHERE tenant_id=$1 AND id=$2`, [t, req.params.id]); res.json({ ok: true });
  }));

  // ── Audit links ──
  S.post('/reports/:id/links', wrap(async (req, res) => {
    const t = T(req), { b } = await getBundle(t, req.params.id), x = req.body || {};
    const audit = s(x.auditName, 300).trim(); if (!audit) throw httpErr(400, 'Choose an audit.');
    const au = await pool.query(`SELECT name, year FROM audits WHERE tenant_id=$1 AND name=$2`, [t, audit]); if (!au.rows[0]) throw httpErr(400, 'That audit does not exist.');
    const purpose = oneOf(x.purpose, PURPOSES, null); if (!purpose) throw httpErr(400, 'Choose the audit purpose.');
    const yr = au.rows[0].year;
    const ref = x.referenceDate ? (isDate(x.referenceDate) ? x.referenceDate : null) : (dstr(b.r.year_end) || (yr ? yr + '-12-31' : null));
    const ps = x.periodStart ? (isDate(x.periodStart) ? x.periodStart : null) : (yr ? yr + '-01-01' : null);
    const dup = await pool.query(`SELECT 1 FROM soc_links WHERE report_id=$1 AND audit_name=$2 AND purpose=$3`, [b.r.id, audit, purpose]);
    if (dup.rows.length) throw httpErr(409, 'This report is already linked to that audit for that purpose.');
    const { rows } = await pool.query(`INSERT INTO soc_links (tenant_id, report_id, audit_name, purpose, period_start, reference_date, bridge_days, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [t, b.r.id, audit, purpose, ps, ref, int(x.bridgeDays, 90, 1, 730), A(req)]);
    const carried = await applyCarry(t, b.r.id); await copyReportMappings(t, rows[0]);
    await logEvent(t, b.r.id, rows[0].id, A(req), 'link.create', { audit, purpose, carried }, req);
    res.json({ link: linkOut(rows[0]), carried });
  }));
  S.put('/links/:id', wrap(async (req, res) => {
    const t = T(req), l = await getLink(t, req.params.id), x = req.body || {};
    const ref = 'referenceDate' in x ? (x.referenceDate ? (isDate(x.referenceDate) ? x.referenceDate : (() => { throw httpErr(400, 'Reference date must be a date.'); })()) : null) : dstr(l.reference_date);
    const ps = 'periodStart' in x ? (x.periodStart ? (isDate(x.periodStart) ? x.periodStart : (() => { throw httpErr(400, 'Period start must be a date.'); })()) : null) : dstr(l.period_start);
    await pool.query(`UPDATE soc_links SET reference_date=$3, period_start=$4, bridge_days=$5, reviewer_required=$6 WHERE tenant_id=$1 AND id=$2`, [t, l.id, ref, ps, 'bridgeDays' in x ? int(x.bridgeDays, 90, 1, 730) : l.bridge_days, 'reviewerRequired' in x ? bool(x.reviewerRequired) : l.reviewer_required]);
    await logEvent(t, l.report_id, l.id, A(req), 'link.update', x, req); res.json({ ok: true });
  }));
  S.delete('/links/:id', wrap(async (req, res) => {
    const t = T(req), l = await getLink(t, req.params.id);
    const so = await pool.query(`SELECT prepared_at FROM soc_signoffs WHERE link_id=$1`, [l.id]);
    if (so.rows[0] && so.rows[0].prepared_at) throw httpErr(409, 'This link has a signed-off conclusion. Reopen it first.');
    for (const tb of ['soc_decisions', 'soc_mappings', 'soc_sub_det', 'soc_conclusions', 'soc_exception_docs', 'soc_signoff_items', 'soc_signoffs']) await pool.query(`DELETE FROM ${tb} WHERE tenant_id=$1 AND link_id=$2`, [t, l.id]);
    await pool.query(`UPDATE soc_bridge SET link_id=NULL WHERE tenant_id=$1 AND link_id=$2`, [t, l.id]);
    await pool.query(`DELETE FROM soc_links WHERE tenant_id=$1 AND id=$2`, [t, l.id]);
    await logEvent(t, l.report_id, l.id, A(req), 'link.delete', { audit: l.audit_name, purpose: l.purpose }, req); res.json({ ok: true });
  }));

  // ── Applicability, mappings, determinations, conclusions ──
  async function reopenIfSigned(t, link, actor, why) {
    if (!link || !link.id) return;
    const { rows } = await pool.query(`SELECT * FROM soc_signoffs WHERE tenant_id=$1 AND link_id=$2`, [t, link.id]);
    if (!rows[0] || !rows[0].prepared_at) return;
    const hist = (rows[0].history || []).concat([{ at: new Date().toISOString(), by: actor, action: 'out_of_date', why }]);
    await pool.query(`UPDATE soc_signoffs SET history=$3::jsonb WHERE tenant_id=$1 AND link_id=$2`, [t, link.id, JSON.stringify(hist)]);
  }
  S.put('/links/:id/decisions', wrap(async (req, res) => {
    const t = T(req), l = await getLink(t, req.params.id), x = req.body || {};
    const status = oneOf(x.status, SCOPE, null); if (!status) throw httpErr(400, 'Bad status');
    const ids = (Array.isArray(x.items) ? x.items : []).filter(isUuid).slice(0, 500); if (!ids.length) throw httpErr(400, 'No items.');
    const reason = s(x.reason, 1000).trim();
    if (status === 'not_applicable' && reason.length < 3) throw httpErr(400, 'Give a reason for marking items Not applicable.');
    const own = await pool.query(`SELECT id FROM soc_items WHERE tenant_id=$1 AND report_id=$2 AND kind IN ('objective','control','cuec') AND id = ANY($3::uuid[])`, [t, l.report_id, ids]);
    for (const r of own.rows) await pool.query(`INSERT INTO soc_decisions (link_id, item_id, tenant_id, status, reason, decided_by, decided_at) VALUES ($1,$2,$3,$4,$5,$6,NOW())
      ON CONFLICT (link_id, item_id) DO UPDATE SET status=$4, reason=$5, decided_by=$6, decided_at=NOW()`, [l.id, r.id, t, status, status === 'not_applicable' ? reason : '', A(req)]);
    // children of a not-applicable objective follow only when asked
    if (bool(x.includeControls) && status === 'not_applicable') {
      const kids = await pool.query(`SELECT id FROM soc_items WHERE tenant_id=$1 AND kind='control' AND parent_id = ANY($2::uuid[])`, [t, own.rows.map(r => r.id)]);
      for (const k of kids.rows) await pool.query(`INSERT INTO soc_decisions (link_id, item_id, tenant_id, status, reason, decided_by, decided_at) VALUES ($1,$2,$3,'not_applicable',$4,$5,NOW()) ON CONFLICT (link_id, item_id) DO UPDATE SET status='not_applicable', reason=$4, decided_by=$5, decided_at=NOW()`, [l.id, k.id, t, reason, A(req)]);
    }
    await reopenIfSigned(t, l, A(req), 'applicability changed');
    await logEvent(t, l.report_id, l.id, A(req), 'decision.set', { status, count: own.rows.length, reason }, req);
    res.json({ updated: own.rows.length });
  }));
  S.put('/links/:id/decisions/:itemId/client', wrap(async (req, res) => {
    const t = T(req), l = await getLink(t, req.params.id), v = oneOf((req.body || {}).clientResult, CLIENT_RESULTS, null); if (v === null) throw httpErr(400, 'Bad value');
    const it = await getItem(t, req.params.itemId); if (it.report_id !== l.report_id || it.kind !== 'cuec') throw httpErr(400, 'Only CUECs carry a client result.');
    await pool.query(`INSERT INTO soc_decisions (link_id, item_id, tenant_id, status, client_result, decided_by, decided_at) VALUES ($1,$2,$3,'undecided',$4,$5,NOW())
      ON CONFLICT (link_id, item_id) DO UPDATE SET client_result=$4`, [l.id, it.id, t, v, A(req)]);
    await reopenIfSigned(t, l, A(req), 'CUEC client result changed'); res.json({ ok: true });
  }));
  async function validateMapping(t, link, x) {
    const it = await getItem(t, x.itemId); if (it.report_id !== link.report_id || it.kind !== 'cuec') throw httpErr(400, 'Only CUECs are mapped to the RCM. Controls and control objectives are recorded and tested, not mapped.');
    const tt = oneOf(x.targetType, ['control', 'outside_rcm'], null); if (!tt) throw httpErr(400, 'A CUEC maps to an RCM control.');
    let tid = '';
    if (tt !== 'outside_rcm') {
      tid = s(x.targetId, 100); if (!tid) throw httpErr(400, 'Choose the target.');
      const tb = 'controls';
      if (!x.free) { const ex = await pool.query(`SELECT 1 FROM ${tb} WHERE tenant_id=$1 AND id=$2`, [t, tid]); if (!ex.rows.length) throw httpErr(400, 'That target does not exist.'); } // free: the control number was typed in (company control not in the RCM, or no audit linked)
    }
    const eids = (Array.isArray(x.entityIds) ? x.entityIds : []).map(v => s(v, 100)).filter(Boolean).slice(0, 50);
    if (eids.length) { const ex = await pool.query(`SELECT id FROM assessment_entities WHERE tenant_id=$1 AND id = ANY($2::text[])`, [t, eids]); if (ex.rows.length !== new Set(eids).size) throw httpErr(400, 'An assessment entity does not exist.'); }
    return { it, tt, tid, eids };
  }
  // Creates or confirms a mapping for a link, or at report level (l.id null) when the report is not linked to an audit yet.
  async function saveMapping(t, l, x, req, res) {
    const v = await validateMapping(t, l, x);
    const scope = l.id ? 'link_id=$1' : 'link_id IS NULL AND report_id=$1', sid = l.id || l.report_id;
    const dup = await pool.query(`SELECT id FROM soc_mappings WHERE ${scope} AND item_id=$2 AND target_type=$3 AND target_id=$4`, [sid, v.it.id, v.tt, v.tid]);
    if (dup.rows.length) {
      const cur = (await pool.query(`SELECT * FROM soc_mappings WHERE id=$1`, [dup.rows[0].id])).rows[0];
      if (cur.state === 'confirmed') throw httpErr(409, 'That mapping already exists.');
      await pool.query(`UPDATE soc_mappings SET state='confirmed', entity_ids=$3::jsonb, coverage=$4, note=$5, decided_by=$6, decided_at=NOW() WHERE tenant_id=$1 AND id=$2`,
        [t, cur.id, JSON.stringify(v.eids), oneOf(x.coverage, COVERAGE, 'full'), s(x.note, 1000), A(req)]);
      await reopenIfSigned(t, l, A(req), 'mapping confirmed');
      return res.json({ mapping: mapOut((await pool.query(`SELECT * FROM soc_mappings WHERE id=$1`, [cur.id])).rows[0]) });
    }
    const { rows } = await pool.query(`INSERT INTO soc_mappings (tenant_id, link_id, report_id, item_id, target_type, target_id, entity_ids, coverage, note, state, decided_by, decided_at) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,'confirmed',$10,NOW()) RETURNING *`,
      [t, l.id || null, l.report_id, v.it.id, v.tt, v.tid, JSON.stringify(v.eids), oneOf(x.coverage, COVERAGE, 'full'), s(x.note, 1000), A(req)]);
    await reopenIfSigned(t, l, A(req), 'mapping added'); await logEvent(t, l.report_id, l.id || null, A(req), 'mapping.create', { item: v.it.id, target: v.tid || v.tt }, req);
    res.json({ mapping: mapOut(rows[0]) });
  }
  S.post('/links/:id/mappings', wrap(async (req, res) => { const t = T(req), l = await getLink(t, req.params.id); await saveMapping(t, l, req.body || {}, req, res); }));
  S.post('/reports/:id/mappings', wrap(async (req, res) => { const t = T(req), { b } = await getBundle(t, req.params.id); await saveMapping(t, { id: null, report_id: b.r.id }, req.body || {}, req, res); }));
  S.post('/reports/:id/propose', wrap(async (req, res) => {
    const t = T(req), { b } = await getBundle(t, req.params.id); await matchApps(t, b.r.id);
    const n = await proposeMappings(t, { id: null, report_id: b.r.id }, A(req)); await logEvent(t, b.r.id, null, A(req), 'mapping.propose', { created: n, level: 'report' }, req); res.json({ created: n });
  }));
  S.post('/reports/:id/mappings/confirm', wrap(async (req, res) => {
    const t = T(req), { b } = await getBundle(t, req.params.id);
    const ids = (Array.isArray((req.body || {}).ids) ? req.body.ids : []).filter(isUuid).slice(0, 1000);
    const { rowCount } = await pool.query(`UPDATE soc_mappings SET state='confirmed', decided_by=$3, decided_at=NOW() WHERE tenant_id=$1 AND report_id=$2 AND link_id IS NULL AND state IN ('proposed','carried_forward') AND id = ANY($4::uuid[]) AND item_id IN (SELECT id FROM soc_items WHERE report_id=$2 AND kind='cuec')`, [t, b.r.id, A(req), ids]);
    res.json({ confirmed: rowCount });
  }));
  S.put('/mappings/:id', wrap(async (req, res) => {
    const t = T(req); if (!isUuid(req.params.id)) throw httpErr(400, 'Bad id');
    const { rows } = await pool.query(`SELECT * FROM soc_mappings WHERE tenant_id=$1 AND id=$2`, [t, req.params.id]); const m = rows[0]; if (!m) throw httpErr(404, 'Not found');
    const l = m.link_id ? await getLink(t, m.link_id) : { id: null, report_id: m.report_id }, x = req.body || {};
    let eids = m.entity_ids || [];
    if ('entityIds' in x) { const v = await validateMapping(t, l, { itemId: m.item_id, targetType: m.target_type, targetId: m.target_id, entityIds: x.entityIds, free: true }); eids = v.eids; }
    const state = 'state' in x ? oneOf(x.state, ['proposed', 'confirmed'], m.state) : m.state;
    await pool.query(`UPDATE soc_mappings SET entity_ids=$3::jsonb, coverage=$4, note=$5, state=$6, decided_by=$7, decided_at=NOW() WHERE tenant_id=$1 AND id=$2`,
      [t, m.id, JSON.stringify(eids), 'coverage' in x ? oneOf(x.coverage, COVERAGE, 'full') : m.coverage, 'note' in x ? s(x.note, 1000) : m.note, state, A(req)]);
    await reopenIfSigned(t, l, A(req), 'mapping changed'); res.json({ ok: true });
  }));
  S.delete('/mappings/:id', wrap(async (req, res) => {
    const t = T(req); if (!isUuid(req.params.id)) throw httpErr(400, 'Bad id');
    const { rows } = await pool.query(`DELETE FROM soc_mappings WHERE tenant_id=$1 AND id=$2 RETURNING link_id`, [t, req.params.id]);
    if (rows[0] && rows[0].link_id) { const l = await getLink(t, rows[0].link_id); await reopenIfSigned(t, l, A(req), 'mapping removed'); } res.json({ ok: true });
  }));
  S.post('/links/:id/mappings/confirm', wrap(async (req, res) => {
    const t = T(req), l = await getLink(t, req.params.id);
    const ids = (Array.isArray((req.body || {}).ids) ? req.body.ids : []).filter(isUuid).slice(0, 1000);
    const { rowCount } = await pool.query(`UPDATE soc_mappings SET state='confirmed', decided_by=$4, decided_at=NOW() WHERE tenant_id=$1 AND link_id=$2 AND state IN ('proposed','carried_forward') AND id = ANY($3::uuid[])
      AND item_id NOT IN (SELECT item_id FROM soc_decisions WHERE link_id=$2 AND status='not_applicable')`, [t, l.id, ids, A(req)]);
    await reopenIfSigned(t, l, A(req), 'mappings confirmed'); await logEvent(t, l.report_id, l.id, A(req), 'mapping.confirm', { count: rowCount }, req);
    res.json({ confirmed: rowCount });
  }));
  S.post('/links/:id/propose', wrap(async (req, res) => {
    const t = T(req), l = await getLink(t, req.params.id);
    await matchApps(t, l.report_id);
    const n = await proposeMappings(t, l, A(req));
    await logEvent(t, l.report_id, l.id, A(req), 'mapping.propose', { created: n }, req);
    res.json({ created: n });
  }));
  S.post('/reports/:id/match-apps', wrap(async (req, res) => { const t = T(req), { b } = await getBundle(t, req.params.id); res.json({ matched: await matchApps(t, b.r.id) }); }));

  // Add an assessment entity (application) from the report
  S.post('/entities', wrap(async (req, res) => {
    const t = T(req), x = req.body || {};
    const name = s(x.name, 200).trim(); if (!name) throw httpErr(400, 'Enter a name.');
    const dup = await pool.query(`SELECT id FROM assessment_entities WHERE tenant_id=$1 AND lower(name)=lower($2)`, [t, name]);
    if (dup.rows[0]) throw httpErr(409, 'An assessment entity with that name already exists (' + dup.rows[0].id + ').');
    let id = ''; for (let i = 0; i < 20; i++) { const cand = 'APP-' + String(Math.floor(1000 + Math.random() * 9000)); const ex = await pool.query(`SELECT 1 FROM assessment_entities WHERE tenant_id=$1 AND id=$2`, [t, cand]); if (!ex.rows.length) { id = cand; break; } }
    if (!id) throw httpErr(500, 'Could not allocate an id.');
    await pool.query(`INSERT INTO assessment_entities (tenant_id, id, name, type, category, description, app_purpose, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,NOW())`,
      [t, id, name, s(x.type, 100) || 'Application', s(x.category, 100) || 'application', s(x.description, 2000), s(x.purpose, 2000)]);
    await logEvent(t, x.reportId && isUuid(x.reportId) ? x.reportId : null, null, A(req), 'entity.add', { id, name, source: s(x.source, 200) }, req);
    res.json({ entity: { id, name } });
  }));
  S.put('/links/:id/subservice/:itemId', wrap(async (req, res) => {
    const t = T(req), l = await getLink(t, req.params.id), it = await getItem(t, req.params.itemId), x = req.body || {};
    if (it.report_id !== l.report_id || it.kind !== 'subservice') throw httpErr(400, 'Bad provider');
    const det = oneOf(x.determination, DETERMINATIONS, null); if (!det) throw httpErr(400, 'Bad determination');
    if (det === 'not_required' && s(x.reason).trim().length < 3) throw httpErr(400, 'Give a reason when no report is required.');
    let matched = null;
    if (x.matchedReportId) { if (!isUuid(x.matchedReportId)) throw httpErr(400, 'Bad report'); const mr = await pool.query(`SELECT id FROM soc_reports WHERE tenant_id=$1 AND id=$2 AND archived=false`, [t, x.matchedReportId]); if (!mr.rows[0]) throw httpErr(400, 'That report does not exist.'); if (mr.rows[0].id === l.report_id) throw httpErr(400, 'A report cannot be its own subservice report.'); matched = mr.rows[0].id; }
    if (det !== 'required') matched = null;
    await pool.query(`INSERT INTO soc_sub_det (link_id, item_id, tenant_id, determination, reason, matched_report_id, decided_by, decided_at) VALUES ($1,$2,$3,$4,$5,$6,$7,NOW())
      ON CONFLICT (link_id, item_id) DO UPDATE SET determination=$4, reason=$5, matched_report_id=$6, decided_by=$7, decided_at=NOW()`, [l.id, it.id, t, det, s(x.reason, 1000), matched, A(req)]);
    await reopenIfSigned(t, l, A(req), 'subservice determination changed'); await logEvent(t, l.report_id, l.id, A(req), 'subservice.determine', { item: it.id, det, matched }, req);
    res.json({ ok: true });
  }));
  // Report-level determination: is a SOC report from this carve-out subservice organization required? No audit link needed. Existing audit-link determinations for the item are kept in step.
  S.put('/reports/:id/subservice/:itemId', wrap(async (req, res) => {
    const t = T(req), { b } = await getBundle(t, req.params.id), it = await getItem(t, req.params.itemId), x = req.body || {};
    if (it.report_id !== b.r.id || it.kind !== 'subservice') throw httpErr(400, 'Bad provider');
    const det = oneOf(x.determination, DETERMINATIONS, null); if (!det) throw httpErr(400, 'Bad determination');
    if (det === 'not_required' && s(x.reason).trim().length < 3) throw httpErr(400, 'Give a reason when no report is required.');
    let matched = null;
    if (det === 'required' && x.matchedReportId) { if (!isUuid(x.matchedReportId)) throw httpErr(400, 'Bad report'); const mr = await pool.query(`SELECT id FROM soc_reports WHERE tenant_id=$1 AND id=$2 AND archived=false`, [t, x.matchedReportId]); if (!mr.rows[0]) throw httpErr(400, 'That report does not exist.'); if (mr.rows[0].id === b.r.id) throw httpErr(400, 'A report cannot be its own subservice report.'); matched = mr.rows[0].id; }
    if (det === 'required' && !x.matchedReportId && !('matchedReportId' in x)) { const cur = (b.rsd || []).find(r2 => r2.item_id === it.id); if (cur) matched = cur.matched_report_id; }
    await pool.query(`INSERT INTO soc_report_sub_det (tenant_id, report_id, item_id, determination, reason, matched_report_id, decided_by, decided_at) VALUES ($1,$2,$3,$4,$5,$6,$7,NOW())
      ON CONFLICT (item_id) DO UPDATE SET determination=$4, reason=$5, matched_report_id=$6, decided_by=$7, decided_at=NOW()`, [t, b.r.id, it.id, det, s(x.reason, 1000), matched, A(req)]);
    await pool.query(`UPDATE soc_sub_det SET determination=$3, reason=$4, matched_report_id=$5, decided_by=$6, decided_at=NOW() WHERE tenant_id=$1 AND item_id=$2`, [t, it.id, det, s(x.reason, 1000), matched, A(req)]);
    await logEvent(t, b.r.id, null, A(req), 'subservice.determine', { item: it.id, det, matched }, req);
    res.json({ ok: true });
  }));
  S.put('/links/:id/conclusions/:itemId', wrap(async (req, res) => {
    const t = T(req), l = await getLink(t, req.params.id), it = await getItem(t, req.params.itemId), x = req.body || {};
    if (it.report_id !== l.report_id || !['control', 'objective'].includes(it.kind)) throw httpErr(400, 'Bad item');
    const c = oneOf(x.conclusion, CONCLUSIONS.concat(['']), null); if (c === null) throw httpErr(400, 'Bad conclusion');
    if (!c) await pool.query(`DELETE FROM soc_conclusions WHERE link_id=$1 AND item_id=$2`, [l.id, it.id]);
    else await pool.query(`INSERT INTO soc_conclusions (link_id, item_id, tenant_id, conclusion, note, decided_by, decided_at) VALUES ($1,$2,$3,$4,$5,$6,NOW()) ON CONFLICT (link_id, item_id) DO UPDATE SET conclusion=$4, note=$5, decided_by=$6, decided_at=NOW()`, [l.id, it.id, t, c, s(x.note, 1000), A(req)]);
    await reopenIfSigned(t, l, A(req), 'reliance conclusion changed'); res.json({ ok: true });
  }));
  S.put('/links/:id/exceptions/:testId', wrap(async (req, res) => {
    const t = T(req), l = await getLink(t, req.params.id), x = req.body || {};
    if (!isUuid(req.params.testId)) throw httpErr(400, 'Bad id');
    const tt = await pool.query(`SELECT * FROM soc_tests WHERE tenant_id=$1 AND id=$2 AND report_id=$3`, [t, req.params.testId, l.report_id]); if (!tt.rows[0]) throw httpErr(404, 'Test not found');
    await pool.query(`INSERT INTO soc_exception_docs (link_id, test_id, tenant_id, root_cause, severity, impact, compensating, procedures, decided_by, decided_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NOW())
      ON CONFLICT (link_id, test_id) DO UPDATE SET root_cause=$4, severity=$5, impact=$6, compensating=$7, procedures=$8, decided_by=$9, decided_at=NOW()`,
      [l.id, tt.rows[0].id, t, s(x.rootCause, 3000), oneOf(x.severity, ['', 'low', 'moderate', 'high'], ''), s(x.impact, 3000), s(x.compensating, 3000), s(x.procedures, 3000), A(req)]);
    await reopenIfSigned(t, l, A(req), 'exception documentation changed'); res.json({ ok: true });
  }));

  // ── Bridge letters ──
  S.post('/reports/:id/bridge', wrap(async (req, res) => {
    const t = T(req), { b } = await getBundle(t, req.params.id), x = req.body || {};
    if (!isDate(x.letterDate) && !isDate(x.coversThrough)) throw httpErr(400, 'Enter the letter date or the date it covers through.');
    let linkId = null; if (x.linkId) { const l = await getLink(t, x.linkId); if (l.report_id !== b.r.id) throw httpErr(400, 'Bad link'); linkId = l.id; }
    let docId = null; if (x.docId) { const d = await pool.query(`SELECT id FROM soc_documents WHERE tenant_id=$1 AND id=$2 AND report_id=$3`, [t, x.docId, b.r.id]); if (!d.rows[0]) throw httpErr(400, 'Bad document'); docId = d.rows[0].id; }
    const { rows } = await pool.query(`INSERT INTO soc_bridge (tenant_id, report_id, link_id, letter_date, covers_through, referred_report, signer, no_changes, no_exceptions, doc_id, note, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
      [t, b.r.id, linkId, dOrNull(x.letterDate), dOrNull(x.coversThrough), s(x.referredReport, 300), s(x.signer, 300), x.noChanges === undefined ? true : bool(x.noChanges), x.noExceptions === undefined ? true : bool(x.noExceptions), docId, s(x.note, 1000), A(req)]);
    await logEvent(t, b.r.id, linkId, A(req), 'bridge.add', { id: rows[0].id }, req); res.json({ bridge: bridgeOut(rows[0]) });
  }));
  S.delete('/bridge/:id', wrap(async (req, res) => {
    const t = T(req); if (!isUuid(req.params.id)) throw httpErr(400, 'Bad id');
    const { rows } = await pool.query(`DELETE FROM soc_bridge WHERE tenant_id=$1 AND id=$2 RETURNING report_id, link_id`, [t, req.params.id]);
    if (rows[0]) await logEvent(t, rows[0].report_id, rows[0].link_id, A(req), 'bridge.delete', { id: req.params.id }, req); res.json({ ok: true });
  }));

  // ── Service organizations, contacts, request log ──
  S.get('/orgs', wrap(async (req, res) => { const { rows } = await pool.query(`SELECT * FROM soc_orgs WHERE tenant_id=$1 ORDER BY lower(name)`, [T(req)]); res.json({ orgs: rows.map(orgOut) }); }));
  S.post('/orgs', wrap(async (req, res) => { const o = await ensureOrg(T(req), (req.body || {}).name); res.json({ org: orgOut(o) }); }));
  S.put('/orgs/:id', wrap(async (req, res) => {
    const t = T(req); if (!isUuid(req.params.id)) throw httpErr(400, 'Bad id'); const x = req.body || {};
    const contacts = (Array.isArray(x.contacts) ? x.contacts : []).slice(0, 50).map(c => ({ firstName: s(c.firstName, 100), lastName: s(c.lastName, 100), company: s(c.company, 200), department: s(c.department, 200), owner: !!c.owner, email: s(c.email, 300), email2: s(c.email2, 300), phone: s(c.phone, 100), name: s(c.name, 200), role: s(c.role, 200) }));
    const portal = s(x.portalUrl, 500); if (portal && !/^https?:\/\//i.test(portal)) throw httpErr(400, 'The portal link must start with http:// or https://.');
    const { rowCount } = await pool.query(`UPDATE soc_orgs SET name=COALESCE(NULLIF($3,''),name), aliases=$4::jsonb, contacts=$5::jsonb, channel=$6, portal_url=$7, nda_status=$8, lead_time_days=$9, relationship_owner=$10, notes=$11, updated_at=NOW() WHERE tenant_id=$1 AND id=$2`,
      [t, req.params.id, s(x.name, 200).trim(), JSON.stringify((Array.isArray(x.aliases) ? x.aliases : []).slice(0, 20).map(a => s(a, 200))), JSON.stringify(contacts), s(x.channel, 100), portal, oneOf(x.ndaStatus, ['', 'none', 'needed', 'in_place'], ''), x.leadTimeDays === '' || x.leadTimeDays == null ? null : int(x.leadTimeDays, null, 0, 365), s(x.relationshipOwner, 200), s(x.notes, 3000)]);
    if (!rowCount) throw httpErr(404, 'Not found');
    await pool.query(`UPDATE soc_reports SET org_name=(SELECT name FROM soc_orgs WHERE id=$2) WHERE tenant_id=$1 AND org_id=$2`, [t, req.params.id]);
    res.json({ ok: true });
  }));
  S.post('/orgs/:id/requests', wrap(async (req, res) => {
    const t = T(req); if (!isUuid(req.params.id)) throw httpErr(400, 'Bad id'); const x = req.body || {};
    const org = (await pool.query(`SELECT * FROM soc_orgs WHERE tenant_id=$1 AND id=$2`, [t, req.params.id])).rows[0]; if (!org) throw httpErr(404, 'Not found');
    let rid = null; if (x.reportId) { const r = await pool.query(`SELECT id FROM soc_reports WHERE tenant_id=$1 AND id=$2 AND org_id=$3`, [t, x.reportId, org.id]); if (!r.rows[0]) throw httpErr(400, 'Bad report'); rid = r.rows[0].id; }
    const status = oneOf(x.status, ['draft', 'sent'], 'draft');
    const expected = status === 'sent' ? (isDate(x.expectedDate) ? x.expectedDate : (org.lead_time_days != null ? new Date(Date.now() + org.lead_time_days * 86400000).toISOString().slice(0, 10) : null)) : null;
    const { rows } = await pool.query(`INSERT INTO soc_requests (tenant_id, org_id, report_id, channel, to_text, status, sent_at, expected_date, notes, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
      [t, org.id, rid, s(x.channel, 100) || org.channel, s(x.to, 500), status, status === 'sent' ? new Date().toISOString() : null, expected, s(x.notes, 2000), A(req)]);
    await logEvent(t, rid, null, A(req), 'request.' + status, { org: org.name, to: s(x.to, 200) }, req); res.json({ request: reqOut(rows[0]) });
  }));
  S.put('/requests/:id', wrap(async (req, res) => {
    const t = T(req); if (!isUuid(req.params.id)) throw httpErr(400, 'Bad id'); const x = req.body || {};
    const st = oneOf(x.status, REQ_STATUS, null); if (!st) throw httpErr(400, 'Bad status');
    const { rows } = await pool.query(`UPDATE soc_requests SET status=$3, sent_at=CASE WHEN $3='sent' AND sent_at IS NULL THEN NOW() ELSE sent_at END, expected_date=COALESCE($4, expected_date), notes=COALESCE($5, notes), updated_at=NOW() WHERE tenant_id=$1 AND id=$2 RETURNING *`,
      [t, req.params.id, st, dOrNull(x.expectedDate), 'notes' in x ? s(x.notes, 2000) : null]);
    if (!rows[0]) throw httpErr(404, 'Not found'); await logEvent(t, rows[0].report_id, null, A(req), 'request.' + st, { id: rows[0].id }, req); res.json({ request: reqOut(rows[0]) });
  }));

  // ── Roll forward ──
  S.post('/reports/:id/roll-forward', wrap(async (req, res) => {
    const t = T(req), { b } = await getBundle(t, req.params.id), r = b.r;
    if (r.superseded_by) throw httpErr(409, 'This report has already been rolled forward.');
    const ref = await nextRef(t);
    const ins = await pool.query(`INSERT INTO soc_reports (tenant_id, ref_no, org_id, org_name, label, soc_standard, report_type, prior_report_id, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [t, ref, r.org_id, r.org_name, s((req.body || {}).label, 200) || r.label, r.soc_standard, r.report_type, r.id, A(req)]);
    const nr = ins.rows[0];
    let copied = 0;
    for (const l of b.links) {
      const L = b.byLink[l.id], byId = {}; b.items.forEach(i => { byId[i.id] = i; });
      const groups = {};
      L.maps.filter(m => ['confirmed', 'carried_forward'].includes(m.state)).forEach(m => { (groups[m.item_id] = groups[m.item_id] || []).push(m); });
      for (const iid of Object.keys(groups)) {
        const it = byId[iid]; if (!it || it.kind !== 'cuec') continue;
        await pool.query(`INSERT INTO soc_carry (tenant_id, report_id, purpose, kind, ref, text, targets, from_report_id) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8)`,
          [t, nr.id, l.purpose, it.kind, it.ref, (it.title + ' ' + it.body).slice(0, 4000), JSON.stringify(groups[iid].map(m => ({ targetType: m.target_type, targetId: m.target_id, entityIds: m.entity_ids || [], coverage: m.coverage, note: m.note }))), r.id]);
        copied++;
      }
    }
    await pool.query(`UPDATE soc_reports SET superseded_by=$3, updated_at=NOW() WHERE tenant_id=$1 AND id=$2`, [t, r.id, nr.id]);
    await logEvent(t, nr.id, null, A(req), 'report.rollforward', { from: r.ref_no, to: ref, mappingsCarried: copied }, req);
    res.json({ id: nr.id, refNo: ref, carried: copied });
  }));
  S.get('/reports/:id/carry', wrap(async (req, res) => {
    const t = T(req), { b } = await getBundle(t, req.params.id);
    const { rows } = await pool.query(`SELECT * FROM soc_carry WHERE tenant_id=$1 AND report_id=$2 ORDER BY applied, kind, ref`, [t, b.r.id]);
    res.json({ carry: rows.map(c => ({ id: c.id, purpose: c.purpose, kind: c.kind, ref: c.ref, text: c.text.slice(0, 300), targets: c.targets, applied: c.applied })) });
  }));

  // ── Service audit firm register ──
  S.get('/firms', wrap(async (req, res) => {
    const { rows } = await pool.query(`SELECT f.*, (SELECT COUNT(*) FROM soc_reports r WHERE r.firm_id=f.id AND r.archived=false) AS reports FROM soc_firms f WHERE f.tenant_id=$1 ORDER BY lower(f.legal_name)`, [T(req)]);
    res.json({ firms: rows.map(f => ({ ...firmOut(f), reports: Number(f.reports) })) });
  }));
  S.get('/firms/:id', wrap(async (req, res) => {
    const t = T(req); if (!isUuid(req.params.id)) throw httpErr(400, 'Bad id');
    const f = (await pool.query(`SELECT * FROM soc_firms WHERE tenant_id=$1 AND id=$2`, [t, req.params.id])).rows[0]; if (!f) throw httpErr(404, 'Not found');
    const checks = await pool.query(`SELECT * FROM soc_firm_checks WHERE tenant_id=$1 AND firm_id=$2 ORDER BY checked_at DESC`, [t, f.id]);
    const reps = await pool.query(`SELECT id, ref_no, org_name, soc_standard, report_type FROM soc_reports WHERE tenant_id=$1 AND firm_id=$2 AND archived=false`, [t, f.id]);
    res.json({ firm: firmOut(f), checks: checks.rows.map(c => ({ id: c.id, source: c.source, status: c.status, result: c.result, sourceUrl: c.source_url, docId: c.doc_id, checkedBy: c.checked_by, checkedAt: c.checked_at })),
      reports: reps.rows.map(r => ({ id: r.id, refNo: r.ref_no, orgName: r.org_name, socStandard: r.soc_standard, reportType: r.report_type })) });
  }));
  function firmFields(x) {
    const licenses = (Array.isArray(x.licenses) ? x.licenses : []).slice(0, 20).map(l => ({ jurisdiction: s(l.jurisdiction, 100), number: s(l.number, 100), status: s(l.status, 50), expires: isDate(l.expires) ? l.expires : '' }));
    const p = x.peerReview && typeof x.peerReview === 'object' ? x.peerReview : {};
    const peer = { enrolled: bool(p.enrolled), type: oneOf(p.type, ['', 'system', 'engagement'], ''), periodEnd: isDate(p.periodEnd) ? p.periodEnd : '', accepted: isDate(p.accepted) ? p.accepted : '', rating: oneOf(p.rating, ['', 'pass', 'pass_deficiencies', 'fail', 'not_public'], ''), administeringEntity: s(p.administeringEntity, 200) };
    return { licenses, peer };
  }
  S.post('/firms', wrap(async (req, res) => {
    const t = T(req), x = req.body || {}, name = s(x.legalName, 300).trim(); if (!name) throw httpErr(400, 'Enter the firm name.');
    const ex = await pool.query(`SELECT id FROM soc_firms WHERE tenant_id=$1 AND lower(legal_name)=lower($2)`, [t, name]); if (ex.rows[0]) throw httpErr(409, 'That firm is already in the register.');
    const f = firmFields(x);
    const { rows } = await pool.query(`INSERT INTO soc_firms (tenant_id, legal_name, aliases, address, licenses, pcaob_id, peer_review) VALUES ($1,$2,$3::jsonb,$4,$5::jsonb,$6,$7::jsonb) RETURNING *`,
      [t, name, JSON.stringify((Array.isArray(x.aliases) ? x.aliases : []).slice(0, 20).map(a => s(a, 300))), s(x.address, 500), JSON.stringify(f.licenses), s(x.pcaobId, 50), JSON.stringify(f.peer)]);
    await logEvent(t, null, null, A(req), 'firm.create', { name }, req); res.json({ firm: firmOut(rows[0]) });
  }));
  S.put('/firms/:id', wrap(async (req, res) => {
    const t = T(req); if (!isUuid(req.params.id)) throw httpErr(400, 'Bad id'); const x = req.body || {};
    const old = (await pool.query(`SELECT * FROM soc_firms WHERE tenant_id=$1 AND id=$2`, [t, req.params.id])).rows[0]; if (!old) throw httpErr(404, 'Not found');
    const f = firmFields(x), name = s(x.legalName, 300).trim() || old.legal_name;
    const changed = JSON.stringify(f.licenses) !== JSON.stringify(old.licenses) || JSON.stringify(f.peer) !== JSON.stringify(old.peer_review) || name !== old.legal_name;
    await pool.query(`UPDATE soc_firms SET legal_name=$3, aliases=$4::jsonb, address=$5, licenses=$6::jsonb, pcaob_id=$7, peer_review=$8::jsonb, conclusion=CASE WHEN $9 THEN '' ELSE conclusion END, valid_until=CASE WHEN $9 THEN NULL ELSE valid_until END, updated_at=NOW() WHERE tenant_id=$1 AND id=$2`,
      [t, old.id, name, JSON.stringify((Array.isArray(x.aliases) ? x.aliases : []).slice(0, 20).map(a => s(a, 300))), s(x.address, 500), JSON.stringify(f.licenses), s(x.pcaobId, 50), JSON.stringify(f.peer), changed]);
    await logEvent(t, null, null, A(req), 'firm.update', { id: old.id, reopened: changed }, req); res.json({ ok: true, reopened: changed });
  }));
  S.post('/firms/:id/evidence', upload.single('file'), wrap(async (req, res) => {
    const t = T(req); if (!isUuid(req.params.id)) throw httpErr(400, 'Bad id');
    const f = (await pool.query(`SELECT id FROM soc_firms WHERE tenant_id=$1 AND id=$2`, [t, req.params.id])).rows[0]; if (!f) throw httpErr(404, 'Not found');
    const doc = await storeFile(t, null, req.file, 'firm_check', A(req), false); res.json({ doc: docOut(doc) });
  }));
  S.post('/firms/:id/checks', wrap(async (req, res) => {
    const t = T(req); if (!isUuid(req.params.id)) throw httpErr(400, 'Bad id'); const x = req.body || {};
    const f = (await pool.query(`SELECT * FROM soc_firms WHERE tenant_id=$1 AND id=$2`, [t, req.params.id])).rows[0]; if (!f) throw httpErr(404, 'Not found');
    const src = oneOf(x.source, CHECK_SOURCES, null), st = oneOf(x.status, CHECK_STATUS, null); if (!src || !st) throw httpErr(400, 'Choose the source and the status.');
    if (!s(x.result).trim()) throw httpErr(400, 'Record the result.');
    const url = s(x.sourceUrl, 500); if (url && !/^https?:\/\//i.test(url)) throw httpErr(400, 'The source link must start with http:// or https://.');
    let docId = null; if (x.docId) { const d = await pool.query(`SELECT id FROM soc_documents WHERE tenant_id=$1 AND id=$2 AND kind='firm_check'`, [t, x.docId]); if (!d.rows[0]) throw httpErr(400, 'Bad evidence file'); docId = d.rows[0].id; }
    const { rows } = await pool.query(`INSERT INTO soc_firm_checks (tenant_id, firm_id, source, status, result, source_url, doc_id, checked_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`, [t, f.id, src, st, s(x.result, 2000), url, docId, A(req)]);
    if (st === 'flag') await pool.query(`UPDATE soc_firms SET conclusion='', valid_until=NULL, updated_at=NOW() WHERE tenant_id=$1 AND id=$2`, [t, f.id]);
    await logEvent(t, null, null, A(req), 'firm.check', { firm: f.legal_name, source: src, status: st }, req); res.json({ ok: true, id: rows[0].id, reopened: st === 'flag' });
  }));
  S.post('/firms/:id/conclusion', wrap(async (req, res) => {
    const t = T(req); if (!isUuid(req.params.id)) throw httpErr(400, 'Bad id'); const x = req.body || {};
    const c = oneOf(x.conclusion, ITEM_CONCL, null); if (!c) throw httpErr(400, 'Choose a conclusion.');
    if (!s(x.basis).trim()) throw httpErr(400, 'Record the basis for the conclusion.');
    const months = int(x.validMonths, 12, 1, 36);
    const until = new Date(); until.setUTCMonth(until.getUTCMonth() + months);
    const { rowCount } = await pool.query(`UPDATE soc_firms SET conclusion=$3, conclusion_basis=$4, concluded_by=$5, concluded_at=NOW(), valid_until=$6, updated_at=NOW() WHERE tenant_id=$1 AND id=$2`, [t, req.params.id, c, s(x.basis, 3000), A(req), until.toISOString().slice(0, 10)]);
    if (!rowCount) throw httpErr(404, 'Not found'); await logEvent(t, null, null, A(req), 'firm.conclusion', { id: req.params.id, conclusion: c }, req); res.json({ ok: true, validUntil: until.toISOString().slice(0, 10) });
  }));
  S.put('/reports/:id/firm', wrap(async (req, res) => {
    const t = T(req), { b } = await getBundle(t, req.params.id), x = req.body || {};
    let fid = null; if (x.firmId) { const f = await pool.query(`SELECT id FROM soc_firms WHERE tenant_id=$1 AND id=$2`, [t, x.firmId]); if (!f.rows[0]) throw httpErr(400, 'Bad firm'); fid = f.rows[0].id; }
    await pool.query(`UPDATE soc_reports SET firm_id=$3, updated_at=NOW() WHERE tenant_id=$1 AND id=$2`, [t, b.r.id, fid]);
    for (const l of b.links) await reopenIfSigned(t, l, A(req), 'service audit firm changed'); res.json({ ok: true });
  }));

  // ── Sign-off ──
  // ── Sign-off checklist: one set of questions per report, each signed off on its own, no audit link needed ──
  // Subservice organizations (B4): not applicable when there are no carve-outs, or every carve-out is marked "not required".
  function subStatus(b, all) {
    const subs = b.items.filter(i => i.kind === 'subservice'), carve = subs.filter(it => subMethod(it) === 'carve_out');
    const det = it => (b.rsd || []).find(x => x.item_id === it.id) || Object.values(b.byLink).map(bl => bl.det[it.id]).find(Boolean) || null;
    const d = carve.map(it => ({ it, det: det(it) })), undetermined = d.filter(x => !x.det || x.det.determination === 'undetermined'), required = d.filter(x => x.det && x.det.determination === 'required');
    const na = carve.length === 0 || d.every(x => x.det && x.det.determination === 'not_required');
    const linked = required.filter(x => x.det.matched_report_id), signed = all ? linked.filter(x => all[x.det.matched_report_id] && reportSignoffState(all[x.det.matched_report_id], all) === 'signed') : [];
    return { total: subs.length, carve: carve.length, na, undetermined: undetermined.length, required: required.length, linked: linked.length, signed: signed.length,
      met: !na && !undetermined.length && required.length > 0 && signed.length === required.length };
  }
  const reportSignoffState = (b, all) => {
    const na = subStatus(b).na ? new Set(['B4']) : new Set(), live = RS_ITEMS.filter(i => !na.has(i.key));
    const n = (b.rso || []).filter(x => live.some(i => i.key === x.item_key)).length; return n === 0 ? 'not_started' : n >= live.length ? 'signed' : 'in_progress';
  };
  function cuecMapStats(b) { // a CUEC counts as mapped when it is confirmed at report level or in any audit link
    const ok = new Set((b.rmaps || []).filter(m => m.state === 'confirmed').map(m => m.item_id)); Object.values(b.byLink).forEach(L => L.maps.filter(m => m.state === 'confirmed').forEach(m => ok.add(m.item_id)));
    const out = new Set(); Object.values(b.byLink).forEach(L => Object.keys(L.dec).forEach(k => { if (L.dec[k].status === 'not_applicable') out.add(k); }));
    const cu = b.items.filter(i => i.kind === 'cuec'); return { total: cu.length, mapped: cu.filter(i => ok.has(i.id)).length, outOfScope: cu.filter(i => !ok.has(i.id) && out.has(i.id)).length, open: cu.filter(i => !ok.has(i.id) && !out.has(i.id)).length };
  }
  function reportSignoffEvidence(b, all) {
    const r = b.r, f = facts(b, null, all), cm = cuecMapStats(b), fmt = v => v || 'not recorded', firm = b.firm, ev = {};
    ev.B1 = ['Service auditor: ' + fmt(r.service_auditor), firm ? 'Register: ' + firm.legal_name + (firm.conclusion ? ' · conclusion ' + String(firm.conclusion).replace('_', ' ') + (firm.valid_until ? ' valid until ' + dstr(firm.valid_until) : '') : ' · no conclusion yet') : 'Not found in the service audit firm register'];
    ev.B2 = [[r.soc_standard, r.report_type].filter(Boolean).join(' ') || 'Report type not recorded', 'Opinion: ' + (normOp(r.opinion) ? OP_RANK[normOp(r.opinion)] : (f.opinion ? OP_RANK[f.opinion] : 'not recorded')), f.opinions.length ? f.opinions.map(o => o.kind + ': ' + (o.opinion || '?')).join('; ') : 'Opinion by area not recorded'];
    ev.B3 = ['Report period: ' + fmt(dstr(r.from_date)) + ' to ' + fmt(effectiveDate(r)), 'Company year end: ' + fmt(dstr(r.year_end)), f.gapDays === null ? 'Gap to year end: not known' : 'Gap to year end: ' + f.gapDays + ' days',
      'Bridge letter ' + (r.bridge_needed === true ? 'needed' : r.bridge_needed === false ? 'not needed' : 'not determined') + ' (limit ' + (r.bridge_limit_value || 3) + ' ' + (r.bridge_limit_unit === 'days' ? 'days' : 'months') + '); status: ' + f.bridge.replace(/_/g, ' ')];
    const ss = subStatus(b, all);
    ev.B4 = [f.subCounts.total + ' subservice organization(s): ' + f.subCounts.inclusive + ' inclusive, ' + f.subCounts.carveOut + ' carve-out', ss.na ? 'No subservice report is required, so this item is not applicable.' : ss.required + ' subservice report(s) required, ' + ss.linked + ' linked, ' + ss.signed + ' with every sign-off complete' + (ss.undetermined ? ', ' + ss.undetermined + ' carve-out(s) not yet determined' : '')];
    const tested = b.tests.length, undoc = f.exceptions.filter(x => !x.documented); ev.C1 = [f.controls.total + ' control(s) and ' + tested + ' test result(s) recorded', f.untested.length + ' control(s) with no test result', f.exceptions.length ? f.exceptions.length + ' exception(s): ' + f.exceptions.map(x => x.controlRef + (x.documented ? '' : ' (not documented)')).join(', ') + (undoc.length ? '. ' + undoc.length + ' still need root cause, severity, impact and mitigation.' : '. All documented.') : 'No exceptions recorded'];
    ev.C3 = [cm.total + ' CUEC(s); ' + cm.mapped + ' mapped to company controls' + (cm.outOfScope ? ', ' + cm.outOfScope + ' out of scope' : ''), cm.open ? cm.open + ' still to map or mark out of scope' : 'All mapped or out of scope'];
    return { evidence: ev, cuec: cm, opinion: normOp(r.opinion) || f.opinion || '' };
  }
  async function reportSignoffView(t, reportId) {
    const { b, all } = await getBundle(t, reportId), { evidence, cuec, opinion } = reportSignoffEvidence(b, all), st = {}; (b.rso || []).forEach(x => { st[x.item_key] = x; });
    // B2 default: an unmodified (unqualified) opinion suggests Met; qualified, adverse or disclaimer suggests Not met. The auditor still signs the item.
    // B3 default: with the year end entered, a through date within the gap limit of it suggests Met. Beyond the limit it suggests Met only once a bridge letter is attached and marked successful.
    const calc = bridgeNeededCalc(b.r), letters = b.docs.filter(d => d.kind === 'bridge_letter').length;
    const covered = calc === false || (calc === true && letters > 0 && !!b.r.bridge_ok); // within the gap limit, or a bridge letter is attached and marked successful
    const ss = subStatus(b, all);
    const dflt = k => k === 'C3' ? (cuec.total > 0 && cuec.open === 0 ? { c: 'met', m: '' } : { c: '', m: '' }) : k === 'C1' ? { c: 'met', m: '' } : k === 'B4' ? (ss.na ? { c: 'not_applicable', m: '' } : ss.met ? { c: 'met', m: '' } : { c: '', m: '' }) : k === 'B3' ? (covered ? { c: 'met', m: '' } : { c: '', m: '' })
      : k !== 'B2' || !opinion ? { c: '', m: '' } : opinion === 'unmodified' ? { c: 'met', m: '' } : { c: 'not_met', m: 'Opinion is ' + (OP_RANK[opinion] || opinion).toLowerCase() + '.' };
    const items = RS_ITEMS.map(i => { const x = st[i.key]; return { ...i, suggested: dflt(i.key).c, suggestedComment: dflt(i.key).m, evidence: evidence[i.key] || [], na: i.key === 'B4' && ss.na, conclusion: x ? x.conclusion : '', comment: x ? x.comment : '', signedBy: x ? x.signed_by : '', signedAt: x ? x.signed_at : null }; });
    return { report: { id: b.r.id, refNo: b.r.ref_no, orgName: b.r.org_name }, items, state: reportSignoffState(b), cuecs: cuec, subservice: ss };
  }
  const SO_CONCL = ['met', 'met_exceptions', 'not_met', 'not_applicable'];
  S.get('/reports/:id/signoff', wrap(async (req, res) => { res.json(await reportSignoffView(T(req), req.params.id)); }));
  S.post('/reports/:id/signoff/:key', wrap(async (req, res) => {
    const t = T(req), key = req.params.key, x = req.body || {}; if (!RS_ITEMS.some(i => i.key === key)) throw httpErr(400, 'Bad item');
    const c = oneOf(x.conclusion, SO_CONCL, null); if (!c) throw httpErr(400, 'Choose a conclusion before signing off.');
    const { b } = await getBundle(t, req.params.id);
    if (key === 'B4' && subStatus(b).na) throw httpErr(409, 'Not applicable: no subservice report is required.');
    if (key === 'C3') { const cm = cuecMapStats(b); if (cm.open > 0) throw httpErr(409, 'Map every CUEC to a company control, or mark it out of scope, first (' + cm.open + ' open).'); }
    await pool.query(`INSERT INTO soc_report_signoffs (tenant_id, report_id, item_key, conclusion, comment, signed_by, signed_at, v) VALUES ($1,$2,$3,$4,$5,$6,NOW(),3)
      ON CONFLICT (report_id, item_key) DO UPDATE SET conclusion=EXCLUDED.conclusion, comment=EXCLUDED.comment, signed_by=EXCLUDED.signed_by, signed_at=NOW(), v=3`, [t, b.r.id, key, c, s(x.comment, 2000), A(req)]);
    await logEvent(t, b.r.id, null, A(req), 'signoff.item.sign', { key, conclusion: c }, req); res.json(await reportSignoffView(t, b.r.id));
  }));
  S.delete('/reports/:id/signoff/:key', wrap(async (req, res) => {
    const t = T(req), key = req.params.key; if (!RS_ITEMS.some(i => i.key === key)) throw httpErr(400, 'Bad item');
    const { b } = await getBundle(t, req.params.id); await pool.query(`DELETE FROM soc_report_signoffs WHERE tenant_id=$1 AND report_id=$2 AND item_key=$3`, [t, b.r.id, key]);
    await logEvent(t, b.r.id, null, A(req), 'signoff.item.remove', { key }, req); res.json(await reportSignoffView(t, b.r.id));
  }));
  async function signoffView(t, link) {
    const { b, all } = await getBundle(t, link.report_id);
    const L = b.byLink[link.id], so = signoffItems(b, link, all);
    const concl = L.soItems;
    const items = so.items.map(i => { const c = concl[i.key]; return { ...i, conclusion: c ? c.conclusion : '', comment: c ? c.comment : '', decidedBy: c ? c.decided_by : '', decidedAt: c ? c.decided_at : null }; });
    const stored = L.signoff;
    const suggestion = overallSuggestion(items, concl);
    const hash = signoffHash(b, link, all);
    const prepared = !!(stored && stored.prepared_at), stale = prepared && stored.snapshot_hash !== hash;
    const outstanding = items.filter(i => !i.conclusion).map(i => ({ key: i.key, title: i.title }));
    const state = !stored ? 'not_started' : stored.reviewed_at ? 'reviewed' : prepared ? 'prepared' : 'in_progress';
    const stmt = 'I conclude that the ' + [b.r.soc_standard, b.r.report_type].filter(Boolean).join(' ') + ' report of ' + b.r.org_name + ' ' + ({ rely: 'can be relied on', rely_additional: 'can be relied on with additional procedures', cannot_rely: 'cannot be relied on' }[stored && stored.overall] || 'can / cannot be relied on') + ' to support the design and operating effectiveness of the application\'s ITGCs for the audit period ' + (dstr(link.period_start) || '') + ' to ' + (dstr(link.reference_date) || '') + '.';
    return { link: linkOut(link), report: { id: b.r.id, refNo: b.r.ref_no, orgName: b.r.org_name, socStandard: b.r.soc_standard, reportType: b.r.report_type }, items, suggestion, overall: stored ? stored.overall : '', scope: stored ? stored.scope : '', basis: stored ? stored.basis : '', statement: stmt,
      state, stale, outstanding, preparedBy: stored ? stored.prepared_by : '', preparedAt: stored ? stored.prepared_at : null, reviewedBy: stored ? stored.reviewed_by : '', reviewedAt: stored ? stored.reviewed_at : null, history: stored ? stored.history : [],
      reviewerRequired: link.reviewer_required, facts: so.facts, hash };
  }
  async function ensureSignoff(t, link) { await pool.query(`INSERT INTO soc_signoffs (tenant_id, link_id) VALUES ($1,$2) ON CONFLICT (link_id) DO NOTHING`, [t, link.id]); return (await pool.query(`SELECT * FROM soc_signoffs WHERE link_id=$1`, [link.id])).rows[0]; }
  async function unsign(t, link, so, actor, why) {
    if (!so.prepared_at) return;
    const hist = (so.history || []).concat([{ at: new Date().toISOString(), by: actor, action: 'reopened', why, preparedBy: so.prepared_by, reviewedBy: so.reviewed_by }]);
    await pool.query(`UPDATE soc_signoffs SET prepared_by='', prepared_at=NULL, reviewed_by='', reviewed_at=NULL, snapshot_hash='', history=$3::jsonb, updated_at=NOW() WHERE tenant_id=$1 AND link_id=$2`, [t, link.id, JSON.stringify(hist)]);
  }
  S.get('/links/:id/signoff', wrap(async (req, res) => { const t = T(req); res.json(await signoffView(t, await getLink(t, req.params.id))); }));
  S.put('/links/:id/signoff/items/:key', wrap(async (req, res) => {
    const t = T(req), l = await getLink(t, req.params.id), key = req.params.key, x = req.body || {};
    if (!SIGNOFF_ITEMS.some(i => i.key === key)) throw httpErr(400, 'Bad item');
    const c = oneOf(x.conclusion, ITEM_CONCL, null); if (!c) throw httpErr(400, 'Choose Met, Met with exceptions, Not met or Not applicable.');
    const v = await signoffView(t, l), it = v.items.find(i => i.key === key);
    const comment = s(x.comment, 3000).trim();
    if ((c !== 'met' || (it.suggested && it.suggested !== c)) && comment.length < 3) throw httpErr(400, c !== 'met' ? 'A comment is required for any conclusion other than Met.' : 'A comment is required when the conclusion differs from the suggestion.');
    const so = await ensureSignoff(t, l); await unsign(t, l, so, A(req), 'Checklist item ' + key + ' changed');
    await pool.query(`INSERT INTO soc_signoff_items (link_id, item_key, tenant_id, conclusion, comment, suggested, decided_by, decided_at) VALUES ($1,$2,$3,$4,$5,$6,$7,NOW()) ON CONFLICT (link_id, item_key) DO UPDATE SET conclusion=$4, comment=$5, suggested=$6, decided_by=$7, decided_at=NOW()`, [l.id, key, t, c, comment, it.suggested, A(req)]);
    await logEvent(t, l.report_id, l.id, A(req), 'signoff.item', { key, conclusion: c, suggested: it.suggested }, req); res.json(await signoffView(t, l));
  }));
  S.put('/links/:id/signoff', wrap(async (req, res) => {
    const t = T(req), l = await getLink(t, req.params.id), x = req.body || {};
    const o = oneOf(x.overall, ['', 'rely', 'rely_additional', 'cannot_rely'], null); if (o === null) throw httpErr(400, 'Bad overall conclusion');
    const v = await signoffView(t, l);
    const basis = s(x.basis, 5000).trim();
    if (o && v.suggestion && o !== v.suggestion && basis.length < 10) throw httpErr(400, 'The overall conclusion differs from the suggestion. Record the reason in the basis.');
    const so = await ensureSignoff(t, l); await unsign(t, l, so, A(req), 'Overall conclusion changed');
    await pool.query(`UPDATE soc_signoffs SET overall=$3, scope=$4, basis=$5, updated_at=NOW() WHERE tenant_id=$1 AND link_id=$2`, [t, l.id, o, s(x.scope, 1000), basis]);
    await logEvent(t, l.report_id, l.id, A(req), 'signoff.overall', { overall: o }, req); res.json(await signoffView(t, l));
  }));
  S.post('/links/:id/signoff/prepare', wrap(async (req, res) => {
    const t = T(req), l = await getLink(t, req.params.id), v = await signoffView(t, l);
    if (v.outstanding.length) throw httpErr(400, 'These items still need a conclusion: ' + v.outstanding.map(i => i.key).join(', ') + '.');
    if (!v.overall) throw httpErr(400, 'Choose the overall reliance conclusion.');
    if (s(v.basis).trim().length < 10) throw httpErr(400, 'Write the basis for the overall conclusion.');
    const so = await ensureSignoff(t, l); const hist = (so.history || []).concat([{ at: new Date().toISOString(), by: A(req), action: 'prepared', overall: v.overall }]);
    await pool.query(`UPDATE soc_signoffs SET prepared_by=$3, prepared_at=NOW(), reviewed_by='', reviewed_at=NULL, snapshot_hash=$4, snapshot=$5::jsonb, history=$6::jsonb, updated_at=NOW() WHERE tenant_id=$1 AND link_id=$2`,
      [t, l.id, A(req), v.hash, JSON.stringify({ items: v.items.map(i => ({ key: i.key, suggested: i.suggested, conclusion: i.conclusion, comment: i.comment })), overall: v.overall, basis: v.basis, facts: v.facts }), JSON.stringify(hist)]);
    await logEvent(t, l.report_id, l.id, A(req), 'signoff.prepare', { overall: v.overall }, req); res.json(await signoffView(t, l));
  }));
  S.post('/links/:id/signoff/review', wrap(async (req, res) => {
    const t = T(req), l = await getLink(t, req.params.id), v = await signoffView(t, l);
    if (v.state !== 'prepared') throw httpErr(400, 'There is no prepared sign-off to review.');
    if (v.stale) throw httpErr(409, 'The data has changed since the sign-off was prepared. Prepare it again first.');
    if (v.preparedBy === A(req)) throw httpErr(403, 'The reviewer must be a different person from the preparer.');
    const so = await ensureSignoff(t, l); const hist = (so.history || []).concat([{ at: new Date().toISOString(), by: A(req), action: 'reviewed' }]);
    await pool.query(`UPDATE soc_signoffs SET reviewed_by=$3, reviewed_at=NOW(), history=$4::jsonb, updated_at=NOW() WHERE tenant_id=$1 AND link_id=$2`, [t, l.id, A(req), JSON.stringify(hist)]);
    await logEvent(t, l.report_id, l.id, A(req), 'signoff.review', {}, req); res.json(await signoffView(t, l));
  }));
  S.post('/links/:id/signoff/reopen', wrap(async (req, res) => {
    const t = T(req), l = await getLink(t, req.params.id), why = s((req.body || {}).reason, 1000).trim(); if (why.length < 3) throw httpErr(400, 'Give a reason for reopening.');
    const so = await ensureSignoff(t, l); await unsign(t, l, so, A(req), why); await logEvent(t, l.report_id, l.id, A(req), 'signoff.reopen', { why }, req); res.json(await signoffView(t, l));
  }));

  // ── Export (the browser builds the workbook from this) ──
  S.get('/reports/:id/export', wrap(async (req, res) => {
    const t = T(req), { b, all } = await getBundle(t, req.params.id);
    const link = req.query.link ? b.links.find(l => l.id === req.query.link) : b.links[0];
    if (req.query.link && !link) throw httpErr(404, 'Audit link not found');
    const withProposals = bool(req.query.proposals), withQuotes = bool(req.query.quotes);
    const R = await rcm(t); const entName = {}; R.entities.forEach(e => { entName[e.id] = e.name; });
    const ctlName = {}; R.controls.forEach(c => { ctlName[c.id] = c.name; }); const objName = {}; R.objectives.forEach(o => { objName[o.id] = o.title; });
    const r = b.r, L = link ? b.byLink[link.id] : null, f = facts(b, link, all);
    const scopeOf = it => (L && L.dec[it.id] ? L.dec[it.id].status : 'undecided');
    const scopeLbl = it => ({ in_scope: 'In scope', not_applicable: 'Not applicable', undecided: 'Undecided' }[scopeOf(it)]);
    const mapText = it => (L ? L.maps.filter(m => m.item_id === it.id && (withProposals || m.state === 'confirmed')).map(m => {
      const tgt = m.target_type === 'outside_rcm' ? 'Outside RCM' : (m.target_id + ' ' + ((m.target_type === 'objective' ? objName[m.target_id] : ctlName[m.target_id]) || '(typed in)'));
      return tgt + (m.state !== 'confirmed' ? ' [' + m.state.replace('_', ' ') + ']' : '') + ((m.entity_ids || []).length ? ' · entities: ' + m.entity_ids.map(e => entName[e] || e).join(', ') : '');
    }).join('; ') : '');
    const src = it => withQuotes ? [it.page || '', it.quote || ''] : [it.page || ''];
    const srcH = withQuotes ? ['Page', 'Quoted passage'] : ['Page'];
    const ref = r.ref_no;
    const hdr = (arr) => arr;
    const sheets = [];
    sheets.push({ name: 'Summary', rows: [['Report', ref], ['Service organization', r.org_name], ['SOC standard', r.soc_standard], ['Type', r.report_type], ['Period from', dstr(r.from_date) || ''], ['Period through (Type 1: report date)', dstr(r.through_date) || ''], ['Opinion letter date', dstr(r.letter_date) || ''],
      ['Service auditor', r.service_auditor], ['Opinion', f.opinion ? OP_RANK[f.opinion] : ''], ['Description of services', r.service_description || ''], ['Audit', link ? link.audit_name : ''], ['Purpose', link ? link.purpose : ''], ['Audit period', link ? (dstr(link.period_start) || '') + ' to ' + (dstr(link.reference_date) || '') : ''],
      ['Gap to reference date (days)', f.gapDays === null ? '' : f.gapDays], ['Bridge letter', f.bridge.replace(/_/g, ' ')],
      ['Internal controls in scope', f.controls.inScope + ' of ' + f.controls.total + ' (' + f.controls.outOfScope + ' out of scope, ' + f.controls.undecided + ' undecided)'],
      ['CUECs mapped', f.cuecs.mapped + ' of ' + f.cuecs.inScope + ' in scope (' + f.cuecs.outOfScope + ' out of scope, ' + f.cuecs.undecided + ' undecided)'],
      ['Subservice providers', f.subCounts.total + ' (' + f.subCounts.inclusive + ' inclusive, ' + f.subCounts.carveOut + ' carve-out; reports required ' + f.subCounts.required + ', obtained ' + f.subCounts.obtained + ')'], ['Issues', f.issues.map(i => i.label).join('; ')], ['Sign-off', f.signoff.replace('_', ' ')]] });
    sheets.push({ name: 'Opinion and basis', rows: [['Report', 'Kind', 'Opinion', 'Wording / reason', 'Reason type', 'Test or control ref'].concat(srcH)].concat(
      b.items.filter(i => i.kind === 'opinion').map(i => [ref, i.ref, (i.data || {}).opinion, i.body, '', ''].concat(src(i))),
      b.items.filter(i => i.kind === 'basis').map(i => [ref, i.ref, 'basis', i.body, (i.data || {}).reasonType, (i.data || {}).testRef || (i.data || {}).objectiveRef || ''].concat(src(i)))) });
    sheets.push({ name: 'Risks', rows: [['Report', 'System no.', 'Ref', 'Risk', 'Objective'].concat(srcH)].concat(b.items.filter(i => i.kind === 'risk').map(i => { const po = b.items.find(y => y.id === i.parent_id); return [ref, (i.data || {}).sysNo || '', i.ref, i.body || i.title, po ? po.ref : ''].concat(src(i)); })) });
    sheets.push({ name: 'Control objectives', rows: [['Report', 'Ref', 'Objective', 'Scope', 'Reason if not applicable'].concat(srcH)].concat(b.items.filter(i => i.kind === 'objective').map(i => [ref, i.ref, i.body || i.title, scopeLbl(i), L && L.dec[i.id] ? L.dec[i.id].reason : ''].concat(src(i)))) });
    const objRef = {}; b.items.filter(i => i.kind === 'objective').forEach(i => { objRef[i.id] = i.ref; });
    const ctls = b.items.filter(i => i.kind === 'control'), ctlById = {}; ctls.forEach(c => { ctlById[c.id] = c; });
    const concl = c => (L && L.concl[c.id] ? L.concl[c.id].conclusion.replace('_', ' ') : '');
    sheets.push({ name: 'Controls and tests', rows: [['Report', 'Ref', 'Objective', 'Control', 'Application', 'Scope', 'Reason if not applicable', 'Test performed', 'Sample / period', 'Result', 'Report wording', 'Summary', 'Reliance conclusion'].concat(srcH)].concat(
      ctls.flatMap(c => { const ts = b.tests.filter(x => x.control_id === c.id); const base = [ref, c.ref, c.parent_id ? objRef[c.parent_id] || '' : '', c.body || c.title, (c.data || {}).application || '', scopeLbl(c), L && L.dec[c.id] ? L.dec[c.id].reason : ''];
        return (ts.length ? ts : [null]).map(x => base.concat(x ? [x.test_performed, x.sample, x.result.replace('_', ' '), x.report_wording, x.summary, concl(c)].concat(withQuotes ? [x.page || c.page || '', x.quote || c.quote || ''] : [x.page || c.page || '']) : ['', '', '', '', '', concl(c)].concat(src(c)))); })) });
    sheets.push({ name: 'CUECs', rows: [['Report', 'Ref', 'CUEC', 'Scope', 'Reason if not applicable', 'Mapped to RCM', 'Client test result'].concat(srcH)].concat(b.items.filter(i => i.kind === 'cuec').map(i => [ref, i.ref, i.body || i.title, scopeLbl(i), L && L.dec[i.id] ? L.dec[i.id].reason : '', mapText(i), L && L.dec[i.id] ? L.dec[i.id].client_result.replace('_', ' ') : ''].concat(src(i)))) });
    sheets.push({ name: 'Subservice providers', rows: [['Report', 'No.', 'Provider', 'Method', 'Determination', 'Reason', 'Subservice report', 'Services'].concat(srcH)].concat(f.subservice.map(x => { const it = b.items.find(i => i.id === x.id); return [ref, x.no, x.name, x.method.replace('_', '-'), x.determination.replace('_', ' '), x.reason, x.matched ? x.matched.refNo + (x.matched.uploaded ? ' (uploaded)' : ' (not uploaded)') : '', (it.data || {}).services || ''].concat(src(it)); })) });
    sheets.push({ name: 'Exceptions', rows: [['Report', 'Control', 'Test', 'Exception detail', 'Management response', 'Root cause', 'Severity', 'Impact', 'Compensating controls', 'Additional procedures'].concat(srcH)].concat(
      b.tests.filter(x => x.result === 'exception').map(x => { const c = ctlById[x.control_id], d = L && L.exdoc[x.id]; return [ref, c ? c.ref : '', x.test_performed, x.exception_detail, x.mgmt_response, d ? d.root_cause : '', d ? d.severity : '', d ? d.impact : '', d ? d.compensating : '', d ? d.procedures : ''].concat(withQuotes ? [x.page || '', x.quote || ''] : [x.page || '']); })) });
    sheets.push({ name: 'Bridge letters', rows: [['Report', 'Bridge letter needed', 'Gap limit', 'Successful bridge', 'Letter file', 'Attached']].concat((() => { const lt = b.docs.filter(d => d.kind === 'bridge_letter'), base = [ref, b.r.bridge_needed === null || b.r.bridge_needed === undefined ? 'Not determined' : b.r.bridge_needed ? 'Yes' : 'No', (b.r.bridge_limit_value || 3) + ' ' + (b.r.bridge_limit_unit === 'days' ? 'days' : 'months'), b.r.bridge_ok ? 'Yes' : 'No']; return lt.length ? lt.map(d => base.concat([d.name, dstr(d.uploaded_at) || ''])) : [base.concat(['', ''])]; })()) });
    const org = b.org;
    sheets.push({ name: 'Contacts', rows: [['Report', 'First name', 'Last name', 'Company', 'Department', 'Email', 'Secondary email', 'Phone', 'Relationship owner']].concat((org ? org.contacts || [] : []).map(c => [ref, c.firstName || c.name || '', c.lastName || '', c.company || '', c.department || '', c.email || '', c.email2 || '', c.phone || '', c.owner ? 'Yes' : ''])).concat([[ref, 'How the report was received', b.r.received_how || '']]) });
    sheets.push({ name: 'Source references', rows: [['Report', 'Kind', 'Ref', 'Text'].concat(srcH)].concat(b.items.filter(i => i.page || i.quote).map(i => [ref, i.kind, i.ref, (i.title || i.body || '').slice(0, 300)].concat(src(i)))) });
    { const sv = await reportSignoffView(t, b.r.id);
      sheets.push({ name: 'Sign-off checklist', rows: [['Report', 'Item', 'Title', 'Evidence', 'Conclusion', 'Comment', 'Signed off by', 'Signed off at']].concat(sv.items.map(i => [ref, i.key, i.title, i.evidence.join(' | '), i.conclusion.replace(/_/g, ' '), i.comment, i.signedBy, i.signedAt ? new Date(i.signedAt).toISOString() : ''])) }); }
    sheets.push({ name: 'Export details', rows: [['Exported by', A(req)], ['Exported at', new Date().toISOString()], ['Report', ref], ['Audit link', link ? link.audit_name + ' · ' + link.purpose : 'none'], ['Includes proposals', withProposals ? 'Yes' : 'No'], ['Includes quoted passages', withQuotes ? 'Yes' : 'No'], ['Note', 'Confidential. Contains information from a service organization report subject to its confidentiality terms. NDA status: ' + (org && org.nda_status ? org.nda_status.replace('_', ' ') : 'not recorded') + '.']] });
    await logEvent(t, r.id, link ? link.id : null, A(req), 'export', { proposals: withProposals, quotes: withQuotes }, req);
    res.json({ fileName: ref + '_' + safeName(r.org_name).replace(/\s+/g, '-') + (link ? '_' + safeName(link.audit_name).replace(/\s+/g, '-') + '-' + link.purpose.replace(/\s+/g, '') : '') + '_analysis.xlsx', sheets });
  }));
  S.get('/reports/:id/events', wrap(async (req, res) => {
    const t = T(req), { b } = await getBundle(t, req.params.id);
    const { rows } = await pool.query(`SELECT actor, action, detail, at FROM soc_events WHERE tenant_id=$1 AND report_id=$2 ORDER BY at DESC LIMIT 300`, [t, b.r.id]); res.json({ events: rows });
  }));

  app.use('/api/soc', S);
  console.log('[SOC] enabled');
  module.exports._internals = { facts, signoffItems, tokens, similarity }; // for tests
};

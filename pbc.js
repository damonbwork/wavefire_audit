/**
 * WaveFire Audit — Document request (PBC) module.
 *
 * Mounted from server.js with a single call:
 *     require('./pbc')({ app, pool, express, multer, crypto, path, fail, DEFAULT_TENANT_ID,
 *                        uploadFileToStorage, verifyFileInStorage, getFileFromStorage, deleteFileFromStorage,
 *                        STORAGE_CONFIGURED });
 *
 * Off by default. Set PBC_ENABLED=true in the environment to turn on the migrations and routes.
 * Migrations are additive only (CREATE TABLE / INDEX IF NOT EXISTS), every table is prefixed pbc_,
 * and nothing references an existing table with a foreign key.
 *
 * Two surfaces:
 *   /api/pbc/*            auditor API. Sits behind the app's existing session + tenant middleware.
 *   /pbc/:token           recipient portal page (own HTML, strict CSP, no access to the app session).
 *   /pbc-portal/api/*     recipient portal API. Public path (the main auth middleware only gates /api/*);
 *                         protected by its own link token + passcode + portal session.
 */
'use strict';

module.exports = function mountPbc(ctx) {
  const { app, pool, express, multer, crypto, path, fail, DEFAULT_TENANT_ID } = ctx;
  const ENABLED = String(process.env.PBC_ENABLED || '').toLowerCase() === 'true';

  // Always answer the status probe so the UI can hide the feature cleanly when off.
  app.get('/api/pbc/status', (req, res) => res.json({ enabled: ENABLED && !!pool, storage: !!ctx.STORAGE_CONFIGURED, contributor: !!(req.currentUser && req.currentUser.role === 'contributor' && !req.currentUser.is_superadmin) }));
  if (!ENABLED) { console.log('[PBC] disabled (set PBC_ENABLED=true to enable)'); return; }
  if (!pool) { console.error('[PBC] enabled but no database — not mounting'); return; }

  // ───────────────────────── Constants ─────────────────────────
  const LINK_DEFAULT_DAYS = 14;
  const PORTAL_SESSION_HOURS = 8;
  const MAX_FILES_PER_ITEM = 25;
  const MAX_FILE_BYTES = 30 * 1024 * 1024;
  const BLOCKED_EXT = new Set(['exe','dll','bat','cmd','com','scr','msi','ps1','psm1','vbs','vbe','js','jse','jar','sh','lnk','iso','dmg','apk','app','hta','reg','cpl','wsf','pif','msp','gadget','svg','html','htm','xhtml']);
  const MAGIC = { pdf: [[0x25,0x50,0x44,0x46]], png: [[0x89,0x50,0x4e,0x47]], jpg: [[0xff,0xd8,0xff]], jpeg: [[0xff,0xd8,0xff]], gif: [[0x47,0x49,0x46,0x38]],
    docx: [[0x50,0x4b]], xlsx: [[0x50,0x4b]], pptx: [[0x50,0x4b]], zip: [[0x50,0x4b]], xlsm: [[0x50,0x4b]],
    doc: [[0xd0,0xcf,0x11,0xe0]], xls: [[0xd0,0xcf,0x11,0xe0]], ppt: [[0xd0,0xcf,0x11,0xe0]] };
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_FILE_BYTES, files: 5 } });

  // ───────────────────────── Helpers ─────────────────────────
  const sha256 = b => crypto.createHash('sha256').update(b).digest('hex');
  const newToken = () => crypto.randomBytes(32).toString('base64url');
  const hashToken = t => sha256('pbc-token:' + t);
  const hashSession = t => sha256('pbc-session:' + t);
  function hashPasscode(pass, salt) { salt = salt || crypto.randomBytes(16).toString('hex'); return salt + ':' + crypto.scryptSync(String(pass), salt, 32).toString('hex'); }
  function checkPasscode(pass, stored) {
    if (!stored || !stored.includes(':')) return false;
    const [salt, h] = stored.split(':');
    const test = crypto.scryptSync(String(pass), salt, 32);
    const known = Buffer.from(h, 'hex');
    return known.length === test.length && crypto.timingSafeEqual(known, test);
  }
  function genPasscode() { // 8 chars, no look-alikes
    const al = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; let s = '';
    for (const b of crypto.randomBytes(8)) s += al[b % al.length];
    return s.slice(0, 4) + '-' + s.slice(4);
  }
  const s = (v, max = 2000) => (v === undefined || v === null) ? '' : String(v).slice(0, max);
  // pg returns DATE columns as JS Dates at local midnight; always send/receive plain YYYY-MM-DD.
  const dstr = v => { if (!v) return null; if (v instanceof Date) return v.getFullYear() + '-' + String(v.getMonth() + 1).padStart(2, '0') + '-' + String(v.getDate()).padStart(2, '0'); return String(v).slice(0, 10); };
  const isDate = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
  const userName = u => ((u.first_name || '') + ' ' + (u.last_name || '')).trim() || u.email || 'Unknown';
  const clientIp = req => req.ip || (req.socket && req.socket.remoteAddress) || '';
  const extOf = n => ((String(n).match(/\.([A-Za-z0-9]+)$/) || [])[1] || '').toLowerCase();
  const safeName = n => s(n, 255).replace(/[\u0000-\u001f\u007f"\\\/:*?<>|]+/g, '_').trim() || 'file';
  const validTags = t => {
    const out = {};
    for (const k of ['controls', 'workpapers', 'risks', 'objectives', 'entities', 'fs_accounts']) {
      out[k] = Array.isArray(t && t[k]) ? t[k].map(x => s(x, 200)).filter(Boolean).slice(0, 200) : [];
    }
    return out;
  };

  async function logEvent(tenant, listId, itemId, actorType, actor, action, detail, req) {
    try {
      await pool.query(
        `INSERT INTO pbc_events (tenant_id, list_id, item_id, actor_type, actor, action, detail, ip) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [tenant, listId || null, itemId || null, actorType, s(actor, 200), action, JSON.stringify(detail || {}), req ? clientIp(req) : '']);
    } catch (e) { console.error('[PBC] event log failed:', e.message); }
  }

  // Simple in-memory rate limiter for the public portal.
  const _hits = new Map();
  function rateLimit(name, max, windowMs) {
    return (req, res, next) => {
      const key = name + '|' + clientIp(req); const now = Date.now();
      const arr = (_hits.get(key) || []).filter(t => now - t < windowMs);
      if (arr.length >= max) { res.setHeader('Retry-After', Math.ceil(windowMs / 1000)); return res.status(429).json({ error: 'Too many requests. Please wait and try again.' }); }
      arr.push(now); _hits.set(key, arr); next();
    };
  }
  setInterval(() => { const now = Date.now(); for (const [k, v] of _hits) { const l = v.filter(t => now - t < 3600e3); if (l.length) _hits.set(k, l); else _hits.delete(k); } }, 600e3).unref();

  // ───────────────────────── Migrations (additive only) ─────────────────────────
  async function migrate() {
    const stmts = [
      `CREATE TABLE IF NOT EXISTS pbc_counters (
         tenant_id TEXT PRIMARY KEY, next_request_no INTEGER NOT NULL DEFAULT 1001, next_list_no INTEGER NOT NULL DEFAULT 1)`,
      `CREATE TABLE IF NOT EXISTS pbc_lists (
         id UUID PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id TEXT NOT NULL, list_no TEXT NOT NULL, name TEXT NOT NULL DEFAULT '',
         round TEXT DEFAULT '', source TEXT DEFAULT 'manual', prior_list_id UUID, status TEXT NOT NULL DEFAULT 'draft',
         issued_at TIMESTAMPTZ, list_date DATE, notes TEXT DEFAULT '', allow_delegation BOOLEAN NOT NULL DEFAULT true,
         created_by TEXT DEFAULT '', created_by_id TEXT DEFAULT '', archived BOOLEAN NOT NULL DEFAULT false,
         created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), UNIQUE (tenant_id, list_no))`,
      `CREATE INDEX IF NOT EXISTS pbc_lists_tenant_idx ON pbc_lists (tenant_id, archived, status)`,
      `ALTER TABLE pbc_lists ADD COLUMN IF NOT EXISTS sync_controls BOOLEAN NOT NULL DEFAULT false`,
      `CREATE TABLE IF NOT EXISTS pbc_list_audits (
         list_id UUID NOT NULL, tenant_id TEXT NOT NULL, audit_name TEXT NOT NULL, confirmed_by TEXT DEFAULT '', PRIMARY KEY (list_id, audit_name))`,
      // One generic tag table in place of the plan's separate per-kind tables (control, workpaper, round, FS item, entity, person).
      `CREATE TABLE IF NOT EXISTS pbc_list_tags (
         list_id UUID NOT NULL, tenant_id TEXT NOT NULL, kind TEXT NOT NULL, value TEXT NOT NULL, source TEXT DEFAULT 'manual', PRIMARY KEY (list_id, kind, value))`,
      `CREATE TABLE IF NOT EXISTS pbc_items (
         id UUID PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id TEXT NOT NULL, list_id UUID NOT NULL,
         request_no INTEGER NOT NULL, request_id TEXT NOT NULL, short_description TEXT NOT NULL DEFAULT '', long_description TEXT DEFAULT '',
         type TEXT NOT NULL DEFAULT 'document', files_required BOOLEAN NOT NULL DEFAULT true, due_date DATE, sort_order INTEGER DEFAULT 0,
         tags JSONB NOT NULL DEFAULT '{}', params JSONB NOT NULL DEFAULT '[]',
         issued BOOLEAN NOT NULL DEFAULT false, withdrawn BOOLEAN NOT NULL DEFAULT false, withdrawn_reason TEXT DEFAULT '', changed_after_issue BOOLEAN NOT NULL DEFAULT false,
         source_item_id UUID,
         response TEXT DEFAULT '', response_by TEXT DEFAULT '', response_at TIMESTAMPTZ,
         submit_state TEXT NOT NULL DEFAULT 'not_started', submitted_by TEXT DEFAULT '', submitted_at TIMESTAMPTZ,
         review_state TEXT NOT NULL DEFAULT 'none', review_note TEXT DEFAULT '', reviewed_by TEXT DEFAULT '', reviewed_at TIMESTAMPTZ,
         created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), UNIQUE (tenant_id, request_no))`,
      `CREATE INDEX IF NOT EXISTS pbc_items_list_idx ON pbc_items (list_id)`,
      `CREATE INDEX IF NOT EXISTS pbc_items_source_idx ON pbc_items (source_item_id)`,
      `CREATE TABLE IF NOT EXISTS pbc_recipients (
         id UUID PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', email TEXT DEFAULT '', org TEXT DEFAULT '',
         kind TEXT DEFAULT 'other', linked_control TEXT DEFAULT '', created_by TEXT DEFAULT '', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
      `CREATE INDEX IF NOT EXISTS pbc_recipients_tenant_idx ON pbc_recipients (tenant_id)`,
      `CREATE TABLE IF NOT EXISTS pbc_assignments (
         item_id UUID NOT NULL, recipient_id UUID NOT NULL, tenant_id TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'owner',
         delegated_from UUID, mode TEXT DEFAULT '', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY (item_id, recipient_id))`,
      `CREATE INDEX IF NOT EXISTS pbc_assign_recipient_idx ON pbc_assignments (recipient_id)`,
      `CREATE TABLE IF NOT EXISTS pbc_links (
         id UUID PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id TEXT NOT NULL, list_id UUID NOT NULL, recipient_id UUID NOT NULL,
         token_hash TEXT NOT NULL UNIQUE, passcode_hash TEXT NOT NULL, expires_at TIMESTAMPTZ NOT NULL, revoked_at TIMESTAMPTZ,
         first_used_at TIMESTAMPTZ, bound_name TEXT DEFAULT '', last_used_at TIMESTAMPTZ, failed_attempts INTEGER NOT NULL DEFAULT 0, locked_until TIMESTAMPTZ,
         created_by TEXT DEFAULT '', created_via TEXT DEFAULT 'auditor', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
      `CREATE TABLE IF NOT EXISTS pbc_portal_sessions (
         id UUID PRIMARY KEY DEFAULT gen_random_uuid(), link_id UUID NOT NULL, token_hash TEXT NOT NULL UNIQUE, device_hash TEXT DEFAULT '',
         expires_at TIMESTAMPTZ NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
      `CREATE TABLE IF NOT EXISTS pbc_documents (
         id UUID PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id TEXT NOT NULL, list_id UUID, storage_key TEXT NOT NULL,
         original_name TEXT NOT NULL, size BIGINT NOT NULL DEFAULT 0, sha256 TEXT NOT NULL DEFAULT '', mime TEXT DEFAULT '',
         scan_status TEXT NOT NULL DEFAULT 'not_scanned', role TEXT NOT NULL DEFAULT 'evidence', origin TEXT NOT NULL DEFAULT 'portal_upload',
         uploader_name TEXT NOT NULL DEFAULT '', uploader_type TEXT NOT NULL DEFAULT 'recipient', uploader_id TEXT DEFAULT '', received_from TEXT DEFAULT '', uploaded_via TEXT DEFAULT '',
         uploaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), round TEXT DEFAULT '')`,
      `CREATE INDEX IF NOT EXISTS pbc_documents_list_idx ON pbc_documents (list_id)`,
      `CREATE TABLE IF NOT EXISTS pbc_submissions (
         id UUID PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id TEXT NOT NULL, item_id UUID NOT NULL, document_id UUID NOT NULL, list_id UUID NOT NULL,
         recipient_id UUID, submitted_by TEXT DEFAULT '', reused_from_document_id UUID, state TEXT NOT NULL DEFAULT 'submitted',
         checkin_state TEXT NOT NULL DEFAULT 'pending', checklist JSONB DEFAULT '{}', exceptions TEXT DEFAULT '', checked_by TEXT DEFAULT '', checked_at TIMESTAMPTZ,
         removed_at TIMESTAMPTZ, removed_by TEXT DEFAULT '', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
      `CREATE INDEX IF NOT EXISTS pbc_sub_item_idx ON pbc_submissions (item_id)`,
      `CREATE TABLE IF NOT EXISTS pbc_reference_docs (
         item_id UUID NOT NULL, document_id UUID NOT NULL, tenant_id TEXT NOT NULL, label TEXT NOT NULL DEFAULT 'sample document',
         shared_with_recipient BOOLEAN NOT NULL DEFAULT false, PRIMARY KEY (item_id, document_id))`,
      `CREATE TABLE IF NOT EXISTS pbc_comments (
         id UUID PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id TEXT NOT NULL, item_id UUID NOT NULL, list_id UUID NOT NULL,
         author TEXT NOT NULL DEFAULT '', author_type TEXT NOT NULL DEFAULT 'auditor', kind TEXT NOT NULL DEFAULT 'note', body TEXT NOT NULL DEFAULT '',
         audience TEXT NOT NULL DEFAULT 'recipient', state TEXT NOT NULL DEFAULT 'open', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
      `CREATE INDEX IF NOT EXISTS pbc_comments_item_idx ON pbc_comments (item_id)`,
      `CREATE TABLE IF NOT EXISTS pbc_events (
         id BIGSERIAL PRIMARY KEY, tenant_id TEXT NOT NULL, list_id UUID, item_id UUID, actor_type TEXT, actor TEXT, action TEXT NOT NULL,
         detail JSONB DEFAULT '{}', ip TEXT DEFAULT '', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
      `CREATE INDEX IF NOT EXISTS pbc_events_list_idx ON pbc_events (list_id, created_at DESC)`,
      `CREATE TABLE IF NOT EXISTS pbc_download_tickets (
         ticket_hash TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, document_id UUID NOT NULL, link_id UUID NOT NULL, expires_at TIMESTAMPTZ NOT NULL, used_at TIMESTAMPTZ)`,
      // Contributor login accounts: a recipient can be linked to a real user (users.user_id, stored as text, no FK).
      `ALTER TABLE pbc_recipients ADD COLUMN IF NOT EXISTS user_id TEXT`,
      `CREATE INDEX IF NOT EXISTS pbc_recipients_user_idx ON pbc_recipients (tenant_id, user_id)`,
      `ALTER TABLE pbc_download_tickets ALTER COLUMN link_id DROP NOT NULL`,
      `ALTER TABLE pbc_download_tickets ADD COLUMN IF NOT EXISTS actor TEXT`,
    ];
    for (const sql of stmts) {
      try { await pool.query(sql); } catch (e) { console.error('[PBC] migration statement failed:', e.message, '\n', sql.slice(0, 120)); throw e; }
    }
    console.log('[PBC] tables ready');
  }
  const ready = migrate().catch(e => { console.error('[PBC] migrations FAILED — feature routes will return 503:', e.message); return Promise.reject(e); });
  let _ready = false; ready.then(() => { _ready = true; }).catch(() => {});
  const gate = (req, res, next) => _ready ? next() : res.status(503).json({ error: 'Document requests are still starting up or failed to initialise. Check the server log.' });

  // ───────────────────────── Shared data builders ─────────────────────────
  function derivedStatus(it, hasActiveFiles) {
    if (it.withdrawn) return 'withdrawn';
    if (it.review_state === 'accepted') return 'accepted';
    if (it.review_state === 'rejected') return 'rejected';
    if (it.submit_state === 'submitted') return 'received';
    if (hasActiveFiles || (it.response || '').trim() || it.submit_state === 'in_progress') return 'in progress';
    return 'outstanding';
  }
  const docPublic = d => ({ id: d.id, name: d.original_name, size: Number(d.size), mime: d.mime, uploadedAt: d.uploaded_at, uploader: d.uploader_name, uploaderType: d.uploader_type, origin: d.origin, role: d.role, scan: d.scan_status, receivedFrom: d.received_from || '', via: d.uploaded_via || '' });

  async function listAudits(tenant, listIds) {
    if (!listIds.length) return {};
    const { rows } = await pool.query(`SELECT list_id, audit_name FROM pbc_list_audits WHERE tenant_id=$1 AND list_id = ANY($2::uuid[])`, [tenant, listIds]);
    const m = {}; rows.forEach(r => (m[r.list_id] = m[r.list_id] || []).push(r.audit_name)); return m;
  }
  async function listTags(tenant, listIds) {
    if (!listIds.length) return {};
    const { rows } = await pool.query(`SELECT list_id, kind, value FROM pbc_list_tags WHERE tenant_id=$1 AND list_id = ANY($2::uuid[])`, [tenant, listIds]);
    const m = {}; rows.forEach(r => { const o = (m[r.list_id] = m[r.list_id] || {}); (o[r.kind] = o[r.kind] || []).push(r.value); });
    // Lists that keep their internal controls in sync show the controls linked to their audits right now, not a stored copy.
    const sy = await pool.query(`SELECT id FROM pbc_lists WHERE tenant_id=$1 AND sync_controls AND id = ANY($2::uuid[])`, [tenant, listIds]);
    if (sy.rows.length) {
      const ids = sy.rows.map(r => r.id), au = await listAudits(tenant, ids);
      for (const id of ids) { const o = (m[id] = m[id] || {}); const c = await auditControlLabels(tenant, au[id] || []); if (c.length) o.control = c; else delete o.control; }
    }
    return m;
  }
  // Internal controls linked to the given audits (any workpaper in the audit), as the same "ID — name" labels the pickers use.
  async function auditControlLabels(tenant, audits) {
    const names = [...new Set((audits || []).map(x => s(x, 300)).filter(Boolean))]; if (!names.length) return [];
    try {
      const r = await pool.query(
        `SELECT DISTINCT c AS cid FROM workpapers w, jsonb_array_elements_text(CASE WHEN jsonb_typeof(w.linked_controls)='array' THEN w.linked_controls ELSE '[]'::jsonb END) AS c
         WHERE w.tenant_id=$1 AND w.audit_name = ANY($2::text[])`, [tenant, names]);
      const ids = r.rows.map(x => s(x.cid, 200)).filter(Boolean); if (!ids.length) return [];
      const nm = {}; (await pool.query(`SELECT id, name FROM controls WHERE tenant_id=$1 AND id = ANY($2::text[])`, [tenant, ids])).rows.forEach(c => { nm[c.id] = c.name; });
      return ids.sort().map(id => id + (nm[id] ? ' — ' + nm[id] : ''));
    } catch (e) { console.error('[PBC] audit controls lookup failed:', e.message); return []; }
  }
  async function setListAudits(tenant, listId, audits, who) {
    await pool.query(`DELETE FROM pbc_list_audits WHERE tenant_id=$1 AND list_id=$2`, [tenant, listId]);
    for (const a of [...new Set((audits || []).map(x => s(x, 300)).filter(Boolean))]) {
      await pool.query(`INSERT INTO pbc_list_audits (list_id, tenant_id, audit_name, confirmed_by) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [listId, tenant, a, who]);
    }
  }
  async function setListTags(tenant, listId, tags, skipControl) {
    await pool.query(`DELETE FROM pbc_list_tags WHERE tenant_id=$1 AND list_id=$2 AND ($3::boolean = false OR kind <> 'control')`, [tenant, listId, !!skipControl]);
    for (const [kind, vals] of Object.entries(tags || {})) {
      if (skipControl && kind === 'control') continue;
      if (!['control', 'workpaper', 'round', 'fs_account', 'entity', 'person'].includes(kind)) continue;
      for (const v of [...new Set((vals || []).map(x => s(x, 300)).filter(Boolean))]) {
        await pool.query(`INSERT INTO pbc_list_tags (list_id, tenant_id, kind, value) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [listId, tenant, kind, v]);
      }
    }
  }
  async function reserveRequestNos(tenant, n) {
    const { rows } = await pool.query(
      `INSERT INTO pbc_counters (tenant_id, next_request_no) VALUES ($1, 1001 + $2) ON CONFLICT (tenant_id) DO UPDATE SET next_request_no = pbc_counters.next_request_no + $2 RETURNING next_request_no`, [tenant, n]);
    const end = rows[0].next_request_no; return end - n; // first number reserved
  }
  async function nextListNo(tenant) {
    const { rows } = await pool.query(
      `INSERT INTO pbc_counters (tenant_id, next_list_no) VALUES ($1, 2) ON CONFLICT (tenant_id) DO UPDATE SET next_list_no = pbc_counters.next_list_no + 1 RETURNING next_list_no`, [tenant]);
    return 'RL-' + String(rows[0].next_list_no - 1).padStart(4, '0');
  }
  async function getList(tenant, id) {
    if (!/^[0-9a-f-]{36}$/i.test(String(id))) return null;
    const { rows } = await pool.query(`SELECT * FROM pbc_lists WHERE tenant_id=$1 AND id=$2`, [tenant, id]);
    return rows[0] || null;
  }
  async function getItem(tenant, id) {
    if (!/^[0-9a-f-]{36}$/i.test(String(id))) return null;
    const { rows } = await pool.query(`SELECT * FROM pbc_items WHERE tenant_id=$1 AND id=$2`, [tenant, id]);
    return rows[0] || null;
  }

  // Store an uploaded file: validate, hash, put in object storage, verify, register.
  async function storeFile(tenant, listId, file, meta) {
    if (!ctx.STORAGE_CONFIGURED) { const e = new Error('File storage is not configured on the server.'); e.status = 503; throw e; }
    if (!file || !file.buffer || !file.buffer.length) { const e = new Error('The file is empty.'); e.status = 400; throw e; }
    const name = safeName(file.originalname || 'file');
    const ext = extOf(name);
    if (BLOCKED_EXT.has(ext)) { const e = new Error(`Files of type .${ext} are not accepted.`); e.status = 400; throw e; }
    const sig = MAGIC[ext];
    if (sig && !sig.some(m => m.every((b, i) => file.buffer[i] === b))) { const e = new Error(`The file does not look like a real .${ext} file.`); e.status = 400; throw e; }
    const key = `pbc/${tenant}/${listId || 'none'}/${crypto.randomUUID()}${ext ? '.' + ext : ''}`;
    await ctx.uploadFileToStorage(key, file.buffer, 'application/octet-stream');
    await ctx.verifyFileInStorage(key, file.buffer.length);
    const { rows } = await pool.query(
      `INSERT INTO pbc_documents (tenant_id, list_id, storage_key, original_name, size, sha256, mime, scan_status, role, origin, uploader_name, uploader_type, uploader_id, received_from, uploaded_via, round)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'not_scanned',$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *`,
      [tenant, listId || null, key, name, file.buffer.length, sha256(file.buffer), s(file.mimetype, 100), meta.role || 'evidence', meta.origin, meta.uploaderName, meta.uploaderType, meta.uploaderId || '', meta.receivedFrom || '', meta.via || '', meta.round || '']);
    return rows[0];
  }
  function streamDoc(res, doc, inline) {
    return ctx.getFileFromStorage(doc.storage_key).then(obj => {
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(doc.original_name)}`);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'no-store');
      if (obj.ContentLength) res.setHeader('Content-Length', String(obj.ContentLength));
      obj.Body.on('error', () => res.destroy());
      obj.Body.pipe(res);
    });
  }

  // ═════════════════════════════ AUDITOR API ═════════════════════════════
  const A = express.Router();
  A.use(gate);
  // Contributor accounts never reach the auditor API (they only get /api/pbc/my/*, served by router C).
  A.use((req, res, next) => (req.currentUser && req.currentUser.role === 'contributor' && !req.currentUser.is_superadmin) ? res.status(403).json({ error: 'Your account can only use Audit Requests as a contributor.' }) : next());

  // ── Lists: manager ──
  A.get('/lists', async (req, res) => {
    try {
      const t = req.currentTenantId;
      const { status = 'open', q = '', audit = '', workpaper = '', entity = '', fs_account = '', control = '' } = req.query;
      const { rows } = await pool.query(`SELECT * FROM pbc_lists WHERE tenant_id=$1 AND archived=false ORDER BY created_at DESC LIMIT 1000`, [t]);
      const ids = rows.map(r => r.id);
      const [au, tg] = [await listAudits(t, ids), await listTags(t, ids)];
      const cnt = {};
      if (ids.length) {
        const c = await pool.query(`SELECT list_id, COUNT(*) FILTER (WHERE NOT withdrawn) AS total,
            COUNT(*) FILTER (WHERE NOT withdrawn AND review_state <> 'accepted') AS open,
            COUNT(*) FILTER (WHERE NOT withdrawn AND submit_state='submitted' AND review_state='none') AS to_review
          FROM pbc_items WHERE tenant_id=$1 AND list_id = ANY($2::uuid[]) GROUP BY list_id`, [t, ids]);
        c.rows.forEach(r => { cnt[r.list_id] = { total: +r.total, open: +r.open, toReview: +r.to_review }; });
      }
      const itemHit = {}; // text search in item text
      if (q && ids.length) {
        const h = await pool.query(`SELECT DISTINCT list_id FROM pbc_items WHERE tenant_id=$1 AND (short_description ILIKE $2 OR long_description ILIKE $2 OR request_id ILIKE $2)`, [t, '%' + q + '%']);
        h.rows.forEach(r => { itemHit[r.list_id] = true; });
      }
      const ql = String(q).toLowerCase().replace(/^(pbc|document request)\b/, '').trim();
      let out = rows.map(r => ({
        id: r.id, listNo: r.list_no, name: r.name, createdAt: r.created_at, createdBy: r.created_by, status: r.status, round: r.round, listDate: dstr(r.list_date),
        audits: au[r.id] || [], syncControls: !!r.sync_controls, tags: tg[r.id] || {}, requests: (cnt[r.id] || {}).total || 0, open: (cnt[r.id] || {}).open || 0, toReview: (cnt[r.id] || {}).toReview || 0,
      }));
      if (status === 'open') out = out.filter(l => l.status !== 'closed');
      else if (status === 'closed') out = out.filter(l => l.status === 'closed');
      if (audit) out = out.filter(l => l.audits.includes(audit));
      if (workpaper) out = out.filter(l => (l.tags.workpaper || []).includes(workpaper));
      if (entity) out = out.filter(l => (l.tags.entity || []).includes(entity));
      if (fs_account) out = out.filter(l => (l.tags.fs_account || []).includes(fs_account));
      if (control) out = out.filter(l => (l.tags.control || []).includes(control));
      if (q) out = out.filter(l => itemHit[l.id] || l.name.toLowerCase().includes(ql) || l.listNo.toLowerCase().includes(ql) || l.audits.some(a => a.toLowerCase().includes(ql)));
      res.json({ lists: out });
    } catch (e) { return fail(res, e, 'pbc'); }
  });

  A.post('/lists', async (req, res) => {
    try {
      const t = req.currentTenantId, b = req.body || {}, who = userName(req.currentUser);
      const name = s(b.name, 300).trim(); if (!name) return res.status(400).json({ error: 'A request list needs a name.' });
      const listNo = await nextListNo(t);
      const { rows } = await pool.query(
        `INSERT INTO pbc_lists (tenant_id, list_no, name, round, source, prior_list_id, list_date, notes, created_by, created_by_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
        [t, listNo, name, s(b.round, 40), ['manual', 'import', 'rollforward'].includes(b.source) ? b.source : 'manual', null, isDate(b.listDate) ? b.listDate : null, s(b.notes, 4000), who, String(req.currentUser.user_id)]);
      const list = rows[0];
      await setListAudits(t, list.id, b.audits, who);
      const syncNew = b.syncControls === true && (await listAudits(t, [list.id]))[list.id];
      if (syncNew) await pool.query(`UPDATE pbc_lists SET sync_controls=true WHERE tenant_id=$1 AND id=$2`, [t, list.id]);
      await setListTags(t, list.id, b.tags, !!syncNew);
      await logEvent(t, list.id, null, 'auditor', who, 'list_created', { listNo, name }, req);
      res.json({ id: list.id, listNo });
    } catch (e) { return fail(res, e, 'pbc'); }
  });

  A.post('/audit-controls', async (req, res) => {
    try { const b = req.body || {}; res.json({ controls: await auditControlLabels(req.currentTenantId, Array.isArray(b.audits) ? b.audits.slice(0, 200) : []) }); }
    catch (e) { return fail(res, e, 'pbc'); }
  });

  A.get('/lists/:id', async (req, res) => {
    try {
      const t = req.currentTenantId; const list = await getList(t, req.params.id);
      if (!list) return res.status(404).json({ error: 'Request list not found.' });
      const [au, tg] = [await listAudits(t, [list.id]), await listTags(t, [list.id])];
      const items = (await pool.query(`SELECT * FROM pbc_items WHERE tenant_id=$1 AND list_id=$2 ORDER BY sort_order, request_no`, [t, list.id])).rows;
      const asg = (await pool.query(
        `SELECT a.item_id, a.role, a.delegated_from, a.mode, r.id AS rid, r.name, r.email, r.org, r.kind, (r.user_id IS NOT NULL) AS account FROM pbc_assignments a JOIN pbc_recipients r ON r.id=a.recipient_id
         WHERE a.tenant_id=$1 AND a.item_id = ANY($2::uuid[])`, [t, items.map(i => i.id)])).rows;
      const subs = (await pool.query(
        `SELECT s.*, d.original_name, d.size, d.mime, d.uploaded_at, d.uploader_name, d.uploader_type, d.origin, d.role AS drole, d.scan_status, d.received_from, d.uploaded_via
         FROM pbc_submissions s JOIN pbc_documents d ON d.id=s.document_id WHERE s.tenant_id=$1 AND s.list_id=$2 AND s.removed_at IS NULL ORDER BY s.created_at`, [t, list.id])).rows;
      const refs = (await pool.query(
        `SELECT rd.item_id, rd.label, rd.shared_with_recipient, d.* FROM pbc_reference_docs rd JOIN pbc_documents d ON d.id=rd.document_id WHERE rd.tenant_id=$1 AND rd.item_id = ANY($2::uuid[])`, [t, items.map(i => i.id)])).rows;
      const comments = (await pool.query(`SELECT item_id, COUNT(*) FILTER (WHERE state='open' AND author_type='recipient') AS open_q FROM pbc_comments WHERE tenant_id=$1 AND list_id=$2 GROUP BY item_id`, [t, list.id])).rows;
      const openQ = {}; comments.forEach(c => { openQ[c.item_id] = +c.open_q; });
      const outItems = items.map(it => {
        const files = subs.filter(x => x.item_id === it.id).map(x => ({
          submissionId: x.id, documentId: x.document_id, name: x.original_name, size: Number(x.size), mime: x.mime, uploadedAt: x.uploaded_at, uploader: x.uploader_name,
          uploaderType: x.uploader_type, origin: x.origin, checkin: x.checkin_state, exceptions: x.exceptions, checkedBy: x.checked_by, checkedAt: x.checked_at, reused: !!x.reused_from_document_id, scan: x.scan_status,
        }));
        return {
          id: it.id, requestId: it.request_id, requestNo: it.request_no, short: it.short_description, long: it.long_description, type: it.type, filesRequired: it.files_required, due: dstr(it.due_date),
          tags: it.tags || {}, params: it.params || [], issued: it.issued, withdrawn: it.withdrawn, withdrawnReason: it.withdrawn_reason, changedAfterIssue: it.changed_after_issue,
          response: it.response, responseBy: it.response_by, responseAt: it.response_at, submitState: it.submit_state, submittedBy: it.submitted_by, submittedAt: it.submitted_at,
          reviewState: it.review_state, reviewNote: it.review_note, reviewedBy: it.reviewed_by, reviewedAt: it.reviewed_at, sourceItemId: it.source_item_id,
          status: derivedStatus(it, files.length > 0), files, openQuestions: openQ[it.id] || 0,
          recipients: asg.filter(a => a.item_id === it.id).map(a => ({ id: a.rid, name: a.name, email: a.email, org: a.org, kind: a.kind, account: a.account, role: a.role, delegatedFrom: a.delegated_from, mode: a.mode })),
          references: refs.filter(r => r.item_id === it.id).map(r => Object.assign(docPublic(r), { label: r.label, shared: r.shared_with_recipient })),
        };
      });
      const links = (await pool.query(
        `SELECT l.id, l.recipient_id, l.expires_at, l.revoked_at, l.first_used_at, l.last_used_at, l.bound_name, l.failed_attempts, l.locked_until, l.created_at, l.created_via, r.name AS recipient_name, r.email
         FROM pbc_links l JOIN pbc_recipients r ON r.id=l.recipient_id WHERE l.tenant_id=$1 AND l.list_id=$2 ORDER BY l.created_at DESC`, [t, list.id])).rows;
      res.json({
        list: { id: list.id, listNo: list.list_no, name: list.name, createdAt: list.created_at, createdBy: list.created_by, status: list.status, round: list.round, listDate: dstr(list.list_date), notes: list.notes, issuedAt: list.issued_at, allowDelegation: list.allow_delegation, source: list.source, priorListId: list.prior_list_id,
          audits: au[list.id] || [], syncControls: !!list.sync_controls, tags: tg[list.id] || {} },
        items: outItems,
        links: links.map(l => ({ id: l.id, recipientId: l.recipient_id, recipient: l.recipient_name, email: l.email, expiresAt: l.expires_at, revokedAt: l.revoked_at, firstUsedAt: l.first_used_at, lastUsedAt: l.last_used_at, boundName: l.bound_name, failedAttempts: l.failed_attempts, lockedUntil: l.locked_until, createdAt: l.created_at, via: l.created_via })),
      });
    } catch (e) { return fail(res, e, 'pbc'); }
  });

  A.put('/lists/:id', async (req, res) => {
    try {
      const t = req.currentTenantId, b = req.body || {}, who = userName(req.currentUser);
      const list = await getList(t, req.params.id); if (!list) return res.status(404).json({ error: 'Request list not found.' });
      const sets = [], vals = [t, list.id]; const add = (c, v) => { vals.push(v); sets.push(`${c}=$${vals.length}`); };
      if (b.name !== undefined) { const n = s(b.name, 300).trim(); if (!n) return res.status(400).json({ error: 'A request list needs a name.' }); add('name', n); }
      if (b.round !== undefined) add('round', s(b.round, 40));
      if (b.notes !== undefined) add('notes', s(b.notes, 4000));
      if (b.listDate !== undefined) add('list_date', isDate(b.listDate) ? b.listDate : null);
      if (b.allowDelegation !== undefined) add('allow_delegation', !!b.allowDelegation);
      if (b.status !== undefined) { if (!['draft', 'issued', 'closed'].includes(b.status)) return res.status(400).json({ error: 'Invalid status.' }); if (b.status === 'issued') return res.status(400).json({ error: 'Use the Issue action to issue a list.' }); add('status', b.status); }
      if (sets.length) await pool.query(`UPDATE pbc_lists SET ${sets.join(',')}, updated_at=NOW() WHERE tenant_id=$1 AND id=$2`, vals);
      const wasSync = !!list.sync_controls; let sync = wasSync; if (b.syncControls !== undefined) sync = !!b.syncControls;
      const prevAudits = (await listAudits(t, [list.id]))[list.id] || [];
      if (Array.isArray(b.audits)) await setListAudits(t, list.id, b.audits, who);
      if (sync && !((await listAudits(t, [list.id]))[list.id] || []).length) sync = false; // nothing to keep in sync with
      const sentControls = b.tags && typeof b.tags === 'object' && Array.isArray(b.tags.control);
      if (wasSync && !sync && !sentControls) {
        // Turned off: the controls shown until now stay as they are.
        const frozen = await auditControlLabels(t, prevAudits);
        await pool.query(`DELETE FROM pbc_list_tags WHERE tenant_id=$1 AND list_id=$2 AND kind='control'`, [t, list.id]);
        for (const v of frozen) await pool.query(`INSERT INTO pbc_list_tags (list_id, tenant_id, kind, value) VALUES ($1,$2,'control',$3) ON CONFLICT DO NOTHING`, [list.id, t, v]);
      }
      if (b.tags && typeof b.tags === 'object') await setListTags(t, list.id, b.tags, sync);
      if (sync !== wasSync) await pool.query(`UPDATE pbc_lists SET sync_controls=$3 WHERE tenant_id=$1 AND id=$2`, [t, list.id, sync]);
      await logEvent(t, list.id, null, 'auditor', who, 'list_updated', { fields: Object.keys(b) }, req);
      res.json({ ok: true });
    } catch (e) { return fail(res, e, 'pbc'); }
  });

  A.post('/lists/:id/archive', async (req, res) => {
    try {
      const t = req.currentTenantId; const list = await getList(t, req.params.id); if (!list) return res.status(404).json({ error: 'Request list not found.' });
      await pool.query(`UPDATE pbc_lists SET archived=true, updated_at=NOW() WHERE tenant_id=$1 AND id=$2`, [t, list.id]);
      await pool.query(`UPDATE pbc_links SET revoked_at=COALESCE(revoked_at, NOW()) WHERE tenant_id=$1 AND list_id=$2`, [t, list.id]);
      await logEvent(t, list.id, null, 'auditor', userName(req.currentUser), 'list_archived', {}, req);
      res.json({ ok: true });
    } catch (e) { return fail(res, e, 'pbc'); }
  });

  // ── Items ──
  function cleanItem(b) {
    const type = ['document', 'inquiry', 'report', 'meeting'].includes(b.type) ? b.type : 'document';
    return {
      short: s(b.short, 500).trim(), long: s(b.long, 8000), type,
      filesRequired: b.filesRequired === undefined ? type === 'document' : !!b.filesRequired,
      due: isDate(b.due) ? b.due : null, tags: validTags(b.tags), params: Array.isArray(b.params) ? b.params.slice(0, 50).map(p => ({ kind: s(p.kind, 60), value: s(p.value, 500) })) : [],
    };
  }
  A.post('/lists/:id/items', async (req, res) => {
    try {
      const t = req.currentTenantId, who = userName(req.currentUser);
      const list = await getList(t, req.params.id); if (!list) return res.status(404).json({ error: 'Request list not found.' });
      const arr = (Array.isArray(req.body && req.body.items) ? req.body.items : [req.body]).slice(0, 500);
      const clean = arr.map(cleanItem); if (clean.some(c => !c.short)) return res.status(400).json({ error: 'Every request needs a short description.' });
      const first = await reserveRequestNos(t, clean.length);
      const { rows: mx } = await pool.query(`SELECT COALESCE(MAX(sort_order),0) AS m FROM pbc_items WHERE tenant_id=$1 AND list_id=$2`, [t, list.id]);
      const created = [];
      for (let i = 0; i < clean.length; i++) {
        const c = clean[i], no = first + i;
        const { rows } = await pool.query(
          `INSERT INTO pbc_items (tenant_id, list_id, request_no, request_id, short_description, long_description, type, files_required, due_date, sort_order, tags, params, changed_after_issue)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id, request_id`,
          [t, list.id, no, 'R-' + no, c.short, c.long, c.type, c.filesRequired, c.due, mx[0].m + i + 1, JSON.stringify(c.tags), JSON.stringify(c.params), list.status === 'issued']);
        created.push(rows[0]);
        if (list.status === 'issued') await pool.query(`UPDATE pbc_items SET issued=true WHERE id=$1`, [rows[0].id]);
      }
      await logEvent(t, list.id, null, 'auditor', who, 'items_added', { count: created.length, ids: created.map(c => c.request_id) }, req);
      res.json({ created });
    } catch (e) { return fail(res, e, 'pbc'); }
  });

  A.put('/items/:id', async (req, res) => {
    try {
      const t = req.currentTenantId, b = req.body || {}, who = userName(req.currentUser);
      const it = await getItem(t, req.params.id); if (!it) return res.status(404).json({ error: 'Request not found.' });
      const sets = [], vals = [t, it.id]; const add = (c, v) => { vals.push(v); sets.push(`${c}=$${vals.length}`); };
      if (b.short !== undefined) { const v = s(b.short, 500).trim(); if (!v) return res.status(400).json({ error: 'Short description is required.' }); add('short_description', v); }
      if (b.long !== undefined) add('long_description', s(b.long, 8000));
      if (b.type !== undefined && ['document', 'inquiry', 'report', 'meeting'].includes(b.type)) add('type', b.type);
      if (b.filesRequired !== undefined) add('files_required', !!b.filesRequired);
      if (b.due !== undefined) add('due_date', isDate(b.due) ? b.due : null);
      if (b.tags !== undefined) add('tags', JSON.stringify(validTags(b.tags)));
      if (b.params !== undefined && Array.isArray(b.params)) add('params', JSON.stringify(b.params.slice(0, 50).map(p => ({ kind: s(p.kind, 60), value: s(p.value, 500) }))));
      if (!sets.length) return res.json({ ok: true });
      await pool.query(`UPDATE pbc_items SET ${sets.join(',')}, changed_after_issue = (changed_after_issue OR issued), updated_at=NOW() WHERE tenant_id=$1 AND id=$2`, vals);
      await logEvent(t, it.list_id, it.id, 'auditor', who, 'item_updated', { fields: Object.keys(b), requestId: it.request_id }, req);
      res.json({ ok: true });
    } catch (e) { return fail(res, e, 'pbc'); }
  });

  A.delete('/items/:id', async (req, res) => {
    try {
      const t = req.currentTenantId; const it = await getItem(t, req.params.id); if (!it) return res.status(404).json({ error: 'Request not found.' });
      if (it.issued) return res.status(409).json({ error: 'An issued request cannot be deleted. Withdraw it instead.' });
      const sub = await pool.query(`SELECT 1 FROM pbc_submissions WHERE item_id=$1 LIMIT 1`, [it.id]);
      if (sub.rows.length) return res.status(409).json({ error: 'This request already has files. Withdraw it instead.' });
      await pool.query(`DELETE FROM pbc_assignments WHERE item_id=$1`, [it.id]);
      await pool.query(`DELETE FROM pbc_reference_docs WHERE item_id=$1`, [it.id]);
      await pool.query(`DELETE FROM pbc_comments WHERE item_id=$1`, [it.id]);
      await pool.query(`DELETE FROM pbc_items WHERE id=$1 AND tenant_id=$2`, [it.id, t]);
      await logEvent(t, it.list_id, null, 'auditor', userName(req.currentUser), 'item_deleted', { requestId: it.request_id }, req);
      res.json({ ok: true });
    } catch (e) { return fail(res, e, 'pbc'); }
  });

  A.post('/items/:id/withdraw', async (req, res) => {
    try {
      const t = req.currentTenantId; const it = await getItem(t, req.params.id); if (!it) return res.status(404).json({ error: 'Request not found.' });
      const withdraw = req.body && req.body.withdraw === false ? false : true;
      const reason = s(req.body && req.body.reason, 500).trim();
      if (withdraw && !reason) return res.status(400).json({ error: 'Give a reason for withdrawing the request.' });
      await pool.query(`UPDATE pbc_items SET withdrawn=$3, withdrawn_reason=$4, changed_after_issue=true, updated_at=NOW() WHERE tenant_id=$1 AND id=$2`, [t, it.id, withdraw, withdraw ? reason : '']);
      await logEvent(t, it.list_id, it.id, 'auditor', userName(req.currentUser), withdraw ? 'item_withdrawn' : 'item_restored', { requestId: it.request_id, reason }, req);
      res.json({ ok: true });
    } catch (e) { return fail(res, e, 'pbc'); }
  });

  // Bulk: set due date, add tag, assign, withdraw
  A.post('/lists/:id/bulk', async (req, res) => {
    try {
      const t = req.currentTenantId, b = req.body || {}, who = userName(req.currentUser);
      const list = await getList(t, req.params.id); if (!list) return res.status(404).json({ error: 'Request list not found.' });
      const ids = (Array.isArray(b.itemIds) ? b.itemIds : []).filter(x => /^[0-9a-f-]{36}$/i.test(x)).slice(0, 1000);
      if (!ids.length) return res.status(400).json({ error: 'Select at least one request.' });
      const sel = `tenant_id=$1 AND list_id=$2 AND id = ANY($3::uuid[])`;
      if (b.action === 'due') {
        if (!isDate(b.due)) return res.status(400).json({ error: 'Choose a valid date.' });
        await pool.query(`UPDATE pbc_items SET due_date=$4, changed_after_issue=(changed_after_issue OR issued), updated_at=NOW() WHERE ${sel}`, [t, list.id, ids, b.due]);
      } else if (b.action === 'tag') {
        const kind = ['controls', 'workpapers', 'risks', 'objectives', 'entities', 'fs_accounts'].includes(b.kind) ? b.kind : null; const val = s(b.value, 200).trim();
        if (!kind || !val) return res.status(400).json({ error: 'Choose a tag type and value.' });
        const { rows } = await pool.query(`SELECT id, tags FROM pbc_items WHERE ${sel}`, [t, list.id, ids]);
        for (const r of rows) { const tg = validTags(r.tags); if (!tg[kind].includes(val)) tg[kind].push(val); await pool.query(`UPDATE pbc_items SET tags=$2, updated_at=NOW() WHERE id=$1`, [r.id, JSON.stringify(tg)]); }
      } else if (b.action === 'assign') {
        const rids = (Array.isArray(b.recipientIds) ? b.recipientIds : []).filter(x => /^[0-9a-f-]{36}$/i.test(x));
        const rec = await pool.query(`SELECT id FROM pbc_recipients WHERE tenant_id=$1 AND id = ANY($2::uuid[])`, [t, rids]);
        for (const id of ids) for (const r of rec.rows) await pool.query(
          `INSERT INTO pbc_assignments (item_id, recipient_id, tenant_id, role) SELECT $1,$2,$3,'owner' WHERE EXISTS (SELECT 1 FROM pbc_items WHERE id=$1 AND tenant_id=$3 AND list_id=$4) ON CONFLICT DO NOTHING`, [id, r.id, t, list.id]);
      } else if (b.action === 'withdraw') {
        const reason = s(b.reason, 500).trim(); if (!reason) return res.status(400).json({ error: 'Give a reason for withdrawing.' });
        await pool.query(`UPDATE pbc_items SET withdrawn=true, withdrawn_reason=$4, changed_after_issue=true, updated_at=NOW() WHERE ${sel}`, [t, list.id, ids, reason]);
      } else if (b.action === 'delete') {
        const del = await pool.query(`SELECT id FROM pbc_items i WHERE ${sel} AND issued=false AND NOT EXISTS (SELECT 1 FROM pbc_submissions s WHERE s.item_id=i.id)`, [t, list.id, ids]);
        const dids = del.rows.map(r => r.id);
        await pool.query(`DELETE FROM pbc_assignments WHERE item_id = ANY($1::uuid[])`, [dids]);
        await pool.query(`DELETE FROM pbc_reference_docs WHERE item_id = ANY($1::uuid[])`, [dids]);
        await pool.query(`DELETE FROM pbc_comments WHERE item_id = ANY($1::uuid[])`, [dids]);
        await pool.query(`DELETE FROM pbc_items WHERE tenant_id=$1 AND id = ANY($2::uuid[])`, [t, dids]);
        await logEvent(t, list.id, null, 'auditor', who, 'bulk_delete', { requested: ids.length, deleted: dids.length }, req);
        return res.json({ ok: true, deleted: dids.length, skipped: ids.length - dids.length });
      } else return res.status(400).json({ error: 'Unknown bulk action.' });
      await logEvent(t, list.id, null, 'auditor', who, 'bulk_' + b.action, { count: ids.length }, req);
      res.json({ ok: true });
    } catch (e) { return fail(res, e, 'pbc'); }
  });

  // ── Recipients ──
  A.get('/recipients', async (req, res) => {
    try { const { rows } = await pool.query(`SELECT id, name, email, org, kind, linked_control, (user_id IS NOT NULL) AS account FROM pbc_recipients WHERE tenant_id=$1 ORDER BY name`, [req.currentTenantId]); res.json(rows); }
    catch (e) { return fail(res, e, 'pbc'); }
  });
  A.post('/recipients', async (req, res) => {
    try {
      const b = req.body || {}; const name = s(b.name, 200).trim(); if (!name) return res.status(400).json({ error: 'A recipient needs a name.' });
      const kind = ['control owner', 'process owner', 'other'].includes(b.kind) ? b.kind : 'other';
      const { rows } = await pool.query(`INSERT INTO pbc_recipients (tenant_id, name, email, org, kind, linked_control, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id, name, email, org, kind, linked_control`,
        [req.currentTenantId, name, s(b.email, 200).trim(), s(b.org, 200), kind, s(b.linkedControl, 200), userName(req.currentUser)]);
      res.json(rows[0]);
    } catch (e) { return fail(res, e, 'pbc'); }
  });
  A.put('/recipients/:id', async (req, res) => {
    try {
      const b = req.body || {}; const name = s(b.name, 200).trim(); if (!name) return res.status(400).json({ error: 'A recipient needs a name.' });
      await pool.query(`UPDATE pbc_recipients SET name=$3, email=$4, org=$5, kind=$6, linked_control=$7 WHERE tenant_id=$1 AND id=$2`,
        [req.currentTenantId, req.params.id, name, s(b.email, 200).trim(), s(b.org, 200), ['control owner', 'process owner', 'other'].includes(b.kind) ? b.kind : 'other', s(b.linkedControl, 200)]);
      res.json({ ok: true });
    } catch (e) { return fail(res, e, 'pbc'); }
  });
  A.post('/items/:id/assign', async (req, res) => {
    try {
      const t = req.currentTenantId; const it = await getItem(t, req.params.id); if (!it) return res.status(404).json({ error: 'Request not found.' });
      const rids = (Array.isArray(req.body && req.body.recipientIds) ? req.body.recipientIds : []).filter(x => /^[0-9a-f-]{36}$/i.test(x));
      const rec = await pool.query(`SELECT id FROM pbc_recipients WHERE tenant_id=$1 AND id = ANY($2::uuid[])`, [t, rids]);
      // Only owners are managed here; delegate rows made through the portal are kept.
      await pool.query(`DELETE FROM pbc_assignments WHERE item_id=$1 AND role='owner' AND recipient_id <> ALL($2::uuid[])`, [it.id, rec.rows.map(r => r.id)]);
      for (const r of rec.rows) await pool.query(`INSERT INTO pbc_assignments (item_id, recipient_id, tenant_id, role) VALUES ($1,$2,$3,'owner') ON CONFLICT (item_id, recipient_id) DO UPDATE SET role='owner'`, [it.id, r.id, t]);
      await logEvent(t, it.list_id, it.id, 'auditor', userName(req.currentUser), 'item_assigned', { requestId: it.request_id, recipients: rec.rows.length }, req);
      res.json({ ok: true });
    } catch (e) { return fail(res, e, 'pbc'); }
  });

  // ── Issue and links ──
  A.post('/lists/:id/issue', async (req, res) => {
    try {
      const t = req.currentTenantId, who = userName(req.currentUser);
      const list = await getList(t, req.params.id); if (!list) return res.status(404).json({ error: 'Request list not found.' });
      const n = await pool.query(`SELECT COUNT(*)::int AS c, COUNT(*) FILTER (WHERE NOT EXISTS (SELECT 1 FROM pbc_assignments a WHERE a.item_id=pbc_items.id))::int AS unassigned FROM pbc_items WHERE tenant_id=$1 AND list_id=$2 AND NOT withdrawn`, [t, list.id]);
      if (!n.rows[0].c) return res.status(409).json({ error: 'Add at least one request before issuing.' });
      await pool.query(`UPDATE pbc_items SET issued=true, updated_at=NOW() WHERE tenant_id=$1 AND list_id=$2 AND NOT withdrawn`, [t, list.id]);
      await pool.query(`UPDATE pbc_lists SET status='issued', issued_at=COALESCE(issued_at, NOW()), updated_at=NOW() WHERE tenant_id=$1 AND id=$2 AND status<>'closed'`, [t, list.id]);
      await logEvent(t, list.id, null, 'auditor', who, 'list_issued', { items: n.rows[0].c, unassigned: n.rows[0].unassigned }, req);
      res.json({ ok: true, unassigned: n.rows[0].unassigned });
    } catch (e) { return fail(res, e, 'pbc'); }
  });

  async function createLink(t, list, recipientId, days, passcode, who, via) {
    const token = newToken(); const pass = passcode || genPasscode();
    const exp = new Date(Date.now() + Math.min(Math.max(+days || LINK_DEFAULT_DAYS, 1), 90) * 86400e3);
    const { rows } = await pool.query(
      `INSERT INTO pbc_links (tenant_id, list_id, recipient_id, token_hash, passcode_hash, expires_at, created_by, created_via) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id, expires_at`,
      [t, list.id, recipientId, hashToken(token), hashPasscode(pass), exp, who, via || 'auditor']);
    return { id: rows[0].id, token, passcode: pass, expiresAt: rows[0].expires_at, path: '/pbc/' + token };
  }
  function baseUrl(req) { return (process.env.APP_BASE_URL || (req.protocol + '://' + req.get('host'))).replace(/\/+$/, ''); }

  A.post('/lists/:id/links', async (req, res) => {
    try {
      const t = req.currentTenantId, who = userName(req.currentUser), b = req.body || {};
      const list = await getList(t, req.params.id); if (!list) return res.status(404).json({ error: 'Request list not found.' });
      if (list.status === 'draft') return res.status(409).json({ error: 'Issue the list before creating links.' });
      const rec = await pool.query(`SELECT id, name FROM pbc_recipients WHERE tenant_id=$1 AND id=$2`, [t, b.recipientId]);
      if (!rec.rows.length) return res.status(404).json({ error: 'Recipient not found.' });
      const has = await pool.query(`SELECT 1 FROM pbc_assignments a JOIN pbc_items i ON i.id=a.item_id WHERE a.recipient_id=$1 AND i.list_id=$2 AND NOT i.withdrawn LIMIT 1`, [rec.rows[0].id, list.id]);
      if (!has.rows.length) return res.status(409).json({ error: 'This recipient has no requests on this list.' });
      if (b.passcode && String(b.passcode).length < 6) return res.status(400).json({ error: 'A passcode must be at least 6 characters.' });
      const link = await createLink(t, list, rec.rows[0].id, b.days, b.passcode ? String(b.passcode) : '', who, 'auditor');
      await logEvent(t, list.id, null, 'auditor', who, 'link_created', { recipient: rec.rows[0].name, linkId: link.id }, req);
      // The token and passcode are returned exactly once; only hashes are stored.
      res.json({ id: link.id, url: baseUrl(req) + link.path, passcode: link.passcode, expiresAt: link.expiresAt, recipient: rec.rows[0].name });
    } catch (e) { return fail(res, e, 'pbc'); }
  });
  A.post('/links/:id/revoke', async (req, res) => {
    try {
      const t = req.currentTenantId;
      const { rows } = await pool.query(`UPDATE pbc_links SET revoked_at=COALESCE(revoked_at, NOW()) WHERE tenant_id=$1 AND id=$2 RETURNING list_id`, [t, req.params.id]);
      if (!rows.length) return res.status(404).json({ error: 'Link not found.' });
      await pool.query(`DELETE FROM pbc_portal_sessions WHERE link_id=$1`, [req.params.id]);
      await logEvent(t, rows[0].list_id, null, 'auditor', userName(req.currentUser), 'link_revoked', { linkId: req.params.id }, req);
      res.json({ ok: true });
    } catch (e) { return fail(res, e, 'pbc'); }
  });
  A.post('/links/:id/reissue', async (req, res) => {
    try {
      const t = req.currentTenantId, who = userName(req.currentUser);
      const old = (await pool.query(`SELECT * FROM pbc_links WHERE tenant_id=$1 AND id=$2`, [t, req.params.id])).rows[0];
      if (!old) return res.status(404).json({ error: 'Link not found.' });
      const list = await getList(t, old.list_id);
      await pool.query(`UPDATE pbc_links SET revoked_at=COALESCE(revoked_at, NOW()) WHERE id=$1`, [old.id]);
      await pool.query(`DELETE FROM pbc_portal_sessions WHERE link_id=$1`, [old.id]);
      const link = await createLink(t, list, old.recipient_id, req.body && req.body.days, '', who, 'auditor');
      await logEvent(t, list.id, null, 'auditor', who, 'link_reissued', { oldLinkId: old.id, linkId: link.id }, req);
      res.json({ id: link.id, url: baseUrl(req) + link.path, passcode: link.passcode, expiresAt: link.expiresAt });
    } catch (e) { return fail(res, e, 'pbc'); }
  });

  // ── Documents (auditor) ──
  A.get('/lists/:id/documents', async (req, res) => {
    try {
      const t = req.currentTenantId; const list = await getList(t, req.params.id); if (!list) return res.status(404).json({ error: 'Request list not found.' });
      const { rows } = await pool.query(
        `SELECT s.id AS sid, s.item_id, s.checkin_state, s.exceptions, s.checked_by, s.checked_at, s.reused_from_document_id, s.created_at AS submitted_at, i.request_id, i.short_description, d.*
         FROM pbc_submissions s JOIN pbc_documents d ON d.id=s.document_id JOIN pbc_items i ON i.id=s.item_id
         WHERE s.tenant_id=$1 AND s.list_id=$2 AND s.removed_at IS NULL ORDER BY s.created_at DESC`, [t, list.id]);
      res.json(rows.map(r => Object.assign(docPublic(r), { submissionId: r.sid, itemId: r.item_id, requestId: r.request_id, requestShort: r.short_description, checkin: r.checkin_state, exceptions: r.exceptions, checkedBy: r.checked_by, checkedAt: r.checked_at, reused: !!r.reused_from_document_id, sha256: r.sha256 })));
    } catch (e) { return fail(res, e, 'pbc'); }
  });
  A.get('/documents/:id/download', async (req, res) => {
    try {
      const t = req.currentTenantId; const { rows } = await pool.query(`SELECT * FROM pbc_documents WHERE tenant_id=$1 AND id=$2`, [t, req.params.id]);
      if (!rows.length) return res.status(404).json({ error: 'File not found.' });
      await logEvent(t, rows[0].list_id, null, 'auditor', userName(req.currentUser), 'download', { documentId: rows[0].id, name: rows[0].original_name }, req);
      await streamDoc(res, rows[0]);
    } catch (e) { if (!res.headersSent) return fail(res, e, 'pbc'); res.destroy(); }
  });
  // Upload on behalf of a recipient (evidence) or a reference document
  A.post('/items/:id/upload', upload.array('files', 5), async (req, res) => {
    try {
      const t = req.currentTenantId, who = userName(req.currentUser), b = req.body || {};
      const it = await getItem(t, req.params.id); if (!it) return res.status(404).json({ error: 'Request not found.' });
      const list = await getList(t, it.list_id);
      const files = req.files || []; if (!files.length) return res.status(400).json({ error: 'No file received.' });
      const mode = b.mode === 'reference' ? 'reference' : 'evidence';
      const out = [];
      for (const f of files) {
        if (mode === 'reference') {
          const label = ['prior year', 'prior audit', 'prior period', 'sample document'].includes(b.label) ? b.label : 'sample document';
          const d = await storeFile(t, it.list_id, f, { role: 'reference', origin: 'auditor_reference', uploaderName: who, uploaderType: 'auditor', uploaderId: String(req.currentUser.user_id), round: list.round });
          await pool.query(`INSERT INTO pbc_reference_docs (item_id, document_id, tenant_id, label, shared_with_recipient) VALUES ($1,$2,$3,$4,$5)`, [it.id, d.id, t, label, label === 'sample document' ? true : b.shared === 'true' || b.shared === true]);
          out.push(docPublic(d));
        } else {
          const d = await storeFile(t, it.list_id, f, { role: 'evidence', origin: 'auditor_upload', uploaderName: who, uploaderType: 'auditor', uploaderId: String(req.currentUser.user_id), receivedFrom: s(b.receivedFrom, 200), via: s(b.via, 60), round: list.round });
          await pool.query(`INSERT INTO pbc_submissions (tenant_id, item_id, document_id, list_id, submitted_by) VALUES ($1,$2,$3,$4,$5)`, [t, it.id, d.id, it.list_id, who]);
          out.push(docPublic(d));
        }
      }
      await logEvent(t, it.list_id, it.id, 'auditor', who, mode === 'reference' ? 'reference_added' : 'auditor_upload', { requestId: it.request_id, count: out.length }, req);
      res.json({ files: out });
    } catch (e) { if (e.status) return res.status(e.status).json({ error: e.message }); return fail(res, e, 'pbc'); }
  });
  A.post('/items/:id/reference/:docId/share', async (req, res) => {
    try { await pool.query(`UPDATE pbc_reference_docs SET shared_with_recipient=$4 WHERE tenant_id=$1 AND item_id=$2 AND document_id=$3`, [req.currentTenantId, req.params.id, req.params.docId, !!(req.body && req.body.shared)]); res.json({ ok: true }); }
    catch (e) { return fail(res, e, 'pbc'); }
  });

  // ── Check-in and item review ──
  A.post('/submissions/:id/checkin', async (req, res) => {
    try {
      const t = req.currentTenantId, b = req.body || {}, who = userName(req.currentUser);
      const state = ['pending', 'checked in', 'checked in with exceptions', 'rejected'].includes(b.state) ? b.state : null;
      if (!state) return res.status(400).json({ error: 'Invalid check-in state.' });
      if (state === 'checked in with exceptions' && !s(b.exceptions).trim()) return res.status(400).json({ error: 'Record the exception.' });
      const cl = {}; if (b.checklist && typeof b.checklist === 'object') for (const [k, v] of Object.entries(b.checklist).slice(0, 30)) cl[s(k, 80)] = !!v;
      const { rows } = await pool.query(
        `UPDATE pbc_submissions SET checkin_state=$3, checklist=$4, exceptions=$5, checked_by=$6, checked_at=NOW() WHERE tenant_id=$1 AND id=$2 AND removed_at IS NULL RETURNING item_id, list_id`,
        [t, req.params.id, state, JSON.stringify(cl), s(b.exceptions, 4000), who]);
      if (!rows.length) return res.status(404).json({ error: 'File not found.' });
      await logEvent(t, rows[0].list_id, rows[0].item_id, 'auditor', who, 'checkin', { submissionId: req.params.id, state }, req);
      res.json({ ok: true });
    } catch (e) { return fail(res, e, 'pbc'); }
  });
  A.post('/items/:id/review', async (req, res) => {
    try {
      const t = req.currentTenantId, b = req.body || {}, who = userName(req.currentUser);
      const it = await getItem(t, req.params.id); if (!it) return res.status(404).json({ error: 'Request not found.' });
      const st = ['accepted', 'rejected', 'none'].includes(b.state) ? b.state : null; if (!st) return res.status(400).json({ error: 'Invalid review state.' });
      if (st === 'accepted') {
        if (it.files_required) {
          const pend = await pool.query(`SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE checkin_state IN ('pending','rejected'))::int AS unchecked FROM pbc_submissions WHERE item_id=$1 AND removed_at IS NULL`, [it.id]);
          if (!pend.rows[0].total) return res.status(409).json({ error: 'This request requires files and none have been received.' });
          if (pend.rows[0].unchecked) return res.status(409).json({ error: 'Check in every received file before accepting the request.' });
        } else if (it.submit_state !== 'submitted') return res.status(409).json({ error: 'The recipient has not submitted this request yet.' });
      }
      if (st === 'rejected' && !s(b.note).trim()) return res.status(400).json({ error: 'Give the recipient a reason for rejecting.' });
      await pool.query(`UPDATE pbc_items SET review_state=$3, review_note=$4, reviewed_by=$5, reviewed_at=NOW(), submit_state=CASE WHEN $3='rejected' THEN 'in_progress' ELSE submit_state END, updated_at=NOW() WHERE tenant_id=$1 AND id=$2`,
        [t, it.id, st, s(b.note, 2000), who]);
      if (st === 'rejected') await pool.query(`INSERT INTO pbc_comments (tenant_id, item_id, list_id, author, author_type, kind, body, audience) VALUES ($1,$2,$3,$4,'auditor','note',$5,'recipient')`, [t, it.id, it.list_id, who, 'Returned: ' + s(b.note, 2000)]);
      await logEvent(t, it.list_id, it.id, 'auditor', who, 'item_' + st, { requestId: it.request_id }, req);
      res.json({ ok: true });
    } catch (e) { return fail(res, e, 'pbc'); }
  });

  // ── Question threads ──
  A.get('/items/:id/comments', async (req, res) => {
    try { const { rows } = await pool.query(`SELECT id, author, author_type, kind, body, state, created_at FROM pbc_comments WHERE tenant_id=$1 AND item_id=$2 ORDER BY created_at`, [req.currentTenantId, req.params.id]); res.json(rows); }
    catch (e) { return fail(res, e, 'pbc'); }
  });
  A.post('/items/:id/comments', async (req, res) => {
    try {
      const t = req.currentTenantId, b = req.body || {}; const it = await getItem(t, req.params.id); if (!it) return res.status(404).json({ error: 'Request not found.' });
      const body = s(b.body, 4000).trim(); if (!body) return res.status(400).json({ error: 'Write a message.' });
      const kind = ['question', 'answer', 'note'].includes(b.kind) ? b.kind : 'question';
      const audience = b.audience === 'internal' ? 'internal' : 'recipient';
      await pool.query(`INSERT INTO pbc_comments (tenant_id, item_id, list_id, author, author_type, kind, body, audience, state) VALUES ($1,$2,$3,$4,'auditor',$5,$6,$7,$8)`,
        [t, it.id, it.list_id, userName(req.currentUser), kind, body, audience, kind === 'question' && audience === 'recipient' ? 'open' : 'resolved']);
      // Answering resolves the recipient's open questions.
      if (kind === 'answer') await pool.query(`UPDATE pbc_comments SET state='resolved' WHERE item_id=$1 AND author_type='recipient' AND state='open'`, [it.id]);
      res.json({ ok: true });
    } catch (e) { return fail(res, e, 'pbc'); }
  });
  A.post('/comments/:id/resolve', async (req, res) => {
    try { await pool.query(`UPDATE pbc_comments SET state='resolved' WHERE tenant_id=$1 AND id=$2`, [req.currentTenantId, req.params.id]); res.json({ ok: true }); }
    catch (e) { return fail(res, e, 'pbc'); }
  });

  // ── Activity and reminders ──
  A.get('/lists/:id/activity', async (req, res) => {
    try { const { rows } = await pool.query(`SELECT e.created_at, e.actor_type, e.actor, e.action, e.detail, e.ip, i.request_id FROM pbc_events e LEFT JOIN pbc_items i ON i.id=e.item_id WHERE e.tenant_id=$1 AND e.list_id=$2 ORDER BY e.created_at DESC LIMIT 500`, [req.currentTenantId, req.params.id]); res.json(rows); }
    catch (e) { return fail(res, e, 'pbc'); }
  });
  A.get('/reminders', async (req, res) => {
    try {
      const t = req.currentTenantId;
      const { rows } = await pool.query(
        `SELECT i.id, i.request_id, i.short_description, i.due_date, i.submit_state, i.review_state, l.id AS list_id, l.list_no, l.name AS list_name,
           r.id AS rid, r.name AS rname, r.email, (i.due_date < CURRENT_DATE) AS overdue,
           (SELECT COUNT(*) FROM pbc_comments c WHERE c.item_id=i.id AND c.author_type='recipient' AND c.state='open')::int AS open_q
         FROM pbc_items i JOIN pbc_lists l ON l.id=i.list_id AND l.status='issued' AND NOT l.archived
         LEFT JOIN pbc_assignments a ON a.item_id=i.id AND a.role='owner' LEFT JOIN pbc_recipients r ON r.id=a.recipient_id
         WHERE i.tenant_id=$1 AND NOT i.withdrawn AND i.review_state <> 'accepted'
           AND ((i.submit_state <> 'submitted' AND i.due_date <= CURRENT_DATE + 7) OR EXISTS (SELECT 1 FROM pbc_comments c WHERE c.item_id=i.id AND c.author_type='recipient' AND c.state='open'))
         ORDER BY i.due_date NULLS LAST LIMIT 500`, [t]);
      const by = {};
      for (const x of rows) {
        const k = x.list_id + '|' + (x.rid || 'none'); const g = (by[k] = by[k] || { listId: x.list_id, listNo: x.list_no, listName: x.list_name, recipientId: x.rid, recipient: x.rname || 'Unassigned', email: x.email || '', items: [] });
        g.items.push({ id: x.id, requestId: x.request_id, short: x.short_description, due: dstr(x.due_date), overdue: !!x.overdue, openQuestions: x.open_q, state: x.submit_state });
      }
      const groups = Object.values(by).map(g => {
        const lines = g.items.map(i => `- ${i.requestId}: ${i.short}${i.due ? ' (due ' + String(i.due).slice(0, 10) + (i.overdue ? ', overdue' : '') + ')' : ''}`).join('\n');
        g.message = `Hello ${g.recipient.split(' ')[0] || ''},\n\nA reminder about the following open requests on ${g.listName} (${g.listNo}):\n\n${lines}\n\nYou can upload files and respond using the secure link we sent you. If you need a new link or passcode, let us know.\n\nThank you.`;
        return g;
      });
      res.json({ groups });
    } catch (e) { return fail(res, e, 'pbc'); }
  });

  // ── Roll forward (simple): copy items, shift dates, reset status, keep lineage ──
  A.post('/lists/:id/rollforward', async (req, res) => {
    try {
      const t = req.currentTenantId, who = userName(req.currentUser), b = req.body || {};
      const src = await getList(t, req.params.id); if (!src) return res.status(404).json({ error: 'Request list not found.' });
      const name = s(b.name, 300).trim(); if (!name) return res.status(400).json({ error: 'Name the new request list.' });
      const shiftDays = Number.isFinite(+b.shiftDays) ? Math.trunc(+b.shiftDays) : 0;
      const setDate = isDate(b.setDate) ? b.setDate : null;
      const keepRecipients = b.keepRecipients !== false;
      const skip = new Set((Array.isArray(b.skipItemIds) ? b.skipItemIds : []));
      const items = (await pool.query(`SELECT * FROM pbc_items WHERE tenant_id=$1 AND list_id=$2 AND NOT withdrawn ORDER BY sort_order, request_no`, [t, src.id])).rows.filter(i => !skip.has(i.id));
      if (!items.length) return res.status(400).json({ error: 'No requests to roll forward.' });
      const listNo = await nextListNo(t);
      const nl = (await pool.query(`INSERT INTO pbc_lists (tenant_id, list_no, name, round, source, prior_list_id, notes, created_by, created_by_id) VALUES ($1,$2,$3,$4,'rollforward',$5,'',$6,$7) RETURNING id`,
        [t, listNo, name, s(b.round, 40), src.id, who, String(req.currentUser.user_id)])).rows[0];
      await setListAudits(t, nl.id, Array.isArray(b.audits) ? b.audits : [], who);
      const srcTags = await listTags(t, [src.id]); const keep = Object.assign({}, srcTags[src.id] || {}); delete keep.round;
      const syncRf = !!src.sync_controls && (Array.isArray(b.audits) ? b.audits : []).length > 0;
      if (syncRf) await pool.query(`UPDATE pbc_lists SET sync_controls=true WHERE tenant_id=$1 AND id=$2`, [t, nl.id]);
      await setListTags(t, nl.id, keep, syncRf);
      const first = await reserveRequestNos(t, items.length);
      let n = 0;
      for (let i = 0; i < items.length; i++) {
        const it = items[i]; let due = null;
        const cur = dstr(it.due_date);
        if (setDate) due = setDate; else if (cur && shiftDays) { const d = new Date(cur + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + shiftDays); due = d.toISOString().slice(0, 10); } else if (cur) due = cur;
        const no = first + i;
        const ins = await pool.query(
          `INSERT INTO pbc_items (tenant_id, list_id, request_no, request_id, short_description, long_description, type, files_required, due_date, sort_order, tags, params, source_item_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
          [t, nl.id, no, 'R-' + no, it.short_description, it.long_description, it.type, it.files_required, due, i + 1, JSON.stringify(it.tags || {}), JSON.stringify(it.params || []), it.id]);
        if (keepRecipients) await pool.query(`INSERT INTO pbc_assignments (item_id, recipient_id, tenant_id, role) SELECT $1, recipient_id, $3, 'owner' FROM pbc_assignments WHERE item_id=$2 AND role='owner' ON CONFLICT DO NOTHING`, [ins.rows[0].id, it.id, t]);
        n++;
      }
      await logEvent(t, nl.id, null, 'auditor', who, 'rolled_forward', { from: src.list_no, items: n }, req);
      res.json({ id: nl.id, listNo, items: n });
    } catch (e) { return fail(res, e, 'pbc'); }
  });

  function errH0(err, req, res, next) {
    if (res.headersSent) return next(err);
    if (err && err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'That file is larger than the 30 MB limit.' });
    if (err && (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE')) return res.status(400).json({ error: 'Too many files in one upload.' });
    console.error('[PBC] route error:', err && err.message); res.status(500).json({ error: 'Something went wrong.' });
  }

  // ── Contributor login accounts (managed here; also visible in Admin > Users with role "contributor") ──
  const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  async function ensureContributorRecipients(t) {
    // Self-heal: any contributor user assigned to this tenant (for example created in the Admin tab) gets a recipient row.
    const { rows } = await pool.query(
      `SELECT u.user_id, u.email, u.first_name, u.last_name FROM users u JOIN user_tenants ut ON ut.user_id=u.user_id AND ut.tenant_id=$1
       WHERE u.role='contributor' AND NOT EXISTS (SELECT 1 FROM pbc_recipients r WHERE r.tenant_id=$1 AND r.user_id=u.user_id::text)`, [t]);
    for (const u of rows) {
      await pool.query(`INSERT INTO pbc_recipients (tenant_id, name, email, kind, user_id, created_by) VALUES ($1,$2,$3,'other',$4,'account')`,
        [t, ((u.first_name || '') + ' ' + (u.last_name || '')).trim() || u.email, u.email, String(u.user_id)]);
    }
  }
  async function contributorRow(t, recipientId) {
    if (!/^[0-9a-f-]{36}$/i.test(String(recipientId))) return null;
    const { rows } = await pool.query(
      `SELECT r.id AS rid, u.user_id, u.email, u.first_name, u.last_name, u.is_active, u.must_change_password FROM pbc_recipients r
       JOIN users u ON u.user_id::text = r.user_id JOIN user_tenants ut ON ut.user_id=u.user_id AND ut.tenant_id=$1
       WHERE r.tenant_id=$1 AND r.id=$2 AND u.role='contributor' AND u.is_superadmin=false`, [t, recipientId]);
    return rows[0] || null;
  }
  async function issueSetupLink(req, user) {
    const raw = ctx.generateSecureToken();
    await pool.query(`INSERT INTO password_reset_tokens (user_id, token_hash, purpose, expires_at) VALUES ($1,$2,'initial_setup',$3)`, [user.user_id, ctx.hashSetupToken(raw), new Date(Date.now() + 7 * 864e5)]);
    const url = baseUrl(req) + '/set-password?token=' + encodeURIComponent(raw);
    let emailStatus = 'not_configured', emailError = '';
    if (ctx.SMTP_CONFIGURED) {
      try { await ctx.sendPasswordSetupEmail(user.email, user.first_name, raw); emailStatus = 'sent'; }
      catch (e) { emailStatus = 'failed'; emailError = e.message; }
    }
    // The link is returned to the creator only when the email did not go out, so setup can still be completed.
    return { emailStatus, emailError, setupUrl: emailStatus === 'sent' ? null : url };
  }
  A.get('/contributors', async (req, res) => {
    try {
      const t = req.currentTenantId; await ensureContributorRecipients(t);
      const { rows } = await pool.query(
        `SELECT r.id, u.first_name, u.last_name, u.email, u.is_active, u.must_change_password, u.last_activity_at,
           (SELECT COUNT(*)::int FROM pbc_assignments a JOIN pbc_items i ON i.id=a.item_id WHERE a.recipient_id=r.id AND NOT i.withdrawn AND i.review_state<>'accepted') AS open_items
         FROM pbc_recipients r JOIN users u ON u.user_id::text=r.user_id JOIN user_tenants ut ON ut.user_id=u.user_id AND ut.tenant_id=$1
         WHERE r.tenant_id=$1 AND u.role='contributor' AND u.is_superadmin=false ORDER BY u.last_name, u.first_name`, [t]);
      res.json(rows.map(r => ({ id: r.id, firstName: r.first_name, lastName: r.last_name, email: r.email, active: r.is_active, pendingSetup: r.must_change_password, lastActivityAt: r.last_activity_at, openItems: r.open_items })));
    } catch (e) { return fail(res, e, 'pbc'); }
  });
  A.post('/contributors', async (req, res) => {
    try {
      const t = req.currentTenantId, b = req.body || {}, who = userName(req.currentUser);
      const email = s(b.email, 200).trim().toLowerCase(), first = s(b.firstName, 100).trim(), last = s(b.lastName, 100).trim();
      if (!first || !last) return res.status(400).json({ error: 'First and last name are required.' });
      if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'Enter a valid email address.' });
      const ex = (await pool.query(`SELECT user_id, role, is_superadmin FROM users WHERE LOWER(email)=LOWER($1) OR LOWER(login_id)=LOWER($1)`, [email])).rows[0];
      const NOPE = { error: 'That email address cannot be used for a contributor account. Use a different address, or ask an administrator.' };
      let user;
      if (ex) {
        if (ex.role !== 'contributor' || ex.is_superadmin) return res.status(409).json(NOPE);
        const inT = await pool.query(`SELECT 1 FROM user_tenants WHERE user_id=$1 AND tenant_id=$2`, [ex.user_id, t]);
        if (!inT.rows.length) return res.status(409).json(NOPE);
        await ensureContributorRecipients(t);
        return res.json({ ok: true, existing: true });
      }
      user = (await pool.query(
        `INSERT INTO users (tenant_id, email, login_id, first_name, last_name, role, is_superadmin, is_active, date_updated) VALUES ($1,$2,$2,$3,$4,'contributor',false,true,NOW()) RETURNING user_id, email, first_name`,
        [t, email, first, last])).rows[0];
      await pool.query(`INSERT INTO user_tenants (user_id, tenant_id, role, date_updated) VALUES ($1,$2,'contributor',NOW()) ON CONFLICT (user_id, tenant_id) DO NOTHING`, [user.user_id, t]);
      await pool.query(`INSERT INTO pbc_recipients (tenant_id, name, email, kind, user_id, created_by) VALUES ($1,$2,$3,'other',$4,$5)`, [t, first + ' ' + last, email, String(user.user_id), who]);
      const setup = await issueSetupLink(req, user);
      await logEvent(t, null, null, 'auditor', who, 'contributor_created', { email, emailStatus: setup.emailStatus, linkShown: !!setup.setupUrl }, req);
      res.json({ ok: true, emailStatus: setup.emailStatus, emailError: setup.emailError, setupUrl: setup.setupUrl });
    } catch (e) { return fail(res, e, 'pbc'); }
  });
  A.put('/contributors/:id', async (req, res) => {
    try {
      const t = req.currentTenantId, b = req.body || {}; const c = await contributorRow(t, req.params.id); if (!c) return res.status(404).json({ error: 'Contributor not found.' });
      const first = s(b.firstName, 100).trim(), last = s(b.lastName, 100).trim(); if (!first || !last) return res.status(400).json({ error: 'First and last name are required.' });
      await pool.query(`UPDATE users SET first_name=$2, last_name=$3, date_updated=NOW() WHERE user_id=$1 AND role='contributor'`, [c.user_id, first, last]);
      await pool.query(`UPDATE pbc_recipients SET name=$3 WHERE tenant_id=$1 AND id=$2`, [t, c.rid, first + ' ' + last]);
      await logEvent(t, null, null, 'auditor', userName(req.currentUser), 'contributor_updated', { email: c.email }, req);
      res.json({ ok: true });
    } catch (e) { return fail(res, e, 'pbc'); }
  });
  A.post('/contributors/:id/active', async (req, res) => {
    try {
      const t = req.currentTenantId; const c = await contributorRow(t, req.params.id); if (!c) return res.status(404).json({ error: 'Contributor not found.' });
      const active = !!(req.body && req.body.active);
      await pool.query(`UPDATE users SET is_active=$2, date_updated=NOW() WHERE user_id=$1 AND role='contributor'`, [c.user_id, active]);
      await logEvent(t, null, null, 'auditor', userName(req.currentUser), active ? 'contributor_reactivated' : 'contributor_deactivated', { email: c.email }, req);
      res.json({ ok: true });
    } catch (e) { return fail(res, e, 'pbc'); }
  });
  A.post('/contributors/:id/resend', async (req, res) => {
    try {
      const t = req.currentTenantId; const c = await contributorRow(t, req.params.id); if (!c) return res.status(404).json({ error: 'Contributor not found.' });
      if (!c.must_change_password) return res.status(409).json({ error: 'This contributor has already set a password. An administrator can reset it in the Admin tab (Set Password).' });
      const setup = await issueSetupLink(req, c);
      await logEvent(t, null, null, 'auditor', userName(req.currentUser), 'contributor_setup_resent', { email: c.email, emailStatus: setup.emailStatus }, req);
      res.json({ ok: true, emailStatus: setup.emailStatus, emailError: setup.emailError, setupUrl: setup.setupUrl });
    } catch (e) { return fail(res, e, 'pbc'); }
  });

  // ── Contributor-facing API (login session, no link) ──
  const C = express.Router();
  C.use(gate);
  async function myRecipient(req, res) {
    const u = req.currentUser; if (!u) { res.status(401).json({ error: 'Not authenticated.' }); return null; }
    const rec = (await pool.query(`SELECT * FROM pbc_recipients WHERE tenant_id=$1 AND user_id=$2`, [req.currentTenantId, String(u.user_id)])).rows[0];
    if (!rec) { res.status(403).json({ error: 'Your account is not set up for Audit Requests in this environment yet. Ask your contact.' }); return null; }
    return rec;
  }
  C.get('/lists', async (req, res) => {
    try {
      const rec = await myRecipient(req, res); if (!rec) return; const t = req.currentTenantId;
      const { rows } = await pool.query(
        `SELECT l.id, l.list_no, l.name, l.round,
           COUNT(*) FILTER (WHERE NOT i.withdrawn)::int AS total,
           COUNT(*) FILTER (WHERE NOT i.withdrawn AND i.submit_state<>'submitted' AND i.review_state<>'accepted')::int AS open,
           COUNT(*) FILTER (WHERE NOT i.withdrawn AND i.submit_state<>'submitted' AND i.review_state<>'accepted' AND i.due_date < CURRENT_DATE)::int AS overdue,
           MIN(i.due_date) FILTER (WHERE NOT i.withdrawn AND i.submit_state<>'submitted' AND i.review_state<>'accepted') AS next_due
         FROM pbc_lists l JOIN pbc_items i ON i.list_id=l.id JOIN pbc_assignments a ON a.item_id=i.id AND a.recipient_id=$2
         WHERE l.tenant_id=$1 AND NOT l.archived AND l.status='issued' GROUP BY l.id ORDER BY l.created_at DESC`, [t, rec.id]);
      const au = await listAudits(t, rows.map(r => r.id));
      res.json({ me: userName(req.currentUser), lists: rows.map(r => ({ id: r.id, listNo: r.list_no, name: r.name, round: r.round, total: r.total, open: r.open, overdue: r.overdue, nextDue: dstr(r.next_due), audits: au[r.id] || [] })) });
    } catch (e) { return fail(res, e, 'pbc'); }
  });
  async function contribAuth(req, res, next) {
    try {
      const rec = await myRecipient(req, res); if (!rec) return;
      const list = await getList(req.currentTenantId, req.params.listId);
      if (!list || list.archived || list.status === 'draft') return res.status(404).json({ error: 'Request list not found.' });
      req.pl = { link: { id: null, recipient_name: rec.name, expires_at: null }, list, tenant: req.currentTenantId, who: userName(req.currentUser), recipientId: rec.id, recipientEmail: (rec.email || '').toLowerCase() };
      next();
    } catch (e) { console.error('[PBC contributor]', e.message); res.status(500).json({ error: 'Something went wrong.' }); }
  }
  portalRoutes(C, contribAuth, '/lists/:listId');
  C.use(errH0);
  app.use('/api/pbc/my', C);

  const errH = (err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err && err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'That file is larger than the 30 MB limit.' });
    if (err && (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE')) return res.status(400).json({ error: 'Too many files in one upload.' });
    console.error('[PBC] route error:', err && err.message); res.status(500).json({ error: 'Something went wrong.' });
  };
  A.use(errH);
  app.use('/api/pbc', A);

  // ═════════════════════════════ RECIPIENT PORTAL ═════════════════════════════
  const portalHeaders = (req, res, next) => {
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'");
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    next();
  };
  app.get('/pbc-contributor', portalHeaders, (req, res) => res.sendFile(path.join(__dirname, 'public', 'pbc-contributor.html')));
  app.get('/pbc/:token', portalHeaders, (req, res) => res.sendFile(path.join(__dirname, 'public', 'pbc-portal.html')));

  const P = express.Router();
  P.use(portalHeaders);
  P.use(rateLimit('pbc-general', 240, 60e3));
  P.use((req, res, next) => ready.then(() => next(), () => res.status(503).json({ error: 'Service unavailable.' })));

  const BAD = { error: 'This link is not valid, has expired, or has been revoked. Ask your contact for a new one.' };
  async function loadLink(token) {
    if (!token || typeof token !== 'string' || token.length > 100) return null;
    const { rows } = await pool.query(`SELECT * FROM pbc_links WHERE token_hash=$1`, [hashToken(token)]);
    const l = rows[0]; if (!l || l.revoked_at || new Date(l.expires_at) < new Date()) return null;
    const lr = await pool.query(`SELECT id, name, status, archived, allow_delegation, list_no FROM pbc_lists WHERE id=$1`, [l.list_id]);
    if (!lr.rows[0] || lr.rows[0].archived || lr.rows[0].status === 'draft') return null;
    l.list = lr.rows[0]; return l;
  }
  const deviceHash = req => sha256((req.headers['user-agent'] || '') + '|' + clientIp(req));

  P.post('/open', rateLimit('pbc-open', 30, 60e3), async (req, res) => {
    try {
      const l = await loadLink(req.body && req.body.token); if (!l) return res.status(404).json(BAD);
      res.json({ listName: l.list.name, listNo: l.list.list_no, firstVisit: !l.first_used_at, expiresAt: l.expires_at, locked: !!(l.locked_until && new Date(l.locked_until) > new Date()) });
    } catch (e) { console.error('[PBC portal]', e.message); res.status(500).json({ error: 'Something went wrong.' }); }
  });
  P.post('/auth', rateLimit('pbc-auth', 10, 60e3), async (req, res) => {
    try {
      const b = req.body || {}; const l = await loadLink(b.token); if (!l) return res.status(404).json(BAD);
      if (l.locked_until && new Date(l.locked_until) > new Date()) return res.status(429).json({ error: 'Too many incorrect attempts. Try again in 15 minutes, or ask for a new passcode.' });
      const name = s(b.name, 120).trim(); if (name.length < 2) return res.status(400).json({ error: 'Enter your full name.' });
      if (!checkPasscode(String(b.passcode || '').trim().toUpperCase(), l.passcode_hash) && !checkPasscode(String(b.passcode || '').trim(), l.passcode_hash)) {
        const fa = l.failed_attempts + 1;
        await pool.query(`UPDATE pbc_links SET failed_attempts=$2, locked_until=CASE WHEN $3::boolean THEN NOW() + interval '15 minutes' ELSE locked_until END WHERE id=$1`, [l.id, fa >= 5 ? 0 : fa, fa >= 5]);
        await logEvent(l.tenant_id, l.list_id, null, 'recipient', name, 'passcode_failed', { linkId: l.id, attempts: fa }, req);
        return res.status(401).json({ error: 'The passcode is not correct.' });
      }
      const dev = deviceHash(req);
      const firstUse = !l.first_used_at;
      await pool.query(`UPDATE pbc_links SET failed_attempts=0, locked_until=NULL, first_used_at=COALESCE(first_used_at, NOW()), last_used_at=NOW(), bound_name=CASE WHEN bound_name='' THEN $2 ELSE bound_name END WHERE id=$1`, [l.id, name]);
      const st = newToken();
      // device_hash holds "<device>|<confirmed name>" so every action is attributed to the name given at sign-in.
      await pool.query(`INSERT INTO pbc_portal_sessions (link_id, token_hash, device_hash, expires_at) VALUES ($1,$2,$3, NOW() + make_interval(hours => $4::int))`, [l.id, hashSession(st), dev + '|' + name, PORTAL_SESSION_HOURS]);
      await pool.query(`DELETE FROM pbc_portal_sessions WHERE expires_at < NOW()`);
      await logEvent(l.tenant_id, l.list_id, null, 'recipient', name, firstUse ? 'link_first_use' : 'link_signin', { linkId: l.id, device: dev.slice(0, 12) }, req);
      res.json({ session: st, name, expiresInHours: PORTAL_SESSION_HOURS });
    } catch (e) { console.error('[PBC portal]', e.message); res.status(500).json({ error: 'Something went wrong.' }); }
  });

  async function portalAuth(req, res, next) {
    try {
      const st = req.headers['x-pbc-session']; if (!st || typeof st !== 'string') return res.status(401).json({ error: 'Please sign in again.', signin: true });
      const { rows } = await pool.query(
        `SELECT ps.id AS sid, ps.device_hash, l.*, r.name AS recipient_name, r.email AS recipient_email FROM pbc_portal_sessions ps JOIN pbc_links l ON l.id=ps.link_id JOIN pbc_recipients r ON r.id=l.recipient_id
         WHERE ps.token_hash=$1 AND ps.expires_at > NOW()`, [hashSession(st)]);
      const l = rows[0]; if (!l || l.revoked_at || new Date(l.expires_at) < new Date()) return res.status(401).json({ error: 'Please sign in again.', signin: true });
      const [dev, ...nm] = String(l.device_hash).split('|');
      if (dev !== deviceHash(req)) { await pool.query(`DELETE FROM pbc_portal_sessions WHERE id=$1`, [l.sid]); return res.status(401).json({ error: 'Your network or browser changed. Please sign in again.', signin: true }); }
      const lr = await pool.query(`SELECT * FROM pbc_lists WHERE id=$1`, [l.list_id]);
      if (!lr.rows[0] || lr.rows[0].archived || lr.rows[0].status === 'draft') return res.status(401).json({ error: 'This request list is no longer available.', signin: true });
      req.pl = { link: l, list: lr.rows[0], tenant: l.tenant_id, who: nm.join('|') || l.bound_name || l.recipient_name, recipientId: l.recipient_id, recipientEmail: (l.recipient_email || '').toLowerCase() };
      next();
    } catch (e) { console.error('[PBC portal]', e.message); res.status(500).json({ error: 'Something went wrong.' }); }
  }
  // The portal user may only touch items assigned to their recipient record, and may write only if not read-only.
  async function myItem(req, res, needWrite) {
    if (!/^[0-9a-f-]{36}$/i.test(String(req.params.id))) { res.status(404).json({ error: 'Request not found.' }); return null; }
    const { rows } = await pool.query(
      `SELECT i.*, a.role AS my_role FROM pbc_items i JOIN pbc_assignments a ON a.item_id=i.id AND a.recipient_id=$2 WHERE i.id=$1 AND i.tenant_id=$3 AND i.list_id=$4 AND NOT i.withdrawn`,
      [req.params.id, req.pl.recipientId, req.pl.tenant, req.pl.list.id]);
    if (!rows.length) { res.status(404).json({ error: 'Request not found.' }); return null; }
    const it = rows[0];
    if (needWrite) {
      if (it.my_role === 'readonly') { res.status(403).json({ error: 'You can view this request but not change it.' }); return null; }
      if (it.review_state === 'accepted') { res.status(409).json({ error: 'This request has been accepted and can no longer be changed.' }); return null; }
    }
    return it;
  }

  async function priorFilesFor(req, item) {
    // Walk the roll-forward lineage; show each prior item's evidence. Content only for the original uploader.
    const out = []; let cur = item.source_item_id; let depth = 0;
    while (cur && depth < 5) {
      const pi = (await pool.query(`SELECT id, request_id, source_item_id, list_id FROM pbc_items WHERE id=$1 AND tenant_id=$2`, [cur, req.pl.tenant])).rows[0]; if (!pi) break;
      const pl = (await pool.query(`SELECT list_no, name, round FROM pbc_lists WHERE id=$1`, [pi.list_id])).rows[0] || {};
      const { rows } = await pool.query(
        `SELECT d.*, s.id AS sid, s.recipient_id AS srid, r.email AS remail FROM pbc_submissions s JOIN pbc_documents d ON d.id=s.document_id AND d.role='evidence' LEFT JOIN pbc_recipients r ON r.id=s.recipient_id
         WHERE s.item_id=$1 AND s.removed_at IS NULL ORDER BY s.created_at`, [pi.id]);
      for (const d of rows) {
        const mine = d.srid === req.pl.recipientId || (req.pl.recipientEmail && (d.remail || '').toLowerCase() === req.pl.recipientEmail);
        out.push(Object.assign(docPublic(d), { listNo: pl.list_no, listName: pl.name, round: pl.round, requestId: pi.request_id, canDownload: !!mine }));
      }
      cur = pi.source_item_id; depth++;
    }
    return out;
  }

  // Portal routes are registered twice: for link recipients (P, session from passcode) and for contributor
  // login accounts (C, session cookie), so both get exactly the same behaviour and restrictions.
  function portalRoutes(P, auth, B) {
  P.get(B + '/me', auth, async (req, res) => {
    try {
      const { tenant, list, recipientId } = req.pl;
      const items = (await pool.query(
        `SELECT i.*, a.role AS my_role, a.mode FROM pbc_items i JOIN pbc_assignments a ON a.item_id=i.id AND a.recipient_id=$1 WHERE i.tenant_id=$2 AND i.list_id=$3 ORDER BY i.sort_order, i.request_no`, [recipientId, tenant, list.id])).rows;
      const ids = items.map(i => i.id);
      const au = (await listAudits(tenant, [list.id]))[list.id] || [];
      const subs = (await pool.query(
        `SELECT s.id AS sid, s.item_id, s.recipient_id, s.reused_from_document_id, d.* FROM pbc_submissions s JOIN pbc_documents d ON d.id=s.document_id WHERE s.item_id = ANY($1::uuid[]) AND s.removed_at IS NULL ORDER BY s.created_at`, [ids])).rows;
      const refs = (await pool.query(`SELECT rd.item_id, rd.label, d.* FROM pbc_reference_docs rd JOIN pbc_documents d ON d.id=rd.document_id WHERE rd.item_id = ANY($1::uuid[]) AND rd.shared_with_recipient`, [ids])).rows;
      const cm = (await pool.query(`SELECT item_id, id, author, author_type, kind, body, state, created_at FROM pbc_comments WHERE item_id = ANY($1::uuid[]) AND audience='recipient' ORDER BY created_at`, [ids])).rows;
      const out = [];
      const delegatedToMe = (await pool.query(`SELECT item_id, recipient_id FROM pbc_assignments WHERE item_id = ANY($1::uuid[]) AND delegated_from=$2`, [ids, recipientId])).rows;
      for (const it of items) {
        const files = subs.filter(x => x.item_id === it.id).map(x => Object.assign(docPublic(x), { submissionId: x.sid, reused: !!x.reused_from_document_id, mine: x.recipient_id === recipientId,
          canDownload: x.recipient_id === recipientId || delegatedToMe.some(d => d.item_id === it.id && d.recipient_id === x.recipient_id), canRemove: x.recipient_id === recipientId && it.my_role !== 'readonly' && it.submit_state !== 'submitted' && it.review_state !== 'accepted' }));
        const portalState = it.review_state === 'accepted' ? 'Accepted' : it.submit_state === 'submitted' ? 'Submitted' : (files.length || (it.response || '').trim() || it.submit_state === 'in_progress') ? 'In progress' : 'Not started';
        out.push({
          id: it.id, requestId: it.request_id, short: it.short_description, long: it.long_description, type: it.type, filesRequired: it.files_required, due: dstr(it.due_date),
          state: portalState, reviewState: it.review_state, reviewNote: it.review_state === 'rejected' ? it.review_note : '', changed: it.changed_after_issue,
          readOnly: it.my_role === 'readonly' || it.review_state === 'accepted', role: it.my_role,
          response: it.response, responseBy: it.response_by, submittedBy: it.submitted_by, submittedAt: it.submitted_at,
          links: { audits: au, workpapers: (it.tags || {}).workpapers || [], controls: (it.tags || {}).controls || [], risks: (it.tags || {}).risks || [], objectives: (it.tags || {}).objectives || [], entities: (it.tags || {}).entities || [], fsAccounts: (it.tags || {}).fs_accounts || [] },
          references: refs.filter(r => r.item_id === it.id).map(r => Object.assign(docPublic(r), { label: r.label })),
          files, prior: await priorFilesFor(req, it),
          comments: cm.filter(c => c.item_id === it.id).map(c => ({ id: c.id, author: c.author, fromAuditor: c.author_type === 'auditor', kind: c.kind, body: c.body, state: c.state, at: c.created_at })),
        });
      }
      res.json({ list: { name: list.name, listNo: list.list_no, allowDelegation: list.allow_delegation }, me: { name: req.pl.who, recipient: req.pl.link.recipient_name, account: !req.pl.link.id }, expiresAt: req.pl.link.expires_at, items: out });
    } catch (e) { console.error('[PBC portal]', e.message); res.status(500).json({ error: 'Something went wrong.' }); }
  });

  P.post(B + '/items/:id/upload', auth, rateLimit('pbc-upload', 60, 60e3), upload.array('files', 5), async (req, res) => {
    try {
      const it = await myItem(req, res, true); if (!it) return;
      if (it.submit_state === 'submitted') return res.status(409).json({ error: 'Withdraw your submission before adding files.' });
      const files = req.files || []; if (!files.length) return res.status(400).json({ error: 'No file received.' });
      const cur = await pool.query(`SELECT COUNT(*)::int AS c FROM pbc_submissions WHERE item_id=$1 AND removed_at IS NULL`, [it.id]);
      if (cur.rows[0].c + files.length > MAX_FILES_PER_ITEM) return res.status(400).json({ error: `A request can hold at most ${MAX_FILES_PER_ITEM} files.` });
      const out = [];
      for (const f of files) {
        const d = await storeFile(req.pl.tenant, it.list_id, f, { role: 'evidence', origin: 'portal_upload', uploaderName: req.pl.who, uploaderType: it.my_role === 'owner' ? 'recipient' : 'delegate', uploaderId: req.pl.recipientId, round: req.pl.list.round });
        await pool.query(`INSERT INTO pbc_submissions (tenant_id, item_id, document_id, list_id, recipient_id, submitted_by) VALUES ($1,$2,$3,$4,$5,$6)`, [req.pl.tenant, it.id, d.id, it.list_id, req.pl.recipientId, req.pl.who]);
        out.push(docPublic(d));
      }
      await pool.query(`UPDATE pbc_items SET submit_state=CASE WHEN submit_state='not_started' THEN 'in_progress' ELSE submit_state END, updated_at=NOW() WHERE id=$1`, [it.id]);
      await logEvent(req.pl.tenant, it.list_id, it.id, 'recipient', req.pl.who, 'portal_upload', { requestId: it.request_id, files: out.map(o => ({ name: o.name, size: o.size })) }, req);
      res.json({ files: out });
    } catch (e) { if (e.status) return res.status(e.status).json({ error: e.message }); console.error('[PBC portal upload]', e.message); res.status(500).json({ error: 'The upload failed. Please try again.' }); }
  });
  P.delete(B + '/items/:id/files/:sid', auth, async (req, res) => {
    try {
      const it = await myItem(req, res, true); if (!it) return;
      if (it.submit_state === 'submitted') return res.status(409).json({ error: 'Withdraw your submission before removing files.' });
      const r = await pool.query(`UPDATE pbc_submissions SET removed_at=NOW(), removed_by=$4 WHERE id=$1 AND item_id=$2 AND recipient_id=$3 AND removed_at IS NULL RETURNING id`, [req.params.sid, it.id, req.pl.recipientId, req.pl.who]);
      if (!r.rows.length) return res.status(404).json({ error: 'File not found, or it was not uploaded by you.' });
      await logEvent(req.pl.tenant, it.list_id, it.id, 'recipient', req.pl.who, 'portal_file_removed', { requestId: it.request_id, submissionId: req.params.sid }, req);
      res.json({ ok: true });
    } catch (e) { console.error('[PBC portal]', e.message); res.status(500).json({ error: 'Something went wrong.' }); }
  });
  P.put(B + '/items/:id/response', auth, async (req, res) => {
    try {
      const it = await myItem(req, res, true); if (!it) return;
      if (it.submit_state === 'submitted') return res.status(409).json({ error: 'Withdraw your submission before editing the response.' });
      await pool.query(`UPDATE pbc_items SET response=$2, response_by=$3, response_at=NOW(), submit_state=CASE WHEN submit_state='not_started' THEN 'in_progress' ELSE submit_state END, updated_at=NOW() WHERE id=$1`, [it.id, s(req.body && req.body.text, 8000), req.pl.who]);
      await logEvent(req.pl.tenant, it.list_id, it.id, 'recipient', req.pl.who, 'portal_response', { requestId: it.request_id }, req);
      res.json({ ok: true });
    } catch (e) { console.error('[PBC portal]', e.message); res.status(500).json({ error: 'Something went wrong.' }); }
  });
  P.post(B + '/items/:id/submit', auth, async (req, res) => {
    try {
      const it = await myItem(req, res, true); if (!it) return;
      const submit = !(req.body && req.body.submit === false);
      if (submit) {
        const fc = await pool.query(`SELECT COUNT(*)::int AS c FROM pbc_submissions WHERE item_id=$1 AND removed_at IS NULL`, [it.id]);
        if (it.files_required && !fc.rows[0].c && !(it.response || '').trim()) return res.status(400).json({ error: 'Upload at least one file (or enter a response explaining why not) before submitting.' });
        if (!it.files_required && !(it.response || '').trim() && !fc.rows[0].c) return res.status(400).json({ error: 'Enter a response before submitting.' });
        await pool.query(`UPDATE pbc_items SET submit_state='submitted', submitted_by=$2, submitted_at=NOW(), review_state=CASE WHEN review_state='rejected' THEN 'none' ELSE review_state END, updated_at=NOW() WHERE id=$1`, [it.id, req.pl.who]);
      } else {
        await pool.query(`UPDATE pbc_items SET submit_state='in_progress', updated_at=NOW() WHERE id=$1`, [it.id]);
      }
      await logEvent(req.pl.tenant, it.list_id, it.id, 'recipient', req.pl.who, submit ? 'portal_submitted' : 'portal_unsubmitted', { requestId: it.request_id }, req);
      res.json({ ok: true });
    } catch (e) { console.error('[PBC portal]', e.message); res.status(500).json({ error: 'Something went wrong.' }); }
  });

  // Reuse a prior-year file the recipient is allowed to download (confirm step is in the UI)
  P.post(B + '/items/:id/reuse', auth, async (req, res) => {
    try {
      const it = await myItem(req, res, true); if (!it) return;
      if (it.submit_state === 'submitted') return res.status(409).json({ error: 'Withdraw your submission before adding files.' });
      const prior = (await priorFilesFor(req, it)).find(p => p.id === (req.body && req.body.documentId));
      if (!prior || !prior.canDownload) return res.status(403).json({ error: 'You cannot reuse that file.' });
      const dup = await pool.query(`SELECT 1 FROM pbc_submissions WHERE item_id=$1 AND document_id=$2 AND removed_at IS NULL`, [it.id, prior.id]);
      if (dup.rows.length) return res.status(409).json({ error: 'That file is already on this request.' });
      await pool.query(`INSERT INTO pbc_submissions (tenant_id, item_id, document_id, list_id, recipient_id, submitted_by, reused_from_document_id) VALUES ($1,$2,$3,$4,$5,$6,$3)`, [req.pl.tenant, it.id, prior.id, it.list_id, req.pl.recipientId, req.pl.who]);
      await pool.query(`UPDATE pbc_items SET submit_state=CASE WHEN submit_state='not_started' THEN 'in_progress' ELSE submit_state END, updated_at=NOW() WHERE id=$1`, [it.id]);
      await logEvent(req.pl.tenant, it.list_id, it.id, 'recipient', req.pl.who, 'portal_file_reused', { requestId: it.request_id, documentId: prior.id }, req);
      res.json({ ok: true });
    } catch (e) { console.error('[PBC portal]', e.message); res.status(500).json({ error: 'Something went wrong.' }); }
  });

  // Questions
  P.post(B + '/items/:id/comments', auth, async (req, res) => {
    try {
      const it = await myItem(req, res, false); if (!it) return;
      const body = s(req.body && req.body.body, 4000).trim(); if (!body) return res.status(400).json({ error: 'Write a message.' });
      await pool.query(`INSERT INTO pbc_comments (tenant_id, item_id, list_id, author, author_type, kind, body, audience, state) VALUES ($1,$2,$3,$4,'recipient','question',$5,'recipient','open')`, [req.pl.tenant, it.id, it.list_id, req.pl.who, body]);
      await logEvent(req.pl.tenant, it.list_id, it.id, 'recipient', req.pl.who, 'portal_question', { requestId: it.request_id }, req);
      res.json({ ok: true });
    } catch (e) { console.error('[PBC portal]', e.message); res.status(500).json({ error: 'Something went wrong.' }); }
  });

  // Share or hand off to another person: they get their own link; the original keeps visibility.
  P.post(B + '/items/:id/delegate', auth, async (req, res) => {
    try {
      const it = await myItem(req, res, true); if (!it) return;
      if (!req.pl.list.allow_delegation) return res.status(403).json({ error: 'Delegation is turned off for this request list.' });
      if (it.my_role !== 'owner') return res.status(403).json({ error: 'Only the owner of a request can share it.' });
      const b = req.body || {}; const name = s(b.name, 200).trim(), email = s(b.email, 200).trim();
      if (name.length < 2 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'Enter the person’s name and a valid email address.' });
      const mode = b.mode === 'handoff' ? 'handoff' : 'share';
      let rid = (await pool.query(`SELECT id FROM pbc_recipients WHERE tenant_id=$1 AND LOWER(email)=LOWER($2) LIMIT 1`, [req.pl.tenant, email])).rows[0];
      if (!rid) rid = (await pool.query(`INSERT INTO pbc_recipients (tenant_id, name, email, kind, created_by) VALUES ($1,$2,$3,'other',$4) RETURNING id`, [req.pl.tenant, name, email, 'portal: ' + req.pl.who])).rows[0];
      if (rid.id === req.pl.recipientId) return res.status(400).json({ error: 'That is you.' });
      await pool.query(`INSERT INTO pbc_assignments (item_id, recipient_id, tenant_id, role, delegated_from, mode) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (item_id, recipient_id) DO UPDATE SET role=EXCLUDED.role, delegated_from=EXCLUDED.delegated_from, mode=EXCLUDED.mode`,
        [it.id, rid.id, req.pl.tenant, mode === 'handoff' ? 'owner' : 'delegate', req.pl.recipientId, mode]);
      if (mode === 'handoff') await pool.query(`UPDATE pbc_assignments SET role='readonly', mode='handed off' WHERE item_id=$1 AND recipient_id=$2`, [it.id, req.pl.recipientId]);
      // One link per list per recipient: reuse a live one's existence, otherwise issue. A fresh passcode is shown to the delegator once to pass on.
      const link = await createLink(req.pl.tenant, req.pl.list, rid.id, 14, '', 'portal: ' + req.pl.who, 'delegation');
      await logEvent(req.pl.tenant, it.list_id, it.id, 'recipient', req.pl.who, 'delegated', { requestId: it.request_id, to: name, email, mode }, req);
      res.json({ url: baseUrl(req) + link.path, passcode: link.passcode, expiresAt: link.expiresAt, mode });
    } catch (e) { console.error('[PBC portal]', e.message); res.status(500).json({ error: 'Something went wrong.' }); }
  });

  // Downloads: a ticket (valid for minutes, single use), then the file.
  P.post(B + '/download-ticket', auth, async (req, res) => {
    try {
      const docId = req.body && req.body.documentId; if (!/^[0-9a-f-]{36}$/i.test(String(docId))) return res.status(404).json({ error: 'File not found.' });
      const { rows } = await pool.query(`SELECT * FROM pbc_documents WHERE id=$1 AND tenant_id=$2`, [docId, req.pl.tenant]); const d = rows[0];
      if (!d) return res.status(404).json({ error: 'File not found.' });
      let allowed = false;
      // Own upload on an item assigned to this recipient
      // Content is limited to the person who uploaded it, and to the owner who delegated the item to that uploader.
      const own = await pool.query(`SELECT 1 FROM pbc_submissions s JOIN pbc_assignments a ON a.item_id=s.item_id AND a.recipient_id=$2
         WHERE s.document_id=$1 AND s.removed_at IS NULL AND s.list_id=$3
           AND (s.recipient_id=$2 OR EXISTS (SELECT 1 FROM pbc_assignments b WHERE b.item_id=s.item_id AND b.recipient_id=s.recipient_id AND b.delegated_from=$2)) LIMIT 1`, [d.id, req.pl.recipientId, req.pl.list.id]);
      if (own.rows.length && d.role === 'evidence') allowed = true;
      // Shared reference document on an item assigned to this recipient
      if (!allowed) { const r = await pool.query(`SELECT 1 FROM pbc_reference_docs rd JOIN pbc_assignments a ON a.item_id=rd.item_id AND a.recipient_id=$2 WHERE rd.document_id=$1 AND rd.shared_with_recipient LIMIT 1`, [d.id, req.pl.recipientId]); allowed = r.rows.length > 0; }
      // Prior-year file the recipient originally uploaded
      if (!allowed) {
        const items = (await pool.query(`SELECT i.* FROM pbc_items i JOIN pbc_assignments a ON a.item_id=i.id AND a.recipient_id=$1 WHERE i.list_id=$2`, [req.pl.recipientId, req.pl.list.id])).rows;
        for (const it of items) { const pf = await priorFilesFor(req, it); if (pf.some(p => p.id === d.id && p.canDownload)) { allowed = true; break; } }
      }
      if (!allowed) return res.status(403).json({ error: 'You do not have access to that file.' });
      const ticket = newToken();
      await pool.query(`INSERT INTO pbc_download_tickets (ticket_hash, tenant_id, document_id, link_id, actor, expires_at) VALUES ($1,$2,$3,$4,$5, NOW() + interval '3 minutes')`, [hashSession(ticket), req.pl.tenant, d.id, req.pl.link.id || null, req.pl.who]);
      await pool.query(`DELETE FROM pbc_download_tickets WHERE expires_at < NOW() - interval '1 day'`);
      res.json({ url: '/pbc-portal/dl/' + ticket });
    } catch (e) { console.error('[PBC portal]', e.message); res.status(500).json({ error: 'Something went wrong.' }); }
  });
  }
  portalRoutes(P, portalAuth, '');

  P.use(errH);
  app.use('/pbc-portal/api', P);
  app.get('/pbc-portal/dl/:ticket', portalHeaders, async (req, res) => {
    try {
      await ready;
      const { rows } = await pool.query(`UPDATE pbc_download_tickets SET used_at=NOW() WHERE ticket_hash=$1 AND used_at IS NULL AND expires_at > NOW() RETURNING *`, [hashSession(String(req.params.ticket).slice(0, 100))]);
      if (!rows.length) return res.status(410).send('This download link has expired or was already used.');
      const d = (await pool.query(`SELECT * FROM pbc_documents WHERE id=$1`, [rows[0].document_id])).rows[0];
      if (!d) return res.status(404).send('File not found.');
      const l = rows[0].link_id ? ((await pool.query(`SELECT bound_name, list_id FROM pbc_links WHERE id=$1`, [rows[0].link_id])).rows[0] || {}) : {};
      await logEvent(rows[0].tenant_id, l.list_id || d.list_id, null, 'recipient', rows[0].actor || l.bound_name || 'recipient', 'portal_download', { documentId: d.id, name: d.original_name }, req);
      await streamDoc(res, d);
    } catch (e) { console.error('[PBC portal dl]', e.message); if (!res.headersSent) res.status(500).send('Download failed.'); else res.destroy(); }
  });

  console.log('[PBC] document request module mounted');
};

// Fail-closed guard for contributor login accounts. Mounted from server.js right after the session/tenant middleware,
// independent of PBC_ENABLED: a contributor can reach only /api/auth/*, /api/pbc/my/* and /api/pbc/status, and is
// pinned to the environment(s) they were assigned (never the default tenant fallback).
module.exports.contributorGuard = function contributorGuard(pool) {
  const ALLOW = [/^\/api\/auth\//, /^\/api\/pbc\/my(\/|$)/, /^\/api\/pbc\/status$/, /^\/api\/default-tenant-id$/];
  return async function pbcContributorGuard(req, res, next) {
    try {
      const u = req.currentUser;
      if (!u || u.is_superadmin || u.role !== 'contributor') return next();
      if (!ALLOW.some(re => re.test(req.path))) return res.status(403).json({ error: 'Your account can only use Audit Requests.' });
      const { rows } = await pool.query('SELECT tenant_id FROM user_tenants WHERE user_id=$1 ORDER BY tenant_id', [u.user_id]);
      if (!rows.length) return res.status(403).json({ error: 'No company environment is assigned to your account.' });
      const want = req.query.tenant_id || (req.body && req.body.tenant_id) || req.headers['x-tenant-id'];
      req.currentTenantId = (rows.find(r => r.tenant_id === want) || rows[0]).tenant_id;
      next();
    } catch (e) { console.error('[PBC] contributor guard failed:', e.message); res.status(500).json({ error: 'Could not verify access.' }); }
  };
};

/* WaveFire Audit — Audit Requests (document request / PBC) auditor UI.
 * Self-contained: loaded by one <script src="/pbc-auditor.js" defer> tag in index.html.
 * Adds an "Audit Requests" item to the Audits page left menu (below Audits, above Audit Findings)
 * only when the server reports PBC_ENABLED. All data goes through /api/pbc/* (the app's normal session). */
(function () {
  'use strict';
  if (window.__pbcAuditorLoaded) return; window.__pbcAuditorLoaded = true;

  // ── helpers ──
  function h(tag, attrs) {
    var e = document.createElement(tag);
    if (attrs) for (var k in attrs) {
      var v = attrs[k]; if (v === false || v == null) continue;
      if (k === 'class') e.className = v; else if (k === 'text') e.textContent = v;
      else if (k === 'style') e.setAttribute('style', v);
      else if (k.slice(0, 2) === 'on') e.addEventListener(k.slice(2), v);
      else if (k === 'value') e.value = v; else if (k === 'checked') e.checked = !!v;
      else e.setAttribute(k, v === true ? '' : v);
    }
    (function add(list) { for (var i = 0; i < list.length; i++) { var c = list[i]; if (c == null || c === false) continue; if (Array.isArray(c)) add(c); else e.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c); } })(Array.prototype.slice.call(arguments, 2));
    return e;
  }
  function clear(n) { while (n.firstChild) n.removeChild(n.firstChild); }
  function fmtDT(v) { if (!v) return ''; var d = new Date(v); return isNaN(d) ? '' : d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) + ' ' + d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }); }
  function fmtD(v) { if (!v) return ''; var d = new Date(String(v).slice(0, 10) + 'T00:00:00'); return isNaN(d) ? '' : d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }); }
  function fmtSize(n) { n = Number(n) || 0; if (n < 1024) return n + ' B'; if (n < 1048576) return (n / 1024).toFixed(1) + ' KB'; return (n / 1048576).toFixed(1) + ' MB'; }
  function ftype(f) { var m = /\.([A-Za-z0-9]+)$/.exec(f.name || ''); return m ? m[1].toUpperCase() : (f.mime || 'File'); }
  function toast(msg, bad) { var t = h('div', { class: 'pbc-toast' + (bad ? ' bad' : ''), text: msg }); document.body.appendChild(t); setTimeout(function () { t.remove(); }, bad ? 6000 : 2800); }
  async function api(method, path, body, form) {
    var o = { method: method, headers: {}, credentials: 'same-origin' };
    if (form) o.body = form; else if (body !== undefined) { o.headers['Content-Type'] = 'application/json'; o.body = JSON.stringify(body); }
    var r = await fetch('/api/pbc' + path, o), d = {}; try { d = await r.json(); } catch (e) {}
    if (!r.ok) throw new Error(d.error || ('Request failed (' + r.status + ')'));
    return d;
  }
  function fail(e) { toast(e.message || String(e), true); }
  function copy(text) { (navigator.clipboard ? navigator.clipboard.writeText(text) : Promise.reject()).then(function () { toast('Copied'); }, function () { window.prompt('Copy:', text); }); }
  function download(name, text, mime) { var a = h('a', { href: URL.createObjectURL(new Blob([text], { type: mime || 'text/csv' })), download: name }); document.body.appendChild(a); a.click(); a.remove(); }
  function csvCell(v) { v = String(v == null ? '' : v); return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; }

  var KINDS = [['controls', 'Internal controls'], ['workpapers', 'Workpapers'], ['risks', 'Risks'], ['objectives', 'Control objectives'], ['entities', 'Assessment entities'], ['fs_accounts', 'Financial statement accounts']];
  var LKINDS = [['workpaper', 'Workpapers'], ['control', 'Internal controls'], ['entity', 'Assessment entities'], ['fs_account', 'Financial statement accounts'], ['round', 'Testing rounds']];
  var STATUS_COLORS = { outstanding: '#e8ecf2', 'in progress': '#fdf1d9', received: '#dbe9fb', accepted: '#dff3e8', rejected: '#fbe3e3', withdrawn: '#eee' };

  // ── styles ──
  var css = '.pbc-ov{position:fixed;inset:0;background:rgba(15,30,55,.5);z-index:9000;display:flex;align-items:center;justify-content:center;padding:2vh 2vw}' +
    '.pbc-win{background:var(--bg-primary,#fff);color:var(--text-primary,#1a2433);border-radius:10px;width:min(1400px,96vw);max-height:96vh;display:flex;flex-direction:column;box-shadow:0 12px 40px rgba(0,0,0,.35);font-size:13px}' +
    '.pbc-win.sm{width:min(560px,96vw)}.pbc-win.md{width:min(820px,96vw)}' +
    '.pbc-hd{padding:14px 18px;border-bottom:1px solid var(--border-light,#e1e5ec);display:flex;gap:12px;align-items:center;justify-content:space-between}.pbc-hd h2{margin:0;font-size:16px}' +
    '.pbc-bd{padding:14px 18px;overflow:auto;flex:1;min-height:0}.pbc-ft{padding:10px 18px;border-top:1px solid var(--border-light,#e1e5ec);display:flex;gap:8px;justify-content:flex-end;align-items:center}' +
    '.pbc-win button,.pbc-win input,.pbc-win select,.pbc-win textarea{font:inherit}.pbc-b{padding:6px 12px;border:1px solid var(--border-medium,#b9c1ce);border-radius:6px;background:var(--bg-primary,#fff);color:inherit;cursor:pointer}' +
    '.pbc-b.p{background:var(--wf-navy,#38628C);border-color:var(--wf-navy,#38628C);color:#fff}.pbc-b.d{color:#b83232}.pbc-b:disabled{opacity:.5;cursor:default}.pbc-b.l{border:none;background:none;color:var(--wf-navy,#38628C);text-decoration:underline;padding:0 4px}' +
    '.pbc-in{box-sizing:border-box;padding:6px 9px;border:1px solid var(--border-medium,#b9c1ce);border-radius:6px;background:var(--bg-primary,#fff);color:inherit;min-width:0}textarea.pbc-in{width:100%;min-height:70px;resize:vertical}' +
    '.pbc-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}.pbc-sp{justify-content:space-between}.pbc-mut{color:var(--text-tertiary,#5f6b7a)}.pbc-sm{font-size:11px}' +
    '.pbc-tbl{width:100%;border-collapse:collapse}.pbc-tbl th{text-align:left;font-size:10px;text-transform:uppercase;letter-spacing:.4px;color:var(--text-tertiary,#5f6b7a);padding:6px 8px;border-bottom:1px solid var(--border-light,#e1e5ec);position:sticky;top:0;background:var(--bg-primary,#fff)}' +
    '.pbc-tbl td{padding:7px 8px;border-bottom:1px solid var(--border-light,#e1e5ec);vertical-align:top}.pbc-tbl tr.c{cursor:pointer}.pbc-tbl tr.c:hover{background:var(--bg-secondary,#f3f6fa)}.pbc-tbl tr.s{background:var(--bg-secondary,#eaf1f9)}' +
    '.pbc-pill{display:inline-block;padding:1px 8px;border-radius:10px;font-size:11px;background:#e8ecf2;white-space:nowrap}.pbc-chip{display:inline-flex;align-items:center;gap:4px;background:var(--bg-secondary,#eef1f6);border:1px solid var(--border-light,#d9dee7);border-radius:4px;padding:1px 6px;margin:2px 4px 2px 0;font-size:11px}.pbc-chip i{cursor:pointer;font-style:normal;opacity:.6}' +
    '.pbc-split{display:flex;gap:14px;min-height:0}.pbc-main{flex:1;min-width:0}.pbc-drawer{width:430px;flex-shrink:0;border-left:1px solid var(--border-light,#e1e5ec);padding-left:14px;overflow:auto;max-height:68vh}' +
    '.pbc-sec{margin:12px 0 4px;font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.5px;color:var(--text-tertiary,#5f6b7a)}' +
    '.pbc-tabs{display:flex;gap:2px;border-bottom:1px solid var(--border-light,#e1e5ec);margin-bottom:10px}.pbc-tab{padding:6px 12px;border:none;background:none;cursor:pointer;color:var(--text-tertiary,#5f6b7a);border-bottom:2px solid transparent}.pbc-tab.on{color:inherit;font-weight:600;border-bottom-color:var(--wf-navy,#38628C)}' +
    '.pbc-box{border:1px solid var(--border-light,#d9dee7);border-radius:6px;padding:8px 10px;margin:6px 0}.pbc-mono{font-family:ui-monospace,Menlo,Consolas,monospace;background:var(--bg-secondary,#f1f3f7);padding:3px 6px;border-radius:4px;word-break:break-all;user-select:all}' +
    '.pbc-toast{position:fixed;bottom:20px;right:20px;background:#1f7a4d;color:#fff;padding:10px 16px;border-radius:6px;z-index:9500;max-width:480px}.pbc-toast.bad{background:#b83232}.pbc-warn{background:#fff8e6;border:1px solid #f1d98c;border-radius:6px;padding:8px 12px;margin-bottom:10px}';
  css += '.pbc-pg{font-size:13px;display:flex;flex-direction:column;gap:12px;min-height:0}.pbc-pg button,.pbc-pg input,.pbc-pg select,.pbc-pg textarea{font:inherit}';
  var st = document.createElement('style'); st.textContent = css; document.head.appendChild(st);

  // ── modal plumbing ──
  var stack = [];
  function modal(title, size, body, buttons, onClose) {
    var ov = h('div', { class: 'pbc-ov' }), bd = h('div', { class: 'pbc-bd' }, body);
    var close = function () { ov.remove(); stack = stack.filter(function (x) { return x !== ov; }); if (onClose) onClose(); };
    var win = h('div', { class: 'pbc-win ' + (size || '') }, h('div', { class: 'pbc-hd' }, h('h2', { text: title }), h('button', { class: 'pbc-b', text: 'Close', onclick: close })), bd);
    if (buttons && buttons.length) win.appendChild(h('div', { class: 'pbc-ft' }, buttons));
    ov.appendChild(win); document.body.appendChild(ov); stack.push(ov);
    return { ov: ov, win: win, body: bd, close: close, setTitle: function (t) { win.querySelector('h2').textContent = t; } };
  }
  function confirmBox(title, msg, okText, danger) {
    return new Promise(function (res) { var m; m = modal(title, 'sm', h('p', { text: msg }), [h('button', { class: 'pbc-b', text: 'Cancel', onclick: function () { m.close(); res(false); } }), h('button', { class: 'pbc-b ' + (danger ? 'd' : 'p'), text: okText || 'OK', onclick: function () { res(true); m.close(); } })], function () { res(false); }); });
  }
  function promptBox(title, label, ok, multiline) {
    return new Promise(function (res) { var inp = multiline ? h('textarea', { class: 'pbc-in' }) : h('input', { class: 'pbc-in', style: 'width:100%' }), m;
      m = modal(title, 'sm', [h('label', { text: label, style: 'display:block;margin-bottom:6px' }), inp], [h('button', { class: 'pbc-b', text: 'Cancel', onclick: function () { m.close(); res(null); } }), h('button', { class: 'pbc-b p', text: ok || 'OK', onclick: function () { var v = inp.value.trim(); if (!v) return; res(v); m.close(); } })], function () { res(null); }); inp.focus(); });
  }

  // ── reference data for tag pickers (lazy, cached) ──
  var REF = null;
  async function refData() {
    if (REF) return REF; REF = { audits: [], controls: [], workpapers: [], risks: [], objectives: [], entities: [], fs_accounts: [] };
    var get = async function (u) { try { var r = await fetch(u, { credentials: 'same-origin' }); return r.ok ? await r.json() : []; } catch (e) { return []; } };
    var res = await Promise.all([get('/api/audits'), get('/api/controls'), get('/api/workpapers'), get('/api/risks'), get('/api/control-objectives'), get('/api/entities'), get('/api/fs-accounts')]);
    var arr = function (x) { return Array.isArray(x) ? x : (x && (x.rows || x.items)) || []; };
    REF.auditRows = arr(res[0]); REF.audits = REF.auditRows.map(function (a) { return a.name; }).filter(Boolean);
    REF.controls = arr(res[1]).map(function (c) { return c.id + (c.name ? ' — ' + c.name : ''); });
    REF.workpapers = arr(res[2]).map(function (w) { return (w.ref || w.id) + (w.name ? ' — ' + w.name : ''); });
    REF.risks = arr(res[3]).map(function (r) { return r.id + (r.name ? ' — ' + r.name : ''); });
    REF.objectives = arr(res[4]).map(function (o) { return o.id + (o.title ? ' — ' + o.title : ''); });
    REF.entities = arr(res[5]).map(function (e) { return (e.name || e.id); });
    REF.fs_accounts = arr(res[6]).map(function (f) { return (f.code ? f.code + ' — ' : '') + (f.description || f.id); });
    return REF;
  }
  var dlId = 0;
  // ── Audit picker: one or more audits, or "No audit". Same filters as the Audits page (type, status, show archived, internal control). ──
  var ctxAudit = ''; // audit the user came from (header button on an audit); pre-selects, can be changed
  function auditRows(R) {
    var src = [];
    try { if (typeof AUDITS !== 'undefined' && AUDITS && AUDITS.length) src = AUDITS; } catch (e) {}
    if (!src.length) src = R.auditRows || [];
    return src.map(function (a) { return { name: a.name, type: a.type || '', status: String(a.status || '').toLowerCase(), period: a.period || '' }; }).filter(function (x) { return x.name; });
  }
  function auditsWithControl(id) {
    var out = {}; try { (typeof WORKPAPERS !== 'undefined' ? WORKPAPERS : []).forEach(function (w) { var ids = [].concat.apply([], (w.risks || []).map(function (r) { return r.controls || []; })); if (ids.indexOf(id) >= 0) out[w.auditName] = true; }); } catch (e) {}
    return out;
  }
  function auditPicker(R, initial) {
    var sel = {}; (initial || []).forEach(function (a) { sel[a] = true; });
    var rows = auditRows(R); (initial || []).forEach(function (a) { if (!rows.some(function (r) { return r.name === a; })) rows.push({ name: a, type: '', status: '', period: '' }); });
    var F = { q: '', type: '', status: '', archived: false, control: '' };
    var hasCtl = false; try { hasCtl = typeof WORKPAPERS !== 'undefined' && WORKPAPERS.length > 0; } catch (e) {}
    var types = ['SOX', 'Operations', 'IT / Systems', 'Financial', 'Compliance', 'Vendor']; rows.forEach(function (r) { if (r.type && types.indexOf(r.type) < 0) types.push(r.type); });
    var stats = ['planned', 'active', 'closed', 'locked', 'archive']; rows.forEach(function (r) { if (r.status && stats.indexOf(r.status) < 0) stats.push(r.status); });
    var cap = function (t) { return t.charAt(0).toUpperCase() + t.slice(1); };
    var none = h('input', { type: 'checkbox' }), chips = h('div'), list = h('div', { style: 'max-height:190px;overflow:auto;border:1px solid var(--border-light,#d9dee7);border-radius:6px;padding:4px 6px' }), clr = h('button', { class: 'pbc-b l', style: 'display:none', text: 'Clear filters' });
    var iQ = h('input', { class: 'pbc-in', placeholder: 'Search audits', style: 'width:150px', oninput: function () { F.q = iQ.value.toLowerCase(); draw(); } });
    var sType = h('select', { class: 'pbc-in', onchange: function () { F.type = sType.value; draw(); } }, h('option', { value: '', text: 'All types' }), types.map(function (t) { return h('option', { value: t, text: t }); }));
    var sStat = h('select', { class: 'pbc-in', onchange: function () { F.status = sStat.value; draw(); } }, h('option', { value: '', text: 'All statuses' }), stats.map(function (t) { return h('option', { value: t, text: cap(t) }); }));
    var cArch = h('input', { type: 'checkbox', onchange: function () { F.archived = cArch.checked; draw(); } });
    var dlc = 'pbcdl-ctl' + (++dlId), dl = h('datalist', { id: dlc }); (R.controls || []).slice(0, 2000).forEach(function (o) { dl.appendChild(h('option', { value: o })); });
    var iCtl = h('input', { class: 'pbc-in', list: dlc, placeholder: 'Internal control', style: 'width:170px' + (hasCtl ? '' : ';display:none'), oninput: function () { F.control = (iCtl.value.split(' — ')[0] || '').trim(); draw(); } });
    clr.onclick = function () { F = { q: '', type: '', status: '', archived: false, control: '' }; iQ.value = ''; sType.value = ''; sStat.value = ''; cArch.checked = false; iCtl.value = ''; draw(); };
    none.addEventListener('change', function () { sel = {}; draw(); });
    var started = false, lastSig = '', out = { el: null, focus: function () { iQ.focus(); }, get: function () { return Object.keys(sel); }, onChange: null };
    function draw() {
      none.checked = !Object.keys(sel).length;
      clear(chips); Object.keys(sel).forEach(function (a) { chips.appendChild(h('span', { class: 'pbc-chip' }, a, h('i', { text: '×', onclick: function () { delete sel[a]; draw(); } }))); });
      var withCtl = F.control ? auditsWithControl(F.control) : null, shown = 0; clear(list);
      rows.forEach(function (r) {
        if (F.q && r.name.toLowerCase().indexOf(F.q) < 0) return; if (F.type && r.type !== F.type) return; if (F.status && r.status !== F.status) return;
        if (!F.archived && r.status === 'archive' && !sel[r.name]) return; if (withCtl && !withCtl[r.name]) return;
        shown++; var c = h('input', { type: 'checkbox', checked: !!sel[r.name], onchange: function () { if (c.checked) sel[r.name] = true; else delete sel[r.name]; draw(); } });
        list.appendChild(h('label', { style: 'display:flex;gap:6px;align-items:baseline;padding:2px 0' }, c, h('span', { text: r.name }), h('span', { class: 'pbc-mut pbc-sm', text: [r.type, cap(r.status), r.period].filter(Boolean).join(' · ') })));
      });
      if (!rows.length) list.appendChild(h('div', { class: 'pbc-mut', text: 'No audits exist yet. Choose No audit, or create an audit first.' })); else if (!shown) list.appendChild(h('div', { class: 'pbc-mut', text: 'No audits match these filters.' }));
      clr.style.display = (F.q || F.type || F.status || F.archived || F.control) ? '' : 'none';
      var sig = Object.keys(sel).sort().join('|'); if (started && sig !== lastSig) { lastSig = sig; if (out.onChange) out.onChange(); }
    }
    var el = h('div', null,
      h('label', { style: 'display:flex;gap:6px;align-items:center;margin-bottom:6px' }, none, h('b', { text: 'No audit' }), h('span', { class: 'pbc-mut', text: '(not linked to any audit)' })),
      h('div', { class: 'pbc-row', style: 'margin-bottom:6px' }, iQ, sType, sStat, h('label', { class: 'pbc-row', style: 'gap:4px' }, cArch, 'Show archived'), iCtl, clr, dl),
      chips, list);
    out.el = el; draw(); started = true; lastSig = Object.keys(sel).sort().join('|');
    return out;
  }

  // Dropdown multi-select (search, checkboxes, select all, add a typed value): returns {el, get(), set(vals), setDisabled(b)}
  function chipEditor(initial, options, label) {
    var vals = (initial || []).slice(), opts = (options || []).slice(0, 5000), disabled = false, panel = null;
    var wrap = h('div'), chips = h('div', { style: 'margin-top:4px' }), txt = h('span'), btn = h('button', { class: 'pbc-b', type: 'button', style: 'width:100%;display:flex;justify-content:space-between;align-items:center;gap:8px;text-align:left' }, txt, h('span', { class: 'pbc-mut', text: '▾' }));
    var noun = String(label || 'items').toLowerCase();
    function summary() { txt.textContent = vals.length ? vals.length + ' selected' : 'Select ' + noun + '…'; btn.disabled = disabled; btn.style.opacity = disabled ? '.7' : ''; }
    function drawChips() { clear(chips); vals.forEach(function (v) { chips.appendChild(h('span', { class: 'pbc-chip' }, v, disabled ? null : h('i', { text: '×', onclick: function () { vals.splice(vals.indexOf(v), 1); drawChips(); if (panel) panel.redraw(); } }))); }); summary(); }
    function closePanel() { if (!panel) return; panel.el.remove(); document.removeEventListener('mousedown', outside, true); document.removeEventListener('keydown', esc, true); window.removeEventListener('resize', closePanel); document.removeEventListener('scroll', onScroll, true); panel = null; }
    function outside(e) { if (panel && !panel.el.contains(e.target) && !btn.contains(e.target)) closePanel(); }
    function esc(e) { if (e.key === 'Escape') { e.stopPropagation(); closePanel(); } }
    function onScroll(e) { if (panel && !panel.el.contains(e.target)) closePanel(); }
    function openPanel() {
      if (disabled || panel) return;
      var q = h('input', { class: 'pbc-in', placeholder: 'Search ' + noun, style: 'width:100%' }), list = h('div', { style: 'max-height:230px;overflow:auto;margin:6px 0' }), foot = h('div', { class: 'pbc-row pbc-sp' });
      var el = h('div', { class: 'pbc-dd', style: 'position:fixed;z-index:9600;background:var(--bg-primary,#fff);color:var(--text-primary,#1a2433);border:1px solid var(--border-medium,#b9c1ce);border-radius:8px;box-shadow:0 8px 24px rgba(0,0,0,.25);padding:8px;font-size:13px' }, q, list, foot);
      var shown = [];
      function redraw() {
        var ql = q.value.trim().toLowerCase(); clear(list); clear(foot);
        var pool = vals.filter(function (v) { return opts.indexOf(v) < 0; }).concat(opts); shown = [];
        pool.forEach(function (o) { if (ql && o.toLowerCase().indexOf(ql) < 0) return; if (shown.length >= 300) return; shown.push(o); });
        shown.forEach(function (o) { var c = h('input', { type: 'checkbox', checked: vals.indexOf(o) >= 0, onchange: function () { var k = vals.indexOf(o); if (c.checked && k < 0) vals.push(o); else if (!c.checked && k >= 0) vals.splice(k, 1); drawChips(); updFoot(); } }); list.appendChild(h('label', { style: 'display:flex;gap:6px;align-items:baseline;padding:3px 2px;cursor:pointer' }, c, h('span', { text: o }))); });
        if (!shown.length) list.appendChild(h('div', { class: 'pbc-mut', style: 'padding:4px 2px', text: opts.length ? 'No match.' : 'Nothing to pick from yet.' }));
        var raw = q.value.trim(); if (raw && !pool.some(function (o) { return o.toLowerCase() === raw.toLowerCase(); })) list.appendChild(h('div', { style: 'padding:4px 2px' }, h('button', { class: 'pbc-b l', type: 'button', text: 'Add “' + raw + '”', onclick: function () { vals.push(raw); q.value = ''; drawChips(); redraw(); } })));
        if (pool.length > shown.length && shown.length >= 300) list.appendChild(h('div', { class: 'pbc-mut pbc-sm', style: 'padding:4px 2px', text: 'Showing the first 300. Type to narrow the list.' }));
        updFoot();
      }
      function updFoot() { clear(foot); foot.appendChild(h('div', { class: 'pbc-row' }, h('button', { class: 'pbc-b l', type: 'button', text: 'Select all shown', onclick: function () { shown.forEach(function (o) { if (vals.indexOf(o) < 0) vals.push(o); }); drawChips(); redraw(); } }), h('button', { class: 'pbc-b l', type: 'button', text: 'Clear all', onclick: function () { vals.length = 0; drawChips(); redraw(); } }))); foot.appendChild(h('div', { class: 'pbc-row' }, h('span', { class: 'pbc-mut pbc-sm', text: vals.length + ' selected' }), h('button', { class: 'pbc-b p', type: 'button', text: 'Done', onclick: closePanel }))); }
      q.addEventListener('input', redraw);
      document.body.appendChild(el); panel = { el: el, redraw: redraw }; redraw();
      var r = btn.getBoundingClientRect(), w = Math.max(r.width, 320); el.style.width = w + 'px'; el.style.left = Math.max(8, Math.min(r.left, window.innerWidth - w - 8)) + 'px';
      var ph = el.offsetHeight; el.style.top = (r.bottom + 4 + ph > window.innerHeight && r.top - 4 - ph > 0 ? r.top - 4 - ph : r.bottom + 4) + 'px';
      document.addEventListener('mousedown', outside, true); document.addEventListener('keydown', esc, true); window.addEventListener('resize', closePanel); document.addEventListener('scroll', onScroll, true);
      q.focus();
    }
    btn.addEventListener('click', function (e) { e.preventDefault(); if (panel) closePanel(); else openPanel(); });
    wrap.appendChild(btn); wrap.appendChild(chips); drawChips();
    return { el: wrap, get: function () { return vals.slice(); }, set: function (v) { vals = (v || []).slice(); drawChips(); if (panel) panel.redraw(); }, setDisabled: function (b) { disabled = !!b; if (disabled) closePanel(); drawChips(); } };
  }

  // Tag fields shared by New list and Edit list. Internal controls can follow the controls linked to the chosen audits.
  function listTagFields(R, tags, picker, syncInit, isEdit) {
    var eds = {}, wrap = h('div'), sync = h('input', { type: 'checkbox' }), note = h('div', { class: 'pbc-mut pbc-sm', style: 'margin:0 0 6px' }), seq = 0;
    sync.checked = !!syncInit;
    var syncRow = h('label', { style: 'display:flex;gap:6px;align-items:center;margin:2px 0 2px' }, sync, 'Keep in sync with the internal controls linked to the selected audits');
    LKINDS.forEach(function (k) {
      if (k[0] === 'round' && !isEdit) return;
      var opts = { workpaper: R.workpapers, control: R.controls, entity: R.entities, fs_account: R.fs_accounts, round: ['Prelim', 'Rollforward', 'Final'] }[k[0]];
      eds[k[0]] = chipEditor((tags || {})[k[0]] || [], opts, k[1]);
      wrap.appendChild(h('div', { class: 'pbc-sec', text: k[1] + (isEdit ? '' : ' (optional)') }));
      if (k[0] === 'control') { wrap.appendChild(syncRow); wrap.appendChild(note); }
      wrap.appendChild(eds[k[0]].el);
    });
    function on() { return sync.checked && picker.get().length > 0; }
    async function refresh() {
      var has = picker.get().length > 0; sync.disabled = !has; eds.control.setDisabled(on());
      if (!has) { note.textContent = 'Choose at least one audit to follow its linked controls. Controls selected below stay as they are.'; return; }
      if (!sync.checked) { note.textContent = 'Controls selected below stay as they are. Later changes to the controls linked to these audits are not reflected.'; return; }
      note.textContent = 'Shows the internal controls linked to the selected audits and updates automatically when they change.';
      var my = ++seq; try { var d = await api('POST', '/audit-controls', { audits: picker.get() }); if (my === seq && on()) eds.control.set(d.controls); } catch (e) { fail(e); }
    }
    sync.addEventListener('change', refresh); picker.onChange = refresh; refresh();
    return { el: wrap, eds: eds, syncOn: on, tags: function () { var t = {}; Object.keys(eds).forEach(function (k) { t[k] = eds[k].get(); }); return t; } };
  }

  // ══════════════ Manager ══════════════
  var mgr = null;
  async function openManager(opts) {
    ctxAudit = (opts && opts.audit) || '';
    var sec = document.getElementById('aud-section-pbc'); if (!sec) return;
    var F = { status: 'open', q: '', audit: ctxAudit, workpaper: '', entity: '', fs_account: '', needs: false };
    var body = h('div', { class: 'pbc-pg' }), tableWrap = h('div');
    clear(sec); sec.appendChild(body);
    mgr = { ov: body };
    body.appendChild(h('div', null, h('div', { class: 'pt', text: 'Audit Requests' }), h('div', { class: 'ps', text: 'Request lists, recipients and uploaded documents for your audits.' })));
    var sStatus = h('select', { class: 'pbc-in', onchange: function () { F.status = sStatus.value; load(); } }, h('option', { value: 'open', text: 'Open lists' }), h('option', { value: 'closed', text: 'Closed lists' }), h('option', { value: 'all', text: 'All lists' }));
    var sAudit = h('select', { class: 'pbc-in', onchange: function () { F.audit = sAudit.value; load(); } }, h('option', { value: '', text: 'All audits' }));
    var iQ = h('input', { class: 'pbc-in', placeholder: 'Search list name or request text (PBC, document request)', style: 'min-width:280px', oninput: debounce(function () { F.q = iQ.value; load(); }, 300) });
    var iWp = h('input', { class: 'pbc-in', placeholder: 'Workpaper', style: 'width:130px', list: 'pbc-dl-wp', oninput: debounce(function () { F.workpaper = iWp.value; load(); }, 400) });
    var iEn = h('input', { class: 'pbc-in', placeholder: 'Assessment entity', style: 'width:150px', list: 'pbc-dl-en', oninput: debounce(function () { F.entity = iEn.value; load(); }, 400) });
    var iFs = h('input', { class: 'pbc-in', placeholder: 'FS account', style: 'width:140px', list: 'pbc-dl-fs', oninput: debounce(function () { F.fs_account = iFs.value; load(); }, 400) });
    var newMenu = h('div', { style: 'position:relative' });
    var newBtn = h('button', { class: 'pbc-b p', text: 'New request list ▾', onclick: function (e) { e.stopPropagation(); menu.style.display = menu.style.display === 'none' ? 'block' : 'none'; } });
    var menu = h('div', { style: 'display:none;position:absolute;top:100%;left:0;background:var(--bg-primary,#fff);border:1px solid var(--border-medium,#b9c1ce);border-radius:6px;z-index:5;min-width:240px;box-shadow:0 4px 14px rgba(0,0,0,.2)' },
      [['From scratch', function () { newListDialog(function (id) { load(); openWorkspace(id); }); }], ['Import rows (paste or spreadsheet)', function () { newListDialog(function (id) { load(); openWorkspace(id, 'import'); }, true); }], ['Roll forward from an existing list', function () { rollforwardDialog(null, function (id) { load(); openWorkspace(id); }); }]].map(function (m) { return h('div', { style: 'padding:8px 12px;cursor:pointer', text: m[0], onclick: function () { menu.style.display = 'none'; m[1](); } }); }));
    mgr.ov.addEventListener('click', function () { menu.style.display = 'none'; });
    newMenu.appendChild(newBtn); newMenu.appendChild(menu);
    body.appendChild(h('div', { class: 'pbc-row pbc-sp', style: 'margin-bottom:10px' },
      h('div', { class: 'pbc-row' }, sStatus, sAudit, iQ, iWp, iEn, iFs),
      h('div', { class: 'pbc-row' }, newMenu, h('button', { class: 'pbc-b', text: 'Roll forward', onclick: function () { rollforwardDialog(null, function (id) { load(); openWorkspace(id); }); } }), h('button', { class: 'pbc-b', text: 'Contributors', onclick: contributorsManager }), h('button', { class: 'pbc-b', text: 'Reminders', onclick: openReminders }))));
    body.appendChild(tableWrap);
    refData().then(function (R) {
      R.audits.forEach(function (a) { sAudit.appendChild(h('option', { value: a, text: a })); }); if (ctxAudit && R.audits.indexOf(ctxAudit) < 0) sAudit.appendChild(h('option', { value: ctxAudit, text: ctxAudit })); sAudit.value = F.audit;
      [['pbc-dl-wp', R.workpapers], ['pbc-dl-en', R.entities], ['pbc-dl-fs', R.fs_accounts]].forEach(function (p) { if (!document.getElementById(p[0])) { var dl = h('datalist', { id: p[0] }); p[1].slice(0, 2000).forEach(function (o) { dl.appendChild(h('option', { value: o })); }); body.appendChild(dl); } });
    });
    async function load() {
      var qs = new URLSearchParams({ status: F.status, q: F.q, audit: F.audit, workpaper: F.workpaper, entity: F.entity, fs_account: F.fs_account });
      try {
        var d = await api('GET', '/lists?' + qs.toString()); clear(tableWrap);
        var tb = h('tbody');
        if (!d.lists.length) tb.appendChild(h('tr', null, h('td', { colspan: '6', class: 'pbc-mut', text: 'No request lists match. Use New request list to create one.' })));
        d.lists.forEach(function (l) {
          tb.appendChild(h('tr', { class: 'c', onclick: function () { openWorkspace(l.id); } },
            h('td', { text: l.listNo }), h('td', null, h('div', { text: l.name }), l.audits && l.audits.length ? h('div', { class: 'pbc-mut pbc-sm', text: l.audits.join(', ') }) : null, l.status === 'draft' ? h('span', { class: 'pbc-pill', text: 'Draft' }) : null, l.toReview ? h('span', { class: 'pbc-pill', style: 'background:#dbe9fb', text: l.toReview + ' to review' }) : null),
            h('td', { text: fmtD(l.createdAt) }), h('td', { text: l.requests }), h('td', { text: l.open }),
            h('td', { onclick: function (e) { e.stopPropagation(); } }, h('button', { class: 'pbc-b l', text: 'Roll forward', onclick: function () { rollforwardDialog(l, function (id) { load(); openWorkspace(id); }); } }),
              h('button', { class: 'pbc-b l', text: 'Archive', onclick: async function () { if (await confirmBox('Archive request list', 'Archive ' + l.listNo + ' ' + l.name + '? Its recipient links stop working. Files and history are kept.', 'Archive', true)) { try { await api('POST', '/lists/' + l.id + '/archive'); load(); } catch (e) { fail(e); } } } }))));
        });
        tableWrap.appendChild(h('table', { class: 'pbc-tbl' }, h('thead', null, h('tr', null, ['Request list ID', 'Request list name', 'Date created', 'Requests', 'Open requests', ''].map(function (t) { return h('th', { text: t }); }))), tb));
      } catch (e) { fail(e); }
    }
    mgr.reload = load; load();
  }
  function debounce(fn, ms) { var t; return function () { var a = arguments, s = this; clearTimeout(t); t = setTimeout(function () { fn.apply(s, a); }, ms); }; }

  // ── New list dialog ──
  async function newListDialog(done, importMode) {
    var R = await refData();
    var name = h('input', { class: 'pbc-in', style: 'width:100%', placeholder: 'e.g. FY26 Preliminary PBC' }), round = h('select', { class: 'pbc-in' }, ['', 'Prelim', 'Rollforward', 'Final'].map(function (r) { return h('option', { value: r, text: r || '(none)' }); }));
    var picker = auditPicker(R, ctxAudit ? [ctxAudit] : []);
    var tf = listTagFields(R, {}, picker, true, false), tagWrap = tf.el;
    var m = modal('New request list', 'md', [h('div', { class: 'pbc-sec', style: 'margin-top:0', text: 'Audits' }), h('p', { class: 'pbc-mut pbc-sm', style: 'margin:0 0 6px', text: 'Link this list to one or more audits, or choose No audit. You can change this later.' }), picker.el, h('div', { class: 'pbc-sec', text: 'Name' }), name, h('div', { class: 'pbc-sec', text: 'Testing round' }), round, tagWrap],
      [h('button', { class: 'pbc-b', text: 'Cancel', onclick: function () { m.close(); } }), h('button', { class: 'pbc-b p', text: 'Create', onclick: async function () {
        try { var tags = tf.tags(); if (round.value) tags.round = [round.value];
          var d = await api('POST', '/lists', { name: name.value, round: round.value, audits: picker.get(), syncControls: tf.syncOn(), tags: tags, source: importMode ? 'import' : 'manual' });
          m.close(); done(d.id); } catch (e) { fail(e); } } })]);
    picker.focus();
  }

  // ── Roll forward dialog ──
  async function rollforwardDialog(src, done) {
    var R = await refData(); var lists = (await api('GET', '/lists?status=all')).lists;
    var pick = h('select', { class: 'pbc-in', style: 'width:100%' }, lists.slice().sort(function (a, b) { return (a.status === 'closed' ? 0 : 1) - (b.status === 'closed' ? 0 : 1); }).map(function (l) { return h('option', { value: l.id, text: l.listNo + ' — ' + l.name + (l.status === 'closed' ? ' (closed)' : '') }); }));
    if (src) pick.value = src.id;
    var name = h('input', { class: 'pbc-in', style: 'width:100%' }), round = h('select', { class: 'pbc-in' }, ['', 'Prelim', 'Rollforward', 'Final'].map(function (r) { return h('option', { value: r, text: r || '(none)' }); }));
    var picker = auditPicker(R, ctxAudit ? [ctxAudit] : []);
    var shift = h('input', { class: 'pbc-in', type: 'number', value: '365', style: 'width:90px' }), setDate = h('input', { class: 'pbc-in', type: 'date' }), keep = h('input', { type: 'checkbox', checked: true });
    var itemsBox = h('div', { style: 'max-height:170px;overflow:auto;border:1px solid var(--border-light,#d9dee7);border-radius:6px;padding:6px' }), itemChecks = [];
    async function loadItems() { clear(itemsBox); itemChecks = []; try { var d = await api('GET', '/lists/' + pick.value); if (!name.value) name.value = d.list.name.replace(/\b(19|20)\d\d\b/, function (y) { return String(+y + 1); }) + (/\b(19|20)\d\d\b/.test(d.list.name) ? '' : ' (rolled forward)'); d.items.filter(function (i) { return !i.withdrawn; }).forEach(function (i) { var c = h('input', { type: 'checkbox', checked: true }); itemChecks.push({ id: i.id, c: c }); itemsBox.appendChild(h('label', { style: 'display:block' }, c, ' ' + i.requestId + ' ' + i.short)); }); } catch (e) { fail(e); } }
    pick.addEventListener('change', function () { name.value = ''; loadItems(); }); loadItems();
    var m = modal('Roll forward a request list', 'md', [h('label', { text: 'Roll forward from' }), pick, h('div', { class: 'pbc-sec', text: 'New list name' }), name, h('div', { class: 'pbc-sec', text: 'Target audits (or No audit)' }), picker.el, h('div', { class: 'pbc-sec', text: 'Testing round' }), round,
      h('div', { class: 'pbc-sec', text: 'Due dates' }), h('div', { class: 'pbc-row' }, 'Shift every due date by', shift, 'days, or set one date for all:', setDate),
      h('div', { class: 'pbc-sec', text: 'Recipients' }), h('label', null, keep, ' Keep last year’s recipients (you can change them per request)'), h('div', { class: 'pbc-sec', text: 'Requests to carry over (uncheck to retire)' }), itemsBox,
      h('p', { class: 'pbc-mut pbc-sm', text: 'Status, files, responses and comments reset. Last year’s files remain linked, so recipients who uploaded them can see and reuse them.' })],
      [h('button', { class: 'pbc-b', text: 'Cancel', onclick: function () { m.close(); } }), h('button', { class: 'pbc-b p', text: 'Create rolled-forward list', onclick: async function () {
        try { var d = await api('POST', '/lists/' + pick.value + '/rollforward', { name: name.value, round: round.value, audits: picker.get(), shiftDays: +shift.value || 0, setDate: setDate.value || null, keepRecipients: keep.checked, skipItemIds: itemChecks.filter(function (x) { return !x.c.checked; }).map(function (x) { return x.id; }) });
          m.close(); toast(d.items + ' requests rolled forward into ' + d.listNo); done(d.id); } catch (e) { fail(e); } } })]);
  }

  // ══════════════ Workspace ══════════════
  async function openWorkspace(listId, startAt) {
    var D = null, view = 'requests', sel = null, selected = {}, docFilter = 'unchecked', tab = 'items', recipients = [], REFS = await refData();
    var content = h('div'); var ws = modal('Request list', '', content, null, function () { if (mgr && mgr.reload) mgr.reload(); });
    async function reload(keep) {
      try { D = await api('GET', '/lists/' + listId); recipients = await api('GET', '/recipients'); if (!keep) sel = null; draw(); } catch (e) { fail(e); }
    }
    function statusPill(s) { return h('span', { class: 'pbc-pill', style: 'background:' + (STATUS_COLORS[s] || '#e8ecf2'), text: s }); }
    function tagChips(tags, kinds) { var out = []; kinds.forEach(function (k) { (tags[k[0]] || []).forEach(function (v) { out.push(h('span', { class: 'pbc-chip', title: k[1] }, v)); }); }); return out; }

    function draw() {
      clear(content); var L = D.list; ws.setTitle(L.listNo + ' — ' + L.name);
      content.appendChild(h('div', { class: 'pbc-row pbc-sp' },
        h('div', null, h('div', { class: 'pbc-mut', text: 'Created ' + fmtDT(L.createdAt) + ' by ' + L.createdBy + ' · ' + L.status + (L.round ? ' · ' + L.round : '') }),
          h('div', null, L.audits.length ? L.audits.map(function (a) { return h('span', { class: 'pbc-chip', title: 'Audit' }, 'Audit: ' + a); }) : h('span', { class: 'pbc-chip', title: 'Audit' }, 'No audit'), tagChips(L.tags, LKINDS.filter(function (k) { return k[0] !== 'round'; })), (L.tags.round || []).map(function (r) { return h('span', { class: 'pbc-chip' }, 'Round: ' + r); }), h('button', { class: 'pbc-b l', text: 'Edit name and tags', onclick: editHeader }))),
        h('div', { class: 'pbc-row' },
          h('div', { class: 'pbc-row', style: 'border:1px solid var(--border-medium,#b9c1ce);border-radius:6px;overflow:hidden' }, [['requests', 'Requests'], ['documents', 'Uploaded documents']].map(function (v) { return h('button', { class: 'pbc-b', style: 'border:none;border-radius:0;' + (view === v[0] ? 'background:var(--wf-navy,#38628C);color:#fff' : ''), text: v[1], onclick: function () { view = v[0]; reload(true); } }); })),
          L.status === 'draft' ? h('button', { class: 'pbc-b p', text: 'Issue', onclick: issue }) : h('button', { class: 'pbc-b p', text: 'Links', onclick: function () { tab = 'links'; view = 'requests'; draw(); } }))));
      content.appendChild(h('div', { class: 'pbc-tabs', style: 'margin-top:10px' }, [['items', 'Items'], ['links', 'Recipients and links'], ['activity', 'Activity'], ['settings', 'Settings']].map(function (t) { return h('button', { class: 'pbc-tab' + (tab === t[0] ? ' on' : ''), text: t[1], onclick: function () { tab = t[0]; reload(true); } }); })));
      if (tab === 'items') (view === 'requests' ? drawItems : drawDocs)();
      else if (tab === 'links') drawLinks(); else if (tab === 'activity') drawActivity(); else drawSettings();
    }

    // Items grid + drawer
    function drawItems() {
      var split = h('div', { class: 'pbc-split' }), main = h('div', { class: 'pbc-main' });
      var nSel = Object.keys(selected).filter(function (k) { return selected[k]; }).length;
      main.appendChild(h('div', { class: 'pbc-row', style: 'margin-bottom:8px' }, h('button', { class: 'pbc-b p', text: 'Add request', onclick: addRequest }), h('button', { class: 'pbc-b', text: 'Paste or import rows', onclick: importRows }),
        h('button', { class: 'pbc-b', text: 'Export to CSV', onclick: exportCsv }),
        nSel ? [h('span', { class: 'pbc-mut', text: nSel + ' selected:' }), h('button', { class: 'pbc-b', text: 'Set due date', onclick: bulkDue }), h('button', { class: 'pbc-b', text: 'Assign recipients', onclick: bulkAssign }), h('button', { class: 'pbc-b', text: 'Add tag', onclick: bulkTag }), h('button', { class: 'pbc-b d', text: 'Delete / withdraw', onclick: bulkRemove })] : null));
      var tb = h('tbody');
      if (!D.items.length) tb.appendChild(h('tr', null, h('td', { colspan: '10', class: 'pbc-mut', text: 'No requests yet. Add a request, or paste rows from a spreadsheet.' })));
      D.items.forEach(function (it) {
        var chk = h('input', { type: 'checkbox', checked: !!selected[it.id], onclick: function (e) { e.stopPropagation(); selected[it.id] = e.target.checked; draw(); } });
        tb.appendChild(h('tr', { class: 'c' + (sel === it.id ? ' s' : ''), style: it.withdrawn ? 'opacity:.55' : '', onclick: function () { sel = it.id; draw(); } },
          h('td', null, chk), h('td', { text: it.requestId }), h('td', null, h('div', { text: it.short }), it.changedAfterIssue ? h('span', { class: 'pbc-pill', text: 'changed after issue' }) : null, it.openQuestions ? h('span', { class: 'pbc-pill', style: 'background:#fbe3e3', text: it.openQuestions + ' question' }) : null),
          h('td', { text: it.references.length ? it.references.length + ' file(s)' : '' }), h('td', { text: (it.response || '').slice(0, 60) + ((it.response || '').length > 60 ? '…' : '') }), h('td', { text: it.files.length || '' }),
          h('td', null, statusPill(it.status)), h('td', { text: fmtD(it.due) }), h('td', { text: it.recipients.map(function (r) { return r.name; }).join(', ') })));
      });
      main.appendChild(h('div', { style: 'overflow:auto;max-height:62vh' }, h('table', { class: 'pbc-tbl' }, h('thead', null, h('tr', null, ['', 'Request ID', 'Short description', 'Reference doc', 'Response', 'Files', 'Status', 'Due', 'Recipients'].map(function (t) { return h('th', { text: t }); }))), tb)));
      split.appendChild(main);
      var it = D.items.filter(function (x) { return x.id === sel; })[0];
      if (it) split.appendChild(drawer(it));
      content.appendChild(split);
    }

    function drawer(it) {
      var d = h('div', { class: 'pbc-drawer' }); var locked = it.withdrawn;
      d.appendChild(h('div', { class: 'pbc-row pbc-sp' }, h('b', { text: it.requestId }), h('div', null, statusPill(it.status), h('button', { class: 'pbc-b l', text: 'Close', onclick: function () { sel = null; draw(); } }))));
      var short = h('input', { class: 'pbc-in', style: 'width:100%', value: it.short, maxlength: '500' }), long = h('textarea', { class: 'pbc-in' }); long.value = it.long || '';
      var type = h('select', { class: 'pbc-in' }, [['document', 'Document'], ['inquiry', 'Inquiry'], ['report', 'Report'], ['meeting', 'Meeting']].map(function (t) { return h('option', { value: t[0], text: t[1] }); })); type.value = it.type;
      var due = h('input', { class: 'pbc-in', type: 'date', value: it.due ? String(it.due).slice(0, 10) : '' }), req = h('input', { type: 'checkbox', checked: it.filesRequired });
      d.appendChild(h('div', { class: 'pbc-sec', text: 'Short description' })); d.appendChild(short);
      d.appendChild(h('div', { class: 'pbc-sec', text: 'Long description' })); d.appendChild(long);
      d.appendChild(h('div', { class: 'pbc-row', style: 'margin-top:6px' }, type, due, h('label', null, req, ' files required')));
      var eds = {}; KINDS.forEach(function (k) { eds[k[0]] = chipEditor((it.tags || {})[k[0]] || [], REFS[k[0]], k[1]); d.appendChild(h('div', { class: 'pbc-sec', text: k[1] })); d.appendChild(eds[k[0]].el); });
      d.appendChild(h('div', { class: 'pbc-row', style: 'margin-top:8px' }, h('button', { class: 'pbc-b p', text: 'Save request', onclick: async function () { try { var tags = {}; Object.keys(eds).forEach(function (k) { tags[k] = eds[k].get(); }); await api('PUT', '/items/' + it.id, { short: short.value, long: long.value, type: type.value, due: due.value || null, filesRequired: req.checked, tags: tags }); toast('Saved'); await reload(true); } catch (e) { fail(e); } } })));
      // recipients
      d.appendChild(h('div', { class: 'pbc-sec', text: 'Recipients' }));
      var rbox = h('div', { style: 'max-height:120px;overflow:auto' }), rchecks = [];
      recipients.forEach(function (r) { var c = h('input', { type: 'checkbox', checked: it.recipients.some(function (x) { return x.id === r.id && x.role === 'owner'; }) }); rchecks.push({ id: r.id, c: c }); rbox.appendChild(h('label', { style: 'display:block' }, c, ' ' + r.name + (r.email ? ' <' + r.email + '>' : '') + (r.account ? ' (login account)' : ''))); });
      if (!recipients.length) rbox.appendChild(h('div', { class: 'pbc-mut', text: 'No recipients yet.' }));
      d.appendChild(rbox);
      d.appendChild(h('div', { class: 'pbc-row' }, h('button', { class: 'pbc-b', text: 'Save recipients', onclick: async function () { try { await api('POST', '/items/' + it.id + '/assign', { recipientIds: rchecks.filter(function (x) { return x.c.checked; }).map(function (x) { return x.id; }) }); toast('Saved'); await reload(true); } catch (e) { fail(e); } } }), h('button', { class: 'pbc-b', text: 'New recipient', onclick: function () { recipientDialog(null, function () { reload(true); }); } })));
      var chain = it.recipients.filter(function (r) { return r.role !== 'owner'; });
      if (chain.length) d.appendChild(h('div', { class: 'pbc-mut pbc-sm', text: 'Delegation: ' + chain.map(function (r) { return r.name + ' (' + (r.mode || r.role) + ')'; }).join(', ') }));
      // reference docs
      d.appendChild(h('div', { class: 'pbc-sec', text: 'Reference documents (comparison only, never evidence)' }));
      it.references.forEach(function (r) { d.appendChild(h('div', { class: 'pbc-box' }, h('div', { text: r.name }), h('div', { class: 'pbc-mut pbc-sm', text: r.label + ' · ' + r.uploader + ' · ' + fmtDT(r.uploadedAt) + ' · ' + fmtSize(r.size) }), h('div', { class: 'pbc-row' }, h('button', { class: 'pbc-b l', text: 'Download', onclick: function () { window.location.href = '/api/pbc/documents/' + r.id + '/download'; } }), h('label', { class: 'pbc-sm' }, h('input', { type: 'checkbox', checked: r.shared, onchange: async function (e) { try { await api('POST', '/items/' + it.id + '/reference/' + r.id + '/share', { shared: e.target.checked }); } catch (x) { fail(x); } } }), ' shown to recipient')))); });
      var lab = h('select', { class: 'pbc-in' }, ['sample document', 'prior year', 'prior audit', 'prior period'].map(function (l) { return h('option', { value: l, text: l }); })), rf = h('input', { type: 'file', style: 'display:none', onchange: function () { up(rf.files, { mode: 'reference', label: lab.value }); rf.value = ''; } });
      d.appendChild(h('div', { class: 'pbc-row' }, lab, h('button', { class: 'pbc-b', text: 'Attach reference document', onclick: function () { rf.click(); } }), rf));
      // response
      d.appendChild(h('div', { class: 'pbc-sec', text: 'Recipient response' }));
      d.appendChild(h('div', { class: 'pbc-box', text: it.response ? it.response : '(none)', style: 'white-space:pre-wrap' }));
      if (it.submittedAt) d.appendChild(h('div', { class: 'pbc-mut pbc-sm', text: 'Submitted by ' + it.submittedBy + ' on ' + fmtDT(it.submittedAt) }));
      // files
      d.appendChild(h('div', { class: 'pbc-sec', text: 'Files received' }));
      if (!it.files.length) d.appendChild(h('div', { class: 'pbc-mut', text: 'No files yet.' }));
      it.files.forEach(function (f) { d.appendChild(fileBox(it, f)); });
      var of = h('input', { type: 'file', style: 'display:none', multiple: true, onchange: async function () { var via = await promptBox('Received from', 'Who sent this, and how? (e.g. “Bob, Teams”)', 'Upload'); if (via === null) { of.value = ''; return; } up(of.files, { mode: 'evidence', receivedFrom: via, via: 'auditor' }); of.value = ''; } });
      d.appendChild(h('div', { class: 'pbc-row', style: 'margin-top:6px' }, h('button', { class: 'pbc-b', text: 'Upload on behalf of a recipient', onclick: function () { of.click(); } }), of));
      // review
      d.appendChild(h('div', { class: 'pbc-sec', text: 'Review' }));
      if (it.reviewState !== 'none') d.appendChild(h('div', { class: 'pbc-mut pbc-sm', text: (it.reviewState === 'accepted' ? 'Accepted' : 'Returned') + ' by ' + it.reviewedBy + ' on ' + fmtDT(it.reviewedAt) + (it.reviewNote ? ': ' + it.reviewNote : '') }));
      d.appendChild(h('div', { class: 'pbc-row' }, h('button', { class: 'pbc-b p', text: 'Accept request', onclick: async function () { try { await api('POST', '/items/' + it.id + '/review', { state: 'accepted' }); await reload(true); } catch (e) { fail(e); } } }),
        h('button', { class: 'pbc-b', text: 'Return to recipient', onclick: async function () { var n = await promptBox('Return request', 'What does the recipient need to fix?', 'Return', true); if (n) { try { await api('POST', '/items/' + it.id + '/review', { state: 'rejected', note: n }); await reload(true); } catch (e) { fail(e); } } } }),
        it.reviewState !== 'none' ? h('button', { class: 'pbc-b', text: 'Reopen', onclick: async function () { try { await api('POST', '/items/' + it.id + '/review', { state: 'none' }); await reload(true); } catch (e) { fail(e); } } }) : null));
      // thread
      d.appendChild(h('div', { class: 'pbc-sec', text: 'Questions and notes' })); var th = h('div'); d.appendChild(th);
      api('GET', '/items/' + it.id + '/comments').then(function (cs) { if (!cs.length) th.appendChild(h('div', { class: 'pbc-mut', text: 'No messages.' })); cs.forEach(function (c) { th.appendChild(h('div', { class: 'pbc-box' }, h('div', { class: 'pbc-mut pbc-sm', text: c.author + (c.author_type === 'recipient' ? ' (recipient)' : '') + ' · ' + fmtDT(c.created_at) + ' · ' + c.kind + (c.state === 'open' ? ' · open' : '') }), h('div', { text: c.body, style: 'white-space:pre-wrap' }))); }); }).catch(function () {});
      var msg = h('textarea', { class: 'pbc-in', placeholder: 'Write to the recipient (they see it in the portal)…', style: 'min-height:50px' });
      d.appendChild(msg); d.appendChild(h('div', { class: 'pbc-row' }, [['question', 'Ask question'], ['answer', 'Answer / reply'], ['note', 'Internal note']].map(function (b) { return h('button', { class: 'pbc-b', text: b[1], onclick: async function () { if (!msg.value.trim()) return; try { await api('POST', '/items/' + it.id + '/comments', { body: msg.value, kind: b[0], audience: b[0] === 'note' ? 'internal' : 'recipient' }); await reload(true); } catch (e) { fail(e); } } }); })));
      // withdraw / delete
      d.appendChild(h('div', { class: 'pbc-sec', text: 'Remove' }));
      d.appendChild(h('div', { class: 'pbc-row' }, it.withdrawn ? h('button', { class: 'pbc-b', text: 'Restore request', onclick: async function () { try { await api('POST', '/items/' + it.id + '/withdraw', { withdraw: false }); await reload(true); } catch (e) { fail(e); } } }) :
        h('button', { class: 'pbc-b d', text: it.issued ? 'Withdraw (keeps files and history)' : 'Delete request', onclick: async function () {
          if (it.issued) { var r = await promptBox('Withdraw request', 'Reason (recipients will see this request marked withdrawn):', 'Withdraw', true); if (r) { try { await api('POST', '/items/' + it.id + '/withdraw', { reason: r }); await reload(true); } catch (e) { fail(e); } } }
          else if (await confirmBox('Delete request', 'Delete ' + it.requestId + '? This cannot be undone. The ID is not reused.', 'Delete', true)) { try { await api('DELETE', '/items/' + it.id); sel = null; await reload(); } catch (e) { fail(e); } } } })));
      return d;
    }
    async function up(files, extra) {
      if (!files || !files.length) return; var fd = new FormData(); for (var i = 0; i < files.length; i++) fd.append('files', files[i]); Object.keys(extra).forEach(function (k) { fd.append(k, extra[k]); });
      try { toast('Uploading…'); await api('POST', '/items/' + sel + '/upload', undefined, fd); await reload(true); } catch (e) { fail(e); }
    }
    function fileBox(it, f) {
      var b = h('div', { class: 'pbc-box' });
      b.appendChild(h('div', null, h('b', { text: f.name }), f.reused ? h('span', { class: 'pbc-pill', text: 'reused' }) : null, h('span', { class: 'pbc-pill', style: 'background:' + (f.checkin === 'pending' ? '#fdf1d9' : f.checkin === 'rejected' ? '#fbe3e3' : '#dff3e8'), text: f.checkin })));
      b.appendChild(h('div', { class: 'pbc-mut pbc-sm', text: f.uploader + ' (' + f.uploaderType + ') · ' + f.origin.replace(/_/g, ' ') + ' · ' + fmtDT(f.uploadedAt) + ' · ' + ftype(f) + ' · ' + fmtSize(f.size) + (f.scan === 'not_scanned' ? ' · not malware-scanned' : '') }));
      if (f.exceptions) b.appendChild(h('div', { class: 'pbc-sm', text: 'Exception: ' + f.exceptions }));
      var cl = ['Legible and complete', 'Correct period / as-of date', 'Matches the request', 'Source and preparer identifiable'].map(function (t) { var c = h('input', { type: 'checkbox' }); return { t: t, c: c }; });
      var panel = h('div', { style: 'display:none;margin-top:6px' }, cl.map(function (x) { return h('label', { style: 'display:block' }, x.c, ' ' + x.t); }));
      function save(state, exc) { return api('POST', '/submissions/' + f.submissionId + '/checkin', { state: state, exceptions: exc || '', checklist: cl.reduce(function (o, x) { o[x.t] = x.c.checked; return o; }, {}) }).then(function () { return reload(true); }).catch(fail); }
      b.appendChild(h('div', { class: 'pbc-row' }, h('button', { class: 'pbc-b l', text: 'Download', onclick: function () { window.location.href = '/api/pbc/documents/' + f.documentId + '/download'; } }), h('button', { class: 'pbc-b l', text: 'Check in…', onclick: function () { panel.style.display = panel.style.display === 'none' ? 'block' : 'none'; } })));
      panel.appendChild(h('div', { class: 'pbc-row', style: 'margin-top:4px' }, h('button', { class: 'pbc-b p', text: 'Check in', onclick: function () { save('checked in'); } }),
        h('button', { class: 'pbc-b', text: 'With exceptions', onclick: async function () { var e = await promptBox('Check in with exceptions', 'Describe the exception:', 'Check in', true); if (e) save('checked in with exceptions', e); } }),
        h('button', { class: 'pbc-b d', text: 'Reject file', onclick: async function () { var e = await promptBox('Reject file', 'Why is this file rejected?', 'Reject', true); if (e) save('rejected', e); } })));
      b.appendChild(panel); return b;
    }

    // Documents view (document-centric)
    async function drawDocs() {
      var wrap = h('div'); content.appendChild(wrap);
      var fsel = h('select', { class: 'pbc-in', onchange: function () { docFilter = fsel.value; draw(); } }, [['unchecked', 'Not checked in'], ['all', 'All'], ['checked', 'Checked in'], ['rejected', 'Rejected']].map(function (o) { return h('option', { value: o[0], text: o[1] }); })); fsel.value = docFilter;
      wrap.appendChild(h('div', { class: 'pbc-row', style: 'margin-bottom:8px' }, 'Check-in state:', fsel));
      try {
        var docs = await api('GET', '/lists/' + listId + '/documents');
        docs = docs.filter(function (x) { return docFilter === 'all' || (docFilter === 'unchecked' && x.checkin === 'pending') || (docFilter === 'checked' && x.checkin.indexOf('checked in') === 0) || (docFilter === 'rejected' && x.checkin === 'rejected'); });
        var tb = h('tbody'); if (!docs.length) tb.appendChild(h('tr', null, h('td', { colspan: '8', class: 'pbc-mut', text: 'No documents match.' })));
        docs.forEach(function (x) { tb.appendChild(h('tr', { class: 'c', onclick: function () { view = 'requests'; sel = x.itemId; draw(); } }, h('td', { text: x.name }), h('td', { text: x.requestId + ' ' + x.requestShort }), h('td', { text: x.uploader }), h('td', { text: fmtDT(x.uploadedAt) }), h('td', { text: x.origin.replace(/_/g, ' ') }), h('td', { text: ftype(x) + ' · ' + fmtSize(x.size) }), h('td', { text: x.checkin + (x.reused ? ' · reused' : '') }), h('td', { text: x.checkedBy || '' }))); });
        wrap.appendChild(h('table', { class: 'pbc-tbl' }, h('thead', null, h('tr', null, ['File', 'Request', 'Uploaded by', 'Date and time', 'Origin', 'Type and size', 'Check-in', 'Checked by'].map(function (t) { return h('th', { text: t }); }))), tb));
      } catch (e) { fail(e); }
    }

    // Links tab: recipients, issue, links
    function drawLinks() {
      var L = D.list;
      if (L.status === 'draft') { content.appendChild(h('div', { class: 'pbc-warn', text: 'Issue the list first. Links can be created once it is issued.' })); return; }
      var byR = {}; D.items.filter(function (i) { return !i.withdrawn; }).forEach(function (i) { i.recipients.forEach(function (r) { (byR[r.id] = byR[r.id] || { r: r, items: [] }).items.push(i); }); });
      var unassigned = D.items.filter(function (i) { return !i.withdrawn && !i.recipients.length; }).length;
      if (unassigned) content.appendChild(h('div', { class: 'pbc-warn', text: unassigned + ' request(s) have no recipient and cannot be reached through a link.' }));
      content.appendChild(h('p', { class: 'pbc-mut', text: 'One link per recipient for this list. Send the link and the passcode through different channels (for example the link by email or Teams and the passcode by phone or text). The link and passcode are shown once, when created.' }));
      var tb = h('tbody');
      Object.keys(byR).forEach(function (rid) {
        var g = byR[rid], links = D.links.filter(function (l) { return l.recipientId === rid; }), live = links.filter(function (l) { return !l.revokedAt && new Date(l.expiresAt) > new Date(); })[0];
        tb.appendChild(h('tr', null, h('td', null, h('div', { text: g.r.name }), h('div', { class: 'pbc-mut pbc-sm', text: g.r.email })), h('td', { text: g.items.length }),
          h('td', null, live ? h('div', null, h('span', { class: 'pbc-pill', style: 'background:#dff3e8', text: 'Active until ' + fmtD(live.expiresAt) }), h('div', { class: 'pbc-mut pbc-sm', text: live.firstUsedAt ? 'First used ' + fmtDT(live.firstUsedAt) + ' as ' + live.boundName : 'Not used yet' }), live.lockedUntil && new Date(live.lockedUntil) > new Date() ? h('div', { class: 'pbc-sm', style: 'color:#b83232', text: 'Locked after failed passcodes' }) : null) : h('span', { class: 'pbc-pill', text: links.length ? 'Expired or revoked' : 'No link' })),
          h('td', null, g.r.account ? h('span', { class: 'pbc-mut pbc-sm', text: 'Signs in with their own account — no link needed' }) : h('button', { class: 'pbc-b', text: live ? 'Reissue' : 'Create link', onclick: function () { createLink(g.r, live); } }), live ? h('button', { class: 'pbc-b d', text: 'Revoke', onclick: async function () { if (await confirmBox('Revoke link', 'Revoke the active link for ' + g.r.name + '? Their session ends immediately.', 'Revoke', true)) { try { await api('POST', '/links/' + live.id + '/revoke'); await reload(); tab = 'links'; draw(); } catch (e) { fail(e); } } } }) : null)));
      });
      if (!Object.keys(byR).length) tb.appendChild(h('tr', null, h('td', { colspan: '4', class: 'pbc-mut', text: 'No recipients assigned yet. Assign recipients to requests first.' })));
      content.appendChild(h('table', { class: 'pbc-tbl' }, h('thead', null, h('tr', null, ['Recipient', 'Requests', 'Link', ''].map(function (t) { return h('th', { text: t }); }))), tb));
      content.appendChild(h('div', { style: 'margin-top:10px' }, h('button', { class: 'pbc-b', text: 'Manage recipients', onclick: function () { recipientsManager(function () { reload(); }); } })));
    }
    async function createLink(r, live) {
      var days = h('input', { class: 'pbc-in', type: 'number', value: '14', style: 'width:70px' }), pass = h('input', { class: 'pbc-in', placeholder: 'leave blank to generate' });
      var out = h('div'), m, go = h('button', { class: 'pbc-b p', text: live ? 'Reissue (revokes the old link)' : 'Create link', onclick: async function () {
        try { var d = live ? await api('POST', '/links/' + live.id + '/reissue', { days: +days.value }) : await api('POST', '/lists/' + listId + '/links', { recipientId: r.id, days: +days.value, passcode: pass.value || undefined });
          clear(out); go.remove();
          var msgText = 'Hello ' + (r.name.split(' ')[0] || '') + ',\n\nPlease use this secure link to see and respond to your document requests for ' + D.list.name + ':\n' + d.url + '\n\nThe link is valid until ' + fmtD(d.expiresAt) + '. I will send the passcode separately.\n\nThank you.';
          out.appendChild(h('div', { class: 'pbc-warn', text: 'Shown once. Copy both now; they cannot be retrieved later (a new link can be issued).' }));
          out.appendChild(h('div', { class: 'pbc-sec', text: 'Link' })); out.appendChild(h('div', { class: 'pbc-mono', text: d.url }));
          out.appendChild(h('div', { class: 'pbc-sec', text: 'Passcode (send separately)' })); out.appendChild(h('div', { class: 'pbc-mono', text: d.passcode }));
          out.appendChild(h('div', { class: 'pbc-row', style: 'margin-top:8px' }, h('button', { class: 'pbc-b', text: 'Copy link', onclick: function () { copy(d.url); } }), h('button', { class: 'pbc-b', text: 'Copy passcode', onclick: function () { copy(d.passcode); } }), h('button', { class: 'pbc-b', text: 'Copy message (without passcode)', onclick: function () { copy(msgText); } }),
            r.email ? h('a', { class: 'pbc-b', href: 'mailto:' + encodeURIComponent(r.email).replace('%40', '@') + '?subject=' + encodeURIComponent('Document requests: ' + D.list.name) + '&body=' + encodeURIComponent(msgText), text: 'Open in your email' }) : null));
          await reload(); tab = 'links';
        } catch (e) { fail(e); } } });
      m = modal((live ? 'Reissue link for ' : 'Link for ') + r.name, 'md', [h('p', { class: 'pbc-mut', text: live ? 'The current link is revoked and a new link and passcode are issued.' : 'Creates a link scoped to ' + r.name + '’s requests on this list.' }), h('div', { class: 'pbc-row' }, 'Valid for', days, 'days'), live ? null : [h('div', { class: 'pbc-sec', text: 'Passcode (optional, at least 6 characters)' }), pass], out], [go], function () { draw(); });
    }

    function drawActivity() {
      var w = h('div'); content.appendChild(w);
      api('GET', '/lists/' + listId + '/activity').then(function (rows) { var tb = h('tbody'); rows.forEach(function (e) { var det = e.detail || {}; tb.appendChild(h('tr', null, h('td', { text: fmtDT(e.created_at) }), h('td', { text: e.actor + ' (' + e.actor_type + ')' }), h('td', { text: e.action.replace(/_/g, ' ') }), h('td', { text: e.request_id || '' }), h('td', { class: 'pbc-mut pbc-sm', text: Object.keys(det).map(function (k) { return k + ': ' + (typeof det[k] === 'object' ? JSON.stringify(det[k]) : det[k]); }).join('; ') }), h('td', { class: 'pbc-mut pbc-sm', text: e.ip }))); }); w.appendChild(h('table', { class: 'pbc-tbl' }, h('thead', null, h('tr', null, ['When', 'Who', 'Action', 'Request', 'Detail', 'IP'].map(function (t) { return h('th', { text: t }); }))), tb)); }).catch(fail);
    }
    function drawSettings() {
      var L = D.list; var dl = h('input', { type: 'checkbox', checked: L.allowDelegation });
      content.appendChild(h('div', { class: 'pbc-box' }, h('label', null, dl, ' Recipients can share or hand off requests to other people'), h('div', null, h('button', { class: 'pbc-b', text: 'Save', onclick: async function () { try { await api('PUT', '/lists/' + listId, { allowDelegation: dl.checked }); toast('Saved'); await reload(); tab = 'settings'; draw(); } catch (e) { fail(e); } } }))));
      content.appendChild(h('div', { class: 'pbc-box' }, h('div', null, 'List status: ' + L.status), L.status === 'closed' ? h('button', { class: 'pbc-b', text: 'Reopen list', onclick: async function () { try { await api('PUT', '/lists/' + listId, { status: 'draft' }); toast('Reopened as draft. Issue again to reactivate links.'); await reload(); } catch (e) { fail(e); } } }) : h('button', { class: 'pbc-b', text: 'Close list', onclick: async function () { if (await confirmBox('Close list', 'Mark this list closed? It leaves the default “open” view.', 'Close')) { try { await api('PUT', '/lists/' + listId, { status: 'closed' }); await reload(); } catch (e) { fail(e); } } } })));
      content.appendChild(h('p', { class: 'pbc-mut pbc-sm', text: 'Not built yet: automated email, malware scanning of uploads, one-time codes and MFA for the vault, client storage connectors, the agent check-in, and external auditor reconciliation.' }));
    }

    // actions
    async function issue() {
      var un = D.items.filter(function (i) { return !i.withdrawn && !i.recipients.length; }).length;
      if (!(await confirmBox('Issue request list', 'Issue ' + D.list.listNo + '? ' + D.items.length + ' request(s) become active' + (un ? ' (' + un + ' have no recipient yet)' : '') + '. You then create a link per recipient. Nothing is sent automatically.', 'Issue'))) return;
      try { await api('POST', '/lists/' + listId + '/issue'); tab = 'links'; await reload(); tab = 'links'; draw(); } catch (e) { fail(e); }
    }
    async function editHeader() {
      var name = h('input', { class: 'pbc-in', style: 'width:100%', value: D.list.name }), picker = auditPicker(REFS, D.list.audits);
      var tf = listTagFields(REFS, D.list.tags, picker, D.list.syncControls, true), wrap = tf.el;
      var m = modal('Edit name and tags', 'md', [h('label', { text: 'Name' }), name, h('div', { class: 'pbc-sec', text: 'Audits' }), picker.el, wrap], [h('button', { class: 'pbc-b', text: 'Cancel', onclick: function () { m.close(); } }), h('button', { class: 'pbc-b p', text: 'Save', onclick: async function () {
        try { var tags = tf.tags(); await api('PUT', '/lists/' + listId, { name: name.value, audits: picker.get(), syncControls: tf.syncOn(), tags: tags, round: (tags.round || [])[0] || '' }); m.close(); await reload(true); } catch (e) { fail(e); } } })]);
    }
    function addRequest() {
      var short = h('input', { class: 'pbc-in', style: 'width:100%' }), long = h('textarea', { class: 'pbc-in' }), type = h('select', { class: 'pbc-in' }, [['document', 'Document'], ['inquiry', 'Inquiry'], ['report', 'Report'], ['meeting', 'Meeting']].map(function (t) { return h('option', { value: t[0], text: t[1] }); })), due = h('input', { class: 'pbc-in', type: 'date' });
      var m = modal('Add request', 'md', [h('label', { text: 'Short description' }), short, h('div', { class: 'pbc-sec', text: 'Long description' }), long, h('div', { class: 'pbc-row', style: 'margin-top:8px' }, type, 'Due', due)], [h('button', { class: 'pbc-b', text: 'Cancel', onclick: function () { m.close(); } }), h('button', { class: 'pbc-b p', text: 'Add', onclick: async function () { try { var d = await api('POST', '/lists/' + listId + '/items', { short: short.value, long: long.value, type: type.value, due: due.value || null }); m.close(); await reload(); sel = d.created[0].id; draw(); } catch (e) { fail(e); } } })]); short.focus();
    }
    // Paste / spreadsheet import (column matching with synonyms; nothing is saved until confirmed)
    var SYN = { short: ['request', 'description', 'item', 'title', 'short description', 'request description', 'document', 'pbc', 'document request'], long: ['details', 'long description', 'notes', 'comments', 'explanation', 'instructions'], due: ['due', 'due date', 'date due', 'date requested', 'needed by', 'deadline'], type: ['type', 'request type'], owner: ['provided by', 'owner', 'requested from', 'assigned to', 'control owner', 'recipient'], wp: ['workpaper', 'wp', 'wp ref', 'reference'] };
    function parseDelim(text) { var rows = [], row = [], cell = '', q = false, delim = text.indexOf('\t') >= 0 ? '\t' : ','; for (var i = 0; i < text.length; i++) { var c = text[i]; if (q) { if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') q = false; else cell += c; } else if (c === '"') q = true; else if (c === delim) { row.push(cell); cell = ''; } else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(cell); cell = ''; if (row.some(function (x) { return x.trim(); })) rows.push(row); row = []; } else cell += c; } row.push(cell); if (row.some(function (x) { return x.trim(); })) rows.push(row); return rows; }
    function normDate(v) { v = String(v || '').trim(); if (/^\d{4}-\d{2}-\d{2}/.test(v)) return v.slice(0, 10); var m = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/.exec(v); if (m) { var y = +m[3]; if (y < 100) y += 2000; return y + '-' + String(+m[1]).padStart(2, '0') + '-' + String(+m[2]).padStart(2, '0'); } var d = new Date(v); return isNaN(d) ? '' : d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
    function importRows() {
      var ta = h('textarea', { class: 'pbc-in', style: 'min-height:140px', placeholder: 'Paste rows from Excel or CSV. A header row is detected automatically. With no header, columns are: short description, long description, due date.' }), preview = h('div'), parsed = [];
      var file = h('input', { type: 'file', accept: '.csv,.tsv,.txt,.xlsx,.xls,.xlsm', onchange: async function () {
        var f = file.files[0]; if (!f) return;
        try { if (/\.(xlsx|xls|xlsm)$/i.test(f.name)) { if (!window.XLSX && window.loadSheetJS) await window.loadSheetJS(); if (!window.XLSX) throw new Error('The spreadsheet reader is not available. Save as CSV or paste the rows.'); var wb = window.XLSX.read(await f.arrayBuffer(), { type: 'array' }); ta.value = window.XLSX.utils.sheet_to_csv(wb.Sheets[wb.SheetNames[0]]); } else ta.value = await f.text(); build(); } catch (e) { fail(e); } } });
      var addBtn = h('button', { class: 'pbc-b p', text: 'Add requests', disabled: true, onclick: async function () { try { var d = await api('POST', '/lists/' + listId + '/items', { items: parsed }); m.close(); toast(d.created.length + ' requests added'); await reload(); } catch (e) { fail(e); } } });
      function build() {
        var rows = parseDelim(ta.value); parsed = []; clear(preview); if (!rows.length) { addBtn.disabled = true; return; }
        var head = rows[0].map(function (x) { return x.trim().toLowerCase(); }), map = {}, found = 0;
        Object.keys(SYN).forEach(function (k) { var i = head.findIndex(function (hh) { return SYN[k].indexOf(hh) >= 0; }); if (i >= 0) { map[k] = i; found++; } });
        var hasHeader = found >= 1 && map.short !== undefined; if (!hasHeader) map = { short: 0, long: 1, due: 2 }; var data = hasHeader ? rows.slice(1) : rows;
        data.forEach(function (r) { var short = (r[map.short] || '').trim(); if (!short) return; var type = (r[map.type] || '').trim().toLowerCase(); parsed.push({ short: short.slice(0, 500), long: (r[map.long] || '').trim(), due: normDate(r[map.due]) || null, type: ['document', 'inquiry', 'report', 'meeting'].indexOf(type) >= 0 ? type : 'document', tags: map.wp !== undefined && (r[map.wp] || '').trim() ? { workpapers: [(r[map.wp] || '').trim()] } : {} }); });
        var tb = h('tbody'); parsed.slice(0, 15).forEach(function (p) { tb.appendChild(h('tr', null, h('td', { text: p.short }), h('td', { text: (p.long || '').slice(0, 60) }), h('td', { text: p.due || '' }), h('td', { text: p.type }))); });
        preview.appendChild(h('div', { class: 'pbc-mut', text: (hasHeader ? 'Header recognised (' + Object.keys(map).join(', ') + '). ' : 'No header found; using column order. ') + parsed.length + ' request(s) will be added' + (parsed.length > 15 ? ' (first 15 shown)' : '') + '. Columns with no match (for example “Provided by”) are not imported; assign recipients afterwards.' }));
        preview.appendChild(h('table', { class: 'pbc-tbl' }, h('thead', null, h('tr', null, ['Short description', 'Long description', 'Due', 'Type'].map(function (t) { return h('th', { text: t }); }))), tb)); addBtn.disabled = !parsed.length;
      }
      ta.addEventListener('input', debounce(build, 250));
      var m = modal('Paste or import rows', 'md', [h('div', { class: 'pbc-row' }, 'Spreadsheet or CSV file:', file), h('div', { class: 'pbc-sec', text: 'Or paste rows' }), ta, preview, h('p', { class: 'pbc-mut pbc-sm', text: 'Reads Excel, CSV and pasted text. Reading PDF, Word and screenshots with AI is not built yet.' })], [h('button', { class: 'pbc-b', text: 'Cancel', onclick: function () { m.close(); } }), addBtn]);
    }
    function exportCsv() { var rows = [['Request list', 'Request ID', 'Short description', 'Long description', 'Type', 'Due', 'Status', 'Recipients', 'Files', 'Response']]; D.items.forEach(function (i) { rows.push([D.list.listNo, i.requestId, i.short, i.long, i.type, i.due ? String(i.due).slice(0, 10) : '', i.status, i.recipients.map(function (r) { return r.name; }).join('; '), i.files.map(function (f) { return f.name; }).join('; '), i.response]); }); download(D.list.listNo + '.csv', rows.map(function (r) { return r.map(csvCell).join(','); }).join('\r\n')); }
    function ids() { return Object.keys(selected).filter(function (k) { return selected[k]; }); }
    async function bulk(body) { try { var d = await api('POST', '/lists/' + listId + '/bulk', Object.assign({ itemIds: ids() }, body)); selected = {}; if (d.skipped) toast(d.deleted + ' deleted; ' + d.skipped + ' skipped (issued or have files — withdraw them instead)'); await reload(); } catch (e) { fail(e); } }
    function bulkDue() { var due = h('input', { class: 'pbc-in', type: 'date' }), m = modal('Set due date', 'sm', [due], [h('button', { class: 'pbc-b p', text: 'Apply', onclick: function () { if (due.value) { m.close(); bulk({ action: 'due', due: due.value }); } } })]); }
    function bulkAssign() { var box = h('div'), cs = recipients.map(function (r) { var c = h('input', { type: 'checkbox' }); box.appendChild(h('label', { style: 'display:block' }, c, ' ' + r.name)); return { id: r.id, c: c }; }); var m = modal('Assign recipients', 'sm', [box], [h('button', { class: 'pbc-b p', text: 'Add to selected requests', onclick: function () { m.close(); bulk({ action: 'assign', recipientIds: cs.filter(function (x) { return x.c.checked; }).map(function (x) { return x.id; }) }); } })]); }
    function bulkTag() { var kind = h('select', { class: 'pbc-in' }, KINDS.map(function (k) { return h('option', { value: k[0], text: k[1] }); })), val = h('input', { class: 'pbc-in', style: 'width:100%' }), m = modal('Add tag to selected', 'sm', [kind, val], [h('button', { class: 'pbc-b p', text: 'Apply', onclick: function () { if (val.value.trim()) { m.close(); bulk({ action: 'tag', kind: kind.value, value: val.value.trim() }); } } })]); }
    async function bulkRemove() { var n = ids().length; var r = await promptBox('Delete or withdraw ' + n + ' request(s)', 'Never-issued requests without files are deleted. Anything else needs a withdrawal reason (recipients see it marked withdrawn). Leave the choice below:', 'Withdraw with this reason', true); if (r) { await bulk({ action: 'withdraw', reason: r }); } }

    await reload();
    if (startAt === 'import') importRows();
  }

  // ── Recipients ──
  function recipientDialog(r, done) {
    var name = h('input', { class: 'pbc-in', style: 'width:100%', value: r ? r.name : '' }), email = h('input', { class: 'pbc-in', style: 'width:100%', value: r ? r.email : '' }), org = h('input', { class: 'pbc-in', style: 'width:100%', value: r ? r.org : '' }), kind = h('select', { class: 'pbc-in' }, ['control owner', 'process owner', 'other'].map(function (k) { return h('option', { value: k, text: k }); })); if (r) kind.value = r.kind;
    var m = modal(r ? 'Edit recipient' : 'New recipient', 'sm', [h('label', { text: 'Name' }), name, h('div', { class: 'pbc-sec', text: 'Email (used only for your own reference and mail helpers)' }), email, h('div', { class: 'pbc-sec', text: 'Organisation' }), org, h('div', { class: 'pbc-sec', text: 'Role' }), kind],
      [h('button', { class: 'pbc-b', text: 'Cancel', onclick: function () { m.close(); } }), h('button', { class: 'pbc-b p', text: 'Save', onclick: async function () { try { var b = { name: name.value, email: email.value, org: org.value, kind: kind.value }; if (r) await api('PUT', '/recipients/' + r.id, b); else await api('POST', '/recipients', b); m.close(); done(); } catch (e) { fail(e); } } })]);
  }
  async function recipientsManager(done) {
    var body = h('div'), m = modal('Recipients', 'md', body, [h('button', { class: 'pbc-b p', text: 'New recipient', onclick: function () { recipientDialog(null, draw); } })], done);
    async function draw() { clear(body); try { var rs = await api('GET', '/recipients'), tb = h('tbody'); rs.forEach(function (r) { tb.appendChild(h('tr', null, h('td', { text: r.name + (r.account ? ' (login account)' : '') }), h('td', { text: r.email }), h('td', { text: r.org }), h('td', { text: r.kind }), h('td', null, h('button', { class: 'pbc-b l', text: 'Edit', onclick: function () { recipientDialog(r, draw); } })))); }); body.appendChild(h('table', { class: 'pbc-tbl' }, h('thead', null, h('tr', null, ['Name', 'Email', 'Organisation', 'Role', ''].map(function (t) { return h('th', { text: t }); }))), tb)); } catch (e) { fail(e); } }
    draw();
  }

  // ── Contributors: real login accounts that can only work on Audit Requests assigned to them ──
  function showSetup(d, who) {
    var sentMsg = d.emailStatus === 'sent';
    var body = h('div', null, sentMsg ? h('p', { text: 'A setup email was sent to ' + who + '. The link in it is valid for 7 days.' }) : [
      h('div', { class: 'pbc-warn', text: (d.emailStatus === 'failed' ? 'The setup email could not be sent (' + (d.emailError || 'mail error') + '). ' : 'Email is not configured on this server. ') + 'Send this one-time setup link to ' + who + ' yourself. It is shown once, is valid for 7 days, and lets them choose their own password.' }),
      h('div', { class: 'pbc-mono', text: d.setupUrl || '' })]);
    var m = modal('Contributor setup', 'sm', body, d.setupUrl ? [h('button', { class: 'pbc-b p', text: 'Copy link', onclick: function () { copy(d.setupUrl); } })] : [h('button', { class: 'pbc-b', text: 'Done', onclick: function () { m.close(); } })]);
  }
  function contributorDialog(c, done) {
    var fn = h('input', { class: 'pbc-in', style: 'width:100%', value: c ? c.firstName : '' }), ln = h('input', { class: 'pbc-in', style: 'width:100%', value: c ? c.lastName : '' }), em = h('input', { class: 'pbc-in', style: 'width:100%', type: 'email', value: c ? c.email : '' });
    if (c) em.disabled = true;
    var m = modal(c ? 'Edit contributor' : 'New contributor', 'sm', [h('p', { class: 'pbc-mut', text: 'A contributor signs in with their own account and can only see the requests assigned to them: upload, respond, view and download. They cannot see anything else in the application.' }), h('label', { text: 'First name' }), fn, h('div', { class: 'pbc-sec', text: 'Last name' }), ln, h('div', { class: 'pbc-sec', text: 'Email address (their sign-in)' }), em],
      [h('button', { class: 'pbc-b', text: 'Cancel', onclick: function () { m.close(); } }), h('button', { class: 'pbc-b p', text: c ? 'Save' : 'Create account', onclick: async function () {
        try { var b = { firstName: fn.value, lastName: ln.value, email: em.value };
          if (c) { await api('PUT', '/contributors/' + c.id, b); m.close(); done(); }
          else { var d = await api('POST', '/contributors', b); m.close(); done(); if (d.existing) toast('That contributor already exists in this environment.'); else showSetup(d, b.email); } } catch (e) { fail(e); } } })]);
  }
  async function contributorsManager() {
    var body = h('div'), m = modal('Contributors', 'md', body, [h('button', { class: 'pbc-b p', text: 'New contributor', onclick: function () { contributorDialog(null, draw); } })]);
    async function draw() {
      clear(body);
      try {
        var cs = await api('GET', '/contributors'), tb = h('tbody');
        cs.forEach(function (c) {
          tb.appendChild(h('tr', null, h('td', { text: c.firstName + ' ' + c.lastName }), h('td', { text: c.email }),
            h('td', null, c.active ? (c.pendingSetup ? h('span', { class: 'pbc-pill', style: 'background:#fdf1d9', text: 'Setup pending' }) : h('span', { class: 'pbc-pill', style: 'background:#dff3e8', text: 'Active' })) : h('span', { class: 'pbc-pill', style: 'background:#f6dada', text: 'Deactivated' })),
            h('td', { text: c.openItems + ' open' }), h('td', { text: c.lastActivityAt ? fmtDT(c.lastActivityAt) : '—' }),
            h('td', null, h('button', { class: 'pbc-b l', text: 'Edit', onclick: function () { contributorDialog(c, draw); } }),
              c.pendingSetup && c.active ? h('button', { class: 'pbc-b l', text: 'Resend setup', onclick: async function () { try { showSetup(await api('POST', '/contributors/' + c.id + '/resend', {}), c.email); } catch (e) { fail(e); } } }) : null,
              h('button', { class: 'pbc-b l', text: c.active ? 'Deactivate' : 'Reactivate', onclick: async function () { if (c.active && !(await confirmBox('Deactivate contributor', c.firstName + ' ' + c.lastName + ' will no longer be able to sign in. Their past uploads stay on record.', 'Deactivate', true))) return; try { await api('POST', '/contributors/' + c.id + '/active', { active: !c.active }); draw(); } catch (e) { fail(e); } } }))));
        });
        if (!cs.length) tb.appendChild(h('tr', null, h('td', { colspan: '6', class: 'pbc-mut', text: 'No contributor accounts yet. Create one, then assign them to requests like any other recipient.' })));
        body.appendChild(h('table', { class: 'pbc-tbl' }, h('thead', null, h('tr', null, ['Name', 'Email', 'Status', 'Requests', 'Last active', ''].map(function (t) { return h('th', { text: t }); }))), tb));
        body.appendChild(h('p', { class: 'pbc-mut pbc-sm', text: 'Contributor accounts also appear in Admin → Users (role “contributor”) and can be given access to additional company environments there.' }));
      } catch (e) { fail(e); }
    }
    draw();
  }

  // ── Reminders (no email: copy or open in your own mail client) ──
  async function openReminders() {
    var body = h('div'); modal('Reminder queue', 'md', body);
    try {
      var d = await api('GET', '/reminders');
      if (!d.groups.length) body.appendChild(h('p', { class: 'pbc-mut', text: 'Nothing is due in the next 7 days, overdue, or waiting on an answer.' }));
      d.groups.forEach(function (g) {
        body.appendChild(h('div', { class: 'pbc-box' }, h('div', { class: 'pbc-row pbc-sp' }, h('b', { text: g.recipient + ' — ' + g.listNo + ' ' + g.listName }), h('span', { class: 'pbc-mut', text: g.items.length + ' item(s)' })),
          g.items.map(function (i) { return h('div', { class: 'pbc-sm', style: i.overdue ? 'color:#b83232' : '', text: i.requestId + ' ' + i.short + (i.due ? ' · due ' + fmtD(i.due) : '') + (i.overdue ? ' · overdue' : '') + (i.openQuestions ? ' · question awaiting your reply' : '') }); }),
          h('div', { class: 'pbc-row', style: 'margin-top:6px' }, h('button', { class: 'pbc-b', text: 'Copy message', onclick: function () { copy(g.message); } }), g.email ? h('a', { class: 'pbc-b', href: 'mailto:' + g.email + '?subject=' + encodeURIComponent('Reminder: open document requests') + '&body=' + encodeURIComponent(g.message), text: 'Open in your email' }) : null)));
      });
    } catch (e) { fail(e); }
  }

  // ── Left menu hook ──
  function goPage(opts) {
    if (!document.getElementById('aud-section-pbc')) return;
    if (typeof showAuditsSection === 'function') showAuditsSection('pbc');
    openManager(opts);
  }
  // Header button on an audit's own page: opens Audit Requests with that audit pre-selected (changeable).
  function insertHeaderButton() {
    if (document.getElementById('wp-pbc-btn')) return true;
    var host = document.querySelector('#page-workpapers .row-actions > div'); if (!host) return false;
    var b = h('button', { class: 'btn-s', id: 'wp-pbc-btn', title: 'Request lists for this audit', onclick: function () {
      var nm = ((document.getElementById('sel-audit') || {}).value || (document.getElementById('bc-audit-name') || {}).textContent || '').trim();
      if (typeof showPage === 'function') showPage('audits'); goPage({ audit: nm }); } }, h('i', { class: 'ti ti-file-upload' }), 'Audit Requests');
    host.insertBefore(b, host.firstChild); return true;
  }
  function insertMenu() {
    if (document.getElementById('aud-btn-pbc')) return true;
    var anchor = document.getElementById('aud-btn-results'); if (!anchor) return false;
    if (!document.getElementById('aud-section-pbc')) {
      var secEl = document.createElement('div'); secEl.id = 'aud-section-pbc'; secEl.className = 'aud-section';
      secEl.style.cssText = 'display:none;flex:1;min-width:0;padding:22px 26px;flex-direction:column;gap:14px;overflow-y:auto';
      var res = document.getElementById('aud-section-results');
      if (res && res.parentNode) res.parentNode.insertBefore(secEl, res.nextSibling); else return false;
    }
    var btn = anchor.cloneNode(true); btn.id = 'aud-btn-pbc'; btn.removeAttribute('onclick');
    btn.style.background = 'transparent'; btn.style.color = 'var(--text-secondary)'; btn.style.fontWeight = '500';
    var icon = btn.querySelector('i'); if (icon) icon.className = 'ti ti-file-upload'; var span = btn.querySelector('span'); if (span) span.textContent = 'Audit Requests';
    btn.addEventListener('click', function () { goPage(); });
    anchor.parentNode.insertBefore(btn, anchor); return true;
  }
  async function init() {
    // The app is a single page and the user logs in without a reload, so keep asking until the session exists.
    var tries = 0;
    (async function probe() {
      tries++;
      try {
        var r = await fetch('/api/pbc/status', { credentials: 'same-origin' });
        if (r.status === 401 || r.status === 403) { if (tries < 400) return setTimeout(probe, tries < 20 ? 1500 : 4000); return; }
        if (!r.ok) return; var s = await r.json();
        // Contributor accounts see nothing but their requests: send them straight to the contributor page.
        if (s.contributor) { if (location.pathname !== '/pbc-contributor') location.replace('/pbc-contributor'); return; }
        if (!s.enabled) return;
        var n = 0; (function t() { var a = insertMenu(), b = insertHeaderButton(); if ((a && b) || ++n > 120) return; setTimeout(t, 1000); })();
      } catch (e) { if (tries < 400) setTimeout(probe, 8000); }
    })();
  }
  window.pbcOpenAuditRequests = function (audit) { if (typeof showPage === 'function') showPage('audits'); goPage({ audit: audit || '' }); }; // handy for console testing
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();

(function () {
  'use strict';
  var TOKEN = decodeURIComponent((location.pathname.split('/pbc/')[1] || '').split('/')[0]);
  var SKEY = 'pbc-session:' + TOKEN.slice(0, 12);
  var app = document.getElementById('app'), whoEl = document.getElementById('who');
  // Contributor mode: a signed-in login account (cookie session) instead of a one-off link.
  var CONTRIB = document.body.getAttribute('data-mode') === 'contributor';
  var LISTID = CONTRIB ? (new URLSearchParams(location.search).get('list') || '') : '';
  var BASE = CONTRIB ? '/api/pbc/my/lists/' + encodeURIComponent(LISTID) : '/pbc-portal/api';
  var state = { data: null, sel: null, showDone: false, tab: 'mine', busy: false };

  function h(tag, attrs) {
    var e = document.createElement(tag);
    if (attrs) for (var k in attrs) {
      if (k === 'class') e.className = attrs[k]; else if (k === 'text') e.textContent = attrs[k];
      else if (k === 'style') { String(attrs[k]).split(';').forEach(function (kv) { var i = kv.indexOf(':'); if (i > 0) e.style.setProperty(kv.slice(0, i).trim(), kv.slice(i + 1).trim()); }); }
      else if (k.slice(0, 2) === 'on') e.addEventListener(k.slice(2), attrs[k]);
      else if (attrs[k] !== false && attrs[k] != null) e.setAttribute(k, attrs[k]);
    }
    (function add(list) { for (var i = 0; i < list.length; i++) { var c = list[i]; if (c == null || c === false) continue; if (Array.isArray(c)) { add(c); continue; } e.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); } })(Array.prototype.slice.call(arguments, 2));
    return e;
  }
  function clear(n) { while (n.firstChild) n.removeChild(n.firstChild); }
  function fmtDT(v) { if (!v) return ''; var d = new Date(v); return isNaN(d) ? '' : d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) + ' ' + d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }); }
  function fmtD(v) { if (!v) return '—'; var d = new Date(String(v).slice(0, 10) + 'T00:00:00'); return isNaN(d) ? '—' : d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }); }
  function fmtSize(n) { n = Number(n) || 0; if (n < 1024) return n + ' B'; if (n < 1048576) return (n / 1024).toFixed(1) + ' KB'; return (n / 1048576).toFixed(1) + ' MB'; }
  function ftype(f) { var m = /\.([A-Za-z0-9]+)$/.exec(f.name || ''); return m ? m[1].toUpperCase() : (f.mime || 'File'); }
  function overdue(it) { return it.due && String(it.due).slice(0, 10) < new Date().toISOString().slice(0, 10) && it.state !== 'Submitted' && it.state !== 'Accepted'; }

  async function api(method, path, body, isForm) {
    var opts = { method: method, headers: {} };
    var s = sessionStorage.getItem(SKEY); if (s && !CONTRIB) opts.headers['X-Pbc-Session'] = s;
    if (body) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
    if (isForm) { opts.headers['Content-Type'] = undefined; delete opts.headers['Content-Type']; opts.body = body; }
    var r = await fetch((path.indexOf('/api/') === 0 ? '' : BASE) + path, opts), d = {};
    try { d = await r.json(); } catch (e) {}
    if (CONTRIB && r.status === 401) { location.replace('/'); throw new Error('signin'); }
    if (r.status === 401 && d.signin) { sessionStorage.removeItem(SKEY); state.data = null; renderGate(null, d.error); throw new Error('signin'); }
    if (!r.ok) throw new Error(d.error || 'Something went wrong.');
    return d;
  }
  function uploadFiles(itemId, files) {
    // Multipart upload; multer on the server reads field "files".
    var fd = new FormData(); for (var i = 0; i < files.length; i++) fd.append('files', files[i]);
    return fetch(BASE + '/items/' + itemId + '/upload', { method: 'POST', headers: CONTRIB ? {} : { 'X-Pbc-Session': sessionStorage.getItem(SKEY) || '' }, body: fd })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (d) { if (!r.ok) throw new Error(d.error || 'Upload failed.'); return d; }); });
  }

  // ── Gate: first visit asks for name + passcode ──
  async function renderGate(info, msg) {
    clear(app); whoEl.textContent = '';
    if (!info) { try { info = await api('POST', '/open', { token: TOKEN }); } catch (e) { if (e.message === 'signin') return; app.appendChild(h('div', { class: 'card gate' }, h('h1', { text: 'Link not available' }), h('p', { class: 'muted', text: e.message }))); return; } }
    var name = h('input', { type: 'text', id: 'nm', autocomplete: 'name', maxlength: '120' }), pass = h('input', { type: 'password', id: 'pc', autocomplete: 'off' }), err = h('div', { class: 'err', text: msg || '' });
    var btn = h('button', { class: 'primary', text: 'Continue', onclick: go });
    async function go() {
      err.textContent = ''; btn.disabled = true;
      try { var d = await api('POST', '/auth', { token: TOKEN, name: name.value, passcode: pass.value }); sessionStorage.setItem(SKEY, d.session); await load(); }
      catch (e) { if (e.message !== 'signin') err.textContent = e.message; } finally { btn.disabled = false; }
    }
    pass.addEventListener('keydown', function (e) { if (e.key === 'Enter') go(); });
    app.appendChild(h('div', { class: 'card gate' },
      h('h1', { text: info.listName }), h('p', { class: 'muted', text: info.listNo + ' · link valid until ' + fmtD(info.expiresAt) }),
      info.locked ? h('div', { class: 'banner bad', text: 'This link is temporarily locked after too many incorrect attempts. Try again in 15 minutes.' }) : null,
      h('p', { text: info.firstVisit ? 'Welcome. Enter your name and the passcode you were given separately (by phone, text or Teams).' : 'Enter your name and passcode to continue.' }),
      h('label', { for: 'nm', text: 'Your full name' }), name, h('label', { for: 'pc', text: 'Passcode' }), pass,
      h('div', { class: 'row', style: 'margin-top:14px' }, btn), err,
      h('p', { class: 'muted small', text: 'Your name is recorded against every file you upload and every action you take.' })));
    name.focus();
  }

  async function load(keepSel) {
    var d = await api('GET', '/me'); state.data = d;
    if (!keepSel || !d.items.some(function (i) { return i.id === state.sel; })) state.sel = null;
    render();
  }

  // ── Main screen ──
  function render() {
    var d = state.data; clear(app); whoEl.textContent = d.me.name + ' · signed in';
    app.appendChild(h('div', { class: 'row spread' }, h('div', null, h('h1', { text: d.list.name }), h('div', { class: 'muted', text: d.list.listNo + (CONTRIB ? '' : ' · link valid until ' + fmtD(d.expiresAt)) })),
      h('div', { class: 'row' }, CONTRIB ? h('button', { text: '← All lists', onclick: function () { location.href = '/pbc-contributor'; } }) : null,
        h('button', { text: 'Sign out', onclick: CONTRIB ? signOut : function () { sessionStorage.removeItem(SKEY); state.data = null; renderGate(); } }))));
    var changed = d.items.filter(function (i) { return i.changed; }).length;
    if (changed) app.appendChild(h('div', { class: 'banner', text: changed + ' request(s) were updated by your contact after they were sent. Updated items are marked.' }));
    var rejected = d.items.filter(function (i) { return i.reviewState === 'rejected'; }).length;
    if (rejected) app.appendChild(h('div', { class: 'banner bad', text: rejected + ' request(s) were returned to you with a note. Please review and resubmit.' }));
    app.appendChild(h('div', { class: 'tabs' }, h('button', { class: 'tab on', text: 'My requests' })));
    var list = d.items.filter(function (i) { return state.showDone || (i.state !== 'Submitted' && i.state !== 'Accepted'); });
    var done = d.items.length - d.items.filter(function (i) { return i.state !== 'Submitted' && i.state !== 'Accepted'; }).length;
    var chk = h('input', { type: 'checkbox', id: 'sd', onchange: function (e) { state.showDone = e.target.checked; render(); } }); chk.checked = state.showDone;
    app.appendChild(h('div', { class: 'row', style: 'margin-bottom:8px' }, chk, h('label', { for: 'sd', style: 'margin:0;font-weight:400', text: 'Show submitted and accepted (' + done + ')' })));
    var tb = h('tbody');
    if (!list.length) tb.appendChild(h('tr', null, h('td', { colspan: '4', class: 'muted', text: d.items.length ? 'Nothing left to submit. Tick the box above to see submitted items.' : 'No requests are assigned to you on this list.' })));
    list.forEach(function (it) {
      var tr = h('tr', { class: 'clk' + (state.sel === it.id ? ' sel' : ''), onclick: function () { state.sel = it.id; render(); window.scrollTo(0, document.body.scrollHeight); } },
        h('td', { text: it.requestId }), h('td', null, h('div', { text: it.short }), it.changed ? h('span', { class: 'pill', text: 'Updated' }) : null),
        h('td', { text: fmtD(it.due), style: overdue(it) ? 'color:#b83232;font-weight:600' : '' }),
        h('td', null, h('span', { class: 'pill s-' + it.state.split(' ')[0] + (it.reviewState === 'rejected' ? ' rej' : ''), text: it.reviewState === 'rejected' ? 'Returned' : it.state })));
      tb.appendChild(tr);
    });
    app.appendChild(h('div', { class: 'card' }, h('table', null, h('thead', null, h('tr', null, h('th', { text: 'Request ID' }), h('th', { text: 'Short description' }), h('th', { text: 'Due date' }), h('th', { text: 'Status' }))), tb)));
    var sel = d.items.filter(function (i) { return i.id === state.sel; })[0];
    if (sel) app.appendChild(renderItem(sel));
  }

  function chips(label, vals) { if (!vals || !vals.length) return null; return h('div', null, vals.map(function (v) { return h('span', { class: 'chip' }, h('b', { text: label }), v); })); }
  function fileTable(files, opts) {
    var tb = h('tbody');
    files.forEach(function (f) {
      var act = h('td');
      if (opts.download && f.canDownload !== false) act.appendChild(h('button', { class: 'link', text: 'Download', onclick: function () { download(f.id); } }));
      if (opts.reuse && f.canDownload) act.appendChild(h('button', { class: 'link', text: 'Reuse', onclick: function () { confirmReuse(opts.itemId, f); } }));
      if (opts.remove && f.canRemove) act.appendChild(h('button', { class: 'link danger', text: 'Remove', onclick: function () { removeFile(opts.itemId, f); } }));
      tb.appendChild(h('tr', null, h('td', null, h('div', { text: f.name }), f.reused ? h('span', { class: 'pill', text: 'Reused' }) : null, f.label ? h('span', { class: 'pill', text: f.label }) : null),
        h('td', { text: f.uploader }), h('td', { text: fmtDT(f.uploadedAt) }), h('td', { text: ftype(f) }), h('td', { text: fmtSize(f.size) }), act));
    });
    return h('table', null, h('thead', null, h('tr', null, ['File', 'Uploaded by', 'Date and time', 'Type', 'Size', ''].map(function (t) { return h('th', { text: t }); }))), tb);
  }
  async function download(docId) { try { var d = await api('POST', '/download-ticket', { documentId: docId }); window.location.href = d.url; } catch (e) { if (e.message !== 'signin') alert(e.message); } }
  async function removeFile(itemId, f) { if (!confirm('Remove ' + f.name + ' from this request?')) return; try { await api('DELETE', '/items/' + itemId + '/files/' + f.submissionId); await load(true); } catch (e) { if (e.message !== 'signin') alert(e.message); } }
  function confirmReuse(itemId, f) {
    var m = h('div', { class: 'modal' }, h('div', { class: 'card' }, h('h2', { text: 'Reuse last year’s file?' }),
      h('p', null, 'You are about to submit ', h('b', { text: f.name }), ' (uploaded by ' + f.uploader + ' on ' + fmtDT(f.uploadedAt) + ') again for this request. Your contact will see it marked as reused and may ask for a newer version.'),
      h('div', { class: 'row', style: 'justify-content:flex-end' }, h('button', { text: 'Cancel', onclick: function () { m.remove(); } }),
        h('button', { class: 'primary', text: 'Submit this file again', onclick: async function () { try { await api('POST', '/items/' + itemId + '/reuse', { documentId: f.id }); m.remove(); await load(true); } catch (e) { if (e.message !== 'signin') alert(e.message); } } }))));
    document.body.appendChild(m);
  }

  function renderItem(it) {
    var locked = it.readOnly, subm = it.state === 'Submitted' || it.state === 'Accepted';
    var box = h('div', { class: 'card' });
    box.appendChild(h('div', { class: 'row spread' }, h('h2', { text: it.requestId + ' — ' + it.short }), h('span', { class: 'pill s-' + it.state.split(' ')[0], text: it.state })));
    box.appendChild(h('div', { class: 'muted', text: 'Due ' + fmtD(it.due) + ' · ' + ({ document: 'Document request', inquiry: 'Inquiry', report: 'Report', meeting: 'Meeting' }[it.type] || '') + (it.filesRequired ? '' : ' · no file required') }));
    if (it.reviewState === 'rejected') box.appendChild(h('div', { class: 'banner bad', style: 'margin-top:10px' }, h('b', { text: 'Returned: ' }), it.reviewNote || ''));
    if (it.reviewState === 'accepted') box.appendChild(h('div', { class: 'banner', style: 'margin-top:10px', text: 'This request has been accepted. It can no longer be changed.' }));
    if (it.role === 'readonly') box.appendChild(h('div', { class: 'banner', style: 'margin-top:10px', text: 'This request was handed off to someone else. You can view it but not change it.' }));
    if (it.long) box.appendChild(h('p', { text: it.long, style: 'white-space:pre-wrap' }));
    box.appendChild(h('h3', { text: 'What this request is for' }));
    var L = it.links, any = false;
    [['Audit', L.audits], ['Workpaper', L.workpapers], ['Internal control', L.controls], ['Risk', L.risks], ['Control objective', L.objectives], ['Assessment entity', L.entities], ['Financial statement account', L.fsAccounts]].forEach(function (p) { var c = chips(p[0], p[1]); if (c) { box.appendChild(c); any = true; } });
    if (!any) box.appendChild(h('div', { class: 'muted', text: 'No additional context was provided.' }));
    if (it.references.length) { box.appendChild(h('h3', { text: 'Reference documents' })); box.appendChild(fileTable(it.references.map(function (r) { return Object.assign({ canDownload: true }, r); }), { download: true })); }
    if (it.prior.length) {
      box.appendChild(h('h3', { text: 'Last year’s files' }));
      box.appendChild(fileTable(it.prior, { download: true, reuse: !locked && !subm, itemId: it.id }));
      if (it.prior.some(function (p) { return !p.canDownload; })) box.appendChild(h('div', { class: 'muted small', text: 'Files uploaded by someone else are listed for information only; their contents are not available to you.' }));
    }
    box.appendChild(h('h3', { text: 'Your files for this year' }));
    if (it.files.length) box.appendChild(fileTable(it.files, { download: true, remove: true, itemId: it.id })); else box.appendChild(h('div', { class: 'muted', text: 'No files uploaded yet.' }));
    var msg = h('div', { class: 'err' });
    if (!locked && !subm) {
      var inp = h('input', { type: 'file', multiple: 'multiple', style: 'display:none', onchange: function () { send(inp.files); inp.value = ''; } });
      var drop = h('div', { class: 'drop' }, 'Drag files here or ', h('button', { class: 'link', text: 'choose files', onclick: function () { inp.click(); } }), h('div', { class: 'small', text: 'Up to 30 MB per file. Executables and scripts are not accepted.' }), inp);
      ['dragover', 'dragenter'].forEach(function (ev) { drop.addEventListener(ev, function (e) { e.preventDefault(); drop.classList.add('over'); }); });
      ['dragleave', 'drop'].forEach(function (ev) { drop.addEventListener(ev, function (e) { e.preventDefault(); drop.classList.remove('over'); }); });
      drop.addEventListener('drop', function (e) { send(e.dataTransfer.files); });
      box.appendChild(h('div', { style: 'margin-top:10px' }, drop));
    }
    async function send(files) {
      if (!files || !files.length) return; msg.className = 'muted'; msg.textContent = 'Uploading…';
      try { await uploadFiles(it.id, files); await load(true); } catch (e) { msg.className = 'err'; msg.textContent = e.message; }
    }
    box.appendChild(msg);
    box.appendChild(h('h3', { text: 'Response (optional)' }));
    var ta = h('textarea', { maxlength: '8000' }); ta.value = it.response || ''; ta.disabled = locked || subm;
    box.appendChild(ta);
    var rmsg = h('span', { class: 'muted small' });
    if (!locked && !subm) box.appendChild(h('div', { class: 'row', style: 'margin-top:6px' }, h('button', { text: 'Save response', onclick: async function () { try { await api('PUT', '/items/' + it.id + '/response', { text: ta.value }); rmsg.textContent = 'Saved.'; await load(true); } catch (e) { if (e.message !== 'signin') rmsg.textContent = e.message; } } }), rmsg));
    var smsg = h('div', { class: 'err' });
    if (!locked) {
      var row = h('div', { class: 'row', style: 'margin-top:16px' });
      if (!subm) row.appendChild(h('button', { class: 'primary', text: 'Mark as submitted', onclick: async function () { try { if (ta.value !== (it.response || '')) await api('PUT', '/items/' + it.id + '/response', { text: ta.value }); await api('POST', '/items/' + it.id + '/submit', {}); await load(true); } catch (e) { if (e.message !== 'signin') smsg.textContent = e.message; } } }));
      else if (it.state === 'Submitted') row.appendChild(h('button', { text: 'Withdraw submission to make changes', onclick: async function () { try { await api('POST', '/items/' + it.id + '/submit', { submit: false }); await load(true); } catch (e) { if (e.message !== 'signin') smsg.textContent = e.message; } } }));
      if (it.state === 'Submitted') row.appendChild(h('span', { class: 'muted', text: 'Submitted by ' + it.submittedBy + ' on ' + fmtDT(it.submittedAt) + '. You can still make changes until it is checked in.' }));
      if (state.data.list.allowDelegation && it.role === 'owner' && !subm) row.appendChild(h('button', { text: 'Share or hand off', onclick: function () { shareDialog(it); } }));
      box.appendChild(row); box.appendChild(smsg);
    }
    box.appendChild(h('h3', { text: 'Questions and notes' }));
    var th = h('div', { class: 'thread' });
    if (!it.comments.length) th.appendChild(h('div', { class: 'muted', text: 'No messages yet.' }));
    it.comments.forEach(function (c) { th.appendChild(h('div', { class: 'msg' + (c.fromAuditor ? ' aud' : '') }, h('div', { class: 'small muted', text: c.author + ' · ' + fmtDT(c.at) + (c.state === 'open' && !c.fromAuditor ? ' · awaiting reply' : '') }), h('div', { text: c.body, style: 'white-space:pre-wrap' }))); });
    box.appendChild(th);
    var q = h('textarea', { placeholder: 'Ask your contact a question…', style: 'min-height:56px' }), qm = h('span', { class: 'err small' });
    box.appendChild(q); box.appendChild(h('div', { class: 'row', style: 'margin-top:6px' }, h('button', { text: 'Send question', onclick: async function () { if (!q.value.trim()) return; try { await api('POST', '/items/' + it.id + '/comments', { body: q.value }); await load(true); } catch (e) { if (e.message !== 'signin') qm.textContent = e.message; } } }), qm));
    return box;
  }

  function shareDialog(it) {
    var nm = h('input', { type: 'text', maxlength: '200' }), em = h('input', { type: 'email', maxlength: '200' }), md = h('select', null, h('option', { value: 'share', text: 'Share — they can upload; you stay the owner' }), h('option', { value: 'handoff', text: 'Hand off — they become the owner; you keep read-only access' }));
    var out = h('div'), err = h('div', { class: 'err' }), go = h('button', { class: 'primary', text: 'Create access', onclick: async function () {
      err.textContent = ''; go.disabled = true;
      try { var d = await api('POST', '/items/' + it.id + '/delegate', { name: nm.value, email: em.value, mode: md.value }); clear(out);
        out.appendChild(h('p', null, 'Send this link to ', h('b', { text: nm.value }), ' and give them the passcode separately (phone, text or Teams). It is shown only once.'));
        out.appendChild(h('label', { text: 'Link' })); out.appendChild(h('div', { class: 'mono small', text: location.origin + new URL(d.url, location.origin).pathname }));
        out.appendChild(h('label', { text: 'Passcode' })); out.appendChild(h('div', { class: 'mono', text: d.passcode })); go.remove(); await load(true);
      } catch (e) { if (e.message !== 'signin') err.textContent = e.message; } finally { go.disabled = false; } } });
    var m = h('div', { class: 'modal' }, h('div', { class: 'card' }, h('h2', { text: 'Share or hand off ' + it.requestId }), h('label', { text: 'Their full name' }), nm, h('label', { text: 'Their email address' }), em, h('label', { text: 'How' }), md, out, err,
      h('div', { class: 'row', style: 'justify-content:flex-end;margin-top:12px' }, h('button', { text: 'Close', onclick: function () { m.remove(); } }), go), h('p', { class: 'muted small', text: 'Your contact can see who a request was shared with.' })));
    document.body.appendChild(m);
  }

  async function signOut() { try { await fetch('/api/auth/logout', { method: 'POST' }); } catch (e) {} location.replace('/'); }

  // Contributor home: the lists this account has requests on.
  async function renderLists() {
    clear(app);
    try {
      var d = await api('GET', '/api/pbc/my/lists'); whoEl.textContent = d.me + ' · signed in';
      var rows = d.lists.map(function (l) {
        return h('div', { class: 'card', style: 'margin-bottom:10px;cursor:pointer', onclick: function () { location.href = '/pbc-contributor?list=' + encodeURIComponent(l.id); } },
          h('div', { class: 'row spread' }, h('div', null, h('strong', { text: l.name }), h('div', { class: 'muted small', text: l.listNo + (l.audits.length ? ' · ' + l.audits.join(', ') : '') })),
            h('div', { style: 'text-align:right' }, h('div', { text: l.open + ' open of ' + l.total }), l.overdue ? h('div', { class: 'err small', text: l.overdue + ' overdue' }) : h('div', { class: 'muted small', text: l.nextDue ? 'Next due ' + fmtD(l.nextDue) : 'Nothing due' }))));
      });
      app.appendChild(h('div', { class: 'row spread' }, h('h1', { text: 'Your audit requests' }), h('button', { text: 'Sign out', onclick: signOut })));
      if (!rows.length) app.appendChild(h('div', { class: 'card' }, h('p', { class: 'muted', text: 'Nothing has been requested from you yet. You will see requests here once your audit contact issues them.' })));
      rows.forEach(function (r) { app.appendChild(r); });
    } catch (e) { if (e.message !== 'signin') app.appendChild(h('div', { class: 'card gate' }, h('h1', { text: 'Audit requests unavailable' }), h('p', { class: 'muted', text: e.message }), h('button', { text: 'Sign out', onclick: signOut }))); }
  }

  // Start
  if (CONTRIB) { if (LISTID) load().catch(function (e) { if (e.message !== 'signin') app.textContent = e.message; }); else renderLists(); return; }
  (async function () {
    if (!TOKEN) { app.textContent = 'This link is not valid.'; return; }
    if (sessionStorage.getItem(SKEY)) { try { await load(); return; } catch (e) { if (e.message === 'signin') return; } }
    renderGate();
  })();
})();

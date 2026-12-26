/* Workpaper navigation dropdown (upper-left subnav).
 * Keeps the native <select id="sel-wp-ref"> as the source of truth (every existing script keeps reading/writing it),
 * and shows a button + list in front of it. The closed button shows only the workpaper reference;
 * the open list adds the workpaper title and status as extra columns. */
(function () {
  'use strict';
  function init() {
    var sel = document.getElementById('sel-wp-ref');
    if (!sel || sel.getAttribute('data-wpdd') === '1') return !!sel;
    sel.setAttribute('data-wpdd', '1');

    var btn = document.createElement('button');
    btn.type = 'button'; btn.id = 'sel-wp-ref-btn'; btn.className = sel.className;
    btn.setAttribute('aria-label', sel.getAttribute('aria-label') || 'Select workpaper reference');
    btn.setAttribute('aria-haspopup', 'listbox'); btn.setAttribute('aria-expanded', 'false');
    btn.style.cssText = 'text-align:left;cursor:pointer;display:inline-flex;align-items:center;justify-content:space-between;gap:8px;white-space:nowrap;min-width:' + Math.max(sel.offsetWidth, 110) + 'px';
    var txt = document.createElement('span'), caret = document.createElement('span');
    caret.textContent = '▾'; caret.style.opacity = '.6'; caret.setAttribute('aria-hidden', 'true');
    btn.appendChild(txt); btn.appendChild(caret);
    // hide the native control but keep it in the DOM and in the accessibility-free flow
    sel.parentNode.insertBefore(btn, sel);
    sel.style.cssText += ';position:absolute;opacity:0;pointer-events:none;width:1px;height:1px;overflow:hidden';
    sel.tabIndex = -1; sel.setAttribute('aria-hidden', 'true');

    var panel = null;
    function selectedRef() { return sel.value || ''; }
    function sync() {
      var r = selectedRef(); txt.textContent = r || (sel.options[0] ? sel.options[0].textContent : '— Select —');
      btn.disabled = sel.disabled; btn.style.opacity = sel.disabled ? '.5' : ''; btn.style.cursor = sel.disabled ? 'not-allowed' : 'pointer';
    }
    // programmatic changes (sel.value = ..., selectedIndex = ...) do not fire events: wrap the setters so the label follows
    ['value', 'selectedIndex'].forEach(function (p) {
      var d = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, p);
      if (d && d.set) Object.defineProperty(sel, p, { configurable: true, get: function () { return d.get.call(sel); }, set: function (v) { d.set.call(sel, v); sync(); if (panel) panel.redraw(); } });
    });
    new MutationObserver(function () { sync(); if (panel) panel.redraw(); }).observe(sel, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled'] });

    function wpInfo(ref) {
      var audit = (document.getElementById('sel-audit') || {}).value || '', hit = null;
      try { (typeof WORKPAPERS !== 'undefined' ? WORKPAPERS : []).forEach(function (w) { if (w.ref === ref && (!audit || w.auditName === audit)) hit = hit || w; }); } catch (e) {}
      return { title: hit && hit.name || '', status: hit && hit.status || '' };
    }
    function close() { if (!panel) return; panel.el.remove(); panel = null; btn.setAttribute('aria-expanded', 'false'); document.removeEventListener('mousedown', outside, true); document.removeEventListener('keydown', key, true); window.removeEventListener('resize', close); document.removeEventListener('scroll', onScroll, true); }
    function outside(e) { if (panel && !panel.el.contains(e.target) && !btn.contains(e.target)) close(); }
    function onScroll(e) { if (panel && !panel.el.contains(e.target)) close(); }
    function choose(v) { close(); if (selectedRef() === v) return; sel.value = v; sel.dispatchEvent(new Event('change', { bubbles: true })); btn.focus(); }
    function key(e) {
      if (!panel) return;
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); btn.focus(); return; }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); panel.move(e.key === 'ArrowDown' ? 1 : -1); }
      else if (e.key === 'Enter') { e.preventDefault(); panel.pick(); }
    }
    function open() {
      if (panel || sel.disabled) return;
      var el = document.createElement('div'); el.setAttribute('role', 'listbox');
      el.style.cssText = 'position:fixed;z-index:9600;background:var(--bg-primary,#fff);color:var(--text-primary,#1a2433);border:1px solid var(--border-medium,#b9c1ce);border-radius:8px;box-shadow:0 8px 24px rgba(0,0,0,.22);padding:6px;font-size:13px;min-width:460px;max-width:96vw;box-sizing:border-box';
      var q = document.createElement('input'); q.type = 'text'; q.placeholder = 'Search workpapers'; q.setAttribute('aria-label', 'Search workpapers');
      q.style.cssText = 'width:100%;box-sizing:border-box;padding:6px 8px;border:1px solid var(--border-light,#d9dee7);border-radius:6px;margin-bottom:6px;font:inherit;background:var(--bg-primary,#fff);color:inherit';
      var head = document.createElement('div'), list = document.createElement('div');
      var grid = 'display:grid;grid-template-columns:110px 160px 120px;gap:12px;align-items:baseline;padding:5px 8px';
      head.style.cssText = grid + ';white-space:nowrap;font-size:11px;text-transform:uppercase;letter-spacing:.04em;color:var(--text-tertiary,#777);border-bottom:1px solid var(--border-light,#e1e5ec)';
      ['Workpaper', 'Title', 'Status'].forEach(function (t) { var s = document.createElement('span'); s.textContent = t; head.appendChild(s); });
      list.style.cssText = 'max-height:min(340px,55vh);overflow:auto';
      // Every column stays on one line: after the rows are built, each column is sized to its widest entry.
      function fit() {
        var rowEls = Array.prototype.filter.call(list.children, function (c) { return c.getAttribute('role') === 'option' && c.children.length === 3; });
        if (!rowEls.length) { head.style.gridTemplateColumns = '110px 160px 120px'; return; }
        var all = [head].concat(rowEls), tpl = 'max-content max-content max-content';
        all.forEach(function (r) { r.style.gridTemplateColumns = tpl; r.style.width = 'max-content'; });
        var w = [0, 0, 0];
        all.forEach(function (r) { for (var i = 0; i < 3; i++) w[i] = Math.max(w[i], Math.ceil(r.children[i].getBoundingClientRect().width)); });
        var px = w.map(function (x) { return x + 'px'; }).join(' ');
        all.forEach(function (r) { r.style.gridTemplateColumns = px; r.style.width = ''; });
        var inner = w[0] + w[1] + w[2] + 24 + 16 + 14;
        el.style.width = Math.max(460, inner) + 'px';
      }
      el.appendChild(q); el.appendChild(head); el.appendChild(list); document.body.appendChild(el);
      var rows = [], cur = -1;
      function paint() { rows.forEach(function (r, i) { r.el.style.background = i === cur ? 'var(--bg-secondary,#eef2f8)' : (r.value === selectedRef() ? 'var(--bg-secondary,#f3f6fa)' : ''); }); }
      function redraw() {
        var ql = q.value.trim().toLowerCase(); list.textContent = ''; rows = [];
        Array.prototype.forEach.call(sel.options, function (o) {
          var v = o.value, info = v ? wpInfo(v) : { title: '', status: '' };
          if (ql && v && (v + ' ' + info.title + ' ' + info.status).toLowerCase().indexOf(ql) < 0) return;
          if (ql && !v) return;
          var r = document.createElement('div'); r.setAttribute('role', 'option'); r.style.cssText = grid + ';cursor:pointer;border-radius:5px' + (v === selectedRef() ? ';font-weight:600' : '');
          var a = document.createElement('span'), b = document.createElement('span'), c = document.createElement('span');
          a.textContent = v || o.textContent; b.textContent = info.title; c.textContent = info.status; b.style.cssText = 'white-space:nowrap'; a.style.whiteSpace = 'nowrap'; b.title = info.title; c.style.cssText = 'color:var(--text-secondary,#555);white-space:nowrap';
          if (!v) { a.style.color = 'var(--text-secondary,#555)'; r.style.gridTemplateColumns = '1fr'; }
          r.appendChild(a); if (v) { r.appendChild(b); r.appendChild(c); }
          r.addEventListener('mousedown', function (e) { e.preventDefault(); choose(v); });
          r.addEventListener('mouseenter', function () { cur = rows.indexOf(entry); paint(); });
          var entry = { el: r, value: v }; rows.push(entry); list.appendChild(r);
        });
        if (!rows.length) { var n = document.createElement('div'); n.textContent = 'No matching workpapers.'; n.style.cssText = 'padding:8px;color:var(--text-secondary,#555)'; list.appendChild(n); }
        if (cur >= rows.length) cur = rows.length - 1; paint(); fit();
      }
      panel = { el: el, redraw: redraw, move: function (d) { if (!rows.length) return; cur = Math.max(0, Math.min(rows.length - 1, cur + d)); paint(); rows[cur].el.scrollIntoView({ block: 'nearest' }); }, pick: function () { if (cur >= 0 && rows[cur]) choose(rows[cur].value); } };
      q.addEventListener('input', function () { cur = rows.length ? 0 : -1; redraw(); if (rows.length) cur = 0; paint(); });
      redraw();
      var sIdx = rows.map(function (r) { return r.value; }).indexOf(selectedRef()); cur = sIdx; paint();
      var r = btn.getBoundingClientRect(), w = Math.max(el.offsetWidth, r.width);
      el.style.left = Math.max(8, Math.min(r.left, window.innerWidth - w - 8)) + 'px';
      var ph = el.offsetHeight; el.style.top = (r.bottom + 4 + ph > window.innerHeight && r.top - 4 - ph > 0 ? r.top - 4 - ph : r.bottom + 4) + 'px';
      btn.setAttribute('aria-expanded', 'true');
      document.addEventListener('mousedown', outside, true); document.addEventListener('keydown', key, true); window.addEventListener('resize', close); document.addEventListener('scroll', onScroll, true);
      q.focus(); if (cur >= 0 && rows[cur]) rows[cur].el.scrollIntoView({ block: 'nearest' });
    }
    btn.addEventListener('click', function (e) { e.preventDefault(); if (panel) close(); else open(); });
    sync();
    return true;
  }
  if (!init()) { var n = 0; (function t() { if (init() || ++n > 120) return; setTimeout(t, 500); })(); }
})();

/* Knowledge Hub — مركز المعرفة الذكي
   Standalone module for Employee Exam System. No external AI APIs.
   Depends on: firebase/firestore (db), state, T, esc, uid, lang, setDoc helpers if present.
*/
(function (global) {
  'use strict';

  const KH = {
    cache: { records: null, sheets: null, synonyms: null, loadedAt: 0 },
    recentSearches: [],
    pageSize: 25,
    adminPage: 0,
    adminFilter: "",
    adminSheet: "",
  };

  try {
    KH.recentSearches = JSON.parse(localStorage.getItem('kh_recent') || '[]');
  } catch (e) { KH.recentSearches = []; }

  // Cached per session id
  let _khRoleCache = { id: null, role: null, t: 0 };
  function khRole() {
    const s = global.state && global.state.session;
    if (!s) return 'none';
    if (s.role === 'admin') return 'kh_admin';
    if (s.knowledgeRole) return s.knowledgeRole;
    if (_khRoleCache.id === s.id && _khRoleCache.role && Date.now() - _khRoleCache.t < 120000) {
      return _khRoleCache.role;
    }
    // default by system role until async refresh fills cache
    return s.role === 'leader' ? 'kh_editor' : 'kh_viewer';
  }
  async function refreshKhRole() {
    const s = global.state && global.state.session;
    if (!s || !global.db || s.role === 'admin') return khRole();
    try {
      const d = await global.db.collection('knowledge_permissions').doc(s.id).get();
      if (d.exists && d.data().knowledgeRole) {
        s.knowledgeRole = d.data().knowledgeRole;
        _khRoleCache = { id: s.id, role: s.knowledgeRole, t: Date.now() };
        return s.knowledgeRole;
      }
    } catch (e) { console.error(e); }
    const fallback = s.role === 'leader' ? 'kh_editor' : 'kh_viewer';
    _khRoleCache = { id: s.id, role: fallback, t: Date.now() };
    return fallback;
  }
  function canEdit() { const r = khRole(); return r === 'kh_admin' || r === 'kh_editor'; }
  function canImport() { return khRole() === 'kh_admin' || (khRole() === 'kh_editor' && !!(global.state.session && global.state.session.khCanImport)); }
  function canAdmin() { return khRole() === 'kh_admin'; }

  // --- Arabic normalize ---
  function stripTashkeel(s) {
    return String(s || '').replace(/[\u064B-\u065F\u0670]/g, '');
  }
  function normalizeAr(s) {
    let t = stripTashkeel(String(s || '')).toLowerCase();
    t = t.replace(/[أإآٱ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي');
    t = t.replace(/ؤ/g, 'و').replace(/ئ/g, 'ي');
    t = t.replace(/[^\u0600-\u06FFa-z0-9\s]/gi, ' ');
    t = t.replace(/\s+/g, ' ').trim();
    return t;
  }

  function expandQuery(q, synonyms) {
    const tokens = normalizeAr(q).split(' ').filter(Boolean);
    const extra = new Set();
    (synonyms || []).forEach(syn => {
      const all = [syn.term].concat(syn.aliases || []).map(normalizeAr);
      if (all.some(a => tokens.includes(a) || tokens.some(t => a.includes(t) || t.includes(a)))) {
        all.forEach(a => a.split(' ').forEach(x => x && extra.add(x)));
      }
    });
    tokens.forEach(t => extra.add(t));
    return [...extra];
  }

  function scoreRecord(rec, tokens) {
    const title = normalizeAr(rec.title || '');
    const body = normalizeAr(rec.body || '');
    const section = normalizeAr(rec.section || '');
    const sheet = normalizeAr(rec.sheetName || '');
    let score = 0;
    let hits = 0;
    tokens.forEach(tok => {
      if (!tok || tok.length < 2) return;
      if (title === tok) { score += 50; hits++; }
      else if (title.includes(tok)) { score += 28; hits++; }
      if (section.includes(tok)) { score += 12; hits++; }
      if (sheet.includes(tok)) { score += 6; hits++; }
      if (body.includes(tok)) {
        score += 10;
        hits++;
        // density bonus
        const occ = body.split(tok).length - 1;
        score += Math.min(occ, 5) * 2;
      }
    });
    if (hits === 0) return 0;
    // prefer covering more query tokens
    score += hits * 3;
    return score;
  }

  function highlightSnippet(text, tokens, maxLen) {
    maxLen = maxLen || 220;
    const raw = String(text || '');
    if (!raw) return '';
    const norm = normalizeAr(raw);
    let best = 0;
    tokens.forEach(tok => {
      const i = norm.indexOf(tok);
      if (i >= 0 && (best === 0 || i < best)) best = i;
    });
    // map approx back — use raw slice around proportional position
    let start = Math.max(0, Math.floor(best * (raw.length / Math.max(norm.length, 1))) - 40);
    if (start < 20) start = 0;
    let snip = raw.slice(start, start + maxLen);
    if (start > 0) snip = '…' + snip;
    if (start + maxLen < raw.length) snip += '…';
    return snip;
  }

  async function loadSeedIntoMemory() {
    try {
      const res = await fetch('knowledge_seed.json', { cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      const records = (data.records || []).map(r => ({
        ...r,
        searchText: r.searchText || normalizeAr((r.title || '') + ' ' + (r.body || ''))
      }));
      const sheets = data.sheets || [];
      const synonyms = (data.synonyms && data.synonyms.length) ? data.synonyms : defaultSynonyms();
      return { records, sheets, synonyms, fromSeed: true };
    } catch (e) {
      console.warn('KH seed load failed', e);
      return null;
    }
  }

  async function loadAll(force) {
    if (!force && KH.cache.records && Date.now() - KH.cache.loadedAt < 60000) {
      return KH.cache;
    }
    const db = global.db;
    if (!db) {
      const seed = await loadSeedIntoMemory();
      if (seed) {
        KH.cache = { ...seed, loadedAt: Date.now() };
        return KH.cache;
      }
      KH.cache = { records: [], sheets: [], synonyms: defaultSynonyms(), loadedAt: Date.now(), fromSeed: false };
      return KH.cache;
    }
    try {
      const [recSnap, sheetSnap, synSnap] = await Promise.all([
        db.collection('knowledge_records').get(),
        db.collection('knowledge_sheets').get(),
        db.collection('knowledge_synonyms').get()
      ]);
      let records = recSnap.docs.map(d => ({ id: d.id, ...d.data() }));
      let sheets = sheetSnap.docs.map(d => ({ id: d.id, ...d.data() }));
      let synonyms = synSnap.docs.map(d => ({ id: d.id, ...d.data() }));
      let fromSeed = false;
      if (!records.length) {
        const seed = await loadSeedIntoMemory();
        if (seed && seed.records.length) {
          records = seed.records;
          sheets = seed.sheets.length ? seed.sheets : sheets;
          if (!synonyms.length) synonyms = seed.synonyms;
          fromSeed = true;
        }
      }
      if (!synonyms.length) synonyms = defaultSynonyms();
      KH.cache = { records, sheets, synonyms, loadedAt: Date.now(), fromSeed: fromSeed };
      return KH.cache;
    } catch (e) {
      console.error('KH load', e);
      const seed = await loadSeedIntoMemory();
      if (seed) {
        KH.cache = { ...seed, loadedAt: Date.now() };
        return KH.cache;
      }
      KH.cache = { records: [], sheets: [], synonyms: defaultSynonyms(), loadedAt: Date.now() };
      return KH.cache;
    }
  }

  function defaultSynonyms() {
    return [
      { term: 'شكوى', aliases: ['complaint', 'compalint', 'شكاوي', 'شكاوى'] },
      { term: 'موزع', aliases: ['dealer', 'distributor'] },
      { term: 'ضمان', aliases: ['warranty', 'كفالة'] },
      { term: 'تركيب', aliases: ['installation', 'install', 'اعادة تركيب', 'إعادة تركيب', 'reinstallation'] },
      { term: 'صيانة', aliases: ['صيانه', 'maintenance', 'service'] },
      { term: 'إصلاح', aliases: ['اصلاح', 'repair', 'fix'] },
      { term: 'فريون', aliases: ['freon', 'غاز', 'شحن'] },
      { term: 'موعد', aliases: ['appointment', 'زيارة'] },
      { term: 'فني', aliases: ['technician'] },
      { term: 'مشرف', aliases: ['supervisor'] },
      { term: 'سقالة', aliases: ['scaffold'] },
      { term: 'ورشة', aliases: ['workshop', 'ورشة متنقلة', 'ورشه متنقله'] },
      { term: 'توريد', aliases: ['delivery'] },
      { term: 'فاتورة', aliases: ['invoice', 'فاتوره'] },
      { term: 'خصم', aliases: ['discount', 'cnf'] },
      { term: 'عميل', aliases: ['customer', 'client'] },
      { term: 'كاريير', aliases: ['carrier'] },
      { term: 'ميديا', aliases: ['midea'] },
      { term: 'ميراكو', aliases: ['miraco'] }
    ];
  }

  function search(query, opts) {
    opts = opts || {};
    const data = KH.cache;
    if (!data || !data.records) return [];
    const tokens = expandQuery(query, data.synonyms);
    if (!tokens.length) return [];
    let list = data.records;
    if (opts.sheetId) list = list.filter(r => r.sheetId === opts.sheetId);
    const scored = [];
    for (const rec of list) {
      const sc = scoreRecord(rec, tokens);
      if (sc > 0) scored.push({ rec, score: sc, tokens });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, opts.limit || 25);
  }

  function pushRecent(q) {
    q = (q || '').trim();
    if (!q) return;
    KH.recentSearches = [q].concat(KH.recentSearches.filter(x => x !== q)).slice(0, 8);
    try { localStorage.setItem('kh_recent', JSON.stringify(KH.recentSearches)); } catch (e) {}
  }

  async function audit(action, target, detail) {
    if (!global.db) return;
    try {
      const s = global.state.session || {};
      await global.db.collection('knowledge_audit_logs').doc(global.uid ? global.uid() : String(Date.now())).set({
        action, target: target || '', detail: detail || '',
        byId: s.id || 'admin', byName: s.name || s.role || '', byRole: s.role || '',
        at: Date.now()
      });
    } catch (e) { console.error(e); }
  }

  // Batch write helper
  async function batchWrite(collectionName, docs) {
    if (!global.db || !docs.length) return 0;
    let written = 0;
    const chunk = 400;
    for (let i = 0; i < docs.length; i += chunk) {
      const batch = global.db.batch();
      const part = docs.slice(i, i + chunk);
      part.forEach(d => {
        const id = d.id || (global.uid && global.uid()) || String(Date.now()) + Math.random();
        const ref = global.db.collection(collectionName).doc(id);
        const { id: _drop, ...rest } = d;
        batch.set(ref, rest, { merge: true });
      });
      await batch.commit();
      written += part.length;
    }
    return written;
  }

  function parseSheetRows(sheetName, rows) {
    // rows: array of arrays (values)
    const sheetId = String(sheetName).trim().replace(/\s+/g, '_').slice(0, 60);
    const out = [];
    rows.forEach((row, idx) => {
      const texts = (row || []).map(c => (c == null ? '' : String(c).trim())).filter(Boolean);
      if (!texts.length) return;
      const title = texts[0].slice(0, 120);
      let section = '';
      let body = texts.join('\n');
      if (texts.length >= 2 && texts[0].length < 80) {
        section = texts[0];
        body = texts.slice(1).join('\n');
      }
      const idSeed = sheetName + '|' + (idx + 1) + '|' + body.slice(0, 180);
      let h = 0;
      for (let i = 0; i < idSeed.length; i++) h = ((h << 5) - h) + idSeed.charCodeAt(i) | 0;
      const id = 'kh_' + (h >>> 0).toString(16) + '_' + (idx + 1);
      out.push({
        id,
        sheetId,
        sheetName: String(sheetName).trim(),
        section,
        title,
        body,
        rowIndex: idx + 1,
        searchText: normalizeAr(title + ' ' + body),
        sourceFile: KH._lastFileName || 'import.xlsx',
        importedAt: Date.now()
      });
    });
    return { sheetId, records: out };
  }

  // ---------- Views ----------
  async function knowledgeSearchView() {
    await refreshKhRole();
    const data = await loadAll(false);
    const sheets = data.sheets.length
      ? data.sheets.filter(s => (s.recordCount || 0) > 0 || true)
      : [...new Set((data.records || []).map(r => r.sheetName))].map(n => ({ id: String(n).replace(/\s+/g, '_'), name: n, recordCount: 0 }));

    const recent = KH.recentSearches.map(q =>
      `<button type="button" class="pill kh-chip" data-kh-q="${escapeAttr(q)}">${escapeHtml(q)}</button>`
    ).join('');

    const sheetOpts = sheets.map(s =>
      `<option value="${escapeAttr(s.id || s.name)}">${escapeHtml(s.name || s.id)}${s.recordCount ? ' (' + s.recordCount + ')' : ''}</option>`
    ).join('');

    const catChips = sheets.slice(0, 16).map(s =>
      `<button type="button" class="pill kh-chip" data-kh-sheet="${escapeAttr(s.id || s.name)}" title="${escapeAttr(s.name || '')}">${escapeHtml((s.name || s.id || '').slice(0, 28))}</button>`
    ).join('');

    const suggestions = [
      'ما الإجراء في حالة تأخر التوريد؟',
      'Service Complaint',
      'Dealer Complaint',
      'ضمان خمس سنوات',
      'ورشة متنقلة',
      'فاتورة ضريبية',
      'صيانة مجانية',
      'CNF خصم',
      'خطأ تركيب',
      'سقالة'
    ].map(q => `<button type="button" class="pill kh-chip" data-kh-q="${escapeAttr(q)}">${escapeHtml(q)}</button>`).join('');

    const adminBtn = canEdit()
      ? `<a class="btn sec" href="#knowledge-admin" style="margin-inline-start:8px">${langIsAr() ? 'إدارة المعرفة' : 'Manage'}</a>`
      : '';

    const seedBanner = data.fromSeed ? `<div class="card" style="border-inline-start:4px solid var(--warn)"><b>${langIsAr() ? 'وضع المعاينة من الملف المحلي' : 'Preview mode from local seed'}</b><p style="color:var(--muted);margin:6px 0 0">${langIsAr() ? 'البيانات تُقرأ من knowledge_seed.json ولم تُحفظ بعد في Firestore. من إدارة المعرفة اضغط استيراد لتثبيتها.' : 'Data is read from knowledge_seed.json and not yet stored in Firestore. Import from admin to persist.'}</p>${canEdit() ? `<a class="btn" href="#knowledge-admin" style="margin-top:8px;display:inline-block">${langIsAr() ? 'تثبيت في Firestore' : 'Persist to Firestore'}</a>` : ''}</div>` : '';
    const emptyBanner = !(data.records && data.records.length)
      ? `<div class="card" style="border-inline-start:4px solid var(--warn)">
          <b>${langIsAr() ? 'قاعدة المعرفة فارغة' : 'Knowledge base is empty'}</b>
          <p style="color:var(--muted);margin:8px 0">${langIsAr()
            ? 'لم يتم استيراد بيانات بعد. اطلب من المدير استيراد ملف Excel أو knowledge_seed.json من لوحة الإدارة.'
            : 'No data imported yet. Ask an admin to import Excel or knowledge_seed.json from the admin panel.'}</p>
          ${canEdit() ? `<a class="btn" href="#knowledge-admin">${langIsAr() ? 'الذهاب للاستيراد' : 'Go to import'}</a>` : ''}
        </div>`
      : '';

    return `
    <h1 style="display:flex;align-items:center;flex-wrap:wrap;gap:8px">
      <span>${langIsAr() ? 'مركز المعرفة' : 'Knowledge Hub'}</span>
      ${adminBtn}
    </h1>
    ${seedBanner}
    ${emptyBanner}
    <div class="card kh-search-card">
      <label>${langIsAr() ? 'اسأل عن إجراء أو سياسة أو حالة عمل...' : 'Ask about a procedure, policy or case...'}</label>
      <div class="kh-search-row">
        <input id="khQuery" type="search" placeholder="${langIsAr() ? 'مثال: تأخر موعد التركيب، شكوى الموزع، ضمان...' : 'e.g. delayed installation, dealer complaint...'}" autocomplete="off">
        <button class="btn" id="khSearchBtn" type="button">${langIsAr() ? 'بحث' : 'Search'}</button>
      </div>
      <div class="row" style="margin-top:12px;align-items:flex-end">
        <div style="min-width:200px;flex:1">
          <label>${langIsAr() ? 'البحث في قسم محدد' : 'Search in a section'}</label>
          <select id="khSheetFilter" style="width:100%">
            <option value="">${langIsAr() ? 'كل الأقسام' : 'All sections'}</option>
            ${sheetOpts}
          </select>
        </div>
      </div>
      <div style="margin-top:12px">
        <label>${langIsAr() ? 'تصنيفات سريعة' : 'Quick categories'}</label>
        <div class="kh-chips">${catChips || '<span class="fnote">—</span>'}</div>
      </div>
      <div style="margin-top:12px">
        <label>${langIsAr() ? 'اقتراحات شائعة' : 'Popular suggestions'}</label>
        <div class="kh-chips">${suggestions}</div>
      </div>
      ${recent ? `<div style="margin-top:12px"><label>${langIsAr() ? 'آخر عمليات البحث' : 'Recent'}</label><div class="kh-chips">${recent}</div></div>` : ''}
      <p class="fnote">${langIsAr()
        ? 'النتائج من النصوص الأصلية فقط — بدون إجابات مخترعة.'
        : 'Results come only from original texts — no invented answers.'}
        · <b>${(data.records || []).length}</b> ${langIsAr() ? 'سجل' : 'records'}
        · <b>${sheets.length}</b> ${langIsAr() ? 'قسم' : 'sections'}
      </p>
    </div>
    <div id="khResults"></div>`;
  }

  function renderResults(hits, query) {
    const box = document.getElementById('khResults');
    if (!box) return;
    if (!query.trim()) {
      box.innerHTML = '';
      return;
    }
    if (!hits.length) {
      box.innerHTML = `<div class="card"><p style="color:var(--muted);font-size:15px">${langIsAr()
        ? 'لم يتم العثور على إجابة واضحة في قاعدة المعرفة.'
        : 'No clear answer was found in the knowledge base.'}</p></div>`;
      return;
    }
    box.innerHTML = `<p style="color:var(--muted);margin:0 0 10px">${hits.length} ${langIsAr() ? 'نتيجة' : 'results'}</p>` +
      hits.map((h, i) => {
        const r = h.rec;
        const snip = highlightSnippet(r.body || r.title, h.tokens);
        return `<div class="card kh-result" data-kh-id="${escapeAttr(r.id)}">
          <div style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap">
            <strong style="font-size:15px">${escapeHtml((r.title || '').slice(0, 140))}</strong>
            <span class="badge ok">${escapeHtml(r.sheetName || '')}</span>
          </div>
          ${r.section ? `<div style="font-size:12px;color:var(--muted);margin-top:4px">${escapeHtml(r.section)}</div>` : ''}
          <p style="margin:10px 0;line-height:1.7;white-space:pre-wrap">${escapeHtml(snip)}</p>
          <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
            <button type="button" class="btn sec" data-kh-copy="${i}" style="padding:5px 12px">${langIsAr() ? 'نسخ' : 'Copy'}</button>
            <button type="button" class="btn sec" data-kh-open="${escapeAttr(r.id)}" style="padding:5px 12px">${langIsAr() ? 'التفاصيل' : 'Details'}</button>
            <small style="color:var(--muted)">${langIsAr() ? 'المصدر:' : 'Source:'} ${escapeHtml(r.sourceFile || '')} · ${langIsAr() ? 'صف' : 'row'} ${r.rowIndex || '—'}</small>
          </div>
          <div class="kh-detail" id="khDet_${escapeAttr(r.id)}" style="display:none;margin-top:12px;padding-top:12px;border-top:1px solid var(--border)">
            <pre style="white-space:pre-wrap;font-family:inherit;margin:0;line-height:1.75">${escapeHtml(r.body || '')}</pre>
          </div>
        </div>`;
      }).join('');

    // bind
    box.querySelectorAll('[data-kh-copy]').forEach(btn => {
      btn.onclick = () => {
        const idx = +btn.getAttribute('data-kh-copy');
        const text = hits[idx] && hits[idx].rec ? (hits[idx].rec.body || hits[idx].rec.title) : '';
        copyText(text);
        btn.textContent = langIsAr() ? 'تم النسخ' : 'Copied';
        setTimeout(() => { btn.textContent = langIsAr() ? 'نسخ' : 'Copy'; }, 1500);
      };
    });
    box.querySelectorAll('[data-kh-open]').forEach(btn => {
      btn.onclick = () => {
        const id = btn.getAttribute('data-kh-open');
        const el = document.getElementById('khDet_' + id);
        if (el) el.style.display = el.style.display === 'none' ? 'block' : 'none';
      };
    });
  }

  function attachKnowledgeSearch() {
    const run = () => {
      const q = (document.getElementById('khQuery') || {}).value || '';
      const sheetId = (document.getElementById('khSheetFilter') || {}).value || '';
      if (q.trim()) pushRecent(q);
      const hits = search(q, { sheetId, limit: 30 });
      if (!q.trim() && sheetId) {
        // browse section: show top records from that sheet
        const list = (KH.cache.records || []).filter(r => r.sheetId === sheetId || r.sheetName === sheetId).slice(0, 25);
        renderResults(list.map(rec => ({ rec, score: 1, tokens: [] })), sheetId || ' ');
        return;
      }
      renderResults(hits, q);
    };
    const btn = document.getElementById('khSearchBtn');
    if (btn) btn.onclick = run;
    const inp = document.getElementById('khQuery');
    if (inp) {
      inp.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); run(); } });
      setTimeout(() => inp.focus(), 100);
    }
    const sel = document.getElementById('khSheetFilter');
    if (sel) sel.onchange = () => { if ((inp && inp.value.trim()) || sel.value) run(); };
    document.querySelectorAll('[data-kh-q]').forEach(b => {
      b.onclick = () => {
        const q = b.getAttribute('data-kh-q');
        const el = document.getElementById('khQuery');
        if (el) el.value = q;
        run();
      };
    });
    document.querySelectorAll('[data-kh-sheet]').forEach(b => {
      b.onclick = () => {
        const id = b.getAttribute('data-kh-sheet');
        if (sel) sel.value = id;
        run();
      };
    });
  }

  // ---------- Admin ----------
  async function knowledgeAdminView() {
    await refreshKhRole();
    if (!canEdit()) {
      return `<div class="card"><p style="color:var(--bad)">${Tsafe('unauthorized')}</p></div>`;
    }
    const data = await loadAll(true);
    const sheetRows = (data.sheets || []).map(s =>
      `<tr><td>${escapeHtml(s.name || s.id)}</td><td>${s.recordCount || 0}</td>
       <td><button class="btn sec" data-kh-filter-sheet="${escapeAttr(s.id)}" style="padding:4px 10px">${langIsAr() ? 'عرض' : 'View'}</button></td></tr>`
    ).join('') || `<tr><td colspan="3" style="color:var(--muted)">${langIsAr() ? 'لا توجد شيتات — قم باستيراد ملف Excel' : 'No sheets — import an Excel file'}</td></tr>`;

    const synRows = (data.synonyms || []).slice(0, 30).map(s =>
      `<tr><td>${escapeHtml(s.term)}</td><td>${escapeHtml((s.aliases || []).join('، '))}</td>
       <td>${canAdmin() ? `<button class="btn danger" data-kh-delsyn="${escapeAttr(s.id || s.term)}" style="padding:3px 8px">${langIsAr() ? 'حذف' : 'Del'}</button>` : ''}</td></tr>`
    ).join('');

    const importBlock = canImport() || canAdmin() ? `
      <div class="card">
        <h3>${langIsAr() ? 'استيراد Excel' : 'Import Excel'}</h3>
        <p class="fnote">${langIsAr()
          ? 'اختر ملف PK أو أي ملف معرفة. ستظهر معاينة للشيتات قبل الاعتماد. الاستيراد لا يحذف البيانات القديمة تلقائيًا.'
          : 'Choose the PK file or any knowledge workbook. Preview sheets before confirming. Import does not auto-delete old data.'}</p>
        <input type="file" id="khFile" accept=".xlsx,.xls,.csv">
        <div id="khImportPreview" style="margin-top:12px"></div>
        <div id="khImportStatus" style="margin-top:8px;font-size:13px"></div>
        <p class="fnote" style="margin-top:10px">${langIsAr()
          ? 'أو: استيراد ملف knowledge_seed.json الجاهز (إن كان مستضافًا بجانب الموقع).'
          : 'Or: import packaged knowledge_seed.json if hosted next to the app.'}</p>
        <button class="btn sec" id="khSeedBtn" type="button">${langIsAr() ? 'استيراد knowledge_seed.json' : 'Import knowledge_seed.json'}</button>
      </div>` : '';

    return `
    <h1>${langIsAr() ? 'إدارة مركز المعرفة' : 'Knowledge Hub Admin'}
      <a class="btn sec" href="#knowledge" style="margin-inline-start:8px">${langIsAr() ? 'صفحة البحث' : 'Search page'}</a>
    </h1>
    <div class="kg4" style="margin-bottom:14px">
      <div class="kb" style="--c:var(--brand)"><div class="ci">📚</div><div class="tx"><div class="n">${data.records.length}</div><div class="t">${langIsAr() ? 'سجلات' : 'Records'}</div></div></div>
      <div class="kb" style="--c:var(--ok)"><div class="ci">📑</div><div class="tx"><div class="n">${data.sheets.length}</div><div class="t">${langIsAr() ? 'شيتات' : 'Sheets'}</div></div></div>
      <div class="kb" style="--c:var(--warn)"><div class="ci">🔤</div><div class="tx"><div class="n">${(data.synonyms || []).length}</div><div class="t">${langIsAr() ? 'مرادفات' : 'Synonyms'}</div></div></div>
      <div class="kb" style="--c:var(--muted)"><div class="ci">👤</div><div class="tx"><div class="n">${khRole()}</div><div class="t">${langIsAr() ? 'صلاحيتك' : 'Your role'}</div></div></div>
    </div>
    ${importBlock}
    <div class="card">
      <h3>${langIsAr() ? 'الشيتات' : 'Sheets'}</h3>
      <div class="table-wrap"><table>
        <tr><th>${langIsAr() ? 'الاسم' : 'Name'}</th><th>${langIsAr() ? 'السجلات' : 'Records'}</th><th></th></tr>
        ${sheetRows}
      </table></div>
    </div>
    <div class="card">
      <h3>${langIsAr() ? 'جدول البيانات (تعديل مباشر)' : 'Data grid (inline edit)'}</h3>
      <div class="row" style="align-items:flex-end">
        <div style="flex:2"><label>${langIsAr() ? 'تصفية' : 'Filter'}</label><input id="khAdminQ" style="width:100%" placeholder="${langIsAr() ? 'كلمة داخل العنوان أو النص...' : 'Keyword in title or body...'}"></div>
        <div style="min-width:160px"><label>${langIsAr() ? 'القسم' : 'Sheet'}</label>
          <select id="khAdminSheet" style="width:100%"><option value="">${langIsAr() ? 'الكل' : 'All'}</option>${(data.sheets || []).map(s => `<option value="${escapeAttr(s.id)}">${escapeHtml(s.name || s.id)}</option>`).join('')}</select>
        </div>
        <div><button class="btn" id="khAdminSearchBtn" type="button">${langIsAr() ? 'تطبيق' : 'Apply'}</button></div>
        ${canEdit() ? `<div><button class="btn sec" id="khAddRecord" type="button">${langIsAr() ? '+ سجل جديد' : '+ New record'}</button></div>` : ''}
      </div>
      <div id="khAdminList" style="margin-top:12px"></div>
      <div id="khAdminPager" class="pgr" style="margin-top:10px"></div>
    </div>
    <div class="card">
      <h3>${langIsAr() ? 'المرادفات' : 'Synonyms'}</h3>
      ${canEdit() ? `<div class="row">
        <div><label>${langIsAr() ? 'المصطلح' : 'Term'}</label><input id="khSynTerm" style="width:100%"></div>
        <div style="flex:2"><label>${langIsAr() ? 'مرادفات (مفصولة بفاصلة)' : 'Aliases (comma-separated)'}</label><input id="khSynAliases" style="width:100%"></div>
        <div style="align-self:flex-end"><button class="btn" id="khSynAdd" type="button">${langIsAr() ? 'إضافة' : 'Add'}</button></div>
      </div>` : ''}
      <div class="table-wrap" style="margin-top:10px"><table>
        <tr><th>${langIsAr() ? 'مصطلح' : 'Term'}</th><th>${langIsAr() ? 'مرادفات' : 'Aliases'}</th><th></th></tr>
        ${synRows}
      </table></div>
    </div>
    <div class="card">
      <h3>${langIsAr() ? 'تصدير' : 'Export'}</h3>
      <button class="btn sec" id="khExportJson" type="button">${langIsAr() ? 'تصدير JSON' : 'Export JSON'}</button>
      <button class="btn sec" id="khExportXlsx" type="button" style="margin-inline-start:8px">${langIsAr() ? 'تصدير Excel' : 'Export Excel'}</button>
      ${canAdmin() ? `<button class="btn danger" id="khWipe" type="button" style="margin-inline-start:8px">${langIsAr() ? 'حذف كل سجلات المعرفة' : 'Wipe all knowledge records'}</button>` : ''}
    </div>
    <div class="card">
      <h3>${langIsAr() ? 'سجل تدقيق المعرفة' : 'Knowledge audit log'}</h3>
      <div id="khAuditBox"><p class="fnote">${langIsAr() ? 'جارِ التحميل…' : 'Loading…'}</p></div>
    </div>`;
  }

  function attachKnowledgeAdmin() {
    const file = document.getElementById('khFile');
    if (file) file.onchange = () => previewImport(file.files && file.files[0]);
    const seedBtn = document.getElementById('khSeedBtn');
    if (seedBtn) seedBtn.onclick = async () => {
      if (!confirm(langIsAr() ? 'استيراد البيانات الأولية إلى Firestore؟' : 'Import seed data into Firestore?')) return;
      seedBtn.disabled = true;
      try {
        const n = await importSeedJson('knowledge_seed.json');
        alert((langIsAr() ? 'تم استيراد ' : 'Imported ') + n);
        KH.cache.loadedAt = 0;
        if (global.routeRender) global.routeRender();
      } catch (e) {
        alert((langIsAr() ? 'فشل: تأكد أن knowledge_seed.json بجانب index.html — ' : 'Failed: ensure knowledge_seed.json is next to index.html — ') + (e.message || e));
      } finally { seedBtn.disabled = false; }
    };

    KH._adminPage = KH._adminPage || 0;
    const pageSize = KH.pageSize || 25;

    const runList = async () => {
      await loadAll(false);
      const q = ((document.getElementById('khAdminQ') || {}).value || '').trim();
      const sheetSel = document.getElementById('khAdminSheet');
      const sheetFilter = (sheetSel && sheetSel.value) || KH._adminSheetFilter || '';
      if (sheetSel && KH._adminSheetFilter && !sheetSel.value) sheetSel.value = KH._adminSheetFilter;
      let list = KH.cache.records || [];
      if (sheetFilter) list = list.filter(r => r.sheetId === sheetFilter || r.sheetName === sheetFilter);
      if (q) {
        const hits = search(q, { sheetId: sheetFilter, limit: 500 });
        list = hits.map(h => h.rec);
      }
      const total = list.length;
      const pages = Math.max(1, Math.ceil(total / pageSize));
      if (KH._adminPage >= pages) KH._adminPage = pages - 1;
      if (KH._adminPage < 0) KH._adminPage = 0;
      const start = KH._adminPage * pageSize;
      const pageList = list.slice(start, start + pageSize);

      const box = document.getElementById('khAdminList');
      if (!box) return;
      // Excel-like table grid
      box.innerHTML = `
        <div class="table-wrap"><table class="kh-grid">
          <thead><tr>
            <th style="min-width:140px">${langIsAr() ? 'القسم' : 'Sheet'}</th>
            <th style="min-width:180px">${langIsAr() ? 'العنوان' : 'Title'}</th>
            <th>${langIsAr() ? 'النص' : 'Body'}</th>
            <th style="min-width:120px">${langIsAr() ? 'المصدر' : 'Source'}</th>
            <th></th>
          </tr></thead>
          <tbody>
          ${pageList.map(r => `
            <tr data-kh-row="${escapeAttr(r.id)}">
              <td style="font-size:12px;color:var(--muted)">${escapeHtml(r.sheetName || '')}</td>
              <td><input data-kh-etitle="${escapeAttr(r.id)}" style="width:100%;min-width:140px" value="${escapeAttr(r.title || '')}" ${canEdit() ? '' : 'readonly'}></td>
              <td><textarea data-kh-ebody="${escapeAttr(r.id)}" rows="2" style="width:100%;min-width:200px" ${canEdit() ? '' : 'readonly'}>${escapeHtml(r.body || '')}</textarea></td>
              <td style="font-size:11px;color:var(--muted)">${escapeHtml((r.sourceFile || '').slice(0, 24))} · r${r.rowIndex || '—'}</td>
              <td style="white-space:nowrap">
                ${canEdit() ? `<button class="btn sec" data-kh-save="${escapeAttr(r.id)}" style="padding:3px 8px">${langIsAr() ? 'حفظ' : 'Save'}</button>` : ''}
                ${canAdmin() ? `<button class="btn danger" data-kh-del="${escapeAttr(r.id)}" style="padding:3px 8px">${langIsAr() ? 'حذف' : 'Del'}</button>` : ''}
              </td>
            </tr>`).join('') || `<tr><td colspan="5" style="color:var(--muted)">${langIsAr() ? 'لا نتائج' : 'No results'}</td></tr>`}
          </tbody>
        </table></div>
        <p class="fnote">${langIsAr() ? 'عرض' : 'Showing'} ${total ? (start + 1) : 0}–${Math.min(start + pageSize, total)} / ${total}</p>`;

      const pager = document.getElementById('khAdminPager');
      if (pager) {
        pager.innerHTML = pages > 1
          ? `<button class="btn sec" id="khPrevPage" ${KH._adminPage <= 0 ? 'disabled' : ''}>${langIsAr() ? 'السابق' : 'Prev'}</button>
             <span>${KH._adminPage + 1} / ${pages}</span>
             <button class="btn sec" id="khNextPage" ${KH._adminPage >= pages - 1 ? 'disabled' : ''}>${langIsAr() ? 'التالي' : 'Next'}</button>`
          : '';
        const prev = document.getElementById('khPrevPage');
        const next = document.getElementById('khNextPage');
        if (prev) prev.onclick = () => { KH._adminPage--; runList(); };
        if (next) next.onclick = () => { KH._adminPage++; runList(); };
      }

      box.querySelectorAll('[data-kh-save]').forEach(b => {
        b.onclick = async () => {
          const id = b.getAttribute('data-kh-save');
          const title = (document.querySelector(`[data-kh-etitle="${id}"]`) || {}).value || '';
          const body = (document.querySelector(`[data-kh-ebody="${id}"]`) || {}).value || '';
          if (!global.db) return alert('No DB');
          b.disabled = true;
          try {
            await global.db.collection('knowledge_records').doc(id).set({
              title, body, searchText: normalizeAr(title + ' ' + body),
              updatedAt: Date.now(),
              updatedBy: (global.state.session && (global.state.session.name || global.state.session.id)) || ''
            }, { merge: true });
            await audit('record.update', id, title.slice(0, 80));
            KH.cache.loadedAt = 0;
            b.textContent = langIsAr() ? '✓' : '✓';
            setTimeout(() => { b.textContent = langIsAr() ? 'حفظ' : 'Save'; b.disabled = false; }, 800);
            await loadAll(true);
          } catch (e) {
            alert(String(e.message || e));
            b.disabled = false;
          }
        };
      });
      box.querySelectorAll('[data-kh-del]').forEach(b => {
        b.onclick = async () => {
          if (!confirm(langIsAr() ? 'حذف هذا السجل؟' : 'Delete this record?')) return;
          const id = b.getAttribute('data-kh-del');
          await global.db.collection('knowledge_records').doc(id).delete();
          await audit('record.delete', id, '');
          KH.cache.loadedAt = 0;
          await loadAll(true);
          runList();
        };
      });
    };

    const sb = document.getElementById('khAdminSearchBtn');
    if (sb) sb.onclick = () => { KH._adminPage = 0; runList(); };
    const sheetSel = document.getElementById('khAdminSheet');
    if (sheetSel) sheetSel.onchange = () => { KH._adminSheetFilter = sheetSel.value; KH._adminPage = 0; runList(); };
    document.querySelectorAll('[data-kh-filter-sheet]').forEach(b => {
      b.onclick = () => {
        KH._adminSheetFilter = b.getAttribute('data-kh-filter-sheet');
        if (sheetSel) sheetSel.value = KH._adminSheetFilter;
        KH._adminPage = 0;
        runList();
      };
    });

    const addBtn = document.getElementById('khAddRecord');
    if (addBtn) addBtn.onclick = async () => {
      if (!canEdit() || !global.db) return;
      const sheets = (KH.cache.sheets || []);
      const defaultSheet = sheets[0] || { id: 'manual', name: 'Manual' };
      const title = prompt(langIsAr() ? 'عنوان السجل:' : 'Record title:');
      if (title == null) return;
      const body = prompt(langIsAr() ? 'نص الإجراء / المحتوى:' : 'Body / procedure text:') || '';
      const id = (global.uid && global.uid()) || ('kh_new_' + Date.now());
      const rec = {
        sheetId: defaultSheet.id,
        sheetName: defaultSheet.name || defaultSheet.id,
        section: '',
        title: title.trim() || (langIsAr() ? 'سجل جديد' : 'New record'),
        body: body,
        searchText: normalizeAr(title + ' ' + body),
        rowIndex: 0,
        sourceFile: 'manual',
        importedAt: Date.now(),
        updatedAt: Date.now(),
        updatedBy: (global.state.session && (global.state.session.name || global.state.session.id)) || ''
      };
      await global.db.collection('knowledge_records').doc(id).set(rec);
      await audit('record.create', id, rec.title);
      KH.cache.loadedAt = 0;
      await loadAll(true);
      KH._adminPage = 0;
      runList();
    };

    runList();

    const synAdd = document.getElementById('khSynAdd');
    if (synAdd) synAdd.onclick = async () => {
      const term = ((document.getElementById('khSynTerm') || {}).value || '').trim();
      const aliases = ((document.getElementById('khSynAliases') || {}).value || '').split(/[,،]/).map(x => x.trim()).filter(Boolean);
      if (!term) return;
      const id = 'syn_' + normalizeAr(term).replace(/\s+/g, '_');
      await global.db.collection('knowledge_synonyms').doc(id).set({ term, aliases, updatedAt: Date.now() }, { merge: true });
      await audit('synonym.upsert', id, term);
      KH.cache.loadedAt = 0;
      global.state.view = 'knowledge-admin';
      if (global.routeRender) global.routeRender();
    };
    document.querySelectorAll('[data-kh-delsyn]').forEach(b => {
      b.onclick = async () => {
        if (!confirm(langIsAr() ? 'حذف المرادف؟' : 'Delete synonym?')) return;
        const id = b.getAttribute('data-kh-delsyn');
        try { await global.db.collection('knowledge_synonyms').doc(id).delete(); } catch (e) {}
        KH.cache.loadedAt = 0;
        if (global.routeRender) global.routeRender();
      };
    });

    const exp = document.getElementById('khExportJson');
    if (exp) exp.onclick = async () => {
      const data = await loadAll(true);
      const blob = new Blob([JSON.stringify({ sheets: data.sheets, records: data.records, synonyms: data.synonyms }, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'knowledge-export.json';
      a.click();
      await audit('export.json', 'all', String((data.records || []).length));
    };

    const expX = document.getElementById('khExportXlsx');
    if (expX) expX.onclick = async () => {
      try {
        await ensureXLSX();
        const data = await loadAll(true);
        const wb = global.XLSX.utils.book_new();
        const bySheet = {};
        (data.records || []).forEach(r => {
          const name = (r.sheetName || r.sheetId || 'Sheet').slice(0, 31);
          if (!bySheet[name]) bySheet[name] = [['title', 'body', 'section', 'rowIndex', 'sourceFile']];
          bySheet[name].push([r.title || '', r.body || '', r.section || '', r.rowIndex || '', r.sourceFile || '']);
        });
        if (!Object.keys(bySheet).length) {
          global.XLSX.utils.book_append_sheet(wb, global.XLSX.utils.aoa_to_sheet([['empty']]), 'empty');
        } else {
          Object.keys(bySheet).forEach(name => {
            const ws = global.XLSX.utils.aoa_to_sheet(bySheet[name]);
            global.XLSX.utils.book_append_sheet(wb, ws, name);
          });
        }
        global.XLSX.writeFile(wb, 'knowledge-export.xlsx');
        await audit('export.xlsx', 'all', String((data.records || []).length));
      } catch (e) {
        alert((langIsAr() ? 'فشل التصدير: ' : 'Export failed: ') + (e.message || e));
      }
    };


    const wipe = document.getElementById('khWipe');
    if (wipe) wipe.onclick = async () => {
      if (!confirm(langIsAr() ? 'تأكيد أول: حذف كل سجلات المعرفة؟' : 'First confirm: delete ALL knowledge records?')) return;
      if (!confirm(langIsAr() ? 'تأكيد ثانٍ ونهائي: لا يمكن التراجع.' : 'Final confirm: this cannot be undone.')) return;
      const snap = await global.db.collection('knowledge_records').get();
      let batch = global.db.batch(); let n = 0;
      for (const d of snap.docs) {
        batch.delete(d.ref); n++;
        if (n % 400 === 0) { await batch.commit(); batch = global.db.batch(); }
      }
      await batch.commit();
      const sh = await global.db.collection('knowledge_sheets').get();
      batch = global.db.batch();
      sh.docs.forEach(d => batch.delete(d.ref));
      await batch.commit();
      await audit('records.wipe', 'all', String(n));
      KH.cache.loadedAt = 0;
      alert(langIsAr() ? 'تم الحذف: ' + n : 'Deleted: ' + n);
      if (global.routeRender) global.routeRender();
    };

    // Audit log (admin)
    const auditBox = document.getElementById('khAuditBox');
    if (auditBox && global.db) {
      global.db.collection('knowledge_audit_logs').orderBy('at', 'desc').limit(30).get()
        .then(snap => {
          if (snap.empty) { auditBox.innerHTML = '<p class="fnote">' + (langIsAr() ? 'لا توجد عمليات بعد' : 'No entries yet') + '</p>'; return; }
          auditBox.innerHTML = '<div class="table-wrap"><table><tr><th>' + (langIsAr() ? 'الوقت' : 'When') + '</th><th>' + (langIsAr() ? 'العملية' : 'Action') + '</th><th>' + (langIsAr() ? 'بواسطة' : 'By') + '</th><th>' + (langIsAr() ? 'تفاصيل' : 'Detail') + '</th></tr>' +
            snap.docs.map(d => {
              const x = d.data();
              const when = x.at ? new Date(x.at).toLocaleString(langIsAr() ? 'ar-EG' : 'en-US') : '';
              return '<tr><td>' + escapeHtml(when) + '</td><td>' + escapeHtml(x.action || '') + '</td><td>' + escapeHtml(x.byName || x.byId || '') + '</td><td>' + escapeHtml((x.detail || x.target || '').slice(0, 80)) + '</td></tr>';
            }).join('') + '</table></div>';
        })
        .catch(e => { auditBox.innerHTML = '<p style="color:var(--bad)">' + escapeHtml(String(e.message || e)) + '</p>'; });
    }
  }

  async function previewImport(file) {
    const box = document.getElementById('khImportPreview');
    const status = document.getElementById('khImportStatus');
    if (!file || !box) return;
    status.textContent = langIsAr() ? 'جارٍ قراءة الملف…' : 'Reading file…';
    KH._lastFileName = file.name;
    try {
      await ensureXLSX();
      const buf = await file.arrayBuffer();
      const wb = global.XLSX.read(buf, { type: 'array' });
      const preview = wb.SheetNames.map(name => {
        const rows = global.XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, defval: '' });
        const nonEmpty = rows.filter(r => (r || []).some(c => String(c || '').trim()));
        return { name, rows: nonEmpty.length, raw: rows };
      });
      KH._importPreview = preview;
      box.innerHTML = `<p><b>${escapeHtml(file.name)}</b> — ${preview.length} sheets</p>
        <div class="table-wrap"><table>
          <tr><th></th><th>${langIsAr() ? 'الشيت' : 'Sheet'}</th><th>${langIsAr() ? 'صفوف' : 'Rows'}</th></tr>
          ${preview.map((p, i) => `<tr>
            <td><input type="checkbox" data-kh-sheet-i="${i}" ${p.rows ? 'checked' : ''} ${p.rows ? '' : 'disabled'}></td>
            <td>${escapeHtml(p.name)}</td><td>${p.rows}</td></tr>`).join('')}
        </table></div>
        <label style="margin-top:10px"><input type="checkbox" id="khReplaceSheet"> ${langIsAr()
          ? 'استبدال سجلات الشيتات المحددة (حذف القديمة لنفس اسم الشيت ثم إعادة الاستيراد)'
          : 'Replace records for selected sheets (delete existing for same sheet name, then import)'}</label>
        <div style="margin-top:10px">
          <button class="btn" id="khDoImport" type="button">${langIsAr() ? 'تأكيد الاستيراد' : 'Confirm import'}</button>
        </div>`;
      status.textContent = '';
      document.getElementById('khDoImport').onclick = () => doImport();
    } catch (e) {
      console.error(e);
      status.style.color = 'var(--bad)';
      status.textContent = (langIsAr() ? 'فشل قراءة الملف: ' : 'Failed to read file: ') + (e.message || e);
    }
  }

  async function doImport() {
    const status = document.getElementById('khImportStatus');
    const preview = KH._importPreview || [];
    const selected = [];
    document.querySelectorAll('[data-kh-sheet-i]').forEach(cb => {
      if (cb.checked) selected.push(preview[+cb.getAttribute('data-kh-sheet-i')]);
    });
    if (!selected.length) {
      alert(langIsAr() ? 'اختر شيتًا واحدًا على الأقل' : 'Select at least one sheet');
      return;
    }
    const replace = !!(document.getElementById('khReplaceSheet') || {}).checked;
    if (!replace && KH.cache.records && KH.cache.records.length) {
      if (!confirm(langIsAr()
        ? 'سيتم إضافة السجلات دون حذف القديمة. قد يحدث تكرار. المتابعة؟'
        : 'Records will be added without deleting old ones. Duplicates may occur. Continue?')) return;
    }
    status.style.color = 'var(--muted)';
    status.textContent = langIsAr() ? 'جارٍ الاستيراد…' : 'Importing…';
    try {
      let total = 0;
      const importId = (global.uid && global.uid()) || ('imp_' + Date.now());
      for (const sh of selected) {
        const parsed = parseSheetRows(sh.name, sh.raw);
        if (replace && global.db) {
          const existing = await global.db.collection('knowledge_records').where('sheetId', '==', parsed.sheetId).get();
          let batch = global.db.batch(); let n = 0;
          existing.docs.forEach(d => {
            batch.delete(d.ref); n++;
            if (n % 400 === 0) { /* commit in chunks */ }
          });
          // chunked delete
          const docs = existing.docs;
          for (let i = 0; i < docs.length; i += 400) {
            batch = global.db.batch();
            docs.slice(i, i + 400).forEach(d => batch.delete(d.ref));
            await batch.commit();
          }
        }
        parsed.records.forEach(r => { r.importId = importId; r.importedAt = Date.now(); });
        await batchWrite('knowledge_records', parsed.records);
        await global.db.collection('knowledge_sheets').doc(parsed.sheetId).set({
          name: sh.name.trim(),
          recordCount: parsed.records.length,
          updatedAt: Date.now(),
          sourceFile: KH._lastFileName || ''
        }, { merge: true });
        total += parsed.records.length;
      }
      // seed synonyms if empty
      const synSnap = await global.db.collection('knowledge_synonyms').limit(1).get();
      if (synSnap.empty) {
        await batchWrite('knowledge_synonyms', defaultSynonyms().map(s => ({
          id: 'syn_' + normalizeAr(s.term).replace(/\s+/g, '_'),
          term: s.term,
          aliases: s.aliases
        })));
      }
      await global.db.collection('knowledge_imports').doc(importId).set({
        fileName: KH._lastFileName || '',
        sheetNames: selected.map(s => s.name),
        rowCounts: selected.map(s => s.rows),
        totalRecords: total,
        replace,
        at: Date.now(),
        by: (global.state.session && (global.state.session.name || global.state.session.id)) || ''
      });
      await audit('import', importId, KH._lastFileName + ' / ' + total);
      KH.cache.loadedAt = 0;
      status.style.color = 'var(--ok)';
      status.textContent = (langIsAr() ? 'تم استيراد ' : 'Imported ') + total + (langIsAr() ? ' سجلًا.' : ' records.');
      setTimeout(() => { if (global.routeRender) global.routeRender(); }, 800);
    } catch (e) {
      console.error(e);
      status.style.color = 'var(--bad)';
      status.textContent = (langIsAr() ? 'خطأ: ' : 'Error: ') + (e.message || e);
    }
  }

  function ensureXLSX() {
    return new Promise((resolve, reject) => {
      if (global.XLSX) return resolve();
      const s = document.createElement('script');
      s.src = 'https://cdn.sheetjs.com/xlsx-0.20.3/package/dist/xlsx.full.min.js';
      s.onload = () => resolve();
      s.onerror = () => reject(new Error('Failed to load SheetJS'));
      document.head.appendChild(s);
    });
  }

  // ---------- utils ----------
  function langIsAr() { return (global.lang || 'ar') === 'ar'; }
  function Tsafe(k) { return (typeof global.T === 'function') ? global.T(k) : k; }
  function escapeHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }
  function escapeAttr(s) {
    return escapeHtml(s).replace(/'/g, '&#39;');
  }
  function copyText(t) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(t).catch(() => fallbackCopy(t));
    } else fallbackCopy(t);
  }
  function fallbackCopy(t) {
    const ta = document.createElement('textarea');
    ta.value = t; document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); } catch (e) {}
    document.body.removeChild(ta);
  }

  // Optional: import seed JSON from same folder (for first-time bootstrap by admin)
  async function importSeedJson(url) {
    const res = await fetch(url);
    const data = await res.json();
    const importId = (global.uid && global.uid()) || ('seed_' + Date.now());
    const records = (data.records || []).map(r => ({
      ...r,
      searchText: normalizeAr((r.title || '') + ' ' + (r.body || '')),
      importId,
      importedAt: Date.now(),
      sourceFile: data.sourceFile || 'knowledge_seed.json'
    }));
    await batchWrite('knowledge_records', records);
    for (const sh of (data.sheets || [])) {
      await global.db.collection('knowledge_sheets').doc(sh.id).set({
        name: sh.name,
        recordCount: sh.recordCount || 0,
        updatedAt: Date.now(),
        sourceFile: data.sourceFile || ''
      }, { merge: true });
    }
    if (data.synonyms && data.synonyms.length) {
      await batchWrite('knowledge_synonyms', data.synonyms.map(s => ({
        id: 'syn_' + normalizeAr(s.term).replace(/\s+/g, '_'),
        term: s.term,
        aliases: s.aliases || []
      })));
    }
    KH.cache.loadedAt = 0;
    await audit('import.seed', importId, String(records.length));
    return records.length;
  }

  // Public API
  global.KnowledgeHub = {
    KH,
    khRole,
    canEdit,
    canImport,
    canAdmin,
    loadAll,
    search,
    knowledgeSearchView,
    attachKnowledgeSearch,
    knowledgeAdminView,
    attachKnowledgeAdmin,
    importSeedJson,
    normalizeAr,
    refreshKhRole
  };
})(typeof window !== 'undefined' ? window : globalThis);

// Air hisob-kitobi Mini App. Data lives in Supabase; every call goes through the "api" edge function,
// which checks Telegram's signed initData, so the page only works when opened from the bot.
(function () {
  const $ = (id) => document.getElementById(id);
  const TG = window.Telegram && window.Telegram.WebApp;
  const API = window.AIR_CONFIG.apiUrl;

  const fmt = (n) => { const r = Math.round((n || 0) * 100) / 100; const a = Math.abs(r), i = Math.floor(a), f = Math.round((a - i) * 100); return (r < 0 ? '−' : '') + String(i).replace(/\B(?=(\d{3})+(?!\d))/g, ' ') + (f ? '.' + String(f).padStart(2, '0') : ''); };
  const parseNum = (s) => { const t = String(s ?? '').replace(/[\s ]/g, '').replace(/[−–]/g, '-').replace(/,/g, '.'); const v = parseFloat(t); return isFinite(v) ? v : 0; };
  const today = () => { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const MONTHS = ['yanvar', 'fevral', 'mart', 'aprel', 'may', 'iyun', 'iyul', 'avgust', 'sentabr', 'oktabr', 'noyabr', 'dekabr'];
  const fmtDate = (d) => { const [y, m, dd] = d.split('-'); return +dd + ' ' + MONTHS[+m - 1].slice(0, 3) + ' ' + y; };
  // Same as the bot's norm(): Cyrillic look-alikes folded to Latin so "750х" matches "750x".
  const LOOKALIKE = { а: 'a', б: 'b', в: 'b', е: 'e', к: 'k', м: 'm', н: 'h', о: 'o', р: 'p', с: 'c', т: 't', у: 'y', х: 'x' };
  const norm = (s) => String(s).toLowerCase().replace(/[абвекмнорстух]/g, (c) => LOOKALIKE[c]).replace(/\s+/g, ' ').trim();

  let sklad = []; // warehouse firms (SA): {id, name, skus, docs}
  const PAY_REPORT = '__pay'; // the «Jami to'lovlar» tab: payments of every firm together
  const DEALERS = '__dealers'; // the «Dillerlar» tab: what dealers owe us, so'm and dollars apart
  let dealers = null; // {list: [{id, name, region, phone, aliases}], entries: [...]} or null when not allowed
  let allEntries = [], entries = [], firms = [], firm = 'air', priceList = {}, items = [], method = 'naqd', cur = 'USD', shipEditId = null, payEditId = null;
  const openDetail = new Set(); // shipments whose item list the user folded away
  const openDays = new Set();
  // The original Telegram post (photo or text) behind a shipment, loaded on demand.
  const origShown = new Set(), origData = {};
  function origHtml(id) {
    const o = origData[id];
    if (!o || o.loading) return '<div class="orig"><span class="example">Yuklanmoqda…</span></div>';
    if (o.error) return `<div class="orig"><span class="msg err">${esc(o.error)}</span></div>`;
    const t = (ms) => (ms ? new Date(ms).toLocaleString('uz', { timeZone: 'Asia/Tashkent', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '');
    const head = [o.from, t(o.at) && `tashlandi ${t(o.at)}`, o.editedAt && `o'zgartirildi ${t(o.editedAt)}`, o.deletedAt && `Telegramdan o'chirilgan (${t(o.deletedAt)} da sezildi)`].filter(Boolean).join(' · ');
    const hist = (o.history || []).slice().reverse().map((h) => `<details><summary>Oldingi varianti (${esc(t(h.at))})</summary><pre>${esc(h.text)}</pre></details>`).join('');
    return `<div class="orig"><span class="example">${esc(head)}</span>`
      + (o.photo ? `<a href="${esc(o.photo)}" target="_blank" rel="noopener"><img src="${esc(o.photo)}" alt="Asl rasm"></a>` : '')
      + (o.text ? `<pre>${esc(o.text)}</pre>` : '') + hist + '</div>';
  }

  // ---------- Telegram shell ----------
  if (TG) {
    TG.ready(); TG.expand();
    if (TG.colorScheme) document.documentElement.dataset.theme = TG.colorScheme;
    TG.onEvent && TG.onEvent('themeChanged', () => { document.documentElement.dataset.theme = TG.colorScheme; });
  }
  const haptic = (t) => { try { TG && TG.HapticFeedback && TG.HapticFeedback.notificationOccurred(t); } catch (e) {} };

  // ---------- API ----------
  async function api(action, body = {}) {
    const res = await fetch(API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Telegram-Init-Data': (TG && TG.initData) || '' },
      body: JSON.stringify({ action, ...body }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { const err = new Error(data.message || 'Xatolik'); err.status = res.status; throw err; }
    return data;
  }
  function setStore(state, txt) { $('storeDot').className = 'dot ' + state; $('storeTxt').textContent = txt; }

  async function load(quiet) {
    try {
      const d = await api('load');
      allEntries = d.entries || []; firms = d.firms || []; sklad = d.sklad || []; dealers = d.dealers || null;
      // A viewer only looks: the server refuses changes, and the buttons for them are hidden.
      const viewOnly = (d.user || {}).role === 'viewer';
      document.body.classList.toggle('viewonly', viewOnly);
      if (viewOnly && ['ship', 'pay'].includes((document.querySelector('.tabs button[aria-selected="true"]') || {}).dataset?.tab)) showTab('ledger');
      $('photoRow').hidden = !d.ocr;
      const all = [...firms, ...sklad];
      if (!all.some((f) => f.id === firm) && !(firm === PAY_REPORT && firms.length > 1) && !(firm === DEALERS && dealers)) firm = (all.find((f) => f.id === storedFirm()) || firms[0] || { id: 'air' }).id;
      selectFirm(firm, true);
      const t = d.telegram || {};
      setStore('ok', 'Ulangan · ' + new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }));
      if (t.lastError) { $('tgDot').className = 'dot bad'; $('tgTxt').textContent = 'Bot: ' + t.lastError; }
      else { $('tgDot').className = 'dot ok'; $('tgTxt').textContent = t.lastShipmentAt ? 'Bot: oxirgi yuk ' + new Date(t.lastShipmentAt).toLocaleString('ru-RU', { day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' }) : 'Bot ishlayapti'; }
      $('gate').hidden = true;
      if (!quiet) drawPrices();
    } catch (err) {
      setStore('bad', 'Ulanib bo\'lmadi');
      if (err.status === 401 || err.status === 403) {
        $('gate').hidden = false;
        $('gate').textContent = err.status === 401 ? 'Bu ilova faqat Telegramdagi @Air_Hisobi_bot ichidan ochiladi.' : err.message;
        $('ledgerRows').innerHTML = '';
      }
    }
  }
  async function saveEntry(id, data) { await api('save', { entry: Object.assign({ id, firm }, data) }); await load(true); }

  // ---------- firms ----------
  function storedFirm() { try { return localStorage.getItem('firm'); } catch (e) { return null; } }
  function selectFirm(id, keepForms) {
    const changed = id !== firm;
    firm = id;
    try { localStorage.setItem('firm', id); } catch (e) {}
    const sk = sklad.find((x) => x.id === id), rp = id === PAY_REPORT, dl = id === DEALERS && !!dealers;
    $('skladPane').hidden = !sk;
    $('payReport').hidden = !rp;
    $('dealersPane').hidden = !dl;
    document.querySelector('section.balance:not(.skl)').hidden = !!sk || rp || dl;
    document.querySelector('.tabs').hidden = !!sk || rp || dl;
    if (dl) {
      document.querySelectorAll('[data-pane]').forEach((p) => { p.hidden = true; });
      document.title = 'Dillerlar'; $('title').textContent = 'Dillerlar hisob-kitobi';
      document.querySelector('header .sub').textContent = 'Dillerlarga chiqqan mol va ulardan kelgan pul: so\'m va dollar alohida';
      drawFirms(); renderDealers(); return;
    }
    if (rp) {
      document.querySelectorAll('[data-pane]').forEach((p) => { p.hidden = true; });
      document.title = 'Jami to\'lovlar'; $('title').textContent = 'Jami to\'lovlar';
      document.querySelector('header .sub').textContent = 'Naqd va perechisleniya, hamma firma bo\'yicha, dollarda ($)';
      drawFirms(); renderPayReport(); return;
    }
    if (sk) {
      document.querySelectorAll('[data-pane]').forEach((p) => { p.hidden = true; });
      document.title = sk.name + ' ombori'; $('title').textContent = sk.name + ' ombori';
      document.querySelector('header .sub').textContent = 'Ombordagi tovar, korobkada';
      drawFirms(); renderSklad(); return;
    }
    document.querySelector('header .sub').textContent = 'Chiqarilgan yuklar va bizning to\'lovlar, dollarda ($)';
    const curTab = document.querySelector('.tabs button[aria-selected="true"]');
    document.querySelectorAll('[data-pane]').forEach((p) => { p.hidden = p.dataset.pane !== (curTab ? curTab.dataset.tab : 'ledger'); });
    const f = firms.find((x) => x.id === id) || { name: 'Air', prices: {} };
    entries = allEntries.filter((e) => (e.firm || 'air') === id);
    priceList = f.prices || {};
    document.title = f.name + ' hisob-kitobi';
    $('title').textContent = f.name + ' hisob-kitobi';
    $('payTitle').textContent = f.name + '\'ga to\'lov';
    drawFirms();
    if (changed && !keepForms) { resetShip(); resetPay(); drawPrices(); }
    render();
  }
  function firmName() { return (firms.find((x) => x.id === firm) || { name: 'Air' }).name; }
  // Boxes («k») by default; brands counted in pieces show «ta».
  function unitLabel() { return (firms.find((x) => x.id === firm) || {}).unit === 'dona' ? ' ta' : ' k'; }
  function drawFirms() {
    const box = $('firmTabs');
    box.hidden = firms.length + sklad.length < 2;
    box.innerHTML = firms.map((f) => {
      let bal = 0; allEntries.forEach((e) => { if ((e.firm || 'air') === f.id) bal += e.kind === 'shipment' ? (e.total || 0) : -(e.amount || 0); });
      return `<button type="button" data-firm="${esc(f.id)}" aria-pressed="${f.id === firm}">${esc(f.name)}<small class="num">${fmt(bal)} $</small></button>`;
    }).join('') + sklad.map((sk) => {
      const t = Object.values(stockOf(sk)).reduce((a, r) => a + qLeft(r), 0);
      return `<button type="button" data-firm="${esc(sk.id)}" aria-pressed="${sk.id === firm}">${esc(sk.name)} ombori<small class="num">${fmt(t)} k</small></button>`;
    }).join('') + (dealers ? (() => {
      const t = dealerTotals();
      return `<button type="button" data-firm="${DEALERS}" aria-pressed="${firm === DEALERS}">Dillerlar<small class="num">${fmt(t.usd)} $ · T ${fmt(t.tim)} $ · ${fmtMln(t.uzs)}</small></button>`;
    })() : '') + (firms.length > 1 ? `<button type="button" data-firm="${PAY_REPORT}" aria-pressed="${firm === PAY_REPORT}">Jami to'lovlar<small>hamma firma</small></button>` : '');
  }
  $('firmTabs').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) selectFirm(b.dataset.firm); });
  async function removeEntry(id) { await api('delete', { id }); await load(true); }

  // ---------- tabs ----------
  function showTab(name) {
    document.querySelectorAll('.tabs button').forEach((b) => b.setAttribute('aria-selected', b.dataset.tab === name));
    document.querySelectorAll('[data-pane]').forEach((p) => { p.hidden = p.dataset.pane !== name; });
    if (name === 'ship') drawPicker();
    window.scrollTo({ top: 0 });
  }
  document.querySelector('.tabs').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) showTab(b.dataset.tab); });

  // ---------- prices ----------
  function lastPrices() {
    const map = {};
    [...entries].filter((e) => e.kind === 'shipment').sort(byDate).forEach((e) => (e.items || []).forEach((it) => { if (it.price > 0) map[norm(it.name)] = it.price; }));
    Object.keys(priceList).forEach((k) => { if (priceList[k] > 0) map[norm(k)] = priceList[k]; });
    return map;
  }
  // Price list: firms.prices holds the firm's own unit (box, or piece for «dona» firms);
  // with pieces per box known, the other price is worked out and either one can be typed.
  let priceDraft = [];
  const isDona = () => (firms.find((x) => x.id === firm) || {}).unit === 'dona';
  const r4 = (v) => (v > 0 ? +v.toFixed(4) : 0);
  function packOf(name) {
    const packs = (firms.find((x) => x.id === firm) || {}).packs || {};
    const k = Object.keys(packs).find((x) => norm(x) === norm(name));
    return k ? packs[k] : 0;
  }
  function drawPrices() {
    $('discInput').value = firmDiscount() || '';
    priceDraft = Object.keys(priceList).sort().map((k) => ({ name: k, price: priceList[k], pack: packOf(k), orig: k }));
    paintPrices();
  }
  // Piece and box price of a draft row (0 = not known).
  function bothPrices(p) {
    const d = isDona();
    const dona = d ? p.price : (p.pack ? p.price / p.pack : 0);
    const box = d ? (p.pack ? p.price * p.pack : 0) : p.price;
    return { dona: r4(dona), box: r4(box) };
  }
  function paintPrices() {
    $('priceHint').textContent = isDona()
      ? 'Soni yozilgan bo\'lsa, dona narxidan korobka narxi o\'zi chiqadi (yoki aksincha). Bot yangi yukka 1 dona narxini qo\'yadi.'
      : 'Soni yozilgan bo\'lsa, korobka narxidan dona narxi o\'zi chiqadi (yoki aksincha). Bot yangi yukka 1 korobka narxini qo\'yadi.';
    $('priceRows').innerHTML = priceDraft.length ? priceDraft.map((p, i) => {
      const b = bothPrices(p);
      return `<tr class="pname"><td colspan="3"><input data-pi="${i}" data-f="name" value="${esc(p.name)}" aria-label="Tovar nomi" placeholder="Tovar nomi"></td>
      <td><button type="button" class="ghost danger" data-pdel="${i}" aria-label="O'chirish">×</button></td></tr>
      <tr class="pnums"><td><label>1 korobkada, dona<input class="n num" data-pi="${i}" data-f="pack" inputmode="numeric" value="${p.pack || ''}"></label></td>
      <td><label>1 dona narxi, $<input class="n num" data-pi="${i}" data-f="dona" inputmode="decimal" value="${b.dona || ''}"></label></td>
      <td><label>1 korobka narxi, $<input class="n num" data-pi="${i}" data-f="box" inputmode="decimal" value="${b.box || ''}"></label></td><td></td></tr>`;
    }).join('')
      : '<tr><td colspan="4" class="empty">Tovar kiritilmagan</td></tr>';
  }
  // Updates the computed cells of one row without redrawing, so the field being typed in keeps focus.
  function syncRow(i, typed) {
    const p = priceDraft[i], b = bothPrices(p);
    document.querySelectorAll(`#priceRows input[data-pi="${i}"]`).forEach((el) => {
      const f = el.dataset.f;
      if ((f === 'dona' || f === 'box') && f !== typed) el.value = b[f] || '';
    });
  }
  $('priceRows').addEventListener('input', (e) => {
    const i = e.target.dataset.pi, f = e.target.dataset.f; if (i == null) return;
    const p = priceDraft[i], v = parseNum(e.target.value);
    if (f === 'name') { p.name = e.target.value; return; }
    if (f === 'pack') p.pack = Math.max(0, Math.round(v));
    else if (f === (isDona() ? 'dona' : 'box')) p.price = v;
    else if (p.pack) p.price = isDona() ? v / p.pack : v * p.pack;
    else { msg('priceMsg', 'Avval korobkadagi sonini yozing', true); return; }
    msg('priceMsg', '');
    syncRow(i, f);
  });
  $('priceRows').addEventListener('click', (e) => { const d = e.target.dataset.pdel; if (d != null) { priceDraft.splice(+d, 1); paintPrices(); } });
  $('addPrice').onclick = () => { priceDraft.push({ name: '', price: 0, pack: 0 }); paintPrices(); };
  // Products that came in shipments but are not in the list yet, with their latest price.
  $('pricesFromShip').onclick = () => {
    const have = new Set(priceDraft.map((p) => norm(p.name)));
    const last = {};
    [...entries].filter((e) => e.kind === 'shipment').sort(byDate).forEach((e) => (e.items || []).forEach((it) => {
      const k = norm(it.name); if (!k || have.has(k)) return;
      last[k] = { name: String(it.name).replace(/\s+/g, ' ').trim(), price: it.price > 0 ? it.price : (last[k] ? last[k].price : 0) };
    }));
    const add = Object.values(last).sort((a, b) => a.name.localeCompare(b.name));
    add.forEach((a) => priceDraft.push({ name: a.name, price: a.price, pack: 0 }));
    paintPrices();
    msg('priceMsg', add.length ? add.length + ' ta tovar qo\'shildi, tekshirib saqlang' : 'Yuklarda yangi tovar yo\'q');
  };
  $('savePrices').onclick = async () => {
    // A product may be saved without a price yet; a renamed one is renamed in the old shipments too.
    const out = {}, packs = {}, renames = {};
    priceDraft.forEach((p) => {
      const k = norm(p.name); if (!k) return;
      out[k] = p.price > 0 ? r4(p.price) : 0;
      if (p.pack > 0) packs[k] = p.pack;
      if (p.orig && norm(p.orig) !== k) renames[p.orig] = p.name.trim();
    });
    try { const r = await api('prices', { firm, items: out, packs, renames }); priceList = r.items; const f = firms.find((x) => x.id === firm); if (f) { f.prices = r.items; f.packs = r.packs || {}; } drawPrices(); msg('priceMsg', 'Saqlandi' + (r.filled ? ', ' + r.filled + ' ta eski yukka narx qo\'yildi' : '')); haptic('success'); if (r.filled) load(true); }
    catch (err) { msg('priceMsg', err.message, true); haptic('error'); }
  };

  // ---------- discount ----------
  $('saveDisc').onclick = async () => {
    const pct = parseNum($('discInput').value);
    try {
      const r = await api('firm', { firm, discountPct: pct });
      const f = firms.find((x) => x.id === firm); if (f) f.discountPct = r.discountPct;
      if (!shipEditId) { shipDiscount = r.discountPct; updShipTotal(); }
      msg('discMsg', 'Saqlandi: ' + fmt(r.discountPct) + '%'); haptic('success');
    } catch (err) { msg('discMsg', err.message, true); haptic('error'); }
  };

  // ---------- photo of a handwritten list ----------
  let photoQueue = [];
  function loadPhotoList(l) {
    const prices = lastPrices();
    resetShip();
    items = l.items.map((i) => ({ name: i.name, qty: i.qty, price: prices[norm(i.name)] || 0 }));
    if (l.date) $('shipDate').value = l.date;
    $('shipNote').value = l.counterparty || '';
    drawItems();
  }
  function shrink(file) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        const k = Math.min(1, 2000 / Math.max(img.width, img.height));
        const c = document.createElement('canvas'); c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
        resolve(c.toDataURL('image/jpeg', 0.85).split(',')[1]);
      };
      img.onerror = reject;
      img.src = URL.createObjectURL(file);
    });
  }
  $('photoInput').addEventListener('change', async (e) => {
    const file = e.target.files[0]; e.target.value = '';
    if (!file) return;
    msg('shipMsg', 'Rasm o\'qilyapti, biroz kuting…');
    try {
      const r = await api('ocr', { firm, image: await shrink(file), mediaType: 'image/jpeg' });
      if (!r.lists.length) { msg('shipMsg', 'Rasmda ro\'yxat topilmadi.', true); return; }
      photoQueue = r.lists.slice(1);
      loadPhotoList(r.lists[0]);
      msg('shipMsg', r.lists.length + ' ta ro\'yxat topildi. Tekshirib «Yukni saqlash»ni bosing' + (photoQueue.length ? ', keyingisi o\'zi ochiladi.' : '.'));
    } catch (err) { msg('shipMsg', err.message, true); haptic('error'); }
  });

  // ---------- parsing Бобур's list ----------
  const UNIT = '(?:ta|dona|шт\\.?|штук[аи]?|та|дона|кор\\.?|коробка|karobka|blok|блок|pcs|k|к|x?)';
  function parseList(text) {
    const prices = lastPrices();
    const out = [], dest = [];
    text.split(/\r?\n/).forEach((raw) => {
      const line = raw.replace(/^[\s\-–—•*·▪️✅➖🔹🔸]+/u, '').replace(/^\d{1,3}[.)]\s+/, '').trim();
      if (!line) return;
      const d = line.match(/(\d{1,2})[./](\d{1,2})[./](\d{2,4})/);
      if (d) { // "Мухиддин 3.10.26": counterparty and date header
        let y = +d[3]; if (y < 100) y += 2000;
        out.date = y + '-' + d[2].padStart(2, '0') + '-' + d[1].padStart(2, '0');
        const n = line.replace(d[0], ' ').replace(/\s+/g, ' ').trim(); if (n) dest.push(n);
        return;
      }
      let name = line, qty = 0, price = 0, m;
      m = line.match(new RegExp('^(.*?)[\\s:=\\-–—]+(\\d[\\d\\s.,]*)\\s*' + UNIT + '\\s*[x×*хХ]\\s*(\\d[\\d\\s.,]*)\\s*\\$?\\.?\\s*$', 'iu'));
      if (m) { name = m[1]; qty = parseNum(m[2]); price = parseNum(m[3]); }
      else {
        m = line.match(new RegExp('^(.*?)[\\s:=\\-–—]+(\\d[\\d\\s.,]*)\\s*' + UNIT + '\\.?\\s*$', 'iu'));
        if (m && m[1].trim()) { name = m[1]; qty = parseNum(m[2]); }
        else { m = line.match(new RegExp('^(\\d[\\d.,]*)\\s*' + UNIT + '\\s+(.+)$', 'iu')); if (m) { qty = parseNum(m[1]); name = m[2]; } }
      }
      name = name.replace(/[\s:=\-–—]+$/, '').trim();
      if (!name) return;
      if (!qty) { dest.push(name); return; }
      if (!price) price = prices[norm(name)] || 0;
      out.push({ name, qty, price });
    });
    out.dest = dest.join(', ');
    return out;
  }

  // ---------- shipment form ----------
  function drawItems() {
    const tb = $('itemRows');
    if (!items.length) tb.innerHTML = '<tr><td colspan="5" class="empty">Ro\'yxatni joylab «Ro\'yxatni ajratish»ni bosing yoki qatorni qo\'lda qo\'shing.</td></tr>';
    else tb.innerHTML = items.map((it, i) => `<tr>
      <td><input id="in${i}" data-i="${i}" data-f="name" list="prodList" value="${esc(it.name)}" aria-label="Tovar nomi"></td>
      <td class="r"><input class="n num" data-i="${i}" data-f="qty" inputmode="decimal" value="${it.qty || ''}" aria-label="Karobka soni"></td>
      <td class="r"><input class="n num" data-i="${i}" data-f="price" inputmode="decimal" value="${it.price || ''}" placeholder="narx" aria-label="Narxi"></td>
      <td class="r num" id="is${i}">${fmt(it.qty * it.price)}</td>
      <td><button type="button" class="ghost danger" data-del="${i}" aria-label="Qatorni o'chirish">×</button></td></tr>`).join('');
    updShipTotal(); drawPicker();
  }
  // The firm's products (its price list, or names seen in its shipments when it has none), each with its latest price,
  // so a load typed by hand is picked from the list instead of typed (owner, 28.12).
  function productList() {
    const prices = lastPrices(), seen = new Map();
    Object.keys(priceList).forEach((k) => { if (!seen.has(norm(k))) seen.set(norm(k), k); });
    // A firm with a price list shows only that list (shipments hold typos such as «900polo»).
    if (!seen.size) entries.filter((e) => e.kind === 'shipment').forEach((e) => (e.items || []).forEach((it) => { const n = (it.name || '').trim(); if (n && !seen.has(norm(n))) seen.set(norm(n), n); }));
    return [...seen.entries()].map(([k, name]) => ({ name, price: prices[k] || 0 }))
      .sort((a, b) => a.name.localeCompare(b.name, 'ru', { numeric: true, sensitivity: 'base' }));
  }
  function drawPicker() {
    const list = productList(), q = norm($('pickSearch').value || '');
    const inShip = new Map(); items.forEach((it) => { if (it.name.trim()) inShip.set(norm(it.name), (inShip.get(norm(it.name)) || 0) + (it.qty || 0)); });
    const shown = q ? list.filter((p) => norm(p.name).includes(q)) : list;
    $('prodList').innerHTML = list.map((p) => `<option value="${esc(p.name)}"></option>`).join('');
    $('pickList').innerHTML = shown.length ? shown.map((p) => {
      const on = inShip.has(norm(p.name)), q2 = inShip.get(norm(p.name));
      return `<button type="button" role="listitem" class="${on ? 'on' : ''}" data-pick="${esc(p.name)}">${esc(p.name)}<small class="num">${p.price ? fmt(p.price) + ' $' : 'narxsiz'}${on ? ' · ' + (q2 ? fmt(q2) : '✓') : ''}</small></button>`;
    }).join('') : `<span class="empty">${list.length ? 'Topilmadi. «+ Qator qo\'shish» bilan yangi tovar yozing.' : 'Bu firmada hali tovar yo\'q. «Tovarlar» bo\'limida qo\'shing yoki qatorni qo\'lda yozing.'}</span>`;
  }
  $('pickSearch').addEventListener('input', drawPicker);
  $('pickList').addEventListener('click', (e) => {
    const b = e.target.closest('[data-pick]'); if (!b) return;
    const name = b.dataset.pick;
    let i = items.findIndex((it) => norm(it.name) === norm(name));
    if (i < 0) {
      const empty = items.findIndex((it) => !it.name.trim());
      const row = { name, qty: 0, price: lastPrices()[norm(name)] || 0 };
      if (empty >= 0) items[empty] = row; else items.push(row);
      i = empty >= 0 ? empty : items.length - 1;
      drawItems();
    }
    const qty = document.querySelector(`#itemRows input[data-i="${i}"][data-f="qty"]`);
    if (qty) { qty.focus(); qty.select(); }
  });
  // Discount for the shipment being edited: its own when editing, else the firm's current one.
  let shipDiscount = 0;
  function firmDiscount() { return (firms.find((x) => x.id === firm) || {}).discountPct || 0; }
  function updShipTotal() {
    let t = 0; items.forEach((it, i) => { const s = it.qty * it.price; t += s; const c = $('is' + i); if (c) c.textContent = fmt(s); });
    const net = Math.round(t * (1 - shipDiscount / 100) * 100) / 100;
    $('shipTotal').textContent = fmt(shipDiscount ? net : t);
    $('shipDisc').textContent = shipDiscount ? fmt(t) + ' $ − ' + fmt(shipDiscount) + '% chegirma' : '';
  }
  $('itemRows').addEventListener('input', (e) => { const i = e.target.dataset.i, f = e.target.dataset.f; if (i == null) return; items[i][f] = f === 'name' ? e.target.value : parseNum(e.target.value); updShipTotal(); if (f === 'qty') drawPicker(); });
  $('itemRows').addEventListener('change', (e) => {
    const i = e.target.dataset.i; if (i == null || e.target.dataset.f !== 'name') return;
    const p = lastPrices()[norm(items[i].name)];
    if (p && !items[i].price) { items[i].price = p; const el = document.querySelector(`#itemRows input[data-i="${i}"][data-f="price"]`); if (el) el.value = p; updShipTotal(); }
    drawPicker();
  });
  $('itemRows').addEventListener('click', (e) => { const d = e.target.dataset.del; if (d != null) { items.splice(+d, 1); drawItems(); } });
  $('addRow').onclick = () => { items.push({ name: '', qty: 0, price: 0 }); drawItems(); const el = $('in' + (items.length - 1)); el && el.focus(); };
  $('parseBtn').onclick = () => {
    const parsed = parseList($('shipPaste').value);
    if (!parsed.length) { msg('shipMsg', 'Ro\'yxatdan tovar topilmadi. Qatorlarni «nomi – soni» ko\'rinishida yozing.', true); return; }
    items = items.filter((it) => it.name.trim()).concat(parsed);
    if (parsed.dest && !$('shipNote').value.trim()) $('shipNote').value = parsed.dest;
    if (parsed.date) $('shipDate').value = parsed.date;
    const noPrice = parsed.filter((p) => !p.price).length;
    drawItems();
    msg('shipMsg', parsed.length + ' ta tovar ajratildi' + (noPrice ? ', ' + noPrice + ' tasiga narx yozing' : ''));
  };
  function resetShip() { shipDiscount = firmDiscount(); items = []; shipEditId = null; $('shipDate').value = today(); $('shipNote').value = ''; $('shipPaste').value = ''; $('pickSearch').value = ''; $('shipEditing').hidden = true; drawItems(); }
  $('shipCancel').onclick = () => { resetShip(); msg('shipMsg', ''); showTab('ledger'); };
  $('shipForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const clean = items.filter((it) => it.name.trim() && it.qty > 0).map((it) => ({ name: it.name.trim(), qty: it.qty, price: it.price || 0 }));
    if (!clean.length) { msg('shipMsg', 'Kamida bitta tovar va uning sonini kiriting.', true); return; }
    const total = clean.reduce((s, it) => s + it.qty * it.price, 0) * (1 - shipDiscount / 100);
    const prev = shipEditId && entries.find((x) => x.id === shipEditId);
    const data = { kind: 'shipment', date: $('shipDate').value || today(), note: $('shipNote').value.trim(), items: clean, discountPct: shipDiscount, createdAt: prev ? prev.createdAt : Date.now(), source: prev ? prev.source : 'app', sender: prev ? prev.sender : null };
    const btn = e.submitter; if (btn) btn.disabled = true;
    try {
      await saveEntry(shipEditId, data); resetShip(); haptic('success');
      if (photoQueue.length) { loadPhotoList(photoQueue.shift()); msg('shipMsg', 'Saqlandi: ' + fmt(total) + ' $. Keyingi ro\'yxat ochildi (' + (photoQueue.length + 1) + ' ta qoldi).'); }
      else { msg('shipMsg', 'Saqlandi: ' + fmt(total) + ' $'); showTab('ledger'); }
    }
    catch (err) { msg('shipMsg', err.message, true); haptic('error'); }
    finally { if (btn) btn.disabled = false; }
  });

  // ---------- payment form ----------
  function setMethod(m) { method = m; $('mCash').setAttribute('aria-pressed', m === 'naqd'); $('mBank').setAttribute('aria-pressed', m === 'perechisleniya'); }
  function setCur(c) { cur = c; $('cUsd').setAttribute('aria-pressed', c === 'USD'); $('cUzs').setAttribute('aria-pressed', c === 'UZS'); $('rateWrap').hidden = c !== 'UZS'; $('payAmount').placeholder = c === 'UZS' ? '5 000 000' : '1 000'; updConv(); }
  function updConv() { const a = parseNum($('payAmount').value), r = parseNum($('payRate').value); $('payConv').textContent = cur === 'UZS' && a && r ? '= ' + fmt(a / r) + ' $' : ''; }
  $('cUsd').onclick = () => setCur('USD');
  $('cUzs').onclick = () => setCur('UZS');
  $('payAmount').addEventListener('input', updConv); $('payRate').addEventListener('input', updConv);
  $('mCash').onclick = () => setMethod('naqd');
  // iPhone's number pad has no minus key, so the ± button flips the sign of the sum.
  $('paySign').onclick = () => { const el = $('payAmount'), v = el.value.trim(); el.value = /^[-−–]/.test(v) ? v.replace(/^[-−–]\s*/, '') : '-' + v; updConv(); el.focus(); };
  $('mBank').onclick = () => setMethod('perechisleniya');
  function resetPay() { payEditId = null; $('payDate').value = today(); $('payAmount').value = ''; $('payRate').value = ''; $('payNote').value = ''; $('payEditing').hidden = true; setMethod('naqd'); setCur('USD'); }
  $('payCancel').onclick = () => { resetPay(); msg('payMsg', ''); showTab('ledger'); };
  $('payForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const raw = parseNum($('payAmount').value), rate = parseNum($('payRate').value);
    // A minus sum is money back to us: it adds to the balance (owner, 03.12).
    if (!raw) { msg('payMsg', 'Summani kiriting.', true); return; }
    if (cur === 'UZS' && !(rate > 0)) { msg('payMsg', 'So\'mdagi to\'lov uchun kursni kiriting.', true); return; }
    const amount = cur === 'UZS' ? Math.round(raw / rate * 100) / 100 : raw;
    const prev = payEditId && entries.find((x) => x.id === payEditId);
    const data = { kind: 'payment', method, date: $('payDate').value || today(), amount, note: $('payNote').value.trim(), createdAt: prev ? prev.createdAt : Date.now(), source: prev ? prev.source : 'app', sender: prev ? prev.sender : null };
    if (cur === 'UZS') { data.sumUzs = raw; data.rate = rate; }
    const btn = e.submitter; if (btn) btn.disabled = true;
    try { await saveEntry(payEditId, data); resetPay(); msg('payMsg', 'Saqlandi: ' + fmt(amount) + ' $' + (amount < 0 ? ' (qoldiqqa qo\'shildi)' : '')); haptic('success'); showTab('ledger'); }
    catch (err) { msg('payMsg', err.message, true); haptic('error'); }
    finally { if (btn) btn.disabled = false; }
  });

  const timers = {};
  function msg(id, t, isErr) { const el = $(id); el.textContent = t; el.className = 'msg' + (isErr ? ' err' : ''); clearTimeout(timers[id]); if (t && !isErr) timers[id] = setTimeout(() => { el.textContent = ''; }, 6000); }

  // ---------- ledger ----------
  const byDate = (a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : (a.createdAt || 0) - (b.createdAt || 0));
  const amountOf = (e) => (e.kind === 'shipment' ? (e.total || 0) : (e.amount || 0));
  const payTag = (e) => (e.method === 'perechisleniya' ? '<span class="tag bank">PERECH.</span>' : '<span class="tag cash">NAQD</span>') + (e.amount < 0 ? '<span class="tag back">+ QO\'SHISH</span>' : '');

  // Period for the Yuk / Naqd / Perechisleniya cards and the list below them. Opens on the current
  // month every time, so a new month starts from zero; the debt figure is always the full balance.
  const iso = (d) => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  const daysAgo = (n) => { const d = new Date(); d.setDate(d.getDate() - n); return iso(d); };
  function periodRange(p, fromId = 'pFrom', toId = 'pTo') {
    const now = new Date(), t = today();
    if (p === 'month') return [t.slice(0, 8) + '01', t];
    if (p === 'week') { const back = (now.getDay() + 6) % 7; return [daysAgo(back), t]; }
    if (p === 'd3') return [daysAgo(2), t];
    if (p === 'd7') return [daysAgo(6), t];
    if (p === 'd30') return [daysAgo(29), t];
    if (p === 'prev') { const a = new Date(now.getFullYear(), now.getMonth() - 1, 1), b = new Date(now.getFullYear(), now.getMonth(), 0); return [iso(a), iso(b)]; }
    if (p.startsWith('m:')) { const [y, m] = p.slice(2).split('-').map(Number); return [iso(new Date(y, m - 1, 1)), iso(new Date(y, m, 0))]; }
    if (p === 'custom') { const a = $(fromId).value || '0000-01-01', b = $(toId).value || '9999-12-31'; return a <= b ? [a, b] : [b, a]; }
    return ['0000-01-01', '9999-12-31'];
  }
  function fillPeriods(sorted, selId = 'periodSel', customId = 'periodCustom') {
    const sel = $(selId), was = sel.value || 'month';
    const cur = today().slice(0, 7);
    const months = [...new Set(sorted.map((e) => e.date.slice(0, 7)))].filter((m) => m < cur).sort().reverse();
    const base = [['month', 'Shu oy'], ['week', 'Shu hafta'], ['d3', 'Oxirgi 3 kun'], ['d7', 'Oxirgi 7 kun'], ['d30', 'Oxirgi 30 kun'], ['prev', 'O\'tgan oy']];
    const opts = [...base, ...months.map((m) => ['m:' + m, MONTHS[+m.slice(5) - 1] + ' ' + m.slice(0, 4)]), ['all', 'Hammasi'], ['custom', 'Boshqa davr…']];
    sel.innerHTML = opts.map(([v, l]) => `<option value="${v}">${l}</option>`).join('');
    sel.value = opts.some(([v]) => v === was) ? was : 'month';
    $(customId).hidden = sel.value !== 'custom';
  }

  function render() {
    const sorted = [...entries].sort(byDate);
    let bal = 0, ship = 0, paid = 0;
    const balAfter = {};
    sorted.forEach((e) => {
      if (e.kind === 'shipment') { bal += e.total || 0; ship += e.total || 0; }
      else { bal -= e.amount || 0; paid += e.amount || 0; }
      balAfter[e.id] = bal;
    });
    fillPeriods(sorted);
    const p = $('periodSel').value, [from, to] = periodRange(p);
    const inPeriod = sorted.filter((e) => e.date >= from && e.date <= to);
    let pShip = 0, cash = 0, bank = 0, nS = 0, nC = 0, nB = 0, hasOpening = false, back = 0, nBack = 0;
    // The opening balance is a starting debt, not goods shipped in the period.
    const isOpening = (e) => e.id.startsWith('opening-');
    inPeriod.forEach((e) => {
      if (e.kind === 'shipment') { if (isOpening(e)) hasOpening = true; else { pShip += e.total || 0; nS++; } }
      else if (e.method === 'perechisleniya') { bank += e.amount || 0; nB++; } else { cash += e.amount || 0; nC++; }
      if (e.kind !== 'shipment' && e.amount < 0) { back += -e.amount; nBack++; }
    });
    $('periodRange').textContent = p === 'all' ? '' : fmtDate(from) + ' – ' + fmtDate(to);
    $('totShip').textContent = fmt(pShip); $('totCash').textContent = fmt(cash); $('totBank').textContent = fmt(bank);
    $('cntShip').textContent = nS + ' ta ro\'yxat' + (hasOpening ? ', ostatkasiz' : ''); $('cntCash').textContent = nC + ' marta' + (nBack ? ', shundan +' + fmt(back) + ' qo\'shilgan' : ''); $('cntBank').textContent = nB + ' marta';
    const v = $('balVal');
    if (bal > 0.004) { $('balLabel').textContent = firmName() + '\'ga qarzimiz'; v.className = 'v num debt'; v.textContent = fmt(bal) + ' $'; $('balHint').textContent = 'Jami: yuklar ' + fmt(ship) + ' − to\'lovlar ' + fmt(paid); }
    else if (bal < -0.004) { $('balLabel').textContent = 'Ortiqcha to\'langan'; v.className = 'v num over'; v.textContent = fmt(-bal) + ' $'; $('balHint').textContent = firmName() + ' keyingi yuklarda hisobga oladi'; }
    else { $('balLabel').textContent = 'Qarz yo\'q'; v.className = 'v num'; v.textContent = '0 $'; $('balHint').textContent = entries.length ? 'Hisob teng' : 'Birinchi yuk yoki to\'lovni qo\'shing'; }
    const barBase = Math.max(pShip, cash + bank, 1);
    $('barCash').style.width = (Math.max(cash, 0) / barBase * 100) + '%'; $('barBank').style.width = (Math.max(bank, 0) / barBase * 100) + '%';

    const shown = [...inPeriod].reverse();
    $('periodTxt').textContent = 'Yuk ' + fmt(pShip) + ' · to\'lov ' + fmt(cash + bank);

    const box = $('ledgerRows');
    if (!shown.length) {
      box.innerHTML = entries.length ? '<div class="empty"><b>Bu davrda yozuv yo\'q</b>Yuqoridan boshqa davrni tanlang.</div>' : '<div class="empty"><b>Hali yozuv yo\'q</b>Guruhga yuk ro\'yxati tashlansa, bot o\'zi qo\'shadi. To\'lovni botga «naqd 500$» deb yozing yoki «+ To\'lov»dan kiriting.</div>';
    } else {
      const card = (e) => {
        const isS = e.kind === 'shipment';
        const isBack = !isS && e.amount < 0; // minus payment: adds to the balance
        const tag = isS ? '<span class="tag ship">YUK</span>' : payTag(e);
        const its = e.items || [];
        const noPrice = its.filter((i) => !i.price).length;
        const src = e.source === 'telegram' ? ' · Telegram' : '';
        const desc = isS
          ? esc(its.slice(0, 2).map((i) => i.name + ' ' + fmt(i.qty) + unitLabel()).join(', ')) + (its.length > 2 ? ' va yana ' + (its.length - 2) + ' ta' : '') + `<small>${e.note ? esc(e.note) : 'manzil yo\'q'}${e.discountPct ? ' · −' + fmt(e.discountPct) + '% (' + fmt(e.gross) + ' $ dan)' : ''}${src}${noPrice ? ' · <span style="color:var(--debt)">' + noPrice + ' tasi narxsiz</span>' : ''}</small>`
          : esc(e.note || (isBack ? 'Qo\'shilgan summa' : 'To\'lov')) + '<small>' + [isBack ? 'qoldiqqa qo\'shildi' : '', e.sumUzs ? fmt(e.sumUzs) + ' so\'m, kurs ' + fmt(e.rate) : '', e.source === 'telegram' ? 'Telegram' : ''].filter(Boolean).join(' · ') + '</small>';
        const open = !openDetail.has(e.id);
        return `<div class="card">
          <div class="top"><span class="when num">${tag}${fmtDate(e.date)}</span><span class="amt num ${isS ? 'plus' : isBack ? 'back' : 'minus'}">${isS || isBack ? '+' : '−'}${fmt(Math.abs(amountOf(e)))} $</span></div>
          <div class="desc">${desc}</div>
          ${origShown.has(e.id) ? origHtml(e.id) : ''}
          ${isS && open ? `<ul>${its.map((i) => `<li>${esc(i.name)} — <span class="num">${fmt(i.qty)} × ${i.price ? fmt(i.price) : '?'} = ${fmt(i.qty * i.price)} $</span></li>`).join('')}</ul>` : ''}
          <div class="top"><span class="bal num">Qoldiq: ${fmt(balAfter[e.id])} $</span><span class="acts">${e.original ? `<button class="ghost" data-act="orig" data-id="${esc(e.id)}" aria-expanded="${origShown.has(e.id)}">${origShown.has(e.id) ? 'Aslini yopish' : (e.original.photo ? '📷 Asli' : '💬 Asli') + (e.original.editedAt ? ' ✏️' : '') + (e.original.deletedAt ? ' 🗑' : '')}</button>` : ''}${isS ? `<button class="ghost" data-act="open" data-id="${esc(e.id)}" aria-expanded="${open}">${open ? 'Yopish' : 'Ro\'yxat'}</button>` : ''}<button class="ghost" data-act="edit" data-id="${esc(e.id)}">Tahrirlash</button><button class="ghost danger" data-act="del" data-id="${esc(e.id)}">O'chirish</button></span></div>
        </div>`;
      };
      // One summary row per day; tapping it shows that day's shipments (clients, items, photos) and payments.
      const days = [];
      shown.forEach((e) => { const d = days[days.length - 1]; if (d && d.date === e.date) d.list.push(e); else days.push({ date: e.date, list: [e] }); });
      box.innerHTML = days.map((d) => {
        const ships = d.list.filter((e) => e.kind === 'shipment'), pays = d.list.filter((e) => e.kind !== 'shipment');
        const sS = ships.reduce((t, e) => t + (e.total || 0), 0), sP = pays.reduce((t, e) => t + Math.max(e.amount || 0, 0), 0), sB = pays.reduce((t, e) => t + Math.max(-(e.amount || 0), 0), 0);
        const boxes = ships.reduce((t, e) => t + (e.items || []).reduce((u, i) => u + (i.qty || 0), 0), 0);
        const isOpen = openDays.has(d.date);
        const who = [...new Set(ships.map((e) => e.note).filter(Boolean))];
        const parts = [ships.length ? ships.length + ' ta yuk' + (boxes ? ', ' + fmt(boxes) + unitLabel() : '') : '', pays.length ? pays.length + ' ta to\'lov' : ''].filter(Boolean).join(' · ');
        // Each photo once, at the top of the day (several clients often share one photo).
        const seen = new Set(), photos = isOpen ? ships.filter((e) => e.original && e.original.photo && !seen.has(e.original.photo) && seen.add(e.original.photo)) : [];
        const strip = photos.length ? `<div class="dayphotos">${photos.map((e) => { const o = origData[e.id]; return o && o.photo ? `<a href="${esc(o.photo)}" target="_blank" rel="noopener"><img src="${esc(o.photo)}" alt="Rasm"></a>` : '<span class="ph">📷</span>'; }).join('')}</div>` : '';
        return `<div class="day${isOpen ? ' open' : ''}">
          <button class="dayhead" data-act="day" data-day="${d.date}" aria-expanded="${isOpen}">
            <span class="dl"><b>${fmtDate(d.date)}</b><small>${parts}${who.length ? ' — ' + esc(who.slice(0, 4).join(', ')) + (who.length > 4 ? '…' : '') : ''}</small></span>
            <span class="dr num">${sS ? '<span class="plus">+' + fmt(sS) + ' $</span>' : ''}${sP ? '<span class="minus">−' + fmt(sP) + ' $</span>' : ''}${sB ? '<span class="back">+' + fmt(sB) + ' $</span>' : ''}<small>Qoldiq: ${fmt(balAfter[d.list[0].id])} $</small></span>
            <span class="chev">${isOpen ? '▴' : '▾'}</span>
          </button>
          ${isOpen ? `<div class="daybody">${strip}${d.list.map(card).join('')}</div>` : ''}
        </div>`;
      }).join('');
      // Load the photos of an opened day once.
      days.filter((d) => openDays.has(d.date)).forEach((d) => {
        const seen = new Set();
        d.list.filter((e) => e.original && e.original.photo && !seen.has(e.original.photo) && seen.add(e.original.photo)).forEach(async (e) => {
          if (origData[e.id] && !origData[e.id].error) return;
          origData[e.id] = { loading: true };
          try { origData[e.id] = await api('original', { id: e.id }); } catch (err) { origData[e.id] = { error: err.message || 'Yuklanmadi' }; }
          render();
        });
      });
    }

    const prod = {};
    inPeriod.filter((e) => e.kind === 'shipment').forEach((e) => (e.items || []).forEach((i) => {
      const k = norm(i.name); const p = prod[k] || (prod[k] = { name: i.name, qty: 0, sum: 0, price: 0 });
      p.qty += i.qty; p.sum += i.qty * i.price; if (i.price) p.price = i.price;
    }));
    const pl = Object.values(prod).sort((a, b) => b.sum - a.sum || b.qty - a.qty);
    $('prodRows').innerHTML = pl.length ? pl.map((p) => `<tr><td>${esc(p.name)}</td><td class="r num">${fmt(p.qty)}</td><td class="r num">${p.price ? fmt(p.price) : '—'}</td><td class="r num">${fmt(p.sum)}</td></tr>`).join('')
      : '<tr><td colspan="4" class="empty">Yuk qo\'shilgach, har bir tovar bo\'yicha jami shu yerda chiqadi.</td></tr>';
  }
  $('periodSel').onchange = () => {
    if ($('periodSel').value === 'custom' && !$('pFrom').value) { $('pFrom').value = today().slice(0, 8) + '01'; $('pTo').value = today(); }
    render();
  };
  $('pFrom').onchange = render; $('pTo').onchange = render;

  const pendingDel = {};
  $('ledgerRows').addEventListener('click', async (ev) => {
    const b = ev.target.closest('button'); if (!b) return;
    if (b.dataset.act === 'day') { const d = b.dataset.day; openDays.has(d) ? openDays.delete(d) : openDays.add(d); render(); return; }
    const id = b.dataset.id, e = entries.find((x) => x.id === id); if (!e) return;
    if (b.dataset.act === 'open') { openDetail.has(id) ? openDetail.delete(id) : openDetail.add(id); render(); }
    else if (b.dataset.act === 'orig') {
      if (origShown.has(id)) { origShown.delete(id); render(); return; }
      origShown.add(id); render();
      if (!origData[id] || origData[id].error) {
        origData[id] = { loading: true }; render();
        try { origData[id] = await api('original', { id }); } catch (err) { origData[id] = { error: err.message || 'Yuklanmadi' }; }
        render();
      }
    }
    else if (b.dataset.act === 'edit') {
      if (e.kind === 'shipment') {
        shipEditId = id; shipDiscount = e.discountPct || 0; items = (e.items || []).map((i) => Object.assign({}, i)); $('shipDate').value = e.date; $('shipNote').value = e.note || ''; $('shipPaste').value = '';
        $('shipEditing').hidden = false; drawItems(); showTab('ship');
      } else {
        payEditId = id; setMethod(e.method === 'perechisleniya' ? 'perechisleniya' : 'naqd'); $('payDate').value = e.date;
        if (e.sumUzs && e.rate) { setCur('UZS'); $('payAmount').value = fmt(e.sumUzs); $('payRate').value = fmt(e.rate); } else { setCur('USD'); $('payAmount').value = fmt(e.amount); }
        updConv(); $('payNote').value = e.note || ''; $('payEditing').hidden = false; showTab('pay');
      }
    } else if (b.dataset.act === 'del') {
      if (!pendingDel[id]) { pendingDel[id] = setTimeout(() => { delete pendingDel[id]; if (b.isConnected) b.textContent = 'O\'chirish'; }, 4000); b.textContent = 'Rostdan o\'chirilsinmi?'; return; }
      clearTimeout(pendingDel[id]); delete pendingDel[id];
      try { b.disabled = true; await removeEntry(id); haptic('success'); } catch (err) { b.disabled = false; b.textContent = 'O\'chmadi'; }
    }
  });

  // ---------- jami to'lovlar: every firm's payments for a period, by type (owner, 25.11) ----------
  let rpMethod = 'all';
  function renderPayReport() {
    const pays = allEntries.filter((e) => e.kind === 'payment').sort(byDate);
    fillPeriods(pays, 'rpSel', 'rpCustom');
    const p = $('rpSel').value, [from, to] = periodRange(p, 'rpFrom', 'rpTo');
    const isBank = (e) => e.method === 'perechisleniya';
    const inP = pays.filter((e) => e.date >= from && e.date <= to);
    const shown = inP.filter((e) => rpMethod === 'all' || (rpMethod === 'perechisleniya') === isBank(e));
    document.querySelectorAll('[data-rpm]').forEach((b) => b.setAttribute('aria-pressed', b.dataset.rpm === rpMethod));
    $('rpRange').textContent = p === 'all' ? 'butun davr' : fmtDate(from) + ' – ' + fmtDate(to);
    const by = {}; let cash = 0, bank = 0, uzs = 0;
    shown.forEach((e) => {
      const r = by[e.firm || 'air'] || (by[e.firm || 'air'] = { cash: 0, bank: 0, n: 0 });
      if (isBank(e)) { r.bank += e.amount || 0; bank += e.amount || 0; } else { r.cash += e.amount || 0; cash += e.amount || 0; }
      r.n++; if (e.sumUzs) uzs += e.sumUzs;
    });
    $('rpLabel').textContent = rpMethod === 'naqd' ? 'Jami naqd' : rpMethod === 'perechisleniya' ? 'Jami perechisleniya' : 'Jami to\'langan';
    $('rpTotal').textContent = fmt(cash + bank) + ' $';
    $('rpCount').textContent = shown.length + ' ta to\'lov' + (uzs ? ' · shundan so\'mda ' + fmt(uzs) + ' so\'m' : '');
    $('rpCash').textContent = fmt(cash); $('rpBank').textContent = fmt(bank);
    const nameOf = (id) => (firms.find((f) => f.id === id) || { name: id }).name;
    const rows = Object.entries(by).sort((a, b) => (b[1].cash + b[1].bank) - (a[1].cash + a[1].bank));
    const d = (v) => (v ? fmt(v) : '—');
    $('rpFirms').innerHTML = rows.length ? rows.map(([id, r]) => `<tr><td>${esc(nameOf(id))}</td><td class="r num">${d(r.cash)}</td><td class="r num">${d(r.bank)}</td><td class="r num">${fmt(r.cash + r.bank)}</td><td class="r num">${r.n}</td></tr>`).join('')
      : '<tr><td colspan="5" class="empty">Bu davrda to\'lov yo\'q</td></tr>';
    $('rpFoot').innerHTML = rows.length > 1 ? `<tr><td>Jami</td><td class="r num">${d(cash)}</td><td class="r num">${d(bank)}</td><td class="r num">${fmt(cash + bank)}</td><td class="r num">${shown.length}</td></tr>` : '';
    $('rpList').innerHTML = [...shown].reverse().map((e) => `<div class="card">
      <div class="top"><span class="when num">${payTag(e)}${fmtDate(e.date)}</span><span class="amt num ${e.amount < 0 ? 'back' : 'minus'}">${e.amount < 0 ? '+' + fmt(-e.amount) : fmt(e.amount)} $</span></div>
      <div class="desc">${esc(nameOf(e.firm || 'air'))}${e.note ? ' — ' + esc(e.note) : ''}${e.sumUzs ? `<small>${fmt(e.sumUzs)} so'm, kurs ${fmt(e.rate)}</small>` : ''}</div>
    </div>`).join('');
  }
  document.querySelectorAll('[data-rpm]').forEach((b) => { b.onclick = () => { rpMethod = b.dataset.rpm; renderPayReport(); }; });
  $('rpSel').onchange = () => {
    if ($('rpSel').value === 'custom' && !$('rpFrom').value) { $('rpFrom').value = today().slice(0, 8) + '01'; $('rpTo').value = today(); }
    renderPayReport();
  };
  $('rpFrom').onchange = renderPayReport; $('rpTo').onchange = renderPayReport;

  // ---------- ombor (SA) ----------
  // Stock per SKU: opening + prixod + vozvrat − chiqim ± tuzatish; moves dated before the opening are already in it.
  // «Tuzatish» (adjust) is a hand correction with signed quantities, kept as its own move (owner, 25.11).
  const KIND = { out: ['out', 'CHIQIM'], in: ['in', 'PRIXOD'], return: ['ret', 'VOZVRAT'], adjust: ['adj', 'TUZATISH'] };
  const COL = { opening: 'open', return: 'ret', adjust: 'adj' };
  const qLeft = (r) => r.open + r.in + r.ret - r.out + r.adj;
  const signed = (v) => (v > 0 ? '+' : '') + fmt(v);
  function stockOf(sk, day) {
    const opening = sk.docs.find((d) => d.kind === 'opening');
    const rows = {};
    sk.docs.forEach((d) => {
      if (d.kind !== 'opening' && opening && d.date < opening.date) return;
      if (day && d.date !== day) return;
      (d.items || []).forEach((i) => {
        const r = rows[i.sku] || (rows[i.sku] = { open: 0, out: 0, in: 0, ret: 0, adj: 0 });
        r[COL[d.kind] || d.kind] += Number(i.qty) || 0;
      });
    });
    return rows;
  }
  const skPhotos = {};
  function renderSklad() {
    const sk = sklad.find((x) => x.id === firm); if (!sk) return;
    const opening = sk.docs.find((d) => d.kind === 'opening');
    const rows = stockOf(sk), td = stockOf(sk, today());
    // Catalogue order by its code (00001 гель 5л first), then anything new.
    const codeOf = (k) => (sk.skus[k] || {}).code || '99999';
    // Products with nothing left are not listed (owner, 24.10).
    const keys = Object.keys(rows).filter((k) => qLeft(rows[k]) !== 0).sort((a, b) => codeOf(a).localeCompare(codeOf(b)) || a.localeCompare(b));
    const sum = (o, f) => Object.values(o).reduce((a, r) => a + f(r), 0);
    $('skTotal').textContent = fmt(sum(rows, qLeft));
    $('skHint').textContent = opening ? 'korobka · ostatka ' + fmtDate(opening.date) + ' dan' : 'ostatka kiritilmagan';
    $('skOut').textContent = fmt(sum(td, (r) => r.out)); $('skIn').textContent = fmt(sum(td, (r) => r.in)); $('skRet').textContent = fmt(sum(td, (r) => r.ret));
    $('skOpenHead').textContent = opening ? 'Ostatka ' + opening.date.slice(8) + '.' + opening.date.slice(5, 7) : 'Ostatka';
    const n = (v) => (v ? fmt(v) : '—');
    $('skRows').innerHTML = keys.length ? keys.map((k) => {
      const r = rows[k], q = qLeft(r), code = (sk.skus[k] || {}).code;
      return `<tr class="${q === 0 ? 'zero' : ''}"><td>${esc(k)}${code ? ` <span class="example">${esc(code)}</span>` : ''}</td><td class="r num q${q < 0 ? ' neg' : ''}">${fmt(q)}<button type="button" class="ghost pm ownonly" data-skadj="${esc(k)}" aria-label="${esc(k)} sonini o'zgartirish">±</button></td><td class="r num">${n(r.open)}</td><td class="r num">${n(r.out)}</td><td class="r num">${n(r.in)}</td><td class="r num">${n(r.ret)}</td><td class="r num">${r.adj ? signed(r.adj) : '—'}</td></tr>`;
    }).join('') : '<tr><td colspan="7" class="empty">Hali hech narsa yo\'q</td></tr>';

    const moves = sk.docs.filter((d) => d.kind !== 'opening').slice().reverse();
    $('skMoves').innerHTML = moves.length ? moves.map((d) => {
      const [cls, label] = KIND[d.kind] || ['out', d.kind];
      const o = d.original || {};
      const t = o.at ? new Date(o.at).toLocaleString('ru-RU', { timeZone: 'Asia/Tashkent', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '';
      const doubts = (d.items || []).filter((i) => i.doubt);
      const early = opening && d.date < opening.date;
      const ph = skPhotos[d.id], adj = d.kind === 'adjust';
      return `<div class="card">
        <div class="top"><span class="when num"><span class="tag ${cls}">${label}</span>${fmtDate(d.date)}</span><span class="amt num">${(adj ? signed : fmt)((d.items || []).reduce((a, i) => a + (Number(i.qty) || 0), 0))} k</span></div>
        <div class="desc">${esc(d.kind === 'in' ? 'Prixod' : adj ? (d.party || 'Qo\'lda tuzatish') : (d.party || 'mijoz yozilmagan'))}<small>${esc([o.from, t, o.editedAt || o.editedInAppAt ? 'o\'zgartirilgan' : ''].filter(Boolean).join(' · '))}</small></div>
        <ul>${(d.items || []).map((i) => `<li>${esc(i.sku)} — <span class="num">${(adj ? signed : fmt)(i.qty)} k</span>${i.doubt ? ` <span class="warn">⚠️ ${esc(i.doubt)}</span>` : ''}${i.ask ? ' <span class="warn">❓ tovar tanlanmagan (botda so\'raldi)</span>' : ''}</li>`).join('')}</ul>
        ${early ? '<span class="warn">Sana ostatkadan oldin, qoldiqqa qo\'shilmagan</span>' : ''}
        ${doubts.length ? '<span class="warn">Rasmdagi raqamni tekshiring</span>' : ''}
        ${o.text ? `<details><summary class="example">💬 Asli</summary><div class="orig"><pre>${esc(o.text)}</pre></div></details>` : ''}
        ${o.photo ? (ph && ph.photo ? `<div class="orig"><a href="${esc(ph.photo)}" target="_blank" rel="noopener"><img src="${esc(ph.photo)}" alt="Asl rasm"></a></div>` : `<div class="acts"><button class="ghost" data-skphoto="${esc(d.id)}">${ph && ph.loading ? 'Yuklanmoqda…' : '📷 Asli'}</button></div>`) : ''}
        <div class="acts"><button class="ghost" data-act="edit" data-skedit="${esc(d.id)}">Tahrirlash</button><button class="ghost danger" data-act="del" data-skdel="${esc(d.id)}">${skDelAsk === d.id ? 'Rostdan o\'chirilsinmi?' : 'O\'chirish'}</button></div>
      </div>`;
    }).join('') : '<div class="empty"><b>Hali harakat yo\'q</b>Izzat aka yoki Alisher guruhga chiqim, prixod yoki vozvrat yozsa, shu yerda chiqadi.</div>';
    // The move being edited (or a new one, or the opening stock) is shown as a form on top.
    if (skDraft) $('skMoves').insertAdjacentHTML('afterbegin', skFormHtml(sk));
  }

  // ---------- editing warehouse moves by hand ----------
  let skDraft = null, skDelAsk = null;
  const KIND_OPTS = [['out', 'Chiqim'], ['in', 'Prixod'], ['return', 'Vozvrat'], ['adjust', 'Tuzatish (+ / −)']];
  // Draft rows keep the count positive and the direction in «sign» (only used by a correction).
  function skEditStart(sk, doc, preset) {
    skDraft = doc
      ? { id: doc.id, kind: doc.kind, date: doc.date, party: doc.party || '', items: (doc.items || []).map((i) => ({ sku: i.sku, qty: Math.abs(i.qty), sign: i.qty < 0 ? -1 : 1 })) }
      : Object.assign({ id: null, kind: 'out', date: today(), party: '', items: [{ sku: Object.keys(sk.skus)[0] || '', qty: 0, sign: 1 }] }, preset || {});
    skDelAsk = null; renderSklad();
    const f = $('skForm'); if (f) f.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }
  function skFormHtml(sk) {
    const d = skDraft, opening = d.kind === 'opening', adj = d.kind === 'adjust';
    const codeOf = (k) => (sk.skus[k] || {}).code || '99999';
    const names = [...new Set([...Object.keys(sk.skus), ...d.items.map((i) => i.sku).filter(Boolean)])].sort((a, b) => codeOf(a).localeCompare(codeOf(b)) || a.localeCompare(b));
    return `<form class="card skform" id="skForm">
      <div class="editing"><span>${opening ? 'Ostatka' : adj ? (d.id ? 'Tuzatishni tahrirlash' : 'Sonini tuzatish') : d.id ? 'Harakatni tahrirlash' : 'Yangi harakat'}</span><button type="button" class="ghost" data-skf="cancel">Bekor qilish</button></div>
      <div class="row">
        ${opening ? '' : `<label style="flex:1 1 120px">Turi<select data-skf="kind">${KIND_OPTS.map(([v, l]) => `<option value="${v}"${d.kind === v ? ' selected' : ''}>${l}</option>`).join('')}</select></label>`}
        <label style="flex:1 1 140px">Sana<input type="date" data-skf="date" value="${esc(d.date)}"></label>
        ${opening ? '' : adj ? `<label style="flex:2 1 180px">Izoh (sabab)<input data-skf="party" value="${esc(d.party)}" placeholder="masalan, sanoqda chiqdi"></label>` : `<label style="flex:2 1 180px">Mijoz / kimdan<input data-skf="party" value="${esc(d.party)}" placeholder="masalan, Абдулло"></label>`}
      </div>
      ${adj ? '<p class="example">«+» omborga qo\'shadi, «−» ayiradi. Har bir tuzatish alohida harakat bo\'lib saqlanadi.</p>' : ''}
      <div class="tblwrap"><table class="items"><thead><tr><th>Tovar</th>${adj ? '<th></th>' : ''}<th class="r">Korobka</th><th></th></tr></thead><tbody>
        ${d.items.map((i, n) => `<tr><td><select data-ski="${n}" data-f="sku">${names.map((k) => `<option${k === i.sku ? ' selected' : ''}>${esc(k)}</option>`).join('')}</select></td>
          ${adj ? `<td><span class="seg pmseg"><button type="button" data-sksign="${n}" data-v="1" aria-pressed="${i.sign !== -1}">+</button><button type="button" data-sksign="${n}" data-v="-1" aria-pressed="${i.sign === -1}">−</button></span></td>` : ''}
          <td class="r"><input class="n num" inputmode="numeric" data-ski="${n}" data-f="qty" value="${i.qty || ''}"></td>
          <td><button type="button" class="ghost danger" data-skidel="${n}" aria-label="O'chirish">×</button></td></tr>`).join('')}
      </tbody></table></div>
      <div class="row" style="justify-content:space-between"><button type="button" class="ghost" data-skf="addrow">+ Tovar</button><span class="msg" id="skMsg"></span><button type="submit" class="primary" style="flex:0 0 auto">Saqlash</button></div>
    </form>`;
  }
  $('skAdd').onclick = () => { const sk = sklad.find((x) => x.id === firm); if (sk) skEditStart(sk, null); };
  $('skAdj').onclick = () => { const sk = sklad.find((x) => x.id === firm); if (sk) skEditStart(sk, null, { kind: 'adjust' }); };
  // «±» next to a product in the stock table opens a correction for that product.
  $('skRows').addEventListener('click', (ev) => {
    const b = ev.target.closest('button[data-skadj]'); const sk = sklad.find((x) => x.id === firm);
    if (b && sk) skEditStart(sk, null, { kind: 'adjust', items: [{ sku: b.dataset.skadj, qty: 0, sign: 1 }] });
  });
  $('skEditOpen').onclick = () => {
    const sk = sklad.find((x) => x.id === firm); if (!sk) return;
    const op = sk.docs.find((d) => d.kind === 'opening');
    if (op) skEditStart(sk, op);
  };
  $('skMoves').addEventListener('input', (e) => {
    if (!skDraft) return;
    const t = e.target;
    if (t.dataset.skf && ['kind', 'date', 'party'].includes(t.dataset.skf)) skDraft[t.dataset.skf] = t.value;
    if (t.dataset.ski != null) skDraft.items[+t.dataset.ski][t.dataset.f] = t.dataset.f === 'qty' ? Math.abs(parseNum(t.value)) : t.value;
    if (t.dataset.skf === 'kind') renderSklad(); // a correction shows the +/− buttons
  });
  $('skMoves').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!skDraft) return;
    const btn = e.submitter; if (btn) btn.disabled = true;
    try {
      const adj = skDraft.kind === 'adjust';
      const items = skDraft.items.map((i) => ({ sku: i.sku, qty: adj && i.sign === -1 ? -i.qty : i.qty }));
      await api('stockSave', { doc: Object.assign({ firm }, skDraft, { items }) });
      skDraft = null; haptic('success'); await load(true);
    } catch (err) { msg('skMsg', err.message, true); haptic('error'); }
    finally { if (btn) btn.disabled = false; }
  });

  $('skMoves').addEventListener('click', async (ev) => {
    const sk = sklad.find((x) => x.id === firm);
    const c = ev.target.closest('button[data-skf],button[data-skidel],button[data-skedit],button[data-skdel],button[data-sksign]');
    if (c && sk) {
      if (c.dataset.skf === 'cancel') { skDraft = null; renderSklad(); }
      else if (c.dataset.skf === 'addrow') { skDraft.items.push({ sku: Object.keys(sk.skus)[0] || '', qty: 0, sign: 1 }); renderSklad(); }
      else if (c.dataset.sksign != null) { skDraft.items[+c.dataset.sksign].sign = +c.dataset.v; renderSklad(); }
      else if (c.dataset.skidel != null) { skDraft.items.splice(+c.dataset.skidel, 1); renderSklad(); }
      else if (c.dataset.skedit) skEditStart(sk, sk.docs.find((d) => d.id === c.dataset.skedit));
      else if (c.dataset.skdel) {
        const id = c.dataset.skdel;
        if (skDelAsk !== id) { skDelAsk = id; renderSklad(); return; }
        skDelAsk = null;
        try { await api('stockDelete', { id }); haptic('success'); await load(true); } catch (err) { alert(err.message); }
      }
      return;
    }
    const b = ev.target.closest('button[data-skphoto]'); if (!b) return;
    const id = b.dataset.skphoto;
    skPhotos[id] = { loading: true }; renderSklad();
    try { skPhotos[id] = await api('stockPhoto', { id }); } catch (err) { skPhotos[id] = null; b.textContent = err.message || 'Yuklanmadi'; return; }
    renderSklad();
  });

  // ---------- dillerlar: what each dealer owes us, so'm and dollars kept apart (owner, 03.12) ----------
  // Balance per currency = the latest «ostatka» (from Izzat aka's notebook) + yuk − to'lov ± tuzatish,
  // counting only what is dated after the ostatka (the notebook already holds the rest).
  const DL_KIND = { opening: ['open', 'OSTATKA'], shipment: ['ship', 'YUK'], payment: ['cash', 'NAQD'], adjust: ['adj', 'TUZATISH'] };
  const CUR = { usd: '$', uzs: 'so\'m', tim: '$ Timson' };
  const fmtMln = (v) => (Math.abs(v) >= 1e6 ? fmt(Math.round(v / 1e5) / 10) + ' mln so\'m' : fmt(v) + ' so\'m');
  let dlSel = null, dlDraft = null, dlDelAsk = null, dlDealerDraft = null;
  const dlPhotos = {};
  function dlOpening(list, cur) {
    return list.filter((e) => e.cur === cur && e.kind === 'opening').sort((a, b) => a.date.localeCompare(b.date)).pop();
  }
  const counts = (e, op) => e.kind !== 'opening' && !(op && e.date <= op.date);
  function dlBalance(id, cur) {
    const own = dealers.entries.filter((e) => e.dealer === id && e.cur === cur);
    const op = dlOpening(own, cur);
    let s = op ? Number(op.amount) : 0;
    own.forEach((e) => { if (counts(e, op)) s += e.kind === 'payment' ? -e.amount : +e.amount; });
    return Math.round(s * 100) / 100;
  }
  // Balance before and after each counted movement, per dealer and currency, in date order.
  const CUR_NAME = { usd: 'Dollar', tim: 'Timson', uzs: 'So\'m' };
  let dlRun = {};
  function dlRunning() {
    dlRun = {};
    const groups = {};
    dealers.entries.forEach((e) => { (groups[e.dealer + '|' + e.cur] = groups[e.dealer + '|' + e.cur] || []).push(e); });
    Object.values(groups).forEach((own) => {
      const op = dlOpening(own, own[0].cur);
      let bal = op ? Number(op.amount) : 0;
      own.slice().sort((a, b) => a.date.localeCompare(b.date) || (a.created_at || 0) - (b.created_at || 0)).forEach((e) => {
        if (!counts(e, op) || (e.sum_uzs != null && !e.rate)) return;
        const next = Math.round((bal + (e.kind === 'payment' ? -e.amount : +e.amount)) * 100) / 100;
        dlRun[e.id] = [bal, next]; bal = next;
      });
    });
  }
  function dealerTotals() {
    const t = { usd: 0, uzs: 0, tim: 0 };
    if (dealers) dealers.list.forEach((d) => { t.usd += dlBalance(d.id, 'usd'); t.tim += dlBalance(d.id, 'tim'); t.uzs += dlBalance(d.id, 'uzs'); });
    return t;
  }
  const balCell = (v, cur) => (v ? `<td class="r num${v < 0 ? ' over' : ''}">${fmt(v)}</td>` : '<td class="r num example">—</td>');
  function renderDealers() {
    if (!dealers) return;
    dlRunning();
    const t = dealerTotals();
    $('dlUsd').textContent = fmt(t.usd) + ' $'; $('dlUzs').textContent = fmt(t.uzs) + ' so\'m'; $('dlTim').textContent = fmt(t.tim) + ' $';
    $('dlHint').textContent = dealers.list.length + ' ta diller';
    $('dlListPanel').hidden = !!dlSel; $('dlOne').hidden = !dlSel;
    // On the list page: a new dealer, or a payment for a dealer picked in the form (+ Perechisleniya).
    $('dlForm').innerHTML = dlSel ? '' : dlDealerDraft ? dealerFormHtml() : dlDraft ? dlEntryFormHtml() : '';
    if (dlSel) return renderDealer();
    const q = norm($('dlSearch').value || '');
    const last = {};
    dealers.entries.forEach((e) => { if (!last[e.dealer] || e.date > last[e.dealer]) last[e.dealer] = e.date; });
    const rows = dealers.list.filter((d) => !q || norm([d.name, d.region, ...(d.aliases || [])].join(' ')).includes(q))
      .map((d) => ({ d, usd: dlBalance(d.id, 'usd'), tim: dlBalance(d.id, 'tim'), uzs: dlBalance(d.id, 'uzs') }))
      .sort((a, b) => a.d.name.localeCompare(b.d.name, 'uz', { sensitivity: 'base' })); // alphabetical (owner, 17.12)
    const doubts = new Set(dealers.entries.filter((e) => e.doubt || (e.sum_uzs != null && !e.rate)).map((e) => e.dealer));
    $('dlRows').innerHTML = rows.length ? rows.map(({ d, usd, tim, uzs }) => `<tr data-dl="${esc(d.id)}"><td>${esc(d.name)}${doubts.has(d.id) ? ' <span class="warn">⚠️</span>' : ''}<small>${esc([d.region, last[d.id] && 'oxirgi ' + fmtDate(last[d.id])].filter(Boolean).join(' · '))}</small></td>${balCell(usd)}${balCell(tim)}${balCell(uzs)}</tr>`).join('')
      : `<tr><td colspan="4" class="empty">${q ? 'Topilmadi' : '<b>Hali diller yo\'q</b>Izzat aka daftar sahifasini guruhga tashlasa, bot dillerni va qoldig\'ini o\'zi qo\'shadi.'}</td></tr>`;
    // Totals under the list, per column (only the dealers shown).
    const sum = (k) => rows.reduce((a, r) => a + r[k], 0);
    $('dlFoot').innerHTML = rows.length ? `<tr><td><b>Jami${q ? ' (topilganlar)' : ''}</b><small>${rows.length} ta diller</small></td>${['usd', 'tim', 'uzs'].map((k) => `<td class="r num"><b>${fmt(sum(k))}</b></td>`).join('')}</tr>` : '';
    renderDlFeed();
  }
  function renderDealer() {
    const d = dealers.list.find((x) => x.id === dlSel);
    if (!d) { dlSel = null; return renderDealers(); }
    const usd = dlBalance(d.id, 'usd'), tim = dlBalance(d.id, 'tim'), uzs = dlBalance(d.id, 'uzs');
    const v = (x, cur) => `<span class="${x < 0 ? 'over' : ''}">${fmt(x)} ${CUR[cur]}</span>`;
    $('dlHead').innerHTML = dlDealerDraft ? dealerFormHtml() : `<div class="dlhead"><h2>${esc(d.name)}</h2>
      <span class="example">${esc([d.region, d.phone].filter(Boolean).join(' · ') || 'viloyat va telefon yozilmagan')}</span>
      <div class="two"><div><div class="k">Qarzi, dollar</div><div class="v num">${v(usd, 'usd')}</div></div><div><div class="k">Timson qarzi</div><div class="v num">${v(tim, 'tim')}</div></div><div><div class="k">Qarzi, so'm</div><div class="v num">${v(uzs, 'uzs')}</div></div></div></div>`;
    const own = dealers.entries.filter((e) => e.dealer === d.id);
    const ops = { usd: dlOpening(own, 'usd'), tim: dlOpening(own, 'tim'), uzs: dlOpening(own, 'uzs') };
    const list = own.slice().sort((a, b) => b.date.localeCompare(a.date) || (b.created_at || 0) - (a.created_at || 0));
    // Default view: the notebook page of the currency with the most going on.
    if (!dlBookCur || !own.some((e) => e.cur === dlBookCur)) dlBookCur = ['usd', 'tim', 'uzs'].find((c) => own.some((e) => e.cur === c)) || 'usd';
    $('dlView').innerHTML = [['book', '📒 Daftar'], ['cards', 'Batafsil']].map(([v, l]) => `<button type="button" data-dlview="${v}" aria-pressed="${dlView === v}">${l}</button>`).join('');
    $('dlBook').innerHTML = (dlDraft && dlView === 'book' ? dlEntryFormHtml() : '') + (dlView === 'book' ? dlBookHtml(d, own, ops) : '');
    $('dlMoves').innerHTML = (dlDraft && dlView !== 'book' ? dlEntryFormHtml() : '') + (dlView === 'book' ? '' : list.length ? list.map((e) => dlCard(e, ops, false)).join('') : '<div class="empty"><b>Hali yozuv yo\'q</b>Ostatka, yuk yoki to\'lov qo\'shing.</div>');
  }
  // A page like Izzat aka's notebook: one currency, oldest first, every line with the running balance.
  let dlView = 'book', dlBookCur = null;
  function dlFormInView() { const f = $('dlEntryForm'); if (f) { f.scrollIntoView({ block: 'start', behavior: 'smooth' }); const a = f.querySelector('input[data-de="amount"]:not([hidden])'); if (a) setTimeout(() => a.focus(), 300); } }
  const ddmmyy = (iso) => iso.slice(8, 10) + '.' + iso.slice(5, 7) + '.' + iso.slice(2, 4);
  function dlBookHtml(d, own, ops) {
    const cur = dlBookCur, op = ops[cur];
    const rows = own.filter((e) => e.cur === cur && e.kind !== 'opening' && !(op && e.date <= op.date))
      .sort((a, b) => a.date.localeCompare(b.date) || (a.created_at || 0) - (b.created_at || 0));
    let bal = op ? Number(op.amount) : 0;
    const lines = [];
    if (op) lines.push(`<tr class="bkopen" data-dlbk="${esc(op.id)}"><td class="num">${ddmmyy(op.date)}</td><td>Ostatka (daftardan)</td><td class="r num"></td><td class="r num bkbal">${fmt(bal)}</td></tr>`);
    rows.forEach((e) => {
      const wait = e.sum_uzs != null && !e.rate;
      const delta = wait ? 0 : e.kind === 'payment' ? -e.amount : +e.amount;
      bal = Math.round((bal + delta) * 100) / 100;
      const o = e.original || {};
      let what, detail = '';
      if (e.kind === 'shipment') {
        what = `<div>Mol${(e.items || []).length ? ` · ${e.items.length} xil` : e.note ? ': ' + esc(e.note) : ''}</div>`;
        detail = (e.items || []).map((i) => `<div><span>${esc(i.name)}</span><span class="num">${fmt(i.qty)} × ${fmt(i.price)} = <b>${fmt(i.sum || i.qty * i.price)}</b></span></div>`).join('');
      } else if (e.kind === 'payment') {
        what = `<div>${e.method === 'perechisleniya' ? 'Perechisleniya' : 'Kassa'}${e.sum_uzs != null ? ` <span class="num">${fmt(e.sum_uzs)} so'm${e.rate ? ' ÷ ' + fmt(e.rate) : ' (kurs/tasdiq kutilmoqda)'}</span>` : ''}${o.from ? ` <small>${esc(o.from)}</small>` : ''}</div>`;
      } else what = `<div>Tuzatish${e.note ? ': ' + esc(e.note) : ''}</div>`;
      const sign = delta < 0 ? '−' : delta > 0 ? '+' : '';
      lines.push(`<tr class="${e.kind}" data-dlbk="${esc(e.id)}"><td class="num">${ddmmyy(e.date)}</td><td>${what}${e.doubt ? `<span class="warn">⚠️ ${esc(e.doubt)}</span>` : ''}</td><td class="r num ${delta < 0 ? 'minus' : 'plus'}">${wait ? 'kurs ?' : sign + fmt(Math.abs(delta))}</td><td class="r num bkbal">${fmt(bal)}</td></tr>${detail ? `<tr class="bkitems" data-dlbk="${esc(e.id)}"><td></td><td colspan="3">${detail}</td></tr>` : ''}`);
    });
    const tabs = ['usd', 'tim', 'uzs'].map((c) => `<button type="button" data-dlbookcur="${c}" aria-pressed="${cur === c}">${CUR_NAME[c]}${c === 'uzs' ? '' : ' $'}</button>`).join('');
    return `<div class="seg" role="group" aria-label="Qaysi qarz">${tabs}</div>
      <div class="book"><div class="bktitle">${esc(d.name)} — ${CUR_NAME[cur]}${cur === 'uzs' ? " (so'm)" : ' ($)'}</div>
      <table><thead><tr><th>Sana</th><th>Nima</th><th class="r">+ / −</th><th class="r">Qoldiq</th></tr></thead>
      <tbody>${lines.length ? lines.join('') : '<tr><td colspan="4" class="empty">Bu qarzda hali yozuv yo\'q</td></tr>'}</tbody></table>
      <p class="example">Noto'g'ri qatorni bossangiz, uni tahrirlash yoki o'chirish mumkin. Aslini (rasm, xabar) «Batafsil»da ko'rasiz.</p></div>`;
  }
  // One movement card. In the all-dealers feed (withDealer) it also names the dealer, and the name opens its page.
  function dlCard(e, ops, withDealer) {
      let [cls, label] = DL_KIND[e.kind] || ['adj', e.kind];
      if (e.kind === 'payment' && e.method === 'perechisleniya') { cls = 'bank'; label = 'PERECH.'; }
      const op = ops[e.cur], inOp = e.kind !== 'opening' && op && e.date <= op.date, stale = e.kind === 'opening' && op && op.id !== e.id;
      const sign = e.kind === 'payment' ? (e.amount < 0 ? '+' : '−') : e.kind === 'opening' ? '' : e.amount < 0 ? '' : '+';
      const amt = e.kind === 'payment' ? Math.abs(e.amount) : e.amount;
      const o = e.original || {};
      const t = o.at ? new Date(o.at).toLocaleString('ru-RU', { timeZone: 'Asia/Tashkent', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '';
      return `<div class="card${inOp || stale ? ' muted' : ''}">
        <div class="top"><span class="when num"><span class="tag ${cls}">${label}</span>${fmtDate(e.date)}</span><span class="amt num ${e.kind === 'payment' ? 'minus' : e.kind === 'shipment' ? 'plus' : ''}">${sign}${fmt(amt)} <span class="cur">${CUR[e.cur]}</span></span></div>
        ${e.sum_uzs != null ? `<div class="desc num">${fmt(e.sum_uzs)} so'm ${e.rate ? `÷ kurs ${fmt(e.rate)}` : ''}</div>` : ''}
        ${e.sum_uzs != null && !e.rate ? '<span class="warn">⏳ Kutilmoqda: shu kunning kursi yozilgach bot sizdan tasdiq so\'raydi, tasdiqlasangiz dollarga o\'girib ayiriladi (yoki kursni o\'zingiz yozing)</span>' : ''}
        ${withDealer ? `<div class="desc"><button type="button" class="linkbtn" data-dlopen="${esc(e.dealer)}">${esc((dealers.list.find((d) => d.id === e.dealer) || {}).name || e.dealer)}</button></div>` : ''}
        <div class="desc">${esc(e.note || '')}<small>${esc([o.from || e.sender, t, o.editedAt || o.editedInAppAt ? 'o\'zgartirilgan' : ''].filter(Boolean).join(' · '))}</small></div>
        ${dlRun[e.id] ? `<div class="run num">${CUR_NAME[e.cur]}: oldin ${fmt(dlRun[e.id][0])} → endi <b>${fmt(dlRun[e.id][1])}</b> ${CUR[e.cur]}</div>` : ''}
        ${(e.items || []).length ? `<details><summary class="example">${e.items.length} ta tovar</summary><ul>${e.items.map((i) => `<li>${esc(i.name)} — <span class="num">${fmt(i.qty)} × ${fmt(i.price)} = ${fmt(i.sum || i.qty * i.price)}</span></li>`).join('')}</ul></details>` : ''}
        ${e.doubt ? `<span class="warn">⚠️ ${esc(e.doubt)}</span>` : ''}
        ${inOp ? '<span class="warn">Sanasi ostatkadan oldin yoki o\'sha kuni: ostatka ichida, qoldiqqa qayta qo\'shilmadi</span>' : ''}
        ${stale ? '<span class="example">Eski ostatka, yangisi bor</span>' : ''}
        ${o.text || o.photo ? `<div class="acts"><button class="ghost" data-dlorig="${esc(e.id)}" aria-expanded="${dlOrig.has(e.id)}">${dlOrig.has(e.id) ? 'Aslini yopish' : (o.photo ? '📷 Asli' : '💬 Asli') + ((o.replies || []).length ? ` · ${o.replies.length} javob` : '')}</button></div>${dlOrig.has(e.id) ? dlChat(e) : ''}` : ''}
        <div class="acts"><button class="ghost" data-act="edit" data-dledit="${esc(e.id)}">Tahrirlash</button><button class="ghost danger" data-act="del" data-dldel="${esc(e.id)}">${dlDelAsk === e.id ? 'Rostdan o\'chirilsinmi?' : 'O\'chirish'}</button></div>
      </div>`;
  }
  // «Asli»: the post and the replies to it, drawn like the Telegram group.
  const dlOrig = new Set();
  const tgTime = (ms) => (ms ? new Date(ms).toLocaleString('ru-RU', { timeZone: 'Asia/Tashkent', day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' }) : '');
  const tgColor = (name) => { let h = 0; for (const ch of String(name || '')) h = (h * 31 + ch.charCodeAt(0)) % 360; return `hsl(${h} 70% 68%)`; };
  function tgPhoto(e, path) {
    const ph = dlPhotos[e.id + '|' + path];
    return ph && ph.photo ? `<a href="${esc(ph.photo)}" target="_blank" rel="noopener"><img src="${esc(ph.photo)}" alt="Rasm"></a>`
      : `<button class="ghost" data-dlphoto="${esc(e.id)}" data-path="${esc(path)}">${ph && ph.loading ? 'Yuklanmoqda…' : ph && ph.error ? 'Yuklanmadi, qayta bosing' : '📷 Rasmni ochish'}</button>`;
  }
  function tgMsg(e, m, quote) {
    return `<div class="tgmsg">${quote ? `<div class="tgquote"><b style="color:${tgColor(quote.from)}">${esc(quote.from || '')}</b>${esc(String(quote.text || (quote.photo ? '📷 Rasm' : '')).slice(0, 80))}</div>` : ''}
      <div class="tgname" style="color:${tgColor(m.from)}">${esc(m.from || 'Noma\'lum')}</div>
      ${m.photo ? `<div class="tgph">${tgPhoto(e, m.photo)}</div>` : ''}
      ${m.text ? `<div class="tgtext">${esc(m.text)}</div>` : ''}
      <div class="tgtime">${m.editedAt ? 'tahrirlangan · ' : ''}${tgTime(m.at)}</div></div>`;
  }
  function dlChat(e) {
    const o = e.original || {};
    const hist = (o.history || []).map((h) => `<div class="tgold">Oldingi matn (${tgTime(h.at)}):<pre>${esc(h.text || '')}</pre></div>`).join('');
    return `<div class="tgchat">${tgMsg(e, o)}${hist}${(o.replies || []).map((r) => tgMsg(e, r, o)).join('')}</div>`;
  }
  let dlFeedN = 30, dlFeedKind = 'all';
  const DL_FEED_KINDS = [['all', 'Hammasi'], ['shipment', 'Yuk'], ['naqd', 'Kassa'], ['perechisleniya', 'Perech.'], ['adjust', 'Tuzatish']];
  function renderDlFeed() {
    const q = norm($('dlSearch').value || '');
    const match = (e) => dlFeedKind === 'all' || e.kind === dlFeedKind || e.method === dlFeedKind;
    const named = (e) => { if (!q) return true; const d = dealers.list.find((x) => x.id === e.dealer); return d && norm([d.name, d.region, ...(d.aliases || [])].join(' ')).includes(q); };
    const all = dealers.entries.filter((e) => e.kind !== 'opening' && match(e) && named(e))
      .sort((a, b) => b.date.localeCompare(a.date) || (b.created_at || 0) - (a.created_at || 0));
    const opsOf = {};
    const ops = (id) => opsOf[id] || (opsOf[id] = (() => { const own = dealers.entries.filter((x) => x.dealer === id); return { usd: dlOpening(own, 'usd'), tim: dlOpening(own, 'tim'), uzs: dlOpening(own, 'uzs') }; })());
    $('dlFeedKinds').innerHTML = DL_FEED_KINDS.map(([v, l]) => `<button type="button" data-dlfeed="${v}" aria-pressed="${dlFeedKind === v}">${l}</button>`).join('');
    $('dlFeed').innerHTML = all.length ? all.slice(0, dlFeedN).map((e) => dlCard(e, ops(e.dealer), true)).join('')
      + (all.length > dlFeedN ? `<div class="acts"><button type="button" class="ghost" data-dlmore="1">Yana ko'rsatish (${all.length - dlFeedN} ta)</button></div>` : '')
      : '<div class="empty"><b>Harakat yo\'q</b>Guruhga kassa, yuk yoki prixod tashlanganda shu yerda chiqadi.</div>';
  }
  function dealerFormHtml() {
    const d = dlDealerDraft;
    return `<form class="card" id="dlDealerForm">
      <div class="editing"><span>${d.id ? 'Dillerni tahrirlash' : 'Yangi diller'}</span><button type="button" class="ghost" data-dlf="dcancel">Bekor qilish</button></div>
      <div class="row">
        <label>Ismi<input data-dd="name" value="${esc(d.name)}" placeholder="masalan, Икболжон Фаргона"></label>
        <label>Viloyat<input data-dd="region" value="${esc(d.region)}" placeholder="Farg'ona"></label>
        <label>Telefon<input data-dd="phone" value="${esc(d.phone)}" inputmode="tel" placeholder="+998 …"></label>
      </div>
      <label>Boshqa yozilishlari (vergul bilan) <small>bot kassa xabaridagi ismni shular bilan ham taniydi</small><input data-dd="aliases" value="${esc((d.aliases || []).join(', '))}" placeholder="Iqboljon Fargona, Ikboljon"></label>
      <div class="row" style="justify-content:space-between">${d.id ? '<button type="button" class="ghost danger" data-dlf="ddel">Dillerni o\'chirish</button>' : '<span></span>'}<span class="msg" id="dlDealerMsg"></span><button type="submit" class="primary" style="flex:0 0 auto">Saqlash</button></div>
    </form>`;
  }
  const DL_KIND_OPTS = [['shipment', 'Yuk (+)'], ['payment', 'To\'lov (−)'], ['adjust', 'Tuzatish (+ / −)'], ['opening', 'Ostatka']];
  function dlConvText(e) {
    if (!e.sum_uzs) return 'So\'mda tushgan bo\'lsa so\'m summasi va kursni yozing, dollar o\'zi hisoblanadi. Yoki pastda dollarni yozing.';
    return e.rate ? `= ${fmt(Math.round(e.sum_uzs / e.rate * 100) / 100)} $ ayiriladi` : 'Kurs yozilmasa, kurs kutilmoqda deb turadi (0 $).';
  }
  function dlEntryFormHtml() {
    const e = dlDraft;
    return `<form class="card" id="dlEntryForm">
      <div class="editing"><span>${e.id ? 'Yozuvni tahrirlash' : 'Yangi yozuv'}</span><button type="button" class="ghost" data-dlf="cancel">Bekor qilish</button></div>
      <label>Diller<select data-de="dealer">${e.dealer || dlSel ? '' : '<option value="" selected>— dillerni tanlang —</option>'}${dealers.list.slice().sort((a, b) => a.name.localeCompare(b.name)).map((d) => `<option value="${esc(d.id)}"${(e.dealer || dlSel) === d.id ? ' selected' : ''}>${esc(d.name)}</option>`).join('')}</select></label>
      <div class="row">
        <label>Turi<select data-de="kind">${DL_KIND_OPTS.map(([v, l]) => `<option value="${v}"${e.kind === v ? ' selected' : ''}>${l}</option>`).join('')}</select></label>
        <label>Sana<input type="date" data-de="date" value="${esc(e.date)}"></label>
      </div>
      <div class="seg" role="group" aria-label="Valyuta"><button type="button" data-decur="usd" aria-pressed="${e.cur === 'usd'}">Dollar ($)</button><button type="button" data-decur="tim" aria-pressed="${e.cur === 'tim'}">Timson ($)</button><button type="button" data-decur="uzs" aria-pressed="${e.cur === 'uzs'}">So'm (SA, LEAF)</button></div>
      ${e.kind === 'payment' ? `<div class="seg" role="group" aria-label="To'lov turi"><button type="button" data-demethod="naqd" aria-pressed="${e.method !== 'perechisleniya'}">Naqd (kassa)</button><button type="button" data-demethod="perechisleniya" aria-pressed="${e.method === 'perechisleniya'}">Perechisleniya</button></div>` : ''}
      ${e.kind === 'payment' && e.method === 'perechisleniya' && e.cur !== 'uzs' ? `<div class="row">
        <label>So'm summasi<input data-de="sum_uzs" inputmode="decimal" value="${e.sum_uzs ? fmt(e.sum_uzs) : ''}" placeholder="27 000 000"></label>
        <label>Kurs<input data-de="rate" inputmode="decimal" value="${e.rate ? fmt(e.rate) : ''}" placeholder="12 040"></label>
      </div>
      <p class="example" id="dlConv">${dlConvText(e)}</p>` : ''}
      <label${e.kind === 'payment' && e.method === 'perechisleniya' && e.cur !== 'uzs' && e.sum_uzs ? ' hidden' : ''}>Summa${e.kind === 'adjust' || e.kind === 'opening' ? ' <small>(minus bilan: diller ortiqcha to\'lagan / qarz kamayadi)</small>' : ''}<input data-de="amount" inputmode="decimal" value="${e.amount ? fmt(e.amount) : ''}" placeholder="${e.cur === 'uzs' ? '176 904 000' : '6 048'}"></label>
      ${e.kind === 'opening' ? '<p class="example">Ostatka sanasi va undan oldingi yozuvlar qoldiqqa qayta qo\'shilmaydi.</p>' : ''}
      <label>Izoh<input data-de="note" value="${esc(e.note || '')}" placeholder="nima uchun, kim orqali…"></label>
      <div class="row" style="justify-content:flex-end">${e.id ? '<button type="button" class="ghost danger" data-dlf="edel" style="flex:0 0 auto;margin-right:auto">O\'chirish</button>' : ''}<span class="msg" id="dlEntryMsg"></span><button type="submit" class="primary" style="flex:0 0 auto">Saqlash</button></div>
    </form>`;
  }
  $('dlSearch').addEventListener('input', renderDealers);
  $('dlRows').addEventListener('click', (ev) => { const tr = ev.target.closest('tr[data-dl]'); if (tr) { dlSel = tr.dataset.dl; dlDraft = null; dlDealerDraft = null; renderDealers(); window.scrollTo({ top: 0 }); } });
  $('dlBack').onclick = () => { dlSel = null; dlDraft = null; dlDealerDraft = null; renderDealers(); };
  // Owner 16.12: a bank transfer from any dealer, straight from the list.
  $('dlAddPerech').onclick = () => { dlDealerDraft = null; dlDraft = { id: null, dealer: '', kind: 'payment', cur: 'usd', method: 'perechisleniya', date: today(), amount: 0, note: '' }; dlDelAsk = null; renderDealers(); dlFormInView(); };
  $('dlAdd').onclick = () => { dlDraft = null; dlDealerDraft = { id: null, name: '', region: '', phone: '', aliases: [] }; renderDealers(); };
  $('dlEditDealer').onclick = () => { const d = dealers.list.find((x) => x.id === dlSel); if (d) { dlDealerDraft = Object.assign({}, d); renderDealers(); } };
  document.querySelector('.dlbtns').addEventListener('click', (ev) => {
    const b = ev.target.closest('button[data-dlnew]'); if (!b) return;
    const own = dealers.entries.filter((e) => e.dealer === dlSel);
    const cur = dlView === 'book' && dlBookCur ? dlBookCur : (own[own.length - 1] || {}).cur || 'usd';
    const perech = b.dataset.dlnew === 'perech';
    dlDraft = { id: null, dealer: dlSel, kind: perech ? 'payment' : b.dataset.dlnew, cur, method: perech ? 'perechisleniya' : 'naqd', date: today(), amount: 0, note: '' };
    dlDelAsk = null; renderDealers(); dlFormInView();
  });
  const pane = $('dealersPane');
  pane.addEventListener('input', (ev) => {
    const t = ev.target;
    if (t.dataset.dd && dlDealerDraft) dlDealerDraft[t.dataset.dd] = t.dataset.dd === 'aliases' ? t.value.split(',') : t.value;
    if (t.dataset.de && dlDraft) {
      dlDraft[t.dataset.de] = ['amount', 'sum_uzs', 'rate'].includes(t.dataset.de) ? parseNum(t.value) : t.value;
      if (t.dataset.de === 'kind') renderDealers();
      if (t.dataset.de === 'sum_uzs' || t.dataset.de === 'rate') { const c = $('dlConv'); if (c) c.textContent = dlConvText(dlDraft); const a = document.querySelector('#dlEntryForm input[data-de="amount"]'); if (a) a.closest('label').hidden = !!dlDraft.sum_uzs; }
    }
  });
  pane.addEventListener('click', async (ev) => {
    const bk = ev.target.closest('tr[data-dlbk]');
    if (bk && !ev.target.closest('button')) {
      const e = dealers.entries.find((x) => x.id === bk.dataset.dlbk);
      if (!e) return;
      if (document.body.classList.contains('viewonly')) { dlView = 'cards'; dlOrig.add(e.id); renderDealers(); const el = document.querySelector(`[data-dlorig="${e.id}"]`); if (el) el.scrollIntoView({ block: 'center' }); return; }
      dlDraft = { id: e.id, dealer: e.dealer, kind: e.kind, cur: e.cur, method: e.method || 'naqd', date: e.date, amount: Number(e.amount), sum_uzs: e.sum_uzs, rate: e.rate, note: e.note || '' };
      dlDelAsk = null; renderDealers(); dlFormInView(); return;
    }
    const c = ev.target.closest('button[data-dlview],button[data-dlbookcur],button[data-dlorig],button[data-dlf],button[data-decur],button[data-demethod],button[data-dledit],button[data-dldel],button[data-dlphoto],button[data-dlopen],button[data-dlfeed],button[data-dlmore]');
    if (!c) return;
    if (c.dataset.dlview) { dlView = c.dataset.dlview; return renderDealers(); }
    if (c.dataset.dlbookcur) { dlBookCur = c.dataset.dlbookcur; return renderDealers(); }
    if (c.dataset.dlorig) {
      const id = c.dataset.dlorig;
      if (dlOrig.has(id)) { dlOrig.delete(id); return renderDealers(); }
      dlOrig.add(id); renderDealers();
      // Open the photos straight away, as in the group.
      const e = dealers.entries.find((x) => x.id === id), o = (e && e.original) || {};
      const paths = [o.photo, ...(o.replies || []).map((r) => r.photo)].filter(Boolean).filter((p) => !dlPhotos[id + '|' + p]);
      paths.forEach((p) => { dlPhotos[id + '|' + p] = { loading: true }; });
      if (paths.length) renderDealers();
      await Promise.all(paths.map(async (p) => { try { dlPhotos[id + '|' + p] = await api('dealerPhoto', { id, path: p }); } catch { dlPhotos[id + '|' + p] = { error: true }; } }));
      if (paths.length) renderDealers();
      return;
    }
    if (c.dataset.dlopen) { dlSel = c.dataset.dlopen; dlDraft = null; dlDealerDraft = null; renderDealers(); window.scrollTo({ top: 0 }); return; }
    if (c.dataset.dlfeed) { dlFeedKind = c.dataset.dlfeed; dlFeedN = 30; return renderDealers(); }
    if (c.dataset.dlmore) { dlFeedN += 30; return renderDealers(); }
    if (c.dataset.dlf === 'cancel') { dlDraft = null; return renderDealers(); }
    // A wrong line is deleted from its edit form (a tap on the notebook row opens it), after a second tap.
    if (c.dataset.dlf === 'edel') {
      if (!dlDraft || !dlDraft.id || !confirmDel(c)) return;
      try { await api('dealerEntryDelete', { id: dlDraft.id }); dlDraft = null; haptic('success'); await load(true); } catch (err) { msg('dlEntryMsg', err.message, true); }
      return;
    }
    if (c.dataset.dlf === 'dcancel') { dlDealerDraft = null; return renderDealers(); }
    if (c.dataset.dlf === 'ddel') {
      if (!confirmDel(c)) return;
      try { await api('dealerDelete', { id: dlDealerDraft.id }); dlDealerDraft = null; dlSel = null; haptic('success'); await load(true); } catch (err) { msg('dlDealerMsg', err.message, true); }
      return;
    }
    if (c.dataset.decur) { dlDraft.cur = c.dataset.decur; return renderDealers(); }
    if (c.dataset.demethod) { dlDraft.method = c.dataset.demethod; return renderDealers(); }
    if (c.dataset.dledit) {
      const e = dealers.entries.find((x) => x.id === c.dataset.dledit);
      if (e && dlSel !== e.dealer) { dlSel = e.dealer; window.scrollTo({ top: 0 }); }
      if (e) { dlDraft = { id: e.id, dealer: e.dealer, kind: e.kind, cur: e.cur, method: e.method || 'naqd', date: e.date, amount: Number(e.amount), sum_uzs: e.sum_uzs, rate: e.rate, note: e.note || '' }; renderDealers(); $('dlEntryForm').scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }
      return;
    }
    if (c.dataset.dldel) {
      const id = c.dataset.dldel;
      if (dlDelAsk !== id) { dlDelAsk = id; return renderDealers(); }
      dlDelAsk = null;
      try { await api('dealerEntryDelete', { id }); haptic('success'); await load(true); } catch (err) { alert(err.message); }
      return;
    }
    if (c.dataset.dlphoto) {
      const id = c.dataset.dlphoto, path = c.dataset.path || '', k = id + '|' + path;
      dlPhotos[k] = { loading: true }; renderDealers();
      try { dlPhotos[k] = await api('dealerPhoto', path ? { id, path } : { id }); } catch (err) { dlPhotos[k] = { error: true }; }
      renderDealers();
    }
  });
  const delAsked = new WeakSet();
  function confirmDel(b) { if (delAsked.has(b)) return true; delAsked.add(b); b.textContent = 'Rostdan o\'chirilsinmi?'; return false; }
  pane.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const btn = ev.submitter; if (btn) btn.disabled = true;
    try {
      if (ev.target.id === 'dlDealerForm') {
        const r = await api('dealerSave', { dealer: dlDealerDraft });
        if (!dlDealerDraft.id) dlSel = r.id;
        dlDealerDraft = null;
      } else if (ev.target.id === 'dlEntryForm') {
        const to = dlDraft.dealer || dlSel;
        if (!to) throw new Error('Dillerni tanlang');
        await api('dealerEntrySave', { entry: Object.assign({}, dlDraft, { dealer: to }) });
        dlDraft = null;
        if (to !== dlSel) dlSel = to;  // moved to another dealer: follow it
      }
      haptic('success'); await load(true);
    } catch (err) { msg(ev.target.id === 'dlDealerForm' ? 'dlDealerMsg' : 'dlEntryMsg', err.message, true); haptic('error'); }
    finally { if (btn) btn.disabled = false; }
  });

  resetShip(); resetPay(); render(); load();
  // Refresh when the app comes back to the foreground and every 30 s, so the bot's new posts show up.
  // Not while a warehouse move is being edited: redrawing would drop the field being typed in.
  document.addEventListener('visibilitychange', () => { if (!document.hidden && !skDraft && !dlDraft && !dlDealerDraft) load(true); });
  setInterval(() => { if (!document.hidden && !skDraft && !dlDraft && !dlDealerDraft) load(true); }, 30000);
})();

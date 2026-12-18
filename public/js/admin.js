'use strict';
// Admin: login → tabs (topics / big screen / results / event settings). Live state over SSE.
// Lists re-render on each update; while an input inside <main> has focus (or a dialog or menu is open) the re-render waits.

const A = {
  st: null,
  tab: new URLSearchParams(location.hash.slice(1)).get('tab') || 'topics',
  openTopics: new Set(JSON.parse(sessionStorage.getItem('openTopics') || '[]')),
  setOpen: new Set(JSON.parse(sessionStorage.getItem('setOpen') || '[]')), // settings rows opened in place
  showAll: new Set(),   // topic ids whose full contestant list is shown
  errors: {},     // area -> message (inline banners)
  pending: false,
  online: true,
  stopStream: null,
};
// [key, label, short label for the phone tab bar, icon]
const TABS = [
  ['topics', 'หัวข้อประกวด', 'หัวข้อ', 'trophy'],
  ['screen', 'จอใหญ่', 'จอใหญ่', 'monitor'],
  ['results', 'ผลโหวต', 'ผลโหวต', 'chart'],
  ['settings', 'ตั้งค่างาน', 'ตั้งค่า', 'settings'],
];
const MODE_TEXT = {
  code: ['รหัสโหวต (แนะนำ)', 'ระบบสร้างรหัสตามจำนวนคน พิมพ์แจกคนละใบ บนบัตรมี QR ที่สแกนแล้วเข้าได้เลย หนึ่งบัตรเท่ากับหนึ่งเสียง กันโหวตซ้ำได้ดีที่สุด'],
  name: ['กรอกชื่อหรือรหัสพนักงาน', 'ต้องใส่รายชื่อพนักงานก่อน ชื่อที่ไม่อยู่ในรายชื่อโหวตไม่ได้ แต่ยังสวมชื่อกันได้: ใครรู้ชื่อหรือรหัสพนักงานของคนอื่นก็พิมพ์เข้าไปโหวตแทน หรือเปลี่ยนโหวตของเขาได้โดยเจ้าตัวไม่รู้'],
  open: ['ไม่ต้องกรอกอะไร (งานเล่น ๆ เท่านั้น)', 'สแกนแล้วโหวตได้เลย แต่กันโหวตซ้ำไม่ได้ คนที่เปิดหลายเบราว์เซอร์หรือใช้สคริปต์โหวตกี่ครั้งก็ได้ ห้ามใช้กับการประกวดที่มีรางวัลหรือต้องการผลที่เชื่อถือได้'],
};
const OPEN_WARNING = 'ตอนนี้ใช้แบบ “ไม่ต้องกรอกอะไร” ซึ่งกันโหวตซ้ำไม่ได้ ผลโหวตจึงเชื่อถือไม่ได้ ใช้กับงานเล่น ๆ เท่านั้น ถ้ามีรางวัลให้เปลี่ยนเป็นแบบรหัสโหวต';
const NAME_WARNING = 'แบบกรอกชื่อกันได้แค่ชื่อที่ไม่อยู่ในรายชื่อ ใครรู้ชื่อหรือรหัสพนักงานของคนอื่นก็พิมพ์เข้าไปโหวตแทน หรือเปลี่ยนโหวตของเขาได้โดยเจ้าตัวไม่รู้ ถ้าต้องการกันการสวมสิทธิ์ให้ใช้แบบรหัสโหวต';
const STATUS_TH = { draft: 'ยังไม่เปิด', open: 'เปิดโหวต', closed: 'ปิดโหวตแล้ว' };
const nf = (x) => Number(x || 0).toLocaleString('th-TH');

/** plain-http admin from another device: password and cookie travel unencrypted over the Wi-Fi */
function insecureBanner() {
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
  if (location.protocol !== 'http:' || local) return '';
  return `<div class="banner banner-warning" role="alert">${icon('alert')}<span>หน้านี้เชื่อมต่อแบบไม่เข้ารหัส (http) ใครอยู่ Wi-Fi วงเดียวกันดักรหัสผ่านและสิทธิ์แอดมินได้ ก่อนใช้งานจริงให้รันเซิร์ฟเวอร์พร้อม HTTPS_PORT แล้วเข้าหน้าแอดมินทาง https (ดูวิธีใน README)</span></div>`;
}
const STATUS = {
  draft: '<span class="badge badge-draft">ยังไม่เปิด</span>',
  open: '<span class="badge badge-open"><i class="dot" aria-hidden="true"></i>เปิดโหวต</span>',
  closed: () => `<span class="badge badge-closed">${icon('lock')}ปิดโหวตแล้ว</span>`,
};
const statusBadge = (s) => (typeof STATUS[s] === 'function' ? STATUS[s]() : STATUS[s]);
const findT = (id) => A.st.topics.find((t) => t.id === id);
const saveOpen = () => sessionStorage.setItem('openTopics', JSON.stringify([...A.openTopics]));
// Wide screens (>= 1440px) get a control-panel layout: topic list on the left, one opened topic on the right.
// Must match the min-width in admin.css. Below it (laptops, phones) any number of topics open in place.
const WIDE = matchMedia('(min-width: 1440px)');
/** whether topic `id` shows opened: in the wide layout only the most recently opened one, elsewhere every opened one */
function topicOpen(id) {
  if (!WIDE.matches) return A.openTopics.has(id);
  const live = [...A.openTopics].filter((x) => findT(x));
  return live[live.length - 1] === id;
}
const saveSetOpen = () => sessionStorage.setItem('setOpen', JSON.stringify([...A.setOpen]));
/** "2 นาทีก่อน" for a guest's photo */
function ago(iso) {
  const s = Math.max(0, (serverNow() - new Date(iso).getTime()) / 1000);
  if (!Number.isFinite(s)) return '';
  if (s < 60) return 'เมื่อสักครู่';
  if (s < 3600) return `${Math.floor(s / 60)} นาทีก่อน`;
  if (s < 86400) return `${Math.floor(s / 3600)} ชั่วโมงก่อน`;
  return new Date(iso).toLocaleDateString('th-TH', { day: 'numeric', month: 'short' });
}

/* ---------- boot ---------- */

boot();
async function boot() {
  try {
    A.st = await api('GET', '/api/admin/state');
    startStream();
    renderShell();
  } catch (e) {
    if (e.status === 401) renderLogin();
    else {
      $('#root').innerHTML = `<div class="center-state"><div class="banner banner-error">${icon('alert')}<span>${esc(e.message)}</span></div><button class="btn" id="reload">${icon('refresh')}ลองใหม่</button></div>`;
      $('#reload').addEventListener('click', () => location.reload());
    }
  }
}

function startStream() {
  A.stopStream = liveStream('/api/admin/stream', (d) => { A.st = d; scheduleRender(); if (A.cardsLive) A.cardsLive(); }, (ok) => {
    if (ok !== A.online) {
      A.online = ok; const el = $('#conn'); if (el) el.innerHTML = connHtml();
      // stream dropped: if it was because the session expired, go back to the login form
      if (!ok) api('GET', '/api/admin/state').catch((e) => {
        if (e.status === 401) { A.stopStream && A.stopStream(); renderLogin('หมดเวลาเข้าสู่ระบบ กรุณาเข้าใหม่'); }
      });
    }
  });
}
const connHtml = () => (A.online ? '<span class="badge badge-open"><i class="dot" aria-hidden="true"></i>ออนไลน์</span>' : `<span class="badge badge-draft">${icon('wifiOff')}กำลังต่อใหม่</span>`);

function scheduleRender() {
  const ae = document.activeElement;
  const typing = ae && /INPUT|SELECT|TEXTAREA/.test(ae.tagName) && !/radio|checkbox|button|submit/.test(ae.type);
  if (typing && $('main')?.contains(ae)) { A.pending = true; return; }
  if (document.querySelector('dialog[open], .cmenu')) { A.pending = true; return; }
  renderMain();
}
document.addEventListener('focusout', () => setTimeout(() => { if (A.pending && !document.querySelector('.cmenu')) { A.pending = false; scheduleRender(); } }, 50));

/* ---------- login ---------- */

function renderLogin(err = '') {
  closePreview(false);
  document.body.classList.remove('has-tabbar');
  $('#root').innerHTML = `
    <form class="card login" id="login" novalidate>
      <div class="login-head curtain-band">${icon('key')}<span>แอดมิน · เว็บโหวต</span></div>
      <div class="login-body">
        <h1>เข้าหน้าแอดมิน</h1>
        ${insecureBanner()}
        <div class="field"><label for="pw">รหัสผ่านแอดมิน</label>
          <div class="pw-row">
            <input id="pw" type="password" class="input" autocomplete="current-password" aria-describedby="pw-err pw-hint">
            <button type="button" class="btn btn-ghost icon-btn" id="pw-eye" aria-label="แสดงรหัสผ่าน" aria-pressed="false">${icon('eye')}</button>
          </div>
          <p class="field-error" id="pw-err" role="alert"></p>
          <p class="hint" id="pw-hint">คือค่า ADMIN_PASSWORD ที่ตั้งตอนเปิดเซิร์ฟเวอร์ ถ้าไม่ได้ตั้ง ระบบจะสุ่มรหัสชั่วคราวให้และแสดงในหน้าจอที่รันเซิร์ฟเวอร์ (เปลี่ยนใหม่ทุกครั้งที่เปิด) ถามคนที่เปิดเซิร์ฟเวอร์</p></div>
        <button class="btn btn-primary btn-block btn-lg">เข้าสู่ระบบ</button>
        <p class="hint">เปิดหน้านี้บนเครื่องของแอดมินเท่านั้น ไม่ใช่เครื่องที่ต่อจอใหญ่</p>
      </div>
    </form>`;
  const pw = $('#pw'), errEl = $('#pw-err'), eye = $('#pw-eye');
  const showErr = (m) => {
    errEl.innerHTML = m ? `${icon('alert')}<span>${esc(m)}</span>` : '';
    errEl.hidden = !m;
    if (m) pw.setAttribute('aria-invalid', 'true'); else pw.removeAttribute('aria-invalid');
  };
  showErr(err);
  pw.focus();
  pw.addEventListener('input', () => { if (pw.getAttribute('aria-invalid')) showErr(''); });
  eye.addEventListener('click', () => {
    const show = pw.type === 'password';
    pw.type = show ? 'text' : 'password';
    eye.setAttribute('aria-pressed', String(show));
    eye.setAttribute('aria-label', show ? 'ซ่อนรหัสผ่าน' : 'แสดงรหัสผ่าน');
    eye.innerHTML = icon(show ? 'eyeOff' : 'eye');
    pw.focus();
  });
  $('#login').addEventListener('submit', (e) => {
    e.preventDefault();
    if (!pw.value) { showErr('ใส่รหัสผ่านก่อน'); pw.focus(); return; }
    busy($('#login .btn-primary'), async () => {
      try { await api('POST', '/api/admin/login', { password: pw.value }); boot(); }
      catch (er) { showErr(er.message); pw.focus(); pw.select(); }
    });
  });
}

/* ---------- shell: top bar, "จอใหญ่ตอนนี้" strip, tabs (bottom bar on phones) ---------- */

const tabBtns = (bar) => TABS.map(([k, label, short, ic]) => `<button class="${bar ? 'tb-item' : 'tab'}" data-tab="${k}" ${A.tab === k ? 'aria-current="page"' : ''}>
  <span class="tab-ic">${icon(ic)}${bar ? `<span class="tab-badge" data-badge="${k}"></span>` : ''}</span><span class="tab-label">${bar ? short : label}</span>${bar ? '' : `<span class="tab-badge" data-badge="${k}"></span>`}</button>`).join('');

function renderShell() {
  document.body.classList.add('has-tabbar');
  $('#root').innerHTML = `
    <header class="a-top"><div class="wrap">
      <div class="a-top-in"><h1 id="ev-title"></h1><span id="conn" class="conn-dot">${connHtml()}</span>
        <button class="btn btn-ghost btn-sm gp-btn" id="gp-btn" type="button" aria-expanded="false" aria-controls="gp" title="ดูตัวอย่างหน้า">${icon('eye')}<span class="gp-btn-t">ดูตัวอย่างหน้า</span></button>
        <button class="btn btn-ghost btn-sm icon-btn" id="logout" aria-label="ออกจากระบบ" title="ออกจากระบบ">${icon('logout')}</button></div>
      <div id="now-strip"></div>
      <nav class="tabs" aria-label="เมนูหลัก">${tabBtns(false)}</nav>
    </div></header>
    <main class="wrap" id="main" tabindex="-1"></main>
    <nav class="tabbar" aria-label="เมนูหลัก">${tabBtns(true)}</nav>
    ${previewHtml()}`;
  bindPreview();
  document.querySelectorAll('[data-tab]').forEach((b) => b.addEventListener('click', () => { goTab(b.dataset.tab); window.scrollTo(0, 0); }));
  $('#logout').addEventListener('click', async () => { await api('POST', '/api/admin/logout').catch(() => {}); A.stopStream && A.stopStream(); renderLogin(); });
  // sticky columns in the wide layout start right under the top bar, whose height changes with the tab and the text size
  const top = $('.a-top');
  if (window.ResizeObserver) new ResizeObserver(() => document.documentElement.style.setProperty('--top-h', top.offsetHeight + 'px')).observe(top);
  renderMain();
}

/* ---------- "ดูตัวอย่างหน้า": a guest page live in a drawer (right side at >= 1440px, a full sheet below) ----------
 * One page at a time, and only while the drawer is open: the frame is removed on close and on every switch, so its
 * live stream closes (plain-http browsers allow 6 connections per host). The page gets ?preview=1 and the frame name
 * cv-preview (PREVIEW in common.js): no sound, no camera, no full screen, no joining by itself. /checkin is not offered
 * (opening it would replace the desk's one-time QR) and neither is /print. The server lets only /, /vote and /screen
 * be framed, and only by this site. */
const GP_PAGES = [
  ['home', 'หน้าแรก', '/'],
  ['vote', 'หน้าโหวต', '/vote'],
  ['screen', 'จอใหญ่', '/screen'],
];
// the size each page is drawn at before it is scaled down to fit the drawer
const GP_SIZES = { phone: [390, 844], desktop: [1280, 800], screen: [1920, 1080] };
const GP = {
  open: false,
  page: GP_PAGES.some((p) => p[0] === sessionStorage.getItem('gpPage')) ? sessionStorage.getItem('gpPage') : 'home',
  size: sessionStorage.getItem('gpSize') === 'desktop' ? 'desktop' : 'phone',
  ro: null,
};
const gpPage = () => GP_PAGES.find((p) => p[0] === GP.page);
const gpDims = () => GP_SIZES[GP.page === 'screen' ? 'screen' : GP.size];

function previewHtml() {
  return `<aside class="gp" id="gp" aria-label="ดูตัวอย่างหน้า" hidden>
    <div class="gp-head"><h2 class="gp-title">${icon('eye')}ดูตัวอย่างหน้า</h2>
      <a class="btn btn-sm gp-newtab" id="gp-newtab" target="_blank" rel="noopener" href="/">เปิดในแท็บใหม่ ↗</a>
      <button class="btn btn-ghost btn-sm icon-btn" id="gp-close" type="button" aria-label="ปิดตัวอย่าง" title="ปิด (Esc)">${icon('x')}</button></div>
    <div class="gp-bar">
      <div class="gp-seg" role="group" aria-label="หน้าที่จะดู">${GP_PAGES.map(([k, label]) => `<button type="button" data-gp-page="${k}">${label}</button>`).join('')}</div>
      <div class="gp-seg gp-size" role="group" aria-label="ขนาดจอ">
        <button type="button" data-gp-size="phone">มือถือ</button><button type="button" data-gp-size="desktop">คอมพิวเตอร์</button></div>
    </div>
    <div class="gp-stage" id="gp-stage"></div>
    <p class="gp-foot">${icon('users')}แสดงในฐานะแขก · ไม่มีเสียง ไม่เปิดกล้อง</p>
  </aside>`;
}

function bindPreview() {
  $('#gp-btn').addEventListener('click', () => (GP.open ? closePreview() : openPreview()));
  $('#gp-close').addEventListener('click', () => closePreview());
  $('#gp').addEventListener('click', (e) => {
    const pg = e.target.closest('[data-gp-page]'), sz = e.target.closest('[data-gp-size]');
    if (pg && pg.dataset.gpPage !== GP.page) { GP.page = pg.dataset.gpPage; sessionStorage.setItem('gpPage', GP.page); loadPreview(); }
    if (sz && sz.dataset.gpSize !== GP.size) { GP.size = sz.dataset.gpSize; sessionStorage.setItem('gpSize', GP.size); loadPreview(); }
  });
}
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || !GP.open || e.defaultPrevented || document.querySelector('dialog[open], .cmenu')) return;
  e.preventDefault(); closePreview();
});

function openPreview() {
  const gp = $('#gp');
  if (!gp) return;
  GP.open = true;
  gp.hidden = false;
  document.body.classList.add('gp-open');
  $('#gp-btn').setAttribute('aria-expanded', 'true');
  loadPreview();
  if (!GP.ro && window.ResizeObserver) { GP.ro = new ResizeObserver(fitPreview); GP.ro.observe($('#gp-stage')); }
  $('#gp-close').focus();
}

/** take the frame out (src to about:blank first, so its live stream closes at once) */
function dropPreviewFrame() {
  const f = $('#gp-frame');
  if (!f) return;
  try { f.src = 'about:blank'; } catch { /* already gone */ }
  f.closest('.gp-device').remove();
}

function closePreview(focusBtn = true) {
  dropPreviewFrame();
  if (GP.ro) { GP.ro.disconnect(); GP.ro = null; }
  const was = GP.open;
  GP.open = false;
  document.body.classList.remove('gp-open');
  const gp = $('#gp'); if (gp) gp.hidden = true;
  const b = $('#gp-btn');
  if (b) { b.setAttribute('aria-expanded', 'false'); if (was && focusBtn) b.focus(); }
}

function loadPreview() {
  dropPreviewFrame();
  const [k, label, path] = gpPage();
  const [w, h] = gpDims();
  document.querySelectorAll('[data-gp-page]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.gpPage === k)));
  document.querySelectorAll('[data-gp-size]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.gpSize === GP.size)));
  $('.gp-size').hidden = k === 'screen';
  $('#gp-newtab').href = path; // the real page, without the preview flag
  const dev = document.createElement('div');
  dev.className = 'gp-device ' + (k === 'screen' ? 'is-screen' : 'is-' + GP.size);
  const f = document.createElement('iframe');
  f.id = 'gp-frame'; f.name = 'cv-preview';
  f.title = 'ตัวอย่าง' + label;
  // scripts and same-site requests run as on a guest's phone; no popups, no navigating the admin page, no dialogs,
  // no downloads. The permissions turn off camera, microphone, full screen and autoplay inside the frame.
  f.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms');
  f.setAttribute('allow', "camera 'none'; microphone 'none'; geolocation 'none'; fullscreen 'none'; autoplay 'none'; display-capture 'none'");
  f.setAttribute('referrerpolicy', 'same-origin');
  f.style.width = w + 'px'; f.style.height = h + 'px';
  f.src = path + '?preview=1';
  dev.append(f);
  $('#gp-stage').append(dev);
  fitPreview();
}

/** scale the frame (drawn at its full size) down to fit the stage */
function fitPreview() {
  const stage = $('#gp-stage'), dev = $('#gp-stage .gp-device'), f = $('#gp-frame');
  if (!stage || !dev || !f) return;
  const [w, h] = gpDims();
  const pad = parseFloat(getComputedStyle(dev).paddingLeft) || 0; // the device bezel
  const cs = getComputedStyle(stage);
  const availW = stage.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight) - 2 * pad;
  const availH = stage.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom) - 2 * pad;
  const k = Math.max(0.1, Math.min(1, availW / w, availH / h));
  f.style.transform = `scale(${k})`;
  dev.style.width = Math.floor(w * k) + 2 * pad + 'px';
  dev.style.height = Math.floor(h * k) + 2 * pad + 'px';
}

// the topics tab is laid out differently on wide screens: build it again when the window crosses the breakpoint
WIDE.addEventListener('change', () => { if (A.st && $('#main')) scheduleRender(); });

/** switch tab; optionally open, scroll to and focus an element (settings rows open in place) */
function goTab(tab, focusId) {
  if (A.tab !== tab) A.errors = {};
  A.tab = tab; history.replaceState(null, '', '#tab=' + tab);
  if (focusId) {
    // a settings row or a folded form that holds the target opens first
    const row = { 'ev-name': 'set-event', 'nt-title': 'new-topic-box' }[focusId] || focusId;
    if (row === 'new-topic-box') A.newTopicOpen = true; else A.setOpen.add(row);
    saveSetOpen();
  }
  renderMain();
  if (!focusId) return;
  const el = document.getElementById(focusId);
  if (!el) return;
  el.scrollIntoView({ block: 'center' });
  if (el.matches('input, textarea, select')) el.focus();
  else { const f = el.querySelector('summary') || el; f.focus(); }
}

function renderChrome() {
  const st = A.st;
  $('#ev-title').textContent = st.event.name;
  document.title = 'แอดมิน · ' + st.event.name;
  document.querySelectorAll('[data-tab]').forEach((b) => { if (b.dataset.tab === A.tab) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current'); });
  // badges: photos waiting on the topics tab, a dot while the big screen shows a topic, problems in settings
  const waiting = (st.entries || []).filter((e) => e.status === 'pending' || e.change).length;
  const problems = (st.mail.failed || 0) + (st.drive && st.drive.ok === false ? 1 : 0)
    + (st.event.accessMode === 'name' && !st.roster.count ? 1 : 0);
  const showing = !!findT(st.screen.topicId);
  const badge = {
    topics: waiting ? [String(waiting), `รูปรอตรวจ ${waiting}`] : null,
    screen: showing ? ['', 'จอใหญ่กำลังแสดงหัวข้อ'] : null,
    settings: problems ? [String(problems), `ต้องดู ${problems} เรื่อง`] : null,
  };
  document.querySelectorAll('[data-badge]').forEach((el) => {
    const b = badge[el.dataset.badge];
    el.hidden = !b;
    el.classList.toggle('is-dot', !!b && !b[0]);
    el.innerHTML = b ? `${esc(b[0])}<span class="sr">${esc(b[1])}</span>` : '';
  });
  const strip = $('#now-strip');
  if (A.tab === 'screen') { strip.innerHTML = ''; return; }
  const n = screenNow();
  strip.innerHTML = `<button class="now-strip" type="button">${icon('monitor')}<span class="ns-lab">จอใหญ่ตอนนี้</span>
    <b class="ns-v">${esc(n.topic)}</b><span class="ns-mode">· ${esc(n.mode)}</span><span class="ns-go"><span class="ns-go-t">ควบคุม</span>${icon('chevronRight')}</span></button>`;
  strip.firstElementChild.addEventListener('click', () => { goTab('screen'); window.scrollTo(0, 0); });
}

/** what the big screen shows now, in words */
function screenNow() {
  const s = A.st.screen, t = findT(s.topicId);
  if (!t) return { topic: 'หน้ารวม', mode: 'QR + ชื่องาน' };
  if (t.status === 'draft' && s.mode !== 'intro') return { topic: t.title, mode: 'ยังไม่เปิดโหวต (จอแสดงหน้ารวม)' };
  const n = t.contestants.length, i = Math.min(s.introIndex || 0, Math.max(0, n - 1));
  const mode = { intro: `แนะนำตัว ${n ? i + 1 : 0}/${n}`, hidden: 'ซ่อนคะแนน', live: 'คะแนนสด', reveal: `ประกาศผล ${s.revealStep}/3` }[s.mode] || s.mode;
  return { topic: t.title, mode };
}

function renderMain() {
  const main = $('#main');
  if (!main || !A.st) return;
  noteServerTime(A.st.now); // countdowns only: the control device plays no time's-up sounds (no noteTopics)
  renderChrome();
  const y = window.scrollY;
  const back = focusKey(main);
  // the first-run card sits on the tabs where its steps are done; the big-screen and results tabs need the room
  const setup = A.tab === 'topics' || A.tab === 'settings' ? setupCard() : '';
  main.dataset.tab = A.tab; // wide-screen CSS lays out each tab's cards
  main.innerHTML = insecureBanner() + setup + ({ topics: tabTopics, screen: tabScreen, results: tabResults, settings: tabSettings })[A.tab]();
  bind(main);
  window.scrollTo(0, y);
  // a live update rebuilds the page: keyboard focus goes back to the same control when it is still there
  if (back && document.activeElement === document.body) main.querySelector(back)?.focus({ preventScroll: true });
}
/** a selector for the focused control in `main` that still finds it after a re-render (null: nothing to keep) */
function focusKey(main) {
  const el = document.activeElement;
  if (!el || el === document.body || !main.contains(el)) return null;
  // not text fields: after a save the form is empty again, and a kept focus would hold the keyboard and live updates
  if (/INPUT|TEXTAREA/.test(el.tagName) && !/radio|checkbox|button|submit/.test(el.type)) return null;
  if (el.id) return '#' + CSS.escape(el.id);
  // "next" in the intro and reveal controls: focus moves on to the new "next" (its data-i / data-step change every
  // step), so pressing Enter again goes forward and never lands on "เริ่มลุ้นใหม่" (step 0) by accident
  const keep = el.getAttribute('data-keep');
  if (keep) return `[data-keep="${CSS.escape(keep)}"]`;
  // a switch's data-to names where it goes next, so it flips on every save: skip it there (data-act and data-id find
  // the switch). Open/close-voting buttons keep it on purpose: focus does not stay on a button that now does the
  // opposite, so a second Enter cannot close voting. data-mode and data-dir tell apart buttons sharing act and id.
  const flips = el.getAttribute('role') === 'switch';
  const keys = ['data-act', 'data-id', 'data-cid', ...(flips ? [] : ['data-to']), 'data-mode', 'data-dir', 'data-i', 'data-bid', 'data-min', 'data-go-tab', 'data-focus'];
  const sel = keys.filter((k) => el.hasAttribute(k)).map((k) => `[${k}="${CSS.escape(el.getAttribute(k))}"]`).join('');
  if (sel) return el.tagName.toLowerCase() + sel;
  const box = el.tagName === 'SUMMARY' && el.parentElement.id;
  return box ? `#${CSS.escape(box)} > summary` : null;
}

/* ---------- first-run checklist: one line "3/4 · ต่อไป: …" that goes away when done ---------- */
// The server starts every event with this name; until it changes, step 1 is not done.
const DEFAULT_EVENT_NAME = 'งานเลี้ยงปีใหม่';
const SETUP_HIDDEN_KEY = 'cv_setup_hidden';
const REHEARSED_KEY = 'cv_rehearsed'; // set after "ล้างผลโหวตทั้งหมด" on this device

function setupSteps(st) {
  const mode = st.event.accessMode;
  const entry = mode === 'code'
    ? { done: st.codes.total + (st.mail.total || 0) + (st.desk?.handed || 0) > 0, text: 'สร้างรหัสสำหรับพิมพ์บัตร เพิ่มอีเมลที่จะส่งรหัส หรือเปิดจุดลงทะเบียนหน้างาน', now: `ตอนนี้ใช้ "รหัสโหวต" มีบัตร ${st.codes.total} ใบ` }
    : mode === 'name'
      ? { done: st.roster.count > 0, text: 'ใส่รายชื่อพนักงานที่มีสิทธิ์โหวต', now: `ตอนนี้ใช้ "กรอกชื่อ" มีรายชื่อ ${st.roster.count} คน` }
      : { done: true, text: 'ไม่ต้องเตรียมอะไร', now: 'ตอนนี้ใช้ "ไม่ต้องกรอกอะไร" กันโหวตซ้ำไม่ได้' };
  const ready = st.topics.filter((t) => t.contestants.length).length;
  let rehearsed = false;
  try { rehearsed = !!localStorage.getItem(REHEARSED_KEY); } catch { /* storage blocked */ }
  return [
    { done: st.event.name !== DEFAULT_EVENT_NAME, title: 'ตั้งชื่องาน', text: 'ชื่อนี้ขึ้นบนจอใหญ่และหน้าโหวตของทุกคน', now: `ตอนนี้: ${st.event.name}`, tab: 'settings', focus: 'ev-name' },
    { done: entry.done, title: 'เลือกวิธีเข้าโหวต', text: `เลือกก่อนมีคนโหวต (เปลี่ยนทีหลังต้องล้างผล) แล้ว${entry.text}`, now: entry.now, tab: 'settings', focus: 'mode-box' },
    { done: ready > 0, title: 'สร้างหัวข้อและเพิ่มผู้เข้าประกวด', text: 'แต่ละหัวข้อต้องมีผู้เข้าประกวดอย่างน้อย 1 คนถึงจะเปิดโหวตได้', now: `ตอนนี้มี ${st.topics.length} หัวข้อ พร้อมเปิด ${ready}`, tab: 'topics', focus: 'nt-title' },
    { done: rehearsed, title: 'ซ้อมก่อนเริ่มจริง', text: 'เปิดหน้าจอใหญ่ โหวตจากมือถือจริงสัก 2–3 เครื่อง แล้วกด "ล้างผลโหวตทั้งหมด" ในโซนอันตรายของแท็บตั้งค่างาน', now: 'ซ้อมและล้างผลแล้ว', tab: 'settings', focus: 'reset-box' },
  ];
}

function setupCard() {
  try { if (localStorage.getItem(SETUP_HIDDEN_KEY)) return ''; } catch { /* storage blocked: show it */ }
  const steps = setupSteps(A.st);
  const done = steps.filter((x) => x.done).length;
  if (done === steps.length) return '';
  const next = steps.find((x) => !x.done);
  const item = (x, i) => `<li class="step ${x.done ? 'done' : ''}">
      <span class="step-no" aria-hidden="true">${x.done ? icon('check') : i + 1}</span>
      <span class="step-body"><b>${x.title}${x.done ? '<span class="sr"> (เสร็จแล้ว)</span>' : ''}</b><span class="small muted">${x.done ? esc(x.now) : x.text}</span></span>
      ${x.done ? '' : `<button class="btn btn-sm" data-go-tab="${x.tab}" data-focus="${x.focus}">ไป${icon('chevronRight')}</button>`}</li>`;
  return `<section class="card setup-line" aria-label="เริ่มต้นใช้งาน">
    <div class="sl-main">
      <span class="sl-ring" style="--p:${(done / steps.length) * 100}%" aria-hidden="true"><b>${done}/${steps.length}</b></span>
      <span class="sl-t"><b>${done ? `เตรียมงานแล้ว ${done} จาก ${steps.length} ขั้น` : 'เริ่มต้นใช้งาน · 4 ขั้น'}</b>
        <span class="small muted">ต่อไป: ${esc(next.title)}</span></span>
      <button class="btn btn-sm sl-go" data-go-tab="${next.tab}" data-focus="${next.focus}">ไป${icon('chevronRight')}</button>
    </div>
    <div class="sl-bar" role="progressbar" aria-label="ความคืบหน้าการเตรียมงาน" aria-valuemin="0" aria-valuemax="${steps.length}" aria-valuenow="${done}"><span style="width:${(done / steps.length) * 100}%"></span></div>
    <details class="sl-all" id="sl-all" ${A.stepsOpen ? 'open' : ''}><summary>ดูทุกขั้น</summary>
      <ol class="steps">${steps.map(item).join('')}</ol>
      <div class="row end"><button class="btn btn-ghost btn-sm" data-act="hide-setup">ซ่อนรายการนี้</button></div>
    </details>
  </section>`;
}

const errBanner = (area) => (A.errors[area] ? `<div class="banner banner-error" role="alert">${icon('alert')}<span>${esc(A.errors[area])}</span></div>` : '');

/** run an API action from a button; error goes inline to `area` */
async function act(btn, area, fn, okMsg) {
  return busy(btn, async () => {
    try {
      const r = await fn();
      // a success clears every error banner on the page, not just this area's: old failures are no longer current
      A.errors = {};
      A.st = r && r.topics && r.event ? r : await api('GET', '/api/admin/state');
      if (okMsg) toast(okMsg);
      renderMain();
      return r;
    } catch (e) {
      if (e.status === 401) return renderLogin('หมดเวลาเข้าสู่ระบบ กรุณาเข้าใหม่');
      A.errors[area] = e.message; renderMain();
    }
  });
}

/* ---------- tab: topics ---------- */

/* the line under the topic title on the voting page: automatic ("เลือกได้สูงสุด 3 คน · แตะแถวเพื่อเลือก") unless
   the admin unticks "ใช้ข้อความอัตโนมัติ" and writes their own (topic.voteNote, public only while the topic is open).
   The text box shows only while the tick is off (CSS :has, no script). p: id prefix, t: the topic (none when new). */
function voteNoteField(p, t) {
  const own = !!t?.voteNoteOn;
  return `<div class="field vn-field">
      <label class="vn-auto"><input type="checkbox" id="${p}-vn-auto" name="voteNoteAuto" ${own ? '' : 'checked'}>ใช้ข้อความอัตโนมัติใต้ชื่อหัวข้อในหน้าโหวต</label>
      <p class="hint vn-auto-hint">แขกเห็น “เลือกได้สูงสุด … คน · แตะแถวเพื่อเลือก” · เอาติ๊กออกเพื่อเขียนข้อความเอง</p>
      <div class="vn-own"><label for="${p}-vn">ข้อความใต้ชื่อหัวข้อ (หน้าโหวต)</label>
        <textarea id="${p}-vn" name="voteNote" class="input" rows="2" maxlength="300" placeholder="เช่น เลือกชุดที่ชอบที่สุด ส่งได้ถึง 3 ทุ่ม">${esc(t?.voteNote || '')}</textarea>
        <p class="hint">แขกเห็นข้อความนี้แทนข้อความอัตโนมัติตอนหัวข้อเปิดโหวต · แถบล่างจอยังบอกว่าเลือกได้กี่คน</p></div></div>`;
}
const voteNoteBody = (v) => ({ voteNoteOn: !v.voteNoteAuto, voteNote: v.voteNote || '', entryNoteOn: !v.entryNoteAuto, entryNote: v.entryNote || '' });
/* the line on the landing page's "ยังไม่ได้ส่ง" card of a topic taking guest photos: automatic ("รูปเข้าประกวดทันที และ
   ขึ้น Live Score เมื่อเปิดโหวต") unless the admin unticks it and writes their own (topic.entryNote, one line) */
function entryNoteField(p, t) {
  const own = !!t?.entryNoteOn;
  return `<div class="field vn-field">
      <label class="vn-auto"><input type="checkbox" id="${p}-en-auto" name="entryNoteAuto" ${own ? '' : 'checked'}>ใช้ข้อความอัตโนมัติในการ์ดส่งรูป (หน้าแรก)</label>
      <p class="hint vn-auto-hint">การ์ด “ยังไม่ได้ส่ง” บอกเองว่ารูปจะขึ้นเมื่อไร เช่น “รูปเข้าประกวดทันที และขึ้น Live Score เมื่อเปิดโหวต” · เอาติ๊กออกเพื่อเขียนข้อความเอง</p>
      <div class="vn-own"><label for="${p}-en">ข้อความในการ์ดส่งรูป (หน้าแรก)</label>
        <input id="${p}-en" name="entryNote" class="input" maxlength="200" autocomplete="off" placeholder="เช่น ส่งรูปได้ถึง 2 ทุ่ม รูปขึ้นจอตอนเปิดโหวต" value="${esc(t?.entryNote || '')}">
        <p class="hint">แขกเห็นข้อความนี้ใต้ชื่อหัวข้อในการ์ด “ยังไม่ได้ส่ง” ตอนหัวข้อเปิดรับรูป</p></div></div>`;
}

function newTopicForm(folded) {
  const form = `<form class="panel" data-form="new-topic" novalidate>
      ${folded ? '' : '<h2>สร้างหัวข้อประกวด</h2>'}
      ${errBanner('new-topic')}
      <div class="grid-2">
        <div class="field"><label for="nt-title">ชื่อหัวข้อ</label><input id="nt-title" name="title" class="input" maxlength="120" placeholder="เช่น ชุดสวยสุด"></div>
        <div class="field"><label for="nt-max">แต่ละคนเลือกได้ (คน)</label><input id="nt-max" name="maxVotes" class="input" type="number" min="1" max="50" value="1" inputmode="numeric"></div>
      </div>
      <div class="field"><label for="nt-remark">หมายเหตุ (ไม่บังคับ)</label>
        <textarea id="nt-remark" name="remark" class="input" rows="2" maxlength="1000" placeholder="เช่น เกณฑ์การตัดสิน ใครเป็นคนดูแลหัวข้อนี้"></textarea>
        <p class="hint">เห็นเฉพาะในหน้าแอดมิน ไม่ขึ้นหน้าโหวตหรือจอใหญ่</p></div>
      ${voteNoteField('nt')}
      ${entryNoteField('nt')}
      <div class="row end"><button class="btn btn-primary">${icon('plus')}สร้างหัวข้อ</button></div>
    </form>`;
  if (!folded) return `<section class="card" id="new-topic-box">${form}</section>`;
  return `<details class="card new-topic" id="new-topic-box" ${A.newTopicOpen || A.errors['new-topic'] ? 'open' : ''}>
    <summary>${icon('plus')}สร้างหัวข้อประกวดใหม่</summary>${form}</details>`;
}

function tabTopics() {
  const ts = A.st.topics;
  if (!ts.length) {
    return newTopicForm(false) + entriesCard() + `
      <div class="card center-state">${icon('trophy')}<h2 style="font-size:var(--fs-18)">ยังไม่มีหัวข้อประกวด</h2>
        <p class="muted">สร้างหัวข้อแรกด้านบน เช่น “ชุดสวยสุด” แล้วเพิ่มผู้เข้าประกวด จากนั้นกดเปิดโหวต</p></div>`;
  }
  if (!WIDE.matches) return entriesCard() + ts.map((t, i) => topicCard(t, i, ts.length)).join('') + newTopicForm(true);
  // wide: the list on the left (opened topic left out), the opened topic or a hint on the right
  const cards = ts.map((t, i) => [t, topicCard(t, i, ts.length)]);
  const opened = cards.find(([t]) => topicOpen(t.id));
  return entriesCard() + `<div class="t-split">
    <div class="t-list">${cards.filter((c) => c !== opened).map((c) => c[1]).join('')}${newTopicForm(true)}</div>
    <div class="t-detail">${opened ? opened[1]
      : `<div class="t-pick-hint">${icon('chevronLeft')}<p>กดปุ่มลูกศรที่หัวข้อทางซ้าย เพื่อดูผู้เข้าประกวดและตั้งค่าของหัวข้อนั้นตรงนี้</p></div>`}</div>
  </div>`;
}

function driveNote(d) {
  if (!d) return 'ยังไม่ได้ตั้งค่า Google Drive (GDRIVE_KEY_FILE, GDRIVE_FOLDER_ID): รูปจาก Photo Booth บันทึกลงมือถือแขกอย่างเดียว';
  if (d.ok) return `รูปจาก Photo Booth และรูปประกวดชุดบันทึกไปโฟลเดอร์ “${esc(d.folderName)}” ใน Google Drive`;
  if (d.ok === false) return `Google Drive ยังใช้ไม่ได้: ${esc(d.error)}`;
  return 'กำลังตรวจการเชื่อมต่อ Google Drive…';
}

/* costume entries guests send from the photo page (/ → ส่งประกวดชุด) */
const ENTRY_BADGE = { pending: ['badge-draft', 'รอตรวจ'], approved: ['badge-open', 'อนุมัติแล้ว'], rejected: ['badge-closed', 'ไม่อนุมัติ'] };
const entryThumb = (src, label) => (src
  ? `<a class="rv-ph" href="${esc(src)}" target="_blank" rel="noopener" aria-label="เปิดรูป${label ? ' ' + label : ''}">${photoHtml({ photo: src, number: '?' }, 56)}</a>`
  : `<span class="rv-ph">${photoHtml({ number: '–' }, 56)}</span>`);

/** one row waiting for the admin: a new photo (อนุมัติ) or a change to an approved one (old → new, ใช้รูปใหม่) */
function reviewRow(e, t) {
  const ch = e.change;
  const closed = t && t.status === 'closed';
  const okBtn = (act, label) => `<button class="btn btn-ok" data-act="${act}" data-id="${e.id}" data-topic="${t ? t.id : ''}" ${ch && closed ? 'disabled aria-describedby="rv-why-' + e.id + '"' : ''}>${icon('check')}${label}</button>`;
  const noBtn = (act) => `<button class="btn btn-danger" data-act="${act}" data-id="${e.id}">${icon('x')}ไม่อนุมัติ</button>`;
  if (ch) {
    return `<li class="rv change">
      <span class="rv-pair">${entryThumb(e.photo, 'เดิม')}<span class="rv-arrow" aria-hidden="true">${icon('chevronRight')}</span>${entryThumb(ch.photo, 'ใหม่')}</span>
      <span class="rv-t"><span class="rv-tag change">ขอเปลี่ยนรูป</span><b>${esc(ch.name)}</b>
        <span class="small muted">${esc(ch.dept)}${ch.concept ? ' · ' + esc(ch.concept) : ''}</span>
        <span class="small muted">${closed ? `<span id="rv-why-${e.id}" class="text-danger">ปิดโหวตแล้ว เปลี่ยนรูปไม่ได้ · เปิดโหวตอีกครั้งก่อน หรือกดไม่อนุมัติ</span>` : 'ตอนนี้ยังขึ้นรูปเดิม · อนุมัติแล้วรูปใหม่แทนที่ คะแนนเดิมยังอยู่'}</span></span>
      <span class="rv-a">${okBtn('change-ok', 'ใช้รูปใหม่')}${noBtn('change-no')}</span></li>`;
  }
  return `<li class="rv">
    ${entryThumb(e.photo, esc(e.name))}
    <span class="rv-t"><span class="rv-tag">ส่งใหม่</span><b>${esc(e.name)}</b>
      <span class="small muted">${esc(e.dept)}${e.concept ? ' · ' + esc(e.concept) : ''}${e.createdAt ? ' · ' + ago(e.createdAt) : ''}</span></span>
    <span class="rv-a">${okBtn('entry-ok', 'อนุมัติ')}${noBtn('entry-no')}</span></li>`;
}
/** an entry already checked: shown folded under "ตรวจแล้ว" */
function doneRow(e) {
  const [cls, label] = ENTRY_BADGE[e.status] || ['badge-closed', e.status];
  return `<li class="rv done">${entryThumb(e.photo, esc(e.name))}
    <span class="rv-t"><b>${esc(e.name)}</b><span class="small muted">${esc(e.dept)}${e.concept ? ' · ' + esc(e.concept) : ''}</span>
      <span><span class="badge ${cls}">${label}</span>${e.change ? ' <span class="small muted">มีรูปใหม่รอตรวจด้านบน</span>' : e.status === 'approved' ? ' <span class="small muted">ลบได้ที่รายชื่อผู้เข้าประกวด</span>' : ''}</span></span></li>`;
}
/** what is waiting for the admin in a topic: new photos to approve and changes to approve */
const topicWaiting = (t) => (A.st.entries || []).filter((e) => e.topicId === t.id && (e.status === 'pending' || e.change));

/* entries from before per-topic photos that still need a topic; nothing shows when there are none */
function entriesCard() {
  const st = A.st, es = st.entries || [];
  const orphans = es.filter((e) => !st.topics.some((t) => t.id === e.topicId) && (e.status === 'pending'));
  if (!orphans.length && !A.errors.entries) return '';
  const topicOpts = st.topics.map((t) => `<option value="${t.id}"${t.id === A.entryTopic ? ' selected' : ''}>${esc(t.title)}</option>`).join('');
  return `<section class="card panel" id="entries">
    <h2>รูปจากแขกที่ยังไม่มีหัวข้อ (${orphans.length})</h2>
    ${errBanner('entries')}
    ${orphans.length ? `<div class="field"><label for="entry-topic">อนุมัติเข้าหัวข้อ</label>
      ${st.topics.length ? `<select id="entry-topic" class="input">${topicOpts}</select>` : '<p class="hint">สร้างหัวข้อประกวดก่อน จึงจะอนุมัติได้</p>'}</div>
      <ul class="rv-list">${orphans.map((e) => reviewRow(e, null)).join('')}</ul>` : ''}
  </section>`;
}

/* "รับรูปจากแขก" inside one topic card: an on/off switch, what happens to a new photo, then the photos waiting */
function intakeSection(t) {
  const en = t.entries || { open: false, mode: 'auto' }, on = !!en.open, auto = en.mode !== 'review';
  // the server turns intake off when voting closes and refuses to turn it on for a closed topic (409)
  const lockOff = t.status === 'closed' && !on;
  const es = (A.st.entries || []).filter((e) => e.topicId === t.id);
  const waiting = es.filter((e) => e.status === 'pending' || e.change);
  // checked = everything not pending; an approved entry with a new photo waiting is still approved (and also listed above)
  const rest = es.filter((e) => e.status !== 'pending');
  const nApproved = rest.filter((e) => e.status === 'approved').length, nRejected = rest.filter((e) => e.status === 'rejected').length;
  const where = t.status === 'open' ? 'ขึ้นหน้าโหวตและ Live Score ทันที' : t.status === 'closed' ? 'หัวข้อนี้ปิดโหวตแล้ว แขกจะยังไม่เห็นจนกว่าจะเปิดโหวตอีกครั้ง'
    : 'แขกจะเห็นเมื่อเปิดโหวตหัวข้อนี้ (หรือช่วงแนะนำตัวบนจอใหญ่)';
  return `<section class="intake${on ? ' on' : ''}${waiting.length ? ' has-work' : ''}" aria-labelledby="in-h-${t.id}">
    <div class="in-row"><span class="in-ic" aria-hidden="true">${icon('image')}</span>
      <span class="in-t"><b id="in-h-${t.id}">รับรูปจากแขก</b>
        <span class="small muted">${on ? 'เปิดรับอยู่ · แขกเห็นหัวข้อนี้ในปุ่ม “ส่งประกวดชุด” ที่หน้าแรก'
          : 'ปิดอยู่ · แขกส่งรูปใหม่เข้าหัวข้อนี้ไม่ได้ (คนที่ส่งแล้วยังแก้รูปได้จนกว่าจะปิดโหวต)'}</span></span>
      <button type="button" class="switch" role="switch" aria-checked="${on}" aria-labelledby="in-h-${t.id}" data-act="in-open" data-id="${t.id}" data-to="${on ? '0' : '1'}"${lockOff ? ` disabled aria-describedby="in-lock-${t.id}"` : ''}>
        <span aria-hidden="true">${on ? 'เปิดรับ' : 'ปิดอยู่'}</span><i aria-hidden="true"></i></button>
    </div>
    ${lockOff ? `<p class="hint in-lock" id="in-lock-${t.id}">${icon('lock')}<span>หัวข้อนี้ปิดโหวตแล้ว จึงเปิดรับรูปไม่ได้ · กด “เปิดโหวตอีกครั้ง” ก่อน แล้วค่อยเปิดรับรูป</span></p>` : ''}
    <div class="in-mode">
      <span class="label" id="in-mode-${t.id}">เมื่อแขกส่งรูป</span>
      <div class="seg2" role="group" aria-labelledby="in-mode-${t.id}">
        <button type="button" data-act="in-mode" data-id="${t.id}" data-mode="auto" aria-pressed="${auto}">${icon('play')}ขึ้นทันที</button>
        <button type="button" data-act="in-mode" data-id="${t.id}" data-mode="review" aria-pressed="${!auto}">${icon('eyeOff')}<span class="s-long">รอแอดมินอนุมัติ</span><span class="s-short">รออนุมัติ</span></button>
      </div>
      <p class="hint">${auto ? `รูปเป็นผู้เข้าประกวดในหัวข้อนี้ทันที: ${where} · รูปไม่เหมาะสมลบได้ที่เมนู ⋯ ของผู้เข้าประกวด`
        : 'รูปมารอตรวจด้านล่าง กดอนุมัติแล้วจึงเป็นผู้เข้าประกวดในหัวข้อนี้ · รูปที่แขกขอเปลี่ยนก็มารอตรวจที่นี่'}</p>
    </div>
    ${waiting.length ? `<div class="q-head"><b>รอตรวจ ${waiting.length}</b><span class="small muted">อนุมัติแล้วเป็นผู้เข้าประกวดทันที · ไม่อนุมัติแล้วแขกเห็นว่า “ไม่ผ่านการตรวจ”</span></div>
      <ul class="rv-list">${waiting.map((e) => reviewRow(e, t)).join('')}</ul>` : ''}
    ${rest.length ? `<details class="in-rest"><summary>ตรวจแล้ว ${rest.length} รูป (อนุมัติ ${nApproved} · ไม่อนุมัติ ${nRejected})</summary>
      <ul class="rv-list">${rest.map(doneRow).join('')}</ul></details>` : ''}
  </section>`;
}

/* "ให้แขกโหวต": off makes a special-points-only round (e.g. round two decided by garlands sold to guests). The topic
   still opens, closes, shows live and reveals; the server refuses new votes, and guests see the contestants and the
   "ข้อความถึงแขก" (topic.guestNote) instead of pick buttons. */
function guestVotingSection(t) {
  const on = t.guestVoting !== false;
  return `<section class="intake gv${on ? '' : ' gv-off'}" aria-labelledby="gv-h-${t.id}">
    <div class="in-row"><span class="in-ic" aria-hidden="true">${icon(on ? 'check' : 'gift')}</span>
      <span class="in-t"><b id="gv-h-${t.id}">ให้แขกโหวต</b>
        <span class="small muted">${on ? 'เปิดอยู่ · แขกกดโหวตหัวข้อนี้ได้ตอนเปิดโหวต'
          : `ปิดอยู่ · แข่งด้วยคะแนนพิเศษอย่างเดียว แขกเห็นผู้เข้าประกวดแต่กดโหวตไม่ได้${t.voters ? ` · โหวตที่แขกส่งไว้แล้ว ${nf(t.voters)} ใบยังนับรวม` : ''}`}</span></span>
      <button type="button" class="switch" role="switch" aria-checked="${on}" aria-labelledby="gv-h-${t.id}" data-act="gv" data-id="${t.id}" data-to="${on ? '0' : '1'}">
        <span aria-hidden="true">${on ? 'เปิด' : 'ปิดอยู่'}</span><i aria-hidden="true"></i></button>
    </div>
    ${on ? '' : `<div class="gv-note"><span class="label">ข้อความถึงแขก <span class="small muted">(ขึ้นหน้าโหวต)</span></span>
      ${t.guestNote ? `<p class="gv-text">${esc(t.guestNote)}</p>` : '<p class="small muted">ยังไม่มี · เช่น บอกว่าซื้อพวงมาลัยได้ที่ไหน ราคาเท่าไร</p>'}
      <button type="button" class="btn btn-sm" data-act="gv-note" data-id="${t.id}">${icon('pencil')}${t.guestNote ? 'แก้ข้อความ' : 'เขียนข้อความ'}</button></div>`}
  </section>`;
}
function guestNoteDialog(t) {
  formDialog('ข้อความถึงแขก', `
    <div class="field"><label for="gn-text">ขึ้นหน้าโหวตของหัวข้อ “${esc(t.title)}”</label>
      <textarea id="gn-text" name="guestNote" class="input" rows="4" maxlength="300" placeholder="เช่น ซื้อพวงมาลัยได้ที่โต๊ะหน้าเวที พวงละ 20 บาท = 1 คะแนน">${esc(t.guestNote || '')}</textarea>
      <p class="hint">แขกทุกคนเห็นข้อความนี้ตอนปิด “ให้แขกโหวต” · หมายเหตุหัวข้อยังเห็นเฉพาะแอดมินเหมือนเดิม</p></div>`,
  'บันทึกข้อความ', async (f) => {
    await api('PUT', `/api/admin/topics/${t.id}`, { guestNote: f.querySelector('#gn-text').value });
    toast('บันทึกข้อความถึงแขกแล้ว');
  });
}

/* closing time for an open topic: the server closes it on time and refuses late votes */
function deadlineRow(t) {
  const set = t.closesAt && t.closesAt > serverNow();
  return `<div class="deadline-row">
    <span class="dl-now">${icon('clock')}${set ? `ปิดอัตโนมัติ ${fmtClock(t.closesAt)} น. · เหลือ <b data-deadline="${t.closesAt}">${fmtLeft(t.closesAt - serverNow())}</b>` : 'ยังไม่ได้ตั้งเวลาปิดโหวต'}</span>
    <span class="dl-set">${[5, 10, 15, 30].map((m) => `<button class="btn btn-sm" data-act="close-in" data-id="${t.id}" data-min="${m}">ปิดใน ${m} นาที</button>`).join('')}
      <span class="dl-at"><input class="input dl-time" type="time" data-dl="${t.id}" value="${esc(A.dlDraft?.[t.id] || '')}" aria-label="เวลาปิดโหวต ${esc(t.title)}">
      <button class="btn btn-sm" data-act="close-at" data-id="${t.id}">ตั้งเวลา</button></span>
      ${set ? `<button class="btn btn-ghost btn-sm" data-act="close-clear" data-id="${t.id}">ยกเลิกเวลา</button>` : ''}</span>
  </div>`;
}

const C_LIMIT = 8; // contestants shown before "ดูทั้งหมด"
function topicCard(t, i, n) {
  const open = topicOpen(t.id);
  const wide = open && WIDE.matches; // wide: switches in one column, contestants in the other
  const waiting = topicWaiting(t).length;
  const nC = t.contestants.length;
  const timed = t.status === 'open' && t.closesAt && t.closesAt > serverNow();
  const badges = [
    statusBadge(t.status),
    t.guestVoting === false ? `<span class="badge badge-bonus">${icon('gift')}คะแนนพิเศษอย่างเดียว</span>` : '',
    timed ? `<span class="badge badge-time">${icon('clock')}ปิด ${fmtClock(t.closesAt)} · เหลือ <b data-deadline="${t.closesAt}">${fmtLeft(t.closesAt - serverNow())}</b></span>` : '',
    t.entries?.open ? `<span class="badge badge-intake"><i class="dot" aria-hidden="true"></i>รับรูปอยู่${waiting ? ` · <b>รอตรวจ ${waiting}</b>` : ''}</span>`
      : waiting ? `<span class="badge badge-intake">รอตรวจ ${waiting}</span>` : '<span class="badge badge-closed">ไม่รับรูป</span>',
  ].join('');
  // a special-points-only round has no turnout to show: say where its score comes from instead
  const voted = t.guestVoting === false ? (t.voters ? `โหวตที่แขกส่งไว้แล้ว ${nf(t.voters)} ใบยังนับรวม` : 'แขกไม่โหวต นับคะแนนพิเศษ')
    : `โหวตแล้ว ${nf(t.voters)} คน`;
  const meta = nC ? `${t.guestVoting === false ? '' : `เลือกได้ ${t.maxVotes} คน · `}ผู้เข้าประกวด ${nC} · ${voted}`
    : 'ผู้เข้าประกวด 0 · เพิ่มอย่างน้อย 1 คนก่อนเปิดโหวต';
  const act1 = t.status === 'open'
    ? `<button class="btn t-main-btn" data-act="status" data-id="${t.id}" data-to="closed">${icon('lock')}ปิดโหวต</button>`
    : `<button class="btn btn-primary t-main-btn" data-act="status" data-id="${t.id}" data-to="open" ${nC ? '' : `disabled aria-describedby="t-meta-${t.id}"`}>${t.status === 'closed' ? 'เปิดโหวตอีกครั้ง' : 'เปิดโหวต'}</button>`;
  const shown = A.showAll.has(t.id) ? t.contestants : t.contestants.slice(0, C_LIMIT);
  const others = A.st.topics.some((x) => x.id !== t.id && x.contestants.length);
  return `<section class="card topic-card${open ? ' is-open' : ''}" aria-labelledby="t-h-${t.id}">
    <div class="t-head">
      <div class="t-title"><h2 id="t-h-${t.id}">${esc(t.title)}</h2>
        <span class="meta">${badges}</span>
        <span class="small muted" id="t-meta-${t.id}">${meta}</span>
        ${t.remark ? `<p class="t-remark" title="หมายเหตุ เห็นเฉพาะแอดมิน">${esc(t.remark)}</p>` : ''}
        ${t.voteNoteOn && t.guestVoting !== false ? `<p class="t-remark t-vnote" title="ข้อความใต้ชื่อหัวข้อ แขกเห็นในหน้าโหวต">${icon('pencil')}หน้าโหวต: ${esc(t.voteNote)}</p>` : ''}
        ${t.entryNoteOn ? `<p class="t-remark t-vnote" title="ข้อความในการ์ดส่งรูป แขกเห็นในหน้าแรก">${icon('pencil')}การ์ดส่งรูป: ${esc(t.entryNote)}</p>` : ''}</div>
      <div class="t-main">${act1}
        <button class="btn btn-ghost icon-btn" data-act="toggle" data-id="${t.id}" aria-expanded="${open}" aria-controls="t-body-${t.id}" aria-label="${open ? 'ย่อ' : 'ดูรายละเอียด'} ${esc(t.title)}">${icon(open ? 'chevronUp' : 'chevronDown')}</button></div>
    </div>
    ${A.errors['t-' + t.id] ? `<div class="t-err">${errBanner('t-' + t.id)}</div>` : ''}
    ${open ? `<div class="t-body" id="t-body-${t.id}">
      ${t.status === 'open' ? deadlineRow(t) : ''}
      ${wide ? '<div class="t-cols"><div class="t-sw">' : ''}
      ${guestVotingSection(t)}
      ${intakeSection(t)}
      ${wide ? '</div><div class="t-people">' : ''}
      <div class="sub-h"><h3>ผู้เข้าประกวด (${nC})</h3>
        <button class="btn btn-primary btn-sm" data-act="add-c" data-id="${t.id}">${icon('plus')}เพิ่ม</button>
        ${others ? `<button class="btn btn-sm" data-act="copy-c" data-id="${t.id}">${icon('users')}ดึงจากหัวข้ออื่น</button>` : ''}</div>
      ${nC ? `<ul class="c-list">${shown.map((c) => {
        const bonus = t.results.find((r) => r.id === c.id)?.bonus || 0;
        return `<li class="c-row">
        ${c.photo ? `<button type="button" class="c-zoom" data-act="zoom-c" data-id="${t.id}" data-cid="${c.id}" aria-label="ดูรูปใหญ่ หมายเลข ${esc(c.number)} ${esc(c.name)}">${photoHtml(c, 44)}<span class="zi" aria-hidden="true">${icon('expand')}</span></button>` : `<span class="c-ph" aria-hidden="true">${icon('users')}</span>`}<span class="nm"><span class="no">${esc(c.number)}</span>${esc(c.name)}${bonus ? ` <span class="bonus-chip" title="คะแนนพิเศษ">+${nf(bonus)}</span>` : ''}</span>
        <button class="btn btn-sm bonus-btn" data-act="bonus-c" data-id="${t.id}" data-cid="${c.id}" aria-label="คะแนนพิเศษ ${esc(c.name)}">${icon('gift')}<span class="hide-sm" aria-hidden="true">คะแนนพิเศษ</span></button>
        <button class="btn btn-ghost icon-btn" data-act="c-menu" data-id="${t.id}" data-cid="${c.id}" aria-haspopup="menu" aria-expanded="false" aria-label="ตัวเลือกเพิ่มเติม ${esc(c.name)}">${icon('dots')}</button>
      </li>`;
      }).join('')}</ul>
      ${nC > shown.length ? `<p class="small muted">+ อีก ${nC - shown.length} คน · <button class="linkbtn" data-act="show-all" data-id="${t.id}">ดูทั้งหมด</button></p>` : ''}`
        : '<p class="muted small">ยังไม่มีผู้เข้าประกวด เพิ่มอย่างน้อย 1 คนก่อนเปิดโหวต</p>'}
      ${wide ? '</div></div>' : ''}
      <div class="t-manage"><span class="small muted">จัดการหัวข้อ</span><span class="spacer"></span>
        <button class="btn btn-ghost icon-btn" data-act="move" data-dir="up" data-id="${t.id}" ${i === 0 ? 'disabled' : ''} aria-label="เลื่อนหัวข้อ ${esc(t.title)} ขึ้น">${icon('chevronUp')}</button>
        <button class="btn btn-ghost icon-btn" data-act="move" data-dir="down" data-id="${t.id}" ${i === n - 1 ? 'disabled' : ''} aria-label="เลื่อนหัวข้อ ${esc(t.title)} ลง">${icon('chevronDown')}</button>
        <button class="btn btn-sm" data-act="edit-t" data-id="${t.id}" aria-label="แก้ไขหัวข้อ ${esc(t.title)}">${icon('pencil')}แก้ไข</button>
        <button class="btn btn-danger btn-sm" data-act="del-t" data-id="${t.id}" aria-label="ลบหัวข้อ ${esc(t.title)}">${icon('trash')}ลบหัวข้อ</button>
      </div></div>` : ''}
  </section>`;
}

/* a small menu under a button (⋯ on a contestant): Esc or a click outside closes it */
function openMenu(btn, items) {
  closeMenu();
  const m = document.createElement('div');
  m.className = 'cmenu'; m.setAttribute('role', 'menu');
  m.innerHTML = items.map((x, i) => `<button type="button" role="menuitem" class="${x.danger ? 'is-danger' : ''}" data-i="${i}">${icon(x.icon)}${esc(x.label)}</button>`).join('');
  const host = btn.closest('.c-row') || btn.parentElement;
  host.append(m);
  btn.setAttribute('aria-expanded', 'true');
  // near the bottom (or above the phone tab bar) the menu opens upwards; if it still does not fit, scroll it into view
  const bar = document.querySelector('.tabbar');
  const barTop = bar && getComputedStyle(bar).display !== 'none' ? bar.getBoundingClientRect().top : window.innerHeight;
  const room = Math.min(barTop, window.innerHeight) - 8;
  const head = document.querySelector('.a-top');
  const headBottom = head && getComputedStyle(head).position === 'sticky' ? head.getBoundingClientRect().bottom : 0;
  let r = m.getBoundingClientRect();
  if (r.bottom > room && host.getBoundingClientRect().top - r.height > headBottom + 8) { m.classList.add('up'); r = m.getBoundingClientRect(); }
  if (r.bottom > room || r.top < headBottom) m.scrollIntoView({ block: 'nearest' });
  const all = [...m.querySelectorAll('[role=menuitem]')];
  all[0].focus({ preventScroll: true });
  const done = (back = true) => { closeMenu(); if (back && btn.isConnected) btn.focus(); };
  m.addEventListener('click', (e) => { const b = e.target.closest('[data-i]'); if (!b) return; const it = items[Number(b.dataset.i)]; done(true); it.run(); });
  m.addEventListener('keydown', (e) => {
    const k = all.indexOf(document.activeElement);
    if (e.key === 'Escape') { e.preventDefault(); done(); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); all[(k + 1) % all.length].focus(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); all[(k - 1 + all.length) % all.length].focus(); }
    else if (e.key === 'Tab') done(false);
  });
  A.menu = { el: m, btn };
  setTimeout(() => document.addEventListener('click', outside), 0);
}
function outside(e) { if (A.menu && !A.menu.el.contains(e.target)) closeMenu(); }
function closeMenu() {
  document.removeEventListener('click', outside);
  if (!A.menu) return;
  A.menu.el.remove(); A.menu.btn.setAttribute('aria-expanded', 'false'); A.menu = null;
  if (A.pending) { A.pending = false; setTimeout(scheduleRender, 0); }
}

/* ---------- tab: big screen ---------- */

/** turnout line on the big-screen tab; a special-points-only round has no guest turnout to show */
const screenVoted = (t) => (t.guestVoting === false
  ? `รอบคะแนนพิเศษ${t.voters ? ` · โหวตที่แขกส่งไว้แล้ว ${nf(t.voters)} ใบยังนับรวม` : ''}`
  : `โหวตแล้ว ${nf(t.voters)} คน`);

/** a small dark picture of what the big screen shows now */
function screenPreview(t, s) {
  const lobby = (note) => `<div class="pv-c">${icon('qr', 'pv-qr')}<b>${esc(A.st.event.name)}</b><span>${note}</span></div>`;
  let body;
  if (!t) body = lobby('หน้ารวม · QR สำหรับเข้าโหวต');
  else if (t.status === 'draft' && s.mode !== 'intro') body = lobby('หัวข้อนี้ยังไม่เปิดโหวต จอจึงแสดงหน้ารวม');
  else if (s.mode === 'intro') {
    const n = t.contestants.length, i = Math.min(s.introIndex || 0, n - 1), c = t.contestants[i];
    body = c ? `<div class="pv-intro">${photoHtml(c, 64)}<span><span class="pv-k">แนะนำตัว · คนที่ ${i + 1}/${n}</span><b>${esc(c.number)} ${esc(c.name)}</b></span></div>` : lobby('ยังไม่มีผู้เข้าประกวด');
  } else if (s.mode === 'hidden') {
    body = `<div class="pv-c">${icon('eyeOff', 'pv-qr')}<b>${esc(t.title)}</b><span>ซ่อนคะแนน · ${screenVoted(t)}</span></div>`;
  } else if (s.mode === 'live') {
    const top = t.results.slice(0, 3), max = Math.max(1, ...t.results.map((r) => r.total));
    body = `<div class="pv-live"><b>${esc(t.title)}</b>${top.map((r) => `<span class="pv-r"><span class="pv-nm">${esc(r.number)} ${esc(r.name)}</span><span class="pv-bar"><i style="width:${(r.total / max) * 100}%"></i></span><b>${nf(r.total)}</b></span>`).join('')}</div>`;
  } else {
    body = `<div class="pv-c">${icon('trophy', 'pv-qr')}<b>${esc(t.title)}</b><span>${s.revealStep ? `ประกาศผล · เปิดถึงอันดับ ${4 - s.revealStep}` : t.guestVoting === false ? 'ผลกำลังจะประกาศ…' : 'ผลโหวตกำลังจะประกาศ…'}</span></div>`;
  }
  return `<div class="scr-prev" role="img" aria-label="ภาพจำลองจอใหญ่ตอนนี้: ${esc(screenNow().topic)} · ${esc(screenNow().mode)}"><span class="pv-live-tag"><i class="dot"></i>จอตอนนี้</span>${body}</div>`;
}

function tabScreen() {
  const s = A.st.screen;
  const t = findT(s.topicId);
  const opts = `<option value="">หน้ารวม: QR + ชื่องาน</option>` + A.st.topics.map((x) => `<option value="${x.id}" ${s.topicId === x.id ? 'selected' : ''}>${esc(x.title)} · ${STATUS_TH[x.status]}</option>`).join('');
  return `<section class="card panel scr" aria-label="ควบคุมจอใหญ่">
      <div class="scr-grid">
        ${screenPreview(t, s)}
        <div class="scr-pick">
          <div class="field"><label for="screen-topic">หัวข้อบนจอ</label><select id="screen-topic" class="input">${opts}</select></div>
          <div class="row"><a class="btn btn-sm" href="/screen" target="_blank" rel="noopener">${icon('monitor')}เปิดหน้าจอใหญ่</a></div>
          <p class="hint">เปิดลิงก์นี้บนเครื่องที่ต่อโปรเจกเตอร์ แล้วกด F ให้เต็มจอ ควบคุมจากหน้านี้ได้เลย (ใช้มือถือก็ได้)</p>
        </div>
      </div>
      ${errBanner('screen')}
      ${t ? modeSteps(t, s) + `<div class="scr-ctl">${modeControls(t, s)}</div>` : '<p class="hint">เลือกหัวข้อด้านบน แล้วกดขั้นตอนตามลำดับ: แนะนำตัว → ซ่อนคะแนน → คะแนนสด → ประกาศผล</p>'}
      ${cheerLine()}
    </section>
    ${cheerCard()}`;
}

/** the 4 modes as ordered steps; a step that cannot be used yet says why */
function modeSteps(t, s) {
  const draft = t.status === 'draft';
  const steps = [
    ['intro', 'แนะนำตัว', 'โชว์ทีละคน', t.contestants.length ? '' : 'เพิ่มผู้เข้าประกวดก่อน'],
    ['hidden', 'ซ่อนคะแนน', 'โหวตได้ ไม่เห็นคะแนน', draft ? 'เปิดโหวตก่อน' : ''],
    ['live', 'คะแนนสด', 'กราฟขยับตามโหวต', draft ? 'เปิดโหวตก่อน' : ''],
    // a special-points-only round (guest voting off) is a "round", as on the big screen: ปิดรอบ, not ปิดโหวต
    ['reveal', 'ประกาศผล', 'เปิดทีละอันดับ', t.status === 'closed' ? '' : t.guestVoting === false ? 'ปิดรอบก่อน' : 'ปิดโหวตก่อน'],
  ];
  return `<ol class="msteps" aria-label="สิ่งที่จอแสดง (เรียงตามลำดับงาน)">${steps.map(([k, label, sub, why], i) => {
    const on = s.mode === k && !why;
    return `<li><button type="button" class="mstep${why ? ' is-blocked' : ''}" data-act="mode" data-mode="${k}" aria-pressed="${on}" ${why ? 'disabled' : ''}>
      <span class="ms-no" aria-hidden="true">${i + 1}</span><span class="ms-t"><b>${label}</b><span class="ms-sub">${why || sub}</span></span></button></li>`;
  }).join('')}</ol>`;
}

function modeControls(t, s) {
  const draft = t.status === 'draft';
  if (s.mode === 'intro' && t.contestants.length) return introControls(t, s);
  if (s.mode === 'reveal' && t.status === 'closed') return revealControls(t, s);
  if (draft) return `<div class="banner banner-warning">${icon('alert')}<span>หัวข้อนี้ยังไม่เปิดโหวต จอใหญ่จึงแสดงหน้ารวม (QR + ชื่องาน) อยู่ ตอนนี้ใช้ได้แค่ <b>แนะนำตัว</b></span></div>
    <div class="row"><button class="btn btn-primary" data-act="status" data-id="${t.id}" data-to="open">เปิดโหวตหัวข้อนี้</button></div>`;
  const round = t.guestVoting === false;
  if (t.status === 'open') return `<div class="row"><p class="hint spacer">${statusBadge(t.status)} ${screenVoted(t)} · ${round ? 'ประกาศผลได้หลังปิดรอบ' : 'ประกาศผลได้หลังปิดโหวต'}</p>
    <button class="btn btn-sm" data-act="status" data-id="${t.id}" data-to="closed">${icon('lock')}${round ? 'ปิดรอบนี้' : 'ปิดโหวตหัวข้อนี้'}</button></div>`;
  return `<p class="hint">${statusBadge(t.status)} ${screenVoted(t)} · กด “ประกาศผล” เพื่อเปิดทีละอันดับ</p>`;
}

function introControls(t, s) {
  const n = t.contestants.length;
  const i = Math.min(s.introIndex || 0, n - 1);
  const nx = t.contestants[i + 1];
  const last = i === n - 1;
  const dots = n <= 24 ? `<span class="ic-dots" aria-hidden="true">${t.contestants.map((_, k) => `<i class="${k <= i ? 'on' : ''}"></i>`).join('')}</span>` : '';
  return `<div class="intro-ctl">
    <div class="ic-head"><b aria-live="polite">คนที่ ${i + 1} จาก ${n}</b>${dots}</div>
    <div class="ic-btns">
      <button class="btn ic-prev" data-act="intro" data-i="${i - 1}" ${i > 0 ? '' : 'disabled'} aria-label="ก่อนหน้า">${icon('chevronLeft')}<span class="hide-sm" aria-hidden="true">ก่อนหน้า</span></button>
      ${last ? `<p class="ic-done">แนะนำครบแล้ว${t.status === 'draft' ? ' เปิดโหวตได้เลย' : ''}</p>
        ${t.status === 'draft' ? `<button class="btn btn-primary" data-act="status" data-id="${t.id}" data-to="open">เปิดโหวต</button>` : ''}`
        : `<button class="btn btn-primary ic-next" data-keep="ic-next" data-act="intro" data-i="${i + 1}"><span class="ic-nx">ถัดไป: ${esc(nx.number)} ${esc(nx.name)}</span>${icon('chevronRight')}</button>`}
    </div></div>`;
}

function revealControls(t, s) {
  const step = s.revealStep;
  const labels = ['เปิดอันดับ 3', 'เปิดอันดับ 2', 'เปิดอันดับ 1'];
  const top = t.results.filter((r) => r.total > 0);
  const levels = [...new Set(top.map((r) => r.total))].slice(0, 3);
  const preview = levels.map((v, i) => `<li><b>อันดับ ${i + 1}</b> · ${top.filter((r) => r.total === v).map((r) => esc(r.number + ' ' + r.name)).join(', ')} (${v} คะแนน)</li>`).join('');
  return `<div class="intro-ctl">
    <div class="ic-head"><b aria-live="polite">${step === 0 ? `จอขึ้น “${t.guestVoting === false ? 'ผลกำลังจะประกาศ…' : 'ผลโหวตกำลังจะประกาศ…'}”` : step === 3 ? 'เปิดครบทั้ง 3 อันดับแล้ว' : `เปิดถึงอันดับ ${4 - step} แล้ว`}</b>
      <span class="ic-dots" aria-hidden="true">${[1, 2, 3].map((k) => `<i class="${k <= step ? 'on' : ''}"></i>`).join('')}</span></div>
    <div class="ic-btns">
      ${step > 0 ? `<button class="btn ic-prev" data-act="step" data-step="0" aria-label="เริ่มลุ้นใหม่">${icon('refresh')}<span class="hide-sm" aria-hidden="true">เริ่มลุ้นใหม่</span></button>` : ''}
      ${step < 3 ? `<button class="btn btn-primary ic-next" data-keep="ic-next" data-act="step" data-step="${step + 1}"><span class="ic-nx">${labels[step]}</span>${icon('chevronRight')}</button>` : ''}
    </div>
    <details><summary class="small muted">ดูผลล่วงหน้า (เฉพาะแอดมิน)</summary>
      ${preview ? `<ol class="rv-preview">${preview}</ol>` : '<p class="small muted">ยังไม่มีใครได้คะแนน</p>'}
    </details></div>`;
}

/* cheers in one line under the controls; the full list and settings fold below */
function cheerLine() {
  const c = A.st.cheer, on = A.st.screen.mode === 'intro' && !!findT(A.st.screen.topicId);
  const last = c.recent.find((r) => !r.hidden);
  return `<div class="cheer-line">${icon('message')}
    <span class="cl-t"><b>${on ? 'เชียร์เปิดอยู่' : 'เชียร์ปิดอยู่'}</b> <span class="muted">· ${on ? `${c.recent.length} ข้อความ${last ? ` · ล่าสุด “${esc(last.v)}”` : ''}` : 'เปิดเองเมื่อจออยู่โหมดแนะนำตัว'}</span></span>
    ${last ? `<button class="btn btn-sm" data-act="cheer-hide" data-id="${last.id}">${icon('eyeOff')}ซ่อนล่าสุด</button>` : ''}
    <button class="btn btn-ghost btn-sm" data-act="cheer-clear">ล้างจอ</button></div>`;
}

/* cheers: what phones send to float over the big screen. Messages are not kept: the list below is
   only what the server still holds in memory (gone on restart). */
function cheerCard() {
  const c = A.st.cheer;
  const hm = (ms) => new Date(ms).toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const rows = c.recent.map((r) => `<li class="cheer-row ${r.hidden ? 'is-hidden' : ''}">
      <span class="small muted">${hm(r.at)}</span><span class="cheer-v">${esc(r.v)}</span>
      <span class="row">${r.hidden ? '<span class="badge badge-draft">ซ่อนแล้ว</span>' : `<button class="btn btn-sm" data-act="cheer-hide" data-id="${r.id}">${icon('eyeOff')}ซ่อน</button>`}
      ${r.muted ? '<span class="badge badge-closed">บล็อกแล้ว</span>' : `<button class="btn btn-sm btn-ghost" data-act="cheer-mute" data-id="${r.id}">บล็อกคนส่ง</button>`}</span></li>`).join('');
  return `<details class="card fold" id="cheer-box" ${A.cheerOpen || A.errors.cheer ? 'open' : ''}>
    <summary>${icon('message')}<span class="spacer">จัดการเชียร์จากมือถือ</span><span class="small muted">emoji ${c.emoji ? 'เปิด' : 'ปิด'} · ข้อความ ${c.text ? 'เปิด' : 'ปิด'}</span></summary>
    <div class="panel">
    <p class="hint">ระหว่างจอใหญ่อยู่โหมด <b>แนะนำตัว</b> คนโหวตจะเห็นปุ่ม "เชียร์ขึ้นจอ" กด emoji หรือพิมพ์ข้อความสั้น ๆ ให้ลอยผ่านจอ ขึ้นทันทีโดยไม่แสดงชื่อ ไม่ได้บันทึกเก็บไว้ (รีสตาร์ตเซิร์ฟเวอร์แล้วรายการด้านล่างหายหมด) · โหมดอื่นปุ่มจะหายไปเอง</p>
    ${errBanner('cheer')}
    <div class="seg" role="group" aria-label="เปิดปิดการเชียร์">
      <button class="btn" data-act="cheer-set" data-k="emoji" aria-pressed="${c.emoji}">emoji: ${c.emoji ? 'เปิด' : 'ปิด'}</button>
      <button class="btn" data-act="cheer-set" data-k="text" aria-pressed="${c.text}">ข้อความ: ${c.text ? 'เปิด' : 'ปิด'}</button>
    </div>
    <h3 class="small">ข้อความล่าสุด</h3>
    ${rows ? `<ul class="cheer-list">${rows}</ul>` : '<p class="small muted">ยังไม่มีข้อความ</p>'}
    ${c.muted ? `<div class="row"><p class="hint spacer">บล็อกไว้ ${c.muted} คน ข้อความของคนที่ถูกบล็อกไม่ขึ้นจอ (เจ้าตัวไม่รู้)</p><button class="btn btn-sm" data-act="cheer-unmute">ปลดบล็อกทั้งหมด</button></div>` : ''}
    <div class="field"><label for="cheer-words">คำที่ไม่ให้ขึ้นจอ (คั่นด้วยจุลภาคหรือขึ้นบรรทัดใหม่)</label>
      <textarea id="cheer-words" class="input" rows="3">${esc(c.words)}</textarea>
      <p class="hint">มีคำหยาบพื้นฐานกันไว้ให้แล้ว และลิงก์ส่งขึ้นจอไม่ได้ ใส่ชื่อเล่นหรือคำที่ไม่อยากให้ขึ้นเพิ่มได้</p></div>
    <div class="row end"><button class="btn btn-sm" data-act="cheer-words">บันทึกคำ</button></div>
    </div>
  </details>`;
}

/* ---------- tab: results ---------- */

/** who may vote: cards + desk + email in code mode, the list in name mode; open mode has no number */
function eligibleCount(st) {
  if (st.event.accessMode === 'code') return st.codes.total + (st.desk?.codes || 0) + (st.mail.total || 0);
  if (st.event.accessMode === 'name') return st.roster.count;
  return 0;
}

function tabResults() {
  const ts = A.st.topics;
  if (!ts.length) return `<div class="card center-state">${icon('chart')}<p class="muted">ยังไม่มีหัวข้อประกวด สร้างได้ที่แท็บ “หัวข้อประกวด”</p></div>`;
  if (!findT(A.resTopic)) A.resTopic = (findT(A.st.screen.topicId) || ts.find((t) => t.status === 'open') || ts[0]).id;
  const t = findT(A.resTopic);
  const head = `<section class="card panel res-head"><div class="row"><h2 class="spacer">ผลโหวต</h2>
      <a class="btn btn-primary btn-sm" href="/api/admin/results.csv" download>${icon('download')}CSV ทุกหัวข้อ</a></div>
    <div class="chips res-chips" role="group" aria-label="เลือกหัวข้อ">${ts.map((x) => `<button class="chip" data-act="res-topic" data-id="${x.id}" aria-pressed="${x.id === t.id}" title="${esc(x.title)}">${esc(x.title)}</button>`).join('')}</div>
    ${A.st.event.accessMode === 'open' ? `<div class="banner banner-warning">${icon('alert')}<span>${OPEN_WARNING}</span></div>` : ''}</section>`;
  const max = Math.max(1, ...t.results.map((r) => r.total));
  const anyBonus = t.results.some((r) => r.bonus > 0);
  const all = eligibleCount(A.st);
  const pct = all ? Math.min(100, Math.round((t.voters / all) * 100)) : 0;
  const gvOff = t.guestVoting === false; // special points only: no turnout, as guests cannot vote
  const turnout = gvOff
    ? `<p class="turnout to-gv"><span class="badge badge-bonus">${icon('gift')}คะแนนพิเศษอย่างเดียว</span><span>แขกกดโหวตไม่ได้${t.voters ? ` · โหวตที่แขกส่งไว้แล้ว <b>${nf(t.voters)}</b> ใบยังนับรวม` : ''}</span></p>`
    : all
    ? `<div class="turnout"><span>โหวตแล้ว <b>${nf(t.voters)}</b> จาก ${nf(all)} คน</span>
        <span class="to-bar" role="progressbar" aria-label="สัดส่วนคนที่โหวตแล้ว" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}"><i style="width:${pct}%"></i></span><b class="to-pct">${pct}%</b></div>`
    : `<p class="turnout"><span>โหวตแล้ว <b>${nf(t.voters)}</b> คน</span></p>`;
  const rows = t.results.map((r) => {
    const top = r.total > 0 && r.rank <= 3 ? ` top top${r.rank}` : '';
    return `<li class="rk${top}${r.bonus ? '' : ' nb'}">
      <span class="rk-no">${r.total ? r.rank : '–'}<span class="sr">${r.total ? ' (อันดับ)' : ' ยังไม่มีคะแนน'}</span></span>
      ${r.photo ? photoHtml(r, 40) : `<span class="c-ph" aria-hidden="true">${icon('users')}</span>`}
      <span class="rk-main"><span class="rk-nm"><b class="no">${esc(r.number)}</b> ${esc(r.name)}</span>
        <span class="rbar" aria-hidden="true"><span style="width:${(r.total / max) * 100}%"></span></span></span>
      <span class="rk-sc"><b>${nf(r.total)}</b><span class="small muted">${r.bonus ? (gvOff && !r.votes ? 'คะแนนพิเศษ' : `${nf(r.votes)} + พิเศษ ${nf(r.bonus)}`) : gvOff && !r.votes ? 'คะแนน' : 'โหวต'}</span></span></li>`;
  }).join('');
  return head + `<section class="card panel res-rank" aria-labelledby="res-h">
    <div class="row"><h2 class="spacer" id="res-h">${esc(t.title)}</h2>${statusBadge(t.status)}</div>
    ${turnout}
    ${t.results.length ? `<ol class="rk-list">${rows}</ol>` : '<p class="muted small">ยังไม่มีผู้เข้าประกวด</p>'}
    <p class="hint">${gvOff ? 'อัปเดตสดทุกครั้งที่เพิ่มหรือลบคะแนนพิเศษ' : 'อัปเดตสดทุกครั้งที่มีคนโหวต'}${anyBonus && (!gvOff || t.voters) ? ' · อันดับคิดจากคะแนนรวม = โหวต + คะแนนพิเศษ' : ''} · ผลนี้เห็นเฉพาะแอดมิน · ไฟล์ CSV เปิดใน Excel ได้ภาษาไทยไม่เพี้ยน</p>
  </section>`;
}

/* ---------- tab: settings ---------- */
// Rows grouped "ก่อนงาน" / "ระหว่างงาน": each shows its current value and a badge and opens in place.
// Destructive actions sit together in the red "โซนอันตราย" at the bottom.

const SB = {
  ready: '<span class="badge badge-open">พร้อม</span>',
  need: '<span class="badge badge-draft">ต้องตั้ง</span>',
  lock: () => `<span class="badge badge-closed">${icon('lock')}ล็อก</span>`,
  opt: '<span class="badge badge-closed">ไม่บังคับ</span>',
  fail: (n) => `<span class="badge badge-failed">ไม่สำเร็จ ${nf(n)}</span>`,
};
/** one settings row: summary line with the current value and a badge; the body opens in place */
function srow(id, ic, title, value, badge, body, area) {
  const open = A.setOpen.has(id) || (area && A.errors[area]);
  return `<details class="srow" id="${id}" data-srow ${open ? 'open' : ''}>
    <summary><span class="sr-ic" aria-hidden="true">${icon(ic)}</span><span class="sr-t"><b>${title}</b><span class="sr-v">${value}</span></span>
      ${badge || ''}<span class="sr-chev" aria-hidden="true">${icon('chevronDown')}</span></summary>
    <div class="sr-body">${body}</div></details>`;
}

function tabSettings() {
  const st = A.st;
  const locked = st.ballotCount > 0;
  const mode = st.event.accessMode;
  if (mode === 'code' && (!A.mail || A.mail.rev !== st.mail.rev)) loadMail();
  if (mode === 'name' && A.rosterText === undefined) loadRoster();
  const m = st.mail;
  const ds = st.event.departments || [];
  const bt = st.bonusTypes || [];
  const d = st.drive;
  const before = [
    srow('set-event', 'pencil', 'ข้อมูลงาน', `${esc(st.event.name)} · QR พาไป ${esc(st.voteUrl)}`,
      st.event.name === DEFAULT_EVENT_NAME ? SB.need : SB.ready, eventBody(st), 'event'),
    srow('mode-box', 'key', 'วิธีเข้าโหวต', `${MODE_TEXT[mode][0]}${locked ? ` · ล็อกแล้วเพราะมีโหวต ${nf(st.ballotCount)} รายการ` : ''}`,
      locked ? SB.lock() : SB.ready, modeBody(st, locked), 'mode'),
    mode === 'code' ? srow('set-codes', 'qr', 'รหัสโหวตและบัตร', `${nf(st.codes.total)} ใบ · เข้าโหวตแล้ว ${nf(st.codes.used)}`,
      st.codes.total + (m.total || 0) + (st.desk?.handed || 0) ? SB.ready : SB.need, codesBody(st), 'codes') : '',
    mode === 'code' ? srow('mail-box', 'mail', 'ส่งรหัสทางอีเมล', !m.configured && !m.total ? 'ยังไม่ได้ตั้งค่า · ไม่ต้องใช้ถ้าแจกบัตร' : `${nf(m.total)} อีเมล · ส่งแล้ว ${nf(m.sent)}${m.pending ? ` · ยังไม่ส่ง ${nf(m.pending)}` : ''}${m.failed ? ` · ไม่สำเร็จ ${nf(m.failed)}` : ''}`,
      m.failed ? SB.fail(m.failed) : m.total ? (m.pending ? '<span class="badge badge-draft">รอส่ง</span>' : SB.ready) : SB.opt, mailBody(st), 'mail') : '',
    mode === 'code' ? srow('desk-box', 'monitor', 'จุดลงทะเบียนหน้างาน', `รับบัตรที่จุดลงทะเบียนแล้ว ${nf(st.desk?.handed)} คน`, SB.opt, deskBody(st)) : '',
    mode === 'name' ? srow('set-roster', 'users', 'รายชื่อพนักงานที่โหวตได้', `${nf(st.roster.count)} คน${st.roster.unlistedWithVotes ? ` · ไม่อยู่ในรายชื่อแต่โหวตแล้ว ${nf(st.roster.unlistedWithVotes)}` : ''}`,
      st.roster.count ? SB.ready : SB.need, rosterBody(st), 'roster') : '',
    srow('dept-box', 'users', 'แผนกสำหรับส่งประกวดชุด', ds.length ? esc(ds.slice(0, 4).join(' · ')) + (ds.length > 4 ? ` · +${ds.length - 4}` : '') : 'ยังไม่มีแผนก · แขกพิมพ์เอง',
      ds.length ? SB.ready : SB.opt, deptBody(), 'dept'),
  ];
  const during = [
    srow('bonus-box', 'gift', 'ประเภทคะแนนพิเศษ', bt.length ? bt.map((x) => `${esc(x.name)} ${nf(x.points)}`).join(' · ') : 'ยังไม่มีประเภท',
      bt.length ? SB.ready : SB.opt, bonusBody(), 'bonus-types'),
    mode === 'code' ? srow('people-box', 'users', 'ผู้เข้าร่วม', `เข้าด้วยรหัสแล้ว ${nf(st.participants?.joined)} · กรอกชื่อและแผนกแล้ว ${nf(st.participants?.filled)}`, '', peopleBody(st), 'people') : '',
    srow('drive-box', 'cloud', 'Google Drive', !d ? 'ยังไม่ได้ตั้งค่า · รูป Photo Booth อยู่บนมือถือแขก' : d.ok ? `โฟลเดอร์ “${esc(d.folderName)}”` : d.ok === false ? 'ใช้ไม่ได้ ดูรายละเอียด' : 'กำลังตรวจ…',
      !d ? SB.opt : d.ok ? SB.ready : d.ok === false ? '<span class="badge badge-failed">ใช้ไม่ได้</span>' : '', `<p class="hint">${driveNote(d)}</p>`),
  ];
  return `<div class="set-wrap">
    <nav class="set-nav" aria-label="ส่วนของการตั้งค่า">
      <button type="button" data-act="scroll-to" data-to="grp-before">ก่อนงาน</button>
      <button type="button" data-act="scroll-to" data-to="grp-during">ระหว่างงาน</button>
      <button type="button" class="dz" data-act="scroll-to" data-to="reset-box">${icon('alert')}โซนอันตราย</button>
    </nav>
    <div class="set-main">
      <section class="sgroup" id="grp-before" aria-labelledby="grp-before-h"><h2 id="grp-before-h">ก่อนงาน</h2>${before.join('')}</section>
      <section class="sgroup" id="grp-during" aria-labelledby="grp-during-h"><h2 id="grp-during-h">ระหว่างงาน</h2>${during.join('')}</section>
      ${dangerZone(st)}
    </div></div>`;
}

function eventBody(st) {
  return `<form class="sr-form" data-form="event" novalidate>
      ${errBanner('event')}
      <div class="field"><label for="ev-name">ชื่องาน</label><input id="ev-name" name="name" class="input" maxlength="120" value="${esc(st.event.name)}" ${st.event.name === DEFAULT_EVENT_NAME ? 'aria-describedby="ev-name-hint"' : ''}>
        ${st.event.name === DEFAULT_EVENT_NAME ? '<p class="hint" id="ev-name-hint">ยังเป็นชื่อที่ระบบตั้งไว้ให้ เปลี่ยนเป็นชื่องานจริงก่อนเปิดจอใหญ่</p>' : ''}</div>
      <div class="field"><label for="ev-url">ลิงก์ที่ QR พาไป (ไม่บังคับ)</label>
        <input id="ev-url" name="publicUrl" class="input" inputmode="url" value="${esc(st.event.publicUrl)}" placeholder="${esc(st.lanUrl)}">
        <p class="hint">เว้นว่าง = ใช้ที่อยู่ของเครื่องนี้ในวง Wi-Fi (${esc(st.lanUrl)}) มือถือต้องต่อ Wi-Fi วงเดียวกัน · ถ้าเอาขึ้นเว็บแล้วให้ใส่โดเมนจริง เช่น https://vote.example.com</p></div>
      <dl class="kv"><dt>QR ตอนนี้พาไป</dt><dd><b>${esc(st.voteUrl)}</b></dd></dl>
      <div class="row end"><button class="btn btn-primary">บันทึกข้อมูลงาน</button></div>
    </form>`;
}

function modeBody(st, locked) {
  return `${errBanner('mode')}
      ${locked ? `<div class="banner banner-warning">${icon('lock')}<span>มีโหวตแล้ว ${nf(st.ballotCount)} รายการ จึงเปลี่ยนวิธีเข้าไม่ได้ ถ้าจะเปลี่ยนต้องล้างผลโหวตทั้งหมดก่อน (โซนอันตรายด้านล่าง)</span></div>` : ''}
      <div class="radio-list" role="radiogroup" aria-label="วิธีเข้าโหวต">${Object.entries(MODE_TEXT).map(([k, [title, desc]]) => `
        <label class="radio-opt"><input type="radio" name="accessMode" value="${k}" ${st.event.accessMode === k ? 'checked' : ''} ${locked ? 'disabled' : ''}>
          <span><b>${title}</b><span class="small muted">${desc}</span></span></label>`).join('')}</div>
      ${st.event.accessMode === 'open' ? `<div class="banner banner-warning">${icon('alert')}<span>${OPEN_WARNING}</span></div>` : ''}`;
}

function codesBody(st) {
  return `${errBanner('codes')}
      <div class="row stats">
        <div><p class="small muted">รหัสทั้งหมด</p><p class="stat">${nf(st.codes.total)}</p></div>
        <div><p class="small muted">ใช้เข้าโหวตแล้ว</p><p class="stat">${nf(st.codes.used)}</p></div>
      </div>
      <form class="row codes-form" data-form="codes" novalidate>
        <div class="field"><label for="code-n">${st.codes.total ? 'สร้างเพิ่ม (ใบ)' : 'จำนวนรหัส (ใบ)'}</label>
          <input id="code-n" name="count" class="input" type="number" min="1" max="2000" value="${st.codes.total ? 10 : 220}" inputmode="numeric"></div>
        <button class="btn btn-primary">${icon('plus')}สร้างรหัส</button>
      </form>
      <p class="hint">แนะนำให้สร้างเผื่อจำนวนคนสัก 10% · รหัสแต่ละใบโหวตได้ตามจำนวนที่แต่ละหัวข้อกำหนด${st.mail.total ? ' · รหัสที่ส่งทางอีเมลไม่นับรวมที่นี่และไม่ถูกพิมพ์เป็นบัตร' : ''} · ลบรหัสทั้งหมดได้ที่โซนอันตรายด้านล่าง</p>
      <div class="row">
        ${st.codes.total ? `<a class="btn" href="/print" target="_blank" rel="noopener">${icon('printer')}พิมพ์บัตรรหัส</a>` : `<button class="btn" disabled aria-describedby="card-zip-hint">${icon('printer')}พิมพ์บัตรรหัส</button>`}
        ${st.codes.total || st.desk?.codes ? `<button type="button" class="btn" data-act="card-list">${icon('users')}ดูรายการบัตร…</button>
        <button type="button" class="btn" data-act="revoke-card" aria-describedby="revoke-hint">${icon('x')}ยกเลิกบัตรใบเดียว…</button>` : ''}
      </div>
      ${st.codes.total || st.desk?.codes ? '<p class="hint" id="revoke-hint">บัตรส่งผิดคน หาย หรือถูกขโมย: ยกเลิกเฉพาะใบนั้นได้ทุกเวลา (บัตรพิมพ์ รูปบัตร หรือบัตรจากจุดลงทะเบียน) แล้วให้คนนั้นรับบัตรใหม่ที่จุดลงทะเบียน</p>' : ''}
      ${CardZip.html(st)}`;
}

function deskBody(st) {
  return `<p class="hint">แทนการแจกบัตรกระดาษหรือส่งอีเมล: เปิดหน้านี้บนแท็บเล็ตหรือโน้ตบุ๊กที่โต๊ะลงทะเบียน (ไม่ใช่จอใหญ่) จอแสดง QR สำหรับรับบัตร แขกสแกนแล้วกด "รับบัตร" บนมือถือ จะได้บัตรโหวตพร้อมปุ่มบันทึกเป็นรูป QR บนจอเปลี่ยนเองหลังมีคนรับ และทุกนาทีถ้าไม่มีใครรับ · จอไม่แสดงรหัสโหวต · คนที่สแกนไม่ได้ให้ใช้บัตรกระดาษสำรอง</p>
      <div class="row"><a class="btn" href="/checkin" target="_blank" rel="noopener">${icon('monitor')}เปิดหน้าจุดลงทะเบียน</a>
        <span class="small muted">รับบัตรที่จุดลงทะเบียนแล้ว ${nf(st.desk?.handed)} คน</span></div>`;
}

function rosterBody(st) {
  const rosterValue = A.rosterDraft ?? A.rosterText;
  return `${errBanner('roster')}
      ${st.roster.count ? '' : `<div class="banner banner-error">${icon('alert')}<span>ยังไม่มีรายชื่อ ตอนนี้ยังไม่มีใครเข้าโหวตได้ ใส่รายชื่อด้านล่างแล้วกดบันทึก</span></div>`}
      <div class="banner banner-warning">${icon('alert')}<span>${NAME_WARNING}</span></div>
      ${st.roster.unlistedWithVotes ? `<div class="banner banner-warning">${icon('alert')}<div><span>มี ${nf(st.roster.unlistedWithVotes)} คนที่โหวตไปแล้วแต่ไม่อยู่ในรายชื่อตอนนี้ (เข้ามาก่อนมีรายชื่อ หรือถูกเอาชื่อออก) คะแนนของเขายังนับอยู่</span><br>
        <button class="btn btn-danger btn-sm" data-act="purge-unlisted">${icon('trash')}ลบโหวตของคนกลุ่มนี้</button></div></div>` : ''}
      <form data-form="roster" novalidate class="sr-form">
        <div class="field"><label for="roster">รายชื่อ บรรทัดละคน · บันทึกไว้ ${nf(st.roster.count)} คน</label>
          <textarea id="roster" name="text" class="input" rows="10" ${rosterValue === undefined ? 'disabled' : ''} placeholder="E001, สมชาย ใจดี&#10;E002, สมหญิง รักงาน&#10;หรือใส่แค่ชื่อ-นามสกุล">${rosterValue === undefined ? 'กำลังโหลด…' : esc(rosterValue)}</textarea>
          <p class="hint">วางจาก Excel สองคอลัมน์ (รหัสพนักงาน, ชื่อ-นามสกุล) ได้เลย หรือใส่แค่ชื่อก็ได้ · คนโหวตพิมพ์รหัสหรือชื่อก็ได้ เว้นวรรคหรือตัวพิมพ์เล็ก/ใหญ่ต่างกันถือเป็นคนเดียวกัน · ถ้ามีชื่อซ้ำกันต้องใส่รหัสพนักงานแยก</p></div>
        <div class="row end"><button class="btn btn-primary" ${rosterValue === undefined ? 'disabled' : ''}>บันทึกรายชื่อ</button></div>
      </form>`;
}

/** true when someone voted with a printed or desk card: the server then refuses to delete the codes until results are cleared.
 *  Prefers the server's flag (codes.deleteBlocked); older servers: a guess from the counts (votes exist and a card or desk code was used). */
function codesLocked(st) {
  const c = st.codes || {};
  if (typeof c.deleteBlocked === 'boolean') return c.deleteBlocked; // server flag (same check as DELETE /api/admin/codes)
  if (typeof c.locked === 'boolean') return c.locked;
  if (typeof st.codesLocked === 'boolean') return st.codesLocked;
  return st.ballotCount > 0 && ((c.used || 0) > 0 || (st.desk?.handed || 0) > 0);
}

/** topics still taking guest photos, named for a message: “A”, “B” and 2 more */
function intakeNames(ts) {
  const shown = ts.slice(0, 3).map((t) => `“${esc(t.title)}”`).join(', ');
  return ts.length > 3 ? `${shown} และอีก ${nf(ts.length - 3)} หัวข้อ` : shown;
}
/** why "เริ่มใหม่ทั้งหมด" cannot run yet (same checks as POST /api/admin/factory-reset), or '' when it can */
function freshWhy(st) {
  const bonusN = st.topics.reduce((k, x) => k + (x.bonus || []).length, 0);
  const votes = st.ballotCount || st.voterCount || bonusN;
  const cards = st.codes.total || st.desk?.codes;
  if (votes && cards) return 'กด "ล้างผลโหวตทั้งหมด" แล้วกด "ลบรหัสโหวตทั้งหมด" ก่อน จึงจะเริ่มใหม่ได้';
  if (votes) return 'กด "ล้างผลโหวตทั้งหมด" ก่อน จึงจะเริ่มใหม่ได้';
  if (cards) return 'กด "ลบรหัสโหวตทั้งหมด" ก่อน จึงจะเริ่มใหม่ได้';
  if (st.mail?.sending) return 'กำลังส่งอีเมลอยู่ รอให้ส่งเสร็จก่อน';
  return '';
}
/** the red zone: big actions that cannot be undone, each behind a confirm that lists what goes */
function dangerZone(st) {
  const es = st.entries || [];
  // printed or desk cards left over from code mode still show here, so they can be deleted before "เริ่มใหม่ทั้งหมด"
  const hasCodes = st.codes.total || st.desk?.codes || (st.event.accessMode === 'code' && st.desk?.handed);
  const lockedCodes = hasCodes && codesLocked(st);
  const intake = st.topics.filter((t) => t.entries?.open); // the server refuses to clear guest photos while any is open
  const fresh = !freshWhy(st); // "เริ่มใหม่ทั้งหมด" is refused by the server until votes are cleared and cards deleted
  const row = (title, sub, btn) => `<div class="dz-row"><span class="dz-t"><b>${title}</b><span class="small muted">${sub}</span></span>${btn}</div>`;
  return `<section class="danger-zone" id="reset-box" tabindex="-1" aria-labelledby="dz-h">
    <h2 id="dz-h">${icon('alert')}โซนอันตราย <span>ย้อนกลับไม่ได้</span></h2>
    ${errBanner('danger')}
    ${row('ล้างผลโหวตทั้งหมด', `ทุกหัวข้อ ${nf(st.ballotCount)} รายการ · ใช้หลังซ้อมเสร็จก่อนเริ่มงานจริง`,
      `<button class="btn btn-danger-solid" data-act="reset">${icon('trash')}ล้างผล…</button>`)}
    ${hasCodes ? row('ลบรหัสโหวตทั้งหมด', lockedCodes
      ? '<span id="dz-codes-why" class="text-danger">มีคนใช้บัตรโหวตไปแล้ว ล้างผลโหวตก่อน จึงจะลบรหัสได้</span>'
      : 'บัตรที่พิมพ์และบัตรจากจุดลงทะเบียนใช้ไม่ได้ทันที',
    `<button class="btn btn-danger" data-act="del-codes" ${lockedCodes ? 'disabled aria-describedby="dz-codes-why"' : ''}>ลบรหัส…</button>`) : ''}
    ${es.length ? row('ล้างรายการรูปจากแขก', intake.length
      ? `<span id="dz-entries-why" class="text-danger">ยังรับรูปอยู่ใน ${intakeNames(intake)} · ปิดรับรูปทุกหัวข้อก่อน จึงล้างได้</span>`
      : `${nf(es.length)} รูป · ผู้เข้าประกวดที่อนุมัติแล้วยังอยู่ · ใช้หลังจบงาน`,
    `<button class="btn btn-danger" data-act="entries-clear" ${intake.length ? 'disabled aria-describedby="dz-entries-why"' : ''}>ล้างรายการ…</button>`) : ''}
    ${row('เริ่มใหม่ทั้งหมด', fresh
      ? 'ลบทุกหัวข้อ ผู้เข้าประกวด รูป รายชื่อ และตั้งค่างาน กลับเป็นเหมือนติดตั้งใหม่ · ใช้ล้างข้อมูลซ้อมก่อนทำบัตรจริง'
      : `<span id="dz-fresh-why" class="text-danger">${esc(freshWhy(st))}</span>`,
    `<button class="btn btn-danger" data-act="factory-reset" ${fresh ? '' : 'disabled aria-describedby="dz-fresh-why"'}>เริ่มใหม่…</button>`)}
  </section>`;
}

/** confirm for big actions: what will be lost as numbers, CSV first, "เก็บไว้" focused, red button after typing the word */
function bigConfirm({ title, lose, keep, links = [], word, confirmLabel }) {
  return new Promise((resolve) => {
    const dlg = document.createElement('dialog');
    dlg.className = 'dlg dlg-sheet dlg-danger';
    dlg.innerHTML = `<form method="dialog" class="dlg-body">
      <span class="dz-ic" aria-hidden="true">${icon('alert')}</span>
      <h2 id="bc-h">${esc(title)}</h2>
      <ul class="lose-list" aria-label="สิ่งที่จะหายไป">${lose.map((x) => `<li>${x}</li>`).join('')}</ul>
      ${keep ? `<p class="small muted">${keep}</p>` : ''}
      ${links.length ? `<div class="csv-first"><span class="small">ดาวน์โหลดเก็บไว้ก่อน:</span>${links.map(([href, label]) => `<a href="${href}" download>${icon('download')}${label}</a>`).join('')}</div>` : ''}
      <div class="field"><label for="bc-type">พิมพ์ <span class="kw">${esc(word)}</span> เพื่อยืนยัน</label><input id="bc-type" class="input" autocomplete="off" autocapitalize="off" spellcheck="false"></div>
      <div class="dlg-actions">
        <button type="button" value="cancel" class="btn">เก็บไว้</button>
        <button value="ok" class="btn btn-danger-solid" disabled>${icon('trash')}${esc(confirmLabel)}</button>
      </div></form>`;
    dlg.setAttribute('aria-labelledby', 'bc-h');
    document.body.append(dlg);
    const okBtn = dlg.querySelector('button[value=ok]'), typed = dlg.querySelector('#bc-type');
    typed.addEventListener('input', () => { okBtn.disabled = typed.value.trim() !== word; });
    // "เก็บไว้" is type=button, so Enter in the box submits the red button (once the word is typed) and never cancels
    dlg.querySelector('button[value=cancel]').addEventListener('click', () => dlg.close('cancel'));
    typed.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || e.isComposing) return;
      e.preventDefault();
      if (!okBtn.disabled) okBtn.click();
    });
    dlg.addEventListener('close', () => { resolve(dlg.returnValue === 'ok'); dlg.remove(); if (A.pending) { A.pending = false; renderMain(); } });
    dlg.showModal();
    dlg.querySelector('button[value=cancel]').focus();
  });
}

/* ---------- settings: who joined with a code (name + department) ----------
 * Counts come with the admin state; the list itself loads on demand. Nothing here says how anyone voted. */
const HOW_TH = { card: 'บัตร', desk: 'โต๊ะลงทะเบียน', email: 'อีเมล' };
const PEOPLE_MAX = 300;
function peopleBody(st) {
  const c = st.participants || { joined: 0, filled: 0 }, p = A.people;
  return `<div class="row" style="justify-content:flex-end">${p ? `<button class="btn btn-sm" data-act="people-load">${icon('refresh')}โหลดใหม่</button>` : ''}
        <a class="btn btn-sm" href="/api/admin/participants.csv" download>${icon('download')}CSV</a></div>
    ${errBanner('people')}
    <div class="row stats">
      <div><p class="small muted">เข้าด้วยรหัสแล้ว</p><p class="stat">${nf(c.joined)}</p></div>
      <div><p class="small muted">กรอกชื่อและแผนกแล้ว</p><p class="stat">${nf(c.filled)}</p></div>
    </div>
    ${p ? `${p.byDept.length ? `<ul class="people-depts">${p.byDept.map((d) => `<li><span>${esc(d.dept)}</span><b>${nf(d.n)}</b></li>`).join('')}</ul>` : ''}
      <div class="field"><label for="people-q">ค้นหาชื่อหรือแผนก</label>
        <input id="people-q" class="input" type="search" value="${esc(A.peopleQ || '')}" placeholder="พิมพ์ชื่อหรือแผนก" autocomplete="off"></div>
      <div id="people-list">${peopleListHtml()}</div>`
    : `<button class="btn" data-act="people-load">${icon('users')}ดูรายชื่อ</button>`}
    <p class="hint">แขกที่เข้าด้วยรหัสกรอกชื่อและแผนกเองก่อนเริ่มโหวต (ชื่อที่ผู้จัดตั้งไว้ในรายชื่ออีเมลแก้ไม่ได้) ระบบตรวจไม่ได้ว่าเป็นชื่อจริง · ไม่มีข้อมูลว่าใครโหวตใคร · เป็นข้อมูลส่วนบุคคล ลบได้ด้วย "ล้างผลโหวตทั้งหมด" หลังจบงาน</p>`;
}
function peopleListHtml() {
  const q = (A.peopleQ || '').trim().toLowerCase();
  const all = A.people?.list || [];
  const list = q ? all.filter((x) => `${x.name} ${x.dept}`.toLowerCase().includes(q)) : all;
  if (!list.length) return `<p class="small muted">${all.length ? 'ไม่พบชื่อที่ค้นหา' : 'ยังไม่มีใครเข้าด้วยรหัส'}</p>`;
  return `<ul class="people-list">${list.slice(0, PEOPLE_MAX).map((x) => `<li>
      <span class="pl-name">${x.name ? esc(x.name) : '<span class="muted">ยังไม่กรอก</span>'}</span>
      <span class="pl-dept">${x.dept ? esc(x.dept) : '–'}</span>
      <span class="pl-meta small muted">${HOW_TH[x.how] || ''} · ${fmtTime(x.joinedAt)}</span></li>`).join('')}</ul>
    ${list.length > PEOPLE_MAX ? `<p class="hint">แสดง ${PEOPLE_MAX} จาก ${nf(list.length)} คน พิมพ์ค้นหาเพื่อดูคนอื่น หรือดาวน์โหลด CSV</p>` : ''}`;
}


/* ---------- settings: codes by email ---------- */

const MAIL_FILTERS = [
  ['all', 'ทั้งหมด', () => true],
  ['pending', 'ยังไม่ส่ง', (r) => r.status === 'pending'],
  ['sent', 'ส่งแล้ว', (r) => r.status === 'sent'],
  ['failed', 'ไม่สำเร็จ', (r) => r.status === 'failed'],
  ['notused', 'ยังไม่เข้าโหวต', (r) => r.status === 'sent' && !r.used],
];
const MAIL_LIST_MAX = 200;
const fmtTime = (iso) => new Date(iso).toLocaleString('th-TH', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

function mailBody(st) {
  const m = st.mail;
  const draft = A.mailDraft ?? '';
  const n = (x) => x.toLocaleString('th-TH');
  const stat = (label, v, cls = '') => `<div><p class="small muted">${label}</p><p class="stat ${cls}">${n(v)}</p></div>`;
  return mailBoxBody(st, m, draft, n, stat);
}

function mailBoxBody(st, m, draft, n, stat) {
  return `
<p class="hint">ใช้แทนหรือใช้คู่กับบัตรก็ได้ ระบบให้รหัสคนละใบกับแต่ละอีเมล ในอีเมลมีปุ่มเข้าโหวตและ QR กดหรือสแกนแล้วเข้าโหวตได้เลยเหมือน QR บนบัตร</p>
    ${errBanner('mail')}
    ${m.configured ? mailProviderBlock(m) : `<div class="banner banner-warning">${icon('alert')}<span>${esc(m.problem)} · ใส่ค่าในไฟล์ <code>.env</code> แล้วรันเซิร์ฟเวอร์ใหม่ (ดูหัวข้อ “ส่งรหัสทางอีเมล” ใน README) · เพิ่มรายชื่อไว้ก่อนได้</span></div>`}
    ${st.publicLink ? '' : `<div class="banner banner-warning">${icon('alert')}<span>ลิงก์ในอีเมลจะพาไป <b>${esc(st.voteUrl)}</b> ซึ่งเปิดได้เฉพาะมือถือที่ต่อ Wi-Fi วงเดียวกับเครื่องนี้ ถ้าจะให้คนเปิดจากที่ไหนก็ได้ ต้องเอาขึ้นเว็บแล้วใส่ลิงก์ https ในช่อง “ลิงก์ที่ QR พาไป” ด้านบนก่อนส่ง</span></div>`}
    ${m.lastError ? `<div class="banner banner-error" role="alert">${icon('alert')}<span>การส่งหยุดลง: ${esc(m.lastError)} · แก้แล้วกด “ส่งอีกครั้งให้ที่ไม่สำเร็จ”</span></div>` : ''}
    ${m.total ? `<div class="row" style="gap:var(--sp-6)">
      ${stat('อีเมลทั้งหมด', m.total)}${stat('ส่งแล้ว', m.sent)}${stat('ยังไม่ส่ง', m.pending)}${m.failed ? stat('ไม่สำเร็จ', m.failed, 'text-danger') : ''}${m.sending ? stat('กำลังส่ง', m.sending) : ''}${stat('เข้าโหวตแล้ว', m.used)}
    </div>` : ''}
    ${m.stale ? `<div class="banner banner-warning">${icon('alert')}<div><span>${n(m.stale)} คนได้อีเมลที่มีลิงก์เก่า (ลิงก์ของงานเปลี่ยนไปหลังส่ง) ลิงก์ในอีเมลนั้นอาจเปิดไม่ได้แล้ว รหัสยังใช้ได้เหมือนเดิม</span><br>
      <button class="btn btn-sm" data-act="mail-send" data-which="stale" ${m.configured ? '' : 'disabled'}>${icon('refresh')}ส่งใหม่ให้ ${n(m.stale)} คนนี้</button></div></div>` : ''}
    ${m.total ? `<div class="row">
      <button class="btn btn-primary" data-act="mail-send" data-which="pending" ${m.configured && m.pending ? '' : 'disabled'}>${icon('mail')}ส่งให้คนที่ยังไม่ได้ส่ง (${n(m.pending)})</button>
      ${m.failed ? `<button class="btn" data-act="mail-send" data-which="failed" ${m.configured ? '' : 'disabled'}>${icon('refresh')}ส่งอีกครั้งให้ที่ไม่สำเร็จ (${n(m.failed)})</button>` : ''}
    </div>
    ${m.sending ? `<p class="hint" role="status">กำลังส่ง… เหลืออีก ${n(m.sending)} ฉบับ ปิดหน้านี้ได้ ระบบส่งต่อเอง</p>` : ''}
    ${m.provider ? `<p class="hint">“ส่งแล้ว” แปลว่า ${esc(m.provider.accepts)} รับอีเมลไปส่งแล้ว ถ้าผู้รับบอกว่าไม่ได้รับ ให้ดูในโฟลเดอร์สแปมก่อน แล้วค่อยกดส่งซ้ำที่ชื่อเขา</p>` : ''}` : ''}
    <form data-form="mail-add" novalidate>
      <div class="field"><label for="mail-text">${m.total ? 'เพิ่มอีเมล' : 'อีเมลที่จะส่งรหัส'} บรรทัดละคน · ใส่ชื่อด้วยก็ได้</label>
        <textarea id="mail-text" name="text" class="input" rows="5" placeholder="somchai@example.com&#10;สมหญิง รักงาน, somying@example.com">${esc(draft)}</textarea>
        <p class="hint">วางจาก Excel สองคอลัมน์ (ชื่อ กับ อีเมล) ได้เลย · อีเมลที่มีอยู่แล้วจะถูกข้าม · เพิ่มแล้วยังไม่ส่งทันที ต้องกดปุ่มส่งอีกที</p></div>
      <div class="row end"><button class="btn btn-primary">${icon('plus')}เพิ่มอีเมล</button></div>
    </form>
    ${m.total ? mailListSection() : ''}`;
}

/** daily-limit room left, by this server's own count (Infinity when the service has no set limit) */
const quotaLeft = (m) => (m.provider && m.provider.limit ? Math.max(0, m.provider.limit - m.provider.sent24h) : Infinity);

/** which service sends, as whom, and how much of its daily limit is used */
function mailProviderBlock(m) {
  const p = m.provider;
  const n = (x) => x.toLocaleString('th-TH');
  const left = quotaLeft(m);
  const quota = p.limit
    ? `ส่งได้ราววันละ ${n(p.limit)} ฉบับ · 24 ชั่วโมงที่ผ่านมาส่งไปแล้ว ${n(p.sent24h)} · <b class="${left < Math.max(m.pending, 1) ? 'text-danger' : ''}">เหลือราว ${n(left)} ฉบับ</b>`
    : 'ไม่ได้ตั้งจำนวนต่อวัน (ขึ้นกับเซิร์ฟเวอร์ของบริษัท ตั้ง MAIL_DAILY_LIMIT ได้ถ้ารู้ตัวเลข)';
  return `<div class="row" style="align-items:flex-start">
      <dl class="kv" style="flex:1 1 16rem">
        <dt>ส่งด้วย</dt><dd><b>${esc(p.label)}</b> · ${esc(p.account)}</dd>
        <dt>ผู้ส่ง</dt><dd>${esc(m.from || '')}</dd>
        <dt>ต่อวัน</dt><dd>${quota}</dd>
      </dl>
      <button class="btn btn-sm" data-act="mail-test">${icon('mail')}ส่งฉบับทดสอบ</button>
    </div>
    ${p.limit && m.pending > left ? `<div class="banner banner-warning">${icon('alert')}<span>มีคนรอส่ง ${n(m.pending)} คน แต่ ${esc(p.label)} ส่งได้อีกราว ${n(left)} ฉบับใน 24 ชั่วโมงนี้ ตอนกดส่งจะให้เลือกส่งเท่าที่ส่งได้ก่อน ที่เหลือค่อยส่งวันถัดไป</span></div>` : ''}
    ${m.check && !m.check.ok ? `<div class="banner banner-error" role="alert">${icon('alert')}<span>ตอนเปิดเซิร์ฟเวอร์ล็อกอิน ${esc(p.label)} ไม่ได้: ${esc(m.check.error)} · แก้ใน <code>.env</code> แล้วรันเซิร์ฟเวอร์ใหม่</span></div>` : ''}
    ${(m.notes || []).map((t) => `<div class="banner banner-warning">${icon('alert')}<span>${esc(t)}</span></div>`).join('')}`;
}

function mailListSection() {
  const f = A.mailFilter || 'all';
  const all = A.mail?.recipients || [];
  return `<div class="m-list-wrap">
    <div class="row">
      <div class="seg" role="group" aria-label="กรองรายชื่อ">${MAIL_FILTERS.map(([k, label, fn]) => `<button class="btn btn-sm" data-act="mail-filter" data-f="${k}" aria-pressed="${f === k}">${label} ${all.filter(fn).length.toLocaleString('th-TH')}</button>`).join('')}</div>
    </div>
    <div class="field"><label for="mail-q" class="sr">ค้นหาอีเมลหรือชื่อ</label>
      <input id="mail-q" class="input" type="search" placeholder="ค้นหาอีเมลหรือชื่อ" value="${esc(A.mailQuery || '')}" autocomplete="off"></div>
    <div id="mail-list">${mailListHtml()}</div>
  </div>`;
}

const MAIL_BADGE = {
  pending: () => '<span class="badge badge-closed">ยังไม่ส่ง</span>',
  queued: () => '<span class="badge badge-done">รอส่ง…</span>',
  sending: () => '<span class="badge badge-done">กำลังส่ง…</span>',
  sent: (r) => `<span class="badge badge-open">${icon('check')}ส่งแล้ว${r.sends > 1 ? ` ${r.sends} ครั้ง` : ''}</span>`,
  failed: () => `<span class="badge badge-failed">${icon('alert')}ส่งไม่สำเร็จ</span>`,
};

function mailListHtml() {
  if (!A.mail) return '<p class="muted small">กำลังโหลดรายชื่อ…</p>';
  const fn = (MAIL_FILTERS.find(([k]) => k === (A.mailFilter || 'all')) || MAIL_FILTERS[0])[2];
  const q = (A.mailQuery || '').trim().toLowerCase();
  const list = A.mail.recipients.filter((r) => fn(r) && (!q || r.email.toLowerCase().includes(q) || r.name.toLowerCase().includes(q) || r.code.toLowerCase().replace('-', '').includes(q.replace('-', ''))));
  if (!list.length) return `<p class="muted small">${q ? 'ไม่พบอีเมลหรือชื่อที่ค้นหา' : 'ไม่มีรายชื่อในกลุ่มนี้'}</p>`;
  const busyRow = (r) => r.status === 'queued' || r.status === 'sending';
  return `<ul class="m-list">${list.slice(0, MAIL_LIST_MAX).map((r) => `<li class="m-row">
      <div class="who">${r.name ? `<b>${esc(r.name)}</b>` : ''}<span class="em">${esc(r.email)}</span><span class="small muted">รหัส ${esc(r.code)}</span></div>
      <div class="st"><span class="badges">${MAIL_BADGE[r.status](r)}${r.used ? '<span class="badge badge-done">เข้าโหวตแล้ว</span>' : ''}${r.stale ? '<span class="badge badge-draft">ลิงก์เก่า</span>' : ''}</span>
        ${r.status === 'failed' ? `<span class="small text-danger">${esc(r.error)}</span>` : r.sentAt ? `<span class="small muted">ส่งล่าสุด ${fmtTime(r.sentAt)}</span>` : ''}</div>
      <div class="acts">
        <button class="btn btn-sm" data-act="mail-send" data-which="one" data-id="${r.id}" ${A.st.mail.configured && !busyRow(r) ? '' : 'disabled'}>${icon(r.status === 'pending' ? 'mail' : 'refresh')}${r.status === 'pending' ? 'ส่ง' : 'ส่งซ้ำ'}</button>
        <button class="btn btn-ghost btn-sm icon-btn" data-act="mail-del" data-id="${r.id}" ${busyRow(r) ? 'disabled' : ''} aria-label="ลบ ${esc(r.email)}">${icon('trash')}</button>
      </div></li>`).join('')}</ul>
    ${list.length > MAIL_LIST_MAX ? `<p class="hint">แสดง ${MAIL_LIST_MAX} จาก ${list.length.toLocaleString('th-TH')} รายการ พิมพ์ค้นหาเพื่อดูคนอื่น</p>` : ''}`;
}

async function loadMail() {
  if (A.mailLoading) return;
  A.mailLoading = true;
  try { A.mail = await api('GET', '/api/admin/mail'); }
  catch (e) { if (e.status === 401) { A.mailLoading = false; return renderLogin('หมดเวลาเข้าสู่ระบบ กรุณาเข้าใหม่'); } A.errors.mail = e.message; A.mail = A.mail || { rev: -1, recipients: [] }; }
  A.mailLoading = false;
  if (A.tab !== 'settings') return;
  // only the list changes: refresh it in place so typing in the search box or the textarea is not disturbed
  if (document.querySelector('#mail-list') && !A.errors.mail) {
    refreshMailList();
    if (A.st.mail.rev !== A.mail.rev) setTimeout(loadMail, 500); // more changes while loading (e.g. sending)
  } else scheduleRender();
}
function refreshMailList() {
  const el = $('#mail-list');
  if (!el) return;
  el.innerHTML = mailListHtml();
  el.querySelectorAll('[data-act]').forEach((b) => b.addEventListener('click', onAct));
  document.querySelectorAll('[data-act=mail-filter]').forEach((b) => {
    const fn = MAIL_FILTERS.find(([k]) => k === b.dataset.f)[2];
    b.textContent = `${MAIL_FILTERS.find(([k]) => k === b.dataset.f)[1]} ${A.mail.recipients.filter(fn).length.toLocaleString('th-TH')}`;
  });
}

function mailTestDialog() {
  formDialog('ส่งฉบับทดสอบ', `
    <p class="small muted">ส่งอีเมลหน้าตาเหมือนที่ผู้รับจะได้ แต่ใช้รหัสตัวอย่าง (เข้าโหวตไม่ได้) ไว้ดูว่าตั้งค่าถูกและอีเมลไม่ตกไปอยู่ในสแปม</p>
    ${A.st.mail.provider ? `<p class="small">ส่งด้วย <b>${esc(A.st.mail.provider.label)}</b> ในชื่อ ${esc(A.st.mail.from || '')}</p>` : ''}
    <div class="field"><label for="mt-to">ส่งไปที่อีเมล</label><input id="mt-to" name="to" class="input" type="email" inputmode="email" autocomplete="email" value="${esc(A.testTo || '')}"></div>`,
  'ส่งฉบับทดสอบ', async (f) => {
    const to = new FormData(f).get('to');
    await api('POST', '/api/admin/mail/test', { to });
    A.testTo = to;
    toast('ส่งฉบับทดสอบแล้ว ดูในกล่องจดหมาย (และโฟลเดอร์สแปม)');
  });
}

/* special points (e.g. garlands): the types and how many points one unit is worth */
function bonusBody() {
  const ts = A.st.bonusTypes || [];
  return `${errBanner('bonus-types')}
    <p class="hint">ตั้งประเภทกับคะแนนต่อ 1 หน่วยไว้ก่อน แล้วไปใส่ให้ผู้เข้าประกวดที่ปุ่ม “คะแนนพิเศษ” ในแท็บหัวข้อประกวด · คะแนนพิเศษรวมกับคะแนนโหวตเพื่อจัดอันดับ และขึ้นจอแยกให้เห็น (โหมดซ่อนคะแนนจะซ่อนด้วย)</p>
    ${ts.length ? `<ul class="bt-list">${ts.map((x) => `<li><span class="bt-nm">${esc(x.name)}</span><span class="bt-pt">${x.points.toLocaleString('th-TH')} คะแนน / หน่วย</span>
        <button type="button" class="btn btn-ghost icon-btn" data-act="bt-del" data-bid="${x.id}" aria-label="ลบประเภท ${esc(x.name)}">${icon('trash')}</button></li>`).join('')}</ul>`
      : '<p class="small muted">ยังไม่มีประเภท</p>'}
    <form class="bt-add" data-form="bt-add" novalidate>
      <div class="field"><label for="bt-name">ชื่อประเภท</label><input id="bt-name" name="name" class="input" maxlength="40" placeholder="เช่น พวงมาลัยเล็ก"></div>
      <div class="field"><label for="bt-pts">คะแนนต่อหน่วย</label><input id="bt-pts" name="points" class="input" type="number" inputmode="numeric" min="1" max="1000" step="1" placeholder="เช่น 5"></div>
      <button class="btn btn-primary">${icon('plus')}เพิ่มประเภท</button>
    </form>
    <p class="hint">ลบหรือเปลี่ยนประเภททีหลัง คะแนนที่ใส่ไปแล้วยังอยู่ตามเดิม</p>`;
}

/* add special points to one contestant: big −/+ per type, a total typed in by hand ("ใส่คะแนนเอง", e.g. counted on
   paper; works with no types set), what they already have, one confirm "เพิ่ม +N คะแนน". A bottom sheet on phones;
   one close button. Corrections are made by deleting a history row, so typed points are whole and positive. */
const BONUS_MANUAL_MAX = 9999, BONUS_NOTE_MAX = 40; // the server's limits
function bonusDialog(topicId, cid) {
  const types = A.st.bonusTypes || [];
  const t0 = A.st.topics.find((x) => x.id === topicId), c0 = t0?.contestants.find((x) => x.id === cid);
  if (!c0) return;
  const fmt = (n) => n.toLocaleString('th-TH');
  const have = () => (A.st.topics.find((x) => x.id === topicId)?.bonus || []).filter((b) => b.contestantId === cid);
  const sumHave = () => have().reduce((n, b) => n + b.total, 0);
  const histName = (b) => (b.typeId === null ? `<b>ใส่เอง</b>${b.note ? ` · ${esc(b.note)}` : ''}` : `<b>${esc(b.name)}</b> × ${b.qty} <span class="muted">(${b.points}/หน่วย)</span>`);
  const histLabel = (b) => (b.typeId === null ? `ใส่เอง${b.note ? ` ${b.note}` : ''} +${b.total}` : `${b.name} × ${b.qty}`);
  const hist = () => {
    const list = have().slice().reverse();
    return list.length ? `<details class="bd-histbox"><summary>ประวัติ ${list.length} รายการ</summary>
      <ul class="bd-hist">${list.map((b) => `<li${b.typeId === null ? ' class="is-manual"' : ''}><span class="bd-h">${histName(b)}</span>
        <span class="bd-t">+${fmt(b.total)}</span>
        <button type="button" class="btn btn-ghost icon-btn" data-bdel="${b.id}" aria-label="ลบรายการ ${esc(histLabel(b))}">${icon('trash')}</button></li>`).join('')}</ul></details>`
      : '<p class="small muted">ยังไม่มีคะแนนพิเศษ</p>';
  };
  const noTypes = !types.length;
  // deleting a history row is answered next to the list (the sheet may be scrolled down there)
  const histBox = `<div class="bd-histwrap">${DLG_MSG}<div id="bd-hist">${hist()}</div></div>`;
  const clamp = (v) => Math.min(999, Math.max(0, Math.floor(Number(v)) || 0)); // a type's count: what the total shows is what is sent
  const head = `<div class="bd-head">${photoHtml(c0, 48)}<span class="bd-who"><span class="small muted">คะแนนพิเศษ · ${esc(t0.title)}</span><b id="dlg-h">${esc(c0.number)} ${esc(c0.name)}</b></span>
    <span class="bd-have"><span class="small muted">มีแล้ว</span><b data-have>+${fmt(sumHave())}</b></span></div>`;
  const manual = `<fieldset class="bd-manual">
      <legend>ใส่คะแนนเอง</legend>
      <p class="hint">มีคนนับคะแนนรวมมาให้ (เช่น นับจากกระดาษ) ใส่ยอดได้เลย · ใส่ผิดให้ลบในประวัติแล้วใส่ใหม่</p>
      <div class="bd-mrow">
        <div class="field bd-mpts"><label for="bd-manual">คะแนน</label><input id="bd-manual" name="manual" class="input" type="text" inputmode="numeric" pattern="[0-9]*" autocomplete="off" enterkeyhint="done" placeholder="เช่น 25" aria-describedby="bd-mnow"></div>
        <div class="field bd-mnote"><label for="bd-note">หมายเหตุ (ไม่บังคับ)</label><input id="bd-note" name="note" class="input" maxlength="${BONUS_NOTE_MAX}" autocomplete="off" enterkeyhint="done" placeholder="เช่น กล่องโหวต"></div>
      </div>
      <p class="small bd-mnow" id="bd-mnow" aria-live="polite"></p>
    </fieldset>`;
  formDialog('', noTypes
    ? `${manual}
       <p class="small muted bd-notypes">อยากกด −/+ ตามของ เช่น พวงมาลัยเล็ก = 1 คะแนน? ตั้งประเภทได้ที่ <button type="button" class="linkbtn" data-go-settings>แท็บตั้งค่างาน</button></p>
       ${histBox}`
    : `<ul class="bd-types">${types.map((x) => `<li class="bd-type">
        <label class="bd-name" for="bd-q-${x.id}"><b>${esc(x.name)}</b><span class="small muted">${fmt(x.points)} คะแนน/หน่วย</span></label>
        <div class="bd-qty">
          <button type="button" class="btn icon-btn bd-step" data-step="-1" aria-label="ลด ${esc(x.name)}">${icon('minus')}</button>
          <input id="bd-q-${x.id}" class="input" type="number" inputmode="numeric" min="0" max="999" step="1" value="0" data-type="${x.id}" data-pts="${x.points}">
          <button type="button" class="btn icon-btn bd-step" data-step="1" aria-label="เพิ่ม ${esc(x.name)}">${icon('plus')}</button>
        </div>
        <span class="bd-sub" aria-live="polite"></span></li>`).join('')}</ul>
      ${manual}
      ${histBox}`,
  'เพิ่มคะแนน', async (f) => {
    const items = [...f.querySelectorAll('[data-type]')].map((i) => ({ typeId: i.dataset.type, qty: clamp(i.value) })).filter((i) => i.qty > 0);
    const m = readManual(f);
    if (m.bad) throw new Error(`คะแนนที่ใส่เองต้องเป็นจำนวนเต็ม 1–${fmt(BONUS_MANUAL_MAX)}`);
    if (m.pts) items.push({ manual: m.pts, note: f.querySelector('#bd-note').value.trim() });
    if (!items.length) throw new Error(noTypes ? 'ใส่คะแนนก่อน' : 'ใส่จำนวนอย่างน้อย 1 ประเภท หรือใส่คะแนนเอง');
    const sum = items.reduce((n, i) => n + (i.manual || i.qty * (types.find((x) => x.id === i.typeId)?.points || 0)), 0);
    A.st = await api('POST', `/api/admin/topics/${topicId}/contestants/${cid}/bonus`, { items });
    renderMain();
    toast(`เพิ่มคะแนนพิเศษ +${fmt(sum)} ให้ ${c0.name} แล้ว`);
  }, (dlg) => {
    const box = dlg.querySelector('#bd-hist'), msgAt = box.previousElementSibling, go = dlg.querySelector('.dlg-actions .btn-primary');
    const mIn = dlg.querySelector('#bd-manual'), mNow = dlg.querySelector('#bd-mnow');
    dlg.querySelector('[data-go-settings]')?.addEventListener('click', () => { dlg.close(); goTab('settings', 'bonus-box'); });
    const inputs = [...dlg.querySelectorAll('[data-type]')];
    const upd = () => {
      let grand = 0;
      for (const i of inputs) {
        const sub = clamp(i.value) * Number(i.dataset.pts);
        grand += sub;
        const row = i.closest('.bd-type');
        row.querySelector('.bd-sub').textContent = sub ? `+${fmt(sub)}` : '';
        row.classList.toggle('on', sub > 0);
      }
      const m = readManual(dlg);
      grand += m.pts;
      mIn.setAttribute('aria-invalid', m.bad ? 'true' : 'false');
      mNow.classList.toggle('is-bad', m.bad);
      const now = sumHave();
      mNow.textContent = m.bad ? `ใส่เป็นตัวเลขจำนวนเต็ม 1–${fmt(BONUS_MANUAL_MAX)}`
        : grand ? `มีแล้ว +${fmt(now)} → รวมเป็น +${fmt(now + grand)} คะแนน` : `ตอนนี้มีคะแนนพิเศษแล้ว +${fmt(now)}`;
      go.textContent = grand && !m.bad ? `เพิ่ม +${fmt(grand)} คะแนน` : 'เพิ่มคะแนน';
      go.disabled = !grand || m.bad;
    };
    dlg.querySelectorAll('[data-step]').forEach((b) => b.addEventListener('click', () => {
      const i = b.closest('.bd-qty').querySelector('input');
      i.value = String(clamp(Number(i.value) + Number(b.dataset.step))); upd();
    }));
    inputs.forEach((i) => {
      i.addEventListener('input', upd);
      i.addEventListener('focus', () => i.select());
      i.addEventListener('blur', () => { i.value = String(clamp(i.value)); upd(); });
    });
    mIn.addEventListener('input', upd);
    upd();
    box.addEventListener('click', async (e) => {
      const b = e.target.closest('[data-bdel]');
      if (!b) return;
      b.disabled = true;
      const at = [...box.querySelectorAll('[data-bdel]')].indexOf(b);
      try {
        A.st = await api('DELETE', `/api/admin/topics/${topicId}/bonus/${b.dataset.bdel}`); renderMain();
        box.innerHTML = hist(); box.querySelector('details')?.setAttribute('open', '');
        dlg.querySelector('[data-have]').textContent = `+${fmt(sumHave())}`; upd();
        // the deleted row's button is gone: focus the row that took its place (or the one above), else the close button
        const left = [...box.querySelectorAll('[data-bdel]')];
        (left[Math.min(at, left.length - 1)] || dlg.querySelector('[data-cancel]')).focus();
        // said inside the sheet: a toast would sit under the open dialog
        dlgSay(dlg, 'ลบรายการแล้ว', false, msgAt);
      } catch (er) { b.disabled = false; dlgFail(dlg, er, 'ลบไม่สำเร็จ', msgAt); }
    });
  }, { head, cls: ['dlg-sheet', 'dlg-bonus'], cancelLabel: 'ปิด', focus: noTypes ? undefined : false });
}
/** the sheet's typed-in points: pts 0 when empty; bad when something is typed that is not a whole number 1–9999
 *  (Thai digits are read too, as a phone keyboard may give them) */
function readManual(root) {
  const raw = (root.querySelector('#bd-manual')?.value || '').trim().replace(/[๐-๙]/g, (d) => String(d.charCodeAt(0) - 0x0e50)).replace(/,/g, '');
  if (!raw) return { pts: 0, bad: false };
  const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
  return Number.isInteger(n) && n >= 1 && n <= BONUS_MANUAL_MAX ? { pts: n, bad: false } : { pts: 0, bad: true };
}

/* departments guests pick from on the costume entry form ("ส่งประกวดชุด"); none = guests type their own */
const DEPT_LEN = 24; // the server keeps department names to 24 characters (code points)
const deptLen = (d) => [...d].length;
function deptBody() {
  const ds = A.st.event.departments || [];
  return `${errBanner('dept')}
    <p class="hint">แขกเลือกแผนกจากรายการนี้ตอนส่งรูปประกวดและตอนกรอกข้อมูลก่อนโหวต · ถ้าไม่มีแผนกเลย แขกจะพิมพ์แผนกเอง</p>
    ${ds.length ? `<ul class="dept-list">
      ${ds.map((d, i) => `<li class="badge badge-closed">${esc(d)}
        <button type="button" class="btn btn-ghost btn-sm icon-btn" data-act="dept-del" data-i="${i}" aria-label="ลบแผนก ${esc(d)}">${icon('x')}</button></li>`).join('')}
    </ul>` : '<p class="small muted">ยังไม่มีแผนก</p>'}
    <form class="dept-add" data-form="dept-add" novalidate>
      <div class="field"><label for="dept-new">เพิ่มแผนก (ใส่หลายแผนกได้ คั่นด้วยจุลภาคหรือขึ้นบรรทัดใหม่)</label>
        <textarea id="dept-new" name="text" class="input" rows="2" placeholder="Customer Service, Marketing, IT" aria-describedby="dept-new-hint"${A.errors.dept ? ' aria-invalid="true"' : ''}>${esc(A.deptDraft || '')}</textarea>
        <p class="hint" id="dept-new-hint">ชื่อแผนกละไม่เกิน ${DEPT_LEN} ตัวอักษร</p></div>
      <div class="row end"><button class="btn btn-primary">เพิ่มแผนก</button></div>
    </form>`;
}

/* errors from a guest-entry button show in that entry's topic card (where the button is), else in the global card */
function entryArea(id) {
  const e = (A.st.entries || []).find((x) => x.id === id);
  return e && e.topicId && A.st.topics.some((t) => t.id === e.topicId) ? 't-' + e.topicId : 'entries';
}

/* ---------- events ---------- */

function bind(main) {
  const rc = main.querySelector('.res-chips');
  const on = rc && rc.querySelector('[aria-pressed="true"]');
  if (on && rc.scrollWidth > rc.clientWidth) {
    const a = rc.getBoundingClientRect(), b = on.getBoundingClientRect();
    rc.scrollLeft += b.left - a.left - (a.width - b.width) / 2;
  }
  const pq = main.querySelector('#people-q');
  if (pq) pq.addEventListener('input', () => { A.peopleQ = pq.value; const l = $('#people-list'); if (l) l.innerHTML = peopleListHtml(); });
  const cb = main.querySelector('#cheer-box');
  if (cb) cb.addEventListener('toggle', () => { A.cheerOpen = cb.open; });
  const sl = main.querySelector('#sl-all');
  if (sl) sl.addEventListener('toggle', () => { A.stepsOpen = sl.open; });
  const nt = main.querySelector('details#new-topic-box');
  if (nt) {
    // a re-render rebuilds the box already open and the browser fires 'toggle' for it: note that now, so only a real
    // open by the admin moves focus (a live update must not pop the keyboard or scroll the page)
    if (nt.open) A.newTopicOpen = true;
    nt.addEventListener('toggle', () => {
      const was = A.newTopicOpen;
      A.newTopicOpen = nt.open;
      if (nt.open && !was) nt.querySelector('input')?.focus({ preventScroll: true });
    });
  }
  main.querySelectorAll('details[data-srow]').forEach((d) => d.addEventListener('toggle', () => {
    if (d.open) A.setOpen.add(d.id); else A.setOpen.delete(d.id);
    saveSetOpen();
  }));
  main.querySelectorAll('[data-go-tab]').forEach((b) => b.addEventListener('click', () => goTab(b.dataset.goTab, b.dataset.focus)));
  main.querySelectorAll('form[data-form]').forEach((f) => f.addEventListener('submit', onSubmit));
  main.querySelectorAll('[data-act]').forEach((b) => b.addEventListener('click', onAct));
  const sel = main.querySelector('#screen-topic');
  if (sel) sel.addEventListener('change', () => act(sel, 'screen', () => api('PUT', '/api/admin/screen', { topicId: sel.value || null })));
  main.querySelectorAll('input[name=accessMode]').forEach((r) => r.addEventListener('change', async () => {
    const ask = {
      open: { title: 'ใช้แบบ “ไม่ต้องกรอกอะไร”?', body: esc(MODE_TEXT.open[1]), confirmLabel: 'ใช้แบบนี้ (งานเล่น ๆ)' },
      name: { title: 'ใช้แบบ “กรอกชื่อหรือรหัสพนักงาน”?', body: esc(NAME_WARNING) + '<br><br>ต้องใส่รายชื่อพนักงานก่อน คนถึงจะเข้าโหวตได้', confirmLabel: 'ใช้แบบนี้' },
    }[r.value];
    if (ask && !(await confirmDialog({ ...ask, cancelLabel: 'ไม่เปลี่ยน', danger: false }))) return renderMain();
    act(r, 'mode', () => api('PUT', '/api/admin/event', { accessMode: r.value }), 'เปลี่ยนวิธีเข้าโหวตแล้ว');
  }));
  main.querySelectorAll('input[data-dl]').forEach((i) => i.addEventListener('input', () => { (A.dlDraft ||= {})[i.dataset.dl] = i.value; }));
  const et = main.querySelector('#entry-topic');
  if (et) et.addEventListener('change', () => { A.entryTopic = et.value; });
  const ta = main.querySelector('#roster');
  if (ta) ta.addEventListener('input', () => { A.rosterDraft = ta.value; });
  const dn = main.querySelector('#dept-new');
  if (dn) dn.addEventListener('input', () => { A.deptDraft = dn.value; });
  const mt = main.querySelector('#mail-text');
  if (mt) mt.addEventListener('input', () => { A.mailDraft = mt.value; });
  const mq = main.querySelector('#mail-q');
  if (mq) mq.addEventListener('input', () => { A.mailQuery = mq.value; refreshMailList(); });
}

async function loadRoster() {
  if (A.rosterLoading) return;
  A.rosterLoading = true;
  try { A.rosterText = (await api('GET', '/api/admin/roster')).text; }
  catch (e) { A.rosterText = ''; A.errors.roster = e.message; }
  A.rosterLoading = false;
  scheduleRender();
}

function onSubmit(e) {
  e.preventDefault();
  const f = e.currentTarget;
  const btn = e.submitter || f.querySelector('button');
  const v = Object.fromEntries(new FormData(f));
  const kind = f.dataset.form;
  if (kind === 'new-topic') {
    act(btn, 'new-topic', async () => {
      const t = await api('POST', '/api/admin/topics', { title: v.title, maxVotes: Number(v.maxVotes), remark: v.remark, ...voteNoteBody(v) });
      if (WIDE.matches) A.openTopics.clear(); // wide: one opened topic at a time, the new one
      A.openTopics.add(t.id); saveOpen();
    }, 'สร้างหัวข้อแล้ว');
  } else if (kind === 'event') {
    act(btn, 'event', () => api('PUT', '/api/admin/event', { name: v.name, publicUrl: v.publicUrl }), 'บันทึกข้อมูลงานแล้ว');
  } else if (kind === 'bt-add') {
    const types = [...(A.st.bonusTypes || []), { name: v.name, points: Number(v.points) }];
    act(btn, 'bonus-types', () => api('PUT', '/api/admin/bonus-types', { types }), 'เพิ่มประเภทแล้ว');
  } else if (kind === 'dept-add') {
    const add = String(v.text || '').split(/[,\n]/).map((x) => x.replace(/\s+/g, ' ').trim()).filter(Boolean);
    if (!add.length) return;
    // a name that would be cut short is refused here, with the text kept so it can be shortened
    const long = add.filter((d) => deptLen(d) > DEPT_LEN);
    if (long.length) {
      A.deptDraft = v.text;
      A.errors.dept = `ชื่อแผนกยาวได้ไม่เกิน ${DEPT_LEN} ตัวอักษร · ย่อชื่อนี้ก่อน: ${long.map((d) => `“${d}” (${deptLen(d)} ตัว)`).join(', ')}`;
      renderMain();
      const ta = $('#dept-new'); if (ta) ta.focus();
      return;
    }
    act(btn, 'dept', async () => {
      const r = await api('PUT', '/api/admin/event', { departments: [...(A.st.event.departments || []), ...add] });
      A.deptDraft = undefined;
      return r;
    }, 'เพิ่มแผนกแล้ว');
  } else if (kind === 'codes') {
    act(btn, 'codes', () => api('POST', '/api/admin/codes', { count: Number(v.count) }), 'สร้างรหัสแล้ว');
  } else if (kind === 'roster') {
    act(btn, 'roster', async () => {
      const r = await api('PUT', '/api/admin/roster', { text: v.text });
      A.rosterText = r.rosterText; A.rosterDraft = undefined;
      return r;
    }, 'บันทึกรายชื่อแล้ว');
  } else if (kind === 'mail-add') {
    act(btn, 'mail', async () => {
      const r = await api('POST', '/api/admin/mail/recipients', { text: v.text });
      A.mailDraft = undefined;
      toast(`เพิ่ม ${r.added.toLocaleString('th-TH')} อีเมลแล้ว${r.skipped ? ` · ข้ามอีเมลที่มีอยู่แล้ว ${r.skipped.toLocaleString('th-TH')} รายการ` : ''} · ยังไม่ได้ส่ง`);
      return r;
    });
  }
}

async function onAct(e) {
  const b = e.currentTarget;
  const { act: a, id, cid } = b.dataset;
  const t = id && findT(id);
  const area = A.tab === 'screen' ? 'screen' : 't-' + id;
  switch (a) {
    case 'c-menu': {
      const c = t.contestants.find((x) => x.id === cid);
      openMenu(b, [
        { icon: 'pencil', label: 'แก้ไขชื่อและรูป', run: () => contestantDialog(t, c) },
        { icon: 'trash', label: 'ลบผู้เข้าประกวด', danger: true, run: () => delContestant(b, t, cid) },
      ]);
      break;
    }
    case 'show-all': A.showAll.add(id); renderMain(); break;
    case 'res-topic': A.resTopic = id; renderMain(); document.querySelector(`[data-act=res-topic][data-id="${id}"]`)?.focus({ preventScroll: true }); break;
    case 'scroll-to': { const el = document.getElementById(b.dataset.to); if (el) { el.scrollIntoView({ block: 'start', behavior: 'smooth' }); (el.querySelector('summary') || el).focus({ preventScroll: true }); } break; }
    case 'people-load':
      act(b, 'people', async () => { A.people = await api('GET', '/api/admin/participants'); }, null);
      break;
    case 'bt-del': {
      const types = (A.st.bonusTypes || []).filter((x) => x.id !== b.dataset.bid);
      act(b, 'bonus-types', () => api('PUT', '/api/admin/bonus-types', { types }), 'ลบประเภทแล้ว');
      break;
    }
    case 'dept-del': {
      const ds = [...(A.st.event.departments || [])];
      ds.splice(Number(b.dataset.i), 1);
      act(b, 'dept', () => api('PUT', '/api/admin/event', { departments: ds }), 'ลบแผนกแล้ว');
      break;
    }
    case 'toggle':
      // wide layout: one opened topic at a time, so opening one closes the other (and closing leaves none open)
      if (topicOpen(id)) { if (WIDE.matches) A.openTopics.clear(); else A.openTopics.delete(id); }
      else { if (WIDE.matches) A.openTopics.clear(); A.openTopics.add(id); }
      saveOpen(); renderMain();
      document.querySelector(`[data-act=toggle][data-id="${id}"]`)?.focus();
      // wide layout: the opened topic sits at the top of the right column; opened from lower down the list it would be
      // above the screen, so bring it into view (scroll-margin keeps it clear of the top bar)
      if (WIDE.matches && topicOpen(id)) {
        const card = document.querySelector('.t-detail .topic-card');
        const top = card?.getBoundingClientRect().top;
        if (card && (top < 0 || top > innerHeight * 0.6)) card.scrollIntoView({ block: 'start' });
      }
      break;
    case 'close-in':
      act(b, area, () => api('PUT', `/api/admin/topics/${id}`, { closeInMin: Number(b.dataset.min) }), `“${t.title}” จะปิดโหวตใน ${b.dataset.min} นาที`); break;
    case 'close-at': {
      const v = A.dlDraft?.[id] || $(`input[data-dl="${id}"]`)?.value;
      if (!v) { A.errors[area] = 'เลือกเวลาปิดก่อน'; renderMain(); break; }
      const [hh, mm] = v.split(':').map(Number);
      const d = new Date(); d.setHours(hh, mm, 0, 0);
      if (d.getTime() <= Date.now()) d.setDate(d.getDate() + 1); // a time already passed today means tomorrow
      act(b, area, async () => { const r = await api('PUT', `/api/admin/topics/${id}`, { closesAt: d.getTime() + serverSkew }); delete A.dlDraft[id]; return r; }, `“${t.title}” จะปิดโหวตเวลา ${v} น.`); break;
    }
    case 'close-clear':
      act(b, area, () => api('PUT', `/api/admin/topics/${id}`, { closesAt: null }), 'ยกเลิกเวลาปิดแล้ว'); break;
    case 'status': {
      // closing a topic turned its photo intake off; reopening does not turn it back on, so say so
      const reopen = b.dataset.to === 'open' && t.status === 'closed' && !t.entries?.open;
      const msg = b.dataset.to !== 'open' ? `ปิดโหวต “${t.title}” แล้ว`
        : reopen ? `เปิดโหวต “${t.title}” อีกครั้งแล้ว · รับรูปจากแขกยังปิดอยู่ เปิดได้ที่ “รับรูปจากแขก”` : `เปิดโหวต “${t.title}” แล้ว`;
      act(b, area, () => api('PUT', `/api/admin/topics/${id}`, { status: b.dataset.to }), msg); break;
    }
    case 'move':
      act(b, area, () => api('POST', `/api/admin/topics/${id}/move`, { dir: b.dataset.dir })); break;
    case 'edit-t': topicDialog(t); break;
    case 'add-c': contestantDialog(t, null); break;
    case 'bonus-c': bonusDialog(t.id, cid); break;
    case 'copy-c': copyContestantsDialog(t); break;
    case 'zoom-c': { const c = t && t.contestants.find((x) => x.id === cid); if (c && c.photo) showPhoto(c, b); break; }
    case 'edit-c': contestantDialog(t, t.contestants.find((c) => c.id === cid)); break;
    case 'del-t': {
      const ok = await confirmDialog({
        title: `ลบหัวข้อ “${t.title}”?`,
        body: `ผู้เข้าประกวด ${t.contestants.length} คน${t.voters ? ` และโหวต ${t.voters} คน` : ''} ในหัวข้อนี้จะหายไปด้วย ย้อนกลับไม่ได้`,
        confirmLabel: 'ลบหัวข้อนี้', cancelLabel: 'เก็บไว้',
      });
      if (ok) act(b, area, () => api('DELETE', `/api/admin/topics/${id}`), 'ลบหัวข้อแล้ว');
      break;
    }
    case 'del-c': delContestant(b, t, cid); break;
    case 'cheer-set':
      act(b, 'cheer', () => api('PUT', '/api/admin/cheers', { [b.dataset.k]: !A.st.cheer[b.dataset.k] })); break;
    case 'cheer-clear':
      act(b, 'cheer', () => api('POST', '/api/admin/cheers/hide', { all: true }), 'ล้างจอแล้ว'); break;
    case 'cheer-hide':
      act(b, 'cheer', () => api('POST', '/api/admin/cheers/hide', { id: Number(b.dataset.id) })); break;
    case 'cheer-mute':
      act(b, 'cheer', () => api('POST', '/api/admin/cheers/mute', { id: Number(b.dataset.id) }), 'บล็อกแล้ว ข้อความของคนนี้จะไม่ขึ้นจออีก'); break;
    case 'cheer-unmute':
      act(b, 'cheer', () => api('DELETE', '/api/admin/cheers/mute'), 'ปลดบล็อกแล้ว'); break;
    case 'cheer-words':
      act(b, 'cheer', () => api('PUT', '/api/admin/cheers', { words: $('#cheer-words').value }), 'บันทึกคำแล้ว'); break;
    case 'mode':
      act(b, 'screen', () => api('PUT', '/api/admin/screen', { mode: b.dataset.mode })); break;
    case 'intro':
      act(b, 'screen', () => api('PUT', '/api/admin/screen', { introIndex: Number(b.dataset.i) })); break;
    case 'step':
      act(b, 'screen', () => api('PUT', '/api/admin/screen', { revealStep: Number(b.dataset.step) })); break;
    case 'del-codes': {
      const st = A.st, desk = st.desk?.codes || 0;
      const ok = await bigConfirm({
        title: 'ลบรหัสโหวตทั้งหมด?',
        lose: [
          `รหัสบัตรที่พิมพ์ <b>${nf(st.codes.total)}</b> รหัส ใช้ไม่ได้ทันที`,
          desk ? `บัตรที่แขกรับจากจุดลงทะเบียน <b>${nf(desk)}</b> ใบ ใช้ไม่ได้ ตัวนับกลับเป็น 0` : 'ตัวนับ "รับบัตรที่จุดลงทะเบียนแล้ว" กลับเป็น 0',
          `คนที่เข้าด้วยบัตรเหล่านี้แล้ว <b>${nf(st.codes.used)}</b> คน ออกจากระบบ พร้อมชื่อและแผนกที่กรอกไว้`,
        ],
        keep: 'รหัสที่ส่งทางอีเมลยังอยู่',
        links: st.participants?.joined ? [['/api/admin/participants.csv', 'รายชื่อผู้เข้าร่วม CSV']] : [],
        word: 'ลบรหัส', confirmLabel: 'ลบรหัสทั้งหมด',
      });
      if (ok) act(b, 'danger', () => api('DELETE', '/api/admin/codes'), 'ลบรหัสแล้ว');
      break;
    }
    case 'revoke-card': revokeCardDialog(); break;
    case 'card-list': cardListDialog(); break;
    case 'purge-unlisted': {
      const n = A.st.roster.unlistedWithVotes;
      const ok = await confirmDialog({ title: `ลบโหวตของ ${n} คนที่ไม่อยู่ในรายชื่อ?`, body: 'คะแนนที่คนกลุ่มนี้โหวตไว้ทุกหัวข้อจะหายไป ย้อนกลับไม่ได้', confirmLabel: 'ลบโหวตกลุ่มนี้', cancelLabel: 'เก็บไว้' });
      if (ok) act(b, 'roster', () => api('POST', '/api/admin/roster/purge-unlisted'), 'ลบโหวตแล้ว');
      break;
    }
    case 'mail-filter':
      A.mailFilter = b.dataset.f; renderMain(); break;
    case 'mail-test': mailTestDialog(); break;
    case 'mail-send': {
      const which = b.dataset.which;
      const m = A.st.mail;
      const r = which === 'one' && A.mail?.recipients.find((x) => x.id === id);
      let max;
      if (which !== 'one') {
        const nf = (x) => x.toLocaleString('th-TH');
        const count = { pending: m.pending, stale: m.stale, failed: m.failed }[which];
        const p = m.provider;
        const left = quotaLeft(m);
        const over = count > left;
        const counted = p && p.limit ? `${esc(p.label)} ส่งได้ราววันละ ${nf(p.limit)} ฉบับ · 24 ชั่วโมงที่ผ่านมาส่งไปแล้ว ${nf(p.sent24h)} ฉบับ` : '';
        if (over) {
          const ok = await confirmDialog({
            title: left ? `ส่งได้อีกราว ${nf(left)} ฉบับ จาก ${nf(count)}` : `ช่วงนี้ส่งครบจำนวนต่อวันของ ${p.label} แล้ว`,
            body: `${counted}<br>${left
              ? `แนะนำให้ส่ง ${nf(left)} ฉบับก่อน อีก ${nf(count - left)} คนยังอยู่ในรายชื่อตามเดิม กดปุ่มเดิมส่งต่อได้เมื่อครบ 24 ชั่วโมง`
              : `ถ้าส่งตอนนี้ ${esc(p.label)} มักไม่รับ แล้วระบบจะหยุดส่งทั้งชุด รอให้ครบ 24 ชั่วโมงก่อนดีกว่า`}
              <br><span class="small muted">นับเฉพาะที่ส่งจากระบบนี้ ถ้าบัญชีเดียวกันส่งอีเมลอื่นด้วย จะเหลือน้อยกว่านี้</span>`,
            confirmLabel: left ? `ส่ง ${nf(left)} ฉบับก่อน` : 'ลองส่งอยู่ดี', cancelLabel: 'ยังไม่ส่ง', danger: !left,
          });
          if (!ok) break;
          if (left) max = left;
        } else if (which !== 'failed') {
          const ok = await confirmDialog({
            title: `ส่งรหัสโหวตทางอีเมลให้ ${nf(count)} คน?`,
            body: `ส่งด้วย ${esc(p ? p.label : '')} ในชื่อ ${esc(m.from || '')}<br>ลิงก์ในอีเมลพาไป ${esc(A.st.voteUrl)}${A.st.publicLink ? '' : ' (เปิดได้เฉพาะตอนต่อ Wi-Fi วงเดียวกับเครื่องนี้)'}${counted ? `<br>${counted} ส่งชุดนี้แล้วจะเหลือราว ${nf(left - count)} ฉบับ` : ''}`,
            confirmLabel: `ส่ง ${nf(count)} ฉบับ`, cancelLabel: 'ยังไม่ส่ง', danger: false,
          });
          if (!ok) break;
        }
      }
      act(b, 'mail', () => api('POST', '/api/admin/mail/send', which === 'one' ? { which, id } : { which, max }),
        r ? `กำลังส่งไปที่ ${r.email}` : max ? `เริ่มส่ง ${max.toLocaleString('th-TH')} ฉบับแล้ว ดูสถานะได้ในรายชื่อด้านล่าง` : 'เริ่มส่งแล้ว ดูสถานะได้ในรายชื่อด้านล่าง');
      break;
    }
    case 'mail-del': {
      const r = A.mail?.recipients.find((x) => x.id === id);
      if (!r) break;
      const ok = await confirmDialog({
        title: `ลบ ${r.email}?`,
        body: r.status === 'sent' || r.sends ? 'รหัสในอีเมลที่ส่งไปแล้วจะใช้ไม่ได้ทันที ถ้าพิมพ์อีเมลผิด ให้ลบแล้วเพิ่มอีเมลที่ถูกใหม่ จะได้รหัสใหม่' : 'อีเมลนี้ยังไม่ได้ส่ง ลบแล้วรหัสของอีเมลนี้จะถูกลบด้วย',
        confirmLabel: 'ลบอีเมลนี้', cancelLabel: 'เก็บไว้',
      });
      if (ok) act(b, 'mail', () => api('DELETE', `/api/admin/mail/recipients/${id}`), 'ลบอีเมลแล้ว');
      break;
    }
    case 'hide-setup': try { localStorage.setItem(SETUP_HIDDEN_KEY, '1'); } catch { /* storage blocked */ } renderMain(); break;
    case 'in-open': {
      const on = b.dataset.to === '1';
      act(b, area, () => api('PUT', `/api/admin/topics/${id}`, { entries: { open: on } }), on ? `เปิดรับรูปหัวข้อ “${t.title}” แล้ว` : `ปิดรับรูปหัวข้อ “${t.title}” แล้ว`);
      break;
    }
    case 'gv': {
      const on = b.dataset.to === '1';
      // votes cast before the switch still count in the total: say so (t.voters: guests who voted in this topic)
      const kept = t.voters ? ` · โหวตที่แขกส่งไว้แล้ว ${nf(t.voters)} ใบยังนับรวม` : '';
      act(b, area, () => api('PUT', `/api/admin/topics/${id}`, { guestVoting: on }), on ? `เปิดให้แขกโหวต “${t.title}” แล้ว` : `“${t.title}” แข่งด้วยคะแนนพิเศษอย่างเดียวแล้ว · แขกกดโหวตไม่ได้${kept}`);
      break;
    }
    case 'gv-note': guestNoteDialog(t); break;
    case 'in-mode':
      act(b, area, () => api('PUT', `/api/admin/topics/${id}`, { entries: { mode: b.dataset.mode } }), b.dataset.mode === 'auto' ? 'รูปจากแขกจะขึ้นทันที' : 'รูปจากแขกจะรอให้อนุมัติก่อน');
      break;
    case 'entry-ok': {
      const topicId = b.dataset.topic || $('#entry-topic')?.value || A.st.topics[0]?.id;
      A.entryTopic = topicId;
      reviewAct(b, () => api('POST', `/api/admin/entries/${id}/approve`, { topicId }), 'เพิ่มเป็นผู้เข้าประกวดแล้ว');
      break;
    }
    case 'entry-no': {
      const ok = await confirmDialog({ title: 'ไม่อนุมัติรูปนี้?', body: 'รูปจะถูกลบ แขกจะเห็นว่า “ไม่ผ่านการตรวจ”', confirmLabel: 'ไม่อนุมัติ', cancelLabel: 'เก็บไว้' });
      if (ok) reviewAct(b, () => api('POST', `/api/admin/entries/${id}/reject`), 'ไม่อนุมัติแล้ว');
      break;
    }
    case 'change-ok':
      reviewAct(b, () => api('POST', `/api/admin/entries/${id}/change/approve`), 'เปลี่ยนเป็นรูปใหม่แล้ว');
      break;
    case 'change-no': {
      const ok = await confirmDialog({ title: 'ไม่อนุมัติรูปใหม่?', body: 'รูปใหม่จะถูกลบ ผู้เข้าประกวดใช้รูปเดิมต่อ แขกจะเห็นว่ารูปใหม่ไม่ผ่านการตรวจ', confirmLabel: 'ไม่อนุมัติ', cancelLabel: 'เก็บไว้' });
      if (ok) reviewAct(b, () => api('POST', `/api/admin/entries/${id}/change/reject`), 'ไม่อนุมัติรูปใหม่แล้ว');
      break;
    }
    case 'entries-clear': {
      const es = A.st.entries || [];
      const intake = A.st.topics.filter((x) => x.entries?.open);
      if (intake.length) { A.errors.danger = `ยังรับรูปอยู่ใน ${intake.map((x) => `“${x.title}”`).join(', ')} · ปิดรับรูปทุกหัวข้อก่อน จึงล้างได้`; renderMain(); break; }
      const n = (f) => es.filter(f).length;
      const ok = await bigConfirm({
        title: 'ล้างรายการรูปจากแขก?',
        lose: [
          `รูปที่ยังรอตรวจ <b>${nf(n((e) => e.status === 'pending'))}</b> รูป ถูกลบ`,
          `รูปที่แขกขอเปลี่ยนและยังรอตรวจ <b>${nf(n((e) => e.change))}</b> รูป ถูกลบ`,
          `รายการทั้งหมด <b>${nf(es.length)}</b> รายการ หายจากหน้านี้ แขกแก้รูปที่ส่งไปแล้วไม่ได้อีก`,
        ],
        keep: 'ผู้เข้าประกวดที่อนุมัติแล้วยังอยู่ในหัวข้อตามเดิม พร้อมรูปและคะแนน · ใช้หลังจบงาน ต้องปิดรับรูปทุกหัวข้อก่อน',
        word: 'ล้างรูป', confirmLabel: 'ล้างรายการ',
      });
      if (ok) act(b, 'danger', () => api('DELETE', '/api/admin/entries'), 'ล้างรายการแล้ว');
      break;
    }
    case 'factory-reset': {
      const st = A.st;
      const contestants = st.topics.reduce((k, x) => k + (x.contestants || []).length, 0);
      const ok = await bigConfirm({
        title: 'เริ่มใหม่ทั้งหมด?',
        lose: [
          `หัวข้อ <b>${nf(st.topics.length)}</b> หัวข้อ และผู้เข้าประกวด <b>${nf(contestants)}</b> คน พร้อมรูป`,
          `ประเภทคะแนนพิเศษ <b>${nf((st.bonusTypes || []).length)}</b> ประเภท`,
          `รูปส่งประกวดจากแขก <b>${nf((st.entries || []).length)}</b> รูป`,
          `รายชื่ออีเมล <b>${nf(st.mail?.total || 0)}</b> คน (รหัสที่ส่งไปแล้วใช้ไม่ได้)`,
          `รายชื่อโหมดชื่อ <b>${nf(st.roster?.count || 0)}</b> คน`,
          'ตั้งค่างานกลับเป็นค่าเริ่มต้น (ชื่องาน วิธีเข้าโหวต "ลิงก์ที่ QR พาไป" แผนก การตั้งค่าเชียร์ จอใหญ่)',
        ],
        keep: 'ทำแล้วย้อนกลับไม่ได้ · ยังอยู่: แอดมินยังล็อกอินอยู่ · รูปใน Google Drive ไม่ถูกลบ<br>เลขบัตรเริ่มใหม่ที่ 001 บัตรเก่าใช้ไม่ได้เพราะรหัสถูกลบ · ถ้าส่งบัตรทาง Slack ให้ล้างโฟลเดอร์ <code>tools/slack-cards/work/</code> (รูปบัตร ZIP index.csv sent-log.csv และแผนการส่ง) ก่อนทำบัตรใหม่',
        word: 'เริ่มใหม่', confirmLabel: 'เริ่มใหม่ทั้งหมด',
      });
      if (ok) act(b, 'danger', async () => {
        const r = await api('POST', '/api/admin/factory-reset', { confirm: 'เริ่มใหม่' });
        // drop what this page kept from the old data
        A.openTopics.clear(); saveOpen();
        A.rosterText = undefined; A.rosterDraft = undefined; A.mailDraft = undefined; A.mail = undefined;
        return r;
      }, 'เริ่มใหม่ทั้งหมดแล้ว');
      break;
    }
    case 'reset': {
      const st = A.st;
      const bonusN = st.topics.reduce((k, x) => k + (x.bonus || []).length, 0);
      const ok = await bigConfirm({
        title: 'ล้างผลโหวตทั้งหมด?',
        lose: [
          `โหวต <b>${nf(st.ballotCount)}</b> รายการ ใน <b>${nf(st.topics.length)}</b> หัวข้อ`,
          `คนที่เข้าโหวตแล้ว <b>${nf(st.voterCount)}</b> คน ออกจากระบบ ต้องเข้าใหม่${st.event.accessMode === 'code' ? 'ด้วยบัตรเดิม' : ''}`,
          `คะแนนพิเศษ <b>${nf(bonusN)}</b> รายการ`,
          ...(st.event.accessMode === 'code' ? [`ชื่อและแผนกที่ผู้เข้าร่วมกรอกไว้ <b>${nf(st.participants?.filled)}</b> คน`] : []),
        ],
        keep: 'หัวข้อ ผู้เข้าประกวด รหัสโหวต และรายชื่ออีเมลยังอยู่',
        links: [['/api/admin/results.csv', 'ผลโหวต CSV'], ...(st.participants?.joined ? [['/api/admin/participants.csv', 'รายชื่อผู้เข้าร่วม CSV']] : [])],
        word: 'ล้างผล', confirmLabel: 'ล้างผลโหวต',
      });
      if (ok) act(b, 'danger', async () => {
        const r = await api('POST', '/api/admin/reset-votes', { confirm: 'ล้างผล' });
        try { localStorage.setItem(REHEARSED_KEY, '1'); } catch { /* storage blocked */ }
        return r;
      }, 'ล้างผลโหวตแล้ว');
      break;
    }
  }
}

/** approve or reject one waiting photo: its row leaves the list, so keyboard focus goes on to the next waiting row
 *  (or the one before it), then to the topic's "รับรูปจากแขก" switch (orphans: the topic picker) instead of the page top */
async function reviewAct(b, fn, okMsg) {
  const id = b.dataset.id, li = b.closest('li'), list = li?.parentElement;
  const ids = list ? [...list.children].map((x) => x.querySelector('.rv-a [data-id]')?.dataset.id).filter(Boolean) : [];
  const at = ids.indexOf(id), order = [...ids.slice(at + 1), ...ids.slice(0, Math.max(0, at)).reverse()];
  const sw = b.closest('.intake')?.querySelector('[data-act="in-open"]')?.dataset.id;
  await act(b, entryArea(id), fn, okMsg);
  const ae = document.activeElement;
  if (ae && ae !== document.body && ae.isConnected) return; // still on the row (it failed) or the admin moved on
  const main = $('#main');
  for (const next of order) {
    const row = main?.querySelector(`.rv-a [data-id="${CSS.escape(next)}"]`)?.closest('.rv-a');
    const btn = row && [...row.querySelectorAll('button')].find((x) => !x.disabled);
    if (btn) { btn.focus({ preventScroll: true }); return; }
  }
  (sw ? main?.querySelector(`[data-act="in-open"][data-id="${CSS.escape(sw)}"]`) : main?.querySelector('#entry-topic'))?.focus({ preventScroll: true });
}

/* small deletion: a simple confirm */
async function delContestant(b, t, cid) {
  const c = t.contestants.find((x) => x.id === cid);
  if (!c) return;
  const row = t.results.find((r) => r.id === cid);
  const pts = row ? row.total : 0;
  const ok = await confirmDialog({
    title: `ลบ “${c.number} ${c.name}”?`,
    body: pts ? `คะแนนที่ได้ไปแล้ว ${pts} คะแนน${row.bonus ? ` (รวมคะแนนพิเศษ ${row.bonus})` : ''} จะหายไปด้วย` : 'ยังไม่มีใครโหวตคนนี้',
    confirmLabel: 'ลบผู้เข้าประกวด', cancelLabel: 'เก็บไว้',
  });
  if (!ok) return;
  await act(b, 't-' + t.id, () => api('DELETE', `/api/admin/topics/${t.id}/contestants/${cid}`), 'ลบผู้เข้าประกวดแล้ว');
  // the row is gone: keyboard focus moves to the topic's "+ เพิ่ม" (on failure the row and its ⋯ stay)
  const sel = (a) => document.querySelector(`#main [data-act="${a}"][data-id="${t.id}"]${a === 'c-menu' ? `[data-cid="${cid}"]` : ''}`);
  (sel('c-menu') || sel('add-c'))?.focus({ preventScroll: true });
}
/* ---------- dialogs (not touched by live re-render) ---------- */

/** a form in a dialog. opts: head (html instead of the title), cls (extra classes), cancelLabel,
 *  note (html left of the buttons), focus (false: focus a button rather than the first field; a selector: that element). No submitLabel = close only. */
/** an error inside an open dialog, where a toast would sit hidden under it; 401 closes it and asks to sign in again */
function dlgFail(dlg, er, fallback = 'ทำรายการไม่สำเร็จ ลองอีกครั้ง', at) {
  if (er && er.status === 401) { dlg.close(); renderLogin('หมดเวลาเข้าสู่ระบบ กรุณาเข้าใหม่'); return; }
  dlgSay(dlg, (er && er.message) || fallback, true, at);
}
/** a message line in a dialog (`at`: one of its .dlg-msg boxes, default the one at the top): an error (role=alert)
 *  or what just happened (the box's role=status line); '' clears it. Scrolled into view, as a sheet may be scrolled. */
function dlgSay(dlg, msg, bad = false, at = dlg.querySelector('.dlg-msg')) {
  const err = at?.querySelector('.dlg-err'), ok = at?.querySelector('.dlg-ok'); // ok: a live region from the start
  if (!err || !ok) return;
  dlg.querySelectorAll('.dlg-err, .dlg-ok').forEach((x) => { x.innerHTML = ''; });
  err.innerHTML = msg && bad ? `<div class="banner banner-error" role="alert">${icon('alert')}<span>${esc(msg)}</span></div>` : '';
  ok.innerHTML = msg && !bad ? `<div class="banner banner-success">${icon('check')}<span>${esc(msg)}</span></div>` : '';
  if (msg) at.scrollIntoView({ block: 'nearest' });
}
const DLG_MSG = '<div class="dlg-msg"><div class="dlg-err"></div><div class="dlg-ok" role="status"></div></div>';
function formDialog(title, fieldsHtml, submitLabel, onSave, afterOpen, opts = {}) {
  const dlg = document.createElement('dialog');
  dlg.className = ['dlg', ...(opts.cls || [])].join(' ');
  dlg.setAttribute('aria-labelledby', 'dlg-h');
  dlg.innerHTML = `<form class="dlg-body" novalidate>
    ${opts.head || `<h2 id="dlg-h" class="dlg-title">${esc(title)}</h2>`}
    ${DLG_MSG}
    ${fieldsHtml}
    <div class="dlg-actions">${opts.note ? `<span class="dlg-note">${opts.note}</span>` : ''}<button type="button" class="btn btn-ghost" data-cancel>${esc(opts.cancelLabel || 'ยกเลิก')}</button>${submitLabel ? `<button class="btn btn-primary">${esc(submitLabel)}</button>` : ''}</div>
  </form>`;
  // the control that opened the dialog: a save re-renders the page, so the browser's own return of focus may find
  // that button gone; then focus goes to its new copy instead of the top of the page
  const main = $('#main'), back = main && focusKey(main);
  document.body.append(dlg);
  const form = dlg.querySelector('form');
  dlg.querySelector('[data-cancel]').addEventListener('click', () => dlg.close());
  dlg.addEventListener('close', () => {
    dlg.remove();
    if (A.pending) { A.pending = false; renderMain(); }
    const ae = document.activeElement;
    if (back && (!ae || ae === document.body || !ae.isConnected)) $('#main')?.querySelector(back)?.focus({ preventScroll: true });
  });
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const go = form.querySelector('.btn-primary');
    if (!go || go.disabled) return;
    busy(go, async () => {
      // a success clears every error banner on the page, like act(): old failures are no longer current
      try { await onSave(form); A.errors = {}; A.pending = true; dlg.close(); }
      catch (er) { dlgFail(dlg, er); }
    });
  });
  // bottom sheets: a tap on the backdrop closes them like the close button
  if ((opts.cls || []).includes('dlg-sheet')) dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });
  dlg.showModal();
  afterOpen && afterOpen(dlg);
  if (typeof opts.focus === 'string') dlg.querySelector(opts.focus)?.focus({ preventScroll: true });
  else if (opts.focus === false) (form.querySelector('[data-step="1"]') || dlg.querySelector('[data-cancel]')).focus();
  else form.querySelector('input:not([type=checkbox]), select')?.focus();
}

function topicDialog(t) {
  formDialog('แก้ไขหัวข้อ', `
    <div class="field"><label for="et-title">ชื่อหัวข้อ</label><input id="et-title" name="title" class="input" maxlength="120" value="${esc(t.title)}"></div>
    <div class="field"><label for="et-max">แต่ละคนเลือกได้ (คน)</label><input id="et-max" name="maxVotes" class="input" type="number" min="1" max="50" value="${t.maxVotes}" inputmode="numeric">
      <p class="hint">1 = คนละ 1 โหวต · มากกว่า 1 = เลือกได้หลายคนไม่เกินจำนวนนี้</p></div>
    <div class="field"><label for="et-remark">หมายเหตุ (ไม่บังคับ)</label>
      <textarea id="et-remark" name="remark" class="input" rows="4" maxlength="1000" placeholder="เช่น เกณฑ์การตัดสิน ใครเป็นคนดูแลหัวข้อนี้">${esc(t.remark || '')}</textarea>
      <p class="hint">เห็นเฉพาะในหน้าแอดมิน ไม่ขึ้นหน้าโหวตหรือจอใหญ่</p></div>
    ${voteNoteField('et', t)}
    ${entryNoteField('et', t)}`,
  'บันทึกหัวข้อ', async (f) => {
    const v = Object.fromEntries(new FormData(f));
    await api('PUT', `/api/admin/topics/${t.id}`, { title: v.title, maxVotes: Number(v.maxVotes), remark: v.remark, ...voteNoteBody(v) });
    toast('บันทึกหัวข้อแล้ว');
  });
}

/* "ยกเลิกบัตรใบเดียว": type the code on the card, see which card it is and who joined with it, then cancel only that one.
   The server ends that card's sessions and removes its votes (DELETE /api/admin/codes/:code). */
const RC_KIND = { card: 'บัตรเลขที่', desk: 'บัตรจากจุดลงทะเบียน ใบที่' };
const rcNorm = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
/** a used card's votes leave closed topics too: warn when results may already be out (the screen is revealing a
 *  closed topic, or some topic is closed), as cancelling then changes announced results and redraws the screen */
function rcResultsWarning() {
  const s = A.st.screen, onScreen = findT(s.topicId);
  const revealing = s.mode === 'reveal' && onScreen && onScreen.status === 'closed' ? onScreen : null;
  const closed = A.st.topics.filter((t) => t.status === 'closed' && t !== revealing); // the one on screen is named first
  if (!revealing && !closed.length) return '';
  const names = closed.slice(0, 3).map((t) => `“${esc(t.title)}”`).join(', ') + (closed.length > 3 ? ` และอีก ${nf(closed.length - 3)} หัวข้อ` : '');
  return `<div class="banner banner-warning rc-warn">${icon('alert')}<span><strong>ยกเลิกหลังประกาศผล ผลอาจเปลี่ยน</strong><br>
    ${revealing ? `จอใหญ่กำลังประกาศผล “${esc(revealing.title)}” อยู่ ถ้าบัตรนี้โหวตหัวข้อนั้น คะแนนและอันดับบนจอเปลี่ยนทันที${closed.length ? ' · ' : ''}` : ''}${closed.length ? `${revealing ? 'หัวข้ออื่นที่ปิดแล้ว' : 'หัวข้อที่ปิดแล้ว'}: ${names} · คะแนนของบัตรนี้ในหัวข้อเหล่านี้ถูกลบด้วย` : ''}</span></div>`;
}
/** prefill: a code to look up at once (from the card list); after: called when the dialog closes, done = cancelled */
function revokeCardDialog(prefill = '', after = null) {
  let shown = null; // { key: the typed code, normalised; card } once the lookup for what is in the field came back
  let seq = 0, done = false;
  formDialog('ยกเลิกบัตรใบเดียว', `
    <p class="small muted">ใช้เมื่อส่งบัตรผิดคน หรือแขกแจ้งว่าบัตรหายหรือถูกขโมย บัตรใบนี้จะใช้ไม่ได้ทันที บัตรใบอื่นไม่เปลี่ยน</p>
    <div class="field"><label for="rc-code">รหัสบนบัตร (8 ตัว)</label>
      <div class="rc-row"><input id="rc-code" name="code" class="input rc-input" autocomplete="off" autocapitalize="characters" autocorrect="off" spellcheck="false" maxlength="12" placeholder="ABCD-EFGH" aria-describedby="rc-hint">
        <button type="button" class="btn" data-rc-find>ค้นหาบัตร</button></div>
      <p class="hint" id="rc-hint">ดูจากบัตร คอลัมน์ “รหัส” ใน index.csv หรือบันทึกการส่งใน Slack · พิมพ์มีหรือไม่มีขีดก็ได้ · รหัสที่ส่งทางอีเมลยกเลิกที่ส่วน “ส่งรหัสทางอีเมล”</p></div>
    <div class="rc-found" id="rc-found" role="status"></div>`,
  'ยกเลิกบัตรใบนี้', async (f) => {
    const key = rcNorm(new FormData(f).get('code'));
    if (!shown || shown.key !== key) throw new Error('กด “ค้นหาบัตร” ก่อน แล้วตรวจว่าเป็นบัตรใบที่ต้องการ');
    const r = await api('DELETE', `/api/admin/codes/${encodeURIComponent(key)}`);
    A.st = r; done = true;
    toast(`ยกเลิกบัตร ${r.revoked.code} แล้ว · คนที่ใช้บัตรนี้ต้องรับบัตรใหม่ที่จุดลงทะเบียน`);
  }, (dlg) => {
    const input = dlg.querySelector('#rc-code'), box = dlg.querySelector('#rc-found'), go = dlg.querySelector('.btn-primary');
    go.classList.add('btn-danger-solid');
    go.disabled = true;
    const show = (html) => { box.innerHTML = html; };
    const find = async () => {
      const key = rcNorm(input.value), my = ++seq;
      shown = null; go.disabled = true; dlgSay(dlg, '');
      if (key.length < 6) { show(''); dlgSay(dlg, 'พิมพ์รหัสบนบัตรให้ครบ 8 ตัว', true); input.focus(); return; }
      show('<p class="small muted">กำลังค้นหา…</p>');
      try {
        const c = await api('GET', `/api/admin/codes/${encodeURIComponent(key)}`);
        if (my !== seq || rcNorm(input.value) !== key) return; // the field changed meanwhile
        shown = { key, card: c };
        const who = !c.used ? 'ยังไม่มีใครใช้บัตรนี้เข้าโหวต'
          : c.name ? `มีคนใช้เข้าโหวตแล้ว · ชื่อที่ให้ไว้: <b>${esc(c.name)}</b>${c.dept ? ` (${esc(c.dept)})` : ''}`
            : 'มีคนใช้เข้าโหวตแล้ว · ยังไม่ได้กรอกชื่อ';
        show(`${c.used ? rcResultsWarning() : ''}<div class="rc-card">
            <p class="rc-k">${c.no ? `${RC_KIND[c.kind]} ${nf(c.no)}` : c.kind === 'desk' ? 'บัตรจากจุดลงทะเบียน' : 'บัตรพิมพ์หรือรูปบัตร'}</p>
            <p class="rc-code">${esc(c.code)}</p>
            <p class="small">${who}</p>
            ${c.sentTo ? `<p class="small">ส่งใน Slack ให้: <b>${esc(c.sentTo.name || '')}</b> ${esc(c.sentTo.email)}</p>` : ''}
          </div>
          <ul class="rc-lose small">
            <li>รหัสและ QR บนบัตรใบนี้ใช้ไม่ได้ทันที</li>
            ${c.used ? '<li>คนที่เข้าด้วยบัตรนี้ออกจากระบบทุกเครื่อง ชื่อและแผนกที่กรอกไว้ถูกลบ</li><li>ถ้าบัตรนี้โหวตไปแล้ว คะแนนของบัตรนี้ถูกลบออกจากทุกหัวข้อ (รวมหัวข้อที่ปิดโหวตแล้ว) ได้บัตรใหม่แล้วโหวตใหม่ได้</li><li>ถ้าประกาศผลไปแล้ว ผลและอันดับอาจเปลี่ยน และจอใหญ่แสดงผลใหม่ทันที</li>' : ''}
            <li>บัตรใบอื่นใช้ได้ตามเดิม เลขที่บัตรใบอื่นในไฟล์ ZIP ไม่เปลี่ยน</li>
            <li>ย้อนกลับไม่ได้ · คนที่ถือบัตรนี้ต้องรับบัตรใหม่ที่จุดลงทะเบียน</li>
          </ul>`);
        go.disabled = false;
      } catch (er) {
        if (my !== seq) return;
        show('');
        dlgFail(dlg, er, 'ค้นหาไม่สำเร็จ ลองอีกครั้ง');
      }
    };
    dlg.querySelector('[data-rc-find]').addEventListener('click', find);
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); find(); } });
    input.addEventListener('input', () => {
      // a different code: the card shown no longer applies; 8 characters typed or pasted looks it up by itself
      if (shown && shown.key === rcNorm(input.value)) return;
      seq++; shown = null; go.disabled = true; show('');
      if (rcNorm(input.value).length === 8) find();
    });
    if (after) dlg.addEventListener('close', () => after(done)); // after formDialog's own close handling
    if (prefill) { input.value = prefill; find(); }
  }, { cls: ['dlg-revoke'] });
}

/* "ดูรายการบัตร": every printed and desk card, one row each (GET /api/admin/cards, admin only): number as in the ZIP,
   code, kind, joined or not and when, the name and department the guest typed, and "ยกเลิก…" per row.
   Search and filter run in the browser; only the rows are redrawn (search box, filter, scroll and focus stay), also
   when the live admin state says a card was used or cancelled. */
const CL_FILTERS = [['all', 'ทั้งหมด', () => true], ['used', 'ใช้แล้ว', (c) => c.used], ['unused', 'ยังไม่ใช้', (c) => !c.used]];
const CL_MAX = 1000; // rows drawn at once; search to see others
function cardListDialog() {
  const S = { cards: null, f: 'all', q: '', sig: '', timer: 0, error: '' };
  const sigOf = (st) => JSON.stringify([st.codes, st.desk, st.participants]); // changes when a card is used, cancelled or named
  formDialog('รายการบัตร', `
    <p class="hint">บัตรพิมพ์ รูปบัตร และบัตรจากจุดลงทะเบียน · เลขที่ตรงกับไฟล์ card-NNN ใน ZIP · ${A.st.codes.sentTo ? 'คอลัมน์ “ส่งให้” มาจาก sent-log.csv ที่นำเข้าล่าสุด นำเข้าใหม่หลังส่งรอบใหม่' : 'คอลัมน์ “ส่งให้” ว่างจนกว่าจะนำเข้า sent-log.csv ของเครื่องมือส่งบัตรใน Slack (ปุ่มในส่วนรหัสโหวตและบัตร)'}</p>
    <div class="cl-tools">
      <div class="field"><label for="cl-q" class="sr">ค้นหารหัส เลขที่ หรือชื่อ</label>
        <input id="cl-q" class="input" type="search" placeholder="ค้นหารหัส เลขที่ หรือชื่อ" autocomplete="off" spellcheck="false"></div>
      <div class="seg" role="group" aria-label="กรองบัตร">${CL_FILTERS.map(([k, label]) => `<button type="button" class="btn btn-sm" data-clf="${k}" aria-pressed="${k === 'all'}">${label} <span data-cln="${k}"></span></button>`).join('')}</div>
    </div>
    <p class="small muted cl-count" id="cl-count" role="status" aria-live="polite">กำลังโหลด…</p>
    <div class="cl-wrap" tabindex="-1">
      <table class="cl-table">
        <thead><tr><th scope="col">เลขที่</th><th scope="col">รหัส</th><th scope="col">ประเภท</th><th scope="col">สถานะ</th><th scope="col">ส่งให้ (Slack)</th><th scope="col">ผู้ใช้บัตร</th><th scope="col"><span class="sr">ยกเลิก</span></th></tr></thead>
        <tbody id="cl-body"></tbody>
      </table>
    </div>`, '', null, (dlg) => {
    const q = dlg.querySelector('#cl-q'), body = dlg.querySelector('#cl-body'), count = dlg.querySelector('#cl-count');
    const key = (s) => String(s || '').toLowerCase().replace(/[\s-]/g, '');
    // a card number as typed or as named in the ZIP ("7", "007", "card-007", "card-007.png"): that card comes first
    const numOf = (t) => { const m = /^(card-?)?(\d+)(\.png)?$/i.exec(t); return m ? { no: Number(m[2]), printed: !!m[1] } : null; };
    const exact = (c, n) => !!n && c.no === n.no && (!n.printed || c.kind === 'card');
    const match = (c, t) => {
      if (!t) return true;
      const n = numOf(t);
      if (exact(c, n)) return true;
      if (n && n.printed) return false; // "card-…" names a printed card's file, not a code or a name
      const lt = t.toLowerCase(), has = (v) => !!v && v.toLowerCase().includes(lt);
      return key(c.code).includes(key(t)) || has(c.name) || has(c.dept) || has(c.sentTo?.name) || has(c.sentTo?.email);
    };
    const row = (c) => `<tr>
        <td class="cl-no">${c.no ? (c.kind === 'card' ? `<span class="sr">บัตรเลขที่ </span>${nf(c.no)}` : `<span class="sr">โต๊ะลงทะเบียน ใบที่ </span>${nf(c.no)}`) : '–'}</td>
        <td class="cl-code">${esc(c.code)}</td>
        <td class="cl-kind"><span class="badge ${c.kind === 'desk' ? 'badge-draft' : 'badge-closed'}">${c.kind === 'desk' ? 'โต๊ะลงทะเบียน' : 'พิมพ์'}</span></td>
        <td class="cl-st">${c.used ? `<span class="badge badge-open">${icon('check')}เข้าร่วมแล้ว</span><span class="small muted">${c.joinedAt ? fmtTime(c.joinedAt) : ''}</span>` : '<span class="small muted">ยังไม่ใช้</span>'}</td>
        <td class="cl-to">${c.sentTo ? `${c.sentTo.name ? `<b>${esc(c.sentTo.name)}</b>` : ''}<span class="small muted">${esc(c.sentTo.email)}${c.sentTo.status === 'sent' ? '' : c.sentTo.status === 'test' ? ' · ทดสอบ' : ' · กำลังส่ง'}</span>` : ''}</td>
        <td class="cl-who">${c.name ? `<b>${esc(c.name)}</b>${c.dept ? `<span class="small muted">${esc(c.dept)}</span>` : ''}` : c.used ? '<span class="small muted">ยังไม่กรอกชื่อ</span>' : ''}</td>
        <td class="cl-act"><button type="button" class="btn btn-danger btn-sm" data-clrev="${esc(c.code)}" aria-label="ยกเลิกบัตร ${esc(c.code)}">ยกเลิก…</button></td>
      </tr>`;
    const draw = () => {
      if (!S.cards) { count.textContent = S.error || 'กำลังโหลด…'; return; }
      const all = S.cards, fn = CL_FILTERS.find(([k]) => k === S.f)[2];
      for (const [k, , f] of CL_FILTERS) dlg.querySelector(`[data-cln="${k}"]`).textContent = nf(all.filter(f).length);
      const t = S.q.trim(), n = numOf(t);
      const list = all.filter((c) => fn(c) && match(c, t));
      // exact number first (a printed card before a desk card with the same number); the rest keep their order
      const rank = (c) => (!exact(c, n) ? 2 : c.kind === 'card' ? 0 : 1);
      if (n) list.sort((x, y) => rank(x) - rank(y));
      // keep keyboard focus on the same card's button when the rows are redrawn
      const ae = document.activeElement, focusCode = ae && body.contains(ae) ? ae.dataset.clrev : null;
      body.innerHTML = list.slice(0, CL_MAX).map(row).join('') || `<tr><td colspan="7" class="muted small">${S.q ? 'ไม่พบบัตรที่ค้นหา' : 'ไม่มีบัตรในกลุ่มนี้'}</td></tr>`;
      if (focusCode) (body.querySelector(`[data-clrev="${CSS.escape(focusCode)}"]`) || q).focus({ preventScroll: true });
      count.textContent = `แสดง ${nf(Math.min(list.length, CL_MAX))} จาก ${nf(all.length)} ใบ${list.length > CL_MAX ? ' · พิมพ์ค้นหาเพื่อดูใบอื่น' : ''}`;
    };
    const load = async () => {
      try { const d = await api('GET', '/api/admin/cards'); S.cards = d.cards; S.error = ''; }
      catch (er) { if (er.status === 401) { dlg.close(); renderLogin('หมดเวลาเข้าสู่ระบบ กรุณาเข้าใหม่'); return; } S.error = `โหลดรายการไม่ได้: ${er.message}`; }
      if (dlg.isConnected) draw();
    };
    // live: reload when the admin state shows a card used, cancelled or named (at most twice a second)
    S.sig = sigOf(A.st);
    A.cardsLive = () => {
      const sig = sigOf(A.st);
      if (sig === S.sig) return;
      S.sig = sig; clearTimeout(S.timer); S.timer = setTimeout(load, 500);
    };
    dlg.addEventListener('close', () => { A.cardsLive = null; clearTimeout(S.timer); });
    q.addEventListener('input', () => { S.q = q.value; draw(); });
    dlg.querySelectorAll('[data-clf]').forEach((b) => b.addEventListener('click', () => {
      S.f = b.dataset.clf;
      dlg.querySelectorAll('[data-clf]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
      draw();
    }));
    body.addEventListener('click', (e) => {
      const b = e.target.closest('[data-clrev]');
      if (!b) return;
      const code = b.dataset.clrev;
      revokeCardDialog(code, (done) => {
        if (!dlg.isConnected) return;
        if (done) { S.cards = S.cards.filter((c) => c.code !== code); S.sig = sigOf(A.st); draw(); load(); }
        (body.querySelector(`[data-clrev="${CSS.escape(code)}"]`) || q).focus({ preventScroll: true });
      });
    });
    load();
  }, {
    cls: ['dlg-cards'], cancelLabel: 'ปิด',
    // on a phone the keyboard would cover the list: focus the list, and the search box opens the keyboard when tapped
    focus: matchMedia('(pointer: coarse)').matches ? '.cl-wrap' : undefined,
  });
}

function nextNumber(t) {
  const nums = t.contestants.map((c) => parseInt(c.number, 10)).filter((n) => !isNaN(n));
  return String(nums.length ? Math.max(...nums) + 1 : 1);
}

// Full-size contestant photo: the list shows a small square crop, but a costume is judged as a whole.
// Esc, the close button or a click outside the picture closes it; focus goes back to the photo that opened it.
function showPhoto(c, from) {
  const dlg = document.createElement('dialog');
  dlg.className = 'viewer';
  dlg.setAttribute('aria-label', `รูปหมายเลข ${c.number} ${c.name}`);
  dlg.innerHTML = `<div class="viewer-in"><img src="${esc(c.photo)}" alt="หมายเลข ${esc(c.number)} ${esc(c.name)}" decoding="async">
    <p><b>หมายเลข ${esc(c.number)}</b> ${esc(c.name)}</p><button type="button" class="btn" data-close>${icon('x')}ปิดรูป</button></div>`;
  document.body.append(dlg);
  dlg.addEventListener('close', () => {
    dlg.remove();
    // a live update may have redrawn the list meanwhile: find the photo's new copy
    const back = from?.isConnected ? from : document.querySelector(`[data-act="zoom-c"][data-cid="${c.id}"]`);
    back?.focus({ preventScroll: true });
  });
  dlg.addEventListener('click', (e) => { if (e.target === dlg || e.target.closest('[data-close]')) dlg.close(); });
  dlg.showModal();
  dlg.querySelector('[data-close]').focus();
}

/* bring contestants over from another topic, e.g. round-one finalists into the final (a copy: round one keeps its votes) */
function copyContestantsDialog(t) {
  const sources = A.st.topics.filter((x) => x.id !== t.id && x.contestants.length);
  // compare by the original contestant: the server stores the root of a copy chain in copiedFrom; older data may
  // hold the immediate source, so follow the chain (A→B→C: C's root is A), guarding against loops
  const byId = new Map(A.st.topics.flatMap((x) => x.contestants.map((c) => [c.id, c])));
  const origin = (id) => { const seen = new Set(); let c = byId.get(id); let o = id;
    while (c && c.copiedFrom && !seen.has(o)) { seen.add(o); o = c.copiedFrom; c = byId.get(o); } return o; };
  const already = new Set(t.contestants.map((c) => origin(c.id)));
  const pick = sources.find((x) => x.status === 'closed') || sources[0];
  const STATUS_TEXT = { draft: 'ยังไม่เปิดโหวต', open: 'เปิดโหวตอยู่', closed: 'ปิดโหวตแล้ว' };
  const listHtml = (src) => {
    const voted = src.voters > 0 || src.results.some((r) => r.bonus > 0);
    const tops = [3, 5, 10].filter((n) => n < src.results.length);
    return `<div class="copy-tools">
        <span class="small muted">${voted ? `เรียงตามคะแนน · ${STATUS_TEXT[src.status] || ''} · โหวตแล้ว ${src.voters} คน` : 'ยังไม่มีคนโหวต · เรียงตามหมายเลข'}</span>
        <div class="copy-quick" role="group" aria-label="เลือกเร็ว">
          ${voted ? tops.map((n) => `<button type="button" class="btn btn-sm" data-top="${n}">${n} อันดับแรก</button>`).join('') : ''}
          <button type="button" class="btn btn-sm" data-top="all">ทั้งหมด</button></div>
        <div class="copy-count"><span class="small" data-count></span>
          <button type="button" class="btn btn-ghost btn-sm" data-top="0">ล้างที่เลือก</button></div></div>
      <ul class="copy-list">${src.results.map((c) => {
        const has = already.has(origin(c.id));
        const sub = has ? 'มีในหัวข้อนี้แล้ว' : voted || c.total ? `อันดับ ${c.rank} · ${c.total} คะแนน${c.bonus ? ` (พิเศษ ${c.bonus})` : ''}` : '';
        return `<li><label class="copy-row${has ? ' is-done' : ''}">
          <input type="checkbox" name="cid" value="${c.id}" data-rank="${voted ? c.rank : 0}" ${has ? 'disabled' : ''}>
          ${c.photo ? photoHtml(c, 44) : `<span class="copy-ph" aria-hidden="true">${icon('users')}</span>`}
          <span class="copy-t"><span class="copy-nm"><b class="no">${esc(c.number)}</b>${esc(c.name)}</span>
            ${sub ? `<span class="copy-sub">${sub}</span>` : ''}</span></label></li>`;
      }).join('')}</ul>`;
  };
  formDialog('ดึงผู้เข้าประกวดจากหัวข้ออื่น', `
    <p class="small muted copy-to">ใส่ใน <b>${esc(t.title)}</b> · คัดลอกชื่อและรูปมา <b>ไม่รวมคะแนน</b> (คนที่ดึงมาเริ่มที่ 0) · หัวข้อเดิมกับผลโหวตเดิมยังอยู่ครบ</p>
    <div class="field"><label for="cp-from">จากหัวข้อ</label>
      <select id="cp-from" name="from" class="input">${sources.map((x) => `<option value="${x.id}"${x === pick ? ' selected' : ''}>${esc(x.title)} · ${STATUS_TEXT[x.status] || ''}${x.voters ? ` · ${x.voters} คนโหวต` : ''}</option>`).join('')}</select></div>
    <div id="cp-list" class="copy-box">${listHtml(pick)}</div>
    <p class="hint">ใช้หมายเลขเดิมถ้ายังว่าง ถ้าซ้ำจะได้หมายเลขถัดไป</p>`,
  'ดึงผู้เข้าประกวด', async (f) => {
    const ids = [...f.querySelectorAll('input[name=cid]:checked')].map((x) => x.value);
    if (!ids.length) throw new Error('เลือกผู้เข้าประกวดอย่างน้อย 1 คน');
    const r = await api('POST', `/api/admin/topics/${t.id}/contestants/copy`, { fromTopicId: f.querySelector('#cp-from').value, contestantIds: ids });
    A.st = r; renderMain();
    toast(`ดึงมา ${r.copied} คนแล้ว${r.skipped ? ` · ข้ามคนที่มีอยู่แล้ว ${r.skipped} คน` : ''}`);
  }, (dlg) => {
    const box = dlg.querySelector('#cp-list'), go = dlg.querySelector('.dlg-actions .btn-primary'), note = dlg.querySelector('[data-note]');
    const count = () => {
      const n = box.querySelectorAll('input[name=cid]:checked').length;
      const free = box.querySelectorAll('input[name=cid]:not(:disabled)').length;
      box.querySelector('[data-count]').textContent = `เลือกได้ ${free} คน`;
      note.textContent = `เลือก ${n} คน · รูปและชื่อมาด้วย ไม่รวมคะแนน`;
      box.querySelector('[data-top="0"]').hidden = !n;
      go.textContent = n ? `ดึง ${n} คน` : 'ดึงผู้เข้าประกวด';
      go.disabled = !n;
    };
    dlg.querySelector('#cp-from').addEventListener('change', (e) => { box.innerHTML = listHtml(sources.find((x) => x.id === e.target.value)); count(); });
    box.addEventListener('change', count);
    box.addEventListener('click', (e) => {
      const b = e.target.closest('[data-top]');
      if (!b) return;
      // "N อันดับแรก" goes by rank, so people tied on the last place all come along
      const boxes = [...box.querySelectorAll('input[name=cid]')];
      const n = b.dataset.top === 'all' ? Infinity : Number(b.dataset.top);
      boxes.forEach((x, i) => { x.checked = !x.disabled && (Number(x.dataset.rank) || i + 1) <= n; });
      count();
    });
    count();
  }, { cls: ['dlg-wide', 'dlg-copy', 'dlg-sheet'], note: '<span data-note aria-live="polite"></span>' });
}

function contestantDialog(t, c) {
  let photo; // undefined = unchanged, null = removed, string = new data URL
  formDialog(c ? 'แก้ไขผู้เข้าประกวด' : `เพิ่มผู้เข้าประกวด · ${t.title}`, `
    <div class="grid-2" style="grid-template-columns:minmax(0,1fr) minmax(0,2fr)">
      <div class="field"><label for="ec-no">หมายเลข</label><input id="ec-no" name="number" class="input" maxlength="10" value="${esc(c ? c.number : nextNumber(t))}"></div>
      <div class="field"><label for="ec-name">ชื่อ</label><input id="ec-name" name="name" class="input" maxlength="120" value="${esc(c ? c.name : '')}"></div>
    </div>
    <div class="field"><span class="label">รูป (ไม่บังคับ)</span>
      <div class="photo-pick"><div id="ec-prev">${photoHtml(c || { number: '?' }, 88)}</div>
        <button type="button" class="btn btn-sm" id="ec-pick" aria-describedby="ec-hint">${icon('image')}เลือกรูป</button><input type="file" accept="image/*" id="ec-file" hidden>
        <button type="button" class="btn btn-ghost btn-sm" id="ec-rm" ${c && c.photo ? '' : 'hidden'}>${icon('x')}เอารูปออก</button></div>
      <p class="hint" id="ec-hint">ระบบย่อรูปให้อัตโนมัติ ถ่ายจากมือถือได้เลย</p></div>`,
  c ? 'บันทึกผู้เข้าประกวด' : 'เพิ่มผู้เข้าประกวด', async (f) => {
    const v = Object.fromEntries(new FormData(f));
    const body = { number: v.number, name: v.name };
    if (photo !== undefined) body.photo = photo;
    if (c) await api('PUT', `/api/admin/topics/${t.id}/contestants/${c.id}`, body);
    else await api('POST', `/api/admin/topics/${t.id}/contestants`, body);
    toast(c ? 'บันทึกแล้ว' : `เพิ่ม ${v.name} แล้ว`);
  }, (dlg) => {
    const prev = dlg.querySelector('#ec-prev');
    dlg.querySelector('#ec-pick').addEventListener('click', () => dlg.querySelector('#ec-file').click());
    dlg.querySelector('#ec-file').addEventListener('change', async (e) => {
      const file = e.target.files[0];
      if (!file) return;
      try {
        photo = await resizeImage(file, 600);
        prev.innerHTML = `<img src="${photo}" alt="" style="width:88px;height:88px;border-radius:var(--radius-control);object-fit:cover">`;
        dlg.querySelector('#ec-rm').hidden = false;
        dlg.querySelector('#ec-hint').textContent = 'ระบบย่อรูปให้อัตโนมัติ ถ่ายจากมือถือได้เลย';
      } catch {
        dlg.querySelector('#ec-hint').innerHTML = `<span class="field-error">${icon('alert')}<span>เปิดไฟล์รูปนี้ไม่ได้ ลองรูปอื่น (JPG หรือ PNG)</span></span>`;
      }
    });
    dlg.querySelector('#ec-rm').addEventListener('click', (e) => {
      photo = null; prev.innerHTML = photoHtml({ number: dlg.querySelector('#ec-no').value || '?' }, 88); e.currentTarget.hidden = true;
    });
  });
}

function resizeImage(file, max) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      // square-ish crop is left to CSS (object-fit: cover); just scale down
      const s = Math.min(1, max / Math.max(img.width, img.height));
      const cv = document.createElement('canvas');
      cv.width = Math.round(img.width * s); cv.height = Math.round(img.height * s);
      cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height);
      URL.revokeObjectURL(url);
      resolve(cv.toDataURL('image/jpeg', 0.82));
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('bad image')); };
    img.src = url;
  });
}

'use strict';
// Admin: login → tabs (topics / big screen / results / event settings). Live state over SSE.
// Lists re-render on each update; while an input inside <main> has focus the re-render waits until blur.

const A = {
  st: null,
  tab: new URLSearchParams(location.hash.slice(1)).get('tab') || 'topics',
  openTopics: new Set(JSON.parse(sessionStorage.getItem('openTopics') || '[]')),
  errors: {},     // area -> message (inline banners)
  pending: false,
  online: true,
  stopStream: null,
};
const TABS = [
  ['topics', 'หัวข้อประกวด', 'trophy'],
  ['screen', 'จอใหญ่', 'monitor'],
  ['results', 'ผลโหวต', 'chart'],
  ['settings', 'ตั้งค่างาน', 'users'],
];
const MODE_TEXT = {
  code: ['รหัสโหวต (แนะนำ)', 'ระบบสร้างรหัสตามจำนวนคน พิมพ์แจกคนละใบ บนบัตรมี QR ที่สแกนแล้วเข้าได้เลย หนึ่งบัตรเท่ากับหนึ่งเสียง กันโหวตซ้ำได้ดีที่สุด'],
  name: ['กรอกชื่อหรือรหัสพนักงาน', 'ต้องใส่รายชื่อพนักงานก่อน ชื่อที่ไม่อยู่ในรายชื่อโหวตไม่ได้ แต่ยังสวมชื่อกันได้: ใครรู้ชื่อหรือรหัสพนักงานของคนอื่นก็พิมพ์เข้าไปโหวตแทน หรือเปลี่ยนโหวตของเขาได้โดยเจ้าตัวไม่รู้'],
  open: ['ไม่ต้องกรอกอะไร (งานเล่น ๆ เท่านั้น)', 'สแกนแล้วโหวตได้เลย แต่กันโหวตซ้ำไม่ได้ คนที่เปิดหลายเบราว์เซอร์หรือใช้สคริปต์โหวตกี่ครั้งก็ได้ ห้ามใช้กับการประกวดที่มีรางวัลหรือต้องการผลที่เชื่อถือได้'],
};
const OPEN_WARNING = 'ตอนนี้ใช้แบบ “ไม่ต้องกรอกอะไร” ซึ่งกันโหวตซ้ำไม่ได้ ผลโหวตจึงเชื่อถือไม่ได้ ใช้กับงานเล่น ๆ เท่านั้น ถ้ามีรางวัลให้เปลี่ยนเป็นแบบรหัสโหวต';
const NAME_WARNING = 'แบบกรอกชื่อกันได้แค่ชื่อที่ไม่อยู่ในรายชื่อ ใครรู้ชื่อหรือรหัสพนักงานของคนอื่นก็พิมพ์เข้าไปโหวตแทน หรือเปลี่ยนโหวตของเขาได้โดยเจ้าตัวไม่รู้ ถ้าต้องการกันการสวมสิทธิ์ให้ใช้แบบรหัสโหวต';

/** plain-http admin from another device: password and cookie travel unencrypted over the Wi-Fi */
function insecureBanner() {
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
  if (location.protocol !== 'http:' || local) return '';
  return `<div class="banner banner-warning" role="alert">${icon('alert')}<span>หน้านี้เชื่อมต่อแบบไม่เข้ารหัส (http) ใครอยู่ Wi-Fi วงเดียวกันดักรหัสผ่านและสิทธิ์แอดมินได้ ก่อนใช้งานจริงให้รันเซิร์ฟเวอร์พร้อม HTTPS_PORT แล้วเข้าหน้าแอดมินทาง https (ดูวิธีใน README)</span></div>`;
}
const STATUS = {
  draft: '<span class="badge badge-draft">ยังไม่เปิด</span>',
  open: '<span class="badge badge-open">เปิดโหวต</span>',
  closed: () => `<span class="badge badge-closed">${icon('lock')}ปิดโหวตแล้ว</span>`,
};
const statusBadge = (s) => (typeof STATUS[s] === 'function' ? STATUS[s]() : STATUS[s]);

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
  A.stopStream = liveStream('/api/admin/stream', (d) => { A.st = d; scheduleRender(); }, (ok) => {
    if (ok !== A.online) {
      A.online = ok; const el = $('#conn'); if (el) el.innerHTML = connHtml();
      // stream dropped: if it was because the session expired, go back to the login form
      if (!ok) api('GET', '/api/admin/state').catch((e) => {
        if (e.status === 401) { A.stopStream && A.stopStream(); renderLogin('หมดเวลาเข้าสู่ระบบ กรุณาเข้าใหม่'); }
      });
    }
  });
}
const connHtml = () => (A.online ? '<span class="badge badge-open">ออนไลน์</span>' : `<span class="badge badge-draft">${icon('wifiOff')}กำลังต่อใหม่</span>`);

function scheduleRender() {
  const ae = document.activeElement;
  const typing = ae && /INPUT|SELECT|TEXTAREA/.test(ae.tagName) && !/radio|checkbox|button|submit/.test(ae.type);
  if (typing && $('main')?.contains(ae)) { A.pending = true; return; }
  if (document.querySelector('dialog[open]')) { A.pending = true; return; }
  renderMain();
}
document.addEventListener('focusout', () => setTimeout(() => { if (A.pending) { A.pending = false; scheduleRender(); } }, 50));

/* ---------- login ---------- */

function renderLogin(err = '') {
  $('#root').innerHTML = `
    <form class="card login" id="login" novalidate>
      <h1 style="font-size:var(--fs-20)">เข้าหน้าแอดมิน</h1>
      ${insecureBanner()}
      <div class="field"><label for="pw">รหัสผ่าน</label>
        <input id="pw" type="password" class="input" autocomplete="current-password" ${err ? 'aria-invalid="true" aria-describedby="pw-err"' : ''}>
        ${err ? `<p class="field-error" id="pw-err">${icon('alert')}<span>${esc(err)}</span></p>` : ''}
        <p class="hint">คือค่า ADMIN_PASSWORD ที่ตั้งตอนเปิดเซิร์ฟเวอร์ ถ้าไม่ได้ตั้ง ระบบจะสุ่มรหัสชั่วคราวให้และแสดงในหน้าจอที่รันเซิร์ฟเวอร์ (เปลี่ยนใหม่ทุกครั้งที่เปิด) ถามคนที่เปิดเซิร์ฟเวอร์</p></div>
      <button class="btn btn-primary btn-block">เข้าสู่ระบบ</button>
    </form>`;
  $('#pw').focus();
  $('#login').addEventListener('submit', (e) => {
    e.preventDefault();
    busy($('#login button'), async () => {
      try { await api('POST', '/api/admin/login', { password: $('#pw').value }); boot(); }
      catch (er) { renderLogin(er.message); }
    });
  });
}

/* ---------- shell ---------- */

function renderShell() {
  $('#root').innerHTML = `
    <header class="a-top"><div class="wrap">
      <div class="a-top-in"><h1 id="ev-title"></h1><span id="conn" class="conn-dot">${connHtml()}</span>
        <button class="btn btn-ghost btn-sm" id="logout" aria-label="ออกจากระบบ">${icon('logout')}<span class="hide-sm">ออกจากระบบ</span></button></div>
      <nav class="tabs" role="tablist">${TABS.map(([k, label, ic]) => `<button class="tab" role="tab" data-tab="${k}" aria-selected="${A.tab === k}">${icon(ic)}${label}</button>`).join('')}</nav>
    </div></header>
    <main class="wrap" id="main"></main>`;
  document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => {
    A.tab = b.dataset.tab; history.replaceState(null, '', '#tab=' + A.tab);
    document.querySelectorAll('.tab').forEach((x) => x.setAttribute('aria-selected', x === b));
    A.errors = {}; renderMain(); window.scrollTo(0, 0);
  }));
  $('#logout').addEventListener('click', async () => { await api('POST', '/api/admin/logout').catch(() => {}); A.stopStream && A.stopStream(); renderLogin(); });
  renderMain();
}

function renderMain() {
  const main = $('#main');
  if (!main || !A.st) return;
  noteServerTime(A.st.now); // countdowns only: the control device plays no time's-up sounds (no noteTopics)
  $('#ev-title').textContent = A.st.event.name;
  document.title = 'แอดมิน · ' + A.st.event.name;
  const y = window.scrollY;
  main.innerHTML = insecureBanner() + setupCard() + ({ topics: tabTopics, screen: tabScreen, results: tabResults, settings: tabSettings })[A.tab]();
  bind(main);
  window.scrollTo(0, y);
}

/* ---------- first-run checklist ---------- */
// The server starts every event with this name; until it changes, step 1 is not done.
const DEFAULT_EVENT_NAME = 'งานเลี้ยงปีใหม่';
const SETUP_HIDDEN_KEY = 'cv_setup_hidden';

function setupSteps(st) {
  const mode = st.event.accessMode;
  const entry = mode === 'code'
    ? { done: st.codes.total + (st.mail.total || 0) + (st.desk?.handed || 0) > 0, text: 'สร้างรหัสสำหรับพิมพ์บัตร เพิ่มอีเมลที่จะส่งรหัส หรือเปิดจุดลงทะเบียนหน้างาน', now: `ตอนนี้ใช้ "รหัสโหวต" มีบัตร ${st.codes.total} ใบ` }
    : mode === 'name'
      ? { done: st.roster.count > 0, text: 'ใส่รายชื่อพนักงานที่มีสิทธิ์โหวต', now: `ตอนนี้ใช้ "กรอกชื่อ" มีรายชื่อ ${st.roster.count} คน` }
      : { done: true, text: 'ไม่ต้องเตรียมอะไร', now: 'ตอนนี้ใช้ "ไม่ต้องกรอกอะไร" กันโหวตซ้ำไม่ได้' };
  const ready = st.topics.filter((t) => t.contestants.length).length;
  return [
    { done: st.event.name !== DEFAULT_EVENT_NAME, title: 'ตั้งชื่องาน', text: 'ชื่อนี้ขึ้นบนจอใหญ่และหน้าโหวตของทุกคน', now: `ตอนนี้: ${st.event.name}`, tab: 'settings', focus: 'ev-name', go: 'ไปตั้งชื่อ' },
    { done: entry.done, title: 'เลือกวิธีเข้าโหวต', text: `เลือกก่อนมีคนโหวต (เปลี่ยนทีหลังต้องล้างผล) แล้ว${entry.text}`, now: entry.now, tab: 'settings', focus: 'mode-box', go: 'ไปเลือก' },
    { done: ready > 0, title: 'สร้างหัวข้อและเพิ่มผู้เข้าประกวด', text: 'แต่ละหัวข้อต้องมีผู้เข้าประกวดอย่างน้อย 1 คนถึงจะเปิดโหวตได้', now: `ตอนนี้มี ${st.topics.length} หัวข้อ พร้อมเปิด ${ready}`, tab: 'topics', focus: 'nt-title', go: 'ไปสร้างหัวข้อ' },
  ];
}

function setupCard() {
  if (localStorage.getItem(SETUP_HIDDEN_KEY)) return '';
  const steps = setupSteps(A.st);
  const left = steps.filter((x) => !x.done).length;
  const item = (x, i) => `<li class="step ${x.done ? 'done' : ''}">
      <span class="step-no" aria-hidden="true">${x.done ? icon('check') : i + 1}</span>
      <span class="step-body"><b>${x.title}</b><span class="small muted">${x.done ? esc(x.now) : x.text}</span></span>
      ${x.done ? '<span class="small step-ok">เสร็จแล้ว</span>' : `<button class="btn btn-sm" data-go-tab="${x.tab}" data-focus="${x.focus}">${x.go}${icon('chevronRight')}</button>`}</li>`;
  return `<section class="card panel setup" aria-label="เริ่มต้นใช้งาน">
    <div class="row"><h2>${left ? `เริ่มต้นใช้งาน · เหลืออีก ${left} ขั้น` : 'ตั้งค่าครบแล้ว'}</h2><span class="spacer"></span>
      <button class="btn btn-ghost btn-sm" data-act="hide-setup">ซ่อนรายการนี้</button></div>
    <ol class="steps">${steps.map(item).join('')}
      <li class="step"><span class="step-no" aria-hidden="true">4</span>
        <span class="step-body"><b>ซ้อมก่อนเริ่มจริง</b><span class="small muted">เปิดหน้าจอใหญ่ โหวตจากมือถือจริงสัก 2–3 เครื่อง แล้วกด "ล้างผลโหวตทั้งหมด" ในแท็บตั้งค่างาน</span></span>
        <button class="btn btn-sm" data-go-tab="settings" data-focus="reset-box">ไปที่ล้างผล${icon('chevronRight')}</button></li>
    </ol></section>`;
}

const errBanner = (area) => (A.errors[area] ? `<div class="banner banner-error" role="alert">${icon('alert')}<span>${esc(A.errors[area])}</span></div>` : '');

/** run an API action from a button; error goes inline to `area` */
async function act(btn, area, fn, okMsg) {
  return busy(btn, async () => {
    try {
      const r = await fn();
      delete A.errors[area];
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

function tabTopics() {
  const ts = A.st.topics;
  const list = ts.length ? ts.map((t, i) => topicCard(t, i, ts.length)).join('') : `
    <div class="card center-state">${icon('trophy')}<h2 style="font-size:var(--fs-18)">ยังไม่มีหัวข้อประกวด</h2>
      <p class="muted">สร้างหัวข้อแรกด้านบน เช่น “ชุดสวยสุด” แล้วเพิ่มผู้เข้าประกวด จากนั้นกดเปิดโหวต</p></div>`;
  return `
    <form class="card panel" data-form="new-topic" novalidate>
      <h2>สร้างหัวข้อประกวด</h2>
      ${errBanner('new-topic')}
      <div class="grid-2">
        <div class="field"><label for="nt-title">ชื่อหัวข้อ</label><input id="nt-title" name="title" class="input" maxlength="120" placeholder="เช่น ชุดสวยสุด"></div>
        <div class="field"><label for="nt-max">แต่ละคนเลือกได้ (คน)</label><input id="nt-max" name="maxVotes" class="input" type="number" min="1" max="50" value="1" inputmode="numeric"></div>
      </div>
      <div class="field"><label for="nt-remark">หมายเหตุ (ไม่บังคับ)</label>
        <textarea id="nt-remark" name="remark" class="input" rows="2" maxlength="1000" placeholder="เช่น เกณฑ์การตัดสิน ใครเป็นคนดูแลหัวข้อนี้"></textarea>
        <p class="hint">เห็นเฉพาะในหน้าแอดมิน ไม่ขึ้นหน้าโหวตหรือจอใหญ่</p></div>
      <div class="row end"><button class="btn btn-primary">${icon('plus')}สร้างหัวข้อ</button></div>
    </form>
    ${entriesCard()}
    ${list}`;
}

function driveNote(d) {
  if (!d) return ' · ยังไม่ได้ตั้งค่า Google Drive (GDRIVE_KEY_FILE, GDRIVE_FOLDER_ID): รูปจาก Photo Booth บันทึกลงมือถือแขกอย่างเดียว';
  if (d.ok) return ` · รูปจาก Photo Booth บันทึกไปโฟลเดอร์ “${esc(d.folderName)}” ใน Google Drive`;
  if (d.ok === false) return `</p><p class="banner banner-warning">Google Drive ยังใช้ไม่ได้: ${esc(d.error)}`;
  return ' · กำลังตรวจการเชื่อมต่อ Google Drive…';
}

/* costume entries guests send from the photo page (/ → ส่งประกวดชุด): nothing is public until approved here */
const ENTRY_BADGE = { pending: ['badge-draft', 'รอตรวจ'], approved: ['badge-open', 'อนุมัติแล้ว'], rejected: ['badge-closed', 'ไม่อนุมัติ'] };
const entryThumb = (src) => (src ? `<a href="${esc(src)}" target="_blank" rel="noopener">${photoHtml({ photo: src, number: '?' }, 72)}</a>` : photoHtml({ number: '–' }, 72));
/* one guest entry: waiting ones get อนุมัติ/ไม่อนุมัติ; a staged change on an approved one shows old → new */
function entryRow(e, inTopic) {
  const [cls, label] = ENTRY_BADGE[e.status] || ['badge-closed', e.status];
  const where = e.status === 'approved'
    ? (inTopic ? 'อยู่ในหัวข้อนี้แล้ว · ลบได้ที่รายชื่อผู้เข้าประกวดด้านล่าง' : `อยู่ใน ${esc(A.st.topics.find((t) => t.id === e.topicId)?.title || '')}`) : '';
  const acts = e.status === 'pending'
    ? `<div class="row"><button class="btn btn-primary btn-sm" data-act="entry-ok" data-id="${e.id}">${icon('check')}อนุมัติ</button>
        <button class="btn btn-danger btn-sm" data-act="entry-no" data-id="${e.id}">ไม่อนุมัติ</button></div>`
    : `<span class="muted small">${where}</span>`;
  // "รอแอดมินอนุมัติ": the guest replaced an approved entry; the old photo stays public until this is approved
  const ch = e.change;
  const change = ch ? `<div class="entry-change">
      <p class="small"><b>แขกขอเปลี่ยนรูป</b> <span class="muted">· ตอนนี้ยังขึ้นรูปเดิมอยู่ อนุมัติแล้วรูปใหม่จะแทนที่ คะแนนเดิมยังอยู่</span></p>
      <div class="ec-pair"><figure>${entryThumb(e.photo)}<figcaption>เดิม</figcaption></figure><span class="ec-arrow" aria-hidden="true">→</span>
        <figure>${entryThumb(ch.photo)}<figcaption>ใหม่</figcaption></figure>
        <div class="entry-t"><b>${esc(ch.name)}</b> <span class="muted">· ${esc(ch.dept)}</span><br><span>${esc(ch.concept)}</span></div></div>
      <div class="row"><button class="btn btn-primary btn-sm" data-act="change-ok" data-id="${e.id}">${icon('check')}อนุมัติการเปลี่ยน</button>
        <button class="btn btn-danger btn-sm" data-act="change-no" data-id="${e.id}">ไม่อนุมัติ</button></div></div>` : '';
  return `<li class="entry-row${ch ? ' has-change' : ''}">
    ${entryThumb(e.photo)}
    <div class="entry-t"><b>${esc(e.name)}</b> <span class="muted">· ${esc(e.dept)}</span><br><span>${esc(e.concept)}</span><br>
      <span class="badge ${cls}">${label}</span>${ch ? ' <span class="badge badge-draft">มีรูปใหม่รอตรวจ</span>' : ''}</div>
    ${acts}
    ${change}
  </li>`;
}
/** what is waiting for the admin in a topic: new photos to approve and changes to approve */
const topicWork = (t) => (A.st.entries || []).filter((e) => e.topicId === t.id && (e.status === 'pending' || e.change)).length;

/* guest photos are set per topic (in each topic card); this card only says where they go, Google Drive, entries
 * from before per-topic photos that still need a topic, and clearing the list after the event */
function entriesCard() {
  const st = A.st, es = st.entries || [];
  const taking = st.topics.filter((t) => t.entries?.open);
  const orphans = es.filter((e) => !st.topics.some((t) => t.id === e.topicId) && (e.status === 'pending'));
  const topicOpts = st.topics.map((t) => `<option value="${t.id}"${t.id === A.entryTopic ? ' selected' : ''}>${esc(t.title)}</option>`).join('');
  return `<section class="card panel" id="entries">
    <h2>รูปประกวดชุดจากแขก</h2>
    <p class="hint">${taking.length
      ? `เปิดรับรูปอยู่ ${taking.length} หัวข้อ: ${taking.map((t) => `<b>${esc(t.title)}</b>`).join(', ')} · แขกกด “ส่งประกวดชุด” ที่หน้าแรก${taking.length > 1 ? ' แล้วเลือกหัวข้อ' : ''}`
      : 'ยังไม่มีหัวข้อไหนเปิดรับรูป · เปิดรับและเลือกว่ารูปขึ้นทันทีหรือรออนุมัติ ได้ที่ “รับรูปจากแขก” ในการ์ดของแต่ละหัวข้อด้านล่าง'}
      ${driveNote(st.drive)}</p>
    ${errBanner('entries')}
    ${orphans.length ? `<div class="field"><label for="entry-topic">รูปที่ส่งมาก่อนแยกหัวข้อ (${orphans.length}) · อนุมัติเข้าหัวข้อ</label>
      ${st.topics.length ? `<select id="entry-topic" class="input">${topicOpts}</select>` : '<p class="hint">สร้างหัวข้อประกวดก่อน จึงจะอนุมัติได้</p>'}</div>
      <ul class="entry-list">${orphans.map((e) => entryRow(e, false)).join('')}</ul>` : ''}
    ${es.length ? '<div class="row end"><button class="btn btn-ghost btn-sm" data-act="entries-clear">ล้างรายการรูปจากแขกทั้งหมด</button></div>' : ''}
  </section>`;
}

/* "รับรูปจากแขก" inside one topic card: on/off, what happens to a new photo, and this topic's guest entries */
function intakeSection(t) {
  const en = t.entries || { open: false, mode: 'auto' }, on = !!en.open, auto = en.mode !== 'review';
  const es = (A.st.entries || []).filter((e) => e.topicId === t.id);
  const waiting = es.filter((e) => e.status === 'pending' || e.change);
  const rest = es.filter((e) => !waiting.includes(e));
  const nApproved = es.filter((e) => e.status === 'approved').length, nRejected = es.filter((e) => e.status === 'rejected').length;
  const where = t.status === 'open' ? 'ขึ้นหน้าโหวตและ Live Score ทันที' : t.status === 'closed' ? 'หัวข้อนี้ปิดโหวตแล้ว แขกจะยังไม่เห็นจนกว่าจะเปิดโหวตอีกครั้ง'
    : 'แขกจะเห็นเมื่อเปิดโหวตหัวข้อนี้ (หรือช่วงแนะนำตัวบนจอใหญ่)';
  return `<section class="intake${on ? ' on' : ''}" aria-label="รับรูปจากแขก ${esc(t.title)}">
    <div class="in-head">
      <div class="in-title"><h3>${icon('image')}รับรูปจากแขก</h3>
        <p class="in-state">${on ? '<span class="dot-on"></span>เปิดรับอยู่ · แขกเห็นหัวข้อนี้ในปุ่ม “ส่งประกวดชุด” ที่หน้าแรก'
          : '<span class="dot-off"></span>ปิดอยู่ · แขกส่งรูปใหม่เข้าหัวข้อนี้ไม่ได้ (คนที่ส่งแล้วยังแก้รูปได้จนกว่าจะปิดโหวต)'}</p></div>
      <button class="btn ${on ? '' : 'btn-primary'} in-toggle" data-act="in-open" data-id="${t.id}" data-to="${on ? '0' : '1'}" aria-pressed="${on}">${on ? 'ปิดรับรูป' : 'เปิดรับรูป'}</button>
    </div>
    <div class="in-mode">
      <span class="label" id="in-mode-${t.id}">เมื่อแขกส่งรูป</span>
      <div class="seg in-seg" role="group" aria-labelledby="in-mode-${t.id}">
        <button class="btn" data-act="in-mode" data-id="${t.id}" data-mode="auto" aria-pressed="${auto}">ขึ้นทันที</button>
        <button class="btn" data-act="in-mode" data-id="${t.id}" data-mode="review" aria-pressed="${!auto}">รอแอดมินอนุมัติ</button>
      </div>
      <p class="hint">${auto ? `รูปเป็นผู้เข้าประกวดในหัวข้อนี้ทันที: ${where} · รูปไม่เหมาะสมลบได้ที่รายชื่อผู้เข้าประกวด`
        : 'รูปมารอตรวจด้านล่าง กดอนุมัติแล้วจึงเป็นผู้เข้าประกวดในหัวข้อนี้ · รูปที่แขกขอเปลี่ยนก็มารอตรวจที่นี่'}</p>
    </div>
    ${es.length ? `<p class="in-count"><span>รอตรวจ <b>${waiting.length}</b></span><span>อยู่ในหัวข้อ <b>${nApproved}</b></span>${nRejected ? `<span>ไม่อนุมัติ <b>${nRejected}</b></span>` : ''}</p>` : ''}
    ${waiting.length ? `<ul class="entry-list">${waiting.map((e) => entryRow(e, true)).join('')}</ul>` : es.length ? '<p class="muted small">ไม่มีรูปรอตรวจ</p>' : '<p class="muted small">ยังไม่มีรูปจากแขกในหัวข้อนี้</p>'}
    ${rest.length ? `<details class="in-rest"><summary>รูปที่ตรวจแล้ว (${rest.length})</summary><ul class="entry-list">${rest.map((e) => entryRow(e, true)).join('')}</ul></details>` : ''}
  </section>`;
}

/* closing time for an open topic: the server closes it on time and refuses late votes */
function deadlineRow(t) {
  const set = t.closesAt && t.closesAt > serverNow();
  return `<div class="deadline-row">
    <span class="dl-now">${icon('lock')}${set ? `ปิดอัตโนมัติ ${fmtClock(t.closesAt)} น. · เหลือ <b data-deadline="${t.closesAt}">${fmtLeft(t.closesAt - serverNow())}</b>` : 'ยังไม่ได้ตั้งเวลาปิด'}</span>
    <span class="dl-set">${[5, 10, 15, 30].map((m) => `<button class="btn btn-sm" data-act="close-in" data-id="${t.id}" data-min="${m}">ปิดใน ${m} นาที</button>`).join('')}
      <input class="input dl-time" type="time" data-dl="${t.id}" value="${esc(A.dlDraft?.[t.id] || '')}" aria-label="เวลาปิดโหวต ${esc(t.title)}">
      <button class="btn btn-sm" data-act="close-at" data-id="${t.id}">ตั้งเวลา</button>
      ${set ? `<button class="btn btn-ghost btn-sm" data-act="close-clear" data-id="${t.id}">ยกเลิกเวลา</button>` : ''}</span>
  </div>`;
}

function topicCard(t, i, n) {
  const open = A.openTopics.has(t.id);
  const act1 = t.status === 'open'
    ? `<button class="btn btn-sm" data-act="status" data-id="${t.id}" data-to="closed">${icon('lock')}ปิดโหวต</button>`
    : `<button class="btn btn-primary btn-sm" data-act="status" data-id="${t.id}" data-to="open">${t.status === 'closed' ? 'เปิดโหวตอีกครั้ง' : 'เปิดโหวต'}</button>`;
  return `<section class="card topic-card">
    <div class="head">
      <div class="t"><b>${esc(t.title)}</b>
        <span class="meta">${statusBadge(t.status)}<span>เลือกได้ ${t.maxVotes} คน</span>·<span>ผู้เข้าประกวด ${t.contestants.length}</span>·<span>โหวตแล้ว ${t.voters} คน</span>
          ${t.entries?.open ? '<span class="badge badge-open in-badge">รับรูปอยู่</span>' : ''}${topicWork(t) ? `<span class="badge badge-draft in-badge">รูปรอตรวจ ${topicWork(t)}</span>` : ''}</span>
        ${t.remark ? `<p class="t-remark" title="หมายเหตุ เห็นเฉพาะแอดมิน">${esc(t.remark)}</p>` : ''}</div>
      <div class="row">
        ${act1}
        <button class="btn btn-sm" data-act="toggle" data-id="${t.id}" aria-expanded="${open}">${icon(open ? 'chevronUp' : 'chevronDown')}${open ? 'ซ่อนรายละเอียด' : 'ผู้เข้าประกวด'}</button>
      </div>
    </div>
    ${t.status === 'open' ? deadlineRow(t) : ''}
    ${A.errors['t-' + t.id] ? `<div style="padding:0 var(--sp-4) var(--sp-4)">${errBanner('t-' + t.id)}</div>` : ''}
    ${open ? `<div class="body">
      ${intakeSection(t)}
      <h3 class="c-head">ผู้เข้าประกวด (${t.contestants.length})</h3>
      ${t.contestants.length ? `<ul class="c-list">${t.contestants.map((c) => {
        const bonus = t.results.find((r) => r.id === c.id)?.bonus || 0;
        return `<li class="c-row">
        ${photoHtml(c, 48)}<span class="nm"><span class="no">${esc(c.number)}</span>${esc(c.name)}${bonus ? ` <span class="bonus-chip" title="คะแนนพิเศษ">+${bonus.toLocaleString('th-TH')}</span>` : ''}</span>
        <button class="btn btn-sm bonus-btn" data-act="bonus-c" data-id="${t.id}" data-cid="${c.id}" aria-label="คะแนนพิเศษ ${esc(c.name)}">${icon('gift')}<span class="hide-sm">คะแนนพิเศษ</span></button>
        <button class="btn btn-ghost btn-sm icon-btn" data-act="edit-c" data-id="${t.id}" data-cid="${c.id}" aria-label="แก้ไข ${esc(c.name)}">${icon('pencil')}</button>
        <button class="btn btn-ghost btn-sm icon-btn" data-act="del-c" data-id="${t.id}" data-cid="${c.id}" aria-label="ลบ ${esc(c.name)}">${icon('trash')}</button>
      </li>`;
      }).join('')}</ul>` : '<p class="muted small">ยังไม่มีผู้เข้าประกวด เพิ่มอย่างน้อย 1 คนก่อนเปิดโหวต</p>'}
      <div class="topic-acts">
        <div class="c-acts">
          <button class="btn btn-primary btn-sm" data-act="add-c" data-id="${t.id}">${icon('plus')}เพิ่มผู้เข้าประกวด</button>
          ${A.st.topics.some((x) => x.id !== t.id && x.contestants.length) ? `<button class="btn btn-sm" data-act="copy-c" data-id="${t.id}">${icon('users')}ดึงจากหัวข้ออื่น</button>` : ''}
        </div>
        <div class="t-acts"><span class="t-grp">
          <button class="btn btn-ghost btn-sm icon-btn" data-act="move" data-dir="up" data-id="${t.id}" ${i === 0 ? 'disabled' : ''} aria-label="เลื่อนหัวข้อขึ้น">${icon('chevronUp')}</button>
          <button class="btn btn-ghost btn-sm icon-btn" data-act="move" data-dir="down" data-id="${t.id}" ${i === n - 1 ? 'disabled' : ''} aria-label="เลื่อนหัวข้อลง">${icon('chevronDown')}</button></span>
          <span class="t-grp t-edit">
          <button class="btn btn-sm" data-act="edit-t" data-id="${t.id}" aria-label="แก้ไขหัวข้อ ${esc(t.title)}">${icon('pencil')}<span>แก้ไข<span class="hide-sm">หัวข้อ</span></span></button>
          <button class="btn btn-danger btn-sm" data-act="del-t" data-id="${t.id}" aria-label="ลบหัวข้อ ${esc(t.title)}">${icon('trash')}<span>ลบ<span class="hide-sm">หัวข้อ</span></span></button></span>
        </div>
      </div></div>` : ''}
  </section>`;
}

/* ---------- tab: screen ---------- */

function tabScreen() {
  const s = A.st.screen;
  const t = A.st.topics.find((x) => x.id === s.topicId);
  const opts = [{ id: '', title: 'หน้ารวม: QR + ชื่องาน', status: null }, ...A.st.topics];
  let ctl = '';
  if (t) {
    const canReveal = t.status === 'closed';
    // a draft is only public during the intro; any other mode leaves the big screen on the QR page
    const draft = t.status === 'draft';
    ctl = `<div class="card panel">
      <h2>${esc(t.title)}</h2>
      <p class="meta muted small">${statusBadge(t.status)} · โหวตแล้ว ${t.voters} คน</p>
      ${errBanner('screen')}
      <div class="seg" role="group" aria-label="สิ่งที่จอแสดง">
        <button class="btn" data-act="mode" data-mode="intro" aria-pressed="${s.mode === 'intro'}" ${t.contestants.length ? '' : 'disabled'}>${icon('users')}แนะนำตัว</button>
        <button class="btn" data-act="mode" data-mode="hidden" aria-pressed="${!draft && s.mode === 'hidden'}" ${draft ? 'disabled' : ''}>${icon('eyeOff')}ซ่อนคะแนน</button>
        <button class="btn" data-act="mode" data-mode="live" aria-pressed="${!draft && s.mode === 'live'}" ${draft ? 'disabled' : ''}>${icon('chart')}โชว์คะแนนสด</button>
        <button class="btn" data-act="mode" data-mode="reveal" aria-pressed="${s.mode === 'reveal'}" ${canReveal ? '' : 'disabled'}>${icon('trophy')}ประกาศผล</button>
      </div>
      ${s.mode === 'intro' ? introControls(t, s) : ''}
      ${draft && s.mode !== 'intro' ? `<div class="banner banner-warning">${icon('alert')}<span>หัวข้อนี้ยังไม่เปิดโหวต จอใหญ่จึงแสดงหน้ารวม (QR + ชื่องาน) อยู่ ตอนนี้ใช้ได้แค่ <b>แนะนำตัว</b> ซ่อนคะแนนและโชว์คะแนนสดใช้ได้หลังเปิดโหวต</span></div>
        <div class="row"><button class="btn btn-primary btn-sm" data-act="status" data-id="${t.id}" data-to="open">เปิดโหวตหัวข้อนี้</button></div>` : ''}
      ${s.mode !== 'intro' && !draft && !canReveal ? `<div class="row"><p class="hint">ประกาศผลได้หลังปิดโหวต</p>${t.status === 'open' ? `<button class="btn btn-sm" data-act="status" data-id="${t.id}" data-to="closed">${icon('lock')}ปิดโหวตหัวข้อนี้</button>` : ''}</div>` : ''}
      ${s.mode === 'reveal' ? revealControls(t, s) : ''}
    </div>`;
  }
  return `
    <div class="card panel">
      <div class="row"><h2 class="spacer">ให้จอใหญ่แสดง</h2>
        <a class="btn btn-sm" href="/screen" target="_blank" rel="noopener">${icon('monitor')}เปิดหน้าจอใหญ่</a></div>
      <p class="hint">เปิดลิงก์ “เปิดหน้าจอใหญ่” บนเครื่องที่ต่อโปรเจกเตอร์ แล้วกด F ให้เต็มจอ ควบคุมจากหน้านี้ได้เลย (ใช้มือถือก็ได้)</p>
      <div class="radio-list">${opts.map((o) => `<label class="radio-opt"><input type="radio" name="screen-topic" value="${o.id}" ${(s.topicId || '') === o.id ? 'checked' : ''}>
        <span><b>${esc(o.title)}</b>${o.status ? `<span class="small muted">${statusBadge(o.status)}</span>` : ''}</span></label>`).join('')}</div>
    </div>
    ${ctl}
    ${cheerCard()}`;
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
  return `<section class="card panel" id="cheer-box">
    <h2>เชียร์จากมือถือ</h2>
    <p class="hint">ระหว่างจอใหญ่อยู่โหมด <b>แนะนำตัว</b> คนโหวตจะเห็นปุ่ม "เชียร์ขึ้นจอ" กด emoji หรือพิมพ์ข้อความสั้น ๆ ให้ลอยผ่านจอ ขึ้นทันทีโดยไม่แสดงชื่อ ไม่ได้บันทึกเก็บไว้ (รีสตาร์ตเซิร์ฟเวอร์แล้วรายการด้านล่างหายหมด) · โหมดอื่นปุ่มจะหายไปเอง</p>
    ${A.st.screen.mode === 'intro' ? '<p class="banner banner-info">' + icon('users') + '<span>ตอนนี้เปิดให้เชียร์อยู่</span></p>' : ''}
    ${errBanner('cheer')}
    <div class="seg" role="group" aria-label="เปิดปิดการเชียร์">
      <button class="btn" data-act="cheer-set" data-k="emoji" aria-pressed="${c.emoji}">emoji: ${c.emoji ? 'เปิด' : 'ปิด'}</button>
      <button class="btn" data-act="cheer-set" data-k="text" aria-pressed="${c.text}">ข้อความ: ${c.text ? 'เปิด' : 'ปิด'}</button>
      <button class="btn" data-act="cheer-clear">${icon('x')}ล้างจอ</button>
    </div>
    <h3 class="small">ข้อความล่าสุด</h3>
    ${rows ? `<ul class="cheer-list">${rows}</ul>` : '<p class="small muted">ยังไม่มีข้อความ</p>'}
    ${c.muted ? `<div class="row"><p class="hint spacer">บล็อกไว้ ${c.muted} คน ข้อความของคนที่ถูกบล็อกไม่ขึ้นจอ (เจ้าตัวไม่รู้)</p><button class="btn btn-sm" data-act="cheer-unmute">ปลดบล็อกทั้งหมด</button></div>` : ''}
    <details id="cheer-words-box" ${A.cheerWordsOpen ? 'open' : ''}><summary class="small muted" style="cursor:pointer">คำที่ไม่ให้ขึ้นจอ</summary>
      <div class="field" style="margin-top:var(--sp-2)"><label for="cheer-words">เพิ่มคำเอง (คั่นด้วยจุลภาคหรือขึ้นบรรทัดใหม่)</label>
        <textarea id="cheer-words" class="input" rows="3">${esc(c.words)}</textarea>
        <p class="hint">มีคำหยาบพื้นฐานกันไว้ให้แล้ว และลิงก์ส่งขึ้นจอไม่ได้ ใส่ชื่อเล่นหรือคำที่ไม่อยากให้ขึ้นเพิ่มได้</p></div>
      <button class="btn btn-sm" data-act="cheer-words">บันทึกคำ</button>
    </details>
  </section>`;
}

function introControls(t, s) {
  const n = t.contestants.length;
  const i = Math.min(s.introIndex || 0, n - 1);
  const c = t.contestants[i];
  const nx = t.contestants[i + 1];
  const last = i === n - 1;
  return `<div class="banner banner-info">${icon('users')}<span>จอแสดงคนที่ ${i + 1} จาก ${n}: <b>${esc(c.number)} ${esc(c.name)}</b></span></div>
    <div class="row">
      <button class="btn" data-act="intro" data-i="${i - 1}" ${i > 0 ? '' : 'disabled'}>${icon('chevronLeft')}ก่อนหน้า</button>
      ${last ? '' : `<button class="btn btn-primary spacer" data-act="intro" data-i="${i + 1}">ถัดไป: ${esc(nx.number)} ${esc(nx.name)}${icon('chevronRight')}</button>`}
    </div>
    ${last ? `<div class="row"><p class="hint">แนะนำครบแล้ว${t.status === 'draft' ? ' เปิดโหวตได้เลย' : ''}</p>
      ${t.status === 'draft' ? `<button class="btn btn-primary btn-sm" data-act="status" data-id="${t.id}" data-to="open">เปิดโหวต</button>` : ''}</div>` : ''}`;
}

function revealControls(t, s) {
  const step = s.revealStep;
  const labels = ['เปิดอันดับ 3', 'เปิดอันดับ 2', 'เปิดอันดับ 1'];
  const top = t.results.filter((r) => r.total > 0);
  const levels = [...new Set(top.map((r) => r.total))].slice(0, 3);
  const preview = levels.map((v, i) => `<li><b>อันดับ ${i + 1}</b> · ${top.filter((r) => r.total === v).map((r) => esc(r.number + ' ' + r.name)).join(', ')} (${v} คะแนน)</li>`).join('');
  return `<div class="banner banner-info">${icon('trophy')}<span>${step === 0 ? 'จอขึ้น “ผลโหวตกำลังจะประกาศ…” กดปุ่มด้านล่างทีละขั้นเพื่อเปิดอันดับ' : step === 3 ? 'เปิดครบทั้ง 3 อันดับแล้ว' : `เปิดถึงอันดับ ${4 - step} แล้ว`}</span></div>
    <div class="row">
      ${step < 3 ? `<button class="btn btn-primary" data-act="step" data-step="${step + 1}">${labels[step]}</button>` : ''}
      ${step > 0 ? `<button class="btn" data-act="step" data-step="0">${icon('refresh')}เริ่มลุ้นใหม่</button>` : ''}
    </div>
    <details><summary class="small muted" style="cursor:pointer">ดูผลล่วงหน้า (เฉพาะแอดมิน)</summary>
      ${preview ? `<ol style="list-style:none;padding:0;margin:var(--sp-2) 0 0;display:grid;gap:var(--sp-1)">${preview}</ol>` : '<p class="small muted">ยังไม่มีใครได้คะแนน</p>'}
    </details>`;
}

/* ---------- tab: results ---------- */

function tabResults() {
  const ts = A.st.topics;
  const head = `<div class="card panel"><div class="row"><h2 class="spacer">ผลโหวต</h2>
    <a class="btn btn-primary btn-sm" href="/api/admin/results.csv" download>${icon('download')}ดาวน์โหลด CSV</a></div>
    <p class="hint">อัปเดตสดทุกครั้งที่มีคนโหวต · ไฟล์ CSV เปิดใน Excel ได้ภาษาไทยไม่เพี้ยน</p>
    ${A.st.event.accessMode === 'open' ? `<div class="banner banner-warning">${icon('alert')}<span>${OPEN_WARNING}</span></div>` : ''}</div>`;
  if (!ts.length) return head + `<div class="card center-state">${icon('chart')}<p class="muted">ยังไม่มีหัวข้อประกวด สร้างได้ที่แท็บ “หัวข้อประกวด”</p></div>`;
  return head + ts.map((t) => {
    const max = Math.max(1, ...t.results.map((r) => r.total));
    const anyBonus = t.results.some((r) => r.bonus > 0);
    const n = (v) => v.toLocaleString('th-TH');
    return `<section class="card panel">
      <div class="row"><h3 class="spacer">${esc(t.title)}</h3>${statusBadge(t.status)}<span class="small muted">โหวตแล้ว ${t.voters} คน</span></div>
      ${t.results.length ? `<table class="results"><thead><tr><th class="num">อันดับ</th><th>ผู้เข้าประกวด</th>${anyBonus ? '<th class="num hide-sm">โหวต</th><th class="num hide-sm">พิเศษ</th><th class="num">รวม</th>' : '<th class="num">คะแนน</th>'}<th style="width:30%"><span class="sr">สัดส่วน</span></th></tr></thead><tbody>
        ${t.results.map((r) => `<tr><td class="num">${r.total ? r.rank : '–'}</td><td><b>${esc(r.number)}</b> ${esc(r.name)}${anyBonus && r.bonus ? `<span class="small muted only-sm"> · โหวต ${n(r.votes)} + พิเศษ ${n(r.bonus)}</span>` : ''}</td>
          ${anyBonus ? `<td class="num hide-sm">${n(r.votes)}</td><td class="num hide-sm">${r.bonus ? '+' + n(r.bonus) : '–'}</td>` : ''}<td class="num"><b>${n(r.total)}</b></td>
          <td><div class="rbar"><span style="width:${(r.total / max) * 100}%"></span></div></td></tr>`).join('')}
      </tbody></table>${anyBonus ? '<p class="hint">อันดับคิดจากคะแนนรวม = คะแนนโหวต + คะแนนพิเศษ</p>' : ''}` : '<p class="muted small">ยังไม่มีผู้เข้าประกวด</p>'}
    </section>`;
  }).join('');
}

/* ---------- tab: settings ---------- */

function tabSettings() {
  const st = A.st;
  const locked = st.ballotCount > 0;
  const codeBox = st.event.accessMode === 'code' ? `
    <section class="card panel">
      <h2>รหัสโหวต</h2>
      ${errBanner('codes')}
      <div class="row" style="gap:var(--sp-6)">
        <div><p class="small muted">รหัสทั้งหมด</p><p class="stat">${st.codes.total.toLocaleString('th-TH')}</p></div>
        <div><p class="small muted">ใช้เข้าโหวตแล้ว</p><p class="stat">${st.codes.used.toLocaleString('th-TH')}</p></div>
      </div>
      <form class="row" data-form="codes" novalidate style="align-items:end">
        <div class="field" style="width:180px"><label for="code-n">${st.codes.total ? 'สร้างเพิ่ม (ใบ)' : 'จำนวนรหัส (ใบ)'}</label>
          <input id="code-n" name="count" class="input" type="number" min="1" max="2000" value="${st.codes.total ? 10 : 220}" inputmode="numeric"></div>
        <button class="btn btn-primary">${icon('plus')}สร้างรหัส</button>
      </form>
      <p class="hint">แนะนำให้สร้างเผื่อจำนวนคนสัก 10% · รหัสแต่ละใบโหวตได้ตามจำนวนที่แต่ละหัวข้อกำหนด${st.mail.total ? ' · รหัสที่ส่งทางอีเมลไม่นับรวมที่นี่และไม่ถูกพิมพ์เป็นบัตร' : ''}</p>
      <div class="row">
        ${st.codes.total ? `<a class="btn" href="/print" target="_blank" rel="noopener">${icon('printer')}พิมพ์บัตรรหัส</a>` : `<button class="btn" disabled>${icon('printer')}พิมพ์บัตรรหัส</button>`}
        ${st.codes.total || st.desk?.codes || st.desk?.handed ? `<button class="btn btn-danger" data-act="del-codes">${icon('trash')}ลบรหัสทั้งหมด</button>` : ''}
      </div>
    </section>
    ${peopleCard(st)}
    <section class="card panel" id="desk-box">
      <h2>จุดลงทะเบียนหน้างาน <span class="muted small">(ไม่บังคับ)</span></h2>
      <p class="hint">แทนการแจกบัตรกระดาษหรือส่งอีเมล: เปิดหน้านี้บนแท็บเล็ตหรือโน้ตบุ๊กที่โต๊ะลงทะเบียน (ไม่ใช่จอใหญ่) จอแสดง QR สำหรับรับบัตร แขกสแกนแล้วกด "รับบัตร" บนมือถือ จะได้บัตรโหวตพร้อมปุ่มบันทึกเป็นรูป QR บนจอเปลี่ยนเองหลังมีคนรับ และทุกนาทีถ้าไม่มีใครรับ · จอไม่แสดงรหัสโหวต · คนที่สแกนไม่ได้ให้ใช้บัตรกระดาษสำรอง</p>
      <div class="row"><a class="btn" href="/checkin" target="_blank" rel="noopener">${icon('monitor')}เปิดหน้าจุดลงทะเบียน</a>
        <span class="small muted">รับบัตรที่จุดลงทะเบียนแล้ว ${(st.desk?.handed || 0).toLocaleString('th-TH')} คน</span></div>
    </section>
    ${mailBox(st)}` : '';
  if (st.event.accessMode === 'name' && A.rosterText === undefined) loadRoster();
  const rosterValue = A.rosterDraft ?? A.rosterText;
  const rosterBox = st.event.accessMode === 'name' ? `
    <section class="card panel">
      <h2>รายชื่อพนักงานที่โหวตได้</h2>
      ${errBanner('roster')}
      ${st.roster.count ? '' : `<div class="banner banner-error">${icon('alert')}<span>ยังไม่มีรายชื่อ ตอนนี้ยังไม่มีใครเข้าโหวตได้ ใส่รายชื่อด้านล่างแล้วกดบันทึก</span></div>`}
      <div class="banner banner-warning">${icon('alert')}<span>${NAME_WARNING}</span></div>
      ${st.roster.unlistedWithVotes ? `<div class="banner banner-warning">${icon('alert')}<div><span>มี ${st.roster.unlistedWithVotes.toLocaleString('th-TH')} คนที่โหวตไปแล้วแต่ไม่อยู่ในรายชื่อตอนนี้ (เข้ามาก่อนมีรายชื่อ หรือถูกเอาชื่อออก) คะแนนของเขายังนับอยู่</span><br>
        <button class="btn btn-danger btn-sm" data-act="purge-unlisted">${icon('trash')}ลบโหวตของคนกลุ่มนี้</button></div></div>` : ''}
      <form data-form="roster" novalidate>
        <div class="field"><label for="roster">รายชื่อ บรรทัดละคน · บันทึกไว้ ${st.roster.count.toLocaleString('th-TH')} คน</label>
          <textarea id="roster" name="text" class="input" rows="10" ${rosterValue === undefined ? 'disabled' : ''} placeholder="E001, สมชาย ใจดี&#10;E002, สมหญิง รักงาน&#10;หรือใส่แค่ชื่อ-นามสกุล">${rosterValue === undefined ? 'กำลังโหลด…' : esc(rosterValue)}</textarea>
          <p class="hint">วางจาก Excel สองคอลัมน์ (รหัสพนักงาน, ชื่อ-นามสกุล) ได้เลย หรือใส่แค่ชื่อก็ได้ · คนโหวตพิมพ์รหัสหรือชื่อก็ได้ เว้นวรรคหรือตัวพิมพ์เล็ก/ใหญ่ต่างกันถือเป็นคนเดียวกัน · ถ้ามีชื่อซ้ำกันต้องใส่รหัสพนักงานแยก</p></div>
        <div class="row end"><button class="btn btn-primary" ${rosterValue === undefined ? 'disabled' : ''}>บันทึกรายชื่อ</button></div>
      </form>
    </section>` : '';
  return `
    <form class="card panel" data-form="event" novalidate>
      <h2>ข้อมูลงาน</h2>
      ${errBanner('event')}
      <div class="field"><label for="ev-name">ชื่องาน</label><input id="ev-name" name="name" class="input" maxlength="120" value="${esc(st.event.name)}" ${st.event.name === DEFAULT_EVENT_NAME ? 'aria-describedby="ev-name-hint"' : ''}>
        ${st.event.name === DEFAULT_EVENT_NAME ? '<p class="hint" id="ev-name-hint">ยังเป็นชื่อที่ระบบตั้งไว้ให้ เปลี่ยนเป็นชื่องานจริงก่อนเปิดจอใหญ่</p>' : ''}</div>
      <div class="field"><label for="ev-url">ลิงก์ที่ QR พาไป (ไม่บังคับ)</label>
        <input id="ev-url" name="publicUrl" class="input" inputmode="url" value="${esc(st.event.publicUrl)}" placeholder="${esc(st.lanUrl)}">
        <p class="hint">เว้นว่าง = ใช้ที่อยู่ของเครื่องนี้ในวง Wi-Fi (${esc(st.lanUrl)}) มือถือต้องต่อ Wi-Fi วงเดียวกัน · ถ้าเอาขึ้นเว็บแล้วให้ใส่โดเมนจริง เช่น https://vote.example.com</p></div>
      <dl class="kv"><dt>QR ตอนนี้พาไป</dt><dd><b>${esc(st.voteUrl)}</b></dd></dl>
      <div class="row end"><button class="btn btn-primary">บันทึกข้อมูลงาน</button></div>
    </form>

    ${deptCard()}

    ${bonusTypesCard()}

    <section class="card panel" id="mode-box">
      <h2>วิธีเข้าโหวต</h2>
      ${errBanner('mode')}
      ${locked ? `<div class="banner banner-warning">${icon('lock')}<span>มีโหวตแล้ว ${st.ballotCount.toLocaleString('th-TH')} รายการ จึงเปลี่ยนวิธีเข้าไม่ได้ ถ้าจะเปลี่ยนต้องล้างผลโหวตทั้งหมดก่อน (ด้านล่าง)</span></div>` : ''}
      <div class="radio-list">${Object.entries(MODE_TEXT).map(([k, [title, desc]]) => `
        <label class="radio-opt"><input type="radio" name="accessMode" value="${k}" ${st.event.accessMode === k ? 'checked' : ''} ${locked ? 'disabled' : ''}>
          <span><b>${title}</b><span class="small muted">${desc}</span></span></label>`).join('')}</div>
      ${st.event.accessMode === 'open' ? `<div class="banner banner-warning">${icon('alert')}<span>${OPEN_WARNING}</span></div>` : ''}
    </section>

    ${codeBox}
    ${rosterBox}

    <section class="card panel" id="reset-box">
      <h2>ล้างผลโหวต</h2>
      ${errBanner('reset')}
      <p class="small muted">ลบโหวตทุกหัวข้อและรายชื่อคนที่เข้าโหวต (หัวข้อ ผู้เข้าประกวด และรหัสโหวตยังอยู่) ใช้ตอนซ้อมเสร็จแล้วจะเริ่มงานจริง ย้อนกลับไม่ได้ — ดาวน์โหลด CSV เก็บไว้ก่อน</p>
      <div class="row"><button class="btn btn-danger" data-act="reset">${icon('trash')}ล้างผลโหวตทั้งหมด</button></div>
    </section>`;
}

/* ---------- settings: who joined with a code (name + department) ----------
 * Counts come with the admin state; the list itself loads on demand. Nothing here says how anyone voted. */
const HOW_TH = { card: 'บัตร', desk: 'โต๊ะลงทะเบียน', email: 'อีเมล' };
const PEOPLE_MAX = 300;
function peopleCard(st) {
  const c = st.participants || { joined: 0, filled: 0 }, p = A.people;
  const n = (x) => x.toLocaleString('th-TH');
  return `<section class="card panel" id="people-box">
    <div class="row" style="justify-content:space-between"><h2>ผู้เข้าร่วม</h2>
      <div class="row">${p ? `<button class="btn btn-sm" data-act="people-load">${icon('refresh')}โหลดใหม่</button>` : ''}
        <a class="btn btn-sm" href="/api/admin/participants.csv" download>${icon('download')}CSV</a></div></div>
    ${errBanner('people')}
    <div class="row" style="gap:var(--sp-6)">
      <div><p class="small muted">เข้าด้วยรหัสแล้ว</p><p class="stat">${n(c.joined)}</p></div>
      <div><p class="small muted">กรอกชื่อและแผนกแล้ว</p><p class="stat">${n(c.filled)}</p></div>
    </div>
    ${p ? `${p.byDept.length ? `<ul class="people-depts">${p.byDept.map((d) => `<li><span>${esc(d.dept)}</span><b>${n(d.n)}</b></li>`).join('')}</ul>` : ''}
      <div class="field"><label for="people-q">ค้นหาชื่อหรือแผนก</label>
        <input id="people-q" class="input" type="search" value="${esc(A.peopleQ || '')}" placeholder="พิมพ์ชื่อหรือแผนก" autocomplete="off"></div>
      <div id="people-list">${peopleListHtml()}</div>`
    : `<button class="btn" data-act="people-load">${icon('users')}ดูรายชื่อ</button>`}
    <p class="hint">แขกที่เข้าด้วยรหัสกรอกชื่อและแผนกเองก่อนเริ่มโหวต (ชื่อที่ผู้จัดตั้งไว้ในรายชื่ออีเมลแก้ไม่ได้) ระบบตรวจไม่ได้ว่าเป็นชื่อจริง · ไม่มีข้อมูลว่าใครโหวตใคร · เป็นข้อมูลส่วนบุคคล ลบได้ด้วย "ล้างผลโหวตทั้งหมด" หลังจบงาน</p>
  </section>`;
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
    ${list.length > PEOPLE_MAX ? `<p class="hint">แสดง ${PEOPLE_MAX} จาก ${list.length.toLocaleString('th-TH')} คน พิมพ์ค้นหาเพื่อดูคนอื่น หรือดาวน์โหลด CSV</p>` : ''}`;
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

function mailBox(st) {
  const m = st.mail;
  if (!A.mail || A.mail.rev !== m.rev) loadMail();
  const draft = A.mailDraft ?? '';
  const n = (x) => x.toLocaleString('th-TH');
  const stat = (label, v, cls = '') => `<div><p class="small muted">${label}</p><p class="stat ${cls}">${n(v)}</p></div>`;
  // Not set up and nothing added yet: keep it to one line so it does not read as a problem.
  const folded = !m.configured && !m.total;
  if (folded) {
    return `<section class="card panel" id="mail-box">
      <h2>ส่งรหัสทางอีเมล <span class="muted small">(ไม่บังคับ)</span></h2>
      <p class="hint">ไม่ต้องใช้ถ้าแจกบัตรรหัส · ยังไม่ได้ตั้งค่าการส่งอีเมล</p>
      <details id="mail-more" ${A.mailOpen ? 'open' : ''}><summary class="btn btn-sm">อยากส่งรหัสทางอีเมล</summary>
        <div class="panel" style="padding:var(--sp-4) 0 0">${mailBoxBody(st, m, draft, n, stat)}</div></details>
    </section>`;
  }
  return `<section class="card panel" id="mail-box">
    <h2>ส่งรหัสทางอีเมล</h2>${mailBoxBody(st, m, draft, n, stat)}</section>`;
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
function bonusTypesCard() {
  const ts = A.st.bonusTypes || [];
  return `<section class="card panel" id="bonus-box">
    <h2>คะแนนพิเศษ (เช่น พวงมาลัย)</h2>
    ${errBanner('bonus-types')}
    <p class="hint">ตั้งประเภทกับคะแนนต่อ 1 หน่วยไว้ก่อน แล้วไปใส่ให้ผู้เข้าประกวดที่ปุ่ม “คะแนนพิเศษ” ในแท็บหัวข้อประกวด · คะแนนพิเศษรวมกับคะแนนโหวตเพื่อจัดอันดับ และขึ้นจอแยกให้เห็น (โหมดซ่อนคะแนนจะซ่อนด้วย)</p>
    ${ts.length ? `<ul class="bt-list">${ts.map((x) => `<li><span class="bt-nm">${esc(x.name)}</span><span class="bt-pt">${x.points.toLocaleString('th-TH')} คะแนน / หน่วย</span>
        <button type="button" class="btn btn-ghost btn-sm icon-btn" data-act="bt-del" data-bid="${x.id}" aria-label="ลบประเภท ${esc(x.name)}">${icon('trash')}</button></li>`).join('')}</ul>`
      : '<p class="small muted">ยังไม่มีประเภท</p>'}
    <form class="bt-add" data-form="bt-add" novalidate>
      <div class="field"><label for="bt-name">ชื่อประเภท</label><input id="bt-name" name="name" class="input" maxlength="40" placeholder="เช่น พวงมาลัยเล็ก"></div>
      <div class="field"><label for="bt-pts">คะแนนต่อหน่วย</label><input id="bt-pts" name="points" class="input" type="number" inputmode="numeric" min="1" max="1000" step="1" placeholder="เช่น 5"></div>
      <button class="btn btn-primary">${icon('plus')}เพิ่มประเภท</button>
    </form>
    <p class="hint">ลบหรือเปลี่ยนประเภททีหลัง คะแนนที่ใส่ไปแล้วยังอยู่ตามเดิม</p>
  </section>`;
}

/* add special points to one contestant: a quantity per type, all added at once, with that contestant's history below */
function bonusDialog(topicId, cid) {
  const types = A.st.bonusTypes || [];
  const t0 = A.st.topics.find((x) => x.id === topicId), c0 = t0?.contestants.find((x) => x.id === cid);
  if (!c0) return;
  const fmt = (n) => n.toLocaleString('th-TH');
  const hist = () => {
    const t = A.st.topics.find((x) => x.id === topicId);
    const list = (t?.bonus || []).filter((b) => b.contestantId === cid).slice().reverse();
    const sum = list.reduce((n, b) => n + b.total, 0);
    return list.length ? `<div class="bd-sum"><span>คะแนนพิเศษที่มีแล้ว</span><b>+${fmt(sum)}</b></div>
      <ul class="bd-hist">${list.map((b) => `<li><span class="bd-h"><b>${esc(b.name)}</b> × ${b.qty} <span class="muted">(${b.points}/หน่วย)</span></span>
        <span class="bd-t">+${fmt(b.total)}</span>
        <button type="button" class="btn btn-ghost btn-sm icon-btn" data-bdel="${b.id}" aria-label="ลบรายการ ${esc(b.name)} × ${b.qty}">${icon('trash')}</button></li>`).join('')}</ul>`
      : '<p class="small muted">ยังไม่มีคะแนนพิเศษ</p>';
  };
  const noTypes = !types.length;
  formDialog(`คะแนนพิเศษ · ${c0.number} ${c0.name}`, noTypes
    ? `<div class="banner banner-info">${icon('alert')}<span>ยังไม่ได้ตั้งประเภทคะแนนพิเศษ ไปตั้งที่แท็บ “ตั้งค่างาน” ก่อน เช่น พวงมาลัยเล็ก = 1 คะแนน</span></div>
       <button type="button" class="btn" data-go-settings>${icon('users')}ไปที่ตั้งค่างาน</button>
       <div id="bd-hist">${hist()}</div>`
    : `<p class="small muted">ใส่จำนวนของแต่ละประเภท (ประเภทที่เป็น 0 จะไม่ถูกเพิ่ม) แล้วกดเพิ่มครั้งเดียว</p>
      <ul class="bd-types">${types.map((x) => `<li class="bd-type">
        <label class="bd-name" for="bd-q-${x.id}"><b>${esc(x.name)}</b><span class="small muted">${fmt(x.points)} คะแนน/หน่วย</span></label>
        <div class="bd-qty">
          <button type="button" class="btn icon-btn" data-step="-1" aria-label="ลด ${esc(x.name)}">−</button>
          <input id="bd-q-${x.id}" class="input" type="number" inputmode="numeric" min="0" max="999" step="1" value="0" data-type="${x.id}" data-pts="${x.points}">
          <button type="button" class="btn icon-btn" data-step="1" aria-label="เพิ่ม ${esc(x.name)}">${icon('plus')}</button>
        </div>
        <span class="bd-sub" aria-live="polite"></span></li>`).join('')}</ul>
      <div class="bd-add"><span>รวมที่จะเพิ่ม</span><b data-grand>+0</b></div>
      <div id="bd-hist">${hist()}</div>`,
  noTypes ? 'ปิด' : 'เพิ่มคะแนน', async (f) => {
    if (noTypes) return;
    const items = [...f.querySelectorAll('[data-type]')].map((i) => ({ typeId: i.dataset.type, qty: Math.floor(Number(i.value) || 0) })).filter((i) => i.qty > 0);
    if (!items.length) throw new Error('ใส่จำนวนอย่างน้อย 1 ประเภท');
    const sum = items.reduce((n, i) => n + i.qty * (types.find((x) => x.id === i.typeId)?.points || 0), 0);
    A.st = await api('POST', `/api/admin/topics/${topicId}/contestants/${cid}/bonus`, { items });
    renderMain();
    toast(`เพิ่มคะแนนพิเศษ +${fmt(sum)} ให้ ${c0.name} แล้ว`);
  }, (dlg) => {
    dlg.classList.add('dlg-wide', 'dlg-copy');
    const box = dlg.querySelector('#bd-hist'), go = dlg.querySelector('.dlg-actions .btn-primary');
    dlg.querySelector('[data-go-settings]')?.addEventListener('click', () => {
      dlg.close(); A.tab = 'settings'; history.replaceState(null, '', '#tab=settings');
      document.querySelectorAll('.tab').forEach((x) => x.setAttribute('aria-selected', x.dataset.tab === A.tab));
      renderMain(); document.getElementById('bonus-box')?.scrollIntoView({ block: 'center' });
    });
    const inputs = [...dlg.querySelectorAll('[data-type]')];
    const clamp = (v) => Math.min(999, Math.max(0, Math.floor(Number(v)) || 0));
    const upd = () => {
      if (noTypes) return;
      let grand = 0;
      for (const i of inputs) {
        const sub = clamp(i.value) * Number(i.dataset.pts);
        grand += sub;
        const row = i.closest('.bd-type');
        row.querySelector('.bd-sub').textContent = sub ? `+${fmt(sub)}` : '';
        row.classList.toggle('on', sub > 0);
      }
      dlg.querySelector('[data-grand]').textContent = `+${fmt(grand)}`;
      go.textContent = grand ? `เพิ่ม +${fmt(grand)} คะแนน` : 'เพิ่มคะแนน';
      go.disabled = !grand;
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
    upd();
    inputs[0]?.focus();
    box.addEventListener('click', async (e) => {
      const b = e.target.closest('[data-bdel]');
      if (!b) return;
      b.disabled = true;
      try { A.st = await api('DELETE', `/api/admin/topics/${topicId}/bonus/${b.dataset.bdel}`); renderMain(); box.innerHTML = hist(); toast('ลบรายการแล้ว'); }
      catch (er) { b.disabled = false; toast(er.message || 'ลบไม่สำเร็จ'); }
    });
  });
}

/* departments guests pick from on the costume entry form ("ส่งประกวดชุด"); none = guests type their own */
function deptCard() {
  const ds = A.st.event.departments || [];
  return `<section class="card panel" id="dept-box">
    <h2>แผนกสำหรับส่งประกวดชุด</h2>
    ${errBanner('dept')}
    <p class="hint">แขกเลือกแผนกจากรายการนี้ตอนส่งรูปประกวด · ถ้าไม่มีแผนกเลย แขกจะพิมพ์แผนกเอง</p>
    ${ds.length ? `<ul class="dept-list">
      ${ds.map((d, i) => `<li class="badge badge-closed">${esc(d)}
        <button type="button" class="btn btn-ghost btn-sm icon-btn" data-act="dept-del" data-i="${i}" aria-label="ลบแผนก ${esc(d)}">${icon('trash')}</button></li>`).join('')}
    </ul>` : '<p class="small muted">ยังไม่มีแผนก</p>'}
    <form class="dept-add" data-form="dept-add" novalidate>
      <div class="field"><label for="dept-new">เพิ่มแผนก (ใส่หลายแผนกได้ คั่นด้วยจุลภาคหรือขึ้นบรรทัดใหม่)</label>
        <textarea id="dept-new" name="text" class="input" rows="2" placeholder="Customer Service, Marketing, IT"></textarea></div>
      <div class="row end"><button class="btn btn-primary">เพิ่มแผนก</button></div>
    </form>
  </section>`;
}

/* errors from a guest-entry button show in that entry's topic card (where the button is), else in the global card */
function entryArea(id) {
  const e = (A.st.entries || []).find((x) => x.id === id);
  return e && e.topicId && A.st.topics.some((t) => t.id === e.topicId) ? 't-' + e.topicId : 'entries';
}

/* ---------- events ---------- */

function bind(main) {
  const pq = main.querySelector('#people-q');
  if (pq) pq.addEventListener('input', () => { A.peopleQ = pq.value; const l = $('#people-list'); if (l) l.innerHTML = peopleListHtml(); });
  const cw = main.querySelector('#cheer-words-box');
  if (cw) cw.addEventListener('toggle', () => { A.cheerWordsOpen = cw.open; });
  main.querySelectorAll('[data-go-tab]').forEach((b) => b.addEventListener('click', () => {
    A.tab = b.dataset.goTab; history.replaceState(null, '', '#tab=' + A.tab);
    document.querySelectorAll('.tab').forEach((x) => x.setAttribute('aria-selected', x.dataset.tab === A.tab));
    renderMain();
    const el = document.getElementById(b.dataset.focus);
    if (el) { el.scrollIntoView({ block: 'center' }); if (el.matches('input, textarea')) el.focus(); }
  }));
  main.querySelectorAll('form[data-form]').forEach((f) => f.addEventListener('submit', onSubmit));
  main.querySelectorAll('[data-act]').forEach((b) => b.addEventListener('click', onAct));
  main.querySelectorAll('input[name=screen-topic]').forEach((r) => r.addEventListener('change', () =>
    act(r, 'screen', () => api('PUT', '/api/admin/screen', { topicId: r.value || null }))));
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
  const mm = main.querySelector('#mail-more');
  if (mm) mm.addEventListener('toggle', () => { A.mailOpen = mm.open; });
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
      const t = await api('POST', '/api/admin/topics', { title: v.title, maxVotes: Number(v.maxVotes), remark: v.remark });
      A.openTopics.add(t.id); saveOpen();
    }, 'สร้างหัวข้อแล้ว');
  } else if (kind === 'event') {
    act(btn, 'event', () => api('PUT', '/api/admin/event', { name: v.name, publicUrl: v.publicUrl }), 'บันทึกข้อมูลงานแล้ว');
  } else if (kind === 'bt-add') {
    const types = [...(A.st.bonusTypes || []), { name: v.name, points: Number(v.points) }];
    act(btn, 'bonus-types', () => api('PUT', '/api/admin/bonus-types', { types }), 'เพิ่มประเภทแล้ว');
  } else if (kind === 'dept-add') {
    const add = String(v.text || '').split(/[,\n]/).map((x) => x.trim()).filter(Boolean);
    if (!add.length) return;
    act(btn, 'dept', () => api('PUT', '/api/admin/event', { departments: [...(A.st.event.departments || []), ...add] }), 'เพิ่มแผนกแล้ว');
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

const findT = (id) => A.st.topics.find((t) => t.id === id);
const saveOpen = () => sessionStorage.setItem('openTopics', JSON.stringify([...A.openTopics]));

async function onAct(e) {
  const b = e.currentTarget;
  const { act: a, id, cid } = b.dataset;
  const t = id && findT(id);
  const area = A.tab === 'screen' ? 'screen' : 't-' + id;
  switch (a) {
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
      A.openTopics.has(id) ? A.openTopics.delete(id) : A.openTopics.add(id); saveOpen(); renderMain(); break;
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
    case 'status':
      act(b, area, () => api('PUT', `/api/admin/topics/${id}`, { status: b.dataset.to }), b.dataset.to === 'open' ? `เปิดโหวต “${t.title}” แล้ว` : `ปิดโหวต “${t.title}” แล้ว`); break;
    case 'move':
      act(b, area, () => api('POST', `/api/admin/topics/${id}/move`, { dir: b.dataset.dir })); break;
    case 'edit-t': topicDialog(t); break;
    case 'add-c': contestantDialog(t, null); break;
    case 'bonus-c': bonusDialog(t.id, cid); break;
    case 'copy-c': copyContestantsDialog(t); break;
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
    case 'del-c': {
      const c = t.contestants.find((x) => x.id === cid);
      const row = t.results.find((r) => r.id === cid);
      const pts = row ? row.total : 0;
      const ok = await confirmDialog({
        title: `ลบ “${c.number} ${c.name}”?`,
        body: pts ? `คะแนนที่ได้ไปแล้ว ${pts} คะแนน${row.bonus ? ` (รวมคะแนนพิเศษ ${row.bonus})` : ''} จะหายไปด้วย` : 'ยังไม่มีใครโหวตคนนี้',
        confirmLabel: 'ลบผู้เข้าประกวด', cancelLabel: 'เก็บไว้',
      });
      if (ok) act(b, area, () => api('DELETE', `/api/admin/topics/${id}/contestants/${cid}`), 'ลบผู้เข้าประกวดแล้ว');
      break;
    }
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
      const desk = A.st.desk?.codes || 0;
      const ok = await confirmDialog({
        title: `ลบรหัสโหวตทั้งหมด ${(A.st.codes.total + desk).toLocaleString('th-TH')} รหัส?`,
        body: `บัตรที่พิมพ์ไปแล้ว${desk ? ` และบัตรที่แขกรับจากจุดลงทะเบียน ${desk.toLocaleString('th-TH')} ใบ` : ''}จะใช้ไม่ได้ ตัวนับ "รับบัตรที่จุดลงทะเบียนแล้ว" กลับเป็น 0 · รหัสที่ส่งทางอีเมลยังอยู่`,
        confirmLabel: 'ลบรหัสทั้งหมด', cancelLabel: 'เก็บไว้' });
      if (ok) act(b, 'codes', () => api('DELETE', '/api/admin/codes'), 'ลบรหัสแล้ว');
      break;
    }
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
    case 'hide-setup': localStorage.setItem(SETUP_HIDDEN_KEY, '1'); renderMain(); break;
    case 'in-open': {
      const on = b.dataset.to === '1';
      act(b, area, () => api('PUT', `/api/admin/topics/${id}`, { entries: { open: on } }), on ? `เปิดรับรูปหัวข้อ “${t.title}” แล้ว` : `ปิดรับรูปหัวข้อ “${t.title}” แล้ว`);
      break;
    }
    case 'in-mode':
      act(b, area, () => api('PUT', `/api/admin/topics/${id}`, { entries: { mode: b.dataset.mode } }), b.dataset.mode === 'auto' ? 'รูปจากแขกจะขึ้นทันที' : 'รูปจากแขกจะรอให้อนุมัติก่อน');
      break;
    case 'entry-ok': {
      const topicId = $('#entry-topic')?.value || A.st.topics[0]?.id;
      A.entryTopic = topicId;
      act(b, entryArea(id), () => api('POST', `/api/admin/entries/${id}/approve`, { topicId }), 'เพิ่มเป็นผู้เข้าประกวดแล้ว');
      break;
    }
    case 'entry-no': {
      const ok = await confirmDialog({ title: 'ไม่อนุมัติรูปนี้?', body: 'รูปจะถูกลบ แขกจะเห็นว่า “ไม่ผ่านการตรวจ”', confirmLabel: 'ไม่อนุมัติ', cancelLabel: 'เก็บไว้' });
      if (ok) act(b, entryArea(id), () => api('POST', `/api/admin/entries/${id}/reject`), 'ไม่อนุมัติแล้ว');
      break;
    }
    case 'change-ok':
      act(b, entryArea(id), () => api('POST', `/api/admin/entries/${id}/change/approve`), 'เปลี่ยนเป็นรูปใหม่แล้ว');
      break;
    case 'change-no': {
      const ok = await confirmDialog({ title: 'ไม่อนุมัติรูปใหม่?', body: 'รูปใหม่จะถูกลบ ผู้เข้าประกวดใช้รูปเดิมต่อ แขกจะเห็นว่ารูปใหม่ไม่ผ่านการตรวจ', confirmLabel: 'ไม่อนุมัติ', cancelLabel: 'เก็บไว้' });
      if (ok) act(b, entryArea(id), () => api('POST', `/api/admin/entries/${id}/change/reject`), 'ไม่อนุมัติรูปใหม่แล้ว');
      break;
    }
    case 'entries-clear': {
      const ok = await confirmDialog({ title: 'ล้างรายการรูปจากแขก?', body: 'รูปที่ยังรอตรวจจะถูกลบ ผู้เข้าประกวดที่อนุมัติไปแล้วยังอยู่ในหัวข้อตามเดิม', confirmLabel: 'ล้างรายการ', cancelLabel: 'เก็บไว้' });
      if (ok) act(b, 'entries', () => api('DELETE', '/api/admin/entries'), 'ล้างรายการแล้ว');
      break;
    }
    case 'reset': {
      const ok = await confirmDialog({
        title: 'ล้างผลโหวตทั้งหมด?',
        body: `โหวต ${A.st.ballotCount.toLocaleString('th-TH')} รายการจากทุกหัวข้อ คะแนนพิเศษทั้งหมด และรายชื่อผู้เข้าร่วม (ชื่อ/แผนก) จะหายไป ย้อนกลับไม่ได้`,
        confirmLabel: 'ล้างผลโหวต', cancelLabel: 'เก็บไว้', typeToConfirm: 'ล้างผล',
      });
      if (ok) act(b, 'reset', () => api('POST', '/api/admin/reset-votes', { confirm: 'ล้างผล' }), 'ล้างผลโหวตแล้ว');
      break;
    }
  }
}

/* ---------- dialogs (not touched by live re-render) ---------- */

function formDialog(title, fieldsHtml, submitLabel, onSave, afterOpen) {
  const dlg = document.createElement('dialog');
  dlg.className = 'dlg';
  dlg.innerHTML = `<form class="dlg-body" novalidate>
    <h2 style="font-size:var(--fs-20)">${esc(title)}</h2>
    <div class="dlg-err"></div>
    ${fieldsHtml}
    <div class="dlg-actions"><button type="button" class="btn btn-ghost" data-cancel>ยกเลิก</button><button class="btn btn-primary">${esc(submitLabel)}</button></div>
  </form>`;
  document.body.append(dlg);
  const form = dlg.querySelector('form');
  dlg.querySelector('[data-cancel]').addEventListener('click', () => dlg.close());
  dlg.addEventListener('close', () => { dlg.remove(); if (A.pending) { A.pending = false; renderMain(); } });
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    busy(form.querySelector('.btn-primary'), async () => {
      try { await onSave(form); dlg.close(); }
      catch (er) {
        if (er.status === 401) { dlg.close(); return renderLogin('หมดเวลาเข้าสู่ระบบ กรุณาเข้าใหม่'); }
        dlg.querySelector('.dlg-err').innerHTML = `<div class="banner banner-error" role="alert">${icon('alert')}<span>${esc(er.message)}</span></div>`;
      }
    });
  });
  dlg.showModal();
  afterOpen && afterOpen(dlg);
  form.querySelector('input')?.focus();
}

function topicDialog(t) {
  formDialog('แก้ไขหัวข้อ', `
    <div class="field"><label for="et-title">ชื่อหัวข้อ</label><input id="et-title" name="title" class="input" maxlength="120" value="${esc(t.title)}"></div>
    <div class="field"><label for="et-max">แต่ละคนเลือกได้ (คน)</label><input id="et-max" name="maxVotes" class="input" type="number" min="1" max="50" value="${t.maxVotes}" inputmode="numeric">
      <p class="hint">1 = คนละ 1 โหวต · มากกว่า 1 = เลือกได้หลายคนไม่เกินจำนวนนี้</p></div>
    <div class="field"><label for="et-remark">หมายเหตุ (ไม่บังคับ)</label>
      <textarea id="et-remark" name="remark" class="input" rows="4" maxlength="1000" placeholder="เช่น เกณฑ์การตัดสิน ใครเป็นคนดูแลหัวข้อนี้">${esc(t.remark || '')}</textarea>
      <p class="hint">เห็นเฉพาะในหน้าแอดมิน ไม่ขึ้นหน้าโหวตหรือจอใหญ่</p></div>`,
  'บันทึกหัวข้อ', async (f) => {
    const v = Object.fromEntries(new FormData(f));
    await api('PUT', `/api/admin/topics/${t.id}`, { title: v.title, maxVotes: Number(v.maxVotes), remark: v.remark });
    toast('บันทึกหัวข้อแล้ว');
  });
}

function nextNumber(t) {
  const nums = t.contestants.map((c) => parseInt(c.number, 10)).filter((n) => !isNaN(n));
  return String(nums.length ? Math.max(...nums) + 1 : 1);
}

/* bring contestants over from another topic, e.g. round-one finalists into the final (a copy: round one keeps its votes) */
function copyContestantsDialog(t) {
  const sources = A.st.topics.filter((x) => x.id !== t.id && x.contestants.length);
  const already = new Set(t.contestants.map((c) => c.copiedFrom).filter(Boolean));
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
        <div class="copy-count"><span class="small" aria-live="polite" data-count></span>
          <button type="button" class="btn btn-ghost btn-sm" data-top="0">ล้างที่เลือก</button></div></div>
      <ul class="copy-list">${src.results.map((c) => {
        const has = already.has(c.id);
        const sub = has ? 'มีในหัวข้อนี้แล้ว' : voted || c.total ? `อันดับ ${c.rank} · ${c.total} คะแนน${c.bonus ? ` (พิเศษ ${c.bonus})` : ''}` : '';
        return `<li><label class="copy-row${has ? ' is-done' : ''}">
          <input type="checkbox" name="cid" value="${c.id}" data-rank="${voted ? c.rank : 0}" ${has ? 'disabled' : ''}>
          ${c.photo ? photoHtml(c, 44) : `<span class="copy-ph" aria-hidden="true">${icon('users')}</span>`}
          <span class="copy-t"><span class="copy-nm"><b class="no">${esc(c.number)}</b>${esc(c.name)}</span>
            ${sub ? `<span class="copy-sub">${sub}</span>` : ''}</span></label></li>`;
      }).join('')}</ul>`;
  };
  formDialog('ดึงผู้เข้าประกวดจากหัวข้ออื่น', `
    <p class="small muted copy-to">ใส่ใน <b>${esc(t.title)}</b> · คัดลอกชื่อและรูปมา หัวข้อเดิมกับผลโหวตเดิมยังอยู่ครบ คนที่ดึงมาเริ่มที่ 0 คะแนน</p>
    <div class="field"><label for="cp-from">จากหัวข้อ</label>
      <select id="cp-from" name="from" class="input">${sources.map((x) => `<option value="${x.id}"${x === pick ? ' selected' : ''}>${esc(x.title)}</option>`).join('')}</select></div>
    <div id="cp-list" class="copy-box">${listHtml(pick)}</div>
    <p class="hint">ใช้หมายเลขเดิมถ้ายังว่าง ถ้าซ้ำจะได้หมายเลขถัดไป</p>`,
  'ดึงผู้เข้าประกวด', async (f) => {
    const ids = [...f.querySelectorAll('input[name=cid]:checked')].map((x) => x.value);
    if (!ids.length) throw new Error('เลือกผู้เข้าประกวดอย่างน้อย 1 คน');
    const r = await api('POST', `/api/admin/topics/${t.id}/contestants/copy`, { fromTopicId: f.querySelector('#cp-from').value, contestantIds: ids });
    A.st = r; renderMain();
    toast(`ดึงมา ${r.copied} คนแล้ว${r.skipped ? ` · ข้ามคนที่มีอยู่แล้ว ${r.skipped} คน` : ''}`);
  }, (dlg) => {
    dlg.classList.add('dlg-wide', 'dlg-copy');
    const box = dlg.querySelector('#cp-list'), go = dlg.querySelector('.dlg-actions .btn-primary');
    const count = () => {
      const n = box.querySelectorAll('input[name=cid]:checked').length;
      const free = box.querySelectorAll('input[name=cid]:not(:disabled)').length;
      box.querySelector('[data-count]').textContent = `เลือกแล้ว ${n} จาก ${free} คน`;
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
  });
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
        <label class="btn btn-sm" style="cursor:pointer">${icon('image')}เลือกรูป<input type="file" accept="image/*" id="ec-file" hidden></label>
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

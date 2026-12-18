'use strict';
// Voter page: join (per access mode) → topic list → pick contestants → save. Changes allowed until topic closes.
// Every rule (picks per topic, closed topics, profile first, cheers) is enforced by the server; this page only
// mirrors it so guests see why something cannot be done.

const TOKEN_KEY = 'cv_token';
const S = {
  pub: null,          // public snapshot from server
  token: localStorage.getItem(TOKEN_KEY),
  me: null,           // { label, picks: {topicId: [cid]}, profile, needsProfile }
  view: { name: 'loading' }, // loading | join | profile (edit in place on the list) | list | topic {id, change}
  drafts: {},         // topicId -> [cid] (unsaved selection)
  joinError: '',
  joinNote: '',       // why the guest is back on the join screen (session ended), shown above the field
  otherCard: null,    // { code, sig }: this phone is joined already and another card's link was opened
  topicMsg: null,     // { kind, text } banner on the topic view
  topicWarn: '',      // "already picked N" — shown in the bottom bar, where the finger is
  sendErr: '',        // the last send failed: shown in the bottom bar with a retry
  sending: false,
  justSaved: null,    // topic id saved a moment ago (success screen says "บันทึกโหวตแล้ว")
};
const urlCode = new URLSearchParams(location.search).get('c');
const urlSig = new URLSearchParams(location.search).get('s'); // signed QR on newer cards
// the card link's code fills the field once; not after it joined (a later sign-out) or turned out to be cancelled
let prefillCode = urlCode;
// came from the photo page (/?#booth, /#contest), which needs a joined guest: go back there once joined
const urlNext = ['booth', 'contest'].includes(new URLSearchParams(location.search).get('next')) ? new URLSearchParams(location.search).get('next') : null;
const backToPhotoPage = () => { location.replace('/#' + urlNext); return true; };
const coarse = () => matchMedia('(pointer: coarse)').matches;

// short screens and large text get the compact layout ("short screens" in vote.css): 600px tall or less, counted
// in the page's text size. Left alone while typing, so the phone keyboard opening never reshuffles the page.
function fitCompact() {
  if (document.activeElement?.matches('input, select, textarea')) return;
  const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
  const zoom = parseFloat(getComputedStyle($('#app')).zoom) || 1; // 4K screens scale the page up (vote.css)
  document.documentElement.classList.toggle('compact', innerHeight * 16 / rem / zoom <= 600);
}
fitCompact(); window.addEventListener('resize', fitCompact); window.addEventListener('load', fitCompact);

$('#offline-icon').innerHTML = icon('wifiOff');
Bgm.enable($('#bgmBtn')); // background music carried over from the landing page
$('#back').innerHTML = icon('chevronLeft') + '<span>หัวข้อทั้งหมด</span>';
$('#back').addEventListener('click', () => go({ name: 'list' }));
// the page keeps room for the picking bar (and the toast sits above it) at whatever height it has
if ('ResizeObserver' in window) new ResizeObserver(() => document.body.style.setProperty('--bar-h', $('#bar').offsetHeight + 'px')).observe($('#bar'));
let photoBack = false; // closing the large photo steps history back itself: that step is not a page change
window.addEventListener('popstate', () => {
  if (photoBack) { photoBack = false; return; }
  const v = $('dialog.viewer[open]');
  if (v) { v.dataset.popped = '1'; v.close(); return; } // back closes the large photo, not the page
  S.view = history.state?.view || { name: 'list' }; resetTopicUi(); render();
});

function resetTopicUi() { S.topicMsg = null; S.topicWarn = ''; S.sendErr = ''; }
function go(view, push = true) {
  S.view = view; resetTopicUi();
  if (push) history.pushState({ view }, ''); else history.replaceState({ view }, '');
  render(); window.scrollTo(0, 0);
}

/* ---------- session ---------- */

async function loadMe() {
  if (!S.token) return false;
  try {
    S.me = await api('GET', '/api/me', undefined, { 'X-Voter-Token': S.token });
    return true;
  } catch (e) {
    if (e.status === 401) { forget(); S.joinNote = lostText(); return false; }
    throw e;
  }
}
function forget() { localStorage.removeItem(TOKEN_KEY); S.token = null; S.me = null; }
// the session was ended on the server (votes reset, codes deleted, the card cancelled, too many sessions): say so on
// the join screen. Code mode cannot tell which; joining again says if the card was cancelled.
const lostText = () => (S.pub?.event.accessMode === 'code' ? 'ออกจากระบบแล้ว กดเข้าร่วมอีกครั้งด้วยบัตรของคุณ ถ้าขึ้นว่าบัตรถูกยกเลิก ให้ขอบัตรใบใหม่ที่โต๊ะลงทะเบียน'
  : S.pub?.event.accessMode === 'name' ? 'เซสชันหมดอายุ พิมพ์ชื่อเพื่อเข้าร่วมอีกครั้ง' : '');
// unsent: a vote was being sent when the session turned out to be gone, so it was not saved
function sessionLost(unsent = false) {
  forget(); S.drafts = {}; S.sending = false; S.joinError = '';
  S.joinNote = [lostText(), unsent ? 'โหวตที่เพิ่งกดยังไม่ได้ส่ง เข้าร่วมแล้วเลือกใหม่อีกครั้ง' : ''].filter(Boolean).join(' · ');
  if ($('#cheer').open) $('#cheer').close();
  return ensureSession().catch((e) => renderFatal(e.message));
}

async function join(body) {
  let r;
  // a failed try has its own message; the "signed out" note above the field would only contradict it
  try { r = await api('POST', '/api/join', body); } catch (e) { S.joinNote = ''; throw e; }
  S.token = r.token; localStorage.setItem(TOKEN_KEY, r.token);
  S.joinNote = ''; S.otherCard = null; prefillCode = null;
  await loadMe();
  if (urlCode) history.replaceState(null, '', location.pathname + (urlNext ? '?next=' + urlNext : ''));
  if (urlNext && !S.me?.needsProfile) backToPhotoPage(); // with a name/department still to give, that step comes first
}

// name mode: each attempt carries a solved puzzle (server: anti name-guessing without locking out
// a shared Wi-Fi). Started while the person types, and again from the puzzle in each error reply.
let powJob = null; // { c, bits, x: Promise<string> }
function startPow(ch) { powJob = ch && ch.c ? { c: ch.c, bits: ch.bits, x: solvePow(ch.c, ch.bits) } : null; }
function prefetchPow() { if (!powJob) api('GET', '/api/join/challenge').then(startPow, () => {}); }
async function joinByName(name, onSlow) {
  for (let round = 0; ; round++) {
    if (!powJob) startPow(await api('GET', '/api/join/challenge'));
    const job = powJob; powJob = null;
    const slow = setTimeout(onSlow, 1200);
    let x;
    try { x = await job.x; } finally { clearTimeout(slow); }
    try { return await join({ name, pow: { c: job.c, x } }); } catch (e) {
      startPow(e.data?.pow);
      if (e.status === 403 && e.data?.pow && round < 3) continue; // puzzle expired / got harder: solve the new one
      throw e;
    }
  }
}

// a cancelled card: the server says so (410, scanned or typed), or a signed card link whose code is gone (all codes
// deleted, 404). Say so, and forget it if it is the card the claim page keeps on this phone (cv_card), so that page
// stops showing it as valid.
function cardGone(card, e) {
  if (!(e.status === 410 || (e.status === 404 && card.sig))) return '';
  try {
    const kept = JSON.parse(localStorage.getItem('cv_card') || 'null');
    if (kept && codeKey(kept.code) === codeKey(card.code)) localStorage.removeItem('cv_card');
  } catch { /* storage blocked */ }
  S.joinNote = ''; prefillCode = null;
  return 'บัตรใบนี้ถูกยกเลิกแล้ว ขอบัตรใบใหม่ที่โต๊ะลงทะเบียน';
}
const codeKey = (c) => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
let urlCardUsed = false; // the card link is tried once; after that the guest chooses
async function ensureSession() {
  const mode = S.pub.event.accessMode;
  const card = mode === 'code' && urlCode && !urlCardUsed ? { code: urlCode, sig: urlSig || undefined } : null;
  if (await loadMe()) {
    // joined already, and another card's link was opened: say so, and let the guest choose (see renderList)
    if (card) {
      urlCardUsed = true;
      history.replaceState(history.state, '', location.pathname + (urlNext ? '?next=' + urlNext : ''));
      if (S.me.label && codeKey(card.code) !== codeKey(S.me.label)) S.otherCard = card;
    }
    if (urlNext && !S.me.needsProfile && !S.otherCard) return backToPhotoPage();
    S.view = { name: 'list' }; return render();
  }
  if (mode === 'open' && PREVIEW) {
    // the admin's preview: show the list as a guest sees it, without joining (opening it must not add a voter)
    S.me = { label: null, fixedName: null, picks: {}, entries: [], profile: null, needsProfile: false };
    S.view = { name: 'list' }; return render();
  }
  if (mode === 'open') { await join({}); S.view = { name: 'list' }; return render(); }
  if (card) {
    urlCardUsed = true;
    try { await join(card); S.joinError = ''; S.view = { name: 'list' }; return render(); }
    catch (e) { S.joinError = cardGone(card, e) || e.message; }
  }
  S.view = { name: 'join' }; render();
}

/* ---------- boot + live updates ---------- */

let lastMode = null;
const FRESH_MS = 90000;    // how long a newly opened topic keeps its "เพิ่งเปิด" badge
const fresh = {};          // topicId -> time it opened while this page was open
let openBefore = null;     // ids open in the previous snapshot (null before the first one)
function noteOpened(data) {
  const now = Date.now(); const openNow = new Set(data.topics.filter((t) => t.status === 'open').map((t) => t.id));
  if (openBefore) for (const id of openNow) if (!openBefore.has(id)) {
    fresh[id] = now;
    const t = data.topics.find((x) => x.id === id);
    if (S.view.name !== 'topic' || S.view.id !== id) toast('เปิดโหวตแล้ว: ' + t.title);
    setTimeout(() => { if (S.view.name === 'list') render(); }, FRESH_MS + 100);
  }
  openBefore = openNow;
}
// a closed topic arrives without its deadline: remember the last one, so "time's up" can be told from closed by hand
const lastDeadline = {};
function noteDeadlines(data) { for (const t of data.topics) if (t.status === 'open') lastDeadline[t.id] = t.closesAt || null; }
const isFresh = (t) => t.status === 'open' && fresh[t.id] && Date.now() - fresh[t.id] < FRESH_MS;

// back on the page (phone unlocked, tab switched back): check the sign-in again, so a card cancelled or a session
// ended meanwhile shows now instead of at the next tap. At most every 5 seconds; never while a vote is being sent.
let meCheckedAt = 0;
document.addEventListener('visibilitychange', async () => {
  if (document.hidden || !S.pub || !S.token || S.sending || Date.now() - meCheckedAt < 5000) return;
  meCheckedAt = Date.now();
  try { if (await loadMe()) render(); else if (!S.token) sessionLost(); } catch { /* offline: the next action tells */ }
});

liveStream('/api/stream', async (data) => {
  noteServerTime(data.now); noteTopics(data.topics);
  const first = !S.pub;
  noteOpened(data); noteDeadlines(data);
  S.pub = data;
  document.title = 'โหวต · ' + data.event.name;
  if (first || data.event.accessMode !== lastMode) {
    lastMode = data.event.accessMode;
    try { await ensureSession(); } catch (e) { renderFatal(e.message); }
  } else render();
}, (ok) => { $('#offline').hidden = ok; });

/* ---------- render ---------- */

function topicById(id) { return S.pub.topics.find((t) => t.id === id); }
function savedPicks(t) { return (S.me?.picks[t.id] || []).filter((id) => t.contestants.some((c) => c.id === id)); }
function draftPicks(t) { return (S.drafts[t.id] ?? savedPicks(t)).filter((id) => t.contestants.some((c) => c.id === id)); }
const same = (a, b) => a.length === b.length && a.every((x) => b.includes(x));
const pickedOf = (t, ids) => t.contestants.filter((c) => ids.includes(c.id)); // in ballot order

function render() {
  if (!S.pub) return;
  $('#event-name').textContent = S.pub.event.name;
  const v = S.view;
  $('#back').hidden = v.name !== 'topic';
  $('#event-name').hidden = v.name === 'topic';
  $('#bar').hidden = true;
  $('#app').classList.remove('wide');
  // the join form shows nothing that changes with a live update (only the entry method, which rebuilds it): once it
  // is on the page, leave it alone, so a poll or an intro step never wipes what the guest is typing or closes the
  // phone keyboard. Errors and a new entry method call renderJoin() themselves.
  if (v.name === 'join') { if ($('#join-form')?.dataset.mode !== S.pub.event.accessMode) renderJoin(); }
  // a live update while typing in the name/department form: leave the form alone
  else if ((S.me?.needsProfile || v.name === 'profile') && $('#profile-form')?.contains(document.activeElement)) { /* keep */ }
  // code mode: name + department are asked once, before anything else (the server refuses votes until then)
  else if (S.me?.needsProfile) renderProfileStep();
  else if (v.name === 'list' || v.name === 'profile') renderList();
  else if (v.name === 'topic') {
    const t = topicById(v.id);
    if (!t) { S.view = { name: 'list' }; renderList(); } else renderTopic(t);
  }
  document.body.classList.toggle('has-bar', !$('#bar').hidden);
  renderDock();
}

function renderFatal(msg) {
  $('#app').innerHTML = `<div class="center-state"><div class="banner banner-error">${icon('alert')}<span>${esc(msg)}</span></div>
    <button class="btn btn-primary" id="reload">${icon('refresh')}โหลดหน้าใหม่</button></div>`;
  $('#reload').addEventListener('click', () => location.reload());
}

const errHtml = (id, msg) => (msg ? `<p class="field-error" id="${id}" role="alert">${icon('alert')}<span>${esc(msg)}</span></p>` : '');
const invalid = (id, msg) => (msg ? `aria-invalid="true" aria-describedby="${id}"` : '');
// small otter beside the title (the eyes follow the typing; see buddy.js)
const cardHead = (title, sub) => `<div class="vc-head"><div class="bd-slot" aria-hidden="true"></div><div class="vc-title">${sub || ''}<h2>${title}</h2></div></div>`;
// keep the field in view above the phone keyboard
const keepInView = (el) => el && el.addEventListener('focus', () => { if (coarse()) setTimeout(() => el.scrollIntoView({ block: 'center', behavior: 'smooth' }), 300); });

/* ---------- 1 · join ---------- */

function renderJoin() {
  const mode = S.pub.event.accessMode;
  const e = S.joinError;
  const field = mode === 'code'
    ? `<div class="field"><label for="j-in">รหัส 8 ตัวบนบัตร</label>
        <input id="j-in" class="input code-input" inputmode="text" autocapitalize="characters" autocomplete="off" autocorrect="off" spellcheck="false" maxlength="12" enterkeyhint="go" placeholder="เช่น K7QM2XPA" value="${esc(prefillCode || '')}" ${invalid('join-err', e)}>
        ${errHtml('join-err', e)}</div>`
    : `<div class="field"><label for="j-in">ชื่อ-นามสกุล หรือรหัสพนักงาน</label>
        <input id="j-in" class="input" autocomplete="name" maxlength="80" enterkeyhint="go" ${invalid('join-err', e)}>
        ${errHtml('join-err', e)}
        <p class="hint">พิมพ์ตามรายชื่อของงาน เปลี่ยนเครื่องก็ใช้ชื่อเดิมได้ จะเห็นโหวตเดิมของคุณ</p></div>`;
  $('#app').innerHTML = `
    <form class="card vcard buddy" id="join-form" data-mode="${mode}" novalidate>
      ${cardHead(mode === 'code' ? 'เข้าร่วมงาน' : 'บอกเราว่าคุณคือใคร', '')}
      <p class="hint vc-sub">ใช้ตลอดงาน: เชียร์ขึ้นจอ และโหวต</p>
      ${S.joinNote ? `<div class="banner banner-warning" role="status">${icon('alert')}<span>${esc(S.joinNote)}</span></div>` : ''}
      ${field}
      <button class="btn btn-primary btn-block btn-lg" type="submit" id="j-go">เข้าร่วม</button>
      ${mode === 'name' ? `<div class="pow" id="pow" hidden><div class="pow-bar" aria-hidden="true"><i id="pow-fill"></i></div>
        <p class="hint">ระบบกันคนสุ่มชื่อ ใช้เวลาไม่กี่วินาที อย่าปิดหน้านี้</p></div>` : ''}
      ${mode === 'code' ? `<div class="divider">ไม่อยากพิมพ์?</div>
        <div class="pic-wrap"><label class="btn btn-secondary btn-block pic-btn" for="j-pic">${icon('image')}<span>ใช้รูปบัตรที่บันทึกไว้</span></label>
        <input id="j-pic" type="file" accept="image/*" class="visually-hidden"></div>
        <p class="hint center">รูปบัตร รูปแคปหน้าจอ หรือรูปถ่ายบัตรกระดาษ&nbsp;· อ่าน QR ในเครื่องนี้เท่านั้น ไม่ส่งรูปออกไป</p>` : ''}
    </form>`;
  // the subtitle sits under the title on wide cards, beside the otter
  $('.vc-title').append($('.vc-sub'));
  const input = $('#j-in');
  Buddy.attach($('#join-form'), input);
  keepInView(input);
  if (!prefillCode && !coarse()) input.focus(); // phones: no keyboard popping over the picture button
  const pic = $('#j-pic');
  if (pic) pic.addEventListener('change', () => {
    const f = pic.files[0]; pic.value = '';
    if (!f) return;
    const lbl = $('.pic-btn');
    busy(lbl, async () => {
      const old = lbl.innerHTML; lbl.innerHTML = '<span class="spin" aria-hidden="true"></span>กำลังอ่าน QR…';
      let card = null;
      try {
        card = await readCardPicture(f);
        await join(card);
        await Buddy.cheer($('#join-form'));
        S.joinError = ''; go({ name: 'list' }, false);
      } catch (err2) { const typed = $('#j-in').value; S.joinError = (card && cardGone(card, err2)) || err2.message; renderJoin(); $('#j-in').value = typed; }
      finally { if (lbl.isConnected) lbl.innerHTML = old; }
    });
  });
  if (mode === 'name') prefetchPow();
  $('#join-form').addEventListener('submit', (ev) => {
    ev.preventDefault();
    const btn = $('#j-go');
    const val = input.value;
    if (!val.trim()) { S.joinError = mode === 'code' ? 'กรอกรหัสบนบัตร' : 'กรอกชื่อของคุณ'; renderJoin(); $('#j-in').focus(); return; }
    busy(btn, async () => {
      let stop = () => {};
      try {
        if (mode === 'code') {
          btn.innerHTML = '<span class="spin" aria-hidden="true"></span>กำลังตรวจรหัส…';
          await join({ code: val });
        } else {
          await joinByName(val, () => { stop(); stop = powProgress(btn); });
        }
        stop();
        await Buddy.cheer($('#join-form'));
        S.joinError = ''; go({ name: 'list' }, false);
      } catch (err2) {
        stop();
        const gone = mode === 'code' && cardGone({ code: val }, err2);
        S.joinError = gone || err2.message; renderJoin(); $('#j-in').value = gone ? '' : val; $('#j-in').focus();
      }
    });
  });
}

// name mode: the puzzle gives no progress of its own, so the bar eases towards full while it runs
function powProgress(btn) {
  const box = $('#pow'); const fill = $('#pow-fill');
  if (!box || !fill) return () => {};
  box.hidden = false;
  const t0 = Date.now();
  const tick = () => {
    const s = (Date.now() - t0) / 1000;
    fill.style.width = (8 + 87 * (1 - Math.exp(-s / 4))).toFixed(1) + '%';
    btn.innerHTML = `<span class="spin" aria-hidden="true"></span>กำลังตรวจสอบ… ${Math.floor(s)} วินาที`;
  };
  tick();
  const id = setInterval(tick, 250);
  return () => clearInterval(id);
}

/* ---------- 1b · code mode: "ข้อมูลของคุณ" ----------
 * Name + department, required once before voting (the server refuses votes and cheers until then), and editable
 * later in place from "สวัสดี name · dept ✎". A name the admin gave (email list) is read-only. */
let profileErr = { name: '', dept: '', all: '' };
const noErr = () => ({ name: '', dept: '', all: '' });

function profileFields() {
  const p = S.me.profile || { name: '', dept: '' };
  const deps = S.pub.entries?.departments || [];
  const draft = S.profileDraft || { name: p.name || localStorage.getItem(NICK_KEY) || '', dept: p.dept || '' };
  const nameField = p.fixedName
    ? `<div class="field"><span class="label">ชื่อ</span><p class="pf-fixed">${icon('lock')}<span>${esc(p.name)}</span></p><p class="hint">ผู้จัดตั้งชื่อนี้ไว้ให้แล้ว แก้ไม่ได้</p></div>`
    : `<div class="field"><label for="pf-name">ชื่อ-นามสกุล หรือชื่อเล่น</label>
        <input id="pf-name" class="input" maxlength="40" autocomplete="name" enterkeyhint="next" value="${esc(draft.name)}" placeholder="เช่น มายด์ สมใจ" ${invalid('pf-name-err', profileErr.name)}>
        ${errHtml('pf-name-err', profileErr.name)}</div>`;
  const deptField = deps.length
    ? `<div class="field"><label for="pf-dept">แผนก</label>
        <select id="pf-dept" class="input" ${invalid('pf-dept-err', profileErr.dept)}><option value="">— เลือกแผนก —</option>${deps.map((d) => `<option value="${esc(d)}"${d === draft.dept ? ' selected' : ''}>${esc(d)}</option>`).join('')}</select>
        ${errHtml('pf-dept-err', profileErr.dept)}</div>`
    : `<div class="field"><label for="pf-dept">แผนก</label>
        <input id="pf-dept" class="input" maxlength="24" autocomplete="organization-title" enterkeyhint="done" value="${esc(draft.dept)}" placeholder="เช่น Customer Service" ${invalid('pf-dept-err', profileErr.dept)}>
        ${errHtml('pf-dept-err', profileErr.dept)}</div>`;
  return { p, deps, html: nameField + deptField + errHtml('pf-err', profileErr.all) };
}
const PRIVACY = '<p class="hint fine">ผู้จัดใช้ดูว่าใครมาร่วมงานบ้าง&nbsp;· ไม่ขึ้นจอใหญ่ และไม่มีใครเห็นว่าคุณโหวตใคร</p>';

function renderProfileStep() {
  const { html } = profileFields();
  const nextLabel = urlNext === 'contest' ? 'ถัดไป · กลับไปส่งรูปประกวด' : urlNext === 'booth' ? 'ถัดไป · กลับไปถ่ายรูป' : 'เริ่มโหวต';
  const cheering = S.pub.cheer.open && (S.pub.cheer.emoji || S.pub.cheer.text);
  $('#app').innerHTML = `<div class="stack">
    ${otherCardHtml()}
    ${urlNext ? `<div class="banner banner-info">${icon('image')}<span>มาจากหน้าถ่ายรูป · กรอกเสร็จแล้วพากลับไป${urlNext === 'contest' ? 'ส่งรูปประกวด' : 'ถ่ายรูป'}ต่อ</span></div>` : ''}
    ${cheering ? `<div class="banner banner-warning" role="status">${icon('megaphone')}<span><b>จอใหญ่กำลังแนะนำตัว</b><br>กรอกชื่อและแผนกก่อน แล้วแถบเชียร์จะขึ้นที่ล่างจอทันที</span></div>` : ''}
    <form class="card vcard buddy profile-form" id="profile-form" novalidate>
      <span class="stepchip">${icon('check')}รหัสถูกต้อง · อีกขั้นเดียว</span>
      ${cardHead('ข้อมูลของคุณ', '')}
      ${html}
      <button class="btn btn-primary btn-block btn-lg" type="submit">${nextLabel}</button>
      ${PRIVACY}
    </form></div>`;
  Buddy.attach($('#profile-form'), $('#pf-name') || $('#pf-dept'));
  bindProfile(true); bindOtherCard();
  if (!coarse()) ($('#pf-name') || $('#pf-dept')).focus();
}

// the "สวัสดี …" card opened into a form, in place on the list
function profileEditHtml() {
  const { html } = profileFields();
  const show = localStorage.getItem(SHOWCODE_KEY) === '1';
  const code = S.me.label ? `<div class="pf-code"><span class="small muted">รหัสบัตร</span> <span class="mono">${show ? esc(fmtCode(S.me.label)) : '••••-••••'}</span>
      <button type="button" class="btn btn-ghost icon-btn" id="me-eye" aria-pressed="${show}" aria-label="${show ? 'ซ่อนรหัส' : 'แสดงรหัส'}">${icon(show ? 'eyeOff' : 'eye')}</button>
      <span class="grow"></span><button type="button" class="lnk" id="switch">ไม่ใช่คุณ?</button></div>` : '';
  return `<form class="card vcard profile-form editing" id="profile-form" novalidate>
    <div class="pf-edit-head"><h2>แก้ข้อมูลของคุณ</h2><button type="button" class="btn btn-ghost icon-btn" id="pf-x" aria-label="ยกเลิก ปิดการแก้ไข">${icon('x')}</button></div>
    ${html}
    <div class="two-btn"><button type="button" class="btn" id="pf-cancel">ยกเลิก</button><button class="btn btn-primary" type="submit">บันทึก</button></div>
    ${code}${PRIVACY}</form>`;
}

function bindProfile(required) {
  const p = S.me.profile || {};
  const keep = () => { S.profileDraft = { name: $('#pf-name')?.value ?? (S.profileDraft?.name || ''), dept: $('#pf-dept').value }; };
  $('#pf-name')?.addEventListener('input', keep);
  $('#pf-dept').addEventListener('input', keep);
  $('#pf-dept').addEventListener('change', keep);
  keepInView($('#pf-name')); keepInView($('#pf-dept'));
  const cancel = () => { S.profileDraft = null; profileErr = noErr(); history.back(); };
  $('#pf-cancel')?.addEventListener('click', cancel);
  $('#pf-x')?.addEventListener('click', cancel);
  const again = () => (required ? renderProfileStep() : renderList());
  $('#profile-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const name = ($('#pf-name')?.value ?? '').trim(), dept = $('#pf-dept').value.trim();
    const errs = noErr();
    if (!p.fixedName && !name) errs.name = 'กรอกชื่อหรือชื่อเล่นของคุณ';
    if (!dept) errs.dept = (S.pub.entries?.departments || []).length ? 'เลือกแผนกของคุณ' : 'กรอกแผนกของคุณ';
    if (errs.name || errs.dept) { profileErr = errs; keep(); again(); (errs.name ? $('#pf-name') : $('#pf-dept')).focus(); return; }
    const btn = $('#profile-form button[type="submit"]');
    busy(btn, async () => {
      btn.innerHTML = '<span class="spin" aria-hidden="true"></span>กำลังบันทึก…';
      try {
        const r = await api('PUT', '/api/me/profile', { name, dept }, { 'X-Voter-Token': S.token });
        S.me.profile = r.profile; S.me.needsProfile = r.needsProfile; S.profileDraft = null; profileErr = noErr();
        if (r.profile?.name && !r.profile.fixedName) localStorage.setItem(NICK_KEY, r.profile.name);
        if (urlNext) return backToPhotoPage();
        toast(required ? 'พร้อมโหวตแล้ว' : 'บันทึกข้อมูลแล้ว');
        if (required) go({ name: 'list' }, false); else history.back();
      } catch (err2) {
        if (err2.status === 401) { S.profileDraft = null; profileErr = noErr(); return sessionLost(); }
        profileErr = { ...noErr(), all: err2.message }; keep(); again();
      }
    });
  });
}

/* ---------- another card's link on a phone that has joined already ---------- */
function otherCardHtml() {
  if (!S.otherCard || !S.me) return '';
  const who = S.me.profile?.name || S.me.fixedName;
  return `<section class="card other-card" role="status" aria-labelledby="oc-h">
    <h2 id="oc-h">${icon('alert')}<span>เครื่องนี้เข้าร่วมด้วยบัตร${who ? `ของ <b>${esc(who)}</b> ` : 'อีกใบ'}อยู่แล้ว</span></h2>
    <p class="hint">บัตรที่เพิ่งเปิดยังไม่ได้ใช้ · ถ้าเป็นบัตรของคุณ กดใช้บัตรใบนี้แทน (โหวตเดิมยังอยู่กับบัตรเดิม)</p>
    <div class="two-btn"><button type="button" class="btn" id="oc-keep">ใช้บัตรเดิมต่อ</button>
      <button type="button" class="btn btn-primary" id="oc-use">ใช้บัตรใบนี้แทน</button></div></section>`;
}
function bindOtherCard() {
  $('#oc-keep')?.addEventListener('click', () => { S.otherCard = null; render(); });
  $('#oc-use')?.addEventListener('click', (e) => busy(e.currentTarget, async () => {
    const card = S.otherCard;
    forget(); localStorage.removeItem(NICK_KEY); S.drafts = {}; S.profileDraft = null; S.otherCard = null;
    try { await join(card); S.joinError = ''; go({ name: 'list' }, false); }
    catch (err) { S.joinError = cardGone(card, err) || err.message; go({ name: 'join' }, false); }
  }));
}

/* ---------- 2 · topic list ---------- */

const ruleText = (t) => (t.maxVotes === 1 ? 'เลือก 1 คน' : `เลือกได้ ${t.maxVotes} คน`);
// a topic with guest voting off is a special-points-only round: listed, but never "to vote" (the server refuses votes),
// open or closed. Votes cast before the admin switched guest voting off still count; the guest sees theirs, read-only.
const votable = (t) => t.status === 'open' && t.guestVoting !== false;
const bonusRound = (t) => t.guestVoting === false;
const keptVoteText = (picks) => `คุณโหวตไว้: หมายเลข ${numsText(picks)} · ยังนับอยู่`;
const openTodo = () => S.pub.topics.filter((t) => votable(t) && !savedPicks(t).length);
const topicNo = (t) => `หัวข้อที่ ${S.pub.topics.indexOf(t) + 1} จาก ${S.pub.topics.length}`;
const pill = (t) => (t.status !== 'open' ? `<span class="pill pill-closed">${icon('lock')}ปิดแล้ว</span>`
  : isFresh(t) ? '<span class="pill pill-new">เพิ่งเปิด</span>' : '<span class="pill pill-open">เปิดอยู่</span>');
/* time left before the server closes the topic */
const deadlineHtml = (t) => (t.status === 'open' && t.closesAt
  ? `<span class="dl">ปิดใน <b data-deadline="${t.closesAt}" data-done="กำลังปิด…">${fmtLeft(t.closesAt - serverNow())}</b></span>` : '');
const numsText = (picks) => picks.map((c) => esc(c.number)).join(', ');
const chipsHtml = (picks) => `<span class="pickchips">${picks.map((c) => `<span class="pc">${avatar(c, 28)}<b>${esc(c.number)}</b><span>${esc(c.name)}</span></span>`).join('')}</span>`;
// a contestant's photo, or the first letter of the name when there is none (the number is shown beside it already,
// as on the big screen). Images are lazy and sized up front so rows do not jump.
const initialOf = (name) => ((String(name).match(/[ก-ฮA-Za-z0-9]/) || [String(name).trim().charAt(0) || '?'])[0]).toUpperCase();
const avatar = (c, size, cls = '') => (c.photo
  ? `<img class="av ${cls}" src="${esc(c.photo)}" alt="" width="${size}" height="${size}" loading="lazy" decoding="async">`
  : `<span class="av av-ph ${cls}" aria-hidden="true">${esc(initialOf(c.name))}</span>`);
const nextCard = (t, small) => `<button class="nextcard" data-go="${t.id}"><span><small>${small}</small><b>${esc(t.title)}</b></span>${icon('chevronRight')}</button>`;

// while the big screen introduces contestants, point at the cheer bar instead of "just wait"
const waitText = (rest) => (S.pub.cheer.open && (S.pub.cheer.emoji || S.pub.cheer.text)
  ? 'ส่ง emoji หรือข้อความให้กำลังใจขึ้นจอใหญ่ได้จากแถบเชียร์ด้านล่าง · ' + rest
  : 'ช่วงแนะนำผู้เข้าประกวดจะมีแถบเชียร์ขึ้นมาให้กด · ' + rest);
const waitingHtml = (title, text) => `<section class="card waiting" role="status"><span class="pill pill-open">หน้านี้อัปเดตเอง</span>
  <h2>${title}</h2><p>${text}</p></section>`;

function progressHtml() {
  const open = S.pub.topics.filter(votable);
  if (!open.length) return '';
  const done = open.filter((t) => savedPicks(t).length).length;
  const todo = openTodo();
  const segs = open.map((t) => `<i class="${savedPicks(t).length ? 'on' : ''}"></i>`).join('');
  return `<section class="card prog" aria-label="ความคืบหน้า">
    <div class="prog-top"><h2>โหวตแล้ว ${done} จาก ${open.length} หัวข้อ</h2><span class="small muted">${todo.length ? `เหลืออีก ${todo.length}` : 'ครบแล้ว'}</span></div>
    <div class="segs" aria-hidden="true">${segs}</div>
    ${todo.length ? nextCard(todo[0], done ? 'ถัดไป' : 'เริ่มที่')
      : '<p class="small muted">เปลี่ยนใจได้จนกว่าหัวข้อจะปิด · รอลุ้นประกาศผลบนจอใหญ่</p>'}</section>`;
}

function rowHtml(t) {
  if (bonusRound(t)) {
    const kept = pickedOf(t, savedPicks(t));
    const closed = t.status !== 'open';
    const sub = kept.length ? keptVoteText(kept) : closed ? 'ปิดแล้ว · ไม่มีการโหวต' : `ไม่ต้องโหวต · ${t.contestants.length} คน`;
    return `<li><button class="trow bonus${closed ? ' closed' : ''}" data-id="${t.id}"><span class="tt">${esc(t.title)}</span>
      <span class="ts"><span class="pill pill-bonus">คะแนนพิเศษ</span><span>${sub}</span></span><span class="go">ดู${icon('chevronRight')}</span></button></li>`;
  }
  const picks = pickedOf(t, savedPicks(t));
  const kind = t.status !== 'open' ? 'closed' : picks.length ? 'done' : 'todo';
  const mine = picks.length === 1 ? `คุณเลือก <b>${esc(picks[0].number)}</b> · ${esc(picks[0].name)}` : `คุณเลือก <b>${numsText(picks)}</b>`;
  const sub = kind === 'todo' ? `${pill(t)}<span>${ruleText(t)} · ${t.contestants.length} คน</span>${deadlineHtml(t)}`
    : kind === 'done' ? `<span class="mine">${icon('check')}<span>${mine}</span></span>${deadlineHtml(t)}`
    : picks.length ? `<span>${mine}</span>` : '<span>คุณไม่ได้โหวตหัวข้อนี้</span>';
  const goTxt = kind === 'todo' ? `โหวต${icon('chevronRight')}` : kind === 'done' ? `เปลี่ยนใจ${icon('chevronRight')}` : icon('lock');
  return `<li><button class="trow ${kind}" data-id="${t.id}"${kind === 'done' ? ' data-change="1"' : ''}>
    <span class="tt">${esc(t.title)}</span><span class="ts">${sub}</span><span class="go">${goTxt}</span></button></li>`;
}

function renderList() {
  const topics = S.pub.topics;
  const editing = S.view.name === 'profile' && S.pub.event.accessMode === 'code' && !!S.me?.profile;
  const head = editing ? profileEditHtml() : whoHtml();
  let body;
  if (!topics.length) {
    body = waitingHtml(S.pub.cheer.open ? 'กำลังแนะนำผู้เข้าประกวด' : 'รอเริ่มกิจกรรม', waitText('เมื่อผู้จัดเปิดโหวต รายชื่อและรูปผู้เข้าประกวดจะขึ้นตรงนี้ทันที'));
  } else {
    const todo = openTodo();
    const voted = topics.filter((t) => votable(t) && savedPicks(t).length);
    const bonus = topics.filter((t) => bonusRound(t) && t.status === 'open');
    const closed = topics.filter((t) => t.status === 'closed');
    const section = (title, list) => (list.length ? `<h2 class="section-title">${title} (${list.length})</h2><ul class="t-rows">${list.map(rowHtml).join('')}</ul>` : '');
    body = progressHtml()
      + (todo.length || voted.length || bonus.length ? '' : waitingHtml(S.pub.cheer.open ? 'กำลังแนะนำผู้เข้าประกวด' : 'รอหัวข้อถัดไป', waitText('ผู้จัดเปิดหัวข้อใหม่เมื่อไร จะขึ้นตรงนี้ทันที')))
      + section('รอคุณโหวต', todo) + section('โหวตแล้ว', voted) + section('แข่งด้วยคะแนนพิเศษ', bonus) + section('ปิดรับโหวตแล้ว', closed);
  }
  // open mode, nickname form open: update only the list under it, so typing (caret, keyboard) is never touched
  const keepHead = !!(editingNick && $('#nick-form') && $('#app .list-body'));
  if (keepHead) $('#app .list-body').innerHTML = body;
  else $('#app').innerHTML = `<div class="stack">${otherCardHtml()}${head}<div class="stack list-body"${editing ? ' inert aria-hidden="true"' : ''}>${body}</div></div>`;
  $('#app .list-body').querySelectorAll('.trow[data-id]').forEach((b) => b.addEventListener('click', () => go({ name: 'topic', id: b.dataset.id, change: !!b.dataset.change })));
  $('#app .list-body').querySelectorAll('[data-go]').forEach((b) => b.addEventListener('click', () => go({ name: 'topic', id: b.dataset.go })));
  if (keepHead) return;
  $('#switch')?.addEventListener('click', () => {
    forget(); localStorage.removeItem(NICK_KEY); S.drafts = {}; S.joinError = ''; S.joinNote = ''; S.otherCard = null; S.profileDraft = null; go({ name: 'join' }, false);
  });
  if (editing) bindProfile(false);
  bindOtherCard(); bindMe();
}

/* ---------- 3 · pick, 4 · saved / change of mind ---------- */

// Full-size photo: the row shows a small square crop, but a costume is judged as a whole.
// Esc and the phone's back button close it; focus goes back to the photo that opened it.
function showPhoto(c, from) {
  const dlg = document.createElement('dialog');
  dlg.className = 'viewer';
  dlg.setAttribute('aria-label', `รูปหมายเลข ${c.number} ${c.name}`);
  dlg.innerHTML = `<div class="viewer-in"><img src="${esc(c.photo)}" alt="หมายเลข ${esc(c.number)} ${esc(c.name)}" decoding="async">
    <p><b>หมายเลข ${esc(c.number)}</b> ${esc(c.name)}</p><button class="btn btn-lg" data-close>${icon('x')}ปิดรูป</button></div>`;
  document.body.append(dlg);
  history.pushState({ view: S.view, photo: true }, '');
  dlg.addEventListener('close', () => {
    if (!dlg.dataset.popped && history.state?.photo) { photoBack = true; history.back(); }
    dlg.remove();
    // back to the photo that opened it (found again if a live update redrew the list meanwhile)
    const back = from?.isConnected ? from : $(`[data-zoom="${c.id}"]`);
    back?.focus({ preventScroll: true });
  });
  dlg.addEventListener('click', (e) => { if (e.target === dlg || e.target.closest('[data-close]')) dlg.close(); });
  dlg.showModal();
  dlg.querySelector('[data-close]').focus();
}

function renderTopic(t) {
  if (bonusRound(t)) return renderBonusRound(t);
  const open = t.status === 'open';
  const saved = savedPicks(t);
  if (open && saved.length && !S.view.change) return renderDone(t, saved);
  const changing = open && saved.length > 0;
  const draft = open ? draftPicks(t) : saved;
  const single = t.maxVotes === 1;
  const full = !single && draft.length >= t.maxVotes;
  const rule = single ? 'เลือก 1 คน' : `เลือกได้สูงสุด ${t.maxVotes} คน`;
  let msg = S.topicMsg;
  if (!open) {
    // closed while a selection was still on this phone: say it was not sent, not "you did not vote"
    const left = S.drafts[t.id] ? draftPicks(t) : saved;
    const unsent = !same(left, saved) && (left.length > 0 || saved.length > 0);
    const at = lastDeadline[t.id];
    const end = at && serverNow() >= at - 2000 ? 'หมดเวลา' : 'หัวข้อนี้ปิดโหวตแล้ว';
    msg = unsent && !saved.length ? { kind: 'warning', text: `${end} · ที่เลือกไว้ยังไม่ได้ส่ง จึงไม่ได้โหวตหัวข้อนี้` }
      : unsent ? { kind: 'warning', text: `${end} · ที่เปลี่ยนไว้ยังไม่ได้บันทึก ด้านล่างคือที่โหวตไว้` }
      : { kind: 'info', text: saved.length ? 'หัวข้อนี้ปิดโหวตแล้ว ด้านล่างคือที่คุณเลือกไว้' : 'หัวข้อนี้ปิดโหวตแล้ว คุณไม่ได้โหวตหัวข้อนี้' };
  }
  const msgHtml = msg ? `<div class="banner banner-${msg.kind}" role="status">${icon(msg.kind === 'success' ? 'check' : msg.kind === 'info' ? 'lock' : 'alert')}<span>${esc(msg.text)}</span></div>` : '';
  const zoomNote = t.contestants.some((c) => c.photo) ? 'แตะรูปเพื่อดูรูปใหญ่' : '';
  // the organisers' own line (topic.voteNote, sent only while the topic is open) replaces the automatic one;
  // the bar at the bottom still says how many may be picked
  const headNote = !open ? zoomNote : t.voteNote ? esc(t.voteNote)
    : changing ? 'กำลังเปลี่ยนใจ · ที่โหวตไว้มีป้าย “ที่โหวตไว้”' : `${rule} · แตะแถวเพื่อเลือก${zoomNote ? ' · ' + zoomNote : ''}`;
  const was = (c) => (changing && saved.includes(c.id) ? ' <span class="was-t">ที่โหวตไว้</span>' : '');
  const cls = (c) => `choice${changing && saved.includes(c.id) ? ' was' : ''}${full && !draft.includes(c.id) ? ' dim' : ''}`;
  $('#app').innerHTML = `<div class="stack">
    <div class="topic-head"><p class="kicker"><span class="tno">${topicNo(t)}</span>${pill(t)}${deadlineHtml(t)}</p><h2>${esc(t.title)}</h2>
      ${headNote ? `<p class="muted small${open && t.voteNote ? ' v-note' : ''}">${headNote}</p>` : ''}</div>
    ${msgHtml}
    <ul class="choices${open ? '' : ' closed'}" role="group" aria-label="${esc(t.title)}">
      ${t.contestants.map((c) => `<li><button class="${cls(c)}" data-id="${c.id}" aria-pressed="${draft.includes(c.id)}" ${open ? '' : 'disabled'}>
        <span class="bno"><span class="sr">หมายเลข </span>${esc(c.number)}</span>
        <span class="thumb">${c.photo ? '' : avatar(c, 64)}</span>
        <span class="grow"><span class="name">${esc(c.name)}${was(c)}</span></span>
        <span class="mark${single ? '' : ' sq'}">${icon('check')}</span></button>
        ${c.photo ? `<button class="zoom" data-zoom="${c.id}" aria-label="ดูรูปใหญ่ หมายเลข ${esc(c.number)} ${esc(c.name)}">${avatar(c, 80)}<span class="zi">${icon('expand')}</span></button>` : ''}</li>`).join('')}
    </ul></div>`;

  $('#app').querySelectorAll('[data-zoom]').forEach((b) => b.addEventListener('click', () => {
    const c = t.contestants.find((x) => x.id === b.dataset.zoom);
    if (c) showPhoto(c, b);
  }));
  $('#app').querySelectorAll('.choice').forEach((b) => b.addEventListener('click', () => {
    if (S.sending) return;
    const id = b.dataset.id;
    let next = draftPicks(t);
    if (next.includes(id)) next = next.filter((x) => x !== id);
    else if (single) next = [id];
    else if (next.length >= t.maxVotes) {
      S.topicWarn = `ครบ ${t.maxVotes} คนแล้ว แตะคนที่เลือกไว้เพื่อเอาออกก่อน`;
      return renderTopic(t), refocus(id);
    } else next = [...next, id];
    S.drafts[t.id] = next; S.topicWarn = ''; S.sendErr = ''; S.topicMsg = null;
    renderTopic(t); refocus(id);
  }));

  if (open) renderBar(t, { saved, draft, single, changing, rule });
}
// special-points-only round: the contestants without pick buttons, and the organisers' note (where to buy and so on)
// (closed: a "closed" line instead of "no voting needed"); a vote cast before guest voting was switched off is shown, read-only
function renderBonusRound(t) {
  const closed = t.status !== 'open';
  const kept = pickedOf(t, savedPicks(t));
  const lead = closed ? '<b>รอบนี้แข่งด้วยคะแนนพิเศษ</b> ปิดแล้ว · รอประกาศผลบนจอใหญ่' : '<b>รอบนี้แข่งด้วยคะแนนพิเศษ</b> ไม่ต้องโหวต';
  $('#app').innerHTML = `<div class="stack">
    <div class="topic-head"><p class="kicker"><span class="tno">${topicNo(t)}</span><span class="pill pill-bonus">คะแนนพิเศษ</span>${closed ? `<span class="pill pill-closed">${icon('lock')}ปิดแล้ว</span>` : ''}</p><h2>${esc(t.title)}</h2></div>
    <div class="banner banner-info bonus-round" role="status">${icon('gift')}<span>${lead}${kept.length ? `<span class="kept-vote">${keptVoteText(kept)}</span>` : ''}${t.guestNote ? `<span class="g-note">${esc(t.guestNote)}</span>` : ''}</span></div>
    <ul class="choices closed" aria-label="${esc(t.title)}">
      ${t.contestants.map((c) => `<li><div class="choice" aria-disabled="true">
        <span class="bno"><span class="sr">หมายเลข </span>${esc(c.number)}</span>
        <span class="thumb">${c.photo ? '' : avatar(c, 64)}</span>
        <span class="grow"><span class="name">${esc(c.name)}${kept.some((k) => k.id === c.id) ? ' <span class="was-t">ที่โหวตไว้</span>' : ''}</span></span></div>
        ${c.photo ? `<button class="zoom" data-zoom="${c.id}" aria-label="ดูรูปใหญ่ หมายเลข ${esc(c.number)} ${esc(c.name)}">${avatar(c, 80)}<span class="zi">${icon('expand')}</span></button>` : ''}</li>`).join('')}
    </ul></div>`;
  $('#app').querySelectorAll('[data-zoom]').forEach((b) => b.addEventListener('click', () => {
    const c = t.contestants.find((x) => x.id === b.dataset.zoom);
    if (c) showPhoto(c, b);
  }));
}
// re-rendering replaces the buttons: keep keyboard focus on the one just pressed
const refocus = (id) => { const b = $(`.choice[data-id="${id}"]`); if (b && document.activeElement === document.body) b.focus({ preventScroll: true }); };

function renderBar(t, { saved, draft, single, changing, rule }) {
  const bar = $('#bar');
  bar.hidden = false;
  const changed = !same(draft, saved);
  const picks = pickedOf(t, draft);
  const warn = S.topicWarn ? `<p class="bar-warn" role="status">${icon('alert')}<span>${esc(S.topicWarn)}</span></p>` : '';
  const err = S.sendErr ? `<div class="banner banner-error" role="alert">${icon('alert')}<span>ส่งไม่สำเร็จ · ${esc(S.sendErr)}<span class="err-more"> · ที่เลือกไว้ยังอยู่ กดส่งอีกครั้งได้</span></span></div>` : '';
  const sendBtn = (label, extra = '') => `<button class="btn btn-vote btn-block btn-lg${extra}" id="save" ${S.sending ? 'disabled aria-busy="true"' : ''}>${S.sending ? '<span class="spin" aria-hidden="true"></span>กำลังส่ง…' : label}</button>`;
  const undo = '<button class="btn btn-ghost btn-block" id="undo">ยกเลิก ใช้ของเดิม</button>';
  // last minute with something not sent yet: the time left sits by the button (the countdown at the top has
  // scrolled away). Always in the markup when there is a deadline; shown from one minute before (tickBarDeadline).
  const dl = t.closesAt ? `<p class="bar-dl" data-at="${t.closesAt}"${t.closesAt - serverNow() > 60000 ? ' hidden' : ''}>${icon('alert')}<span>${changing ? 'บันทึก' : 'ส่ง'}ก่อนหมดเวลา <b data-deadline="${t.closesAt}" data-done="หมดเวลา">${fmtLeft(t.closesAt - serverNow())}</b></span></p>` : '';
  let html;
  if (!changing && !draft.length) {
    html = `<p class="bar-hint">${icon('chevronUp')}<span>ยังไม่ได้เลือก · ${rule}</span></p>`;
  } else if (!changing) {
    html = `<div class="bar-picks"><span class="small muted">คุณเลือก</span>${chipsHtml(picks)}<span class="small muted bar-note">ยังไม่ได้ส่ง</span></div>
      ${warn}${err}${dl}${sendBtn((S.sendErr ? 'ส่งโหวตอีกครั้ง' : 'ส่งโหวต') + (single ? '' : ` (${draft.length}/${t.maxVotes})`))}`;
  } else if (!changed) {
    html = `<div class="bar-picks"><span class="small muted">โหวตไว้</span>${chipsHtml(picks)}<span class="small muted bar-note">แตะคนอื่นเพื่อเปลี่ยน</span></div>${warn}${undo}`;
  } else {
    const from = numsText(pickedOf(t, saved)), to = draft.length ? numsText(picks) : 'ไม่เลือกใคร';
    html = `<p class="bar-change">เปลี่ยนจาก <b>${from}</b> เป็น <b>${to}</b> · ยังไม่ได้บันทึก</p>
      ${warn}${err}${dl}${draft.length ? sendBtn(S.sendErr ? 'บันทึกอีกครั้ง' : 'บันทึกการเปลี่ยนใจ') : sendBtn('ถอนโหวตหัวข้อนี้', ' btn-danger-solid')}${undo}`;
  }
  bar.innerHTML = `<div class="wrap bar-in">${html}</div>`;
  const chips = bar.querySelector('.pickchips');
  if (chips) {
    const more = () => {
      const over = chips.scrollWidth - chips.clientWidth > 2;
      const edge = chips.getBoundingClientRect().right;
      const hidden = over ? [...chips.children].filter((c) => c.getBoundingClientRect().right > edge + 2).length : 0;
      chips.parentElement.classList.toggle('more', hidden > 0);
      chips.parentElement.dataset.more = hidden ? '+' + hidden : '';
    };
    chips.addEventListener('scroll', more, { passive: true }); more();
    if ('ResizeObserver' in window) new ResizeObserver(more).observe(chips);
  }
  $('#undo')?.addEventListener('click', () => { delete S.drafts[t.id]; go({ name: 'topic', id: t.id }, false); });
  $('#save')?.addEventListener('click', () => sendVote(t, draft));
}

function tickBarDeadline() {
  const el = $('#bar .bar-dl');
  if (el) { const hide = Number(el.dataset.at) - serverNow() > 60000; if (el.hidden !== hide) el.hidden = hide; }
}
setInterval(tickBarDeadline, 1000);

async function sendVote(t, picks) {
  if (S.sending) return;
  if (PREVIEW && !S.token) { toast('หน้าตัวอย่างโหวตจริงไม่ได้ เปิดหน้าโหวตในแท็บใหม่ถ้าต้องการลอง'); return; }
  S.sending = true; S.sendErr = ''; S.topicWarn = '';
  render();
  try {
    const r = await api('POST', '/api/vote', { topicId: t.id, picks }, { 'X-Voter-Token': S.token });
    S.me.picks[t.id] = r.picks; delete S.drafts[t.id];
    S.sending = false;
    if (S.view.name !== 'topic' || S.view.id !== t.id) return render();
    if (r.picks.length) { S.justSaved = t.id; go({ name: 'topic', id: t.id }, false); return; }
    go({ name: 'topic', id: t.id }, false);
    S.topicMsg = { kind: 'success', text: 'ถอนโหวตหัวข้อนี้แล้ว' }; render();
  } catch (err) {
    S.sending = false;
    if (err.status === 401) return sessionLost(true);
    S.sendErr = err.status === 0 ? 'เน็ตหลุด' : err.message;
    render();
  }
}

function renderDone(t, saved) {
  const picks = pickedOf(t, saved);
  const next = openTodo().find((x) => x.id !== t.id);
  const one = picks[0];
  const big = picks.length === 1
    ? `${one.photo ? `<button class="ok-photo" data-zoom="${one.id}" aria-label="ดูรูปใหญ่ หมายเลข ${esc(one.number)} ${esc(one.name)}">${avatar(one, 160)}</button>` : avatar(one, 96, 'ok-ph')}
       <span class="ok-num">${esc(one.number)}</span><span class="ok-name">${esc(one.name)}</span>`
    : chipsHtml(picks);
  $('#app').innerHTML = `<div class="stack">
    <section class="card done-card" role="status">
      <span class="ok-cir">${icon('check')}</span>
      <h2>${S.justSaved === t.id ? 'บันทึกโหวตแล้ว' : 'คุณโหวตหัวข้อนี้แล้ว'}</h2>
      <p class="small muted">${esc(t.title)} · คุณเลือก</p>
      ${big}${deadlineHtml(t) ? `<p class="small muted">${deadlineHtml(t)}</p>` : ''}
    </section>
    ${next ? nextCard(next, `หัวข้อถัดไป (${S.pub.topics.indexOf(next) + 1} จาก ${S.pub.topics.length})`)
      : `<div class="banner banner-success">${icon('check')}<span>ครบทุกหัวข้อที่เปิดแล้ว · รอลุ้นประกาศผลบนจอใหญ่</span></div>
         <button class="btn btn-secondary btn-block btn-lg" data-go="">${icon('chevronLeft')}<span>กลับไปหน้ารวม</span></button>`}
    <button class="btn btn-ghost btn-block" id="change">${icon('pencil')}<span>เปลี่ยนใจ (ได้จนกว่าหัวข้อจะปิด)</span></button></div>`;
  $('#app').querySelectorAll('[data-go]').forEach((b) => b.addEventListener('click', () => go(b.dataset.go ? { name: 'topic', id: b.dataset.go } : { name: 'list' })));
  $('#change').addEventListener('click', () => { S.justSaved = null; go({ name: 'topic', id: t.id, change: true }); });
  $('#app').querySelectorAll('[data-zoom]').forEach((b) => b.addEventListener('click', () => showPhoto(t.contestants.find((x) => x.id === b.dataset.zoom), b)));
}

/* ---------- 5 · cheers: a bar docked at the bottom for the whole intro ----------
 * Emoji and short text that float over the big screen (never stored). The server checks everything
 * (intro only, joined guest with a complete profile, fixed emoji set, blocked words, rate limits). */

const cheerOn = () => S.pub && S.token && S.me && S.view.name !== 'join' && S.view.name !== 'profile' && !S.me.needsProfile
  && S.pub.cheer.open && (S.pub.cheer.emoji || S.pub.cheer.text);
const dock = $('#dock');
const cool = { emoji: 0, text: 0 }; // time each kind can be sent again (after a "too fast" reply)
let coolTimer = null;
let dockMsgT = null;

function renderDock() {
  // the picking bar owns the bottom of the screen while choosing; the cheer bar comes back on the other views
  const on = !!cheerOn() && $('#bar').hidden;
  dock.hidden = !on;
  document.body.classList.toggle('has-dock', on);
  if (!on) { if ($('#cheer').open) $('#cheer').close(); return; }
  if (!dock.dataset.built) buildDock();
  const c = S.pub.cheer;
  $('#dk-emo').hidden = !c.emoji; $('#dk-emo-off').hidden = !!c.emoji;
  $('#dk-text').hidden = !c.text;
  // who is on stage now (the server sends only the contestant the big screen is showing)
  const who = c.now ? `เชียร์ หมายเลข ${c.now.number} · ${c.now.name}` : 'เชียร์ขึ้นจอใหญ่';
  if ($('#dk-who').textContent !== who) $('#dk-who').textContent = who;
  if ($('#cheer').open && !c.text) $('#cheer').close();
}

function buildDock() {
  dock.dataset.built = '1';
  dock.innerHTML = `<div class="wrap dock-in">
    <p class="dock-hd">${icon('megaphone')}<span id="dk-who" class="dk-who"></span><span class="muted dk-anon">ไม่แสดงชื่อคุณ</span></p>
    <div class="dock-emo" id="dk-emo">${S.pub.cheer.set.map((e) => `<button type="button" class="dk-e" data-e="${esc(e)}" aria-label="ส่ง ${esc(e)} ขึ้นจอ">${esc(e)}</button>`).join('')}</div>
    <p class="small muted" id="dk-emo-off" hidden>แอดมินปิดการส่ง emoji อยู่</p>
    <p class="dock-st" id="dk-st" role="status" aria-live="polite"></p>
    <button type="button" class="btn btn-secondary btn-block btn-sm" id="dk-text" aria-haspopup="dialog">${icon('pencil')}พิมพ์ข้อความขึ้นจอ</button></div>`;
  dock.querySelectorAll('.dk-e').forEach((b) => b.addEventListener('click', () => sendEmoji(b)));
  $('#dk-text').addEventListener('click', openCheerText);
  // the page keeps room for the bar so the last row is never hidden under it
  if ('ResizeObserver' in window) new ResizeObserver(() => document.body.style.setProperty('--dock-h', dock.offsetHeight + 'px')).observe(dock);
}

function dockStatus(text, kind = 'ok', ms = 2500) {
  const st = $('#dk-st'); if (!st) return;
  st.className = 'dock-st ' + kind; st.innerHTML = text ? `${icon(kind === 'ok' ? 'check' : 'alert')}<span>${esc(text)}</span>` : '';
  clearTimeout(dockMsgT); if (text && ms) dockMsgT = setTimeout(() => { st.innerHTML = ''; }, ms);
}
// "ส่งถี่ไป รอ 3 วินาที" → 3
const waitSecs = (e) => { const m = /(\d+)\s*วินาที/.exec(e.message || ''); return m ? Number(m[1]) : /นาที/.test(e.message || '') ? 60 : 3; };
function startCool(kind, sec) {
  cool[kind] = Date.now() + sec * 1000;
  clearInterval(coolTimer);
  const tick = () => {
    const now = Date.now();
    const e = Math.ceil((cool.emoji - now) / 1000), t = Math.ceil((cool.text - now) / 1000);
    dock.querySelectorAll('.dk-e').forEach((b) => {
      b.classList.toggle('cool', e > 0); b.disabled = e > 0;
      if (e > 0) b.dataset.c = e; else delete b.dataset.c;
    });
    if (e > 0) dockStatus(`ส่งถี่ไป · ส่งได้อีกใน ${e} วิ`, 'wait', 0);
    else if ($('#dk-st')?.classList.contains('wait')) dockStatus('');
    const sb = $('#cs-send');
    if (sb) { sb.disabled = t > 0; sb.innerHTML = t > 0 ? `รอ ${t} วิ` : `${icon('send')}ส่ง`; }
    if (e <= 0 && t <= 0) clearInterval(coolTimer);
  };
  tick(); coolTimer = setInterval(tick, 250);
}

async function postCheer(body) {
  try { await api('POST', '/api/cheer', body, { 'X-Voter-Token': S.token }); return null; }
  catch (e) {
    if (e.status === 401) { sessionLost(); return ''; }
    return e;
  }
}
async function sendEmoji(b) {
  if (Date.now() < cool.emoji) return;
  // a little burst on the phone right away, so tapping feels alive even before the screen shows it
  const p = document.createElement('span');
  p.className = 'cs-pop'; p.textContent = b.dataset.e;
  p.addEventListener('animationend', () => p.remove());
  b.append(p);
  const err = await postCheer({ emoji: b.dataset.e });
  if (err === null) {
    b.classList.add('sent'); clearTimeout(b._sent); b._sent = setTimeout(() => b.classList.remove('sent'), 1500);
    dockStatus(`${b.dataset.e} ขึ้นจอแล้ว`);
  } else if (err) {
    if (err.status === 429) startCool('emoji', waitSecs(err)); else dockStatus(err.message, 'err', 4000);
  }
}

const QUICK = ['สู้ ๆ นะ!', 'ปังมาก', 'ชอบชุดนี้'];
function openCheerText() {
  const dlg = $('#cheer');
  dlg.innerHTML = `<form class="cs-in" id="cs-form" novalidate>
    <div class="cs-head"><h2 id="cheer-h">ข้อความขึ้นจอ</h2>
      <button type="button" class="btn btn-ghost icon-btn" id="cs-close" aria-label="ปิด">${icon('x')}</button></div>
    <div class="quick">${QUICK.map((q) => `<button type="button" class="qk">${esc(q)}</button>`).join('')}</div>
    <div class="field"><label for="cs-input" class="visually-hidden">ข้อความขึ้นจอ</label>
      <input id="cs-input" class="input" maxlength="60" autocomplete="off" enterkeyhint="send" placeholder="เช่น สู้ ๆ เบอร์ 3">
      <p class="field-error" id="cs-err" role="alert" hidden></p></div>
    <div class="cs-foot"><span class="hint"><span id="cs-count">0</span>/60 · ไม่แสดงชื่อ แอดมินลบได้</span>
      <button class="btn btn-primary" id="cs-send">${icon('send')}ส่ง</button></div>
  </form>`;
  const inp = $('#cs-input');
  const count = () => { $('#cs-count').textContent = [...inp.value].length; };
  $('#cs-close').addEventListener('click', () => dlg.close());
  dlg.onclick = (e) => { if (e.target === dlg) dlg.close(); };
  dlg.querySelectorAll('.qk').forEach((b) => b.addEventListener('click', () => { inp.value = b.textContent; count(); textError(''); inp.focus(); }));
  inp.addEventListener('input', () => { count(); textError(''); });
  $('#cs-form').addEventListener('submit', (e) => { e.preventDefault(); sendText(); });
  dlg.showModal();
  if (Date.now() < cool.text) startCool('text', Math.ceil((cool.text - Date.now()) / 1000));
  if (!coarse()) inp.focus();
}
function textError(msg) {
  const box = $('#cs-err'), inp = $('#cs-input');
  if (!box) return;
  box.hidden = !msg; box.innerHTML = msg ? `${icon('alert')}<span>${esc(msg)}</span>` : '';
  if (msg) { inp.setAttribute('aria-invalid', 'true'); inp.setAttribute('aria-describedby', 'cs-err'); }
  else { inp.removeAttribute('aria-invalid'); inp.removeAttribute('aria-describedby'); }
}
async function sendText() {
  const inp = $('#cs-input');
  const v = inp.value.trim();
  if (!v) { textError('พิมพ์ข้อความก่อน'); inp.focus(); return; }
  if (Date.now() < cool.text) return;
  await busy($('#cs-send'), async () => {
    const err = await postCheer({ text: v });
    if (err === null) { $('#cheer').close(); dockStatus('ข้อความขึ้นจอแล้ว'); return; }
    if (!err) return;
    if (err.status === 429) { textError(err.message); startCool('text', waitSecs(err)); } else textError(err.message);
    inp.focus();
  });
}

/* ---------- who am I (top of the list) ----------
 * Code mode: "สวัสดี name · dept ✎" opens the profile form in place (with the hidden card code and "ไม่ใช่คุณ?").
 * Open mode: anyone can set a name for themselves; it stays on this phone only (never sent, never on the big screen). */
const NICK_KEY = 'cv_nick';
const SHOWCODE_KEY = 'cv_showcode';
const fmtCode = (c) => (/^[A-Z0-9]{8}$/.test(c) ? c.slice(0, 4) + '-' + c.slice(4) : c);
let editingNick = false; // while true, live updates leave the nickname form in place (renderList)

function whoHtml() {
  if (!S.me) return '';
  const mode = S.pub.event.accessMode;
  if (mode === 'name') {
    return `<div class="who"><span class="t">โหวตในชื่อ <b>${esc(S.me.label)}</b></span><button class="lnk" id="switch">ไม่ใช่คุณ?</button></div>`;
  }
  if (mode === 'code') {
    const pf = S.me.profile;
    if (pf) {
      return `<button class="hello" id="pf-edit" aria-label="แก้ชื่อและแผนก: ${esc(pf.name)}${pf.dept ? ' · ' + esc(pf.dept) : ''}">
        <span class="t"><span class="nm">สวัสดี <b>${esc(pf.name)}</b></span>${pf.dept ? `<span class="dp">${esc(pf.dept)}</span>` : ''}</span><span class="ed">${icon('pencil')}แก้</span></button>`;
    }
    return `<div class="who"><span class="t">${S.me.fixedName ? `สวัสดี <b>${esc(S.me.fixedName)}</b>` : 'เข้าร่วมด้วยบัตรแล้ว'}</span><button class="lnk" id="switch">ไม่ใช่คุณ?</button></div>`;
  }
  // open mode: no identity to switch away from (a new one would just be another vote)
  const nick = localStorage.getItem(NICK_KEY) || '';
  const who = editingNick
    ? `<form class="me-edit" id="nick-form"><label class="visually-hidden" for="nick">ชื่อของคุณ</label>
        <input id="nick" class="input" maxlength="40" value="${esc(nick)}" placeholder="ชื่อที่อยากให้เรียก" autocomplete="nickname" enterkeyhint="done">
        <button class="btn btn-primary btn-sm">บันทึก</button></form>`
    : `<div class="who"><span class="t">คุณ: <b>${nick ? esc(nick) : 'ไม่ระบุชื่อ'}</b></span><button class="lnk" id="nick-edit">${nick ? 'แก้ชื่อ' : 'ตั้งชื่อ'}</button></div>`;
  return `${who}<p class="who-note">${icon('alert')}<span>รอบนี้ไม่ต้องยืนยันตัวตน จึงกันการโหวตซ้ำไม่ได้ · ผลโหวตเพื่อความสนุก</span></p>`;
}

function bindMe() {
  $('#pf-edit')?.addEventListener('click', () => { S.profileDraft = null; profileErr = noErr(); go({ name: 'profile' }); const f = $('#pf-name') || $('#pf-dept'); if (f && !coarse()) f.focus(); });
  $('#me-eye')?.addEventListener('click', () => {
    localStorage.setItem(SHOWCODE_KEY, localStorage.getItem(SHOWCODE_KEY) === '1' ? '0' : '1');
    const m = $('.pf-code .mono'), show = localStorage.getItem(SHOWCODE_KEY) === '1', eye = $('#me-eye');
    m.textContent = show ? fmtCode(S.me.label) : '••••-••••';
    eye.setAttribute('aria-pressed', show); eye.setAttribute('aria-label', show ? 'ซ่อนรหัส' : 'แสดงรหัส'); eye.innerHTML = icon(show ? 'eyeOff' : 'eye');
  });
  $('#nick-edit')?.addEventListener('click', () => { editingNick = true; render(); const i = $('#nick'); i.focus(); i.select(); });
  $('#nick-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const v = $('#nick').value.trim();
    if (v) localStorage.setItem(NICK_KEY, v); else localStorage.removeItem(NICK_KEY);
    editingNick = false; render(); $('#nick-edit')?.focus();
  });
}

/* ---------- open from a picture of the card ---------- */
// Reads the QR on this phone (BarcodeDetector where the browser has one, else jsQR loaded on demand).
// Accepts the card link (?c=CODE&s=SIG, any host: the card may carry the LAN or the public address) or a bare code.

let jsqrLoading = null;
function loadJsQR() {
  if (window.jsQR) return Promise.resolve(window.jsQR);
  return (jsqrLoading ||= new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = '/vendor/jsQR.js';
    s.onload = () => resolve(window.jsQR);
    s.onerror = () => { jsqrLoading = null; reject(new Error('โหลดตัวอ่าน QR ไม่ได้ ตรวจสัญญาณแล้วลองใหม่ หรือพิมพ์รหัสบนบัตรแทน')); };
    document.head.append(s);
  }));
}

async function decodeQr(file) {
  const bmp = await createImageBitmap(file).catch(() => null);
  if (!bmp) throw new Error('เปิดรูปนี้ไม่ได้ ลองเลือกรูปอื่น');
  if ('BarcodeDetector' in window) {
    try {
      const found = await new BarcodeDetector({ formats: ['qr_code'] }).detect(bmp);
      if (found[0]?.rawValue) return found[0].rawValue;
    } catch { /* fall back to jsQR */ }
  }
  const jsQR = await loadJsQR();
  // a few sizes: big photos are slow at full size, small QR codes vanish when shrunk too far
  for (const max of [1200, 2000, 800]) {
    const k = Math.min(1, max / Math.max(bmp.width, bmp.height));
    const w = Math.round(bmp.width * k), h = Math.round(bmp.height * k);
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bmp, 0, 0, w, h);
    const r = jsQR(ctx.getImageData(0, 0, w, h).data, w, h, { inversionAttempts: 'attemptBoth' });
    if (r?.data) return r.data;
  }
  throw new Error('ไม่พบ QR ในรูปนี้ ลองรูปที่เห็น QR ชัด ๆ เต็มกรอบ หรือพิมพ์รหัสบนบัตรแทน');
}

async function readCardPicture(file) {
  const text = (await decodeQr(file)).trim();
  let code = null, sig;
  try {
    const u = new URL(text);
    code = u.searchParams.get('c'); sig = u.searchParams.get('s') || undefined;
  } catch { if (/^[A-Za-z0-9-]{6,14}$/.test(text)) code = text; }
  if (!code) throw new Error('QR ในรูปนี้ไม่ใช่บัตรของงานนี้ ใช้รูปบัตรโหวตที่ได้รับ');
  return { code, sig };
}

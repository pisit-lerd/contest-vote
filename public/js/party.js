'use strict';
// Party landing + photo page: home (curtain hero) → photo booth (frame, layout, count → shoot → save)
// or costume entry (topic cards → shoot or choose → check the photo and fill in the details on one screen →
// straight into the contest, or to the admin to approve). Editing one's own entry uses the same screen.
// Ported from the "Staff Party" design. Voting itself stays on /vote; this page shares its session token.
(() => {
const F = window.Frames;
const TOKEN_KEY = 'cv_token';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DEVICE_KEY = 'cv_entry_device';
const P = {
  pub: null, token: localStorage.getItem(TOKEN_KEY), me: null, mine: [], mineLoaded: false,
  screen: 'home', topicId: null, mode: 'booth', frame: 'beneat', n: 3, shape: 'strip',
  cName: '', cDept: '', cConcept: '', contestShot: null, shotThumb: '', submitting: false,
  formErr: false, // the guest pressed "ส่งประกวด" with empty fields: flag them until filled
  prefilled: false, // name / department came from the voter profile
  editId: null, // the guest's own entry being replaced, or null for a new entry
};
const authHeaders = () => (P.token ? { 'X-Voter-Token': P.token } : {});
/* costume entries need no sign-in: a random key kept on this phone ties its entries together (limits, status) */
function deviceKey() {
  let k = null;
  try { k = localStorage.getItem(DEVICE_KEY); } catch {}
  if (!/^[a-f0-9]{32}$/.test(k || '')) {
    k = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
    try { localStorage.setItem(DEVICE_KEY, k); } catch {}
  }
  return k;
}
const entryHeaders = () => ({ ...authHeaders(), 'X-Entry-Device': deviceKey() });

function say(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(say.t); say.t = setTimeout(() => t.classList.remove('show'), 2800);
}
/* small DOM helpers: text always goes in as text (names come from guests) */
function el(tag, cls, text) { const x = document.createElement(tag); if (cls) x.className = cls; if (text != null) x.textContent = text; return x; }
const SVG_NS = 'http://www.w3.org/2000/svg';
function ic(name, cls = 'ic s') {
  const s = document.createElementNS(SVG_NS, 'svg'), u = document.createElementNS(SVG_NS, 'use');
  s.setAttribute('class', cls); s.setAttribute('aria-hidden', 'true'); u.setAttribute('href', '#i-' + name);
  s.append(u); return s;
}
function btn(cls, label, icon, fn) {
  const b = el('button', cls); b.type = 'button';
  if (icon) b.append(ic(icon));
  b.append(el('span', 'bt', label));
  if (fn) b.addEventListener('click', fn);
  return b;
}

/* ---------- session (same token as the voting page) ---------- */
async function loadMe() {
  if (P.token) {
    try { P.me = await api('GET', '/api/me', undefined, authHeaders()); }
    catch (e) { if (e.status === 401) { localStorage.removeItem(TOKEN_KEY); P.token = null; P.me = null; } }
  } else P.me = null;
  await loadMine();
}
/* entries sent from this phone, joined or not */
async function loadMine() {
  try { P.mine = (await api('GET', '/api/entries/mine', undefined, entryHeaders())).entries || []; } catch {}
  P.mineLoaded = true;
}

/* the admin approving, rejecting or closing a topic changes the guest's entry cards: reload them, and redraw only
   when something changed (the topic list, or the entry being edited, which may no longer be editable) */
async function refreshMine() {
  if (refreshMine.busy) return;
  refreshMine.busy = true;
  const before = JSON.stringify(P.mine);
  try { await loadMine(); } finally { refreshMine.busy = false; }
  if (JSON.stringify(P.mine) === before) return;
  if (P.screen === 'contest') renderContestList();
  else if (P.screen === 'cform' && P.editId) renderContestForm();
}
/* what in the live state can change those cards: topics taking photos, and the status and contestant count of
   the topics the guest has entered (an approval adds a contestant) */
function mineSig(data) {
  const ids = new Set(P.mine.map((e) => e.topicId));
  return JSON.stringify([(data.entries?.topics || []).map((t) => [t.id, t.auto, t.live, t.guestVoting]),
    (data.topics || []).filter((t) => ids.has(t.id)).map((t) => [t.id, t.status, t.guestVoting, (t.contestants || []).length])]);
}

/* ---------- live event data: name, topics, whether entries / Drive are on ---------- */
function setText(sel, t) { const e = $(sel); if (e && e.textContent !== t) e.textContent = t; }
function renderHome() {
  if (!P.pub) return;
  const name = P.pub.event.name;
  document.title = name;
  setText('#eventName', name); setText('#topTitle', name);
  const topics = P.pub.topics;
  // a finalist copied into a later round is one person, not two
  const people = new Set(topics.flatMap((t) => t.contestants.map((c) => c.name))).size;
  setText('#heroTopics', String(topics.length));
  setText('#heroEntries', String(people));
  // a special-points-only topic (guestVoting false) is open but takes no votes: the pill and its countdown count
  // only the topics guests can vote in, and say "คะแนนพิเศษ" when those are all that is open
  const votable = topics.filter((t) => t.status === 'open' && t.guestVoting !== false);
  const bonusOnly = topics.filter((t) => t.status === 'open' && t.guestVoting === false);
  const bonusRound = !votable.length && bonusOnly.length > 0;
  const timer = $('#heroTimer');
  timer.classList.toggle('voting', votable.length > 0 || bonusRound);
  const cd = $('#heroCountdown');
  // the soonest closing time among the counted topics, counted down like the design's pill
  const next = (bonusRound ? bonusOnly : votable).filter((t) => t.closesAt).sort((a, b) => a.closesAt - b.closesAt)[0];
  if (next) {
    setText('#heroTimerLabel', bonusRound ? `คะแนนพิเศษ · ปิดรอบ ${fmtClock(next.closesAt)} น. · อีก` : `โหวตได้ถึง ${fmtClock(next.closesAt)} น. · อีก`);
    cd.dataset.deadline = next.closesAt; cd.dataset.done = 'หมดเวลา'; cd.textContent = fmtLeft(next.closesAt - serverNow());
  } else {
    delete cd.dataset.deadline;
    if (votable.length) { setText('#heroTimerLabel', 'เปิดโหวตอยู่ ·'); setText('#heroCountdown', `${votable.length} หัวข้อ`); }
    else if (bonusRound) { setText('#heroTimerLabel', 'รอบนี้แข่งด้วยคะแนนพิเศษ'); setText('#heroCountdown', ''); }
    else if (topics.length && topics.every((t) => t.status === 'closed')) { setText('#heroTimerLabel', topics.every((t) => t.guestVoting === false) ? 'ปิดรอบแล้ว' : 'ปิดโหวตแล้ว'); setText('#heroCountdown', ''); }
    else { setText('#heroTimerLabel', 'ยังไม่เปิดโหวต'); setText('#heroCountdown', ''); }
  }
  // nothing to vote for right now (a special-points round, or every topic closed): Live Score takes the gold,
  // "ลงชื่อโหวต" stays (closed results, the next round)
  const allClosed = topics.length > 0 && topics.every((t) => t.status === 'closed');
  $('.bh-actions').classList.toggle('bonus-round', bonusRound || allClosed);
  $('#heroCountdown').hidden = !$('#heroCountdown').textContent;
  // Live Score and voting open once the admin opens a topic (they stay open afterwards for the results),
  // and during the contestant intro, when guests join to send cheers
  const unlocked = topics.length > 0 || !!P.pub.cheer?.open;
  for (const a of document.querySelectorAll('#voteLink, #liveLink')) {
    a.setAttribute('aria-disabled', String(!unlocked));
    if (unlocked) a.removeAttribute('tabindex'); else a.setAttribute('tabindex', '-1');
  }
  $('#linksNote').hidden = unlocked;
}

/* ---------- studio: stage previews ---------- */
const curN = () => (P.mode === 'contest' ? 1 : P.n);
const curShape = () => (P.mode === 'contest' ? 'strip' : P.shape);
const curFrame = () => (P.mode === 'contest' ? F.CONTEST_FRAME : P.frame);
const contestCaption = () => [P.cName.trim(), P.cDept.trim(), P.cConcept.trim()].filter(Boolean).join(' · ');
const curCap = () => (P.mode === 'contest' ? contestCaption() : '');
const frameName = (id) => (F.FRAMES.find((f) => f.id === id) || F.FRAMES[0]).name;
const WIDE = () => innerWidth >= 880;

/** the preview canvas on screen now (booth, empty contest frame, or the entry with its caption) */
function stageCanvas() {
  if (P.screen === 'booth') return $('#stage');
  if (P.screen === 'cform') return $(P.contestShot ? '#stageF' : '#stageC');
  return null;
}
function drawStage() {
  const cv = stageCanvas(); if (!cv) return;
  const n = curN(), shape = curShape(), dims = F.frameDims(shape, n);
  const ctx = F.sizeCanvas(cv, dims, 1);
  F.drawFrame(ctx, curFrame(), cv.id === 'stageF' ? [P.contestShot] : [], curCap(), n, shape);
  if (P.screen === 'booth') $('#stageNote').textContent = `${frameName(P.frame)} · ${n} รูป · ${shape === 'square' ? 'แนวนอน' : 'แนวตั้ง'}`;
  fitStage(cv); setTimeout(() => fitStage(cv), 0);
}
/* preview size follows the screen. Booth: on a computer it ends level with "เริ่มถ่าย"; on a phone it stays
   small so the frames and the start button fit on the first screen. Contest: the empty frame stays small; the
   entry being checked gets most of the height. */
function fitStage(cv) {
  const st = cv && cv.closest('.stage'); if (!st || !st.offsetParent) return;
  const cs = getComputedStyle(st), pad = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom);
  // 4K screens zoom the page (party.css): screen measurements are turned back into the page's own pixels
  const z = st.currentCSSZoom || 1, vh = innerHeight / z;
  const ar = cv.width / cv.height, top = st.getBoundingClientRect().top / z;
  let H;
  if (P.screen === 'booth') H = WIDE() ? $('#boothGo').getBoundingClientRect().bottom / z - top : Math.min(vh * 0.28, 300);
  else if (cv.id === 'stageC') H = WIDE() ? 380 : Math.min(vh * 0.34, 300);
  else H = WIDE() ? Math.min(vh - 150, 720) : Math.min(vh * 0.56, 560);
  H = Math.max(WIDE() ? 320 : 190, H);
  st.style.setProperty('--stage-w', Math.round((H - pad) * ar + pad) + 'px');
}
function refitStage() { fitStage(stageCanvas()); }
function buildFrames() {
  const box = $('#frames'); box.textContent = '';
  for (const f of F.FRAMES) {
    const b = el('button', 'fr');
    b.type = 'button'; b.setAttribute('role', 'radio'); b.dataset.frame = f.id;
    b.append(el('span', 'fr-th'), el('span', 'fr-n', f.name));
    b.firstChild.append(document.createElement('canvas'));
    box.append(b);
  }
}
function drawThumbs() {
  if (P.screen !== 'booth') return;
  const dims = F.frameDims(P.shape, P.n);
  for (const b of document.querySelectorAll('.fr')) {
    F.drawFrame(F.sizeCanvas(b.querySelector('canvas'), dims, 200 / Math.max(dims[0], dims[1])), b.dataset.frame, [], '', P.n, P.shape);
    const on = b.dataset.frame === P.frame;
    b.setAttribute('aria-checked', String(on)); b.tabIndex = on ? 0 : -1;
  }
  framesHint();
}
/* "(เลื่อนดูได้ →)" only when some frames are out of view */
function framesHint() {
  const f = $('#frames');
  if (f.offsetParent) $('#framesMore').hidden = f.scrollWidth <= f.clientWidth + 2;
}
function drawAll() { if (P.screen === 'booth' || P.screen === 'cform') { drawStage(); drawThumbs(); } }

/* ---------- screens (phone back button returns to the previous one) ---------- */
const SCREENS = [['#scHome', 'home'], ['#scBooth', 'booth'], ['#scContest', 'contest'], ['#scResult', 'result'], ['#scForm', 'cform']];
function goScreen(name, push = true) {
  P.screen = name;
  if (name === 'booth') P.mode = 'booth';
  if (name === 'contest' || name === 'cform') P.mode = 'contest';
  if ((name === 'home' || name === 'contest') && P.editId) endEdit();
  if (name === 'contest') { P.contestShot = null; P.shotThumb = ''; P.formErr = false; }
  if (name === 'cform') prefillFromProfile();
  // the list of one's own entries changes when the admin approves or a topic closes: refresh it on the way in
  if (name === 'contest') loadMine().then(() => { if (P.screen === 'contest') renderContestList(); });
  for (const [id, key] of SCREENS) $(id).hidden = key !== name;
  document.body.classList.toggle('on-home', name === 'home');
  document.body.classList.toggle('studio-screen', name !== 'home');
  document.body.classList.toggle('on-booth', name === 'booth');
  if (name !== 'cform') document.documentElement.classList.remove('editing');
  if (push) {
    const hash = name === 'home' ? '' : '#' + name;
    if (location.hash !== hash) history.pushState({ screen: name }, '', location.pathname + hash);
  }
  renderScreen(); window.scrollTo(0, 0); setTimeout(refitStage, 60);
}
/* a new entry starts from the name + department the guest gave when joining with a code (still editable) */
function prefillFromProfile() {
  const pf = P.me?.profile;
  if (P.editId || !pf) return;
  if (!P.cName && pf.name) { P.cName = [...pf.name].slice(0, 24).join(''); P.prefilled = true; } // the form takes 24 characters
  if (!P.cDept && pf.dept) { P.cDept = pf.dept; P.prefilled = true; }
}

window.addEventListener('popstate', () => {
  if (SH.active) cancelShoot();
  const h = location.hash.slice(1);
  const to = h === 'cform' ? (P.editId || newTopic() ? 'cform' : 'contest') : ['booth', 'contest'].includes(h) ? h : 'home';
  goScreen(to, false);
});
function renderScreen() {
  if (P.screen === 'booth') renderBoothSetup();
  else if (P.screen === 'contest') renderContestList();
  else if (P.screen === 'cform') renderContestForm();
  else if (P.screen === 'home') renderHome();
}
// On a phone "เริ่มถ่าย" is a bar fixed to the bottom; its height grows with the safe area and a note that wraps
// (larger text). Reserve its real height under the page so the last choice can always scroll clear of it.
if (window.ResizeObserver) {
  // the sticky header grows with larger text: CSS keeps focused fields and the edit bar below its real height
  new ResizeObserver(() => { const h = $('.top').offsetHeight; if (h) document.documentElement.style.setProperty('--top-h', h + 'px'); })
    .observe($('.top'));
  new ResizeObserver(() => { const h = $('#editBar').offsetHeight; if (h) document.documentElement.style.setProperty('--eb-h', h + 'px'); })
    .observe($('#editBar'));
  new ResizeObserver(() => document.body.style.setProperty('--booth-go-h', Math.ceil($('#boothGo').getBoundingClientRect().height) + 'px'))
    .observe($('#boothGo'));
}
function renderBoothSetup() {
  for (const b of document.querySelectorAll('#countRow button')) { const on = +b.dataset.n === P.n; b.setAttribute('aria-checked', String(on)); b.tabIndex = on ? 0 : -1; }
  for (const b of document.querySelectorAll('#shapeRow button')) { const on = b.dataset.shape === P.shape; b.setAttribute('aria-checked', String(on)); b.tabIndex = on ? 0 : -1; }
  $('#startBoothT').textContent = `เริ่มถ่าย · ${P.n} รูป`;
  // one line on a phone; the second part shows where there is room
  $('#boothHow').replaceChildren(liveCamera() ? 'กล้องเปิดเต็มจอ กดถ่ายทีละรูป นับ 3-2-1' : 'แตะเปิดกล้องของเครื่องทีละรูป',
    el('span', 'go-more', ' · ชอบแล้วค่อยกดบันทึก'));
  drawAll();
}

/* ---------- costume contest ----------
 * Topics taking guest photos (each topic has its own switch); a guest sends one entry per topic, so a topic they
 * already have a waiting or approved entry in is "taken" for them. Editing works even after a topic stops taking
 * photos, until it closes voting (the server checks every rule again). */
const openTopics = () => P.pub?.entries.topics || [];
const takenTopic = (id) => P.mine.some((e) => e.topicId === id && e.active);
const freeTopics = () => openTopics().filter((t) => !takenTopic(t.id));
/** the topic a new entry goes to: the one the guest picked, or the only free one */
function newTopic() {
  const free = freeTopics();
  return free.find((t) => t.id === P.topicId) || (free.length === 1 && !P.topicId ? free[0] : null);
}
const editing = () => (P.editId ? P.mine.find((e) => e.id === P.editId) || null : null);
/* what happens to a new entry in this topic, in one line */
/** a special-points-only topic (no guest votes), looked up among the topics taking photos and the public ones */
const bonusTopic = (id) => {
  const t = (P.pub?.entries.topics || []).find((x) => x.id === id) || (P.pub?.topics || []).find((x) => x.id === id);
  return !!t && t.guestVoting === false;
};
const nextLine = (t) => (t?.guestVoting === false
  ? (!t.auto ? 'รูปจะรอแอดมินตรวจก่อนขึ้น Live Score' : t.live ? 'รูปขึ้น Live Score ทันที' : 'รูปเข้าประกวดทันที และขึ้น Live Score เมื่อเปิดรอบ')
  : !t?.auto ? 'รูปจะรอแอดมินตรวจก่อนขึ้นให้โหวต'
    : t.live ? 'รูปขึ้นหน้าโหวตและ Live Score ทันที' : 'รูปเข้าประกวดทันที และขึ้น Live Score เมื่อเปิดโหวต');
// what happens to an edit, from the server's answer for this entry
const EDIT_NOTE = {
  replace: 'รูปใหม่จะแทนรูปเดิมที่รอแอดมินตรวจ',
  now: 'รูปใหม่ขึ้นแทนทันที คะแนนที่ได้แล้วอยู่ครบ',
  review: 'รูปเดิมยังขึ้นอยู่จนแอดมินอนุมัติรูปใหม่ คะแนนที่ได้แล้วอยู่ครบ',
};
function startEdit(e) {
  const t = e.change || e; // a change still waiting for the admin is the guest's latest text
  Object.assign(P, { editId: e.id, cName: t.name || '', cDept: t.dept || '', cConcept: t.concept || '', contestShot: null, shotThumb: '', formErr: false, prefilled: false });
  goScreen('cform');
}
function endEdit() { Object.assign(P, { editId: null, cName: '', cDept: '', cConcept: '', contestShot: null, shotThumb: '', formErr: false }); }
function openTopicForm(t) {
  if (P.topicId !== t.id) P.formErr = false;
  P.topicId = t.id; P.contestShot = null; P.shotThumb = '';
  goScreen('cform');
}

/* the guest's entry, in plain words: [pill kind, pill text, one line about it] */
function entryState(e) {
  // a special-points-only topic: nobody votes, the judges' points decide
  // the entry says itself (the server sends guestVoting with it); older answers fall back to the topic lists
  if (typeof e.guestVoting === 'boolean' ? !e.guestVoting : bonusTopic(e.topicId)) {
    if (!e.edit) return ['closed', 'ปิดรอบแล้ว', 'รอฟังประกาศผลได้เลย · แก้ไขไม่ได้แล้ว'];
    if (e.status === 'pending') return ['wait', 'รอแอดมินตรวจ', 'ผ่านแล้วรูปจะขึ้น Live Score'];
    if (e.changeRejected && !e.changePending) return ['no', 'รูปใหม่ไม่ผ่าน', 'ยังใช้รูปเดิมอยู่ แก้ไขใหม่ได้'];
    if (e.live) return ['live', 'ขึ้น Live Score แล้ว', 'รอบนี้ตัดสินด้วยคะแนนพิเศษ ขอให้โชคดี 🍀'];
    return ['done', 'เข้าประกวดแล้ว', 'รูปจะขึ้น Live Score เมื่อเปิดรอบ'];
  }
  if (!e.edit) return ['closed', 'ปิดโหวตแล้ว', 'รอฟังประกาศผลได้เลย · แก้ไขไม่ได้แล้ว'];
  if (e.status === 'pending') return ['wait', 'รอแอดมินตรวจ', 'ผ่านแล้วรูปจะขึ้นให้เพื่อนๆ โหวต'];
  if (e.changeRejected && !e.changePending) return ['no', 'รูปใหม่ไม่ผ่าน', 'ยังใช้รูปเดิมอยู่ แก้ไขใหม่ได้'];
  if (e.live) return ['live', 'ขึ้นโหวตแล้ว', 'เพื่อนๆ โหวตให้คุณได้แล้ว ขอให้โชคดี 🍀'];
  return ['done', 'เข้าประกวดแล้ว', 'รูปจะขึ้นให้โหวตเมื่อเปิดโหวต'];
}
function cardHead(kicker, title, pill) {
  const hd = el('div', 'tc-hd'), tx = el('div', 'tc-tx');
  tx.append(el('span', 'tc-k', kicker), el('h4', 'tc-t', title));
  hd.append(tx);
  if (pill) hd.append(pill);
  return hd;
}
/** a topic the guest has not entered yet: one button straight to the camera / library; its line is the organisers'
    own (t.note, "ใช้ข้อความอัตโนมัติในการ์ดส่งรูป" unticked) or says when the photo shows */
function freeCard(t) {
  const c = el('section', 'tcard');
  c.append(cardHead('ยังไม่ได้ส่ง', t.title));
  const rule = el('p', 'tc-rule'); rule.append(ic(t.auto ? 'info' : 'clock'), el('span', '', t.note || (t.auto && t.live ? 'รูปขึ้น Live Score ทันทีที่ส่ง' : nextLine(t))));
  c.append(rule, btn('pbtn pri block', 'ส่งรูปเข้าหัวข้อนี้', 'cam', () => openTopicForm(t)));
  return c;
}
/** a topic the guest entered: thumbnail, status and "แก้ไข / เปลี่ยนรูป" in the same card */
function entryCard(e) {
  const [kind, pillText, sub] = entryState(e);
  const pill = el('span', `st-pill ${kind}`, pillText);
  const c = el('section', `tcard mine st-${kind}`);
  c.append(cardHead('ส่งแล้ว', e.topic || 'รูปประกวดของคุณ', pill));
  const row = el('div', 'tc-entry');
  row.append(e.photo ? Object.assign(el('img', 'tc-th'), { src: e.photo, alt: `รูปประกวดของ ${e.name}` }) : el('span', 'tc-th ph', '–'));
  const info = el('div', 'tc-info');
  info.append(el('b', 'tc-name', e.name));
  const dl = el('dl');
  for (const [k, v] of [['แผนก', e.dept], ['Concept', e.concept]]) if (v) dl.append(el('dt', '', k), el('dd', '', v));
  info.append(dl, el('p', 'tc-sub', sub));
  row.append(info); c.append(row);
  if (e.changePending) { const b = el('p', 'ban warn'); b.append(ic('clock'), el('span', '', 'มีรูปใหม่รอแอดมินตรวจ ระหว่างนี้รูปเดิมยังขึ้นอยู่')); c.append(b); }
  if (e.edit) c.append(btn('pbtn sec block sm', 'แก้ไข / เปลี่ยนรูป', 'edit', () => startEdit(e)));
  return c;
}
function renderContestList() {
  const box = $('#topicCards'), pastBox = $('#contestPast');
  const cards = [];
  if (!P.pub || !P.mineLoaded) {
    // loading: a quiet placeholder card
    const sk = el('section', 'tcard skel'); sk.setAttribute('aria-busy', 'true'); sk.setAttribute('aria-label', 'กำลังโหลด');
    sk.append(el('i', 'sk sk-t'), el('i', 'sk sk-s'), el('i', 'sk sk-b'));
    cards.push(sk);
  } else {
    const open = openTopics(), active = P.mine.filter((e) => e.active);
    const free = open.filter((t) => !active.some((e) => e.topicId === t.id));
    // topics still to enter first, then the guest's entries (also in topics no longer taking photos)
    cards.push(...free.map(freeCard), ...active.map(entryCard));
    if (!cards.length) {
      const c = el('section', 'tcard empty');
      c.append(ic('clock', 'ic big'), el('h4', 'tc-t', 'ยังไม่เปิดรับสมัครประกวดชุด'), el('p', 'tc-sub', 'แอดมินจะเปิดให้ส่งรูปเมื่อถึงเวลา หน้านี้อัปเดตเอง'),
        btn('pbtn sec block', 'ระหว่างนี้ไปถ่ายรูปสนุกๆ', 'cam', () => goScreen('booth')));
      cards.push(c);
    }
  }
  box.replaceChildren(...cards);
  box.classList.toggle('one', cards.length === 1);
  // earlier tries (not accepted, or removed by the admin): small rows, folded away
  const past = P.mine.filter((e) => !e.active);
  pastBox.replaceChildren(...(past.length ? [pastEntries(past, !P.mine.some((e) => e.active))] : []));
}
function pastEntries(list, open) {
  const d = el('details', 'mx-past');
  d.open = open;
  d.append(el('summary', '', `รูปที่ส่งก่อนหน้า (${list.length})`));
  const ul = el('ul', 'me-list');
  for (const e of list) {
    const li = el('li', 'me-row');
    const th = e.photo ? Object.assign(el('img', 'me-th'), { src: e.photo, alt: '' }) : el('span', 'me-th me-ph', '–');
    const tx = el('span', 'me-t');
    tx.append(el('b', '', `${e.name} · ${e.concept}`), el('span', 'me-st', (e.topic ? `${e.topic} · ` : '') + (e.status === 'rejected' ? 'ไม่ผ่านการตรวจ' : 'แอดมินนำออกจากการประกวดแล้ว')));
    li.append(th, tx); ul.append(li);
  }
  d.append(ul);
  return d;
}

/* "แผนก": a dropdown of the admin's departments; with none set, the guest types it */
function renderDeptChoice() {
  const ds = P.pub?.entries.departments || [], sel = $('#fDeptSel'), inp = $('#fDept');
  sel.hidden = !ds.length; inp.hidden = !!ds.length; $('#fDeptHint').hidden = !!ds.length;
  $('#fDeptLabel').htmlFor = ds.length ? 'fDeptSel' : 'fDept';
  if (!ds.length) return;
  const key = JSON.stringify(ds);
  if (sel.dataset.key !== key) {
    sel.dataset.key = key;
    sel.replaceChildren(new Option('— เลือกแผนก —', ''), ...ds.map((d) => new Option(d, d)));
  }
  if (!ds.includes(P.cDept)) P.cDept = ''; // a typed or removed department no longer counts
  if (sel.value !== P.cDept) sel.value = P.cDept;
}
const missingFields = () => [['name', !P.cName.trim()], ['dept', !P.cDept.trim()], ['concept', !P.cConcept.trim()]].filter(([, m]) => m).map(([k]) => k);
function renderContestForm() {
  const ed = editing();
  if (P.editId && !ed) { endEdit(); if (P.mineLoaded) return goScreen('contest', false); }
  if (ed && !ed.edit && !P.submitting) {
    // the admin closed the topic or took the photo out meanwhile: this entry cannot change any more
    say(ed.status === 'rejected' ? 'รูปนี้ไม่ผ่านการตรวจ ส่งรูปใหม่เข้าหัวข้อนี้ได้'
      : !ed.active ? 'แอดมินนำรูปนี้ออกจากการประกวดแล้ว' : bonusTopic(ed.topicId) ? 'หัวข้อนี้ปิดรอบแล้ว แก้ไขรูปไม่ได้แล้ว' : 'หัวข้อนี้ปิดโหวตแล้ว แก้ไขรูปไม่ได้แล้ว');
    endEdit();
    if (location.hash === '#cform') history.replaceState({ screen: 'contest' }, '', location.pathname + '#contest');
    return goScreen('contest', false);
  }
  const t = ed ? null : newTopic();
  if (!ed && !t && P.pub && !P.submitting) {
    // the topic stopped taking photos (or is taken) meanwhile: back to the list
    if (P.topicId) say('หัวข้อนี้ไม่ได้เปิดรับรูปแล้ว');
    P.topicId = null;
    return goScreen('contest', false);
  }
  const form = !!P.contestShot;
  $('#formH').textContent = ed ? 'แก้ไขรูปประกวด' : 'ส่งประกวดชุด';
  // editing: a bar that says which entry, with a way out
  $('#editBar').hidden = !ed;
  document.documentElement.classList.toggle('editing', !!ed);
  if (ed) { const sub = [ed.topic, ed.name].filter(Boolean).join(' · '); setText('#editBarSub', sub); $('#editBarSub').title = sub; }
  $('#formTarget').hidden = !!ed;
  if (t) setText('#formTopic', t.title);
  $('#formChangeTopic').hidden = freeTopics().length < 2;
  // old and new photo side by side while editing
  const vs = $('#editVs');
  vs.hidden = !ed; vs.classList.toggle('compact', form);
  // step 2 shows the new photo large already: the comparison keeps only the old one, as a small reminder
  setText('#vsOldCap', form ? 'รูปเดิมที่จะถูกแทน' : 'รูปเดิม');
  if (ed) {
    if (ed.photo && $('#vsOld').getAttribute('src') !== ed.photo) $('#vsOld').src = ed.photo;
    const nw = $('#vsNew');
    if (P.shotThumb) { if (nw.dataset.src !== P.shotThumb) { nw.dataset.src = P.shotThumb; nw.replaceChildren(Object.assign(el('img'), { src: P.shotThumb, alt: '' })); } }
    else { delete nw.dataset.src; nw.replaceChildren(); }
    nw.classList.toggle('empty', !P.shotThumb);
  }
  // where the comparison sits: alone at the top of step 1, beside the fields in step 2
  const host = form ? $('#formMain .f-fields') : $('#formStart .fcard');
  if (vs.parentNode !== host) host.prepend(vs);

  $('#formStart').hidden = form; $('#formMain').hidden = !form;
  if (!form) {
    $('#stageCWrap').hidden = !!ed;
    $('#editEffect').hidden = !ed;
    if (ed) $('#editEffect span').textContent = EDIT_NOTE[ed.edit] || '';
    setText('#startContestT', ed ? 'ถ่ายรูปใหม่' : 'ถ่ายรูปประกวด');
    setText('#pickContestT', ed ? 'เลือกจากคลังภาพ' : 'เลือกรูปจากคลังภาพ');
    const note = $('#startNote');
    if (ed) note.textContent = 'ขั้นถัดไปแก้ชื่อ แผนก Concept ได้';
    else note.replaceChildren(document.createTextNode('มีรูปชุดที่ถ่ายไว้แล้วก็ใช้ได้ ระบบครอปให้พอดีกรอบ · '), el('b', '', nextLine(t)));
  } else {
    $('#prefillNote').hidden = !P.prefilled || !!ed;
    renderDeptChoice();
    for (const [id, k] of [['#fName', 'cName'], ['#fDept', 'cDept'], ['#fConcept', 'cConcept']]) { const x = $(id); if (x.value !== P[k]) x.value = P[k]; }
    // errors only after a press on "ส่งประกวด"; each clears as soon as its field is filled
    const miss = P.formErr ? missingFields() : [];
    const ds = (P.pub?.entries.departments || []).length;
    const flag = (input, errId, on, text) => {
      input.classList.toggle('bad', on); input.setAttribute('aria-invalid', String(on));
      const p = $(errId); p.hidden = !on; if (text) p.lastChild.textContent = text;
    };
    flag($('#fName'), '#fNameErr', miss.includes('name'));
    flag(ds ? $('#fDeptSel') : $('#fDept'), '#fDeptErr', miss.includes('dept'), ds ? 'เลือกแผนก' : 'ใส่แผนก');
    flag($('#fConcept'), '#fConceptErr', miss.includes('concept'));
    $('#formErr').hidden = !miss.length;
    if (miss.length) $('#formErr span').textContent = `ยังขาดอีก ${miss.length} ช่อง`;
    if (!miss.length) P.formErr = false;
    const sb = $('#submitContest');
    sb.disabled = P.submitting;
    sb.textContent = P.submitting ? (ed ? 'กำลังบันทึก…' : 'กำลังส่ง…') : ed ? 'บันทึกการแก้ไข' : 'ส่งประกวด';
    setText('#formNote', ed ? EDIT_NOTE[ed.edit] || '' : nextLine(t));
  }
  drawAll();
}

/* ---------- camera ----------
 * A live camera inside the page needs https (or localhost). Guests usually open http://<ip>:3000,
 * so there the page opens the phone's own camera app once per shot instead. */
const CAM = { stream: null, idle: null, facing: 'user', count: 0 };
try { if (localStorage.getItem('cv_cam') === 'environment') CAM.facing = 'environment'; } catch {}
const liveCamera = () => !PREVIEW && !!(window.isSecureContext && navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
// (the admin's preview, PREVIEW in common.js, never asks for the camera: the photo picker still works)
const camLive = () => !!CAM.stream && CAM.stream.getVideoTracks().some((t) => t.readyState === 'live');
async function getCamera() {
  clearTimeout(CAM.idle);
  if (camLive()) return CAM.stream;
  const size = { width: { ideal: 1280 }, height: { ideal: 960 } };
  const tries = [
    { video: { facingMode: { exact: CAM.facing }, ...size }, audio: false },
    { video: { facingMode: CAM.facing, ...size }, audio: false },
    { video: true, audio: false },
  ];
  let last;
  for (let round = 0; round < 2; round++) {
    for (const c of tries) {
      try { CAM.stream = await navigator.mediaDevices.getUserMedia(c); countCameras(); return CAM.stream; }
      catch (e) { last = e; if (e.name === 'NotAllowedError' || e.name === 'SecurityError') throw e; }
    }
    await sleep(600); // a camera still closing from the last shot often frees up after a moment
  }
  throw last;
}
function releaseCamera() { clearTimeout(CAM.idle); if (CAM.stream) { CAM.stream.getTracks().forEach((t) => t.stop()); CAM.stream = null; } }
function releaseCameraSoon(ms = 60000) { clearTimeout(CAM.idle); CAM.idle = setTimeout(releaseCamera, ms); }
const camMirror = () => CAM.facing === 'user';
async function countCameras() {
  try { CAM.count = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput').length; } catch { CAM.count = 0; }
  $('#shootFlip').hidden = CAM.count < 2 || !SH.live;
}
async function flipCamera() {
  if (!SH.active || SH.switching || !SH.live) return;
  SH.switching = true; $('#shootFlip').disabled = true;
  CAM.facing = CAM.facing === 'user' ? 'environment' : 'user';
  try { localStorage.setItem('cv_cam', CAM.facing); } catch {}
  releaseCamera();
  const v = $('#liveVid');
  try {
    SH.stream = await getCamera();
    v.srcObject = SH.stream; await v.play().catch(() => {});
    for (let t = 0; t < 60 && !v.videoWidth; t++) await sleep(50);
  } catch (e) { if (!SH.cancelled) showCamError(e); }
  SH.switching = false; $('#shootFlip').disabled = false;
}
document.addEventListener('visibilitychange', () => { if (document.hidden && !SH.active) releaseCamera(); });

/* ---------- full-screen shoot: progress on top, the sheet with a dashed guide, shots taken + big shutter below ---------- */
const SH = { active: false };
function shootNum(text, done) {
  const e = $('#shootNum'); e.textContent = text; e.classList.toggle('done', !!done);
  e.classList.remove('pop'); void e.offsetWidth; e.classList.add('pop');
}
/* the "✓" after a shot clears again, so the live preview is not covered until the next countdown */
function clearNum() { const e = $('#shootNum'); e.textContent = ''; e.classList.remove('pop', 'done'); }
function flash() { const f = $('#shootFlash'); f.classList.remove('go'); void f.offsetWidth; f.classList.add('go'); }
function grabFrame(v, mirror, max = 1400) {
  const k = Math.min(1, max / Math.max(v.videoWidth, v.videoHeight));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(v.videoWidth * k)); c.height = Math.max(1, Math.round(v.videoHeight * k));
  const x = c.getContext('2d');
  if (mirror) { x.translate(c.width, 0); x.scale(-1, 1); }
  x.drawImage(v, 0, 0, c.width, c.height);
  return c;
}
function drawShoot(liveImg) {
  const dims = F.frameDims(SH.shape, SH.n);
  const ctx = F.sizeCanvas($('#shootCanvas'), dims, Math.min(0.6, 1300 / Math.max(dims[0], dims[1])));
  // the camera shows in the slot being shot: an empty one, or a taken one the guest chose to shoot again (SH.redo)
  const imgs = Array.from({ length: SH.n }, (_, i) => (i === SH.k && liveImg && (!SH.shots[i] || SH.redo === i) ? liveImg : SH.shots[i] || null));
  F.drawFrame(ctx, SH.frame, imgs, SH.cap, SH.n, SH.shape);
  // dashed guide: the part of the picture that lands in the frame for the next shot
  const s = SH.k < SH.n && F.slots ? F.slots(SH.frame, SH.n, SH.shape)[SH.k] : null;
  if (s) {
    ctx.save(); ctx.setLineDash([26, 18]); ctx.lineWidth = 7; ctx.strokeStyle = 'rgba(255,255,255,.92)';
    ctx.shadowColor = 'rgba(0,0,0,.45)'; ctx.shadowBlur = 8;
    ctx.strokeRect(s.x + 6, s.y + 6, s.w - 12, s.h - 12); ctx.restore();
  }
}
/* the slot to shoot next: the taken one the guest chose to shoot again, else the first empty one (-1: all done) */
const nextSlot = () => (SH.redo != null ? SH.redo : Array.from({ length: SH.n }, (_, i) => i).find((i) => !SH.shots[i]) ?? -1);
/* booth sheets of 2 or more: a taken shot can be shot again before the sheet is finished (not during a countdown) */
const canRedo = () => SH.mode !== 'contest' && SH.n > 1 && !SH.busy;
/* choose a taken shot to shoot again (the same one again: back to the next empty slot) */
function pickRedo(i) {
  if (!SH.active || !canRedo() || !SH.shots[i]) return;
  SH.redo = SH.redo === i ? null : i;
  SH.k = nextSlot(); drawShoot(null); renderShootProgress();
  if (!SH.live) askPhoto(); // the camera-app path asks for the chosen slot at once; the live one waits for the shutter
}
/* "รูป 2 จาก 3" with dots, small pictures of the shots already taken (tap one to shoot it again), and
   "ถ่ายรูป N ใหม่" for the last shot taken */
function renderShootProgress() {
  const contest = SH.mode === 'contest', k = Math.min(SH.k, SH.n - 1);
  setText('#shootLbl', contest ? 'รูปประกวด' : SH.redo != null ? `ถ่ายรูปที่ ${SH.redo + 1} ใหม่` : SH.n > 1 ? `รูป ${k + 1} จาก ${SH.n}` : 'ถ่าย 1 รูป');
  const dots = $('#shootDots');
  dots.replaceChildren(...(SH.n > 1 ? Array.from({ length: SH.n }, (_, i) => el('i', i === SH.k ? 'on' : SH.shots[i] ? 'ok' : '')) : []));
  const th = $('#shootThumbs'), redo = canRedo();
  const sig = [SH.ver, SH.redo, redo].join();
  if (th.dataset.sig !== sig) {
    th.dataset.sig = sig;
    const taken = SH.shots.map((src, i) => [src, i]).filter(([src]) => src);
    th.replaceChildren(...taken.map(([src, i]) => {
      const c = document.createElement('canvas'); c.width = 88; c.height = 112;
      const x = c.getContext('2d'), w = src.videoWidth || src.naturalWidth || src.width, h = src.videoHeight || src.naturalHeight || src.height;
      const k2 = Math.max(88 / w, 112 / h);
      x.drawImage(src, (88 - w * k2) / 2, (112 - h * k2) / 2, w * k2, h * k2);
      const b = el('button', 'sh-th' + (SH.redo === i ? ' on' : '')); b.type = 'button'; b.disabled = !redo;
      b.setAttribute('aria-label', SH.redo === i ? `ไม่ถ่ายรูปที่ ${i + 1} ใหม่` : `ถ่ายรูปที่ ${i + 1} ใหม่`);
      b.setAttribute('aria-pressed', String(SH.redo === i));
      b.append(c, el('span', 'sh-no', String(i + 1)));
      b.addEventListener('click', () => pickRedo(i));
      return b;
    }));
    th.setAttribute('aria-label', taken.length ? `ถ่ายแล้ว ${taken.length} รูป แตะรูปเพื่อถ่ายใหม่` : '');
  }
  // the button beside the shutter: shoot the last one again, or (while shooting one again) go back
  const rb = $('#shootRedo'), last = SH.last;
  rb.hidden = !redo || (SH.redo == null && (last == null || !SH.shots[last]));
  if (!rb.hidden) setText('#shootRedoT', SH.redo != null ? 'ไม่ถ่ายใหม่' : `ถ่ายรูป ${last + 1} ใหม่`);
}
function startShoot() {
  if (SH.active) return;
  if (P.mode === 'contest' && !P.editId && !newTopic()) return goScreen('contest');
  Object.assign(SH, { active: true, cancelled: false, mode: P.mode, n: curN(), frame: curFrame(), shape: curShape(), cap: curCap(), shots: [], k: 0, redo: null, last: null, ver: 0, busy: false, stream: null, loop: null, live: liveCamera(), retried: false });
  $('#shoot').hidden = false; $('#shoot').classList.toggle('no-hint', !SH.live); document.body.classList.add('noscroll');
  $('#shootErr').hidden = true; $('#shootNum').textContent = ''; $('#shootHint').hidden = true;
  $('#shootFlip').hidden = true; setText('#shootCancelT', 'ยกเลิก');
  $('#shootThumbs').replaceChildren(); delete $('#shootThumbs').dataset.sig;
  drawShoot(null); renderShootProgress();
  if (SH.live) { tapButton(null); openCameraForShoot(); }
  else askPhoto();
  $('#shootCancel').focus();
}
async function openCameraForShoot() {
  $('#shootErr').hidden = true; setText('#shootCancelT', 'ยกเลิก'); SH.retried = false;
  try { SH.stream = await getCamera(); }
  catch (e) { if (!SH.cancelled) showCamError(e); return; }
  if (!SH.cancelled) runLive();
}
function showCamError(e) {
  const n = e && e.name, denied = n === 'NotAllowedError' || n === 'SecurityError';
  $('#shootErrText').textContent = denied ? 'เครื่องยังไม่อนุญาตให้หน้านี้ใช้กล้อง'
    : n === 'NotReadableError' || n === 'AbortError' ? 'กล้องกำลังถูกใช้งานโดยแอปหรือแท็บอื่น ปิดแอปนั้นแล้วกดลองอีกครั้ง'
      : n === 'NotFoundError' || n === 'OverconstrainedError' ? 'ไม่พบกล้องในเครื่องนี้'
        : 'เปิดกล้องไม่ได้ กดลองอีกครั้ง';
  $('#shootErrSteps').hidden = !denied;
  $('#shootGo').hidden = true; $('#shootHint').hidden = true;
  setText('#shootCancelT', 'ปิด');
  $('#shootErr').hidden = false; $('#shootRetry').focus();
}
/* the camera in the page will not open: one tap per shot opens the phone's own camera app instead */
function useCameraApp() {
  if (!SH.active) return;
  if (SH.loop) { clearInterval(SH.loop); SH.loop = null; }
  $('#liveVid').srcObject = null; releaseCamera();
  SH.live = false; $('#shoot').classList.add('no-hint'); $('#shootErr').hidden = true; $('#shootFlip').hidden = true; setText('#shootCancelT', 'ยกเลิก');
  drawShoot(null); askPhoto();
}
async function runLive() {
  const v = $('#liveVid'); v.srcObject = SH.stream; v.muted = true; v.playsInline = true;
  await v.play().catch(() => {});
  // some phones take several seconds to start the camera the first time: wait ~8 s, then reopen it once
  // quietly before telling the guest it seems to be in use elsewhere
  for (let t = 0; t < 160 && !v.videoWidth && !SH.cancelled; t++) await sleep(50);
  if (!v.videoWidth && !SH.cancelled && !SH.retried) {
    SH.retried = true; releaseCamera();
    try { SH.stream = await getCamera(); } catch (e) { if (!SH.cancelled) showCamError(e); return; }
    if (SH.cancelled) return;
    v.srcObject = SH.stream; await v.play().catch(() => {});
    for (let t = 0; t < 160 && !v.videoWidth && !SH.cancelled; t++) await sleep(50);
  }
  if (SH.cancelled) return;
  if (!v.videoWidth) { releaseCamera(); return showCamError({ name: 'NotReadableError' }); }
  $('#shootFlip').hidden = CAM.count < 2;
  SH.loop = setInterval(() => { if (v.videoWidth && SH.live) drawShoot(grabFrame(v, camMirror(), 640)); }, 70);
  // one slot at a time: the first empty one, or a taken one the guest tapped to shoot again
  for (let k = nextSlot(); k >= 0; k = nextSlot()) {
    SH.k = k; renderShootProgress();
    // the guest decides when: the countdown starts only once they press the shutter (no automatic countdown);
    // 'again': they chose another slot meanwhile
    const go = await waitShutter();
    if (go === 'again') continue;
    if (!go) return;
    SH.busy = true; renderShootProgress();
    for (const d of (SH.mode === 'contest' ? ['5', '4', '3', '2', '1'] : ['3', '2', '1'])) {
      while (SH.switching && !SH.cancelled) await sleep(100);
      if (SH.cancelled || !SH.live) return;
      shootNum(d); await sleep(1000);
    }
    while (SH.switching && !SH.cancelled) await sleep(100);
    if (SH.cancelled || !SH.live) return;
    SH.shots[k] = grabFrame(v, camMirror()); Object.assign(SH, { last: k, redo: null, busy: false }); SH.ver++;
    flash(); shootNum('✓', true); renderShootProgress(); await sleep(700);
    if (!SH.cancelled) clearNum();
  }
  SH.k = SH.n; clearInterval(SH.loop); SH.loop = null; drawShoot(null);
  finishShoot();
}
/* the big round shutter: resolves true when pressed (or Space / Enter on a keyboard), false if the shoot is
   cancelled meanwhile. It stays in place but dims while the countdown runs. */
function waitShutter() {
  const b = $('#shootGo');
  b.setAttribute('aria-label', SH.n > 1 ? `กดถ่ายรูปที่ ${SH.k + 1}` : 'กดถ่ายรูป');
  b.hidden = false; b.disabled = false; b.classList.remove('counting');
  $('#shootHint').hidden = false;
  return new Promise((resolve) => {
    const done = (ok) => {
      b.removeEventListener('click', go); document.removeEventListener('keydown', key); clearInterval(watch);
      $('#shootHint').hidden = true;
      if (ok === true) { b.disabled = true; b.classList.add('counting'); } else if (!ok) b.hidden = true;
      resolve(ok);
    };
    const go = () => { if (!SH.switching) done(nextSlot() === at ? true : 'again'); };
    const key = (e) => { if ((e.key === ' ' || e.key === 'Enter') && !e.repeat && !(e.target instanceof Element && e.target.closest('button:not(#shootGo), input, textarea'))) { e.preventDefault(); go(); } };
    // the slot this press is for; another one chosen meanwhile (pickRedo) restarts the wait for that slot
    const at = SH.k;
    const watch = setInterval(() => { if (SH.cancelled || !SH.active || !SH.live) done(false); else if (nextSlot() !== at) done('again'); }, 150);
    b.addEventListener('click', go); document.addEventListener('keydown', key);
  });
}
/* no live camera (plain http): one tap per shot opens the phone's camera app */
function tapButton(label) {
  let b = $('#shootTap');
  if (!label) { if (b) b.hidden = true; return; }
  if (!b) {
    b = el('button', 'shoot-tap'); b.type = 'button'; b.id = 'shootTap';
    b.addEventListener('click', () => { const f = $('#camFile'); f.value = ''; f.click(); });
    $('#shootMid').append(b);
  }
  b.replaceChildren(ic('cam', 'ic'), el('span', '', label)); b.hidden = false;
}
function askPhoto() {
  $('#shootGo').hidden = true; $('#shootHint').hidden = true;
  renderShootProgress();
  tapButton(SH.n > 1 ? `แตะเพื่อถ่ายรูปที่ ${SH.k + 1}${SH.redo != null ? ' ใหม่' : ''}` : 'แตะเพื่อเปิดกล้อง');
}
$('#camFile').addEventListener('change', async (e) => {
  const file = e.target.files && e.target.files[0];
  if (!file || !SH.active || SH.live) return;
  try {
    const { img } = await F.fileToPhoto(file);
    if (SH.cancelled) return;
    SH.shots[SH.k] = img; Object.assign(SH, { last: SH.k, redo: null }); SH.ver++; flash(); shootNum('✓', true);
    clearTimeout(SH.numT); SH.numT = setTimeout(clearNum, 900);
    SH.k = nextSlot();
    if (SH.k < 0) { SH.k = SH.n; drawShoot(null); renderShootProgress(); tapButton(null); return finishShoot(); }
    drawShoot(null); renderShootProgress();
    askPhoto();
  } catch { say('เปิดรูปนี้ไม่ได้ ลองถ่ายใหม่'); }
});
function stopCamera() {
  if (SH.loop) { clearInterval(SH.loop); SH.loop = null; }
  $('#liveVid').srcObject = null; SH.stream = null;
  releaseCameraSoon();
}
function closeShoot() { $('#shoot').hidden = true; $('#shootGo').hidden = true; $('#shootHint').hidden = true; document.body.classList.remove('noscroll'); tapButton(null); }
function cancelShoot() {
  SH.cancelled = true; SH.active = false; stopCamera(); closeShoot();
  renderScreen();
}
async function finishShoot() {
  $('#shootNum').textContent = ''; await sleep(350);
  stopCamera(); closeShoot(); SH.active = false;
  if (SH.mode === 'contest') reviewContest(SH.shots[0]); else saveBoothResult();
}

/* ---------- booth result: one "บันทึกรูป" whose state changes in place ---------- */
const flowBooth = () => ['กรอบ', 'ถ่าย', 'บันทึก'];
function renderFlow(box, steps, cur) {
  box.replaceChildren(...steps.map((s, i) => {
    const li = el('li', i < cur ? 'done' : i === cur ? 'cur' : '');
    li.append(el('span', 'fn', i < cur ? '✓' : String(i + 1)), el('span', 'ft', s));
    return li;
  }));
}
/* booth sheet: kept on the phone (download / share) and, when the admin set that up, copied to the event's
   storage through the server. The page never names where that copy goes. */
const sheetName = () => `photobooth-${new Date().toISOString().replace(/[:.]/g, '-')}.jpg`;
function canvasBlob(c, q) { return new Promise((r) => c.toBlob(r, 'image/jpeg', q)); }
// How each phone saves best:
// - iPhone/iPad: the share sheet ("Save Image" puts it in Photos); a download would land in Files instead.
// - Android and computers: a plain download (Android's share sheet usually has no "save to gallery").
// - In-app browsers (LINE, Facebook, Instagram…), which drop both: long-press the picture.
// The file is made as soon as the sheet shows, so the tap can open the share sheet straight away:
// Safari refuses navigator.share() once the tap has waited on slow work such as toBlob.
const UA = navigator.userAgent;
const IOS = /iPad|iPhone|iPod/.test(UA) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const IN_APP = /\bLine\/|FBAN|FBAV|FB_IAB|Instagram|MicroMessenger|TikTok|; wv\)/i.test(UA);
let sheetFile = null;
function prepareSheet(c) {
  sheetFile = null;
  return canvasBlob(c, 0.92).then((b) => (sheetFile = b ? new File([b], sheetName(), { type: 'image/jpeg' }) : null));
}
const R = { state: 'idle', note: '', tip: false, upload: null, drive: false, c: null, ready: null };
const TIP = () => (IOS ? 'กดค้างที่รูปด้านบน แล้วเลือก “บันทึกรูปภาพ” หรือ “เพิ่มไปยังรูปภาพ”'
  : 'กดค้างที่รูปด้านบน แล้วเลือก “ดาวน์โหลดรูปภาพ” หรือ “บันทึกรูปภาพ”');
function longPressTip() {
  R.tip = true; renderSave();
  $('#resultImg').scrollIntoView({ behavior: 'smooth', block: 'center' });
  return 'tip';
}
/** puts the sheet on the phone: 'saved', 'tip' (the guest has to long-press) or 'cancel' */
async function keepOnPhone(ready) {
  if (IN_APP) return longPressTip();
  const file = sheetFile || await ready;
  if (!file) return longPressTip();
  if (IOS) {
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file] }); R.kept = true; return 'saved'; } catch (e) { if (e && e.name === 'AbortError') return 'cancel'; }
    }
    return longPressTip();
  }
  const u = URL.createObjectURL(file), a = document.createElement('a');
  a.href = u; a.download = file.name; document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(u), 30000);
  R.downloaded = true; // renderSave says where it went, in the banner above the buttons
  R.kept = true;
  return 'saved';
}
function jpegUnder(c, max) { // data URL small enough for the server's 3 MB limit
  let q = 0.9, u;
  do { u = c.toDataURL('image/jpeg', q); q -= 0.1; } while (u.length * 0.75 > max && q > 0.4);
  return u;
}
/* the copy for the organisers: once per sheet, again only after a failure */
async function uploadSheet() {
  R.state = 'busy'; renderSave();
  try {
    await api('POST', '/api/booth', { photo: jpegUnder(R.c, 2.8 * 1024 * 1024) }, authHeaders());
    R.upload = 'ok'; R.state = 'done'; R.note = '';
    setTimeout(showNextActions, 50);
  } catch (e) {
    // the server's wording may name the storage; only "too fast, try in N s" is passed on as is
    // (otherwise renderSave words it by whether the phone already has the sheet)
    R.upload = null; R.state = 'fail';
    R.note = e.status === 429 && e.message ? e.message : '';
  }
  renderSave();
}
async function pressSave() {
  if (R.state === 'busy') return;
  if (R.state === 'fail') return uploadSheet(); // the phone already has it: only the copy is tried again
  const kept = keepOnPhone(R.ready); // first, while the tap still counts (iPhone share sheet)
  // the iPhone share sheet can finish after the copy failed: say then that the phone has it
  if (R.drive && !R.upload) { kept.then(renderSave); return uploadSheet(); }
  const r = await kept;
  if (r === 'saved') { R.state = 'done'; renderSave(); setTimeout(showNextActions, 50); }
}
async function pressSaveLocal() {
  const r = await keepOnPhone(R.ready);
  if (r === 'saved') { R.state = 'done'; R.note = ''; renderSave(); setTimeout(showNextActions, 50); }
}
/* saved on a phone: "ถ่ายอีกแผ่น" / "หน้าแรก" sit below the fold, so bring them into view */
function showNextActions() {
  if (R.tip || P.screen !== 'result' || !matchMedia('(max-width:819px)').matches) return;
  const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
  $('#resBooth .two-btn').scrollIntoView({ behavior: calm ? 'auto' : 'smooth', block: 'end' });
}
function renderSave() {
  if (P.screen !== 'result') return;
  const b = $('#saveBtn'), s = R.state;
  b.classList.toggle('busy', s === 'busy'); b.classList.toggle('ok', s === 'done');
  b.disabled = s === 'busy';
  b.replaceChildren(...(s === 'busy' ? [el('span', 'spin'), el('span', 'bt', 'กำลังบันทึก… อย่าเพิ่งปิดหน้า')]
    : s === 'done' ? [ic('check', 'ic'), el('span', 'bt', 'บันทึกแล้ว')]
      : s === 'fail' ? [ic('retake', 'ic'), el('span', 'bt', 'ลองอีกครั้ง')]
        : [ic('down', 'ic'), el('span', 'bt', 'บันทึกรูป')]));
  b.setAttribute('aria-label', s === 'done' ? 'บันทึกแล้ว · กดเพื่อเก็บลงเครื่องอีกครั้ง' : b.textContent);
  // the phone already has the sheet: only the organisers' copy failed, so "keep on the phone only" is moot
  $('#saveLocal').hidden = s !== 'fail' || !!R.kept;
  const kept = s === 'done' || (s === 'fail' && R.kept); // the phone has it even if the organisers' copy failed
  setText('#resultTitle', kept ? 'เก็บรูปแล้ว!' : 'ได้รูปแล้ว!');
  setText('#resultText', kept ? 'ถ่ายต่อได้เลย หรือกลับหน้าแรก' : 'ชอบไหม? กด “บันทึกรูป” เก็บลงเครื่อง ไม่ชอบก็ถ่ายใหม่ได้');
  renderFlow($('#resultFlow'), flowBooth(), s === 'done' ? 3 : 2);
  const ban = $('#resultBan');
  const failMsg = R.note || (R.kept ? 'เก็บรูปลงเครื่องแล้ว แต่ส่งสำเนาให้ผู้จัดไม่สำเร็จ กด “ลองอีกครั้ง”'
    : 'บันทึกไม่สำเร็จ กด “ลองอีกครั้ง” หรือเก็บรูปลงเครื่องอย่างเดียว');
  const msg = s === 'fail' ? failMsg : R.tip ? TIP() : s === 'done' && R.downloaded ? 'ดาวน์โหลดรูปแล้ว ดูได้ในแกลเลอรีหรือโฟลเดอร์ดาวน์โหลด' : '';
  ban.hidden = !msg; ban.className = 'ban ' + (s === 'fail' ? 'warn' : s === 'done' && !R.tip ? 'ok' : 'info');
  if (msg) $('#resultBan span').textContent = (s === 'fail' || !IN_APP || !R.tip ? '' : 'เปิดในแอปอย่าง LINE อยู่? ') + msg;
  $('#againBtn').classList.toggle('pri', s === 'done');
}
function saveBoothResult() {
  const c = F.compose(1, SH.frame, SH.shots, '', SH.n, SH.shape);
  Object.assign(R, { state: 'idle', note: '', tip: false, downloaded: false, kept: false, upload: null, drive: !!P.pub?.booth.drive, c, ready: prepareSheet(c) });
  // the organisers' copy is sent only when the guest presses save (someone unhappy with it just retakes)
  goScreen('result');
  setText('#resultH', 'ถ่ายรูปสนุกๆ');
  $('#resBooth').hidden = false; $('#resDone').hidden = true;
  $('#resultImg').src = c.toDataURL('image/jpeg', 0.9);
  renderSave();
}

/* ---------- costume entry: photo → the same screen to check it and fill in the details ---------- */
function pickContestPhoto() {
  if (!P.editId && !newTopic()) return goScreen('contest');
  const f = $('#pickFile'); f.value = ''; f.click();
}
$('#pickFile').addEventListener('change', async (e) => {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  try {
    const { img } = await F.fileToPhoto(file);
    reviewContest(img);
  } catch { say('เปิดรูปนี้ไม่ได้ ลองเลือกรูปอื่น'); }
});
function reviewContest(shot) {
  P.contestShot = shot;
  P.shotThumb = F.compose(0.2, F.CONTEST_FRAME, [shot], '', 1, 'strip').toDataURL('image/jpeg', 0.8);
  if (P.screen !== 'cform') goScreen('cform'); else { renderContestForm(); setTimeout(refitStage, 60); }
  window.scrollTo(0, 0);
}
async function submitContest() {
  if (P.submitting || !P.contestShot) return;
  const name = P.cName.trim(), dept = P.cDept.trim(), concept = P.cConcept.trim();
  const miss = missingFields();
  if (miss.length) {
    P.formErr = true; renderContestForm();
    const ds = (P.pub?.entries.departments || []).length;
    const f = ({ name: $('#fName'), dept: ds ? $('#fDeptSel') : $('#fDept'), concept: $('#fConcept') })[miss[0]];
    // into the middle of the screen, clear of the sticky header (and the edit bar)
    f.focus({ preventScroll: true }); f.scrollIntoView({ block: 'center' });
    return;
  }
  P.submitting = true; renderContestForm();
  const shot = P.contestShot;
  const photo = F.smallDataURL(F.compose(720 / 1080, F.CONTEST_FRAME, [shot], contestCaption(), 1, 'strip'));
  const doneSrc = F.compose(0.5, F.CONTEST_FRAME, [shot], contestCaption(), 1, 'strip').toDataURL('image/jpeg', 0.86);
  if (P.editId) return submitEdit(name, dept, concept, photo, doneSrc);
  try {
    const topic = newTopic();
    const r = await api('POST', '/api/entries', { name, dept, concept, photo, topicId: topic?.id }, entryHeaders());
    const added = r.entry && r.entry.status === 'approved', live = added && r.entry.live;
    const tn = r.entry?.topic || topic?.title || '', bonus = bonusTopic(r.entry?.topicId || topic?.id);
    Object.assign(P, { topicId: null, contestShot: null, shotThumb: '', cName: '', cDept: '', cConcept: '', prefilled: false, formErr: false });
    await loadMe(); // the topic is taken now: what is left to enter decides the next button
    showDone({
      src: doneSrc, title: 'ส่งประกวดแล้ว!',
      text: (tn ? `หัวข้อ “${tn}” · ` : '') + (live ? 'รูปขึ้น Live Score แล้ว ขอให้โชคดี 🍀'
        : added ? `รูปเข้าประกวดแล้ว จะขึ้น Live Score เมื่อเปิด${bonus ? 'รอบ' : 'โหวต'} ขอให้โชคดี 🍀`
          : `รูปไปรอแอดมินตรวจแล้ว ผ่านแล้วจะขึ้น${bonus ? ' Live Score' : 'ให้โหวต'} ขอให้โชคดี 🍀`),
    });
  } catch (e) {
    say(e.message || 'ส่งไม่สำเร็จ ลองอีกครั้ง');
    if (e.status === 409) await loadMine(); // topic closed or already entered meanwhile
  } finally {
    P.submitting = false;
    if (P.screen === 'cform') renderContestForm();
  }
}
/* the guest's own entry, replaced: what happens next is the server's call (outcome) */
async function submitEdit(name, dept, concept, photo, doneSrc) {
  try {
    const r = await api('PUT', `/api/entries/${encodeURIComponent(P.editId)}`, { name, dept, concept, photo }, entryHeaders());
    const tn = r.entry?.topic ? `หัวข้อ “${r.entry.topic}” · ` : '', bonus = bonusTopic(r.entry?.topicId);
    endEdit();
    await loadMe();
    const text = tn + (r.outcome === 'now' ? (r.entry?.live ? 'รูปใหม่ขึ้นแทนรูปเดิมแล้ว คะแนนเดิมยังอยู่ครบ 🍀' : `รูปใหม่แทนรูปเดิมแล้ว จะขึ้น Live Score เมื่อเปิด${bonus ? 'รอบ' : 'โหวต'} 🍀`)
      : r.outcome === 'review' ? 'รูปใหม่ไปรอแอดมินตรวจแล้ว ระหว่างนี้รูปเดิมยังขึ้นอยู่ คะแนนเดิมยังอยู่ครบ'
        : `แก้รูปที่รอแอดมินตรวจแล้ว ผ่านแล้วจะขึ้น${bonus ? ' Live Score' : 'ให้โหวต'} 🍀`);
    showDone({ src: doneSrc, title: 'บันทึกการแก้ไขแล้ว!', text });
  } catch (e) {
    say(e.message || 'บันทึกไม่สำเร็จ ลองอีกครั้ง');
    if (e.status === 404 || e.status === 409) { await loadMine(); } // closed meanwhile, or no longer this guest's
  } finally {
    P.submitting = false;
    if (P.screen === 'cform') renderContestForm();
  }
}
/* sent: a done card, then the next topic still open to this guest (if any), "ดูรูปของฉัน" and "หน้าแรก" */
function showDone({ src, title, text }) {
  goScreen('result');
  setText('#resultH', 'ส่งประกวดชุด');
  $('#resBooth').hidden = true; $('#resDone').hidden = false;
  $('#doneImg').src = src; setText('#doneTitle', title); setText('#doneText', text);
  const next = freeTopics()[0], acts = [];
  const mine = (cls) => btn(cls, 'ดูรูปของฉัน', 'star', () => goScreen('contest'));
  const home = (cls) => btn(cls, 'หน้าแรก', 'home', () => goScreen('home'));
  if (next) {
    const b = btn('pbtn pri block next', '', null, () => openTopicForm(next));
    b.replaceChildren(el('span', 'bt', `ส่งอีกหัวข้อ: ${next.title}`), ic('chev'));
    const two = el('div', 'two-btn'); two.append(mine('pbtn sm'), home('pbtn sm'));
    acts.push(b, two);
  } else {
    const two = el('div', 'two-btn'); two.append(mine('pbtn pri sm'), home('pbtn sm'));
    acts.push(two);
  }
  $('#doneActions').replaceChildren(...acts);
  $('#doneActions button').focus({ preventScroll: true });
}

/* ---------- hero buttons: a small press animation, then go ---------- */
function bindCamButtons() {
  const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
  for (const b of document.querySelectorAll('[data-cam]')) {
    b.addEventListener('click', () => {
      b.classList.remove('snap'); void b.offsetWidth; b.classList.add('snap');
      setTimeout(() => { b.classList.remove('snap'); goScreen(b.dataset.cam); }, calm ? 0 : 220);
    });
  }
}
/* radio groups (frames, sheet, count): arrow keys move the choice, like native radios */
function arrowKeys(box, pick) {
  box.addEventListener('keydown', (e) => {
    const d = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    if (!d) return;
    const items = [...box.querySelectorAll('[role="radio"]')], i = items.indexOf(document.activeElement);
    if (i < 0) return;
    e.preventDefault();
    const nx = items[(i + d + items.length) % items.length];
    pick(nx); nx.focus(); nx.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  });
}

/* ---------- "แตะเพื่อเข้างาน": once per visit, only while the browser is holding sound back ----------
 * Phones play nothing until the guest taps the page. This full-screen card turns that first tap into the one
 * that starts the music and readies the countdown sounds (the tap itself reaches common.js's listeners). */
function showWelcome() {
  let seen = false;
  try { seen = sessionStorage.getItem('cv_welcome') === '1'; } catch { /* storage blocked */ }
  if (seen || Bgm.silent() || (navigator.userActivation && navigator.userActivation.hasBeenActive)) return; // sound off: nothing to unlock
  const w = $('#welcome');
  // give the browser a moment to say whether it allows sound; a computer that does skips the card
  setTimeout(() => {
    if (soundReady() && !Bgm.isBlocked()) return;
    w.hidden = false; $('#welcomeGo').focus();
    $('#welcomeGo').addEventListener('click', () => {
      try { sessionStorage.setItem('cv_welcome', '1'); } catch { /* storage blocked */ }
      w.classList.add('out');
      setTimeout(() => { w.hidden = true; }, 500);
    }, { once: true });
  }, 600);
}

/* ---------- events + start ---------- */
function bind() {
  bindCamButtons();
  Bgm.enable($('#bgmBtn')); // background music, shared with the voting pages
  showWelcome();
  for (const a of document.querySelectorAll('#voteLink, #liveLink')) {
    a.addEventListener('click', (e) => { if (a.getAttribute('aria-disabled') === 'true') { e.preventDefault(); say('ยังไม่เปิดโหวต รอผู้จัดเปิดโหวตก่อนนะ'); } });
  }
  for (const b of document.querySelectorAll('[data-go]')) b.addEventListener('click', () => goScreen(b.dataset.go));
  const setFrame = (b) => { P.frame = b.dataset.frame; drawAll(); };
  const setN = (b) => { P.n = +b.dataset.n; renderBoothSetup(); };
  const setShape = (b) => { P.shape = b.dataset.shape; renderBoothSetup(); };
  $('#frames').addEventListener('click', (e) => { const b = e.target.closest('.fr'); if (b) setFrame(b); });
  $('#countRow').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) setN(b); });
  $('#shapeRow').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) setShape(b); });
  arrowKeys($('#frames'), setFrame); arrowKeys($('#countRow'), setN); arrowKeys($('#shapeRow'), setShape);
  $('#startBooth').addEventListener('click', startShoot);
  $('#startContest').addEventListener('click', startShoot);
  $('#shootCancel').addEventListener('click', cancelShoot);
  // shoot the last one again, or while shooting one again, go back to the next empty slot
  $('#shootRedo').addEventListener('click', () => pickRedo(SH.redo != null ? SH.redo : SH.last));
  $('#shootRetry').addEventListener('click', openCameraForShoot);
  $('#shootFallback').addEventListener('click', useCameraApp);
  $('#shootFlip').addEventListener('click', flipCamera);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && SH.active) cancelShoot(); });
  for (const [id, k] of [['#fName', 'cName'], ['#fDept', 'cDept'], ['#fConcept', 'cConcept']]) {
    $(id).addEventListener('input', (e) => { P[k] = e.target.value; renderContestForm(); });
  }
  $('#fDeptSel').addEventListener('change', (e) => { P.cDept = e.target.value; renderContestForm(); });
  $('#submitContest').addEventListener('click', submitContest);
  $('#formRetake').addEventListener('click', startShoot);
  $('#formPick').addEventListener('click', pickContestPhoto);
  $('#pickContest').addEventListener('click', pickContestPhoto);
  $('#formChangeTopic').addEventListener('click', () => { P.topicId = null; goScreen('contest'); });
  $('#editCancel').addEventListener('click', () => goScreen('contest'));
  $('#saveBtn').addEventListener('click', pressSave);
  $('#saveLocal').addEventListener('click', pressSaveLocal);
  $('#againBtn').addEventListener('click', () => { goScreen('booth'); startShoot(); });
  let rz; window.addEventListener('resize', () => { clearTimeout(rz); rz = setTimeout(() => { refitStage(); framesHint(); }, 120); });
}

async function boot() {
  buildFrames(); bind();
  await F.loadArt();
  // the frames draw Thai names and labels: load the Thai part of each font first (see loadFonts in common.js)
  loadFonts(['500 26px Anuphan', '600 28px Anuphan', '700 34px Anuphan', '600 26px "Chakra Petch"', '700 30px "Chakra Petch"', '600 56px Mali'])
    .then(drawAll);
  const h = location.hash.slice(1);
  goScreen(['booth', 'contest'].includes(h) ? h : 'home', false);
  await loadMe();
  if (P.screen === 'contest') renderContestList();
  liveStream('/api/stream', async (data) => {
    noteServerTime(data.now); noteTopics(data.topics);
    P.pub = data; F.setTitle(data.event.name);
    // "no entry details" mode: join quietly, like the voting page does
    // (not in the admin's preview: opening it must not add a voter)
    if (!P.token && data.event.accessMode === 'open' && !P.joining && !PREVIEW) {
      P.joining = true;
      try { P.token = (await api('POST', '/api/join', {})).token; localStorage.setItem(TOKEN_KEY, P.token); await loadMe(); } catch {}
      P.joining = false;
    }
    const sig = mineSig(data);
    if (P.mineSig && sig !== P.mineSig && P.mineLoaded && ['contest', 'cform'].includes(P.screen)) refreshMine();
    P.mineSig = sig;
    renderHome();
    if (['contest', 'booth', 'cform'].includes(P.screen)) renderScreen();
  });
  // a gentle check while the topic list or an edit is open, for changes the live state does not show (a waiting photo rejected)
  setInterval(() => { if ((P.screen === 'contest' || (P.screen === 'cform' && P.editId)) && !document.hidden && P.mineLoaded) refreshMine(); }, 15000);
}
boot();
})();

'use strict';
// Projector screen. Full re-render only when the view changes; live numbers are patched in place
// so bar transitions and the counter animation run smoothly.

let state = null;
let sig = '';
let lastVoters = null;
let lastStep = null; // null until first draw, so a reload at step 3 doesn't replay confetti

const fsBtn = $('#fs');
const toggleFs = () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen()).catch(() => {});
fsBtn.addEventListener('click', toggleFs);
document.addEventListener('keydown', (e) => { if (e.key === 'f' || e.key === 'F') toggleFs(); });
// both corner buttons step aside in full screen, so the projector shows only the stage
document.addEventListener('fullscreenchange', () => { fsBtn.hidden = $('#home').hidden = !!document.fullscreenElement; });

const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
// phones held upright (guests open this page from "Live Score"): the page scrolls instead of paging
const phoneMq = matchMedia('(orientation: portrait) and (max-width: 820px)');

// the stream when it delivers; otherwise the snapshot every 2 s (live bars stay close to real time)
liveStream('/api/screen/stream', (data) => {
  noteServerTime(data.now); noteTopics(data.topics);
  state = data; draw();
  // cheers belong to the intro only: leaving it clears whatever is still floating
  if (data.screen.mode !== 'intro') { cheerBox.replaceChildren(); textQueue.length = 0; return; }
  if (data.cheers) { hideCheers(data.cheers.hidden); showCheers(data.cheers.items); }
}, (ok) => { $('#conn').hidden = ok; }, { pollMs: 2000, events: { cheers: showCheers } });

/* ---------- small pieces shared by every mode ---------- */

const fmtN = (n) => Number(n || 0).toLocaleString('th-TH');
// a guest's costume entry becomes a contestant named "name (department) · concept": show the parts apart
function nameParts(raw) {
  const m = /^(.+?) \(([^()]+)\) · (.+)$/.exec(String(raw || ''));
  return m ? { name: m[1], dept: m[2], concept: m[3] } : { name: String(raw || ''), dept: '', concept: '' };
}
// the first letter of the name for a contestant without a photo (never the number again);
// Thai leading vowels (เ แ โ ใ ไ) and marks are skipped so "เมฆ" shows "ม"
function initial(raw) {
  for (const ch of nameParts(raw).name) {
    if (/[เ-ไ]/.test(ch)) continue;
    if (/[\p{L}\p{N}]/u.test(ch)) return ch.toUpperCase();
  }
  return '?';
}
const pic = (c, cls = 'pic') => (c.photo
  ? `<span class="${cls}"><img src="${esc(c.photo)}" alt=""></span>`
  : `<span class="${cls} ini" aria-hidden="true">${esc(initial(c.name))}</span>`);
const chip = (c) => `<span class="chip">เบอร์ ${esc(c.number)}</span>`;
// name (+ department, muted) and the number chip; the number shows once, here
const nameHtml = (c) => { const p = nameParts(c.name); return `<span class="nm-t">${esc(p.name)}</span>${p.dept ? ` <span class="nm-d">${esc(p.dept)}</span>` : ''} ${chip(c)}`; };
const shortUrl = (u) => String(u || '').replace(/^https?:\/\//, '').replace(/\/+$/, '');
// the server always encodes its own vote link; ?u= only makes the image reload when that link changes
const qrSrc = () => '/api/qr.svg?u=' + encodeURIComponent(state.voteUrl);
const qrPanel = (top = '') => `<aside class="qr-panel">${top}<img src="${qrSrc()}" alt="QR สำหรับเข้าโหวต"><span class="lbl">สแกนเพื่อโหวต</span><span class="url">${esc(shortUrl(state.voteUrl))}</span></aside>`;
const SVG = {
  tap: '<path d="M9 11V5.5a1.5 1.5 0 0 1 3 0V10"/><path d="M12 9.5a1.5 1.5 0 0 1 3 0V11"/><path d="M15 10.5a1.5 1.5 0 0 1 3 0V15a6 6 0 0 1-6 6h-.5a6 6 0 0 1-4.6-2.2L4.3 15.6a1.6 1.6 0 0 1 2.4-2.1L9 15.5"/>',
  camera: '<path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z"/><circle cx="12" cy="13" r="3.5"/>',
  pencil: '<path d="M21.17 6.81a1 1 0 0 0-3.99-3.99L3.84 16.17a2 2 0 0 0-.5.83l-1.32 4.35a.5.5 0 0 0 .62.62l4.35-1.32a2 2 0 0 0 .83-.5z"/>',
};
const svg = (k) => `<svg class="st-ic" viewBox="0 0 24 24" aria-hidden="true">${SVG[k]}</svg>`;

/* Names must be readable from the back of the room. A .fit element keeps its CSS size when its text fits in
   data-lines lines (2 by default) and, with data-box, inside that box; otherwise it gets the largest size that fits,
   but never less than the floor (1.8% of the screen height, or data-min of its own size). Words are never split;
   if even the floor is too big, the last line ends in "…" instead of being cut through. */
const FLOOR_VH = 0.018;
function fitOne(el) {
  el.style.fontSize = ''; el.classList.remove('clamp');
  if (!el.clientWidth) return;
  const cs = getComputedStyle(el), base = parseFloat(cs.fontSize);
  const lh = (parseFloat(cs.lineHeight) || base * 1.3) / base;
  // a phone held upright scrolls: names there may take up to 4 lines
  const lines = Math.max(Number(el.dataset.lines) || 2, phoneMq.matches ? 4 : 0);
  const floor = Math.min(base, Math.max(12, innerHeight * FLOOR_VH, base * (Number(el.dataset.min) || 0)));
  const box = el.dataset.box ? el.closest(el.dataset.box) : null;
  const range = document.createRange(); range.selectNodeContents(el);
  const fits = (size) => {
    el.style.fontSize = size.toFixed(1) + 'px';
    const r = range.getBoundingClientRect(), own = el.getBoundingClientRect();
    // a step that is popping in is scaled: measure in its own (unscaled) pixels
    const k = own.width && el.offsetWidth ? own.width / el.offsetWidth : 1;
    if (r.width / k > el.clientWidth + 1) return false; // a word wider than the line
    // count lines by their baselines (the number chip sits a little higher, so allow half a line)
    const bottoms = [];
    for (const q of range.getClientRects()) if (q.width > 1 && !bottoms.some((b) => Math.abs(b - q.bottom) / k < size * lh * 0.5)) bottoms.push(q.bottom);
    if (bottoms.length > lines) return false;
    if (box) {
      const bs = getComputedStyle(box), b = box.getBoundingClientRect();
      // Thai marks reach a little past the line box: a fifth of the size above and below is fine
      if ((b.top - r.top) / k + parseFloat(bs.paddingTop) > size * 0.2 || (r.bottom - b.bottom) / k + parseFloat(bs.paddingBottom) > size * 0.2) return false;
    }
    return true;
  };
  if (fits(base)) { el.style.fontSize = ''; return; }
  if (!fits(floor)) { el.classList.add('clamp'); el.style.setProperty('--lines', lines); return; }
  let lo = floor, hi = base;
  for (let i = 0; i < 7 && hi - lo > 0.5; i++) { const mid = (lo + hi) / 2; if (fits(mid)) lo = mid; else hi = mid; }
  el.style.fontSize = lo.toFixed(1) + 'px';
}
function fitText(root = document) {
  layoutHidden(); layoutTies();
  for (const el of root.querySelectorAll('.fit')) fitOne(el);
  alignCards();
}
document.fonts?.addEventListener?.('loadingdone', () => fitText()); // names are measured again once the fonts arrive
let fitT = null;
window.addEventListener('resize', () => { clearTimeout(fitT); fitT = setTimeout(() => fitText(), 150); });

const px = (vh) => (innerHeight * vh) / 100;
/* hidden scores with more than 12 boxes: name tags (picture, number chip, name on up to 2 lines). The columns are
   picked from the room the grid really has and the names themselves (measured in this font): rows tall enough for
   the chip and 2 lines at a readable size first, then the size at which a typical name fits; longer names then
   shrink alone in fitText, down to the floor. Pictures always stay inside their row. */
function layoutHidden() {
  const grid = document.querySelector('.c-grid.tags');
  if (!grid) return;
  const names = [...grid.querySelectorAll('.nm')];
  if (phoneMq.matches) { grid.removeAttribute('style'); grid.classList.remove('nopic'); return; }
  const cs = getComputedStyle(grid);
  const W = grid.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  const H = grid.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
  const gap = parseFloat(cs.rowGap) || 0;
  const pad = Math.min(innerWidth * 0.006, px(1)), gapX = Math.min(innerWidth * 0.008, px(1.4));
  // each name's width on one line, in em of the name size (a copy at 100 px, off screen)
  const probe = document.createElement('span');
  probe.className = 'nm';
  probe.style.cssText = 'position:absolute;left:-99999px;top:0;white-space:nowrap;font-size:100px;font-weight:600;visibility:hidden';
  grid.append(probe);
  const ems = names.map((el) => { probe.innerHTML = el.innerHTML; return probe.getBoundingClientRect().width / 100; }).sort((a, b) => a - b);
  probe.remove();
  // a typical name (the median; lines never break perfectly, hence 1.2) sets the size; longer ones shrink alone
  const typical = ems[Math.floor(ems.length / 2)] * 1.2;
  const floor = Math.max(12, innerHeight * FLOOR_VH), maxF = px(3.2), maxRow = px(18);
  let best = null;
  for (let cols = 3; cols <= 7; cols++) {
    const rows = Math.ceil(names.length / cols);
    const rowH = Math.min(maxRow, (H - gap * (rows - 1)) / rows), colW = (W - gap * (cols - 1)) / cols;
    const inner = rowH - 2 * pad;
    // a picture smaller than 4.5% of the height says nothing from the back of the room: the name gets its width
    let pic = Math.min(inner, colW * 0.26);
    if (pic < px(4.5)) pic = 0;
    const textW = colW - 2 * pad - (pic ? pic + gapX : 0);
    // the number chip line (about 1.3 em) and 2 name lines (1.3 em each) must fit the row
    const fh = inner / 3.9, fw = (textW * 2) / typical;
    const c = { cols, rows, rowH, pic, tall: fh >= floor, score: Math.min(fh, fw), f: Math.min(maxF, fh, Math.max(fw, floor)) };
    if (!best || (c.tall && !best.tall) || (c.tall === best.tall && c.score > best.score + 0.3)) best = c;
  }
  grid.style.setProperty('--cols', best.cols);
  grid.style.setProperty('--rows', best.rows);
  grid.style.setProperty('--row-h', best.rowH.toFixed(1) + 'px');
  grid.style.setProperty('--pic', best.pic.toFixed(1) + 'px');
  grid.classList.toggle('nopic', !best.pic);
  grid.style.setProperty('--tag-f', best.f.toFixed(1) + 'px');
}
// photo cards: every picture in the grid gets the same height, whatever the length of the names under it
function alignCards() {
  const txts = [...document.querySelectorAll('.c-grid.cards .c-txt')];
  if (!txts.length) return;
  for (const t of txts) t.style.minHeight = '';
  if (phoneMq.matches) return;
  const h = Math.max(...txts.map((t) => t.offsetHeight));
  for (const t of txts) t.style.minHeight = h + 'px';
}
/* reveal: people tied on one step share the whole step. The columns are picked for the biggest pictures that leave
   room for a readable name (up to 3 lines with the number) under each; with very many, pictures make way for names. */
function layoutTies() {
  for (const pd of document.querySelectorAll('.pd.many')) {
    const ppl = pd.querySelector('.ppl');
    if (phoneMq.matches || !ppl) { pd.style.removeProperty('--pw'); pd.style.removeProperty('--picw'); continue; }
    const k = ppl.children.length;
    // the room above the step, less the "เสมอ" pill and the points under the people
    const top = pd.querySelector('.pd-top'), ts = getComputedStyle(top);
    const others = [...top.children].filter((el) => el !== ppl);
    const W = ppl.clientWidth;
    const H = top.clientHeight - parseFloat(ts.paddingTop) - parseFloat(ts.paddingBottom)
      - others.reduce((h, el) => h + el.offsetHeight + parseFloat(getComputedStyle(el).marginTop) + parseFloat(getComputedStyle(el).marginBottom), 0)
      - (parseFloat(ts.rowGap) || 0) * others.length;
    const gap = parseFloat(getComputedStyle(ppl).columnGap) || 0;
    const name = pd.querySelector('.pname');
    const f = parseFloat(getComputedStyle(name).fontSize);
    const nameH = f * 1.3 * 3 + px(0.6);
    let best = null;
    for (let cols = 1; cols <= k; cols++) {
      const rows = Math.ceil(k / cols);
      const cellW = (W - gap * (cols - 1)) / cols, cellH = (H - gap * (rows - 1)) / rows;
      if (cellW < f * 5 && cols > 1) break;
      const picW = Math.max(0, Math.min(cellW * 0.8, (cellH - nameH) * 0.8));
      const namesFit = cellH >= nameH;
      // first: every name has room; then: the biggest pictures; with no room at all, as many columns as fit
      const better = !best || (namesFit && !best.namesFit) || (namesFit === best.namesFit && (namesFit ? picW > best.picW : true));
      if (better) best = { cols, cellW, picW, namesFit };
    }
    pd.classList.toggle('nopic', best.picW < px(5));
    pd.style.setProperty('--pw', Math.floor(best.cellW) + 'px');
    pd.style.setProperty('--picw', Math.floor(best.picW) + 'px');
  }
}

/* ---------- cheers: emoji rise on the right, text slides across in lanes inside the band above the name ---------- */
// The same cheer can arrive twice (stream push, then inside a later snapshot): ids keep it once.
const cheerSeen = new Set();
const cheerGone = new Set();
const CHEER_MAX_EMOJI = 40, CHEER_MAX_TEXT = 8, CHEER_LANES = 6;
const laneFreeAt = Array(CHEER_LANES).fill(0);
const textQueue = [];
const cheerBox = $('#cheers');
function showCheers(items) {
  if (!state || state.screen.mode !== 'intro') return;
  for (const c of items || []) {
    if (cheerSeen.has(c.id) || cheerGone.has(c.id)) continue;
    cheerSeen.add(c.id);
    if (c.k === 'e') floatEmoji(c.v); else { textQueue.push(c); if (textQueue.length > 20) textQueue.shift(); }
  }
  if (cheerSeen.size > 3000) cheerSeen.clear();
  pumpText();
}
function hideCheers(ids) {
  for (const id of ids || []) {
    if (cheerGone.has(id)) continue;
    cheerGone.add(id);
    const el = cheerBox.querySelector(`[data-id="${id}"]`); if (el) el.remove();
    const q = textQueue.findIndex((c) => c.id === id); if (q >= 0) textQueue.splice(q, 1);
  }
}
function floatEmoji(v) {
  if (cheerBox.childElementCount - cheerBox.querySelectorAll('.ch-t').length >= CHEER_MAX_EMOJI) return;
  const el = document.createElement('span');
  el.className = 'ch-e'; el.textContent = v;
  // emoji rise beside the contestant's photo (or curtain card), never over it: in the margin to its right when there
  // is room, otherwise in the gap between the name and the photo
  const size = Math.min(innerWidth * 0.042, innerHeight * 0.075);
  const ph = document.querySelector('.i-photo, .i-curtain')?.getBoundingClientRect();
  let from = innerWidth * 0.8, to = innerWidth * 0.95 - size;
  // (a curtain card stands on the left: the right side, away from it, stays as it was)
  if (ph && ph.width && ph.left > innerWidth / 2 && !phoneMq.matches) {
    if (innerWidth - ph.right - 8 >= size * 1.2) { from = ph.right + 8; to = innerWidth - size - 4; }
    else { from = Math.max(0, ph.left - size * 2.6); to = ph.left - size * 1.2; }
  }
  el.style.left = (from + Math.random() * Math.max(0, to - from)).toFixed(0) + 'px';
  el.style.setProperty('--dx', (Math.random() * 1.6 - 0.8).toFixed(1) + 'vw');
  el.style.animationDuration = (2.8 + Math.random() * 1.2).toFixed(2) + 's';
  el.addEventListener('animationend', () => el.remove());
  cheerBox.append(el);
}
// text cheers run only inside the band at the top of the intro, so they never cover the contestant's name
function lanes() {
  const band = document.getElementById('band');
  const r = band ? band.getBoundingClientRect() : null;
  const box = r && r.height > 0 ? r : { top: innerHeight * 0.12, height: innerHeight * 0.2 };
  const font = Math.max(16, Math.min(innerWidth * 0.018, innerHeight * 0.032));
  const h = font * 1.45 + innerHeight * 0.006 + 6;
  const n = Math.max(1, Math.min(CHEER_LANES, Math.floor(box.height / h)));
  return { n, top: box.top + (box.height - n * h) / 2, h };
}
function pumpText() {
  while (textQueue.length && cheerBox.querySelectorAll('.ch-t').length < CHEER_MAX_TEXT) {
    const now = Date.now();
    const L = lanes();
    const free = laneFreeAt.slice(0, L.n);
    const lane = free.indexOf(Math.min(...free));
    if (free[lane] > now) { setTimeout(pumpText, free[lane] - now + 20); return; }
    const c = textQueue.shift();
    const el = document.createElement('span');
    el.className = 'ch-t'; el.dataset.id = c.id; el.textContent = c.v; // text only, never markup
    el.style.top = (L.top + lane * L.h).toFixed(0) + 'px';
    el.addEventListener('animationend', () => { el.remove(); pumpText(); });
    cheerBox.append(el);
    // every cheer moves at the same speed (a screen width in 9 s), so a long one never catches a short one in its
    // lane; the next one in this lane starts once this one's tail is on screen plus a gap
    const w = el.offsetWidth, speed = innerWidth / 9000; // px per ms
    if (!reducedMotion()) el.style.animationDuration = ((innerWidth + w) / speed / 1000).toFixed(2) + 's';
    laneFreeAt[lane] = now + (w + innerWidth * 0.06) / speed;
  }
}

/* ---------- which view ---------- */

function draw() {
  const s = state.screen;
  const topic = state.topics.find((t) => t.id === s.topicId) || null;
  const newSig = JSON.stringify([state.event.name, state.voteUrl, JSON.stringify(state.entries?.topics || []), s.topicId, s.mode, s.revealStep, s.intro, topic && topic.status, topic && topic.closesAt, topic && topic.maxVotes, topic && topic.contestants, !topic && state.topics.map((t) => [t.title, t.status, t.closesAt]), s.mode === 'reveal' && [s.podium, s.bonusLabel], s.mode === 'live' && [!!s.bonus, s.bonusLabel]]);
  if (newSig !== sig) {
    sig = newSig;
    const el = $('#stage');
    stopPager();
    let view;
    if (s.mode === 'intro' && s.intro) { el.innerHTML = intro(s.intro); view = 'intro'; }
    else if (!topic) { el.innerHTML = lobby(); view = 'lobby'; }
    else if (s.mode === 'reveal' && topic.status === 'closed') { el.innerHTML = reveal(topic, s); view = 'reveal'; }
    else if (s.mode === 'live') { el.innerHTML = live(topic, s); view = 'live'; }
    else { el.innerHTML = hidden(topic); view = 'hidden'; }
    document.body.dataset.view = view;
    if (s.mode === 'reveal' && s.revealStep === 3 && lastStep !== null && lastStep !== 3) confetti();
    lastStep = s.mode === 'reveal' ? s.revealStep : 0;
    lastVoters = null;
    fitText();
  }
  patch(topic, s);
  hype(s.mode === 'hidden' && !!topic && topic.status === 'open');
}

/* ---------- header ---------- */

function header(topic, right = '') {
  const clock = topic.status === 'open' && topic.closesAt
    ? `<p class="s-clock"><span>ปิดโหวตใน</span><b data-deadline="${topic.closesAt}" data-done="หมดเวลา">${fmtLeft(topic.closesAt - serverNow())}</b></p>` : '';
  return `<header class="s-hd"><div class="s-ttl"><p class="s-event">${esc(state.event.name)}</p><h1 class="s-title">${esc(topic.title)}</h1></div>
    <div class="s-right">${right}${clock}</div></header>`;
}
const statusPill = (topic) => {
  if (topic.status === 'closed') return '<span class="pill">ปิดโหวตแล้ว</span>';
  if (topic.status !== 'open') return '<span class="pill">ยังไม่เปิดโหวต</span>';
  return '';
};

/* ---------- lobby: a big QR and, while a topic takes costume photos, three short steps ---------- */

function lobby() {
  const open = state.topics.filter((t) => t.status === 'open');
  const taking = (state.entries?.topics || []).length > 0;
  return `<div class="lobby${taking ? ' has-howto' : ''}">
    <div class="lb-qr"><img class="qr-big" src="${qrSrc()}" alt="QR สำหรับเข้าโหวต"></div>
    <div class="lb-txt">
      <h1 class="lb-name fit" data-lines="3" data-min=".55">${esc(state.event.name)}</h1>
      <p class="scan">สแกน QR เพื่อเข้าร่วม</p><p class="url">${esc(shortUrl(state.voteUrl))}</p>
      ${open.length ? `<ul class="lb-open">${open.map((t) => `<li>${esc(t.title)}${t.closesAt ? ` · ปิดโหวตใน <b data-deadline="${t.closesAt}" data-done="หมดเวลา">${fmtLeft(t.closesAt - serverNow())}</b>` : ''}</li>`).join('')}</ul>` : ''}
      ${taking ? entryHowTo() : ''}
    </div></div>`;
}

// how to enter the costume contest from the landing page; shown while any topic takes guest photos
function entryHowTo() {
  const ts = state.entries.topics;
  // one topic: its own wording; several: the guest picks a topic first, and each may show photos differently
  const when = ts.length > 1 ? 'เลือกหัวข้อก่อนส่ง'
    : !ts[0].auto ? 'ขึ้น Live Score เมื่อแอดมินอนุมัติ' : ts[0].live ? 'ขึ้น Live Score ทันที' : 'ขึ้น Live Score เมื่อเปิดโหวต';
  // each topic taking photos is its own chip, so two titles never run together
  return `<section class="howto">
    <h2>ส่งประกวดชุด <small>${when}</small></h2>
    <ul class="ht-topics">${ts.map((t) => `<li>${esc(t.title)}</li>`).join('')}</ul>
    <ol class="steps">
      <li><span class="st-n">1</span>${svg('tap')}<b>กด <span class="nw">“ส่งประกวดชุด”</span></b><small>ที่หน้าแรกบนมือถือ หรือที่ตู้ถ่ายรูป</small></li>
      <li><span class="st-n">2</span>${svg('camera')}<b>ยืนเต็มกรอบ กด <span class="nw">“กดถ่าย”</span></b><small>นับถอยหลัง 5 วินาที</small></li>
      <li><span class="st-n">3</span>${svg('pencil')}<b>กรอกชื่อ · แผนก · Concept</b><small>แล้วกด <span class="nw">“ส่งประกวด”</span></small></li>
    </ol>
  </section>`;
}

/* ---------- hidden scores: everyone's box (photo cards up to 12, name tags above), never a count ---------- */

function hidden(topic) {
  const cs = topic.contestants, n = cs.length;
  const tags = n > 12;
  const cols = tags ? (n > 40 ? 5 : 4) : n <= 4 ? n : n <= 6 ? 3 : n <= 8 ? 4 : n <= 10 ? 5 : 6;
  const rows = Math.ceil(n / cols);
  const rule = topic.status === 'open' ? `<span class="pill">เลือกได้ ${topic.maxVotes} คน · ประกาศผลตอนปิดโหวต</span>` : '';
  const nm = (c) => { const p = nameParts(c.name); return `<span class="nm fit" data-lines="${tags ? 2 : 3}"><span class="nm-t">${esc(p.name)}</span>${p.dept ? ` <span class="nm-d">${esc(p.dept)}</span>` : ''}</span>`; };
  const counter = '<div class="counter"><span class="n" id="voters">0</span><span class="t">คนโหวตแล้ว</span></div>';
  const grid = n ? `<div class="c-grid ${tags ? 'tags' : 'cards'}${n <= 3 ? ' few' : ''}" style="--cols:${cols};--rows:${rows}">${cs.map((c) => `<div class="c-card">
      ${pic(c, 'c-pic')}<span class="c-txt">${chip(c)}${nm(c)}</span></div>`).join('')}</div>`
    : '<p class="empty-stage">ยังไม่มีผู้เข้าประกวด</p>';
  const closed = topic.status === 'closed';
  // 13 and more: the counter moves above the QR and the rule into the header, so the names get the whole height
  if (tags) {
    return header(topic, rule + statusPill(topic)) + `<div class="s-body"><div class="s-main dense">${grid}</div>
      ${closed ? `<aside class="qr-panel">${counter}</aside>` : qrPanel(counter)}</div>`;
  }
  return header(topic, statusPill(topic)) + `<div class="s-body"><div class="s-main">
    <div class="h-row">${counter}${rule}</div>
    ${grid}
    </div>${closed ? '' : qrPanel()}</div>`;
}

/* ---------- intro: one contestant at a time while they walk on stage; the admin moves next / back ----------
   Only contestants already introduced are in the snapshot, so the dots for the rest are empty. */

function intro(it) {
  const c = it.shown[it.index];
  const p = nameParts(c.name);
  const dots = Array.from({ length: it.total }, (_, i) => `<li class="${i === it.index ? 'now' : i < it.index ? 'done' : 'next'}"></li>`).join('');
  const where = `คนที่ ${it.index + 1} จาก ${it.total}`;
  const info = (withNo) => `<div class="i-info">
      ${withNo ? `<span class="i-lbl">เบอร์</span><span class="i-no">${esc(c.number)}</span>` : ''}
      <h2 class="i-name fit">${esc(p.name)}</h2>
      ${p.dept ? `<p class="i-dept">${esc(p.dept)}</p>` : ''}
      ${p.concept ? `<p class="i-concept">“${esc(p.concept)}”</p>` : ''}
      <div class="i-prog"><ol class="i-dots" aria-hidden="true">${dots}</ol><span>${where}</span></div>
    </div>`;
  return `<header class="s-hd compact"><div class="s-ttl"><p class="s-event">${esc(state.event.name)}</p><h1 class="s-title">${esc(it.title)}</h1></div>
      <div class="s-right"><span class="pill">แนะนำผู้เข้าประกวด</span></div></header>
    <div class="i-band" id="band" aria-hidden="true"></div>
    <div class="intro ${c.photo ? 'has-photo' : 'no-photo'}" data-i="${it.index}">
      ${c.photo ? `${info(true)}<img class="i-photo" src="${esc(c.photo)}" alt="">`
        : `<div class="i-curtain"><span class="i-lbl">เบอร์</span><span class="i-no">${esc(c.number)}</span></div>${info(false)}`}
    </div>`;
}

/* ---------- live scores: top 3 as cards, everyone else in pages of 8 rows that turn every 6 s ----------
   The page re-sorts from the counts on every update (ties share a place; nobody is placed on 0 points).
   counts are totals (votes + special points); s.bonus has the special points of those who have any, shown apart. */

const PAGE_ROWS = 8, PAGE_MS = 6000;
let rankSig = '', livePage = 0, pageTimer = null, liveList = [], liveMax = 1, liveBonusLabel = '', liveHasBonus = false;
function stopPager() { clearInterval(pageTimer); pageTimer = null; livePage = 0; }

function live(topic, s) {
  rankSig = '';
  const legend = s.bonus ? `<span class="legend"><span><i class="lg-v"></i>โหวต</span><span><i class="lg-b"></i>${esc(s.bonusLabel || 'คะแนนพิเศษ')}</span></span>` : '';
  return header(topic, `${legend}<span class="pill pill-n"><b id="voters">${fmtN(s.voters)}</b> คนโหวตแล้ว</span>${statusPill(topic)}`) + `<div class="live" id="rank"></div>`;
}

function rankList(topic, counts, bonus) {
  const list = topic.contestants.map((c) => ({ ...c, n: counts[c.id] || 0, b: bonus[c.id] || 0 }))
    .sort((a, b) => b.n - a.n || (parseInt(a.number, 10) || 0) - (parseInt(b.number, 10) || 0) || String(a.number).localeCompare(String(b.number)));
  list.forEach((c) => { c.place = c.n ? 1 + list.filter((o) => o.n > c.n).length : 0; });
  return list;
}
const medal = (c) => `<span class="medal m${c.place > 0 && c.place <= 3 ? c.place : 0}">${c.place || '–'}</span>`;
// votes in cyan, special points in striped gold after them
const bar = (c) => `<span class="bar"><i class="bv" style="width:${((c.n - c.b) / liveMax) * 100}%"></i><i class="bb" style="width:${(c.b / liveMax) * 100}%"></i></span>`;
const split = (c) => (c.b ? `<span class="split">โหวต ${fmtN(c.n - c.b)} · ${esc(liveBonusLabel)} ${fmtN(c.b)}</span>` : '');

function topCard(c, i) {
  return `<article class="t-card t${i + 1}${c.place === 1 ? ' lead' : ''}" data-id="${c.id}">
    <div class="t-photo">${pic(c, 't-pic')}${medal(c)}</div>
    <div class="t-name fit">${nameHtml(c)}</div>
    <div class="t-score"><b>${fmtN(c.n)}</b>${split(c) || '<span class="split">คะแนน</span>'}</div>
    ${bar(c)}</article>`;
}
// a row: the name and number on the first line, the department (muted) on its own second line, never squeezed
// beside the name; rows keep the votes/special-points line even when empty, so every bar sits at the same height
function rowHtml(c) {
  const p = nameParts(c.name);
  return `<li data-id="${c.id}"><span class="r-pos">${c.place || '–'}</span>${pic(c, 'r-pic')}
    <span class="r-nm fit" data-box="li"><span class="nm-t">${esc(p.name)}</span> ${chip(c)}${p.dept ? `<span class="nm-d">${esc(p.dept)}</span>` : ''}</span>
    <span class="r-bar">${bar(c)}${split(c) || (liveHasBonus ? '<span class="split" aria-hidden="true">&nbsp;</span>' : '')}</span><span class="r-v">${fmtN(c.n)}</span></li>`;
}

function rankHtml(topic, s) {
  const list = liveList;
  if (!list.length) return '<p class="empty-stage">ยังไม่มีผู้เข้าประกวด</p>';
  if (phoneMq.matches) {
    // phones: the leader as a card, then everyone else in one list that scrolls (no pages)
    return `<div class="lv-top">${topCard(list[0], 0)}</div><ol class="rows all">${list.slice(1).map(rowHtml).join('')}</ol>`;
  }
  const top = list.slice(0, 3), rest = list.slice(3);
  const tops = `<div class="lv-top">${topCard(top[0], 0)}${top.length > 1 ? `<div class="t-pair">${top.slice(1).map((c, i) => topCard(c, i + 1)).join('')}</div>` : ''}</div>`;
  // voting closed: nothing left to scan, so no QR and no "สแกนเพื่อโหวต"
  const closed = topic.status === 'closed';
  if (!rest.length) {
    return tops + (closed ? '<div class="lv-list lv-qr lv-closed"><b>รอประกาศผล</b></div>'
      : `<div class="lv-list lv-qr"><img src="${qrSrc()}" alt="QR สำหรับเข้าโหวต"><b>สแกนเพื่อโหวต</b><span>${esc(shortUrl(state.voteUrl))}</span></div>`);
  }
  return tops + `<div class="lv-list"><div class="pg-h"><b id="pgLabel"></b><span id="pgCount"></span></div>
    <ol class="rows" id="rows"></ol>
    <div class="pg-f"><div class="dots" id="dots"></div><span class="hint" id="pgHint">พลิกหน้าเองทุก 6 วินาที</span>
      ${closed ? '' : `<aside class="mq"><img src="${qrSrc()}" alt="QR สำหรับเข้าโหวต"><span><b>สแกนเพื่อโหวต</b>${esc(shortUrl(state.voteUrl))}</span></aside>`}</div></div>`;
}

// one page of rows 4–11, 12–19, …; the timer keeps running through score updates, so a page always stays 6 s
function drawPage(animate) {
  const ol = $('#rows');
  if (!ol) return;
  const rest = liveList.slice(3);
  const pages = Math.max(1, Math.ceil(rest.length / PAGE_ROWS));
  if (livePage >= pages) livePage = 0;
  const from = livePage * PAGE_ROWS, part = rest.slice(from, from + PAGE_ROWS);
  ol.innerHTML = part.map(rowHtml).join('');
  ol.style.setProperty('--rows', PAGE_ROWS);
  // only rows with points hold a place; rows on 0 points show "–" and are counted apart
  const placed = part.filter((c) => c.place).length, unplaced = part.length - placed;
  const first = from + 4, last = from + 3 + placed;
  $('#pgLabel').textContent = !placed ? `ยังไม่มีคะแนน ${part.length} คน`
    : `อันดับ ${placed === 1 ? first : `${first}–${last}`} จาก ${liveList.length} คน${unplaced ? ` · ยังไม่มีคะแนน ${unplaced} คน` : ''}`;
  $('#pgCount').textContent = pages > 1 ? `หน้า ${livePage + 1}/${pages}` : '';
  $('#dots').innerHTML = pages > 1 ? Array.from({ length: pages }, (_, i) => `<i class="${i === livePage ? 'on' : ''}"></i>`).join('') : '';
  $('#pgHint').hidden = pages < 2;
  if (animate && !reducedMotion()) { ol.classList.remove('turn'); void ol.offsetWidth; ol.classList.add('turn'); }
  fitText(ol);
  if (pages > 1 && !pageTimer) {
    pageTimer = setInterval(() => { if (document.hidden) return; livePage++; drawPage(true); }, PAGE_MS);
  } else if (pages < 2 && pageTimer) { clearInterval(pageTimer); pageTimer = null; }
}

function drawRank(topic, s) {
  const rank = $('#rank');
  liveBonusLabel = s.bonusLabel || 'คะแนนพิเศษ';
  liveList = rankList(topic, s.counts, s.bonus || {});
  liveMax = Math.max(1, liveList[0]?.n || 0);
  liveHasBonus = liveList.some((c) => c.b);
  rank.classList.toggle('phone', phoneMq.matches);
  rank.innerHTML = rankHtml(topic, s);
  drawPage(false);
  fitText(rank);
}
phoneMq.addEventListener?.('change', () => { rankSig = ''; if (state) patch(state.topics.find((t) => t.id === state.screen.topicId), state.screen); });

/* ---------- reveal: a real podium, 3 → 2 → 1; ties stand together on one step ---------- */

function reveal(topic, s) {
  const podium = s.podium || [];
  const size = s.podiumSize ?? 3;
  const label = s.bonusLabel || 'คะแนนพิเศษ';
  const slot = (place) => {
    const shown = podium.find((p) => p.place === place);
    const revealedYet = place > 3 - s.revealStep;
    let inner;
    if (shown) {
      const many = shown.winners.length > 1;
      const person = (w) => `<div class="person">${pic(w, 'pd-pic')}<span class="pname fit" data-lines="3">${nameHtml(w)}</span>
        ${!many && w.bonus ? `<span class="psplit">โหวต ${fmtN(w.votes)} · ${esc(label)} ${fmtN(w.bonus)}</span>` : ''}</div>`;
      inner = `${many ? `<span class="tie">เสมอ ${shown.winners.length} คน</span>` : ''}
        <div class="ppl">${shown.winners.map(person).join('')}</div>
        <span class="pvotes"><b>${fmtN(shown.votes)}</b> คะแนน</span>`;
    } else if (revealedYet || place > size) {
      inner = revealedYet ? '<span class="pd-none">ไม่มีผู้ได้อันดับนี้</span>' : '<span class="q">?</span>';
    } else inner = '<span class="q">?</span>';
    const cls = [`pd p${place}`, shown && shown.winners.length > 1 ? 'many' : '', shown && shown.winners.length > 3 ? 'crowd' : '',
      !revealedYet ? 'waiting' : '', revealedYet && place === 4 - s.revealStep ? 'pop' : ''].filter(Boolean).join(' ');
    return `<div class="${cls}"><div class="pd-top">${inner}</div><div class="pd-step"><span>${place}</span></div></div>`;
  };
  const drum = s.revealStep === 0 ? '<p class="drum">ผลโหวตกำลังจะประกาศ…</p>' : s.revealStep === 3 ? '<p class="drum">ขอแสดงความยินดี 🎉</p>' : '<p class="drum"></p>';
  return header(topic, '<span class="pill">ปิดโหวตแล้ว</span>') + `<div class="reveal">${drum}<div class="podium">${slot(2)}${slot(1)}${slot(3)}</div></div>`;
}

/* ---------- live numbers ---------- */

function patch(topic, s) {
  if (!topic) return;
  const vEl = $('#voters');
  if (vEl && s.voters !== undefined) {
    vEl.textContent = fmtN(s.voters);
    if (lastVoters !== null && s.voters > lastVoters) { vEl.classList.remove('bump'); void vEl.offsetWidth; vEl.classList.add('bump'); }
    lastVoters = s.voters;
  }
  const rank = $('#rank');
  if (rank && s.mode === 'live' && s.counts) {
    const next = JSON.stringify([s.counts, s.bonus || {}, s.bonusLabel || '', phoneMq.matches]);
    if (next !== rankSig) {
      const before = rankSig ? JSON.parse(rankSig)[0] : null;
      rankSig = next;
      drawRank(topic, s);
      // whoever just got a vote pulses once
      if (before) for (const el of rank.querySelectorAll('[data-id]')) if ((s.counts[el.dataset.id] || 0) > (before[el.dataset.id] || 0)) el.classList.add('got');
    }
  }
}

/* hidden scores while voting is open: the boxes swap places every few seconds to the Avengers theme, so the room
   feels the ranking moving without seeing it. The order is random on this page only, never the real counts. */
const HYPE_SRC = '/sounds/avengers.mp3', SHUFFLE_MS = 2600;
let hypeOn = false, hypeEl = null, shuffleT = null, duckUntil = 0;
// the screen's own speaker button: on by default, remembered on this computer, separate from the guest pages'
// speaker (switching sound off on the landing page must not silence the projector). It covers the shuffle music and
// the countdown sounds.
let screenMuted = false;
try { screenMuted = localStorage.getItem('cv_screen_snd_off') === '1'; } catch { /* storage blocked */ }
Bgm.muteWhen(() => screenMuted);
const sndBtn = $('#snd');
function paintSnd() {
  sndBtn.setAttribute('aria-pressed', String(!screenMuted));
  sndBtn.setAttribute('aria-label', screenMuted ? 'เปิดเสียง' : 'ปิดเสียง');
}
paintSnd();
sndBtn.addEventListener('click', () => {
  screenMuted = !screenMuted;
  try { localStorage.setItem('cv_screen_snd_off', screenMuted ? '1' : '0'); } catch { /* storage blocked */ }
  paintSnd();
  if (screenMuted) { hypeEl?.pause(); if (hypeOn) hypeState('muted'); } else hypePlay();
});
function hype(on) {
  if (on === hypeOn) return;
  hypeOn = on;
  clearInterval(shuffleT); shuffleT = null;
  if (on) {
    if (!reducedMotion()) shuffleT = setInterval(shuffleCards, SHUFFLE_MS);
    if (!hypeEl) { hypeEl = new Audio(HYPE_SRC); hypeEl.loop = true; hypeEl.volume = 0.7; hypeEl.preload = 'auto'; }
    hypePlay();
  } else { hypeEl?.pause(); hypeState('off'); }
}
// on the screen: a small "tap for sound" pill while the browser holds the music back
function hypeState(st) {
  document.body.dataset.hype = st;
  let pill = document.getElementById('hypeHint');
  if (st === 'blocked' && !pill) {
    pill = document.createElement('button');
    pill.id = 'hypeHint'; pill.type = 'button'; pill.className = 'hype-hint';
    pill.textContent = '🔇 แตะหน้าจอเพื่อเปิดเสียง';
    document.body.append(pill);
  }
  if (pill) pill.hidden = st !== 'blocked';
}
// browsers play only after a tap or key on the page ("เต็มจอ" or F): try again then
function hypePlay() {
  if (!hypeOn || !hypeEl || !hypeEl.paused || Date.now() < duckUntil || document.hidden) return;
  if (screenMuted) { hypeState('muted'); return; }
  hypeEl.play().then(() => hypeState('playing'), (e) => hypeState(e && e.name === 'NotAllowedError' ? 'blocked' : 'error'));
}
for (const ev of ['click', 'keydown', 'touchend']) document.addEventListener(ev, hypePlay, { passive: true });
document.addEventListener('visibilitychange', () => { if (document.hidden) hypeEl?.pause(); else hypePlay(); });
// the one-minute and time's-up sounds get the room to themselves
document.addEventListener('cv-duck', (e) => {
  duckUntil = Date.now() + (e.detail || 0);
  hypeEl?.pause();
  setTimeout(hypePlay, (e.detail || 0) + 50);
});
// each round a few pairs of boxes clash: both rush to the middle, hit with a 💥, bounce off and land in each other's place
function shuffleCards() {
  const grid = document.querySelector('.c-grid');
  if (!grid || document.hidden) return;
  const cards = [...grid.children].filter((c) => c.classList.contains('c-card'));
  if (cards.length === 1) return soloHype(grid, cards[0]);
  if (cards.length < 2) return;
  const pool = cards.slice();
  for (let i = pool.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [pool[i], pool[j]] = [pool[j], pool[i]]; }
  const pairs = [];
  const want = Math.max(1, Math.min(3, Math.floor(cards.length / 3)));
  while (pairs.length < want && pool.length >= 2) pairs.push([pool.pop(), pool.pop()]);
  const box = grid.getBoundingClientRect();
  for (const [x, y] of pairs) {
    const ra = x.getBoundingClientRect(), rb = y.getBoundingClientRect();
    swapNodes(x, y);
    const na = x.getBoundingClientRect(), nb = y.getBoundingClientRect();
    clash(x, ra, na, rb, -1); clash(y, rb, nb, ra, 1);
    // the burst where they meet
    const fx = document.createElement('span');
    fx.className = 'clash-fx'; fx.textContent = '💥';
    fx.style.left = ((ra.left + ra.width / 2 + rb.left + rb.width / 2) / 2 - box.left) + 'px';
    fx.style.top = ((ra.top + ra.height / 2 + rb.top + rb.height / 2) / 2 - box.top) + 'px';
    grid.append(fx); setTimeout(() => fx.remove(), 1000);
  }
}
// only one contestant: nobody to clash with, so the box powers up on the beat instead (jump, wiggle, glow, sparkles)
function soloHype(grid, card) {
  card.animate([
    { transform: 'none' },
    { transform: 'translateY(-7%) scale(1.07) rotate(-3deg)', offset: 0.25, easing: 'cubic-bezier(.2,.8,.4,1)' },
    { transform: 'translateY(0) scale(.97) rotate(2.5deg)', offset: 0.5 },
    { transform: 'translateY(-3%) scale(1.03) rotate(-1.5deg)', offset: 0.7 },
    { transform: 'none' },
  ], { duration: 1100, easing: 'ease-out' });
  card.classList.remove('solo-glow'); void card.offsetWidth; card.classList.add('solo-glow');
  const box = grid.getBoundingClientRect(), r = card.getBoundingClientRect();
  ['✨', '⭐', '✨'].forEach((ch, i) => {
    const fx = document.createElement('span');
    fx.className = 'solo-fx'; fx.textContent = ch;
    const a = (-60 + i * 60 + (Math.random() * 30 - 15)) * Math.PI / 180; // above the box, fanned out
    fx.style.left = (r.left - box.left + r.width / 2 + Math.sin(a) * r.width * 0.42) + 'px';
    fx.style.top = (r.top - box.top + r.height * 0.32 - Math.cos(a) * r.height * 0.22) + 'px';
    fx.style.animationDelay = (0.12 + i * 0.1) + 's';
    grid.append(fx); setTimeout(() => fx.remove(), 1500);
  });
}
function swapNodes(a, b) {
  const mark = document.createComment('');
  a.replaceWith(mark); b.replaceWith(a); mark.replaceWith(b);
}
// from its old place (from) to its new one (to), by way of the point where it meets the other box (other)
function clash(el, from, to, other, side) {
  const cx = (r) => r.left + r.width / 2, cy = (r) => r.top + r.height / 2;
  const midX = (cx(from) + cx(other)) / 2, midY = (cy(from) + cy(other)) / 2;
  // stop a little short of the middle so the two boxes touch instead of overlapping
  const hitX = midX + (cx(from) - midX) * 0.35 - cx(to), hitY = midY + (cy(from) - midY) * 0.35 - cy(to);
  const sx = cx(from) - cx(to), sy = cy(from) - cy(to);
  const t = (x, y, extra = '') => `translate(${x.toFixed(1)}px,${y.toFixed(1)}px) ${extra}`;
  el.animate([
    { transform: t(sx, sy), zIndex: 3 },
    { transform: t(hitX, hitY, `scale(1.12) rotate(${side * 5}deg)`), zIndex: 3, offset: 0.38, easing: 'cubic-bezier(.6,0,.9,.4)' },
    { transform: t(hitX * 1.15, hitY * 1.15, `scale(.94) rotate(${-side * 8}deg)`), zIndex: 3, offset: 0.48 },
    { transform: t(hitX * 0.9, hitY * 0.9, `scale(1.06) rotate(${side * 4}deg)`), zIndex: 3, offset: 0.56 },
    { transform: 'none', zIndex: 3 },
  ], { duration: 1100, easing: 'cubic-bezier(.3,.9,.4,1.15)' });
}

function confetti() {
  if (reducedMotion()) return;
  const box = $('#confetti');
  const cs = getComputedStyle(document.body);
  const colors = ['--stage-gold', '--stage-bar', '--stage-accent', '--stage-text', '--medal-gold-2'].map((k) => cs.getPropertyValue(k).trim()).filter(Boolean);
  box.innerHTML = Array.from({ length: 140 }, () => {
    const d = 2.5 + Math.random() * 2.5;
    return `<i style="left:${Math.random() * 100}vw;background:${colors[Math.floor(Math.random() * colors.length)]};animation-duration:${d}s;animation-delay:${Math.random() * 1.2}s"></i>`;
  }).join('');
  setTimeout(() => { box.innerHTML = ''; }, 6000);
}

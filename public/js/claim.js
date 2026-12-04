'use strict';
// Claim a vote card from the registration desk QR. Nothing is used up until the guest presses "รับบัตร",
// so link previews in camera or chat apps cannot take the ticket. The card is kept on this phone and can be
// saved as a picture; its QR is the same signed link as a printed card.
Bgm.enable(); // background music carried over from the landing page (no button here; /vote has one)
const CARD_KEY = 'cv_card';
const TOKEN_KEY = 'cv_token'; // shared with the voter page, so "เข้าร่วมกิจกรรม" is already signed in
const ticket = new URLSearchParams(location.search).get('t');
// keep the one-time ticket out of history and of anything shared from this page
if (ticket) history.replaceState(null, '', location.pathname);

const stored = () => { try { return JSON.parse(localStorage.getItem(CARD_KEY) || 'null'); } catch { return null; } };
const keep = (card) => { try { localStorage.setItem(CARD_KEY, JSON.stringify(card)); } catch { /* storage blocked: the picture still works */ } };
// shown like the printed cards: ABCD-EFGH (display only; the code itself and its link stay as they are)
const showCode = (c) => (/^[A-Z0-9]{8}$/.test(String(c)) ? `${c.slice(0, 4)}-${c.slice(4)}` : String(c || ''));
const shortUrl = (u) => String(u || '').replace(/^https?:\/\//, '').replace(/\/+$/, '');
let eventName = '';
const loadEvent = () => api('GET', '/api/state').then((st) => { eventName = st.event.name; const ev = $('#ev'); if (ev) ev.textContent = eventName; }, () => {});

// where the guest is: scan → get the card → save its picture → name and department (on the voting page next)
function stepBar(at) {
  const names = ['สแกน', 'รับบัตร', 'บันทึกรูป', 'ชื่อ+แผนก'];
  return `<ol class="c-steps" aria-label="ขั้นตอน">${names.map((n, i) => `<li class="${i < at ? 'done' : i === at ? 'now' : ''}"${i === at ? ' aria-current="step"' : ''}>
    <i></i><span>${n}${i < at ? ' ✓' : ''}</span></li>`).join('')}</ol>`;
}
const QR_GLYPH = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><path d="M14 14h3v3h-3zM18 18h3v3h-3zM14 20h2M20 14v2"/></svg>';
const SCAN_GLYPH = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 8V5a2 2 0 0 1 2-2h3M16 3h3a2 2 0 0 1 2 2v3M21 16v3a2 2 0 0 1-2 2h-3M8 21H5a2 2 0 0 1-2-2v-3M7 12h10"/></svg>';

// forOther: this phone has its own card already and is claiming one for someone else ("ใช้เครื่องนี้รับบัตรให้อีกคน").
// That card is only shown to be scanned or saved: this phone keeps its own card and sign-in.
function renderStart(err = '', forOther = false) {
  $('#app').dataset.view = 'start';
  $('#app').innerHTML = `
    <p class="ev" id="ev">${esc(eventName)}</p>
    ${forOther ? '' : stepBar(1)}
    <h1>${forOther ? 'รับบัตรให้อีกคน' : 'รับบัตรโหวตของคุณ'}</h1>
    <div class="c-art" aria-hidden="true"><span class="c-art-top"></span><span class="c-art-qr">${QR_GLYPH}</span><span class="c-art-code"></span></div>
    ${forOther ? `<p class="warn">${icon('alert')}<span>บัตรของคุณในเครื่องนี้ยังอยู่ ไม่ถูกแทนที่ · บัตรใบใหม่ให้เจ้าของสแกน QR ด้วยมือถือของเขาเอง</span></p>`
      : '<p class="lead">บัตรนี้ใช้เชียร์และโหวตได้ตลอดงาน · คนละ 1 ใบ</p>'}
    ${err ? `<div class="banner banner-error" role="alert">${icon('alert')}<span>${esc(err)}</span></div>` : ''}
    <button class="btn btn-primary btn-big" id="claim">${forOther ? 'รับบัตรให้อีกคน' : 'รับบัตร'}</button>
    <p class="note">ยังไม่ใช้สิทธิ์จนกว่าจะกดปุ่มนี้</p>
    ${forOther ? '<button class="btn btn-ghost btn-sm" id="mine">กลับไปบัตรของฉัน</button>' : ''}`;
  $('#claim').addEventListener('click', (e) => busy(e.currentTarget, () => claim(forOther)));
  $('#mine')?.addEventListener('click', backToMine);
}

/* This phone has no stored card but is already signed in (a printed or emailed card, or a typed code): scanning the
 * desk QR here is most likely for a friend, so claiming never replaces that sign-in silently. The main action claims
 * for someone else (nothing stored); switching this phone to the new card needs a second, explicit confirmation. */
let joinedMe = null; // GET /api/me of this phone's own session, when it has one and no stored card
const lastFour = (c) => { const k = codeKey(c); return k.length > 4 ? `••••-${k.slice(-4)}` : showCode(k); };
function renderJoined(err = '') {
  const me = joinedMe;
  const who = me.profile?.name || me.fixedName || '';
  $('#app').dataset.view = 'joined';
  $('#app').innerHTML = `
    <p class="ev" id="ev">${esc(eventName)}</p>
    <h1>เครื่องนี้เข้าร่วมงานแล้ว</h1>
    <div class="c-who" role="status">${icon('check')}<span>ใช้บัตร <b class="c-who-code">${esc(lastFour(me.label))}</b>${who ? ` · <b>${esc(who)}</b>` : ''} อยู่</span></div>
    <p class="lead">จะรับบัตรใบใหม่ให้เพื่อน? กดปุ่มด้านล่าง บัตรของคุณในเครื่องนี้ยังอยู่ ไม่ถูกแทนที่</p>
    ${err ? `<div class="banner banner-error" role="alert">${icon('alert')}<span>${esc(err)}</span></div>` : ''}
    <button class="btn btn-primary btn-big" id="claim">รับบัตรให้อีกคน</button>
    <p class="note">ยังไม่ใช้สิทธิ์จนกว่าจะกดปุ่มนี้</p>
    <a class="btn btn-ghost btn-sm" href="/vote">${icon('chevronLeft')}กลับไปหน้าโหวต</a>
    <div class="c-switch">
      <button class="btn btn-ghost btn-sm" id="switch" aria-expanded="false" aria-controls="switch-box">ใช้บัตรใบใหม่นี้กับเครื่องนี้แทน</button>
      <div class="c-switch-box" id="switch-box" hidden>
        <p class="warn">${icon('alert')}<span>เครื่องนี้จะออกจากบัตร <span class="c-nowrap">${esc(lastFour(me.label))}</span> และใช้บัตรใบใหม่แทน · โหวตที่ส่งไปแล้วยังนับอยู่ แต่จะไม่เห็นในเครื่องนี้ และต้องกรอกชื่อกับแผนกใหม่</span></p>
        <button class="btn btn-danger btn-big" id="switch-go">ยืนยัน ใช้บัตรใบใหม่กับเครื่องนี้</button>
        <button class="btn btn-ghost btn-sm" id="switch-no">ยกเลิก</button>
      </div>
    </div>`;
  $('#claim').addEventListener('click', (e) => busy(e.currentTarget, () => claim(true)));
  const sw = $('#switch'), box = $('#switch-box');
  sw.addEventListener('click', () => { box.hidden = false; sw.hidden = true; sw.setAttribute('aria-expanded', 'true'); $('#switch-go').focus(); });
  $('#switch-no').addEventListener('click', () => { box.hidden = true; sw.hidden = false; sw.setAttribute('aria-expanded', 'false'); sw.focus(); });
  $('#switch-go').addEventListener('click', (e) => busy(e.currentTarget, () => claim(false)));
}

// "กลับไปบัตรของฉัน": the stored card, or (signed in without one) the voting page
function backToMine() {
  const have = stored();
  if (have) renderCard(have);
  else if (joinedMe) location.href = '/vote';
  else renderStart();
}
const mineBtn = (cls) => (stored() || joinedMe
  ? `<button class="btn ${cls}" id="mine">${icon('chevronLeft')}${stored() ? 'กลับไปบัตรของฉัน' : 'กลับไปหน้าโหวต'}</button>` : '');

// the desk QR was used already, ran out, or was never scanned: send the guest back to the desk
// (a phone with its own card, or signed in, gets a way back to it instead of the ask-staff line)
function renderExpired(msg) {
  const mine = mineBtn('btn-primary btn-big');
  $('#app').dataset.view = 'expired';
  $('#app').innerHTML = `
    <p class="ev" id="ev">${esc(eventName)}</p>
    <h1>QR นี้ใช้ไม่ได้แล้ว</h1>
    <div class="banner banner-error" role="alert">${icon('alert')}<span>${esc(msg)}</span></div>
    <div class="c-art c-art-scan" aria-hidden="true"><span class="c-art-qr">${SCAN_GLYPH}</span><span class="c-art-code"></span></div>
    <p class="c-next"><b>สแกน QR ใหม่บนจอที่โต๊ะลงทะเบียน</b><span>แล้วกด “รับบัตร” ทันที</span></p>
    ${mine ? mine : '<p class="c-paper">สแกนไม่ได้? แจ้งเจ้าหน้าที่ เจ้าหน้าที่รับบัตรให้ด้วยมือถือของเจ้าหน้าที่ได้</p>'}`;
  $('#mine')?.addEventListener('click', backToMine);
}

let ticketUsed = false; // the desk ticket on this page was claimed (or refused as used): no more claims from it
async function claim(forOther = false) {
  try {
    const r = await api('POST', '/api/desk/claim', { t: ticket });
    ticketUsed = true;
    const card = { eventName: r.eventName, code: r.code, qr: r.qr, link: r.link, voteUrl: r.link.split('?')[0] };
    // someone else's card: never stored here, and this phone's own sign-in stays (the new session goes unused)
    if (forOther) return renderOther(card);
    keep(card);
    try { localStorage.setItem(TOKEN_KEY, r.token); } catch { /* storage blocked */ }
    renderCard(card, true);
  } catch (e) {
    if (e.status === 410) { ticketUsed = true; renderExpired(e.message); } else if (joinedMe && !stored()) renderJoined(e.message); else renderStart(e.message, forOther);
  }
}

const ticketHtml = (card) => `<div class="ticket" id="ticket">
      <div class="t-head"><b>บัตรโหวต</b><span>${esc(card.eventName)}</span></div>
      <div class="t-body">
        <span class="t-qr" role="img" aria-label="QR บัตรโหวต">${card.qr}</span>
        <span class="t-lbl">รหัส</span>
        <span class="t-code">${esc(showCode(card.code))}</span>
      </div>
      <div class="t-stub">สแกน QR หรือเข้า ${esc(shortUrl(card.voteUrl))} แล้วกรอกรหัส</div>
    </div>`;

// a card claimed for someone else: they scan it with their own phone, or it is saved and sent to them alone
function renderOther(card) {
  $('#app').dataset.view = 'other';
  $('#app').innerHTML = `
    <p class="ev" id="ev">${esc(card.eventName)}</p>
    <h1>บัตรของอีกคน</h1>
    ${ticketHtml(card)}
    <p class="warn">${icon('alert')}<span>ให้เจ้าของบัตรสแกน QR นี้ด้วยมือถือของเขา หรือบันทึกรูปแล้วส่งให้เขาคนเดียว · บัตรนี้ไม่ได้เก็บไว้ในเครื่องนี้</span></p>
    <div class="actions">
      <button class="btn btn-big btn-gold" id="save">${icon('download')}บันทึกรูปบัตรใบนี้</button>
      <div class="banner banner-error" id="save-err" role="alert" hidden>${icon('alert')}<span>บันทึกรูปไม่ได้ในเบราว์เซอร์นี้ แคปหน้าจอบัตรด้านบนแทนได้</span></div>
      ${mineBtn('btn-primary btn-big')}
      <p class="note">ออกจากหน้านี้แล้วจะเปิดบัตรใบนี้อีกไม่ได้</p>
    </div>`;
  $('#save').addEventListener('click', (e) => busy(e.currentTarget, async () => {
    try { await saveImage(card); $('#save-err').hidden = true; } catch { $('#save-err').hidden = false; }
  }));
  $('#mine')?.addEventListener('click', backToMine);
}

function renderCard(card, fresh = false) {
  $('#app').dataset.view = 'card';
  $('#app').innerHTML = `
    ${stepBar(card.saved ? 3 : 2)}
    <h1>${fresh ? 'ได้บัตรแล้ว 🎉' : 'บัตรโหวตของคุณ'}</h1>
    ${S_lost ? `<div class="banner banner-warning" role="status">${icon('alert')}<span>${esc(S_lost)}</span></div>` : ''}
    ${ticketHtml(card).replace('aria-label="QR บัตรโหวต"', 'aria-label="QR บัตรโหวตของคุณ"').replace('>รหัส<', '>รหัสของคุณ<')}
    <p class="warn">${icon('alert')}<span>รูปนี้คือสิทธิ์โหวตของคุณ อย่าโพสต์หรือส่งต่อ</span></p>
    <div class="actions">
      <button class="btn btn-big btn-gold${card.saved ? ' saved' : ''}" id="save">${card.saved ? `${icon('check')}บันทึกรูปแล้ว · บันทึกอีกครั้ง` : `${icon('download')}บันทึกรูปบัตร`}</button>
      <div class="banner banner-error" id="save-err" role="alert" hidden>${icon('alert')}<span>บันทึกรูปไม่ได้ในเบราว์เซอร์นี้ แคปหน้าจอบัตรด้านบนเก็บไว้แทนได้ ใช้ได้เหมือนกัน</span></div>
      <a class="btn btn-primary btn-big" href="${esc(joinHref(card))}">เข้าร่วมกิจกรรม${icon('chevronRight')}</a>
      <p class="note">ถัดไปที่หน้าโหวต: กรอกชื่อและแผนกครั้งเดียว แล้วเริ่มโหวตได้</p>
    </div>
    <p class="hint">เปลี่ยนเครื่องหรือล้างเบราว์เซอร์? เปิดหน้าโหวตแล้วกด “ใช้รูปบัตรที่บันทึกไว้”</p>
    ${ticket && !fresh && !ticketUsed ? `<button class="btn btn-ghost btn-sm" id="again">ใช้เครื่องนี้รับบัตรให้อีกคน</button>` : ''}`;
  $('#save').addEventListener('click', (e) => busy(e.currentTarget, async () => {
    const box = $('#save-err');
    try {
      const done = await saveImage(card); box.hidden = true;
      if (done && !card.saved) { card.saved = true; keep(card); renderCard(card, fresh); }
    } catch {
      // stays on the page: the screenshot is always a way out
      box.hidden = false;
    }
  }));
  const again = $('#again');
  if (again) again.addEventListener('click', () => renderStart('', true));
}

/* ---------- card as a picture (drawn by cardimage.js, the same picture as the admin's ZIP of cards) ---------- */

async function saveImage(card) {
  const blob = await CardImage.toPng(await CardImage.draw(card));
  const name = `บัตรโหวต-${showCode(card.code)}.png`;
  const file = new File([blob], name, { type: 'image/png' });
  // iPhone: the share sheet has "Save Image" (a download would land in Files); Android and computers: a normal
  // download, because Android's share sheet usually has no "save to gallery"
  const ios = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (ios && navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: 'บัตรโหวต' }); return true; } catch (e) { if (e.name === 'AbortError') return false; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  toast('บันทึกรูปบัตรแล้ว');
  return true;
}

/* A stored card whose code was deleted, or whose sign-in ended: checked with this phone's own session only (no join
 * attempt here, so nothing counts against the room's shared typed-code limit). When this phone is not signed in
 * with the card, "เข้าร่วมกิจกรรม" opens the card's own signed link: the voting page joins with it, or says the card
 * was cancelled and forgets it. */
let S_lost = '';      // shown on the card when its sign-in has ended
let signedIn = null;  // null: not checked yet · true: signed in with this card · false: not (or another card)
const codeKey = (c) => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
// the card's own signed link, on this address (the printed link may carry the LAN or the public address)
function joinHref(card) {
  if (signedIn !== false || !card.link) return '/vote';
  try {
    const u = new URL(card.link, location.href), c = u.searchParams.get('c'), sg = u.searchParams.get('s');
    return c ? `/vote?c=${encodeURIComponent(c)}${sg ? '&s=' + encodeURIComponent(sg) : ''}` : '/vote';
  } catch { return '/vote'; }
}
async function checkCard(card) {
  const token = (() => { try { return localStorage.getItem(TOKEN_KEY); } catch { return null; } })();
  let me = null;
  if (token) {
    try { me = await api('GET', '/api/me', undefined, { 'X-Voter-Token': token }); } catch (e) {
      if (e.status !== 401) return; // offline or busy: leave the card as it is
      S_lost = 'เครื่องนี้ออกจากระบบแล้ว กด “เข้าร่วมกิจกรรม” เพื่อเข้าใหม่ด้วยบัตรนี้ ถ้าบัตรถูกยกเลิก ระบบจะแจ้ง';
    }
  }
  signedIn = !!me && codeKey(me.label) === codeKey(card.code);
  if (!signedIn && $('#app').dataset.view === 'card') renderCard(card); // still on this card: point the button at it
}

// a ticket on a phone with no stored card: check its own sign-in first, so a signed-in phone is never switched silently
async function startClaim() {
  const token = (() => { try { return localStorage.getItem(TOKEN_KEY); } catch { return null; } })();
  if (token) {
    $('#app').innerHTML = '<div class="center-state"><div class="spinner" role="img" aria-label="กำลังโหลด"></div></div>';
    try {
      const me = await api('GET', '/api/me', undefined, { 'X-Voter-Token': token });
      if (me && me.label) joinedMe = me;
    } catch { /* signed out (401) or offline: the plain start below */ }
  }
  if (joinedMe) renderJoined(); else renderStart();
}

const have = stored();
if (have) { renderCard(have); checkCard(have); }
else if (ticket) { startClaim(); loadEvent(); }
else { renderExpired('ไม่พบ QR ที่สแกน สแกน QR ที่จุดลงทะเบียนอีกครั้ง'); loadEvent(); }

'use strict';
// Registration desk: shows a one-time ticket QR (never a vote code). The guest presses "รับบัตร" on their own
// phone; the server then makes their code and the ticket dies, so the next poll shows a new QR.
// An unclaimed ticket expires on the server and is replaced the same way.
// The page is drawn once; each poll only swaps the QR picture, the count and the time left, so nothing flickers.
const POLL_MS = 1500;
const DONE_MS = 1800; // how long "รับบัตรแล้ว" stays before the next QR
const TICKET_MS = 60 * 1000; // the server's ticket life, for the countdown bar
let last = null; let busyPoll = false; let showingDone = false; let framed = false;
let expiresAt = 0; let shownQr = '';

async function poll(skip = false) {
  if (busyPoll && !skip) return;
  busyPoll = true;
  try {
    const d = await api('POST', '/api/admin/desk', skip ? { skip: true } : {});
    expiresAt = Date.now() + (Number(d.expiresIn) || 0);
    if (!framed) drawFrame(d);
    if (last && d.handed > last.handed) showDone(d);
    update(d);
    last = d;
  } catch (e) {
    drawError(e);
    last = null;
  } finally { busyPoll = false; }
}

function drawFrame(d) {
  framed = true; shownQr = '';
  $('#app').innerHTML = `
    <header class="d-top"><p class="d-event"><span id="ev"></span> · จุดลงทะเบียน</p><h1 class="d-title">รับบัตรโหวตที่นี่</h1></header>
    <div class="d-main">
      <div class="d-qrcol">
        <div class="d-qr" id="qr" role="img" aria-label="QR รับบัตรโหวต"></div>
        <div class="d-timer"><div class="d-bar" aria-hidden="true"><i id="bar"></i></div><p id="left" aria-live="off"></p></div>
      </div>
      <ol class="d-steps">
        <li><span class="d-n">1</span><div><b>สแกน QR นี้</b><small>ด้วยกล้องมือถือ แล้วแตะลิงก์</small></div></li>
        <li><span class="d-n">2</span><div><b>กด <span class="d-pill">รับบัตร</span></b><small>บนมือถือของคุณ · คนละ 1 ใบ</small></div></li>
        <li><span class="d-n">3</span><div><b>กด “บันทึกรูปบัตร”</b><small>เก็บไว้ แล้วกด “เข้าร่วมกิจกรรม” · กรอกชื่อและแผนก</small></div></li>
      </ol>
      <p class="d-mini">สแกน → กด <b>รับบัตร</b> → บันทึกรูปบัตร</p>
    </div>
    <footer class="d-staff" aria-label="สำหรับเจ้าหน้าที่">
      <span class="d-tag">เจ้าหน้าที่</span>
      <span class="d-count">รับบัตรแล้ว <b id="handed">0</b> คน</span>
      <span class="d-note">สแกนไม่ได้ → ใช้มือถือเจ้าหน้าที่ กด “รับบัตรให้อีกคน”</span>
      <button class="btn d-skip" id="skip" type="button">${icon('refresh')}เปลี่ยน QR</button>
    </footer>
    <div class="d-done" id="done" role="status" hidden></div>`;
  $('#skip').addEventListener('click', (e) => busy(e.currentTarget, () => poll(true)));
}

function update(d) {
  $('#ev').textContent = d.eventName;
  $('#handed').textContent = d.handed.toLocaleString('th-TH');
  if (d.qr !== shownQr) { $('#qr').innerHTML = d.qr; shownQr = d.qr; }
  tick();
}

// the bar empties as the minute runs out; then the server hands out a new ticket on the next poll
function tick() {
  const bar = $('#bar'); if (!bar) return;
  const left = Math.max(0, expiresAt - Date.now());
  bar.style.width = (Math.min(1, left / TICKET_MS) * 100).toFixed(1) + '%';
  bar.classList.toggle('low', left < 10000);
  const s = Math.ceil(left / 1000);
  $('#left').textContent = `QR ใหม่ใน ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')} · ใช้ได้คนเดียว`;
}
setInterval(tick, 250);

function showDone(next) {
  showingDone = true;
  const box = $('#done');
  box.innerHTML = `<span class="big">${icon('check')}</span><h2>รับบัตรแล้ว</h2><p>เชิญคนถัดไป</p><small>คนที่ ${next.handed.toLocaleString('th-TH')}</small>`;
  box.hidden = false;
  setTimeout(() => { showingDone = false; box.hidden = true; }, DONE_MS);
}

function drawError(e) {
  framed = false;
  const login = e.status === 401;
  $('#app').innerHTML = `<div class="d-err">
    <div class="banner ${login ? 'banner-warning' : 'banner-error'}" role="alert">${icon('alert')}<span>${login
      // "แอดมิน" is not in the browser's Thai word list: keep it whole so it never breaks as "แอ|ดมิน"
      ? 'ต้องเข้าสู่ระบบ<span class="nw">แอดมิน</span>ก่อน เปิดหน้า<span class="nw">แอดมิน</span>ในเครื่องนี้ แล้วกลับมาที่หน้านี้'
      : esc(e.message)}</span></div>
    <a class="btn btn-primary" href="/admin">ไปหน้าแอดมิน</a></div>`;
}

// keep a tablet's screen on while the desk is open
async function keepAwake() { try { await navigator.wakeLock?.request('screen'); } catch { /* not supported or denied */ } }
document.addEventListener('visibilitychange', () => { if (!document.hidden) { keepAwake(); poll(); } });
keepAwake();
poll();
setInterval(() => { if (!document.hidden) poll(); }, POLL_MS);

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

function renderStart(err = '') {
  $('#app').innerHTML = `
    <p class="ev" id="ev">${esc(eventName)}</p>
    ${stepBar(1)}
    <h1>รับบัตรโหวตของคุณ</h1>
    <div class="c-art" aria-hidden="true"><span class="c-art-top"></span><span class="c-art-qr">${QR_GLYPH}</span><span class="c-art-code"></span></div>
    <p class="lead">บัตรนี้ใช้เชียร์และโหวตได้ตลอดงาน · คนละ 1 ใบ</p>
    ${err ? `<div class="banner banner-error" role="alert">${icon('alert')}<span>${esc(err)}</span></div>` : ''}
    <button class="btn btn-primary btn-big" id="claim">รับบัตร</button>
    <p class="note">ยังไม่ใช้สิทธิ์จนกว่าจะกดปุ่มนี้</p>`;
  $('#claim').addEventListener('click', (e) => busy(e.currentTarget, claim));
}

// the desk QR was used already, ran out, or was never scanned: send the guest back to the desk
function renderExpired(msg) {
  $('#app').innerHTML = `
    <p class="ev" id="ev">${esc(eventName)}</p>
    <h1>QR นี้ใช้ไม่ได้แล้ว</h1>
    <div class="banner banner-error" role="alert">${icon('alert')}<span>${esc(msg)}</span></div>
    <div class="c-art c-art-scan" aria-hidden="true"><span class="c-art-qr">${SCAN_GLYPH}</span><span class="c-art-code"></span></div>
    <p class="c-next"><b>สแกน QR ใหม่บนจอที่โต๊ะลงทะเบียน</b><span>แล้วกด “รับบัตร” ทันที</span></p>
    <p class="c-paper">สแกนไม่ได้? ขอบัตรกระดาษจากเจ้าหน้าที่</p>`;
}

async function claim() {
  try {
    const r = await api('POST', '/api/desk/claim', { t: ticket });
    const card = { eventName: r.eventName, code: r.code, qr: r.qr, link: r.link, voteUrl: r.link.split('?')[0] };
    keep(card);
    try { localStorage.setItem(TOKEN_KEY, r.token); } catch { /* storage blocked */ }
    renderCard(card, true);
  } catch (e) {
    if (e.status === 410) renderExpired(e.message); else renderStart(e.message);
  }
}

function renderCard(card, fresh = false) {
  $('#app').innerHTML = `
    ${stepBar(card.saved ? 3 : 2)}
    <h1>${fresh ? 'ได้บัตรแล้ว 🎉' : 'บัตรโหวตของคุณ'}</h1>
    <div class="ticket" id="ticket">
      <div class="t-head"><b>บัตรโหวต</b><span>${esc(card.eventName)}</span></div>
      <div class="t-body">
        <span class="t-qr" role="img" aria-label="QR บัตรโหวตของคุณ">${card.qr}</span>
        <span class="t-lbl">รหัสของคุณ</span>
        <span class="t-code">${esc(showCode(card.code))}</span>
      </div>
      <div class="t-stub">สแกน QR หรือเข้า ${esc(shortUrl(card.voteUrl))} แล้วกรอกรหัส</div>
    </div>
    <p class="warn">${icon('alert')}<span>รูปนี้คือสิทธิ์โหวตของคุณ อย่าโพสต์หรือส่งต่อ</span></p>
    <div class="actions">
      <button class="btn btn-big btn-gold${card.saved ? ' saved' : ''}" id="save">${card.saved ? `${icon('check')}บันทึกรูปแล้ว · บันทึกอีกครั้ง` : `${icon('download')}บันทึกรูปบัตร`}</button>
      <div class="banner banner-error" id="save-err" role="alert" hidden>${icon('alert')}<span>บันทึกรูปไม่ได้ในเบราว์เซอร์นี้ แคปหน้าจอบัตรด้านบนเก็บไว้แทนได้ ใช้ได้เหมือนกัน</span></div>
      <a class="btn btn-primary btn-big" href="/vote">เข้าร่วมกิจกรรม${icon('chevronRight')}</a>
      <p class="note">ถัดไปที่หน้าโหวต: กรอกชื่อและแผนกครั้งเดียว แล้วเริ่มโหวตได้</p>
    </div>
    <p class="hint">เปลี่ยนเครื่องหรือล้างเบราว์เซอร์? เปิดหน้าโหวตแล้วเลือก “เปิดจากรูปบัตรที่บันทึกไว้”</p>
    ${ticket && !fresh ? `<button class="btn btn-ghost btn-sm" id="again">ใช้เครื่องนี้รับบัตรให้อีกคน</button>` : ''}`;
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
  if (again) again.addEventListener('click', () => renderStart());
}

/* ---------- card as a picture ---------- */

function loadSvg(svg) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = reject;
    img.src = url;
  });
}

// wrap Thai text by measured width (Intl.Segmenter splits Thai into words where supported)
function wrap(ctx, text, max) {
  const seg = typeof Intl.Segmenter === 'function' ? [...new Intl.Segmenter('th', { granularity: 'word' }).segment(text)].map((x) => x.segment) : text.split(/(\s+)/);
  const lines = []; let line = '';
  for (const w of seg) {
    if (ctx.measureText(line + w).width > max && line) { lines.push(line.trim()); line = w; } else line += w;
  }
  if (line.trim()) lines.push(line.trim());
  return lines;
}

// the picture looks like the ticket on screen: theme colours come from the page's tokens
async function saveImage(card) {
  const css = getComputedStyle(document.documentElement);
  const tok = (k) => css.getPropertyValue(k).trim();
  const W = 1080, H = 1500, P = 72;
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const ctx = c.getContext('2d');
  await loadFonts(['700 56px Anuphan', '400 36px Anuphan', '400 30px Anuphan']);
  const MAXW = W - 4 * P; // every line is also squeezed to fit, so nothing runs off the card whatever the font
  ctx.fillStyle = tok('--curtain-1'); ctx.fillRect(0, 0, W, H);
  const x = P, y0 = P, w = W - 2 * P, h = H - 2 * P, R = 44;
  ctx.save(); ctx.beginPath(); ctx.roundRect(x, y0, w, h, R); ctx.clip();
  ctx.fillStyle = tok('--color-surface'); ctx.fillRect(x, y0, w, h);
  // header band
  const HB = 230;
  ctx.fillStyle = tok('--color-primary'); ctx.fillRect(x, y0, w, HB);
  ctx.restore();
  ctx.textAlign = 'center'; ctx.fillStyle = tok('--color-primary-fg');
  ctx.font = '700 56px Anuphan'; ctx.fillText('บัตรโหวต', W / 2, y0 + 92, MAXW);
  ctx.font = '400 36px Anuphan';
  let y = y0 + 150;
  for (const l of wrap(ctx, card.eventName, MAXW).slice(0, 2)) { ctx.fillText(l, W / 2, y, MAXW); y += 46; }
  const qr = await loadSvg(card.qr);
  const Q = 600; ctx.imageSmoothingEnabled = false;
  const qy = y0 + HB + 60;
  ctx.drawImage(qr, (W - Q) / 2, qy, Q, Q);
  ctx.fillStyle = tok('--color-text-muted'); ctx.font = '400 34px Anuphan';
  ctx.fillText('รหัสของคุณ', W / 2, qy + Q + 70, MAXW);
  ctx.fillStyle = tok('--color-text'); ctx.font = '700 100px ui-monospace, Menlo, monospace';
  ctx.fillText(showCode(card.code), W / 2, qy + Q + 180, MAXW);
  // perforation with notches
  const py = qy + Q + 250;
  ctx.strokeStyle = tok('--color-border-strong'); ctx.lineWidth = 3; ctx.setLineDash([16, 12]);
  ctx.beginPath(); ctx.moveTo(x + 50, py); ctx.lineTo(x + w - 50, py); ctx.stroke(); ctx.setLineDash([]);
  ctx.fillStyle = tok('--curtain-1');
  for (const cx of [x, x + w]) { ctx.beginPath(); ctx.arc(cx, py, 28, 0, Math.PI * 2); ctx.fill(); }
  ctx.fillStyle = tok('--color-text-muted'); ctx.font = '400 30px Anuphan';
  let y2 = py + 70;
  for (const l of wrap(ctx, `สแกน QR หรือเข้า ${shortUrl(card.voteUrl)} แล้วกรอกรหัส · อย่าโพสต์หรือส่งต่อ`, MAXW)) { ctx.fillText(l, W / 2, y2, MAXW); y2 += 44; }
  const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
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

const have = stored();
if (have) renderCard(have);
else if (ticket) { renderStart(); loadEvent(); }
else { renderExpired('ไม่พบ QR ที่สแกน สแกน QR ที่จุดลงทะเบียนอีกครั้ง'); loadEvent(); }

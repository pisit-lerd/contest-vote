'use strict';
// Printable code cards (A4, 21 per sheet). Each QR carries the code plus a signature, so scanning skips typing.
let data;
const PER_PAGE = 21;
// 8-letter codes are printed as ABCD-EFGH so they are easier to read and type
const fmtCode = (c) => (c.length === 8 ? c.slice(0, 4) + '-' + c.slice(4) : c);
const shortUrl = (u) => String(u || '').replace(/^https?:\/\//, '').replace(/\/+$/, '');

async function load() {
  try {
    data = await api('GET', '/api/admin/codes?qr=1');
    draw();
  } catch (e) {
    $('#msg').innerHTML = `<div class="center-state"><div class="banner banner-error">${icon('alert')}<span>${esc(e.status === 401 ? 'ต้องเข้าสู่ระบบแอดมินก่อน แล้วเปิดหน้านี้จากแท็บ “ตั้งค่างาน”' : e.message)}</span></div></div>`;
  }
}
function card(c) {
  return `<div class="ticket">${c.qr}<div class="t-txt">
    <span class="ev">${esc(data.eventName)}</span>
    <span class="lbl">รหัสโหวต · คนละ 1 ใบ</span>
    <span class="code">${esc(fmtCode(c.code))}</span>
    <span class="how">สแกน QR หรือเข้า</span><span class="url">${esc(shortUrl(data.voteUrl))}</span>
    <span class="dont">อย่าโพสต์หรือส่งต่อ</span></div><i class="cm" aria-hidden="true"></i></div>`;
}
function draw() {
  const list = data.codes.filter((c) => !$('#unused').checked || !c.used);
  const pages = Math.ceil(list.length / PER_PAGE);
  $('#title').textContent = `บัตรรหัสโหวต · ${list.length} ใบ · ${pages} แผ่น A4`;
  $('#print').disabled = !list.length;
  const out = [];
  for (let p = 0; p < pages; p++) out.push(`<section class="page">${list.slice(p * PER_PAGE, (p + 1) * PER_PAGE).map(card).join('')}</section>`);
  $('#sheet').innerHTML = out.length ? out.join('')
    : '<p class="muted empty">ไม่มีรหัสให้พิมพ์ สร้างรหัสได้ที่หน้าแอดมิน แท็บ “ตั้งค่างาน”</p>';
}
$('#unused').addEventListener('change', draw);
$('#print').addEventListener('click', () => print());
load();

'use strict';
/* Admin: one ZIP with a PNG of every printed vote card (card-001.png …) and index.csv, for sending each person
 * their own card privately (for example in a chat app) instead of paper or the registration desk.
 * The pictures are drawn in this browser by cardimage.js from GET /api/admin/codes?qr=1 (the same signed QR as the
 * printed cards); nothing new is asked of the server.
 * The ZIP writer below has no library: entries are stored as they are (PNG is compressed already), with CRC-32,
 * UTF-8 names, local headers, a central directory and the end record. The pure parts also load in node for tests. */
const CardZip = (() => {
  /* ---------- ZIP (store only) ---------- */
  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c >>> 0;
    }
    return t;
  })();
  function crc32(bytes) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }
  // MS-DOS time and date of the files (local time, 2-second steps, from 1980)
  function dosTime(d) {
    const y = Math.max(1980, d.getFullYear());
    return { time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1), date: ((y - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate() };
  }
  const enc = new TextEncoder();

  /** files: [{ name, data: Uint8Array }] → array of Uint8Array parts (join them, or hand them to a Blob as they are) */
  function zip(files, when = new Date()) {
    const { time, date } = dosTime(when);
    const parts = [], central = [];
    let offset = 0;
    if (files.length > 0xFFFF) throw new Error('too many files for a ZIP without ZIP64');
    for (const f of files) {
      const name = enc.encode(f.name), data = f.data, crc = crc32(data);
      if (offset + 30 + name.length + data.length > 0xFFFFFFFF) throw new Error('ZIP larger than 4 GB');
      const lh = new DataView(new ArrayBuffer(30));
      lh.setUint32(0, 0x04034B50, true); // local file header
      lh.setUint16(4, 20, true);         // version needed (2.0)
      lh.setUint16(6, 0x0800, true);     // bit 11: the name is UTF-8
      lh.setUint16(8, 0, true);          // method: stored
      lh.setUint16(10, time, true); lh.setUint16(12, date, true);
      lh.setUint32(14, crc, true);
      lh.setUint32(18, data.length, true); lh.setUint32(22, data.length, true);
      lh.setUint16(26, name.length, true); lh.setUint16(28, 0, true);
      const ch = new DataView(new ArrayBuffer(46));
      ch.setUint32(0, 0x02014B50, true); // central directory header
      ch.setUint16(4, 20, true); ch.setUint16(6, 20, true);
      ch.setUint16(8, 0x0800, true); ch.setUint16(10, 0, true);
      ch.setUint16(12, time, true); ch.setUint16(14, date, true);
      ch.setUint32(16, crc, true);
      ch.setUint32(20, data.length, true); ch.setUint32(24, data.length, true);
      ch.setUint16(28, name.length, true); // extra, comment, disk, internal attributes: 0
      ch.setUint32(38, 0, true);           // external attributes
      ch.setUint32(42, offset, true);      // where the local header starts
      parts.push(new Uint8Array(lh.buffer), name, data);
      central.push(new Uint8Array(ch.buffer), name);
      offset += 30 + name.length + data.length;
    }
    const cdSize = central.reduce((n, p) => n + p.length, 0);
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054B50, true); // end of central directory
    end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
    end.setUint32(12, cdSize, true); end.setUint32(16, offset, true);
    return [...parts, ...central, new Uint8Array(end.buffer)];
  }

  /* ---------- the list of cards ---------- */
  // every card keeps its fixed number from the server (creation order), so card-007 stays card-007 in a later ZIP
  // whether or not used cards are included, and after another card was cancelled ("ยกเลิกบัตรใบนี้" leaves a gap).
  // lastNo: the highest number ever given, so the zero padding does not change when the last card is cancelled.
  // Codes without a number (an older server) are numbered by their place in the list.
  function plan(codes, { includeUsed = false, lastNo = 0 } = {}) {
    const nos = codes.map((c, i) => (Number.isInteger(c.no) && c.no > 0 ? c.no : i + 1));
    const width = Math.max(3, String(nos.reduce((m, n) => Math.max(m, n), lastNo || 0)).length);
    return codes.map((c, i) => ({ ...c, no: nos[i], file: `card-${String(nos[i]).padStart(width, '0')}.png` }))
      .filter((c) => includeUsed || !c.used);
  }
  // CSV for Excel: UTF-8 BOM, CRLF, quoted cells; a cell starting with = + - @ is neutralised. ลิงก์ is the card's
  // signed link (the same as its QR), so a card can also be sent as text: one tap joins
  const cell = (v) => { let s = String(v ?? ''); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const fmtCode = (c) => (/^[A-Z0-9]{8}$/.test(String(c)) ? `${c.slice(0, 4)}-${c.slice(4)}` : String(c || ''));
  // ส่งออกเมื่อ: the server's time of the export (ISO), on every row. The Slack tool refuses to send from a list older
  // than 30 minutes, because a cancelled card is only known by being missing from a fresh list.
  function indexCsv(rows, exportedAt = '') {
    const lines = [['เลขที่', 'รหัส', 'ไฟล์', 'ใช้แล้ว', 'ลิงก์', 'ส่งออกเมื่อ'], ...rows.map((r) => [r.no, fmtCode(r.code), r.file, r.used ? 'ใช้แล้ว' : 'ยังไม่ใช้', r.link || '', exportedAt])];
    return '\uFEFF' + lines.map((l) => l.map(cell).join(',')).join('\r\n') + '\r\n';
  }

  /* ---------- sent-log.csv from tools/slack-cards: who each card was sent to ---------- */
  function parseCsv(text) {
    text = String(text).replace(/^\uFEFF/, '');
    const rows = []; let row = [], c = '', quoted = false, started = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (quoted) {
        if (ch === '"') { if (text[i + 1] === '"') { c += '"'; i++; } else quoted = false; } else c += ch;
      } else if (ch === '"' && !started) { quoted = true; started = true; }
      else if (ch === ',') { row.push(c); c = ''; started = false; }
      else if (ch === '\r' || ch === '\n') {
        if (ch === '\r' && text[i + 1] === '\n') i++;
        row.push(c); rows.push(row); row = []; c = ''; started = false;
      } else { c += ch; started = true; }
    }
    if (c !== '' || row.length) { row.push(c); rows.push(row); }
    return rows.filter((r) => r.some((x) => x.trim() !== ''));
  }
  const unguard = (v) => String(v ?? '').replace(/^'(?=[=+\-@\t\r])/, '').trim();
  /** the log has a line when sending starts and one when it ends; the last line per email says where it stands.
   *  Returns one row per person who holds a card ({ code, no, name, email, status, time }), or { error }. */
  function parseSentLog(text) {
    const t = parseCsv(text);
    const head = (t[0] || []).map((h) => h.trim().toLowerCase());
    const ix = (n) => head.indexOf(n);
    const [iE, iN, iNo, iC, iS, iT] = ['email', 'name', 'เลขที่', 'รหัส', 'status', 'time'].map(ix);
    if ([iE, iNo, iC, iS].includes(-1)) return { error: 'ไฟล์นี้ไม่ใช่ sent-log.csv ของเครื่องมือส่งบัตรใน Slack (ต้องมีคอลัมน์ email, เลขที่, รหัส, status)' };
    const by = new Map();
    for (const r of t.slice(1)) {
      const email = unguard(r[iE]).toLowerCase();
      if (!email) continue;
      const p = by.get(email) || { email, name: '', no: '', code: '', status: '', time: '' };
      p.status = unguard(r[iS]); p.time = iT === -1 ? '' : unguard(r[iT]);
      if (iN !== -1 && unguard(r[iN])) p.name = unguard(r[iN]);
      if (p.status === 'cancelled') { p.no = ''; p.code = ''; } // that card was cancelled; a later line may give a new one
      else if (unguard(r[iNo])) { p.no = unguard(r[iNo]); p.code = unguard(r[iC]); }
      by.set(email, p);
    }
    const rows = [...by.values()].filter((p) => p.code && ['sent', 'pending', 'test'].includes(p.status))
      .map((p) => ({ code: p.code, no: Number(p.no), name: p.name, email: p.email, status: p.status, time: p.time }));
    return { rows };
  }

  const pure = { crc32, zip, plan, indexCsv, parseSentLog };
  if (typeof document === 'undefined') return pure; // node (tests)

  /* ---------- admin page: button, progress, download ---------- */
  const S = { includeUsed: false, running: false, status: '' };
  const setStatus = (text) => {
    S.status = text;
    const el = document.getElementById('card-zip-status'); // the admin page may have re-rendered: look it up each time
    if (el) el.textContent = text;
    const b = document.getElementById('card-zip-btn');
    if (b) { b.disabled = S.running || b.dataset.n === '0'; b.setAttribute('aria-busy', String(S.running)); }
  };

  /** settings: the controls next to "พิมพ์บัตรรหัส" (st: admin state; st.codes.total and .used are card codes only) */
  function html(st) {
    const total = st.codes.total || 0, n = S.includeUsed ? total : total - (st.codes.used || 0);
    // with no codes this one hint also explains the disabled "พิมพ์บัตรรหัส" next to it (admin.js points to it)
    const hint = !total ? 'สร้างรหัสก่อน จึงพิมพ์บัตรหรือดาวน์โหลดรูปบัตรได้'
      : !n ? 'บัตรทุกใบใช้เข้าโหวตแล้ว ติ๊ก “รวมบัตรที่ใช้แล้ว” ถ้าต้องการรูปของบัตรเหล่านั้น'
        : `รูปบัตร ${n.toLocaleString('th-TH')} ใบ คนละ 1 รูป · ส่งให้แต่ละคนทางแชทส่วนตัว รูปคือสิทธิ์โหวต อย่าส่งในกลุ่ม · มี index.csv บอกว่าไฟล์ไหนเป็นรหัสอะไร พร้อมลิงก์ของบัตร (ส่งเป็นข้อความแทนรูปได้ กดแล้วเข้าโหวตเลย)`;
    return `<div class="card-zip">
        <div class="row">
          <button type="button" class="btn" id="card-zip-btn" data-n="${n}" ${S.running || !n ? 'disabled' : ''} aria-describedby="card-zip-hint card-zip-status">${icon('download')}ดาวน์โหลดรูปบัตร (ZIP)</button>
          ${total ? `<label class="cz-used small"><input type="checkbox" id="card-zip-used" ${S.includeUsed ? 'checked' : ''}> รวมบัตรที่ใช้แล้ว</label>` : ''}
        </div>
        <p class="small muted cz-status" id="card-zip-status" role="status" aria-live="polite">${esc(S.status)}</p>
        <p class="hint" id="card-zip-hint">${hint}</p>
        ${total ? `<div class="row cz-slack">
          <button type="button" class="btn" id="card-index-btn" aria-describedby="card-index-hint">${icon('download')}ดาวน์โหลด index.csv ล่าสุด</button>
          <button type="button" class="btn" id="sent-log-btn" aria-describedby="card-index-hint">${icon('users')}นำเข้ารายชื่อผู้รับจาก Slack (sent-log.csv)…</button>
          <input type="file" id="sent-log-file" accept=".csv,text/csv" hidden>
        </div>
        <p class="small muted cz-status" id="card-index-status" role="status" aria-live="polite">${esc(S.indexStatus || '')}</p>
        <p class="hint" id="card-index-hint">ก่อนส่งบัตรใน Slack ทุกครั้ง ดาวน์โหลด index.csv ล่าสุด (เฉพาะรายการ ไม่มีรูป) วางทับในโฟลเดอร์บัตร บัตรที่ยกเลิกแล้วจะไม่อยู่ในรายการ เครื่องมือจึงไม่ส่ง · นำเข้า sent-log.csv เพื่อดูในรายการบัตรว่าส่งใบไหนให้ใคร${st.codes.sentTo ? ` (ตอนนี้มีข้อมูลผู้รับ ${st.codes.sentTo.toLocaleString('th-TH')} ใบ)` : ''} · ชื่อและอีเมลผู้รับเป็นข้อมูลส่วนบุคคล ลบหลังจบงาน</p>` : ''}
      </div>`;
  }

  const tick = () => new Promise((r) => setTimeout(r, 0)); // lets the page paint and answer between pictures

  async function run() {
    if (S.running) return;
    S.running = true; setStatus('กำลังโหลดรหัส…');
    try {
      const data = await api('GET', '/api/admin/codes?qr=1');
      const all = plan(data.codes, { includeUsed: true, lastNo: data.lastNo });
      const list = all.filter((c) => S.includeUsed || !c.used);
      if (!list.length) { setStatus('ไม่มีบัตรให้ดาวน์โหลด'); return; }
      const files = [], t0 = performance.now();
      for (let i = 0; i < list.length; i++) {
        setStatus(`กำลังสร้างรูป ${i + 1}/${list.length}`);
        const c = list[i];
        const canvas = await CardImage.draw({ eventName: data.eventName, code: c.code, qr: c.qr, voteUrl: data.voteUrl });
        files.push({ name: c.file, data: new Uint8Array(await (await CardImage.toPng(canvas)).arrayBuffer()) });
        canvas.width = canvas.height = 0; // free the pixels now, not at the next garbage collection
        await tick();
      }
      setStatus('กำลังรวมเป็น ZIP…'); await tick();
      // index.csv lists every card that is still valid (used ones too, marked ใช้แล้ว), so a card missing from it was cancelled
      files.push({ name: 'index.csv', data: new TextEncoder().encode(indexCsv(all, data.now)) });
      const blob = new Blob(zip(files), { type: 'application/zip' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob); a.download = `บัตรโหวต-${list.length}ใบ.zip`;
      document.body.append(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
      const secs = Math.round((performance.now() - t0) / 1000); // under half a second reads "0 วินาที": leave it out
      setStatus(`ดาวน์โหลดแล้ว ${list.length.toLocaleString('th-TH')} ใบ${secs ? ` (${secs.toLocaleString('th-TH')} วินาที)` : ''}`);
    } catch (e) {
      setStatus(e.status === 401 ? 'ต้องเข้าสู่ระบบแอดมินใหม่' : `ดาวน์โหลดไม่ได้: ${e.message}`);
    } finally {
      S.running = false; setStatus(S.status);
    }
  }

  const indexSay = (text) => { S.indexStatus = text; const el = document.getElementById('card-index-status'); if (el) el.textContent = text; };
  const download = (name, text, type) => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name;
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  };
  /** the list only, no pictures: every card still valid now, for the Slack tool right before it sends */
  async function latestIndex() {
    indexSay('กำลังโหลดรายการ…');
    try {
      const data = await api('GET', '/api/admin/codes');
      const all = plan(data.codes, { includeUsed: true, lastNo: data.lastNo });
      download('index.csv', indexCsv(all, data.now), 'text/csv');
      indexSay(`ดาวน์โหลด index.csv แล้ว ${all.length.toLocaleString('th-TH')} ใบ (ใช้แล้ว ${all.filter((c) => c.used).length.toLocaleString('th-TH')}) · ใช้ส่งได้ภายใน 30 นาที`);
    } catch (e) { indexSay(e.status === 401 ? 'ต้องเข้าสู่ระบบแอดมินใหม่' : `ดาวน์โหลดไม่ได้: ${e.message}`); }
  }
  const SENT_LOG_MAX = 5 * 1024 * 1024;
  async function importSentLog(file) {
    if (!file) return;
    if (file.size > SENT_LOG_MAX) { indexSay('ไฟล์ใหญ่เกิน 5 MB ไม่ใช่ sent-log.csv'); return; }
    indexSay('กำลังอ่านไฟล์…');
    try {
      const p = parseSentLog(await file.text());
      if (p.error) { indexSay(p.error); return; }
      const r = await api('PUT', '/api/admin/cards/sent-to', { rows: p.rows });
      if (typeof A !== 'undefined') { A.st = r; if (typeof scheduleRender === 'function') scheduleRender(); }
      const n = (x) => x.toLocaleString('th-TH');
      indexSay(`นำเข้าแล้ว ${n(r.imported)} ใบ${r.unknown ? ` · ข้าม ${n(r.unknown)} แถวที่บัตรไม่อยู่ในระบบแล้ว (ยกเลิกหรือลบไปแล้ว)` : ''}${r.bad ? ` · ข้าม ${n(r.bad)} แถวที่อ่านไม่ได้` : ''} · ดูได้ใน “ดูรายการบัตร”`);
    } catch (e) { indexSay(e.status === 401 ? 'ต้องเข้าสู่ระบบแอดมินใหม่' : `นำเข้าไม่ได้: ${e.message}`); }
  }

  // delegated, so the controls keep working after the admin page redraws them
  document.addEventListener('click', (e) => {
    if (e.target.closest('#card-zip-btn')) run();
    else if (e.target.closest('#card-index-btn')) latestIndex();
    else if (e.target.closest('#sent-log-btn')) { const f = document.getElementById('sent-log-file'); if (f) { f.value = ''; f.click(); } }
  });
  document.addEventListener('change', (e) => { if (e.target.id === 'sent-log-file') importSentLog(e.target.files[0]); });
  document.addEventListener('change', (e) => {
    if (e.target.id !== 'card-zip-used') return;
    S.includeUsed = e.target.checked;
    const box = e.target.closest('.card-zip');
    // A: the admin page's state (admin.js)
    if (box && typeof A !== 'undefined' && A.st) { box.outerHTML = html(A.st); document.getElementById('card-zip-used')?.focus(); }
  });

  return { ...pure, html, run };
})();
if (typeof module !== 'undefined') module.exports = CardZip;

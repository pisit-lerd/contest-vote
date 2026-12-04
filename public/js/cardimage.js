'use strict';
/* The vote card as a picture: the same image on the claim page ("บันทึกรูปบัตร") and in the admin's ZIP of card
 * pictures (one PNG per printed code, sent to each person privately). The QR is the card's signed link, drawn big on
 * white with a wide quiet zone, so it reads from a saved picture on /vote ("ใช้รูปบัตรที่บันทึกไว้", jsQR or
 * BarcodeDetector) and from a phone camera pointed at a computer screen.
 * Colours are fixed (the light "Staff Party" tokens), so every page draws the same card. Needs common.js (loadFonts). */
const CardImage = (() => {
  const C = {
    bg: '#0A4F5C', surface: '#FFFFFF', head: '#0B6E7E', onHead: '#FFFFFF',
    text: '#10262D', muted: '#50686F', line: '#6F98A2', warn: '#B42318',
  };
  // shown like the printed cards: ABCD-EFGH (a code already shown with its dash is left as it is)
  const showCode = (c) => (/^[A-Z0-9]{8}$/.test(String(c)) ? `${c.slice(0, 4)}-${c.slice(4)}` : String(c || ''));
  const shortUrl = (u) => String(u || '').replace(/^https?:\/\//, '').replace(/\/+$/, '');
  // the steps name the real buttons: "ลงชื่อโหวต" on the landing page, "ใช้รูปบัตรที่บันทึกไว้" on the voting page
  const howTo = (url) => `สแกน QR ด้วยกล้องมือถือ หรือเปิด ${shortUrl(url)} กด “ลงชื่อโหวต” แล้วเลือก “ใช้รูปบัตรที่บันทึกไว้” หรือพิมพ์รหัส`;
  const RULE = 'คนละ 1 ใบ · อย่าโพสต์หรือส่งต่อ';

  function loadSvg(svg) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
      const img = new Image();
      img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('วาด QR ไม่ได้')); };
      img.src = url;
    });
  }

  // wrap Thai text by measured width (Intl.Segmenter splits Thai into words where supported)
  const segmenter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter('th', { granularity: 'word' }) : null;
  function wrap(ctx, text, max) {
    const seg = [];
    const split = (t) => (segmenter ? [...segmenter.segment(t)].map((x) => x.segment) : t.split(/(\s+)/));
    // a quoted button name (“…”) and a web address are never broken across lines
    for (const part of String(text).split(/(“[^”]*”|[^\s“”]+\.[^\s“”]+)/)) {
      if (!part) continue;
      const pieces = /^“.*”$/.test(part) || /^[^\s]+\.[^\s]+$/.test(part) ? [part] : split(part);
      // quote marks and brackets stay on their word: never “ at a line end or ” at a line start
      for (const s of pieces) {
        if (seg.length && (/^[”)]/.test(s) || /[“(]$/.test(seg[seg.length - 1]))) seg[seg.length - 1] += s; else seg.push(s);
      }
    }
    const lines = []; let line = '';
    for (const w of seg) {
      if (ctx.measureText(line + w).width > max && line) { lines.push(line.trim()); line = w; } else line += w;
    }
    if (line.trim()) lines.push(line.trim());
    return lines;
  }

  const FONTS = ['700 56px Anuphan', '400 36px Anuphan', '400 30px Anuphan', '600 30px Anuphan'];
  let fontsReady = null;
  const fonts = () => (fontsReady ||= Promise.all([loadFonts(FONTS), document.fonts ? document.fonts.ready : null]));

  /** card: { eventName, code, qr (SVG of the signed link), voteUrl } → a 1080 px wide canvas */
  async function draw(card) {
    await fonts();
    const W = 1080, P = 72, MAXW = W - 4 * P; // every line is also squeezed to fit, so nothing runs off the card
    const c = document.createElement('canvas'); c.width = W; c.height = 10;
    let ctx = c.getContext('2d');
    // lay the text out first: the card grows with the event name and the steps
    ctx.font = '400 36px Anuphan';
    const evLines = wrap(ctx, String(card.eventName || ''), MAXW).slice(0, 2);
    ctx.font = '400 30px Anuphan';
    const steps = wrap(ctx, howTo(card.voteUrl), MAXW);
    const HB = 150 + 46 * Math.max(1, evLines.length) + 34; // header band
    const Q = 600, qy = P + HB + 60, py = qy + Q + 250;
    const H = py + 70 + steps.length * 44 + 16 + 44 + 30 + P;
    c.height = H; ctx = c.getContext('2d'); // resizing clears the canvas and its state

    ctx.fillStyle = C.bg; ctx.fillRect(0, 0, W, H);
    const x = P, w = W - 2 * P, h = H - 2 * P;
    ctx.save(); ctx.beginPath(); ctx.roundRect(x, P, w, h, 44); ctx.clip();
    ctx.fillStyle = C.surface; ctx.fillRect(x, P, w, h);
    ctx.fillStyle = C.head; ctx.fillRect(x, P, w, HB);
    ctx.restore();
    ctx.textAlign = 'center'; ctx.fillStyle = C.onHead;
    ctx.font = '700 56px Anuphan'; ctx.fillText('บัตรโหวต', W / 2, P + 92, MAXW);
    ctx.font = '400 36px Anuphan';
    let y = P + 150;
    for (const l of evLines) { ctx.fillText(l, W / 2, y, MAXW); y += 46; }
    // the QR: square modules, white all round (the surface is the quiet zone)
    const qr = await loadSvg(card.qr);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(qr, (W - Q) / 2, qy, Q, Q);
    ctx.fillStyle = C.muted; ctx.font = '400 34px Anuphan';
    ctx.fillText('รหัสของคุณ', W / 2, qy + Q + 70, MAXW);
    ctx.fillStyle = C.text; ctx.font = '700 100px ui-monospace, Menlo, Consolas, monospace';
    ctx.fillText(showCode(card.code), W / 2, qy + Q + 180, MAXW);
    // perforation with notches
    ctx.strokeStyle = C.line; ctx.lineWidth = 3; ctx.setLineDash([16, 12]);
    ctx.beginPath(); ctx.moveTo(x + 50, py); ctx.lineTo(x + w - 50, py); ctx.stroke(); ctx.setLineDash([]);
    ctx.fillStyle = C.bg;
    for (const cx of [x, x + w]) { ctx.beginPath(); ctx.arc(cx, py, 28, 0, Math.PI * 2); ctx.fill(); }
    ctx.fillStyle = C.muted; ctx.font = '400 30px Anuphan';
    let y2 = py + 70;
    for (const l of steps) { ctx.fillText(l, W / 2, y2, MAXW); y2 += 44; }
    ctx.fillStyle = C.warn; ctx.font = '600 30px Anuphan';
    ctx.fillText(RULE, W / 2, y2 + 16, MAXW);
    return c;
  }

  const toPng = (canvas) => new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('สร้างรูปไม่ได้'))), 'image/png'));

  return { draw, toPng, showCode, shortUrl };
})();

#!/usr/bin/env node
'use strict';
/* Send each staff member their own vote card picture in a private Slack message (DM from a company Slack App).
 * Input: the unzipped "ดาวน์โหลดรูปบัตร (ZIP)" folder (index.csv + card-001.png …) and a people CSV (email[, name]).
 * Every picture is a vote right: one card per person, never in a channel. The log (--log, default
 * <cards>/sent-log.csv) records which card each person holds, so a re-run skips people already sent, retries
 * failures with the same card, and never gives one card to two people.
 * The bot token comes only from the environment (SLACK_BOT_TOKEN); it is never printed or written anywhere.
 * See tools/slack-cards/README.md for the event-day runbook. Node 18+, no dependencies. */
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const USAGE = `ใช้งาน:
  read -s SLACK_BOT_TOKEN; export SLACK_BOT_TOKEN   (วางโทเคนตอนถาม ไม่ใส่ในคำสั่ง)
  node tools/slack-cards/send-cards.js --cards <โฟลเดอร์ที่แตก ZIP> --people <people.csv> [ตัวเลือก]

โหมด:
  (ไม่ใส่)            ลองดูแผนเท่านั้น ไม่ส่งอะไรใน Slack และเขียนแผนลง <log>.plan.csv
  --test-to <อีเมล>   ส่งบัตรตัวอย่าง 1 ใบถึงอีเมลนี้ (บัตรใบนั้นเป็นของคนนี้ ไม่แจกคนอื่นอีก)
  --send              ส่งจริง ต้องพิมพ์จำนวนคนเพื่อยืนยัน (หรือใส่ --yes)

ตัวเลือก:
  --log <csv>           ไฟล์บันทึกการส่ง (ค่าเริ่มต้น <cards>/sent-log.csv)
  --message-file <txt>  ข้อความเอง ใช้ {name} {code} {link} ได้
  --no-link             ไม่ใส่ลิงก์บัตรในข้อความ
  --yes                 ไม่ถามยืนยันตอน --send
  --allow-old-index     ส่งจาก index.csv ที่เก่ากว่า 30 นาทีได้ (ไม่แนะนำ: บัตรที่เพิ่งยกเลิกยังอยู่ในรายการเก่า)`;

/* ---------- small helpers ---------- */
const TOKEN = process.env.SLACK_BOT_TOKEN || '';
const API_BASE = (process.env.SLACK_API_BASE || 'https://slack.com/api').replace(/\/+$/, '');
// pause between Slack Web API calls (about 1 per second keeps well inside Slack's limits); tests set 0
const PACE_MS = process.env.SLACK_PACE_MS !== undefined ? Math.max(0, Number(process.env.SLACK_PACE_MS) || 0) : 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const thaiTime = (d = new Date()) => d.toLocaleString('sv-SE', { timeZone: 'Asia/Bangkok' }); // 2026-12-24 18:05:00
const normEmail = (e) => String(e || '').trim().toLowerCase();
const EMAIL_RE = /^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]+$/;
class Stop extends Error {} // a problem found before anything is sent: print it and exit 1

function fail(msg) { throw new Stop(msg); }
// never let the token reach the screen, even inside an error message from somewhere else
const scrub = (s) => (TOKEN ? String(s).split(TOKEN).join('[token]') : String(s));
const out = (s = '') => process.stdout.write(scrub(s) + '\n');
const err = (s = '') => process.stderr.write(scrub(s) + '\n');

/* ---------- CSV ---------- */
function parseCsv(text) {
  text = String(text).replace(/^﻿/, '');
  const rows = []; let row = [], cell = '', quoted = false, started = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else quoted = false; } else cell += ch;
    } else if (ch === '"' && !started) { quoted = true; started = true; }
    else if (ch === ',') { row.push(cell); cell = ''; started = false; }
    else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = ''; started = false;
    } else { cell += ch; started = true; }
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((c) => c.trim() !== ''));
}
// cells this app wrote with a ' in front of = + - @ (so Excel does not run them) get it taken off again
const unguard = (s) => String(s ?? '').replace(/^'(?=[=+\-@\t\r])/, '');
const cell = (v) => { let s = String(v ?? ''); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
const csvLine = (arr) => arr.map(cell).join(',') + '\r\n';
function table(file, what) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { fail(`อ่าน${what}ไม่ได้: ${file}`); }
  const rows = parseCsv(text);
  if (!rows.length) fail(`${what}ว่าง: ${file}`);
  const head = rows[0].map((h) => h.trim().toLowerCase());
  return { head, rows: rows.slice(1), col: (...names) => head.findIndex((h) => names.includes(h)) };
}

/* ---------- inputs ---------- */
function readCards(dir) {
  const t = table(path.join(dir, 'index.csv'), ' index.csv ');
  const iNo = t.col('เลขที่'), iCode = t.col('รหัส'), iFile = t.col('ไฟล์'), iUsed = t.col('ใช้แล้ว'), iLink = t.col('ลิงก์'), iAt = t.col('ส่งออกเมื่อ');
  if ([iNo, iCode, iFile, iUsed].includes(-1)) fail('index.csv ไม่ใช่ไฟล์จากปุ่ม “ดาวน์โหลดรูปบัตร (ZIP)” (ต้องมีคอลัมน์ เลขที่,รหัส,ไฟล์,ใช้แล้ว)');
  const cards = [], seen = new Set();
  for (const r of t.rows) {
    const no = Number(unguard(r[iNo]).trim()), file = unguard(r[iFile]).trim();
    if (!Number.isInteger(no) || no < 1) fail(`index.csv: เลขที่ไม่ถูกต้อง “${r[iNo]}”`);
    if (!/^card-\d+\.png$/.test(file)) fail(`index.csv: ชื่อไฟล์ไม่ถูกต้อง “${file}”`); // also keeps paths inside the folder
    if (seen.has(no)) fail(`index.csv: เลขที่ ${no} ซ้ำ`);
    seen.add(no);
    cards.push({ no, code: unguard(r[iCode]).trim(), file, used: unguard(r[iUsed]).trim() === 'ใช้แล้ว', link: iLink === -1 ? '' : unguard(r[iLink]).trim() });
  }
  if (!cards.length) fail('index.csv ไม่มีบัตรเลย');
  // ส่งออกเมื่อ (newer exports): when the server made this list. Such a list holds every card still valid (used ones
  // marked ใช้แล้ว), so a card missing from it was cancelled. Older lists have no time and only unused cards.
  const at = iAt === -1 ? NaN : Date.parse(unguard(t.rows[0][iAt]).trim());
  return { cards: cards.sort((a, b) => a.no - b.no), exportedAt: Number.isFinite(at) ? new Date(at) : null };
}
const INDEX_MAX_AGE_MIN = 30;

function readPeople(file) {
  const t = table(file, 'ไฟล์รายชื่อ ');
  const iEmail = t.col('email', 'e-mail', 'อีเมล'), iName = t.col('name', 'ชื่อ');
  if (iEmail === -1) fail('ไฟล์รายชื่อต้องมีแถวหัวตาราง และคอลัมน์ email (ใส่ name ได้)');
  const people = [], bad = [], where = new Map(), dup = new Map();
  t.rows.forEach((r, i) => {
    const line = i + 2, email = normEmail(r[iEmail]), name = iName === -1 ? '' : String(r[iName] ?? '').replace(/\s+/g, ' ').trim();
    if (!EMAIL_RE.test(email)) { bad.push(`บรรทัด ${line}: “${String(r[iEmail] ?? '').trim()}”`); return; }
    if (where.has(email)) { dup.set(email, [...(dup.get(email) || [where.get(email)]), line]); return; }
    where.set(email, line);
    people.push({ email, name });
  });
  const msgs = [];
  if (bad.length) msgs.push('อีเมลไม่ถูกต้อง:\n  ' + bad.join('\n  '));
  if (dup.size) msgs.push('อีเมลซ้ำ (คนละ 1 ใบเท่านั้น แก้ไฟล์ให้เหลืออีเมลละบรรทัดเดียว):\n  ' + [...dup].map(([e, l]) => `${e} บรรทัด ${l.join(', ')}`).join('\n  '));
  if (msgs.length) fail(msgs.join('\n'));
  if (!people.length) fail('ไฟล์รายชื่อไม่มีใครเลย');
  return people;
}

/* ---------- the log: who holds which card ---------- */
const LOG_HEAD = ['email', 'name', 'เลขที่', 'รหัส', 'ไฟล์', 'status', 'time', 'error'];
// status: pending (sending started; if the run stopped here the card stays theirs), sent, failed, test, not_found,
// cancelled (that card was cancelled in the admin page: the person holds no card now and may get a new one; the
// cancelled card's number stays taken, so it is never given to anyone again)
function readLog(file) {
  const byEmail = new Map(), owner = new Map();
  if (!fs.existsSync(file)) return { byEmail, owner };
  const t = table(file, 'ไฟล์บันทึก ');
  const ix = Object.fromEntries(LOG_HEAD.map((h) => [h, t.col(h.toLowerCase())]));
  if (ix.email === -1 || ix.status === -1 || ix['เลขที่'] === -1) fail(`ไฟล์บันทึกไม่ใช่ของเครื่องมือนี้: ${file}`);
  for (const r of t.rows) {
    const email = normEmail(r[ix.email]), status = String(r[ix.status] || '').trim(), noText = unguard(r[ix['เลขที่']]).trim();
    if (!email) continue;
    const s = byEmail.get(email) || { sent: false, no: null, code: '', status: '' };
    s.status = status;
    if (status === 'sent') s.sent = true;
    if (status === 'cancelled') {
      if (noText) owner.set(Number(noText), email);
      s.no = null; s.code = ''; s.sent = false;
    } else if (noText) {
      const no = Number(noText);
      if (s.no !== null && s.no !== no) fail(`ไฟล์บันทึกเสีย: ${email} มีบัตร 2 ใบ (เลขที่ ${s.no} และ ${no}) ตรวจไฟล์ ${file}`);
      if (owner.has(no) && owner.get(no) !== email) fail(`ไฟล์บันทึกเสีย: บัตรเลขที่ ${no} เป็นของ ${owner.get(no)} และ ${email} ตรวจไฟล์ ${file}`);
      s.no = no; s.code = unguard(r[ix['รหัส']] ?? '').trim(); owner.set(no, email);
    }
    byEmail.set(email, s);
  }
  return { byEmail, owner };
}
function appendLog(file, p, card, status, error = '') {
  const fresh = !fs.existsSync(file);
  const line = (fresh ? '﻿' + csvLine(LOG_HEAD) : '') +
    csvLine([p.email, p.name, card ? card.no : '', card ? card.code : '', card ? card.file : '', status, thaiTime(), scrub(error)]);
  const fd = fs.openSync(file, 'a', 0o600);
  try { fs.writeSync(fd, line); fs.fsyncSync(fd); } finally { fs.closeSync(fd); } // on disk before the next person
}

/* ---------- Slack Web API ---------- */
class SlackError extends Error {
  constructor(code, needed) { super(code); this.code = code; this.needed = needed || ''; }
}
const FATAL = new Set(['invalid_auth', 'not_authed', 'token_revoked', 'token_expired', 'account_inactive', 'missing_scope', 'not_allowed_token_type', 'no_permission', 'team_access_not_granted']);
function explain(e) {
  if (!(e instanceof SlackError)) return `ผิดพลาด: ${e.message}`;
  switch (e.code) {
    case 'invalid_auth': case 'not_authed': case 'token_revoked': case 'token_expired': case 'account_inactive':
      return `โทเคนใช้ไม่ได้ (${e.code}) ตรวจว่า SLACK_BOT_TOKEN เป็น Bot User OAuth Token (xoxb-…) ของแอปที่ติดตั้งแล้ว`;
    case 'missing_scope':
      return `แอปยังไม่มีสิทธิ์ ${e.needed || '(Slack ไม่ได้บอก)'} (missing_scope) เพิ่มใน OAuth & Permissions → Bot Token Scopes แล้วกด Reinstall to Workspace`;
    case 'users_not_found': return 'ไม่พบอีเมลนี้ใน Slack (users_not_found)';
    case 'ratelimited': return 'Slack ให้รอ (ratelimited) ลองใหม่ภายหลัง';
    default: return `Slack ตอบ ${e.code}`;
  }
}
let lastCall = 0;
async function pace() {
  const wait = lastCall + PACE_MS - Date.now();
  if (wait > 0) await sleep(wait);
  lastCall = Date.now();
}
const retryAfter = (res) => { const s = Number(res.headers.get('retry-after')); return Number.isFinite(s) && s >= 0 ? Math.min(s, 300) : 30; };

async function api(method, params) {
  for (let attempt = 1; ; attempt++) {
    await pace();
    let res, data;
    try {
      res = await fetch(`${API_BASE}/${method}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/x-www-form-urlencoded; charset=utf-8' },
        body: new URLSearchParams(params).toString(),
        signal: AbortSignal.timeout(30000),
      });
    } catch (e) {
      if (attempt < 4) { err(`  ต่อ Slack ไม่ได้ (${method}) ลองใหม่…`); await sleep(2000 * attempt); continue; }
      throw new Error(`ต่อ Slack ไม่ได้ (${method}): ${e.message}`);
    }
    if (res.status === 429 && attempt < 6) {
      const s = retryAfter(res);
      err(`  Slack ให้รอ ${s} วินาที (${method})…`);
      await sleep(s * 1000); continue;
    }
    if (res.status >= 500 && attempt < 4) { await sleep(2000 * attempt); continue; }
    try { data = await res.json(); } catch { throw new Error(`Slack ตอบไม่ใช่ JSON (${method}, HTTP ${res.status})`); }
    if (data.ok) return data;
    if (data.error === 'ratelimited' && attempt < 6) { await sleep(retryAfter(res) * 1000); continue; }
    throw new SlackError(data.error || `http_${res.status}`, data.needed);
  }
}

async function lookup(email) {
  try {
    const { user } = await api('users.lookupByEmail', { email });
    if (!user || user.deleted || user.is_bot) return { error: 'บัญชีนี้ถูกปิดหรือเป็นบอต' };
    return { id: user.id };
  } catch (e) {
    if (e instanceof SlackError && e.code === 'users_not_found') return { error: explain(e) };
    throw e;
  }
}

async function sendCard(userId, card, bytes, text) {
  const im = await api('conversations.open', { users: userId });
  const channel = im.channel && im.channel.id;
  if (!channel || !/^D/.test(channel)) throw new Error('Slack ไม่ได้ให้ห้องแชทส่วนตัว (DM) กลับมา'); // never post to a channel
  const up = await api('files.getUploadURLExternal', { filename: card.file, length: String(bytes.length) });
  const url = String(up.upload_url || '');
  if (!/^https:\/\//.test(url) && !(API_BASE.startsWith('http://') && /^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(url))) throw new Error('ที่อยู่อัปโหลดจาก Slack ไม่ปลอดภัย');
  // the bytes go to the one-time upload address only; it needs no token, so none is sent there
  let r;
  for (let attempt = 1; ; attempt++) {
    r = await fetch(url, { method: 'POST', headers: { 'content-type': 'image/png' }, body: bytes, signal: AbortSignal.timeout(60000) }).catch((e) => ({ status: 0, e }));
    if ((r.status === 0 || r.status === 429 || r.status >= 500) && attempt < 4) { await sleep(r.status === 429 && r.headers ? retryAfter(r) * 1000 : 2000 * attempt); continue; }
    break;
  }
  if (r.status !== 200) throw new Error(`อัปโหลดรูปไม่สำเร็จ (HTTP ${r.status || r.e.message})`);
  await api('files.completeUploadExternal', { files: JSON.stringify([{ id: up.file_id, title: 'บัตรโหวตของคุณ' }]), channel_id: channel, initial_comment: text });
}

/* ---------- the message ---------- */
const DEFAULT_MESSAGE = [
  'สวัสดีคุณ{name}',
  'นี่คือบัตรโหวตงานปาร์ตี้ของคุณ คนละ 1 ใบ โปรดอย่าส่งต่อหรือโพสต์ในกลุ่ม',
  'วิธีใช้: บันทึกรูปนี้ไว้ แล้วเปิดลิงก์งาน กด “ลงชื่อโหวต” → “ใช้รูปบัตรที่บันทึกไว้” แล้วเลือกรูปนี้',
  'หรือกดลิงก์นี้เพื่อเข้าโหวตทันที: {link}',
  'ติดปัญหา แจ้งที่จุดลงทะเบียน',
].join('\n');
const TEST_NOTE = '[ทดสอบ] ข้อความตัวอย่างจากทีมงาน หน้าตาแบบนี้คือสิ่งที่แต่ละคนจะได้รับ บัตรในข้อความนี้ใช้โหวตได้จริงและเป็นของคุณ อย่าส่งต่อ\n\n';
const slackEscape = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
// a line whose placeholder has no value (no name, no link, --no-link) is left out
function fillMessage(template, values) {
  return template.split(/\r?\n/).filter((line) => !/\{(name|code|link)\}/.test(line) || [...line.matchAll(/\{(name|code|link)\}/g)].every((m) => values[m[1]]))
    .map((line) => line.replace(/\{(name|code|link)\}/g, (_, k) => slackEscape(values[k]))).join('\n').trim();
}

/* ---------- main ---------- */
function parseArgs(argv) {
  const a = { send: false, yes: false, noLink: false };
  const takes = { '--cards': 'cards', '--people': 'people', '--log': 'log', '--message-file': 'messageFile', '--test-to': 'testTo' };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--help' || k === '-h') a.help = true;
    else if (k === '--send') a.send = true;
    else if (k === '--yes') a.yes = true;
    else if (k === '--no-link') a.noLink = true;
    else if (k === '--allow-old-index') a.allowOldIndex = true;
    else if (/token/i.test(k) || /^xox/.test(k)) fail('ห้ามใส่โทเคนในคำสั่ง ใช้ตัวแปร SLACK_BOT_TOKEN เท่านั้น');
    else if (takes[k]) { if (i + 1 >= argv.length) fail(`${k} ต้องมีค่าตามหลัง`); a[takes[k]] = argv[++i]; }
    else fail(`ไม่รู้จัก “${k}”\n\n${USAGE}`);
  }
  return a;
}

async function ask(q) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    let done = false;
    rl.on('close', () => { if (!done) resolve(''); });
    rl.question(q, (ans) => { done = true; rl.close(); resolve(ans); });
  });
}

async function main() {
  const a = parseArgs(process.argv.slice(2));
  if (a.help) { out(USAGE); return 0; }
  if (!a.cards || !a.people) fail(`ต้องใส่ --cards และ --people\n\n${USAGE}`);
  if (a.send && a.testTo) fail('ใช้ --send กับ --test-to พร้อมกันไม่ได้');
  if (!TOKEN) fail('ไม่พบ SLACK_BOT_TOKEN ตั้งก่อน เช่น  read -s SLACK_BOT_TOKEN; export SLACK_BOT_TOKEN');
  if (!/^https:\/\//.test(API_BASE) && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(API_BASE)) fail('SLACK_API_BASE ต้องเป็น https (หรือ http://127.0.0.1 สำหรับทดสอบ)');
  if (!TOKEN.startsWith('xoxb-')) err('คำเตือน: โทเคนไม่ได้ขึ้นต้นด้วย xoxb- (ควรใช้ Bot User OAuth Token ไม่ใช่โทเคนของคน)');

  const cardsDir = path.resolve(a.cards);
  const logFile = path.resolve(a.log || path.join(cardsDir, 'sent-log.csv'));
  const { cards, exportedAt } = readCards(cardsDir), byNo = new Map(cards.map((c) => [c.no, c]));
  const people = readPeople(path.resolve(a.people));
  const template = a.messageFile ? fs.readFileSync(path.resolve(a.messageFile), 'utf8') : DEFAULT_MESSAGE;
  const log = readLog(logFile);
  const mode = a.send ? 'ส่งจริง' : a.testTo ? 'ทดสอบ' : 'ลองดูแผน (ไม่ส่ง)';
  out(`โหมด: ${mode}`);
  out(`บัตร: ${cards.length} ใบใน index.csv (ยังไม่ใช้ ${cards.filter((c) => !c.used).length}) · รายชื่อ: ${people.length} คน · บันทึก: ${logFile}`);
  // a cancelled card is only known by being missing from a fresh list: real sends need one made in the last 30 minutes
  const ageMin = exportedAt ? (Date.now() - exportedAt.getTime()) / 60000 : null;
  const indexNote = exportedAt ? `index.csv ส่งออกเมื่อ ${thaiTime(exportedAt)} (${Math.max(0, Math.round(ageMin))} นาทีก่อน)` : 'index.csv นี้ไม่มีเวลาส่งออก (ไฟล์รุ่นเก่า)';
  const fresh = exportedAt && ageMin <= INDEX_MAX_AGE_MIN && ageMin >= -5;
  if (!fresh) {
    const why = `${indexNote} อาจยังมีบัตรที่ยกเลิกไปแล้ว ดาวน์โหลด “index.csv ล่าสุด” จากหน้าแอดมิน (ส่วนรหัสโหวตและบัตร) วางทับในโฟลเดอร์บัตรก่อนส่ง`;
    if ((a.send || a.testTo) && !a.allowOldIndex) fail(`${why}\n(หรือใส่ --allow-old-index ถ้าแน่ใจว่าไม่มีบัตรถูกยกเลิกตั้งแต่ตอนนั้น)`);
    err(`คำเตือน: ${why}`);
  } else out(indexNote);
  // the card the log gives this email is gone from a list that names every valid card (or that number is now another
  // code): it was cancelled in the admin page. Only a list with ส่งออกเมื่อ is complete enough to tell.
  const cancelledCard = (email) => {
    const s = log.byEmail.get(email);
    if (!exportedAt || !s || s.no === null) return null;
    const c = byNo.get(s.no);
    return !c || (s.code && c.code && s.code !== c.code) ? s.no : null;
  };
  const CANCELLED_NOTE = 'ยกเลิกแล้ว/ไม่อยู่ในรายการล่าสุด';
  // writes the "cancelled" line: the person may get a new card, the old number stays taken
  // in memory first (the plan); the log line is written only when sending really starts (write = true)
  const released = [];
  const releaseCard = (p, no, write) => {
    const s = log.byEmail.get(p.email);
    const card = { no, code: s.code, file: '' };
    if (write) appendLog(logFile, p, card, 'cancelled', CANCELLED_NOTE);
    else released.push({ p, card });
    s.no = null; s.code = ''; s.sent = false; s.status = 'cancelled';
  };

  const loadPng = (card) => {
    const f = path.join(cardsDir, card.file);
    // usually a card made after the ZIP was downloaded: the latest index.csv lists it, the folder has no picture yet
    let b; try { b = fs.readFileSync(f); } catch {
      fail(`ไม่พบไฟล์ ${card.file} ในโฟลเดอร์บัตร (บัตรใบนี้อาจสร้างหลังดาวน์โหลด ZIP) ยังไม่ได้ส่งอะไร\n`
        + 'ในหน้าแอดมินกด “ดาวน์โหลดรูปบัตร (ZIP)” อีกครั้ง แตกไฟล์ทับโฟลเดอร์เดิม (เลขบัตรเดิมไม่เปลี่ยน) แล้วรันคำสั่งเดิมอีกครั้ง');
    }
    if (b.length < 8 || b.readUInt32BE(0) !== 0x89504E47) throw new Error(`${card.file} ไม่ใช่รูป PNG`);
    return b;
  };
  const messageFor = (p, card) => fillMessage(template, { name: p.name, code: card.code, link: a.noLink ? '' : card.link });
  const reservedCard = (email) => { const s = log.byEmail.get(email); return s && s.no !== null ? s.no : null; };
  // cards free to give: not used to vote yet and not held by anyone in the log
  const freeCards = () => cards.filter((c) => !c.used && !log.owner.has(c.no));

  // the token works and which workspace it is
  let auth;
  try { auth = await api('auth.test', {}); } catch (e) { fail(explain(e)); }
  out(`Slack: ${auth.team || '?'} · บอต ${auth.user || '?'}`);

  /* ---------- --test-to: one real card to one address ---------- */
  if (a.testTo) {
    const email = normEmail(a.testTo);
    if (!EMAIL_RE.test(email)) fail(`อีเมลทดสอบไม่ถูกต้อง: ${a.testTo}`);
    const person = people.find((p) => p.email === email) || { email, name: '' };
    const gone = cancelledCard(email);
    if (gone !== null) { out(`บัตรเลขที่ ${gone} ของ ${email} ${CANCELLED_NOTE} จะได้บัตรใบใหม่`); releaseCard(person, gone, true); }
    // the tester keeps the card they already hold; otherwise the LAST free card, so the in-order plan for everyone
    // else is not disturbed. Either way the log reserves it to this email: nobody else ever gets it.
    let no = reservedCard(email);
    if (no === null) {
      const free = freeCards();
      if (!free.length) fail('ไม่มีบัตรว่างเหลือสำหรับทดสอบ สร้างรหัสเพิ่มแล้วดาวน์โหลด ZIP ใหม่');
      no = free[free.length - 1].no;
      const needing = people.filter((p) => p.email !== email && reservedCard(p.email) === null && !(log.byEmail.get(p.email) || {}).sent).length;
      if (free.length - 1 < needing) err(`คำเตือน: หลังทดสอบจะเหลือบัตรว่าง ${free.length - 1} ใบ แต่ยังต้องแจก ${needing} คน`);
    }
    const card = byNo.get(no);
    if (!card) fail(`บัตรเลขที่ ${no} ที่ ${email} ถืออยู่ไม่มีใน index.csv นี้ ใช้โฟลเดอร์ ZIP ที่มีบัตรใบนั้น`);
    const bytes = loadPng(card);
    let u; try { u = await lookup(email); } catch (e) { fail(explain(e)); }
    if (u.error) fail(`${email}: ${u.error}`);
    appendLog(logFile, person, card, 'pending');
    try {
      await sendCard(u.id, card, bytes, TEST_NOTE + messageFor(person, card));
    } catch (e) {
      appendLog(logFile, person, card, 'failed', explain(e));
      err(`ส่งทดสอบไม่สำเร็จ: ${explain(e)}`); return 1;
    }
    appendLog(logFile, person, card, 'test');
    out(`ส่งบัตรทดสอบ ${card.file} ถึง ${email} แล้ว ตรวจในแชทส่วนตัวกับบอต: เปิดรูปได้, “ใช้รูปบัตรที่บันทึกไว้” อ่านรูปได้, ลิงก์เข้าโหวตได้`);
    out(people.some((p) => p.email === email) ? 'อีเมลนี้อยู่ในรายชื่อ ตอน --send จะได้บัตรใบเดิมนี้ (ไม่เสียบัตรเพิ่ม)'
      : 'อีเมลนี้ไม่อยู่ในรายชื่อ บัตรใบนี้ถูกกันไว้ให้คนนี้ในบันทึก จะไม่แจกให้คนอื่น');
    return 0;
  }

  /* ---------- plan: look everyone up, then hand out cards in order ---------- */
  // a card that was cancelled in the admin page: never sent again; that person gets the next free card instead
  for (const p of people) { const no = cancelledCard(p.email); if (no !== null) releaseCard(p, no, false); }
  const todo = people.filter((p) => !(log.byEmail.get(p.email) || {}).sent);
  const skipped = people.length - todo.length;
  if (todo.length) out(`ค้นหาใน Slack ${todo.length} คน${PACE_MS >= 500 ? ` (ราว ${Math.ceil(todo.length * PACE_MS / 60000)} นาที)` : ''}…`);
  const found = [], notFound = [];
  for (const p of todo) {
    let u; try { u = await lookup(p.email); } catch (e) { fail(explain(e)); }
    if (u.error) notFound.push({ ...p, error: u.error }); else found.push({ ...p, userId: u.id });
  }
  const free = freeCards();
  let k = 0;
  const usedSkip = []; // their card (from the log) was already used to join: not sent again, and no second card
  for (const p of found) {
    const no = reservedCard(p.email);
    if (no !== null) {
      p.card = byNo.get(no);
      p.retry = true;
      if (!p.card) fail(`${p.email} ถือบัตรเลขที่ ${no} อยู่แล้ว (จากบันทึก) แต่ไม่มีใน index.csv นี้ ดาวน์โหลด “index.csv ล่าสุด” จากหน้าแอดมิน วางทับในโฟลเดอร์บัตร แล้วรันใหม่`);
      if (p.card.used) { usedSkip.push(p); p.card = null; p.skip = true; }
    } else p.card = free[k++];
  }
  if (usedSkip.length) found.splice(0, found.length, ...found.filter((p) => !p.skip));
  const missing = found.filter((p) => !p.card).length;
  for (const { p, card } of released) out(`  บัตรเลขที่ ${card.no} ของ ${p.email}: ${CANCELLED_NOTE} ไม่ส่งใบนี้อีก${found.some((f) => f.email === p.email) ? ' จะได้บัตรใบใหม่' : ''}`);
  for (const p of usedSkip) out(`  ${p.email}: บัตรใบเดิมใช้เข้าโหวตแล้ว ไม่ส่งซ้ำ`);
  if (missing) fail(`บัตรไม่พอ: ต้องใช้บัตรใหม่ ${k} ใบ มีบัตรว่าง ${free.length} ใบ ขาด ${missing} ใบ\nสร้างรหัสเพิ่มในหน้าแอดมิน แล้วดาวน์โหลด ZIP ใหม่ (เลขบัตรเดิมไม่เปลี่ยน) แตกไฟล์ทับโฟลเดอร์เดิม`);
  for (const p of found) loadPng(p.card); // every picture is there and is a PNG before anything is sent

  out('');
  out(`แผน: ส่ง ${found.length} คน (ส่งซ้ำใบเดิม ${found.filter((p) => p.retry).length}) · ส่งแล้วข้าม ${skipped} คน · ไม่พบใน Slack ${notFound.length} คน · บัตรว่างเหลือหลังส่ง ${free.length - k} ใบ`);
  for (const p of found) out(`  ${p.card.file} → ${p.name ? p.name + ' ' : ''}<${p.email}>${p.retry ? ' (ใบเดิม)' : released.some((x) => x.p.email === p.email) ? ' (ใบใหม่ แทนใบที่ยกเลิก)' : ''}`);
  if (notFound.length) { out('ไม่พบใน Slack (จะไม่ได้รับบัตรรอบนี้):'); for (const p of notFound) out(`  ${p.email}: ${p.error}`); }
  if (found.length) { out(''); out('ตัวอย่างข้อความ:'); out(messageFor(found[0], found[0].card).replace(/^/gm, '  | ')); }

  if (!a.send) {
    const planFile = logFile + '.plan.csv';
    const rows = [['email', 'name', 'action', 'เลขที่', 'รหัส', 'ไฟล์', 'note'],
      ...released.map(({ p, card }) => [p.email, p.name, 'cancelled', card.no, card.code, '', CANCELLED_NOTE]),
      ...found.map((p) => [p.email, p.name, p.retry ? 'send (same card)' : 'send', p.card.no, p.card.code, p.card.file, '']),
      ...usedSkip.map((p) => [p.email, p.name, 'skip (card used)', reservedCard(p.email) ?? '', '', '', '']),
      ...notFound.map((p) => [p.email, p.name, 'not_found', '', '', '', p.error]),
      ...people.filter((p) => (log.byEmail.get(p.email) || {}).sent).map((p) => [p.email, p.name, 'already sent', reservedCard(p.email) ?? '', '', '', ''])];
    fs.writeFileSync(planFile, '﻿' + rows.map(csvLine).join(''), { mode: 0o600 });
    out('');
    out(`ยังไม่ได้ส่งอะไร · แผนอยู่ที่ ${planFile}`);
    out('ขั้นต่อไป: --test-to <อีเมลตัวเอง> แล้วตรวจข้อความ จากนั้น --send');
    return 0;
  }

  if (!found.length && !notFound.length && !released.length) { out('ไม่มีใครต้องส่งแล้ว'); return 0; }
  if (found.length && !a.yes) {
    out(`\nส่งตามรายการใน ${indexNote} บัตรที่ไม่อยู่ในรายการนี้ (ยกเลิกแล้ว) จะไม่ถูกส่ง`);
    const ans = await ask(`พิมพ์ ${found.length} แล้วกด Enter เพื่อส่งบัตรให้ ${found.length} คน (อย่างอื่น = ยกเลิก): `);
    if (ans.trim() !== String(found.length)) { out('ยกเลิก ไม่ได้ส่งอะไร'); return 2; }
  }
  for (const { p, card } of released) appendLog(logFile, p, card, 'cancelled', CANCELLED_NOTE);

  let sent = 0, failed = 0;
  for (const p of notFound) appendLog(logFile, p, null, 'not_found', p.error);
  for (let i = 0; i < found.length; i++) {
    const p = found[i];
    appendLog(logFile, p, p.card, 'pending'); // the card is theirs from here, even if the run stops mid-way
    try {
      await sendCard(p.userId, p.card, loadPng(p.card), messageFor(p, p.card));
      appendLog(logFile, p, p.card, 'sent');
      sent++;
      out(`[${i + 1}/${found.length}] ส่งแล้ว ${p.card.file} → ${p.email}`);
    } catch (e) {
      appendLog(logFile, p, p.card, 'failed', explain(e));
      failed++;
      err(`[${i + 1}/${found.length}] ไม่สำเร็จ ${p.email}: ${explain(e)}`);
      if (e instanceof SlackError && FATAL.has(e.code)) { err('หยุดส่ง แก้ปัญหานี้ก่อน แล้วรันคำสั่งเดิมอีกครั้ง (คนที่ส่งแล้วจะถูกข้าม)'); break; }
    }
  }
  const left = found.length - sent - failed;
  out('');
  out(`สรุป: ส่งสำเร็จ ${sent} · ไม่สำเร็จ ${failed} · ยังไม่ได้ส่ง ${left} · ไม่พบใน Slack ${notFound.length} · ส่งไว้ก่อนแล้ว ${skipped}`);
  out(`บันทึก: ${logFile}`);
  if (failed || left || notFound.length) out('รันคำสั่งเดิมอีกครั้งเพื่อส่งให้คนที่เหลือ (คนที่ไม่สำเร็จจะได้บัตรใบเดิม)');
  return failed || left || notFound.length ? 1 : 0;
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }, (e) => {
    if (e instanceof Stop) err(e.message); else err(`ผิดพลาด: ${e && e.message}`);
    process.exitCode = 1;
  });
}
module.exports = { parseCsv, fillMessage };

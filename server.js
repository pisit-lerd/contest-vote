'use strict';
/*
 * Contest vote server — one event at a time, in-memory state persisted to a JSON file.
 * Single Node process: every mutation is synchronous, so no race between concurrent votes
 * (and no race between a rate-limit check and its counter update).
 */
const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');
const https = require('https');
const { execFileSync } = require('child_process');
const QRCode = require('qrcode');
const { loadEnvFile } = require('./env');
const { createSmtpPool } = require('./smtp');

// settings may live in a .env file next to server.js (or ENV_FILE); anything set on the command line wins
const ENV_INFO = loadEnvFile(path.resolve(process.env.ENV_FILE || path.join(__dirname, '.env')));
if (ENV_INFO) {
  const shown = path.relative(process.cwd(), ENV_INFO.file);
  console.log(`อ่านค่าตั้งจาก ${shown && !shown.startsWith('..') ? shown : ENV_INFO.file}: ${ENV_INFO.loaded.join(', ') || '(ไม่มีค่าใหม่)'}`
    + (ENV_INFO.skipped.length ? ` · ใช้ค่าที่พิมพ์หน้าคำสั่งแทน: ${ENV_INFO.skipped.join(', ')}` : ''));
  if (ENV_INFO.bad.length) console.log(`[!] ไฟล์ .env บรรทัด ${ENV_INFO.bad.join(', ')} อ่านไม่ออก ต้องเป็น ชื่อ=ค่า เช่น MAIL_PROVIDER=gmail`);
}

const PORT = Number(process.env.PORT) || 3000;
// the address phones use to reach this server (QR codes, links). Needed in Docker, where the server
// only sees the container's own address; on a plain machine the LAN address is found automatically.
const PUBLIC_URL = String(process.env.PUBLIC_URL || '').trim().replace(/\/+$/, '');
const IN_DOCKER = fs.existsSync('/.dockerenv');
const HTTPS_PORT = Number(process.env.HTTPS_PORT) || 0;
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const DB_FILE = path.join(DATA_DIR, 'db.json');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const ACCESS_MODES = ['code', 'name', 'open'];
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I/L
const CODE_LENGTH = 8;           // new codes; 6-letter codes printed earlier keep working
const ADMIN_SESSION_MS = 24 * 60 * 60 * 1000;
const ROSTER_MAX = 5000;

/** uniform random string (rejection sampling, no modulo bias) */
function randomString(len, alphabet) {
  const limit = 256 - (256 % alphabet.length);
  let s = '';
  while (s.length < len) {
    for (const b of crypto.randomBytes(len * 2)) if (b < limit && s.length < len) s += alphabet[b % alphabet.length];
  }
  return s;
}

let ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
if (!ADMIN_PASSWORD) {
  ADMIN_PASSWORD = randomString(12, CODE_ALPHABET.toLowerCase());
  console.log('\n[!] ไม่ได้ตั้ง ADMIN_PASSWORD — ใช้รหัสชั่วคราว: ' + ADMIN_PASSWORD + '\n');
} else if (ADMIN_PASSWORD.length < 10) {
  console.log('\n[!] ADMIN_PASSWORD สั้นกว่า 10 ตัว เดาง่าย ควรตั้งให้ยาวขึ้นก่อนใช้งานจริง\n');
}

function parseTrustProxy(v) {
  if (v === undefined || v === '' || v === 'false' || v === '0') return false;
  if (v === 'true') return true;
  if (/^\d+$/.test(v)) return Number(v);
  return v; // e.g. "loopback" or a subnet list — passed to express as-is
}
const TRUST_PROXY = parseTrustProxy(process.env.TRUST_PROXY);

/* ---------------- state ---------------- */

function emptyDb() {
  return {
    // departments: the choices for "แผนก" on the costume entry form (empty = guests type it).
    // Whether a topic takes costume photos from guests is set per topic (topic.entries), not here.
    event: { name: 'งานเลี้ยงปีใหม่', accessMode: 'code', publicUrl: '', departments: [] },
    screen: { topicId: null, mode: 'hidden', revealStep: 0, introIndex: 0 }, // mode: hidden | intro | live | reveal
    topics: [],
    voters: {},   // id -> { id, kind, key, label, createdAt }   (name mode: key = "r:<rosterId>")
    sessions: {}, // voter token -> voterId
    codes: {},    // CODE -> { createdAt, mail?, desk?, no? }   (mail = sent by email, desk = handed out at the check-in desk; neither is printed;
                  //  no = the card's fixed number: printed cards 1, 2, 3 … in creation order, desk cards the desk count when claimed)
    // cardNo: the last number given to a printed card (kept in db.json; set below). A cancelled card's number is never reused;
    // only "เริ่มใหม่ทั้งหมด" (factory reset) starts the numbering again.
    // cheers on the big screen: switches, the admin's extra blocked words, and muted voter ids.
    // The messages themselves are never written to disk (see "cheers" below).
    cheer: { emoji: true, text: true, words: '', muted: {} },
    // cancelled cards ("ยกเลิกบัตรใบนี้"): CODE -> time cancelled, nothing else. Only so a guest who scans or types a
    // cancelled card is told to fetch a new one at the desk; cleared with "ลบรหัสโหวตทั้งหมด".
    revoked: {},
    desk: { ticket: null, handed: 0 }, // check-in desk: the one-time ticket on screen now { t, exp }, and how many were claimed
    mail: { recipients: [], lastError: '' }, // email delivery of codes, see "email" below
    roster: [],   // name mode allow-list: [{ id, code, name }]
    ballots: {},  // topicId -> { voterId: [contestantId] }
    // special points the admin adds by hand (e.g. garlands bought for a contestant); they count toward the ranking.
    // Each entry keeps the type's name and points as they were, so changing a type never rewrites past entries.
    bonusTypes: [], // [{ id, name, points }]
    bonus: {},      // topicId -> [{ id, contestantId, typeId, name, points, qty, total, at }]
    // costume entries sent by guests from the photo page, each into the topic the guest picked
    entries: [],  // [{ id, voterId, device, topicId, name, dept, concept, photo, status: pending|approved|rejected, createdAt, contestantId? }]
    adminSessions: {}, // sha256(token) -> { createdAt, expiresAt }
    secret: crypto.randomBytes(32).toString('hex'), // signs QR links on code cards
    adminPwFp: null,
    seq: 1,
  };
}

let db = emptyDb();
if (fs.existsSync(DB_FILE)) {
  try { db = Object.assign(emptyDb(), JSON.parse(fs.readFileSync(DB_FILE, 'utf8'))); }
  catch (e) { console.error('อ่าน db.json ไม่ได้:', e.message); process.exit(1); }
}
if (!Array.isArray(db.event.departments)) db.event.departments = []; // db.json from before the department list
if (!db.revoked || typeof db.revoked !== 'object' || Array.isArray(db.revoked)) db.revoked = {}; // db.json from before
if (!Array.isArray(db.bonusTypes)) db.bonusTypes = []; // db.json from before special points
if (!db.bonus || typeof db.bonus !== 'object' || Array.isArray(db.bonus)) db.bonus = {};
// guest photos used to be one global setting (open + auto + target topic); they are now per topic: topic.entries
if (['entriesOpen', 'entriesAuto', 'entriesTopicId'].some((k) => k in db.event)) {
  const t = db.event.entriesTopicId && db.topics.find((x) => x.id === db.event.entriesTopicId);
  if (t && !t.entries) t.entries = { open: !!db.event.entriesOpen, mode: db.event.entriesAuto === false ? 'review' : 'auto' };
  delete db.event.entriesOpen; delete db.event.entriesAuto; delete db.event.entriesTopicId;
}
for (const t of db.topics) if (!t.entries || typeof t.entries !== 'object') t.entries = { open: false, mode: 'auto' };
for (const t of db.topics) if (t.status === 'closed') t.entries.open = false; // a closed topic takes no photos
for (const t of db.topics) if (typeof t.guestVoting !== 'boolean') t.guestVoting = true; // db.json from before "ให้แขกโหวต"
for (const t of db.topics) if (typeof t.guestNote !== 'string') t.guestNote = '';
for (const t of db.topics) { if (typeof t.voteNote !== 'string') t.voteNote = ''; if (typeof t.voteNoteOn !== 'boolean') t.voteNoteOn = false; }
for (const t of db.topics) { if (typeof t.entryNote !== 'string') t.entryNote = ''; if (typeof t.entryNoteOn !== 'boolean') t.entryNoteOn = false; }
// printed cards keep a fixed number, so card-007 in the ZIP stays 7 after another card is cancelled.
// db.json from before numbers: number them in creation order (the order the ZIP used until now)
{
  const cardList = Object.values(db.codes).filter((c) => !c.mail && !c.desk);
  db.cardNo = Math.max(Number.isInteger(db.cardNo) ? db.cardNo : 0, ...cardList.map((c) => (Number.isInteger(c.no) ? c.no : 0)));
  for (const c of cardList) if (!Number.isInteger(c.no)) c.no = ++db.cardNo;
}
const DEPT_MAX = 100;
const DEPT_NAME_MAX = 24; // characters in one department name (the admin's list, a guest's entry and profile)

let saveTimer = null;
function save() {
  if (saveTimer) return;
  saveTimer = setTimeout(flushSave, 250);
}
function flushSave() {
  clearTimeout(saveTimer); saveTimer = null;
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db), { mode: 0o600 });
  fs.renameSync(tmp, DB_FILE);
}
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { flushSave(); process.exit(0); });

const newId = (p) => p + (db.seq++).toString(36) + crypto.randomBytes(2).toString('hex');
const token = () => crypto.randomBytes(18).toString('base64url');
const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest();
const safeEqual = (a, b) => crypto.timingSafeEqual(sha256(a), sha256(b));

/* admin sessions: stored hashed, expire server-side, all dropped when the password changes */
const hashToken = (t) => sha256('admin:' + t).toString('base64url');
const pwFp = crypto.scryptSync(ADMIN_PASSWORD, 'cv-admin:' + db.secret, 32).toString('base64url');
if (db.adminPwFp !== pwFp) { db.adminSessions = {}; db.adminPwFp = pwFp; }
function pruneAdminSessions() {
  const now = Date.now();
  for (const [k, s] of Object.entries(db.adminSessions)) if (!(s && s.expiresAt > now)) delete db.adminSessions[k];
}
pruneAdminSessions();
function adminSession(t) {
  if (!t) return null;
  const s = db.adminSessions[hashToken(t)];
  return s && s.expiresAt > Date.now() ? s : null;
}
flushSave(); // persist secret / migrations right away

function findTopic(id) { return db.topics.find((t) => t.id === id); }
function totalBallots() { return Object.values(db.ballots).reduce((n, b) => n + Object.keys(b).length, 0); }

function lanUrl() {
  if (PUBLIC_URL) return PUBLIC_URL;
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list || []) if (i.family === 'IPv4' && !i.internal) return `http://${i.address}:${PORT}`;
  }
  return `http://localhost:${PORT}`;
}
function voteUrl() { return (db.event.publicUrl || lanUrl()).replace(/\/+$/, '') + '/'; }

/* ---------------- codes ---------------- */

const normCode = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 16);
/** signature printed in the QR of each card: lets QR scans in without going through the guess limiter */
const codeSig = (code) => crypto.createHmac('sha256', db.secret).update('code:' + code).digest('base64url').slice(0, 16);
/** printed cards = every code that was not handed out by email or at the check-in desk */
const isCardCode = (code) => !!db.codes[code] && !db.codes[code].mail && !db.codes[code].desk;
const isDeskCode = (code) => !!db.codes[code] && !!db.codes[code].desk;
/** what "ลบรหัสทั้งหมด" removes: printed cards and cards from the check-in desk (emailed codes have their own list) */
const isClearable = (code) => isCardCode(code) || isDeskCode(code);
function newCode(extra = {}) {
  let code;
  do code = randomString(CODE_LENGTH, CODE_ALPHABET); while (db.codes[code] || db.revoked[code]);
  db.codes[code] = { createdAt: new Date().toISOString(), ...extra };
  return code;
}
const codeLink = (base, code) => `${base}?c=${code}&s=${codeSig(code)}`;
const usedCodes = () => new Set(Object.values(db.voters).filter((v) => v.kind === 'code').map((v) => v.key));
const fmtCode = (c) => (c.length === 8 ? c.slice(0, 4) + '-' + c.slice(4) : c);

/* ---------------- email: one code per address, sent through Brevo, Gmail or an SMTP server ----------------
 * Each recipient gets an ordinary vote code (db.codes, marked with the recipient id so it is left
 * off the printed cards). The email carries the same signed link as a card's QR. Sending runs in
 * the background from a queue; every status change shows up live on the admin page. */

const envStr = (k) => String(process.env[k] || '').trim();
const envYes = (k) => /^(1|true|yes|on)$/i.test(envStr(k));
const BREVO_API_KEY = envStr('BREVO_API_KEY');
const BREVO_API_URL = process.env.BREVO_API_URL || 'https://api.brevo.com/v3/smtp/email'; // override only for tests
const EMAIL_RE = /^[^\s@<>()[\]\\,;:"']{1,64}@[^\s@<>()[\]\\,;:"'.]+(\.[^\s@<>()[\]\\,;:"'.]+)+$/;
function parseFrom(s) {
  const m = /^\s*(?:"?([^"<]*?)"?\s*<\s*([^<>\s]+)\s*>|([^<>\s]+))\s*$/.exec(String(s || ''));
  const email = m && (m[2] || m[3]);
  return email && EMAIL_RE.test(email) ? { name: (m[1] || '').trim(), email } : null;
}
const MAIL_FROM = parseFrom(process.env.MAIL_FROM);
if (process.env.MAIL_FROM && !MAIL_FROM) console.log('\n[!] MAIL_FROM ไม่ใช่อีเมลที่ถูกต้อง ใส่เป็น vote@example.com หรือ "ชื่อ <vote@example.com>"\n');

/**
 * The company's own CA certificate(s) for its mail server, from a .pem file named in env var k.
 * Trusted in addition to the usual public roots; checking is never turned off. A relative path is
 * taken from the folder of the .env file. A file that cannot be read stops email with the reason.
 */
function readCaFile(k, s) {
  const p = envStr(k);
  if (!p) return undefined;
  const file = path.resolve(path.dirname(ENV_INFO && ENV_INFO.file ? ENV_INFO.file : path.join(__dirname, '.env')), p);
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
    s.missing.push(`${k} (อ่านไฟล์ ${file} ไม่ได้: ${e.code || e.message})`);
    return undefined;
  }
  const certs = text.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g);
  if (!certs) { s.missing.push(`${k} (ไฟล์ ${file} ไม่ใช่ใบรับรองแบบ .pem ที่ขึ้นต้นด้วย -----BEGIN CERTIFICATE-----)`); return undefined; }
  return certs;
}

/* ---------------- Google Drive (photo booth) ----------------
 * Pictures go straight into a folder on a Shared Drive, uploaded by a Google Cloud service account.
 * GDRIVE_KEY_FILE: the service account's JSON key (a secret, like a password); GDRIVE_FOLDER_ID: the folder.
 * The server signs its own token request (RS256 with node's crypto), so no Google library is needed.
 * Pages never see the key or the folder; they only learn whether Drive is on. */
const GDRIVE_TOKEN_URL = process.env.GDRIVE_TOKEN_URL || 'https://oauth2.googleapis.com/token'; // override only for tests
const GDRIVE_API = (process.env.GDRIVE_API_URL || 'https://www.googleapis.com').replace(/\/+$/, ''); // override only for tests
const GDRIVE = (() => {
  const keyPath = envStr('GDRIVE_KEY_FILE'), folder = envStr('GDRIVE_FOLDER_ID');
  if (!keyPath && !folder) return null;
  const off = (why) => { console.log(`[!] Google Drive ปิดอยู่: ${why}`); return null; };
  if (!keyPath) return off('ยังไม่ได้ใส่ GDRIVE_KEY_FILE (ไฟล์ key ของ service account)');
  if (!/^[\w-]{10,}$/.test(folder || '')) return off('GDRIVE_FOLDER_ID ไม่ถูกต้อง ใช้ส่วนท้ายของลิงก์โฟลเดอร์ drive.google.com/drive/folders/...');
  const file = path.resolve(path.dirname(ENV_INFO && ENV_INFO.file ? ENV_INFO.file : path.join(__dirname, '.env')), keyPath);
  let key;
  try { key = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
    return off(`อ่านไฟล์ ${file} ไม่ได้ (${e.code || 'ไม่ใช่ JSON'})${e.code === 'EACCES' ? ' · ใน Docker ไฟล์ต้องอ่านได้ทุกคน: chmod 644' : ''}`);
  }
  if (key.type !== 'service_account' || !key.client_email || !String(key.private_key || '').includes('PRIVATE KEY')) {
    return off(`ไฟล์ ${file} ไม่ใช่ key ของ service account (ต้องเป็นไฟล์ JSON ที่ได้จาก Service Accounts → Keys → Create new key)`);
  }
  try { crypto.createPrivateKey(key.private_key); } catch { return off(`private key ในไฟล์ ${file} ใช้ไม่ได้`); }
  return { email: key.client_email, privateKey: key.private_key, folder, token: null, tokenExp: 0, status: { ok: null, folderName: '', error: '' } };
})();

async function driveToken() {
  if (GDRIVE.token && Date.now() < GDRIVE.tokenExp - 60000) return GDRIVE.token;
  const now = Math.floor(Date.now() / 1000);
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const unsigned = b64({ alg: 'RS256', typ: 'JWT' }) + '.' + b64({
    iss: GDRIVE.email, scope: 'https://www.googleapis.com/auth/drive', aud: GDRIVE_TOKEN_URL, iat: now, exp: now + 3600,
  });
  const jwt = unsigned + '.' + crypto.sign('RSA-SHA256', Buffer.from(unsigned), GDRIVE.privateKey).toString('base64url');
  const r = await fetch(GDRIVE_TOKEN_URL, {
    method: 'POST', signal: AbortSignal.timeout(15000),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error(`ขอสิทธิ์จาก Google ไม่ได้: ${j.error_description || j.error || 'HTTP ' + r.status}`);
  GDRIVE.token = j.access_token; GDRIVE.tokenExp = Date.now() + (Number(j.expires_in) || 3600) * 1000;
  return GDRIVE.token;
}
function driveError(r, j) {
  const msg = j?.error?.message || `HTTP ${r.status}`;
  if (r.status === 404) return `ไม่พบโฟลเดอร์ ${GDRIVE.folder} หรือ service account (${GDRIVE.email}) ยังไม่ได้เป็นสมาชิกของ Shared Drive นั้น`;
  if (/storage quota/i.test(msg)) return 'service account เก็บไฟล์ใน My Drive ไม่ได้ ต้องใช้โฟลเดอร์ใน Shared Drive';
  if (r.status === 403) return `service account ไม่มีสิทธิ์เพิ่มไฟล์ในโฟลเดอร์นี้ (ให้สิทธิ์ Contributor ขึ้นไป): ${msg}`;
  return msg;
}
/** checks the folder at start so the console and the admin page say whether Drive works */
async function checkDrive() {
  try {
    const t = await driveToken();
    const r = await fetch(`${GDRIVE_API}/drive/v3/files/${encodeURIComponent(GDRIVE.folder)}?supportsAllDrives=true&fields=id,name,mimeType,driveId`, {
      headers: { Authorization: `Bearer ${t}` }, signal: AbortSignal.timeout(15000),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(driveError(r, j));
    if (j.mimeType !== 'application/vnd.google-apps.folder') throw new Error('GDRIVE_FOLDER_ID ไม่ใช่โฟลเดอร์');
    if (!j.driveId) throw new Error('โฟลเดอร์นี้อยู่ใน My Drive ต้องย้ายไปอยู่ใน Shared Drive (service account เก็บไฟล์ใน My Drive ไม่ได้)');
    for (const kind of Object.keys(DRIVE_SUBFOLDERS)) await driveSubfolder(kind); // found or made now, not at the first upload
    GDRIVE.status = { ok: true, folderName: j.name || '', error: '' };
    console.log(`Google Drive พร้อม: รูปไปที่โฟลเดอร์ "${j.name}" แยกเป็น ${Object.values(DRIVE_SUBFOLDERS).join(' และ ')}`);
  } catch (e) {
    GDRIVE.status = { ok: false, folderName: '', error: e.message };
    console.log(`[!] Google Drive ยังใช้ไม่ได้: ${e.message}`);
  }
  changed();
}
/* each kind of picture has its own folder inside GDRIVE_FOLDER_ID, found by name or made on first use */
const DRIVE_SUBFOLDERS = { booth: 'photobooth', contest: 'contest' };
const driveFolderIds = {}; // kind -> Promise<folder id>, so uploads at the same moment never make two folders
function driveSubfolder(kind) {
  if (driveFolderIds[kind]) return driveFolderIds[kind];
  const name = DRIVE_SUBFOLDERS[kind];
  driveFolderIds[kind] = (async () => {
    const t = await driveToken();
    const headers = { Authorization: `Bearer ${t}` };
    const q = `name = '${name}' and mimeType = 'application/vnd.google-apps.folder' and '${GDRIVE.folder}' in parents and trashed = false`;
    const r = await fetch(`${GDRIVE_API}/drive/v3/files?q=${encodeURIComponent(q)}&supportsAllDrives=true&includeItemsFromAllDrives=true&corpora=allDrives&fields=files(id)`, { headers, signal: AbortSignal.timeout(15000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(driveError(r, j));
    if (j.files && j.files[0]) return j.files[0].id;
    const c = await fetch(`${GDRIVE_API}/drive/v3/files?supportsAllDrives=true&fields=id`, {
      method: 'POST', signal: AbortSignal.timeout(15000), headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, mimeType: 'application/vnd.google-apps.folder', parents: [GDRIVE.folder] }),
    });
    const cj = await c.json().catch(() => ({}));
    if (!c.ok || !cj.id) throw new Error(`สร้างโฟลเดอร์ ${name} ใน Drive ไม่ได้: ${driveError(c, cj)}`);
    console.log(`สร้างโฟลเดอร์ "${name}" ใน Google Drive แล้ว`);
    return cj.id;
  })();
  driveFolderIds[kind].catch(() => { delete driveFolderIds[kind]; }); // try again next time
  return driveFolderIds[kind];
}
async function sendToDrive(buf, filename, kind) {
  const parent = await driveSubfolder(kind);
  const t = await driveToken();
  const boundary = 'cv' + crypto.randomBytes(12).toString('hex');
  const meta = JSON.stringify({ name: filename, parents: [parent], mimeType: 'image/jpeg' });
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: image/jpeg\r\n\r\n`),
    buf, Buffer.from(`\r\n--${boundary}--`),
  ]);
  const r = await fetch(`${GDRIVE_API}/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id`, {
    method: 'POST', body, signal: AbortSignal.timeout(30000),
    headers: { Authorization: `Bearer ${t}`, 'Content-Type': `multipart/related; boundary=${boundary}` },
  });
  const j = await r.json().catch(() => ({}));
  if (r.status === 401) GDRIVE.token = null; // token revoked or expired early: fetch a new one next time
  if (!r.ok || !j.id) {
    const msg = driveError(r, j);
    GDRIVE.status = { ...GDRIVE.status, ok: false, error: msg }; changed();
    throw new Error(msg);
  }
  if (!GDRIVE.status.ok) { GDRIVE.status = { ...GDRIVE.status, ok: true, error: '' }; changed(); }
  return j.id;
}

/* which service sends: MAIL_PROVIDER, or guessed from the settings present (Brevo first, as before) */
const MAIL_KINDS = {
  brevo: { label: 'Brevo', limit: 300, accepts: 'Brevo' },
  gmail: { label: 'Gmail', limit: 500, accepts: 'Gmail' },
  smtp: { label: 'SMTP ของบริษัท', limit: 0, accepts: 'เซิร์ฟเวอร์อีเมลของบริษัท' },
};
function mailSetupFromEnv() {
  const asked = envStr('MAIL_PROVIDER').toLowerCase();
  const kind = asked || (BREVO_API_KEY ? 'brevo' : envStr('GMAIL_USER') ? 'gmail' : envStr('SMTP_HOST') ? 'smtp' : '');
  const s = { kind, from: MAIL_FROM, account: '', smtp: null, missing: [], notes: [], problem: '' };
  if (!kind) {
    s.problem = 'ยังไม่ได้ตั้งค่าการส่งอีเมล เลือกได้ 3 แบบ: Brevo (BREVO_API_KEY), Gmail (GMAIL_USER กับ GMAIL_APP_PASSWORD) หรือ SMTP ของบริษัท (SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS) พร้อม MAIL_FROM';
    return s;
  }
  if (!MAIL_KINDS[kind]) {
    s.kind = '';
    s.problem = `MAIL_PROVIDER=${asked.slice(0, 30)} ไม่รู้จัก ใส่ได้แค่ brevo, gmail หรือ smtp`;
    return s;
  }
  if (kind === 'brevo') {
    if (!BREVO_API_KEY) s.missing.push('BREVO_API_KEY');
    if (!MAIL_FROM) s.missing.push('MAIL_FROM');
    s.account = MAIL_FROM ? MAIL_FROM.email : '';
  } else if (kind === 'gmail') {
    const user = envStr('GMAIL_USER');
    const pass = envStr('GMAIL_APP_PASSWORD').replace(/\s+/g, ''); // Google shows it as 4 groups of 4
    if (!EMAIL_RE.test(user)) s.missing.push('GMAIL_USER');
    if (!pass) s.missing.push('GMAIL_APP_PASSWORD');
    else if (pass.length !== 16) s.notes.push(`GMAIL_APP_PASSWORD ยาว ${pass.length} ตัว แต่ App Password ของ Google ยาว 16 ตัว (ไม่นับเว้นวรรค) ถ้าใส่รหัสผ่านที่ใช้ล็อกอิน Gmail จะส่งไม่ได้`);
    s.from = MAIL_FROM || (EMAIL_RE.test(user) ? { name: '', email: user } : null);
    if (MAIL_FROM && user && MAIL_FROM.email.toLowerCase() !== user.toLowerCase()) {
      s.notes.push(`Gmail จะเปลี่ยนผู้ส่งเป็น ${user} ถ้า ${MAIL_FROM.email} ไม่ได้ตั้งเป็น “Send mail as” ในบัญชี Gmail นี้`);
    }
    // override only for tests: a stand-in on STARTTLS whose certificate comes from GMAIL_SMTP_CA_FILE
    const testHost = envStr('GMAIL_SMTP_HOST');
    s.smtp = { host: testHost || 'smtp.gmail.com', port: Number(envStr('GMAIL_SMTP_PORT')) || 465, secure: !testHost, user, pass, maxConnections: 2 };
    if (testHost) s.smtp.ca = readCaFile('GMAIL_SMTP_CA_FILE', s);
    s.account = user;
  } else {
    const host = envStr('SMTP_HOST');
    const port = envStr('SMTP_PORT') ? Number(envStr('SMTP_PORT')) : 587;
    const user = envStr('SMTP_USER');
    if (!host) s.missing.push('SMTP_HOST');
    if (!(Number.isInteger(port) && port > 0 && port < 65536)) s.missing.push('SMTP_PORT (ตัวเลข เช่น 587)');
    if (user && !process.env.SMTP_PASS) s.missing.push('SMTP_PASS');
    s.from = MAIL_FROM || (EMAIL_RE.test(user) ? { name: '', email: user } : null);
    if (!s.from) s.missing.push('MAIL_FROM');
    s.smtp = {
      host, port, user, pass: process.env.SMTP_PASS || '',
      secure: envStr('SMTP_SECURE') ? envYes('SMTP_SECURE') : port === 465,
      ca: readCaFile('SMTP_CA_FILE', s),
    };
    if (envStr('SMTP_ALLOW_SELF_SIGNED')) {
      s.notes.push('SMTP_ALLOW_SELF_SIGNED เลิกใช้แล้วและไม่มีผล ระบบตรวจใบรับรองของเซิร์ฟเวอร์อีเมลทุกครั้ง'
        + (s.smtp.ca ? ' (ตรวจกับไฟล์ใน SMTP_CA_FILE) ลบบรรทัดนี้ออกจาก .env ได้' : ' ถ้าเซิร์ฟเวอร์ใช้ใบรับรองที่บริษัทออกเอง ให้ขอไฟล์ใบรับรอง (.pem) จากฝ่ายไอทีแล้วใส่ที่อยู่ไฟล์ใน SMTP_CA_FILE แทน'));
    }
    s.account = `${host}:${port}${user ? ` (${user})` : ''}`;
  }
  const lim = envStr('MAIL_DAILY_LIMIT');
  s.limit = /^\d+$/.test(lim) ? Number(lim) : MAIL_KINDS[kind].limit;
  if (lim && !/^\d+$/.test(lim)) s.notes.push(`MAIL_DAILY_LIMIT=${lim.slice(0, 20)} ไม่ใช่ตัวเลข ใช้ค่าปกติของ ${MAIL_KINDS[kind].label} แทน`);
  if (s.missing.length) s.problem = `ตั้งค่าการส่งอีเมลแบบ ${MAIL_KINDS[kind].label} ยังไม่ครบ ต้องตั้ง ${s.missing.join(', ')}`;
  return s;
}
const MAIL_SETUP = mailSetupFromEnv();
const MAIL_KIND = MAIL_KINDS[MAIL_SETUP.kind] || null;
const SENDER = MAIL_SETUP.from; // who the email says it is from
const mailConfigured = () => !MAIL_SETUP.problem;
const notConfiguredMsg = () => `${MAIL_SETUP.problem} ในไฟล์ .env แล้วรันเซิร์ฟเวอร์ใหม่ (ดูหัวข้อ “ส่งรหัสทางอีเมล” ใน README)`;
const smtpPool = mailConfigured() && MAIL_SETUP.smtp ? createSmtpPool(MAIL_SETUP.smtp) : null;
let mailCheck = null; // result of logging in to Gmail / the SMTP server at startup: { ok, error }
const MAIL_CONCURRENCY = 4;
const MAIL_STATUSES = ['pending', 'queued', 'sending', 'sent', 'failed'];

let mailRev = 1; // bumped on every recipient change; the admin page refetches the list when it moves
function mailChanged() { mailRev++; changed(); }
const recipientById = (id) => db.mail.recipients.find((r) => r.id === id);

// server stopped mid-send: queued ones go back to where they were, in-flight ones are unknown
for (const r of db.mail.recipients) {
  if (r.status === 'queued') r.status = r.prev || 'pending';
  else if (r.status === 'sending') { r.status = 'failed'; r.error = 'เซิร์ฟเวอร์หยุดระหว่างส่ง ไม่แน่ใจว่าถึงหรือไม่ กดส่งซ้ำได้'; }
  delete r.prev;
}
save();

/** one person per line: "email", "name, email", "email<TAB>name", "Name <email>" … → { entries } | { error } */
function parseRecipients(text) {
  const lines = String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return { error: 'ใส่อีเมลอย่างน้อย 1 บรรทัด' };
  if (lines.length + db.mail.recipients.length > ROSTER_MAX) return { error: `รายชื่ออีเมลรวมกันได้ไม่เกิน ${ROSTER_MAX.toLocaleString('en-US')} คน` };
  const have = new Set(db.mail.recipients.map((r) => r.email.toLowerCase()));
  const entries = []; const problems = []; let skipped = 0;
  for (const [i, line] of lines.entries()) {
    const found = line.match(/[^\s<>()[\]\\,;:"']+@[^\s<>()[\]\\,;:"']+/g) || [];
    if (found.length !== 1) { problems.push(`บรรทัด ${i + 1}: ${found.length ? 'มีอีเมลมากกว่าหนึ่งอัน' : 'ไม่พบอีเมล'}`); continue; }
    const email = found[0].replace(/\.+$/, '');
    if (email.length > 254 || !EMAIL_RE.test(email)) { problems.push(`บรรทัด ${i + 1}: อีเมล ${email.slice(0, 60)} ไม่ถูกต้อง`); continue; }
    const name = line.replace(found[0], ' ').replace(/[<>"'\t,;]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
    const key = email.toLowerCase();
    if (have.has(key)) { skipped++; continue; }
    have.add(key);
    entries.push({ email, name });
  }
  if (problems.length) return { error: problems.slice(0, 5).join(' · ') + (problems.length > 5 ? ` · และอีก ${problems.length - 5} จุด` : '') + ' — ยังไม่ได้เพิ่มใครเลย แก้แล้วกดเพิ่มอีกครั้ง' };
  return { entries, skipped };
}

function mailSummary() {
  const used = usedCodes(); const url = voteUrl();
  const n = Object.fromEntries(MAIL_STATUSES.map((s) => [s, 0]));
  let usedN = 0; let stale = 0;
  for (const r of db.mail.recipients) {
    n[r.status]++;
    if (used.has(r.code)) usedN++;
    if (r.status === 'sent' && r.sentUrl !== url) stale++;
  }
  return {
    configured: mailConfigured(),
    from: SENDER ? (SENDER.name ? `${SENDER.name} <${SENDER.email}>` : SENDER.email) : null,
    provider: MAIL_KIND && {
      kind: MAIL_SETUP.kind, label: MAIL_KIND.label, accepts: MAIL_KIND.accepts, account: MAIL_SETUP.account,
      limit: MAIL_SETUP.limit, sent24h: sentLast24h(),
    },
    problem: MAIL_SETUP.problem, notes: MAIL_SETUP.notes, check: mailCheck,
    total: db.mail.recipients.length, pending: n.pending, sending: n.queued + n.sending, sent: n.sent, failed: n.failed,
    used: usedN, stale, lastError: db.mail.lastError || '', rev: mailRev,
  };
}

/* emails sent in the last 24 hours, in hourly buckets (UTC "YYYY-MM-DDTHH"), so the admin can see
 * how much of a daily limit is left. Only counts what this server sent, test emails included. */
db.mail.hourly = db.mail.hourly || {};
const hourKey = (t) => new Date(t).toISOString().slice(0, 13);
function sentLast24h() {
  const from = hourKey(Date.now() - 23 * 3600e3);
  return Object.entries(db.mail.hourly).reduce((n, [k, v]) => (k >= from ? n + v : n), 0);
}
function countSent() {
  const k = hourKey(Date.now());
  db.mail.hourly[k] = (db.mail.hourly[k] || 0) + 1;
  const old = hourKey(Date.now() - 48 * 3600e3);
  for (const key of Object.keys(db.mail.hourly)) if (key < old) delete db.mail.hourly[key];
}

/** email links work from anywhere only when the event link is public (https); a LAN link needs the venue Wi-Fi */
const publicLink = () => /^https:\/\//i.test(db.event.publicUrl || '');

async function buildMail(r, base, sample = false) {
  const link = sample ? base : codeLink(base, r.code);
  const png = await QRCode.toBuffer(link, { type: 'png', margin: 2, width: 400, errorCorrectionLevel: 'M' });
  // Brevo can't embed images (no cid:), so the QR goes along as an attachment, and is also shown
  // in the body from this server when the link is public (mail apps fetch images from the internet).
  // Gmail / SMTP send the message whole, so the QR rides inside it and always shows in the body.
  const inline = !!MAIL_SETUP.smtp;
  const img = inline ? 'cid:qr-vote@contest-vote' : !sample && publicLink() ? `${base}api/mail-qr/${r.code}.png?s=${codeSig(r.code)}` : null;
  const ev = db.event.name;
  const code = sample ? 'ABCD-EFGH (ตัวอย่าง)' : fmtCode(r.code);
  const hello = r.name ? `สวัสดีคุณ${r.name.replace(/^คุณ\s*/, '')}` : 'สวัสดีค่ะ';
  const wifi = publicLink() ? '' : 'ลิงก์นี้เปิดได้เมื่อมือถือต่อ Wi-Fi ของงานเท่านั้น';
  const e = esc;
  const font = "'Anuphan','Noto Sans Thai','Leelawadee UI',Tahoma,Arial,sans-serif";
  const html = `<!doctype html><html lang="th"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${e(ev)}</title></head>
<body style="margin:0;padding:0;background:#f7f4f3">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f7f4f3"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#ffffff;border:1px solid #e4dcda;border-radius:14px;font-family:${font};color:#1f1715">
<tr><td style="padding:28px 28px 4px">
  <p style="margin:0 0 6px;font-size:14px;color:#6b5f5c">${e(ev)}</p>
  <h1 style="margin:0 0 12px;font-size:22px;line-height:1.5">${e(hello)}</h1>
  <p style="margin:0;font-size:16px;line-height:1.7">นี่คือรหัสโหวตของคุณ กดปุ่มด้านล่างแล้วเข้าโหวตได้เลย ไม่ต้องกรอกรหัส</p>
</td></tr>
<tr><td align="center" style="padding:20px 28px">
  <a href="${e(link)}" style="display:inline-block;background:#b42318;color:#ffffff;text-decoration:none;font-weight:700;font-size:18px;line-height:1.5;padding:14px 40px;border-radius:10px">เข้าโหวต</a>
  ${wifi ? `<p style="margin:10px 0 0;font-size:14px;color:#8a5300">${wifi}</p>` : ''}
</td></tr>
<tr><td align="center" style="padding:0 28px 8px;font-size:14px;line-height:1.7;color:#6b5f5c">
  ${img ? `<img src="${e(img)}" width="180" height="180" alt="QR สำหรับเข้าโหวต" style="display:block;margin:0 auto 6px;border:0">หรือสแกน QR นี้ด้วยมือถือ`
    : 'ถ้าเปิดอีเมลบนคอมพิวเตอร์ สแกน QR ในไฟล์แนบ (qr-vote.png) ด้วยมือถือได้เลย'}
</td></tr>
<tr><td align="center" style="padding:12px 28px 24px">
  <p style="margin:0;font-size:14px;color:#6b5f5c">รหัสโหวต</p>
  <p style="margin:2px 0 6px;font-size:28px;font-weight:700;letter-spacing:2px;font-family:Menlo,Consolas,monospace">${e(code)}</p>
  <p style="margin:0;font-size:14px;line-height:1.7;color:#6b5f5c">ถ้ากดลิงก์ไม่ได้ ให้เปิด ${e(base)} แล้วกรอกรหัสนี้</p>
</td></tr>
<tr><td style="padding:14px 28px;border-top:1px solid #e4dcda;font-size:13px;line-height:1.7;color:#6b5f5c">รหัสนี้ใช้ได้หนึ่งคน อย่าส่งต่อให้คนอื่น เปลี่ยนใจได้จนกว่าหัวข้อจะปิดโหวต</td></tr>
</table></td></tr></table></body></html>`;
  const text = [ev, '', hello, 'นี่คือรหัสโหวตของคุณ เปิดลิงก์นี้แล้วเข้าโหวตได้เลย:', link, wifi, '',
    `รหัสโหวต: ${code}`, `ถ้าเปิดลิงก์ไม่ได้ ให้เปิด ${base} แล้วกรอกรหัสนี้`, '', 'รหัสนี้ใช้ได้หนึ่งคน อย่าส่งต่อให้คนอื่น'].filter((l, i, a) => l || a[i - 1]).join('\n');
  return {
    sender: SENDER.name ? SENDER : { name: ev.slice(0, 70), email: SENDER.email },
    to: [r.name ? { email: r.email, name: r.name } : { email: r.email }],
    subject: `รหัสโหวตของคุณ · ${ev}`,
    htmlContent: html, textContent: text,
    attachment: [{ name: 'qr-vote.png', content: png.toString('base64'), ...(inline ? { cid: 'qr-vote@contest-vote' } : {}) }],
    tags: ['vote-code'],
  };
}
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

class MailError extends Error { constructor(msg, fatal) { super(msg); this.fatal = fatal; } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** one email through Brevo, retrying rate limits and server hiccups. fatal = every other email would fail the same way */
async function sendBrevo(payload) {
  for (let attempt = 0; ; attempt++) {
    let res; let body = {};
    try {
      res = await fetch(BREVO_API_URL, {
        method: 'POST', body: JSON.stringify(payload), signal: AbortSignal.timeout(20000),
        headers: { 'api-key': BREVO_API_KEY, 'content-type': 'application/json', accept: 'application/json' },
      });
      body = await res.json().catch(() => ({}));
    } catch {
      if (attempt < 2) { await sleep(2000 * (attempt + 1)); continue; }
      throw new MailError('ต่อระบบส่งอีเมล (Brevo) ไม่ได้ ตรวจว่าเครื่องนี้ต่ออินเทอร์เน็ตอยู่', true);
    }
    if (res.ok) return body;
    const detail = String(body.message || body.code || '').replace(/\s+/g, ' ').slice(0, 200);
    if ((res.status === 429 || res.status >= 500) && attempt < 3) {
      await sleep(Math.min(30, Number(res.headers.get('retry-after')) || 3 * (attempt + 1)) * 1000);
      continue;
    }
    if (res.status === 401) throw new MailError(`Brevo ไม่รับ API key ตรวจค่า BREVO_API_KEY หรือถ้าเปิดจำกัด IP ใน Brevo ไว้ ต้องเพิ่ม IP ของเครื่องนี้ (${detail})`, true);
    if (res.status === 402) throw new MailError(`โควตาส่งอีเมลของ Brevo หมด (แผนฟรีส่งได้ 300 ฉบับต่อวัน) ส่งต่อพรุ่งนี้หรืออัปเกรดแผน (${detail})`, true);
    if (res.status === 403) throw new MailError(`Brevo ยังไม่อนุญาตให้บัญชีนี้ส่งอีเมล (${detail})`, true);
    if (res.status === 400 && /sender/i.test(detail)) throw new MailError(`อีเมลผู้ส่ง ${MAIL_FROM.email} ยังไม่ได้ยืนยันใน Brevo (Senders) (${detail})`, true);
    if (res.status === 429) throw new MailError(`Brevo ให้รอก่อนเพราะส่งถี่เกินไป กดส่งซ้ำอีกสักครู่ (${detail})`, true);
    throw new MailError(`Brevo ไม่รับอีเมลนี้ (${res.status}${detail ? ': ' + detail : ''})`, false);
  }
}

/** an SMTP failure in words the admin can act on. retry = worth trying again in a moment */
function smtpMailError(e) {
  const gmail = MAIL_SETUP.kind === 'gmail';
  const who = gmail ? 'Gmail' : 'เซิร์ฟเวอร์อีเมล';
  const { host, port } = MAIL_SETUP.smtp;
  const detail = String(e.response || e.message || '').replace(/\s+/g, ' ').slice(0, 200);
  const err = (msg, fatal, retry = false) => Object.assign(new MailError(`${msg} (${detail})`, fatal), { retry });
  const quota = /5\.4\.5|daily.{0,20}(limit|quota)|quota|limit exceeded|too many (messages|emails)/i.test(detail);
  const noPw = 'ระบบหยุดก่อนส่งรหัสผ่านหรืออีเมลใด ๆ';
  if (e.code === 'ENOTLS' || (e.stage === 'starttls' && e.code !== 'ETLS')) {
    return err(gmail ? `Gmail ไม่ยอมเริ่มการเชื่อมต่อแบบเข้ารหัส ${noPw} เครือข่ายนี้อาจดักการเชื่อมต่อไว้ ลองเครือข่ายอื่น`
      : `${host}:${port} ไม่ยอมเข้ารหัสด้วย STARTTLS ${noPw} เพราะส่งแบบไม่เข้ารหัสแล้วคนที่อยู่เครือข่ายเดียวกันดักรหัสผ่านได้ · `
        + 'ถ้าเซิร์ฟเวอร์ใช้พอร์ต 465 ให้ตั้ง SMTP_PORT=465 (หรือ SMTP_SECURE=true) · ถ้าเซิร์ฟเวอร์รองรับ STARTTLS อยู่แล้ว แปลว่ามีคนในเครือข่ายตัดการเข้ารหัสออก ลองเครือข่ายอื่น · '
        + 'ถ้าเซิร์ฟเวอร์ไม่รองรับการเข้ารหัสเลย ใช้กับระบบนี้ไม่ได้ ให้ฝ่ายไอทีเปิด STARTTLS หรือใช้ Gmail/Brevo แทน', true);
  }
  if (e.code === 'ETLS') {
    if (gmail) return err(`เชื่อมต่อ Gmail แบบเข้ารหัสไม่ได้ (ใบรับรองไม่ผ่านการตรวจ) ${noPw} เครือข่ายนี้อาจดักการเชื่อมต่อไว้ ลองเครือข่ายอื่น`, true);
    if (e.tls === 'cert') {
      return err(`ใบรับรองของ ${host}:${port} ไม่ผ่านการตรวจ ${noPw} · ถ้าเซิร์ฟเวอร์ใช้ใบรับรองที่บริษัทออกเอง ให้ขอไฟล์ใบรับรองของบริษัท (.pem) จากฝ่ายไอทีแล้วใส่ที่อยู่ไฟล์ใน SMTP_CA_FILE`
        + `${MAIL_SETUP.smtp.ca ? ' (ไฟล์ใน SMTP_CA_FILE ตอนนี้ไม่ใช่ใบที่ออกใบรับรองนี้ หรือใบรับรองหมดอายุ)' : ''} · ถ้าไม่ได้ใช้ใบรับรองของบริษัท อาจมีคนดักการเชื่อมต่ออยู่`, true);
    }
    if (e.tls === 'name') {
      return err(`ใบรับรองของเซิร์ฟเวอร์ไม่ได้ออกให้ชื่อ ${host} ${noPw} · ตั้ง SMTP_HOST ให้ตรงกับชื่อในใบรับรอง (ถามฝ่ายไอที เช่นใช้ชื่อเต็มแทน IP) · ถ้าชื่อถูกแล้ว อาจมีคนดักการเชื่อมต่ออยู่`, true);
    }
    return err(`เชื่อมต่อ ${host}:${port} แบบเข้ารหัสไม่ได้ ${noPw} · พอร์ต 465 ใช้ SMTP_SECURE=true ส่วน 587 หรือ 25 ใช้ SMTP_SECURE=false · ถ้าเซิร์ฟเวอร์ใช้ใบรับรองที่บริษัทออกเอง ใส่ไฟล์ใบรับรองใน SMTP_CA_FILE`, true);
  }
  if (e.code === 'ECONNECTION' || e.code === 'ETIMEDOUT' || !e.responseCode) {
    return err(`ต่อ ${who} (${host}:${port}) ไม่ได้ ตรวจว่าเครื่องนี้ต่ออินเทอร์เน็ตอยู่${gmail ? '' : ' ชื่อ host กับพอร์ตถูก'} และเครือข่ายไม่ได้บล็อกพอร์ต ${port}`, true, true);
  }
  if (quota) return err(`${who} แจ้งว่าส่งครบโควตาแล้ว${gmail ? ' (Gmail ส่งได้ราววันละ 500 ฉบับ บัญชี Google Workspace ราว 2,000)' : ''} รอให้ครบ 24 ชั่วโมงแล้วกด “ส่งอีกครั้งให้ที่ไม่สำเร็จ”`, true);
  if (e.stage === 'auth' || e.responseCode === 535 || e.responseCode === 534) {
    return err(gmail ? 'Gmail ไม่รับรหัสผ่าน ต้องใช้ App Password 16 ตัว ไม่ใช่รหัสผ่านที่ใช้ล็อกอิน และ GMAIL_USER ต้องเป็นบัญชีเดียวกับที่สร้าง App Password (ดู README)'
      : 'เซิร์ฟเวอร์อีเมลไม่รับชื่อผู้ใช้หรือรหัสผ่าน ตรวจ SMTP_USER และ SMTP_PASS', true);
  }
  if (e.responseCode === 530) return err(`${who} ให้ล็อกอินก่อนส่ง ตั้ง SMTP_USER และ SMTP_PASS`, true);
  if (e.responseCode >= 400 && e.responseCode < 500) return err(`${who} ให้รอก่อน (อาจส่งถี่เกินไป) กดส่งซ้ำอีกสักครู่`, true, true);
  if (/relay/i.test(detail)) return err(`${who} ไม่ยอมส่งออกไปนอกองค์กร (relay) ต้องล็อกอินด้วย SMTP_USER/SMTP_PASS หรือให้ฝ่ายไอทีอนุญาตเครื่องนี้`, true);
  if (e.stage === 'mail') return err(`${who} ไม่ให้ส่งในชื่อ ${SENDER.email} ตรวจ MAIL_FROM ว่าเป็นอีเมลที่บัญชีนี้ใช้ส่งได้`, true);
  if (e.stage === 'rcpt') return err(`${who} ไม่รับอีเมลผู้รับนี้`, false);
  return err(`${who} ไม่รับอีเมลนี้`, false);
}

/** one email through Gmail / SMTP, retrying dropped connections and "try again later" */
async function sendSmtp(p) {
  const msg = {
    from: p.sender, to: p.to[0], subject: p.subject, html: p.htmlContent, text: p.textContent,
    attachments: p.attachment.map((a) => ({ filename: a.name, content: Buffer.from(a.content, 'base64'), cid: a.cid })),
  };
  for (let attempt = 0; ; attempt++) {
    try { return await smtpPool.send(msg); } catch (e) {
      const me = smtpMailError(e);
      if (me.retry && attempt < 2) { await sleep(3000 * (attempt + 1)); continue; }
      throw me;
    }
  }
}
const sendMail = (payload) => (MAIL_SETUP.smtp ? sendSmtp(payload) : sendBrevo(payload));

const mailQueue = [];
let mailActive = 0;
function queueMail(list) {
  for (const r of list) { r.prev = r.status; r.status = 'queued'; mailQueue.push(r.id); }
  mailChanged();
  pumpMail();
}
function pumpMail() {
  while (mailActive < MAIL_CONCURRENCY && mailQueue.length) {
    const r = recipientById(mailQueue.shift());
    if (!r || r.status !== 'queued') continue;
    mailActive++;
    deliverMail(r).finally(() => { mailActive--; pumpMail(); });
  }
}
async function deliverMail(r) {
  r.status = 'sending'; mailChanged();
  const base = voteUrl();
  try {
    const res = await sendMail(await buildMail(r, base));
    Object.assign(r, { status: 'sent', error: '', sends: (r.sends || 0) + 1, sentAt: new Date().toISOString(), sentUrl: base, messageId: res.messageId || null });
    db.mail.lastError = '';
    countSent();
    if (mailCheck && !mailCheck.ok) mailCheck = { ok: true, error: '' };
  } catch (e) {
    Object.assign(r, { status: 'failed', error: e.message, failedAt: new Date().toISOString() });
    if (e.fatal) {
      // the same problem would hit everyone still waiting: stop here instead of trying each one
      db.mail.lastError = e.message;
      for (const id of mailQueue.splice(0)) {
        const q = recipientById(id);
        if (q && q.status === 'queued') Object.assign(q, { status: 'failed', error: 'ยังไม่ได้ส่ง: ' + e.message, failedAt: r.failedAt });
      }
      console.log('[!] ส่งอีเมลไม่ได้: ' + e.message);
    }
  }
  delete r.prev;
  mailChanged();
}

/* ---------------- roster (name mode) ---------------- */

// tolerant match key: Unicode-normalised, case-insensitive, all whitespace / zero-width chars removed
const normKey = (s) => String(s || '').normalize('NFC').toLowerCase().replace(/[\s​-‍⁠﻿]+/g, '');

let rosterIdx = null;
function rosterIndex() {
  if (rosterIdx) return rosterIdx;
  const byId = new Map(); const byCode = new Map(); const byName = new Map();
  for (const r of db.roster) {
    byId.set(r.id, r);
    if (r.code) byCode.set(normKey(r.code), r);
    const k = normKey(r.name);
    if (!byName.has(k)) byName.set(k, []);
    byName.get(k).push(r);
  }
  return (rosterIdx = { byId, byCode, byName });
}
/** → { entry } | { ambiguous: true } | {} */
function lookupRoster(input) {
  const k = normKey(input);
  if (!k) return {};
  const idx = rosterIndex();
  if (idx.byCode.has(k)) return { entry: idx.byCode.get(k) };
  const list = idx.byName.get(k) || [];
  if (list.length === 1) return { entry: list[0] };
  if (list.length > 1) return { ambiguous: true };
  return {};
}

function parseRoster(text) {
  const lines = String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length > ROSTER_MAX) return { error: `ใส่รายชื่อได้ไม่เกิน ${ROSTER_MAX.toLocaleString('en-US')} คน` };
  const entries = [];
  const seenCode = new Map(); const nameCount = new Map();
  const problems = [];
  for (const [i, line] of lines.entries()) {
    const cut = line.search(/[\t,]/);
    let code = cut > 0 ? line.slice(0, cut).trim() : '';
    let name = (cut > 0 ? line.slice(cut + 1) : line).replace(/[\t,]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (!name) { name = code; code = ''; }
    code = code.slice(0, 40); name = name.slice(0, 120);
    if (normKey(name).length < 2) { problems.push(`บรรทัด ${i + 1}: ชื่อสั้นเกินไป`); continue; }
    if (code) {
      const ck = normKey(code);
      if (seenCode.has(ck)) problems.push(`รหัสพนักงาน ${code} ซ้ำกัน (บรรทัด ${seenCode.get(ck)} และ ${i + 1})`);
      seenCode.set(ck, i + 1);
    }
    const nk = normKey(name);
    nameCount.set(nk, [...(nameCount.get(nk) || []), { line: i + 1, code }]);
    entries.push({ code, name });
  }
  for (const list of nameCount.values()) {
    if (list.length > 1 && list.some((x) => !x.code)) problems.push(`ชื่อซ้ำกันที่บรรทัด ${list.map((x) => x.line).join(', ')} — ใส่รหัสพนักงานหน้าชื่อเพื่อแยกคน`);
  }
  if (problems.length) return { error: problems.slice(0, 5).join(' · ') + (problems.length > 5 ? ` · และอีก ${problems.length - 5} จุด` : '') };
  // keep ids stable so people already linked to an entry stay linked
  const old = rosterIndex();
  const used = new Set();
  for (const e of entries) {
    let prev = e.code && old.byCode.get(normKey(e.code));
    if (!prev) { const same = old.byName.get(normKey(e.name)) || []; if (same.length === 1) prev = same[0]; }
    e.id = prev && !used.has(prev.id) ? prev.id : newId('r');
    used.add(e.id);
  }
  return { entries };
}
const rosterText = () => db.roster.map((r) => (r.code ? `${r.code}, ${r.name}` : r.name)).join('\n');

/** name-mode voters must still be on the roster; other kinds always count as listed */
function listedVoter(v) {
  if (v.kind !== 'name') return true;
  return typeof v.key === 'string' && v.key.startsWith('r:') && rosterIndex().byId.has(v.key.slice(2));
}
/* ---------------- who joined with a code: name + department (code mode only) ----------------
 * A guest who joins with a vote code (card, desk or email) tells us their name and department once, before voting.
 * A name the admin gave (an emailed recipient's name) stays fixed: only the department is asked then.
 * Admin pages only: never in public or big-screen state, never attached to cheers or linked to ballots. */
const PROFILE_NAME_MAX = 40;
const PROFILE_DEPT_MAX = 24;
const codeHow = (v) => (db.codes[v.key]?.mail ? 'email' : db.codes[v.key]?.desk ? 'desk' : 'card');
/** the admin-given name for this voter (emailed recipient with a name), or null */
function fixedProfileName(v) {
  const r = v.kind === 'code' && db.codes[v.key]?.mail ? recipientById(db.codes[v.key].mail) : null;
  return r?.name ? r.name : null;
}
function profileOf(v) {
  if (v.kind !== 'code') return null;
  const fixed = fixedProfileName(v);
  return { name: fixed || v.profile?.name || '', dept: v.profile?.dept || '', fixedName: !!fixed };
}
const needsProfile = (v) => { const p = profileOf(v); return !!p && (!p.name || !p.dept); };

function unlistedVoterIds() {
  return Object.values(db.voters).filter((v) => v.kind === 'name' && !listedVoter(v)).map((v) => v.id);
}

/* ---------------- rate limits (token buckets, in memory) ---------------- */

function bucket(capacity, perSec) {
  const m = new Map();
  function get(key) {
    const now = Date.now();
    let b = m.get(key);
    if (!b) { b = { t: capacity, at: now }; m.set(key, b); }
    else { b.t = Math.min(capacity, b.t + ((now - b.at) / 1000) * perSec); b.at = now; }
    return b;
  }
  return {
    wait(key) { const b = get(key); return b.t >= 1 ? 0 : Math.ceil((1 - b.t) / perSec); }, // seconds
    take(key) { get(key).t -= 1; },
    sweep() { const now = Date.now(); for (const [k, b] of m) if (b.t + ((now - b.at) / 1000) * perSec >= capacity) m.delete(k); },
  };
}
const limits = {
  loginIp: bucket(5, 1 / 60),     // 5 wrong passwords, then 1 per minute per address
  loginAll: bucket(50, 1 / 3),    // and never more than ~20 per minute from everywhere together
  joinFailIp: bucket(20, 1 / 5),  // wrong codes / names: 20, then 12 per minute per address
  joinFailAll: bucket(200, 2),    // and ~120 per minute from everywhere together
  openJoinIp: bucket(300, 1),     // open mode: a crowd behind one router fits in the burst
};
setInterval(() => { for (const l of Object.values(limits)) l.sweep(); nameGuesses.sweep(); sweepPow(); pruneAdminSessions(); }, 60 * 1000).unref();
const fmtWait = (sec) => (sec < 60 ? `${sec} วินาที` : `${Math.ceil(sec / 60)} นาที`);

/* ---------------- name mode: proof-of-work instead of a lockout ----------------
 * Everyone at the event shares one Wi-Fi address, so "N wrong names per address → wait" lets
 * one prankster lock the whole room out. Name mode never refuses a name that is on the roster;
 * instead every attempt carries a small puzzle solved by the phone (pow.js), and the puzzle gets
 * harder while wrong names keep arriving from that address. Calm: ~1 ms. Under a flood: a few
 * seconds per attempt on a phone, which also caps how fast a script can try names. */

/** counter that fades out (e^-t/tau): roughly "events in the last tau seconds" */
function decaying(tauSec) {
  const m = new Map();
  const now = () => Date.now() / 1000;
  const val = (e, t) => (e ? e.v * Math.exp(-(t - e.at) / tauSec) : 0);
  return {
    get(key) { return val(m.get(key), now()); },
    add(key) { const t = now(); m.set(key, { v: val(m.get(key), t) + 1, at: t }); },
    sweep() { const t = now(); for (const [k, e] of m) if (val(e, t) < 0.05) m.delete(k); },
  };
}
const nameGuesses = decaying(60);
const POW_BASE = 10, POW_MAX = 21, POW_SLACK = 2, POW_TTL_MS = 5 * 60 * 1000;
function powBits(ip) {
  const p = Math.max(nameGuesses.get(ip), nameGuesses.get('*') / 4); // many addresses at once also count
  return Math.min(POW_MAX, POW_BASE + 2 * Math.floor(Math.log2(1 + p / 4)));
}
const powMac = (ip, body) => crypto.createHmac('sha256', db.secret).update('pow:' + ip + ':' + body).digest('base64url').slice(0, 22);
function issuePow(ip) {
  const bits = powBits(ip);
  const body = `${bits}.${Date.now() + POW_TTL_MS}.${crypto.randomBytes(9).toString('base64url')}`;
  return { c: `${body}.${powMac(ip, body)}`, bits };
}
const powUsed = new Map(); // challenge -> expiresAt (one attempt per solved puzzle)
function sweepPow() { const now = Date.now(); for (const [c, exp] of powUsed) if (exp <= now) powUsed.delete(c); }
function leadingZeroBits(buf) {
  let n = 0;
  for (const b of buf) { if (b === 0) { n += 8; continue; } return n + Math.clz32(b) - 24; }
  return n;
}
/** → null when the puzzle is valid for this address now, else the reason (client just retries) */
function checkPow(pow, ip) {
  const c = String(pow?.c || ''); const x = String(pow?.x ?? '');
  const m = /^(\d{1,2})\.(\d{13})\.[\w-]{12}\.([\w-]{22})$/.exec(c);
  if (!m || !/^\d{1,15}$/.test(x) || !safeEqual(m[3], powMac(ip, c.slice(0, c.lastIndexOf('.'))))) return 'bad';
  const bits = Number(m[1]); const exp = Number(m[2]);
  if (exp <= Date.now()) return 'expired';
  if (powUsed.has(c)) return 'used';
  if (bits < powBits(ip) - POW_SLACK) return 'stale'; // puzzles solved before a flood don't stay cheap
  const h = sha256(crypto.createHash('sha256').update(c).digest('hex') + x);
  if (leadingZeroBits(h) < bits) return 'bad';
  powUsed.set(c, exp);
  return null;
}
let lastGuessWarn = 0;
function nameGuessFailed(ip) {
  nameGuesses.add(ip); nameGuesses.add('*');
  if (powBits(ip) >= 18 && Date.now() - lastGuessWarn > 60000) {
    lastGuessWarn = Date.now();
    console.log(`[!] มีการกรอกชื่อที่ไม่อยู่ในรายชื่อถี่ผิดปกติจาก ${ip} — ระบบเพิ่มความยากการกรอกชื่อแล้ว (คนในรายชื่อยังเข้าได้)`);
  }
}

/* ---------------- results ---------------- */

/** special points per contestant in a topic */
function bonusOf(topic) {
  const out = {};
  for (const b of db.bonus[topic.id] || []) out[b.contestantId] = (out[b.contestantId] || 0) + b.total;
  return out;
}
/** what the big screen calls the special points: the type's name when the topic only has one kind, else a general
 * word. Points typed in by hand count as the general word, so their admin-only note never reaches the screen. */
function bonusLabel(topic) {
  const names = new Set((db.bonus[topic.id] || []).map((b) => (b.typeId ? b.name : 'คะแนนพิเศษ')));
  return names.size === 1 ? [...names][0] : 'คะแนนพิเศษ';
}
// rows carry votes, special points (bonus) and total = votes + bonus; the ranking goes by total
function tally(topic) {
  const counts = Object.fromEntries(topic.contestants.map((c) => [c.id, 0]));
  const ballots = db.ballots[topic.id] || {};
  for (const picks of Object.values(ballots)) for (const cid of picks) if (cid in counts) counts[cid]++;
  const bonus = bonusOf(topic);
  const rows = topic.contestants.map((c) => {
    const b = bonus[c.id] || 0;
    return { ...c, votes: counts[c.id], bonus: b, total: counts[c.id] + b };
  });
  // competition ranking (1,1,3) for tables/CSV
  const sorted = [...rows].sort((a, b) => b.total - a.total || a.number.localeCompare(b.number, 'th', { numeric: true }));
  sorted.forEach((r, i) => { r.rank = i > 0 && r.total === sorted[i - 1].total ? sorted[i - 1].rank : i + 1; });
  return { voters: Object.keys(ballots).length, rows, sorted };
}

// Podium: top 3 distinct totals (> 0). Ties share a place. Each winner carries its votes / special points split.
function podium(topic) {
  const { sorted } = tally(topic);
  const levels = [...new Set(sorted.filter((r) => r.total > 0).map((r) => r.total))].slice(0, 3);
  return levels.map((v, i) => ({
    place: i + 1, votes: v,
    winners: sorted.filter((r) => r.total === v).map((r) => ({ ...pub(r), votes: r.votes, bonus: r.bonus })),
  }));
}
const pub = (c) => ({ id: c.id, number: c.number, name: c.name, photo: c.photo || null });

/* ---------------- snapshots ---------------- */

/** what guests see, without the clock: the stream compares this to tell a real change from a tick of the clock */
function voterView() {
  return {
    event: { name: db.event.name, accessMode: db.event.accessMode },
    // now: the contestant the big screen is introducing (number and name only, and only during the intro), so the
    // cheer bar can name who the cheers are for; the next ones stay hidden as on the screen itself
    cheer: { open: cheerOpen(), emoji: db.cheer.emoji, text: db.cheer.text, set: CHEER_EMOJI, now: introNow() },
    voteUrl: voteUrl(),
    booth: { drive: !!GDRIVE },
    // live: the auto topic is open, so a new entry shows at once (otherwise it waits for voting to open)
    // topics taking guest photos: only id and title (and how a new photo shows) — never a draft's contestants;
    // guestVoting false: a special-points-only round, so the landing page does not promise votes
    // note: the organisers' own line for the "ยังไม่ได้ส่ง" card (entryNote, only when its automatic line is switched off)
    entries: { topics: entryTopics().map((t) => ({ id: t.id, title: t.title, auto: t.entries.mode !== 'review', live: t.status === 'open', guestVoting: t.guestVoting !== false, ...(t.entryNoteOn && t.entryNote ? { note: t.entryNote } : {}) })), departments: db.event.departments },
    topics: db.topics
      .filter((t) => t.status !== 'draft')
      // guestVoting false: a special-points-only round (no pick buttons); its guestNote (e.g. where to buy) is public only
      // then, and not after the round closes (buying is over). voteNote (the organisers' line under the title) is public
      // only while guests can vote in it (open, guest voting on) and the admin switched the automatic line off
      .map((t) => ({ id: t.id, title: t.title, maxVotes: t.maxVotes, status: t.status, closesAt: t.status === 'open' ? t.closesAt || null : null, guestVoting: t.guestVoting !== false, ...(t.guestVoting === false && t.status !== 'closed' && t.guestNote ? { guestNote: t.guestNote } : {}), ...(t.guestVoting !== false && t.status === 'open' && t.voteNoteOn && t.voteNote ? { voteNote: t.voteNote } : {}), contestants: t.contestants.map(pub) })),
  };
}
// now: pages correct their countdowns for a phone clock that is off. It changes on every snapshot, so pages leave
// it out when they check whether anything changed (liveStream in common.js), and so does the voter stream below.
const voterState = () => ({ ...voterView(), now: Date.now() });

function screenState() {
  const s = db.screen;
  const topic = s.topicId ? findTopic(s.topicId) : null;
  // a draft outside the intro is not named either (not even its id): the screen shows its lobby
  const shown = topic && (s.mode === 'intro' || topic.status !== 'draft') ? topic : null;
  let screen = { topicId: shown ? shown.id : null, mode: s.mode, revealStep: s.revealStep };
  if (topic && s.mode === 'intro') {
    // the intro runs before voting opens, so the topic may still be a draft (drafts are otherwise never public).
    // Only contestants already presented are sent: the next ones stay a surprise even to someone reading this API.
    const n = topic.contestants.length;
    const i = Math.min(s.introIndex || 0, Math.max(n - 1, 0));
    screen.intro = { title: topic.title, total: n, index: i, shown: topic.contestants.slice(0, i + 1).map(pub) };
    return { ...voterState(), screen, cheers: cheerFeed() };
  }
  // a draft's contestants are private (outside the intro): its ids, counts and voter number never reach the screen
  if (topic && topic.status !== 'draft') {
    const t = tally(topic);
    screen.voters = t.voters;
    if (s.mode === 'live') {
      // counts are totals (votes + special points); bonus lists only contestants that have special points
      screen.counts = Object.fromEntries(t.rows.map((r) => [r.id, r.total]));
      const withBonus = t.rows.filter((r) => r.bonus > 0);
      if (withBonus.length) { screen.bonus = Object.fromEntries(withBonus.map((r) => [r.id, r.bonus])); screen.bonusLabel = bonusLabel(topic); }
    }
    if (s.mode === 'reveal' && topic.status === 'closed') {
      const p = podium(topic);
      // send only places already revealed (step 1 → 3rd place, step 3 → all)
      screen.podiumSize = p.length;
      screen.podium = p.filter((x) => x.place > 3 - s.revealStep);
      if ((db.bonus[topic.id] || []).length) screen.bonusLabel = bonusLabel(topic);
    }
  }
  return { ...voterState(), screen, cheers: cheerFeed() };
}

function adminState() {
  const unlisted = new Set(unlistedVoterIds());
  const unlistedWithVotes = [...unlisted].filter((id) => Object.values(db.ballots).some((b) => b[id])).length;
  return {
    event: db.event,
    bonusTypes: db.bonusTypes,
    lanUrl: lanUrl(),
    voteUrl: voteUrl(),
    httpsPort: httpsReady ? HTTPS_PORT : null,
    screen: db.screen,
    cheer: {
      emoji: db.cheer.emoji, text: db.cheer.text, words: db.cheer.words, muted: Object.keys(db.cheer.muted).length,
      recent: cheerTexts.slice(-30).reverse().map((c) => ({ id: c.id, at: c.at, v: c.v, hidden: cheerHidden.has(c.id), muted: !!db.cheer.muted[c.voterId] })),
    },
    topics: db.topics.map((t) => {
      const r = tally(t);
      return { ...t, voters: r.voters, results: r.sorted, bonus: db.bonus[t.id] || [] };
    }),
    // printed-card codes only; emailed codes are counted under mail
    // deleteBlocked: card or desk codes have ballots, so "ลบรหัส" is refused until the votes are reset
    codes: { total: Object.keys(db.codes).filter(isCardCode).length, used: [...usedCodes()].filter(isCardCode).length, deleteBlocked: cardCodeVotes(), sentTo: Object.values(db.codes).filter((c) => c.sentTo).length },
    desk: { handed: db.desk.handed || 0, codes: Object.keys(db.codes).filter(isDeskCode).length },
    mail: mailSummary(),
    publicLink: publicLink(),
    roster: { count: db.roster.length, unlistedWithVotes },
    voterCount: Object.keys(db.voters).length,
    participants: (() => { const p = participants(); return { joined: p.joined, filled: p.filled }; })(), // counts only; the list loads on demand
    ballotCount: totalBallots(),
    entries: [...db.entries].reverse().map(({ voterId, device, ...e }) => e),
    drive: GDRIVE ? { email: GDRIVE.email, ...GDRIVE.status } : null,
    now: Date.now(),
  };
}

/* ---------------- cheers: text and emoji floating over the big screen ----------------
 * Never written to disk: messages live in memory for a few seconds (and the last 30 texts for
 * the admin's list) and are gone on restart. Only signed-in voters can send. Text shows at once,
 * so the guards are: fixed emoji set, short text, no links, a blocked-word list, per-voter and
 * room-wide rate limits, and the admin can hide a message, mute its sender or switch either off.
 * A muted sender is not told; their messages just never reach the screen. */
const CHEER_EMOJI = ['👏', '❤️', '😂', '🔥', '😮', '🎉'];
const CHEER_TEXT_MAX = 60;
const CHEER_FEED_MS = 8000; // how long a cheer stays in the polled snapshot (screen polls every ~2 s)
const CHEER_WORDS = ['เหี้ย', 'ควย', 'สัส', 'สัด', 'เย็ด', 'หี', 'ส้นตีน', 'ไอ้สัตว์', 'fuck', 'shit', 'bitch'];
const cheerLimits = {
  emoji: bucket(12, 3),     // per voter: a burst of 12, then 3 a second
  text: bucket(2, 1 / 10),  // per voter: 2, then 1 every 10 seconds
  emojiAll: bucket(80, 30), // the whole room: the screen can only show so much
  textAll: bucket(8, 1),
};
setInterval(() => { for (const l of Object.values(cheerLimits)) l.sweep(); }, 60 * 1000).unref();
let cheerSeq = 0;
const cheerRecent = []; // { id, at, k, v } everything shown in the last few seconds (for polling screens)
const cheerOut = [];    // waiting for the next stream push
const cheerTexts = [];  // last texts with their sender, for the admin list only
const cheerHidden = new Set();

// cheering is only open while the big screen is introducing contestants
const cheerOpen = () => db.screen.mode === 'intro' && !!(db.screen.topicId && findTopic(db.screen.topicId));
/** the contestant on the big screen during the intro (the same one the screen shows), else null */
function introNow() {
  if (!cheerOpen()) return null;
  const cs = findTopic(db.screen.topicId).contestants;
  if (!cs.length) return null;
  const c = cs[Math.min(db.screen.introIndex || 0, cs.length - 1)];
  return { number: c.number, name: c.name };
}
const cheerNorm = (s) => s.toLowerCase().normalize('NFC').replace(/[^a-z0-9\u0e00-\u0e7f]/g, '');
function cheerTextError(v) {
  if (!v) return 'พิมพ์ข้อความก่อน';
  if ([...v].length > CHEER_TEXT_MAX) return `ข้อความยาวได้ไม่เกิน ${CHEER_TEXT_MAX} ตัวอักษร`;
  if (/https?:|www\.|\.(com|net|org|co|th|io|ly|me|link)\b/i.test(v)) return 'ส่งลิงก์ขึ้นจอไม่ได้';
  const n = cheerNorm(v);
  const extra = db.cheer.words.split(/[\n,]/).map((w) => cheerNorm(w)).filter(Boolean);
  if ([...CHEER_WORDS, ...extra].some((w) => n.includes(cheerNorm(w)))) return 'ข้อความนี้ขึ้นจอไม่ได้ ลองใช้คำอื่น';
  return '';
}
function cheerFeed() {
  const cut = Date.now() - CHEER_FEED_MS;
  while (cheerRecent.length && cheerRecent[0].at < cut) cheerRecent.shift();
  return { items: cheerRecent.filter((c) => !cheerHidden.has(c.id)), hidden: [...cheerHidden].slice(-50) };
}
function pushCheer(k, v, voterId) {
  const c = { id: ++cheerSeq, at: Date.now(), k, v };
  cheerRecent.push(c); cheerOut.push(c);
  if (cheerOut.length > 200) cheerOut.splice(0, cheerOut.length - 200);
  if (k === 't') {
    cheerTexts.push({ ...c, voterId });
    if (cheerTexts.length > 100) cheerTexts.splice(0, cheerTexts.length - 100);
    dirty = true; gen++; // the admin list changes; nothing to save
  }
}

/* ---------------- realtime (SSE) + plain snapshots ----------------
 * Live updates go over SSE, but pages never depend on it: each page also reads the same snapshot
 * with a plain GET (/api/state, /api/screen/state, /api/admin/state) and keeps asking every few
 * seconds whenever the stream is silent. Some proxies hold SSE back until the response ends —
 * Cloudflare Quick Tunnels do not support SSE at all, and each one allows ~200 requests in flight,
 * so an open stream per phone would eat that budget. */

// voters: only when what they see changes (not on every vote) · screen + admin: throttled to 400 ms
const clients = { voter: new Set(), screen: new Set(), admin: new Set() };
let dirty = false;
let lastVoterJson = '';
let gen = 0; // bumped on every change; keys the snapshot cache below
function changed() { dirty = true; gen++; save(); }

/** the same JSON for every poller until something changes (2 s cap: voteUrl follows the network). The server clock
 * (now) is not in it: a cached copy would carry a clock up to 2 s old, and a clock in the body would make every
 * reply differ. sendSnapshot puts the clock of each reply in the X-Server-Now header instead (liveStream reads it). */
const snapCache = {};
function snapshotJson(key, build) {
  const c = snapCache[key]; const now = Date.now();
  const v = key === 'screen' ? gen + ':' + cheerSeq : gen; // cheers change the screen without a db change
  if (c && c.gen === v && now - c.at < 2000) return c.json;
  const { now: _, ...rest } = build(); // eslint-disable-line no-unused-vars
  const json = JSON.stringify(rest);
  snapCache[key] = { gen: v, at: now, json };
  return json;
}
/** no-cache = always revalidate; express adds an ETag, so an unchanged snapshot is a 304 (the browser keeps the
 * header of the 304, so the clock stays fresh) */
function sendSnapshot(res, json, priv = false) {
  res.set({ 'Cache-Control': (priv ? 'private, ' : '') + 'no-cache', 'X-Server-Now': String(Date.now()) }).type('json').send(json);
}

// Quick Tunnel hostnames (documented: no SSE). The original Host header reaches the app.
const QUICK_TUNNEL_HOST = /\.trycloudflare\.com$/i;
function viaQuickTunnel(req) {
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim().replace(/:\d+$/, '');
  return QUICK_TUNNEL_HOST.test(host);
}
setInterval(() => {
  if (cheerOut.length) {
    const batch = cheerOut.splice(0);
    if (clients.screen.size) { const msg = `event: cheers\ndata: ${JSON.stringify(batch)}\n\n`; for (const res of clients.screen) res.write(msg); }
  }
  if (!dirty) return;
  dirty = false;
  const view = voterView();
  const vj = JSON.stringify(view);
  if (vj !== lastVoterJson) { lastVoterJson = vj; send(clients.voter, { ...view, now: Date.now() }); }
  if (clients.screen.size) send(clients.screen, screenState());
  if (clients.admin.size) send(clients.admin, adminState());
}, 400);
setInterval(() => {
  // admin streams end when their session expires or logs out
  for (const res of clients.admin) if (!adminSession(res.adminToken)) { res.end(); clients.admin.delete(res); }
  // a named event (not a comment) so the page can tell "quiet but alive" from "stuck behind a proxy"
  for (const set of Object.values(clients)) for (const res of set) res.write('event: ping\ndata: 1\n\n');
}, 15000);
function send(set, data) { sendRaw(set, JSON.stringify(data)); }
function sendRaw(set, json) {
  const msg = `data: ${json}\n\n`;
  for (const res of set) res.write(msg);
}
function openStream(req, res, channel, data) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  if (viaQuickTunnel(req)) {
    // never hold a connection open through a Quick Tunnel: one snapshot, then end (the proxy only
    // delivers finished responses). Current pages don't come here; this covers an old cached page.
    res.end(`retry: 5000\ndata: ${JSON.stringify(data)}\n\n`);
    return;
  }
  res.write(`retry: 2000\ndata: ${JSON.stringify(data)}\n\n`);
  clients[channel].add(res);
  req.on('close', () => clients[channel].delete(res));
}

/* ---------------- app ---------------- */

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', TRUST_PROXY);

const cspWith = (frameAncestors) => [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'", // style="" attributes in rendered markup
  "img-src 'self' data: blob:",
  "font-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  `frame-ancestors ${frameAncestors}`,
].join('; ');
const CSP = cspWith("'none'");
// The admin's "ดูตัวอย่างหน้า" drawer shows the landing page, /vote and /screen in a frame. Only these three pages
// may be framed, and only by this site; every other page (admin, print, checkin, claim) and every API stays unframeable.
const CSP_FRAMEABLE = cspWith("'self'");
const FRAMEABLE_PAGE = /^\/(?:(?:index|vote|screen)(?:\.html)?)?$/;
app.use((req, res, next) => {
  const frameable = (req.method === 'GET' || req.method === 'HEAD') && FRAMEABLE_PAGE.test(req.path);
  res.set({
    'Content-Security-Policy': frameable ? CSP_FRAMEABLE : CSP,
    'X-Frame-Options': frameable ? 'SAMEORIGIN' : 'DENY',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(self), microphone=(), geolocation=()', // camera: the photo page
    'Cross-Origin-Opener-Policy': 'same-origin',
  });
  // HSTS only when TLS was terminated by a trusted proxy on a real domain (never on the
  // self-signed LAN port: HSTS ignores ports and would push voters' http:// page to https)
  if (req.secure && !req.socket.encrypted) res.set('Strict-Transport-Security', 'max-age=15552000');
  next();
});

// admin pages and API must go over HTTPS when the HTTPS listener is on
const ADMIN_PAGE = /^\/(admin|print|checkin)(\.html)?$/;
app.use((req, res, next) => {
  if (!httpsReady || req.secure) return next();
  const isApi = req.path.startsWith('/api/admin');
  if (!isApi && !ADMIN_PAGE.test(req.path)) return next();
  if (isApi) return fail(res, 403, `หน้าแอดมินต้องเข้าทาง https://${req.hostname}:${HTTPS_PORT}/admin`);
  res.redirect(302, `https://${req.hostname}:${HTTPS_PORT}${req.originalUrl}`);
});

// big bodies (photos) only for signed-in admin routes; public routes get a small limit
// (the two guest photo routes pass their own gate first)
const jsonBig = express.json({ limit: '4mb' });
const jsonEntry = express.json({ limit: '1500kb' }); // a costume photo is at most 1 MB (base64 adds a third)
const jsonSmall = express.json({ limit: '16kb' });
// a deadline that has passed closes its topic before any API request is answered (state, streams, votes, entry
// edits), so nobody sees or uses an open topic after its time even between the timer's ticks
app.use('/api', (req, res, next) => { closeExpired(); next(); });
app.use((req, res, next) => {
  if (req.method === 'POST' && req.path === '/api/booth') return boothGate(req, res, next);
  if (req.method === 'POST' && req.path === '/api/entries') return entryGate(req, res, next);
  if (req.method === 'PUT' && /^\/api\/entries\/[^/]+$/.test(req.path)) return entryEditGate(req, res, next);
  const big = req.path.startsWith('/api/admin/') && adminSession(cookies(req).admin);
  (big ? jsonBig : jsonSmall)(req, res, next);
});
/* costume entries are open to every visitor, joined or not (the organisers want no sign-in to enter; only voting
 * needs one). Before reading the photo: some topic must be taking photos, the request must come from our own page, and the
 * whole room must be under its limit. */
function entryGate(req, res, next) {
  if (!entryTopics().length) return fail(res, 409, 'ตอนนี้ยังไม่เปิดรับสมัครประกวดชุด');
  const site = req.get('sec-fetch-site');
  if (site && site !== 'same-origin' && site !== 'none') return fail(res, 403, 'ส่งประกวดได้จากหน้าถ่ายรูปของงานเท่านั้น');
  const wait = guestLimits.entryAll.wait('*');
  if (wait) return limited(res, wait, 'มีคนส่งประกวดเยอะอยู่ ลองใหม่ใน {s}');
  jsonEntry(req, res, next);
}
/* a guest replacing their own entry: same checks as a new one, without needing entries open (they may edit until
 * the topic closes voting). Before reading the photo: our own page, the owner (voter or this phone's device key), an
 * entry that can still change, and the guest's and the room's limits. */
function entryEditGate(req, res, next) {
  const site = req.get('sec-fetch-site');
  if (site && site !== 'same-origin' && site !== 'none') return fail(res, 403, 'แก้ไขได้จากหน้าถ่ายรูปของงานเท่านั้น');
  let id = '';
  try { id = decodeURIComponent(req.path.slice('/api/entries/'.length)); } catch { /* malformed: no such entry */ }
  const e = id && db.entries.find((x) => x.id === id);
  const who = e && entryOwner(req, e);
  if (!who) return fail(res, 404, 'ไม่พบรูปนี้ในรายการของคุณ');
  if (!entryEditMode(e)) return fail(res, 409, 'แก้ไขรูปนี้ไม่ได้แล้ว (ปิดโหวตแล้ว หรือแอดมินนำออกแล้ว)');
  const wait = Math.max(guestLimits.entryEdit.wait(who), guestLimits.entryAll.wait('*'));
  if (wait) return limited(res, wait, 'แก้ไขถี่ไป ลองใหม่ใน {s}');
  req.entry = e; req.entryWho = who;
  jsonEntry(req, res, next);
}
/* booth pictures go to Drive for every visitor, joined or not (the organisers asked for every sheet to be kept).
 * Before reading a big body: Drive must be on, the request must come from our own page (no other site can make
 * a visitor's browser upload), and the whole room must be under its limit. */
function boothGate(req, res, next) {
  if (!GDRIVE) return jsonSmall(req, res, next);
  const site = req.get('sec-fetch-site');
  if (site && site !== 'same-origin' && site !== 'none') return fail(res, 403, 'ส่งรูปได้จากหน้าถ่ายรูปของงานเท่านั้น');
  const wait = guestLimits.boothAll.wait('*');
  if (wait) return limited(res, wait, 'มีคนบันทึกรูปเยอะอยู่ ลองใหม่ใน {s}');
  jsonBig(req, res, next);
}

app.use('/fonts/anuphan', express.static(path.join(__dirname, 'node_modules/@fontsource/anuphan'), { maxAge: '30d' }));
// QR reader for "open from a card picture" (iPhone Safari has no built-in one); loaded only when that button is used
const JSQR_FILE = path.join(__dirname, 'node_modules/jsqr/dist/jsQR.js');
app.get('/vendor/jsQR.js', (req, res) => res.sendFile(JSQR_FILE, { maxAge: '30d' }));
app.use('/uploads', express.static(UPLOAD_DIR, {
  maxAge: '365d', immutable: true,
  setHeaders: (res) => res.set('Content-Security-Policy', "default-src 'none'; sandbox"),
}));
// "/" is the party landing page; voting lives at /vote. Cards, emails and the desk still link to /?c=…
app.get('/', (req, res, next) => (req.query.c ? res.redirect(302, '/vote' + req.originalUrl.slice(1)) : next()));
app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));

const fail = (res, status, message) => res.status(status).json({ error: message });
function limited(res, sec, message) {
  res.set('Retry-After', String(sec));
  fail(res, 429, message.replace('{s}', fmtWait(sec)));
}

function cookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i < 1) continue;
    try { out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); } catch { /* malformed cookie: ignore */ }
  }
  return out;
}

/* ----- public ----- */

app.get('/api/stream', (req, res) => openStream(req, res, 'voter', voterState()));
app.get('/api/screen/stream', (req, res) => openStream(req, res, 'screen', screenState()));
// same data as the first message of each stream, for pages that can't (or no longer) stream
app.get('/api/state', (req, res) => sendSnapshot(res, snapshotJson('voter', voterState)));
app.get('/api/screen/state', (req, res) => sendSnapshot(res, snapshotJson('screen', screenState)));

// always the event's own vote link — any query string is ignored (no QR for arbitrary links)
app.get('/api/qr.svg', async (req, res) => {
  const svg = await QRCode.toString(voteUrl(), { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
  res.type('image/svg+xml').set('Cache-Control', 'no-cache').send(svg);
});

// QR picture inside a code email (mail apps load it from here). Signed like the link in the
// same email, so it shows nothing to anyone who doesn't already have that email.
app.get('/api/mail-qr/:code.png', async (req, res) => {
  const code = normCode(req.params.code);
  const sig = String(req.query.s || '');
  if (!db.codes[code]?.mail || !sig || !safeEqual(sig, codeSig(code))) return fail(res, 404, 'ไม่พบรูปนี้');
  const png = await QRCode.toBuffer(codeLink(voteUrl(), code), { type: 'png', margin: 2, width: 400, errorCorrectionLevel: 'M' });
  res.type('png').set('Cache-Control', 'private, max-age=86400').send(png);
});

/* voter sessions: one token per join, at most MAX_SESSIONS_PER_VOTER per voter. Joining again with the same code
 * or name (another phone, a reload) adds a token and drops that voter's oldest beyond the cap, so a script that
 * joins with one valid code thousands of times a second cannot grow db.sessions (and db.json) without end. */
const MAX_SESSIONS_PER_VOTER = 10;
let sessionIdx = null; // voterId -> tokens, oldest first; rebuilt from db.sessions after any bulk change
function sessionsByVoter() {
  if (sessionIdx) return sessionIdx;
  sessionIdx = new Map();
  for (const [t, vid] of Object.entries(db.sessions)) {
    if (!sessionIdx.has(vid)) sessionIdx.set(vid, []);
    sessionIdx.get(vid).push(t);
  }
  return sessionIdx;
}
function addSession(voterId) {
  const t = token();
  db.sessions[t] = voterId;
  const idx = sessionsByVoter();
  const list = idx.get(voterId) || [];
  list.push(t);
  while (list.length > MAX_SESSIONS_PER_VOTER) delete db.sessions[list.shift()];
  idx.set(voterId, list);
  return t;
}
/** drop every session of these voters (their codes or roster entries are gone) */
function dropSessions(voterIds) {
  const ids = new Set(voterIds);
  for (const [t, vid] of Object.entries(db.sessions)) if (ids.has(vid)) delete db.sessions[t];
  sessionIdx = null;
}

function voterFromReq(req) {
  const t = req.get('x-voter-token');
  const id = t && db.sessions[t];
  const v = id ? db.voters[id] : null;
  return v && v.kind === db.event.accessMode && listedVoter(v) ? v : null;
}

function getOrCreateVoter(kind, key, label) {
  let v = Object.values(db.voters).find((x) => x.kind === kind && x.key === key);
  if (!v) {
    v = { id: newId('v'), kind, key, label, createdAt: new Date().toISOString() };
    db.voters[v.id] = v;
  }
  return v;
}

function joinFailWait(ip) { return Math.max(limits.joinFailIp.wait(ip), limits.joinFailAll.wait('*')); }
function joinFailed(ip) { limits.joinFailIp.take(ip); limits.joinFailAll.take('*'); }
const cookieSecure = (req) => (req.secure ? '; Secure' : '');

app.get('/api/join/challenge', (req, res) => {
  res.set('Cache-Control', 'no-store').json(issuePow(req.ip));
});

app.post('/api/join', (req, res) => {
  const mode = db.event.accessMode;
  const body = req.body || {};
  const ip = req.ip;
  let voter;
  if (mode === 'code') {
    const code = normCode(body.code);
    if (!code) return fail(res, 400, 'กรุณากรอกรหัสโหวต');
    const sig = String(body.sig || '');
    // a cancelled card says so (410), from its QR or typed. Its code is known to whoever holds the card, so this tells
    // nothing new; a typed try still waits behind the limiter but does not count as a wrong code.
    const gone = () => fail(res, 410, 'บัตรใบนี้ถูกยกเลิกแล้ว ขอบัตรใบใหม่ที่โต๊ะลงทะเบียน');
    if (sig && !db.codes[code] && db.revoked[code] && safeEqual(sig, codeSig(code))) return gone();
    if (sig && db.codes[code] && safeEqual(sig, codeSig(code))) {
      voter = getOrCreateVoter('code', code, code); // scanned the card's QR
    } else {
      const wait = joinFailWait(ip);
      if (wait) return limited(res, wait, 'กรอกรหัสผิดหลายครั้งเกินไป ระบบพักการกรอกรหัสไว้ {s} ถ้ามีบัตรให้สแกน QR บนบัตรแทน');
      if (!db.codes[code] && db.revoked[code]) return gone();
      if (!db.codes[code]) { joinFailed(ip); return fail(res, 404, 'ไม่พบรหัสนี้ ตรวจตัวอักษรบนบัตรอีกครั้ง'); }
      voter = getOrCreateVoter('code', code, code);
    }
  } else if (mode === 'name') {
    const input = String(body.name || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    if (normKey(input).length < 2) return fail(res, 400, 'กรุณากรอกชื่อ-นามสกุล หรือรหัสพนักงาน');
    if (!db.roster.length) return fail(res, 409, 'ผู้จัดยังไม่ได้ใส่รายชื่อพนักงาน รอสักครู่แล้วลองใหม่');
    // no lockout here (see proof-of-work above); every reply hands out the next puzzle
    const nameFail = (status, message) => res.status(status).json({ error: message, pow: issuePow(ip) });
    const bad = checkPow(body.pow, ip);
    if (bad) return nameFail(403, 'ระบบต้องตรวจเครื่องอีกครั้ง กดเข้าโหวตใหม่');
    const r = lookupRoster(input);
    if (r.ambiguous) return nameFail(409, 'มีชื่อนี้มากกว่าหนึ่งคน กรุณากรอกรหัสพนักงานแทน');
    if (!r.entry) { nameGuessFailed(ip); return nameFail(404, 'ไม่พบชื่อนี้ในรายชื่อ ลองพิมพ์ชื่อ-นามสกุลเต็ม หรือรหัสพนักงาน'); }
    voter = getOrCreateVoter('name', 'r:' + r.entry.id, r.entry.name);
  } else {
    // open mode cannot stop repeat voting; the cookie only stops casual "clear and vote again"
    const dev = cookies(req).cv_dev;
    const prev = dev && db.voters[db.sessions[dev]];
    if (prev && prev.kind === 'open') return res.json({ token: dev, mode });
    const wait = limits.openJoinIp.wait(ip);
    if (wait) return limited(res, wait, 'มีการเข้าโหวตจากเครือข่ายนี้ถี่เกินไป รออีก {s} แล้วลองใหม่');
    limits.openJoinIp.take(ip);
    voter = { id: newId('v'), kind: 'open', key: null, label: 'ไม่ระบุชื่อ', createdAt: new Date().toISOString() };
    db.voters[voter.id] = voter;
  }
  const t = addSession(voter.id);
  if (mode === 'open') res.set('Set-Cookie', `cv_dev=${t}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${60 * 60 * 24 * 30}${cookieSecure(req)}`);
  changed();
  res.json({ token: t, mode });
});

app.get('/api/me', (req, res) => {
  const v = voterFromReq(req);
  if (!v) return fail(res, 401, 'กรุณาเข้าสู่ระบบโหวตใหม่');
  const picks = {};
  for (const [tid, b] of Object.entries(db.ballots)) if (b[v.id]) picks[tid] = b[v.id];
  const label = v.kind === 'open' ? null : v.kind === 'name' ? rosterIndex().byId.get(v.key.slice(2)).name : v.label;
  // a name the admin gave this person (roster, or the email list) is fixed: the phone shows it and offers no edit
  const r = v.kind === 'code' && db.codes[v.key]?.mail ? recipientById(db.codes[v.key].mail) : null;
  const fixedName = v.kind === 'name' ? label : r ? (r.name || r.email) : null;
  const entries = db.entries.filter((e) => e.voterId === v.id).map(entryForGuest);
  res.json({ label, fixedName, picks, entries, profile: profileOf(v), needsProfile: needsProfile(v) });
});

/* code mode: the guest's own name + department (see "who joined with a code" above) */
const profileLimit = bucket(5, 1 / 30); // per voter: 5 saves, then 2 a minute
setInterval(() => profileLimit.sweep(), 60 * 1000).unref();
app.put('/api/me/profile', (req, res) => {
  const site = req.get('sec-fetch-site');
  if (site && site !== 'same-origin' && site !== 'none') return fail(res, 403, 'บันทึกข้อมูลได้จากหน้าโหวตของงานเท่านั้น');
  const v = voterFromReq(req);
  if (!v) return fail(res, 401, 'กรุณาเข้าสู่ระบบโหวตใหม่');
  if (v.kind !== 'code') return fail(res, 409, 'วิธีเข้าโหวตแบบนี้ไม่ต้องกรอกชื่อและแผนก');
  const b = req.body || {};
  const fixed = fixedProfileName(v);
  let name = null;
  if (!fixed) { // a name the admin gave is never replaced from a phone
    name = oneLine(b.name, 500);
    if (!name) return fail(res, 400, 'กรุณากรอกชื่อ');
    if ([...name].length > PROFILE_NAME_MAX) return fail(res, 400, `ชื่อยาวได้ไม่เกิน ${PROFILE_NAME_MAX} ตัวอักษร`);
  }
  const dept = oneLine(b.dept, 500);
  if (!dept) return fail(res, 400, 'กรุณาเลือกแผนก');
  if (db.event.departments.length ? !db.event.departments.includes(dept) : [...dept].length > PROFILE_DEPT_MAX) {
    return fail(res, 400, db.event.departments.length ? 'กรุณาเลือกแผนกจากรายการ' : `ชื่อแผนกยาวได้ไม่เกิน ${PROFILE_DEPT_MAX} ตัวอักษร`);
  }
  const wait = profileLimit.wait(v.id);
  if (wait) return limited(res, wait, 'บันทึกถี่ไป ลองใหม่ใน {s}');
  profileLimit.take(v.id);
  v.profile = { ...(name ? { name } : {}), dept, at: new Date().toISOString() };
  changed();
  res.json({ ok: true, profile: profileOf(v), needsProfile: needsProfile(v) });
});

/* deadlines: a topic whose closesAt has passed is closed by the server, so late votes are refused even
   if a phone's clock or countdown is off */
function closeExpired() {
  const now = Date.now();
  let any = false, next = Infinity;
  for (const t of db.topics) {
    if (t.status !== 'open' || !t.closesAt) continue;
    if (t.closesAt <= now) { t.status = 'closed'; t.entries.open = false; any = true; } else next = Math.min(next, t.closesAt);
  }
  if (any) changed();
  armDeadline(next);
}
/* a timer for the nearest deadline, so streams hear of the close at once (the 1 s tick below is the fallback) */
let deadlineTimer = null, deadlineAt = 0;
function armDeadline(at) {
  if (at === deadlineAt) return;
  clearTimeout(deadlineTimer); deadlineTimer = null; deadlineAt = at;
  if (Number.isFinite(at)) deadlineTimer = setTimeout(() => { deadlineAt = 0; closeExpired(); }, Math.max(0, at - Date.now()) + 5).unref();
}
setInterval(closeExpired, 1000).unref();

app.post('/api/vote', (req, res) => {
  closeExpired();
  const v = voterFromReq(req);
  if (!v) return fail(res, 401, 'กรุณาเข้าสู่ระบบโหวตใหม่');
  if (needsProfile(v)) return fail(res, 409, 'กรอกชื่อและแผนกของคุณก่อนโหวต');
  const topic = findTopic(String(req.body.topicId || ''));
  if (!topic || topic.status === 'draft') return fail(res, 404, 'ไม่พบหัวข้อนี้');
  if (topic.status !== 'open') return fail(res, 409, topic.closesAt ? 'หมดเวลาโหวตหัวข้อนี้แล้ว' : 'หัวข้อนี้ปิดโหวตแล้ว');
  if (topic.guestVoting === false) return fail(res, 409, 'หัวข้อนี้แข่งด้วยคะแนนพิเศษ ไม่เปิดให้โหวต');
  const picks = [...new Set(Array.isArray(req.body.picks) ? req.body.picks.map(String) : [])];
  if (picks.some((id) => !topic.contestants.some((c) => c.id === id))) return fail(res, 400, 'มีผู้เข้าประกวดที่ไม่อยู่ในหัวข้อนี้ ลองโหลดหน้าใหม่');
  if (picks.length > topic.maxVotes) return fail(res, 400, `หัวข้อนี้เลือกได้ไม่เกิน ${topic.maxVotes} คน`);
  const ballots = (db.ballots[topic.id] ||= {});
  if (picks.length === 0) delete ballots[v.id];
  else ballots[v.id] = picks;
  changed();
  res.json({ ok: true, picks });
});

app.post('/api/cheer', (req, res) => {
  const v = voterFromReq(req);
  if (!v) return fail(res, 401, 'กรุณาเข้าสู่ระบบโหวตใหม่');
  if (needsProfile(v)) return fail(res, 409, 'กรอกชื่อและแผนกของคุณก่อนส่งเชียร์');
  if (!cheerOpen()) return fail(res, 409, 'เชียร์ได้ตอนแนะนำผู้เข้าประกวดบนจอใหญ่');
  const b = req.body || {};
  if (b.emoji !== undefined) {
    if (!db.cheer.emoji) return fail(res, 409, 'แอดมินปิดการส่ง emoji อยู่');
    const e = String(b.emoji);
    if (!CHEER_EMOJI.includes(e)) return fail(res, 400, 'emoji นี้ส่งไม่ได้');
    if (cheerLimits.emoji.wait(v.id)) return limited(res, cheerLimits.emoji.wait(v.id), 'ส่งถี่ไป รอ {s}');
    cheerLimits.emoji.take(v.id);
    if (db.cheer.muted[v.id] || cheerLimits.emojiAll.wait('*')) return res.json({ ok: true }); // room is full: drop quietly
    cheerLimits.emojiAll.take('*');
    pushCheer('e', e, v.id);
    return res.json({ ok: true });
  }
  if (!db.cheer.text) return fail(res, 409, 'แอดมินปิดการส่งข้อความอยู่');
  // one line: no control characters or line breaks, spaces collapsed
  const text = String(b.text ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim();
  const err = cheerTextError(text);
  if (err) return fail(res, 400, err);
  if (cheerLimits.text.wait(v.id)) return limited(res, cheerLimits.text.wait(v.id), 'ส่งข้อความได้อีกครั้งใน {s}');
  if (cheerLimits.textAll.wait('*')) return limited(res, cheerLimits.textAll.wait('*'), 'บนจอมีข้อความเยอะอยู่ ลองใหม่ใน {s}');
  cheerLimits.text.take(v.id);
  if (!db.cheer.muted[v.id]) { cheerLimits.textAll.take('*'); pushCheer('t', text, v.id); }
  res.json({ ok: true });
});

/* ----- photo page: booth pictures to Google Drive, costume entries for the admin to approve ----- */

const guestLimits = {
  booth: bucket(6, 1 / 30),     // per joined voter: 6 sheets, then 2 a minute
  boothAll: bucket(30, 1 / 2),  // the whole room, joined or not: 30 sheets, then 30 a minute
  entry: bucket(3, 1 / 120),    // per guest (joined voter, or this phone's device key): 3 tries, then 1 every 2 minutes
  entryEdit: bucket(3, 1 / 120), // per guest, replacing their own entries: 3, then 1 every 2 minutes
  entryAll: bucket(30, 1 / 5),  // the whole room, joined or not: 30, then 12 a minute
};
setInterval(() => { for (const l of Object.values(guestLimits)) l.sweep(); }, 60 * 1000).unref();
const ENTRY_TOTAL_PER_VOTER = 5; // tries in all (a rejected or removed entry frees the one slot, up to this many)
const ENTRY_PENDING_MAX = 300;
const ENTRY_MAX = 1000; // every entry kept, any status: caps disk use now that entering needs no sign-in
const DRIVE_MAX_BUSY = 4; // uploads to Google Drive at the same time
let driveBusy = 0;

/** one line of plain text: no control characters or line breaks, spaces collapsed */
const oneLine = (v, max) => [...String(v ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim()].slice(0, max).join('');
const fileSafe = (s) => s.replace(/[\\/:*?"<>|#%\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 24) || 'guest';

const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');

app.post('/api/booth', async (req, res) => {
  const v = voterFromReq(req); // optional: joined guests also get a per-person limit
  if (!GDRIVE) return fail(res, 409, 'ยังไม่ได้ตั้งค่า Google Drive กด “บันทึกลงเครื่อง” แทน');
  const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(req.body?.photo || ''));
  if (!m) return fail(res, 400, 'ไฟล์รูปไม่ถูกต้อง');
  const buf = Buffer.from(m[1], 'base64');
  if (buf.length > 3 * 1024 * 1024) return fail(res, 400, 'รูปใหญ่เกิน 3 MB');
  if (sniffImage(buf) !== 'jpg') return fail(res, 400, 'ไฟล์นี้ไม่ใช่รูป JPG จริง');
  const wait = Math.max(v ? guestLimits.booth.wait(v.id) : 0, guestLimits.boothAll.wait('*'));
  if (wait) return limited(res, wait, 'บันทึกรูปถี่ไป ลองใหม่ใน {s}');
  if (driveBusy >= DRIVE_MAX_BUSY) return limited(res, 5, 'มีคนกำลังบันทึกรูปหลายคน ลองใหม่ใน {s}');
  if (v) guestLimits.booth.take(v.id);
  guestLimits.boothAll.take('*');
  driveBusy++;
  try {
    await sendToDrive(buf, `photobooth-${stamp()}-${crypto.randomBytes(3).toString('hex')}.jpg`, 'booth');
    res.json({ ok: true });
  } catch (e) {
    console.error('ส่งรูปไป Google Drive ไม่สำเร็จ:', e.message);
    fail(res, 502, 'บันทึกไป Google Drive ไม่สำเร็จ ลองอีกครั้ง หรือกด “บันทึกลงเครื่อง”');
  } finally { driveBusy--; }
});

/** topics taking costume photos from guests now (each topic has its own switch and mode) */
const entryTopics = () => db.topics.filter((t) => t.entries?.open && t.status !== 'closed');
/** "auto" = a guest's photo joins the topic at once ("ขึ้นทันที"); "review" = it waits for the admin */
const entryModeOf = (t) => (t?.entries?.mode === 'review' ? 'review' : 'auto');
/** an approved entry is visible to guests only once its topic is open for voting */
const entryLive = (e) => e.status === 'approved' && findTopic(e.topicId)?.status === 'open';
const contestantName = (e) => `${e.name} (${e.dept}) · ${e.concept}`.slice(0, 120);
/** the contestant an approved entry became, while it still exists */
const entryContestant = (e) => findTopic(e.topicId)?.contestants.find((c) => c.id === e.contestantId) || null;
/** an entry that still counts as the guest's one entry in its topic: waiting, or a contestant that still exists */
const entryActive = (e) => e.status === 'pending' || (e.status === 'approved' && !!entryContestant(e));
/** how a guest's edit applies, or null when the entry can no longer change:
 *  replace = still waiting for the admin, swapped in place · now = live contestant updated at once ("ขึ้นทันที") ·
 *  review = kept aside until the admin approves the change ("รอแอดมินอนุมัติ"); the old photo stays meanwhile */
function entryEditMode(e) {
  if (findTopic(e.topicId)?.status === 'closed') return null; // voting closed: nothing changes, waiting or not
  if (e.status === 'pending') return 'replace';
  if (e.status !== 'approved' || !entryContestant(e)) return null;
  return entryModeOf(findTopic(e.topicId)) === 'review' ? 'review' : 'now';
}
/** puts a guest's new photo and text on an approved entry and its contestant (votes and special points stay) */
function applyEntryChange(e, ch) {
  const c = entryContestant(e);
  removePhoto(c.photo);
  if (e.photo !== c.photo) removePhoto(e.photo); // the admin may have given the contestant another photo
  Object.assign(e, { name: ch.name, dept: ch.dept, concept: ch.concept, photo: ch.photo });
  Object.assign(c, { name: contestantName(e), photo: ch.photo });
}
/** staged changes whose contestant is gone (contestant or topic deleted): their photos go too */
function dropOrphanChanges() {
  for (const e of db.entries) if (e.change && !entryContestant(e)) { removePhoto(e.change.photo); delete e.change; }
}
/** adds an entry to a topic as the next number; its photo becomes the contestant's photo */
function entryToContestant(e, topic) {
  const top = topic.contestants.reduce((m, c) => Math.max(m, parseInt(c.number, 10) || 0), 0);
  let n = top + 1;
  while (topic.contestants.some((c) => c.number === String(n))) n++;
  const c = { id: newId('c'), number: String(n), name: contestantName(e), photo: e.photo };
  topic.contestants.push(c);
  topic.contestants.sort((a, b) => a.number.localeCompare(b.number, 'th', { numeric: true }));
  Object.assign(e, { status: 'approved', topicId: topic.id, contestantId: c.id });
  return c;
}

/** a random key the photo page keeps in this phone's storage: ties entries to a guest who has not joined */
const DEVICE_RE = /^[a-f0-9]{32}$/;
const entryDevice = (req) => { const d = String(req.get('x-entry-device') || ''); return DEVICE_RE.test(d) ? d : null; };
/** this guest's entries: those of the joined voter and those sent from this phone */
const entriesOf = (v, device) => db.entries.filter((e) => (v && e.voterId === v.id) || (device && e.device === device));
/** the owner's key for limits ("v:<voter>" or "d:<device>"), or null when this request does not own the entry */
function entryOwner(req, e) {
  const v = voterFromReq(req), device = entryDevice(req);
  if (v && e.voterId === v.id) return 'v:' + v.id;
  if (device && e.device === device) return 'd:' + device;
  return null;
}
/** what the owner's own page sees (only ever sent to the owner); a staged change stays out of it */
const entryForGuest = (e) => ({
  // guestVoting: whether guests vote in its topic (false = special points only), so the page words it right even
  // for a draft topic that is in no public list
  id: e.id, topicId: e.topicId || null, topic: findTopic(e.topicId)?.title || null, guestVoting: findTopic(e.topicId)?.guestVoting !== false, name: e.name, dept: e.dept, concept: e.concept, photo: (e.status === 'approved' && entryContestant(e)?.photo) || e.photo || null,
  status: e.status, live: entryLive(e), active: entryActive(e), edit: entryEditMode(e), changePending: !!e.change, changeRejected: !!e.changeRejected,
  // the owner's own waiting text, so editing again starts from it (the staged photo stays out)
  change: e.change ? { name: e.change.name, dept: e.change.dept, concept: e.change.concept } : null,
});

app.get('/api/entries/mine', (req, res) => {
  const v = voterFromReq(req), device = entryDevice(req);
  res.json({ entries: v || device ? entriesOf(v, device).map(entryForGuest) : [] });
});

app.post('/api/entries', (req, res) => {
  // no sign-in needed: a joined guest is counted by voter, anyone else by the device key their phone sent
  const v = voterFromReq(req), device = entryDevice(req);
  if (!v && !device) return fail(res, 400, 'เปิดหน้านี้ใหม่แล้วลองส่งอีกครั้ง');
  // both keys when the phone sends both: signing out (or a new session) does not give a guest fresh tries
  const whos = [v && 'v:' + v.id, device && 'd:' + device].filter(Boolean);
  const b = req.body || {};
  const name = oneLine(b.name, 24), dept = oneLine(b.dept, 24), concept = oneLine(b.concept, 32);
  if (!name || !dept || !concept) return fail(res, 400, 'กรุณากรอกชื่อ แผนก และ Concept ให้ครบ');
  if (db.event.departments.length && !db.event.departments.includes(dept)) return fail(res, 400, 'กรุณาเลือกแผนกจากรายการ');
  // the topic the guest picked; an old page that sends none still works while exactly one topic takes photos
  const open = entryTopics();
  const topic = b.topicId ? findTopic(String(b.topicId)) : open.length === 1 ? open[0] : null;
  if (!topic) return fail(res, 400, 'เลือกหัวข้อที่จะส่งประกวด');
  closeExpired();
  if (topic.status === 'closed') return fail(res, 409, `หัวข้อ “${topic.title}” ปิดโหวตแล้ว ส่งรูปไม่ได้`);
  if (!topic.entries?.open) return fail(res, 409, `หัวข้อ “${topic.title}” ไม่ได้เปิดรับรูปแล้ว`);
  const mine = entriesOf(v, device).filter((e) => e.topicId === topic.id);
  // one entry per guest per topic: while it is waiting or a contestant, changes go through editing it (PUT /api/entries/:id)
  if (mine.some(entryActive)) return fail(res, 409, `ส่งหัวข้อ “${topic.title}” ได้คนละ 1 รูป ถ้าจะเปลี่ยนรูปให้กด “แก้ไข / เปลี่ยนรูป” ที่รูปที่ส่งไปแล้ว`);
  if (mine.length >= ENTRY_TOTAL_PER_VOTER) return fail(res, 409, `ส่งหัวข้อนี้ได้ไม่เกิน ${ENTRY_TOTAL_PER_VOTER} ครั้งต่อคน`);
  if (db.entries.filter((e) => e.status === 'pending').length >= ENTRY_PENDING_MAX) return fail(res, 409, 'มีรูปรอตรวจเยอะมาก รอแอดมินสักครู่แล้วลองใหม่');
  if (db.entries.length >= ENTRY_MAX) return fail(res, 409, 'รับรูปประกวดครบจำนวนแล้ว');
  // a photo that is not a real picture (or too big) is refused before it costs one of the guest's tries
  const ph = checkPhoto(b.photo, 1024 * 1024);
  if (ph.error) return fail(res, 400, ph.error);
  const wait = Math.max(...whos.map((k) => guestLimits.entry.wait(k)), guestLimits.entryAll.wait('*'));
  if (wait) return limited(res, wait, 'ส่งถี่ไป ลองใหม่ใน {s}');
  for (const k of whos) guestLimits.entry.take(k);
  guestLimits.entryAll.take('*');
  const p = { url: writePhoto(ph) };
  // the device key is kept even for a joined guest: if their session ends (signed out, codes deleted, votes reset),
  // the same phone still owns its entry, can edit it, and cannot send a second one to the same topic
  const e = { id: newId('e'), voterId: v ? v.id : null, device: device || null, topicId: topic.id, name, dept, concept, photo: p.url, status: 'pending', createdAt: new Date().toISOString() };
  db.entries.push(e);
  if (entryModeOf(topic) === 'auto') entryToContestant(e, topic); // "ขึ้นทันที": straight onto the voting page and Live Score
  changed();
  // a copy for the same Drive folder as the booth pictures; a Drive hiccup never blocks the entry
  if (GDRIVE) {
    fs.promises.readFile(path.join(UPLOAD_DIR, path.basename(p.url)))
      .then((buf) => sniffImage(buf) === 'jpg' && sendToDrive(buf, `contest-${fileSafe(name)}-${fileSafe(dept)}-${stamp()}.jpg`, 'contest'))
      .catch((err) => console.error('ส่งรูปประกวดไป Google Drive ไม่สำเร็จ:', err.message));
  }
  res.json({ ok: true, entry: entryForGuest(e) });
});

/* a guest replaces their own entry: photo, name, department and concept (the gate above checked owner and limits) */
app.put('/api/entries/:id', (req, res) => {
  const e = req.entry, mode = e && entryEditMode(e);
  if (!mode) return fail(res, 409, 'แก้ไขรูปนี้ไม่ได้แล้ว (ปิดโหวตแล้ว หรือแอดมินนำออกแล้ว)');
  const b = req.body || {};
  const name = oneLine(b.name, 24), dept = oneLine(b.dept, 24), concept = oneLine(b.concept, 32);
  if (!name || !dept || !concept) return fail(res, 400, 'กรุณากรอกชื่อ แผนก และ Concept ให้ครบ');
  if (db.event.departments.length && !db.event.departments.includes(dept)) return fail(res, 400, 'กรุณาเลือกแผนกจากรายการ');
  const ph = checkPhoto(b.photo, 1024 * 1024);
  if (ph.error) return fail(res, 400, ph.error); // refused before it costs one of the guest's tries
  guestLimits.entryEdit.take(req.entryWho); guestLimits.entryAll.take('*');
  const p = { url: writePhoto(ph) };
  const ch = { name, dept, concept, photo: p.url };
  if (e.change) { removePhoto(e.change.photo); delete e.change; }
  delete e.changeRejected;
  if (mode === 'replace') { removePhoto(e.photo); Object.assign(e, ch); }
  else if (mode === 'now') applyEntryChange(e, ch);
  else e.change = { ...ch, at: new Date().toISOString() }; // "รอแอดมินอนุมัติ": nothing public changes yet
  changed();
  if (GDRIVE) {
    fs.promises.readFile(path.join(UPLOAD_DIR, path.basename(p.url)))
      .then((buf) => sniffImage(buf) === 'jpg' && sendToDrive(buf, `contest-${fileSafe(name)}-${fileSafe(dept)}-${stamp()}.jpg`, 'contest'))
      .catch((err) => console.error('ส่งรูปประกวดไป Google Drive ไม่สำเร็จ:', err.message));
  }
  res.json({ ok: true, outcome: mode, entry: entryForGuest(e) });
});

/* ----- admin ----- */

function requireAdmin(req, res, next) {
  const t = cookies(req).admin;
  if (!adminSession(t)) return fail(res, 401, 'กรุณาเข้าสู่ระบบแอดมิน');
  // CSRF: refuse state changes a browser marks as coming from another site/origin
  const site = req.get('sec-fetch-site');
  if (!['GET', 'HEAD'].includes(req.method) && site && site !== 'same-origin' && site !== 'none') return fail(res, 403, 'คำขอนี้ไม่ได้มาจากหน้าแอดมิน');
  req.adminToken = t;
  next();
}

app.post('/api/admin/login', (req, res) => {
  const ip = req.ip;
  const wait = Math.max(limits.loginIp.wait(ip), limits.loginAll.wait('*'));
  if (wait) return limited(res, wait, 'ใส่รหัสผ่านผิดหลายครั้งเกินไป รออีก {s} แล้วลองใหม่');
  if (!safeEqual(String((req.body || {}).password || ''), ADMIN_PASSWORD)) {
    limits.loginIp.take(ip); limits.loginAll.take('*');
    return setTimeout(() => fail(res, 401, 'รหัสผ่านไม่ถูกต้อง'), 600);
  }
  const t = token();
  const now = Date.now();
  db.adminSessions[hashToken(t)] = { createdAt: new Date(now).toISOString(), expiresAt: now + ADMIN_SESSION_MS };
  save();
  res.set('Set-Cookie', `admin=${t}; HttpOnly; Path=/; SameSite=Strict; Max-Age=${ADMIN_SESSION_MS / 1000}${cookieSecure(req)}`);
  res.json({ ok: true });
});
app.post('/api/admin/logout', (req, res) => {
  const t = cookies(req).admin;
  if (t) delete db.adminSessions[hashToken(t)];
  save();
  res.set('Set-Cookie', `admin=; Path=/; Max-Age=0${cookieSecure(req)}`).json({ ok: true });
});

app.use('/api/admin', requireAdmin);
app.get('/api/admin/state', (req, res) => sendSnapshot(res, JSON.stringify(adminState()), true));
app.get('/api/admin/stream', (req, res) => { res.adminToken = req.adminToken; openStream(req, res, 'admin', adminState()); });

app.put('/api/admin/event', (req, res) => {
  const b = req.body || {};
  // every field is checked before any is applied: a request with one bad field changes nothing
  const set = {};
  if (b.name !== undefined) {
    const name = String(b.name).trim().slice(0, 120);
    if (!name) return fail(res, 400, 'กรุณาตั้งชื่องาน');
    set.name = name;
  }
  if (b.publicUrl !== undefined) {
    const u = String(b.publicUrl).trim();
    if (u && !/^https?:\/\/[^\s]+$/i.test(u)) return fail(res, 400, 'ลิงก์ต้องขึ้นต้นด้วย http:// หรือ https://');
    set.publicUrl = u;
  }
  if (b.departments !== undefined) {
    if (!Array.isArray(b.departments)) return fail(res, 400, 'รายชื่อแผนกไม่ถูกต้อง');
    const all = b.departments.map((d) => oneLine(d, 1000)).filter(Boolean);
    // a long name is refused, not cut: a cut name ends mid-word and no guest would recognise it
    const long = all.find((d) => [...d].length > DEPT_NAME_MAX);
    if (long) return fail(res, 400, `ชื่อแผนกยาวได้ไม่เกิน ${DEPT_NAME_MAX} ตัวอักษร: “${[...long].slice(0, DEPT_NAME_MAX).join('')}…”`);
    const list = [...new Set(all)];
    if (list.length > DEPT_MAX) return fail(res, 400, `ใส่แผนกได้ไม่เกิน ${DEPT_MAX} แผนก`);
    set.departments = list;
  }
  if (b.accessMode !== undefined && b.accessMode !== db.event.accessMode) {
    if (!ACCESS_MODES.includes(b.accessMode)) return fail(res, 400, 'รูปแบบการเข้าโหวตไม่ถูกต้อง');
    if (totalBallots() > 0) return fail(res, 409, 'มีคนโหวตแล้ว เปลี่ยนรูปแบบการเข้าไม่ได้ ต้องล้างผลโหวตทั้งหมดก่อน');
    set.accessMode = b.accessMode;
  }
  Object.assign(db.event, set);
  if (set.accessMode) { db.sessions = {}; sessionIdx = null; }
  changed();
  res.json(adminState());
});

/* roster */
app.get('/api/admin/roster', (req, res) => res.json({ text: rosterText(), count: db.roster.length }));

app.put('/api/admin/roster', (req, res) => {
  const r = parseRoster((req.body || {}).text);
  if (r.error) return fail(res, 400, r.error);
  db.roster = r.entries;
  rosterIdx = null;
  // people who joined by name before the roster existed: link them if their name is on it
  const taken = new Set(Object.values(db.voters).filter((v) => v.kind === 'name' && listedVoter(v)).map((v) => v.key));
  for (const v of Object.values(db.voters)) {
    if (v.kind !== 'name' || listedVoter(v)) continue;
    const hit = lookupRoster(v.label);
    if (hit.entry && !taken.has('r:' + hit.entry.id)) { v.key = 'r:' + hit.entry.id; taken.add(v.key); }
  }
  changed();
  res.json({ ...adminState(), rosterText: rosterText() });
});

app.post('/api/admin/roster/purge-unlisted', (req, res) => {
  const ids = new Set(unlistedVoterIds());
  for (const b of Object.values(db.ballots)) for (const id of ids) delete b[id];
  dropSessions(ids);
  for (const id of ids) delete db.voters[id];
  changed();
  res.json(adminState());
});

function cleanTopicInput(b, topic) {
  const title = String(b.title ?? topic?.title ?? '').trim().slice(0, 120);
  if (!title) return { error: 'กรุณาตั้งชื่อหัวข้อ' };
  const maxVotes = Math.floor(Number(b.maxVotes ?? topic?.maxVotes ?? 1));
  if (!(maxVotes >= 1 && maxVotes <= 50)) return { error: 'จำนวนที่เลือกได้ต้องอยู่ระหว่าง 1–50' };
  // remark: the admin's own note about the topic; admin pages only, never sent to guests or the big screen
  const remark = [...String(b.remark ?? topic?.remark ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ')].slice(0, 1000).join('').trim();
  // guestNote: shown to guests on the voting page only while guest voting is off ("ให้แขกโหวต"), e.g. where to buy
  // garlands in a special-points-only round. Unlike the remark it is public then, so it is its own field.
  const guestNote = [...String(b.guestNote ?? topic?.guestNote ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f\u2028-\u202e\u2066-\u2069]/g, ' ')].slice(0, 300).join('').trim();
  // voteNote: the organisers' own line under the topic title on the voting page, used instead of the automatic one
  // ("เลือกได้สูงสุด 3 คน · แตะแถวเพื่อเลือก") when voteNoteOn is true (the admin switched "ใช้ข้อความอัตโนมัติ" off)
  const voteNote = [...String(b.voteNote ?? topic?.voteNote ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f\u2028-\u202e\u2066-\u2069]/g, ' ')].slice(0, 300).join('').trim();
  if (b.voteNoteOn !== undefined && typeof b.voteNoteOn !== 'boolean') return { error: 'ค่าข้อความใต้ชื่อหัวข้อไม่ถูกต้อง' };
  const voteNoteOn = b.voteNoteOn ?? topic?.voteNoteOn ?? false;
  if (voteNoteOn && !voteNote) return { error: 'กรอกข้อความใต้ชื่อหัวข้อ หรือเปิด “ใช้ข้อความอัตโนมัติ”' };
  // entryNote: the organisers' own line on the landing page's "ยังไม่ได้ส่ง" card of a topic taking photos, used instead of
  // the automatic one ("รูปเข้าประกวดทันที และขึ้น Live Score เมื่อเปิดโหวต") when entryNoteOn is true
  const entryNote = [...String(b.entryNote ?? topic?.entryNote ?? '').replace(/[\u0000-\u001f\u007f\u2028-\u202e\u2066-\u2069]/g, ' ')].slice(0, 200).join('').trim();
  if (b.entryNoteOn !== undefined && typeof b.entryNoteOn !== 'boolean') return { error: 'ค่าข้อความในการ์ดส่งรูปไม่ถูกต้อง' };
  const entryNoteOn = b.entryNoteOn ?? topic?.entryNoteOn ?? false;
  if (entryNoteOn && !entryNote) return { error: 'กรอกข้อความในการ์ดส่งรูป หรือเปิด “ใช้ข้อความอัตโนมัติ”' };
  return { title, maxVotes, remark, guestNote, voteNote, voteNoteOn, entryNote, entryNoteOn };
}

app.post('/api/admin/topics', (req, res) => {
  const v = cleanTopicInput(req.body || {});
  if (v.error) return fail(res, 400, v.error);
  const topic = { id: newId('t'), ...v, status: 'draft', guestVoting: true, contestants: [], entries: { open: false, mode: 'auto' } };
  db.topics.push(topic);
  changed();
  res.json(topic);
});

app.put('/api/admin/topics/:id', (req, res) => {
  const topic = findTopic(req.params.id);
  if (!topic) return fail(res, 404, 'ไม่พบหัวข้อนี้');
  const b = req.body || {};
  const v = cleanTopicInput(b, topic);
  if (v.error) return fail(res, 400, v.error);
  if (v.maxVotes < topic.maxVotes) {
    const over = Object.values(db.ballots[topic.id] || {}).some((p) => p.length > v.maxVotes);
    if (over) return fail(res, 409, `มีคนเลือกไว้เกิน ${v.maxVotes} คนแล้ว ลดจำนวนไม่ได้`);
  }
  // every field is checked before any is applied: a request with one bad field changes nothing
  // guest photos for this topic: { open, mode: auto ("ขึ้นทันที") | review ("รอแอดมินอนุมัติ") }
  const ent = b.entries;
  if (ent !== undefined) {
    if (!ent || typeof ent !== 'object') return fail(res, 400, 'ตั้งค่ารับรูปไม่ถูกต้อง');
    if (ent.mode !== undefined && !['auto', 'review'].includes(ent.mode)) return fail(res, 400, 'รูปแบบการรับรูปไม่ถูกต้อง');
  }
  // "ให้แขกโหวต": off = a special-points-only round; status, screen and special points work as usual, votes are refused
  if (b.guestVoting !== undefined && typeof b.guestVoting !== 'boolean') return fail(res, 400, 'ค่าการให้แขกโหวตไม่ถูกต้อง');
  if (b.status !== undefined) {
    if (!['draft', 'open', 'closed'].includes(b.status)) return fail(res, 400, 'สถานะไม่ถูกต้อง');
    if (b.status === 'open' && topic.contestants.length === 0) return fail(res, 400, 'เพิ่มผู้เข้าประกวดก่อนเปิดโหวต');
  }
  closeExpired();
  const status = b.status !== undefined ? b.status : topic.status;
  // a closed topic takes no guest photos (closing switches them off); reopen voting first
  if (ent && ent.open === true && status === 'closed') return fail(res, 409, 'หัวข้อนี้ปิดโหวตแล้ว เปิดรับรูปไม่ได้ (เปิดโหวตอีกครั้งก่อน)');
  // deadline: closesAt (ms) or closeInMin (minutes from now); null clears it. Only for an open topic.
  let deadline;
  if (b.closesAt !== undefined || b.closeInMin !== undefined) {
    let at = b.closeInMin !== undefined ? Date.now() + Number(b.closeInMin) * 60000 : b.closesAt === null ? null : Number(b.closesAt);
    if (at !== null) {
      if (status !== 'open') return fail(res, 409, 'ตั้งเวลาปิดได้เมื่อหัวข้อเปิดโหวตอยู่');
      if (!Number.isFinite(at) || at <= Date.now() + 5000) return fail(res, 400, 'เวลาปิดต้องอยู่ในอนาคต');
      if (at > Date.now() + 24 * 3600 * 1000) return fail(res, 400, 'ตั้งเวลาปิดได้ไม่เกิน 24 ชั่วโมงข้างหน้า');
      at = Math.floor(at); // never rounded up: the topic closes at the time the admin set, not up to half a second later
    }
    deadline = { at };
  }
  Object.assign(topic, v);
  if (b.guestVoting !== undefined) topic.guestVoting = b.guestVoting; // votes already cast stay; only new ones are refused
  if (ent) {
    if (ent.open !== undefined) topic.entries.open = ent.open === true;
    if (ent.mode !== undefined) topic.entries.mode = ent.mode;
  }
  if (b.status !== undefined) {
    topic.status = b.status;
    if (b.status === 'closed') topic.entries.open = false;
    // a deadline already passed (or a manual close) is dropped, so reopening never closes again at once
    if (b.status !== 'open' || (topic.closesAt && topic.closesAt <= Date.now())) topic.closesAt = null;
    // voting opens right after the intro: the screen moves on to the counter and the QR
    if (b.status === 'open' && db.screen.topicId === topic.id && db.screen.mode === 'intro') db.screen.mode = 'hidden';
    if (b.status !== 'closed' && db.screen.topicId === topic.id && db.screen.mode === 'reveal') {
      db.screen.mode = 'hidden'; db.screen.revealStep = 0;
    }
  }
  if (deadline) topic.closesAt = deadline.at;
  // a draft has no public contestants: live scores on the screen stop if a topic goes back to draft
  if (topic.status === 'draft' && db.screen.topicId === topic.id && db.screen.mode === 'live') db.screen.mode = 'hidden';
  changed();
  closeExpired(); // arms the timer for a new deadline
  res.json(topic);
});

app.post('/api/admin/topics/:id/move', (req, res) => {
  const i = db.topics.findIndex((t) => t.id === req.params.id);
  const j = i + ((req.body || {}).dir === 'up' ? -1 : 1);
  if (i < 0 || j < 0 || j >= db.topics.length) return res.json({ ok: true });
  [db.topics[i], db.topics[j]] = [db.topics[j], db.topics[i]];
  changed();
  res.json({ ok: true });
});

app.delete('/api/admin/topics/:id', (req, res) => {
  const topic = findTopic(req.params.id);
  if (!topic) return fail(res, 404, 'ไม่พบหัวข้อนี้');
  for (const c of topic.contestants) removePhoto(c.photo);
  db.topics = db.topics.filter((t) => t !== topic);
  delete db.ballots[topic.id];
  delete db.bonus[topic.id];
  // its guest entries go too: waiting photos and staged changes are deleted (approved photos went with the contestants)
  for (const e of db.entries) if (e.topicId === topic.id) {
    if (e.status === 'pending') removePhoto(e.photo);
    if (e.change) removePhoto(e.change.photo);
  }
  db.entries = db.entries.filter((e) => e.topicId !== topic.id);
  dropOrphanChanges();
  if (db.screen.topicId === topic.id) db.screen = { topicId: null, mode: 'hidden', revealStep: 0, introIndex: 0 };
  changed();
  res.json({ ok: true });
});

/** real file type from the first bytes — the data: URL's declared type is not trusted */
function sniffImage(buf) {
  if (buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.length > 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  return null;
}

/** checks an uploaded photo by its content without keeping it: { buf, ext } or { error } */
function checkPhoto(dataUrl, max = 3 * 1024 * 1024) {
  const m = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
  if (!m) return { error: 'ไฟล์รูปไม่ถูกต้อง ใช้ JPG, PNG หรือ WEBP' };
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > max) return { error: `รูปใหญ่เกิน ${Math.round(max / 1024 / 1024)} MB` };
  const ext = sniffImage(buf);
  if (!ext) return { error: 'ไฟล์นี้ไม่ใช่รูป JPG, PNG หรือ WEBP จริง ลองเลือกรูปอื่น' };
  return { buf, ext };
}
/** writes a photo checkPhoto accepted; returns its public URL */
function writePhoto({ buf, ext }) {
  const name = crypto.randomBytes(8).toString('hex') + '.' + ext;
  fs.writeFileSync(path.join(UPLOAD_DIR, name), buf);
  return '/uploads/' + name;
}
function savePhoto(dataUrl, max = 3 * 1024 * 1024) {
  const ph = checkPhoto(dataUrl, max);
  return ph.error ? ph : { url: writePhoto(ph) };
}
function removePhoto(url) {
  if (!url || !url.startsWith('/uploads/')) return;
  fs.rm(path.join(UPLOAD_DIR, path.basename(url)), { force: true }, () => {});
}

function cleanContestant(b, topic, existing) {
  const number = String(b.number ?? existing?.number ?? '').trim().slice(0, 10);
  const name = String(b.name ?? existing?.name ?? '').trim().slice(0, 120);
  if (!number) return { error: 'กรุณาใส่หมายเลข' };
  if (!name) return { error: 'กรุณาใส่ชื่อ' };
  if (topic.contestants.some((c) => c !== existing && c.number === number)) return { error: `หมายเลข ${number} มีอยู่แล้วในหัวข้อนี้` };
  return { number, name };
}

app.post('/api/admin/topics/:id/contestants', (req, res) => {
  const topic = findTopic(req.params.id);
  if (!topic) return fail(res, 404, 'ไม่พบหัวข้อนี้');
  const v = cleanContestant(req.body || {}, topic);
  if (v.error) return fail(res, 400, v.error);
  const c = { id: newId('c'), ...v, photo: null };
  if (req.body.photo) {
    const p = savePhoto(req.body.photo);
    if (p.error) return fail(res, 400, p.error);
    c.photo = p.url;
  }
  topic.contestants.push(c);
  topic.contestants.sort((a, b) => a.number.localeCompare(b.number, 'th', { numeric: true }));
  changed();
  res.json(c);
});

/* special points added by hand (e.g. garlands bought for a contestant). The admin sets the types once (name and
 * points per unit), then adds "type × quantity" to a contestant. They count toward the ranking like votes.
 * A total counted elsewhere (e.g. on paper) can also be typed in as is: { manual: points, note }, no type needed. */
const BONUS_MANUAL_MAX = 9999, BONUS_NOTE_MAX = 40;
const BONUS_TYPES_MAX = 50;
app.put('/api/admin/bonus-types', (req, res) => {
  const list = (req.body || {}).types;
  if (!Array.isArray(list)) return fail(res, 400, 'รายการประเภทคะแนนพิเศษไม่ถูกต้อง');
  if (list.length > BONUS_TYPES_MAX) return fail(res, 400, `ตั้งประเภทได้ไม่เกิน ${BONUS_TYPES_MAX} แบบ`);
  const out = [], names = new Set();
  for (const t of list) {
    const name = oneLine(t && t.name, 40);
    const points = Number(t && t.points);
    if (!name) return fail(res, 400, 'กรุณาใส่ชื่อประเภท');
    if (!Number.isInteger(points) || points < 1 || points > 1000) return fail(res, 400, `"${name}": คะแนนต่อหน่วยต้องเป็นจำนวนเต็ม 1–1000`);
    if (names.has(name)) return fail(res, 400, `มีประเภท "${name}" อยู่แล้ว`);
    names.add(name);
    const old = db.bonusTypes.find((x) => x.id === (t && t.id));
    out.push({ id: old ? old.id : newId('b'), name, points });
  }
  db.bonusTypes = out;
  changed();
  res.json(adminState());
});
app.post('/api/admin/topics/:id/contestants/:cid/bonus', (req, res) => {
  const topic = findTopic(req.params.id);
  const c = topic && topic.contestants.find((x) => x.id === req.params.cid);
  if (!c) return fail(res, 404, 'ไม่พบผู้เข้าประกวดนี้');
  // several types at once ({ items: [{ typeId, qty }] }) or one ({ typeId, qty }); all are checked before any is saved.
  // A manual item ({ manual, note }) is a whole number of points typed in by the admin; it is stored as an ordinary
  // entry (typeId null, qty 1) so totals, results, CSV, the screen and deleting from the history treat it the same.
  const b = req.body || {};
  const items = Array.isArray(b.items) ? b.items : [b];
  if (!items.length) return fail(res, 400, 'ใส่จำนวนอย่างน้อย 1 ประเภท');
  if (items.length > 50) return fail(res, 400, 'รายการเยอะเกินไป');
  const add = [];
  for (const it of items) {
    if (it && typeof it === 'object' && 'manual' in it) {
      const points = it.manual;
      if (typeof points !== 'number' || !Number.isInteger(points) || points < 1 || points > BONUS_MANUAL_MAX) return fail(res, 400, `คะแนนที่ใส่เองต้องเป็นจำนวนเต็ม 1–${BONUS_MANUAL_MAX.toLocaleString('en-US')}`);
      const raw = it.note == null ? '' : it.note;
      if (typeof raw !== 'string' || /[\r\n\u2028\u2029]/.test(raw)) return fail(res, 400, 'หมายเหตุต้องเป็นข้อความบรรทัดเดียว');
      const note = oneLine(raw, BONUS_NOTE_MAX + 1);
      if ([...note].length > BONUS_NOTE_MAX) return fail(res, 400, `หมายเหตุยาวได้ไม่เกิน ${BONUS_NOTE_MAX} ตัวอักษร`);
      add.push({ id: newId('x'), contestantId: c.id, typeId: null, name: 'ใส่เอง', note, points, qty: 1, total: points, at: new Date().toISOString() });
      continue;
    }
    const type = db.bonusTypes.find((x) => x.id === String(it?.typeId || ''));
    if (!type) return fail(res, 400, 'เลือกประเภทคะแนนพิเศษ');
    const qty = Number(it.qty);
    if (!Number.isInteger(qty) || qty < 1 || qty > 999) return fail(res, 400, 'จำนวนต้องเป็นจำนวนเต็ม 1–999');
    add.push({ id: newId('x'), contestantId: c.id, typeId: type.id, name: type.name, points: type.points, qty, total: type.points * qty, at: new Date().toISOString() });
  }
  (db.bonus[topic.id] ||= []).push(...add);
  changed();
  res.json(adminState());
});
app.delete('/api/admin/topics/:id/bonus/:bid', (req, res) => {
  const list = db.bonus[req.params.id] || [];
  const i = list.findIndex((x) => x.id === req.params.bid);
  if (i < 0) return fail(res, 404, 'ไม่พบรายการนี้');
  list.splice(i, 1);
  changed();
  res.json(adminState());
});

/* copy contestants from another topic (e.g. round-one finalists into the final). A copy, not a move: the source
 * topic and its votes stay as they are, and the copy starts at 0 votes. Each copy gets its own photo file, so deleting
 * it in one topic never removes the picture from the other. */
function copyPhoto(url) {
  if (!url || !url.startsWith('/uploads/')) return null;
  const src = path.join(UPLOAD_DIR, path.basename(url));
  if (!fs.existsSync(src)) return null;
  const name = crypto.randomBytes(8).toString('hex') + path.extname(src);
  fs.copyFileSync(src, path.join(UPLOAD_DIR, name));
  return '/uploads/' + name;
}
/** the contestant a copy was first made from (its own id when it is no copy). New copies store that original in
 * copiedFrom; older data stored only the one it was copied from, so the chain is followed through every topic (it
 * stops at an original that was deleted since). */
function originOf(c) {
  let id = c.id, from = c.copiedFrom;
  const seen = new Set([id]);
  while (from && !seen.has(from)) {
    seen.add(from); id = from;
    let up = null;
    for (const t of db.topics) { up = t.contestants.find((x) => x.id === from); if (up) break; }
    from = up && up.copiedFrom;
  }
  return id;
}
app.post('/api/admin/topics/:id/contestants/copy', (req, res) => {
  const topic = findTopic(req.params.id);
  if (!topic) return fail(res, 404, 'ไม่พบหัวข้อนี้');
  const b = req.body || {};
  const from = findTopic(String(b.fromTopicId || ''));
  if (!from) return fail(res, 400, 'เลือกหัวข้อที่จะดึงผู้เข้าประกวดมา');
  if (from === topic) return fail(res, 400, 'เลือกหัวข้ออื่นที่ไม่ใช่หัวข้อนี้');
  if (!Array.isArray(b.contestantIds) || !b.contestantIds.length) return fail(res, 400, 'เลือกผู้เข้าประกวดอย่างน้อย 1 คน');
  const want = new Set(b.contestantIds.map(String));
  // the same person is already here when they share an original: copied in before, a copy of someone in this topic
  // (A→B then B→A), or copies of the same original through any chain of topics (A→B→C→A, B→C then A→C)
  const have = new Set(topic.contestants.map(originOf));
  const picked = from.contestants.filter((c) => {
    if (!want.has(c.id)) return false;
    const o = originOf(c);
    if (have.has(o)) return false;
    have.add(o); return true;
  });
  if (!picked.length) return fail(res, 409, 'ผู้เข้าประกวดที่เลือกอยู่ในหัวข้อนี้แล้ว');
  // keep each number that is still free in this topic; the clashing ones then get the next numbers after the highest
  const used = new Set(topic.contestants.map((c) => c.number));
  const keep = new Set();
  for (const c of picked) if (!used.has(c.number)) { used.add(c.number); keep.add(c); }
  let next = [...used].reduce((m, n) => Math.max(m, parseInt(n, 10) || 0), 0);
  for (const c of picked) {
    let number = c.number;
    if (!keep.has(c)) { do next++; while (used.has(String(next))); number = String(next); used.add(number); }
    topic.contestants.push({ id: newId('c'), number, name: c.name, photo: copyPhoto(c.photo), copiedFrom: originOf(c) });
  }
  topic.contestants.sort((x, y) => x.number.localeCompare(y.number, 'th', { numeric: true }));
  changed();
  res.json({ ...adminState(), copied: picked.length, skipped: want.size - picked.length });
});

app.put('/api/admin/topics/:id/contestants/:cid', (req, res) => {
  const topic = findTopic(req.params.id);
  const c = topic && topic.contestants.find((x) => x.id === req.params.cid);
  if (!c) return fail(res, 404, 'ไม่พบผู้เข้าประกวดนี้');
  const v = cleanContestant(req.body || {}, topic, c);
  if (v.error) return fail(res, 400, v.error);
  if (req.body.photo) {
    const p = savePhoto(req.body.photo);
    if (p.error) return fail(res, 400, p.error);
    removePhoto(c.photo);
    c.photo = p.url;
  } else if (req.body.photo === null) {
    removePhoto(c.photo);
    c.photo = null;
  }
  Object.assign(c, v);
  topic.contestants.sort((a, b) => a.number.localeCompare(b.number, 'th', { numeric: true }));
  changed();
  res.json(c);
});

app.delete('/api/admin/topics/:id/contestants/:cid', (req, res) => {
  const topic = findTopic(req.params.id);
  const c = topic && topic.contestants.find((x) => x.id === req.params.cid);
  if (!c) return fail(res, 404, 'ไม่พบผู้เข้าประกวดนี้');
  topic.contestants = topic.contestants.filter((x) => x !== c);
  removePhoto(c.photo);
  if (db.bonus[topic.id]) db.bonus[topic.id] = db.bonus[topic.id].filter((b) => b.contestantId !== c.id);
  dropOrphanChanges();
  const ballots = db.ballots[topic.id] || {};
  for (const [vid, picks] of Object.entries(ballots)) {
    const left = picks.filter((id) => id !== c.id);
    if (left.length) ballots[vid] = left; else delete ballots[vid];
  }
  changed();
  res.json({ ok: true });
});

/* codes */
app.post('/api/admin/codes', (req, res) => {
  const n = Math.floor(Number((req.body || {}).count));
  if (!(n >= 1 && n <= 2000)) return fail(res, 400, 'สร้างได้ครั้งละ 1–2,000 รหัส');
  const now = new Date().toISOString();
  let made = 0;
  while (made < n) {
    const code = randomString(CODE_LENGTH, CODE_ALPHABET);
    if (db.codes[code] || db.revoked[code]) continue; // a cancelled code is never handed out again
    db.codes[code] = { createdAt: now, no: ++db.cardNo };
    made++;
  }
  changed();
  res.json(adminState());
});

// printed cards: codes that were not sent by email (an emailed code must not also go out on paper)
app.get('/api/admin/codes', async (req, res) => {
  const used = usedCodes();
  const base = voteUrl();
  const list = await Promise.all(
    Object.keys(db.codes).filter(isCardCode).map(async (code) => ({
      code,
      no: db.codes[code].no, // fixed card number (card-007.png): a cancelled card leaves a gap, the others keep theirs
      used: used.has(code),
      link: codeLink(base, code), // the card's signed link, for sending it as text (admin only)
      qr: req.query.qr ? await QRCode.toString(codeLink(base, code), { type: 'svg', margin: 0, errorCorrectionLevel: 'M' }) : undefined,
    })),
  );
  // now: the server's time, written into index.csv so the Slack tool can refuse an old list (a cancelled card is
  // simply missing from a fresh one)
  res.json({ eventName: db.event.name, voteUrl: base, lastNo: db.cardNo, now: new Date().toISOString(), codes: list });
});

/** someone who joined with a printed or desk card has voted: those codes cannot be deleted until the votes are reset */
function cardCodeVotes() { return Object.values(db.ballots).some((b) => Object.keys(b).some((vid) => db.voters[vid]?.kind === 'code' && isClearable(db.voters[vid].key))); }
app.delete('/api/admin/codes', (req, res) => {
  if (cardCodeVotes()) return fail(res, 409, 'มีคนใช้รหัสโหวตแล้ว ลบรหัสไม่ได้ ต้องล้างผลโหวตทั้งหมดก่อน');
  // printed cards and desk cards go; emailed codes stay (they are removed one by one from the email list)
  const gone = new Set(Object.keys(db.codes).filter(isClearable));
  for (const code of gone) delete db.codes[code];
  db.revoked = {}; // the cancelled-card notes go too: those codes are now just unknown
  // db.cardNo stays: new cards get new numbers, so an old Slack log never mistakes a new card for a deleted one
  // the desk starts again from 0, and the QR on its screen now is replaced
  db.desk = { ticket: null, handed: 0 };
  // whoever already joined with a deleted card is signed out too: deleting is how lost or stolen cards are cancelled
  const voterIds = Object.values(db.voters).filter((v) => v.kind === 'code' && gone.has(v.key)).map((v) => v.id);
  dropSessions(voterIds);
  for (const id of voterIds) delete db.voters[id];
  changed();
  res.json(adminState());
});

/* one card at a time ("ยกเลิกบัตรใบนี้"): a printed or desk card that went to the wrong person, or was lost or stolen.
   The code goes, so its QR link and typed code stop working; whoever joined with it is signed out and removed with the
   name and department they typed; and, like "ลบโหวตของคนกลุ่มนี้", that card's votes are taken out of every topic, so
   the guest's new card can vote again without being counted twice. Allowed at any time, also after voting started.
   Other cards keep their codes and numbers; the desk count stays (it numbers the desk cards). Emailed codes are
   removed from the email list instead. */
function findCard(raw) {
  const code = normCode(raw);
  const c = code ? db.codes[code] : null;
  if (!c) return { status: 404, error: 'ไม่พบบัตรรหัสนี้ ตรวจตัวอักษรบนบัตรอีกครั้ง (บัตรที่ยกเลิกไปแล้วจะไม่พบ)' };
  if (c.mail) return { status: 409, error: 'รหัสนี้ส่งทางอีเมล ยกเลิกที่ส่วน "ส่งรหัสทางอีเมล" โดยลบอีเมลของคนนี้ออกจากรายการ' };
  return { code, c, voters: Object.values(db.voters).filter((v) => v.kind === 'code' && v.key === code) };
}
// what the admin sees before confirming: which card, whether someone joined with it and the name they gave.
// Nothing about the card's votes (secret ballot), only whether it was used to join.
function cardView({ code, c, voters }) {
  const p = voters.map(profileOf).find((x) => x && x.name) || voters.map(profileOf).find(Boolean);
  return { code: fmtCode(code), kind: c.desk ? 'desk' : 'card', no: Number.isInteger(c.no) ? c.no : null, used: voters.length > 0, name: p?.name || '', dept: p?.dept || '', sentTo: c.sentTo || null };
}
// "ดูรายการบัตร": every printed and desk card with its number, whether and when someone joined with it, and the name and
// department that guest typed. Admin only (names never go to public state or streams); nothing about votes.
app.get('/api/admin/cards', (req, res) => {
  const voterOf = new Map();
  for (const v of Object.values(db.voters)) if (v.kind === 'code' && !voterOf.has(v.key)) voterOf.set(v.key, v);
  const cards = Object.keys(db.codes).filter(isClearable).map((code) => {
    const c = db.codes[code], v = voterOf.get(code), p = v ? profileOf(v) : null;
    return { code: fmtCode(code), kind: c.desk ? 'desk' : 'card', no: Number.isInteger(c.no) ? c.no : null, used: !!v, joinedAt: v ? v.createdAt : null, name: p?.name || '', dept: p?.dept || '', sentTo: c.sentTo || null };
  });
  const order = (x) => (x.kind === 'card' ? 0 : 1);
  cards.sort((a, b) => order(a) - order(b) || (a.no ?? Infinity) - (b.no ?? Infinity));
  res.set('Cache-Control', 'private, no-store').json({ lastNo: db.cardNo, cards });
});
/* who each printed card was sent to in Slack: the admin picks the tool's sent-log.csv, the browser reads it and sends
   only { code, no, name, email, status, time } per person. Each import replaces the last one; rows for codes that are
   not printed cards now (cancelled, deleted, desk or emailed) are counted and left out. Admin only (the card list),
   never in public state or streams; it goes with the card when the card is cancelled or all codes are deleted. */
const SENT_MAX_ROWS = 5000;
const SENT_STATUS = ['sent', 'pending', 'test'];
app.put('/api/admin/cards/sent-to', (req, res) => {
  const rows = (req.body || {}).rows;
  if (!Array.isArray(rows)) return fail(res, 400, 'ไม่พบรายการส่งบัตรในไฟล์นี้');
  if (rows.length > SENT_MAX_ROWS) return fail(res, 400, `ไฟล์ใหญ่เกินไป นำเข้าได้ไม่เกิน ${SENT_MAX_ROWS.toLocaleString('th-TH')} คน`);
  const got = new Map();
  let unknown = 0, bad = 0;
  for (const r of rows) {
    if (!r || typeof r !== 'object') { bad++; continue; }
    const email = oneLine(r.email, 254).toLowerCase(), name = oneLine(r.name, 80), status = oneLine(r.status, 10), at = oneLine(r.time, 40);
    if (!EMAIL_RE.test(email) || !SENT_STATUS.includes(status)) { bad++; continue; }
    const code = normCode(r.code), no = Number(r.no);
    // the code must be a printed card now, and its number (when given) must match: an old log never names a new card
    if (!isCardCode(code) || (r.no !== undefined && r.no !== '' && db.codes[code].no !== no)) { unknown++; continue; }
    got.set(code, { name, email, status, at });
  }
  for (const c of Object.values(db.codes)) delete c.sentTo;
  for (const [code, v] of got) db.codes[code].sentTo = v;
  changed();
  res.json({ ...adminState(), imported: got.size, unknown, bad });
});
app.get('/api/admin/codes/:code', (req, res) => {
  const f = findCard(req.params.code);
  if (f.error) return fail(res, f.status, f.error);
  res.set('Cache-Control', 'private, no-store').json(cardView(f));
});
app.delete('/api/admin/codes/:code', (req, res) => {
  const f = findCard(req.params.code);
  if (f.error) return fail(res, f.status, f.error);
  const card = cardView(f);
  const ids = f.voters.map((v) => v.id);
  for (const b of Object.values(db.ballots)) for (const id of ids) delete b[id];
  dropSessions(ids); // resets sessionIdx
  for (const id of ids) delete db.voters[id];
  delete db.codes[f.code];
  db.revoked[f.code] = new Date().toISOString(); // only the code and when: the join page can then say it was cancelled
  changed();
  res.json({ ...adminState(), revoked: { code: card.code, kind: card.kind, no: card.no } });
});

/* check-in desk: a screen at the registration table shows a QR that is a one-time ticket, not a vote code.
   The guest's phone opens /claim and only when they press "รับบัตร" does the server make a vote code for
   them (its own pool, never printed). The ticket then dies and the desk shows the next one. A ticket nobody
   claims expires, so a photo of the desk screen is worth nothing; the vote code itself is never on that screen.
   Pressing a button (not just opening the link) also keeps link previews in camera or chat apps from using it. */
const TICKET_MS = 60 * 1000;
// a guest who scanned just before the minute ran out still gets the card: when a ticket expires unclaimed and the
// desk shows the next one, the old one stays claimable this much longer (db.desk.prev). Not after a claim or
// "เปลี่ยน QR" (skip), and each ticket is still claimed once.
const TICKET_GRACE_MS = 30 * 1000;
const deskTicketLink = (t) => `${voteUrl()}claim?t=${t}`;
function deskTicket() {
  const k = db.desk.ticket;
  if (k && k.exp > Date.now()) return k;
  // k expired unclaimed: it becomes the previous ticket. No k (claimed or skipped): an earlier previous one keeps its time
  if (k) db.desk.prev = k.exp + TICKET_GRACE_MS > Date.now() ? { t: k.t, until: k.exp + TICKET_GRACE_MS } : null;
  db.desk.ticket = { t: token(), exp: Date.now() + TICKET_MS };
  save();
  return db.desk.ticket;
}

app.post('/api/admin/desk', async (req, res) => {
  if (db.event.accessMode !== 'code') return fail(res, 409, 'จุดลงทะเบียนใช้ได้เฉพาะวิธีเข้าโหวตแบบ "รหัสโหวต" เปลี่ยนได้ที่แท็บตั้งค่างาน');
  if ((req.body || {}).skip) { db.desk.ticket = null; db.desk.prev = null; } // "เปลี่ยน QR": the shown one ends now
  const k = deskTicket();
  res.json({
    eventName: db.event.name,
    handed: db.desk.handed || 0,
    expiresIn: Math.max(0, k.exp - Date.now()),
    // the ticket itself is never sent back to the page as text: only inside the QR
    qr: await QRCode.toString(deskTicketLink(k.t), { type: 'svg', margin: 0, errorCorrectionLevel: 'M' }),
  });
});

app.post('/api/desk/claim', async (req, res) => {
  if (db.event.accessMode !== 'code') return fail(res, 409, 'ตอนนี้ไม่ได้ใช้บัตรรหัสโหวต ติดต่อเจ้าหน้าที่ที่จุดลงทะเบียน');
  const k = db.desk.ticket, p = db.desk.prev, now = Date.now();
  const t = String((req.body || {}).t || '');
  // the ticket on screen (its minute plus the grace, until the desk replaces it), or the one just replaced (grace)
  const isK = !!(k && t && safeEqual(t, k.t)), isP = !isK && !!(p && t && safeEqual(t, p.t));
  if (!isK && !isP) return fail(res, 410, 'QR นี้ใช้ไปแล้วหรือหมดอายุ สแกน QR ใหม่ที่จุดลงทะเบียน');
  if (isK ? k.exp + TICKET_GRACE_MS <= now : p.until <= now) {
    if (isK) db.desk.ticket = null; else db.desk.prev = null;
    return fail(res, 410, 'QR นี้หมดอายุแล้ว สแกน QR ใหม่ที่จุดลงทะเบียน');
  }
  if (isK) db.desk.ticket = null; else db.desk.prev = null; // one claim per ticket
  db.desk.handed = (db.desk.handed || 0) + 1;
  const code = newCode({ desk: true, no: db.desk.handed });
  const voter = getOrCreateVoter('code', code, code);
  const vt = addSession(voter.id);
  changed();
  const link = codeLink(voteUrl(), code);
  res.json({
    token: vt, eventName: db.event.name, code: fmtCode(code), link, no: db.desk.handed,
    qr: await QRCode.toString(link, { type: 'svg', margin: 0, errorCorrectionLevel: 'M' }),
  });
});

/* email */
app.get('/api/admin/mail', (req, res) => {
  const used = usedCodes(); const url = voteUrl();
  res.set('Cache-Control', 'private, no-store').json({
    rev: mailRev,
    recipients: db.mail.recipients.map((r) => ({
      id: r.id, email: r.email, name: r.name, code: fmtCode(r.code), status: r.status, error: r.error || '',
      sends: r.sends || 0, sentAt: r.sentAt || null, failedAt: r.failedAt || null,
      used: used.has(r.code), stale: r.status === 'sent' && r.sentUrl !== url,
    })),
  });
});

app.post('/api/admin/mail/recipients', (req, res) => {
  const p = parseRecipients((req.body || {}).text);
  if (p.error) return fail(res, 400, p.error);
  const now = new Date().toISOString();
  for (const e of p.entries) {
    const id = newId('m');
    db.mail.recipients.push({ id, email: e.email, name: e.name, code: newCode({ mail: id }), status: 'pending', error: '', sends: 0, sentAt: null, createdAt: now });
  }
  mailChanged();
  res.json({ ...adminState(), added: p.entries.length, skipped: p.skipped });
});

app.delete('/api/admin/mail/recipients/:id', (req, res) => {
  const r = recipientById(req.params.id);
  if (!r) return fail(res, 404, 'ไม่พบอีเมลนี้');
  if (r.status === 'queued' || r.status === 'sending') return fail(res, 409, 'กำลังส่งอีเมลนี้อยู่ รอให้ส่งเสร็จก่อนแล้วค่อยลบ');
  const voterIds = Object.values(db.voters).filter((v) => v.kind === 'code' && v.key === r.code).map((v) => v.id);
  if (voterIds.some((vid) => Object.values(db.ballots).some((b) => b[vid]))) return fail(res, 409, 'คนนี้ใช้รหัสโหวตไปแล้ว ลบไม่ได้ ต้องล้างผลโหวตทั้งหมดก่อน');
  // the code goes too, so a wrong address that already got the email can't use it
  for (const vid of voterIds) delete db.voters[vid];
  dropSessions(voterIds);
  delete db.codes[r.code];
  db.mail.recipients = db.mail.recipients.filter((x) => x !== r);
  mailChanged();
  res.json(adminState());
});

app.post('/api/admin/mail/send', (req, res) => {
  if (!mailConfigured()) return fail(res, 409, notConfiguredMsg());
  const b = req.body || {};
  const url = voteUrl();
  const pick = {
    pending: (r) => r.status === 'pending',
    failed: (r) => r.status === 'failed',
    stale: (r) => r.status === 'sent' && r.sentUrl !== url,
    one: (r) => r.id === b.id,
  }[b.which];
  if (!pick) return fail(res, 400, 'ไม่รู้ว่าจะส่งให้ใคร');
  let list = db.mail.recipients.filter(pick);
  if (b.which === 'one' && !list.length) return fail(res, 404, 'ไม่พบอีเมลนี้');
  // "send the first N now, the rest later" — offered when a batch is bigger than what is left of a daily limit
  if (b.max !== undefined) {
    if (!(Number.isInteger(b.max) && b.max > 0)) return fail(res, 400, 'จำนวนที่จะส่งไม่ถูกต้อง');
    list = list.slice(0, b.max);
  }
  if (list.some((r) => r.status === 'queued' || r.status === 'sending')) return fail(res, 409, 'กำลังส่งอีเมลนี้อยู่แล้ว');
  if (!list.length) return fail(res, 409, 'ไม่มีอีเมลที่ต้องส่ง');
  db.mail.lastError = '';
  queueMail(list);
  res.json({ ...adminState(), queued: list.length });
});

app.post('/api/admin/mail/test', async (req, res) => {
  if (!mailConfigured()) return fail(res, 409, notConfiguredMsg());
  const to = String((req.body || {}).to || '').trim();
  if (!EMAIL_RE.test(to) || to.length > 254) return fail(res, 400, 'ใส่อีเมลที่จะรับฉบับทดสอบให้ถูกต้อง');
  try {
    const mail = await buildMail({ email: to, name: '' }, voteUrl(), true);
    mail.subject = '[ทดสอบ] ' + mail.subject;
    await sendMail(mail);
    countSent(); mailCheck = { ok: true, error: '' }; changed();
    res.json({ ok: true });
  } catch (e) {
    fail(res, 502, e.message);
  }
});

/* screen */
app.put('/api/admin/screen', (req, res) => {
  const b = req.body || {};
  const s = { ...db.screen };
  if (b.topicId !== undefined) {
    if (b.topicId !== null && !findTopic(b.topicId)) return fail(res, 404, 'ไม่พบหัวข้อนี้');
    if (b.topicId !== s.topicId) { s.topicId = b.topicId; s.mode = 'hidden'; s.revealStep = 0; s.introIndex = 0; }
  }
  if (b.mode !== undefined) {
    if (!['hidden', 'intro', 'live', 'reveal'].includes(b.mode)) return fail(res, 400, 'โหมดจอไม่ถูกต้อง');
    if (b.mode === 'intro') {
      const t = s.topicId && findTopic(s.topicId);
      if (!t || !t.contestants.length) return fail(res, 409, 'เพิ่มผู้เข้าประกวดก่อนเริ่มแนะนำตัว');
    }
    if (b.mode === 'live') {
      const t = s.topicId && findTopic(s.topicId);
      if (!t || t.status === 'draft') return fail(res, 409, 'เปิดโหวตหัวข้อนี้ก่อนแสดงคะแนนสด');
    }
    if (b.mode === 'reveal') {
      const t = s.topicId && findTopic(s.topicId);
      if (!t || t.status !== 'closed') return fail(res, 409, 'ต้องปิดโหวตหัวข้อนี้ก่อนประกาศผล');
      if (s.mode !== 'reveal') s.revealStep = 0;
    } else s.revealStep = 0;
    s.mode = b.mode;
  }
  if (b.revealStep !== undefined) {
    if (s.mode !== 'reveal') return fail(res, 409, 'กดประกาศผลก่อน');
    s.revealStep = Math.max(0, Math.min(3, Math.floor(Number(b.revealStep)) || 0));
  }
  if (b.introIndex !== undefined) {
    if (s.mode !== 'intro') return fail(res, 409, 'กดแนะนำตัวก่อน');
    const n = findTopic(s.topicId).contestants.length;
    s.introIndex = Math.max(0, Math.min(n - 1, Math.floor(Number(b.introIndex)) || 0));
  }
  db.screen = s;
  changed();
  res.json(db.screen);
});

/* cheers */
app.put('/api/admin/cheers', (req, res) => {
  const b = req.body || {};
  if (b.emoji !== undefined) db.cheer.emoji = !!b.emoji;
  if (b.text !== undefined) db.cheer.text = !!b.text;
  if (b.words !== undefined) db.cheer.words = String(b.words).slice(0, 2000);
  changed();
  res.json({ ok: true });
});
app.post('/api/admin/cheers/hide', (req, res) => {
  const b = req.body || {};
  // "all" also clears emoji in flight, so the screen is clean at once
  const ids = b.all ? cheerRecent.map((c) => c.id).concat(cheerTexts.map((c) => c.id)) : [Number(b.id)];
  for (const id of ids) cheerHidden.add(id);
  while (cheerHidden.size > 500) cheerHidden.delete(cheerHidden.values().next().value);
  changed();
  res.json({ ok: true });
});
app.post('/api/admin/cheers/mute', (req, res) => {
  const c = cheerTexts.find((x) => x.id === Number((req.body || {}).id));
  if (!c) return fail(res, 404, 'ไม่พบข้อความนี้ (ข้อความเก่าถูกลบจากหน่วยความจำแล้ว)');
  db.cheer.muted[c.voterId] = true;
  for (const x of cheerTexts) if (x.voterId === c.voterId) cheerHidden.add(x.id);
  changed();
  res.json({ ok: true });
});
app.delete('/api/admin/cheers/mute', (req, res) => {
  db.cheer.muted = {};
  changed();
  res.json({ ok: true });
});

/* reset */
/* guest costume entries */
function pendingEntry(res, id) {
  const e = db.entries.find((x) => x.id === id);
  if (!e) { fail(res, 404, 'ไม่พบรายการนี้'); return null; }
  if (e.status !== 'pending') { fail(res, 409, 'รายการนี้ตรวจไปแล้ว'); return null; }
  return e;
}
app.post('/api/admin/entries/:id/approve', (req, res) => {
  const e = pendingEntry(res, req.params.id);
  if (!e) return;
  // the topic the guest sent it to; an old entry from before per-topic photos needs the admin to pick one
  const topic = findTopic(String(e.topicId || req.body?.topicId || ''));
  if (!topic) return fail(res, 400, 'เลือกหัวข้อที่จะเพิ่มผู้เข้าประกวด');
  closeExpired();
  if (topic.status === 'closed') return fail(res, 409, 'หัวข้อนี้ปิดโหวตแล้ว อนุมัติรูปไม่ได้ (ไม่อนุมัติได้ หรือเปิดโหวตอีกครั้งก่อน)');
  entryToContestant(e, topic);
  changed();
  res.json(adminState());
});
app.post('/api/admin/entries/:id/reject', (req, res) => {
  const e = pendingEntry(res, req.params.id);
  if (!e) return;
  removePhoto(e.photo);
  Object.assign(e, { status: 'rejected', photo: null });
  changed();
  res.json(adminState());
});
/* a guest's change to an approved entry, kept aside in "รอแอดมินอนุมัติ" mode */
function changedEntry(res, id) {
  const e = db.entries.find((x) => x.id === id);
  if (!e) { fail(res, 404, 'ไม่พบรายการนี้'); return null; }
  if (!e.change) { fail(res, 409, 'รายการนี้ไม่มีรูปใหม่รอตรวจ'); return null; }
  return e;
}
app.post('/api/admin/entries/:id/change/approve', (req, res) => {
  const e = changedEntry(res, req.params.id);
  if (!e) return;
  if (!entryContestant(e)) {
    removePhoto(e.change.photo); delete e.change; changed();
    return fail(res, 409, 'ผู้เข้าประกวดนี้ถูกนำออกแล้ว');
  }
  // guests cannot change an entry once its topic closes; the admin cannot slip a staged change in after that either
  closeExpired();
  if (findTopic(e.topicId)?.status === 'closed') return fail(res, 409, 'หัวข้อนี้ปิดโหวตแล้ว เปลี่ยนรูปไม่ได้ (ไม่อนุมัติได้ หรือเปิดโหวตอีกครั้งก่อน)');
  applyEntryChange(e, e.change);
  delete e.change;
  changed();
  res.json(adminState());
});
app.post('/api/admin/entries/:id/change/reject', (req, res) => {
  const e = changedEntry(res, req.params.id);
  if (!e) return;
  removePhoto(e.change.photo);
  delete e.change;
  e.changeRejected = true; // the guest's page says the new photo was not accepted
  changed();
  res.json(adminState());
});
app.delete('/api/admin/entries', (req, res) => {
  // clear the list after the event (approved photos stay with their contestants). Not while a topic takes photos:
  // the list is what ties a guest to their entry, so without it a guest whose photo is still a contestant could
  // send a second one to that topic. After the event every topic is closed, and closing switches photos off.
  const taking = entryTopics();
  if (taking.length) return fail(res, 409, `ยังเปิดรับรูปอยู่ในหัวข้อ ${taking.map((t) => `“${t.title}”`).join(', ')} ปิดรับรูปก่อนแล้วค่อยล้างรายการ`);
  for (const e of db.entries) { if (e.status === 'pending') removePhoto(e.photo); if (e.change) removePhoto(e.change.photo); }
  db.entries = [];
  changed();
  res.json(adminState());
});

app.post('/api/admin/reset-votes', (req, res) => {
  if ((req.body || {}).confirm !== 'ล้างผล') return fail(res, 400, 'พิมพ์คำว่า "ล้างผล" เพื่อยืนยัน');
  db.ballots = {};
  db.bonus = {}; // special points are part of the results: a rehearsal's garlands go too
  db.voters = {};
  db.sessions = {}; sessionIdx = null;
  db.screen.mode = 'hidden'; db.screen.revealStep = 0;
  changed();
  res.json(adminState());
});

/* "เริ่มใหม่ทั้งหมด": back to a fresh db.json without stopping the server, to wipe rehearsal data before the real event.
   Only after "ล้างผลโหวตทั้งหมด" and "ลบรหัสโหวตทั้งหมด", so no vote, voter, special point or printed/desk card is lost by
   accident. Kept: the QR signing secret and admin sessions (the admin stays signed in), the password fingerprint, the
   id sequence (seq: ids are never reused) and the emails-sent-per-hour count (the provider's daily limit does not
   reset). Everything else becomes the emptyDb() default, and the photos of contestants and guest entries are deleted.
   Card numbers start again at 1 (cardNo = 0): this is the only place numbering restarts. The old codes are gone, so old
   cards stop working; the admin dialog and the Slack runbook say to empty tools/slack-cards/work/ first, because an old
   sent-log.csv or index.csv would skip people and name new cards with old numbers. */
const UPLOAD_NAME = /^[0-9a-f]{16}\.(jpg|jpeg|png|webp)$/; // the names writePhoto and copyPhoto give
app.post('/api/admin/factory-reset', (req, res) => {
  if ((req.body || {}).confirm !== 'เริ่มใหม่') return fail(res, 400, 'พิมพ์คำว่า "เริ่มใหม่" เพื่อยืนยัน');
  const bonusN = Object.values(db.bonus).reduce((n, l) => n + (Array.isArray(l) ? l.length : 0), 0);
  if (totalBallots() || Object.keys(db.voters).length || bonusN) {
    return fail(res, 409, 'ยังมีผลโหวต คนที่เข้าโหวต หรือคะแนนพิเศษอยู่ กด "ล้างผลโหวตทั้งหมด" ก่อน แล้วกด "ลบรหัสโหวตทั้งหมด" จึงจะเริ่มใหม่ได้');
  }
  if (Object.keys(db.codes).some(isClearable)) {
    return fail(res, 409, 'ยังมีรหัสบัตรที่พิมพ์หรือบัตรจากจุดลงทะเบียนอยู่ กด "ลบรหัสโหวตทั้งหมด" ก่อน จึงจะเริ่มใหม่ได้');
  }
  if (mailActive || mailQueue.length || db.mail.recipients.some((r) => r.status === 'queued' || r.status === 'sending')) {
    return fail(res, 409, 'กำลังส่งอีเมลอยู่ รอให้ส่งเสร็จก่อนแล้วค่อยเริ่มใหม่');
  }
  // photos: every one the old data points at, plus any leftover file named like an upload (only inside UPLOAD_DIR)
  const photos = new Set();
  for (const t of db.topics) for (const c of t.contestants || []) if (c.photo) photos.add(c.photo);
  for (const e of db.entries) { if (e.photo) photos.add(e.photo); if (e.change?.photo) photos.add(e.change.photo); }
  const files = new Set([...photos].filter((u) => typeof u === 'string' && u.startsWith('/uploads/')).map((u) => path.basename(u)));
  try { for (const d of fs.readdirSync(UPLOAD_DIR, { withFileTypes: true })) if (d.isFile() && UPLOAD_NAME.test(d.name)) files.add(d.name); }
  catch { /* folder unreadable: the referenced photos are still removed below */ }

  const keep = { secret: db.secret, adminSessions: db.adminSessions, adminPwFp: db.adminPwFp, cardNo: 0, seq: db.seq };
  const hourly = db.mail.hourly || {};
  db = Object.assign(emptyDb(), keep);
  db.mail.hourly = hourly;
  for (const name of files) {
    try { fs.rmSync(path.join(UPLOAD_DIR, path.basename(name)), { force: true }); } catch { /* already gone */ }
  }
  // in-memory leftovers of the old data
  sessionIdx = null; rosterIdx = null;
  mailQueue.splice(0);
  cheerRecent.splice(0); cheerOut.splice(0); cheerTexts.splice(0); cheerHidden.clear();
  cheerSeq++; // the screen's snapshot key moves too
  for (const k of Object.keys(snapCache)) delete snapCache[k];
  lastVoterJson = '';
  armDeadline(Infinity);
  mailChanged(); // bumps mailRev (the admin page reloads its email list) and saves
  flushSave();
  res.json(adminState());
});

/* CSV */
// leading = + - @ would run as a formula in Excel
const csvCell = (v) => `"${String(v ?? '').replace(/^([=+\-@\t\r])/, "'$1").replace(/"/g, '""')}"`;

/* who joined with a code: name, department, how, when — never anything about their votes (secret ballot) */
const HOW_TH = { card: 'บัตร', desk: 'โต๊ะลงทะเบียน', email: 'อีเมล' };
function participants() {
  const list = Object.values(db.voters).filter((v) => v.kind === 'code' && db.codes[v.key])
    .map((v) => { const p = profileOf(v); return { name: p.name, dept: p.dept, fixedName: p.fixedName, how: codeHow(v), joinedAt: v.createdAt, profileAt: v.profile?.at || null }; })
    .sort((a, b) => String(a.joinedAt).localeCompare(String(b.joinedAt)));
  const byDept = {};
  for (const p of list) if (p.dept) byDept[p.dept] = (byDept[p.dept] || 0) + 1;
  return { list, byDept: Object.entries(byDept).sort((a, b) => b[1] - a[1]).map(([dept, n]) => ({ dept, n })), joined: list.length, filled: list.filter((p) => p.name && p.dept).length };
}
app.get('/api/admin/participants', (req, res) => res.json(participants()));
/** "2026-12-04 19:05:09" in Thai time (UTC+7, no daylight saving) whatever the server's time zone, for CSV files */
function thaiTime(t) {
  const ms = new Date(t).getTime();
  return Number.isFinite(ms) ? new Date(ms + 7 * 3600 * 1000).toISOString().slice(0, 19).replace('T', ' ') : '';
}
app.get('/api/admin/participants.csv', (req, res) => {
  const lines = [['ชื่อ', 'แผนก', 'เข้าด้วย', 'เข้าร่วมเมื่อ'].map(csvCell).join(',')];
  for (const p of participants().list) lines.push([p.name, p.dept, HOW_TH[p.how], thaiTime(p.joinedAt)].map(csvCell).join(','));
  const stamp = thaiTime(Date.now()).slice(0, 16).replace(/[- :]/g, '');
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="participants-${stamp}.csv"`);
  res.send('\uFEFF' + lines.join('\r\n'));
});

app.get('/api/admin/results.csv', (req, res) => {
  const esc = csvCell;
  const lines = [['หัวข้อ', 'สถานะ', 'อันดับ', 'หมายเลข', 'ชื่อ', 'คะแนนโหวต', 'คะแนนพิเศษ', 'รวม', 'จำนวนคนโหวตในหัวข้อ'].map(esc).join(',')];
  const statusTh = { draft: 'ยังไม่เปิด', open: 'เปิดโหวต', closed: 'ปิดโหวตแล้ว' };
  for (const t of db.topics) {
    const r = tally(t);
    for (const row of r.sorted) lines.push([t.title, statusTh[t.status], row.rank, row.number, row.name, row.votes, row.bonus, row.total, r.voters].map(esc).join(','));
  }
  const stamp = thaiTime(Date.now()).slice(0, 16).replace(/[- :]/g, ''); // Thai time, like participants.csv
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="vote-results-${stamp}.csv"`);
  res.send('﻿' + lines.join('\r\n'));
});

app.use('/api', (req, res) => fail(res, 404, 'ไม่พบ API นี้'));
/* unknown pages: a Thai page with the way back, not Express's English "Cannot GET" */
const NOT_FOUND_HTML = `<!doctype html>
<html lang="th">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex">
<link rel="icon" href="/favicon.ico" sizes="any">
<title>ไม่พบหน้านี้</title>
<link rel="stylesheet" href="/fonts/anuphan/400.css">
<link rel="stylesheet" href="/fonts/anuphan/600.css">
<link rel="stylesheet" href="/css/base.css">
</head>
<body>
<main style="max-width:28rem;margin:0 auto;padding:max(15vh,var(--sp-6,24px)) var(--sp-4,16px) var(--sp-6,24px);text-align:center;display:grid;gap:var(--sp-4,16px)">
<h1 style="font-size:var(--fs-24,24px)">ไม่พบหน้านี้</h1>
<p class="muted" style="margin:0">ลิงก์อาจพิมพ์ผิดหรือหมดอายุแล้ว</p>
<div style="display:flex;gap:var(--sp-2,8px);justify-content:center;flex-wrap:wrap">
<a class="btn btn-primary" href="/vote">ไปหน้าโหวต</a>
<a class="btn" href="/">หน้าแรกของงาน</a>
</div>
</main>
</body>
</html>`;
function notFound(req, res) {
  if (req.path.startsWith('/api/') || req.path === '/api') return fail(res, 404, 'ไม่พบข้อมูลนี้');
  res.status(404).type('html').set('Cache-Control', 'no-cache').send(NOT_FOUND_HTML);
}
app.use(notFound);
app.use((err, req, res, next) => {
  if (err.type === 'entity.too.large') return fail(res, 413, 'ไฟล์ใหญ่เกินไป');
  if (err.type === 'entity.parse.failed') return fail(res, 400, 'ข้อมูลที่ส่งมาไม่ถูกต้อง');
  // a malformed %-escape in the address (Express can't decode a route parameter, or static can't read the path):
  // nothing can match it, so answer like any unknown address instead of a 500 with a stack trace in the log
  if (err instanceof URIError) return notFound(req, res);
  console.error(err);
  fail(res, 500, 'ระบบขัดข้อง ลองอีกครั้ง');
});

/* ---------------- listen ---------------- */

/** TLS for the admin side on a LAN: TLS_CERT/TLS_KEY if given, else a self-signed cert made once with openssl */
function loadTls() {
  if (process.env.TLS_CERT && process.env.TLS_KEY) {
    return { cert: fs.readFileSync(process.env.TLS_CERT), key: fs.readFileSync(process.env.TLS_KEY) };
  }
  const dir = path.join(DATA_DIR, 'tls');
  const certFile = path.join(dir, 'cert.pem'); const keyFile = path.join(dir, 'key.pem');
  if (!fs.existsSync(certFile) || !fs.existsSync(keyFile)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '825',
      '-subj', '/CN=contest-vote', '-keyout', keyFile, '-out', certFile], { stdio: 'ignore' });
    fs.chmodSync(keyFile, 0o600);
  }
  return { cert: fs.readFileSync(certFile), key: fs.readFileSync(keyFile) };
}

let httpsReady = false;
function startHttps() {
  if (!HTTPS_PORT) return;
  let tls;
  try { tls = loadTls(); } catch (e) {
    console.error(`[!] เปิด HTTPS ไม่ได้ (${e.message}) — ต้องมีคำสั่ง openssl หรือตั้ง TLS_CERT/TLS_KEY · ตอนนี้แอดมินยังใช้ผ่าน http ได้ตามเดิม`);
    return;
  }
  const server = https.createServer(tls, app);
  server.on('error', (e) => { httpsReady = false; console.error(`[!] เปิด HTTPS พอร์ต ${HTTPS_PORT} ไม่ได้: ${e.message}`); });
  server.listen(HTTPS_PORT, () => {
    httpsReady = true;
    const fp = new crypto.X509Certificate(tls.cert).fingerprint256;
    console.log(`  แอดมิน (เข้ารหัส): ${lanUrl().replace(/^http:/, 'https:').replace(/:\d+$/, ':' + HTTPS_PORT)}/admin
  ลายนิ้วมือใบรับรอง: ${fp}`);
  });
}

app.listen(PORT, () => {
  console.log(`เว็บโหวตพร้อมแล้ว
  คนโหวต : ${voteUrl()}
  แอดมิน : ${PUBLIC_URL || 'http://localhost:' + PORT}/admin
  จอใหญ่  : ${PUBLIC_URL || 'http://localhost:' + PORT}/screen`);
  if (!HTTPS_PORT && !TRUST_PROXY) {
    console.log('\n[!] หน้าแอดมินยังวิ่งแบบ http ไม่เข้ารหัส ใครอยู่ Wi-Fi วงเดียวกันดักรหัสแอดมินได้'
      + '\n    ตั้ง HTTPS_PORT=3443 เพื่อให้แอดมินเข้าผ่าน https (ดู README)\n');
  }
  if (IN_DOCKER && !PUBLIC_URL && !db.event.publicUrl) {
    console.log('\n[!] รันใน Docker แต่ยังไม่ได้ตั้ง PUBLIC_URL: QR จะพาไปที่อยู่ภายใน container ซึ่งมือถือเข้าไม่ได้'
      + '\n    ตั้ง PUBLIC_URL=http://<IP ของเครื่องนี้>:' + PORT + ' ใน .env หรือใส่ "ลิงก์ที่ QR พาไป" ในแท็บตั้งค่างาน\n');
  }
  startHttps();
  reportMailSetup();
  if (GDRIVE) checkDrive();
});

/** say on the console how email goes out; for Gmail / SMTP also try logging in once so a wrong password shows up now, not mid-batch */
function reportMailSetup() {
  const s = MAIL_SETUP;
  if (!s.kind && !s.problem.startsWith('MAIL_PROVIDER') && !process.env.MAIL_FROM) return; // email not in use
  if (s.problem) { console.log(`\n[!] อีเมล: ${s.problem}\n`); return; }
  console.log(`  อีเมล  : ส่งด้วย ${MAIL_KIND.label} · ${s.account}${s.limit ? ` · ส่งได้ราววันละ ${s.limit.toLocaleString('en-US')} ฉบับ` : ''}`);
  for (const n of s.notes) console.log(`[!] อีเมล: ${n}`);
  if (!smtpPool) return;
  smtpPool.verify().then(() => {
    mailCheck = { ok: true, error: '' };
    console.log(`  อีเมล  : ล็อกอิน ${MAIL_KIND.label} ได้ พร้อมส่ง`);
  }, (e) => {
    mailCheck = { ok: false, error: smtpMailError(e).message };
    console.log(`\n[!] อีเมล: ล็อกอินไม่ได้ — ${mailCheck.error}\n`);
  }).finally(changed);
}

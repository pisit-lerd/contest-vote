'use strict';
// End-to-end smoke + load test: starts the server on a temp data dir, runs the full flow,
// then 200 voters voting at the same time, then the security checks.
// Usage: node scripts/smoke-test.js
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const assert = require('assert');
const crypto = require('crypto');
const vm = require('vm');

// admin passwords are made up per run, never written in the code
const randomPw = () => 'pw-' + crypto.randomBytes(15).toString('base64url');
const ADMIN_PW = randomPw();
const ADMIN_PW_NEXT = randomPw();

// the browser's own puzzle solver (public/js/pow.js), run here for name-mode joins
const powCtx = vm.createContext({ self: {}, TextEncoder });
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'pow.js'), 'utf8'), powCtx);
const solve = (ch) => powCtx.powSearch(ch.c, ch.bits, 0, 1e9);

const PORT = Number(process.env.TEST_PORT) || 3457;
const BASE = `http://localhost:${PORT}`;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'cv-'));

// stand-in for Brevo's send-email API: records every request; mode switches its answer
const brevo = { mode: 'ok', sent: [], port: 0 };
const brevoSrv = require('http').createServer((rq, rs) => {
  let b = ''; rq.on('data', (d) => { b += d; }); rq.on('end', () => {
    const payload = JSON.parse(b);
    brevo.sent.push({ key: rq.headers['api-key'], payload });
    const to = payload.to[0].email;
    const reply = (status, body) => { rs.writeHead(status, { 'content-type': 'application/json' }); rs.end(JSON.stringify(body)); };
    if (brevo.mode === 'badkey') return reply(401, { code: 'unauthorized', message: 'Key not found' });
    if (to.startsWith('reject')) return reply(400, { code: 'invalid_parameter', message: 'email is not valid in to' });
    reply(201, { messageId: '<' + crypto.randomBytes(6).toString('hex') + '@smtp-relay.mailin.fr>' });
  });
});
const BREVO_KEY = 'xkeysib-test-' + crypto.randomBytes(8).toString('hex');

// settings file the server reads; values given on the command line (env below) must win over it
const ENV_FILE = path.join(DATA, 'test.env');
fs.writeFileSync(ENV_FILE, ['# test settings', 'MAIL_PROVIDER=brevo', 'MAIL_DAILY_LIMIT=1000 # comment after a value',
  "MAIL_FROM='ไม่ควรถูกใช้ <wrong@example.com>'"].join('\n'));

let srv;
function start(extraEnv = {}) {
  srv = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: {
      ...process.env, PORT, DATA_DIR: DATA, ADMIN_PASSWORD: ADMIN_PW, TRUST_PROXY: '', HTTPS_PORT: '', ENV_FILE,
      MAIL_PROVIDER: undefined, MAIL_DAILY_LIMIT: undefined, GMAIL_USER: undefined, SMTP_HOST: undefined, // undefined = left out
      BREVO_API_KEY: BREVO_KEY, BREVO_API_URL: `http://127.0.0.1:${brevo.port}/v3/smtp/email`, MAIL_FROM: 'ทีมงานปีใหม่ <vote@example.com>',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
}
async function waitUp() {
  for (let i = 0; i < 50; i++) { try { await fetch(BASE + '/'); return; } catch { await new Promise((r) => setTimeout(r, 100)); } }
  throw new Error('server did not start');
}
async function restart(extraEnv, whileStopped = () => {}) {
  await new Promise((r) => { srv.once('exit', r); srv.kill('SIGTERM'); });
  whileStopped();
  start(extraEnv); await waitUp();
}

let cookie = '';
// Code mode asks every guest for a name + department before voting. Most checks below are about other things, so a
// code join made through req() fills that in at once, like the guest would; send 'X-Test-No-Profile' to skip it.
async function req(method, url, body, headers = {}) {
  const skipProfile = !!headers['X-Test-No-Profile'];
  if (skipProfile) { headers = { ...headers }; delete headers['X-Test-No-Profile']; }
  const r = await rawReq(method, url, body, headers);
  if (!skipProfile && method === 'POST' && url === '/api/join' && r.status === 200 && r.data.mode === 'code') {
    const h = { 'X-Voter-Token': r.data.token };
    if ((await rawReq('GET', '/api/me', undefined, h)).data.needsProfile) {
      const p = await rawReq('PUT', '/api/me/profile', { name: 'แขกทดสอบ', dept: 'IT' }, h);
      if (p.status === 400) { // the admin's department list does not have IT: take the first one
        const dept = (await rawReq('GET', '/api/state')).data.entries.departments[0];
        await rawReq('PUT', '/api/me/profile', { name: 'แขกทดสอบ', dept }, h);
      }
    }
  }
  return r;
}
async function rawReq(method, url, body, headers = {}) {
  const r = await fetch(BASE + url, {
    method, headers: { 'Content-Type': 'application/json', cookie, ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const sc = r.headers.get('set-cookie');
  if (sc && sc.startsWith('admin=')) cookie = sc.split(';')[0];
  const text = await r.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: r.status, data, headers: r.headers };
}
async function nameJoin(name) {
  const ch = ok(await req('GET', '/api/join/challenge'));
  return req('POST', '/api/join', { name, pow: { c: ch.c, x: solve(ch) } });
}
const ok = (r) => { assert.ok(r.status < 300, JSON.stringify(r.data)); return r.data; };

async function mailIdle() {
  for (let i = 0; i < 100; i++) {
    const s = ok(await req('GET', '/api/admin/state'));
    if (!s.mail.sending) return s;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('email queue never finished');
}

/* ================= photo page: landing, booth pictures to Drive, guest costume entries ================= */
async function photoPageChecks() {
  // stand-in for Google: the token endpoint (checks the service account's signed JWT) and the Drive files API
  const FOLDER = 'folder' + crypto.randomBytes(8).toString('hex');
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }); // made per run
  const keyFile = path.join(DATA, 'gdrive-key.json');
  fs.writeFileSync(keyFile, JSON.stringify({ type: 'service_account', client_email: 'booth@test.iam.gserviceaccount.com',
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }), token_uri: 'https://oauth2.googleapis.com/token' }));
  const drive = { mode: 'ok', sent: [], tokens: 0, token: '', folders: [] }; // folders: [{ id, name, parent }]
  const driveSrv = require('http').createServer((rq, rs) => {
    const chunks = []; rq.on('data', (d) => chunks.push(d)); rq.on('end', () => {
      const body = Buffer.concat(chunks);
      const reply = (st, o) => { rs.writeHead(st, { 'content-type': 'application/json' }); rs.end(JSON.stringify(o)); };
      if (rq.url === '/token') {
        const jwt = new URLSearchParams(body.toString()).get('assertion').split('.');
        const okSig = crypto.verify('RSA-SHA256', Buffer.from(jwt[0] + '.' + jwt[1]), publicKey, Buffer.from(jwt[2], 'base64url'));
        const claims = JSON.parse(Buffer.from(jwt[1], 'base64url'));
        if (!okSig || claims.iss !== 'booth@test.iam.gserviceaccount.com' || !claims.scope.includes('auth/drive')) return reply(400, { error: 'invalid_grant' });
        drive.tokens++; drive.token = 'tok-' + crypto.randomBytes(6).toString('hex');
        return reply(200, { access_token: drive.token, expires_in: 3600 });
      }
      if (rq.headers.authorization !== 'Bearer ' + drive.token) return reply(401, { error: { message: 'Invalid Credentials' } });
      if (rq.method === 'GET' && rq.url.startsWith(`/drive/v3/files/${FOLDER}?`)) {
        return reply(200, { id: FOLDER, name: 'Party Photos', mimeType: 'application/vnd.google-apps.folder', driveId: '0Ashared' });
      }
      // subfolders: list by name inside the event folder, or create one
      if (rq.method === 'GET' && rq.url.startsWith('/drive/v3/files?q=')) {
        const q = decodeURIComponent(rq.url.split('q=')[1].split('&')[0]);
        const name = q.match(/name = '([^']+)'/)[1], parent = q.match(/'([^']+)' in parents/)[1];
        return reply(200, { files: drive.folders.filter((f) => f.name === name && f.parent === parent).map((f) => ({ id: f.id })) });
      }
      if (rq.method === 'POST' && rq.url.startsWith('/drive/v3/files?supportsAllDrives=true')) {
        const meta = JSON.parse(body.toString());
        assert.equal(meta.mimeType, 'application/vnd.google-apps.folder');
        const f = { id: 'sub' + (drive.folders.length + 1), name: meta.name, parent: meta.parents[0] };
        drive.folders.push(f);
        return reply(200, { id: f.id });
      }
      if (rq.method === 'POST' && rq.url.startsWith('/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true')) {
        if (drive.mode === 'fail') return reply(403, { error: { message: 'Insufficient permissions for the specified parent.' } });
        const b = rq.headers['content-type'].match(/boundary=(\S+)/)[1];
        const parts = body.toString('latin1').split('--' + b).slice(1, 3).map((p) => p.slice(p.indexOf('\r\n\r\n') + 4, -2));
        drive.sent.push({ meta: JSON.parse(Buffer.from(parts[0], 'latin1').toString('utf8')), data: Buffer.from(parts[1], 'latin1') });
        return reply(200, { id: 'file' + drive.sent.length });
      }
      reply(404, { error: { message: 'not found' } });
    });
  });
  await new Promise((r) => driveSrv.listen(0, '127.0.0.1', r));
  const g = `http://127.0.0.1:${driveSrv.address().port}`;
  await restart({ ADMIN_PASSWORD: ADMIN_PW_NEXT, BREVO_API_KEY: '', GDRIVE_KEY_FILE: keyFile, GDRIVE_FOLDER_ID: FOLDER, GDRIVE_TOKEN_URL: g + '/token', GDRIVE_API_URL: g });

  // the server checks the folder at start and tells the admin
  let ds = null;
  for (let i = 0; i < 50 && !(ds && ds.ok !== null); i++) { ds = ok(await req('GET', '/api/admin/state')).drive; await new Promise((r) => setTimeout(r, 100)); }
  assert.equal(ds.ok, true, JSON.stringify(ds));
  assert.equal(ds.folderName, 'Party Photos');
  // a folder per kind of picture, made once inside the event folder at start
  assert.deepEqual(drive.folders.map((f) => [f.name, f.parent]).sort(), [['contest', FOLDER], ['photobooth', FOLDER]]);
  const boothFolder = drive.folders.find((f) => f.name === 'photobooth').id;

  // "/" is the landing page; old card links (/?c=…) still reach the voting page
  const old = await fetch(BASE + '/?c=ABCDEFGH&s=sig123', { redirect: 'manual' });
  assert.equal(old.status, 302);
  assert.equal(old.headers.get('location'), '/vote?c=ABCDEFGH&s=sig123');
  const landing = await fetch(BASE + '/');
  assert.match(await landing.text(), /\/js\/party\.js/);
  assert.match(landing.headers.get('permissions-policy'), /camera=\(self\)/);
  assert.match(await (await fetch(BASE + '/vote')).text(), /\/js\/vote\.js/);
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'vote.html'), 'utf8');
  assert.ok(!/<script>(?!<\/script>)|\son[a-z]+=/i.test(html), 'vote.html: no inline script (CSP)');

  const H = { 'X-Voter-Token': ok(await req('POST', '/api/join', { code: 'abcdef' })).token };
  let pub = ok(await req('GET', '/api/state'));
  assert.equal(pub.booth.drive, true);
  assert.deepEqual(pub.entries.topics, [], 'no topic takes guest photos yet');
  assert.ok(!JSON.stringify(pub).includes(FOLDER) && !JSON.stringify(pub).includes('gserviceaccount'), 'Drive settings never reach a page');

  // booth: every visitor's sheet goes to Drive (joined or not), real JPEG only, from our own page only
  const jpeg = 'data:image/jpeg;base64,' + Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), crypto.randomBytes(200)]).toString('base64');
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  assert.equal((await req('POST', '/api/booth', { photo: jpeg }, { 'Sec-Fetch-Site': 'cross-site' })).status, 403, 'other sites cannot upload');
  assert.equal((await req('POST', '/api/booth', { photo: 'data:image/jpeg;base64,' + Buffer.from('<html>').toString('base64') }, H)).status, 400, 'not really a JPEG');
  assert.equal((await req('POST', '/api/booth', { photo: png }, H)).status, 400, 'booth takes JPEG only');
  assert.equal((await req('POST', '/api/booth', { photo: 'x'.repeat(40000) }, { 'Sec-Fetch-Site': 'cross-site' })).status, 403, 'refused before the body is read');
  ok(await req('POST', '/api/booth', { photo: jpeg }));
  ok(await req('POST', '/api/booth', { photo: jpeg }, H));
  assert.equal(drive.sent.length, 2);
  assert.match(drive.sent[0].meta.name, /^photobooth-[\w-]+\.jpg$/);
  assert.deepEqual(drive.sent[0].meta.parents, [boothFolder], 'booth pictures go into the photobooth folder');
  assert.ok(drive.sent[0].data.equals(Buffer.from(jpeg.split(',')[1], 'base64')), 'picture arrives byte for byte');
  assert.equal(drive.tokens, 1, 'one token, reused');
  assert.equal(drive.folders.length, 2, 'folders are found again, not made twice');
  drive.mode = 'fail';
  assert.equal((await req('POST', '/api/booth', { photo: jpeg }, H)).status, 502);
  assert.match(ok(await req('GET', '/api/admin/state')).drive.error, /สิทธิ์/, 'admin sees why Drive failed');
  drive.mode = 'ok';
  // anyone can send, so the whole room shares one limit: a flood stops at it (and Drive stops filling)
  let floodLimited = 0;
  for (let i = 0; i < 40; i++) if ((await req('POST', '/api/booth', { photo: jpeg })).status === 429) floodLimited++;
  assert.ok(floodLimited >= 10, `room-wide booth limit (${floodLimited}/40 refused)`);
  assert.ok(drive.sent.length <= 32, `Drive got at most the room's limit (${drive.sent.length})`);

  // costume entries are set per topic: each topic has its own switch and mode ("ขึ้นทันที" auto / "รอแอดมินอนุมัติ" review)
  let st = ok(await req('GET', '/api/admin/state'));
  const topic = st.topics[1];
  assert.deepEqual(topic.entries, { open: false, mode: 'auto' }, 'a topic starts closed, auto');
  const setIn = (id, entries) => req('PUT', `/api/admin/topics/${id}`, { entries });
  const entry = (b, h = H) => req('POST', '/api/entries', { name: 'มายด์', dept: 'CS', concept: 'เจ้าหญิงไม้กวาด', photo: png, topicId: topic.id, ...b }, h);
  const dev = () => ({ 'X-Entry-Device': crypto.randomBytes(16).toString('hex') }); // another guest's phone
  assert.equal((await entry({})).status, 409, 'entries closed by default');
  assert.equal((await setIn(topic.id, { mode: 'later' })).status, 400, 'unknown mode refused');
  assert.equal((await setIn(topic.id, 'x')).status, 400);
  const adminCookie = cookie; cookie = '';
  assert.equal((await setIn(topic.id, { open: true })).status, 401, 'admin only');
  cookie = adminCookie;
  ok(await setIn(topic.id, { open: true, mode: 'review' }));
  pub = ok(await req('GET', '/api/state'));
  assert.deepEqual(pub.entries.topics, [{ id: topic.id, title: topic.title, auto: false, live: topic.status === 'open' }], 'pages see only id, title and how photos show');
  assert.equal((await entry({}, {})).status, 400, 'no voter and no device key');
  assert.equal((await entry({}, { ...H, 'Sec-Fetch-Site': 'cross-site' })).status, 403, 'other sites cannot send entries');
  assert.equal((await entry({ concept: ' ' })).status, 400);
  assert.equal((await entry({ photo: 'data:image/png;base64,' + Buffer.from('<html><script>alert(1)</script></html>').toString('base64') })).status, 400, 'fake image refused');
  assert.equal((await entry({ topicId: 'nope' })).status, 400, 'unknown topic refused');
  const e1 = ok(await entry({ name: 'มายด์\n<b>x</b>' })).entry;
  assert.equal(e1.name, 'มายด์ <b>x</b>', 'one line only');
  assert.equal(e1.topicId, topic.id); assert.equal(e1.topic, topic.title, 'the guest sees which topic');
  // one entry per guest per topic: a second one in the same topic is refused while the first is waiting
  assert.equal((await entry({ name: 'สอง' })).status, 409, 'one entry per guest per topic');
  // a second topic taking photos at the same time: a draft, so only its id and title become public
  const TB = ok(await req('POST', '/api/admin/topics', { title: 'ชุดฮาจากแขก', maxVotes: 1 }));
  ok(await req('POST', `/api/admin/topics/${TB.id}/contestants`, { number: '1', name: 'ลับเฉพาะร่าง' }));
  ok(await setIn(TB.id, { open: true, mode: 'review' }));
  pub = ok(await req('GET', '/api/state'));
  assert.deepEqual(pub.entries.topics.map((t) => t.id).sort(), [topic.id, TB.id].sort(), 'two topics take photos');
  assert.ok(!JSON.stringify(pub).includes('ลับเฉพาะร่าง'), 'a draft topic taking photos never shows its contestants');
  assert.ok(!pub.topics.some((t) => t.id === TB.id), 'and is not listed as a voting topic');
  assert.equal((await entry({ topicId: undefined })).status, 400, 'with two open, the guest must pick a topic');
  const eB = ok(await entry({ name: 'มายด์', topicId: TB.id })).entry;
  assert.equal(eB.topicId, TB.id, 'the same guest may enter another topic');
  assert.equal((await entry({ topicId: TB.id })).status, 409, 'but only once there too');
  ok(await setIn(TB.id, { open: false }));
  assert.equal((await entry({ topicId: TB.id }, dev())).status, 409, 'a topic that stopped taking photos refuses new ones');
  const G2 = dev();
  const e2 = ok(await entry({ name: 'บอส', topicId: undefined }, G2)).entry; // an old page that sends no topic: the only open one
  assert.equal(e2.topicId, topic.id);
  pub = ok(await req('GET', '/api/state'));
  assert.ok(!JSON.stringify(pub).includes('มายด์'), 'waiting entries are not public');
  let me = ok(await req('GET', '/api/me', undefined, H));
  assert.deepEqual(me.entries.map((e) => [e.topicId, e.status, e.active]).sort(), [[topic.id, 'pending', true], [TB.id, 'pending', true]].sort());

  // admin-only decisions; approving needs no topic picker (the entry knows its topic)
  cookie = '';
  assert.equal((await req('POST', `/api/admin/entries/${e1.id}/approve`, {})).status, 401);
  cookie = adminCookie;
  st = ok(await req('GET', '/api/admin/state'));
  assert.ok(!('voterId' in st.entries[0]));
  st = ok(await req('POST', `/api/admin/entries/${e1.id}/approve`, {}));
  const added = st.topics.find((t) => t.id === topic.id).contestants.find((c) => c.name.startsWith('มายด์'));
  assert.ok(added && added.photo.startsWith('/uploads/'), 'approved into its own topic');
  assert.equal(new Set(st.topics[1].contestants.map((c) => c.number)).size, st.topics[1].contestants.length, 'numbers stay unique');
  assert.equal((await req('POST', `/api/admin/entries/${e1.id}/approve`, {})).status, 409, 'decided once');
  const e2photo = st.entries.find((e) => e.id === e2.id).photo;
  ok(await req('POST', `/api/admin/entries/${e2.id}/reject`));
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(!fs.existsSync(path.join(DATA, 'uploads', path.basename(e2photo))), 'rejected photo deleted');
  me = ok(await req('GET', '/api/me', undefined, H));
  assert.deepEqual(me.entries.filter((e) => e.topicId === topic.id).map((e) => [e.status, e.active]), [['approved', true]]);
  assert.equal((await entry({ name: 'อีกรูป' })).status, 409, 'still one entry once it is a contestant');
  assert.deepEqual(ok(await req('GET', '/api/entries/mine', undefined, G2)).entries.map((e) => [e.status, e.active]), [['rejected', false]]);
  ok(await entry({ name: 'บอสรอบสอง' }, G2)); // a rejected entry frees the guest's slot in that topic
  // deleting a topic takes its guest entries (and their waiting photos) with it
  const eBphoto = ok(await req('GET', '/api/admin/state')).entries.find((e) => e.id === eB.id).photo;
  ok(await req('DELETE', `/api/admin/topics/${TB.id}`));
  assert.ok(!ok(await req('GET', '/api/admin/state')).entries.some((e) => e.id === eB.id), 'its entries are gone');
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(!fs.existsSync(path.join(DATA, 'uploads', path.basename(eBphoto))), 'and their waiting photos');
  ok(await req('DELETE', '/api/admin/entries'));
  assert.equal(ok(await req('GET', '/api/admin/state')).entries.length, 0);
  assert.ok(fs.existsSync(path.join(DATA, 'uploads', path.basename(added.photo))), 'approved photo stays with its contestant');

  // no sign-in needed to enter: a guest who has not joined is counted by the device key their phone keeps
  const D = { 'X-Entry-Device': crypto.randomBytes(16).toString('hex') };
  assert.equal((await entry({ name: 'แขก' }, { 'X-Entry-Device': 'short' })).status, 400, 'bad device key refused');
  assert.equal((await entry({ photo: 'data:image/jpeg;base64,' + Buffer.alloc(1100 * 1024, 1).toString('base64') }, D)).status, 400, 'over 1 MB refused');
  const a1 = ok(await entry({ name: 'แขก' }, D)).entry;
  assert.equal(a1.status, 'pending');
  assert.equal((await entry({ name: 'แขกสอง' }, D)).status, 409, 'one entry per phone too');
  assert.deepEqual(ok(await req('GET', '/api/entries/mine', undefined, D)).entries.map((e) => e.name), ['แขก']);
  assert.deepEqual(ok(await req('GET', '/api/entries/mine')).entries, [], 'nothing without a key');
  st = ok(await req('GET', '/api/admin/state'));
  assert.ok(st.entries.some((e) => e.id === a1.id) && !st.entries.some((e) => 'device' in e), 'admin sees it, without the device key');
  assert.ok(!JSON.stringify(ok(await req('GET', '/api/state'))).includes('แขก'), 'waiting entry stays private');
  ok(await req('DELETE', '/api/admin/entries'));

  // departments: the admin sets the list, guests must pick from it; an empty list lets them type
  assert.deepEqual(ok(await req('GET', '/api/state')).entries.departments, []);
  assert.equal((await req('PUT', '/api/admin/event', { departments: 'IT' })).status, 400, 'a list only');
  assert.equal((await req('PUT', '/api/admin/event', { departments: Array.from({ length: 101 }, (_, i) => 'd' + i) })).status, 400, 'at most 100');
  ok(await req('PUT', '/api/admin/event', { departments: ['CS', ' IT\n', 'CS', '', 'Marketing'] }));
  assert.deepEqual(ok(await req('GET', '/api/state')).entries.departments, ['CS', 'IT', 'Marketing'], 'trimmed, one line, no repeats');
  const D2 = { 'X-Entry-Device': crypto.randomBytes(16).toString('hex') };
  assert.equal((await entry({ name: 'นอกรายการ', dept: 'Finance' }, D2)).status, 400, 'department not on the list refused');
  ok(await entry({ name: 'ในรายการ', dept: 'IT' }, D2));
  ok(await req('PUT', '/api/admin/event', { departments: [] }));
  ok(await req('DELETE', '/api/admin/entries'));

  // "ขึ้นทันที" on this topic: an entry joins it at once and shows on the voting page / Live Score
  ok(await setIn(topic.id, { mode: 'auto' }));
  assert.deepEqual(ok(await req('GET', '/api/state')).entries.topics.map((t) => [t.auto, t.live]), [[true, true]], 'pages are told photos go live at once');
  assert.ok(ok(await req('GET', '/api/screen/state')).entries.topics.length, 'the big screen lobby shows its how-to');
  const unused = ok(await req('GET', '/api/admin/codes')).codes.filter((c) => !c.used).map((c) => c.code);
  const H2 = { 'X-Voter-Token': ok(await req('POST', '/api/join', { code: unused[0] })).token };
  const live = ok(await entry({ name: 'ฟ้า', concept: 'นางฟ้าไม้ถูพื้น' }, H2)).entry;
  assert.equal(live.status, 'approved');
  assert.equal(live.live, true, 'its topic is open, so it shows now');
  pub = ok(await req('GET', '/api/state'));
  const shown = pub.topics.find((t) => t.id === topic.id).contestants.find((c) => c.name.startsWith('ฟ้า'));
  assert.ok(shown && shown.photo.startsWith('/uploads/'), 'on the voting page straight away');
  // back to "รอแอดมินอนุมัติ": the next entry waits again
  ok(await setIn(topic.id, { mode: 'review' }));
  assert.equal(ok(await req('GET', '/api/state')).entries.topics[0].auto, false);
  assert.equal(ok(await entry({ name: 'ดาว' }, dev())).entry.status, 'pending');
  assert.ok(!JSON.stringify(ok(await req('GET', '/api/state'))).includes('ดาว'), 'waiting entry stays private');
  // a topic not open for voting yet, taking photos in "ขึ้นทันที": the entry joins it but waits for voting ("รอเปิดโหวต")
  const later = ok(await req('POST', '/api/admin/topics', { title: 'Best Costume รอบหน้า', maxVotes: 1 }));
  ok(await setIn(later.id, { open: true, mode: 'auto' }));
  pub = ok(await req('GET', '/api/state'));
  assert.deepEqual(pub.entries.topics.find((t) => t.id === later.id), { id: later.id, title: later.title, auto: true, live: false });
  const G3 = dev();
  const early = ok(await entry({ name: 'เมฆ', topicId: later.id }, G3)).entry;
  assert.equal(early.status, 'approved'); assert.equal(early.live, false);
  assert.ok(!JSON.stringify(ok(await req('GET', '/api/state'))).includes('เมฆ'), 'not public before the topic opens');
  assert.equal(ok(await req('GET', '/api/entries/mine', undefined, G3)).entries.find((e) => e.name === 'เมฆ').live, false);
  ok(await req('PUT', `/api/admin/topics/${later.id}`, { status: 'open' }));
  assert.equal(ok(await req('GET', '/api/entries/mine', undefined, G3)).entries.find((e) => e.name === 'เมฆ').live, true, 'live once voting opens');
  // a JPEG costume photo also goes to Drive, into the contest folder
  const code3 = ok(await req('GET', '/api/admin/codes')).codes.find((x) => !x.used).code;
  const H3 = { 'X-Voter-Token': ok(await req('POST', '/api/join', { code: code3 })).token };
  const before = drive.sent.length;
  ok(await entry({ name: 'ฝน', photo: jpeg }, H3));
  for (let i = 0; i < 30 && drive.sent.length === before; i++) await new Promise((r) => setTimeout(r, 100));
  const sentContest = drive.sent[drive.sent.length - 1];
  assert.match(sentContest.meta.name, /^contest-ฝน-CS-/);
  assert.deepEqual(sentContest.meta.parents, [drive.folders.find((f) => f.name === 'contest').id], 'costume pictures go into the contest folder');
  // the admin removing a guest's contestant frees their slot in that topic
  assert.equal((await entry({ name: 'ฟ้าอีกรูป' }, H2)).status, 409, 'H2 still has ฟ้า in the contest');
  ok(await req('DELETE', `/api/admin/topics/${topic.id}/contestants/${shown.id}`));
  assert.equal(ok(await req('GET', '/api/me', undefined, H2)).entries.find((e) => e.name === 'ฟ้า').active, false);
  ok(await entry({ name: 'ฟ้าอีกรูป' }, H2));
  // tidy: no topic takes photos for the checks that follow
  for (const t of [topic, later]) ok(await setIn(t.id, { open: false, mode: 'auto' }));
  driveSrv.close();
}

/* ================= guests replace their own costume entry ================= */
async function entryEditChecks() {
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const dev = () => ({ 'X-Entry-Device': crypto.randomBytes(16).toString('hex') });
  const body = (b = {}) => ({ name: 'แก้', dept: 'CS', concept: 'ชุดใหม่', photo: png, ...b });
  const post = (h, b) => req('POST', '/api/entries', { ...body(b), topicId: T.id }, h);
  const put = (id, h, b) => req('PUT', `/api/entries/${id}`, body(b), h);
  const mine = async (h) => ok(await req('GET', '/api/entries/mine', undefined, h)).entries;
  const adminEntry = async (id) => ok(await req('GET', '/api/admin/state')).entries.find((e) => e.id === id);
  const gone = async (url) => { await new Promise((r) => setTimeout(r, 120)); return !fs.existsSync(path.join(DATA, 'uploads', path.basename(url))); };
  const T = ok(await req('POST', '/api/admin/topics', { title: 'แก้รูปได้', maxVotes: 1 }));
  ok(await req('POST', `/api/admin/topics/${T.id}/contestants`, { number: '1', name: 'ตั้งต้น' }));
  ok(await req('PUT', `/api/admin/topics/${T.id}`, { status: 'open' }));

  const setIn = (entries) => req('PUT', `/api/admin/topics/${T.id}`, { entries });
  // a waiting entry ("รอแอดมินอนุมัติ"): replaced in place, old file deleted, only by its owner
  ok(await setIn({ open: true, mode: 'review' }));
  ok(await req('PUT', '/api/admin/event', { departments: [] }));
  const D1 = dev();
  const p1 = ok(await post(D1, { name: 'รอตรวจ' })).entry;
  const p1photo = (await adminEntry(p1.id)).photo;
  assert.equal((await put(p1.id, dev())).status, 404, 'another phone cannot edit');
  assert.equal((await put(p1.id, {})).status, 404, 'no key, no edit');
  assert.equal((await put('nope', D1)).status, 404);
  assert.equal((await put(p1.id, { ...D1, 'Sec-Fetch-Site': 'cross-site' })).status, 403, 'other sites cannot edit');
  ok(await req('PUT', '/api/admin/event', { departments: ['IT'] }));
  assert.equal((await put(p1.id, D1, { dept: 'CS' })).status, 400, 'department must be on the list');
  ok(await req('PUT', '/api/admin/event', { departments: [] }));
  assert.equal((await put(p1.id, D1, { photo: 'data:image/jpeg;base64,' + Buffer.alloc(1100 * 1024, 1).toString('base64') })).status, 400, 'over 1 MB refused');
  let r = ok(await put(p1.id, D1, { name: 'แก้แล้ว' }));
  assert.equal(r.outcome, 'replace'); assert.equal(r.entry.status, 'pending'); assert.equal(r.entry.name, 'แก้แล้ว');
  assert.ok(await gone(p1photo), 'old waiting photo deleted');
  assert.equal((await mine(D1)).length, 1, 'an edit is not a new entry');
  ok(await setIn({ open: false }));
  ok(await put(p1.id, D1, { name: 'ปิดรับแล้วก็แก้ได้' }));
  assert.ok(!JSON.stringify(ok(await req('GET', '/api/state'))).includes('ปิดรับแล้วก็แก้ได้'), 'a waiting entry stays private');

  // "ขึ้นทันที": an approved entry and its contestant change at once; votes stay
  ok(await setIn({ open: true, mode: 'auto' }));
  const D3 = dev(), D4 = dev();
  const a3 = ok(await post(D3, { name: 'สด' })).entry;
  const a4 = ok(await post(D4, { name: 'รอเปลี่ยน' })).entry;
  assert.equal(a3.status, 'approved');
  let st = ok(await req('GET', '/api/admin/state'));
  const c3 = (await adminEntry(a3.id)).contestantId;
  const old3 = st.topics.find((t) => t.id === T.id).contestants.find((c) => c.id === c3).photo;
  ok(await req('POST', '/api/admin/codes', { count: 1 }));
  const code = ok(await req('GET', '/api/admin/codes')).codes.find((x) => !x.used).code;
  const HV = { 'X-Voter-Token': ok(await req('POST', '/api/join', { code })).token };
  ok(await req('POST', '/api/vote', { topicId: T.id, picks: [c3] }, HV));
  r = ok(await put(a3.id, D3, { name: 'สดใหม่', concept: 'คอนเซปต์ใหม่' }));
  assert.equal(r.outcome, 'now');
  st = ok(await req('GET', '/api/admin/state'));
  const t3 = st.topics.find((t) => t.id === T.id);
  const now3 = t3.contestants.find((c) => c.id === c3);
  assert.equal(now3.name, 'สดใหม่ (CS) · คอนเซปต์ใหม่');
  assert.notEqual(now3.photo, old3);
  assert.equal(t3.results.find((x) => x.id === c3).votes, 1, 'votes stay with the contestant');
  assert.ok(await gone(old3), 'old live photo deleted');
  assert.ok(JSON.stringify(ok(await req('GET', '/api/state'))).includes('สดใหม่'), 'the new name is public at once');

  // "รอแอดมินอนุมัติ" on the entry's topic: the change waits; nothing public moves until the admin approves
  ok(await setIn({ mode: 'review' }));
  const c4 = (await adminEntry(a4.id)).contestantId;
  const contestant4 = async () => ok(await req('GET', '/api/state')).topics.find((t) => t.id === T.id).contestants.find((c) => c.id === c4);
  const old4 = (await contestant4()).photo;
  r = ok(await put(a4.id, D4, { name: 'ขอเปลี่ยนหนึ่ง' }));
  assert.equal(r.outcome, 'review');
  const staged1 = (await adminEntry(a4.id)).change.photo;
  r = ok(await put(a4.id, D4, { name: 'ขอเปลี่ยนสอง' }));
  assert.ok(await gone(staged1), 'a newer change replaces the older one');
  for (const u of ['/api/state', '/api/screen/state']) assert.ok(!JSON.stringify(ok(await req('GET', u))).includes('ขอเปลี่ยน'), `staged change private (${u})`);
  assert.equal((await contestant4()).photo, old4, 'old photo still shown');
  assert.equal((await mine(D4))[0].changePending, true);
  const staged2 = (await adminEntry(a4.id)).change.photo;
  ok(await req('POST', `/api/admin/entries/${a4.id}/change/reject`));
  assert.ok(await gone(staged2), 'rejected change deleted');
  assert.equal((await contestant4()).photo, old4);
  let m4 = (await mine(D4))[0];
  assert.equal(m4.changePending, false); assert.equal(m4.changeRejected, true, 'the guest sees it was not accepted');
  assert.equal((await req('POST', `/api/admin/entries/${a4.id}/change/approve`)).status, 409, 'nothing to approve');
  ok(await put(a4.id, D4, { name: 'ขอเปลี่ยนสาม' }));
  assert.equal((await mine(D4))[0].changeRejected, false, 'a new edit clears the old refusal');
  ok(await req('POST', `/api/admin/entries/${a4.id}/change/approve`));
  const after4 = await contestant4();
  assert.equal(after4.name, 'ขอเปลี่ยนสาม (CS) · ชุดใหม่');
  assert.ok(await gone(old4), 'approved change: old photo deleted');
  assert.equal((await mine(D4))[0].changePending, false);

  // a rejected entry and a closed topic cannot change
  const D7 = dev();
  const p7 = ok(await post(D7)).entry;
  ok(await req('POST', `/api/admin/entries/${p7.id}/reject`));
  assert.equal((await put(p7.id, D7)).status, 409, 'rejected entry cannot be edited');
  assert.equal((await mine(D7))[0].edit, null);
  const D8 = dev();
  const p8 = ok(await post(D8, { name: 'รอตอนปิด' })).entry; // review mode: waits for the admin
  assert.equal(p8.status, 'pending');
  ok(await req('PUT', `/api/admin/topics/${T.id}`, { status: 'closed' }));
  assert.equal((await put(a3.id, D3)).status, 409, 'closed topic: no more changes');
  assert.equal((await mine(D3))[0].edit, null);
  // a closed topic takes no photos: closing switches intake off, waiting photos can neither change nor be approved
  st = ok(await req('GET', '/api/admin/state'));
  assert.equal(st.topics.find((t) => t.id === T.id).entries.open, false, 'closing a topic switches its photo intake off');
  assert.ok(!ok(await req('GET', '/api/state')).entries.topics.some((t) => t.id === T.id), 'a closed topic is not offered to guests');
  assert.equal((await setIn({ open: true })).status, 409, 'intake cannot be switched on for a closed topic');
  assert.equal(ok(await req('GET', '/api/admin/state')).topics.find((t) => t.id === T.id).entries.open, false);
  assert.equal((await post(dev())).status, 409, 'closed topic: no new photos');
  assert.equal((await put(p8.id, D8)).status, 409, 'closed topic: a waiting photo cannot change');
  assert.equal((await mine(D8))[0].edit, null);
  const lateApprove = await req('POST', `/api/admin/entries/${p8.id}/approve`, {});
  assert.equal(lateApprove.status, 409, 'closed topic: a waiting photo cannot be approved');
  assert.match(lateApprove.data.error, /ปิดโหวตแล้ว/);
  assert.equal((await adminEntry(p8.id)).status, 'pending', 'still waiting (rejecting works)');
  // closed and intake on together in one request: refused as a whole
  assert.equal((await req('PUT', `/api/admin/topics/${T.id}`, { status: 'closed', entries: { open: true } })).status, 409);
  // reopening voting lets the admin take photos again
  ok(await req('PUT', `/api/admin/topics/${T.id}`, { status: 'open', entries: { open: true } }));
  ok(await req('POST', `/api/admin/entries/${p8.id}/approve`, {}));

  // per-guest limit: 3, then wait
  console.log("entry edits: owner, staged, approve/reject, closed, limits checked");
  const D5 = dev();
  const p5 = ok(await post(D5)).entry;
  for (let i = 0; i < 3; i++) ok(await put(p5.id, D5, { name: 'ครั้งที่ ' + i }));
  assert.equal((await put(p5.id, D5)).status, 429, 'edits are rate limited');

  ok(await req('DELETE', '/api/admin/entries'));
  ok(await req('DELETE', `/api/admin/topics/${T.id}`));
}

/* ================= topic remark: the admin's own note, never public ================= */
async function topicRemarkChecks() {
  const note = 'เกณฑ์: ความคิดสร้างสรรค์ ' + crypto.randomBytes(4).toString('hex');
  const t = ok(await req('POST', '/api/admin/topics', { title: 'มีหมายเหตุ', maxVotes: 1, remark: `${note}\r\nบรรทัดสอง\u0007` }));
  assert.equal(t.remark, `${note}\nบรรทัดสอง`, 'line breaks kept, control characters dropped');
  ok(await req('POST', `/api/admin/topics/${t.id}/contestants`, { number: '1', name: 'หนึ่ง' }));
  ok(await req('PUT', `/api/admin/topics/${t.id}`, { title: 'มีหมายเหตุ (แก้ชื่อ)' }));
  assert.equal(ok(await req('GET', '/api/admin/state')).topics.find((y) => y.id === t.id).remark, `${note}\nบรรทัดสอง`, 'kept when not sent');
  assert.equal(ok(await req('POST', '/api/admin/topics', { title: 'ยาว', maxVotes: 1, remark: 'ก'.repeat(1500) })).remark.length, 1000, 'at most 1000');
  // open it and put it on the big screen in every mode: the note never leaves the admin pages
  ok(await req('PUT', `/api/admin/topics/${t.id}`, { status: 'open' }));
  ok(await req('PUT', '/api/admin/screen', { topicId: t.id }));
  for (const mode of ['intro', 'hidden', 'live']) {
    ok(await req('PUT', '/api/admin/screen', { mode }));
    for (const u of ['/api/state', '/api/screen/state']) assert.ok(!JSON.stringify(ok(await req('GET', u))).includes(note), `remark not in ${u} (${mode})`);
  }
  ok(await req('PUT', '/api/admin/screen', { topicId: null }));
  for (const y of ok(await req('GET', '/api/admin/state')).topics.filter((y) => ['มีหมายเหตุ (แก้ชื่อ)', 'ยาว'].includes(y.title))) ok(await req('DELETE', `/api/admin/topics/${y.id}`));
}

/* ================= copying contestants from another topic (round-one finalists into the final) ================= */
async function copyContestantChecks() {
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const r1 = ok(await req('POST', '/api/admin/topics', { title: 'รอบแรก', maxVotes: 1 }));
  const c1 = ok(await req('POST', `/api/admin/topics/${r1.id}/contestants`, { number: '1', name: 'หนึ่ง', photo: png }));
  const c2 = ok(await req('POST', `/api/admin/topics/${r1.id}/contestants`, { number: '2', name: 'สอง' }));
  ok(await req('POST', `/api/admin/topics/${r1.id}/contestants`, { number: '3', name: 'สาม' }));
  ok(await req('PUT', `/api/admin/topics/${r1.id}`, { status: 'open' }));
  const code = ok(await req('GET', '/api/admin/codes')).codes.find((x) => !x.used).code;
  const H = { 'X-Voter-Token': ok(await req('POST', '/api/join', { code })).token };
  ok(await req('POST', '/api/vote', { topicId: r1.id, picks: [c1.id] }, H));
  ok(await req('PUT', `/api/admin/topics/${r1.id}`, { status: 'closed' }));
  const fin = ok(await req('POST', '/api/admin/topics', { title: 'รอบชิง', maxVotes: 1 }));
  ok(await req('POST', `/api/admin/topics/${fin.id}/contestants`, { number: '1', name: 'คนเดิมในรอบชิง' }));
  const copy = (b) => req('POST', `/api/admin/topics/${fin.id}/contestants/copy`, b);
  const adminCookie = cookie; cookie = '';
  assert.equal((await copy({ fromTopicId: r1.id, contestantIds: [c1.id] })).status, 401, 'admin only');
  cookie = adminCookie;
  assert.equal((await copy({ fromTopicId: fin.id, contestantIds: [c1.id] })).status, 400, 'not from itself');
  assert.equal((await copy({ fromTopicId: 'nope', contestantIds: [c1.id] })).status, 400);
  assert.equal((await copy({ fromTopicId: r1.id, contestantIds: [] })).status, 400);
  const st = ok(await copy({ fromTopicId: r1.id, contestantIds: [c1.id, c2.id] }));
  assert.equal(st.copied, 2);
  const f = st.topics.find((t) => t.id === fin.id), src = st.topics.find((t) => t.id === r1.id);
  assert.deepEqual(f.contestants.map((c) => [c.number, c.name]), [['1', 'คนเดิมในรอบชิง'], ['2', 'สอง'], ['3', 'หนึ่ง']], 'free numbers kept, a taken one moves to the next');
  const one = f.contestants.find((c) => c.name === 'หนึ่ง');
  assert.ok(one.photo && one.photo !== c1.photo, 'own photo file');
  assert.equal(src.contestants.length, 3, 'round one keeps everyone');
  assert.equal(src.results.find((c) => c.id === c1.id).votes, 1, 'round one keeps its votes');
  assert.ok(f.results.every((c) => c.votes === 0), 'copies start at 0');
  assert.equal((await copy({ fromTopicId: r1.id, contestantIds: [c1.id] })).status, 409, 'no copying the same person twice');
  // copying back (round one → final, then final → round one) does not put the same person in round one twice
  const back = await req('POST', `/api/admin/topics/${r1.id}/contestants/copy`, { fromTopicId: fin.id, contestantIds: [one.id] });
  assert.equal(back.status, 409, 'a copy cannot be copied back to where it came from');
  const two = f.contestants.find((c) => c.name === 'สอง');
  const back2 = ok(await req('POST', `/api/admin/topics/${r1.id}/contestants/copy`, { fromTopicId: fin.id, contestantIds: [one.id, two.id, f.contestants.find((c) => c.name === 'คนเดิมในรอบชิง').id] }));
  assert.equal(back2.copied, 1, 'only the person not already in round one is copied');
  assert.equal(back2.topics.find((t) => t.id === r1.id).contestants.filter((c) => c.name === 'หนึ่ง' || c.name === 'สอง').length, 2, 'no duplicates');
  // a third topic: a copy of the same original from another topic is the same person
  const t3 = ok(await req('POST', '/api/admin/topics', { title: 'รอบพิเศษ', maxVotes: 1 }));
  ok(await req('POST', `/api/admin/topics/${t3.id}/contestants/copy`, { fromTopicId: r1.id, contestantIds: [c2.id] }));
  assert.equal((await req('POST', `/api/admin/topics/${t3.id}/contestants/copy`, { fromTopicId: fin.id, contestantIds: [two.id] })).status, 409, 'same original through another topic');
  ok(await req('DELETE', `/api/admin/topics/${t3.id}`));
  ok(await req('DELETE', `/api/admin/topics/${fin.id}/contestants/${one.id}`));
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(fs.existsSync(path.join(DATA, 'uploads', path.basename(c1.photo))), 'deleting the copy keeps the original photo');
  assert.ok(!JSON.stringify(ok(await req('GET', '/api/state'))).includes('copiedFrom'), 'link to the source stays admin-only');
  for (const t of [r1, fin]) ok(await req('DELETE', `/api/admin/topics/${t.id}`));
}

/* ================= special points (e.g. garlands) added by the admin, counted toward the ranking ================= */
async function bonusChecks() {
  const sc = async (u) => JSON.parse(await (await fetch(BASE + u)).text());
  const firstData = async (u) => {
    const c = new AbortController();
    const r = await fetch(BASE + u, { signal: c.signal });
    const rd = r.body.getReader(); let txt = '';
    while (!txt.includes('\n\n')) { const { value: v, done } = await rd.read(); if (done) break; txt += new TextDecoder().decode(v); }
    c.abort();
    return txt.split('data: ')[1].split('\n')[0];
  };
  // types: admin only, validated
  const putTypes = (types) => req('PUT', '/api/admin/bonus-types', { types });
  const adminCookie = cookie; cookie = '';
  assert.equal((await putTypes([{ name: 'x', points: 1 }])).status, 401, 'types: admin only');
  cookie = adminCookie;
  assert.equal((await req('PUT', '/api/admin/bonus-types', { types: 'x' })).status, 400);
  assert.equal((await putTypes([{ name: '', points: 1 }])).status, 400, 'name needed');
  assert.equal((await putTypes([{ name: 'a', points: 0 }])).status, 400, 'points ≥ 1');
  assert.equal((await putTypes([{ name: 'a', points: 1001 }])).status, 400, 'points ≤ 1000');
  assert.equal((await putTypes([{ name: 'a', points: 1.5 }])).status, 400, 'whole points');
  assert.equal((await putTypes([{ name: 'a', points: 1 }, { name: 'a', points: 2 }])).status, 400, 'no repeated names');
  assert.equal((await putTypes(Array.from({ length: 51 }, (_, i) => ({ name: 't' + i, points: 1 })))).status, 400, 'at most 50');
  let st = ok(await putTypes([{ name: 'พวงมาลัยเล็ก\n', points: 1 }, { name: 'พวงมาลัยใหญ่', points: 5 }]));
  const [small, big] = st.bonusTypes;
  assert.equal(small.name, 'พวงมาลัยเล็ก', 'one line');
  // ids survive an edit of the list
  st = ok(await putTypes([...st.bonusTypes, { name: 'ชั่วคราว', points: 2 }]));
  assert.equal(st.bonusTypes[0].id, small.id);
  const temp = st.bonusTypes[2];

  const t = ok(await req('POST', '/api/admin/topics', { title: 'ขวัญใจแขก', maxVotes: 1 }));
  const A = ok(await req('POST', `/api/admin/topics/${t.id}/contestants`, { number: '1', name: 'เอ' }));
  const B = ok(await req('POST', `/api/admin/topics/${t.id}/contestants`, { number: '2', name: 'บี' }));
  const add = (cid, b) => req('POST', `/api/admin/topics/${t.id}/contestants/${cid}/bonus`, b);
  cookie = '';
  assert.equal((await add(A.id, { typeId: small.id, qty: 1 })).status, 401, 'bonus: admin only');
  cookie = adminCookie;
  assert.equal((await add('nope', { typeId: small.id, qty: 1 })).status, 404, 'unknown contestant');
  assert.equal((await add(A.id, { typeId: 'nope', qty: 1 })).status, 400, 'unknown type');
  for (const qty of [0, 1000, 1.5, 'x']) assert.equal((await add(A.id, { typeId: small.id, qty })).status, 400, `bad qty ${qty}`);
  // a draft topic stays private, special points included
  ok(await add(A.id, { typeId: small.id, qty: 1 }));
  const viaTemp = ok(await add(A.id, { typeId: temp.id, qty: 3 })).topics.find((x) => x.id === t.id).bonus.at(-1);
  assert.equal(viaTemp.total, 6);
  assert.ok(!JSON.stringify(await sc('/api/state')).includes('พวงมาลัย'), 'draft topic: nothing public');
  // removing a type keeps what was already given (name and points are copied into each entry)
  st = ok(await putTypes([small, big]));
  let row = st.topics.find((x) => x.id === t.id).results.find((r) => r.id === A.id);
  assert.equal(row.bonus, 7, 'entries outlive their type');
  ok(await req('DELETE', `/api/admin/topics/${t.id}/bonus/${viaTemp.id}`));
  assert.equal((await req('DELETE', `/api/admin/topics/${t.id}/bonus/${viaTemp.id}`)).status, 404);
  ok(await add(B.id, { typeId: big.id, qty: 1 }));
  // several types in one go: all checked first, nothing saved when one item is bad
  const countB = () => st.topics.find((x) => x.id === t.id).bonus.filter((e) => e.contestantId === B.id).length;
  st = ok(await req('GET', '/api/admin/state'));
  const before = countB();
  assert.equal((await add(B.id, { items: [] })).status, 400, 'empty list refused');
  assert.equal((await add(B.id, { items: [{ typeId: small.id, qty: 2 }, { typeId: big.id, qty: 0 }] })).status, 400, 'one bad item refuses all');
  st = ok(await req('GET', '/api/admin/state'));
  assert.equal(countB(), before, 'nothing saved from a refused batch');
  st = ok(await add(B.id, { items: [{ typeId: small.id, qty: 2 }, { typeId: big.id, qty: 1 }] }));
  assert.equal(countB(), before + 2, 'one entry per type');
  const extra = st.topics.find((x) => x.id === t.id).bonus.slice(-2);
  assert.deepEqual(extra.map((e) => e.total), [2, 5]);
  for (const e of extra) ok(await req('DELETE', `/api/admin/topics/${t.id}/bonus/${e.id}`));

  // two guests vote for เอ: 2 votes + 1 bonus = 3; บี has 0 votes + 5 bonus = 5 and leads
  ok(await req('PUT', `/api/admin/topics/${t.id}`, { status: 'open' }));
  const unused = ok(await req('GET', '/api/admin/codes')).codes.filter((c) => !c.used).map((c) => c.code);
  for (const code of unused.slice(0, 2)) {
    const H = { 'X-Voter-Token': ok(await req('POST', '/api/join', { code })).token };
    ok(await req('POST', '/api/vote', { topicId: t.id, picks: [A.id] }, H));
  }
  st = ok(await req('GET', '/api/admin/state'));
  const res = st.topics.find((x) => x.id === t.id).results;
  assert.deepEqual(res.map((r) => [r.name, r.votes, r.bonus, r.total, r.rank]), [['บี', 0, 5, 5, 1], ['เอ', 2, 1, 3, 2]], 'ranked by votes + special points');

  // big screen live: totals in counts, the split apart, with a general label for two kinds
  ok(await req('PUT', '/api/admin/screen', { topicId: t.id, mode: 'live' }));
  let s = (await sc('/api/screen/state')).screen;
  assert.deepEqual(s.counts, { [A.id]: 3, [B.id]: 5 });
  assert.deepEqual(s.bonus, { [A.id]: 1, [B.id]: 5 });
  assert.equal(s.bonusLabel, 'คะแนนพิเศษ');
  // hidden mode: no votes and no special points anywhere a guest or the big screen can read
  ok(await req('PUT', '/api/admin/screen', { mode: 'hidden' }));
  for (const u of ['/api/screen/state', '/api/state']) {
    const txt = JSON.stringify(await sc(u));
    assert.ok(!/"(counts|bonus|bonusLabel|votes|total)"/.test(txt) && !txt.includes('พวงมาลัย'), `hidden mode: ${u} has no scores`);
  }
  for (const u of ['/api/screen/stream', '/api/stream']) {
    const txt = await firstData(u);
    assert.ok(!/"(counts|bonus|bonusLabel|votes|total)"/.test(txt) && !txt.includes('พวงมาลัย'), `hidden mode: ${u} has no scores`);
  }
  // reveal: the podium goes by total and each winner carries the split
  ok(await req('PUT', `/api/admin/topics/${t.id}`, { status: 'closed' }));
  ok(await req('PUT', '/api/admin/screen', { mode: 'reveal' }));
  ok(await req('PUT', '/api/admin/screen', { revealStep: 3 }));
  s = (await sc('/api/screen/state')).screen;
  const first = s.podium.find((p) => p.place === 1);
  assert.equal(first.votes, 5);
  assert.deepEqual(first.winners.map((w) => [w.name, w.votes, w.bonus]), [['บี', 0, 5]]);
  assert.equal(s.podium.find((p) => p.place === 2).winners[0].name, 'เอ');
  assert.equal(s.bonusLabel, 'คะแนนพิเศษ');
  ok(await req('PUT', '/api/admin/screen', { topicId: null }));

  // CSV: votes, special points and total in their own columns
  const csv = (await (await fetch(BASE + '/api/admin/results.csv', { headers: { cookie } })).text()).slice(1).split('\r\n');
  assert.ok(csv[0].includes('"คะแนนโหวต","คะแนนพิเศษ","รวม"'));
  assert.ok(csv.some((l) => l.includes('"ขวัญใจแขก"') && l.includes('"บี","0","5","5"')), 'CSV row has the split');

  // a copy starts with no special points; deleting a contestant or a topic drops its special points
  const t2 = ok(await req('POST', '/api/admin/topics', { title: 'รอบชิงขวัญใจ', maxVotes: 1 }));
  st = ok(await req('POST', `/api/admin/topics/${t2.id}/contestants/copy`, { fromTopicId: t.id, contestantIds: [B.id] }));
  assert.equal(st.topics.find((x) => x.id === t2.id).results[0].total, 0, 'copies start at 0');
  ok(await req('POST', `/api/admin/topics/${t2.id}/contestants/${st.topics.find((x) => x.id === t2.id).contestants[0].id}/bonus`, { typeId: big.id, qty: 2 }));
  ok(await req('DELETE', `/api/admin/topics/${t.id}/contestants/${B.id}`));
  st = ok(await req('GET', '/api/admin/state'));
  assert.ok(!st.topics.find((x) => x.id === t.id).bonus.some((b) => b.contestantId === B.id), 'contestant gone: points gone');
  ok(await req('DELETE', `/api/admin/topics/${t.id}`));
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(JSON.parse(fs.readFileSync(path.join(DATA, 'db.json'), 'utf8')).bonus[t.id], undefined, 'topic gone: points gone');
  // clearing the votes clears special points too
  ok(await req('POST', '/api/admin/reset-votes', { confirm: 'ล้างผล' }));
  st = ok(await req('GET', '/api/admin/state'));
  assert.deepEqual(st.topics.find((x) => x.id === t2.id).bonus, [], 'reset clears special points');
  assert.equal(st.bonusTypes.length, 2, 'types stay');
  ok(await req('DELETE', `/api/admin/topics/${t2.id}`));
  ok(await putTypes([]));
}

/* ================= code mode: name + department before voting (admin list, never public, never with ballots) ================= */
async function profileChecks() {
  const sc = async (u) => JSON.parse(await (await fetch(BASE + u)).text());
  const firstData = async (u) => {
    const c = new AbortController();
    const r = await fetch(BASE + u, { signal: c.signal });
    const rd = r.body.getReader(); let txt = '';
    while (!txt.includes('\n\n')) { const { value: v, done } = await rd.read(); if (done) break; txt += new TextDecoder().decode(v); }
    c.abort();
    return txt.split('data: ')[1].split('\n')[0];
  };
  assert.equal(ok(await req('GET', '/api/state')).event.accessMode, 'code');
  const t = ok(await req('POST', '/api/admin/topics', { title: 'ทดสอบข้อมูลผู้เข้าร่วม', maxVotes: 1 }));
  const c = ok(await req('POST', `/api/admin/topics/${t.id}/contestants`, { number: '1', name: 'หนึ่ง' }));
  ok(await req('PUT', `/api/admin/topics/${t.id}`, { status: 'open' }));
  const code = ok(await req('GET', '/api/admin/codes')).codes.find((x) => !x.used).code;
  const H = { 'X-Voter-Token': ok(await req('POST', '/api/join', { code }, { 'X-Test-No-Profile': 1 })).token };
  let me = ok(await req('GET', '/api/me', undefined, H));
  assert.equal(me.needsProfile, true, 'asked after joining with a code');
  assert.deepEqual(me.profile, { name: '', dept: '', fixedName: false });
  assert.equal((await req('POST', '/api/vote', { topicId: t.id, picks: [c.id] }, H)).status, 409, 'no vote before the profile');
  const put = (b, h = H) => req('PUT', '/api/me/profile', b, h);
  assert.equal((await put({ name: 'x', dept: 'IT' }, {})).status, 401, 'joined guests only');
  assert.equal((await put({ name: 'x', dept: 'IT' }, { ...H, 'Sec-Fetch-Site': 'cross-site' })).status, 403, 'other sites refused');
  assert.equal((await put({ name: ' ', dept: 'IT' })).status, 400, 'name required');
  assert.equal((await put({ name: 'ก'.repeat(41), dept: 'IT' })).status, 400, 'name at most 40');
  assert.equal((await put({ name: 'สมศรี', dept: '' })).status, 400, 'department required');
  ok(await req('PUT', '/api/admin/event', { departments: ['IT', 'การตลาด'] }));
  assert.equal((await put({ name: 'สมศรี', dept: 'บัญชี' })).status, 400, 'department must be on the list');
  me = ok(await put({ name: 'สมศรี\n<b>มีสุข</b>', dept: 'การตลาด' }));
  assert.deepEqual([me.profile.name, me.profile.dept, me.needsProfile], ['สมศรี <b>มีสุข</b>', 'การตลาด', false], 'one line, stored as given (pages escape it)');
  ok(await req('POST', '/api/vote', { topicId: t.id, picks: [c.id] }, H));
  // rate limit: a few more saves, then refused
  let limitedAt = 0;
  for (let i = 0; i < 6 && !limitedAt; i++) if ((await put({ name: 'สมศรี\n<b>มีสุข</b>', dept: 'การตลาด' })).status === 429) limitedAt = i + 1;
  assert.ok(limitedAt > 0, 'saving the profile is rate limited');
  // never public: state, big screen, both streams
  for (const u of ['/api/state', '/api/screen/state']) assert.ok(!JSON.stringify(await sc(u)).includes('สมศรี'), `not in ${u}`);
  for (const u of ['/api/stream', '/api/screen/stream']) assert.ok(!(await firstData(u)).includes('สมศรี'), `not in ${u}`);
  // admin list + CSV: admin only, name/department/how/when, nothing about votes
  const adminCookie = cookie; cookie = '';
  assert.equal((await req('GET', '/api/admin/participants')).status, 401);
  assert.equal((await req('GET', '/api/admin/participants.csv')).status, 401);
  cookie = adminCookie;
  const pl = ok(await req('GET', '/api/admin/participants'));
  const row = pl.list.find((x) => x.name === 'สมศรี <b>มีสุข</b>');
  assert.ok(row && row.dept === 'การตลาด' && row.how === 'card', 'listed with department and how they joined');
  assert.deepEqual(Object.keys(row).sort(), ['dept', 'fixedName', 'how', 'joinedAt', 'name', 'profileAt'], 'no voter id, no picks');
  assert.ok(pl.byDept.some((d) => d.dept === 'การตลาด' && d.n >= 1));
  assert.ok(!JSON.stringify(pl).includes(c.id) && !JSON.stringify(pl).includes(t.id), 'nothing links people to ballots');
  const st = ok(await req('GET', '/api/admin/state'));
  assert.ok(st.participants.joined >= 1 && st.participants.filled >= 1, 'counts in the admin state');
  assert.ok(!JSON.stringify(st).includes('มีสุข'), 'names only through the on-demand list');
  const csv = await req('GET', '/api/admin/participants.csv');
  assert.match(String(csv.headers.get('content-type')), /text\/csv/);
  assert.ok(String(csv.data).includes('การตลาด') && !String(csv.data).includes('หนึ่ง'), 'CSV has people, not votes');
  // a name cell starting with = is neutralised in the CSV
  const code2 = ok(await req('GET', '/api/admin/codes')).codes.find((x) => !x.used).code;
  const H2 = { 'X-Voter-Token': ok(await req('POST', '/api/join', { code: code2 }, { 'X-Test-No-Profile': 1 })).token };
  ok(await put({ name: '=HYPERLINK("x")', dept: 'IT' }, H2));
  assert.ok(String((await req('GET', '/api/admin/participants.csv')).data).includes(`"'=HYPERLINK(""x"")"`), 'formula neutralised');
  // an emailed recipient's name is fixed: only the department is taken
  ok(await req('POST', '/api/admin/mail/recipients', { text: 'ผู้จัดตั้งชื่อ <fixedname@example.com>' }));
  const rc = ok(await req('GET', '/api/admin/mail')).recipients.find((r) => r.email === 'fixedname@example.com');
  const H3 = { 'X-Voter-Token': ok(await req('POST', '/api/join', { code: rc.code }, { 'X-Test-No-Profile': 1 })).token };
  me = ok(await req('GET', '/api/me', undefined, H3));
  assert.deepEqual([me.profile.name, me.profile.fixedName, me.needsProfile], ['ผู้จัดตั้งชื่อ', true, true], 'fixed name, department still asked');
  me = ok(await put({ name: 'ชื่ออื่น', dept: 'IT' }, H3));
  assert.deepEqual([me.profile.name, me.profile.dept, me.needsProfile], ['ผู้จัดตั้งชื่อ', 'IT', false], 'the admin name is never replaced');
  assert.equal(ok(await req('GET', '/api/admin/participants')).list.find((x) => x.how === 'email' && x.dept === 'IT').name, 'ผู้จัดตั้งชื่อ');
  ok(await req('PUT', '/api/admin/event', { departments: [] }));
  // free text when no department list: up to 24
  assert.equal((await put({ name: 'สมศรี', dept: 'ก'.repeat(25) }, H2)).status, 400, 'free-text department at most 24');
  // open mode: no profile step at all
  ok(await req('POST', '/api/admin/reset-votes', { confirm: 'ล้างผล' }));
  assert.equal(ok(await req('GET', '/api/admin/participants')).joined, 0, 'reset removes the people list too');
  ok(await req('PUT', '/api/admin/event', { accessMode: 'open' }));
  const HO = { 'X-Voter-Token': ok(await req('POST', '/api/join', {})).token };
  me = ok(await req('GET', '/api/me', undefined, HO));
  assert.deepEqual([me.profile, me.needsProfile], [null, false], 'open mode asks nothing');
  ok(await req('POST', '/api/vote', { topicId: t.id, picks: [c.id] }, HO));
  assert.equal((await put({ name: 'x', dept: 'IT' }, HO)).status, 409, 'no profile outside code mode');
  ok(await req('POST', '/api/admin/reset-votes', { confirm: 'ล้างผล' }));
  ok(await req('PUT', '/api/admin/event', { accessMode: 'code' }));
  ok(await req('DELETE', `/api/admin/topics/${t.id}`));
  console.log('voter profile: required in code mode, private, admin list and CSV checked');
}

/* ================= voting deadline: the server closes a topic on time and refuses late votes ================= */
async function deadlineChecks() {
  const t = ok(await req('POST', '/api/admin/topics', { title: 'มีเวลาปิด', maxVotes: 1 }));
  const c = ok(await req('POST', `/api/admin/topics/${t.id}/contestants`, { number: '1', name: 'ทดสอบเวลา' }));
  assert.equal((await req('PUT', `/api/admin/topics/${t.id}`, { closeInMin: 5 })).status, 409, 'only an open topic gets a deadline');
  ok(await req('PUT', `/api/admin/topics/${t.id}`, { status: 'open' }));
  assert.equal((await req('PUT', `/api/admin/topics/${t.id}`, { closesAt: Date.now() - 1000 })).status, 400, 'past time refused');
  assert.equal((await req('PUT', `/api/admin/topics/${t.id}`, { closesAt: 'soon' })).status, 400);
  assert.equal((await req('PUT', `/api/admin/topics/${t.id}`, { closeInMin: 60 * 25 })).status, 400, 'at most 24 hours ahead');
  const at = Date.now() + 6500;
  ok(await req('PUT', `/api/admin/topics/${t.id}`, { closesAt: at }));
  let pub = ok(await req('GET', '/api/state'));
  assert.ok(Math.abs(pub.now - Date.now()) < 3000, 'pages get the server clock');
  assert.ok(Math.abs(pub.topics.find((x) => x.id === t.id).closesAt - at) <= 1000, 'pages get the closing time');
  const code = ok(await req('GET', '/api/admin/codes')).codes.find((x) => !x.used).code;
  const H = { 'X-Voter-Token': ok(await req('POST', '/api/join', { code })).token };
  ok(await req('POST', '/api/vote', { topicId: t.id, picks: [c.id] }, H));
  await new Promise((r) => setTimeout(r, at - Date.now() + 1300));
  pub = ok(await req('GET', '/api/state'));
  assert.equal(pub.topics.find((x) => x.id === t.id).status, 'closed', 'closed by the server on time');
  const late = await req('POST', '/api/vote', { topicId: t.id, picks: [] }, H);
  assert.equal(late.status, 409); assert.match(late.data.error, /หมดเวลา/);
  ok(await req('PUT', `/api/admin/topics/${t.id}`, { status: 'open' }));
  assert.equal(ok(await req('GET', '/api/state')).topics.find((x) => x.id === t.id).closesAt, null, 'reopening drops the old deadline');
}

// the desk, claim, print and big-screen pages: no inline scripts (CSP), print styles from their own file, and the
// desk gets only a QR picture plus the time left for its countdown bar (never the ticket or a vote code as text)
async function deskPageChecks() {
  for (const f of ['checkin.html', 'claim.html', 'print.html', 'screen.html']) {
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
    assert.ok(!/<script>(?!<\/script>)|\son[a-z]+=/i.test(html), `${f}: no inline script (CSP)`);
  }
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'public', 'print.html'), 'utf8'), /href="\/css\/print\.css"/, 'print page uses print.css');
  const css = await fetch(BASE + '/css/print.css');
  assert.equal(css.status, 200); assert.match(css.headers.get('content-type') || '', /text\/css/);
  assert.match(await css.text(), /@page\s*{\s*size:\s*A4/, 'cards are laid out for A4');
  const d = ok(await req('POST', '/api/admin/desk', { skip: true }));
  assert.deepEqual(Object.keys(d).sort(), ['eventName', 'expiresIn', 'handed', 'qr'], 'desk reply: nothing but the picture, count and time left');
  assert.ok(d.expiresIn > 50000 && d.expiresIn <= 60000, 'a new ticket lives about a minute');
  assert.match(d.qr, /^<svg/);
  await new Promise((r) => setTimeout(r, 400)); // the ticket reaches db.json after the save delay
  const t = JSON.parse(fs.readFileSync(path.join(DATA, 'db.json'), 'utf8')).desk.ticket.t;
  assert.ok(!JSON.stringify(d).includes(t), 'the ticket is never sent to the desk as text');
}

/* ================= a staged photo change cannot be approved after its topic closes ================= */
async function closedChangeChecks() {
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const D = { 'X-Entry-Device': crypto.randomBytes(16).toString('hex') };
  const body = (name) => ({ name, dept: 'CS', concept: 'ชุด', photo: png });
  const T = ok(await req('POST', '/api/admin/topics', { title: 'ปิดแล้วห้ามเปลี่ยน', maxVotes: 1 }));
  ok(await req('POST', `/api/admin/topics/${T.id}/contestants`, { number: '1', name: 'ตั้งต้น' }));
  ok(await req('PUT', `/api/admin/topics/${T.id}`, { status: 'open', entries: { open: true, mode: 'auto' } }));
  ok(await req('PUT', '/api/admin/event', { departments: [] }));
  const e = ok(await req('POST', '/api/entries', { ...body('เดิม'), topicId: T.id }, D)).entry;
  assert.equal(e.status, 'approved');
  ok(await req('PUT', `/api/admin/topics/${T.id}`, { entries: { mode: 'review' } }));
  ok(await req('PUT', `/api/entries/${e.id}`, body('ขอเปลี่ยนก่อนปิด'), D));
  ok(await req('PUT', `/api/admin/topics/${T.id}`, { status: 'closed' }));
  const late = await req('POST', `/api/admin/entries/${e.id}/change/approve`);
  assert.equal(late.status, 409, 'closed topic: the admin cannot approve a staged change');
  assert.match(late.data.error, /ปิดโหวตแล้ว/);
  let st = ok(await req('GET', '/api/admin/state'));
  const cid = st.entries.find((x) => x.id === e.id).contestantId;
  const name = () => st.topics.find((t) => t.id === T.id).contestants.find((c) => c.id === cid).name;
  assert.ok(!name().includes('ขอเปลี่ยน'), 'contestant unchanged');
  assert.ok(st.entries.find((x) => x.id === e.id).change, 'the change still waits');
  // reopening lets it through again; rejecting works while closed
  ok(await req('PUT', `/api/admin/topics/${T.id}`, { status: 'open' }));
  st = ok(await req('POST', `/api/admin/entries/${e.id}/change/approve`));
  assert.ok(name().includes('ขอเปลี่ยนก่อนปิด'), 'approved after reopening');
  ok(await req('PUT', `/api/entries/${e.id}`, body('ขอเปลี่ยนอีก'), D));
  ok(await req('PUT', `/api/admin/topics/${T.id}`, { status: 'closed' }));
  ok(await req('POST', `/api/admin/entries/${e.id}/change/reject`));
  assert.equal((await req('POST', `/api/admin/entries/${e.id}/change/approve`, undefined, { 'Sec-Fetch-Site': 'cross-site' })).status, 403, 'admin routes refuse cross-site');
  ok(await req('DELETE', '/api/admin/entries'));
  ok(await req('DELETE', `/api/admin/topics/${T.id}`));
  console.log('closed topic: staged change approval refused');
}

async function main() {
  await new Promise((r) => brevoSrv.listen(0, '127.0.0.1', r));
  brevo.port = brevoSrv.address().port;
  start(); await waitUp();

  // admin auth
  assert.equal((await req('GET', '/api/admin/state')).status, 401);
  assert.equal((await req('POST', '/api/admin/login', { password: 'wrong' })).status, 401);
  ok(await req('POST', '/api/admin/login', { password: ADMIN_PW }));
  let st = ok(await req('GET', '/api/admin/state'));
  assert.equal(st.event.accessMode, 'code', 'new events start in code mode');
  ok(await req('PUT', '/api/admin/event', { name: 'งานเลี้ยงปีใหม่ 2570' }));

  // topics
  const t1 = ok(await req('POST', '/api/admin/topics', { title: 'ชุดสวยสุด', maxVotes: 1 }));
  const t2 = ok(await req('POST', '/api/admin/topics', { title: 'ชุดฮาสุด', maxVotes: 3 }));
  assert.equal((await req('PUT', `/api/admin/topics/${t1.id}`, { status: 'open' })).status, 400, 'cannot open with no contestants');
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const c1 = [];
  for (let i = 1; i <= 5; i++) c1.push(ok(await req('POST', `/api/admin/topics/${t1.id}/contestants`, { number: String(i), name: 'ผู้เข้าประกวด ' + i, photo: i === 1 ? png : undefined })));
  assert.equal((await req('POST', `/api/admin/topics/${t1.id}/contestants`, { number: '1', name: 'ซ้ำ' })).status, 400);
  assert.ok(c1[0].photo.startsWith('/uploads/'));
  const photoRes = await fetch(BASE + c1[0].photo);
  assert.equal(photoRes.status, 200);
  assert.equal(photoRes.headers.get('content-type'), 'image/png');
  assert.equal(photoRes.headers.get('x-content-type-options'), 'nosniff');
  const c2 = [];
  for (let i = 1; i <= 6; i++) c2.push(ok(await req('POST', `/api/admin/topics/${t2.id}/contestants`, { number: String(i), name: 'ฮา ' + i })));
  ok(await req('PUT', `/api/admin/topics/${t1.id}`, { status: 'open' }));
  ok(await req('PUT', `/api/admin/topics/${t2.id}`, { status: 'open' }));

  // ---- open mode: one vote per device token, change of mind, limits
  ok(await req('PUT', '/api/admin/event', { accessMode: 'open' }));
  const aRes = await req('POST', '/api/join', {});
  const a = ok(aRes);
  const H = { 'X-Voter-Token': a.token };
  assert.equal((await req('POST', '/api/vote', { topicId: t1.id, picks: [c1[0].id, c1[1].id] }, H)).status, 400, 'max 1');
  ok(await req('POST', '/api/vote', { topicId: t1.id, picks: [c1[0].id] }, H));
  ok(await req('POST', '/api/vote', { topicId: t1.id, picks: [c1[1].id] }, H)); // change mind
  assert.equal((await req('POST', '/api/vote', { topicId: t2.id, picks: c2.slice(0, 4).map((c) => c.id) }, H)).status, 400, 'max 3');
  ok(await req('POST', '/api/vote', { topicId: t2.id, picks: c2.slice(0, 3).map((c) => c.id) }, H));
  ok(await req('POST', '/api/vote', { topicId: t2.id, picks: [c2[0].id, c2[0].id] }, H)); // dup collapses
  const me = ok(await req('GET', '/api/me', undefined, H));
  assert.deepEqual(me.picks[t1.id], [c1[1].id]);
  assert.deepEqual(me.picks[t2.id], [c2[0].id]);
  assert.equal((await req('POST', '/api/vote', { topicId: t1.id, picks: [c1[0].id] }, { 'X-Voter-Token': 'nope' })).status, 401);
  // same browser (device cookie) joining again gets the same voter back
  const dev = aRes.headers.get('set-cookie').split(';')[0];
  assert.equal(ok(await req('POST', '/api/join', {}, { cookie: dev })).token, a.token);

  // mode change blocked while ballots exist
  assert.equal((await req('PUT', '/api/admin/event', { accessMode: 'code' })).status, 409);
  ok(await req('POST', '/api/admin/reset-votes', { confirm: 'ล้างผล' }));

  // ---- name mode: only names on the roster
  ok(await req('PUT', '/api/admin/event', { accessMode: 'name' }));
  assert.equal((await req('GET', '/api/me', undefined, H)).status, 401, 'old open-mode token invalid');
  assert.equal((await nameJoin('สมชาย ใจดี')).status, 409, 'no roster yet → nobody can join');
  assert.equal((await req('PUT', '/api/admin/roster', { text: 'สมชาย ใจดี\nสมชาย ใจดี' })).status, 400, 'duplicate names need ids');
  st = ok(await req('PUT', '/api/admin/roster', { text: 'E001, สมชาย ใจดี\nE002\tสมหญิง รักงาน\nวิชัย ดีมาก\nE010, ชื่อซ้ำ กัน\nE011, ชื่อซ้ำ กัน' }));
  assert.equal(st.roster.count, 5);
  assert.equal((await nameJoin('คนนอก รายชื่อ')).status, 404, 'not on roster');
  assert.equal((await nameJoin('ชื่อซ้ำ กัน')).status, 409, 'ambiguous name → ask for id');
  ok(await nameJoin('e011'));
  const n1 = ok(await nameJoin('  สมชาย   ใจดี '));
  const n2 = ok(await nameJoin('สมชายใจดี')); // other phone, spacing differs
  const n3 = ok(await nameJoin('E001'));      // by employee id
  assert.equal(ok(await req('GET', '/api/me', undefined, { 'X-Voter-Token': n3.token })).label, 'สมชาย ใจดี');
  ok(await req('POST', '/api/vote', { topicId: t1.id, picks: [c1[2].id] }, { 'X-Voter-Token': n1.token }));
  ok(await req('POST', '/api/vote', { topicId: t1.id, picks: [c1[3].id] }, { 'X-Voter-Token': n2.token }));
  st = ok(await req('GET', '/api/admin/state'));
  assert.equal(st.topics[0].voters, 1, 'same person = one voter');
  // removing someone from the roster stops them voting and shows up for the admin
  st = ok(await req('PUT', '/api/admin/roster', { text: 'E002, สมหญิง รักงาน\nวิชัย ดีมาก' }));
  assert.equal(st.roster.unlistedWithVotes, 1);
  assert.equal((await req('POST', '/api/vote', { topicId: t1.id, picks: [c1[0].id] }, { 'X-Voter-Token': n1.token })).status, 401);
  st = ok(await req('POST', '/api/admin/roster/purge-unlisted'));
  assert.equal(st.roster.unlistedWithVotes, 0);
  assert.equal(st.topics[0].voters, 0);
  assert.match(ok(await req('GET', '/api/admin/roster')).text, /E002, สมหญิง รักงาน/);

  // shared Wi-Fi: wrong names must never lock out people who are on the roster
  const noPow = await req('POST', '/api/join', { name: 'วิชัย ดีมาก' });
  assert.equal(noPow.status, 403, 'name join needs a solved puzzle');
  assert.ok(noPow.data.pow?.c, 'refusal hands out the next puzzle');
  const ch0 = ok(await req('GET', '/api/join/challenge'));
  assert.ok(ch0.bits <= 12, `calm network → easy puzzle (${ch0.bits} bits)`);
  const x0 = solve(ch0);
  ok(await req('POST', '/api/join', { name: 'วิชัย ดีมาก', pow: { c: ch0.c, x: x0 } }));
  assert.equal((await req('POST', '/api/join', { name: 'วิชัย ดีมาก', pow: { c: ch0.c, x: x0 } })).status, 403, 'a puzzle works once');
  const chW = ok(await req('GET', '/api/join/challenge'));
  assert.equal((await req('POST', '/api/join', { name: 'วิชัย ดีมาก', pow: { c: chW.c.replace(/^\d+/, '0'), x: '0' } })).status, 403, 'cannot lower the difficulty');
  assert.equal((await req('POST', '/api/join', { name: 'วิชัย ดีมาก', pow: { c: chW.c, x: 'abc' } })).status, 403, 'wrong answer refused');
  const preFlood = ok(await req('GET', '/api/join/challenge')); const preX = solve(preFlood);
  // a prankster on the same address floods wrong names; real people keep getting in every time
  const tf = Date.now();
  let legitOk = 0; let legitTries = 0; let maxBits = 0;
  for (let i = 0; i < 120; i++) {
    const r = await nameJoin('คนแกล้ง ' + i);
    assert.equal(r.status, 404, 'wrong name → 404, never 429');
    maxBits = Math.max(maxBits, r.data.pow.bits);
    if (i % 6 === 5) { legitTries++; if ((await nameJoin(i % 12 === 5 ? 'E002' : 'วิชัย ดีมาก')).status === 200) legitOk++; }
  }
  assert.equal(legitOk, legitTries, `people on the roster always get in during a flood (${legitOk}/${legitTries})`);
  assert.ok(maxBits >= 16, `guessing gets expensive (${maxBits} bits)`);
  assert.equal((await req('POST', '/api/join', { name: 'วิชัย ดีมาก', pow: { c: preFlood.c, x: preX } })).status, 403, 'puzzles solved before the flood are no longer accepted');
  console.log(`name flood: 120 wrong names + ${legitTries} real people in ${Date.now() - tf} ms, puzzle rose to ${maxBits} bits`);
  ok(await req('POST', '/api/admin/reset-votes', { confirm: 'ล้างผล' }));

  // ---- code mode
  ok(await req('PUT', '/api/admin/event', { accessMode: 'code' }));
  // deleting the printed cards cancels them: whoever already joined with one is signed out (lost or stolen cards)
  ok(await req('POST', '/api/admin/codes', { count: 3 }));
  const stolen = ok(await req('GET', '/api/admin/codes')).codes;
  const stolenTokens = [];
  for (const c of stolen) stolenTokens.push(ok(await req('POST', '/api/join', { code: c.code })).token);
  for (const t of stolenTokens) assert.equal((await req('GET', '/api/me', undefined, { 'X-Voter-Token': t })).status, 200);
  ok(await req('DELETE', '/api/admin/codes'));
  for (const t of stolenTokens) {
    assert.equal((await req('GET', '/api/me', undefined, { 'X-Voter-Token': t })).status, 401, 'deleted card: session ended');
    assert.equal((await req('POST', '/api/vote', { topicId: t1.id, picks: [c1[0].id] }, { 'X-Voter-Token': t })).status, 401, 'deleted card: cannot vote');
  }
  assert.equal((await req('POST', '/api/join', { code: stolen[0].code })).status, 404, 'deleted card: code no longer works');
  // "ลบรหัสทั้งหมด" also clears cards from the check-in desk and its counter (it stayed at the old number before)
  const deskTokens = [];
  for (let i = 0; i < 2; i++) {
    ok(await req('POST', '/api/admin/desk', { skip: true }));
    await new Promise((r) => setTimeout(r, 400)); // the ticket reaches db.json after the save delay
    const t = JSON.parse(fs.readFileSync(path.join(DATA, 'db.json'), 'utf8')).desk.ticket.t;
    deskTokens.push(ok(await req('POST', '/api/desk/claim', { t })).token);
  }
  let ds = ok(await req('GET', '/api/admin/state')).desk;
  assert.deepEqual([ds.handed, ds.codes], [2, 2], 'desk counted two cards');
  ok(await req('DELETE', '/api/admin/codes'));
  ds = ok(await req('GET', '/api/admin/state')).desk;
  assert.deepEqual([ds.handed, ds.codes], [0, 0], 'deleting all codes resets the desk count');
  for (const t of deskTokens) assert.equal((await req('GET', '/api/me', undefined, { 'X-Voter-Token': t })).status, 401, 'deleted desk card: session ended');
  st = ok(await req('POST', '/api/admin/codes', { count: 220 }));
  assert.equal(st.codes.total, 220);
  assert.equal(st.codes.deleteBlocked, false, 'no card votes yet: codes can be deleted');
  const codes = ok(await req('GET', '/api/admin/codes?qr=1')).codes;
  assert.ok(codes[0].qr.startsWith('<svg'));
  assert.ok(codes.every((c) => /^[A-HJKMNP-Z2-9]{8}$/.test(c.code)), '8-letter codes');
  assert.equal((await req('POST', '/api/join', { code: 'ZZZZZZZZ' })).status, 404);
  const lower = ok(await req('POST', '/api/join', { code: codes[0].code.toLowerCase().replace(/^(....)/, '$1-') }));
  assert.ok(lower.token);
  // joining again with one code (more phones, or a script) keeps at most 10 sessions for that card: the oldest go
  const again = [];
  for (let i = 0; i < 300; i++) again.push(ok(await req('POST', '/api/join', { code: codes[1].code })).token);
  await new Promise((r) => setTimeout(r, 400)); // saved 250 ms after a change
  const sess = JSON.parse(fs.readFileSync(path.join(DATA, 'db.json'), 'utf8')).sessions;
  const voterOf = sess[again.at(-1)];
  assert.equal(Object.values(sess).filter((v) => v === voterOf).length, 10, 'sessions per card are capped at 10');
  assert.equal((await req('GET', '/api/me', undefined, { 'X-Voter-Token': again[0] })).status, 401, 'oldest session dropped');
  for (const t of again.slice(-10)) assert.equal((await req('GET', '/api/me', undefined, { 'X-Voter-Token': t })).status, 200, 'newest 10 still work');
  assert.equal((await req('GET', '/api/me', undefined, { 'X-Voter-Token': lower.token })).status, 200, 'other cards untouched');

  // ---- 200 voters at the same time, each on both topics
  const t0 = Date.now();
  const expected1 = new Array(5).fill(0);
  const results = await Promise.all(codes.slice(0, 200).map(async (c, i) => {
    const j = ok(await req('POST', '/api/join', { code: c.code }));
    const h = { 'X-Voter-Token': j.token };
    const pick = i < 80 ? 0 : i < 140 ? 1 : i < 180 ? 2 : i < 195 ? 3 : 4; expected1[pick]++;
    const r1 = await req('POST', '/api/vote', { topicId: t1.id, picks: [c1[pick].id] }, h);
    const r2 = await req('POST', '/api/vote', { topicId: t2.id, picks: [c2[i % 6].id, c2[(i + 1) % 6].id] }, h);
    return r1.status === 200 && r2.status === 200;
  }));
  const ms = Date.now() - t0;
  assert.ok(results.every(Boolean), 'all 200 voters succeeded');
  st = ok(await req('GET', '/api/admin/state'));
  const T1 = st.topics.find((t) => t.id === t1.id);
  assert.equal(T1.voters, 200);
  for (let k = 0; k < 5; k++) assert.equal(T1.results.find((r) => r.id === c1[k].id).votes, expected1[k]);
  assert.equal(st.topics.find((t) => t.id === t2.id).results.reduce((s, r) => s + r.votes, 0), 400);
  console.log(`200 voters × 2 topics (600 requests) in ${ms} ms`);

  // ---- codes by email (Brevo stand-in)
  assert.equal(st.mail.configured, true);
  assert.equal(st.mail.total, 0);
  assert.equal(st.mail.provider.kind, 'brevo');
  assert.equal(st.mail.provider.limit, 1000, 'MAIL_DAILY_LIMIT read from the .env file');
  assert.equal(st.mail.provider.sent24h, 0);
  assert.equal(st.mail.from, 'ทีมงานปีใหม่ <vote@example.com>', 'command-line MAIL_FROM wins over the .env file');
  const badAdd = await req('POST', '/api/admin/mail/recipients', { text: 'ok@example.com\nno email on this line' });
  assert.equal(badAdd.status, 400, 'line without an email refused');
  assert.match(badAdd.data.error, /บรรทัด 2/);
  assert.equal(ok(await req('GET', '/api/admin/state')).mail.total, 0, 'a refused batch adds nobody');
  st = ok(await req('POST', '/api/admin/mail/recipients', {
    text: 'a1@example.com\nสมหญิง รักงาน, a2@example.com\nb@example.com\tบี ดีใจ\nreject@example.com\n"คุณซี" <c@example.com>\nA1@Example.com',
  }));
  assert.equal(st.added, 5); assert.equal(st.skipped, 1, 'same address in another case is skipped');
  assert.equal(st.mail.pending, 5);
  assert.equal(st.codes.total, 220, 'emailed codes are not counted as cards');
  assert.equal(ok(await req('GET', '/api/admin/codes')).codes.length, 220, 'emailed codes are not printed');
  let ml = ok(await req('GET', '/api/admin/mail')).recipients;
  assert.deepEqual(ml.map((r) => [r.email, r.name]), [['a1@example.com', ''], ['a2@example.com', 'สมหญิง รักงาน'], ['b@example.com', 'บี ดีใจ'], ['reject@example.com', ''], ['c@example.com', 'คุณซี']]);
  assert.equal(new Set(ml.map((r) => r.code)).size, 5, 'one code each');

  ok(await req('POST', '/api/admin/mail/send', { which: 'pending' }));
  st = await mailIdle();
  assert.equal(st.mail.sent, 4); assert.equal(st.mail.failed, 1); assert.equal(st.mail.pending, 0);
  assert.equal(st.mail.provider.sent24h, 4, 'only accepted emails count toward the daily limit');
  assert.equal(brevo.sent.length, 5);
  assert.ok(brevo.sent.every((s) => s.key === BREVO_KEY), 'api key sent');
  const mA2 = brevo.sent.find((s) => s.payload.to[0].email === 'a2@example.com').payload;
  assert.deepEqual(mA2.sender, { name: 'ทีมงานปีใหม่', email: 'vote@example.com' });
  assert.equal(mA2.to[0].name, 'สมหญิง รักงาน');
  assert.match(mA2.htmlContent, /สวัสดีคุณสมหญิง รักงาน/);
  assert.match(mA2.attachment[0].content, /^iVBORw0KGgo/, 'QR attached as PNG');
  assert.ok(!mA2.htmlContent.includes('/api/mail-qr/'), 'LAN link: no remote QR image');
  const linkM = /href="([^"]+)"/.exec(mA2.htmlContent)[1].replace(/&amp;/g, '&');
  assert.ok(mA2.textContent.includes(linkM), 'plain-text part has the same link');
  const lu = new URL(linkM);
  ml = ok(await req('GET', '/api/admin/mail')).recipients;
  const rA2 = ml.find((r) => r.email === 'a2@example.com');
  assert.equal(lu.searchParams.get('c'), rA2.code.replace('-', ''));
  assert.match(ml.find((r) => r.email === 'reject@example.com').error, /Brevo ไม่รับอีเมลนี้/);
  // the link in the email signs in like a card's QR, and the admin sees it was used
  const mj = ok(await req('POST', '/api/join', { code: lu.searchParams.get('c'), sig: lu.searchParams.get('s') }));
  ok(await req('POST', '/api/vote', { topicId: t1.id, picks: [c1[4].id] }, { 'X-Voter-Token': mj.token }));
  st = ok(await req('GET', '/api/admin/state'));
  assert.equal(st.mail.used, 1); assert.equal(st.codes.used, 200, 'card usage count unchanged');
  // resend to one person (said they didn't get it): same code, counted twice
  ok(await req('POST', '/api/admin/mail/send', { which: 'one', id: rA2.id }));
  await mailIdle();
  ml = ok(await req('GET', '/api/admin/mail')).recipients;
  assert.equal(ml.find((r) => r.id === rA2.id).sends, 2);
  assert.equal(brevo.sent.length, 6);
  assert.equal(brevo.sent[5].payload.htmlContent.match(/href="([^"]+)"/)[1].replace(/&amp;/g, '&'), linkM, 'resend carries the same code');
  // added later → "send to the ones not sent yet" only sends to them
  st = ok(await req('POST', '/api/admin/mail/recipients', { text: 'late@example.com, มาทีหลัง' }));
  assert.equal(st.mail.pending, 1);
  assert.equal(ok(await req('POST', '/api/admin/mail/send', { which: 'pending' })).queued, 1);
  await mailIdle();
  assert.equal(brevo.sent.length, 7);
  assert.equal(brevo.sent[6].payload.to[0].email, 'late@example.com');
  assert.equal((await req('POST', '/api/admin/mail/send', { which: 'pending' })).status, 409, 'nothing left to send');
  // a bad API key stops the whole batch instead of trying everyone
  brevo.mode = 'badkey';
  ok(await req('POST', '/api/admin/mail/recipients', { text: Array.from({ length: 12 }, (_, i) => `bulk${i}@example.com`).join('\n') }));
  ok(await req('POST', '/api/admin/mail/send', { which: 'pending' }));
  st = await mailIdle();
  assert.equal(st.mail.failed, 13);
  assert.match(st.mail.lastError, /BREVO_API_KEY/);
  assert.ok(brevo.sent.length - 7 <= 4, `stopped after the first failures (${brevo.sent.length - 7} tried)`);
  brevo.mode = 'ok';
  // "send the first N now": only N of the failed ones go out, the rest stay failed
  assert.equal((await req('POST', '/api/admin/mail/send', { which: 'failed', max: 0 })).status, 400);
  assert.equal(ok(await req('POST', '/api/admin/mail/send', { which: 'failed', max: 5 })).queued, 5);
  st = await mailIdle();
  assert.equal(st.mail.failed, 9, '4 got through, reject@ (one of the first 5) is refused again');
  ok(await req('POST', '/api/admin/mail/send', { which: 'failed' }));
  st = await mailIdle();
  assert.equal(st.mail.failed, 1, 'only the address Brevo refuses is left');
  assert.equal(st.mail.lastError, '');
  assert.equal(st.mail.sent, 17);
  // event link changes after sending → admin sees who has the old link and can resend; public link → QR in body
  st = ok(await req('PUT', '/api/admin/event', { publicUrl: 'https://vote.example.com' }));
  assert.equal(st.mail.stale, 17);
  const before = brevo.sent.length;
  assert.equal(ok(await req('POST', '/api/admin/mail/send', { which: 'stale' })).queued, 17);
  st = await mailIdle();
  assert.equal(st.mail.stale, 0);
  const pub = brevo.sent[before].payload.htmlContent;
  assert.match(pub, /href="https:\/\/vote\.example\.com\/\?c=/);
  const img = /src="https:\/\/vote\.example\.com(\/api\/mail-qr\/[^"]+)"/.exec(pub)[1].replace(/&amp;/g, '&');
  const qrRes = await fetch(BASE + img);
  assert.equal(qrRes.status, 200); assert.equal(qrRes.headers.get('content-type'), 'image/png');
  assert.equal((await fetch(BASE + img.replace(/s=.*/, 's=wrong'))).status, 404, 'QR image needs the signature');
  const cardSig = crypto.createHmac('sha256', JSON.parse(fs.readFileSync(path.join(DATA, 'db.json'), 'utf8')).secret).update('code:' + codes[0].code).digest('base64url').slice(0, 16);
  assert.equal((await fetch(`${BASE}/api/mail-qr/${codes[0].code}.png?s=${cardSig}`)).status, 404, 'card codes have no email QR');
  ok(await req('PUT', '/api/admin/event', { publicUrl: '' }));
  // remove: someone who voted can't be removed; a wrong address can, and its code stops working
  assert.equal((await req('DELETE', `/api/admin/mail/recipients/${rA2.id}`)).status, 409);
  ml = ok(await req('GET', '/api/admin/mail')).recipients;
  const rB = ml.find((r) => r.email === 'b@example.com');
  ok(await req('DELETE', `/api/admin/mail/recipients/${rB.id}`));
  assert.equal((await req('POST', '/api/join', { code: rB.code })).status, 404, 'removed address: code no longer works');
  assert.equal(ok(await req('GET', '/api/admin/state')).mail.total, 17);
  // test email
  ok(await req('POST', '/api/admin/mail/test', { to: 'admin@example.com' }));
  assert.match(brevo.sent.at(-1).payload.subject, /^\[ทดสอบ\]/);
  assert.equal((await req('POST', '/api/admin/mail/test', { to: 'not-an-email' })).status, 400);
  // deleting the printed cards leaves emailed codes alone (blocked here anyway: cards were used)
  assert.equal(ok(await req('GET', '/api/admin/state')).codes.deleteBlocked, true, 'admin state says codes cannot be deleted');
  assert.equal((await req('DELETE', '/api/admin/codes')).status, 409);
  for (const u of ['/api/state', '/api/screen/state']) assert.ok(!JSON.stringify(ok(await req('GET', u))).includes('deleteBlocked'), `admin-only flag (${u})`);
  console.log(`email: ${brevo.sent.length} sends through the Brevo stand-in`);

  // close → voting blocked, reveal allowed
  assert.equal((await req('PUT', '/api/admin/screen', { topicId: t1.id, mode: 'reveal' })).status, 409, 'reveal needs closed');
  ok(await req('PUT', `/api/admin/topics/${t1.id}`, { status: 'closed' }));
  assert.equal((await req('POST', '/api/vote', { topicId: t1.id, picks: [c1[0].id] }, { 'X-Voter-Token': lower.token })).status, 409);
  ok(await req('PUT', '/api/admin/screen', { topicId: t1.id }));
  ok(await req('PUT', '/api/admin/screen', { mode: 'reveal' }));
  ok(await req('PUT', '/api/admin/screen', { revealStep: 1 }));

  // screen stream: only 3rd place visible at step 1
  const ctrl = new AbortController();
  const sr = await fetch(BASE + '/api/screen/stream', { signal: ctrl.signal });
  const reader = sr.body.getReader();
  const { value } = await reader.read();
  ctrl.abort();
  const snap = JSON.parse(new TextDecoder().decode(value).split('data: ')[1]);
  assert.equal(snap.screen.mode, 'reveal');
  assert.deepEqual(snap.screen.podium.map((p) => p.place), [3]);
  assert.equal(snap.screen.counts, undefined);

  // plain snapshots carry exactly what each stream's first message carries
  const firstMsg = async (u, headers = {}) => {
    const c = new AbortController();
    const r = await fetch(BASE + u, { signal: c.signal, headers });
    const rd = r.body.getReader(); let txt = '';
    while (!txt.includes('\n\n')) { const { value: v, done } = await rd.read(); if (done) break; txt += new TextDecoder().decode(v); }
    c.abort();
    return txt.split('data: ')[1].split('\n')[0];
  };
  // (apart from now, the server's clock at the moment each was sent, for the countdowns)
  const sameButNow = (a, b, msg) => {
    const x = JSON.parse(a), y = JSON.parse(b);
    assert.ok(Number.isFinite(x.now) && Number.isFinite(y.now), msg + ': carries now');
    delete x.now; delete y.now;
    assert.deepEqual(x, y, msg);
  };
  sameButNow(await (await fetch(BASE + '/api/screen/state')).text(), await firstMsg('/api/screen/stream'), 'screen snapshot = stream');
  sameButNow(await (await fetch(BASE + '/api/state')).text(), await firstMsg('/api/stream'), 'voter snapshot = stream');
  const vs = await fetch(BASE + '/api/state');
  assert.equal(vs.headers.get('cache-control'), 'no-cache');
  const vsBody = await vs.json();
  assert.ok(!/"(votes|counts|bonus|total)"/.test(JSON.stringify(vsBody)), 'voter snapshot has no scores');
  // (raw http: fetch() adds "Cache-Control: no-cache" to hand-made conditional requests, browsers send max-age=0)
  const condStatus = await new Promise((resolve, reject) => require('http').get(BASE + '/api/state',
    { headers: { 'If-None-Match': vs.headers.get('etag'), 'Cache-Control': 'max-age=0' } }, (r) => { r.resume(); resolve(r.statusCode); }).on('error', reject));
  assert.equal(condStatus, 304, 'unchanged snapshot → 304');
  ok(await req('PUT', '/api/admin/screen', { mode: 'hidden' }));
  assert.equal(JSON.parse(await (await fetch(BASE + '/api/screen/state')).text()).screen.counts, undefined, 'hidden mode: no scores in snapshot');
  ok(await req('PUT', '/api/admin/screen', { mode: 'live' }));
  assert.ok(JSON.parse(await (await fetch(BASE + '/api/screen/state')).text()).screen.counts, 'live mode: scores in snapshot');
  ok(await req('PUT', '/api/admin/screen', { mode: 'reveal' }));
  ok(await req('PUT', '/api/admin/screen', { revealStep: 1 }));
  assert.equal((await req('GET', '/api/admin/state')).headers.get('cache-control'), 'private, no-cache');
  // through a Quick Tunnel hostname the stream sends one snapshot and ends (no held connection)
  const qtText = await new Promise((resolve, reject) => {
    const r0 = require('http').get(BASE + '/api/stream', { headers: { Host: 'abc-def.trycloudflare.com' }, timeout: 3000 }, (r) => {
      let t = ''; r.setEncoding('utf8'); r.on('data', (d) => { t += d; }); r.on('end', () => resolve(t));
    });
    r0.on('timeout', () => { r0.destroy(); reject(new Error('quick tunnel stream stayed open')); }).on('error', reject);
  });
  assert.match(qtText, /^retry: 5000\ndata: \{/, 'quick tunnel: snapshot then end');

  // admin can't lower maxVotes below existing picks
  assert.equal((await req('PUT', `/api/admin/topics/${t2.id}`, { maxVotes: 1 })).status, 409);

  // CSV
  const csv = await fetch(BASE + '/api/admin/results.csv', { headers: { cookie } });
  const raw = Buffer.from(await csv.arrayBuffer());
  assert.deepEqual([...raw.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'UTF-8 BOM for Excel');
  const body = raw.toString('utf8').slice(1);
  assert.ok(body.startsWith('"หัวข้อ"'));
  assert.equal(body.trim().split('\r\n').length, 1 + 5 + 6);
  console.log(body.split('\r\n').slice(0, 4).join('\n'));

  // persistence written
  await new Promise((r) => setTimeout(r, 400));
  const saved = JSON.parse(fs.readFileSync(path.join(DATA, 'db.json'), 'utf8'));
  assert.equal(Object.keys(saved.ballots[t1.id]).length, 201); // 200 cards + 1 from an emailed link

  /* ================= security checks (one per finding) ================= */

  // #6 headers on pages and API
  for (const u of ['/', '/admin', '/api/stream']) {
    const r = await fetch(BASE + u, { signal: AbortSignal.timeout(2000) }).catch(() => null);
    if (!r) continue;
    assert.match(r.headers.get('content-security-policy') || '', /script-src 'self'/, u);
    assert.equal(r.headers.get('x-frame-options'), 'DENY', u);
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff', u);
    r.body?.cancel().catch(() => {});
  }
  for (const f of ['index.html', 'admin.html', 'print.html', 'screen.html']) {
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
    assert.ok(!/<script>(?!<\/script>)|\son[a-z]+=/i.test(html), `${f}: no inline script (CSP)`);
  }

  // #7 QR always points at the event's own link
  const qrA = await (await fetch(BASE + '/api/qr.svg')).text();
  const qrB = await (await fetch(BASE + '/api/qr.svg?text=' + encodeURIComponent('https://evil.example/phish'))).text();
  assert.equal(qrA, qrB, 'text= is ignored');

  // #8 HTML pretending to be PNG is refused
  const fakePng = 'data:image/png;base64,' + Buffer.from('<html><script>alert(1)</script></html>').toString('base64');
  const up = await req('POST', `/api/admin/topics/${t2.id}/contestants`, { number: '99', name: 'ปลอม', photo: fakePng });
  assert.equal(up.status, 400, 'fake image refused');

  // big bodies are refused on public endpoints
  assert.equal((await req('POST', '/api/join', { code: 'x'.repeat(40000) })).status, 413);

  // CSRF: browser-marked cross-site state change refused
  assert.equal((await req('POST', '/api/admin/topics', { title: 'x' }, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);

  // #3 code guessing: wrong codes get throttled, a signed QR still gets in during the throttle
  let throttled = 0;
  for (let i = 0; i < 30; i++) if ((await req('POST', '/api/join', { code: 'WRONG' + (100 + i) })).status === 429) throttled++;
  assert.ok(throttled >= 9, `guessing throttled (${throttled}/30)`);
  const r429 = await req('POST', '/api/join', { code: codes[210].code });
  assert.equal(r429.status, 429, 'typed code also waits while throttled');
  assert.ok(Number(r429.headers.get('retry-after')) > 0);
  assert.equal((await req('POST', '/api/join', { code: codes[210].code, sig: 'wrong-signature' })).status, 429, 'bad signature does not bypass');
  // the card's QR carries ?c=CODE&s=SIG — that path is not blocked by the guess throttle
  const secret = JSON.parse(fs.readFileSync(path.join(DATA, 'db.json'), 'utf8')).secret;
  const sig = crypto.createHmac('sha256', secret).update('code:' + codes[210].code).digest('base64url').slice(0, 16);
  ok(await req('POST', '/api/join', { code: codes[210].code, sig }));

  // #9 trust proxy off by default: X-Forwarded-For can't dodge the limit
  assert.equal((await req('POST', '/api/join', { code: 'QQQQQQQQ' }, { 'X-Forwarded-For': '10.9.8.7' })).status, 429);

  // #4 admin login: brute force throttled
  let loginLimited = false;
  for (let i = 0; i < 8; i++) if ((await req('POST', '/api/admin/login', { password: 'guess' + i })).status === 429) loginLimited = true;
  assert.ok(loginLimited, 'login throttled');
  assert.equal((await req('POST', '/api/admin/login', { password: ADMIN_PW })).status, 429, 'even the right password waits while throttled');

  // #9 sessions are server-side and die when the password changes
  assert.equal((await req('GET', '/api/admin/state')).status, 200, 'existing admin session still works');
  const oldToken = cookie.split('=')[1];
  const dbFile = path.join(DATA, 'db.json');
  await restart({ ADMIN_PASSWORD: ADMIN_PW_NEXT, BREVO_API_KEY: '' }, () => {
    const d = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
    assert.ok(!JSON.stringify(d.adminSessions).includes(oldToken), 'session tokens stored hashed');
    d.codes.ABCDEF = { createdAt: new Date().toISOString() }; // a 6-letter card printed by the old version
    // guest photos as the old version kept them: one global switch, mode and target topic; an entry with no topic
    for (const t of d.topics) delete t.entries;
    // the target is a topic still open for voting: a closed topic takes no photos (closing switches them off)
    const target = d.topics.find((t) => t.status !== 'closed');
    assert.ok(target, 'a topic not closed for the migration test');
    Object.assign(d.event, { entriesOpen: true, entriesAuto: false, entriesTopicId: target.id });
    d.entries.push({ id: 'eold1', voterId: null, device: null, name: 'ก่อนแยกหัวข้อ', dept: 'CS', concept: 'ชุดเก่า', photo: null, status: 'pending', createdAt: new Date().toISOString() });
    fs.writeFileSync(dbFile, JSON.stringify(d));
  });
  assert.equal((await req('GET', '/api/admin/state')).status, 401, 'old session dropped after password change');

  // old 6-letter cards keep working, typed or from their old ?c= QR
  ok(await req('POST', '/api/join', { code: 'abcdef' }));
  ok(await req('POST', '/api/admin/login', { password: ADMIN_PW_NEXT }));
  // the old global photo settings moved onto the old target topic; every other topic is closed, "ขึ้นทันที"
  {
    const m = ok(await req('GET', '/api/admin/state'));
    const ti = m.topics.findIndex((t) => t.status !== 'closed');
    assert.deepEqual(m.topics[ti].entries, { open: true, mode: 'review' }, 'old target topic keeps its settings');
    assert.ok(m.topics.filter((t, i) => i !== ti).every((t) => t.entries.open === false && t.entries.mode === 'auto'), 'other topics start closed');
    assert.ok(!('entriesOpen' in m.event) && !('entriesTopicId' in m.event), 'global fields are gone');
    assert.equal((await req('POST', '/api/admin/entries/eold1/approve', {})).status, 400, 'an entry from before topics needs one picked');
    ok(await req('POST', '/api/admin/entries/eold1/approve', { topicId: m.topics[ti].id }));
    ok(await req('DELETE', '/api/admin/entries'));
    ok(await req('PUT', `/api/admin/topics/${m.topics[ti].id}`, { entries: { open: false, mode: 'auto' } }));
  }
  assert.ok(ok(await req('GET', '/api/admin/codes?qr=1')).codes[0].qr.startsWith('<svg'));

  // email settings removed: the list survives the restart, sending is refused with a clear reason
  st = ok(await req('GET', '/api/admin/state'));
  assert.equal(st.mail.configured, false); assert.equal(st.mail.total, 17);
  assert.match((await req('POST', '/api/admin/mail/send', { which: 'failed' })).data.error, /BREVO_API_KEY/);

  // favicon: every page links the BeNeat icon, and the files are served as images
  for (const u of ['/favicon.ico', '/apple-touch-icon.png', '/img/favicon-32.png', '/img/icon-192.png']) {
    const r = await fetch(BASE + u);
    assert.equal(r.status, 200, u);
    assert.match(r.headers.get('content-type') || '', /^image\//, u);
  }
  for (const page of ['/', '/vote', '/admin', '/screen', '/checkin', '/claim', '/print']) {
    const html = await (await fetch(BASE + page, { redirect: 'manual' })).text();
    if (html.startsWith('<!')) assert.ok(html.includes('href="/favicon.ico"'), `favicon on ${page}`);
  }
  await photoPageChecks();
  await entryEditChecks();
  await adminAllOrNothingChecks();
  await voterStreamChecks();
  await commonJsChecks();
  await topicRemarkChecks();
  await copyContestantChecks();
  await bonusChecks();
  await profileChecks();
  await deadlineChecks();
  await deskPageChecks();
  await closedChangeChecks();
  await introCheerChecks();
  await effectsWiringChecks();
  landingWordingChecks();
  await adminPageChecks();
  await votePageQaChecks();
  landingLayoutChecks();
  screenLegibilityChecks();
  await entryOwnerChecks(); // last: it uses some of the room-wide photo limit the checks above share
  console.log('ALL PASSED');
}

/* the voting page after the QA pass: live updates never rebuild a form the guest is typing in, an ended session
   says why on the join screen (the server answers 401 for it), another card's link on a joined phone is pointed out,
   and the claim page names the button the voting page really has (the browser parts are checked by reading the code) */
async function votePageQaChecks() {
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
  const vote = read('js/vote.js'), css = read('css/vote.css'), claim = read('js/claim.js');
  assert.match(vote, /if \(v\.name === 'join'\) \{ if \(\$\('#join-form'\)\?\.dataset\.mode !== S\.pub\.event\.accessMode\) renderJoin\(\); \}/, 'vote: a live update leaves the join form alone');
  assert.match(vote, /id="join-form" data-mode="\$\{mode\}"/, 'vote: the join form records its entry method');
  assert.match(vote, /if \(keepHead\) \$\('#app \.list-body'\)\.innerHTML = body;/, 'vote: an open nickname form is not rebuilt');
  assert.match(vote, /contains\(document\.activeElement\)\) \{ \/\* keep \*\/ \}/, 'vote: the profile form is not rebuilt while typing');
  assert.match(vote, /<input id="nick" class="input" maxlength="40"/, 'vote: nickname is at most 40 characters');
  assert.ok(vote.includes('เซสชันหมดอายุ เข้าร่วมใหม่ด้วยบัตรเดิม'), 'vote: an ended session says so');
  for (const re of [/if \(err\.status === 401\) return sessionLost\(\);/, /if \(e\.status === 401\) \{ sessionLost\(\); return ''; \}/, /return sessionLost\(\); \}/]) assert.match(vote, re, 'vote: 401 goes through sessionLost');
  assert.ok(vote.includes('เครื่องนี้เข้าร่วมด้วยบัตร'), 'vote: another card on a joined phone is pointed out');
  const btn = /<span>(ใช้รูปบัตรที่บันทึกไว้)<\/span>/.exec(vote);
  assert.ok(btn && claim.includes(`“${btn[1]}”`), 'claim: help text names the button on the voting page');
  assert.match(css, /\.trow \.ts \.dl b\.urgent \{ color: var\(--color-danger\); \}/, 'vote.css: the list countdown turns red');
  // the page's "session ended" path relies on these answers for a token the server no longer knows
  const gone = { 'X-Voter-Token': crypto.randomBytes(24).toString('base64url') };
  assert.equal((await req('GET', '/api/me', undefined, gone)).status, 401);
  assert.equal((await req('POST', '/api/vote', { topicId: 'x', picks: [] }, gone)).status, 401);
  assert.equal((await req('POST', '/api/cheer', { emoji: '👏' }, gone)).status, 401);
  assert.equal((await req('PUT', '/api/me/profile', { name: 'ก', dept: 'ข' }, gone)).status, 401);
}

/* ================= a guest keeps their costume entry when their session ends; bad uploads cost no tries ================= */
async function entryOwnerChecks() {
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const notPicture = 'data:image/png;base64,' + Buffer.from('this is not a picture at all').toString('base64');
  const dev = () => ({ 'X-Entry-Device': crypto.randomBytes(16).toString('hex') });
  const body = (b = {}) => ({ name: 'เจ้าของ', dept: 'CS', concept: 'ชุดเดิม', photo: png, ...b });
  const T = ok(await req('POST', '/api/admin/topics', { title: 'เจ้าของรูป', maxVotes: 1 }));
  ok(await req('POST', `/api/admin/topics/${T.id}/contestants`, { number: '1', name: 'ตั้งต้น' }));
  ok(await req('PUT', `/api/admin/topics/${T.id}`, { status: 'open', entries: { open: true, mode: 'review' } }));
  ok(await req('PUT', '/api/admin/event', { departments: [] }));
  // the room-wide limit (a few seconds) is shared with every check above: wait for it rather than fail. A per-guest
  // limit (minutes) is not waited for, so a refused upload that wrongly took a try still fails the check below.
  const roomy = async (send) => { let r = await send(); if (r.status === 429 && Number(r.headers.get('retry-after')) <= 6) { await new Promise((ok2) => setTimeout(ok2, Number(r.headers.get('retry-after')) * 1000 + 200)); r = await send(); } return r; };
  const post = (h, b) => roomy(() => req('POST', '/api/entries', { ...body(b), topicId: T.id }, h));
  const put = (id, h, b) => roomy(() => req('PUT', `/api/entries/${id}`, body(b), h));
  const mine = async (h) => ok(await req('GET', '/api/entries/mine', undefined, h)).entries;
  const join = async () => {
    ok(await req('POST', '/api/admin/codes', { count: 1 }));
    const code = ok(await req('GET', '/api/admin/codes')).codes.find((x) => !x.used).code;
    return { 'X-Voter-Token': ok(await req('POST', '/api/join', { code })).token };
  };

  // a joined guest sends from their phone; then the session ends ("ไม่ใช่คุณ?", reset, codes deleted, session cap)
  const DJ = dev(), HV = await join();
  const e = ok(await post({ ...HV, ...DJ })).entry;
  assert.deepEqual((await mine(DJ)).map((x) => x.id), [e.id], 'the same phone still sees its entry without the session');
  assert.equal((await post(DJ)).status, 409, 'no second entry in the same topic from that phone');
  assert.equal((await post({ ...(await join()), ...DJ })).status, 409, 'nor with a new session on that phone');
  ok(await put(e.id, DJ, { name: 'แก้หลังหลุด' }));
  assert.equal((await mine(HV))[0].name, 'แก้หลังหลุด', 'the voter session still owns it too');
  assert.equal((await put(e.id, dev())).status, 404, 'another phone still cannot edit');
  assert.ok(!JSON.stringify(ok(await req('GET', '/api/admin/state')).entries).includes(DJ['X-Entry-Device']), 'device key stays private');

  // a photo that is not a real picture is refused before it takes one of the guest's 3 tries
  const DL = dev();
  for (let i = 0; i < 4; i++) assert.equal((await post(DL, { photo: notPicture })).status, 400, 'not a picture');
  assert.equal((await post(DL, { photo: 'data:image/jpeg;base64,' + Buffer.alloc(1100 * 1024, 1).toString('base64') })).status, 400, 'over 1 MB');
  const e2 = ok(await post(DL)).entry; // still allowed: refused uploads cost nothing
  for (let i = 0; i < 4; i++) assert.equal((await put(e2.id, DL, { photo: notPicture })).status, 400, 'edit: not a picture');
  ok(await put(e2.id, DL, { name: 'แก้ได้' }));

  ok(await req('DELETE', '/api/admin/entries'));
  ok(await req('DELETE', `/api/admin/topics/${T.id}`));
  console.log('entries: owned by voter or phone after the session ends; refused uploads cost no tries');
}

/* ================= admin changes are all or nothing; long department names are refused ================= */
async function adminAllOrNothingChecks() {
  const ev = async () => ok(await req('GET', '/api/admin/state')).event;
  const before = await ev();
  let r = await req('PUT', '/api/admin/event', { name: 'ชื่อที่ไม่ควรติด', publicUrl: 'example.com' });
  assert.equal(r.status, 400, 'a link without http:// is refused');
  assert.equal((await ev()).name, before.name, 'the name is not changed by a refused request');
  const long = 'การตลาดและประชาสัมพันธ์องค์กร';
  r = await req('PUT', '/api/admin/event', { name: 'ชื่อที่ไม่ควรติด', departments: ['IT', long] });
  assert.equal(r.status, 400, 'a department name over 24 characters is refused, not cut');
  assert.match(r.data.error, /ชื่อแผนกยาวได้ไม่เกิน 24 ตัวอักษร/);
  assert.equal((await ev()).name, before.name);
  assert.deepEqual((await ev()).departments, before.departments, 'departments unchanged');
  ok(await req('PUT', '/api/admin/event', { departments: ['ก'.repeat(24)] }));
  assert.deepEqual((await ev()).departments, ['ก'.repeat(24)], '24 characters fit');
  assert.equal((await req('PUT', '/api/admin/event', { departments: ['ก'.repeat(25)] })).status, 400);
  ok(await req('PUT', '/api/admin/event', { departments: before.departments }));

  const T = ok(await req('POST', '/api/admin/topics', { title: 'เดิม', maxVotes: 1 }));
  const topic = async () => ok(await req('GET', '/api/admin/state')).topics.find((t) => t.id === T.id);
  assert.equal((await req('PUT', `/api/admin/topics/${T.id}`, { title: 'ใหม่', status: 'open' })).status, 400, 'no contestants: cannot open');
  assert.equal((await topic()).title, 'เดิม', 'the title is not changed by a refused request');
  ok(await req('POST', `/api/admin/topics/${T.id}/contestants`, { number: '1', name: 'หนึ่ง' }));
  assert.equal((await req('PUT', `/api/admin/topics/${T.id}`, { title: 'ใหม่', status: 'open', closeInMin: 0 })).status, 400, 'a deadline now is refused');
  let t = await topic();
  assert.deepEqual([t.title, t.status, t.closesAt || null], ['เดิม', 'draft', null], 'nothing applied');
  assert.equal((await req('PUT', `/api/admin/topics/${T.id}`, { maxVotes: 3, entries: { mode: 'nope' } })).status, 400);
  assert.equal((await topic()).maxVotes, 1, 'maxVotes not applied');
  ok(await req('PUT', `/api/admin/topics/${T.id}`, { status: 'open', closeInMin: 10 }));
  t = await topic();
  assert.equal(t.status, 'open'); assert.ok(t.closesAt > Date.now() + 9 * 60000, 'open with a deadline in one request');
  ok(await req('DELETE', `/api/admin/topics/${T.id}`));
  console.log('admin: event and topic changes are all or nothing; long departments refused');
}

/* ================= live updates: the server clock alone is not a change ================= */
async function voterStreamChecks() {
  const T = ok(await req('POST', '/api/admin/topics', { title: 'สตรีม', maxVotes: 1 }));
  const c = ok(await req('POST', `/api/admin/topics/${T.id}/contestants`, { number: '1', name: 'หนึ่ง' }));
  ok(await req('PUT', `/api/admin/topics/${T.id}`, { status: 'open' }));
  ok(await req('POST', '/api/admin/codes', { count: 1 }));
  const code = ok(await req('GET', '/api/admin/codes')).codes.find((x) => !x.used).code;
  const H = { 'X-Voter-Token': ok(await req('POST', '/api/join', { code })).token };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  await wait(600); // let earlier changes reach the stream first
  const ac = new AbortController();
  const res = await fetch(BASE + '/api/stream', { signal: ac.signal });
  const reader = res.body.getReader(); const dec = new TextDecoder();
  const msgs = []; let buf = '';
  const pump = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read(); if (done) return;
        buf += dec.decode(value, { stream: true });
        let i; while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i); buf = buf.slice(i + 2);
          if (/^event:/m.test(block)) continue; // pings
          const d = block.split('\n').find((l) => l.startsWith('data: '));
          if (d) msgs.push(JSON.parse(d.slice(6)));
        }
      }
    } catch { /* aborted */ }
  })();
  await wait(300);
  assert.equal(msgs.length, 1, 'first snapshot');
  ok(await req('POST', '/api/vote', { topicId: T.id, picks: [c.id] }, H)); // a change guests do not see
  await wait(1200);
  assert.equal(msgs.length, 1, 'nothing new for guests: no message (the clock alone is not a change)');
  ok(await req('PUT', `/api/admin/topics/${T.id}`, { title: 'สตรีมใหม่' }));
  await wait(900);
  assert.equal(msgs.length, 2, 'a real change is sent');
  assert.ok(Number.isFinite(msgs[1].now), 'with the server clock');
  ac.abort(); await pump;
  // two polls apart differ only in the clock
  const a = ok(await req('GET', '/api/state')); await wait(2100);
  const b = ok(await req('GET', '/api/state'));
  assert.notEqual(a.now, b.now);
  delete a.now; delete b.now;
  assert.deepEqual(a, b, 'polls differ only in now');
  ok(await req('DELETE', `/api/admin/topics/${T.id}`));
  console.log('voter stream: no message when only the clock moved');
}

/* ================= common.js in a stand-in browser: change detection and the audio context ================= */
function loadCommon(pathname, { autoplay } = {}) {
  const events = []; const timers = []; let made = 0;
  class AC { constructor() { made++; this.state = 'suspended'; } resume() { return Promise.resolve(); } createBuffer() { return {}; } createBufferSource() { return { connect() {}, start() {} }; } }
  const storage = { getItem: () => null, setItem() {}, removeItem() {} };
  const ctx = vm.createContext({
    console, location: { pathname, hostname: 'localhost' }, localStorage: storage, sessionStorage: storage,
    setTimeout: (fn) => { timers.push(fn); return timers.length; }, clearTimeout() {}, setInterval: () => 0,
    document: { hidden: false, addEventListener: (ev) => events.push(ev), querySelector: () => null, querySelectorAll: () => [] },
    window: { addEventListener() {}, AudioContext: AC },
    navigator: autoplay ? { getAutoplayPolicy: () => autoplay } : {},
    EventSource: class { close() {} addEventListener() {} },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'common.js'), 'utf8'), ctx);
  return { ctx, events, timers, made: () => made };
}
async function commonJsChecks() {
  // audio: control pages make no audio context and listen for no unlock taps; the big screen makes one at once
  const admin = loadCommon('/admin');
  assert.equal(admin.made(), 0, '/admin: no AudioContext');
  assert.ok(!admin.events.includes('touchend'), '/admin: no audio unlock listeners');
  assert.equal(loadCommon('/checkin').made(), 0, '/checkin: no AudioContext');
  assert.equal(loadCommon('/screen').made(), 1, '/screen: AudioContext made at once');
  const held = loadCommon('/screen', { autoplay: 'disallowed' });
  assert.equal(held.made(), 0, 'sound not allowed yet: wait for a tap');
  assert.ok(held.events.includes('touchend'), 'and listen for it');

  // liveStream: a poll that differs only in now corrects the clock but does not call onData (no redraw)
  const page = loadCommon('/vote');
  const replies = [{ a: 1, now: 1e12 }, { a: 1, now: 1e12 + 60000 }, { a: 2, now: 1e12 + 70000 }].map((x) => JSON.stringify(x));
  page.ctx.fetch = async () => ({ ok: true, text: async () => replies.shift() });
  const got = [];
  vm.runInContext('liveStream', page.ctx)('/api/stream', (d) => got.push(d), () => {});
  const settle = async () => { for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r)); };
  const nextPoll = async () => {
    const i = page.timers.findIndex((f) => f.name === 'poll');
    assert.ok(i >= 0, 'a poll is scheduled');
    page.timers.splice(i, 1)[0]();
    await settle();
  };
  await settle();
  const skew = () => vm.runInContext('serverSkew', page.ctx);
  assert.equal(got.length, 1, 'first snapshot delivered');
  const s1 = skew();
  await nextPoll();
  assert.equal(got.length, 1, 'only now changed: the page is not redrawn');
  assert.ok(Math.abs(skew() - s1 - 60000) < 1000, 'but the countdown clock is corrected');
  await nextPoll();
  assert.equal(got.length, 2, 'a real change is delivered');
  assert.equal(got[1].a, 2); assert.equal(got[1].now, 1e12 + 70000, 'pages still get now');
  console.log('common.js: clock-only polls skipped, audio context only where sound plays');
}

/* the cheer bar names the contestant on stage: number and name of the one the big screen shows, only during the
   intro, never the ones not yet introduced, and nothing else changes for hidden scores */
async function introCheerChecks() {
  const firstData = async (u) => {
    const c = new AbortController();
    const r = await fetch(BASE + u, { signal: c.signal });
    const rd = r.body.getReader(); let txt = '';
    while (!txt.includes('\n\n')) { const { value: v, done } = await rd.read(); if (done) break; txt += new TextDecoder().decode(v); }
    c.abort();
    return txt.split('data: ')[1].split('\n')[0];
  };
  const pubNow = async () => {
    const out = [];
    for (const u of ['/api/state', '/api/screen/state']) out.push([u, (await (await fetch(BASE + u)).json()).cheer.now]);
    for (const u of ['/api/stream', '/api/screen/stream']) out.push([u, JSON.parse(await firstData(u)).cheer.now]);
    return out;
  };
  const before = ok(await req('GET', '/api/admin/state')).screen;
  const t = ok(await req('POST', '/api/admin/topics', { title: 'เชียร์ใครอยู่', maxVotes: 1 }));
  const names = ['ปลาทูเปิดตัว', 'กุ้งรอคิว', 'หอยยังไม่ขึ้น'];
  const cs = [];
  for (let i = 0; i < 3; i++) cs.push(ok(await req('POST', `/api/admin/topics/${t.id}/contestants`, { number: String(i + 1), name: names[i] })));
  ok(await req('PUT', '/api/admin/screen', { topicId: t.id }));
  for (const [u, now] of await pubNow()) assert.equal(now, null, `${u}: nobody named outside the intro`);
  ok(await req('PUT', '/api/admin/screen', { mode: 'intro' }));
  for (const [u, now] of await pubNow()) assert.deepEqual(now, { number: '1', name: names[0] }, `${u}: the first contestant during the intro`);
  for (const u of ['/api/state', '/api/stream']) {
    const txt = u.endsWith('stream') ? await firstData(u) : await (await fetch(BASE + u)).text();
    assert.ok(!txt.includes(names[1]) && !txt.includes(names[2]), `${u}: contestants not yet introduced stay private`);
    assert.ok(!txt.includes(cs[0].id), `${u}: number and name only, no contestant id`);
  }
  ok(await req('PUT', '/api/admin/screen', { introIndex: 1 }));
  for (const [u, now] of await pubNow()) assert.deepEqual(now, { number: '2', name: names[1] }, `${u}: follows the screen`);
  assert.ok(!JSON.stringify(ok(await req('GET', '/api/state'))).includes(names[2]), 'the next one is still a surprise');
  // opening voting ends the intro: hidden scores again, nobody named, still no counts
  ok(await req('PUT', `/api/admin/topics/${t.id}`, { status: 'open' }));
  for (const [u, now] of await pubNow()) assert.equal(now, null, `${u}: nobody named after the intro`);
  for (const u of ['/api/state', '/api/screen/state']) {
    const txt = await (await fetch(BASE + u)).text();
    assert.ok(!/"(counts|bonus|bonusLabel|votes|total)"/.test(txt), `hidden mode: ${u} has no scores`);
  }
  ok(await req('PUT', '/api/admin/screen', { mode: 'live' }));
  assert.equal(ok(await req('GET', '/api/state')).cheer.now, null, 'live mode: nobody named');
  ok(await req('DELETE', `/api/admin/topics/${t.id}`));
  ok(await req('PUT', '/api/admin/screen', { topicId: before.topicId }));
}

/* the effects the redesign must keep wired: hidden-score shuffle with its music, the countdown sounds, the landing
   music and welcome card, the booth countdown and flash (the browser parts are checked by reading the page code) */
async function effectsWiringChecks() {
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
  const screen = read('js/screen.js'), screenCss = read('css/screen.css'), common = read('js/common.js');
  assert.match(screen, /shuffleT = setInterval\(shuffleCards, SHUFFLE_MS\)/, 'screen: hidden scores start the shuffle');
  assert.match(screen, /hype\(s\.mode === 'hidden' && !!topic && topic\.status === 'open'\)/, 'screen: draw() turns the shuffle on for hidden scores');
  assert.match(screen, /querySelector\('\.c-grid'\)/, 'screen: the shuffle finds the grid');
  assert.match(screen, /class="c-grid \$\{tags \? 'tags' : 'cards'\}/, 'screen: hidden() renders the grid the shuffle uses');
  assert.match(screen, /<div class="c-card">/, 'screen: hidden() renders the boxes the shuffle swaps');
  for (const f of ['function shuffleCards', 'function swapNodes', 'function clash', 'function soloHype', "'/sounds/avengers.mp3'", 'confetti()']) assert.ok(screen.includes(f), `screen: ${f}`);
  for (const k of ['clashFx', 'soloGlow', 'soloFx', 'fall', 'clockPulse', 'ch-rise', 'ch-slide']) assert.match(screenCss, new RegExp('@keyframes ' + k + '\\b'), `screen.css: @keyframes ${k}`);
  assert.match(common, /minute: '\/sounds\/iron-chep\.mp3', timeUp: '\/sounds\/time-up\.mp3'/, 'countdown clips');
  assert.ok(common.includes('finalMinute(); }') && common.includes('timeUp(d); }'), 'countdown sounds fire from checkDeadlines');
  for (const [f, re] of [['js/screen.js', /noteTopics\(data\.topics\)/], ['js/vote.js', /noteTopics\(data\.topics\)/], ['js/party.js', /noteTopics\(data\.topics\)/]]) assert.match(read(f), re, `${f}: feeds the countdown sounds`);
  for (const f of ['js/screen.js', 'js/vote.js', 'js/party.js']) assert.ok(/data-deadline|dataset\.deadline/.test(read(f)), `${f}: shows a countdown`);
  assert.match(read('js/party.js'), /Bgm\.enable\(\$\('#bgmBtn'\)\)/, 'landing: music button');
  assert.match(read('js/vote.js'), /Bgm\.enable\(\$\('#bgmBtn'\)\)/, 'vote: music button');
  const index = read('index.html');
  for (const id of ['bgmBtn', 'welcome', 'welcomeGo', 'shootNum', 'shootFlash', 'heroCountdown']) assert.ok(index.includes(`id="${id}"`), `index.html: #${id}`);
  assert.ok(read('vote.html').includes('id="bgmBtn"'), 'vote.html: #bgmBtn');
  for (const s of ['avengers.mp3', 'home-loop.mp3', 'iron-chep.mp3', 'time-up.mp3']) {
    const r = await fetch(BASE + '/sounds/' + s);
    assert.equal(r.status, 200, s); assert.match(r.headers.get('content-type') || '', /audio\//, s);
    await r.arrayBuffer();
  }
}

/* the landing page never tells guests where booth pictures are copied (the organisers' wish): no "Drive" in its
   Thai text, and the server's own error wording is not shown for a failed copy */
function landingWordingChecks() {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'party.js'), 'utf8')
    .split('\n').filter((l) => !/^\s*(\/\/|\/\*|\*)/.test(l)).join('\n'); // code only, not comments
  for (const [f, t] of [['index.html', html], ['party.js', js]]) assert.ok(!/Drive|ไดรฟ์/.test(t), `${f}: no mention of Drive for guests`);
}

/* big screen, desk and print legibility (QA of 2026-12-04): names shrink only down to a floor and are never cut by a
   fixed height; the tag and tie layouts stay wired; every text cheer moves at one speed; a closed topic shows no vote
   QR; the corner buttons sit in their own strip; printed cards use nothing below 7 pt (the browser parts are checked
   by reading the page code) */
function screenLegibilityChecks() {
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
  const js = read('js/screen.js'), css = read('css/screen.css'), html = read('screen.html');
  const floor = /const FLOOR_VH = (0\.\d+);/.exec(js);
  assert.ok(floor && Number(floor[1]) >= 0.016, 'screen: names have a floor of at least 1.6% of the height');
  for (const f of ['function fitOne', 'function layoutHidden', 'function layoutTies', 'function alignCards']) assert.ok(js.includes(f), `screen: ${f}`);
  assert.match(js, /function fitText[^}]*layoutHidden\(\); layoutTies\(\);/, 'screen: fitText lays out tags and ties first');
  assert.ok(!/\.fit\s*\{[^}]*anywhere/.test(css), 'screen: words in names are never split while they fit a line');
  for (const sel of ['.c-card .nm', '.t-name', '.pname', '.i-name', '.r-nm']) {
    const rule = new RegExp(sel.replace(/\./g, '\\.') + '\\s*\\{([^}]*)\\}').exec(css);
    assert.ok(rule && !/max-height|nowrap/.test(rule[1]), `screen.css: ${sel} is not cut by a fixed height or one line`);
  }
  assert.match(js, /speed = innerWidth \/ \d+;/, 'screen: text cheers share one speed');
  assert.match(js, /closed \? '' : qrPanel\(\)/, 'screen: hidden scores on a closed topic show no vote QR');
  assert.match(js, /closed \? '' : `<aside class="mq">/, 'screen: live on a closed topic shows no vote QR');
  assert.match(html, /<div class="corner-r">\s*<button id="snd"[\s\S]*<button id="fs"[^>]*>[^<]*<\/button>\s*<\/div>/, 'screen.html: sound and full-screen buttons share the corner strip');
  assert.match(css, /\.stage-in \{[^}]*margin: [^;]*max\(4vh, 56px\)/, 'screen.css: the frame leaves a strip for the corner buttons');
  const print = read('css/print.css');
  for (const m of print.matchAll(/font-size:\s*([\d.]+)pt/g)) assert.ok(Number(m[1]) >= 7, `print.css: ${m[1]}pt is under 7 pt`);
  assert.ok(!/\.ev\s*\{[^}]*nowrap/.test(print), 'print.css: the event name may take two lines');
}

/* admin page behaviour that has no API of its own (read from the page code): the typed confirm submits on Enter
   instead of cancelling, "ลบรหัส…" is off while card votes exist (server flag first, else a guess from counts the
   state carries), and departments longer than the server keeps are refused before saving */
async function adminPageChecks() {
  const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'admin.js'), 'utf8');
  assert.match(js, /<button type="button" value="cancel" class="btn">เก็บไว้<\/button>/, 'typed confirm: "เก็บไว้" is not the form\'s default button');
  assert.match(js, /if \(!okBtn\.disabled\) okBtn\.click\(\)/, 'typed confirm: Enter presses the red button once the word is typed');
  const src = js.slice(js.indexOf('function codesLocked'), js.indexOf('/** the red zone'));
  const codesLocked = new Function(src + '; return codesLocked;')();
  assert.equal(codesLocked({ codes: { locked: false, used: 3 }, ballotCount: 9 }), false, 'the server flag wins');
  assert.equal(codesLocked({ codes: { locked: true, used: 0 }, ballotCount: 0 }), true, 'the server flag wins');
  assert.equal(codesLocked({ codes: { used: 2 }, ballotCount: 4, desk: { handed: 0 } }), true, 'card used and votes exist');
  assert.equal(codesLocked({ codes: { used: 2 }, ballotCount: 0, desk: { handed: 0 } }), false, 'no votes: codes can go');
  const st = ok(await req('GET', '/api/admin/state'));
  for (const v of [st.ballotCount, st.codes.used, st.desk.handed]) assert.equal(typeof v, 'number', 'admin state carries the counts the page reads');
  assert.match(js, /data-act="del-codes" \$\{lockedCodes \? 'disabled/, '"ลบรหัส…" is disabled while locked');
  assert.ok(js.includes('ชื่อแผนกยาวได้ไม่เกิน ${DEPT_LEN} ตัวอักษร') && /const DEPT_LEN = 24;/.test(js), 'departments over 24 characters are refused on the page');
}

/* landing page layout guards from the QA pass: text sizes follow the browser's text-size setting, focused fields
   clear the sticky header, "บันทึกรูป" stays in reach on phones, and the camera's check mark does not stay up */
function landingLayoutChecks() {
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'party.css'), 'utf8');
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'party.js'), 'utf8');
  const pxFonts = css.match(/(?<![-\w])font(?:-size)?\s*:[^;}]*\d+(?:\.\d+)?px/g) || [];
  assert.deepEqual(pxFonts, [], 'party.css text sizes are in rem, not px');
  assert.match(css, /html\{scroll-padding-top:calc\(var\(--top-h\)/, 'focused fields scroll clear of the sticky header');
  assert.match(css, /html\.editing\{scroll-padding-top:/, '... and of the edit bar while editing');
  assert.match(css, /@media \(max-height:500px\) and \(orientation:landscape\)\{\n  \.top\{position:relative/, 'header scrolls away on a phone held sideways');
  assert.match(html, /<div class="res-save" id="resSave">\s*<button class="pbtn pri block save-btn" id="saveBtn"/, 'save button sits in the sticky row');
  assert.match(css, /\.res-save\{position:sticky;bottom:0/, 'save row sticks to the bottom on phones');
  assert.match(js, /shootNum\('✓', true\)[^\n]*\n\s*if \(!SH\.cancelled\) clearNum\(\)/, 'live camera: the check mark clears after each shot');
  assert.match(js, /setTimeout\(clearNum, \d+\)/, 'camera app: the check mark clears too');
  assert.ok(!/say\('ดาวน์โหลดรูปแล้ว/.test(js), 'download note goes in the banner, not a toast over the buttons');
}

main().then(() => { srv.kill(); process.exit(0); }, (e) => { console.error('FAILED:', e); srv.kill(); process.exit(1); });

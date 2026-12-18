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
async function rawReq(method, url, body, headers = {}, retried = false) {
  let r;
  try {
    r = await fetch(BASE + url, {
      method, headers: { 'Content-Type': 'application/json', cookie, ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (e) {
    // macOS keeps only 128 waiting connections per listening socket (kern.ipc.somaxconn), so a burst such as 200
    // joins at once can have a few connections reset before the server ever reads them. That is the test machine,
    // not the app: try such a request once more (a connection reset from the backlog was never read by the server).
    const code = e.cause?.code || e.code;
    if (!retried && code === 'ECONNRESET') return rawReq(method, url, body, headers, true);
    throw e;
  }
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
/* the admin's "clear the guest photo list" is refused while a topic takes photos (a guest whose photo is still a
   contestant could then send another): switch intake off around it, as the admin would, and back on after */
async function clearEntries() {
  const taking = ok(await req('GET', '/api/admin/state')).topics.filter((t) => t.entries.open);
  for (const t of taking) ok(await req('PUT', `/api/admin/topics/${t.id}`, { entries: { open: false } }));
  ok(await req('DELETE', '/api/admin/entries'));
  for (const t of taking) ok(await req('PUT', `/api/admin/topics/${t.id}`, { entries: { open: true } }));
}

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
  assert.deepEqual(pub.entries.topics, [{ id: topic.id, title: topic.title, auto: false, live: topic.status === 'open', guestVoting: topic.guestVoting !== false }], 'pages see only id, title, how photos show and whether guests vote');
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
  await clearEntries();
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
  await clearEntries();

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
  await clearEntries();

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
  assert.deepEqual(pub.entries.topics.find((t) => t.id === later.id), { id: later.id, title: later.title, auto: true, live: false, guestVoting: true });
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

  await clearEntries();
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
  const at = Date.now() + 6500.7;
  // the deadline is kept as set (never rounded up), and the wait below starts from what the server returned
  const closesAt = ok(await req('PUT', `/api/admin/topics/${t.id}`, { closesAt: at })).closesAt;
  assert.equal(closesAt, Math.floor(at), 'deadline not rounded to the second');
  let r = await req('GET', '/api/state'), pub = ok(r);
  assert.ok(Math.abs(Number(r.headers.get('x-server-now')) - Date.now()) < 3000, 'pages get the server clock');
  assert.equal(pub.topics.find((x) => x.id === t.id).closesAt, closesAt, 'pages get the closing time');
  const code = ok(await req('GET', '/api/admin/codes')).codes.find((x) => !x.used).code;
  const H = { 'X-Voter-Token': ok(await req('POST', '/api/join', { code })).token };
  ok(await req('POST', '/api/vote', { topicId: t.id, picks: [c.id] }, H));
  // same clock on both sides: a request made after closesAt must find the topic closed, however busy the machine is
  // (the server closes expired topics before answering any API request, not only on its timer)
  await new Promise((r) => setTimeout(r, Math.max(0, closesAt - Date.now()) + 30));
  r = await req('GET', '/api/state'); pub = ok(r);
  assert.ok(Number(r.headers.get('x-server-now')) >= closesAt, 'reply is from after the deadline');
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
  await clearEntries();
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
  // (apart from now, the server's clock at the moment each was sent, for the countdowns: a stream message carries it,
  // a snapshot sends it in the X-Server-Now header so an unchanged snapshot stays the same)
  const sameButNow = (a, b, msg) => {
    const x = JSON.parse(a), y = JSON.parse(b);
    assert.ok(x.now === undefined && Number.isFinite(y.now), msg + ': clock only in the stream message');
    delete y.now;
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
    assert.equal(r.headers.get('x-frame-options'), u === '/' ? 'SAMEORIGIN' : 'DENY', u); // see adminPreviewChecks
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
    await clearEntries();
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
  await qa2ServerChecks();
  landingQa2Checks();
  await adminQa2Checks();
  await voteQa2Checks();
  screenQa2Checks();
  await qa3ServerChecks();
  await voteQa3Checks();
  adminQa3Checks();
  landingQa3Checks();
  await manualBonusChecks();
  await guestVotingChecks();
  await voteNoteChecks();
  await entryNoteChecks();
  await cardZipChecks();
  await slackCardsChecks();
  screenQa3Checks();
  await landingBonusChecks();
  await voteQa4Checks();
  adminQa4Checks();
  screenQa4Checks();
  adminWideChecks();
  await revokeCardChecks();
  deskAndScreenTabChecks();
  await qa6GuestChecks();
  adminQa6Checks();
  qa6DocsChecks();
  await factoryResetChecks();
  await adminPreviewChecks();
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
  assert.ok(vote.includes('ออกจากระบบแล้ว กดเข้าร่วมอีกครั้งด้วยบัตรของคุณ'), 'vote: an ended session says so');
  for (const re of [/if \(err\.status === 401\) return sessionLost\(true\);/, /if \(e\.status === 401\) \{ sessionLost\(\); return ''; \}/, /return sessionLost\(\); \}/]) assert.match(vote, re, 'vote: 401 goes through sessionLost');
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

  await clearEntries();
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
  // two polls apart differ only in the clock (in the header)
  const ra = await req('GET', '/api/state'); await wait(2100);
  const rb = await req('GET', '/api/state');
  assert.ok(Number(rb.headers.get('x-server-now')) - Number(ra.headers.get('x-server-now')) >= 2000, 'each poll has its clock');
  assert.deepEqual(ok(ra), ok(rb), 'polls differ only in the clock');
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
  assert.match(screen, /hype\(s\.mode === 'hidden' && !!topic && topic\.status === 'open'[ )&]/, 'screen: draw() turns the shuffle on for hidden scores');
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
  // booth: a taken shot can be shot again before the sheet is done (tap its thumbnail, or "ถ่ายรูป N ใหม่"), on both camera paths
  assert.match(js, /for \(let k = nextSlot\(\); k >= 0; k = nextSlot\(\)\)/, 'live camera: shoots the next empty or chosen slot');
  assert.match(js, /else if \(nextSlot\(\) !== at\) done\('again'\)/, 'live camera: choosing another slot restarts the wait for it');
  assert.match(js, /SH\.k = nextSlot\(\);\n\s*if \(SH\.k < 0\)/, 'camera app: the next empty or chosen slot');
  assert.ok(html.includes('id="shootRedo"'), 'index.html: "ถ่ายรูป N ใหม่" button');
  assert.match(js, /setTimeout\(clearNum, \d+\)/, 'camera app: the check mark clears too');
  assert.ok(!/say\('ดาวน์โหลดรูปแล้ว/.test(js), 'download note goes in the banner, not a toast over the buttons');
}

main().then(() => { srv.kill(); process.exit(0); }, (e) => { console.error('FAILED:', e); srv.kill(); process.exit(1); });

/* ================= QA round 2 (server): copy chains, fresh clock, bad entry ids, live mode on drafts, deadlines on
   time for entry edits and streams, participant times in Thai time ================= */
async function qa2ServerChecks() {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  // E-2: a cached snapshot still carries the clock of the moment it is sent (pages correct their countdowns with it)
  for (const u of ['/api/state', '/api/screen/state']) {
    const clock = (r) => Number(r.headers.get('x-server-now'));
    const a = await req('GET', u); await wait(700);
    const t0 = Date.now(); const b = await req('GET', u); const t1 = Date.now();
    assert.ok(clock(b) >= t0 - 5 && clock(b) <= t1 + 5, `${u}: the clock is the time of this reply, not of the cached copy`);
    assert.ok(clock(b) - clock(a) >= 600, `${u}: the clock moves between polls`);
    assert.equal(a.headers.get('etag'), b.headers.get('etag'), `${u}: nothing changed, same ETag (a 304 for browsers)`);
    assert.equal(ok(b).now, undefined, `${u}: no clock in the cached body`);
  }
  // common.js: a poll takes the clock from the header, even when the body is unchanged (a 304 in a browser)
  const page = loadCommon('/vote');
  const polls = [[{ a: 1 }, 1e12], [{ a: 1 }, 1e12 + 60000]];
  page.ctx.fetch = async () => { const [body, at] = polls.shift(); return { ok: true, headers: { get: (h) => (h.toLowerCase() === 'x-server-now' ? String(at) : null) }, text: async () => JSON.stringify(body) }; };
  const got = [];
  vm.runInContext('liveStream', page.ctx)('/api/stream', (d) => got.push(d), () => {});
  const settle = async () => { for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r)); };
  await settle();
  assert.equal(got.length, 1); assert.equal(got[0].now, 1e12, 'the page gets the header clock as now');
  const skew = () => vm.runInContext('serverSkew', page.ctx);
  const s1 = skew();
  page.timers.splice(page.timers.findIndex((f) => f.name === 'poll'), 1)[0](); await settle();
  assert.equal(got.length, 1, 'unchanged: no redraw');
  assert.ok(Math.abs(skew() - s1 - 60000) < 1000, 'but the clock is corrected from the header');

  // E-3: a malformed entry id is a plain 404, not a server error
  for (const bad of ['%E0%A4%A', '%', '%zz']) {
    const r = await req('PUT', `/api/entries/${bad}`, { name: 'x' });
    assert.equal(r.status, 404, `bad id ${bad}`); assert.equal(r.data.error, 'ไม่พบรูปนี้ในรายการของคุณ');
  }

  // E-1: copies through any chain of topics are the same person
  const A = ok(await req('POST', '/api/admin/topics', { title: 'โซ่ A', maxVotes: 1 }));
  const a1 = ok(await req('POST', `/api/admin/topics/${A.id}/contestants`, { number: '1', name: 'ต้นฉบับ' }));
  const B = ok(await req('POST', '/api/admin/topics', { title: 'โซ่ B', maxVotes: 1 }));
  const C = ok(await req('POST', '/api/admin/topics', { title: 'โซ่ C', maxVotes: 1 }));
  const copy = (to, from, ids) => req('POST', `/api/admin/topics/${to.id}/contestants/copy`, { fromTopicId: from.id, contestantIds: ids });
  const inTopic = async (t) => ok(await req('GET', '/api/admin/state')).topics.find((x) => x.id === t.id).contestants;
  ok(await copy(B, A, [a1.id]));
  const b1 = (await inTopic(B))[0];
  ok(await copy(C, B, [b1.id]));
  const c1 = (await inTopic(C))[0];
  assert.equal((await copy(A, C, [c1.id])).status, 409, 'A→B→C→A: back where it started');
  const D = ok(await req('POST', '/api/admin/topics', { title: 'โซ่ D', maxVotes: 1 }));
  ok(await copy(D, C, [c1.id]));
  assert.equal((await copy(D, A, [a1.id])).status, 409, 'C→D then A→D: the original is already there');
  assert.equal((await copy(D, B, [b1.id])).status, 409, 'and so is the copy in B');
  assert.equal((await inTopic(D)).length, 1, 'one person in D');
  for (const t of [A, B, C, D]) ok(await req('DELETE', `/api/admin/topics/${t.id}`));
  await oldCopyChainCheck();

  // E-4: no live scores for a draft topic (its contestants are private outside the intro)
  const T = ok(await req('POST', '/api/admin/topics', { title: 'ร่างลับ', maxVotes: 1 }));
  const tc = ok(await req('POST', `/api/admin/topics/${T.id}/contestants`, { number: '1', name: 'ยังไม่เปิด' }));
  ok(await req('PUT', '/api/admin/screen', { topicId: T.id }));
  const live = await req('PUT', '/api/admin/screen', { mode: 'live' });
  assert.equal(live.status, 409, 'live mode refused on a draft'); assert.match(live.data.error, /เปิดโหวต/);
  const screenNow = async () => { const j = await (await fetch(BASE + '/api/screen/state')).text(); return { j, s: JSON.parse(j).screen }; };
  let sc = await screenNow();
  assert.ok(!sc.j.includes(tc.id) && sc.s.voters === undefined && !sc.s.counts, 'hidden mode on a draft: no ids, no voter count');
  ok(await req('PUT', `/api/admin/topics/${T.id}`, { status: 'open' }));
  ok(await req('PUT', '/api/admin/screen', { mode: 'live' }));
  sc = await screenNow();
  assert.ok(sc.s.counts && tc.id in sc.s.counts, 'live mode on an open topic has counts');
  const back = ok(await req('PUT', `/api/admin/topics/${T.id}`, { status: 'draft' }));
  assert.equal(back.status, 'draft');
  assert.equal(ok(await req('GET', '/api/admin/state')).screen.mode, 'hidden', 'back to draft: live scores stop');
  sc = await screenNow();
  assert.ok(!sc.j.includes(tc.id) && !sc.s.counts, 'back to draft: nothing about its contestants on the screen');
  ok(await req('PUT', '/api/admin/screen', { topicId: null }));
  ok(await req('DELETE', `/api/admin/topics/${T.id}`));

  // E-5: at the deadline an entry edit is refused at once, and streams hear of the close without any request
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const Dv = { 'X-Entry-Device': crypto.randomBytes(16).toString('hex') };
  const E = ok(await req('POST', '/api/admin/topics', { title: 'ปิดตรงเวลา', maxVotes: 1 }));
  ok(await req('POST', `/api/admin/topics/${E.id}/contestants`, { number: '1', name: 'ตั้งต้น' }));
  ok(await req('PUT', `/api/admin/topics/${E.id}`, { status: 'open', entries: { open: true, mode: 'auto' } }));
  ok(await req('PUT', '/api/admin/event', { departments: [] }));
  const roomy = async (send) => { let r = await send(); if (r.status === 429 && Number(r.headers.get('retry-after')) <= 6) { await wait(Number(r.headers.get('retry-after')) * 1000 + 200); r = await send(); } return r; };
  const entry = ok(await roomy(() => req('POST', '/api/entries', { name: 'ตรงเวลา', dept: 'CS', concept: 'ชุด', photo: png, topicId: E.id }, Dv))).entry;
  const closesAt = ok(await req('PUT', `/api/admin/topics/${E.id}`, { closesAt: Date.now() + 5300 })).closesAt;
  // a stream opened before the deadline gets the closed topic by itself (timer at the deadline, no request needed)
  const ac = new AbortController(); let closedSeenAt = 0;
  const pump = (async () => {
    try {
      const r = await fetch(BASE + '/api/stream', { signal: ac.signal });
      const rd = r.body.getReader(); let buf = '';
      for (;;) {
        const { value, done } = await rd.read(); if (done) break;
        buf += new TextDecoder().decode(value);
        let i; while ((i = buf.indexOf('\n\n')) >= 0) {
          const ev = buf.slice(0, i); buf = buf.slice(i + 2);
          const d = ev.split('\n').find((l) => l.startsWith('data: '));
          if (!d || ev.includes('event: ')) continue;
          const tp = JSON.parse(d.slice(6)).topics.find((x) => x.id === E.id);
          if (tp && tp.status === 'closed' && !closedSeenAt) closedSeenAt = Date.now();
        }
      }
    } catch { /* aborted */ }
  })();
  await wait(Math.max(0, closesAt - Date.now()) + 2500);
  ac.abort(); await pump;
  assert.ok(closedSeenAt >= closesAt, 'the stream says closed only after the deadline');
  assert.ok(closedSeenAt && closedSeenAt - closesAt < 2500, `the stream heard of the close on time (${closedSeenAt - closesAt} ms)`);
  // the same check for an entry edit, on a fresh deadline and without waiting for any timer tick
  ok(await req('PUT', `/api/admin/topics/${E.id}`, { status: 'open', entries: { open: true } }));
  const at2 = ok(await req('PUT', `/api/admin/topics/${E.id}`, { closesAt: Date.now() + 5200 })).closesAt;
  await wait(Math.max(0, at2 - Date.now()) + 30);
  const late = await req('PUT', `/api/entries/${entry.id}`, { name: 'สาย', dept: 'CS', concept: 'ชุด', photo: png }, Dv);
  assert.equal(late.status, 409, 'entry edit after the deadline refused'); assert.match(late.data.error, /ปิดโหวตแล้ว/);
  await clearEntries();
  ok(await req('DELETE', `/api/admin/topics/${E.id}`));

  // participants CSV: the time someone joined is Thai time, readable
  if (ok(await req('GET', '/api/state')).event.accessMode === 'code') {
    ok(await req('POST', '/api/admin/codes', { count: 1 }));
    const code = ok(await req('GET', '/api/admin/codes')).codes.find((x) => !x.used).code;
    ok(await req('POST', '/api/join', { code }));
  }
  const list = ok(await req('GET', '/api/admin/participants')).list;
  assert.ok(list.length, 'someone joined with a code');
  const csv = (await req('GET', '/api/admin/participants.csv')).data;
  const times = csv.split('\r\n').slice(1).map((l) => l.split(',')[3].replace(/"/g, ''));
  const thai = (iso) => new Date(new Date(iso).getTime() + 7 * 3600e3).toISOString().slice(0, 19).replace('T', ' ');
  assert.deepEqual(times, list.map((p) => thai(p.joinedAt)), 'CSV joined time in Thai time (UTC+7)');
  assert.ok(times.every((x) => /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(x)), 'as "YYYY-MM-DD HH:MM:SS"');
  console.log('QA round 2 (server): copy chains, fresh clock, bad entry id, no live drafts, deadlines on time, CSV times');
}

/* copies made by the old version stored only the contestant they came from: the chain is still followed. A second
   server on its own data folder, so the main one keeps running */
async function oldCopyChainCheck() {
  const port = PORT + 1000, base = `http://localhost:${port}`, dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cv-old-'));
  const pw = randomPw();
  const topic = (id, title, contestants) => ({ id, title, maxVotes: 1, status: 'draft', contestants });
  fs.writeFileSync(path.join(dir, 'db.json'), JSON.stringify({ topics: [
    topic('tA', 'A', [{ id: 'a1', number: '1', name: 'ต้นฉบับ', photo: null }]),
    topic('tB', 'B', [{ id: 'b1', number: '1', name: 'ต้นฉบับ', photo: null, copiedFrom: 'a1' }]),
    topic('tC', 'C', [{ id: 'c1', number: '1', name: 'ต้นฉบับ', photo: null, copiedFrom: 'b1' }]),
  ] }));
  const p = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: port, DATA_DIR: dir, ADMIN_PASSWORD: pw, TRUST_PROXY: '', HTTPS_PORT: '', ENV_FILE: path.join(dir, 'none.env'), BREVO_API_KEY: '', GDRIVE_KEY_FILE: '' },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  try {
    let up = false;
    for (let i = 0; i < 50 && !up; i++) { try { await fetch(base + '/'); up = true; } catch { await new Promise((r) => setTimeout(r, 100)); } }
    assert.ok(up, 'second server started');
    const login = await fetch(base + '/api/admin/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: pw }) });
    assert.equal(login.status, 200);
    const ck = login.headers.get('set-cookie').split(';')[0];
    const r = await fetch(base + '/api/admin/topics/tA/contestants/copy', { method: 'POST', headers: { 'Content-Type': 'application/json', cookie: ck }, body: JSON.stringify({ fromTopicId: 'tC', contestantIds: ['c1'] }) });
    assert.equal(r.status, 409, 'old data: C (copied from B, copied from A) back to A is a duplicate');
  } finally {
    await new Promise((r) => { p.once('exit', r); p.kill('SIGTERM'); });
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/* landing page after QA round 2: entry cards follow the admin's changes, 4K inner pages are scaled, the camera
   hint stays off the sheet, small phone text and truncation fixes */
function landingQa2Checks() {
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'party.css'), 'utf8');
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'party.js'), 'utf8');
  assert.match(js, /async function refreshMine\(\)/, 'own entries reload when the admin changes them');
  assert.match(js, /sig !== P\.mineSig[^\n]*refreshMine\(\)/, '... on a relevant change in the live state');
  assert.match(js, /setInterval\(\(\) => \{ if \(\(?P\.screen === 'contest'[^\n]*!document\.hidden[^\n]*refreshMine\(\); \}, 15000\)/, '... and with a gentle poll on the topic list');
  assert.match(css, /\.bh-logo\{font-size:clamp\(4rem,min\(11\.5vw,22vh\)/, 'hero wordmark follows the height on short wide screens');
  assert.match(css, /@media \(min-width:2400px\)\{body\.studio-screen \.top,body\.studio-screen main[^{]*\{zoom:1\.5\}/, '4K inner pages are scaled');
  assert.match(js, /currentCSSZoom/, '... and the preview size accounts for the zoom');
  for (const sel of ['.stage-note', '.flow .fn']) assert.ok(css.includes(sel + '{font-size:0.875rem}'), sel + ' is at least 14px');
  assert.match(css, /\.live-badge\{font-size:max\(0\.875rem,/, 'LIVE badge at least 14px');
  assert.match(html, /id="framesMore"/, 'frame row scroll hint can be hidden');
  assert.match(js, /\$\('#framesMore'\)\.hidden = f\.scrollWidth <= f\.clientWidth/, '... when nothing scrolls');
  assert.match(html, /<label for="fName">ชื่อ <span class="hint">\(ไม่เกิน 24 ตัว\)<\/span>/, 'name field says its limit');
  assert.match(css, /\.done-acts \.next \.bt\{white-space:normal;[^}]*-webkit-line-clamp:2/, '"ส่งอีกหัวข้อ" keeps two lines');
  assert.match(css, /\.tcard>\.pbtn:last-child\{margin-top:auto\}/, 'topic card buttons line up');
  assert.match(js, /function showNextActions\(\)/, 'after saving on a phone the next actions come into view');
  assert.match(css, /\.shoot-hint\{position:static;transform:none/, 'camera hint sits under the sheet, not over its stripe');
  assert.ok(!/Drive|Google/.test(html.replace(/<!--[\s\S]*?-->/g, '')), 'guest page never names Google Drive');
}


/* admin page after QA round 2: closed topics cannot take photos (switch disabled, the server agrees), reopening
   says intake is still off, a success clears old error banners, and the layout rules for short screens and desktops */
async function adminQa2Checks() {
  const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'admin.js'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'admin.css'), 'utf8');
  const T = ok(await req('POST', '/api/admin/topics', { title: 'ปิดแล้วรับรูปไม่ได้', maxVotes: 1 }));
  ok(await req('POST', `/api/admin/topics/${T.id}/contestants`, { number: '1', name: 'ตั้งต้น' }));
  ok(await req('PUT', `/api/admin/topics/${T.id}`, { status: 'open', entries: { open: true } }));
  ok(await req('PUT', `/api/admin/topics/${T.id}`, { status: 'closed' }));
  let st = ok(await req('GET', '/api/admin/state'));
  assert.equal(st.topics.find((t) => t.id === T.id).entries.open, false, 'closing a topic turns its intake off');
  assert.equal((await req('PUT', `/api/admin/topics/${T.id}`, { entries: { open: true } })).status, 409, 'no intake on a closed topic');
  ok(await req('PUT', `/api/admin/topics/${T.id}`, { status: 'open' }));
  st = ok(await req('GET', '/api/admin/state'));
  assert.equal(st.topics.find((t) => t.id === T.id).entries.open, false, 'reopening leaves intake off');
  ok(await req('DELETE', `/api/admin/topics/${T.id}`));
  assert.match(js, /const lockOff = t\.status === 'closed' && !on;/, 'the intake switch knows a closed topic');
  assert.match(js, /data-act="in-open"[^\n]*\$\{lockOff \? ` disabled aria-describedby="in-lock-/, '... and is disabled there, with a hint');
  assert.match(js, /reopen \? `เปิดโหวต “\$\{t\.title\}” อีกครั้งแล้ว · รับรูปจากแขกยังปิดอยู่/, 'reopening says intake is still off');
  assert.match(js, /const r = await fn\(\);\n[^\n]*\n\s*A\.errors = \{\};/, 'a success clears every error banner');
  assert.ok(!js.includes('(codes.locked)'), 'codesLocked names the server flag codes.deleteBlocked');
  assert.match(js, /const already = new Set\(t\.contestants\.map\(\(c\) => origin\(c\.id\)\)\);/, 'copy dialog compares by the original contestant');
  assert.match(js, /const has = already\.has\(origin\(c\.id\)\);/, '... for the source rows too');
  assert.match(js, /\['live', 'คะแนนสด', 'กราฟขยับตามโหวต', draft \? 'เปิดโหวตก่อน' : ''\]/, 'live step is blocked on a draft topic');
  assert.match(css, /@media \(max-height: 600px\) and \(max-width: 720px\), \(max-height: 500px\) \{\n\s*\.scr-grid, \.scr-pick \{ display: contents; \}\n\s*\.scr \.scr-prev \{ display: none; \}/, 'short screens: big-screen controls first, no preview');
  assert.match(css, /\.scr-ctl \{ order: -2; \}/, '... "ถัดไป" before the mode steps');
  assert.ok(!/\.msteps \{ grid-template-columns: minmax\(0, 1fr\); \}/.test(css), 'mode steps stay 2x2 on the narrowest phones');
  assert.match(css, /@media \(min-width: 900px\) \{\n\s*\.a-top > \.wrap \{ display: grid;/, 'desktop: the screen strip shares the title row');
  assert.match(css, /\.seg2 \{ container-type: inline-size; display: grid; grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/, 'seg buttons are equal halves');
  console.log('admin QA2: closed-topic intake, error banners, short-screen layout');
}



/* voting and claim pages after QA round 2 (browser parts checked by reading the code): the last minute shows by the
   send button, time's up says when a selection was not sent, short screens and large text get the compact layout,
   a card claimed "for another person" never replaces this phone's own card or sign-in, and a stored card whose code
   is gone is found through the answers the server gives (checked here) */
async function voteQa2Checks() {
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
  const vote = read('js/vote.js'), css = read('css/vote.css'), claim = read('js/claim.js'), claimCss = read('css/claim.css'), buddy = read('js/buddy.js');
  assert.match(vote, /<p class="bar-dl" data-at="\$\{t\.closesAt\}"/, 'vote: the bar carries the deadline');
  assert.match(vote, /function tickBarDeadline\(\)[^]*?> 60000/, 'vote: ... shown in the last minute only');
  assert.ok(vote.includes('ที่เลือกไว้ยังไม่ได้ส่ง') && vote.includes('ที่เปลี่ยนไว้ยังไม่ได้บันทึก'), 'vote: time up names an unsent selection');
  assert.match(vote, /classList\.toggle\('compact', innerHeight \* 16 \/ rem \/ zoom <= 600\)/, 'vote: compact layout for short screens and large text');
  assert.match(css, /html\.compact \.topbar \{ position: relative; \}/, 'vote.css: the top bar scrolls away on short screens');
  assert.match(css, /\.dock-st \{ position: absolute;/, 'vote.css: the cheer status floats, the bar keeps its height');
  for (const [name, c] of [['vote.css', css], ['claim.css', claimCss]]) assert.match(c, /@media \(max-width: 639px\), \(max-height: 500px\)/, `${name}: phone text sizes in landscape too`);
  assert.match(claim, /if \(forOther\) return renderOther\(card\);\n\s*keep\(card\);\n\s*try \{ localStorage\.setItem\(TOKEN_KEY, r\.token\)/, 'claim: a card for someone else is not stored and keeps this phone signed in');
  const other = claim.slice(claim.indexOf('function renderOther'), claim.indexOf('function renderCard'));
  assert.ok(other.length > 100 && !/keep\(|setItem\(/.test(other), 'claim: the other card view writes nothing to storage');
  assert.match(vote, /function cardGone\(card, e\) \{\n\s*if \(!\(e\.status === 410 \|\| \(e\.status === 404 && card\.sig\)\)\) return '';/, 'vote: a cancelled card is named and forgotten');
  assert.match(buddy, /if \(!hearts && covers\(wrap, slot, b\)\)/, 'buddy: its own lines never cover the step chip');
  // the server answers these pages rely on
  const before = ok(await req('GET', '/api/admin/state')).event.accessMode;
  ok(await req('PUT', '/api/admin/event', { accessMode: 'code' }));
  ok(await req('POST', '/api/admin/desk', { skip: true }));
  await new Promise((r) => setTimeout(r, 400)); // the ticket reaches db.json after the save delay
  const t = JSON.parse(fs.readFileSync(path.join(DATA, 'db.json'), 'utf8')).desk.ticket.t;
  const card = ok(await req('POST', '/api/desk/claim', { t }));
  const me = ok(await req('GET', '/api/me', undefined, { 'X-Voter-Token': card.token }));
  const key = (c) => String(c).toUpperCase().replace(/[^A-Z0-9]/g, '');
  assert.equal(key(me.label), key(card.code), 'claim: /api/me names the claimed card (shown with a dash on the card)');
  const u = new URL(card.link);
  assert.ok(u.searchParams.get('c') && u.searchParams.get('s'), 'claim: the card link carries its code and signature');
  const gone = await req('POST', '/api/join', { code: 'ZZZZ9999', sig: u.searchParams.get('s') });
  assert.equal(gone.status, 404, 'a signed link whose code does not exist answers 404 (the page says the card was cancelled)');
  ok(await req('PUT', '/api/admin/event', { accessMode: before }));
}

/* big screen QA round 2 (read from the page code): reduced motion must not stop names fitting (base.css gives every
   property a .01ms transition there); a word breaks only at the floor; long words never widen their column; tie
   widths are measured unrounded and 2nd/3rd never get a bigger picture than 1st; the live page header uses the places
   the rows show; confetti never carries into the next view; the lobby folds extra topics; 2-3 people in live put the
   cards side by side; tag chips and departments keep a readable size; the desk QR uses the height it has */
function screenQa2Checks() {
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
  const js = read('js/screen.js'), css = read('css/screen.css'), desk = read('css/checkin.css');
  const reduce = /@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/.exec(css);
  assert.ok(reduce && /body\.stage \*[^{]*\{ transition: none !important; \}/.test(reduce[1]), 'screen.css: no transitions on the big screen with reduced motion');
  assert.match(css, /\.fit \{ overflow-wrap: normal; min-width: 0; \}/, 'screen.css: names measure whole words first');
  assert.match(css, /\.fit\.brk \{ overflow-wrap: anywhere; \}/, 'screen.css: a word may break only with .brk');
  assert.match(js, /if \(!fits\(floor\)\) \{[^}]*if \(wide\) el\.classList\.add\('brk'\);\s*if \(!wide \|\| !fits\(floor\)\) \{[\s\S]{0,300}?el\.classList\.add\('clamp'\)/, 'screen: .brk only at the floor for a word wider than the line, "…" only after that');
  for (const sel of ['.person', '.c-txt', '.c-grid.cards .c-card', '.t-card']) {
    const rule = new RegExp('(?:^|\\n)' + sel.replace(/\./g, '\\.') + ' \\{([^}]*)\\}').exec(css);
    assert.ok(rule && /grid-template-columns: minmax\(0, 1fr\)/.test(rule[1]), `screen.css: ${sel} has a column a long word cannot widen`);
  }
  const ties = js.slice(js.indexOf('function layoutTies'), js.indexOf('/* ---------- cheers'));
  assert.ok(ties.length > 100 && !/clientWidth|clientHeight/.test(ties), 'screen: tie widths are not the rounded clientWidth');
  assert.match(ties, /Math\.floor\(best\.cellW\) - 1/, 'screen: each tied person is a pixel under its share');
  assert.match(ties, /Math\.min\(best\.picW, cap\)/, 'screen: tied pictures are capped by first place');
  assert.match(css, /\.pd-pic \{[^}]*width: min\(10vw, 22vh, var\(--cap, 100vw\)[,)]/, 'screen.css: 2nd/3rd picture capped by first place');
  assert.match(js, /--w1:\$\{weight\(1\)\}fr/, 'screen: a step with a tie gets a wider column');
  assert.match(js, /const first = placed\.length && placed\[0\]\.place, last = placed\.length && placed\[placed\.length - 1\]\.place;/, "screen: live page header uses the rows' places");
  assert.match(js, /else if \(!\(s\.mode === 'reveal' && s\.revealStep === 3\)\) stopConfetti\(\);/, 'screen: confetti stops when the view changes');
  assert.match(js, /alignCards\(\); fitLobby\(\);/, 'screen: the lobby folds extra topics');
  assert.match(js, /const topOnly = \(\) => !phoneMq\.matches && liveList\.length >= 2 && liveList\.length <= TOP_ONLY;/, 'screen: 2-5 people in live stand side by side');
  assert.match(css, /\.c-grid\.tags \.chip \{ font-size: max\(\.72em, 12px\);/, 'screen.css: tag chips never under 12 px');
  assert.match(css, /\.c-grid\.tags \.nm-d \{ font-size: max\(\.78em, min\(1em, 1\.8vh\)\); \}/, 'screen.css: departments keep the name floor');
  assert.match(js, /if \(phoneMq\.matches && ph && ph\.width\) \{/, 'screen: phone emoji rise beside the photo');
  assert.match(desk, /\.d-qr \{ width: min\(max\(44vh, 100vh - 330px\), 42vw, 560px\);/, 'checkin.css: the QR uses the height it has');
}

/* QA round 3, server: malformed %-escapes are a Thai 404 (never a 500 with a stack trace), unknown pages get a Thai
   page with the way back while unknown API paths stay JSON, the results CSV is named in Thai time, the guest photo
   list cannot be cleared while a topic takes photos, toasts stay up long enough to read, and a hidden tab lets go
   of its live stream after 30 s (not on the big screen or the desk) */
async function qa3ServerChecks() {
  // L-1: bad escapes on public and admin routes
  for (const u of ['/api/mail-qr/%ZZ.png', '/api/mail-qr/%E0%A4%A.png?s=x', '/api/admin/topics/%ZZ', '/api/admin/topics/%/contestants']) {
    for (const m of ['GET', 'PUT', 'DELETE']) {
      const r = await req(m, u, m === 'PUT' ? {} : undefined);
      if (r.status === 404 && typeof r.data === 'object') { assert.equal(r.data.error, 'ไม่พบข้อมูลนี้', `${m} ${u}`); continue; }
      assert.ok(r.status !== 500 && !/URIError/.test(JSON.stringify(r.data)), `${m} ${u}: ${r.status} ${JSON.stringify(r.data)}`);
    }
  }
  const pub = await req('GET', '/api/mail-qr/%ZZ.png');
  assert.equal(pub.status, 404); assert.equal(pub.data.error, 'ไม่พบข้อมูลนี้', 'public mail-qr: Thai 404');
  const T0 = ok(await req('POST', '/api/admin/topics', { title: 'qa3 escape', maxVotes: 1 }));
  for (const u of [`/api/admin/topics/${T0.id}/contestants/%ZZ`, `/api/admin/entries/%E0%A4%A/approve`]) {
    for (const m of ['PUT', 'DELETE', 'POST']) {
      const r = await req(m, u, m === 'DELETE' ? undefined : {});
      assert.notEqual(r.status, 500, `${m} ${u}`);
    }
  }
  ok(await req('DELETE', `/api/admin/topics/${T0.id}`));
  // L-3: unknown pages → Thai HTML 404 with links to / and /vote; unknown API → JSON; a bad escape in a page path too
  for (const u of ['/nope', '/vote/extra', '/%ZZ', '/js/%E0%A4%A.js']) {
    const r = await fetch(BASE + u);
    const html = await r.text();
    assert.equal(r.status, 404, u);
    assert.match(r.headers.get('content-type'), /text\/html/, `${u}: an HTML page`);
    assert.ok(html.includes('ไม่พบหน้านี้') && html.includes('href="/vote"') && html.includes('href="/"'), `${u}: Thai page with the way back`);
    assert.ok(!/Cannot GET|URIError/.test(html), `${u}: no Express text`);
    assert.ok(r.headers.get('content-security-policy'), `${u}: security headers still set`);
  }
  const api404 = await req('GET', '/api/nope');
  assert.equal(api404.status, 404); assert.equal(api404.data.error, 'ไม่พบ API นี้', 'API 404 stays JSON');
  assert.equal((await fetch(BASE + '/vote')).status, 200, 'real pages unaffected');
  // L-2: results CSV filename in Thai time (UTC+7)
  const before = Date.now();
  const csv = await fetch(BASE + '/api/admin/results.csv', { headers: { cookie } });
  await csv.text();
  const name = /vote-results-(\d{12})\.csv/.exec(csv.headers.get('content-disposition'))[1];
  const stamps = [before, Date.now()].map((t) => new Date(t + 7 * 3600 * 1000).toISOString().slice(0, 16).replace(/[-:T]/g, ''));
  assert.ok(stamps.includes(name), `results.csv named in Thai time: ${name} vs ${stamps}`);

  // admin note: clearing the guest photo list is refused while a topic takes photos
  const T = ok(await req('POST', '/api/admin/topics', { title: 'qa3 รับรูป', maxVotes: 1 }));
  ok(await req('POST', `/api/admin/topics/${T.id}/contestants`, { number: '1', name: 'qa3' }));
  ok(await req('PUT', `/api/admin/topics/${T.id}`, { status: 'open', entries: { open: true, mode: 'auto' } }));
  const refused = await req('DELETE', '/api/admin/entries');
  assert.equal(refused.status, 409, 'clearing refused while photos are taken');
  assert.ok(refused.data.error.includes('qa3 รับรูป') && refused.data.error.includes('ปิดรับรูป'), 'Thai message names the topic');
  ok(await req('PUT', `/api/admin/topics/${T.id}`, { entries: { open: false } }));
  ok(await req('DELETE', '/api/admin/entries'));
  ok(await req('PUT', `/api/admin/topics/${T.id}`, { status: 'closed' }));
  ok(await req('DELETE', '/api/admin/entries')); // after the event: every topic closed, clearing works
  ok(await req('DELETE', `/api/admin/topics/${T.id}`));

  // L5: toast time scales with the message
  const c = loadCommon('/vote');
  const ms = (m) => vm.runInContext('toastMs', c.ctx)(m);
  assert.equal(ms('บันทึกแล้ว'), 2500, 'short toast: 2.5 s');
  assert.equal(ms('x'.repeat(100)), 6000, '100 characters: 6 s');
  assert.equal(ms('x'.repeat(400)), 8000, 'capped at 8 s');

  // L6: liveStream closes its stream after 30 s hidden and reopens with a fresh poll when shown
  function streamPage(pathname, opts) {
    const timers = new Map(); let seq = 0; const listeners = {}; const streams = []; let polls = 0;
    class ES { constructor(u) { this.url = u; this.closed = false; this.readyState = 0; streams.push(this); } close() { this.closed = true; } addEventListener() {} }
    ES.OPEN = 1;
    const doc = { hidden: false, addEventListener: (ev, fn) => { (listeners[ev] = listeners[ev] || []).push(fn); }, querySelector: () => null, querySelectorAll: () => [] };
    const storage = { getItem: () => null, setItem() {}, removeItem() {} };
    const ctx = vm.createContext({
      console, location: { pathname, hostname: 'localhost' }, localStorage: storage, sessionStorage: storage,
      setTimeout: (fn, delay) => { timers.set(++seq, { fn, delay }); return seq; }, clearTimeout: (id) => timers.delete(id), setInterval: () => 0,
      document: doc, window: { addEventListener() {} }, navigator: {}, EventSource: ES,
      fetch: async () => { polls++; return { ok: true, headers: { get: (h) => (h.toLowerCase() === 'x-server-now' ? String(Date.now()) : null) }, text: async () => JSON.stringify({ a: polls }) }; },
    });
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'common.js'), 'utf8'), ctx);
    const got = [];
    vm.runInContext('liveStream', ctx)('/api/stream', (d) => got.push(d), () => {}, opts);
    const fire = (pred) => { for (const [id, t] of timers) if (pred(t)) { timers.delete(id); t.fn(); return true; } return false; };
    const setHidden = (h) => { doc.hidden = h; for (const fn of listeners.visibilitychange || []) fn(); };
    return { streams, got, timers, fire, setHidden, polls: () => polls };
  }
  const settle = async () => { for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r)); };
  const p = streamPage('/vote');
  await settle();
  const first = p.streams[0];
  first.readyState = 1; first.onmessage({ data: JSON.stringify({ a: 0, now: Date.now() }) }); // stream delivering
  p.setHidden(true);
  assert.ok(!first.closed, 'a short hide keeps the stream');
  assert.ok(p.fire((t) => t.delay === 30000), 'a 30 s hidden timer is set');
  assert.ok(first.closed, 'after 30 s hidden the stream is closed');
  assert.ok(![...p.timers.values()].some((t) => t.fn.name === 'openStream' || t.fn.name === 'poll'), 'nothing reopens it while hidden');
  const pollsBefore = p.polls();
  p.setHidden(false); await settle();
  assert.equal(p.polls(), pollsBefore + 1, 'shown again: the state is read at once');
  assert.equal(p.streams.length, 2, 'and a new stream is opened'); assert.ok(!p.streams[1].closed);
  // shown again within 30 s: the timer is cancelled, nothing closes
  p.setHidden(true); p.setHidden(false);
  assert.ok(![...p.timers.values()].some((t) => t.delay === 30000), 'hide then show cancels the timer');
  assert.ok(!p.streams[1].closed);
  // the big screen and the desk stay connected; an explicit option wins either way
  for (const [pathname, opts, keep] of [['/screen', undefined, true], ['/checkin', undefined, true], ['/vote', { alwaysOn: true }, true], ['/screen', { alwaysOn: false }, false]]) {
    const q = streamPage(pathname, opts); await settle();
    q.setHidden(true);
    assert.equal([...q.timers.values()].some((t) => t.delay === 30000), !keep, `${pathname} ${JSON.stringify(opts)}: ${keep ? 'stays connected' : 'closes when hidden'}`);
  }
  console.log('qa3 server: bad escapes → Thai 404, Thai 404 page, CSV in Thai time, photo list kept while taking photos, toast time, hidden tabs let go of the stream');
}


/* voting and claim pages after QA round 3 (browser parts checked by reading the code): a phone already signed in
   without a stored card is never switched to a new desk card silently (the server answer it relies on is checked
   here); a used desk ticket offers no more claims and its page leads back to the guest's own card; /vote scales up
   on 4K screens and its bottom bar keeps the list's width on desktop */
async function voteQa3Checks() {
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
  const claim = read('js/claim.js'), css = read('css/vote.css');
  const start = claim.slice(claim.indexOf('async function startClaim'), claim.indexOf('const have = stored();\nif (have)'));
  assert.match(start, /api\('GET', '\/api\/me', undefined, \{ 'X-Voter-Token': token \}\)/, 'claim: a ticket on a phone with a sign-in checks /api/me first');
  assert.match(start, /if \(joinedMe\) renderJoined\(\); else renderStart\(\);/, 'claim: ... and shows who is signed in');
  assert.match(claim, /else if \(ticket\) \{ startClaim\(\);/, 'claim: the start view waits for that check');
  const joined = claim.slice(claim.indexOf('function renderJoined'), claim.indexOf('function backToMine'));
  assert.match(joined, /\$\('#claim'\)\.addEventListener\('click', \(e\) => busy\(e\.currentTarget, \(\) => claim\(true\)\)\)/, 'claim: the main action there claims for someone else');
  assert.match(joined, /\$\('#switch-go'\)\.addEventListener\('click', \(e\) => busy\(e\.currentTarget, \(\) => claim\(false\)\)\)/, 'claim: switching this phone needs the confirm button');
  assert.ok(!/claim\(false\)/.test(joined.slice(0, joined.indexOf("$('#switch-go')"))), 'claim: nothing else there switches the phone');
  assert.match(claim, /ticketUsed = true;\n/, 'claim: a claimed ticket is marked used');
  assert.match(claim, /if \(e\.status === 410\) \{ ticketUsed = true;/, 'claim: ... and so is a refused one');
  assert.match(claim, /\$\{ticket && !fresh && !ticketUsed \? `<button[^`]*id="again"/, 'claim: "for someone else" is gone once the ticket is used');
  const expired = claim.slice(claim.indexOf('function renderExpired'), claim.indexOf('let ticketUsed'));
  assert.match(expired, /const mine = mineBtn\(/, 'claim: the used-QR page leads back to the own card');
  assert.match(expired, /\$\{mine \? mine : '<p class="c-paper">/, 'claim: ... instead of the ask-staff line');
  assert.match(css, /@media \(min-width: 2400px\) \{ \.topbar, #offline, main\.wrap, \.vote-bar, \.cheer-dock \{ zoom: 1\.5; \} \}/, 'vote.css: 1.5x on large screens');
  assert.match(css, /@media \(min-width: 3400px\) \{ \.topbar, #offline, main\.wrap, \.vote-bar, \.cheer-dock \{ zoom: 2; \} \}/, 'vote.css: 2x on 4K');
  const desk = /@media \(min-width: 800px\) and \(min-height: 501px\) \{([^]*?)\n\}/.exec(css);
  assert.ok(desk && !/max-width: 760px/.test(desk[1]), 'vote.css: the desktop bar keeps the list width');
  // the server answer the claim page relies on: a phone's own session names its card, a dead one answers 401
  const before = ok(await req('GET', '/api/admin/state')).event.accessMode;
  ok(await req('PUT', '/api/admin/event', { accessMode: 'code' }));
  const had = new Set(ok(await req('GET', '/api/admin/codes')).codes.map((c) => c.code));
  ok(await req('POST', '/api/admin/codes', { count: 1 }));
  const code = ok(await req('GET', '/api/admin/codes')).codes.find((c) => !had.has(c.code)).code;
  const mine = ok(await req('POST', '/api/join', { code }));
  const me = ok(await req('GET', '/api/me', undefined, { 'X-Voter-Token': mine.token }));
  assert.equal(String(me.label).toUpperCase(), String(code).toUpperCase(), 'claim: /api/me gives the signed-in card for the notice');
  assert.equal((await req('GET', '/api/me', undefined, { 'X-Voter-Token': 'x'.repeat(40) })).status, 401, 'claim: no session answers 401 (plain start)');
  ok(await req('PUT', '/api/admin/event', { accessMode: before }));
}

/* admin QA round 3 (read from the page code): a re-render of the open new-topic box does not move focus (only a real
   open does, without scrolling); a re-render keeps keyboard focus on the same control; the ⋯ menu gives focus back to
   its button before the item runs, and a deleted row hands it to "+ เพิ่ม"; a saved dialog clears old error banners;
   results on phones keep "โหวต" beside the number; very short screens put the topic picker under the intro controls */
function adminQa3Checks() {
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
  const js = read('js/admin.js'), css = read('css/admin.css');
  assert.match(js, /if \(nt\.open\) A\.newTopicOpen = true;\s*nt\.addEventListener\('toggle', \(\) => \{\s*const was = A\.newTopicOpen;\s*A\.newTopicOpen = nt\.open;\s*if \(nt\.open && !was\) nt\.querySelector\('input'\)\?\.focus\(\{ preventScroll: true \}\);/, 'admin: only a real open of the new-topic box moves focus, without scrolling');
  assert.doesNotMatch(js, /if \(nt\.open\) nt\.querySelector\('input'\)\?\.focus\(\);/, 'admin: the old focus-on-every-toggle is gone');
  assert.match(js, /const back = focusKey\(main\);[\s\S]*?if \(back && document\.activeElement === document\.body\) main\.querySelector\(back\)\?\.focus\(\{ preventScroll: true \}\);/, 'admin: a re-render keeps keyboard focus');
  assert.match(js, /done\(true\); it\.run\(\);/, 'admin: the ⋯ menu returns focus to its button before the item runs');
  assert.match(js, /\(sel\('c-menu'\) \|\| sel\('add-c'\)\)\?\.focus/, 'admin: after a delete focus goes to "+ เพิ่ม"');
  assert.match(js, /await onSave\(form\); A\.errors = \{\}; A\.pending = true; dlg\.close\(\);/, 'admin: a saved dialog clears old error banners');
  assert.match(js, /<li class="rk\$\{top\}\$\{r\.bonus \? '' : ' nb'\}">/, 'admin: result rows without special points are marked');
  assert.match(css, /\.rk\.nb \.rk-sc \{ display: flex;[^}]*grid-column: 3; grid-row: 1;/, 'admin.css: "โหวต" sits beside the number on phones');
  assert.match(css, /@media \(max-height: 360px\) \{\s*\.scr-pick \.field \{ order: 1; \}\s*\.ic-dots \{ display: none; \}/, 'admin.css: 568x320 keeps "ถัดไป" above the tab bar');
  assert.match(js, /ใช้หลังจบงาน ต้องปิดรับรูปทุกหัวข้อก่อน/, 'admin: clearing guest entries says it is for after the event');
}

/* landing QA round 3 (read from the page code): an edit that the admin ends (topic closed, waiting photo rejected)
   leaves the form, and the 15 s check runs while editing; the camera controls follow the 4K zoom; the hero button's
   English line never spills sideways; focus rings on the light pages use the deep teal */
function landingQa3Checks() {
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
  const js = read('js/party.js'), css = read('css/party.css');
  const form = js.slice(js.indexOf('function renderContestForm'), js.indexOf('function renderContestForm') + 1200);
  assert.match(form, /if \(ed && !ed\.edit && !P\.submitting\) \{[\s\S]*?endEdit\(\);[\s\S]*?return goScreen\('contest', false\);/, 'landing: an entry that can no longer change ends the edit');
  for (const t of ['หัวข้อนี้ปิดโหวตแล้ว แก้ไขรูปไม่ได้แล้ว', 'รูปนี้ไม่ผ่านการตรวจ ส่งรูปใหม่เข้าหัวข้อนี้ได้']) assert.ok(form.includes(t), `landing: says "${t}"`);
  assert.match(js, /setInterval\(\(\) => \{ if \(\(P\.screen === 'contest' \|\| \(P\.screen === 'cform' && P\.editId\)\)/, 'landing: the 15 s check also runs while editing');
  for (const z of ['1.5', '2']) assert.ok(css.includes(`.shoot-top,.shoot-hint,.shoot-go,.shoot-tap,#shootThumbs{zoom:${z}}`), `party.css: camera controls zoom ${z} on 4K`);
  assert.ok(!/\.shoot-stage[^{]*\{zoom|canvas[^{]*\{zoom/.test(css), 'party.css: the live camera picture is not zoomed');
  assert.match(css, /and \(max-width:760px\)\{\.bh-tile \.s\{display:none\}\}/, 'party.css: the hero English line goes on small sideways phones');
  assert.match(css, /and \(max-width:1023px\)\{\.bh-tile \.s\{letter-spacing:0;overflow:hidden;text-overflow:ellipsis\}\}/, 'party.css: the hero English line is clipped, never spills');
  for (const sel of ['.pbtn', '.fr', '.pseg button', '.shutter']) assert.ok(css.includes(`${sel}:focus-visible{outline:3px solid var(--cyan)`), `party.css: ${sel} focus ring is the deep teal`);
  assert.ok(css.includes(':focus-visible{outline:2px solid var(--cyan);'), 'party.css: default focus ring is the deep teal');
}
/* ================= special points typed in by hand: a total someone counted elsewhere (e.g. on paper) ================= */
async function manualBonusChecks() {
  const sc = async (u) => await (await fetch(BASE + u)).text();
  const firstData = async (u) => {
    const c = new AbortController();
    const r = await fetch(BASE + u, { signal: c.signal });
    const rd = r.body.getReader(); let txt = '';
    while (!txt.includes('\n\n')) { const { value: v, done } = await rd.read(); if (done) break; txt += new TextDecoder().decode(v); }
    c.abort();
    return txt.split('data: ')[1].split('\n')[0];
  };
  const NOTE = 'นับจากกล่องโหวต';
  // nothing a guest or the big screen reads may carry scores or the admin's note
  const nothingLeaks = async (why) => {
    for (const u of ['/api/screen/state', '/api/state', '/api/screen/stream', '/api/stream']) {
      const txt = u.endsWith('stream') ? await firstData(u) : await sc(u);
      assert.ok(!/"(counts|bonus|bonusLabel|votes)"/.test(txt) && !txt.includes(NOTE) && !txt.includes("ใส่เอง"), `${why}: ${u} has no special points`);
    }
  };
  const before = ok(await req('GET', '/api/admin/state'));
  assert.equal(before.bonusTypes.length, 0, 'manual points work with no types set');
  const t = ok(await req('POST', '/api/admin/topics', { title: 'ยอดนับมือ', maxVotes: 1 }));
  const A = ok(await req('POST', `/api/admin/topics/${t.id}/contestants`, { number: '1', name: 'เอนับ' }));
  const B = ok(await req('POST', `/api/admin/topics/${t.id}/contestants`, { number: '2', name: 'บีนับ' }));
  const add = (cid, b, h) => req('POST', `/api/admin/topics/${t.id}/contestants/${cid}/bonus`, b, h);
  const entries = (st) => st.topics.find((x) => x.id === t.id).bonus;
  const row = (st, c) => st.topics.find((x) => x.id === t.id).results.find((r) => r.id === c.id);

  // admin only, same-site only
  const adminCookie = cookie; cookie = '';
  assert.equal((await add(A.id, { items: [{ manual: 25 }] })).status, 401, 'manual: admin only');
  cookie = adminCookie;
  assert.equal((await add(A.id, { items: [{ manual: 25 }] }, { 'Sec-Fetch-Site': 'cross-site' })).status, 403, 'manual: other sites refused');
  // bad values: not whole, out of range, text, a multi-line or too long note; one bad item refuses the batch
  for (const manual of [0, -5, 10000, 1.5, '25', 'x', null, true, [3]]) assert.equal((await add(A.id, { items: [{ manual }] })).status, 400, `bad manual ${JSON.stringify(manual)}`);
  for (const note of ['บรรทัด\nสอง', 'a\rb', 'ก ข', 'ย'.repeat(41), 5, { x: 1 }]) assert.equal((await add(A.id, { items: [{ manual: 5, note }] })).status, 400, `bad note ${JSON.stringify(note)}`);
  assert.equal((await add(A.id, { items: [{ manual: 5 }, { manual: 0 }] })).status, 400, 'one bad item refuses all');
  assert.equal((await add('nope', { items: [{ manual: 5 }] })).status, 404, 'unknown contestant');
  assert.equal(entries(ok(await req('GET', '/api/admin/state'))).length, 0, 'nothing saved from refused requests');

  // a valid entry: an ordinary history row (no type, qty 1), with its note; the short form { manual } works too
  let st = ok(await add(A.id, { items: [{ manual: 25, note: `  ${NOTE}\t` }] }));
  const e1 = entries(st).at(-1);
  assert.deepEqual([e1.contestantId, e1.typeId, e1.name, e1.note, e1.points, e1.qty, e1.total], [A.id, null, 'ใส่เอง', NOTE, 25, 1, 25]);
  st = ok(await add(B.id, { manual: 9999, note: 'ย'.repeat(40) }));
  assert.equal(entries(st).at(-1).note.length, 40, 'a 40-character note is fine');
  st = ok(await add(B.id, { manual: 1 }));
  assert.equal(entries(st).at(-1).note, '', 'the note is optional');
  assert.equal(row(st, A).bonus, 25);
  assert.equal(row(st, B).bonus, 10000);
  assert.deepEqual(st.topics.find((x) => x.id === t.id).results.map((r) => [r.name, r.votes, r.bonus, r.total, r.rank]), [['บีนับ', 0, 10000, 10000, 1], ['เอนับ', 0, 25, 25, 2]], 'manual points count toward the ranking');
  // mixed with a type in one request
  st = ok(await req('PUT', '/api/admin/bonus-types', { types: [{ name: 'ดอกไม้นับ', points: 3 }] }));
  const flower = st.bonusTypes[0];
  st = ok(await add(A.id, { items: [{ typeId: flower.id, qty: 2 }, { manual: 4, note: NOTE }] }));
  assert.deepEqual(entries(st).slice(-2).map((e) => [e.typeId, e.total]), [[flower.id, 6], [null, 4]]);
  assert.equal(row(st, A).bonus, 35);

  // the intro (a draft topic) and hidden scores show nothing of it
  ok(await req('PUT', '/api/admin/screen', { topicId: t.id, mode: 'intro', introIndex: 1 }));
  await nothingLeaks('intro');
  ok(await req('PUT', `/api/admin/topics/${t.id}`, { status: 'open' }));
  ok(await req('PUT', '/api/admin/screen', { mode: 'hidden' }));
  await nothingLeaks('hidden mode');

  // live: totals and the split, under the general label (never the admin's note); a type mixed in keeps it general
  ok(await req('PUT', '/api/admin/screen', { mode: 'live' }));
  let txt = await sc('/api/screen/state');
  let s = JSON.parse(txt).screen;
  assert.deepEqual(s.counts, { [A.id]: 35, [B.id]: 10000 });
  assert.deepEqual(s.bonus, { [A.id]: 35, [B.id]: 10000 });
  assert.equal(s.bonusLabel, 'คะแนนพิเศษ');
  assert.ok(!txt.includes(NOTE) && !txt.includes('ใส่เอง'), 'live: the note stays admin-only');
  // with only manual entries the label is still the general word
  for (const e of entries(st).filter((x) => x.typeId)) ok(await req('DELETE', `/api/admin/topics/${t.id}/bonus/${e.id}`));
  s = JSON.parse(await sc('/api/screen/state')).screen;
  assert.equal(s.bonusLabel, 'คะแนนพิเศษ', 'manual only: general label');
  assert.equal(s.counts[A.id], 29);

  // CSV: special points and total columns include it
  const csv = (await (await fetch(BASE + '/api/admin/results.csv', { headers: { cookie } })).text()).slice(1).split('\r\n');
  assert.ok(csv.some((l) => l.includes('"ยอดนับมือ"') && l.includes('"เอนับ","0","29","29"')), 'CSV has manual points');
  assert.ok(csv.some((l) => l.includes('"ยอดนับมือ"') && l.includes('"บีนับ","0","10000","10000"')), 'CSV has manual points (2)');

  // reveal: the podium carries it like any special points
  ok(await req('PUT', `/api/admin/topics/${t.id}`, { status: 'closed' }));
  ok(await req('PUT', '/api/admin/screen', { mode: 'reveal' }));
  ok(await req('PUT', '/api/admin/screen', { revealStep: 3 }));
  txt = await sc('/api/screen/state');
  s = JSON.parse(txt).screen;
  assert.deepEqual(s.podium.find((p) => p.place === 1).winners.map((w) => [w.name, w.votes, w.bonus]), [['บีนับ', 0, 10000]]);
  assert.equal(s.bonusLabel, 'คะแนนพิเศษ');
  assert.ok(!txt.includes(NOTE), 'reveal: the note stays admin-only');

  // deleting the row from the history takes the points away
  st = ok(await req('DELETE', `/api/admin/topics/${t.id}/bonus/${e1.id}`));
  assert.equal(row(st, A).bonus, 4, 'deleted manual row no longer counts');
  assert.equal((await req('DELETE', `/api/admin/topics/${t.id}/bonus/${e1.id}`)).status, 404);

  // the admin page has the part (read from the page code)
  const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'admin.js'), 'utf8');
  assert.match(js, /<legend>ใส่คะแนนเอง<\/legend>/, 'admin: the sheet has "ใส่คะแนนเอง"');
  assert.match(js, /id="bd-manual"[^>]*inputmode="numeric"/, 'admin: number keyboard for typed points');
  assert.match(js, /items\.push\(\{ manual: m\.pts, note:/, 'admin: the sheet sends manual items');

  ok(await req('PUT', '/api/admin/screen', { topicId: before.screen.topicId, mode: before.screen.mode }));
  ok(await req('DELETE', `/api/admin/topics/${t.id}`));
  ok(await req('PUT', '/api/admin/bonus-types', { types: [] }));
}

/* ================= "ให้แขกโหวต" off: a round decided by special points only (guests cannot vote) ================= */
async function guestVotingChecks() {
  const before = ok(await req('GET', '/api/admin/state'));
  ok(await req('PUT', '/api/admin/event', { accessMode: 'code' }));
  const t = ok(await req('POST', '/api/admin/topics', { title: 'รอบพวงมาลัย', maxVotes: 1 }));
  assert.equal(t.guestVoting, true, 'new topics let guests vote');
  const A = ok(await req('POST', `/api/admin/topics/${t.id}/contestants`, { number: '1', name: 'เอพวง' }));
  const B = ok(await req('POST', `/api/admin/topics/${t.id}/contestants`, { number: '2', name: 'บีพวง' }));
  const topicOf = (st) => st.topics.find((x) => x.id === t.id);
  // the switch: admin only, same-site only, a boolean
  const set = (b, h) => req('PUT', `/api/admin/topics/${t.id}`, b, h);
  const adminCookie = cookie; cookie = '';
  assert.equal((await set({ guestVoting: false })).status, 401, 'guestVoting: admin only');
  cookie = adminCookie;
  assert.equal((await set({ guestVoting: false }, { 'Sec-Fetch-Site': 'cross-site' })).status, 403, 'guestVoting: other sites refused');
  for (const v of ['no', 0, null]) assert.equal((await set({ guestVoting: v })).status, 400, `guestVoting ${JSON.stringify(v)} refused`);
  // a guest votes while it is on
  ok(await req('PUT', `/api/admin/topics/${t.id}`, { status: 'open' }));
  ok(await req('POST', '/api/admin/codes', { count: 2 }));
  const codes = ok(await req('GET', '/api/admin/codes')).codes.filter((c) => !c.used).map((c) => c.code).slice(0, 2);
  const H = [];
  for (const code of codes) H.push({ 'X-Voter-Token': ok(await req('POST', '/api/join', { code })).token });
  ok(await req('POST', '/api/vote', { topicId: t.id, picks: [A.id] }, H[0]));
  // off (the admin's private remark stays private; the note for guests shows only while voting is off)
  const NOTE = 'ซื้อพวงมาลัยที่โต๊ะหน้าเวที\nพวงละ 20 บาท';
  let tt = ok(await set({ guestVoting: false, guestNote: NOTE, remark: 'ลับเฉพาะแอดมิน' }));
  assert.equal(tt.guestVoting, false);
  assert.equal(tt.status, 'open', 'status stays as it is');
  let pubT = ok(await req('GET', '/api/state')).topics.find((x) => x.id === t.id);
  assert.equal(pubT.guestVoting, false, 'public state carries the flag');
  assert.equal(pubT.guestNote, NOTE, 'guests see the note');
  assert.equal(pubT.contestants.length, 2, 'contestants still listed');
  assert.ok(!JSON.stringify(ok(await req('GET', '/api/state'))).includes('ลับเฉพาะแอดมิน'), 'remark stays admin-only');
  // new votes, changes and withdrawals are refused; the vote already cast still counts
  let r = await req('POST', '/api/vote', { topicId: t.id, picks: [B.id] }, H[1]);
  assert.equal(r.status, 409, 'votes refused while guest voting is off');
  assert.match(r.data.error || '', /คะแนนพิเศษ/);
  assert.equal((await req('POST', '/api/vote', { topicId: t.id, picks: [] }, H[0])).status, 409, 'no withdrawal either');
  ok(await req('POST', `/api/admin/topics/${t.id}/contestants/${B.id}/bonus`, { manual: 30 }));
  let st = ok(await req('GET', '/api/admin/state'));
  assert.deepEqual(topicOf(st).results.map((x) => [x.name, x.votes, x.bonus, x.total]), [['บีพวง', 0, 30, 30], ['เอพวง', 1, 0, 1]], 'votes kept, special points rank');
  // hidden mode still leaks nothing; live mode works as usual
  ok(await req('PUT', '/api/admin/screen', { topicId: t.id, mode: 'hidden' }));
  for (const u of ['/api/screen/state', '/api/state']) {
    const txt = await (await fetch(BASE + u)).text();
    assert.ok(!/"(counts|bonus|bonusLabel|votes|total)"/.test(txt), `bonus-only hidden: ${u} has no scores`);
  }
  ok(await req('PUT', '/api/admin/screen', { mode: 'live' }));
  const s = ok(await req('GET', '/api/screen/state'));
  assert.deepEqual(s.screen.counts, { [A.id]: 1, [B.id]: 30 });
  assert.equal(s.topics.find((x) => x.id === t.id).guestVoting, false, 'the screen knows it is a special-points round');
  // back on: votes are taken again and the note is no longer public
  ok(await set({ guestVoting: true }));
  pubT = ok(await req('GET', '/api/state')).topics.find((x) => x.id === t.id);
  assert.equal(pubT.guestVoting, true);
  assert.equal(pubT.guestNote, undefined, 'note public only while voting is off');
  ok(await req('POST', '/api/vote', { topicId: t.id, picks: [B.id] }, H[1]));
  // it can be switched in any status (draft and closed too)
  ok(await set({ status: 'closed' }));
  assert.equal(ok(await set({ guestVoting: false })).guestVoting, false, 'switch works on a closed topic');
  pubT = ok(await req('GET', '/api/state')).topics.find((x) => x.id === t.id);
  assert.equal(pubT.guestVoting, false);
  assert.equal(pubT.guestNote, undefined, 'a closed special-points round no longer shows the note (buying is over)');
  ok(await set({ status: 'draft' }));
  assert.equal(ok(await set({ guestVoting: true })).guestVoting, true, 'switch works on a draft');
  // the pages know about it (read from the page code)
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
  assert.match(read('js/vote.js'), /const votable = \(t\) => t\.status === 'open' && t\.guestVoting !== false;/, 'vote: a bonus-only round is not "to vote"');
  assert.ok(read('js/vote.js').includes('รอบนี้แข่งด้วยคะแนนพิเศษ'), 'vote: bonus-only banner');
  assert.match(read('js/screen.js'), /if \(bonusOnly\(topic\)\) return header\(/, 'screen: bonus-only live header');
  assert.match(read('js/admin.js'), /data-act="gv"/, 'admin: the switch');
  ok(await req('PUT', '/api/admin/screen', { topicId: before.screen.topicId, mode: before.screen.mode }));
  ok(await req('DELETE', `/api/admin/topics/${t.id}`));
  ok(await req('PUT', '/api/admin/event', { accessMode: before.event.accessMode }));
}
/* the organisers' own line under a topic title on the voting page ("ใช้ข้อความอัตโนมัติ" unticked): admin only, checked
   on the server, public only while guests can vote in the topic; the big screen page does not show it */
async function voteNoteChecks() {
  const t = ok(await req('POST', '/api/admin/topics', { title: 'หัวข้อข้อความเอง', maxVotes: 2, remark: 'ลับหมายเหตุ' }));
  assert.equal(t.voteNoteOn, false, 'new topics use the automatic line');
  assert.equal(t.voteNote, '');
  ok(await req('POST', `/api/admin/topics/${t.id}/contestants`, { number: '1', name: 'หนึ่งโน้ต' }));
  const set = (b, h) => req('PUT', `/api/admin/topics/${t.id}`, b, h);
  const pubT = async () => ok(await req('GET', '/api/state')).topics.find((x) => x.id === t.id);
  // switched on with no text, or not a boolean: refused, nothing changes
  assert.equal((await set({ voteNoteOn: true })).status, 400, 'own line needs text');
  for (const v of ['yes', 1, null]) assert.equal((await set({ voteNoteOn: v, voteNote: 'x' })).status, 400, `voteNoteOn ${JSON.stringify(v)} refused`);
  const adminCookie = cookie; cookie = '';
  assert.equal((await set({ voteNoteOn: true, voteNote: 'x' })).status, 401, 'admin only');
  cookie = adminCookie;
  assert.equal((await set({ voteNoteOn: true, voteNote: 'x' }, { 'Sec-Fetch-Site': 'cross-site' })).status, 403, 'other sites refused');
  // saved: control characters become spaces, line breaks stay, capped at 300
  const NOTE = 'เลือกชุดที่ชอบที่สุด\nส่งได้ถึง 3 ทุ่ม';
  let tt = ok(await set({ voteNoteOn: true, voteNote: NOTE + '\u0007' }));
  assert.equal(tt.voteNote, NOTE, 'note cleaned');
  assert.equal(ok(await set({ voteNote: 'ก'.repeat(400) })).voteNote.length, 300, 'note capped');
  ok(await set({ voteNote: NOTE }));
  assert.equal(ok(await set({ title: 'หัวข้อข้อความเอง' })).voteNote, NOTE, 'other edits keep the note');
  // draft: not public at all; open: public; the admin's remark never
  assert.equal(await pubT(), undefined, 'a draft is not public');
  ok(await set({ status: 'open' }));
  assert.equal((await pubT()).voteNote, NOTE, 'guests see the own line while open');
  const pubTxt = await (await fetch(BASE + '/api/state')).text();
  assert.ok(!pubTxt.includes('ลับหมายเหตุ'), 'remark stays admin-only');
  // automatic again: the text is kept for later but not sent
  ok(await set({ voteNoteOn: false }));
  assert.equal((await pubT()).voteNote, undefined, 'automatic line: no note sent');
  assert.equal(topicOfAdmin(ok(await req('GET', '/api/admin/state')), t.id).voteNote, NOTE, 'text kept for the admin');
  // a special-points round or a closed topic: not sent
  ok(await set({ voteNoteOn: true }));
  ok(await set({ guestVoting: false }));
  assert.equal((await pubT()).voteNote, undefined, 'not in a special-points round');
  ok(await set({ guestVoting: true, status: 'closed' }));
  assert.equal((await pubT()).voteNote, undefined, 'not after voting closes');
  // the pages (read from the page code)
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
  assert.ok(read('js/admin.js').includes('ใช้ข้อความอัตโนมัติใต้ชื่อหัวข้อในหน้าโหวต'), 'admin: the tick');
  assert.match(read('js/vote.js'), /t\.voteNote \? esc\(t\.voteNote\)/, 'vote: the own line, escaped');
  assert.ok(!read('js/screen.js').includes('voteNote'), 'screen: the line is not shown on the big screen');
  ok(await req('DELETE', `/api/admin/topics/${t.id}`));
}
/* the organisers' own line on the landing page's "ยังไม่ได้ส่ง" card ("ใช้ข้อความอัตโนมัติในการ์ดส่งรูป" unticked) */
async function entryNoteChecks() {
  const t = ok(await req('POST', '/api/admin/topics', { title: 'หัวข้อการ์ดรูป', maxVotes: 1, remark: 'ลับการ์ด' }));
  assert.equal(t.entryNoteOn, false, 'new topics use the automatic card line');
  const set = (b, h) => req('PUT', `/api/admin/topics/${t.id}`, b, h);
  const entT = async () => ok(await req('GET', '/api/state')).entries.topics.find((x) => x.id === t.id);
  assert.equal((await set({ entryNoteOn: true })).status, 400, 'own card line needs text');
  for (const v of ['yes', 1, null]) assert.equal((await set({ entryNoteOn: v, entryNote: 'x' })).status, 400, `entryNoteOn ${JSON.stringify(v)} refused`);
  const adminCookie = cookie; cookie = '';
  assert.equal((await set({ entryNoteOn: true, entryNote: 'x' })).status, 401, 'admin only');
  cookie = adminCookie;
  assert.equal((await set({ entryNoteOn: true, entryNote: 'x' }, { 'Sec-Fetch-Site': 'cross-site' })).status, 403, 'other sites refused');
  // one line, capped at 200
  const NOTE = 'ส่งรูปได้ถึง 2 ทุ่ม รูปขึ้นจอตอนเปิดโหวต';
  assert.equal(ok(await set({ entryNoteOn: true, entryNote: 'ส่งรูปได้ถึง 2 ทุ่ม\nรูปขึ้นจอตอนเปิดโหวต' })).entryNote, 'ส่งรูปได้ถึง 2 ทุ่ม รูปขึ้นจอตอนเปิดโหวต', 'one line');
  assert.equal(ok(await set({ entryNote: 'ก'.repeat(300) })).entryNote.length, 200, 'card line capped');
  ok(await set({ entryNote: NOTE }));
  // public only with the topic taking photos (a draft too), and nothing else of it
  assert.equal(await entT(), undefined, 'not listed while it takes no photos');
  ok(await set({ entries: { open: true, mode: 'auto' } }));
  const e = await entT();
  assert.equal(e.note, NOTE, 'the card line is public while it takes photos');
  assert.deepEqual(Object.keys(e).sort(), ['auto', 'guestVoting', 'id', 'live', 'note', 'title'], 'nothing else of the topic');
  assert.ok(!(await (await fetch(BASE + '/api/state')).text()).includes('ลับการ์ด'), 'remark stays admin-only');
  // automatic again: not sent, text kept
  assert.equal(ok(await set({ entryNoteOn: false })).entryNote, NOTE, 'text kept for later');
  assert.equal((await entT()).note, undefined, 'automatic line: no note sent');
  // the pages (read from the page code)
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
  assert.ok(read('js/admin.js').includes('ใช้ข้อความอัตโนมัติในการ์ดส่งรูป (หน้าแรก)'), 'admin: the tick');
  assert.match(read('js/party.js'), /el\('span', '', t\.note \|\| /, 'landing: the card uses the own line (as text)');
  ok(await req('DELETE', `/api/admin/topics/${t.id}`));
}
const topicOfAdmin = (st, id) => st.topics.find((x) => x.id === id);
/* admin "ดาวน์โหลดรูปบัตร (ZIP)": one PNG per printed card plus index.csv, made in the admin's browser. The ZIP
   writer, numbering and CSV (public/js/cardzip.js) run here as they are; the pictures need a browser canvas, so the
   page wiring and the card's wording are checked by reading the code, and the codes list by asking the server */
async function cardZipChecks() {
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
  const Z = require(path.join(__dirname, '..', 'public', 'js', 'cardzip.js'));
  // CRC-32: the standard check value, and a plain bit-by-bit version on random data
  assert.equal(Z.crc32(Buffer.from('123456789')), 0xCBF43926, 'crc32 check value');
  const slowCrc = (b) => { let c = ~0; for (const x of b) { c ^= x; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xEDB88320 & -(c & 1)); } return ~c >>> 0; };
  // round trip: parse the bytes back (end record → central directory → local headers) and compare everything
  const files = [
    { name: 'card-001.png', data: crypto.randomBytes(5000) },
    { name: 'card-002.png', data: new Uint8Array(0) },
    { name: 'บัตร-ไทย.png', data: crypto.randomBytes(70000) },
    { name: 'index.csv', data: Buffer.from('a,b\r\n') },
  ];
  const zipBuf = Buffer.concat(Z.zip(files, new Date(2026, 11, 24, 19, 30, 10)));
  const eo = zipBuf.length - 22;
  assert.equal(zipBuf.readUInt32LE(eo), 0x06054B50, 'zip: end record at the end');
  assert.equal(zipBuf.readUInt16LE(eo + 8), files.length); assert.equal(zipBuf.readUInt16LE(eo + 10), files.length);
  const cdSize = zipBuf.readUInt32LE(eo + 12), cdOff = zipBuf.readUInt32LE(eo + 16);
  assert.equal(cdOff + cdSize, eo, 'zip: central directory ends where the end record starts');
  let p = cdOff;
  for (const f of files) {
    assert.equal(zipBuf.readUInt32LE(p), 0x02014B50, 'zip: central header');
    assert.equal(zipBuf.readUInt16LE(p + 8) & 0x0800, 0x0800, 'zip: UTF-8 name flag');
    assert.equal(zipBuf.readUInt16LE(p + 10), 0, 'zip: stored');
    const crc = zipBuf.readUInt32LE(p + 16), size = zipBuf.readUInt32LE(p + 20), nl = zipBuf.readUInt16LE(p + 28), lo = zipBuf.readUInt32LE(p + 42);
    assert.equal(zipBuf.toString('utf8', p + 46, p + 46 + nl), f.name, 'zip: central name');
    assert.equal(crc, slowCrc(f.data), `zip: CRC of ${f.name}`);
    assert.equal(size, f.data.length); assert.equal(zipBuf.readUInt32LE(p + 24), f.data.length);
    assert.equal(zipBuf.readUInt32LE(lo), 0x04034B50, 'zip: local header where the directory says');
    assert.equal(zipBuf.readUInt32LE(lo + 14), crc, 'zip: local CRC matches');
    assert.equal(zipBuf.readUInt16LE(lo + 12), ((2026 - 1980) << 9) | (12 << 5) | 24, 'zip: DOS date');
    const lnl = zipBuf.readUInt16LE(lo + 26), lx = zipBuf.readUInt16LE(lo + 28);
    assert.equal(zipBuf.toString('utf8', lo + 30, lo + 30 + lnl), f.name, 'zip: local name');
    assert.ok(Buffer.from(f.data).equals(zipBuf.subarray(lo + 30 + lnl + lx, lo + 30 + lnl + lx + size)), `zip: data of ${f.name}`);
    p += 46 + nl;
  }
  // the system's unzip agrees, when there is one
  const zf = path.join(DATA, 'cards-test.zip'); fs.writeFileSync(zf, zipBuf);
  const uz = require('child_process').spawnSync('unzip', ['-t', zf], { encoding: 'utf8' });
  if (!uz.error) assert.equal(uz.status, 0, 'unzip -t: ' + uz.stdout + uz.stderr);
  fs.unlinkSync(zf);
  // numbering: the place among all printed codes, kept whether or not used cards are included
  const codes = Array.from({ length: 1200 }, (_, i) => ({ code: 'C' + String(i).padStart(7, '0'), used: i % 3 === 0 }));
  const all = Z.plan(codes, { includeUsed: true }), fresh = Z.plan(codes);
  assert.equal(all.length, 1200); assert.equal(fresh.length, 800, 'default: only cards not used yet');
  assert.equal(all[0].file, 'card-0001.png', 'numbers padded to the count'); assert.equal(Z.plan(codes.slice(0, 5), { includeUsed: true })[0].file, 'card-001.png');
  assert.equal(fresh[0].no, 2); assert.equal(fresh[0].file, 'card-0002.png', 'a card keeps its number');
  assert.equal(new Set(all.map((c) => c.file)).size, 1200, 'file names are unique');
  // index.csv: BOM, header, CRLF, neutralised cells
  const csv = Z.indexCsv(Z.plan([{ code: 'ABCDEFGH', used: false }, { code: '=HYPERLINK("x")', used: true }, { code: '+1', used: false }, { code: '@a,b', used: false }], { includeUsed: true }));
  assert.ok(csv.startsWith('\uFEFFเลขที่,รหัส,ไฟล์,ใช้แล้ว,ลิงก์,ส่งออกเมื่อ\r\n'), 'csv: BOM and Thai header');
  assert.ok(csv.includes('\r\n1,ABCD-EFGH,card-001.png,ยังไม่ใช้,,\r\n'), 'csv: code shown as on the card');
  const withLink = Z.indexCsv(Z.plan([{ code: 'ABCDEFGH', used: false, link: 'https://x.test/vote?c=ABCDEFGH&s=abc' }]), '2026-12-24T11:00:00.000Z');
  assert.ok(withLink.includes(',ยังไม่ใช้,https://x.test/vote?c=ABCDEFGH&s=abc,2026-12-24T11:00:00.000Z\r\n'), 'csv: the card link, then the export time');
  assert.ok(csv.includes(`"'=HYPERLINK(""x"")",card-002.png,ใช้แล้ว`), 'csv: formula neutralised and quoted');
  assert.ok(csv.includes(`\r\n3,'+1,`) && csv.includes(`"'@a,b"`), 'csv: + and @ neutralised');
  // the server: the list is printed cards only (never emailed or desk codes), admin only, with each card's QR
  const n0 = ok(await req('GET', '/api/admin/codes')).codes.length;
  ok(await req('POST', '/api/admin/codes', { count: 3 }));
  const list = ok(await req('GET', '/api/admin/codes?qr=1'));
  assert.equal(list.codes.length, n0 + 3);
  const db = JSON.parse(fs.readFileSync(path.join(DATA, 'db.json'), 'utf8'));
  for (const c of list.codes) {
    assert.match(c.qr, /^<svg/, 'each card has its QR');
    assert.ok(c.link.includes(`?c=${c.code}&s=`), 'each card has its signed link for index.csv');
    assert.ok(!db.codes[c.code] || (!db.codes[c.code].mail && !db.codes[c.code].desk), 'no emailed or desk codes in the card pictures');
  }
  const deskOrMail = Object.keys(db.codes).filter((k) => db.codes[k].mail || db.codes[k].desk);
  assert.ok(!list.codes.some((c) => deskOrMail.includes(c.code)), 'emailed and desk codes are left out');
  assert.equal((await fetch(BASE + '/api/admin/codes?qr=1')).status, 401, 'card list needs the admin session');
  // the pages: admin loads the drawer and the ZIP code before admin.js; the claim page shares the same drawer
  const adminHtml = read('admin.html'), claimHtml = read('claim.html'), adminJs = read('js/admin.js'), claim = read('js/claim.js'), img = read('js/cardimage.js'), zjs = read('js/cardzip.js');
  assert.ok(/cardimage\.js[\s\S]*cardzip\.js[\s\S]*admin\.js/.test(adminHtml), 'admin.html: cardimage.js, cardzip.js, then admin.js');
  assert.ok(/cardimage\.js[\s\S]*claim\.js/.test(claimHtml), 'claim.html: cardimage.js before claim.js');
  assert.match(adminJs, /\$\{CardZip\.html\(st\)\}/, 'admin: the ZIP button sits with the printed-codes controls');
  assert.match(claim, /CardImage\.toPng\(await CardImage\.draw\(card\)\)/, 'claim: saves the shared card picture');
  assert.ok(!/fillText|getContext/.test(claim), 'claim: no second copy of the drawing');
  assert.ok(zjs.includes('ดาวน์โหลดรูปบัตร (ZIP)') && zjs.includes('กำลังสร้างรูป ${i + 1}/${list.length}'), 'admin: button and progress text');
  assert.match(zjs, /await tick\(\);/, 'admin: the page gets a turn between pictures');
  // the steps on the card name buttons that exist
  assert.ok(read('index.html').includes('<span>ลงชื่อโหวต</span>') && img.includes('“ลงชื่อโหวต”'), 'card: names the landing page button');
  assert.ok(read('js/vote.js').includes('<span>ใช้รูปบัตรที่บันทึกไว้</span>') && img.includes('“ใช้รูปบัตรที่บันทึกไว้”'), 'card: names the voting page button');
  assert.ok(img.includes('คนละ 1 ใบ · อย่าโพสต์หรือส่งต่อ'), 'card: one per person, do not post');
  assert.ok(!/drive/i.test(img + zjs), 'card pictures never mention Drive');
  console.log('card ZIP: store-only zip, numbering, index.csv, printed codes only');
}

/* tools/slack-cards/send-cards.js against a stand-in Slack Web API on this machine (no real Slack): dry run sends
   nothing, each person gets the right picture in their own DM, re-runs skip people already sent and keep a failed
   person's card, duplicate emails and too few cards stop before sending, 429 is retried, and the token never shows */
async function slackCardsChecks() {
  const http = require('http');
  const TOKEN = 'xoxb-test-' + crypto.randomBytes(12).toString('hex');
  const S = { calls: [], users: {}, uploads: {}, posts: [], fail429: 0, failComplete: 0, missingScope: false, port: 0 };
  const slackSrv = http.createServer((rq, rs) => {
    const chunks = []; rq.on('data', (d) => chunks.push(d)); rq.on('end', () => {
      const body = Buffer.concat(chunks);
      const json = (status, obj, headers = {}) => { rs.writeHead(status, { 'content-type': 'application/json', ...headers }); rs.end(JSON.stringify(obj)); };
      if (rq.url.startsWith('/upload/')) {
        assert.ok(!rq.headers.authorization, 'slack: the token is never sent to the upload address');
        S.uploads[rq.url.slice(8)].bytes = body; rs.writeHead(200); return rs.end('OK - ' + body.length);
      }
      const method = rq.url.replace(/^\/api\//, '');
      S.calls.push(method);
      if (rq.headers.authorization !== `Bearer ${TOKEN}`) return json(200, { ok: false, error: 'invalid_auth' });
      const f = Object.fromEntries(new URLSearchParams(body.toString()));
      if (method === 'auth.test') return json(200, { ok: true, team: 'ทีมทดสอบ', user: 'cardbot' });
      if (method === 'users.lookupByEmail') return S.users[f.email] ? json(200, { ok: true, user: { id: S.users[f.email] } }) : json(200, { ok: false, error: 'users_not_found' });
      if (method === 'conversations.open') {
        if (S.fail429 > 0) { S.fail429--; return json(429, { ok: false, error: 'ratelimited' }, { 'retry-after': '1' }); }
        return json(200, { ok: true, channel: { id: 'D' + f.users } });
      }
      if (method === 'files.getUploadURLExternal') {
        const id = 'F' + crypto.randomBytes(4).toString('hex');
        S.uploads[id] = { filename: f.filename, length: Number(f.length) };
        return json(200, { ok: true, file_id: id, upload_url: `http://127.0.0.1:${S.port}/upload/${id}` });
      }
      if (method === 'files.completeUploadExternal') {
        if (S.missingScope) return json(200, { ok: false, error: 'missing_scope', needed: 'files:write', provided: 'chat:write' });
        if (S.failComplete > 0) { S.failComplete--; return json(200, { ok: false, error: 'internal_error' }); }
        const [file] = JSON.parse(f.files), up = S.uploads[file.id];
        S.posts.push({ channel: f.channel_id, filename: up.filename, bytes: up.bytes, length: up.length, comment: f.initial_comment });
        return json(200, { ok: true });
      }
      json(200, { ok: false, error: 'unknown_method' });
    });
  });
  await new Promise((r) => slackSrv.listen(0, '127.0.0.1', r));
  S.port = slackSrv.address().port;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cv-slack-'));
  const cards = path.join(dir, 'cards'); fs.mkdirSync(cards);
  const pngs = {};
  // index.csv as the admin page writes it: every valid card, with the server's export time (ส่งออกเมื่อ)
  const writeIndex = (nos, at = new Date().toISOString(), { stamp = true } = {}) => {
    const lines = [`เลขที่,รหัส,ไฟล์,ใช้แล้ว,ลิงก์${stamp ? ',ส่งออกเมื่อ' : ''}`];
    for (const i of nos) {
      const file = `card-00${i}.png`;
      if (!pngs[file]) {
        pngs[file] = Buffer.concat([Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]), crypto.randomBytes(64)]);
        fs.writeFileSync(path.join(cards, file), pngs[file]);
      }
      lines.push(`${i},CARD-000${i},${file},${i === 1 ? 'ใช้แล้ว' : 'ยังไม่ใช้'},https://party.test/vote?c=CARD000${i}&s=sig${i}${stamp ? ',' + at : ''}`);
    }
    fs.writeFileSync(path.join(cards, 'index.csv'), '\uFEFF' + lines.join('\r\n') + '\r\n');
  };
  writeIndex([1, 2, 3, 4, 5]);
  const people = (rows) => { const f = path.join(dir, `people-${crypto.randomBytes(3).toString('hex')}.csv`); fs.writeFileSync(f, '\uFEFFemail,name\r\n' + rows.map((r) => r.join(',')).join('\r\n') + '\r\n'); return f; };
  const allOut = [];
  const run = (args, { input, token = TOKEN } = {}) => new Promise((resolve) => {
    const p = spawn(process.execPath, [path.join(__dirname, '..', 'tools', 'slack-cards', 'send-cards.js'), ...args], {
      env: { ...process.env, SLACK_BOT_TOKEN: token, SLACK_API_BASE: `http://127.0.0.1:${S.port}/api`, SLACK_PACE_MS: '0' },
    });
    let o = '', e = '';
    p.stdout.on('data', (d) => { o += d; }); p.stderr.on('data', (d) => { e += d; });
    if (input !== undefined) p.stdin.end(input); else p.stdin.end();
    p.on('close', (code) => { allOut.push(o, e); resolve({ code, out: o, err: e }); });
  });
  const sendsSoFar = () => S.calls.filter((m) => m !== 'auth.test' && m !== 'users.lookupByEmail').length;
  const log = path.join(cards, 'sent-log.csv');
  const readLog = () => fs.readFileSync(log, 'utf8').replace(/^\uFEFF/, '').trim().split('\r\n').slice(1).map((l) => l.split(','));
  S.users = { 'a@corp.test': 'UA', 'b@corp.test': 'UB', 'tester@corp.test': 'UT', 'p1@corp.test': 'U1', 'p2@corp.test': 'U2', 'p3@corp.test': 'U3', 'p4@corp.test': 'U4', 'p5@corp.test': 'U5' };
  const main3 = people([['A@corp.test', 'คุณเอ'], ['b@corp.test', 'บี'], ['c@corp.test', 'ซี']]);

  // duplicate emails (any case) stop before Slack is asked anything
  let r = await run(['--cards', cards, '--people', people([['a@corp.test', 'x'], ['A@Corp.test', 'y']]), '--send', '--yes']);
  assert.equal(r.code, 1); assert.match(r.err, /อีเมลซ้ำ/); assert.equal(S.calls.length, 0, 'slack: duplicates refused before any call');
  // too few unused cards (4 free: card 1 is used): stop before sending, saying how many are missing
  r = await run(['--cards', cards, '--people', people([1, 2, 3, 4, 5].map((i) => [`p${i}@corp.test`, `P${i}`])), '--send', '--yes']);
  assert.equal(r.code, 1); assert.match(r.err, /บัตรไม่พอ.*ขาด 1 ใบ/); assert.equal(sendsSoFar(), 0, 'slack: too few cards, nothing sent');
  // the token is only taken from the environment
  r = await run(['--cards', cards, '--people', main3, '--token', 'x']);
  assert.equal(r.code, 1); assert.match(r.err, /SLACK_BOT_TOKEN/);
  r = await run(['--cards', cards, '--people', main3], { token: 'xoxb-wrong' });
  assert.equal(r.code, 1); assert.match(r.err, /invalid_auth/);
  // dry run: looks everyone up, writes the plan, sends nothing, writes no log
  r = await run(['--cards', cards, '--people', main3]);
  assert.equal(r.code, 0, r.err); assert.equal(sendsSoFar(), 0, 'slack: dry run sends nothing');
  assert.ok(!fs.existsSync(log), 'slack: dry run writes no log');
  assert.match(r.out, /c@corp\.test: ไม่พบอีเมลนี้ใน Slack/); assert.match(r.out, /card-002\.png → คุณเอ <a@corp\.test>/);
  const plan = fs.readFileSync(log + '.plan.csv', 'utf8');
  assert.ok(plan.startsWith('\uFEFFemail,name,action') && plan.includes('a@corp.test,คุณเอ,send,2,CARD-0002,card-002.png'), 'slack: plan file');
  // typed confirmation: a wrong number cancels
  r = await run(['--cards', cards, '--people', main3, '--send'], { input: '3\n' });
  assert.equal(r.code, 2); assert.match(r.out, /พิมพ์ 2 แล้วกด Enter/); assert.equal(sendsSoFar(), 0, 'slack: wrong confirmation sends nothing');
  // --test-to someone not on the list: the LAST free card, reserved to them in the log
  r = await run(['--cards', cards, '--people', main3, '--test-to', 'tester@corp.test']);
  assert.equal(r.code, 0, r.err);
  assert.equal(S.posts.length, 1); assert.equal(S.posts[0].channel, 'DUT'); assert.equal(S.posts[0].filename, 'card-005.png');
  assert.ok(S.posts[0].bytes.equals(pngs['card-005.png']), 'slack: test card bytes'); assert.match(S.posts[0].comment, /^\[ทดสอบ\]/);
  assert.deepEqual(readLog().map((l) => [l[0], l[2], l[5]]), [['tester@corp.test', '5', 'pending'], ['tester@corp.test', '5', 'test']]);
  // --send (one 429 on the way): a and b get cards 2 and 3 in their own DMs; c is not in Slack, reported, exit 1
  S.fail429 = 1;
  r = await run(['--cards', cards, '--people', main3, '--send'], { input: '2\n' });
  assert.equal(r.code, 1, 'slack: someone not found means exit 1'); assert.match(r.err, /Slack ให้รอ 1 วินาที/);
  assert.equal(S.fail429, 0, 'slack: 429 was retried');
  const [pa, pb] = S.posts.slice(1);
  assert.equal(S.posts.length, 3);
  assert.deepEqual([pa.channel, pa.filename, pb.channel, pb.filename], ['DUA', 'card-002.png', 'DUB', 'card-003.png']);
  assert.ok(pa.bytes.equals(pngs['card-002.png']) && pb.bytes.equals(pngs['card-003.png']) && pa.length === pa.bytes.length, 'slack: the right PNG bytes');
  assert.ok(pa.comment.startsWith('สวัสดีคุณคุณเอ') && pa.comment.includes('ใช้รูปบัตรที่บันทึกไว้'), 'slack: Thai message with the name');
  assert.ok(pa.comment.includes('https://party.test/vote?c=CARD0002&amp;s=sig2'), 'slack: the card link, escaped for Slack');
  assert.match(r.out, /ส่งสำเร็จ 2 · ไม่สำเร็จ 0 · ยังไม่ได้ส่ง 0 · ไม่พบใน Slack 1/);
  let rows = readLog();
  assert.ok(rows.some((l) => l[0] === 'c@corp.test' && l[5] === 'not_found' && l[2] === ''), 'slack: not found logged without a card');
  assert.ok(rows.every((l) => /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(l[6])), 'slack: log time');
  // re-run: a and b are skipped, nothing new sent
  r = await run(['--cards', cards, '--people', main3, '--send', '--yes']);
  assert.equal(S.posts.length, 3, 'slack: re-run skips people already sent'); assert.match(r.out, /ส่งไว้ก่อนแล้ว 2/);
  // c joins Slack; the first try fails: c keeps card 4, and the retry sends that same card
  S.users['c@corp.test'] = 'UC'; S.failComplete = 1;
  r = await run(['--cards', cards, '--people', main3, '--send', '--yes']);
  assert.equal(r.code, 1); assert.match(r.err, /internal_error/);
  rows = readLog(); assert.deepEqual(rows[rows.length - 1].slice(0, 6), ['c@corp.test', 'ซี', '4', 'CARD-0004', 'card-004.png', 'failed']);
  r = await run(['--cards', cards, '--people', main3, '--send', '--yes']);
  assert.equal(r.code, 0, r.err); assert.match(r.out, /card-004\.png → ซี <c@corp\.test> \(ใบเดิม\)/);
  assert.equal(S.posts.length, 4); assert.equal(S.posts[3].channel, 'DUC'); assert.ok(S.posts[3].bytes.equals(pngs['card-004.png']));
  // every card went to one person only; the tester's card was never given again
  assert.equal(new Set(S.posts.map((p) => p.filename)).size, 4, 'slack: no card given twice');
  // missing scope: says which scope, stops; --no-link leaves the link out
  const log2 = path.join(dir, 'log2.csv');
  S.missingScope = true;
  r = await run(['--cards', cards, '--people', people([['p1@corp.test', 'P1'], ['p2@corp.test', 'P2']]), '--log', log2, '--send', '--yes']);
  assert.equal(r.code, 1); assert.match(r.err, /files:write/); assert.match(r.err, /หยุดส่ง/);
  assert.equal(fs.readFileSync(log2, 'utf8').split('\r\n').filter((l) => l.includes('p2@corp.test')).length, 0, 'slack: stops after a missing scope');
  S.missingScope = false;
  r = await run(['--cards', cards, '--people', people([['p1@corp.test', '']]), '--log', log2, '--send', '--yes', '--no-link']);
  assert.equal(r.code, 0, r.err);
  const last = S.posts[S.posts.length - 1].comment;
  assert.ok(!last.includes('http') && !last.includes('{') && last.startsWith('นี่คือบัตรโหวต'), 'slack: no link, no empty name line');

  // a cancelled card is never sent: real sends need a fresh index.csv (the cancelled card is missing from it)
  const posts0 = S.posts.length, log3 = path.join(dir, 'log3.csv');
  writeIndex([1, 2, 3, 4, 5], undefined, { stamp: false }); // an older export without a time
  r = await run(['--cards', cards, '--people', people([['p2@corp.test', 'P2']]), '--log', log3, '--send', '--yes']);
  assert.equal(r.code, 1); assert.match(r.err, /index\.csv ล่าสุด/); assert.match(r.err, /--allow-old-index/);
  r = await run(['--cards', cards, '--people', people([['p2@corp.test', 'P2']]), '--log', log3, '--test-to', 'tester@corp.test']);
  assert.equal(r.code, 1, 'test-to also needs a fresh list');
  writeIndex([1, 2, 3, 4, 5], new Date(Date.now() - 2 * 3600e3).toISOString()); // two hours old
  r = await run(['--cards', cards, '--people', people([['p2@corp.test', 'P2']]), '--log', log3, '--send', '--yes']);
  assert.equal(r.code, 1); assert.match(r.err, /เก่า|นาทีก่อน/); assert.equal(S.posts.length, posts0, 'slack: an old list sends nothing');
  r = await run(['--cards', cards, '--people', people([['p2@corp.test', 'P2']]), '--log', log3]);
  assert.equal(r.code, 0, 'dry run with an old list only warns'); assert.match(r.err, /คำเตือน/);
  // card 2 (sent to a@) is cancelled in the admin page; card 6 is new. A fresh list lacks card 2: a gets card 6,
  // card 2 is logged as cancelled and never sent again
  writeIndex([1, 3, 4, 5, 6]);
  r = await run(['--cards', cards, '--people', main3]);
  assert.equal(r.code, 0, r.err); assert.match(r.out, /บัตรเลขที่ 2 ของ a@corp\.test: ยกเลิกแล้ว\/ไม่อยู่ในรายการล่าสุด/);
  assert.match(r.out, /card-006\.png → คุณเอ <a@corp\.test> \(ใบใหม่ แทนใบที่ยกเลิก\)/);
  assert.ok(!readLog().some((l) => l[5] === 'cancelled'), 'slack: the dry run writes no log line');
  r = await run(['--cards', cards, '--people', main3, '--send'], { input: '1\n' });
  assert.equal(r.code, 0, r.err); assert.match(r.out, /บัตรที่ไม่อยู่ในรายการนี้ \(ยกเลิกแล้ว\) จะไม่ถูกส่ง/);
  assert.equal(S.posts.length, posts0 + 1); assert.deepEqual([S.posts[posts0].channel, S.posts[posts0].filename], ['DUA', 'card-006.png']);
  assert.ok(S.posts[posts0].bytes.equals(pngs['card-006.png']));
  rows = readLog();
  assert.ok(rows.some((l) => l[0] === 'a@corp.test' && l[2] === '2' && l[5] === 'cancelled'), 'slack: the cancelled card is logged');
  assert.deepEqual(rows[rows.length - 1].slice(0, 6), ['a@corp.test', 'คุณเอ', '6', 'CARD-0006', 'card-006.png', 'sent']);
  r = await run(['--cards', cards, '--people', main3, '--send', '--yes']);
  assert.equal(S.posts.length, posts0 + 1, 'slack: nothing more to send'); assert.match(r.out, /ส่งแล้วข้าม 3 คน/);
  assert.ok(!S.posts.slice(posts0).some((p) => p.filename === 'card-002.png'), 'slack: the cancelled card is never sent again');
  // the admin page reads this log: a@ holds card 6 now (card 2 is gone), the tester holds card 5
  const Zc = require(path.join(__dirname, '..', 'public', 'js', 'cardzip.js'));
  const parsed = Zc.parseSentLog(fs.readFileSync(log, 'utf8'));
  assert.deepEqual(parsed.rows.map((x) => [x.email, x.no, x.code, x.status]).sort(),
    [['a@corp.test', 6, 'CARD-0006', 'sent'], ['b@corp.test', 3, 'CARD-0003', 'sent'], ['c@corp.test', 4, 'CARD-0004', 'sent'], ['tester@corp.test', 5, 'CARD-0005', 'test']]);
  assert.ok(Zc.parseSentLog('a,b\r\n1,2\r\n').error, 'not a sent-log.csv');
  assert.ok(S.posts.every((p) => p.channel.startsWith('D')), 'slack: only ever sent to DMs');
  // the token never appears in anything the tool printed or wrote
  const written = fs.readdirSync(dir, { recursive: false }).concat(fs.readdirSync(cards).map((f) => path.join('cards', f)))
    .filter((f) => f.endsWith('.csv')).map((f) => fs.readFileSync(path.join(dir, f), 'utf8'));
  assert.ok(![...allOut, ...written].some((t) => t.includes(TOKEN)), 'slack: the token never shows');
  slackSrv.close();
  console.log('slack cards: dry run, test card, DMs with the right picture, resume, retries, refusals, no token leak');
}
/* big screen QA round 3 (read from the page code): with reduced motion a cheer fades in place for seconds instead
   of being removed at once (base.css cuts animations to .01ms); a single winner's picture gives way so a long name
   never runs into the points; a name cut with "…" puts its number chip first; a wide tie prefers columns of about
   8 em; no-photo intro emoji keep clear of the name; phones held sideways keep text at 12 px or more and the intro a
   real height; phones held upright size text in rem (never under .875rem) and play no shuffle music; chips on the
   projector stay 12 px or more; up to 5 people in live stand as cards; the desk's staff bar never covers the QR on
   short screens */
function screenQa3Checks() {
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
  const js = read('js/screen.js'), css = read('css/screen.css'), desk = read('css/checkin.css');
  const reduce = /@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/.exec(css)[1];
  assert.match(reduce, /body\.stage \.ch-e \{ animation: ch-fade [\d.]+s linear forwards !important;/, 'screen.css: reduced motion keeps emoji cheers');
  assert.match(reduce, /body\.stage \.ch-t \{[^}]*animation: ch-fade 6s linear forwards !important;/, 'screen.css: reduced motion keeps text cheers 6 s');
  assert.match(js, /if \(reducedMotion\(\)\) \{ laneFreeAt\[lane\] = now \+ 6000; continue; \}/, 'screen: reduced-motion text cheers hold their lane 6 s');
  assert.match(js, /function fitText[^}]*fitOne\(el\);\s*fitSingles\(\);/, 'screen: single winners are sized after the names are fitted');
  assert.match(css, /\.ppl \{[^}]*flex-shrink: 0;/, 'screen.css: the people row is never squeezed into the points');
  assert.match(css, /\.p1 \.pd-pic \{ width: min\(13vw, 28vh, var\(--fitw, 100vw\)\)/, 'screen.css: first place picture gives way to its name');
  assert.match(js, /if \(chipFirst\(el, true\)\) \{ lines\+\+; if \(fits\(floor\)\) return; \}\s*el\.classList\.add\('clamp'\); el\.style\.setProperty\('--lines', lines\);/, 'screen: a cut name shows its chip first');
  assert.match(js, /const roomy = cellW >= f \* 8 && picW >= px\(6\);/, 'screen: tie cells of about 8 em are preferred');
  assert.match(js, /\.i-info'\);[\s\S]{0,400}textR/, 'screen: no-photo intro emoji are placed from the text, not over it');
  assert.match(js, /hype\(s\.mode === 'hidden' && !!topic && topic\.status === 'open' && !phoneMq\.matches && !shortMq\.matches\);/, 'screen: no shuffle music on guest phones');
  assert.match(css, /\.chip \{[^}]*font-size: max\(\.7em, 12px, 1\.4vh\);/, 'screen.css: chips at least 12 px on the projector');
  const short = css.slice(css.indexOf('@media (max-height: 500px)'));
  assert.match(short, /body\.stage \.intro \{ height: max\(84vh, 280px\); \}/, 'screen.css: the intro has a real height on short screens');
  assert.match(short, /body\.stage \.t-name[^{]*\{ font-size: \.875rem; \}/, 'screen.css: short screens keep names readable');
  const phone = css.slice(css.indexOf('@media (orientation: portrait) and (max-width: 820px)'), css.indexOf('@media (max-height: 500px)'));
  assert.ok(!/clamp\(\d+px/.test(phone), 'screen.css: phone sizes follow the text size (rem)');
  for (const m of phone.matchAll(/clamp\(([\d.]+)rem/g)) assert.ok(Number(m[1]) >= 0.875, `screen.css: phone text ${m[1]}rem is under .875rem`);
  assert.match(js, /const TOP_ONLY = 5;/, 'screen: up to 5 people in live stand as cards');
  assert.match(css, /\.c-grid \{[^}]*padding: min\(1\.4vw, 2\.4vh\); margin: calc\(-1 \* min\(1\.4vw, 2\.4vh\)\);/, 'screen.css: the clash room stays inside the frame padding');
  const deskShort = desk.slice(desk.lastIndexOf('@media (max-height: 500px)'));
  assert.match(deskShort, /\.d-staff \{ position: static; \}/, 'checkin.css: the staff bar does not cover the QR on short screens');
  assert.match(desk, /@media \(max-width: 700px\) \{\s*\.d-staff \{ flex-wrap: nowrap;/, 'checkin.css: the staff bar stays one row on phones');
}
/* landing page QA round 4: a special-points-only topic (guestVoting false) does not look like a vote on the landing
   page. The public list of topics taking photos carries the flag as a plain boolean (nothing else new), and the page
   counts only votable topics in the hero, gives Live Score the gold when only special-points rounds are open, and
   words the entry cards and notes without "โหวต" for such a topic */
async function landingBonusChecks() {
  const t = ok(await req('POST', '/api/admin/topics', { title: 'รอบพวงมาลัยหน้าแรก', maxVotes: 1 }));
  ok(await req('PUT', `/api/admin/topics/${t.id}`, { entries: { open: true, mode: 'auto' }, guestVoting: false, remark: 'ลับหน้าแรก' }));
  const pubOf = async () => ok(await req('GET', '/api/state')).entries.topics.find((x) => x.id === t.id);
  let e = await pubOf();
  assert.deepEqual(Object.keys(e).sort(), ['auto', 'guestVoting', 'id', 'live', 'title'], 'entry topics: only the known public fields');
  assert.equal(e.guestVoting, false, 'entry topics: a special-points round is marked');
  assert.ok(!JSON.stringify(ok(await req('GET', '/api/state'))).includes('ลับหน้าแรก'), 'entry topics: the remark stays private');
  ok(await req('PUT', `/api/admin/topics/${t.id}`, { guestVoting: true }));
  e = await pubOf();
  assert.strictEqual(e.guestVoting, true, 'entry topics: a votable topic says so');
  ok(await req('PUT', `/api/admin/topics/${t.id}`, { entries: { open: false, mode: 'auto' } }));
  ok(await req('DELETE', `/api/admin/topics/${t.id}`));
  const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'party.js'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'party.css'), 'utf8');
  assert.match(js, /const votable = topics\.filter\(\(t\) => t\.status === 'open' && t\.guestVoting !== false\);/, 'party: the hero counts only votable topics');
  assert.match(js, /'รอบนี้แข่งด้วยคะแนนพิเศษ'/, 'party: the hero names a special-points round');
  assert.match(js, /\$\('\.bh-actions'\)\.classList\.toggle\('bonus-round', bonusRound \|\| allClosed\);/, 'party: Live Score leads in a special-points round');
  assert.match(css, /\.bh-actions\.bonus-round \.bh-chip\.live:not\(\[aria-disabled="true"\]\)\{background:var\(--hi\)/, 'party.css: gold Live Score in a special-points round');
  assert.match(js, /\['live', 'ขึ้น Live Score แล้ว', 'รอบนี้ตัดสินด้วยคะแนนพิเศษ ขอให้โชคดี 🍀'\]/, 'party: entry card of a special-points round');
  assert.match(js, /t\?\.guestVoting === false\s*\? \(!t\.auto \? 'รูปจะรอแอดมินตรวจก่อนขึ้น Live Score' : t\.live \? 'รูปขึ้น Live Score ทันที'/, 'party: notes without "หน้าโหวต" for a special-points round');
  console.log('landing: special-points rounds are not shown as voting');
}

/* QA round 4, voting page: a special-points round stays one even when closed (never "you did not vote"); a vote cast
   before guest voting was switched off is still returned to its phone, which shows it read-only; on desktop the
   picked chips get their own line in the 560px bar */
async function voteQa4Checks() {
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
  const before = ok(await req('GET', '/api/admin/state')).event.accessMode;
  ok(await req('PUT', '/api/admin/event', { accessMode: 'code' }));
  const t = ok(await req('POST', '/api/admin/topics', { title: 'รอบเก็บโหวตเดิม', maxVotes: 1 }));
  const A = ok(await req('POST', `/api/admin/topics/${t.id}/contestants`, { number: '7', name: 'เจ็ดเดิม' }));
  ok(await req('POST', `/api/admin/topics/${t.id}/contestants`, { number: '8', name: 'แปดเดิม' }));
  ok(await req('PUT', `/api/admin/topics/${t.id}`, { status: 'open' }));
  ok(await req('POST', '/api/admin/codes', { count: 1 }));
  const code = ok(await req('GET', '/api/admin/codes')).codes.filter((c) => !c.used).map((c) => c.code)[0];
  const H = { 'X-Voter-Token': ok(await req('POST', '/api/join', { code })).token };
  ok(await req('POST', '/api/vote', { topicId: t.id, picks: [A.id] }, H));
  ok(await req('PUT', `/api/admin/topics/${t.id}`, { guestVoting: false }));
  assert.deepEqual(ok(await req('GET', '/api/me', undefined, H)).picks[t.id], [A.id], 'voting off: the phone still gets its vote');
  ok(await req('PUT', `/api/admin/topics/${t.id}`, { status: 'closed' }));
  const pubT = ok(await req('GET', '/api/state')).topics.find((x) => x.id === t.id);
  assert.equal(pubT.status, 'closed');
  assert.equal(pubT.guestVoting, false, 'a closed special-points round still says so');
  assert.deepEqual(ok(await req('GET', '/api/me', undefined, H)).picks[t.id], [A.id], 'closed: the phone still gets its vote');
  ok(await req('DELETE', `/api/admin/topics/${t.id}`));
  ok(await req('PUT', '/api/admin/event', { accessMode: before }));

  const vote = read('js/vote.js'), css = read('css/vote.css');
  assert.match(vote, /const bonusRound = \(t\) => t\.guestVoting === false;/, 'vote: a special-points round, open or closed');
  assert.match(vote, /const bonus = topics\.filter\(\(t\) => bonusRound\(t\) && t\.status === 'open'\);/, 'vote: closed special-points rounds list under closed');
  assert.ok(vote.includes("'ปิดแล้ว · ไม่มีการโหวต'") && vote.includes('ปิดแล้ว · รอประกาศผลบนจอใหญ่'), 'vote: closed special-points wording');
  assert.match(vote, /const keptVoteText = \(picks\) => `คุณโหวตไว้: หมายเลข \$\{numsText\(picks\)\} · ยังนับอยู่`;/, 'vote: the earlier vote is shown');
  const bonusView = vote.slice(vote.indexOf('function renderBonusRound'), vote.indexOf('const refocus'));
  assert.ok(bonusView.includes('keptVoteText(kept)') && !/addEventListener\('click', \(\) => sendVote|id="save"|id="change"/.test(bonusView), 'vote: shown read-only');
  const desk = /@media \(min-width: 800px\) and \(min-height: 501px\) \{([^]*?)\n\}/.exec(css)[1];
  assert.match(desk, /\.bar-picks \{ flex-wrap: wrap; \}/, 'vote.css: desktop bar wraps');
  assert.match(desk, /\.bar-picks \.pickchips \{ order: 2; flex: 1 1 100%;/, 'vote.css: desktop chips get a full line');
}

/* QA round 4 (admin): typed special points are not cut short, errors in the open sheet show in it (401 signs out),
   focus survives switches and dialogs, the typed count is what is sent, a special-points-only round says so,
   clearing guest photos waits for intake to close, and the card ZIP controls are easy to hit and explained */
function adminQa4Checks() {
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
  const js = read('js/admin.js'), css = read('css/admin.css'), zjs = read('js/cardzip.js');
  // M1: no maxlength on the typed points; the check names the limit instead
  // wide layout: a topic opened from lower down the list is brought into view; a pressed step stays readable on hover
  assert.ok(/WIDE\.matches && topicOpen\(id\)[\s\S]{0,200}scrollIntoView/.test(js), 'admin wide: the opened topic is scrolled into view');
  assert.ok(/\.mstep\[aria-pressed="true"\]:hover:not\(:disabled\)/.test(css), 'admin: the pressed screen step keeps its colours under the mouse');
  // QA5: Enter twice on "เปิดอันดับ…" must go forward, not back to "เริ่มลุ้นใหม่" (step 0): focus follows data-keep
  assert.ok(/data-keep="ic-next" data-act="step"/.test(js) && /data-keep="ic-next" data-act="intro"/.test(js)
    && /getAttribute\('data-keep'\)/.test(js), 'admin: focus stays on the intro/reveal "next" button after each step');
  assert.ok(!/class="btn ic-prev"[^>]*data-keep/.test(js), 'admin: "เริ่มลุ้นใหม่" never takes the kept focus');
  const manualInput = /<input id="bd-manual"[^>]*>/.exec(js)[0];
  assert.ok(!/maxlength/.test(manualInput), 'bonus sheet: typed points have no maxlength that cuts "1,500" to "1,50"');
  const vm = require('vm');
  const readManual = vm.runInNewContext(`const BONUS_MANUAL_MAX = 9999; (${/function readManual\(root\) \{[\s\S]*?\n\}/.exec(js)[0]})`);
  const typed = (v) => readManual({ querySelector: () => ({ value: v }) });
  assert.deepEqual(typed('1,500'), { pts: 1500, bad: false }, 'typed "1,500" is 1500');
  assert.deepEqual(typed('๑๒'), { pts: 12, bad: false }, 'Thai digits are read');
  assert.equal(typed('10000').bad, true, '10000 is over the limit and said so, not cut to 1000');
  // M2: errors while the sheet is open show in it; a lost sign-in closes it and asks to sign in again
  assert.match(js, /function dlgFail\(dlg, er[^)]*\) \{\s*if \(er && er\.status === 401\) \{ dlg\.close\(\); renderLogin\(/, 'dialogs: 401 signs out');
  assert.match(js, /role="alert"/, 'dialogs: errors are alerts');
  assert.match(js, /<div class="dlg-ok" role="status"><\/div>/, 'dialogs: a live region for what just happened, there from the start');
  assert.match(js, /catch \(er\) \{ b\.disabled = false; dlgFail\(dlg, er, 'ลบไม่สำเร็จ', msgAt\); \}/, 'bonus sheet: a failed delete is said in the sheet');
  assert.ok(!/toast\('ลบรายการแล้ว'\)|toast\(er\.message \|\| 'ลบไม่สำเร็จ'\)/.test(js), 'bonus sheet: no toast hidden under the sheet');
  assert.match(js, /catch \(er\) \{ dlgFail\(dlg, er\); \}/, 'formDialog: save errors go through dlgFail');
  // L1: a switch's flipping data-to is not part of the focus key; data-mode is
  assert.match(js, /const flips = el\.getAttribute\('role'\) === 'switch';\s*const keys = \['data-act', 'data-id', 'data-cid', \.\.\.\(flips \? \[\] : \['data-to'\]\), 'data-mode', 'data-dir'/, 'focus: switches and mode buttons keep focus after a save');
  // L2: dialogs give focus back to the (re-rendered) control that opened them; a deleted history row's neighbour
  assert.match(js, /const main = \$\('#main'\), back = main && focusKey\(main\);/, 'formDialog: remembers the opener');
  assert.match(js, /if \(back && \(!ae \|\| ae === document\.body \|\| !ae\.isConnected\)\) \$\('#main'\)\?\.querySelector\(back\)\?\.focus/, 'formDialog: focus goes back after close');
  assert.match(js, /\(left\[Math\.min\(at, left\.length - 1\)\] \|\| dlg\.querySelector\('\[data-cancel\]'\)\)\.focus\(\)/, 'bonus sheet: focus stays in the history after a delete');
  // L3: the count sent is the clamped one the total shows
  assert.match(js, /qty: clamp\(i\.value\) \}\)\)/, 'bonus sheet: Enter sends the clamped count');
  // L4 + vote QA L2: a special-points-only round says so; switching off says the votes already cast still count
  assert.match(js, /const gvOff = t\.guestVoting === false;/, 'results: special-points-only round');
  assert.match(js, /<p class="turnout to-gv"><span class="badge badge-bonus">/, 'results: badge on a special-points-only round, in place of the turnout');
  assert.match(js, /โหวตที่แขกส่งไว้แล้ว \$\{nf\(t\.voters\)\} ใบยังนับรวม/, 'guest voting off: votes already cast still count');
  assert.match(js, /แข่งด้วยคะแนนพิเศษอย่างเดียวแล้ว · แขกกดโหวตไม่ได้\$\{kept\}/, 'guest voting off: the toast says the votes still count');
  // L5: clearing guest photos is disabled while a topic takes photos, and names them
  assert.match(js, /data-act="entries-clear" \$\{intake\.length \? 'disabled aria-describedby="dz-entries-why"' : ''\}/, 'danger zone: clear waits for intake to close');
  assert.match(js, /ยังรับรูปอยู่ใน \$\{intakeNames\(intake\)\}/, 'danger zone: names the topics still taking photos');
  // L6: ZIP controls
  assert.match(zjs, /'สร้างรหัสก่อน จึงพิมพ์บัตรหรือดาวน์โหลดรูปบัตรได้'/, 'card ZIP: one hint for both disabled buttons');
  assert.match(js, /<button class="btn" disabled aria-describedby="card-zip-hint">/, 'print cards: the disabled button points to the hint');
  assert.match(zjs, /\$\{secs \? ` \(\$\{secs/, 'card ZIP: no "(0 วินาที)"');
  assert.match(zjs, /<p class="small muted cz-status" id="card-zip-status" role="status"/, 'card ZIP: progress on its own line');
  assert.match(css, /\.card-zip \.cz-used \{[^}]*min-height: 44px;/, 'card ZIP: the tick is a 44 px target');
  console.log('admin QA4: typed points, sheet errors, focus, clamped counts, special-points rounds, photo clear, card ZIP');
}

/* QA round 4 (big screen): projector labels never under 12 px (1024 × 768 included); a cut name's chip stands on its
   own line (inline it pushed the name into a mid-word break), except in a projector row; special-points-only rounds
   speak of the round, not of voting; the bonus-only legend; a one-page list fills its panel; name tags keep their
   floor on short screens; vote addresses wrap only at "/", ":" or "."; the desk timer stays on the first screen with
   bigger text */
function screenQa4Checks() {
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
  const js = read('js/screen.js'), css = read('css/screen.css'), desk = read('css/checkin.css');
  const main = css.slice(0, css.indexOf('@media (prefers-reduced-motion: reduce)'));
  for (const sel of ['.pill', '.legend', '.qr-panel .url', '.split', '.t1 .split', '.r-bar .split', '.pg-h span', '.pg-f .hint', '.mq span',
    '.lv-qr span', '.psplit', '.pvotes', '.tie', '.i-prog']) {
    const rule = new RegExp('\\n' + sel.replace(/\./g, '\\.') + ' \\{([^}]*)\\}').exec(main);
    assert.ok(rule, `screen.css: ${sel} rule`);
    const fs1 = /font-size: ([^;]+);/.exec(rule[1]);
    assert.ok(fs1 && (/^max\(12px, /.test(fs1[1]) || !/vw|vh/.test(fs1[1])), `screen.css: ${sel} has a 12 px floor (${fs1 && fs1[1]})`);
  }
  assert.ok(!/\.r-bar \.split \{[^}]*nowrap/.test(main), 'screen.css: the row split wraps instead of being cut');
  assert.match(css, /\.chip\.lead \{ display: table;/, 'screen.css: a leading chip has its own line');
  assert.match(css, /\.rows:not\(\.all\) \.r-nm \.chip\.lead \{ display: inline-block;/, 'screen.css: projector rows keep the chip inline');
  assert.match(js, /return on && getComputedStyle\(c\)\.display !== 'inline-block';/, 'screen: chipFirst says when the chip took a line');
  for (const w of ['ปิดรอบใน', 'ปิดรอบแล้ว', 'ยังไม่เปิดรอบ', 'ผลกำลังจะประกาศ…']) assert.ok(js.includes(w), `screen: bonus-only wording "${w}"`);
  assert.match(js, /lg\.hidden = !\(liveHasBonus && liveList\.some\(\(c\) => c\.n > c\.b\)\);/, 'screen: bonus-only legend when votes and special points share bars');
  assert.match(js, /setProperty\('--rows', pages > 1 \? PAGE_ROWS : Math\.max\(rest\.length, 4\)\)/, 'screen: a one-page list fills its panel');
  const short = css.slice(css.indexOf('@media (max-height: 500px)'));
  assert.match(short, /body\.stage \.c-grid\.tags \.c-txt \{ font-size: max\(var\(--tag-f, 2\.2vh\), \.875rem\); \}/, 'screen.css: short screens keep tag names at .875rem');
  assert.match(js, /const least = phoneMq\.matches \|\| \(shortMq\.matches && el\.closest\('\.c-grid\.tags'\)\)/, 'screen: tag names keep .875rem on short screens');
  assert.strictEqual(js.split('esc(shortUrl(').length, 2, 'screen: every shown address goes through urlHtml');
  // urlHtml escapes first, then adds break points only after "/" or ":" and before "."
  const urlHtml = new Function('esc', 'shortUrl', 'return ' + /const urlHtml = (\(u\) => [^\n]+);/.exec(js)[1])(
    (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
    (u) => String(u || '').replace(/^https?:\/\//, '').replace(/\/+$/, ''));
  assert.strictEqual(urlHtml('http://192.168.1.5:3000/vote/'), '192<wbr>.168<wbr>.1<wbr>.5:<wbr>3000/<wbr>vote');
  assert.ok(!urlHtml('http://a<b>.c/').includes('<b>'), 'screen: addresses stay escaped');
  assert.match(desk, /\.d-qr \{ width: min\(max\(150px, 100vh - 120px - 3\.75rem\), 40vw, 560px\); \}/, 'checkin.css: the timer stays on the first screen with bigger text');
}

/* Wide admin (>= 1440px, option C): topic list left and one opened topic right, screen and cheer cards side by side,
   results picker left, settings groups side by side. Laptops and phones keep the layout below the breakpoint. */
function adminWideChecks() {
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
  const js = read('js/admin.js'), css = read('css/admin.css');
  const q = /const WIDE = matchMedia\('\(min-width: (\d+)px\)'\);/.exec(js);
  assert.ok(q, 'admin: WIDE media query');
  const wide = css.slice(css.indexOf(`@media (min-width: ${q[1]}px) {`));
  assert.ok(css.includes(`@media (min-width: ${q[1]}px) {`), 'admin.css: wide rules use the same breakpoint as admin.js');
  assert.match(wide, /^@media \(min-width: 1440px\) \{\s*\.wrap \{ max-width: 1240px; \}/, 'admin.css: 1240px from 1440px');
  assert.match(css, /@media \(min-width: 1600px\) \{\s*\.wrap \{ max-width: 1520px; \}/, 'admin.css: 1520px from 1600px');
  assert.match(wide, /\.set-nav \{ display: none; \}/, 'admin.css: no settings menu in the wide layout');
  assert.match(wide, /main\[data-tab=results\] > \.res-head \{[^}]*position: sticky; top: calc\(var\(--top-h/, 'admin.css: results picker sticks under the top bar');
  assert.match(js, /setProperty\('--top-h', top\.offsetHeight \+ 'px'\)/, 'admin: --top-h follows the top bar height');
  assert.ok(!/content: "[^"]*[\u0E00-\u0E7F]/.test(css), 'admin.css: no Thai text in CSS content');
  assert.ok(js.includes('<div class="t-pick-hint">'), 'admin: the empty-detail hint comes from admin.js');
  // one opened topic at a time in the wide layout; any number below it
  const topicOpen = new Function('A', 'WIDE', 'findT', 'return ' + /(function topicOpen\(id\) \{[\s\S]*?\n\})/.exec(js)[1]);
  const A = { openTopics: new Set(['a', 'gone', 'b']) }, findT = (id) => id !== 'gone';
  const on = topicOpen(A, { matches: true }, findT), off = topicOpen(A, { matches: false }, findT);
  assert.deepStrictEqual(['a', 'b'].map(on), [false, true], 'admin: wide shows only the last opened topic');
  assert.deepStrictEqual(['a', 'b'].map(off), [true, true], 'admin: narrow shows every opened topic');
  assert.match(js, /case 'toggle':[\s\S]{0,200}if \(topicOpen\(id\)\) \{ if \(WIDE\.matches\) A\.openTopics\.clear\(\); else A\.openTopics\.delete\(id\); \}\s*else \{ if \(WIDE\.matches\) A\.openTopics\.clear\(\); A\.openTopics\.add\(id\); \}/,
    'admin: opening a topic in the wide layout closes the other');
  assert.match(js, /WIDE\.addEventListener\('change', \(\) => \{ if \(A\.st && \$\('#main'\)\) scheduleRender\(\); \}\);/, 'admin: crossing the breakpoint re-renders');
  console.log('admin wide layout: one opened topic, sticky offsets, breakpoints');
}

/* "ยกเลิกบัตรใบนี้" (DELETE /api/admin/codes/:code): one printed or desk card cancelled from the admin page, at any
   time. Its QR link and typed code stop working, whoever joined with it is signed out (every session) and removed
   with their profile and votes, other cards keep their codes and ZIP numbers, the desk count stays, emailed codes are
   pointed to the email list, and the per-voter session cap still holds afterwards (sessionIdx rebuilt). */
async function revokeCardChecks() {
  const Z = require(path.join(__dirname, '..', 'public', 'js', 'cardzip.js'));
  const readDb = async () => { await new Promise((r) => setTimeout(r, 400)); return JSON.parse(fs.readFileSync(path.join(DATA, 'db.json'), 'utf8')); };
  const fmt = (c) => (c.length === 8 ? `${c.slice(0, 4)}-${c.slice(4)}` : c); // as the server shows codes
  const before = ok(await req('GET', '/api/admin/state'));
  ok(await req('PUT', '/api/admin/event', { accessMode: 'code' }));
  const T = ok(await req('POST', '/api/admin/topics', { title: 'ยกเลิกบัตร', maxVotes: 1 }));
  const A = ok(await req('POST', `/api/admin/topics/${T.id}/contestants`, { number: '1', name: 'เอยกเลิก' }));
  const B = ok(await req('POST', `/api/admin/topics/${T.id}/contestants`, { number: '2', name: 'บียกเลิก' }));
  ok(await req('PUT', `/api/admin/topics/${T.id}`, { status: 'open' }));
  ok(await req('POST', '/api/admin/codes', { count: 5 }));
  const list0 = ok(await req('GET', '/api/admin/codes'));
  const [cA, cB, cC, cD, cE] = list0.codes.slice(-5);
  assert.deepEqual([cA, cB, cC, cD, cE].map((c) => c.no), [1, 2, 3, 4, 5].map((i) => list0.lastNo - 5 + i), 'new cards get the next numbers');
  const sig = (c) => new URL(c.link).searchParams.get('s');
  const results = async () => ok(await req('GET', '/api/admin/state')).topics.find((x) => x.id === T.id).results.map((x) => [x.name, x.votes]);
  // A joins with the QR and votes; B joins by typing on two phones and votes; C is never used
  const HA = { 'X-Voter-Token': ok(await req('POST', '/api/join', { code: cA.code, sig: sig(cA) })).token };
  ok(await req('POST', '/api/vote', { topicId: T.id, picks: [A.id] }, HA));
  const HB = { 'X-Voter-Token': ok(await req('POST', '/api/join', { code: cB.code })).token };
  const HB2 = { 'X-Voter-Token': ok(await req('POST', '/api/join', { code: cB.code })).token };
  ok(await req('POST', '/api/vote', { topicId: T.id, picks: [B.id] }, HB));
  const HC = { 'X-Voter-Token': ok(await req('POST', '/api/join', { code: cC.code, sig: sig(cC) })).token };
  ok(await req('POST', '/api/vote', { topicId: T.id, picks: [B.id] }, HC));
  assert.deepEqual(await results(), [['บียกเลิก', 2], ['เอยกเลิก', 1]]);

  // lookup before confirming: any case, with or without the dash; the joined name, nothing about votes
  const seen = ok(await req('GET', `/api/admin/codes/${fmt(cA.code).toLowerCase()}`));
  assert.deepEqual(seen, { code: fmt(cA.code), kind: 'card', no: cA.no, used: true, name: 'แขกทดสอบ', dept: seen.dept, sentTo: null }, 'lookup: card, number, used, name');
  assert.ok(!/pick|vote|ballot|contestant/i.test(JSON.stringify(seen)), 'lookup says nothing about votes');
  assert.deepEqual(ok(await req('GET', `/api/admin/codes/${cE.code}`)), { code: fmt(cE.code), kind: 'card', no: cE.no, used: false, name: '', dept: '', sentTo: null }, 'lookup: unused card');

  // guards: admin only, same-site only, unknown 404, emailed codes refused with a pointer to the email list
  const adminCookie = cookie; cookie = '';
  assert.equal((await req('GET', `/api/admin/codes/${cA.code}`)).status, 401, 'lookup: admin only');
  assert.equal((await req('DELETE', `/api/admin/codes/${cA.code}`)).status, 401, 'revoke: admin only');
  cookie = adminCookie;
  assert.equal((await req('DELETE', `/api/admin/codes/${cA.code}`, undefined, { 'Sec-Fetch-Site': 'cross-site' })).status, 403, 'revoke: other sites refused');
  assert.equal((await req('DELETE', `/api/admin/codes/${cA.code}`, undefined, { 'Sec-Fetch-Site': 'same-site' })).status, 403, 'revoke: sibling sites refused');
  ok(await req('GET', '/api/me', undefined, HA)); // the refused requests changed nothing
  for (const bad of ['ZZZZ-9999', 'nope', 'a%2Fb']) {
    const r = await req('DELETE', `/api/admin/codes/${bad}`);
    assert.equal(r.status, 404, `unknown code ${bad}`); assert.match(r.data.error, /ไม่พบบัตรรหัสนี้/);
    assert.equal((await req('GET', `/api/admin/codes/${bad}`)).status, 404);
  }
  ok(await req('POST', '/api/admin/mail/recipients', { text: 'revoke-card@example.com' }));
  const rcpt = ok(await req('GET', '/api/admin/mail')).recipients.find((x) => x.email === 'revoke-card@example.com');
  const mr = await req('DELETE', `/api/admin/codes/${rcpt.code}`);
  assert.equal(mr.status, 409, 'emailed code refused'); assert.match(mr.data.error, /ส่งรหัสทางอีเมล/, 'points to the email list');
  assert.equal((await req('GET', `/api/admin/codes/${rcpt.code}`)).status, 409);
  ok(await req('DELETE', `/api/admin/mail/recipients/${rcpt.id}`));

  // cancel A (typed lower case with the dash) after voting started
  const deskBefore = ok(await req('GET', '/api/admin/state')).desk;
  const r = ok(await req('DELETE', `/api/admin/codes/${fmt(cA.code).toLowerCase()}`));
  assert.deepEqual(r.revoked, { code: fmt(cA.code), kind: 'card', no: cA.no });
  assert.equal(r.codes.total, before.codes.total + 4, 'one card fewer');
  assert.deepEqual(r.desk, deskBefore, 'printed card: desk count unchanged');
  assert.equal((await req('GET', '/api/me', undefined, HA)).status, 401, 'the session ends at once');
  assert.equal((await req('POST', '/api/vote', { topicId: T.id, picks: [B.id] }, HA)).status, 401, 'no vote with the old session');
  assert.equal((await req('POST', '/api/join', { code: cA.code, sig: sig(cA) })).status, 410, 'old QR link refused (cancelled)');
  assert.equal((await req('POST', '/api/join', { code: fmt(cA.code) })).status, 410, 'typed code refused (cancelled)');
  assert.equal((await req('DELETE', `/api/admin/codes/${cA.code}`)).status, 404, 'cancelled twice: not found');
  assert.deepEqual(await results(), [['บียกเลิก', 2], ['เอยกเลิก', 0]], 'its vote is taken out');
  // B, on two phones, without the dash: both sessions end
  ok(await req('DELETE', `/api/admin/codes/${cB.code}`));
  for (const h of [HB, HB2]) assert.equal((await req('GET', '/api/me', undefined, h)).status, 401, 'every phone of that card signed out');
  assert.deepEqual(await results(), [['บียกเลิก', 1], ['เอยกเลิก', 0]]);
  // the others are untouched
  assert.deepEqual(ok(await req('GET', '/api/me', undefined, HC)).picks[T.id], [B.id], 'another card keeps its session and vote');
  let db = await readDb();
  assert.ok(!db.codes[cA.code] && !db.codes[cB.code] && db.codes[cC.code] && db.codes[cD.code], 'only the cancelled codes are gone');
  assert.ok(!Object.values(db.voters).some((v) => v.key === cA.code || v.key === cB.code), 'their voters are gone (with name and department)');
  assert.ok(Object.values(db.sessions).every((vid) => db.voters[vid]), 'no session points to a removed voter');
  assert.ok(Object.values(db.ballots).every((b) => Object.keys(b).every((vid) => db.voters[vid])), 'no ballot of a removed voter');

  // the card list (admin only): every printed and desk card, numbers as in the ZIP, joined name; never public
  let profileDept = 'IT';
  if ((await req('PUT', '/api/me/profile', { name: 'ชื่อลับในรายการบัตร', dept: profileDept }, HC)).status === 400) {
    profileDept = ok(await req('GET', '/api/state')).entries.departments[0];
    ok(await req('PUT', '/api/me/profile', { name: 'ชื่อลับในรายการบัตร', dept: profileDept }, HC));
  }
  cookie = '';
  assert.equal((await req('GET', '/api/admin/cards')).status, 401, 'card list: admin only');
  assert.equal((await req('PUT', '/api/admin/cards/sent-to', { rows: [] })).status, 401, 'sent-to import: admin only');
  cookie = adminCookie;
  let stNow = ok(await req('GET', '/api/admin/state'));
  let cl = ok(await req('GET', '/api/admin/cards'));
  const printed = cl.cards.filter((c) => c.kind === 'card');
  assert.equal(printed.length, stNow.codes.total, 'card list: printed count');
  assert.equal(printed.filter((c) => c.used).length, stNow.codes.used, 'card list: used count');
  assert.equal(cl.cards.filter((c) => c.kind === 'desk').length, stNow.desk.codes, 'card list: desk count');
  const zipNo = new Map(Z.plan(ok(await req('GET', '/api/admin/codes')).codes, { includeUsed: true }).map((c) => [fmt(c.code), c.no]));
  assert.ok(printed.every((c) => zipNo.get(c.code) === c.no), 'card list: numbers match the ZIP plan');
  assert.ok(printed.every((c, i) => !i || printed[i - 1].no < c.no), 'card list: in number order');
  const rowC = cl.cards.find((c) => c.code === fmt(cC.code));
  assert.equal(rowC.name, 'ชื่อลับในรายการบัตร'); assert.equal(rowC.dept, profileDept); assert.ok(rowC.used && rowC.joinedAt, 'joined, with the time');
  assert.ok(!cl.cards.some((c) => c.code === fmt(cA.code)), 'cancelled cards are not listed');
  assert.ok(!/pick|ballot|contestant|"votes"/.test(JSON.stringify(cl)), 'card list: nothing about votes');

  // who each card was sent to in Slack (the browser reads sent-log.csv and sends only these fields)
  const sent = (rows, h) => req('PUT', '/api/admin/cards/sent-to', { rows }, h);
  assert.equal((await sent([], { 'Sec-Fetch-Site': 'cross-site' })).status, 403, 'sent-to: other sites refused');
  assert.equal((await sent('x')).status, 400);
  assert.equal((await sent(Array.from({ length: 5001 }, () => ({})))).status, 400, 'sent-to: row cap');
  const imp = ok(await sent([
    { code: fmt(cC.code), no: cC.no, name: 'ผู้รับ\nใน Slack', email: 'Recv@Corp.test', status: 'sent', time: '2026-12-24 18:00:00' },
    { code: cA.code, no: cA.no, name: 'บัตรยกเลิก', email: 'gone@corp.test', status: 'sent', time: '' }, // cancelled card
    { code: cD.code, no: 99999, name: 'เลขไม่ตรง', email: 'mismatch@corp.test', status: 'sent', time: '' }, // number from another card
    { code: cD.code, no: cD.no, name: 'x', email: 'not an email', status: 'sent', time: '' },
    { code: cD.code, no: cD.no, name: 'x', email: 'failed@corp.test', status: 'failed', time: '' },
    { code: rcpt.code, name: 'อีเมล', email: 'mailcode@corp.test', status: 'sent' }, // an emailed code is not a printed card
  ]));
  assert.deepEqual([imp.imported, imp.unknown, imp.bad], [1, 3, 2], 'sent-to: one kept, unknown codes and bad rows counted');
  assert.equal(imp.codes.sentTo, 1);
  cl = ok(await req('GET', '/api/admin/cards'));
  assert.deepEqual(cl.cards.find((c) => c.code === fmt(cC.code)).sentTo, { name: 'ผู้รับ ใน Slack', email: 'recv@corp.test', status: 'sent', at: '2026-12-24 18:00:00' }, 'sent-to: one line, email lower case');
  assert.deepEqual(ok(await req('GET', `/api/admin/codes/${cC.code}`)).sentTo.email, 'recv@corp.test', 'the revoke lookup shows it');
  // names and emails stay off every public answer
  for (const u of ['/api/state', '/api/screen/state']) {
    const txt = await (await fetch(BASE + u)).text();
    assert.ok(!txt.includes('ชื่อลับในรายการบัตร') && !txt.includes('recv@corp.test') && !txt.includes('ผู้รับ'), `${u}: no card names`);
  }
  assert.ok(!JSON.stringify(ok(await req('GET', '/api/me', undefined, HC))).includes('recv@corp.test'), '/api/me: no Slack recipient');
  // a new import replaces the old one
  ok(await sent([{ code: cD.code, no: cD.no, name: 'ดี', email: 'd@corp.test', status: 'pending', time: '' }]));
  cl = ok(await req('GET', '/api/admin/cards'));
  assert.equal(cl.cards.find((c) => c.code === fmt(cC.code)).sentTo, null, 'replaced on re-import');
  assert.equal(cl.cards.find((c) => c.code === fmt(cD.code)).sentTo.email, 'd@corp.test');

  // card ZIP numbering: cancelled cards leave a gap, the rest keep number and file name, new cards never reuse one
  const list1 = ok(await req('GET', '/api/admin/codes'));
  assert.equal(list1.lastNo, list0.lastNo);
  assert.ok(!list1.codes.some((c) => c.code === cA.code || c.code === cB.code), 'cancelled cards leave later exports');
  const file0 = new Map(Z.plan(list0.codes, { includeUsed: true, lastNo: list0.lastNo }).map((c) => [c.code, c.file]));
  for (const c of Z.plan(list1.codes, { includeUsed: true, lastNo: list1.lastNo })) assert.equal(c.file, file0.get(c.code), `card ${c.code} keeps its file name`);
  ok(await req('DELETE', `/api/admin/codes/${cE.code}`)); // the highest number
  ok(await req('POST', '/api/admin/codes', { count: 1 }));
  const list2 = ok(await req('GET', '/api/admin/codes'));
  assert.equal(list2.codes[list2.codes.length - 1].no, list0.lastNo + 1, 'a new card takes a new number, not a cancelled one');
  assert.equal(Z.plan([{ code: 'X', no: 7 }], { lastNo: 1000 })[0].file, 'card-0007.png', 'padding follows the highest number given');

  // a desk card: the same, and the desk count stays (it numbers the desk cards)
  ok(await req('POST', '/api/admin/desk', { skip: true }));
  const ticket = (await readDb()).desk.ticket.t;
  const desk = ok(await req('POST', '/api/desk/claim', { t: ticket }));
  const HD = { 'X-Voter-Token': desk.token };
  const ds = ok(await req('GET', '/api/admin/state')).desk;
  assert.deepEqual(ok(await req('GET', `/api/admin/codes/${desk.code}`)).kind, 'desk');
  assert.equal(ok(await req('GET', `/api/admin/codes/${desk.code}`)).no, desk.no, 'desk card: its desk number');
  const rd = ok(await req('DELETE', `/api/admin/codes/${desk.code}`));
  assert.deepEqual(rd.revoked, { code: desk.code, kind: 'desk', no: desk.no });
  assert.deepEqual(rd.desk, { handed: ds.handed, codes: ds.codes - 1 }, 'desk: handed count kept, one desk code fewer');
  assert.equal((await req('GET', '/api/me', undefined, HD)).status, 401, 'desk card session ends');
  assert.equal((await req('POST', '/api/join', { code: desk.code, sig: new URL(desk.link).searchParams.get('s') })).status, 410, 'desk card link refused (cancelled)');

  // the session cap still holds after the cancels: D joins 11 times, keeps 10, the oldest is dropped
  const tokens = [];
  for (let i = 0; i < 11; i++) tokens.push(ok(await req('POST', '/api/join', { code: cD.code, sig: sig(cD) }, { 'X-Test-No-Profile': '1' })).token);
  db = await readDb();
  const vD = Object.values(db.voters).find((v) => v.key === cD.code);
  assert.equal(Object.values(db.sessions).filter((vid) => vid === vD.id).length, 10, 'at most 10 sessions per voter');
  assert.equal((await req('GET', '/api/me', undefined, { 'X-Voter-Token': tokens[0] })).status, 401, 'the oldest was dropped');
  ok(await req('GET', '/api/me', undefined, { 'X-Voter-Token': tokens[10] }));
  ok(await req('DELETE', `/api/admin/codes/${cD.code}`));
  db = await readDb();
  assert.ok(!Object.values(db.sessions).includes(vD.id), 'all 10 gone');
  assert.ok(!Object.values(db.codes).some((c) => c.sentTo), 'the Slack recipient goes with the cancelled card');
  assert.equal(ok(await req('GET', '/api/admin/state')).codes.sentTo, 0);
  // a new card joins normally after that (the index was rebuilt, not left pointing at dropped tokens)
  const fresh = list2.codes[list2.codes.length - 1];
  for (let i = 0; i < 11; i++) ok(await req('POST', '/api/join', { code: fresh.code, sig: sig(fresh) }, { 'X-Test-No-Profile': '1' }));
  db = await readDb();
  const vF = Object.values(db.voters).find((v) => v.key === fresh.code);
  assert.equal(Object.values(db.sessions).filter((vid) => vid === vF.id).length, 10);

  // the admin page: the action, the dialog and its red confirm (read from the code)
  const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'admin.js'), 'utf8');
  assert.ok(js.includes('data-act="revoke-card"') && js.includes("case 'revoke-card': revokeCardDialog(); break;"), 'admin: the action');
  assert.ok(js.includes("'ยกเลิกบัตรใบนี้'") && js.includes("go.classList.add('btn-danger-solid')"), 'admin: red confirm');
  assert.ok(js.includes('ยกเลิกบัตร ${r.revoked.code} แล้ว · คนที่ใช้บัตรนี้ต้องรับบัตรใหม่ที่จุดลงทะเบียน'), 'admin: the toast');
  assert.ok(js.includes("api('DELETE', `/api/admin/codes/${encodeURIComponent(key)}`)"), 'admin: calls the one-card route');

  ok(await req('PUT', '/api/admin/screen', { topicId: before.screen.topicId, mode: before.screen.mode }));
  ok(await req('DELETE', `/api/admin/topics/${T.id}`));
  ok(await req('PUT', '/api/admin/event', { accessMode: before.event.accessMode }));
  console.log('revoke one card: printed and desk, sessions and votes go, others and ZIP numbers stay, guards');
}

/* no paper backup cards: the desk's staff bar and the claim page's used/expired QR screen point to a staff phone and
   "รับบัตรให้อีกคน"; the admin "จอใหญ่" tab says "รอบคะแนนพิเศษ" for a round with guest voting off, not "โหวตแล้ว 0 คน" */
function deskAndScreenTabChecks() {
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', 'js', f), 'utf8');
  const checkin = read('checkin.js'), claim = read('claim.js'), js = read('admin.js');
  assert.ok(!/กระดาษ/.test(checkin), 'desk screen: no paper card line');
  assert.match(checkin, /<span class="d-note">สแกนไม่ได้ → ใช้มือถือเจ้าหน้าที่ กด “รับบัตรให้อีกคน”<\/span>/, 'desk screen: staff phone and "รับบัตรให้อีกคน"');
  const expired = claim.slice(claim.indexOf('function renderExpired'), claim.indexOf('let ticketUsed'));
  assert.ok(!/กระดาษ/.test(claim), 'claim page: no paper card line');
  assert.match(expired, /<p class="c-paper">สแกนไม่ได้\? แจ้งเจ้าหน้าที่ เจ้าหน้าที่รับบัตรให้ด้วยมือถือของเจ้าหน้าที่ได้<\/p>/, 'claim page: ask staff');
  // run the admin helper itself
  const src = /const screenVoted = \(t\) => \([^]*?\n  : `[^`]*`\);/.exec(js);
  assert.ok(src, 'admin: screenVoted helper');
  const screenVoted = new Function('nf', `${src[0]}\nreturn screenVoted;`)((n) => String(n));
  assert.equal(screenVoted({ guestVoting: false, voters: 0 }), 'รอบคะแนนพิเศษ', 'screen tab: special-points round');
  assert.equal(screenVoted({ guestVoting: false, voters: 3 }), 'รอบคะแนนพิเศษ · โหวตที่แขกส่งไว้แล้ว 3 ใบยังนับรวม', 'screen tab: earlier votes still count');
  assert.equal(screenVoted({ guestVoting: true, voters: 5 }), 'โหวตแล้ว 5 คน', 'screen tab: guest round');
  const tab = js.slice(js.indexOf('function screenPreview'), js.indexOf('function revealControls') > 0 ? js.indexOf('function revealControls') : js.indexOf('/* ---------- tab: results'));
  assert.ok(!tab.includes('โหวตแล้ว ${nf(t.voters)} คน'), 'screen tab: every turnout line goes through screenVoted');
  assert.equal((tab.match(/\$\{screenVoted\(t\)\}/g) || []).length, 3, 'screen tab: preview, open and closed lines');
  console.log('desk/claim: no paper cards; screen tab: special-points round label');
}

/* QA round 6, guests: a cancelled card says so (410) when scanned or typed, without counting as a wrong code, and the
   server keeps only its code and time until "ลบรหัสโหวตทั้งหมด"; a desk QR replaced on expiry stays claimable 30 s
   (not after "เปลี่ยน QR"), still once; the big screen gets no id for a draft outside the intro; a guest's entry
   carries guestVoting. A server of its own (fresh limits, a desk ticket that is already old), on its own data folder. */
async function qa6GuestChecks() {
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
  const vote = read('js/vote.js'), party = read('js/party.js'), css = read('css/vote.css');
  // the pages
  assert.match(vote, /catch \(e\) \{ S\.joinNote = ''; throw e; \}/, 'vote: a failed join clears the "signed out" note');
  assert.match(vote, /value="\$\{esc\(prefillCode \|\| ''\)\}"/, 'vote: the card code is prefilled only until it joined or was cancelled');
  assert.ok(vote.includes("'โหวตที่เพิ่งกดยังไม่ได้ส่ง เข้าร่วมแล้วเลือกใหม่อีกครั้ง'"), 'vote: an unsent pick is pointed out');
  assert.match(vote, /const gone = mode === 'code' && cardGone\(\{ code: val \}, err2\);/, 'vote: a typed cancelled code is named');
  assert.match(vote, /document\.addEventListener\('visibilitychange', async \(\) => \{\n\s*if \(document\.hidden \|\| !S\.pub \|\| !S\.token/, 'vote: sign-in checked again when the page is shown');
  assert.match(css, /\.two-btn \{ display: grid; grid-template-columns: repeat\(auto-fit, minmax\(min\(100%, 8\.5rem\), 1fr\)\);/, 'vote.css: two buttons wrap on narrow screens');
  assert.match(css, /\.other-card > \* \{ min-width: 0; \}/, 'vote.css: the other-card panel never overflows');
  assert.match(party, /function entryState\(e\) \{[^]*?if \(typeof e\.guestVoting === 'boolean' \? !e\.guestVoting : bonusTopic\(e\.topicId\)\)/, 'party: the entry says its own round kind first');

  const port = PORT + 1000, base = `http://localhost:${port}`;
  const run = async (dbJson, fn) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cv-qa6-')), pw = randomPw();
    fs.writeFileSync(path.join(dir, 'db.json'), JSON.stringify(dbJson));
    const p = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
      env: { ...process.env, PORT: port, DATA_DIR: dir, ADMIN_PASSWORD: pw, TRUST_PROXY: '', HTTPS_PORT: '', ENV_FILE: path.join(dir, 'none.env'), BREVO_API_KEY: '', GDRIVE_KEY_FILE: '' },
      stdio: ['ignore', 'ignore', 'inherit'],
    });
    try {
      let up = false;
      for (let i = 0; i < 50 && !up; i++) { try { await fetch(base + '/'); up = true; } catch { await new Promise((r) => setTimeout(r, 100)); } }
      assert.ok(up, 'qa6 server started');
      const login = await fetch(base + '/api/admin/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: pw }) });
      const ck = login.headers.get('set-cookie').split(';')[0];
      const call = async (method, url, body, headers = {}) => {
        const r = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', cookie: ck, ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
        const text = await r.text(); let data; try { data = JSON.parse(text); } catch { data = text; }
        return { status: r.status, data };
      };
      const readDb = async () => { await new Promise((r) => setTimeout(r, 400)); return JSON.parse(fs.readFileSync(path.join(dir, 'db.json'), 'utf8')); };
      await fn(call, readDb);
    } finally {
      await new Promise((r) => { p.once('exit', r); p.kill('SIGTERM'); });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
  const tk = () => crypto.randomBytes(16).toString('hex');

  // 1 · cancelled cards; 3 · desk grace; 5 · screen; 6 · entries
  const A = tk(), old = Date.now() - 10 * 1000;
  await run({ event: { name: 'qa6', accessMode: 'code', publicUrl: '', departments: [] }, desk: { ticket: { t: A, exp: old }, handed: 0 } }, async (call, readDb) => {
    // a ticket that ran out 10 s ago and is replaced now stays claimable until 30 s after it ran out, once
    const d1 = ok(await call('POST', '/api/admin/desk', {}));
    assert.ok(d1.expiresIn > 50000, 'desk: a new ticket is shown');
    const B = (await readDb()).desk.ticket.t;
    assert.notEqual(B, A);
    const got = ok(await call('POST', '/api/desk/claim', { t: A }));
    assert.ok(got.code && got.token, 'desk: the replaced ticket still gives a card within the grace');
    assert.equal((await call('POST', '/api/desk/claim', { t: A })).status, 410, 'desk: still one claim per ticket');
    // "เปลี่ยน QR" ends the shown ticket at once, with no grace
    ok(await call('POST', '/api/admin/desk', { skip: true }));
    assert.equal((await call('POST', '/api/desk/claim', { t: B })).status, 410, 'desk: a skipped ticket stops at once');
    const C = (await readDb()).desk.ticket.t;
    ok(await call('POST', '/api/desk/claim', { t: C }));
    ok(await call('POST', '/api/admin/desk', {}));
    assert.equal((await call('POST', '/api/desk/claim', { t: C })).status, 410, 'desk: a claimed ticket gives no second card');

    // cancelled card: scanned and typed say so (410); typed tries never count as wrong codes
    ok(await call('POST', '/api/admin/codes', { count: 3 }));
    const list = ok(await call('GET', '/api/admin/codes?qr=0')).codes;
    const [c1, c2] = list, sigOf = (c) => new URL(c.link).searchParams.get('s');
    const H = { 'X-Voter-Token': ok(await call('POST', '/api/join', { code: c1.code, sig: sigOf(c1) })).token };
    ok(await call('DELETE', `/api/admin/codes/${c1.code}`));
    assert.equal((await call('GET', '/api/me', undefined, H)).status, 401, 'cancelled: the phone is signed out');
    const scan = await call('POST', '/api/join', { code: c1.code, sig: sigOf(c1) });
    assert.equal(scan.status, 410); assert.equal(scan.data.error, 'บัตรใบนี้ถูกยกเลิกแล้ว ขอบัตรใบใหม่ที่โต๊ะลงทะเบียน', 'cancelled: QR says so');
    for (let i = 0; i < 25; i++) {
      const typed = await call('POST', '/api/join', { code: i % 2 ? c1.code.toLowerCase() : c1.code });
      assert.equal(typed.status, 410, `cancelled: typed says so, never limited (${i})`);
    }
    assert.equal((await call('POST', '/api/join', { code: 'ZZZZ9999' })).status, 404, 'cancelled tries did not use up the wrong-code limit');
    assert.equal((await call('POST', '/api/join', { code: c1.code, sig: 'wrong' })).status, 410, 'cancelled: a bad signature is a typed try');
    let db = await readDb();
    const code1 = c1.code.replace(/[^A-Z0-9]/g, '');
    assert.deepEqual(Object.keys(db.revoked), [code1], 'only the cancelled code is kept');
    assert.ok(typeof db.revoked[code1] === 'string' && !Number.isNaN(Date.parse(db.revoked[code1])), 'with only the time');
    ok(await call('POST', '/api/join', { code: c2.code, sig: sigOf(c2) })); // other cards still join
    // nothing public tells whether a code exists or was cancelled
    for (const u of ['/api/state', '/api/screen/state']) assert.ok(!JSON.stringify(ok(await call('GET', u))).includes(code1), `no cancelled code in ${u}`);
    // "ลบรหัสโหวตทั้งหมด" forgets them: the code is just unknown again
    ok(await call('DELETE', '/api/admin/codes'));
    db = await readDb();
    assert.deepEqual(db.revoked, {}, 'delete all codes: cancelled notes go too');
    assert.equal((await call('POST', '/api/join', { code: c1.code })).status, 404, 'after delete all: unknown code');

    // 5 · a draft on the big screen outside the intro: no id; during the intro it is named
    const T = ok(await call('POST', '/api/admin/topics', { title: 'ร่างลับ', maxVotes: 1 }));
    ok(await call('POST', `/api/admin/topics/${T.id}/contestants`, { number: '1', name: 'คนแรก' }));
    ok(await call('PUT', '/api/admin/screen', { topicId: T.id, mode: 'hidden' }));
    const firstData = async (u) => {
      const c = new AbortController();
      const r = await fetch(base + u, { signal: c.signal });
      const rd = r.body.getReader(); let txt = '';
      while (!txt.includes('\n\n')) { const { value: v, done } = await rd.read(); if (done) break; txt += new TextDecoder().decode(v); }
      c.abort();
      return JSON.parse(txt.split('data: ')[1].split('\n')[0]);
    };
    assert.equal(ok(await call('GET', '/api/screen/state')).screen.topicId, null, 'screen: no draft id outside the intro');
    assert.equal((await firstData('/api/screen/stream')).screen.topicId, null, 'screen stream: no draft id outside the intro');
    assert.ok(!JSON.stringify(ok(await call('GET', '/api/screen/state'))).includes(T.id), 'screen: the draft id appears nowhere');
    ok(await call('PUT', '/api/admin/screen', { topicId: T.id, mode: 'intro' }));
    assert.equal(ok(await call('GET', '/api/screen/state')).screen.topicId, T.id, 'screen: the intro names its topic');
    ok(await call('PUT', '/api/admin/topics/' + T.id, { status: 'open' }));
    ok(await call('PUT', '/api/admin/screen', { topicId: T.id, mode: 'hidden' }));
    assert.equal(ok(await call('GET', '/api/screen/state')).screen.topicId, T.id, 'screen: an open topic is named');

    // 6 · a guest's entry says whether guests vote in its topic, also for a draft in no public list
    const R = ok(await call('POST', '/api/admin/topics', { title: 'คะแนนพิเศษ', maxVotes: 1 }));
    ok(await call('PUT', `/api/admin/topics/${R.id}`, { guestVoting: false, entries: { open: true, mode: 'auto' } }));
    ok(await call('PUT', `/api/admin/topics/${T.id}`, { entries: { open: true, mode: 'auto' } }));
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const D = { 'X-Entry-Device': tk() };
    const eR = ok(await call('POST', '/api/entries', { name: 'มายด์', dept: 'CS', concept: 'ชุด', photo: png, topicId: R.id }, D)).entry;
    assert.equal(eR.guestVoting, false, 'entry: special-points round');
    const eT = ok(await call('POST', '/api/entries', { name: 'มายด์', dept: 'CS', concept: 'ชุด', photo: png, topicId: T.id }, D)).entry;
    assert.equal(eT.guestVoting, true, 'entry: guest round');
    ok(await call('PUT', `/api/admin/topics/${R.id}`, { entries: { open: false, mode: 'auto' } }));
    const mine = ok(await call('GET', '/api/entries/mine', undefined, D)).entries;
    assert.equal(mine.find((e) => e.id === eR.id).guestVoting, false, 'entry: still known once the draft stops taking photos');
  });

  // a ticket that ran out more than 30 s ago gets no grace when it is replaced
  const Z = tk();
  await run({ event: { name: 'qa6', accessMode: 'code', publicUrl: '', departments: [] }, desk: { ticket: { t: Z, exp: Date.now() - 40 * 1000 }, handed: 0 } }, async (call) => {
    ok(await call('POST', '/api/admin/desk', {}));
    assert.equal((await call('POST', '/api/desk/claim', { t: Z })).status, 410, 'desk: no grace past 30 s');
  });
  console.log('qa6 guest: cancelled card 410 (QR and typed, not limited, cleared with all codes), desk QR grace, no draft id on the screen, entry guestVoting');
}

/* QA6 admin: the cancel-one-card dialog warns when results may be out; the Slack buttons wrap on phones; card-list
   search by number ("7", "card-007.png") puts that card first; focus after a photo review; no keyboard on open on
   phones; the screen tab says "รอบ" for a special-points round (read from the code, helpers run here) */
function adminQa6Checks() {
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
  const js = read('js/admin.js'), css = read('css/admin.css');
  const slice = (from, to) => { const i = js.indexOf(from), j = js.indexOf(to, i); assert.ok(i >= 0 && j > i, `admin.js: ${from}`); return js.slice(i, j); };
  const esc = (v) => String(v).replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`), nf = (n) => String(n), icon = () => '';

  // M1: the warning, run with a stand-in state
  const warnSrc = slice('function rcResultsWarning()', '\n}\n') + '\n}';
  const warn = (st) => new Function('A', 'findT', 'esc', 'nf', 'icon', `${warnSrc}\nreturn rcResultsWarning();`)(
    { st }, (id) => st.topics.find((t) => t.id === id), esc, nf, icon);
  const T = (id, status, title = id) => ({ id, status, title });
  assert.equal(warn({ screen: { mode: 'live', topicId: 'a' }, topics: [T('a', 'open')] }), '', 'revoke: no warning before any result');
  const w1 = warn({ screen: { mode: 'reveal', topicId: 'a' }, topics: [T('a', 'closed', 'ชุด<สวย>')] });
  assert.ok(w1.includes('banner-warning') && w1.includes('ยกเลิกหลังประกาศผล ผลอาจเปลี่ยน'), 'revoke: banner when revealing');
  assert.ok(w1.includes('จอใหญ่กำลังประกาศผล “ชุด&#60;สวย&#62;” อยู่') && !w1.includes('<สวย>'), 'revoke: names the screen topic, escaped');
  assert.ok(!w1.includes('ปิดแล้ว:'), 'revoke: the topic on screen is not listed twice');
  const w3 = warn({ screen: { mode: 'reveal', topicId: 'a' }, topics: [T('a', 'closed'), T('b', 'closed')] });
  assert.ok(w3.includes('หัวข้ออื่นที่ปิดแล้ว: “b”'), 'revoke: other closed topics');
  const w2 = warn({ screen: { mode: 'hidden', topicId: '' }, topics: [T('a', 'closed'), T('b', 'closed'), T('c', 'closed'), T('d', 'closed'), T('e', 'open')] });
  assert.ok(w2.includes('หัวข้อที่ปิดแล้ว: “a”, “b”, “c” และอีก 1 หัวข้อ') && !w2.includes('จอใหญ่กำลัง'), 'revoke: closed topics listed');
  assert.ok(js.includes('${c.used ? rcResultsWarning() : \'\'}<div class="rc-card">'), 'revoke: banner only for a used card');
  assert.ok(js.includes('<li>ถ้าประกาศผลไปแล้ว ผลและอันดับอาจเปลี่ยน และจอใหญ่แสดงผลใหม่ทันที</li>'), 'revoke: the used-card line');

  // L1: the long Slack button labels wrap on phones
  assert.match(css, /\.card-zip \.cz-slack \.btn \{ white-space: normal;[^}]*height: auto;/, 'admin.css: Slack buttons wrap');
  assert.match(css, /\.banner b \{ overflow-wrap: anywhere; \}/, 'admin.css: a long vote link in a banner breaks');
  assert.match(css, /\.dept-list \.badge \{[^}]*white-space: normal; overflow-wrap: anywhere; \}/, 'admin.css: long department names wrap');

  // L2: number search, run with the dialog's own helpers
  const keySrc = slice('const key = (s) =>', '\n');
  const helpers = slice('const numOf = (t) =>', '    const row = (c) =>');
  const H = new Function(`${keySrc}\n${helpers}\nreturn { numOf, exact, match };`)();
  const cards = [{ no: 17, kind: 'card', code: 'AAAA0007' }, { no: 7, kind: 'desk', code: 'BBBBBBBB' }, { no: 7, kind: 'card', code: 'CCCCCCCC' }, { no: 70, kind: 'card', code: 'DDDDDDDD', name: 'ทีม 7' }];
  const rankSrc = slice('const rank = (c) =>', '\n');
  const search = (q) => { const n = H.numOf(q), list = cards.filter((c) => H.match(c, q)); const rank = new Function('exact', 'n', `${rankSrc}\nreturn rank;`)(H.exact, n); if (n) list.sort((x, y) => rank(x) - rank(y)); return list.map((c) => `${c.kind}${c.no}`); };
  assert.deepEqual(search('7'), ['card7', 'desk7', 'card17', 'card70'], 'card list: "7" puts printed card 7 first, then desk 7, then other matches');
  assert.deepEqual(search('007'), ['card7', 'desk7', 'card17'], 'card list: "007" is card 7 first');
  assert.deepEqual(search('card-007'), ['card7'], 'card list: "card-007" finds printed card 7');
  assert.deepEqual(search('CARD-007.png'), ['card7'], 'card list: the ZIP file name finds it');
  assert.deepEqual(search('card-008'), [], 'card list: no card 8');
  assert.deepEqual(search('dddd'), ['card70'], 'card list: code search unchanged');
  assert.ok(js.includes("if (n) list.sort((x, y) => rank(x) - rank(y));"), 'card list: sorted in draw()');

  // L3: review actions go through reviewAct, which moves focus on
  for (const a of ['/approve`, { topicId })', '/reject`)', '/change/approve`)', '/change/reject`)']) {
    assert.ok(js.includes(`reviewAct(b, () => api('POST', \`/api/admin/entries/\${id}${a}`), `admin: ${a} through reviewAct`);
  }
  const ra = slice('async function reviewAct(', '\n}\n');
  assert.ok(ra.includes('btn.focus({ preventScroll: true })') && ra.includes('[data-act="in-open"]') && ra.includes("'#entry-topic'"), 'admin: next row, then the intake switch');

  // L4: no search focus on touch phones; sticky search on narrow screens
  assert.ok(js.includes("focus: matchMedia('(pointer: coarse)').matches ? '.cl-wrap' : undefined"), 'card list: no keyboard on phones');
  assert.ok(js.includes("if (typeof opts.focus === 'string') dlg.querySelector(opts.focus)?.focus({ preventScroll: true });"), 'formDialog: focus by selector');
  assert.match(css, /\.cl-tools \{ position: sticky; top: 0;/, 'admin.css: sticky card-list tools on phones');

  // screen L1: "รอบ" wording for a special-points round in the screen tab
  const steps = new Function('icon', 'statusBadge', 'screenVoted', 'esc', `${slice('function modeSteps(', '\nfunction introControls')}\nreturn { modeSteps, modeControls };`)(icon, () => '', () => '', esc);
  const bonusOpen = { id: 'x', status: 'open', guestVoting: false, contestants: [{}], results: [] };
  const guestOpen = { ...bonusOpen, guestVoting: true };
  assert.ok(steps.modeSteps(bonusOpen, { mode: 'live' }).includes('ปิดรอบก่อน') && steps.modeSteps(guestOpen, { mode: 'live' }).includes('ปิดโหวตก่อน'), 'screen tab: ปิดรอบก่อน');
  const c1 = steps.modeControls(bonusOpen, { mode: 'live' }), c2 = steps.modeControls(guestOpen, { mode: 'live' });
  assert.ok(c1.includes('ประกาศผลได้หลังปิดรอบ') && c1.includes('ปิดรอบนี้') && !c1.includes('ปิดโหวต'), 'screen tab: open special-points round');
  assert.ok(c2.includes('ประกาศผลได้หลังปิดโหวต') && c2.includes('ปิดโหวตหัวข้อนี้'), 'screen tab: open guest round unchanged');
  assert.ok(js.includes("t.guestVoting === false ? 'ผลกำลังจะประกาศ…' : 'ผลโหวตกำลังจะประกาศ…'"), 'screen tab: preview drum line');
  assert.ok(js.includes("`จอขึ้น “${t.guestVoting === false ? 'ผลกำลังจะประกาศ…' : 'ผลโหวตกำลังจะประกาศ…'}”`"), 'screen tab: reveal controls heading');
  console.log('admin QA6: revoke results warning, Slack buttons wrap, card number search, review focus, phone card list, round wording');
}

/* QA round 6, landing page and docs: the hero counts a finalist copied into a later round once; Live Score takes the
   gold once every topic is closed; a booth sheet already kept on the phone whose organisers' copy failed says so,
   hides "เก็บลงเครื่องอย่างเดียว" and never names Google Drive; the docs name the live button as on screen, list why
   a guest is signed out, and .env.example lists every setting the README table has */
function qa6DocsChecks() {
  const root = path.join(__dirname, '..');
  const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
  const js = read('public/js/party.js');
  // run the hero's count on two rounds sharing a finalist
  const count = /const people = (new Set\(topics\.flatMap\(\(t\) => t\.contestants\.map\(\(c\) => c\.name\)\)\)\.size);/.exec(js);
  assert.ok(count, 'party: the hero counts distinct contestants');
  const people = new Function('topics', `return ${count[1]};`);
  assert.equal(people([{ contestants: [{ name: 'เอ' }, { name: 'บี' }, { name: 'ซี' }] }, { contestants: [{ name: 'เอ' }, { name: 'บี' }] }]), 3, 'hero: copied finalists counted once');
  assert.match(js, /const allClosed = topics\.length > 0 && topics\.every\(\(t\) => t\.status === 'closed'\);/, 'party: every topic closed');
  assert.match(js, /classList\.toggle\('bonus-round', bonusRound \|\| allClosed\)/, 'party: gold Live Score when all closed');
  // the save banner: kept on the phone (download or share sheet) and only the copy failed
  assert.equal((js.match(/R\.kept = true;/g) || []).length, 2, 'party: download and share both mark the sheet kept');
  assert.match(js, /\$\('#saveLocal'\)\.hidden = s !== 'fail' \|\| !!R\.kept;/, 'party: no "keep on phone only" once kept');
  assert.ok(js.includes("R.kept ? 'เก็บรูปลงเครื่องแล้ว แต่ส่งสำเนาให้ผู้จัดไม่สำเร็จ กด “ลองอีกครั้ง”'"), 'party: kept-but-copy-failed message');
  assert.ok(js.includes("'บันทึกไม่สำเร็จ กด “ลองอีกครั้ง” หรือเก็บรูปลงเครื่องอย่างเดียว'"), 'party: nothing kept yet');
  assert.match(js, /kept: false, upload/, 'party: a new sheet starts not kept');
  assert.match(js, /kept\.then\(renderSave\)/, 'party: a late share sheet re-renders the banner');
  // guest-facing text (string literals, not comments) never names the storage
  const literals = js.replace(/\/\*[^]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/ \/\/ .*$/gm, '');
  assert.ok(!/['"`][^'"`\n]*(Drive|ไดรฟ์)[^'"`\n]*['"`]/.test(literals), 'party: no guest text mentions Google Drive');
  assert.ok(!/Drive|ไดรฟ์/.test(read('public/index.html')), 'landing page: no Google Drive wording');
  // docs
  for (const f of ['README.md', 'README.th.md']) assert.ok(!read(f).includes('โชว์คะแนนสด'), `${f}: live button named "คะแนนสด"`);
  const trouble = read('docs/troubleshooting.md');
  for (const s of ['บัตรใบนี้ถูกยกเลิกแล้ว ขอบัตรใบใหม่ที่โต๊ะลงทะเบียน', '"ลบรหัสโหวตทั้งหมด"', 'เครื่องที่ 11', 'ราว 30 วินาที'])
    assert.ok(trouble.includes(s), `troubleshooting.md: ${s}`);
  const desk = read('docs/checkin-guide.md');
  for (const s of ['บัตรใบนี้ถูกยกเลิกแล้ว ขอบัตรใบใหม่ที่โต๊ะลงทะเบียน', 'ราว 30 วินาที']) assert.ok(desk.includes(s), `checkin-guide.md: ${s}`);
  for (const f of ['docs/screen-operator-guide.md', 'docs/event-day-checklist.md']) assert.match(read(f), /แค่ 6 ช่อง/, `${f}: projector PC runs only /screen`);
  const env = read('.env.example');
  for (const v of ['TRUST_PROXY', 'TLS_CERT', 'TLS_KEY', 'DATA_DIR']) assert.match(env, new RegExp(`^# ${v}=`, 'm'), `.env.example: ${v} as a commented line`);
  const readmeVars = new Set([...read('README.md').matchAll(/^\| `([A-Z_]+)`/gm)].map((m) => m[1]));
  readmeVars.delete('ENV_FILE'); // names the settings file itself
  for (const v of readmeVars) assert.ok(new RegExp(`^#? ?${v}=`, 'm').test(env), `.env.example lists ${v}`);
  console.log('QA6 landing/docs: distinct contestants, gold Live Score when closed, booth copy failure, docs');
}

/* ================= "เริ่มใหม่ทั้งหมด": back to a fresh db.json without a restart ================= */
async function factoryResetChecks() {
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const readDb = async () => { await new Promise((r) => setTimeout(r, 400)); return JSON.parse(fs.readFileSync(path.join(DATA, 'db.json'), 'utf8')); };
  const reset = (confirm = 'เริ่มใหม่', h = {}) => req('POST', '/api/admin/factory-reset', { confirm }, h);
  const sigOf = (c) => new URL(c.link).searchParams.get('s');
  await mailIdle();
  ok(await req('PUT', '/api/admin/event', { accessMode: 'code', name: 'งานซ้อมก่อนล้าง', departments: ['IT', 'HR'] }));
  ok(await req('PUT', '/api/admin/bonus-types', { types: [{ name: 'มาลัยซ้อม', points: 5 }] }));
  const T = ok(await req('POST', '/api/admin/topics', { title: 'ซ้อมเริ่มใหม่', maxVotes: 1 }));
  const C = ok(await req('POST', `/api/admin/topics/${T.id}/contestants`, { number: '1', name: 'ผู้ซ้อม', photo: png }));
  assert.ok(C.photo && C.photo.startsWith('/uploads/'), 'rehearsal contestant has a photo');
  assert.equal((await fetch(BASE + C.photo)).status, 200, 'photo served before the reset');
  ok(await req('PUT', `/api/admin/topics/${T.id}`, { status: 'open' }));
  ok(await req('POST', '/api/admin/mail/recipients', { text: 'factory-reset@example.com' }));
  const mailCode = ok(await req('GET', '/api/admin/mail')).recipients.find((x) => x.email === 'factory-reset@example.com').code;
  ok(await req('POST', '/api/admin/codes', { count: 2 }));
  const list = ok(await req('GET', '/api/admin/codes'));
  const old = list.codes[list.codes.length - 1];
  const H = { 'X-Voter-Token': ok(await req('POST', '/api/join', { code: old.code, sig: sigOf(old) })).token };
  ok(await req('POST', '/api/vote', { topicId: T.id, picks: [C.id] }, H));

  // guards: admin only, same-site only, the typed word, then refused while votes or printed cards exist
  const adminCookie = cookie; cookie = '';
  assert.equal((await reset()).status, 401, 'factory reset: admin only');
  cookie = adminCookie;
  assert.equal((await reset('เริ่มใหม่', { 'Sec-Fetch-Site': 'cross-site' })).status, 403, 'factory reset: other sites refused');
  for (const bad of [null, '', 'ล้างผล', 'เริ่มใหม่ ']) {
    const r = await reset(bad);
    assert.equal(r.status, 400, `wrong confirm ${bad}`); assert.match(r.data.error, /พิมพ์คำว่า "เริ่มใหม่"/);
  }
  let r = await reset();
  assert.equal(r.status, 409, 'refused while votes exist'); assert.match(r.data.error, /ล้างผลโหวตทั้งหมด/);
  ok(await req('POST', '/api/admin/reset-votes', { confirm: 'ล้างผล' }));
  r = await reset();
  assert.equal(r.status, 409, 'refused while printed cards exist'); assert.match(r.data.error, /ลบรหัสโหวตทั้งหมด/);
  assert.ok(ok(await req('GET', '/api/admin/state')).topics.some((t) => t.id === T.id), 'a refused reset changed nothing');
  ok(await req('DELETE', '/api/admin/codes'));
  const before = await readDb();
  assert.ok(before.mail.recipients.length && before.bonusTypes.length, 'rehearsal email list and special point types exist');

  // the reset itself: emailed codes do not block it
  const st = ok(await reset());
  assert.deepEqual(st.topics, [], 'topics gone');
  assert.deepEqual(st.bonusTypes, [], 'special point types gone');
  assert.deepEqual(st.entries, [], 'guest entries gone');
  assert.equal(st.roster.count, 0, 'name-mode roster gone');
  assert.equal(st.mail.total, 0, 'email list gone');
  assert.equal(st.codes.total, 0); assert.equal(st.desk.handed, 0); assert.equal(st.voterCount, 0); assert.equal(st.ballotCount, 0);
  assert.deepEqual(st.event, { name: 'งานเลี้ยงปีใหม่', accessMode: 'code', publicUrl: '', departments: [] }, 'event settings back to default');
  assert.deepEqual(st.screen, { topicId: null, mode: 'hidden', revealStep: 0, introIndex: 0 }, 'big screen back to default');
  ok(await req('GET', '/api/admin/state')); // the same admin cookie still works
  assert.equal((await fetch(BASE + C.photo)).status, 404, 'old contestant photo deleted');
  assert.deepEqual(ok(await req('GET', '/api/state')).topics, [], 'voters see no old topic');
  assert.ok(!JSON.stringify(ok(await req('GET', '/api/screen/state'))).includes('ซ้อมเริ่มใหม่'), 'big screen shows no old topic');
  assert.equal((await req('GET', '/api/me', undefined, H)).status, 401, 'old session ended');
  assert.notEqual((await req('POST', '/api/join', { code: old.code, sig: sigOf(old) })).status, 200, 'old card link no longer joins');
  assert.notEqual((await req('POST', '/api/join', { code: mailCode })).status, 200, 'old emailed code no longer joins');
  const after = await readDb();
  assert.equal(after.secret, before.secret, 'QR signing secret kept');
  assert.equal(after.adminPwFp, before.adminPwFp, 'password fingerprint kept');
  assert.ok(before.cardNo > 0, 'cards were numbered before'); assert.equal(after.cardNo, 0, 'card numbering starts again');
  assert.ok(after.seq >= before.seq, 'id sequence kept');
  assert.deepEqual(after.mail.hourly, before.mail.hourly, 'emails sent per hour kept (daily limit)');
  assert.deepEqual(Object.keys(after.adminSessions).sort(), Object.keys(before.adminSessions).sort(), 'admin sessions kept');
  assert.deepEqual([after.topics, after.entries, after.roster, after.bonusTypes, after.mail.recipients], [[], [], [], [], []], 'db.json is fresh');
  assert.deepEqual([after.codes, after.voters, after.sessions, after.ballots, after.bonus, after.revoked], [{}, {}, {}, {}, {}, {}]);
  // new cards start again at card-001, and their links work
  ok(await req('POST', '/api/admin/codes', { count: 1 }));
  const fresh = ok(await req('GET', '/api/admin/codes'));
  assert.deepEqual(fresh.codes.map((c) => c.no), [1], 'first new card is number 1 again');
  ok(await req('POST', '/api/join', { code: fresh.codes[0].code, sig: sigOf(fresh.codes[0]) }));
  ok(await req('POST', '/api/admin/reset-votes', { confirm: 'ล้างผล' }));
  ok(await req('DELETE', '/api/admin/codes'));
  ok(await req('POST', '/api/admin/codes', { count: 1 }));
  assert.deepEqual(ok(await req('GET', '/api/admin/codes')).codes.map((c) => c.no), [2], '"ลบรหัสโหวตทั้งหมด" still continues the numbers');
  ok(await req('DELETE', '/api/admin/codes'));
  // the admin page: the button, its hint and the dialog's lists
  const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'admin.js'), 'utf8');
  assert.ok(js.includes('data-act="factory-reset"') && js.includes("api('POST', '/api/admin/factory-reset', { confirm: 'เริ่มใหม่' })"), 'admin: button and request');
  for (const s of ['หัวข้อ', 'ประเภทคะแนนพิเศษ', 'รูปส่งประกวดจากแขก', 'รายชื่ออีเมล', 'รายชื่อโหมดชื่อ', 'ตั้งค่างานกลับเป็นค่าเริ่มต้น', 'แอดมินยังล็อกอินอยู่', 'เลขบัตรเริ่มใหม่ที่ 001', 'tools/slack-cards/work/', 'รูปใน Google Drive ไม่ถูกลบ', 'ย้อนกลับไม่ได้'])
    assert.ok(js.includes(s), `admin: factory reset dialog says ${s}`);
  console.log('factory reset: guarded, keeps secret/admin sessions, restarts card numbers, removes topics, photos, lists and settings');
}

/* the admin's "ดูตัวอย่างหน้า" drawer: only /, /vote and /screen may be framed, and only by this site; admin pages,
   the desk, the claim page and every API stay unframeable. The drawer offers only those three pages (never /checkin,
   whose one-time QR a preview would replace) and each page honours the preview flag: no sound, camera, full screen
   or joining by itself */
async function adminPreviewChecks() {
  const head = async (u) => {
    const r = await fetch(BASE + u, { signal: AbortSignal.timeout(3000) });
    r.body?.cancel().catch(() => {});
    return { csp: r.headers.get('content-security-policy') || '', xfo: r.headers.get('x-frame-options') };
  };
  for (const u of ['/', '/index.html', '/vote', '/vote.html', '/screen', '/screen.html', '/vote?preview=1', '/screen?preview=1']) {
    const h = await head(u);
    assert.match(h.csp, /frame-ancestors 'self'(;|$)/, `${u}: framed by this site only`);
    assert.equal(h.xfo, 'SAMEORIGIN', u);
    assert.match(h.csp, /script-src 'self'/, `${u}: rest of the CSP unchanged`);
  }
  for (const u of ['/admin', '/admin.html', '/print', '/checkin', '/claim', '/api/state', '/api/admin/state', '/js/vote.js', '/votex', '/vote/x']) {
    const h = await head(u);
    assert.match(h.csp, /frame-ancestors 'none'/, `${u}: never framed`);
    assert.equal(h.xfo, 'DENY', u);
  }
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', 'js', f), 'utf8');
  const admin = read('admin.js');
  assert.ok(admin.includes('ดูตัวอย่างหน้า') && admin.includes('เปิดในแท็บใหม่ ↗') && admin.includes('แสดงในฐานะแขก'), 'admin: drawer button and texts');
  const at = admin.indexOf('const GP_PAGES'), pages = admin.slice(at, admin.indexOf('];', at));
  for (const [label, url] of [['หน้าแรก', "'/'"], ['หน้าโหวต', "'/vote'"], ['จอใหญ่', "'/screen'"]]) assert.ok(pages.includes(`'${label}', ${url}`), `admin preview offers ${label}`);
  assert.ok(!/checkin|print|claim|admin/.test(pages), 'admin preview never offers /checkin, /print, /claim or /admin');
  assert.ok(admin.includes("f.src = path + '?preview=1'") && admin.includes("f.name = 'cv-preview'"), 'admin: the frame carries the preview flag');
  assert.ok(admin.includes("setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms')"), 'admin: sandboxed frame without popups or top navigation');
  assert.ok(admin.includes("camera 'none'"), 'admin: no camera in the frame');
  assert.ok(admin.includes("f.src = 'about:blank'") && /function closePreview[^]*?dropPreviewFrame\(\)/.test(admin), 'admin: closing removes the frame (its stream closes)');
  const common = read('common.js');
  assert.ok(common.includes('if (window.self === window.top) return false;'), 'common: the flag only works inside a frame');
  assert.ok(common.includes('const SOUND_PAGE = !PREVIEW && '), 'common: no audio context in a preview');
  assert.ok(common.includes('function playClip(k) {\n  if (PREVIEW) return;'), 'common: no clips in a preview');
  assert.ok(common.includes('enable(button) {\n      if (PREVIEW)'), 'common: no music in a preview');
  const screen = read('screen.js');
  assert.ok(screen.includes('const toggleFs = () => (PREVIEW ? Promise.resolve()'), 'screen: no full screen in a preview');
  assert.ok(screen.includes("if (!PREVIEW && (e.key === 'f'"), 'screen: no F key in a preview');
  assert.ok(screen.includes("if (PREVIEW) fsBtn.hidden = $('#home').hidden = $('#snd').hidden = true;"), 'screen: corner buttons hidden in a preview');
  assert.ok(screen.includes('function hypePlay() {\n  if (PREVIEW ||'), 'screen: no shuffle music in a preview');
  const party = read('party.js');
  assert.ok(party.includes('const liveCamera = () => !PREVIEW && '), 'landing page: no camera in a preview');
  assert.ok(party.includes("accessMode === 'open' && !P.joining && !PREVIEW)"), 'landing page: a preview never joins by itself');
  assert.ok(read('vote.js').includes("if (mode === 'open' && PREVIEW) {"), 'vote page: a preview never joins by itself');
  // the flag itself, with and without a frame
  const from = common.indexOf('const PREVIEW = '), flag = common.slice(from, common.indexOf('})();', from) + 5);
  const run = (framed, search, name = '') => {
    const w = { name }; w.self = w; w.top = framed ? {} : w;
    return vm.runInNewContext(flag + '; PREVIEW', { window: w, location: { search }, URLSearchParams });
  };
  assert.equal(run(true, '?preview=1'), true, 'framed with the flag: preview');
  assert.equal(run(true, '', 'cv-preview'), true, 'framed, moved to another page inside the drawer: still a preview');
  assert.equal(run(false, '?preview=1'), false, 'a copied link opened on its own is the real page');
  assert.equal(run(true, ''), false, 'a frame without the flag is not a preview');
  console.log('admin preview: only /, /vote, /screen framed by this site; the drawer offers only those; preview pages stay silent');
}

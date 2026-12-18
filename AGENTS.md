# Instructions for AI assistants

This file is for AI coding assistants (Claude Code, Codex, Cursor and similar) working in this repository.
People should start with [README.md](README.md) (Thai: [README.th.md](README.th.md)).

## What this is

A contest voting app for company parties. One Node process serves the pages: the party landing page and photo booth
(`/`), guests' voting (`/vote`), admin (`/admin`), printable code cards (`/print`, admin), the big screen
(`/screen`), and the registration desk (`/checkin`, admin) with its claim page (`/claim`). State is kept in memory and
written to `data/db.json` (photos in `data/uploads/`).

| Path | What it holds |
|---|---|
| `README.md`, `README.th.md` | The README in English and its full Thai translation (same sections, tables and commands) |
| `server.js` | HTTP server, API, rules, rate limits, email queue |
| `smtp.js` | Small SMTP client for Gmail and company servers (no nodemailer) |
| `env.js` | Loads `.env`; values from the real environment win |
| `public/` | Pages and browser code. `js/common.js` has the shared live-update logic, `js/pow.js` the name-mode puzzle, `js/buddy.js` the otter beside the sign-in card |
| `public/js/cardimage.js` | Draws the vote card picture (event name, signed QR, code): the same image on `/claim` ("บันทึกรูปบัตร") and in the admin ZIP |
| `public/js/cardzip.js` | Admin "ดาวน์โหลดรูปบัตร (ZIP)": one PNG per printed code plus `index.csv`, built in the browser from `GET /api/admin/codes?qr=1` (no ZIP library) |
| `public/print.html`, `js/print.js` | Printable code cards, 21 per A4 sheet |
| `public/index.html`, `js/party.js`, `js/frames.js`, `css/party.css` | Landing page, photo booth and costume entries (from the "Staff Party" design); `fonts/party/` holds its fonts (OFL) |
| `docs/` | Thai guides for the people running the event: `user-guide.md` (+ PDF), `checkin-guide.md` (desk staff), `guest-guide/` (guest handout, PDF/PNG + HTML source), `event-day-checklist.md`, `troubleshooting.md`, `sales-table-sheet.md`, `screen-operator-guide.md`. Not copied into the Docker image (`.dockerignore`) |
| `SECURITY.md` | What was checked, what passed, accepted limits, what is not tested yet |
| `.env.example` | Settings template with every variable explained (no real secrets) |
| `Dockerfile`, `compose.yaml` | Container run; data in the `/data` volume |
| `scripts/smoke-test.js` | End-to-end test, including 200 simultaneous voters and email via a local Brevo stand-in |
| `scripts/mail-test.js` | Gmail/SMTP tests against local stand-in mail servers (needs `openssl`) |
| `scripts/demo.js` | Sample data on port 3456 (or `PORT`), admin password `demo` |
| `tools/slack-cards/` | `send-cards.js` sends each person their card picture (from the admin ZIP) in a Slack DM; `README.md` is the event-day runbook. Token only from `SLACK_BOT_TOKEN` (the shell, or `work/slack.env`, a copy of `slack.env.example`, passed with `node --env-file`); `work/` holds the cards, people, logs and token and is ignored by git and Docker (only its README and `zip/.gitkeep` are tracked); tested in the smoke test |

## Commands

```bash
npm install
node scripts/smoke-test.js     # must print ALL PASSED
node scripts/mail-test.js      # must print ALL PASSED
ADMIN_PASSWORD=... npm start   # or put settings in .env
```

Run both tests before you finish any change, and say plainly if you could not run them.

**Sending cards by Slack:** follow `tools/slack-cards/README.md` step by step (files only in `tools/slack-cards/work/`).
You may unzip, prepare `people.csv` and give the owner the commands. Never read, print or ask for the token in
`work/slack.env` (check it is there with `grep -c` only). The owner runs `--test-to` and `--send` themselves; ask
before a `--test-to` to anyone else, and never run `--send` or `--yes` yourself.

## Conventions

- Node 18 or later. Do not use APIs that need a newer Node.
- Keep runtime dependencies to the current four (`express`, `qrcode`, `@fontsource/anuphan`, `jsqr` for reading a
  card picture on phones without a built-in QR reader). Ask before adding one.
- Text users see on screen, in emails and in error messages is **Thai**. Code comments, docs and commit messages are
  **English**, except the Thai guides in `docs/` and `README.th.md`, the Thai twin of `README.md`.
- Settings come from environment variables or `.env`. Never commit `.env` or `data/`.
- Tests must not contain real or fixed passwords; generate them at run time.
- Update `README.md` when behaviour or settings change. README.md and README.th.md must say the same thing; change both
  together (commands, env names and UI labels stay as they are). Update the Thai guides in `docs/` when the screens, buttons or
  steps they describe change (their button names are quoted exactly).
- The admin page has two layouts. At 1440 px and wider (`WIDE` in `admin.js`, kept in step with the `min-width` in
  `admin.css`) it is a control panel: topic list left, **one** opened topic right (opening another replaces it),
  screen controls beside the cheer card, results picker left, the two settings groups side by side. The
  one-open-topic rule applies only there; below 1440 px any number of topics open in place in one column. `/vote` on a
  desktop is a 760 px column with contestants two per row; guests are mostly on phones.

## Do not undo these

Each line below fixes a real problem found by a security check. Keep it working, and keep or extend its test.

- **The server enforces every rule.** Picks per topic, closed topics, the entry method and change-of-mind are checked
  in `server.js`, never only in the browser. A topic with "ให้แขกโหวต" off (`topic.guestVoting === false`, a
  special-points-only round) refuses votes on the server; votes already cast stay and count.
- **Hidden scores stay hidden.** In "hide scores" mode, nothing a voter or the big screen receives (`/api/state`,
  `/api/screen/state`, `/api/stream`, `/api/screen/stream`) may contain vote counts or special points (bonus).
  Special points reach the big screen only in live mode and on the revealed podium, like votes.
- **Admin routes need the admin session.** Everything under `/api/admin` goes through `requireAdmin`, and state-changing
  requests the browser marks as cross-site are refused.
- **Only three guest pages may be framed, and only by this site.** `/`, `/vote` and `/screen` (and their `.html`
  names, GET/HEAD only) send `frame-ancestors 'self'` and `X-Frame-Options: SAMEORIGIN` for the admin's "ดูตัวอย่างหน้า"
  drawer; every other response, above all `/admin`, `/print`, `/checkin`, `/claim` and all of `/api/*`, keeps
  `frame-ancestors 'none'` and `DENY`. The drawer never offers `/checkin` (it would replace the desk's one-time QR) or
  `/print`, loads one page at a time only while open (the frame is removed on close or switch, so its stream closes),
  and frames it with `sandbox="allow-scripts allow-same-origin allow-forms"` (no popups, no top navigation) and camera,
  microphone, full screen and autoplay set to `'none'`. A page in that frame (`?preview=1` or frame name `cv-preview`,
  `PREVIEW` in `common.js`, ignored outside a frame) plays no sound, asks for no camera, never goes full screen and
  never joins by itself.
- **Everyone at the venue shares one IP.** Do not add per-IP lockouts that can stop real guests. Code mode lets a
  card's signed QR bypass the typed-code limiter; name mode uses a proof-of-work puzzle that gets harder instead of a
  lockout. `TRUST_PROXY` stays off unless a proxy is really in front.
- **Vote codes are long and signed.** New codes are 8 characters; QR links carry an HMAC signature.
- **Card links are admin-only.** The signed link and QR of each printed code (`GET /api/admin/codes`, used by `/print`
  and the card ZIP) are sent only behind `requireAdmin`, never in a public state or stream. Each picture or link is a
  vote right; the ZIP holds only printed codes (never emailed or desk codes) and pictures of unused ones only unless
  "รวมบัตรที่ใช้แล้ว" is ticked (its `index.csv`, like "ดาวน์โหลด index.csv ล่าสุด", lists every valid printed card).
- **Deleting codes ends their sessions.** Deleting printed codes (which also removes desk cards and resets the desk count) or an email recipient also removes the voters and
  sessions made with those codes, so a lost or stolen card stops working even if someone already joined with it.
  One printed or desk card can also be cancelled on its own at any time (`DELETE /api/admin/codes/:code`,
  "ยกเลิกบัตรใบนี้"): the code, its voters and sessions (through `dropSessions`, which resets `sessionIdx`), its votes in
  every topic and its Slack recipient go; other cards and the desk count stay. Emailed codes are refused there.
- **Card numbers are fixed.** Each printed card stores its number (`codes[CODE].no`, from `db.cardNo`, never reused,
  not even after deleting all codes), so `card-NNN` in a later ZIP, the card list and the Slack log always mean the
  same card. Only "เริ่มใหม่ทั้งหมด" (`POST /api/admin/factory-reset`) restarts numbering at 1; its dialog and the Slack
  runbook tell the admin to empty `tools/slack-cards/work/` first. `index.csv` lists every valid card with the server's export time; the Slack tool sends only from a list
  under 30 minutes old (`--allow-old-index` overrides) and never sends a card missing from it (cancelled).
- **"เริ่มใหม่ทั้งหมด" only runs on an emptied event.** `POST /api/admin/factory-reset` (typed word "เริ่มใหม่") is refused
  while any vote, voter, special point or printed/desk card exists, or emails are being sent, so a stray click cannot
  wipe a live event. It keeps `secret` (QR signatures), `adminSessions`, `adminPwFp`, `seq` and the emails-per-hour
  count, deletes photos only inside `data/uploads/` (never Drive) and clears in-memory cheers, caches and the mail queue.
- **The card list and Slack recipients are admin-only.** `/api/admin/cards` (names guests typed, who each card was
  sent to) and the `sentTo` import (`PUT /api/admin/cards/sent-to`: replace on import, capped rows, one line per
  field, length caps) never reach `/api/state`, `/api/screen/state`, the streams or `/api/me`. There is no public
  route that says whether a code exists apart from joining.
- **Sessions per voter are capped.** Each join adds a token through `addSession`, which keeps at most 10 per voter
  and drops the oldest, so joining with one valid code in a loop cannot grow `db.sessions` and `db.json` without end.
  Any new code path that creates a session must use `addSession`; bulk changes to `db.sessions` reset `sessionIdx`.
- **SMTP never sends a password or email without verified TLS.** Port 465 is TLS from the start; 587/25 must complete
  STARTTLS, or the client stops before `AUTH` and `MAIL`. Certificates are always verified (`rejectUnauthorized` is
  always true); company certificates are added with `SMTP_CA_FILE`, never by turning checks off.
- **The container is locked down.** `compose.yaml` keeps `read_only`, `cap_drop: [ALL]`, `no-new-privileges`,
  `mem_limit` and `pids_limit`; the app writes only to `/data` (and `/tmp`). The base image follows `node:lts-alpine` and every build pulls it fresh and runs `apk upgrade` (owner's choice, for security fixes on each build); do not pin it to an old version.
  A feature that needs to write elsewhere gets a volume, not a writable root filesystem.
- **Uploads are checked by content.** Photos must really be JPEG, PNG or WEBP; the declared type is not trusted.
- **User text is escaped** in pages and emails, line breaks are removed from email headers, and CSV cells that start
  with `=`, `+`, `-` or `@` are neutralised.
- **Desk tickets are one-time and never show a code.** The desk receives only a QR picture; a ticket is used up by the
  first claim (checked with 30 at once), expires after a minute (one replaced on expiry stays claimable 30 seconds
  more), and is replaced by "เปลี่ยน QR".
- **Topics not yet open stay private except during the intro**, and then only the contestants already introduced
  are sent. Live mode is refused for a draft and the screen state carries no ids, counts or voter count for one.
  A topic's "หมายเหตุ" (`remark`) is admin-only. Its "ข้อความถึงแขก" (`guestNote`) goes into the public state only
  while guest voting is off and the topic is not closed. Its own line under the title on `/vote` (`voteNote`, used
  when the admin unticks "ใช้ข้อความอัตโนมัติใต้ชื่อหัวข้อในหน้าโหวต", `voteNoteOn`) goes into the public state only
  while the topic is open and guests vote in it; the big screen page does not show it. A topic taking guest photos (`topic.entries.open`) shows guests only its id, title, whether photos go
  live at once, whether it is live and whether guests vote in it (`entries.topics` in the public state: `id`, `title`,
  `auto`, `live`, `guestVoting`, and `note`, the admin's own line for its "ยังไม่ได้ส่ง" card when
  "ใช้ข้อความอัตโนมัติในการ์ดส่งรูป" is unticked), never its contestants.
- **Cheers are only accepted during the intro, from joined guests, and are never written to disk.** Fixed emoji set,
  short single-line text, no links, blocked words, per-guest and room-wide limits, no sender identity sent anywhere.
- **Names given by the admin are fixed.** A name from the roster or an emailed recipient's name is never replaced from a
  phone. In code mode only, a guest gives their own name and department once after joining (`PUT /api/me/profile`,
  own session, same-origin, rate-limited, one line, name ≤ 40, department from the admin's list when there is one);
  the server refuses votes and cheers until it is complete. These go to admin pages only (`/api/admin/participants`
  and its CSV): never to `/api/state`, `/api/screen/state`, the streams or cheers, and never next to ballots. Open and
  name modes ask nothing; a nickname set there stays in that phone's storage.
- **Booth pictures and entries go through the server.** `/api/entries` is open to every visitor (the organisers want
  no sign-in to enter; only voting needs one): before reading the body it needs some topic taking photos, refuses cross-site
  requests and checks the room-wide limit, then takes at most 1 MB per photo and 1,000 entries in all. A joined guest is
  limited per voter and per the device key the page keeps in the phone's storage, anyone else per that key; the photo
  is checked before a try is used up. The device key is stored on every entry that sent one (joined or not), and an
  entry belongs to its voter or its device, so a phone whose session ended still owns its entry and cannot send a
  second one to the same topic. `/api/booth` is open to every visitor (the organisers want every saved sheet
  in Drive; the page sends a sheet only when the guest presses "บันทึกรูป"), so before reading the body it needs Drive on, refuses cross-site requests and checks the room-wide limit;
  JPEG only, checked by content. Drive uploads use a service account (`GDRIVE_KEY_FILE`, `GDRIVE_FOLDER_ID`) signed with
  node's `crypto` (no Google library); the key and folder are never sent to a page, and the key file stays out of git
  and the image (`.gitignore`, `.dockerignore`). Guest entries
  are set per topic (`topic.entries = { open, mode }`): the guest picks a topic taking photos, one entry per guest per
  topic; "ขึ้นทันที" (`auto`) adds it to that topic at once (the organisers want them on Live Score straight away);
  "รอแอดมินอนุมัติ" (`review`) keeps it private until approved. A closed topic takes no photos: closing it switches
  `entries.open` off (it cannot be switched on while closed), and the server refuses new photos, guest edits (waiting
  or approved) and approving waiting photos or staged changes for it until voting reopens. A guest may replace
  their own entry (`PUT /api/entries/:id`) until its topic closes voting, even with entries closed: the gate checks
  same-site, the owner (voter or device key) and the room's and guest's limits before reading the body, then the same
  1 MB, content and department checks apply. In "รอแอดมินอนุมัติ" mode a change to an approved entry is kept on the entry
  (`change`) and stays private (old photo and name stay public) until the admin approves it.
- **Old card links keep working.** `/?c=…` redirects to `/vote?c=…`.
- **Pages work without the live stream.** First state comes from a plain request and pages poll when the stream is
  blocked (Cloudflare Quick Tunnels carry no Server-Sent Events). Polled snapshots send the server clock in `X-Server-Now`, not in the
  cached body, so an unchanged snapshot is a 304 and the countdown clock is still fresh.

## Limits that are accepted, not bugs

State these to users instead of hiding them:

- "No entry details" mode cannot stop repeat voting. The admin and voter pages say so.
- Name mode stops names that are not on the list but cannot stop impersonation.
- "Sent" means the mail service accepted the email, not that it reached the inbox.
- Email addresses and names are personal data stored in plain text in `data/db.json`; delete them after the event.
  This includes the Slack recipients imported from `sent-log.csv` ("ลบรหัสโหวตทั้งหมด" removes them).
- Cancelling a card removes its votes from every topic, closed ones too; doing it after the reveal can change the
  results. The admin dialog says so.
- The server does not know who a card went to in Slack until the admin imports `sent-log.csv`; the import is a
  snapshot (import again after each send).
- Names and departments typed by guests in code mode cannot be verified; anyone with a card can type any name. They are
  personal data in `data/db.json` too ("ล้างผลโหวตทั้งหมด" or deleting the codes removes them).
- Someone filming the registration desk with a script could keep claiming cards; desk staff watch for it.
- The cheer word list cannot catch every spelling; an admin watches the cheer card during the intro.
- Docker Desktop shows every phone as one address, so per-address limits count the whole room together.
- Anyone who can open the landing page can send booth pictures into the Drive folder, up to the room-wide limit.
- In "ขึ้นทันที" mode a guest's costume photo appears before anyone checks it; an admin removes unsuitable ones.
- Anyone who can open the landing page can send costume entries without signing in. The per-guest limit uses a key
  in the phone's storage, so clearing it starts again; only the room-wide limit and the 1,000-entry cap hold.

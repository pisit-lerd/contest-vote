English | [ภาษาไทย](README.th.md)

# Contest voting for company parties

A small web app for costume and performance contests at a company party. Guests join from their phones, cheer while
each contestant is introduced on the projector, send costume photos, and vote. An admin runs the event from one page,
and the projector shows live results and a 3 → 2 → 1 reveal. Contests can run in rounds, and a round can be decided by
special points (for example garlands sold at the venue) instead of guest votes.

One Node process serves everything. There is no database to set up: data lives in `data/db.json` and photos in
`data/uploads/`.

| Page | Who uses it | What it is |
|---|---|---|
| `/` | every guest | Landing page: event name, voting status and countdown, photo booth ("ถ่ายรูปสนุกๆ"), costume entries ("ส่งประกวดชุด"), "Live Score", "ลงชื่อโหวต" |
| `/vote` | guests | Join, cheer during the intro, vote |
| `/screen` | the projector computer | The big screen (lobby QR, intro, hidden or live scores, podium) |
| `/admin` | organisers | Runs the whole event |
| `/print` | organisers (admin sign-in) | Printable code cards, 21 per A4 sheet |
| `/checkin` | registration desk (admin sign-in) | One-time QR tickets that guests scan to get a card |
| `/claim` | guests (opened from the desk QR) | Takes a card from a desk ticket |

Old card links `/?c=…` redirect to `/vote?c=…`, so cards printed for earlier versions keep working.

Everything guests and organisers see is in Thai. Button names below are quoted exactly as they appear on screen.

**Security:** version 1.1.1 was checked with ai-secure-audit 0.0.10 and its audit skills (which found two problems,
fixed in 1.1.1), 19 hand-made cheating attempts, and tests for the desk tickets, the intro and cheers.
[SECURITY.md](SECURITY.md) lists what passed, the accepted limits, and what is not tested yet.

## Guides

Guides for the people running the event are in Thai, in `docs/`:

| Guide | For | What it covers |
|---|---|---|
| [docs/user-guide.md](docs/user-guide.md) ([PDF](docs/user-guide.pdf)) | organisers and admins | What every page does and how to use it |
| [docs/event-day-checklist.md](docs/event-day-checklist.md) | the admin team | What to do before, during and after the event, step by step |
| [docs/screen-operator-guide.md](docs/screen-operator-guide.md) | whoever runs the big screen | The "จอใหญ่" tab: lobby, intro, hidden and live scores, the reveal |
| [docs/sales-table-sheet.md](docs/sales-table-sheet.md) | the garland sales table | Counting sales and handing totals to the admin for "คะแนนพิเศษ" |
| [docs/checkin-guide.md](docs/checkin-guide.md) | registration-desk staff | The desk screen, new cards from desk tickets and helping guests with cards (with pictures) |
| [docs/troubleshooting.md](docs/troubleshooting.md) | the admin team | Common problems on the day and what to do |
| [docs/guest-guide/](docs/guest-guide/) | guests | Two-page A4 handout (PDF and PNG): joining with the card picture, voting, costume entries |
| [tools/slack-cards/README.md](tools/slack-cards/README.md) | whoever sends the cards | Sending each person their card picture in a Slack DM (English runbook) |

# Part 1: running the server

## Run it locally

Needs Node 18 or later.

```bash
npm install
ADMIN_PASSWORD=choose-a-long-password npm start
```

On start the console prints the voter link (this machine's Wi-Fi address, for example `http://192.168.1.20:3000/`),
the admin and big-screen links, the email and Google Drive status, and warnings for anything that is not safe yet.
Phones must be on the same Wi-Fi, or the server must be online (see "Putting it online"). If `ADMIN_PASSWORD` is not
set, a random one is generated and printed.

`npm run dev` restarts the server whenever `server.js` (or a file it loads) changes, using Node's own `--watch`.
Pages and CSS need only a browser refresh.

Try it with sample data: `node scripts/demo.js`, then open http://localhost:3456/admin (password `demo`). Another port:
`PORT=4000 node scripts/demo.js`.

## Settings

Settings come from environment variables or a `.env` file. Values set in the real environment (the command line, or
a host's environment variables page) always win over the file.

| Variable | Default | What it does |
|---|---|---|
| `ADMIN_PASSWORD` | random each run (12 characters) | Admin password. Use 10 characters or more (the console warns if shorter). Changing it signs out every signed-in admin device. |
| `PORT` | `3000` | http port |
| `HTTPS_PORT` | off | Also opens an https port; admin pages then redirect to it. See "At the venue over Wi-Fi". |
| `TLS_CERT` / `TLS_KEY` | – | Your own certificate files for `HTTPS_PORT`. Without them a self-signed one is made in `DATA_DIR/tls/` (needs `openssl`). |
| `TRUST_PROXY` | off | Set only when an https proxy or host really sits in front, for example `1` (trust one proxy). Turning it on without a proxy lets people fake their address and dodge the rate limits. |
| `PUBLIC_URL` | this machine's Wi-Fi address | The address phones use, for QR codes, card links and emails. Needed in Docker. "ลิงก์ที่ QR พาไป" on the admin settings tab overrides it. |
| `HOST_PORT` | `3000` | Docker only: the port on this machine. Use the same port in `PUBLIC_URL`. |
| `DATA_DIR` | `./data` | Where `db.json`, photos and the self-signed certificate are kept |
| `ENV_FILE` | `.env` next to `server.js` | The settings file, if you keep it elsewhere |
| `MAIL_PROVIDER` | guessed from what is set | How vote codes are emailed: `gmail`, `smtp` or `brevo`. Without it: `BREVO_API_KEY` means Brevo, otherwise `GMAIL_USER`, then `SMTP_HOST`. Leave the email group out if you do not email codes. |
| `MAIL_FROM` | the signed-in account (Gmail/SMTP) | Sender, for example `vote@company.com` or `'Party Team <vote@company.com>'`. Without a name, the event name is used. Required for Brevo. |
| `GMAIL_USER` / `GMAIL_APP_PASSWORD` | – | Gmail account and its 16-character App Password. See "Using Gmail". |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_USER` / `SMTP_PASS` | port `587` | Company mail server. See "Using company SMTP". |
| `SMTP_SECURE` | follows the port | `true` = TLS from the start (port 465); `false` = STARTTLS must succeed first |
| `SMTP_CA_FILE` | – | A company-issued certificate (`.pem`) to trust in addition to the public ones. Relative paths start from the `.env` folder. |
| `BREVO_API_KEY` | – | Brevo API key. See "Using Brevo". |
| `MAIL_DAILY_LIMIT` | Gmail 500 · Brevo 300 · SMTP unlimited | Emails per day, used to warn the admin before sending. `0` = no warning. |
| `GDRIVE_KEY_FILE` / `GDRIVE_FOLDER_ID` | off | Photo booth and costume photos copied to a Shared Drive folder by a service account. See "Saving pictures to Google Drive". |

`SMTP_ALLOW_SELF_SIGNED` from earlier versions is retired and has no effect (the admin page warns if it is set). Use
`SMTP_CA_FILE` instead. A few more variables (`BREVO_API_URL`, `GDRIVE_API_URL`, `GDRIVE_TOKEN_URL`,
`GMAIL_SMTP_HOST`, `GMAIL_SMTP_PORT`, `GMAIL_SMTP_CA_FILE`) exist only so the tests can point the app at local
stand-in servers; do not set them for an event. The Slack card tool has its own variable, `SLACK_BOT_TOKEN`, kept in
`tools/slack-cards/work/slack.env` (from `tools/slack-cards/slack.env.example`), separate from this `.env`; see its README.

### The .env file

```bash
cp .env.example .env     # then edit .env
npm start
```

- One `NAME=value` per line; lines starting with `#` are comments. Wrap values containing spaces, `<`, `>` or `#` in
  `'...'`, for example `MAIL_FROM='Party Team <vote@company.com>'`.
- On start the server lists which values came from the file. Restart after editing it.
- The file holds passwords. Never commit or share it (`.gitignore` excludes it). `.env.example` is a template with no
  real secrets and explains every value.

## At the venue over Wi-Fi: https for the admin page

Over plain http the admin password and cookie travel unencrypted, and anyone on the same Wi-Fi can capture them. The
console warns about this. Before real use on a local network, run with an https port:

```bash
ADMIN_PASSWORD=a-long-password HTTPS_PORT=3443 npm start
```

- Guests and the big screen stay on `http://<ip>:3000` (nothing secret there). `/admin`, `/print` and `/checkin`
  redirect to `https://<ip>:3443/…`, and admin API calls over plain http are refused.
- The certificate is self-signed, so browsers warn the first time: choose "Advanced → Proceed". To be sure, compare
  its fingerprint with the one printed on the console.
- Admin sign-in is rate-limited. Someone flooding password guesses from the same network can stop the admin signing in
  **again** for a while, so sign in on the control devices before the event starts (sessions last 24 hours).
- The photo booth's in-page camera needs https or `localhost`. Over plain http phones open their own camera app for
  each picture instead; everything else works the same.

Hosted behind a real https proxy (see "Putting it online"), none of this is needed: set `TRUST_PROXY=1` and leave
`HTTPS_PORT` unset.

## Run with Docker

Needs Docker with Compose v2 (`docker compose`, not the old `docker-compose`).

```bash
cp .env.example .env      # set ADMIN_PASSWORD and PUBLIC_URL
docker compose up -d --build
docker compose logs -f    # the same startup messages as npm start
```

- **Set `PUBLIC_URL`** in `.env` to the address phones use, for example `PUBLIC_URL=http://192.168.1.20:3000`.
  Inside a container the server sees only the container's own address, so without it the QR codes point somewhere
  phones cannot reach; the console warns. If port 3000 is taken, set `HOST_PORT=3100` and use that port in
  `PUBLIC_URL`. "ลิงก์ที่ QR พาไป" on the settings tab overrides it.
- Data (votes, photos, the https certificate) lives in the `vote-data` volume and survives `docker compose down` and
  rebuilds. See "Data, backups and cleanup".
- For https on the admin page, add `HTTPS_PORT=3443` to `.env` and uncomment the `3443:3443` line in `compose.yaml`.
  Publish it **on the same number** inside and outside, because the admin page redirects to that port.
- Use `docker compose`, which reads `.env` the same way the app does. `docker run --env-file .env` does not: it keeps
  the quotes, so a value written `'abcd efgh'` arrives with the `'` marks and the password no longer matches.
- `SMTP_CA_FILE` must be a path inside the container: mount the file (for example
  `- ./company-ca.pem:/app/company-ca.pem:ro` under `volumes`) and set `SMTP_CA_FILE=/app/company-ca.pem`. The app
  runs as the `node` user (uid 1000), so on Linux the file must be readable by everyone: `chmod 644 company-ca.pem`
  ("cannot be read: EACCES" otherwise).
- The Google Drive key is never copied into the image: `compose.yaml` mounts `./secrets` at `/app/secrets`
  (read-only). See "Saving pictures to Google Drive".
- The server runs as the unprivileged `node` user and stops cleanly on `docker compose stop` (data is saved first).
  **Run one container only**: data lives in the process's memory.
- `compose.yaml` locks the container down: everything but `/data` and `/tmp` is read-only, it has no Linux
  capabilities, cannot gain privileges, and may use at most 512 MB of memory and 200 processes. A feature that writes
  elsewhere needs a volume. Raise `mem_limit` only if the logs show it running out.
- The image follows the current Node LTS line (`node:lts-alpine`). Every build fetches the newest one (`build.pull`)
  and runs `apk upgrade`, so `docker compose up -d --build` picks up security fixes. Rebuild shortly before each event.
  When a new Node LTS major comes out the next build moves to it; run the tests once on that version.
- **Docker Desktop (Mac, Windows) shows every phone to the app as one address.** Limits counted per address (wrong
  admin passwords, wrong vote codes) then count the whole room together, so one person guessing can make everyone
  wait. Docker on a Linux server keeps each phone's own address. For a real event, prefer Docker on Linux or
  `npm start`.

## Putting it online

The app is a long-running Node server that writes files, so it **does not work on serverless hosts** such as Vercel
or Netlify. Use a VPS, Railway, Render, Fly.io or similar, with a persistent volume for `DATA_DIR`.

1. Set `ADMIN_PASSWORD`, point `DATA_DIR` at the persistent volume, and set `TRUST_PROXY=1` because these hosts end
   https in front of the app (do not set `HTTPS_PORT`).
2. The start command is `npm start` (most hosts provide `PORT`).
3. Enter the real address, for example `https://vote.example.com`, in "ลิงก์ที่ QR พาไป" on the settings tab (or set
   `PUBLIC_URL`). **Do this before printing cards or exporting card pictures**: cards made earlier point at the old
   address and must be made again. Emailed people can be resent from the email box (codes stay the same).
4. Run **one instance only**.
5. With nginx in front, turn off buffering for `/api/stream`, `/api/screen/stream` and `/api/admin/stream`
   (Server-Sent Events; the server already sends `X-Accel-Buffering: no`). If buffering stays on, pages still work
   but update every 2–3 seconds.

### Live updates through proxies and tunnels

Pages load their first state with a plain request (`/api/state`, `/api/screen/state`, `/api/admin/state`), so they
always open, then receive updates over a Server-Sent Events stream.

- If the stream delivers nothing within 6 seconds, the page drops it and polls every ~3 seconds instead (the big
  screen every ~2 seconds), and that device does not try the stream again for 6 hours. A stream that goes quiet for
  over 40 seconds also falls back to polling and is retried every 30 seconds.
- Polls are cheap: every device gets the same cached state, unchanged state is answered `304 Not Modified`, phones
  spread their requests with a random ±20% delay, and hidden tabs stop polling. The server clock comes in the
  `X-Server-Now` header of each reply (and in each stream message), so countdowns are right on phones whose clock is
  off.
- A tab hidden for 30 seconds closes its stream (over http a browser opens only 6 connections per server) and reads
  the state again when shown. The big screen and the registration desk stay connected while hidden, so on a plain
  `http://` address the projector PC should run only `/screen` (plus `/admin` at most); an `https://` link (tunnel)
  does not have this limit.
- **Cloudflare Quick Tunnel** (`cloudflared tunnel --url …`, a `*.trycloudflare.com` link) carries no Server-Sent
  Events and allows about 200 requests in flight. Through such a link pages only poll, and the server answers stream
  requests once and closes them. Tested with 200 simulated phones keeping the page open, then scanning and voting at
  the same time through a tunnel: every request succeeded. Quick Tunnel links change on every run and have no uptime
  guarantee; for a real event use a named tunnel or a real domain.

Why Server-Sent Events and polling, not WebSocket: live data flows one way (the server tells pages that something
changed), votes are ordinary `POST` requests that go through the same session, rate-limit, cross-site and admin
checks the security tests cover, and polling has to exist anyway because some networks block any live channel.
WebSocket would add a dependency, a second channel to secure (including Cross-Site WebSocket Hijacking, since browsers
apply no CORS check to it) and hand-written reconnects, for no gain here.

## Email vote codes

Optional. Available when the entry method is vote codes; the email box is on the "ตั้งค่างาน" (settings) tab.

| Method | Good for | Per day | You need |
|---|---|---|---|
| **Gmail** (`MAIL_PROVIDER=gmail`) | Quickest start with an existing Gmail account | about 500 (Google Workspace about 2,000) | A Gmail account with 2-Step Verification and an App Password |
| **Company SMTP** (`MAIL_PROVIDER=smtp`) | Mail from the company domain, better inbox placement | as the company allows | Host, port, username and password from IT |
| **Brevo** (`MAIL_PROVIDER=brevo`) | Neither of the above, or a host that blocks SMTP ports | 300 (free plan) | A Brevo account, an API key and a verified sender |

- Put the values in `.env` (see `.env.example`) and restart. Switching method keeps the recipient list and statuses.
- The email box shows the method, account and sender, and has **"ส่งฉบับทดสอบ"** (send a test). Gmail and SMTP try
  one login on start: "ล็อกอิน … ได้ พร้อมส่ง" means it works; a failure shows on the admin page in red before you
  send.
- The admin page shows "about N per day · sent in the last 24 hours · about N left". If more people are waiting than
  can still be sent, a warning appears and pressing send offers **"ส่ง … ฉบับก่อน"** (send N now); press again after
  24 hours. The count covers only this app's email. For lists bigger than one day's limit, start several days ahead.
- Problems that would fail every email (wrong password or key, sender not allowed, quota used up, server unreachable)
  stop the whole batch; fix the cause and press "ส่งอีกครั้งให้ที่ไม่สำเร็จ" (retry failed).

### Using Gmail (about 5 minutes)

Use a separate Gmail account, not a personal one: over the daily limit Google suspends sending for the **whole
account** for about 24 hours, and every email lands in its Sent folder.

1. Turn on 2-Step Verification: <https://myaccount.google.com/security> → **2-Step Verification**.
2. Create an App Password: <https://myaccount.google.com/apppasswords>, any name (for example `contest vote`) →
   **Create**. Copy the 16-character password now; it is not shown again.
3. Put it in `.env`:

   ```bash
   MAIL_PROVIDER=gmail
   GMAIL_USER=yourname@gmail.com
   GMAIL_APP_PASSWORD='abcd efgh ijkl mnop'
   MAIL_FROM='Party Team <yourname@gmail.com>'
   ```

   `GMAIL_APP_PASSWORD` is the App Password, **not the login password** (spaces optional). The `MAIL_FROM` address
   must match `GMAIL_USER` unless added under Gmail → Settings → Accounts and Import → "Send mail as".
4. `npm start`, check the console says "ล็อกอิน Gmail ได้ พร้อมส่ง", then press "ส่งฉบับทดสอบ".

| Problem | Fix |
|---|---|
| App passwords are "not available for your account" | 2-Step Verification is off, the Workspace admin disabled it (ask IT, or use SMTP/Brevo), or the account uses Advanced Protection |
| Gmail rejects the password | You used the login password, or `GMAIL_USER` is not the account that made it. Changing the Google password cancels App Passwords; make a new one. |
| Quota used up | Wait 24 hours, then "ส่งอีกครั้งให้ที่ไม่สำเร็จ" |
| Cannot connect to smtp.gmail.com:465 | No internet, or the network or host blocks port 465. Try another network or use Brevo. |

### Using company SMTP

Ask IT for the host, port, encryption, a username and password (ideally a system account such as `vote@company.com`),
whether it may send outside the company, and the daily limit.

```bash
MAIL_PROVIDER=smtp
SMTP_HOST=mail.company.com
SMTP_PORT=587
SMTP_USER=vote@company.com
SMTP_PASS='password'
MAIL_FROM='Party Team <vote@company.com>'
# MAIL_DAILY_LIMIT=1000
```

- `SMTP_PORT`: usually `587` (STARTTLS) or `465` (TLS from the start); `25` internally, if it supports STARTTLS.
- `SMTP_USER` / `SMTP_PASS` empty: for an internal relay that allows this machine without login.
- `SMTP_CA_FILE`: for a company-issued certificate, the CA or server certificate from IT as `.pem` (text starting
  with `-----BEGIN CERTIFICATE-----`).

**Encryption is always checked and cannot be turned off.** Passwords and email are sent only after the connection is
encrypted and the certificate passes: issued by a trusted authority or the `SMTP_CA_FILE` file, not expired, and for
the same name as `SMTP_HOST`. Otherwise the app stops before sending the password and shows why. Servers with no
encryption at all cannot be used, even without login, because each email carries a personal voting link. Microsoft
365 (`smtp.office365.com:587`) needs "Authenticated SMTP" enabled for the mailbox; if IT says it does not work, use
Gmail or Brevo. Companies on Google Workspace can use the Gmail method with `MAIL_DAILY_LIMIT=2000`.

| Message (in Thai on the admin page) | Fix |
|---|---|
| Cannot connect to the mail server | Wrong host or port, or the network blocks it |
| Cannot establish an encrypted connection | Port and `SMTP_SECURE` do not match (465 = `true`, 587/25 = `false`) |
| Server will not encrypt with STARTTLS | Try `SMTP_PORT=465`. If IT says STARTTLS is supported, something on the network strips it; try another network. |
| The certificate … failed verification | Company certificate: set `SMTP_CA_FILE`. With a public certificate someone may be intercepting; do not send. |
| The certificate is not issued for … | `SMTP_HOST` must be the name in the certificate (not an IP) |
| `SMTP_CA_FILE` cannot be read / is not a `.pem` | Check the path; in Docker on Linux `chmod 644`; binary `.cer`/`.crt` must be converted to PEM |
| Username or password rejected | Check `SMTP_USER` / `SMTP_PASS`; some servers want the full email address |
| Will not relay outside / not allowed to send as … | Log in, ask IT to allow external sending, or set `MAIL_FROM` to an address this account may use |

### Using Brevo (about 10 minutes)

[Brevo](https://www.brevo.com)'s free plan sends 300 emails a day over https (no SMTP port needed).

1. Sign up and verify the account.
2. **Senders, Domains & Dedicated IPs → Senders → Add a sender**, then click the link in Brevo's email. A company
   address with its domain verified (DNS records under **Domains**) lands in spam less often than @gmail.com.
3. Top-right menu → **SMTP & API → API Keys → Generate a new API key**. Copy the `xkeysib-…` value (not an SMTP key).
4. `.env`:

   ```bash
   MAIL_PROVIDER=brevo
   BREVO_API_KEY=xkeysib-xxxxxxxx
   MAIL_FROM='Party Team <vote@company.com>'
   ```

   Keep the key secret: anyone with it can send mail as your company.
5. Press "ส่งฉบับทดสอบ" (it uses a sample code that cannot vote) and check it reaches the inbox.

| Message | Fix |
|---|---|
| Brevo rejects the API key | Check `BREVO_API_KEY`; if **Authorized IPs** is on in Brevo, add the server's IP |
| Sender not verified | Finish step 2; `MAIL_FROM` must match the verified address |
| Quota used up | Wait a day and retry failed, or buy a larger plan |
| Email not set up / setting incomplete (any method) | The message names the missing setting. Add it and restart; check the console says it read `.env`. |

## Saving pictures to Google Drive

Optional. Needs Google Workspace with Shared Drives. A Google Cloud service account uploads the pictures; it has no
storage of its own, so the folder must be on a **Shared Drive**.

1. https://console.cloud.google.com → **New Project** → **APIs & Services → Library** → `Google Drive API` →
   **Enable**.
2. **IAM & Admin → Service Accounts → Create service account** (skip the roles step). Open it → **Keys → Add key →
   Create new key → JSON**. Note its email (`…@….iam.gserviceaccount.com`). If key creation is refused, an
   Organization Policy Administrator must allow `iam.disableServiceAccountKeyCreation` for this project.
3. https://drive.google.com → **Shared drives → New** → **Manage members** → add the service account's email as
   **Contributor**. Copy the folder ID from its link (`drive.google.com/drive/folders/<ID>`). If Shared drives is
   missing or the email cannot be added, a Workspace admin allows it in https://admin.google.com → **Apps → Google
   Workspace → Drive and Docs**.
4. Save the key as `secrets/gdrive-key.json` next to `.env` and add:

   ```
   GDRIVE_KEY_FILE=./secrets/gdrive-key.json
   GDRIVE_FOLDER_ID=<ID>
   ```

   Restart. The console prints `Google Drive พร้อม: …` with the folder name, or what is wrong; the settings tab shows
   the same. The server keeps `photobooth/` (booth sheets) and `contest/` (costume photos) inside the folder, making
   them if needed.

- The key works like a password for that Shared Drive: never commit it or send it in chat (`.gitignore` and
  `.dockerignore` leave out `secrets/` and `gdrive-key.json`). Delete it in the Cloud Console after the event.
- Docker on Linux: `mkdir -p secrets && chmod 755 secrets && chmod 644 secrets/gdrive-key.json` (the app runs as uid
  1000; without the folder Docker makes an empty one owned by root). A key at the old place `./gdrive-key.json` still
  works with `npm start` but is not seen by Docker.
- The server must reach `oauth2.googleapis.com` and `www.googleapis.com`. "Saved" means Drive accepted the file.
- Pages never see the key or the folder, and guests are never told pictures are copied anywhere.

## Data, backups and cleanup

Everything is in `DATA_DIR` (`./data`, or the `vote-data` volume in Docker):

| File | Holds |
|---|---|
| `db.json` | Settings, topics, contestants, codes (with who each card went to in Slack, once imported), ballots, special points, email recipients, staff list, guest names and departments, costume entries, admin sessions, and the secret that signs card QR links |
| `uploads/` | Contestant and costume photos |
| `tls/` | The self-signed certificate made for `HTTPS_PORT` |

- Writes are atomic (a temporary file, then a rename), and the server saves on `SIGINT`/`SIGTERM`.
- **Back up** by copying the whole folder. Docker:
  `docker run --rm -v contest-vote_vote-data:/data -v "$PWD":/out alpine tar czf /out/vote-data.tgz -C /data .`
  (the volume name is the folder name plus `_vote-data`; see `docker volume ls`).
- Keep `db.json` for as long as cards are in use. It holds the codes and the secret that signs card QR links; a
  fresh `db.json` gets a new secret and no codes, so every card made before stops working.

**After the event** (personal data is stored in plain text):

1. Download the results CSV and, if needed, the participants CSV ("ผู้เข้าร่วม").
2. Delete the data: stop the server and delete `data/` (Docker: `docker compose down -v`). To keep the app's setup
   instead, use the admin page: "ล้างผลโหวตทั้งหมด" (votes, special points, joined guests with their names and
   departments, sessions), "ลบรหัสโหวตทั้งหมด" (also removes the Slack recipients imported from `sent-log.csv`), the
   email list (one by one), and "ล้างรายการรูปจากแขก"; or, after the first two, "เริ่มใหม่ทั้งหมด", which also removes
   topics, photos, the email and staff lists and the event settings.
3. Delete the Google Drive key in the Cloud Console, and check the Drive folder (anyone at the venue could send booth
   pictures into it).
4. Empty the Slack card work folder `tools/slack-cards/work/` (card pictures, ZIP, `index.csv`, `people.csv`,
   `sent-log.csv`, the plan and `slack.env` with the token); keep only its `README.md` and `zip/.gitkeep`.
5. Delete backups you no longer need; they hold the same data.

## Tests

```bash
node scripts/smoke-test.js   # end-to-end: the full flow, 200 simultaneous voters, security checks,
                             # email through a local Brevo stand-in, the Slack card tool against a stand-in Slack
node scripts/mail-test.js    # Gmail/SMTP against local stand-in mail servers (needs openssl)
```

Both must print `ALL PASSED`. Nothing is sent to real services.

# Part 2: running the event

The Thai guides in [Guides](#guides) are the step-by-step version. This part is the overview.

## How an evening runs

1. **Before:** set the event name and entry method, create topics, add contestants (or let guests send costume
   photos), set the departments and special-point types, rehearse with real phones, then "ล้างผลโหวตทั้งหมด".
2. **Cards:** in code mode, guests get their card as a picture in a Slack DM (see "Getting guests in"). Problems go
   to the registration desk ("แจ้งที่จุดลงทะเบียน"), which gives a new card from a desk ticket at `/checkin`; a lost,
   stolen or wrongly sent card is cancelled first with "ยกเลิกบัตรใบเดียว…".
3. **Intro:** the big screen introduces each contestant while guests cheer from `/vote`.
4. **Round 1:** guests vote → close the topic (by hand or with a deadline).
5. **Next rounds:** create a new topic, "ดึงจากหัวข้ออื่น" and tick only the people going through ("3 อันดับแรก"
   includes everyone tied for 3rd, so untick extras if needed). For a round decided by garland sales, switch
   "ให้แขกโหวต" off and write "ข้อความถึงแขก" (for example where to buy garlands). Add the sales as "คะแนนพิเศษ", by
   type or with "ใส่คะแนนเอง" (totals counted at the sales table). Show it live or hidden, then close.
6. **Reveal:** "ประกาศผล" on the big screen, 3rd → 2nd → 1st.

## The admin page

- The first time, a one-line checklist at the top ("3/4 · ต่อไป: …" with "ไป") walks through four steps and ticks
  them off by itself (the rehearsal counts as done after "ล้างผลโหวตทั้งหมด" on that device).
- Tabs: topics, "จอใหญ่" (big screen), results, "ตั้งค่างาน" (settings). On phones they sit in a bar at the bottom.
  A strip under the event name says what the big screen shows now and jumps to its controls.
- Settings are grouped "ก่อนงาน" / "ระหว่างงาน"; each row shows its value and a badge (พร้อม, ต้องตั้ง, ล็อก,
  ไม่สำเร็จ N) and opens in place. Destructive actions sit in the red "โซนอันตราย" at the bottom and ask for a typed
  word.
- **Wide screens (1440 px and up)** get a control-panel layout: topics listed on the left and one opened topic on the
  right (opening another replaces it), the big-screen controls beside the cheer card, the results topic picker left
  of the ranking, and the two settings groups side by side. Narrower laptops and phones keep one column, where several
  topics can be open at once.
- **"ดูตัวอย่างหน้า"** (eye button in the top bar, on every tab) shows a guest page live without typing its address:
  "หน้าแรก" (`/`), "หน้าโหวต" (`/vote`) or "จอใหญ่" (`/screen`), one at a time, in a phone frame ("มือถือ" /
  "คอมพิวเตอร์") or a 16:9 frame for the big screen. At 1440 px and up it is a column on the right and the admin page
  stays usable beside it; narrower screens get a full-window sheet. "เปิดในแท็บใหม่ ↗" opens the real page; ✕ or Esc
  closes it. The preview is shown as a guest sees it and is silent: no sound, no camera, no full screen, and in "no
  entry details" mode it does not join by itself. It holds one extra live connection only while it is open (closing it
  or switching pages drops the frame). The registration desk and card printing are not offered (opening the desk
  would replace its one-time QR). Only `/`, `/vote` and `/screen` may be shown in a frame, and only by this site.
- Lists update live; while you type in a field or a dialog is open, the update waits.

## Getting guests in

| Method | Stops repeat voting | Limits |
|---|---|---|
| Vote codes ("รหัสโหวต", recommended; the default) | Best: one card, one vote | Each guest needs a card (picture, paper, email or desk). New codes are 8 characters (6-character cards printed earlier still work). Repeated wrong typed codes pause typing for a while, but a card's signed QR always gets in. |
| Name or staff ID ("กรอกชื่อ") | Only names on the pasted list | **People can impersonate each other**: anyone who knows a colleague's name or staff ID can vote as them. Guessing is slowed by a small puzzle the phone solves before each entry; if wrong names keep arriving it gets harder (a few seconds), but there is **no lockout**, so listed people always get in. The console says when wrong names arrive unusually often. |
| No entry details | **Does not** | For casual fun only. Anyone with a script or several browsers can vote many times; the server only slows this and stops simple "clear the browser and vote again". The admin and voter pages say so. |

Once anyone has voted, the method cannot change until votes are cleared. Staff list for name mode: one person per
line, `staff ID, full name` (two columns pasted from Excel work) or just a name; voters type either, spacing and case
do not matter, and duplicate names need separate staff IDs.

### Vote codes

Create codes on the settings tab ("รหัสโหวต"), about 10% more than guests. Then give them out in any mix of:

- **Card pictures (what the real event uses).** "ดาวน์โหลดรูปบัตร (ZIP)" makes one PNG per printed code in the
  admin's browser (`public/js/cardzip.js`, drawn by `public/js/cardimage.js`, the same picture a guest saves at the
  desk: event name, the signed QR, the code as ABCD-EFGH, short steps, "คนละ 1 ใบ · อย่าโพสต์หรือส่งต่อ") and
  downloads `card-001.png` … with `index.csv` (number, code, file, used, link, export time). Every printed card has a
  fixed number (creation order), so a card keeps its number in a later ZIP; a cancelled card leaves a gap and its
  number is never given again (not even after "ลบรหัสโหวตทั้งหมด"; only "เริ่มใหม่ทั้งหมด" starts again at 001). Only pictures of unused cards are included unless
  "รวมบัตรที่ใช้แล้ว" is ticked; emailed and desk codes never are. `index.csv` always lists every card that is still
  valid (used ones marked "ใช้แล้ว") with the server's export time, so a card missing from it was cancelled. 100 cards
  take a few seconds; 2,000 about half a minute and 250 MB.
  `tools/slack-cards/send-cards.js` then sends each person their own picture in a Slack DM, one card each, with a log
  so it can be re-run safely ([runbook](tools/slack-cards/README.md)). Right before each send, press "ดาวน์โหลด
  index.csv ล่าสุด" (the list only, no pictures) and put it over the `index.csv` in the work folder `tools/slack-cards/work/` (git and Docker ignore it; the ZIP goes
  in `work/zip/`, the token in `work/slack.env`, the people list in `work/people.csv`): the tool refuses
  a list older than 30 minutes, never sends a card missing from it (cancelled), and gives a person whose card was
  cancelled the next free card.
  After each send, "นำเข้ารายชื่อผู้รับจาก Slack (sent-log.csv)…" reads the tool's log in the admin's browser and
  stores, per printed card, the name, email, status and time of the person it went to (sent, test, or still sending);
  each import replaces the last one, and rows for cards that no longer exist are counted and skipped. These names and
  emails are admin-only (the card list and the cancel dialog) and personal data in `db.json`; cancelling a card removes
  its entry, and "ลบรหัสโหวตทั้งหมด" removes them all.
  **Each picture, and each card link in `index.csv`, is a vote right**: send privately, one per person, never in a
  group. The links are given only to the signed-in admin.
- **Print:** "พิมพ์บัตรรหัส" opens `/print`, 21 cards per A4 sheet with corner marks (print at 100%). Each QR carries
  the code and its signature, so scanning gets straight in. Cards sent as pictures must not also be printed.
- **Email:** see below.
- **Registration desk:** see below.

Guests join by scanning the QR with the phone camera (from a computer screen too), by tapping the card link, by
"ลงชื่อโหวต" → "ใช้รูปบัตรที่บันทึกไว้" and picking the saved picture (the phone reads the QR itself with the
browser's reader or the bundled jsQR; the picture is not uploaded), or by typing the code. One card can be signed in
on up to 10 phones; an 11th signs out the oldest.

**Card list ("ดูรายการบัตร…"):** every printed and desk card, one row each: number (the same as `card-NNN` in the
ZIP), code, kind, not used / joined and when, who it was sent to in Slack (after an import), and the name and
department the guest typed, with "ยกเลิก…" per row. Search by code, number, name or email; filter all / used / not
used. It updates by itself while open. Admin only: names never reach guests or the big screen.

**Lost, stolen or sent to the wrong person: cancel one card** ("ยกเลิกบัตรใบเดียว…", next to the print button, or
"ยกเลิก…" in the card list). Type the code on the card (with or without the dash, any case; it is also in `index.csv`
and the Slack log). The dialog shows which card it is (number, printed or desk card), whether someone joined with it
and the name they gave, and who it was sent to in Slack if a sent-log was imported; the red "ยกเลิกบัตรใบนี้" cancels
it; if results were already announced (or a topic is closed) the dialog shows the warning "ยกเลิกหลังประกาศผล ผลอาจเปลี่ยน" ("ถ้าประกาศผลไปแล้ว ผลและอันดับอาจเปลี่ยน และจอใหญ่แสดงผลใหม่ทันที"). It works at any
time, also after voting started: the code, its QR link and typed code stop working at once (joining with it shows
"บัตรใบนี้ถูกยกเลิกแล้ว ขอบัตรใบใหม่ที่โต๊ะลงทะเบียน");
everyone who joined with it is signed out on every phone and removed with the name and department they typed; **its
votes are taken out of every topic** (closed ones too), so the guest's new card can vote again without counting
twice. Other cards keep their codes and numbers; the desk count stays. Scanning or typing the cancelled card then
says "บัตรใบนี้ถูกยกเลิกแล้ว ขอบัตรใบใหม่ที่โต๊ะลงทะเบียน" (the server keeps only the code and the time it was cancelled,
until "ลบรหัสโหวตทั้งหมด"); a phone still open on `/vote` notices when it is opened again. The guest then gets a new card from a
registration-desk ticket (`/checkin`), or, for a wrong Slack recipient, fix `people.csv`, download the latest
`index.csv` and run the Slack tool again. Emailed codes are removed from the email list instead.

**Delete all codes:** "ลบรหัสโหวตทั้งหมด" (in "โซนอันตราย", type "ลบรหัส") deletes printed and desk codes, removes
desk cards and sets the desk count to 0 (card numbers do not restart), clears the imported Slack recipients, and signs
out everyone who joined with them; emailed codes stay. It is refused once a card has voted (reset votes first).

**Start over:** "เริ่มใหม่ทั้งหมด" (in "โซนอันตราย", type "เริ่มใหม่") returns the app to a fresh `db.json` without
stopping the server, to wipe rehearsal data before making the real cards. It removes every topic and contestant with
their photos, special point types, guest costume entries, the email list (those codes stop working), the name-mode
staff list and the cheer settings, and sets the event settings and big screen back to their defaults. The admin stays
signed in, the secret that signs QR links stays, and photos in Google Drive are not touched. Card numbers start again
at 001, so before making new cards empty `tools/slack-cards/work/` (card pictures, ZIP, `index.csv`, `sent-log.csv`,
the plan): an old `sent-log.csv` would skip people and clash with the new numbers. It is refused until
"ล้างผลโหวตทั้งหมด" and "ลบรหัสโหวตทั้งหมด" are done (no votes, joined guests, special points, printed or desk cards)
and while emails are being sent. It cannot be undone.

**Guest details (code mode).** After joining, a guest gives a name and department once ("ข้อมูลของคุณ", department
from "แผนกสำหรับส่งประกวดชุด" when a list is set) and presses "เริ่มโหวต". The server refuses votes and cheers until
then. A name the admin gave (email list) is shown read-only. Both can be changed later from the name at the top of
`/vote`. "ผู้เข้าร่วม" on the settings tab counts who joined and who filled in details; "ดูรายชื่อ" lists name ·
department · how they joined (card, desk, email) · time, with per-department counts, search and a CSV (Thai time).
Nothing there shows how anyone voted, and names never reach the big screen or other guests. Typed names cannot be
verified. "ล้างผลโหวตทั้งหมด", deleting the codes, or cancelling that one card removes them.

### Email vote codes

- Paste one address per line, with or without a name (`somchai@example.com`, `Somying Rakngan, somying@example.com`,
  `"Pump" <pump@example.com>`, or two Excel columns). If any line is malformed nothing is added and the lines are
  listed; addresses already in the list are skipped.
- Each address gets its own code, not printed and not in the card ZIP. The email has a "เข้าโหวต" button with the
  card's signed link, a QR (attached as `qr-vote.png`; also inline with Gmail/SMTP or an https link), and the code.
- **"ส่งให้คนที่ยังไม่ได้ส่ง"** sends only to addresses never sent to; nobody gets a second copy. Sending runs on the
  server, so the admin page can be closed.
- Each person shows not sent / sending / sent (times, when) / failed (reason), and "voted". Search and filter.
  **"ส่งซ้ำ"** resends the same code; "ส่งอีกครั้งให้ที่ไม่สำเร็จ" retries failures.
- Typo in an address: delete it (its code stops working and its sessions end) and add the right one. People who have
  voted cannot be deleted.
- If the event link changes after sending, the admin page shows how many have the old link and offers to resend to
  them.
- Until an https address is in "ลิงก์ที่ QR พาไป", the link is the Wi-Fi address and opens only at the venue (the
  email says so).
- "Sent" means the mail service accepted it, not that it reached the inbox. Bounces go to the sending account
  (Gmail/SMTP) or Brevo's Transactional → Logs. If the server stops mid-send, unsent people go back to "not sent" and
  the one in progress is marked failed; send again.

### Registration desk

In code mode: settings → "จุดลงทะเบียนหน้างาน" → "เปิดหน้าจุดลงทะเบียน" on a tablet or laptop signed in as admin
(`/checkin`, separate from the big screen).

- The desk shows a QR for a **one-time ticket**, never a vote code. The guest scans it and presses **"รับบัตร"** on
  their phone (`/claim`); only then is a code made, seen by that phone only. The desk says "รับบัตรแล้ว ·
  เชิญคนถัดไป" and shows a new QR. Of 30 phones pressing at once, one gets the card.
- An unclaimed ticket is replaced by a new QR after one minute; the old ticket can still be claimed for about 30
  seconds more (still once), so a guest who scanned just before the change gets the card. "เปลี่ยน QR" in the staff
  bar replaces it and ends the old ticket at once. The bar counts cards taken.
- The phone shows the card with **"บันทึกรูปบัตร"** and "เข้าร่วมกิจกรรม", which opens `/vote` signed in and asks for
  name and department.
- A phone that already has a card is never switched silently: it offers "รับบัตรให้อีกคน" (a card for someone else,
  not kept on this phone), or "ใช้บัตรใบใหม่นี้กับเครื่องนี้แทน" after a second confirm.
- A guest whose phone cannot scan or open the page gets the card on a staff phone: scan the desk QR with the staff
  phone and press "รับบัตรให้อีกคน", then show the guest the card or send them the picture. There are no spare paper
  cards; every backup card comes from a desk ticket.
- **Staff must watch the desk**: someone filming it with a script could keep taking cards. Staff see "card taken" with
  nobody there and the count jumping.

## Topics, rounds and special points

- Create topics, set how many contestants each guest may pick, add contestants with photos (click a photo in the list to see it full size). A topic is "ยังไม่เปิด"
  (draft), open, or closed; reopening allows voting again. Optional "หมายเหตุ" (up to 1,000 characters) is for
  organisers only, never sent to guests or the big screen.
- **Deadline:** on an open topic press "ปิดใน 5 / 10 / 15 / 30 นาที" or pick a time and "ตั้งเวลา" (a past time
  means tomorrow; up to 24 hours). "ยกเลิกเวลา" removes it; closing or reopening by hand drops it. The server closes
  the topic at that moment, whatever phone clocks say.
- **"ดึงจากหัวข้ออื่น"** copies contestants from another topic, for example finalists into the next round: pick the
  topic (a closed one is offered first), tick people, or use "3/5/10 อันดับแรก" by that topic's ranking (people tied on
  the last place come along). Copies start at 0 votes and no special points, with their own photo file; the source
  keeps everyone. Someone already copied cannot be copied again into the same topic, back into the topic they came
  from, or into a topic that already holds a copy of them. Numbers stay the same where free.
- **Special points ("คะแนนพิเศษ")**, for example garlands: set types on the settings tab (a name and points per unit,
  up to 50 types), then press "คะแนนพิเศษ" on a contestant's row, pick type and quantity, and add. **"ใส่คะแนนเอง"**
  in the same dialog takes a total counted elsewhere (a whole number 1–9,999, optional note up to 40 characters,
  shown to admins only) and works with no types set. Entries are listed in the dialog and a wrong one is deleted there
  (there are no negative entries). Each entry keeps its type's name and points as they were. Special points **count
  toward the ranking** (total = votes + special points) everywhere: live ranking, podium, results and CSV (separate
  columns for votes, special points and total).
- **"ให้แขกโหวต"** (on by default) switched off makes a special-points-only round. The server refuses new votes for
  it (votes already cast stay), and the switch can change at any time. Guests see the contestants on `/vote` without
  pick buttons under "รอบนี้แข่งด้วยคะแนนพิเศษ", and it does not count as a topic to vote. "ข้อความถึงแขก" (up to 300
  characters) is shown to guests only while guest voting is off and the round is not closed. The landing page counts
  only votable topics (its pill says "รอบนี้แข่งด้วยคะแนนพิเศษ" when only such rounds are open), and the big screen
  says "แข่งด้วยคะแนนพิเศษ" instead of the voter count, with "สแกนดูผู้เข้าประกวด" by its QR.
- **"ใช้ข้อความอัตโนมัติใต้ชื่อหัวข้อในหน้าโหวต"** (ticked by default, in the new-topic form and "แก้ไข") keeps the
  automatic line under the topic title on `/vote` ("เลือกได้สูงสุด 3 คน · แตะแถวเพื่อเลือก"). Untick it to write your
  own "ข้อความใต้ชื่อหัวข้อ (หน้าโหวต)" (up to 300 characters, line breaks kept); the server refuses an empty one.
  Guests see it instead of the automatic line only while the topic is open and guests vote in it; the bottom bar
  still says how many may be picked. The big screen does not show it.
- **"ใช้ข้อความอัตโนมัติในการ์ดส่งรูป (หน้าแรก)"** (ticked by default, same forms) keeps the automatic line on the landing
  page's "ยังไม่ได้ส่ง" card of a topic taking photos (for example "รูปเข้าประกวดทันที และขึ้น Live Score เมื่อเปิดโหวต").
  Untick it to write your own "ข้อความในการ์ดส่งรูป (หน้าแรก)" (one line, up to 200 characters; empty is refused). Only
  that card line changes; the photo form, the "ส่งประกวดแล้ว!" message and the status of a sent photo stay automatic. Ticking it again keeps the text for later.
- Deleting a topic deletes its guest costume entries too.

## The big screen

Open `/screen` on the projector computer and press F (or "เต็มจอ") for full screen. Control it from the "จอใหญ่"
tab, from a phone if you like.

- **Lobby:** a big QR to the landing page and the event name; while a topic takes costume photos, three short steps
  on entering. Many open topics fold into "+ อีก N หัวข้อ".
- **"แนะนำตัว"** (intro) shows one contestant at a time, name left and photo right (a curtain card with the number when
  there is no photo), with department and concept for a guest's entry. The button reads "ถัดไป: 3 Name", with
  "ก่อนหน้า"; at the last one "เปิดโหวต" opens voting and moves the screen to the counter and QR. This is the only mode
  that may show a topic not yet open, and only contestants already introduced are sent.
- **"ซ่อนคะแนน"** (hidden) shows only how many have voted; while open, the boxes swap places at random to
  `public/sounds/avengers.mp3` (never the real order). Up to 12 contestants show as photo cards, more as name tags in
  3 to 7 columns. Nothing the screen or guests receive in this mode contains votes or special points.
- **"คะแนนสด"** (live) is refused for a topic not yet open. It shows the top 3 as cards and everyone else in pages
  of 8 rows that turn every 6 seconds ("อันดับ 4–11 จาก N คน"). It re-sorts on every change; ties share a place and
  nobody is placed on 0 points. The total is shown with the split underneath ("โหวต 12 · พวงมาลัย 30", or
  "คะแนนพิเศษ" with several types or typed totals).
- **"ประกาศผล"** works once voting is closed: reveal 3rd → 2nd → 1st with the host on a gold, silver and bronze
  podium; a tie shares the step ("เสมอ N คน"). Confetti on 1st.
- A closed topic shows no vote QR. Long names shrink to a floor, then end in "…".
- On the "จอใหญ่" tab the preview and status line show "โหวตแล้ว N คน"; a special-points-only round shows
  "รอบคะแนนพิเศษ" instead.

## What guests see

- **Landing page (`/`):** event name, status pill with the soonest deadline ("โหวตได้ถึง 21:30 น. · อีก 09:58"), and
  "ถ่ายรูปสนุกๆ", "ส่งประกวดชุด", "Live Score", "ลงชื่อโหวต". The last two stay greyed out until a topic opens (or the
  intro starts); card links still go straight to voting.
- **`/vote`:** the join form is open from the start so guests can join for the intro. Topics are grouped: waiting for
  your vote, voted, closed. Tap a photo to see it large. Guests can change their picks until the topic closes; only the
  latest picks count. The code is hidden as `••••-••••` until the eye button is pressed. In open mode a guest can set a
  nickname, kept on that phone only. On a computer the page is a 760 px column with contestants two per row.
- **Sound:** guest pages are silent until the speaker button is pressed (remembered per phone): it loops
  `home-loop.mp3` across pages and plays the countdown sounds. The big screen has its own speaker button, on by
  default; browsers play sound only after a tap or key press on that page, so press "เต็มจอ" or F once before voting.
  With a minute left pages play `iron-chep.mp3`; at the deadline a "⏰ หมดเวลา!" stamp, a buzzer and `time-up.mp3`,
  and phones vibrate. Replace a file in `public/sounds/` (same name) to change it; the clips are from games and memes
  and the repository is public. The admin page plays nothing.
- **Cheers:** during the intro a bar docked at the bottom of `/vote` names who is on stage ("เชียร์ หมายเลข 3 · Name")
  and sends six emoji (👏 ❤️ 😂 🔥 😮 🎉) or a short message (up to 60 characters) to the big screen, with no sender
  name. Limits: 2 messages then one per 10 seconds per guest, 12 emoji then 3 a second, plus a room-wide ceiling. On
  the "เชียร์จากมือถือ" card the admin turns emoji or messages off, "ล้างจอ", hides a message, blocks a sender
  (silently) and adds blocked words (rude words and links are blocked already). Messages are never saved; the word
  list cannot catch every spelling, so someone watches the card during the intro.

## Photo booth and costume entries

**Photo booth ("ถ่ายรูปสนุกๆ"):** 8 frames, a tall strip or a wide sheet, 1–4 pictures. Nothing is taken until
"กดถ่าย" (or Space/Enter), then 3-2-1. Before the sheet is finished, a taken picture can be shot again: tap its
thumbnail at the bottom, or "ถ่ายรูป N ใหม่" for the last one (the others stay). **"บันทึกรูป"** saves the sheet to the phone and, when Google Drive is set up,
sends it once to the server, which checks it is a real JPEG under 3 MB, refuses other websites, and keeps the room
under 30 sheets a minute (joined guests also have their own limit). The button looks the same with or without Drive.
Anyone who can open the page can send sheets, up to the room limit.

**Costume entries ("ส่งประกวดชุด"):** set per topic in its "รับรูปจากแขก" section: a switch, and what happens to a
photo:

- "ขึ้นทันที" (default): it becomes the next contestant at once, on `/vote` and Live Score when the topic is open (or
  on the intro). It appears before anyone checks it; remove an unsuitable one with ⋯ on its row.
- "รอแอดมินอนุมัติ": it waits; "อนุมัติ" adds it, "ไม่อนุมัติ" deletes the picture.

Guests do not need to join. They pick a topic (each shows one card: "ส่งรูปเข้าหัวข้อนี้", or their entry with its
status and "แก้ไข / เปลี่ยนรูป"), take a picture in the IG frame or pick one with "เลือกรูปจากคลังภาพ", fill in
name, department and concept on the same screen, and press "ส่งประกวด". Departments come from "แผนกสำหรับส่งประกวดชุด"
(up to 100, each up to 24 characters; with no list guests type their own). Contestants are named
`name (department) · concept`.

- One entry per guest per topic, counted per joined voter and per a random key kept in the phone's storage (clearing
  it starts again). A rejected or removed entry frees the slot, up to 5 tries per topic. A photo refused as not a real
  picture or too big does not use a try.
- Limits: each photo 1 MB, real JPEG, PNG or WEBP; per guest 3 tries then 1 every 2 minutes; the room 30 at once then
  12 a minute; at most 1,000 entries kept.
- **Editing:** "แก้ไข / เปลี่ยนรูป" works on a waiting entry, and on an approved one until its topic closes voting
  (even after "ปิดรับรูป"). With "ขึ้นทันที" the new photo goes up at once; with "รอแอดมินอนุมัติ" the old photo stays
  public until the admin presses "ใช้รูปใหม่" (or "ไม่อนุมัติ"). Only the phone or joined guest that sent it can edit.
- **Closing a topic** switches its photo intake off (it cannot be switched on until voting reopens); the server then
  refuses new photos, guest edits and approvals for it ("ไม่อนุมัติ" still works). Votes and special points stay with
  the contestant.
- Costume photos sent while Drive is set up also go to Drive when they are JPEG.
- "ล้างรายการรูปจากแขก" (in "โซนอันตราย") clears the list after the event; approved contestants stay. It is refused
  while any topic takes photos.

## Rules the server enforces

- Picks per topic, closed topics, the entry method and change-of-mind are checked on the server, never only in the
  browser. Special-points-only rounds take no votes.
- Votes and cheers in code mode need the guest's name and department first.
- Cheers only during the intro, from joined guests.
- A cancelled card ("ยกเลิกบัตรใบนี้") stops working at once and its votes are removed from every topic, closed ones
  included.
- Hidden scores stay hidden from guests and the big screen; special points reach the big screen only in live mode and
  on the revealed podium.
- Topics not yet open stay private except during the intro.
- Ties share a place ("คะแนนเท่ากัน"); places 1–3 are the top three distinct totals; nobody is placed on 0.

## Known limits

These are accepted, not bugs:

- "No entry details" mode cannot stop repeat voting; name mode cannot stop impersonation.
- "Sent" means the mail service accepted the email, not that it reached the inbox.
- Email addresses, names and typed departments are personal data stored in plain text in `data/db.json`; delete them
  after the event. This includes the Slack recipients imported from `sent-log.csv` ("ลบรหัสโหวตทั้งหมด" removes
  them). Names typed by guests cannot be verified.
- Cancelling a card removes its votes from every topic, closed ones too; doing it after the reveal can change the
  results. The admin dialog says so.
- The server does not know who a card went to in Slack until the admin imports `sent-log.csv`; the import is a
  snapshot (import again after each send).
- Someone filming the registration desk with a script could keep claiming cards; staff watch for it.
- The cheer word list cannot catch every spelling; an admin watches the cheer card during the intro.
- Docker Desktop shows every phone as one address, so per-address limits count the whole room together.
- Anyone who can open the landing page can send booth pictures into the Drive folder and costume entries, up to the
  room-wide limits (and the 1,000-entry cap). The per-guest limit uses a key in the phone's storage.
- In "ขึ้นทันที" mode a costume photo appears before anyone checks it.

## License

MIT. See [LICENSE](LICENSE).

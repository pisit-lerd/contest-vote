# Contest voting for company parties

A small web app for costume and performance contests at events: guests join from their phones, cheer while each
contestant is introduced on the projector, then vote; an admin runs the event, and the projector shows live results and
a 3 → 2 → 1 reveal.

Pages, served by one Node process: the party landing page with the photo booth (`/`), voting (`/vote`), admin
(`/admin`), the big screen (`/screen`), and optionally a
registration desk (`/checkin`) where guests scan to get their vote card (`/claim`).
No database to set up: data lives in `data/db.json` and contestant photos in `data/uploads/`.

The screens are in Thai. Buttons and labels below are quoted exactly as they appear, with an English translation.
A Thai guide for organisers covering what each page does and how to use it: [docs/user-guide.md](docs/user-guide.md).

**Security:** version 1.1.1 was checked with ai-secure-audit 0.0.10 and its audit skills (which found two problems,
fixed in 1.1.1), 19 hand-made cheating attempts and tests for the desk tickets, the intro and cheers. See
[SECURITY.md](SECURITY.md) for what passed, the accepted limits, and what is not tested yet.

## Run it locally

Needs Node 18 or later.

```bash
npm install
ADMIN_PASSWORD=choose-a-long-password npm start
```

While changing the code, `npm run dev` restarts the server whenever `server.js` (or a file it loads) changes,
using Node's own `--watch` (no extra package). Pages and CSS need only a browser refresh.

To avoid typing settings on every start, put them in a `.env` file (see "Keep settings in a .env file") and run just
`npm start`.

On start the console prints the voter link, for example `http://192.168.1.20:3000/`, which is this machine's address
on the Wi-Fi. Phones must be on the same Wi-Fi. If `ADMIN_PASSWORD` is not set, a random one is generated and printed.

| Variable | Default | What it does |
|---|---|---|
| `ADMIN_PASSWORD` | random each run (12 characters) | Admin page password. Use 10 characters or more. Changing it signs out every logged-in device. |
| `PORT` | `3000` | http port for voters and the big screen |
| `HTTPS_PORT` | off | Opens an https port for the admin page. See "At the venue over Wi-Fi". |
| `TLS_CERT` / `TLS_KEY` | – | Your own certificate files. Without them a self-signed one is created (needs `openssl`). |
| `TRUST_PROXY` | off | Set only when an https proxy or host sits in front, for example `1` (trust one proxy). Turning it on without a proxy lets people fake their IP and dodge the rate limits. |
| `DATA_DIR` | `./data` | Where `db.json` and photos are stored |
| `ENV_FILE` | `.env` next to `server.js` | Settings file, if you keep it elsewhere |
| `PUBLIC_URL` | this machine's Wi-Fi address | The address phones use, for QR codes and links. Needed in Docker (see "Run with Docker"). "ลิงก์ที่ QR พาไป" (link the QR opens) on the admin page overrides it. |
| `HOST_PORT` | `3000` | Docker only: the port on this machine. Use the same port in `PUBLIC_URL`. |
| `MAIL_PROVIDER` | guessed from what is set | How vote codes are emailed: `gmail`, `smtp` or `brevo`. See "Email vote codes". Leave this group out if you do not use email. |
| `MAIL_FROM` | the signed-in account (Gmail/SMTP) | Sender, for example `vote@company.com` or `'Party Team <vote@company.com>'`. Without a name, the event name is used. Required for Brevo. |
| `GMAIL_USER` / `GMAIL_APP_PASSWORD` | – | Gmail account and its 16-character App Password. See "Using Gmail". |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_USER` / `SMTP_PASS` | port `587` | Your company mail server. See "Using company SMTP". Also `SMTP_SECURE` and `SMTP_CA_FILE` (company-issued certificate). |
| `BREVO_API_KEY` | – | Brevo API key. See "Using Brevo". |
| `MAIL_DAILY_LIMIT` | Gmail 500 · Brevo 300 · SMTP unlimited | Emails per day, used to warn the admin before sending. `0` = no warning. |
| `GDRIVE_KEY_FILE` / `GDRIVE_FOLDER_ID` | off | Photo booth: a Google Cloud service account's JSON key, and a folder on a Shared Drive to save pictures in. See "Saving booth pictures to Google Drive". |

### Keep settings in a .env file

```bash
cp .env.example .env     # then edit .env
npm start
```

- One `NAME=value` per line. Lines starting with `#` are comments. Wrap values containing spaces, `<`, `>` or `#` in
  `'...'`, for example `MAIL_FROM='Party Team <vote@company.com>'`.
- Values given on the command line (or in a host's environment variables page) always win over the file. On start
  the server lists which values came from the file.
- Restart the server after editing the file.
- The file holds passwords. Do not share it or commit it (`.gitignore` already excludes it). `.env.example` is a
  template with no real secrets.

### At the venue over Wi-Fi: turn on https for the admin page

Over plain http, the admin password and cookie travel unencrypted, and anyone on the same Wi-Fi can capture them.
Before real use, run:

```bash
ADMIN_PASSWORD=a-long-password HTTPS_PORT=3443 npm start
```

- Voters and the big screen stay on `http://<ip>:3000` (nothing secret there). The admin and card-printing pages
  redirect to `https://<ip>:3443/admin`.
- The certificate is self-signed, so browsers warn the first time: choose "Advanced → Proceed". To be sure, compare
  the certificate fingerprint with the one printed in the server console.
- Admin login is rate-limited. If someone floods password guesses from the same network, the admin may be unable to
  log in **again** for a while, so log in on the control device before the event starts (sessions last 24 hours).

### Run with Docker

Needs Docker with Compose v2 (`docker compose`, not the old `docker-compose`).

```bash
cp .env.example .env      # set ADMIN_PASSWORD, and PUBLIC_URL (below)
docker compose up -d --build
docker compose logs -f    # the same startup messages as npm start
```

- **Set `PUBLIC_URL`** in `.env` to the address phones use, for example `PUBLIC_URL=http://192.168.1.20:3000`.
  Inside a container the server only sees the container's own address, so without it the QR codes point somewhere
  phones cannot reach. The console warns when it is missing. If port 3000 is taken on this machine, set
  `HOST_PORT=3100` and use that port in `PUBLIC_URL`. "ลิงก์ที่ QR พาไป" (link the QR opens) in the "ตั้งค่างาน"
  tab overrides it.
- Data (votes, photos, the https certificate) lives in the `vote-data` volume and survives `docker compose down`
  and rebuilds. Back it up with
  `docker run --rm -v contest-vote_vote-data:/data -v "$PWD":/out alpine tar czf /out/vote-data.tgz -C /data .`
  (the volume name is the folder name plus `_vote-data`; see `docker volume ls`). Delete it after the event with
  `docker compose down -v`.
- For https on the admin page, add `HTTPS_PORT=3443` to `.env` and uncomment the `3443:3443` line in
  `compose.yaml`. Publish it **on the same number** inside and outside, because the admin page redirects to that port.
- Use `docker compose`, which reads `.env` the same way the app does. `docker run --env-file .env` does not: it keeps
  the quotes, so a value written `'abcd efgh'` arrives with the `'` marks and the password no longer matches.
- `SMTP_CA_FILE` must be a path inside the container: mount the file (for example
  `- ./company-ca.pem:/app/company-ca.pem:ro` under `volumes`) and set `SMTP_CA_FILE=/app/company-ca.pem`.
  The app in the container runs as the `node` user, not as you, so on Linux the file must be readable by everyone:
  `chmod 644 company-ca.pem` (a file only its owner can read, such as `600` owned by root, shows "cannot be read: EACCES").
- The server runs as the unprivileged `node` user and stops cleanly on `docker compose stop` (data is saved first).
  Run one container only: data lives in the process's memory.
- `compose.yaml` locks the container down: everything but `/data` and `/tmp` is read-only, it has no Linux
  capabilities, it cannot gain privileges, and it may use at most 512 MB of memory and 200 processes. If you add
  something that writes files elsewhere, mount a volume for it; raise `mem_limit` only if the logs show it running out.
- The image follows the current Node LTS line (`node:lts-alpine`): every build fetches the newest one
  (`build.pull` in `compose.yaml`) and upgrades the Alpine packages, so `docker compose up -d --build` picks up
  security fixes. Rebuild shortly before each event. When a new Node LTS major comes out, the next build moves to it
  on its own; run the tests once on that version (the app needs Node 18 or later).
- **Docker Desktop (Mac, Windows) shows every phone to the app as one address.** Limits counted per address (wrong
  admin passwords, wrong vote codes) then count the whole room together, so one person guessing can make everyone
  wait. Docker on a Linux server keeps each phone's own address. For a real event, prefer Docker on Linux or run
  `npm start` directly.

Try it with sample data: `node scripts/demo.js`, then open http://localhost:3456/admin (password `demo`).
Full test, including 200 simultaneous voters: `node scripts/smoke-test.js` (email is tested against a local stand-in
for Brevo; nothing is sent).
Gmail/SMTP sending against local stand-in mail servers: `node scripts/mail-test.js` (needs `openssl`).

## On the day

The first time the admin page opens, a one-line checklist at the top ("3/4 · ต่อไป: …" with a "ไป" button) walks
through the four steps, ticks them off by itself and goes away when all are done (the rehearsal step counts as done
after "ล้างผลโหวตทั้งหมด" on that device). The settings tab is grouped "ก่อนงาน" / "ระหว่างงาน"; each row shows its
current value and a badge (พร้อม, ต้องตั้ง, ล็อก, ไม่สำเร็จ N) and opens in place. A strip under the event name says
what the big screen shows now and jumps to its controls; on phones the tabs sit in a bar at the bottom.
On wide screens (1440 px and up) the admin page becomes a control panel: the topics are listed on the left and the
opened topic (one at a time) fills the right, the big-screen controls and the cheer card sit side by side, the results
topic picker stays on the left of the ranking, and the two settings groups sit side by side. Smaller laptops and
phones keep the single-column layout, where several topics can be open at once.

1. **Event settings**: set the event name and choose how people get in (new events start on vote codes, "รหัสโหวต").
   Then give out codes in any mix of these ways:
   - Print cards: create about 10% more codes than guests, then press "พิมพ์บัตรรหัส" (print code cards). A4 fits 21
     cards (cut along the corner marks; print at 100%); each card has a QR code with its code built in, so scanning
     gets the guest straight in.
     If a batch of cards is lost or taken before voting starts, delete the printed codes and print new ones: anyone
     who already joined with an old card is signed out and cannot vote. (Deleting is refused once a card has voted; the
     admin page then turns the button off and says to reset the votes first.)
     "ลบรหัสโหวตทั้งหมด" (delete all codes, in "โซนอันตราย"; type "ลบรหัส" to confirm) also removes cards taken at the registration desk and sets its "cards taken"
     count back to 0; emailed codes stay.
     One card can be signed in on up to 10 phones at a time; joining on an 11th signs out the oldest.
     **Cancel one card** ("ยกเลิกบัตรใบเดียว…", next to the print button): for a card sent to the wrong person, or
     lost or stolen. Type the code on the card (with or without the dash, any case; it is also in `index.csv` and the
     Slack log). The dialog shows which card it is (number, printed or desk card), whether someone joined with it and
     the name they gave, and who it was sent to in Slack if a sent-log was imported; then the red "ยกเลิกบัตรใบนี้"
     cancels it. It works at any time, also after voting started: the code, its QR link and typed code stop working
     at once; everyone who joined with it is signed out on every phone and removed with the name and department they
     typed; **its votes are taken out of every topic** (closed ones too), so the guest's new card can vote again
     without counting twice. Other cards keep their codes and numbers; the desk count stays. The guest then gets a new
     card at the registration desk (or a spare printed card). Emailed codes are removed from the email list instead.
     **Card list** ("ดูรายการบัตร…"): every printed and desk card, one row each: number (the same as `card-NNN` in the
     ZIP), code, kind, not used / joined and when, who it was sent to in Slack (after an import, below), and the name
     and department the guest typed, with "ยกเลิก…" per row. Search by code, number, name or email; filter all / used
     / not used. It updates by itself while open. Admin only: names never reach guests or the big screen.
   - Send each person a card picture, for example in a private chat: press "ดาวน์โหลดรูปบัตร (ZIP)" (download card
     pictures) under the print button. The admin's browser draws one PNG per printed code (the same picture a guest
     saves from the registration desk: event name, the card's signed QR, the code as ABCD-EFGH, short steps and "คนละ 1
     ใบ · อย่าโพสต์หรือส่งต่อ") and downloads them as one ZIP, `card-001.png` … with `index.csv` (number, code, file,
     used, link, export time; opens in Excel) to note who got which. The link is the card's signed link (the same as its QR): it can
     be sent as a text message instead of the picture, and one tap joins; it is a vote right just like the picture. Every printed card has a fixed number (the order
     the codes were made), so a card keeps its number in a later ZIP; a cancelled card leaves a gap and its number is
     never given again (not even after "ลบรหัสโหวตทั้งหมด"). By default only pictures of cards not used yet are
     included; tick "รวมบัตรที่ใช้แล้ว" for all. `index.csv` always lists every card that is still valid (used ones
     marked "ใช้แล้ว") with the server's export time, so a card missing from it was cancelled.
     Emailed and desk codes are never included. 100 cards take a few seconds; 2,000 about half a minute and 250 MB.
     The guest scans the QR with a phone camera (from a computer screen too), or opens the vote page, presses
     "ลงชื่อโหวต" and then "ใช้รูปบัตรที่บันทึกไว้" (use saved card picture) and picks the image, or types the code.
     **Each picture is a vote right**: send it privately, one per person, never in a group. Deleting the codes still
     cancels these pictures and signs out whoever joined with them.
     **Sending card pictures in Slack**: `tools/slack-cards/send-cards.js` sends each person their own picture in a
     private Slack message from a company Slack App, one card per person, with a log so it can be re-run safely. See
     [tools/slack-cards/README.md](tools/slack-cards/README.md) for the setup and the event-day steps.
     Right before each send, press "ดาวน์โหลด index.csv ล่าสุด" (the list only, no pictures) and put it over the
     `index.csv` in the cards folder: the tool refuses a list older than 30 minutes, never sends a card missing from
     it (cancelled), and gives a person whose card was cancelled the next free card.
     "นำเข้ารายชื่อผู้รับจาก Slack (sent-log.csv)…" reads the tool's log in the admin's browser and stores, per printed
     card, the name, email, status and time of the person it went to (sent, test, or still sending); each import
     replaces the last one, and rows for cards that no longer exist are counted and skipped. Admin only (the card list
     and the cancel dialog). These names and emails are personal data in `db.json`; cancelling a card removes its
     entry, and "ลบรหัสโหวตทั้งหมด" removes them all.
   - Email codes. See "Email vote codes".
   - A registration desk where guests scan a screen to get a card on their phone. See "Registration desk".

   If you choose names ("กรอกชื่อ"), paste the staff list first.
2. **Contest topics**: create topics, set how many contestants each guest may pick, and add contestants with photos.
   Each topic has an optional "หมายเหตุ" (remark, up to 1,000 characters) for the organisers' own notes, such as the
   judging criteria. It shows only on the admin page (under the topic name) and is never sent to guests or the big screen.
   "ดึงจากหัวข้ออื่น" copies contestants from another topic, for example round-one finalists into the final: pick the
   topic, tick people (or "3/5/10 อันดับแรก" by that topic's votes). It is a copy: the first topic keeps everyone and
   its votes, the copies start at 0, each has its own photo file, and someone already copied cannot be copied twice
   (nor copied back into the topic they came from, nor into a topic that already has a copy of the same person, however
   many topics the copies passed through).
   Numbers stay the same where free; a number already taken gets the next one after the highest.
   **Special points ("คะแนนพิเศษ")**, for example garlands guests buy for a contestant: first set the types on the
   settings tab ("คะแนนพิเศษ (เช่น พวงมาลัย)": a name and the points one unit is worth, up to 50 types). Then press
   "คะแนนพิเศษ" on a contestant's row, pick the type and quantity, and add; the dialog lists what that contestant has
   received, and a wrong entry can be deleted there. Special points **count toward the ranking**: the total is votes +
   special points, and that total decides the live ranking, the podium and the CSV order. The big screen shows the total
   with the split underneath ("โหวต 12 · พวงมาลัย 30", or "คะแนนพิเศษ" when a topic has more than one type) in live mode
   and on the podium; "ซ่อนคะแนน" hides special points like votes. The results tab and CSV have separate columns for
   votes, special points and total. Each entry keeps the type's name and points from when it was added, so deleting or
   changing a type later does not change points already given. Copied contestants start with no special points.
   **"ใส่คะแนนเอง"** in the same dialog takes a total counted elsewhere (for example on paper): a whole number from 1 to
   9,999 and an optional one-line note of up to 40 characters ("นับจากกล่องโหวต"). It works with no types set, shows
   what the contestant already has and the new total, and is stored as an ordinary history row ("ใส่เอง · note +25"),
   so it counts in the ranking, results, CSV, live screen and podium, and is deleted from the history like any other
   row. There are no negative entries: to correct a mistake, delete the row and add it again. The big screen calls
   typed points "คะแนนพิเศษ" (the note is shown on admin pages only).
   **"ให้แขกโหวต"** (a switch in each topic, on by default) turned off makes the topic a special-points-only round, for
   example round two made with "ดึงจากหัวข้ออื่น" and decided by garlands sold to guests. The topic still opens,
   closes, shows live scores and reveals as usual, and the card shows "คะแนนพิเศษอย่างเดียว"; the server refuses votes
   for it (votes already cast stay and still count), and it can be switched at any time. Guests still see the
   contestants on `/vote`, without pick buttons, under "รอบนี้แข่งด้วยคะแนนพิเศษ", and it is not counted as a topic to
   vote. The landing page counts only votable topics too: when only special-points rounds are open its pill says
   "รอบนี้แข่งด้วยคะแนนพิเศษ" (with "ปิดรอบ" and a countdown when a closing time is set), Live Score becomes the main
   button, and a guest's costume entry in such a topic reads "ขึ้น Live Score แล้ว" instead of promising votes. "ข้อความถึงแขก" (up to 300 characters, for example where to buy garlands) is shown there only while guest
   voting is off and the round is not closed; the topic's "หมายเหตุ" stays admin-only. The big screen says "แข่งด้วยคะแนนพิเศษ" instead of the
   voter count and its QR says "สแกนดูผู้เข้าประกวด".
3. **Rehearse**: vote from real phones, then go to "ตั้งค่างาน" (event settings) → the red "โซนอันตราย" at the bottom →
   "ล้างผลโหวตทั้งหมด" (clear all votes). The confirm lists what will go, offers the results and participants CSV
   first, and needs the word "ล้างผล" typed. This clears special points too (the types stay).
4. **Big screen**: open `/screen` on the projector computer and press F for full screen. Control it from the
   "จอใหญ่" (big screen) tab on the admin page, from a phone if you like.
   - Show the lobby (a big QR and the event name; while a topic takes costume photos, three short steps on how to
     enter) or a specific topic. With many topics open, the last ones in the lobby's list fold into "+ อีก N หัวข้อ"
     so the QR and steps stay on screen.
   - "แนะนำตัว" (introduce) shows one contestant at a time, name on the left and photo on the right (a curtain card
     with the big number when there is no photo), with the department and concept of a guest's own entry. Text
     cheers run only in a band at the top, so they never cover the name. Guests can cheer from their phones during this part. See "Contestant intro and cheers". This is the only
     mode that shows a topic that is not open for voting yet; the other modes need the topic open. "โชว์คะแนนสด" is
     refused for a topic not yet open, and a topic moved back to "not open" leaves live scores, so nothing about its
     contestants reaches the screen.
   - "ซ่อนคะแนน" (hide scores) shows only how many people have voted; while the topic is open the contestant boxes
     swap places at random every few seconds to a looping `public/sounds/avengers.mp3`, so the room feels the race
     without seeing it (the order is random on the screen, never the real counts). Up to 12 contestants show as photo
     cards; above that as name tags with the full name, in 3 to 7 columns picked to fit, and the vote counter moves
     above the QR. With very many contestants, pictures too small to see are dropped. "โชว์คะแนนสด" (show live
     scores) shows a live ranking: the top 3 as cards, everyone else in pages of 8 rows that turn every 6 seconds ("อันดับ 4–11 จาก N คน"),
     so everyone gets on screen. A page always stays its full 6 seconds, even while scores change; with reduced
     motion the pages turn without sliding. It re-sorts on every vote; ties share a place and nobody is placed on 0
     votes. Rows on 0 points are counted apart in the page label, and the label's range is the places the rows show
     (with ties "อันดับ 4–7" can cover 8 rows). With only 2 or 3 contestants the cards stand side by side next to a
     smaller QR. Live rows put the department on its own line.
     Long names get smaller but never below 1.8% of the screen height; a word is split only at that floor, and past
     that they end in "…". A topic that is closed shows no vote QR. Phones scroll one full list.
   - "ประกาศผล" (announce results) works once voting is closed. Then reveal 3rd → 2nd → 1st one step at a time
     with the host, on a gold, silver and bronze podium; a tie shares the whole step ("เสมอ N คน"), which gets
     lower and wider. Nobody on 2nd or 3rd gets a bigger picture than 1st. Confetti on 1st place; it stops when the
     screen moves on.
5. **Results**: visible at any time, and downloadable as CSV that opens in Excel with Thai text intact (the file name
   carries the Thai time, like the participants CSV).

A typical evening: guests get in as they arrive (cards, email or the desk) → introduce each contestant on the big
screen while guests cheer → performances (outside this app) → open voting → close → announce.

## What guests see

- **The landing page (`/`)** has the event name, whether voting is open, and four ways in: "ถ่ายรูปสนุกๆ" (photo
  booth), "ส่งประกวดชุด" (enter the costume contest), "Live Score" (the big screen's page) and "ลงชื่อโหวต" (voting,
  `/vote`). "Live Score" and "ลงชื่อโหวต" stay greyed out until the admin opens a topic (or starts the
  contestant intro, when guests join to cheer); cards and QR links still go straight to voting. The QR on the big
  screen and the desk opens this page. Code cards, emails and desk tickets carry
  `/?c=…`, which goes straight on to `/vote`, so cards printed earlier keep working.

- The entry form is open from the start, before any topic opens, so guests can join during the introductions. It
  says the code is used all evening: cheering during the intro, then voting.
- **"เปิดจากรูปบัตรที่บันทึกไว้"** (open from a saved card picture): pick a picture of the card, a screenshot or a
  photo of a paper card. The phone reads the QR itself (the browser's own reader, or the bundled jsQR when there is
  none, as on iPhone Safari); the picture is not uploaded. It uses the card's signed link, so it works like scanning.
- **"ข้อมูลของคุณ" (code mode).** Right after a code is accepted the guest gives their name and department once
  (department from the admin's list in "แผนกสำหรับส่งประกวดชุด", or typed when there is no list), then presses
  "เริ่มโหวต". The server refuses votes and cheers until this is done. A name the admin gave in the email list is
  shown read-only and only the department is asked. Both can be changed later from the name at the top of the list.
  The photo page fills the costume form's name and department from it (still editable). Open and name modes ask nothing.
- At the top of the list: the vote code is hidden as `••••-••••` until the eye button is pressed. In open mode a guest
  can set a nickname for themselves; it stays on that phone only and is never sent. A name the admin gave (the email
  list, or the staff list in name mode) is shown as is and cannot be changed.
- **"ผู้เข้าร่วม" (admin, settings tab, code mode).** Counts of guests who joined and who filled in their details; "ดูรายชื่อ"
  lists name · department · how they joined (card, desk, email) · time, with counts per department, a search box and a
  CSV download (times in Thai time, "2026-12-04 19:05:09"). Nothing there says how anyone voted, and names never reach the big screen or other guests. Typed names
  cannot be verified. They are personal data in `db.json`; "ล้างผลโหวตทั้งหมด" (or deleting the codes, or cancelling
  that one card) removes them.
- Topics come in three groups: waiting for your vote, voted, closed. The picking screen shows each contestant's photo
  (or the first letter of the name when there is none); tap the photo to view it large ("แตะรูปเพื่อดูรูปใหญ่"; Esc or
  the phone's back button closes it). After saving, the chosen numbers are shown large.

## Voting deadline and countdown

An open topic can close by itself: in its card on the topics tab press "ปิดใน 5 / 10 / 15 / 30 นาที", or pick a time
and press "ตั้งเวลา" (a time already passed today means tomorrow; up to 24 hours ahead). "ยกเลิกเวลา" removes it.
The server closes the topic at that moment (the time is kept as set, not rounded) and refuses votes and changes to
guests' costume photos after it, whatever a phone's clock says; any request that arrives after the deadline already
sees the topic closed, and streams hear of it at once.

The time left counts down on the landing page pill ("โหวตได้ถึง 21:30 น. · อีก 09:58", the soonest closing topic),
on each topic card and topic page of `/vote`, on the big screen next to the title (and in the lobby's topic list),
and in the admin card. It turns red in the last minute. Pages correct for a phone clock that is off using the
server's time sent with each update. Closing a topic by hand, or reopening it, drops the old deadline.

With one minute left, those pages play a short clip, `public/sounds/iron-chep.mp3` (replace the file to change it).
When the time runs out, every page that was counting down shows a shaking "⏰ หมดเวลา!" stamp, plays a buzzer
followed by `public/sounds/time-up.mp3`, and phones vibrate.

**Guest pages are silent by default** (the landing page with its photo screens, `/vote` and `/claim`): guests were
startled by a page that suddenly played. The speaker button on the landing page and on `/vote` turns sound on,
remembered on that phone: it loops `public/sounds/home-loop.mp3`, carried on from the same spot when the guest moves
between pages, and plays the one-minute and time's-up sounds (the music dips under them). With the speaker off, a
phone still shows the "⏰ หมดเวลา!" stamp and vibrates. On a phone that holds sound back with the speaker on, the
landing page first shows a full-screen "แตะเพื่อเข้างาน 🎉" card (once per visit): that tap starts the music and readies
the countdown sounds.

The big screen plays the countdown sounds and, in "ซ่อนคะแนน" mode, the shuffle music. Its own speaker button (under
the frame next to "เต็มจอ", kept in full screen) turns both off and on; it is on by default and separate from the guest
pages' speaker, so switching sound off on the landing page does not silence the projector. While the browser still holds sound back, the
screen shows "🔇 แตะหน้าจอเพื่อเปิดเสียง". The admin page plays nothing. Browsers only play
sound after someone has tapped or pressed a key on that page, so on the projector press "เต็มจอ" or F once before
voting starts. A page opened after the deadline passed does not sound.

### Sounds

Four MP3 clips in `public/sounds/` come with the repository and go into the Docker image:

| File | Plays |
|---|---|
| `home-loop.mp3` | looped on the guest pages |
| `iron-chep.mp3` | one minute before a topic closes |
| `time-up.mp3` | after the time's-up buzzer |
| `avengers.mp3` | looped on the big screen in "ซ่อนคะแนน" mode while voting is open (pauses for the warnings) |

Replace a file (same name) to change a sound. They are short clips from games and memes; the repository is public,
so anyone can download them. Without a file the pages stay silent where it would play (the buzzer and the
"หมดเวลา!" stamp still work).

## Photo booth and costume entries

**Photo booth ("ถ่ายรูปสนุกๆ").** Guests pick one of 8 frames, a tall strip or a wide sheet, and 1–4 pictures. The
camera opens with a "กดถ่าย" (shutter) button: nothing is taken until the guest presses it (or Space / Enter on a
keyboard), then it counts 3-2-1 and takes that picture, once per picture (5-4-3-2-1 for the costume photo, to step
back into frame). Then it shows the finished sheet with one **"บันทึกรูป"** (save) button, the same whether or not
Drive is set up; it changes in place to "กำลังบันทึก…", "บันทึกแล้ว" or, if the copy failed, "ลองอีกครั้ง" (with
"เก็บลงเครื่องอย่างเดียว" to keep it on the phone only), followed by "ถ่ายอีกแผ่น" (another sheet) and the home
button. The page never tells guests where pictures are copied. On phones the setup screen keeps "เริ่มถ่าย" in a bar
fixed to the bottom, and the page leaves room under the last choice so nothing sits under that bar.

- A camera inside the page needs https (or `localhost`). Over plain `http://<ip>:3000` phones do not allow it, so the
  page opens the phone's own camera app once for each picture instead. Everything else works the same.
- With Google Drive set up (below), a sheet goes to the Drive folder only when the guest presses "บันทึกรูป", which
  also saves it to the phone, whether the guest has joined or not. Guests are not told about Drive; the button looks
  the same either way. A guest unhappy with a sheet just retakes it and
  nothing is sent. Each sheet is sent once (pressing again only saves to the phone again, unless the upload failed).
  The phone sends it to this server, which checks it is a real JPEG under 3 MB, refuses
  requests from other websites, keeps the whole room under 30 sheets a minute (joined guests also have their own
  limit), and uploads it. Pages never see the key or the folder. Without Drive, pictures stay on the phones only.
- Because no sign-in is needed, anyone who can open the page can send pictures into the folder, up to the room's
  limit. Check the folder after the event.

**Costume entries ("ส่งประกวดชุด").** Set per topic. Open a topic's card on the topics tab: its "รับรูปจากแขก"
section has an on/off switch and what happens when a photo arrives:
- "ขึ้นทันที" (the default): the entry becomes the next contestant in that topic straight away, so it is on the voting
  page and, when that topic is on the big screen, on Live Score. The topic must be open for voting (or on the screen's
  intro) for guests to see it. Remove an unsuitable one with the ⋯ menu on its row in the contestant list.
- "รอแอดมินอนุมัติ": the entry waits in that section; "อนุมัติ" adds it as the next number in the topic,
  "ไม่อนุมัติ" deletes the picture.

Several topics can take photos at the same time. A collapsed topic card shows "รับรูปอยู่ · รอตรวจ N", and the
topics tab carries the number of photos waiting, so waiting work is visible without opening it. Entries sent before
photos were per topic appear in a card above the topics (approve those into a topic picked there); the Google Drive
status is a row in the settings tab, and "ล้างรายการรูปจากแขก" is in its "โซนอันตราย". Any guest, joined or not (only voting needs a sign-in), presses
"ส่งประกวดชุด"; with more than one topic taking photos they pick the topic first (a draft topic taking photos shows
guests only its title). The contest screen shows **one card per topic**: a topic not entered yet has
"ส่งรูปเข้าหัวข้อนี้" (send a photo to this topic) and one line on what happens next; a topic already entered shows
the guest's photo, name, department, concept, a status pill (รอแอดมินตรวจ, เข้าประกวดแล้ว, ขึ้นโหวตแล้ว, ปิดโหวตแล้ว)
and "แก้ไข / เปลี่ยนรูป" in the same card. They take one picture in the IG frame (or pick one from the phone's photo
library with "เลือกรูปจากคลังภาพ"; the frame crops it to fit), then **check the framed picture and fill in the details
on the same screen**: name, department and concept (the caption on the frame updates as they type; a joined guest's
name and department are filled in, still editable), with "ถ่ายใหม่" / "รูปอื่น" beside the picture, and send it with
"ส่งประกวด". Missing fields are flagged only after that press. The departments come from "แผนกสำหรับส่งประกวดชุด" on the admin's settings tab (add several
at once, separated by commas or new lines; up to 100, each at most 24 characters: a longer name is refused with
"ชื่อแผนกยาวได้ไม่เกิน 24 ตัวอักษร", not cut). The server refuses a department not on that list; with no
departments set, guests type their own. Deleting a topic deletes its guest entries too. An old `db.json` from before
per-topic photos moves the old global setting onto the topic it pointed at; other topics start closed.

**Editing an entry.** On the contest screen, the card of each topic the guest entered has "แก้ไข / เปลี่ยนรูป"
while it can still change: a waiting entry at any time, an approved one until its topic closes
voting (this works even after "ปิดรับรูป"). While editing, a sticky "กำลังแก้ไขรูป" bar at the top names the topic
and entry and has "ยกเลิก" (cancel); the old and new photos show side by side, with one line on what the edit will do.
The guest takes or picks a new photo and checks name, department and concept (filled in from before), then presses
"บันทึกการแก้ไข". What happens follows that topic's setting: a waiting entry is replaced in place;
"ขึ้นทันที" puts the new photo and name on the contestant at once; "รอแอดมินอนุมัติ" keeps the old photo on show and
lists the change in the topic's "รับรูปจากแขก" section with old and new pictures, "ใช้รูปใหม่" or "ไม่อนุมัติ" (the guest then sees
that the new photo was not accepted). Once the topic closes voting the server refuses "ใช้รูปใหม่" too, like the
guest's edit; reject it, or reopen voting first. Closing a topic also switches its photo intake off (it cannot be
switched on again until voting reopens): the server then refuses new photos for it, edits to photos still waiting,
and "อนุมัติ" for them ("ไม่อนุมัติ" still works). Votes and special points stay with the contestant either way, and replaced
pictures are deleted. Only the phone (or joined guest) that sent an entry can edit it, 3 edits then 1 every 2
minutes; an edit is not a new entry.

Contestants made from entries are named `name (department) · concept`. The guest sees the status on the photo page
("รอเปิดโหวต" while the topic is not open yet). While any topic takes photos, the big screen's lobby (the QR page)
shows a short "ส่งประกวดชุด" how-to under the event name. Each guest has one entry per topic: while it is waiting or a
contestant, the photo page hides that topic from new entries and the server refuses a second one, so a guest changes
their picture with "แก้ไข / เปลี่ยนรูป" (see below); they may still enter other topics. A rejected entry, or one whose
contestant the admin removed, frees the slot (up to 5 tries per topic). This is counted per joined voter and per phone (a random key kept in the phone's storage, so clearing it starts again); the phone's key is kept with a joined guest's entry too, so after "ไม่ใช่คุณ?", a vote reset or deleted codes the same phone still sees and edits its entry and cannot send a second one. A photo refused as not a real picture or too big does not use up one of the guest's tries. The whole room is limited to 30 entries at once, then 12 a minute, at most 1,000 kept, and each photo at most 1 MB. Pictures sent while
Drive is set up also go to Drive when they are JPEG. Names and departments are personal data in `db.json`,
like the rest; "ล้างรายการรูปจากแขก" in "โซนอันตราย" clears the list after the event (approved contestants stay). It is
refused while any topic still takes photos (the list is what stops a guest whose photo is a contestant from sending
another), so switch "รับรูปจากแขก" off first; closing a topic does that.

### Saving booth pictures to Google Drive

Needs Google Workspace (company email on Google) with Shared Drives. A Google Cloud *service account* uploads the
pictures; it has no storage of its own, so the folder must be on a **Shared Drive**, not in someone's My Drive.

1. https://console.cloud.google.com → **New Project** (for example `staff-party-photos`) → **APIs & Services →
   Library** → `Google Drive API` → **Enable**.
2. **IAM & Admin → Service Accounts → Create service account** (for example `photo-booth`; skip the roles step).
   Open it → **Keys → Add key → Create new key → JSON**. A `.json` file downloads. Note the account's email
   (`…@….iam.gserviceaccount.com`).
   If key creation is refused ("Service account key creation is disabled"), someone with the Organization Policy
   Administrator role must allow it for this project: **IAM & Admin → Organization Policies →
   `iam.disableServiceAccountKeyCreation`**.
3. https://drive.google.com → **Shared drives → New** → **Manage members** → add the service account's email as
   **Contributor**. Make a folder for the pictures if you like and copy its ID from the link
   (`drive.google.com/drive/folders/<ID>`). If Shared drives is missing, or the email cannot be added (it is outside
   your company), a Workspace admin allows it in https://admin.google.com → **Apps → Google Workspace → Drive and Docs**.
4. Put the key in a `secrets` folder next to `.env` as `secrets/gdrive-key.json` and add to `.env`:
   ```
   GDRIVE_KEY_FILE=./secrets/gdrive-key.json
   GDRIVE_FOLDER_ID=<ID>
   ```
   Restart. The console prints `Google Drive พร้อม: …` with the folder name, or what is wrong; the admin page shows
   the same under "รูปประกวดชุดจากแขก". Inside that folder the server keeps `photobooth/` (booth sheets) and
   `contest/` (costume photos) apart, making them on first start if they are not there yet.

- The key works like a password for that Shared Drive: never commit it or send it in chat (`.gitignore` and
  `.dockerignore` already leave out `secrets/` and `gdrive-key.json`). Delete the key in the Cloud Console after the
  event.
- Docker: the key is never copied into the image. `compose.yaml` mounts `./secrets` at `/app/secrets` (read-only), so
  the same `GDRIVE_KEY_FILE=./secrets/gdrive-key.json` works with `npm start` and in the container. On Linux run
  `chmod 755 secrets && chmod 644 secrets/gdrive-key.json`, because the app runs as the `node` user (uid 1000), not as
  you. Create the folder yourself (`mkdir -p secrets`); otherwise Docker creates an empty one owned by root.
  A key at the old place (`./gdrive-key.json`, next to `.env`) still works with `npm start` but is not seen by Docker.
- The server must reach `oauth2.googleapis.com` and `www.googleapis.com`. "Saved" means Drive accepted the file.

## Registration desk

For guests who register on arrival. In code mode, open "ตั้งค่างาน" (event settings) → "จุดลงทะเบียนหน้างาน"
(registration desk) → "เปิดหน้าจุดลงทะเบียน" on a tablet or laptop at the desk, signed in as admin. It is a separate
screen from the big screen.

- The desk shows a QR for a **one-time ticket**, never a vote code, so a photo of the desk is worth nothing on its own.
- The guest scans it on their phone and presses **"รับบัตร"** (get card). Only then is a vote code made, and only that
  phone sees it. The desk says "รับบัตรแล้ว · เชิญคนถัดไป" (card taken, next please) and shows a new QR.
- An unclaimed ticket expires after one minute (a bar under the QR counts it down); "เปลี่ยน QR" (new QR) in the dark
  staff bar at the bottom replaces it at once. The staff bar also shows how many cards were taken. Of 30 phones pressing
  "รับบัตร" on one ticket at the same moment, one gets the card.
- The phone shows the card with **"บันทึกรูปบัตร"** (save card picture). The picture's QR opens the voter page again
  on any phone. "เข้าร่วมกิจกรรม" (join) opens the voting page (`/vote`) already signed in, no code to type; it asks
  for name and department there. A step bar on the phone shows scan → card → picture → name and department.
- A phone that already has a card, or is already signed in with a printed or emailed card, is never switched to the
  new card without asking. It shows which card it is using and offers "รับบัตรให้อีกคน" (get a card for someone else:
  shown to scan or save, not kept on this phone). "ใช้บัตรใบใหม่นี้กับเครื่องนี้แทน" (use the new card on this phone)
  switches only after a second confirm. Votes already sent still count, but they no longer show on that phone.
- Keep a few printed cards for guests who cannot scan. Desk codes are not counted as printed cards.
- **Staff must watch the desk.** A new QR appears as soon as a card is taken, so someone filming the desk with a
  script could keep taking cards. Staff will see "card taken" with nobody there and the count jumping.

A step-by-step guide for desk staff, in Thai, with pictures: [docs/checkin-guide.md](docs/checkin-guide.md).

## Contestant intro and cheers

On the "จอใหญ่" (big screen) tab, pick a topic and press "แนะนำตัว" (introduce). The big screen shows the first
contestant; the main button reads "ถัดไป: 3 Name" (next: …), so the host knows who is next, with "ก่อนหน้า" (back).
At the last contestant a "เปิดโหวต" (open voting) button appears; opening voting moves the big screen on to the vote
counter and QR. Only contestants already introduced are sent to the big screen, so nobody can read ahead in the data.

While the intro is on, guests get a **cheer bar docked at the bottom of `/vote`**: six emoji (👏 ❤️ 😂 🔥 😮 🎉) that
rise on the right of the big screen, and a message button for short messages (up to 60 characters) that slide across
it. The bar steps aside while a guest is picking contestants (the picking bar owns the bottom of the screen then) and
comes back on the other views. In code mode a guest who has not yet given a name and department is asked for them
first (the server refuses cheers until then); the bar appears as soon as they are saved. The bar names who is on
stage ("เชียร์ หมายเลข 3 · Name"): during the intro `/api/state` and `/api/stream` carry `cheer.now`, the number and
name of the contestant the big screen shows at that moment (never the next ones; `null` outside the intro). Leaving
the intro clears the screen and the bar disappears.

- Messages show at once with no sender name. On the "เชียร์จากมือถือ" (cheers from phones) card the admin can turn
  emoji or messages off, "ล้างจอ" (clear screen), hide one message, or block its sender (the sender is not told; their
  messages just stop appearing). Admins can add their own blocked words; a basic list of rude words and all links are
  blocked already.
- Limits: 2 messages, then one every 10 seconds per guest; 12 emoji, then 3 a second; and a ceiling for the whole
  room so the screen stays readable.
- **Not kept.** Messages live in memory for a few seconds (the admin list holds the last 30) and are gone on restart.
  Only the switches, the blocked words and blocked guests are saved.
- A word list cannot catch every creative spelling. Someone should keep an eye on the admin card during the intro.

## Rules the server enforces

- Each guest picks no more than the topic allows. They can change their mind (only the latest picks count) until the
  topic closes.
- Closed topics take no votes. Reopening a topic allows voting again.
- Once anyone has voted, the entry method cannot change until votes are cleared.
- Cheers are accepted only while the big screen is introducing contestants, and only from guests who have joined.
- A cancelled card ("ยกเลิกบัตรใบนี้") stops working at once and its votes are removed from every topic, closed ones
  included. Cancelling a card after the winners were revealed can change the results.
- Ties share a place and appear together on screen with "คะแนนเท่ากัน" (tie). Places 1–3 on screen are the top three
  distinct vote counts; contestants with 0 votes are not placed.

### How well each entry method stops repeat voting

| Method | Stops repeat voting | Limits |
|---|---|---|
| Vote codes (recommended) | Best: one card, one vote | Cards must be printed and handed out. New codes are 8 characters (6-character cards printed earlier still work). Repeated wrong codes pause typed entry for a while, but scanning a new card's QR always gets in. |
| Name or staff ID | Only names on the list the admin pasted | **People can still impersonate each other**: anyone who knows a colleague's name or staff ID can vote as them or change their vote. Guessing is slowed by a small puzzle the phone solves before each entry (normally unnoticeable); if wrong names keep arriving, the puzzle gets harder and may take a few seconds, but there is **no lockout**, so people on the list always get in, even on the same Wi-Fi as a prankster. If the server console says wrong names are arriving unusually often, someone is guessing. |
| No entry details | **Does not** | For casual fun only. Anyone with a script or several browsers can vote any number of times (the server only slows this down and stops simple "clear the browser and vote again"). |

Staff list: one person per line, as `staff ID, full name` (two columns pasted from Excel work) or just a name. Voters
can type either the ID or the name; spacing and letter case do not matter. Duplicate names need separate staff IDs.

## Email vote codes

Available when the entry method is vote codes. Found on the "ตั้งค่างาน" (event settings) tab, under the vote code
box.

- Paste one address per line, with or without a name, for example `somchai@example.com`,
  `Somying Rakngan, somying@example.com`, `"Pump" <pump@example.com>`, or two columns from Excel. If any line has no
  address or a malformed one, nothing is added and the line numbers are listed. Addresses already in the list (case
  ignored) are skipped.
- Each address gets its own code. These codes are **not printed on cards** and do not count toward the card total.
  Printed cards keep working.
- The email has a "เข้าโหวต" (vote now) button with the same link as a card's QR (one tap, no code to type), a QR
  attached as `qr-vote.png` for when the email is opened on a computer, and the code and site address written out.
- **"ส่งให้คนที่ยังไม่ได้ส่ง"** (send to everyone not sent yet) sends only to addresses that have never been sent
  to. Add more addresses later and press it again; nobody gets a second copy. Sending runs on the server, so you can
  close the admin page meanwhile.
- Each person shows a status: not sent / sending / sent (how many times, when) / failed (with the reason), plus "voted"
  once the code has been used. Search by address, name or code, and filter, for example "not voted yet".
- Someone says they did not get it: search their name and press **"ส่งซ้ำ"** (resend) for the same code. Retry
  everyone who failed with "ส่งอีกครั้งให้ที่ไม่สำเร็จ" (retry failed).
- Typo in an address: delete it (its code stops working at once, so whoever received the wrong email cannot use it)
  and add the correct address as a new entry. People who have already voted cannot be deleted.
- "Sent" means the sending service (Gmail, your company server or Brevo) accepted the email. The app cannot tell if
  it bounced or went to spam. Gmail/SMTP: bounces return to the sending account's inbox. Brevo: see Transactional →
  Logs.
- If the event link changes after sending (the "ลิงก์ที่ QR พาไป" field, "link the QR opens", or the machine's Wi-Fi
  address), the admin page shows how many people have the old link and offers to resend to just them. Codes stay the
  same.

**Where the email link works**: until an https address is entered in "ลิงก์ที่ QR พาไป", the link is the Wi-Fi
address, for example `http://192.168.1.20:3000/`, which only opens on the event Wi-Fi (the email tells recipients).
To send ahead of time so people can open it anywhere, put the app online first (see the next section). With an https
link, the QR also shows inside the email, not just as an attachment. (Via Gmail or SMTP the QR is always inside the
email.)

### Choosing how to send

| Method | Good for | Per day | You need |
|---|---|---|---|
| **Gmail** (`MAIL_PROVIDER=gmail`) | Quickest start with an existing Gmail account | about 500 (Google Workspace about 2,000) | A Gmail account with 2-Step Verification and an App Password |
| **Company SMTP** (`MAIL_PROVIDER=smtp`) | Mail from your company domain, better inbox placement | as your company allows | Host, port, username and password from IT |
| **Brevo** (`MAIL_PROVIDER=brevo`) | Neither of the above, or a host that blocks SMTP ports | 300 (free plan) | A Brevo account, an API key and a verified sender |

- Put the values in `.env` (see `.env.example`) and restart. You can switch methods any time by changing
  `MAIL_PROVIDER`; the recipient list and statuses stay.
- Without `MAIL_PROVIDER`, the method is picked from what is set: `BREVO_API_KEY` means Brevo (as in earlier
  versions), otherwise `GMAIL_USER`, then `SMTP_HOST`.
- The admin page's email box shows the method, account and sender name, and has **"ส่งฉบับทดสอบ"** (send a test) so
  you can email yourself first.
- Gmail and SMTP: on start the server tries one login. "ล็อกอิน … ได้ พร้อมส่ง" (logged in, ready) means the settings
  work; if login fails, the admin page shows the reason in red before you press send.

### Daily sending limits

Gmail and Brevo's free plan limit emails per day, so the admin page always shows "about N per day · sent in the last
24 hours · about N left".

- If more people are waiting than can still be sent, a yellow warning appears, and pressing send asks first, offering
  **"ส่ง … ฉบับก่อน"** (send N now). The rest stay in the list; press the same button after 24 hours. Nobody gets a
  second copy.
- The count covers only email sent by this app (test emails included). If the account sends other mail too, the real
  remaining quota is lower.
- Change it with `MAIL_DAILY_LIMIT`, for example `2000` for Google Workspace, your plan's number for paid Brevo, or
  what IT says for a company server. `0` = no warning.
- If the guest list is bigger than one day's limit, start sending several days ahead.

### Using Gmail (once, about 5 minutes)

Create a separate Gmail account for this rather than using a personal one: if you go over the daily limit, Google
suspends sending for the **whole account** for about 24 hours (even from the Gmail website), and every email the app
sends lands in that account's Sent folder.

1. **Turn on 2-Step Verification** (required before you can create an App Password)
   - Sign in to the account and open <https://myaccount.google.com/security>.
   - Under **How you sign in to Google**, choose **2-Step Verification**.
   - Choose **Turn on 2-Step Verification** and follow the steps, usually a phone number and an SMS code.
2. **Create an App Password**
   - Open <https://myaccount.google.com/apppasswords> (or search "App passwords" on the Google Account page). Google
     may ask for your password again.
   - Under **App name**, type anything you will recognise, for example `contest vote`, and press **Create**.
   - A 16-character password appears in a yellow box, for example `abcd efgh ijkl mnop`. **Copy it now**; it is not
     shown again (you can always create a new one). Press **Done**.
3. **Put it in `.env`**

   ```bash
   MAIL_PROVIDER=gmail
   GMAIL_USER=yourname@gmail.com
   GMAIL_APP_PASSWORD='abcd efgh ijkl mnop'
   MAIL_FROM='Party Team <yourname@gmail.com>'
   ```

   - `GMAIL_APP_PASSWORD` is the 16-character password from step 2, **not your Gmail login password**. Spaces are
     optional.
   - `MAIL_FROM` is optional but lets you set the sender name. Its address must match `GMAIL_USER` (Gmail rewrites
     other addresses back to `GMAIL_USER` unless you added them under Gmail → Settings → Accounts and Import →
     "Send mail as").
4. Run `npm start` and check the console shows that Gmail login worked ("ล็อกอิน Gmail ได้ พร้อมส่ง"), then press
   **"ส่งฉบับทดสอบ"** (send a test) on the admin page.

| Problem | Fix |
|---|---|
| The App passwords page says the setting is not available for your account | 2-Step Verification is not on (step 1), or it is a company Google Workspace account where the admin turned it off (ask IT, or use SMTP/Brevo), or the account uses Advanced Protection. |
| Gmail rejects the password and asks for a 16-character App Password | You entered the login password instead of an App Password, or `GMAIL_USER` is not the account that created it. **Changing your Google password invalidates existing App Passwords**; create a new one. |
| Gmail says the quota is used up | Over the daily limit. Wait 24 hours, then press "ส่งอีกครั้งให้ที่ไม่สำเร็จ" (retry failed). |
| Cannot connect to Gmail (smtp.gmail.com:465) | No internet, or the network or host blocks port 465 (some cloud hosts block mail ports). Try another network or use Brevo. |

### Using company SMTP

Ask IT for: server name (host), port, encryption type, username and password (ideally a separate account for system
mail, such as `vote@company.com`), whether it may send outside the company, and how many emails per day.

```bash
MAIL_PROVIDER=smtp
SMTP_HOST=mail.company.com
SMTP_PORT=587
SMTP_USER=vote@company.com
SMTP_PASS='password'
MAIL_FROM='Party Team <vote@company.com>'
# MAIL_DAILY_LIMIT=1000      if IT gives you a number
```

| Setting | How to fill it in |
|---|---|
| `SMTP_PORT` | Usually `587` (starts plain, then encrypts with STARTTLS) or `465` (encrypted from the start). `25` is common internally (it must support STARTTLS too, see below). Default `587`. |
| `SMTP_SECURE` | Leave it out; it follows the port (465 = `true`, otherwise `false`). Set it for unusual ports. `false` = STARTTLS must succeed first or nothing is sent. |
| `SMTP_USER` / `SMTP_PASS` | Leave empty if the internal server relays without login (IT allows this machine's IP). If `SMTP_USER` is an email address, `MAIL_FROM` is optional. |
| `SMTP_CA_FILE` | Only when the server uses a company-issued certificate: get the certificate file from IT (the CA or the server's own certificate, as `.pem` starting with `-----BEGIN CERTIFICATE-----`) and give its path, for example `SMTP_CA_FILE=./company-ca.pem` (relative paths start from the `.env` folder). Certificates issued by this file are trusted in addition to the usual public ones, but are still checked every time, including that the server name matches `SMTP_HOST`. |

**Encryption is always checked and cannot be turned off.** Passwords and email are sent only after the connection is
encrypted and the server's certificate passes: issued by a trusted authority or by the file in `SMTP_CA_FILE`, not
expired, and issued for the same name as `SMTP_HOST`. If any check fails, the app stops before sending the password
and shows the reason on the admin page. Sending unencrypted would let anyone on the same Wi-Fi capture the password,
or strip the word STARTTLS from the server's reply to trick the app into sending in the clear. As a result, **internal
servers with no encryption at all cannot be used** (even without login, because each email carries a personal voting
link). Ask IT to enable STARTTLS, or use Gmail/Brevo.

> `SMTP_ALLOW_SELF_SIGNED` from earlier versions is retired and has no effect (the admin page warns). If you set it,
> switch to `SMTP_CA_FILE` as described above.

- Companies on Google Workspace can use the Gmail method above with a company account (if the admin allows App
  Passwords) and set `MAIL_DAILY_LIMIT=2000`.
- Microsoft 365 / Outlook: host `smtp.office365.com`, port `587`, but the admin must enable "Authenticated SMTP" for
  that mailbox, and Microsoft is phasing out SMTP login with plain passwords. If IT says it does not work, use Gmail or
  Brevo.

| Message (shown in Thai) | Fix |
|---|---|
| Cannot connect to the mail server (host:port) | Wrong host or port, or the network blocks that port (outside networks often cannot reach internal servers). |
| Cannot establish an encrypted connection | Port and `SMTP_SECURE` do not match (465 = `true`, 587/25 = `false`). |
| Server will not encrypt with STARTTLS | The server does not offer STARTTLS. If it uses port 465, set `SMTP_PORT=465`. If IT confirms STARTTLS is supported, something on the network is stripping it (possible interception); try another network. If it really is not supported, it cannot be used with this app. |
| The certificate of … failed verification | Company-issued certificate → put the certificate file in `SMTP_CA_FILE`. Still failing = the file did not issue this certificate, or it has expired. If the server uses a normal public certificate, someone may be intercepting the connection; do not send yet. |
| The server's certificate is not issued for … | `SMTP_HOST` must be the name in the certificate, for example `mail.company.com` instead of an IP (ask IT). |
| `SMTP_CA_FILE` cannot be read / is not a `.pem` certificate | Check the path. In Docker on Linux, also run `chmod 644` on the file (`EACCES` means the container's `node` user may not read it). The file must be text starting with `-----BEGIN CERTIFICATE-----` (if you got a binary `.cer`/`.crt`, ask IT to convert it to PEM). |
| Username or password rejected | Check `SMTP_USER` / `SMTP_PASS`; some servers need the full email address as username. |
| Will not relay outside the organisation | Log in, or ask IT to allow this machine to send externally. |
| Not allowed to send as … | `MAIL_FROM` must be an address this account may send as, usually the same as `SMTP_USER`. |

### Using Brevo (once, about 10 minutes)

[Brevo](https://www.brevo.com)'s free plan sends **300 emails a day**, needs no credit card and no domain of your own.
The app calls Brevo's API over https directly, so hosts that block SMTP ports are not a problem.

1. Sign up at brevo.com and verify the account as asked.
2. Verify a sender: **Senders, Domains & Dedicated IPs → Senders → Add a sender**, enter the address you will send
   from, and click the link in Brevo's confirmation email.
   - A company address is best, and verifying the domain too (the **Domains** tab, then add the DNS records shown)
     improves inbox placement. Free addresses such as @gmail.com work as a sender but are more likely to land in spam.
3. Create an API key: top-right menu → **SMTP & API → API Keys → Generate a new API key**. Copy the value starting
   with `xkeysib-` (an API key, not an SMTP key).
4. Put it in `.env` and run `npm start` (the old command-line form still works:
   `BREVO_API_KEY=... MAIL_FROM='...' npm start`).

   ```bash
   MAIL_PROVIDER=brevo
   BREVO_API_KEY=xkeysib-xxxxxxxx
   MAIL_FROM='Party Team <vote@company.com>'
   ```

   Keep the API key secret: anyone who has it can send email in your company's name. On hosts such as Railway or
   Render, set it in the environment variables page.
5. On the admin page press **"ส่งฉบับทดสอบ"** (send a test) to yourself first. The test email uses a sample code that
   cannot vote. Check it reaches the inbox, not spam, then send for real.

Every method: if sending fails, the admin page shows the reason. Problems that would make every email fail (wrong
password or API key, sender not allowed, quota used up, cannot reach the server) stop the whole batch at once; fix the
cause and press "ส่งอีกครั้งให้ที่ไม่สำเร็จ" (retry failed).

| Message | Fix |
|---|---|
| Brevo rejects the API key | Check `BREVO_API_KEY`. If **Authorized IPs** is on in Brevo, add the server machine's IP (or turn the restriction off). |
| Sender not verified | Finish step 2, and `MAIL_FROM` must match the verified address. |
| Quota used up | The free plan sends 300 a day. Wait for the next day and press "ส่งอีกครั้งให้ที่ไม่สำเร็จ" (retry failed), or buy a larger plan. Events over 300 people should start sending several days ahead. |
| The admin page says email is not set up, or a setting is incomplete (any method) | The message names the missing setting. Add it to `.env` and restart. If it still shows, check the console printed that it read settings from `.env`, and whether `MAIL_FROM` is malformed (there will be a warning). |

Addresses, names and send status are stored in `data/db.json` with everything else. If the server stops mid-send,
people not yet sent go back to "not sent", and the email being sent at that moment is marked "failed" (because it is
unknown whether it arrived); just send again.

## Putting it online later

The app is a long-running Node server that writes files, so it **does not work on serverless Vercel or Netlify**.
Options include a VPS, Railway, Render or Fly.io, with a persistent volume for `DATA_DIR`.

1. Set `ADMIN_PASSWORD`, point `DATA_DIR` at the persistent volume, and set `TRUST_PROXY=1` because these hosts
   terminate https in front (do not set `HTTPS_PORT`).
2. The start command is `npm start` (most hosts provide `PORT`).
3. Enter the real address, for example `https://vote.example.com`, in "ลิงก์ที่ QR พาไป" (link the QR opens) on the
   "ตั้งค่างาน" (event settings) tab. Cards printed before then must be reprinted, because their QR points at the old
   link; already emailed people can be resent from the email box.
4. Run **one instance only**: data lives in that process's memory.
5. If nginx is in front, turn off buffering for `/api/stream`, `/api/screen/stream` and `/api/admin/stream`, which are
   Server-Sent Events (the server already sends `X-Accel-Buffering: no`). If buffering stays on, pages still work but
   update every 2–3 seconds instead (see the next section).

### Live updates, and running behind a proxy or tunnel

The voter page, big screen and admin page load their first state with a plain request (`/api/state`,
`/api/screen/state`, `/api/admin/state`), so they always open, and then receive updates over a stream.
If the stream delivers nothing within 6 seconds (a proxy is holding it back), the page drops the stream so it does not
hold a connection open, and polls every ~3 seconds instead (the big screen every ~2 seconds). That device does not try
the stream again for 6 hours. Each stream message carries the server's clock (`now`), and each polled snapshot carries
it in the `X-Server-Now` header (the clock of that reply, not of the cached copy; the body stays the same, so an
unchanged snapshot is still a `304`), so countdowns are right on a phone whose clock is off. A poll that differs only
in the clock corrects it without redrawing the page (so a form being typed in is left alone), and the voter stream
sends nothing when only the clock moved.
If a stream that was working goes quiet for over 40 seconds, the page polls too, and retries the stream every 30
seconds.
A tab left hidden for 30 seconds closes its stream (over plain http a browser opens only 6 connections to one
server, and each open tab held one, so a few forgotten tabs made the next page wait); when the tab is shown again it
reads the state at once and opens the stream again. The big screen (`/screen`) and the registration desk (`/checkin`)
stay connected while hidden (detected from the page address; `liveStream(..., { alwaysOn: true })` does the same for
any page).

**Cloudflare Quick Tunnel** (`cloudflared tunnel --url ...`, giving a `*.trycloudflare.com` link) does not support SSE
and allows about 200 in-flight requests per tunnel.
When opened through a `trycloudflare.com` link, pages never open a stream and only poll, and the server does not hold
streams for requests arriving through that link (it sends the state once and closes).
Tested with 200 simulated phones keeping the page open, then scanning QR codes and voting at the same time through the
tunnel: every request succeeded (no 429).
Quick Tunnels have no uptime guarantee and the link changes on every run. For a real event, use a named tunnel or a
real domain.

### Why Server-Sent Events and polling, not WebSocket

If you fork this app, here is why it updates pages this way, so you can tell whether the reasons still hold for you.

- **Server-Sent Events (SSE) for live updates.** What must reach phones live travels one way: the server tells them
  a topic opened or closed, and tells the big screen and admin page that counts changed. SSE is plain HTTP that
  Express can serve without a library, browsers have `EventSource` built in, and it reconnects by itself when a phone
  switches between Wi-Fi and mobile data or wakes from a locked screen.
- **Votes stay ordinary `POST` requests.** A guest votes a few times per event and needs an answer each time ("saved"
  or "this topic is closed"). Keeping votes on normal routes means they go through the same session cookie, rate
  limits, cross-site request check and admin check that the security tests already cover (see
  [SECURITY.md](SECURITY.md)).
- **Polling as the fallback.** Some proxies, company networks and Cloudflare Quick Tunnels hold streams back. Any
  live channel can be blocked like this, so polling has to exist whichever one is used. Polling here is cheap: every
  device gets the same cached copy of the state, the server answers `304 Not Modified` when nothing changed, phones
  spread their requests with a random ±20% delay, and hidden tabs stop polling.
- **Why not WebSocket.** WebSocket is the better tool when data flows often in both directions, such as chat,
  multiplayer games or live cursors. This app has no such flow, and switching would mean:
  - another dependency (`ws` or `socket.io`) to keep patched;
  - rebuilding the session, rate-limit and admin checks for a second channel;
  - its own attack to defend against. Cross-Site WebSocket Hijacking: browsers apply no CORS check to WebSocket and
    send the user's cookies with it, so the server has to check `Origin` itself;
  - writing reconnect code by hand.

  Live updates would probably also work through a Quick Tunnel (not tested). That only matters while testing; on a
  real server with buffering turned off, SSE is just as fast. Both hold one open connection per device, so server
  load is similar at a few hundred phones.

Back up by copying the whole `data/` folder.

## License

MIT. See [LICENSE](LICENSE).

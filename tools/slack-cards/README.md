# Sending vote card pictures in Slack

Runbook for the event day. Written so a person or an AI assistant can follow it from the start without asking.

## 1. What it does and why

`send-cards.js` sends each staff member their own vote card picture in a private Slack message (a DM from the
company's Slack App). One card per person, never in a channel.

- The cards come from the admin page: "ดาวน์โหลดรูปบัตร (ZIP)" gives `card-001.png` … and `index.csv`
  (เลขที่, รหัส, ไฟล์, ใช้แล้ว, ลิงก์, ส่งออกเมื่อ). `index.csv` lists every card that is still valid (used ones marked
  ใช้แล้ว) and the time the server made the list. A card cancelled in the admin page ("ยกเลิกบัตรใบนี้") is missing from
  any list made after that, so **the tool only sends from a fresh list**: "ดาวน์โหลด index.csv ล่าสุด" on the admin
  page, no more than 30 minutes old.
- **Each picture is a vote right, and so is each card link.** Anyone holding it can vote with that card. The tool
  never posts to a channel. It refuses anything Slack hands back that is not a DM.
- It hands out unused cards in order and writes down who got which card in a log. That makes it safe to run again:
  people already sent are skipped, a failed person gets the same card on retry, no card goes to two people and nobody
  gets two cards.

## 2. Requirements

- **Node 18 or later** (`node -v`). No `npm install` is needed for this tool.
- **A Slack App** in the company workspace, made by someone allowed to install apps:
  1. https://api.slack.com/apps → Create New App → From scratch → pick the workspace.
  2. OAuth & Permissions → **Bot Token Scopes** → add exactly these:

     | Scope | Used for |
     |---|---|
     | `users:read` | finding a person |
     | `users:read.email` | finding a person by email (`users.lookupByEmail`) |
     | `im:write` | opening the DM with each person (`conversations.open`) |
     | `files:write` | uploading the card picture (`files.getUploadURLExternal`, `files.completeUploadExternal`) |
     | `chat:write` | the message that goes with the picture |

  3. **Install to Workspace** (or Reinstall after you change scopes). Copy the **Bot User OAuth Token** (`xoxb-…`).
     A user token (`xoxp-…`) is the wrong one: it would send as a person.
  4. Optional: App Home → turn on the Messages tab, so people see the DM under the app's name.
- **The real server's address is set before you export.** The QR and link on every card use the server's public
  address ("ลิงก์ที่ QR พาไป" on the admin page, or `PUBLIC_URL`). Export the ZIP from the real event server after
  setting it. A ZIP from a local demo or a laptop points to the wrong address, and those cards will not work.

## 3. Event-day steps

Commands are for macOS/Linux, run from the repository folder.

**a. Export the cards.** Admin page → settings → "รหัสโหวต": create enough codes (people + about 10%), then press
"ดาวน์โหลดรูปบัตร (ZIP)". Leave "รวมบัตรที่ใช้แล้ว" **unticked**.

**b. Put the ZIP in `tools/slack-cards/work/zip/` and unzip it into the work folder** (git and Docker ignore it; see `work/README.md`):

```bash
unzip -o tools/slack-cards/work/zip/บัตรโหวต-*.zip -d tools/slack-cards/work
ls tools/slack-cards/work | head     # index.csv, card-001.png, card-002.png …
```

Safari unzips downloads by itself: there is no .zip, only a folder `~/Downloads/บัตรโหวต-…ใบ`. Then copy from it instead:

```bash
cp ~/Downloads/บัตรโหวต-*ใบ/* tools/slack-cards/work/
```

If there is more than one ZIP in `work/zip/` or folder from earlier exports, delete the old ones first (or type the full name).

**c. Prepare `people.csv`** (UTF-8; Excel's "CSV UTF-8" is fine). One header row with a column `email`; `name` is
optional and is used in the message ("สวัสดีคุณ{name}"). One person per line, no duplicate emails.
An email-only list works (leave `name` empty or drop the column), but names help on the night: after you import
`sent-log.csv`, "ดูรายการบัตร…" in the admin page finds a card by the person's name, so a lost card is cancelled faster.

```csv
email,name
somchai@company.com,สมชาย
suda@company.com,สุดา
```

Save it as `tools/slack-cards/work/people.csv`. A template is in `tools/slack-cards/people.example.csv`:

```bash
cp tools/slack-cards/people.example.csv tools/slack-cards/work/people.csv   # then replace the example lines
```

**d. Give the token to the tool.** Copy the template into the work folder and paste the token after
`SLACK_BOT_TOKEN=` (no quotes). The file is ignored by git and Docker, is separate from the app's `.env`, and every
command below reads it with `--env-file` (Node 20.6 or later), so the token never shows on screen or in shell history.

```bash
cp tools/slack-cards/slack.env.example tools/slack-cards/work/slack.env && chmod 600 tools/slack-cards/work/slack.env
open -e tools/slack-cards/work/slack.env        # paste the token, save
```

(Older Node: run `read -s SLACK_BOT_TOKEN; export SLACK_BOT_TOKEN` in the terminal instead and leave out `--env-file=…`.)

**e. Dry run.** Checks the token, looks up every email in Slack, and prints the plan. Nothing is sent.

```bash
node --env-file=tools/slack-cards/work/slack.env tools/slack-cards/send-cards.js --cards tools/slack-cards/work --people tools/slack-cards/work/people.csv
```

**f. Read the plan.** On screen: how many will be sent, who is not found in Slack, which file each person gets, and a
sample of the message. The same plan is in `tools/slack-cards/work/sent-log.csv.plan.csv`. Fix `people.csv` (wrong emails)
and run the dry run again until it looks right.

**g. Send one test card to yourself:**

```bash
node --env-file=tools/slack-cards/work/slack.env tools/slack-cards/send-cards.js --cards tools/slack-cards/work --people tools/slack-cards/work/people.csv --test-to you@company.com
```

In Slack, open the DM from the app and check that:
- the picture opens and the message reads well (it starts with "[ทดสอบ]"),
- on a phone, the vote page → "ลงชื่อโหวต" → "ใช้รูปบัตรที่บันทึกไว้" reads the saved picture,
- the link in the message opens the vote page on the real server.

The test card is a real card, taken from the end of the free cards (with 5 cards the first test gets `card-005`,
the next person `card-004`). The log reserves it to that email, so it is never given to anyone else. If your email
is in `people.csv`, `--send` later sends you the same card for real and uses no extra card. If it is not, the card
stays yours. Run `--test-to` again and you get the same card, so no card is used up.

**h. Download the latest list, then send for real.** Right before sending, admin page → "รหัสโหวตและบัตร" →
"ดาวน์โหลด index.csv ล่าสุด" and put it over the old one (the pictures stay):

```bash
mv ~/Downloads/index.csv tools/slack-cards/work/index.csv
```

The tool refuses `--send` and `--test-to` with a list older than 30 minutes (or one without "ส่งออกเมื่อ", from before
this rule) and says so; `--allow-old-index` overrides it, only if you are sure no card was cancelled since. It asks
you to type the number of people, so run `--send` in a normal terminal window (not through a tool that cannot
type an answer); the dry run and `--test-to` ask nothing:

```bash
node --env-file=tools/slack-cards/work/slack.env tools/slack-cards/send-cards.js --cards tools/slack-cards/work --people tools/slack-cards/work/people.csv --send
```

It waits about one second between Slack requests: 3 paced requests per person plus the upload, and one lookup each
at the start, so about 4 seconds per person. 200 people take about 14 minutes. Keep the laptop awake.

**i. Check the summary and the log.** The line starting with `สรุป:` near the end says how many were sent, failed, not sent yet, or not found.
The exit code is 0 only if everyone on the list got their card. The log is `tools/slack-cards/work/sent-log.csv`.

**j. Re-run to retry.** Download the latest `index.csv` again (step h), then run the same `--send` command. People
already sent are skipped. Failed people get their same card (if it was used to join meanwhile, it is not sent again).
People added to `people.csv` get the next unused cards. Codes created after your ZIP need their pictures: press
"ดาวน์โหลดรูปบัตร (ZIP)" again and unzip over the same folder (numbers stay) before running.

**k. Import the log into the admin page.** Admin page → "นำเข้ารายชื่อผู้รับจาก Slack (sent-log.csv)…" → pick
`tools/slack-cards/work/sent-log.csv`. The browser reads it and stores only, per card, the name, email, status and time of the
person it went to; "ดูรายการบัตร…" then shows "ส่งให้" next to each card, and the cancel dialog says who holds it.
Import again after every send (each import replaces the last one).

**l. A card was cancelled (wrong person, lost, stolen).** Cancel it in the admin page first ("ยกเลิกบัตรใบเดียว…" or
"ยกเลิก…" in the card list). Then:

- *Sent to the wrong address:* fix `people.csv` (replace the wrong email with the right one, or delete the line).
  Download the latest `index.csv` (step h) and run `--send` with the same log. The right person gets the next free
  card. If the wrong address is still in `people.csv`, the dry run shows it as "(ใบใหม่ แทนใบที่ยกเลิก)": that person
  would get a new card too, so remove them if they should not.
- *The right person lost it, or it was stolen, and they want a new one in Slack:* download the latest `index.csv` and
  run `--send` with the same log. The tool sees their card is missing from the list, writes a `cancelled` line for it
  (the old number stays taken and is never given to anyone) and sends them the next free card. The dry run shows this
  first. Or simply give them a card at the registration desk.
- Import the log into the admin page again (step k).

## 4. Rules (ข้อบังคับ)

1. Never paste the token into a chat (including an AI assistant), git, or a command line. Keep it only in this
   terminal (`read -s SLACK_BOT_TOKEN; export SLACK_BOT_TOKEN`) or in `tools/slack-cards/work/slack.env`
   (`chmod 600`, step d). The tool refuses a token given on the command line.
2. Never commit or share the cards, `people.csv`, the log, the plan or `slack.env`. They hold codes, card links,
   emails and the token. Keep them only in `tools/slack-cards/work/`, which git and Docker ignore (or in a folder
   outside the repository). Never `git add -f` anything from it.
3. Never send cards to a channel or a group DM. The tool only sends to one person's DM. Do not forward the pictures by
   hand.
4. Always do the dry run and `--test-to` yourself before `--send`.
5. Never export a ZIP with "รวมบัตรที่ใช้แล้ว" ticked for sending. Used cards belong to someone already.
6. Do not hand out the same codes another way. Cards sent in Slack must not also be printed or handed out on paper.
   Desk and emailed codes are separate and never in the ZIP.
7. Keep the same cards folder and log for every run. Card numbers stay the same in a newer ZIP and are never reused,
   so if you need more cards, unzip the new ZIP **over the same folder**, or pass the old log with `--log`. Without
   the log, the tool cannot tell which cards were already given. Always put the latest `index.csv` in the folder right
   before sending; never edit it by hand.
8. Keep the log until after the event. It is the only record of who holds which card.
9. After the event, empty `tools/slack-cards/work/` (cards, ZIP, `people.csv`, log, plan, `slack.env`); keep only
   `README.md` and `zip/.gitkeep`. Empty it too (cards, ZIP, `index.csv`, `sent-log.csv`, plan) after "เริ่มใหม่ทั้งหมด"
   on the admin page, before making new cards: that button starts card numbers again at 001, so an old `sent-log.csv`
   would skip people and clash with the new numbers.
10. If a card went to the wrong person, or is lost or stolen, cancel that one card in the admin page
    ("ยกเลิกบัตรใบเดียว…": its code and QR stop working at once, anyone who joined with it is signed out and its votes
    are removed), then follow step l. Do not delete all codes for this, and never send the cancelled picture again.
    The right person gets a new card in Slack (step l) or from the registration desk (a desk ticket at `/checkin`;
    desk codes are separate).
11. An AI assistant must ask the owner before any real `--send` (and before `--test-to` to anyone other than the
    owner). It must not create, read, print, change or store the token, and must not change the app's scopes.

## 5. Troubleshooting

| What you see | Meaning | What to do |
|---|---|---|
| `invalid_auth`, `not_authed`, `token_revoked` | The token is wrong, revoked, or not a bot token | Copy the Bot User OAuth Token (`xoxb-…`) again from OAuth & Permissions; `read -s` it again |
| `missing_scope` + a scope name (e.g. `files:write`) | The app lacks that scope | Add it under Bot Token Scopes, press Reinstall to Workspace, copy the token again (it can change), run again |
| `ไม่พบอีเมลนี้ใน Slack (users_not_found)` | The email is not a Slack account in this workspace, is spelled differently, or belongs to a guest the app cannot see | Check the email in the person's Slack profile, fix `people.csv`, run again; or send them to the registration desk for a card |
| `บัตรไม่พอ … ขาด N ใบ` | Fewer unused cards than people | Admin page: create at least N more codes, export the ZIP again (numbering stays), unzip over the same folder, run again |
| `Slack ให้รอ N วินาที` / `ratelimited` | Slack is slowing the tool down | Nothing: it waits and retries. If it gives up, run the same command again later |
| A person says they did not get it | | Find their email in the log: `sent` means Slack accepted it. Ask them to check the DM from the app (search the app's name). `failed`/`pending`: run `--send` again. Not in the log: they are not in `people.csv` or were not found |
| `ถือบัตรเลขที่ N อยู่แล้ว … ไม่มีใน index.csv นี้` | An old `index.csv` (no ส่งออกเมื่อ) does not list this person's card | Download the latest `index.csv` (step h); a fresh list tells a cancelled card from a used one |
| `index.csv ส่งออกเมื่อ … อาจยังมีบัตรที่ยกเลิกไปแล้ว` | The list is older than 30 minutes, or has no export time | Download the latest `index.csv` (step h) and run again |
| `บัตรเลขที่ N ของ … ยกเลิกแล้ว/ไม่อยู่ในรายการล่าสุด` | That card was cancelled in the admin page | Nothing: the person gets the next free card (step l). If they should not, remove them from `people.csv` first |
| `ไม่พบไฟล์ card-NNN.png ในโฟลเดอร์บัตร` | The latest `index.csv` lists a card made after your ZIP, so its picture is not in the folder | Admin page: "ดาวน์โหลดรูปบัตร (ZIP)" again, unzip over the same folder (numbering stays), run the same command again. Nothing was sent before this check |
| `บัตรใบเดิมใช้เข้าโหวตแล้ว ไม่ส่งซ้ำ` | A person whose send failed already joined with that card | Nothing to do; ask them if they need help |
| The picture will not read on a phone | Camera or picture problem | Tap the link in the message, or type the code shown on the card on the vote page |

## 6. Files the tool reads and writes

| File | Written when | Holds |
|---|---|---|
| `<cards>/index.csv`, `<cards>/card-*.png` | never written (read only) | the exported cards; `index.csv` is replaced by the latest one before each send |
| `<cards>/sent-log.csv` (or `--log <file>`) | `--test-to` and `--send`, one line before and one after each person, saved to disk at once | email, name, เลขที่, รหัส, ไฟล์, status, time (Thai time), error |
| `<log>.plan.csv` (default `<cards>/sent-log.csv.plan.csv`) | the dry run (replaced each time) | the plan: who gets which card, who was not found |

Log status: `pending` (sending started; if the run stopped there, the card stays that person's and is sent again),
`sent`, `failed` (same card next time), `test` (the `--test-to` card, reserved to that email), `not_found` (no card
taken), `cancelled` (that card was cancelled in the admin page; its number stays taken, the person may get a new
card). Files are created readable by your user only. The token is never written anywhere.

## Options

| Option | |
|---|---|
| `--cards <folder>` | the unzipped ZIP (required) |
| `--people <csv>` | the list of people (required) |
| `--log <csv>` | log file (default `<cards>/sent-log.csv`) |
| `--test-to <email>` | send one test card to this address |
| `--send` | send for real (asks you to type the number of people) |
| `--yes` | skip the typed confirmation (for scripts; avoid on the day) |
| `--allow-old-index` | send from an `index.csv` older than 30 minutes or without an export time (not recommended: a card cancelled since is still in it) |
| `--message-file <txt>` | your own message; `{name}`, `{code}`, `{link}` are filled in. A line whose placeholder has no value (no name, no link) is left out |
| `--no-link` | leave the card link out of the message (the picture only) |

Environment: `SLACK_BOT_TOKEN` (required), `SLACK_API_BASE` (default `https://slack.com/api`; tests point it at a
stand-in on `127.0.0.1`; anything else must be https), `SLACK_PACE_MS` (pause between Slack calls, default 1000).

Default message (in Slack, Thai):

```
สวัสดีคุณ{name}
นี่คือบัตรโหวตงานปาร์ตี้ของคุณ คนละ 1 ใบ โปรดอย่าส่งต่อหรือโพสต์ในกลุ่ม
วิธีใช้: บันทึกรูปนี้ไว้ แล้วเปิดลิงก์งาน กด “ลงชื่อโหวต” → “ใช้รูปบัตรที่บันทึกไว้” แล้วเลือกรูปนี้
หรือกดลิงก์นี้เพื่อเข้าโหวตทันที: {link}
ติดปัญหา แจ้งที่จุดลงทะเบียน
```

Tested by `node scripts/smoke-test.js` (`slackCardsChecks`) against a stand-in Slack API on this machine.

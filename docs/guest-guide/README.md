# Guest guide (infographic)

A two-page A4 handout (printed double-sided) that shows guests how to take part, in Thai:

- **Page 1 · เข้าร่วมโหวต** — the vote card arrives as a picture in a Slack DM (one per person; made with the admin's
  "ดาวน์โหลดรูปบัตร (ZIP)"), save it, scan the corner QR, press "ลงชื่อโหวต" and "ใช้รูปบัตรที่บันทึกไว้", give name and
  department once, vote and change your mind until the topic closes, cheer during the intros and watch Live Score.
- **Page 2 · ส่งประกวดชุด** — open the landing page, pick a topic, take or choose a photo, fill in name /
  department / concept, send, then check the status and edit until voting closes; plus the photo booth and tips.

It never says where pictures are copied (no Google Drive wording for guests).

| File | What it is |
|---|---|
| `guest-guide.pdf` | Print file: 2 A4 pages, backgrounds on. Print at 100% (no "fit to page"), double-sided. |
| `page-1.png`, `page-2.png` | The two pages as images (1240 × 1754) for chat groups or screens. |
| `index.html` + `assets/` | Source. Open in a browser to view; print from Chrome with "Background graphics" on to make a new PDF. |
| `assets/event-qr.svg` | QR for `https://beneat-contest-vote.beneat-test.com/` (the landing page). |
| `assets/img/maid.png`, `maid.svg` | The housekeeper mascot (original cartoon; the PNG is what the page uses, the SVG is the editable source). |
| `assets/shots/` | Real screenshots of the app (390 × 844 phone, sample data, QR codes blurred). `card-sample.png` is the card picture from the ZIP export, drawn with the real event link and a made-up code. |
| `assets/fonts/` | Mitr, Anuphan and Fredoka (SIL Open Font License, see `OFL.txt` and `ANUPHAN-LICENSE.txt`). |

## Updating

- **Different event link:** make a new QR for the landing page URL (for example with the project's `qrcode`
  package: `require('qrcode').toString(url, { type: 'svg', errorCorrectionLevel: 'Q', margin: 1 })`), save it as
  `assets/event-qr.svg`, then print a new PDF. Scan the printed page once before copying it.
- **UI changes:** replace the matching screenshot in `assets/shots/` (same file name, phone size 390 × 844 at 2×)
  so the guide keeps matching what guests see; check that button names in the text still match the app.
- Problems go to the registration point ("แจ้งที่จุดลงทะเบียน"); cards are not handed out there.
- Before printing, check both pages fit (nothing cut off at the bottom) in Chrome's print preview.

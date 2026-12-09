# Work folder for sending cards (ignored by git and Docker)

Everything you put here stays on this computer: git ignores this folder (except this README and `zip/.gitkeep`) and
Docker never copies it. It holds vote rights (card pictures, links) and personal data (emails), so **delete its
contents after the event**.

| Put here | What it is |
|---|---|
| `slack.env` | The Slack bot token (copy of `../slack.env.example`, token after `SLACK_BOT_TOKEN=`) |
| `zip/` | The "บัตรโหวต-….zip" downloaded from the admin page |
| `card-*.png`, `index.csv` | The ZIP unzipped here (download a fresh `index.csv` right before each send) |
| `people.csv` | Who gets a card (`email`, `name`); start from `../people.example.csv` |
| `sent-log.csv`, `*.plan.csv` | Written by the tool |

Run from the repository root:

```bash
node --env-file=tools/slack-cards/work/slack.env tools/slack-cards/send-cards.js --cards tools/slack-cards/work --people tools/slack-cards/work/people.csv
```

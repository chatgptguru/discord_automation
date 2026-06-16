# Discord Reply Automation Bot

AI-powered Discord reply bot that helps community members with technical problems. Uses [Stagehand](https://stagehand.dev) (browser automation) + Claude (classification + reply generation). Sends 15–25 human-like replies per day at random times, Monday–Friday only.

## Architecture

```
src/
├── index.ts        — Main daemon (scheduler loop)
├── types.ts        — Shared TypeScript interfaces
├── config.ts       — All config read from .env
├── state.ts        — Persists daily counts + replied IDs to state.json
├── scheduler.ts    — Generates a random daily schedule, checks if now is a send slot
├── discord.ts      — Stagehand browser automation: login, scan channels, post reply
├── classifier.ts   — Claude Haiku: classifies which messages need a reply
└── generator.ts    — Claude Sonnet: generates a natural helpful reply
```

## How it works

1. **At startup** — generates a random daily schedule (15–25 times, spread across 9 AM–6 PM with ≥15 min gaps)
2. **Every 5 minutes** — checks if the current time matches the next scheduled slot
3. **On a slot hit** — launches a browser, logs in to Discord, scans all configured channels
4. **Classification** — Claude Haiku filters messages down to genuine technical problems (≥72% confidence)
5. **Reply** — Claude Sonnet writes a concise, varied, human-sounding reply
6. **Post** — Stagehand hovers over the message, clicks Reply, types, and sends
7. **State** — records the message ID so it's never replied to twice

## Setup

### 1. Copy env file

```bash
cp .env.example .env
```

Fill in:

| Variable | Description |
|---|---|
| `DISCORD_EMAIL` | Your Discord login email |
| `DISCORD_PASSWORD` | Your Discord password |
| `DISCORD_CHANNEL_URLS` | Comma-separated channel URLs to monitor |
| `ANTHROPIC_API_KEY` | Your Anthropic API key |
| `BROWSERBASE_API_KEY` | *(optional)* Browserbase cloud key |
| `BROWSERBASE_PROJECT_ID` | *(optional)* Browserbase project ID |

Discord channel URL format: `https://discord.com/channels/{serverId}/{channelId}`

### 2. Install

```bash
npm install
```

### 3. Run

```bash
npm start
```

On first launch with `env: LOCAL`, a visible Chrome window opens so you can handle any 2FA or CAPTCHA manually. The session persists in memory for the process lifetime.

### Using Browserbase (cloud browser)

Set both `BROWSERBASE_API_KEY` and `BROWSERBASE_PROJECT_ID`. The bot will automatically switch to cloud mode with captcha auto-solving and stealth enabled.

## Scheduling knobs

All tuneable in `.env`:

```
SCHEDULE_MIN_PER_DAY=15
SCHEDULE_MAX_PER_DAY=25
SCHEDULE_START_HOUR=9
SCHEDULE_END_HOUR=18
SCHEDULE_MIN_GAP_MINUTES=15
```

## State file

`state.json` is written to the project root and resets each day. It tracks:
- Today's random target message count
- Pre-planned send times
- How many have been sent
- Which message IDs have been replied to (so no duplicates)

Delete it to force a fresh schedule.

---
name: ccclub
description: Check the user's coding-agent leaderboard — token usage, cost, and rank among friends across Claude Code, Codex, OpenCode, Amp, Grok, Pi, Gemini CLI, and Antigravity (plus Cursor, if the user opted in). Use when the user asks how many tokens they burned, what their AI spend is, where they rank in their group, or wants to set up / join a ccclub leaderboard.
---

# ccclub — coding-agent leaderboard among friends

ccclub reads local coding-agent usage logs, aggregates them into anonymous
30-minute token/cost summaries (no prompts, no code, no file paths), and
uploads only those counters to a group leaderboard the user shares with
friends.

## Check rank and spend (most common request)

Run:

```bash
ccclub --json
```

Output shape:

```json
{
  "period": "daily",
  "groups": [{
    "group": { "name": "...", "code": "ABC123", "memberCount": 67 },
    "start": "...", "end": "...",
    "rankings": [{
      "rank": 11, "displayName": "...", "costUSD": 19.02,
      "totalTokens": 47100000, "models": ["..."], "agents": ["claude"],
      "chatCount": 27
    }]
  }]
}
```

Time windows: `ccclub --json -d 1` (yesterday), `-d 7`, `-d 30`, `-d all`.
The user's own row: match `displayName` against their name, or compare all
rows. Costs are USD. `groups` contains one entry per group the user joined.

If `ccclub` is not on PATH, the user hasn't set it up — see Setup below.
If it prints "Not initialized", run setup too.

## Setup (first time)

Ask the user which display name to use (everyone in the group sees it), then
pass it, so there is no prompt to answer:

- Create a group: `npx --yes ccclub init --name "<display name>"`
- Join a friend's group: `npx --yes ccclub join <6-LETTER-CODE> --name "<display name>"`
- Both install background sync automatically; nothing else to configure.
- A non-zero exit code means something did not work; the message says what. Running the same command again is safe.

## Other commands

- `ccclub statusline on|off` — Claude Code statusline (model · 5h/7d limits · rank)
- `ccclub show-data` — audit exactly what gets uploaded (privacy check)
- `ccclub sync` — force an immediate sync
- `ccclub sources` — which agents are collected; `sources enable|disable <name>`
- `ccclub doctor` — check why usage is not syncing, and how to fix it
- `ccclub uninstall` — stop auto-sync: remove the background job, the hook, and the statusline

Everything is read from local log files, except Cursor: it writes no local
usage logs, so it is off by default and only collected after the user runs
`ccclub sources enable cursor`, which lets ccclub read the Cursor token from
the macOS Keychain and fetch usage from Cursor's dashboard API. Never suggest
enabling it without saying that.

The leaderboard counts coding agents only; personal-assistant usage (e.g.
OpenClaw) is excluded from rankings server-side.
- Group dashboard (shareable URL): `https://ccclub.dev/g/<CODE>`

## HTTP fallback (no CLI needed, read-only)

```
GET https://ccclub.dev/api/rank/{groupCode}?period=daily&tz={utcOffsetMinutes}
```

periods: daily | yesterday | weekly | monthly | all-time. Full API notes:
https://ccclub.dev/llms.txt

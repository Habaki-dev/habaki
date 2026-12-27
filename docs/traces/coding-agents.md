---
title: Coding agent sessions
description: Report on local Claude Code, Codex, Cursor and other coding agent sessions. This is separate from checking your own agent.
order: 10
---

# Coding agent sessions

Habaki can also read the session files that coding agents keep on your computer, and report on cost, repeated calls, large tool output and risky commands. This is separate from checking your own agent in CI: a coding session rarely has the lookup and action that a rule needs.

It reads your session files and never changes them. Nothing leaves your computer.

## See what it finds

```bash
habaki doctor
```

This lists the agents it looks for and how many recent sessions each one has:

| Agent | Option for one agent |
| --- | --- |
| Claude Code | `--claude-code` |
| Codex | `--codex` |
| Cursor | `--cursor` |
| Gemini CLI | `--gemini-cli` |
| OpenCode | `--opencode` |
| Factory Droid | `--factory-droid` |
| Antigravity | `--antigravity` |

## Make a report

<!-- not run: reads your own coding agent sessions -->
```bash
habaki scan --claude-code --since 7d --html report.html
```

Without an agent option, `habaki scan` reads all of them, over the last 14 days. If an agent keeps its sessions somewhere else, add `--sessions-dir` with that folder.

To try the report on bundled sample sessions, without reading yours:

```bash
habaki demo --out demo.json --html demo.html
```

Open `demo.html` in a browser.

## Before you share a report

The report leaves out prompts, file contents and commands, but it does name your tools. Read it before you send it to anyone. Session files on their own are private: they can hold source code, prompts and secrets.

We tested the readers with invented session files in each agent's format. These formats change without notice. If `habaki doctor` finds an agent but reports no sessions, tell us its version.

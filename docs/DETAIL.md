# Supervise loop

One agent writes; a different agent tries the result as real users and reports back to you.

## The two roles

- **Worker** — the only agent that writes. It gets your build brief plus the previous round's merged suggestions and implements or revises. It also appends a one-line progress note to `PROGRESS.md` every few steps.
- **Judges** — one to three parallel reviewer sub-agents. Your brief is split into distinct user roles, and each judge acts as exactly one of them: really opens, runs, and judges the deliverable. They never edit anything.
- **Merge** — a final reviewer pass that dedupes their findings, drops unsupported claims, resolves severity conflicts, and ranks the merged list.

A round ends without blocking findings → `APPROVED`. Still blocking → the worker gets those suggestions verbatim and another round starts, up to the cap.

## Using it

Type the build task in the main composer. Click **监管** at the bottom-right of the composer row; a panel opens above the composer card where you write the reviewer brief (which users to act as, what they care about). Press **运行** and the loop starts with your composer text as the goal and the panel text as the reviewer brief. The brief is remembered per session.

The panel lives in the composer card's overlay anchor, so it also opens in a brand-new conversation, before the first message is sent.

The feature is opt-in per conversation: a chat where you never touch the button never runs the loop.

## What comes back

- Per-persona attempts, friction, and whether each one got through.
- Suggestions sorted `必须修` / `应该修` / `可选`, each with what to change and the evidence observed.
- 2–4 overall improvement directions.
- Files under `.supervise-loop/<timestamp>-<slug>/`: `REPORT.md`, `STATE.md`, `MEMORY.md`.

## Parameters

| Parameter | Meaning |
|---|---|
| `goal` | The build brief for the worker. Required. |
| `supervisor` | The reviewer brief: which users should test the result, what they care about. Omitted → a plain first-time-user review. |
| `maxRounds` | 1–6, default 3. Each round costs 2–5 subagents (worker + planner + up to 3 judges + merge). |
| `progressEvery` | The worker writes a progress line to `PROGRESS.md` about every N tool steps; default 10. |

## When it stops

The first of these wins:

- no blocking finding → `APPROVED`;
- the round cap (1–6, default 3) → `MAX_ROUNDS_REACHED`;
- the same blocking findings two rounds running, or a worker that changed no file twice → `STUCK`;
- one subagent exceeding 20 minutes, or 40 minutes of total run time → the run stops; if no supervisor pass completed, a final review runs against the files already on disk.

The returned text tells the calling agent not to call the tool again, so a still-blocking report reaches you instead of being re-run.

## Limitations

- The supervisor only reads and runs the deliverable; it cannot fix anything. Every fix is the worker's next round.
- No checkpoint restore: a regression is corrected by the next worker round, not by reverting files.
- Review quality tracks the brief. A vague brief yields a vague review.

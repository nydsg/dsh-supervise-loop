# dsh-supervise-loop

A DeepSeek Harness bundle for supervised building: **one agent writes, a different agent tries the result as real users, and you get the suggestions.**

- The **worker** is the only agent that writes. It works from your brief plus the supervisor's previous suggestions.
- The **supervisor** never edits anything. It reads, runs, and clicks through the deliverable as the end users you describe, then reports friction and prioritized fixes back to you.
- Used per conversation: the entry point is a button in the composer, so a chat that does not need supervision never pays for it.

## Install

```bash
dsh plugin add dsh-supervise-loop
```

Or install straight from the repository:

```bash
dsh plugin add github:nydsg/dsh-supervise-loop
```

Restart DSH (or refresh the page) after installing so the Host half loads. The plugin needs DSH 0.2.1 or newer.

To remove it:

```bash
dsh plugin remove dsh-supervise-loop
```

## Cost and risk — read before installing

This plugin runs **multiple sub-agents per round**, so it is far more expensive than an ordinary chat turn:

| What it does | What it costs |
|---|---|
| Every round starts a worker, a role planner, 1–3 reviewers, and a merge step | 2–5 sub-agent runs per round |
| Default is 3 rounds | up to ~15 sub-agent runs for one `supervise_loop` call |
| A reviewer with screen tools takes a screenshot per action | each screenshot is thousands of tokens |

Measured on a small UI-review task (3 required questions, `reviewEffort: standard`): about **8 minutes** and 3–5 sub-agents. A task with 8 review questions took **114 minutes** before the effort guardrails existed — `reviewEffort` is what keeps that from happening, and it is worth setting deliberately.

**What it reads and where data goes:** the worker and reviewers read and run files in the conversation's working directory. Everything runs through your configured LLM provider — the plugin itself sends nothing anywhere else, and writes nothing outside `.supervise-loop/<run>/` in that directory plus whatever the worker builds.

**Reviewers can touch your screen.** When screen-control tools are present, reviewers may screenshot, click, and type. The bundle denies destructive tool calls (`delete`, `uninstall`, `shutdown`, `send_mail`, `purchase`, …) and serializes reviewers when pointer control exists, so that two of them never fight over one mouse. This is a guard, not a sandbox: treat a screen-capable reviewer as an agent acting on your real desktop.

**Turn it off** in the Plugin Manager; nothing else changes. Runs already on disk stay in `.supervise-loop/` and can be deleted at any time.

## Parameters

| Parameter | Meaning |
|---|---|
| `goal` (required) | The build brief, handed to the worker verbatim |
| `supervisor` | The reviewer brief: which end users test the result and what they care about. Split into up to 3 judges |
| `maxRounds` | Build→review rounds, 1–6 (default 3) |
| `progressEvery` | The worker appends a progress note about every N tool steps (default 10) |
| `questions` | **Questions the reviewers must answer one by one.** Each becomes its own item (`Q1`, `Q2`, …). The loop checks in code that every one carries an answer and blocks otherwise, so a reviewer cannot substitute its own report structure |
| `subject` | **What the reviewers must evaluate**, e.g. "index.html rendered as screenshot.png — the page itself". Recommended whenever the worker also writes a report: without it, reviewers often review the report instead of the product |
| `reviewEffort` | How hard reviewers dig: `fast` (shortest path, no measurement), `standard` (default — measure only what changes the verdict), `deep` (scripts, pixel measurement). Quality first; see "Reviewer effort" |
| `serializeJudges` | Run reviewers one after another. Defaults to automatic when **pointer-control** tools (click, type, drag) are present — screenshot-only reviewers stay parallel |

### Why `questions` exists

Asked for "six specific answers", a reviewer will happily hand back its own eight-dimension scorecard instead. The tool does not trust the prompt to prevent that: `questions` are numbered, passed to every judge and to the merge step, and the run is judged **blocking** while any answer is missing. A run whose reviewers ignored the list cannot end in `APPROVED`.

### Why `subject` exists

The failure that motivated it: the worker wrote `review.md`, then the reviewers reviewed *that report* instead of the page it described, leaving every required question unanswered. `subject` names the product so the reviewers evaluate the right thing. Without it, the tool still warns every judge that `review.md`/`REPORT.md` files are documentation, not deliverables.

## Reviewer effort

`reviewEffort` sets how hard the reviewers dig, with `standard` as the default:

| Effort | Behaviour |
|---|---|
| `fast` | Direct observation, shortest path, no self-written scripts, no re-verification |
| `standard` | Observe directly; measure only what would change the blocking verdict; no repeated verification |
| `deep` | Scripts, pixel measurement, multi-run comparisons — for when two reviewers disagree on a fact |

Every effort level also enforces **evidence provenance**, which costs nothing and fixes a real defect: a number derived from CSS values was once written as if it had been measured, and source-code findings were mixed into "what I saw on screen". Reviewers must label every number's source (seen / measured / derived from code), write derived values as "约/估算" rather than "实测", and mark code-derived conclusions with "查源码可知". The merge step re-checks this.

## Screen control and reviewer safety

A reviewer that can drive the real screen is far more useful — it can hover, type, resize, and walk a whole flow instead of judging one screenshot. It is also far more dangerous, so three things are enforced rather than requested:

| Concern | Enforced how |
|---|---|
| Reviewers must not edit the deliverable | A `tools.guard()` denies `write`, `edit`, `apply_patch` and similar for the reviewer's own agent id. The prompt says it; the guard is what makes it true |
| Parallel reviewers would fight over one pointer | **Pointer-control** tools (click, type, drag, keypress) are detected and reviewers are serialized. Screenshot/snapshot-only reviewers are **not** serialized — they contend for nothing, so parallel stays the default. Override with `serializeJudges` |
| A reviewer could delete or send something real | `launch_app`, `uninstall`, `shutdown`, `delete`, `send_mail`, `purchase` and similar are denied by the same guard, and the prompt asks for the background desktop, the working directory only, and no irreversibility |

Detected tools are listed in the report header, so you can see which mode the run used.

## Use it

1. Type the build task in the main composer — that text goes to the **worker**.
2. Click **监管** at the bottom-right of the composer.
3. In the panel, write the reviewer brief: which users should test the result and what they care about. It is saved in the browser per session.
4. Click **运行**. The composer text becomes `goal`, the panel text becomes `supervisor`, and the loop starts.

## What a run does

| Step | Who | What |
|---|---|---|
| Work | worker subagent (fresh context) | Implements from the goal plus the previous round's suggestions; appends a one-line progress note to `PROGRESS.md` every `progressEvery` tool steps |
| Split | judge planner | Turns your reviewer brief into 1–3 distinct user roles |
| Review | up to 3 judge subagents, in parallel | Each acts as **one** user, really opens/runs the result, and reports what it hit |
| Merge | aggregation agent | Dedupes findings, drops unsupported ones, resolves severity conflicts, ranks the list |
| Decide | plugin | Any `blocking` finding → another round with the merged list. No blocking → done |

Each round costs 2–5 subagents (worker + planner + judges + merge). Default cap is 3 rounds, maximum 6.

## Progress while it runs

The worker writes `PROGRESS.md` in the run directory every few steps — 正在做 / 已完成 / 接下来 / 卡点 — and the tool returns the tail of it, so a long round is not a black box. Set the cadence with `progressEvery` (default 10 steps).

## Output

The tool returns, and also writes to `.supervise-loop/<timestamp>-<slug>/`:

- every persona's attempt and friction,
- suggestions tagged `必须修` / `应该修` / `可选`, each with what to change and the evidence seen,
- 2–4 overall improvement directions,
- `REPORT.md`, `STATE.md`, `MEMORY.md` for later reading.

## Terminal states

| State | Meaning |
|---|---|
| `APPROVED` | The supervisor found no blocking problem; suggestions are still returned |
| `MAX_ROUNDS_REACHED` | Cap hit with blocking issues left; the last full review is returned |
| `STUCK` | Not used yet — reserved for a worker/supervisor that keeps failing to return |

## Verified

2026-11-28 — goal "create `hello.md` with a greeting and instructions on how to view it", reviewer brief naming a first-time user and a colleague who wants to reuse it, 1 round:

- The supervisor opened the file with Notepad, read it in PowerShell 5.1, tried `code`, and checked the registry association for `.md`;
- it reported three `should` and three `nice` findings with evidence (four hard-coded absolute paths, preview-vs-raw mismatch in the checklist, double-click opening a third-party editor);
- terminal state `APPROVED`, no blocking issue.

Earlier iterations of this plugin (a rubric/critic loop and a right-sidebar panel) were replaced by this design.

## Layout

| File | Purpose |
|---|---|
| `index.js` | Host half: the `supervise_loop` tool, worker/supervisor dispatch, report writing |
| `client.js` | Browser half: the 监管 button in the composer row and its brief panel, floating above the composer card |
| `cordis.patch.yml`, `package.json` | Bundle patch and manifest (`dsh.bundle.patch`, `dsh.client`) |
| `locale/*.json`, `docs/DETAIL.md`, `icon.svg` | Plugin Manager metadata |

## When it stops

The run always ends, on the first of:

| Guard | Behaviour |
|---|---|
| No blocking finding | `APPROVED` — returns the suggestions anyway |
| Round cap | `MAX_ROUNDS_REACHED` (default 3, max 6) |
| Same blocking findings twice in a row | `STUCK` — the worker is not moving, so looping again would just repeat |
| The blocking count does not shrink between two rounds (wording-independent) | `STUCK` — catches a supervisor that rephrases the same issue |
| Worker changed no file for two rounds | `STUCK` |
| One subagent exceeds 20 minutes | That call is aborted. For the **worker**, a directory snapshot tells "wrote nothing" from "finished but never reported": if files landed, the run continues to review them instead of failing |
| 40 minutes of total run time | No new round starts |
| No supervisor pass ever completed | A final review pass runs against the current files, so the report is never empty — and it answers the required questions, so a timeout does not leave the report blank |

The result text also tells the calling agent not to invoke the tool a second time, so a "still blocking" report is handed to you instead of being re-run.

## Known limits

- Only the `spawn` in-process subagent provider is used; worker and supervisor are one level deep.
- Nothing restores files from a checkpoint: a bad round is fixed by the next worker round, not by reverting.
- The supervisor's quality depends on the brief you write. A vague brief produces a vague review.
- **Subjective goals need concrete criteria.** "Make it minimal" yields an opinion; "how many distinct elements are on screen?" yields a number. Put the criteria in `questions`.
- A reviewer that fails silently loses its vote: the round continues with the survivors, and the report shows only the personas that returned.
- Screen-control reviews cost far more than file reviews — every action is a screenshot, and a screenshot is thousands of tokens.
- Reviewer file guards cover the tools this bundle knows by name; a reviewer can still write a temp file via a generic shell tool (e.g. cropping a screenshot to zoom in). This is usually benign test scaffolding, not product tampering, but it means "read-only" is enforced for the named write tools, not for arbitrary shell commands.
- **Image review needs an image-capable model.** If the model cannot read images, `read_image` fails and reviewers fall back to source code plus live browser rendering — which still verifies structure and interaction, but loses the visual layer (spacing, colour feel, hierarchy).

## Development

```bash
node test-timeout-fallback.mjs
```

An offline harness with nine scenarios that never touches a real model: worker timeout, every reviewer failing, parallel merge, a blocked user whose merge says "approved", a failed reviewer shifting the wrong persona name, unanswered required questions, automatic serialization, parallel mode, and reviewer write denial. Each scenario also renders the tool output, because a crash in the model-facing render fails the whole call even when the run itself succeeded.


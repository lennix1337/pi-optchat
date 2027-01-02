![pi-optchat: an always-on engineering agent that remembers everything](docs/hero.svg)

# pi-optchat

### Ship review

`ship` is a program in Blood, in [`ship/`](ship), with three more names: `local-verify`, `revisor-day` and `change-manifest`. `bash ship/install.sh` builds it, proves it in throwaway repositories (`ship/prova.mjs`) and puts it in `~/.local/bin`; run it again after a change to `ship/` or to the assistant's rules for secrets and personal data, which it shares.

`ship --dry-run -m "subject" -b "description" path` scans the proposed staged diff and prints the plan without calling a model or changing the checkout or its index. Add `--review-model` and provide a local description to run the real reviewer on the complete proposed diff without contacting GitHub. This mode runs the project's `npm run check` when available and refuses if the Git status or index hash changes; it does not undo the script's writes. The local receipt proves only the exit code of `npm run check`; types and lint are left to CI, so the reviewer asks for no receipt of them. Normal shipping scans the patches and messages of already committed changes too and refuses binary patches it cannot review. If a hook rewrites the reviewed commit message, ship refuses before pushing and leaves the commit local for correction. `--pr N` reviews the PR diff and each intermediate patch and message; it refuses if GitHub cannot provide the full history as text patches or if the head, title or description changes during review. Credential checks also scan the raw PR description, including any previously generated Revisor section. The deterministic checks see the full patches; model input is size-limited.

For `--pr N`, an empty commit patch is accepted only if GitHub confirms the same commit SHA has no changed files. A binary marker in the combined PR diff also blocks review and cancels queued auto-merge.

A blocker refuses the operation (`2`) and is reserved for concrete behavior breaks, leaked credentials or personal data, or weakened tests or gates. Requested changes appear under **Revisor** in the PR, which remains open and watched without auto-merge (`3`). If auto-merge was already enabled, a blocker, request for changes, unavailable reviewer, or failure to read the remote diff or history cancels it and reports the confirmed cancellation. Minor findings are advisory. Sensitive paths are omitted from all rendered findings. Sensitive model findings are replaced with a fixed notice; a blocker for sensitive content needs no file or line. A verdict inconsistent with the findings requests changes rather than allowing auto-merge. A new PR without `--title` uses the reviewed commit subject; if it has no subject, ship refuses. When reusing an open PR, ship refuses if its base differs from the reviewed base and edits the title and description only after the push is accepted and the PR shows the reviewed SHA. Before auto-merge, ship checks that the published metadata still matches.

A branch gets three review rounds. Every model review counts, `--dry-run --review-model` and refused ones included, and the count is kept per repository and branch for three days without a review. From the third round on, everything the model objects to, blockers included, stays in the PR as notes and the merge goes ahead; only the local checks (leaked credentials and the like) still block. `--answer "reason and test"` disagrees with a finding: this review and the later ones of the branch read it. The URL and the review fields are the last lines of the output, so `| tail` keeps them.

The direct merge guard reads severity only from a finding's leading `- [code:severity]` tag, with exact lowercase `major`, `minor`, `nit`, or `suggestion`. A malformed finding or a missing, duplicate, or empty block with a surviving Revisor marker or heading blocks the merge as a possible major. Rerun `ship --pr N` rather than editing the section by hand. The PR description is the only source: if the section is removed without a trace, the guard cannot distinguish it from a PR with no Ship review section and falls back to checking CI.

Known limits: click evidence is not tied to the reviewed SHA, and the reviewer does not receive complete validation logs.

The default candidates are `openai-codex-account-2/sol`, `openai-codex/sol`, `anthropic-account-2/sonnet` (Pi opens the newest of each family), and `agy/gemini-4-hydrogen-medium`. `SHIP_REVIEW_MODEL` accepts one ID or a comma-separated candidate list. For each review, Ship reads `quota-health.json` under `$OPTCHAT_HOME/profiles/$OPTCHAT_PROFILE` (defaults: `~/.optchat`, `default`) and tries the least-used account first. Unknown usage comes after known usage; exhausted accounts come last. Ties or a missing cache preserve the candidate list order. Pi disables tools and extensions. The Hydrogen route runs `~/.local/bin/agy-pc --ask` (or `SHIP_REVIEW_AGY_PC`, a command or an `.mjs` file), which uses agy in plan mode outside the checkout, not Pi.

The next model is tried only if the worker fails, times out, or returns an unparseable review, never to override a valid review. The PR and Ship output name the model that answered; if all attempts fail, Ship reports each model and a short reason without echoing worker output. To replace all transports with a trusted worker, set `SHIP_REVIEW_WORKER` to a Node script that receives `--model provider/model`, reads the prompt on stdin and emits review JSON on stdout.

Ship refuses to run with a merge half done (`merge_in_progress`): finish it with `git commit` and ship again, so that the commits of both sides are checked. If the branch or its commit changes during the review, it stops before committing (`review_branch_changed`). A line too long or repetitive to search for secrets is refused by its place (`text_not_checked`), and a merge already queued is cancelled. An unavailable or malformed review never counts as approval. `--skip-review "reason"` skips only the model and records why in the PR; reasons containing personal data are refused. `--allow-rules` overrides the instruction-file guard, never the secret guard. The built-in path rule permits `.env.example`, but credential assignments in its patch still need to be empty or use placeholders. `SHIP_REVIEW_POLICY` accepts a JSON object with additive regex arrays `secretPaths`, `rulePaths`, and `secretContent`.

To make verification inspectable, include the command, relevant output and exit code (e.g. a line `rc: 0`) in the description. CI counts as green only when every reported check on the reviewed head succeeded. For local verification of a merged PR, include `Head: <full added-commit SHA>`, `npm run verify` and its result. For a changed user flow, record the clicked target and actual result, e.g. `Clique /offer: <ISO timestamp> rc=0`; missing click evidence is advisory. Log `Deploy: <ISO timestamp>` separately. This checks the reported evidence, not the authenticity of a pasted receipt.

`revisor-day YYYY-MM-DD [--repo OWNER/REPO]` reads merged PRs for a UTC date and prints issue → fix in Portuguese. It uses the deterministic checks unless `--model` is supplied. It checks the final diff and each commit patch and message exposed by GitHub, and reports incomplete history if any commit patch is missing or represents binary changes without reviewable text.

**An always-on engineering agent for [Pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) that remembers everything, works through the night and ships on its own.**

pi-optchat turns Pi into a long-running teammate. It lives on a small VM, keeps one endless conversation with its operator (about 174,000 messages so far, all still reachable), takes orders from Slack on the phone, and carries each one to done: code, tests, pull request, CI, merge and, when the operator says so, a production deploy with a live check at the end.

What a normal day looks like:

- **Orders from the phone.** A Slack DM or channel message becomes a turn. The answer comes back to the same thread; long work reports progress there without being asked. A DM that takes more than 3 seconds gets one card that says in plain words what is happening now, changes in place and always ends as answered, failed or interrupted; the answer is a post of its own (see [assistant/README.md](assistant/README.md), "Order card").
- **Voice notes.** A voice note sent on Slack arrives as text, transcribed locally with faster-whisper (`pip install --user faster-whisper av`, no ffmpeg, no API cost); if transcription fails the agent gets the reason and the file path.
- **A look before it goes out.** Pictures and videos sent with `slack_send` first get one look by the compactor's model (a frame sheet for video, plus measured size and sound at the end). PDF pages are counted, not seen: the model gets only the number of pages and pictures and the picture sizes. A defect goes back to the agent once per file, twice per run at most; if the look fails or takes over 20 s, the message goes. The kinds of defect the operator already sent back live in the profile's `rejeitado.md`, one per line, and each look is a line in `looks.jsonl`. Video needs ffmpeg. Code: `src/look.ts`.
- **CI wakes it up.** [pi-gitwatch](https://github.com/lennix1337/pi-gitwatch) follows every PR it opens. A red check, a conflict or a green "ready to merge" arrives as a message, and the agent fixes, rebases or merges. When Actions is blocked, the repository's own local gate stands in for CI.
- **A crew, not a single model.** The main model plans, reviews and integrates; workers on other routes (Claude, Codex accounts, Gemini through Antigravity on the operator's PC) take implementation and investigations in parallel worktrees. Quota is paced across accounts so the week never runs dry before the reset.
- **Wakes.** With nobody watching, scheduled wakes work the open PRs and issues first, then build something new, and post a report with every link.
- **Guardrails it cannot talk its way past.** Production deploys, spending, account changes and messages to other people need the operator's words, recorded verbatim with a scope and an expiry. Uncertain effects are reconciled from evidence, never retried blind.
- **It learns.** A light daily retro takes the order that went worst and fixes the one line that caused it. Three distinct runs in seven days with the same successful command shape or completed worker goal produce a dry-run skill draft in the OptChat profile's `proposals/` directory. The retro lists new drafts without copying their contents. Existing drafts stay untouched; installation and publishing are separate decisions.

The memory is the core. Every message is logged and summarized into a binary tree, so each turn starts from a fresh, bounded view of the whole history instead of a single lossy summary; `zoom` opens any line down to the original message. The idea comes from [Victor Taelin's OptChat recipe](https://gist.github.com/VictorTaelin/91837951a5ce5b38f341ec1ba1df6449).

> **Origins.** This repository started on 5 October 2026 as a fork of [jonaslsaa/pi-optchat](https://github.com/jonaslsaa/pi-optchat). Since then it has taken about 500 commits and 392 merged pull requests, and grown into a different product: Slack, wakes, the crew, quota pacing, approvals, gitwatch, the deploy path and the assistant service are all new. Thanks to Jonas for the starting point.

Under the hood, per profile:

- **Memory**: every message is logged and summarized into a binary tree. Each turn starts from a fresh context holding a bounded memory view; the agent uses `zoom` and `date` to read originals.
- **Profiles**: separate memories and instructions, such as `work` and `personal`.
- **Subagents**: delegate tasks to background agents, inspect them live, and send them guidance.
- **Import**: bring in history from Claude Code (conversations and memories), Codex, Pi and [OMP](https://github.com/can1357/oh-my-pi), or ChatGPT.
- **Connected windows**: a second Pi window on the same profile becomes a subagent you talk to directly.

It runs inside ordinary Pi, without a Pi runtime fork or separate launcher.

## Capabilities

| Area | Current capabilities |
| --- | --- |
| **Long-running context** | Budgeted turn refresh preserves live instructions and the last complete tool exchange. System prompt, tool schemas and output allowance count toward the request budget; oversized retained input fails explicitly instead of silently losing instructions. [Details](#context-fidelity-and-request-budgets) |
| **Recovery safety** | A durable tool-operation journal blocks blind replay after uncertain effects. What you allowed or forbade is kept in your exact words, apart from the narrative summaries. [Details](#recovery-safety-and-operational-state) |
| **Agents and shells** | Live agent trees, guidance, paged transcripts, usage/activity views, and a Shells panel with bounded output. Explicitly requested background jobs can be inspected and stopped. [Details](#agents-usage-and-activity-inspector) |
| **Account-aware models** | Compactor and subagent models follow the active main-model account, with per-provider fallbacks, including numbered multi-account providers. [Details](#models) |
| **Compactor reliability** | Metadata-only diagnostics, bounded pre-response retries, interrupted-stream classification, persisted policy-refusal stops, and measured summary-size correction. Originals are retained when summarization fails. [Details](#long-runs-and-compactor-diagnostics) |
| **Memory beyond Pi** | Optional atomic `~/.optchat/status.md` snapshots and summary-block sync to the [Rust OptMem binary](https://github.com/lennix1337/OptMem) and history pages in a local [ai-memory](https://github.com/akitaonrails/ai-memory) server, without extra model calls for syncing. All are off by default. [Settings](#settings) |
| **Crew (manager mode)** | Off by default. The main agent decides, plans and reviews; `spawn` with a `kind` (`code`, `mechanical`, `hard`, `plan`) starts a worker on that tier of the main model's own family, so it spends the same quota. Each worker gets a contract plus its project's charter, capped memory and run tree from the `crew` store, not the whole chat; briefs share a fixed cacheable prefix with the contract last, `tell` resumes a finished worker, and a reminder appears after N execution calls in one turn. When an account's quota runs out, workers and reports on it pause and wait instead of failing one after another. [Settings](#settings) |
| **Commitments** | Promises to the operator and what waits on him, one line each in every turn until closed with evidence; linked PRs, worker runs and reloads write their own progress. |
| **Machine and situation sense** | Samples CPU and memory per process owner, attributes load to the trees OptChat started, lowers only those when the PC is saturated and you are at the keyboard, and alerts once per episode (`machine` tool). On Linux, where the machine is the agent's own, only memory alerts, and a daily survey of disk, forgotten folders, worktrees and leftover processes goes to the nightly retro, which puts the house in order. At turn start, a short situation block appears only when something changed: a reboot or crash, Docker stopped, an account crossing 50/80/95/100% of quota with its reset time, GitHub unreachable. There it also tells the agent when the kernel or [earlyoom](https://github.com/rfjakob/earlyoom) ends a process for memory: which one, how large, and which shell or worker it belonged to. |
| **Morning brief** | At 07:00 a DM of at most 900 characters: the sales from the [mission](#mission)'s `Numbers:` command, what became of your last requests, and at most one recent decision, with its buttons when it has ready answers. Production, PC and quotas appear only when something is broken. The compactor model writes it; a text that is too long, forgets the decision or has a number the records do not is thrown away, and after two tries you get the money line and counts. The full summary stays in `morning-full.md`, which the agent reads when you ask for more. |
| **Quota tracking** | Every 5 minutes, from the existing quota cache (no extra provider calls), each account's 5 h and 7 d use and reset time go to `quota-history.jsonl`; `/cota`, the Slack `cota` command and the full morning summary show them in local time with a week-over-week comparison, read from an incremental per-minute aggregate instead of the full usage log. |
| **Native Windows** | Named-pipe profile locks and connected windows, Windows-safe storage, and Pi 1.2 runtime compatibility tests alongside the offline suite. No WSL required. |

This remains a **TypeScript Pi extension**; OptMem is the separate Rust companion. Provider requests consume your existing credentials and quota. Recovery is conservative, not exactly-once execution, a sandbox, or a guarantee against process crashes.

## Optional assistant inbox

The experimental `/assistant` command shows read-only local journal metadata, plus durable task snapshots and input responses from an optional, manually started Node **24+** process. Service requests are off without a profile-local `assistant.json`; `/assistant local` needs no service. Loading OptChat makes no assistant requests. The Pi extension still requires Node 22.19+ and does not import SQLite on startup.

- `/assistant local [cursor]` pages current-session approvals, operations and agents, plus profile-scoped external agents, without copying grants or raw source content.
- `/assistant list [cursor]` includes the local projection plus optional service snapshots; `show <id>` and `evidence <id> [afterSequence]` are read-only.
- `/assistant briefing [now]` shows the service's newest Google briefing (mail and agenda, titles as untrusted data); `now` asks the service to read Google again.
- `/assistant respond <id>` prompts in the owning interactive session; stale replies refuse and uncertain writes are never retried automatically.
- `/assistant original <id> <eventSequence> [offset]` pages a validated local OptChat original. IDs/cursors in commands are URL-encoded; foreign references are displayed, not opened.

Task state, outcome verification and permission are separate: a response is data, not approval, and `succeeded` metadata does not prove real work. Detail also links to existing local approval, uncertain-operation and agent journals; those journals are not copied or consumed. This first slice has no executor, scheduler, external connector or web dashboard.

Manual setup, protocol and privacy boundaries: [assistant README](assistant/README.md). Agent discovery: [personal-assistant skill](skills/personal-assistant/SKILL.md). Starting a personal service, adding a real config or reloading an active session remains an explicit operator action, not an installation side effect.

## ai-memory source fidelity and repair

Export format 2 separates original authorship from generated summaries. Legacy format-1 pages can contain inaccurate user-labelled summaries; validate them against OptChat originals instead of treating them as quotations or current permission. Existing cursors are preserved, so upgrading does not silently rewrite old history.

An explicit, version-preserving repair is available for known blocks (maximum 16 indexes per invocation):

```sh
node --import tsx scripts/repair-ai-memory.mjs --memory-dir <existing-profile-directory> --profile <profile> --blocks <index[,index]>
# Review the dry-run paths, then repeat with --apply.
```

Repair reads a snapshot without opening the live compaction scheduler or rewriting the view/forward cursor. It creates new ai-memory versions only for the named finished blocks; it never deletes old versions, retries an uncertain write automatically, or invokes a model. Other legacy pages remain summaries until explicitly repaired. Server sanitization can redact exported text; hashes describe the full local original, not a promise that the server exposes every byte.

## Machine-triggered model turns

`node scripts/machine-turn-share.mjs [--hours N] [--since ISO]` counts assistant messages by model and by who opened the turn in local Pi sessions, including the Opus machine share before and after an optional cut, and for each opener what its requests to Claude read: turns, requests, mean context, re-read tokens and requests that zoomed.

`node --experimental-transform-types scripts/regua.mjs [--days 14] [--since YYYY-MM-DD]` says whether a change worked: one row per Brasília day, read-only and without a model, and with `--since` the full days before and after pooled with their margins. **Points** are percent of the account's week taken by his conversation, automatic turns, memory and workers, next to what the meter really moved; when the sum and the meter drift apart, do not trust the split. **Friction** is his messages that chase, correct or repeat, from the words he typed (on 138 messages labelled by hand after the patterns were frozen: precision 0.90, recall 0.69, so it reads low; compare it only with itself). **Useful** automatic turns ended with a commit, a PR, a release, a deploy, an accepted worker or a mission result. Points of today and yesterday on the main account also open `/cota` and the Slack `cota`, from the first whole day recorded by kind of turn.

## Production host check

`node scripts/prod-check.mjs [--host hetzner-dentai|producao-dentai|all] [--since MIN] [--json]` replaces hand-built ssh calls to the DentAI hosts. It opens one `ssh -o BatchMode=yes` session per host and runs a fixed read-only script: load and uptime, memory, disk, containers (health, image tag), top docker stats, nginx status-class and TLS-version counts for the last `--since` minutes (default 10; counts only, no log line leaves the host), origin TTFB to `/health` (median of 3) and Prometheus blackbox probe success and duration. The summary is ~30 flat `key: value` lines with a problems list (unhealthy, restarting or recently crashed container, 5xx spike, disk above 85%, probe down or slow, origin TTFB above 1 s). Exit 0 healthy, 1 problems found, 3 could not check (ssh failed or the answer was incomplete).

## Reload and continue working

With operator authorization, `self_reload` saves a task checkpoint, waits for the current run to finish, reloads Pi resources and resumes once from the fresh extension. No extra “continue” message is needed. Active work, queued messages and uncertain effects block it; it does not migrate running jobs or restart Pi. The first installation still needs a manual reload. When a loop script named `jarvis-pi-loop` reopens Pi after each exit, Pi also exits by itself while idle once a local package has a merge it has not loaded (checked every five minutes, [`src/loaded-code-health.ts`](src/loaded-code-health.ts)); running work, shells, workers and pending approvals make it wait. See the [self-reload skill](skills/self-reload/SKILL.md) and [contract and validation](docs/self-reload.md).

## Install

Install **this fork** from GitHub:

```sh
pi install git:github.com/lennix1337/pi-optchat
pi install npm:pi-web-access   # optional, for web search and page fetching
```

`npm:pi-optchat` and `git:github.com/jonaslsaa/pi-optchat` install upstream, not this fork. If switching, remove the existing OptChat package first so Pi does not load two copies. Profile data is kept when removing a package; back it up with Pi closed before switching implementations.

Requirements: Pi 1.2.0 (the development/test target), Node.js 22.19+, and Git. CI runs the offline suite on Linux and Windows; not every interactive or live-provider flow is covered by those tests.

Windows is supported natively, without WSL: install and start Pi as usual. Profile locks and connected-window channels use named pipes instead of Unix sockets. Offline and runtime compatibility checks do not establish that every interactive screen, import source or provider combination works end to end.

Web access is not bundled. Subagents load the Pi extensions you have installed (except pi-optchat itself), so installing `pi-web-access` gives web tools to the main agent and every subagent.

To uninstall this fork, run `pi remove git:github.com/lennix1337/pi-optchat`. Profile data is kept.

## Quick start

1. Restart Pi.
2. Choose **+ Create profile** and name it, for example `work`.
3. Chat normally.

The footer shows the active profile. Memory follows the profile across directories and Pi sessions. New sessions show the profile picker with the last-used profile first; resumed sessions restore their profile. To skip the picker, set `OPTCHAT_PROFILE=work` in your environment: interactive sessions then open that profile directly (if it is busy, you get the usual connect choice). Headless runs ignore it and still need `--optchat-profile`.

For headless use (`pi -p`, `--mode rpc`, other extensions' runners), pass `--optchat-profile work`. Without it, and without a saved profile in a resumed session, a headless run is plain Pi with no OptChat memory. If the requested profile can't open (misspelled, deleted, or open in another Pi), the run reports the error and doesn't answer.

If that profile is open in another Pi, `pi -p` joins it like a connected window: a subagent in that Pi answers, only its final reply goes to stdout, and the main agent gets the handoff. `--optchat-connect auto` (default) joins only when the profile is busy, `join` always joins (and fails if no Pi has the profile open), `off` reports the busy profile as an error. A failed join exits non-zero.

## Commands

| Command | Action |
| --- | --- |
| `/optchat` | Status and actions menu. |
| `/optchat profile` | Select or create a profile. Switching starts a fresh Pi session. |
| `/optchat settings` | This profile's models and options, including turn refresh and import concurrency. |
| `/optchat model` | Compactor model and effort for this profile. Type to filter the models you are logged in to; the current one is marked. |
| `/optchat fallback` | Per-provider models for the compactor: what it runs while the main model is on another provider. `/optchat agents fallback` does the same for subagents. |
| `/optchat agents` | Live agent tree and saved run history. |
| `/optchat shells` | Inspect shell calls, managed background jobs and bounded output. |
| `/optchat agents model` | Subagent model and effort for this profile, picked the same way. |
| `/optchat usage` | Token usage and cost estimates. |
| `/optchat-health` | Production, PC and cached model quota; requires a configured assistant profile. [Boundaries and validation](docs/health.md). |
| `/cota` | Each account's quota use and when each window resets (Brasília time), the week against the one before, from the cache; never calls a model or switches accounts. |
| `/tools` | Tools the model can reach, by package, their declaration size, and which ones the instructions never name. |
| `/optchat-perf` | Numeric diagnostics; `payload on/off` toggles payload byte measurements (no model call). |
| `/optchat retry-summary <start>+<size>` | Explicitly retry one policy-blocked summary with the current compactor; never retries the main request or changes providers. |
| `/optchat activity` | Memory gauge: view size, summaries catching up, running agents. |
| `/optchat instructions` | Edit this profile's `AGENTS.md`. |
| `/optchat browse` | Open a readable snapshot of memory: the shape of what the model sees, summaries you can open down to the original messages, and search that shows where each message is folded. Run again to refresh. |
| `/optchat import` | Import history, or resume/discard a paused import. |
| `/catchup` or `/optchat catchup` | Read-only receipt since your previous recorded human message: all wakes across midnight, reported work, latest observed PRs/checks and current local approval/recovery counts. `history`, `window <index>`, `log <offset> [window]`, `json`, and `live` disclose details. |
| `/heartbeat` | Today's heartbeat wakes (time, trigger, how the turn ended, its last reply, commits and pushes) and the wake budget left in the rolling 24 h. |
| `/complete` | In a connected window: end the conversation and hand off to the main agent. |
| `/tell-main <message>` | In a connected window: message the main agent. |

## Catch up after an absence

The first interactive TUI message starts tracking; the next freezes the original-message range before that input. No widget stays pinned above the editor: the receipt reaches the operator through Slack and `/catchup`. Commands, extension events, RPC inputs and report reads do not reset or acknowledge it. Intervals survive restart in the profile's `catchup.json`; the last 32 are retained with an explicit omitted count. Every original remains in memory and is reachable through paged `log` entries and `zoom`.

The TUI uses Pi's native Markdown renderer for section hierarchy, emphasis and inline source commands. `/catchup json` has JSON syntax colors. PR links are clickable in terminals with OSC 8 support (usually Ctrl+click); their visible URLs remain copyable elsewhere. `j/k`, PgUp/PgDn and `g/G` scroll rendered rows at the current terminal width; Esc closes. Browsing never executes source/continuation commands or grants approvals. Changed extension source needs an authorized reload before the active session uses it.

The page puts observed open PRs/non-passing checks first, followed by **self-reported** work and the complete wake timeline (bounded lists explicitly disclose omissions). PR observations are deduplicated by URL; repeated wakes are counted separately. Only recognized structured result records are extracted, so zero extracted items is not proof that no decision remains. States are last observed, not live GitHub checks. The separate live-local section shows mechanical approval requests, uncertain tool outcomes and jobs; it grants no permission and never retries work.

For old history without recorded human provenance, `/catchup range <from> <to>` reports an explicit original-message range, end exclusive. It never guesses a human boundary. `/catchup live` shows current work; `history` keeps the earlier absence findable after follow-up questions. Counts cover this profile's transcript only, with Code Mode counted as one outer call. No model, network, paid request or rewriting of originals is needed to derive the receipt. Agent discovery: [optchat-catchup skill](skills/optchat-catchup/SKILL.md); the model-facing read-only tool is `catchup_report`.

## Nightly dream: lessons and morning summary

The dream itself runs outside Pi (dotfiles `payload/tools/dream`, a 03:00 scheduled task): it reads the day's messages, asks one tool-less subscription model to write cited lessons, checks every citation and keeps the result in `~/.optchat/dreams/<day>/`. OptChat only reads what it leaves:

- `~/.optchat/dreams/active-lessons.md` (at most 2 KB) is added after the profile's instructions as **Active lessons**, read once per local day so the system prompt and its cache stay stable all day. Lessons grant no permission; standing instructions and the operator's newest words prevail. A missing, empty or oversized file adds nothing.
- From 07:00, the first turn shows a three-line summary of that night's dream (outcome, lessons and whether they are active, citation problems, scoreboard and open-item counts, file path): as a notice when the operator types, or inside the heartbeat report when a wake comes first. It is shown once per day (`briefed.json`).

## Undo in chat memory

Use `/undo` (or `/undo 1`) in Pi, or `undo` in the bot's Slack DM, to hide the latest operator input and all entries up to the next operator input. Use `/undo N` or `undo N` with `N ≥ 2` to hide exactly N currently visible raw log entries, newest first. Tool calls and results each count; long messages can span several entries. Commands and their confirmations do not count. `/redo` in Pi or `redo` in Slack restores the last batch, even after reopening the profile or chatting again.

Use `/undo match <text>` in Pi or `undo match <text>` in Slack to hide all visible literal matches, including their tool groups or operator exchanges, in one redoable batch. Use at least 3 Unicode code points; matching ignores case but preserves accents and does not normalize Unicode. Restore all match batches before downgrading to a version that does not support them.

React with ↩️ (`leftwards_arrow_with_hook`) on your own Slack message to hide that exchange instead of the latest one. This works for messages received with undo support enabled. The Slack app needs the bot scope `reactions:read` and the bot event subscription `reaction_added`; both are in `assistant/slack-manifest.json`. Confirmations go to the DM, or to the channel itself for a bot-owned channel.

Undo preserves the original log and message IDs, but the hidden entries are no longer available in the model's memory view, zoom, search or new summaries. While any batch is hidden, historical export sync pauses and affected summaries are rebuilt in memory as needed. It does not recall Slack messages, revert files, undo pushes or change anything outside the memory. The confirmation lists executed effects recorded for the affected calls and suggests manual recovery. Previous exports, provider requests and separately quoted text are not erased.

## One OptChat bot per Slack channel

Add `bots` to the coordinator’s `~/.optchat/profiles/<main>/config.json`. Keep
`routerMode: false` on the coordinator for its full tool set. Example:

```json
{
  "bots": {
    "atlas": {
      "channels": ["C012ATLAS"],
      "name": "Atlas",
      "icon": ":compass:",
      "tools": { "allow": ["zoom", "bot_handoff"], "deny": ["bash", "powershell", "write", "edit", "codemode", "shell_start"] },
      "mcp": false,
      "refreshTokens": 80000
    },
    "beryl": {
      "channels": ["C012BERYL"],
      "name": "Beryl",
      "mcp": ["docs"]
    }
  }
}
```

Use distinct Pi profile IDs and Slack channel IDs (`C…` or `G…`), not aliases.
The assistant service reads this config at startup. It retains the configured
workspace and sender checks. It queues an admitted message in the channel’s bot
inbox, then starts that bot if needed. DMs and channels configured for relay
that no bot owns go to the coordinator. Other channels keep the existing task
intake. At service startup, bots with unread inbox items resume without a new
Slack delivery. Without `bots` (or with `{}`), existing intake and replies stay
the same. With an unreadable or invalid `bots` config the bots stay off, the
channels the database already records for a bot (`slack_assigned` or
`slack_adopted`) stay held: their queued messages wait and nothing is moved to
the coordinator. A channel with no such record, such as on a first start, is not
held. The log says the bots are off until the file is fixed. Slack needs `chat:write.customize` to use a custom name and an emoji or HTTPS
icon. Bot replies stay in their assigned channels; the coordinator owns the DM
and App Home.

The ↩ undo reaction acts on the history of the bot that now owns the channel.
After you move a channel to another bot or remove its bot, that bot cannot see
older messages and answers that the message is not visible in its history.

On shutdown the service closes each bot's input, then sends SIGTERM and, after 5 s more, SIGKILL. On POSIX a bot runs as its own process group and the signal goes to the whole group, so tools the bot started stop with it. On Windows only the bot process itself is signalled; a tool it started can outlive it.

Each Pi uses its own `profiles/<bot>/`, including `AGENTS.md` and `status.md`.
A bot's own Pi creates its profile (`config.json` and `AGENTS.md`) when it first starts; the service only makes the directory and its `sessions` folder. Models and provider quotas use
the shared Pi agent directory, not copies inside bot profiles. `refreshTokens`
sets the existing per-turn refresh ceiling in tokens (default `100000`).

`tools.allow` and `tools.deny` match exact tool names. Deny wins. A `tools.deny`
without a `tools.allow` is rejected: a deny list misses tools that Pi or an
extension adds later. Without `tools`, the bot starts with Pi’s usual tools. Use
an explicit allowlist and `mcp: false` for restricted input; tools and MCP servers that can
run code or delegate work can exercise other capabilities. This policy is not an
OS sandbox. Omit `mcp` to inherit Pi’s normal MCP configuration, or set it to an
array of allowed server names. An empty array or `false` disables MCP.

A bot process does not inherit the service's environment. It receives only the
variables Pi and its model providers read: `PATH`, `PATHEXT`, `HOME`, `USER`,
`LOGNAME`, `SHELL`, `LANG`, `TZ`, `TERM`, `TMPDIR`/`TEMP`/`TMP`, the Windows
system variables (names match without regard to case on Windows), proxy and
certificate variables (`HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, `SSL_CERT_FILE`,
`SSL_CERT_DIR`), `CI`, `NODE_ENV`, `NODE_EXTRA_CA_CERTS`, `NODE_NO_WARNINGS`, the locale names (`LANGUAGE`, `LC_ALL`,
`LC_COLLATE`, `LC_CTYPE`, `LC_MESSAGES`, `LC_MONETARY`, `LC_NUMERIC`, `LC_TIME`) and `PI_OFFLINE`, `PI_SKIP_VERSION_CHECK`,
`PI_TELEMETRY`. `envAllow` is the only rule that decides what a bot inherits. As a courtesy, the service also withholds a default variable whose value looks like a login and logs the variable name, never its value: a URL with `user@`, or an item shaped `user[:pass]@host[:port]` (in `PATH`, `HOME`, `TMPDIR` and other path or account variables only `user:pass@host`, also after a `:` list separator, because `foo@bar` is ordinary there). This is a best-effort pattern, not a secret scanner and not a guarantee: other shapes pass, so keep secrets out of the default variables and name any variable you want a bot to get in `envAllow`. No other `PI_*`, `ANTHROPIC_*`, `OPENAI_*` or `GEMINI_*` name passes by default (`ANTHROPIC_BASE_URL`, for example, needs `envAllow`). Other `NODE_*` names (`NODE_OPTIONS`, `NODE_PATH`, ...) can load code or change trust, so only `envAllow` passes them. Only these names pass, so a secret (`*_KEY`,
`*_TOKEN`, `*_SECRET`, `*_PASSWORD`, `SSH_AUTH_SOCK`, `DATABASE_URL`) does not pass by default: provider
keys such as `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` or `GROQ_API_KEY` reach only the
bots whose `envAllow` names them, so any tool that runs code in another bot cannot
read them. `AWS_*`, `AZURE_*` and `GOOGLE_CLOUD_*` stay out by default as well:
they hold cloud account credentials. `SLACK_*` and `OPTCHAT_ASSISTANT_*` never
pass, whatever the configuration. A bot that needs a key, or more (for example
Bedrock, Vertex or Azure), lists exact names or prefixes (a trailing `*`) in
`envAllow`:

```json
"beryl": { "channels": ["C012BERYL"], "envAllow": ["ANTHROPIC_API_KEY", "AWS_*", "GOOGLE_CLOUD_PROJECT"] }
```

`envAllow` adds to the default list and is empty by default. It cannot name
`SLACK_*` or `OPTCHAT_ASSISTANT_*` variables; such a config is invalid.

When a channel changes bot owners, the assistant moves unread inbox messages to
the new owner at startup. Already read messages are not moved. Bots cannot read
queued messages from channels they no longer own.

A Slack event or click is deduplicated by its delivery id and channel inside each
profile, and the id is remembered for 30 days, also after the message was read and
its row removed. When a channel moves to another owner, the new owner receives the
ids the old owner had seen, so a Slack redelivery of a message the old owner
already received is dropped instead of reaching the new owner a second time. An approval or plan click
id includes the post and the action time, so a second click on the same post is a
new message. A choice answer is one per question post: a second tap on that post is
a duplicate, and the bot says so in the thread of the question (a redelivery
of the first tap stays silent). A
bot handoff has a unique id and is deduplicated only inside the profile it is
addressed to.

`bot_handoff` queues a short summary for a configured peer, bounded by the same
8 KiB envelope as other handoffs. It does not copy conversation history or post
the peer’s result to Slack. Read the recipient’s `status.md` to check progress.
The inbox confirms a handoff only after the recipient’s turn finishes cleanly.
An interruption before confirmation can replay the handoff, so effects are not
exactly-once.


## Zoom in Code Mode

Prefer direct `zoom` for a single read or tree navigation: the next branch usually depends on the previous result. `n > 1` opens two child summaries; `n = 1` reads a message. Do not batch guesses at deeper nodes before reading their parent.

Pi can already run independent direct tool calls in one turn. Code Mode is optional for several already-identified, independent text-only reads, not a requirement for parallelism. It returns only what the script emits. Await every call and emit each result with its id; `Promise.allSettled()` keeps successful reads when another fails:

```js
const ids = [10, 11]; // Two independent messages whose text fits the combined output budget.
const results = await Promise.allSettled(ids.map(id => tools.zoom({ id, n: 1 })));
results.forEach((result, i) => text({ id: ids[i], ...(result.status === 'fulfilled'
  ? { result: result.value } : { error: String(result.reason) }) }));
```

Use character limits only when necessary, and follow next-page offsets until the needed text is read. Tiny pages create extra reads; oversized batches can truncate needed text. A successful nested call alone does not prove that its entire result reached the model. Pi's collapsed preview is separate: `Ctrl+O` expands it.

**Images:** use direct `zoom`. Pi 1.1.0's Code Mode converts this tool's result to text and drops its image attachments, leaving only image references. A text-only batch is not equivalent to viewing the original message's images.

## Models

| Role | Default | Change with |
| --- | --- | --- |
| Main agent | Whatever is selected in Pi | `/model` |
| Subagents | Anthropic Sonnet, newest, medium | `/optchat agents model` |
| Compactor (summaries, imports, handoffs) | Anthropic Haiku, newest, xhigh (the recipe's cheap model) | `/optchat model` |

Subagent and compactor settings are saved per profile; the model each role *actually* uses follows the account the main model is on. A `model` may be a family name (`sonnet`, `opus`, `haiku`, `fable`, `terra`, `luna`, `sol`, `astra`), which runs the newest version Pi lists for that account; an exact id stays on that version (the model pickers save exact ids). Authentication uses Pi's existing provider login.

Give each role a model per provider (**Per-provider fallbacks** in `/optchat settings`, or `/optchat fallback` · `/optchat agents fallback`):

| Main model is on | Compactor or subagent runs |
| --- | --- |
| The provider of one of its fallbacks | That fallback's model, on the same account — numbered multi-account accounts included |
| The role's own provider (`anthropic`, like the default) | The role's own model, on the same account |
| Any other provider | The main model, at the lowest effort it takes |

The last row is why a role never keeps asking an account you've run out of: with no entry for the main model's provider, it runs on the account already answering.

A fallback may also be written by hand. One entry per provider family, so re-adding a family replaces its entry:

```json
"alternates": {
  "compactor": [{ "provider": "openai-codex", "model": "luna", "thinking": "high" }],
  "subagent": [{ "provider": "openai-codex", "model": "luna", "thinking": "xhigh" }]
}
```

Compression and subagents make extra model requests with your provider credentials.

Use `retarget` with a worker id, a continuation message, and an explicit `model` (`provider/model`) and/or `thinking` to resume a finished or quota-paused OptChat worker on that route. Omitted fields keep the worker's saved values; unsupported or unconfigured routes are refused without changing its quota wake. Its conversation and worktree stay with the same worker. Active workers, queued workers that have not started, missing transcripts and native pi-subagents cannot be retargeted. This does not guarantee that an interrupted external effect was completed or undone: check uncertain effects before guiding the continuation. If storage reports an uncertain write, retarget fails without starting the new route and asks for explicit recovery. A retargeted execution, including one legitimately interrupted or quota-parked at restart, always requires explicit continuation rather than automatic recovery. This policy is recorded in the retarget transition itself; it cannot protect against power loss restoring older metadata after a failed fsync.

## Long runs and compactor diagnostics

A long execution refreshes its context from the **same memory tree**, between complete tool exchanges, when its active transcript passes the configured **Turn refresh threshold** (30% of the selected model's context window by default). `OPTCHAT_REFRESH_AT` overrides it. Original messages are logged first. The task, live user instructions and last complete assistant/tool exchange remain exact; older executed exchanges stay available through `zoom`. This changes neither the tree algorithm nor its 128/64 KB view and 512-byte summaries.

Pi's automatic or manual compaction stores a snapshot of that existing view, with Pi's safe transcript boundary; it does not call a second summarizer or normally cancel compaction. Unbound Pi sessions retain Pi's own policy. A refresh refuses to drop unsummarized results if the compactor is failing. An input or retained exchange that cannot fit requires a smaller input or larger-context model, rather than silently losing data. Token checks use provider usage when available and Pi's size estimate otherwise, not an exact tokenizer.

Compactors keep the turns' system prompt and tool schemas for caching, but request `toolChoice: none`. Empty replies, tool calls and truncated responses are rejected, not saved as summaries. For transient failures: before any HTTP 200, connection failures (refused, DNS, upstream connect errors), 502–504/529 or overload, and timeouts retry the same request up to two more times, after about 1 s and 2 s of abortable backoff. Originals are kept, no partial output enters the retry, and nothing retries after a response starts, on quota or authentication errors, or on cancellation. Ordinary failed nodes retry on the next message, as in the recipe; no model/effort switch is added. The one exception is a safety refusal: when Anthropic's classifier declines a summary on Claude Sonnet 5.6, OptChat makes a new call to the next model Anthropic permits as a fallback, on the same account (Sonnet 5.5, then Sonnet 5). A message whose refusal remains is frozen, including across restart with the file store: its line shows the start of the original, and a refused merge shows the start of both halves. No compactor reads that text again: the lines above say only that it was refused. Originals remain available. A spent quota pauses only the account and model that spent it: summaries go on as soon as the compactor moves to another. `/optchat retry-summary <start>+<size>` is an explicit user action for a named blocked message; when it succeeds, the lines above are rebuilt from the new summary. It is not an automatic retry or provider-switch strategy.

Each attempt writes safe metadata to `<profile>/compactor-diagnostics.jsonl`: node, provider/model/API, requested/effective effort, duration, request sizes, event counts, HTTP status/request ID when available, native response status/ID, incomplete/error code, native content types/text byte counts, normalized stop reason, response block types/lengths and token usage. Native text bytes versus parsed text bytes help distinguish empty provider output from dropped SDK text. Transport failures record only an allowlisted code (for example `ECONNRESET` or `UND_ERR_HEADERS_TIMEOUT`), whether the request was aborted, and the elapsed time of the last stream event. Exceptions are otherwise categorized, not copied into this log. No prompts, message/summary text, reasoning text, tool arguments, authorization headers or tokens are recorded. Two rotating files are bounded to approximately 1 MB each and excluded from memory Git checkpoints.

Interrupted streams (`terminated`, a missing stop reason, or a socket reset) are categorized as `stream_interrupted`, separately from rate limits, cancellation and timeouts. The warning explains that the stream ended before a usable summary; original messages stay in memory and the failed node follows the existing background retry policy. No partial summary is saved and no immediate provider retry is added.

If `Compactor returned no text` or a stream interruption recurs, keep the matching diagnostic row (node and timestamp); an HTTP 200 alone does not prove a usable summary. Observed Luna stream interruptions recovered on subsequent node attempts, but whether the interruption originated in the network or upstream service remains unknown. The older intermittent empty-reply failures have not been reproduced in controlled live tests.

## Settings

`/optchat settings` opens this profile's settings. Each row shows its value and default, the selected row says what it does and when a change applies, and a change is saved right away to the profile's `config.json`. Defaults follow Victor's recipe.

| Setting | Default | What it does |
| --- | --- | --- |
| Compactor model | Haiku, newest, xhigh | Same as `/optchat model`. Applies to the next summary. |
| `deepCompactor` (`config.json` only) | none | `{ provider, model, thinking }` for the summaries that cover 16 messages or more, about one in sixteen. They stay in the view for months and feed every line above them, so a stronger choice there costs little. Without it, or while the main model is on another provider family, the compactor model writes them. |
| Compactor fallbacks | none | Per-provider models for the compactor, one per provider family. Same as `/optchat fallback`. Applies to the next summary. |
| Subagent model | Sonnet, newest, medium | Same as `/optchat agents model`. Applies to new subagents. |
| Subagent fallbacks | none | Per-provider models for subagents, one per provider family. Same as `/optchat agents fallback`. Applies to subagents started after this. |
| Subagent levels | 1 | 1: only the main agent starts subagents. 2 or more: subagents may start their own, that many levels deep. Applies to subagents started or resumed after the change. |
| Max active agents | 8 | Subagents running at once in the profile, all levels together, so it also caps how deep a chain can go. |
| Group subagent reports | off | Off: each subagent reports as soon as it finishes (the recipe). On: the subagents started by one spawn report together, in one message once the last of them finishes. Applies to the next spawn. |
| Previous exchange | off | On: replays your last request and answer in full with the next turn, left out when over the limit. Off is the recipe: nothing carries over between turns. |
| Previous exchange limit | 16 KB | A larger last exchange is left out. |
| Memory search | off | Gives the agent, and subagents started or resumed after the change, a `search` tool over your original messages: plain text matching, newest first, never the summaries. Off is the recipe: zoom and date only. Applies from the next turn. |
| Sync: status file | off | Keeps `~/.optchat/status.md` current with this chat, so agents outside OptChat (Codex, Claude Code) can read what is going on: its oldest and newest memory lines (16 KB at most; what is left out is named) and its operational state. Written by code from memory, never a model: debounced after memory changes, at the end of each turn, on model switches and on exit; unchanged content is not rewritten. Point other agents at it from their AGENTS.md. |
| Sync: OptMem notes | off | Sends each finished block of 64 messages to [OptMem](https://github.com/lennix1337/OptMem) by running its binary, `memo note` (`~/.optmem/memo.exe` on Windows, `~/.optmem/memo` elsewhere; `OPTCHAT_MEMO` overrides it), as `[optchat a-b k/n]` notes of at most 280 bytes cut from the block's summary, so `memo recall` finds this chat's history. Starts at the newest finished block. A cursor in the profile (`optmem-sync.json`) sends each note once, a note already in OptMem's log is not resent after a crash, and a failure warns once and retries every minute. |
| Sync: ai-memory | off | Writes this chat to a local [ai-memory](https://github.com/akitaonrails/ai-memory) server (project `optchat`, workspace `default`) through its MCP endpoint (`AI_MEMORY_SERVER_URL`, default `http://127.0.0.1:49374`; token from `AI_MEMORY_AUTH_TOKEN` or the installer's `auth-token`): one page per finished block of 64 messages, `<profile>/blocks/<first>-<last>.md`, holding a lossy block summary plus dated, explicitly typed representations: original user text (or bounded excerpts with full-source SHA-256 and zoom references), imported origins, and generated summaries for other message kinds. Summary text is never presented as an exact user quotation. All content remains historical evidence, not authorization. Then `<profile>/status.md` follows each block. Starts at block 0, so turning it on imports the whole history. A cursor in the profile (`ai-memory-sync.json`) writes each block once; page paths are fixed, so a write cut off by a crash is redone in place. A failure warns once and retries every minute. |
| Summary size tolerance | 512 bytes | The compactor targets 448 UTF-8 bytes for headroom below 512; a longer line up to this size is kept instead of retried. After five tries, the shortest complete line is kept even above this target, but must still be smaller than its source. Actual bytes count toward the view budget. |
| Compactor full prompt | on | On: each compaction carries the turns' whole system prompt (the recipe, where it shares their cache). Off: each compaction gets only OptChat's recipe prompt and the messages it summarizes. For a compactor on another model than the turns, which shares no cache with them: about 4K tokens a call instead of 24K or more. |
| Import: summaries at once | 8 | Summaries an import builds at once, 1–64. Higher is faster but less accurate and uses more provider capacity; chat always runs 8. |
| Shell notices | every end | What the model hears when a background shell ends: every end, failures only (a non-zero exit or an error), or never. A `shell_start` call can set its own `notify`. Applies to shells started after the change. |
| Turn refresh threshold | 30% | Move completed exchanges into memory and continue with a fresh context when a run reaches this share of the model window. 0% disables it. Applies from the next call. |
| Memory view | 128 KB | The size the main agent's view of the memory grows to before it merges down to half. A larger view shows more of the past without a zoom and makes every call read more. A context budget cap can lower it. Subagents that start from the chat get the same view. Applies when the profile next opens. |
| Turns kept word for word | 64K tokens | A new turn goes on from the last request, with the earlier turns word for word, while the prompt cache is warm (4.5 minutes), the model is the same and they fit in this many tokens. Then they move into the view together, as they do in a turn that passes its refresh cap. Over a week of one profile 77% of turns could go on this way; together with the view's merge order, the share of names, paths and PRs those turns took from memory that was in sight rose from 33% to 45%. Your own turn after an automatic one, `/undo` and a model switch start from the view. 0: every turn starts from the view, as in the recipe. |
| Turn refresh cap | 0 K tokens | Refresh the main agent's turn at this many tokens when that comes before the threshold, so a 1M-token window does not re-read a 300K-token turn on every call. 0 means no cap; `OPTCHAT_REFRESH_TOKENS` (in tokens) overrides it. Applies from the next call. |
| Worker compaction point | 200000 tokens | A contract worker (a subagent started with a `kind`) compacts with Pi's own compactor at this many context tokens instead of at its window share (about 348K on a 1M-token window), so a long worker does not re-read a huge transcript on every call. Never later than the child's normal budget or price tier. Subagents without a kind and the main agent are not affected. 0 keeps the old threshold. Applies to workers started or resumed after the change. |
| Heartbeat | 0 min (off) | After the chat has sat idle this long in interactive Pi, the compactor model (thinking off) reads why the last turn ended, the running agents and shells, the operational state, the profile's heartbeat plan and the newest 24 KB of the view, and answers `WAKE: <next step>` or `SLEEP: <reason>`. The check only wakes: a wake sends the main agent an `[OptChat heartbeat]` report that starts one turn, carrying the suggestion and the plan, and the main agent does the work. The plan is the `heartbeat` entry of `config.json`: `{ "jobs": [...], "allowed": [...], "never": [...] }`, each a list of text. On every wake, the main agent reassesses current impact, urgency, evidence, effort and blockers and explains its choice. Jobs and the check suggestion are candidates, not fixed priorities or a category-rotation schedule; explicit current operator priorities and permission limits prevail. Without one, the jobs are stalled and unfinished work, allowed is branch work, checks and a pull request left ready for review, and never is merge, deploy, release, production writes, outside messages, paid generation and account changes. A quiet or failed check runs again one interval later, for as long as the chat stays idle. A question the agent left that the operator's earlier words already answer does not count as waiting on them. Checks are logged as `heartbeat` in usage. **Wake report:** each wake is kept in `heartbeat.json` (`wakeLog`, newest 48 within 7 days) with its time, trigger (fixed schedule, or the check's reason), when its turn ended, the turn's final reply (300 characters), its tool-call count and the `git commit` / `git push` results it made (`commit <sha> <branch>`, `push <old>..<new> <branch>`, read from successful `bash`/`powershell` git commands) and the pull request each successful `crew accept` opened (`pr <url>`, read from its answer; a refused or uncertain accept records none); an operator message or Esc during the wake marks it `interrupted`, an errored turn `error`, and one whose turn never settled (the session ended) `unsettled`. Read it with `/heartbeat`. **Quota gate:** before any radar, check or wake the heartbeat reads the cached quota that pi-multi-account keeps (never a model call) and starts no wake while every route a wake could use is out: the main account (its `wakeModel`, else the main model), the other accounts of its family and, unless `"wakeRouteAcrossFamilies": false` is set in `config.json`, the other families' `wakeModel` entries. The first free route runs the wake and is recorded as `model` in its `wakeLog` entry; a blocked tick is logged as a `SLEEP` check (`quota: every route out until HH:MM (UTC-3)`) and the next tick after the earliest comeback wakes again. A wake that ends on a usage-limit error blocks its provider for the minutes the error names ("Try again in ~120 min", at most 6 h), else 30, 60, 120, 240 min per consecutive failure; a wake that ends well clears it (`routeBlocks` in `heartbeat.json`, with `daily` counters of wakes, errors and skipped ticks for 30 days). **Work queue:** `heartbeat-queue.md` in the profile folder is a checklist you can edit: `- [ ] item` open, `- [x] item` done, `- [!] item (why)` blocked. A wake shows one open item and the file as a candidate, asks the agent to inspect other open items and compare useful work before selecting one delivery, and never instructs it to drain the queue. Tick `- [x]` only after delivery, or mark `- [!]` with a concrete blocker; not being selected is not a blocker. An item marked `- [!]`, or annotated `blocked:` / `(blocked ...)` / `[blocked]`, is never taken, and the plan's `allowed` and `never` still bind queue work. The cheap check also sees the next open item. **Radar:** `heartbeatRadar` in `config.json` names a command as a list of text (for example `["node", "C:/projetos/dotfiles/payload/tools/radar/radar.mjs"]`). Before each check or fixed-schedule wake of an idle chat, OptChat runs it (60 s timeout, output capped at 4000 characters), saves the result to `radar.md` in the profile folder, and shows it to the cheap check and to the woken turn as a read-only snapshot, data and not permission. A radar that fails, times out or prints nothing shows as one `Wake radar unavailable: <reason>` line instead of being dropped. If the operator speaks while the radar or the check is running, that idle stretch neither checks nor wakes; their own turn re-arms the heartbeat. **Wake model:** `wakeModel` in `config.json` (`{ "provider", "model", "thinking" }`, or a list with one per provider family, e.g. `anthropic/claude-sonnet-5-5` and `openai-codex/gpt-6.1-terra`) runs each wake on the entry for the main model's family instead of the main model, on the account the main model is serving (an entry for that exact account wins); the main model and its effort come back when the wake's turn settles. The model it switched from is kept in `wake-restore.json` in the profile folder, so a `/reload` or crash mid-wake still puts it back when the profile opens. If the session left the wake model during the wake (a pi-multi-account failover to another provider, or `/model`), that choice stands and nothing is switched back; after a rotation to another account of the same family, the main model comes back on that account. A family without an entry, or an unavailable model, keeps the wake on the main model. Unset: wakes use the main model. |
| Machine notices on wake model | on | When `wakeModel` is configured, gitwatch, reload resumes and shell completions that start their own turn use it; user messages do not, and one that lands inside such a turn brings the main model back for the rest of it. Set `machineTurnsOnWakeModel` to `false` in the profile config to disable this. |
| Heartbeat: fixed schedule | off | On: every heartbeat interval of idle time wakes the main agent with the plan, without asking the compactor model first (no check cost). A busy chat and the daily wake cap still apply. **Radar gate (no model call):** when a radar is configured, a scheduled interval is skipped if the radar reads the same as at the last wake, after that wake settled as `done`, and the mission has no open task. The comparison ignores what changes on every read (the radar header time, item ages such as `updated 6h ago`, probe latency and free-disk figures). A skip is kept in `heartbeat.json` as a `SLEEP` check, `radar unchanged since last wake`. At most three intervals are skipped in a row, so a 15-minute schedule still wakes about hourly. An unavailable radar, an interrupted or errored previous wake, or an open mission task always wakes. **Previous wake:** the woken turn is told the previous wake's time (Brasília, UTC-3), its outcome and its reply, and asked to close first what that wake left open or unconfirmed (for example a CI run still running) before starting new work. **Language:** the woken turn writes its final report in Portuguese (pt-BR), with times in Brasília time (UTC-3). |
| Heartbeat wakes per day | 6 | The most turns the heartbeat may start in any 24 hours (counted in the profile's `heartbeat.json`, so a reload does not reset it); past it, a wake is shown as a notice instead. A quarter of them (rounded down) is kept for what is urgent (an unanswered message, an overdue commitment, a last turn that ended in an error), so scheduled and mission wakes, and news about a project, never use up the whole day. |
| Router mode | off | The main agent routes and reports and does not execute: its tools leave out the execution tools (`bash`, `powershell`, `edit`, `write`, `shell_start`, `codemode`, `browser_harness`, `desktop`, `project_checks`), so long work goes to workers started with `spawn`. A worker's report reaches it bounded (8 KB, with pointers to the run and its transcript) instead of the whole chat, and a task or guidance over 8 KB is refused, not cut. Applies from the next turn. |
| Manager mode | off | The main agent manages a crew: it decides, plans, writes contracts and reviews, and hands edits, builds and tests to workers started with `spawn` and a `kind`: `code`, `mechanical`, `hard` and `plan` (`plan` is a read-only scout). Each kind has one route per provider family (defaults: Sonnet at medium, low, high and high; Codex `sol` high, `luna` medium, `sol` high and `sol` high). A `spawn` with no `model` takes the account by the cached quota: first the other accounts whose week would expire unused, soonest reset first, then Claude, which the main agent lives on; never one that is blocked, has no current reading or is at 90% in either window; `hard` stays on Claude. Workers started together count against the account they were given, and the answer says in a few words what decided. Without a readable quota the route of the main model's family is used. The profile's `teamModel` names the everyday model of each provider family in one place (`[{ provider, model, thinking }]`): wakes and every worker kind use it. `workerModels` (one list per kind) and `wakeModel` override it only for the family they name. A worker task must be a contract (lines `Goal:`, `Acceptance:`, `Evidence:`, `Authority:`) and the worker starts from its area's charter and capped memory (`crew/<area>/` in the profile, 4 KB and 6 KB) instead of the main chat. The specialist keeps that memory itself with `specialist_memory` (`edits` of `oldText`/`newText`, each matched once, an empty `newText` deletes, `append` adds a line, all or none); a patrol or an unattended run only reads it, and no approval waits. A specialist cannot add, change or delete a line marked `(operator)`. The manager corrects any line with the same `edit` of the `crew` tool; its `write` only fills an empty memory, so it never replaces a line the manager has not read. A write or edit over its cap is refused with the current, resulting and excess bytes and the three longest lines, and a successful one reports `bytes/cap`. A code worker's report also ends with its branch state (branch, commits ahead of origin/main, diff stat, a warning for a dirty tree), and `crew accept` (`run`, `title`, `text` for the PR description) ships its committed branch in one call: it refuses a dirty tree or a branch with no commits ahead, runs `ship` (push, PR, auto-merge queue; an uncertain effect is returned, never retried), and adds the PR to the open commitments linked to the run. What the Revisor objects to goes back to the worker by itself; from the third round on it only leaves notes. There is one specialist per area of work, and an area is one file: `crew/<area>/charter.md`, whose header (between two `---` lines) gives its `name`, its `repos` (separated by commas, `*` at the end for any ending) and optionally its Slack `icon` (an HTTPS URL or an `:emoji:`) and `channel` (with `prs: off`, without the PR notices). A charter with a `name` and no `repos` is a person with no area: only a name and an icon for Slack (`crew/ajudante` is the one of a job in no area). That header is the only place that ties a repo to an area: worker briefs, radar signals, the channel of a post and the panel all read it. A `project` may be the area's folder, name, channel or one of its repos; one in no area is refused with the list. A repo of no area still gets workers, without a specialist brief. A folder whose charter's header has no name is neither: its memory reaches no worker, and Pi names it when the profile opens and in `crew list`. Each area also keeps a history (`crew/<area>/log`): one entry per finished worker run, and one of at most 500 bytes for a turn the operator opened in which the main agent itself changed that area alone. One writer per repo: a `code`, `mechanical` or `hard` worker is refused where another already works in the same git checkout (give it a worktree as `cwd`); `plan` workers are exempt. Applies from the next turn. |
| `workerCeiling` (`config.json` only) | none | The highest effort a worker may run, per model family, e.g. `{"sonnet":"high","opus":"medium","astra":"low"}`. A model of no family goes by its provider, e.g. `"commandcode":"max"`. A worker of a family left out is refused; a higher effort is lowered and the spawn answer says so. It covers every way a worker gets a model (route, `model` and `thinking` on `spawn`, resume, `retarget`, account rotation). The main chat, compactors and council are not limited. |
| `models.md` in the profile folder | none | In manager mode its first 3 KB follow the manager document, where the main agent picks each task's model. A change is read once the prompt cache is cold. A model id never offered before by an account in use is announced to the main agent once (`seen-models.json`; needs the assistant service). `node scripts/crew-stats.mjs <profile> --json` gives the run evidence per kind, model and effort. |
| Stalled worker notice | 15 min | A running subagent silent this long is reported to its parent once, by a watcher that makes no model call. 0: off. |

Numbers must be whole numbers of at least 1; the refresh threshold is 0–90%. Missing keys in an older `config.json` take their defaults.

**Upgrading from 0.6.x:** subagent levels used to be fixed at 3 and now default to 1, so subagents no longer start their own subagents until you set Subagent levels to 2 or 3.

![Settings page](docs/screenshots/settings.png)

## Production deploys

A production deploy runs in the foreground of the main session, never through a worker, and the machine stays quiet while it runs. OptChat knows when one is in flight (src/deploy.ts): a `bash`, `powershell` or `shell_start` command that runs `deploy-web.ps1`, `deploy-prod.ps1`, `deploy-all.ps1`, `deploy-changed.ps1` or `run-rollout*.ps1` (a `-PlanOnly`/`-WhatIf` run does not count) marks it until that call or shell ends. The profile's `deployCommands` in `config.json` adds entry points: script names with `*`, or a command prefix such as `"fly deploy"`. While one is in flight, `spawn` and `subagent` launches are refused ("Deploy em andamento desde HH:MM…"); the workers already running get one message to hold heavy local work (suites, builds, hooks) and one when the deploy is over; and the `[OptChat status]` note shows the deploy line.

## Subagents

Ask in plain words, for example: "Spawn an agent to investigate this repository and report back."

- Children get the profile's memory view (frozen at launch), its instructions, read-only `zoom`/`date`, and normal coding tools plus your installed extensions.
- Children also get the Pi built-in extensions the main session loaded: MCP, codemode and tool search. Your MCP servers (`~/.pi/agent/mcp.json`, the project's `.pi/mcp.json`) work in subagents, with the sign-ins you made in Pi. If MCP is off in the main session (`--no-mcp`, `-builtin:mcp` in settings, or an extension that replaces `/mcp`), it is off in subagents too. Each subagent opens its own server connections (stdio servers start once per subagent) and closes them when it ends.
- Each child reports to its parent as soon as it finishes, as one message starting `[id]`. A stopped or failed child reports its stop or error text. Turn **Group subagent reports** on to have the children of one spawn report together: when the last of them finishes, their reports reach the parent as one message, `[id] report` each, in spawn order. Each finished report is journaled right away, so if Pi dies before the rest finish, the reports it already has are delivered at the next start. Messages sent with `tell_parent`, connected windows and their handoffs are never held back, and a child resumed with `tell` reports on its own. The parent stays alive to receive reports; it never polls. A `[OptChat status]` note names currently working agents at the end of a new request; it is not user text. Use `zoom(agent: "id")` to inspect a live or saved agent transcript, in pages.
- In the main chat, subagent messages and reports appear in a dark grey box labelled `↳ subagent <id> · still running` or `· report`, so they don't look like something you typed. The model still receives them as ordinary user messages; memory logs them as kind `work` (older logs hold them as `user` messages starting `[id]`). (One exception: reports recovered at startup, before your first message in the session, still show as plain user messages.)
- The parent can send a running child guidance with `tell`, and the child can message its parent mid-run with `tell_parent` (a finding, a recommendation or a question, never progress). It reaches the parent like a report, marked "still running": between tool calls if the parent is busy, or waking it if it's waiting. An idle main agent reads it with its next turn; one that asks something (a `?` that ends a sentence) gives it a turn at once. On Slack, each job of the main agent shows as one thread (see the assistant README).
- `tell` to a finished child resumes it: the same agent (ID, parent, model, directory) reopens its saved transcript, gets the message as a new prompt, and sends a new report. This also works for children from earlier Pi sessions. Only the agent that started the child can resume it, and the resumed child takes one active slot. Connected windows can't be resumed, and a child whose transcript is missing must be spawned fresh.
- By default only the main agent starts subagents. Set **Subagent levels** in `/optchat settings` to let them delegate further (3 means child, grandchild, great-grandchild).
- **Max active agents** (8 by default) caps how many agents can be active per profile, including parents waiting on descendants. Going over a limit returns an error; there is no queue.
- Stopping an agent stops its whole subtree. A failed parent stops its descendants.
- Agents run inside the Pi process. Closing Pi stops them; there is no detached mode.

## Recovery safety and operational state

`operational_state` records what you allowed or forbade (a grant with `allow: false`), and nothing else, outside the narrative summary tree. Each record cites an original memory message and keeps the entire direct, non-imported user source, never a paraphrase or partial permission. Records do not grant permission. Updates explicitly supersede earlier entries. Each turn shows only what is in force: your prohibitions, and the orders of the last 12 hours, which is as long as one can lift an `ask` rule. Records of the older kinds (objective, decision, constraint, change, check) still load and are not shown. State is bounded and included in the main request budget rather than silently added after fitting. It is rendered with the view once per turn (and at a mid-turn refresh), so a record made during a turn reaches the model in that call's result and the next turn's view, and the turn's cached run is not written again.

Before an effectful tool runs, OptChat durably records an intent in `operations.json`. Main and child sessions share this journal. An interrupted call with no recorded response, or an error response that cannot rule out partial effects, blocks further effectful calls until reconciliation. Built-in exact-name read tools, trusted installed tools annotated `readOnlyHint: true`, and `operation_state` remain available. Inspect the external state independently, then resolve the operation with an observation evidence reference; never repeat a mutation merely to find out whether it happened. A successful tool response is still **not** proof of an externally verified outcome.

This is conservative recovery, not distributed exactly-once execution or a sandbox: unknown tools (including Code Mode wrappers and most shell commands) are treated as effectful. A small Bash diagnostic grammar recognizes only `pwd`, `ls`, `cat`, `head`, `tail`, `wc`, and `grep`, optionally joined by pipes, `&&`, `||`, or `;`. These read-only calls remain available behind a recovery barrier and do not create uncertain effects on a nonzero exit. Expansions, redirections, escapes, multiline scripts, Git helpers and unrecognized commands remain conservative; a nonzero exit alone never makes a mutation safe. Read-only tool names, shell utilities and author-provided annotations rely on trusted installed definitions, not verified sandbox guarantees. User terminal commands bypass extension hooks. Remote APIs still need their own idempotency keys. Recovery evidence is an explicit agent/operator assertion, not automatically verified by the journal. Raw tool arguments/results are not copied into the operation journal; originals remain in their transcripts.

## Context fidelity and request budgets

For old-topic resumption, exact passage lookup inside a known tree branch, or conflicting historical decisions, use the packaged **optchat-memory** skill. [Resolution-on-demand design, navigation and benchmarks](docs/resolution-on-demand.md) describe bounded reference focus, scoped literal zoom and retrieval-oriented summaries. Originals and chronological tree order remain unchanged; source updates need `/reload`.

Turn refresh keeps live user instructions and custom messages verbatim, including image-bearing tasks, while older executed exchanges move into memory. Tool-result previews stay bounded, but their complete text is persisted and recoverable with paged `zoom`; `zoom(agent)` likewise pages complete child-result text. Child transcripts remain text-only and do not recover image attachments.

Request budgeting uses Pi's estimate of the assembled prompt, active tool schemas, memory and live messages, with the model's output allowance and an additional 5% margin reserved. Existing summary nodes can coarsen the view without deleting originals. If retained instructions still cannot fit, OptChat aborts explicitly rather than silently dropping them. These are conservative estimates, not exact provider tokenizer counts.

### Context performance

Large shell results, safe grep matches, and supported Google Analytics MCP reports can reach the model as a deterministic preview with a session-scoped, searchable original (`output_read`); canonical evidence and the operation journal stay intact. MCP projection is restricted to `mcp__google_analytics__run_report` and `mcp__google_analytics__run_realtime_report` with recognized report shapes; errors, control tools, and unknown shapes stay intact. Storage failure falls back to the original. `/optchat-perf` shows numeric request-size and stage-latency diagnostics without an LLM call, including each tool's own execution time (count, errors signalled by Pi, total, average, p50, p90, max per tool name). Focused child history is an opt-in setting, enabled automatically only for a child model whose price rises past a prompt size; such a child also compacts before that size (see `docs/context-performance.md`).

The model's declared tools are a fixed part of every request. `lazyTools` in the profile's `config.json` (default: lsp, repl, web_search, fetch_content, get_search_content, bg_wait, vault_run, vault_list, source_check, create_goal, transcribe_file, gitwatch, project_checks, project_evidence, get_goal, subagents_enable, which made under 0.1% of calls) keeps those tools active and callable from `codemode` as `tools.<name>(args)` but leaves their declarations out of the request; the prompt's `on_demand_tools` index gives each one's arguments and `describeTool("<name>")` the rules. It applies only while `codemode` is declared, and only to tools a script can call: a `model-only` tool such as pi-subagents' `subagent_supervisor` keeps its declaration even when listed, because nothing else reaches it. `"lazyTools": []` declares every tool again. `node scripts/prefix-measure.mjs` measures the fixed prefix (system prompt and declarations) of the real Pi CLI against a local fake provider, with no provider call.

The Agents panel includes an actual `model(thinking)` column (for example `gpt-6-luna(xhigh)`), using effective SDK reasoning levels rather than current profile defaults. [Retention, privacy, offline benchmarks and limitations](docs/context-performance.md).

## Agents, usage and activity inspector

An **Agents | Usage | Activity | Shells** bar sits below the input. **Shells** shows the active count, keeping it visible in a compact layout on narrow terminals.

| Key | Action |
| --- | --- |
| **Down** (empty input) | Focus the bar |
| **Left/Right**, **Enter** | Pick and open a section |
| **Escape**, **Up**, or typing | Back to the editor |
| **F6** | Open Agents directly, keeping your draft |
| **Tab** | Cycle Agents, Usage, Activity and Shells |

Set a different shortcut with `OPTCHAT_INSPECT_KEY=ctrl+shift+a pi`. If another extension supplies a custom editor, OptChat leaves its Down key alone; use the shortcut or commands instead.

**Shells** (`/optchat shells`) lists this session's model-invoked Bash/PowerShell calls, including subagent calls and nested Code Mode calls when Pi emits their execution events. It shows command, state, foreground/background mode and duration; **Enter** opens bounded, scrollable output and the working directory. **End** jumps to the latest output; **Escape** returns to the list. Foreground shells keep their existing Pi/agent interruption controls; inspecting them never cancels a turn.

A bash command of the main agent that is still running after 30 s goes on in a background shell by itself: the call returns the shell ID, the turn continues, and a `[shell <id>]` message follows when the command ends. When you write while a command runs, it leaves the turn after 2 s, so the answer does not wait for it. A command that ends before that returns its output in the call. (`longCommandMover` in `src/shells.ts`)

A heartbeat wake waits up to 30 minutes for a shell it started that ends (a suite, a build, a render) and goes on with its result. It does not wait for a server, a watcher or a tunnel, and it stops waiting as soon as you write or press Esc. The end of a shell it did not wait for arrives later as an ordinary notice, and the turn that notice starts keeps the limits of a wake.

For explicitly requested background work, the model can use **shell_start** (local Bash), **shell_status** and **shell_stop**. These jobs return immediately and remain inspectable after the turn ends. When one ends, fails, times out or is stopped, OptChat sends the model a single `[shell <id>]` message with its state, exit code, duration, command and the bounded end of its output (the full output path when Bash kept one), between tool calls or as a new turn, so the model never needs to poll; each such report can start one model turn. A `bash` call that sleeps 15 s or more and then asks GitHub, or loops until a process ends, is refused before it runs (`src/sleep-poll-guard.ts`): the end of a shell and of a CI run arrive as messages. A `git commit` that would run a pre-commit hook (`core.hooksPath`, `.husky/pre-commit` or `.git/hooks/pre-commit`) is refused in a bash call with a timeout under 900 s (a call without a timeout waits for the hook and runs), in any session: run it with `shell_start` or give the call a timeout of at least 900 s, so a slow hook cannot outlive the call and leave the commit uncertain; `--no-verify` and `--dry-run` are not affected. `notify` on `shell_start` (default: the profile's **Shell notices** setting) picks which ends are reported: every end, failures only, or none. `alert` is a regular expression: plain text is case-sensitive, and `/pattern/flags` takes the flags `i`, `m`, `s` or `u` (for example `/merged|fail/i`); when a new output line matches, the model gets that line with the two before it, the first match at once and then at most one alert every 10 seconds, with the matches in between counted, so a noisy pattern cannot flood turns. The status line lists running shells next to running agents. Select a running managed job, press **K**, then **Enter** to stop it; **Escape** cancels confirmation. A `/reload` (or `self_reload`) leaves managed jobs running under the same IDs: the reloaded profile adopts them, `shell_status`/`shell_stop` keep working, and an end that came during the reload is reported once it is back (an alert in that gap is not sent, but the end report counts all matches). Closing Pi or changing profiles stops managed jobs via Pi's native process-tree cancellation. History is memory-only, with the latest 50 finished jobs and a bounded output tail. `!`/`!!` commands, external processes and deliberately detached descendants are not tracked; this is not an OS process manager. Commands/output can contain sensitive data: do not share the panel without reviewing it.

**Agents** lists runs as a tree with state, elapsed time, current tool, and last activity. Interrupted runs are resumed when the interactive profile opens again. Navigate with **Up/Down**, **Page Up/Down**, **Home/End**, and press **M** to pick the subagent model.

Runs started by **pi-subagents** appear in the same list, marked with `π`. OptChat reads what pi-subagents already writes (each async run's status file, the live record of a working foreground child, and the saved foreground runs) and shows the run's real agent, model and thinking level, recovered from the run's own session when the saved metadata leaves them out. A run with several steps is one row per step. **Enter** opens that transcript read-only, and while the run is live you can steer it, interrupt it or stop it: an async run is reached through pi-subagents' own control inbox, so it answers from any Pi session, while a foreground child lives in the session that started it and can only be steered or paused from there. **D** twice stops a live `π` run, pauses a foreground child, or hides a finished one from this panel (hiding keeps the run and its artifacts in pi-subagents). OptChat never writes into pi-subagents' run data.

**Enter** swaps the screen to that agent's conversation, drawn with Pi's own chat components, so it reads like the main chat: its task, replies, and collapsed tool calls, following live output. Typing and **Enter** send it guidance. Guidance from the main agent and reports from the agent's own agents show in labelled boxes, so only your own messages look typed. **Escape** goes back to the main chat.

| Key | Action |
| --- | --- |
| **Escape** | Clear a draft, else back to the main chat |
| **Ctrl+C** | Clear a draft, else interrupt the agent's current step. Never ends the agent: queued messages go to it at once and it carries on; with none queued it waits for you (**interrupted · waiting for you**) until your next message, or a `tell` from the main agent, resumes it |
| **Up** (empty input) | Take your newest queued message back to edit; send it again, or clear it to drop it |
| **Ctrl+X** twice | Stop this agent and the agents it started (the only key that ends it) |
| **Page Up/Down**, mouse wheel | Scroll; back at the bottom it follows again. The wheel needs Pi's default fullscreen mode |
| **Ctrl+O** | Expand tool output (Pi's own toggle) |

Guidance shows as queued until delivered, or undelivered if the child stops first. When you interrupt an agent with nothing queued, the agent that started it gets a one-line note instead of a report, so it isn't left waiting. Guidance you send is also saved in main memory. Reasoning is not shown. Transcripts stay browsable after restart, and browsing them makes no model calls.

**Usage** shows this session, last hour, today, last 7 days, or all time (**Left/Right**): one row per role, provider, and model (main agent, subagents, compactor, imports), with an estimated API cost, share of the total, output tokens, and how much input came from the cache. Older records without a provider are labeled `unknown`; sub-cent estimates remain visible.

![Usage page](docs/screenshots/usage.png)

**Activity** is a memory gauge: how many messages the profile holds and how much of the 128 KB view they fill, then either **Settled** or **Catching up · 12 of 40 summaries** with a progress bar counted from when the backlog last grew from empty. If summarizing keeps failing, the last error and the retry countdown show under it. A turn waiting for summaries shows the same error next to its spinner, usually a summarizer model you aren't logged in to (`/optchat model`). Once every summary it waits for has failed, the turn goes on, with "(not summarized yet: zoom it)" in place of the missing lines, and the failed summaries are tried again with your next message. It also counts running agents, and interrupted ones waiting for you; their list is on Agents. While summaries or agents are at work, the bar's Activity item gets a **●**.

![Activity page](docs/screenshots/activity.png)

- Costs are model API-rate estimates, not provider bills. `$0.00` can mean a zero or missing model rate, not confirmed free usage.
- Record counts are not request counts; retries and tool overhead can add records.
- Main-agent tracking starts with v0.3.0 (resumed sessions are backfilled). Older records without a parent session are left out of **This session**.
- All views are limited to the active profile.

## Import history

Pick the destination profile, then run `/optchat import`.

1. **Source**: Claude Code (`~/.claude/projects`), Claude Code memories, Codex (`~/.codex/sessions`, `~/.codex/archived_sessions`), Pi / OMP (`~/.pi/agent/sessions`, `~/.omp/agent/sessions`, and each OMP profile's `~/.omp/profiles/<name>/agent/sessions`; both write the same session format), or a ChatGPT export (ZIP, folder, or `conversations.json`; ZIP needs `unzip`). Scanning is local and makes no model calls.
2. **Select**: for Claude Code, its memories, Codex, and Pi / OMP, pick projects (busiest first), optionally filter by start date, then take all conversations or pick some. **Tab** toggles (and **Space** when the filter is empty), **Enter** continues, type to filter, **Ctrl+A**/**Ctrl+D** select/clear matches, **Esc** cancels. Nothing is classified as work or personal for you.
3. **Mode** (only if the profile already has history):
   - **Append**: keep existing summaries and add the import. Faster and cheaper.
   - **Rebuild by conversation start date**: regenerate the whole tree, ordered by conversation start.
4. **Preview**: destination, new and duplicate counts, text size, rough token estimate, and compactor. This is not a price quote: a big import costs about 3x that estimate in compactor input, because every message is summarized and then re-read in merges, each with the memory view as (mostly cached) context.

**What gets imported**: user messages and final assistant replies, with original dates and source labels, as in Victor's recipe. Tool calls and results, intermediate commentary, reasoning, subagent transcripts, replayed context, and image/audio/file bytes are left out. So is the output Claude Code logs for slash and shell commands; the command itself stays as typed (`/name args` or `!command`). So are the context messages Codex injects, such as the AGENTS.md instructions and the environment context, and the messages OMP injects (reminders, background job notices). Pi / OMP keep `/skill:name args`, `!command` and `$code` as typed, without the skill's text or the output; `!!` and `$$` commands, kept from the model, stay out. Dropped text never becomes a conversation's title. ChatGPT alternate branches are labelled as alternatives, and so are Pi / OMP branches left by a rewind (`[alternate branch]`). Pi sessions that ran under OptChat are skipped: their messages are already in a profile's memory. A forked session adds only its new messages. Imported records are marked as historical so old requests are not treated as new instructions.

**Claude Code memories**: the auto-memory topic files in `~/.claude/projects/*/memory/` (not `MEMORY.md`, which only indexes them), picked by project. Each file becomes one dated note in the memory tree, not part of the prompt. An edited file comes in again as a newer note.

**Duplicates**: re-importing skips messages already present, even if titles or paths changed. A resumed Claude Code session copies earlier messages into its own file; those copies are matched by message id and text, so they come in once, also against messages an earlier import stored. Changed source messages can appear as a separate historical version.

**Pausing**: **Pause import** (or Escape) saves progress, and so does restarting Pi. `/optchat import` then offers **Resume** or **Discard staged import**. While an import is pending, chat in that profile is blocked; other profiles still work. Imports need the main agent and its subagents to be idle.

**Safety**: imports build a new memory generation and switch to it only when the whole tree is ready. The previous generation stays on disk. Source files are never modified.

Damaged or unsupported records are listed before you start, so you can cancel or continue without them. Conversations that disappear during the scan are skipped with a warning.

See OpenAI's guides on [exporting ChatGPT data](https://help.openai.com/en/articles/7260999-exporting-your-chatgpt-history-and-data) and the [conversation file format](https://help.openai.com/en/articles/9106926-transfer-exported-conversations-between-chatgpt-accounts).

## Connected windows

Each profile is locked to one Pi process. If you open the same profile in a second terminal, Pi offers to connect it to the original window as a subagent, or to go back to the profile picker.

- Your first message starts a subagent in the second window's working directory. Later messages continue the same conversation.
- The window looks like a normal Pi chat: replies, tool calls with their output and running time, the working spinner, and reports from the subagent's own agents in the dark box. Ctrl+O expands tool output.
- The subagent runs inside the original process, which stays the only writer of memory. It appears in the original window's inspector and uses one of the 8 agent slots. While it is open, the original window can't switch profile or import.
- The main agent is told when the conversation starts. Use `/tell-main <message>` to message it yourself; the subagent can use `tell_parent`, and the main agent replies with `tell`. Routine turns don't wake the main agent.
- Run `/complete` when done. The window closes, remaining work stops, and the compactor writes a handoff for the main agent: decisions, changes, evidence, failures, unfinished work, and links to the transcripts.
- Closing or force-quitting the window also produces a handoff, marked **interrupted**.
- If the original window is closed cleanly, handoffs are delivered on next start. If it is killed, reopening the profile recovers unfinished handoffs (work is not restarted).
- Text only. For images, give the agent a file path.
- The connection is a local socket restricted to your OS user (on Windows, a named pipe with its default access rules). No daemon or server.

Handoff limits: the whole transcript is summarized in one call if it fits in about 128,000 input tokens (estimated at 4 bytes per token; less on smaller models), otherwise in chunks. Output is up to 16,000 tokens, with a 5-minute timeout per call. If summarizing fails, a labelled fallback still reports the task, last result, and transcript locations.

## Storage

Profile data lives in `~/.optchat/profiles/<name>/` (override the root with `OPTCHAT_HOME`):

| Path | Contents |
| --- | --- |
| `main/` | The conversation log (dated JSONL, no reasoning) |
| `tree/` | Summary nodes |
| `active-memory.json`, `memories/<id>/` | After an import: pointer to the active `main/` and `tree/`. Older generations are kept. |
| `imports/pending.json` | Resumable import state |
| `AGENTS.md` | Profile instructions |
| `SELF.md` | What the agent knows about itself (its accounts, logins, machines and duties), kept by the agent; 6 KB at most |
| `mission.md` | What the automatic turns work on until it is reached (see [Mission](#mission)) |
| `morning-full.md` | The latest 07:00 brief as it was sent and the full summary behind it |
| `config.json` | Compactor and subagent models, their per-provider fallbacks, settings |
| `pending-inputs.json`, `pending-reports.json` | Recovery journals |
| `runs/` | Subagent sessions and run metadata |
| `usage.jsonl` | Usage ledger, append-only; the only copy of each record |
| `usage.db` | Disposable SQLite index of `usage.jsonl` (Node's `node:sqlite`): opening reads only new lines and the usage page sums hourly totals. Delete it any time; it is rebuilt from the ledger. Without `node:sqlite` the ledger is read in full. Excluded from memory Git checkpoints |
| `operational-state.json` | What you allowed or forbade, in your words, with supersession history |
| `operations.json` | Tool intents, observed responses and recovery reconciliation (not proof of external success) |
| `recovery-diagnostics.jsonl` | Rotating metadata-only recovery incidents, excluded from memory Git checkpoints |
| `cache-diagnostics.jsonl` | One line per main Anthropic request: view blocks, marks, time since the last request, and where the view first differs from the last request's (`changedAt`: a block index for a rewrite, `null` when it only grew; `headChanged` for system/tools/model). Joined to `usage.jsonl` by date, it tells a cache miss's cause. Rotating at 1 MB, no message text, excluded from memory Git checkpoints |
| `cache-entries.json` | The view blocks earlier requests marked (digests, TTLs) and the last request's view digests, rewritten each main Anthropic request, so after `/reload` the first request still marks an entry the cache holds instead of writing the view again. No message text, excluded from memory Git checkpoints |
| `memory.html` | Snapshot from `/optchat browse` |

Each profile folder is a local Git repository, committed after each turn and on clean shutdown (memory and config; not runs, HTML, or usage). It has no remote, so it is not a backup. To back up, copy the folder while Pi is closed.

To delete a profile, delete its folder. Your original Pi sessions are kept in Pi's normal session directory.

## Good to know

- **Profiles separate memory and instructions only.** Agents keep full filesystem access and share provider credentials.
- **Tab title**: the terminal tab shows the profile and what it is doing: `π personal` while waiting for you, `● π personal` while the agent works, plus `· 2 agents` while subagents run. A connected window shows `↳ personal`, `● ↳ personal`, then `↳ personal · done` or `↳ personal · disconnected`. OptChat replaces Pi's default title and puts its own back when Pi resets it (new session, reload, rename).
- **No "posso?" for free work** ([`src/claim-check.ts`](src/claim-check.ts)): an answer, or a `slack_send`, that asks leave for what is already the agent's (Git, pull requests, merges with green checks, fixes, tests, drafts, the operator's own pages, the next step of a task he gave) goes back once with the order to do it and report it done. Questions about money, prices, ads, turning something on, production deploys, deletion, credentials, other people or bypassing a check reach him untouched, and so do open questions and choices. There is one hold per run at most, the same words are never held twice in a session, and an answer with no question is not delayed. If the turn that does the work fails or is stopped, the held answer is sent with a line saying so. An answer to WhatsApp is never held for a question: its bridge sends it when the turn ends, so what the retry did would reach nobody.
- **Use worktrees** when parallel agents edit the same repository; they share the filesystem.
- **Instructions**: the main agent and subagents get Pi's usual global and repository `AGENTS.md` files and your skills, followed by the profile's `AGENTS.md`, which comes last and wins. OptChat replaces only Pi's opening prompt. Prompt templates work in the main session only. The main agent's instructions open with a live block, `You, right now` ([`src/self.ts`](src/self.ts)): the host it runs on, its model, its workers' models, the names of the pi-vault secrets it holds (never a value) and the profile's `SELF.md`.
- **Images** you paste, or a tool returns, are kept in the profile's memory folder under `images/` (once each, shrunk to 2,048 px on the long side and about 1.5 MB with Pi's own resizer; smaller ones stay as they are). The log names each as `[image <hash>]`, and `zoom(id, 1)` returns a message's images with its text, so the agent can look again in a later turn. Summaries stay text. Imported conversations keep a text placeholder.
- **Long runs**: Pi's auto-compaction is off for the main agent. Once the current run passes the **Turn refresh threshold** (30% of the model's context window by default), completed exchanges move into memory and the turn continues with a fresh window. The task and last whole tool exchange remain verbatim; earlier steps stay available through `zoom`. `OPTCHAT_REFRESH_AT` (a fraction, such as `0.3`; `0` disables refresh) overrides the profile setting. Subagents use Pi's own compaction at about the same point.
- **Restarts**: unsent inputs are recovered into memory, and pending subagent reports are delivered. Interrupted subagents are not restarted.
- **Prompt-template inputs** can be saved twice: expanded, and later in their original form as an unanswered input, because Pi expands them after the input journal records them. Skill commands (`/skill:name`) are matched back to their journaled input and don't have this problem. Plain text chat is unaffected.

## Mission

Without a mission, a wake looks for work. With a `mission.md` in the profile, every wake works on it, whatever started the wake (the schedule or a project signal), and its interval drops to 10 minutes while a task is open (the quota pace can stretch it). You state the objective in chat and the agent writes the file; you can also edit it.

```md
# Mission
Goal: The shop pays for its own ads.
Until: 2026-12-31
Orders up to: 1840
Scope: /srv/shop
Numbers: `node /srv/shop/numbers.mjs`
Brief: `node /srv/shop/numbers.mjs --short`
Home: `node /srv/shop/numbers.mjs --home`

## Standing orders
- At most $10 a day on ads (#1702)

## Tasks
- [ ] Shorten the checkout; done when the live form asks for two fields

## Results
- 22/12 12:05 The page is live — https://shop.example, 13 carts before; read again on 23/12
```

Each fact has one owner, and the others name it by id: the goal, your rules and the tasks live here; a date and a question for you, in a commitment; what you allowed or forbade, in `operational-state.json`.

The wake reads the goal, the output of the read-only `Numbers:` command, your standing orders, your open grants for `Scope`, the last results and the next tasks. It takes the first open task to its live result, writes one line under `Results`, and goes on to the next; with fewer than three open it adds tasks from what the numbers show. A new result line counts as a delivery, with or without a commit; an old one updated does not. `Numbers:` runs in the same bash as the agent's `bash` tool. `Orders up to` says which messages of yours are already in the list, so a limit you set on one task long ago does not come back from memory as a rule.

`Brief:` prints the same for you. The Slack command `vendas`, or a short question such as `como estamos de vendas?` or `teve alguma compra?`, answers with its output at once, without a model turn and also while the agent works; a message that asks for work still goes to the agent.

`Home:` prints the card at the top of the Slack App Home, as JSON, read every few minutes: `{"card": {"title": "Today", "figures": [{"value": "3", "label": "sales", "tone": "good"}], "rows": [{"name": "Shop", "detail": "3 sales", "value": "$0.21/visit", "note": "under the limit"}], "foot": "…"}, "caption": "…", "down": ["…"], "up": "1 shop"}`. A `tone` is `good`, `warn` or `bad`; `rows` may be empty; the fields after `card` are optional Slack mrkdwn. When the command fails, the Home says the numbers were not read. It keeps being read after `Until`. The Home shows a result of today up to its ` — `, so put what changed for you first and the evidence after.

## How it follows the recipe

OptChat follows [Victor Taelin's recipe](https://gist.github.com/VictorTaelin/91837951a5ce5b38f341ec1ba1df6449) (the 2026-10-08 revision) by default:

- **The log**: append-only and flushed at each write, one owner per profile, no thoughts, tool output clipped to 30,000 characters (head and tail). A longer text is never cut: it is logged as several messages in a row, 25,000 characters each, so every one opens whole with `zoom(id, 1)`.
- **The tree**: nodes target 512 bytes (a shrinking fallback can be larger); a source that fits is its own node without a model call, each node built once and logged.
- **The view**: `id+n|text` lines without dates. It grows a line per message and, past 128,000 bytes, merges its most due pairs (`(T - last) / 2^l`, oldest first among equals, only pairs whose parent is built) in one batch down to 64,000. The batch rewrites the view from near its top, so the chat puts it off while the prompt cache is warm: it runs when a turn starts 4.5 minutes or more after the last request (an hour on Anthropic's API, where the view's older mark keeps its prompt an hour), or once the view passes 192,000 bytes. It is saved to `view.json` and loaded at start, never rebuilt.
- **One prompt**: `src/recipe-prompt.ts` holds the recipe's system prompt for turns and compactions, verbatim but for the agent's name, its kinds (`talk` for replies, reports starting "[id] "), `zoom(agent: "id")` for the recipe's `zoom("Name")`, no paragraph on computers, and one line under "# Turns" saying only a task starting "Compaction:" is a compaction. Your instructions follow it.
- **Turns**: a turn waits for the summaries before it, renders the view before logging your message, and starts from a fresh context: nothing carries over. Per-turn state (the working directory) goes after the view, not in the system prompt.
- **Compactions**: a call like a turn, with the turns' system prompt and tools (never called) once a turn has built them, then its own view (the chat's merged further, to 16,000-32,000 bytes, ending at the node and stopping at the first line not built yet) and the recipe's task with its 512-dash ruler and a UTF-8 safety target. An oversized line gets measured correction feedback, including the real source-bound limit, for up to 5 tries. The shortest complete shrinking reply is then kept, even above the target; actual bytes count toward the view budget. Partial or non-shrinking replies are rejected. Nothing is silently truncated. Up to 8 run at once; a message's node starts once fewer than 8 lines before it are unbuilt; ready nodes are queued, never searched for. A failed call is retried twice with backoff when it fails before a response (see Long runs and compactor diagnostics), then again at the next message.
- **The cache** (Anthropic): the view in blocks of 4 lines, a mark on the last whole block and one at the request's end, 5-minute entries, and on the main agent and subagents the system prompt and the view's older mark take 1-hour entries (one hour on Anthropic's API, including pi-multi-account's loopback slot proxy for an Anthropic account or a model declaring `supportsLongCacheRetention: true`; the 5-minute default elsewhere); a call more than 5 minutes after the run's previous one, when the turn's own entry has expired, moves a turn over 16K tokens into memory first; no keep-alive pings; one compaction primes a cold prefix and the others wait until its response starts.
- **Subagents**: a fresh call whose first message is the view, then its task; its steps stay in its own log (`zoom(agent: "id")`), and its final reply comes back as one `work` message. The main agent never waits or polls.

Where it still differs:

1. **Settings** turn on what the recipe leaves out, all off by default: Previous exchange (your last request and its answer replayed in full with the next turn, left out over the limit), Memory search (a `search` tool over the original messages), a Summary size tolerance above 512 bytes, and Group subagent reports.
2. **Two more cache marks**, 20 and 40 blocks before the last whole one: Anthropic looks back only 20 blocks from a mark, so with the recipe's single view mark a turn that added more than 80 lines of tool calls made the next turn rewrite the whole view. When the view grows further than those marks reach (a long turn folded in, or moved into memory mid-turn), the older mark goes back on the newest block an earlier call marked whose entry is still alive and unchanged, so that entry is read instead of the view being written again. Only marks that left an entry count: Anthropic writes none at a mark before the entry a request reads, which for every call after a turn's first is the last request's end.
3. **Subagents have their own system prompt** (`src/prompts.ts`), and are built in with Pi's SDK. With Subagent levels above 1 they can delegate further.
4. **Pi's own prompt sections** (your global and repository `AGENTS.md` files and skills) stay in the system prompt, before the profile's instructions.
5. **Imports, profiles, the inspector, the usage ledger, images and connected windows** are additions. An import logs each imported message whole, adds historical-record guidance to its compactions, and retries a failed summary after 10 seconds, since no next message comes to retry it.
6. **A message's compaction task names its kind** ("compress message 6, kind echo, ...") and says to summarize `<input>` alone: Haiku sometimes folded the `<chat>` lines before a message into its summary, under the wrong kind. The code then sets the summary's `kind:` head itself, replacing any the model wrote.
7. **A tool call is summarized with its result**: its summary waits until the call's result is logged (or a turn needs every line) and the task shows the result, capped at 12,000 characters, so the line says what the call found instead of "output unseen".
8. **Blocks start on their own paragraph**: the working directory, your message and a compaction's task begin with a blank line, because some providers (OpenAI's Responses API) join a message's text blocks with nothing between them (`</chat>Working directory: C:/Users/youok ...`).
9. **`zoom(id, 1)` answers under `id+1|`**, the line it opens, as the view would show it.
10. **The system prompt and tools stay as their cache entry was written**: a tool enabled mid-session (`web_enable`, a goal's tools) or an edited `AGENTS.md` section is sent after the view as one of Pi's native system messages (`tool_addition`, `tool_removal`, section update) on models that take later system messages (Claude and the GPT-6 Codex models; on Codex an added tool is an anchored `additional_tools` item, and a withdrawn one makes Pi send the current tool list), instead of rewriting the whole request. The head is rebuilt when its entry is gone anyway (cold cache, another model), a prompt change is not a section update, or a turn starts with over 12,000 characters of change: carried after the view, it kept the old prompt and the new one in every request for as long as the cache stayed warm.
11. **A message that is only a skill block** (`/skill:retro` with no words after it) gets a hidden note after it saying the operator invoked that skill and the call is a turn (`src/skill-invocation.ts`). With the one prompt serving turns and compactions, such a turn was once answered with a memory line and no tool call.
12. **A lean compactor** (`compactorFullPrompt` off, for a compactor on another model than the turns): each compaction gets its own short prompt and the messages it summarizes, without the view, the tools or your instructions, and the turns' prompt drops its part on compactions. On 42 real nodes, a blind judge scored it 9.1 for faithfulness and 8.1 for usefulness against 7.9 and 6.8 before, at about 3.6K tokens a call instead of 24K (22/12).
13. **No invented limits**: the compactor is told that silence is not a ban, so an order that does not mention deploys is never kept as "no deploy". On the same 42 real passages, 14 bans that the source did not hold became none; no filter runs on top of it, since one that misjudged a line would erase a limit you did set.
14. **Closed conflicts stay closed**: a profile's `closed-conflicts.json` lists conflicts the operator settled (`[{id, match, with?, say}]`, case-insensitive regexes an item of the line must hit), and an operational-state record replaced by a newer one closes its source id. A summary that still cites one gets `say` as feedback and is asked for again twice, then stripped of the citing parenthesis or item (`src/closed-conflicts.ts`). When the list changes, the lines shown in the view that cite it are rewritten once by the compactor and saved as revision records (`revised: true`), which win on load; the original messages and lower nodes are kept. `closed-conflicts.done` holds the ids already cleaned. Without this, a merge copied the stale remark from the lines it merged, so it spread to most of the view.
15. **Automatic turns get a brief view** (`src/brief-view.ts`): a turn opened by a wake, a machine notice or a worker's report sees the 64 to 95 messages before it one by one (back to your last message when that is up to 128 behind) and all the older history in 8 KB, about 35 KB in all instead of up to 96. It goes back to the full view the moment you speak inside it; your turns, a resumed reload and the daily retro always have the full one. These turns are about half of the requests and read the view again in each. Replayed over seven real days, their re-read tokens fall 28%, with 92% of the PRs, paths and names that notices took from the full view still in the brief one (86% for wakes) and `zoom` for the rest.
16. **Not done**: computer use and hosting on an always-on machine.

See `docs/victor-recipe.md` for the mapping to the source files.

## Development

```sh
git clone https://github.com/lennix1337/pi-optchat.git
cd pi-optchat
npm ci --ignore-scripts
pi install .
```

Restart Pi after source changes. Use `OPTCHAT_HOME` to test against a throwaway data directory.

```sh
npm run check      # comment lint + type check
npm run verify     # comment lint + type check + full offline suite; waits for another local suite to finish
npm test           # full offline suite (up to 4 file processes), same machine-wide lock; no paid model calls
npm test -- test/<file>.test.ts # one explicit file, without the lock
npm run test:one -- --test-name-pattern="<name>" test/<file>.test.ts # one file or test, same loader flags
npm run test:pi-compat # real Pi runtime compatibility checks, no paid model calls
npm run test:live  # paid Anthropic calls on synthetic data in a disposable profile
```

Checkouts with this runner use a shared loopback lock (port 47821) for full runs of `npm test`, `npm run verify` and the `unit` check recipe, including other worktrees. Older branches must pick up this runner to join the same lock. A second full run waits before typechecking or starting test processes; the OS releases the lock when its owner exits. A single explicit file passed to `npm test --`, `test:one` and direct `node --test` commands do not take the lock. The suite guard exempts only a simple `npm test -- path` command. With quoting or other shell syntax it keeps the usual suite detection. Do not run a full direct suite alongside another full run. The lock/concurrency regression tests run separately with `node --test test/verify-runner.test.mjs` (the existing full-suite test count is unchanged).

On Windows, `powershell -NoProfile -File scripts/bench-verify.ps1 <label>` measures verify's wall time, sampled peak CPU (normalized across logical processors) and summed working sets for its whole process tree. Process identity includes creation time to exclude reused PIDs; suite detection parses native argv instead of matching fixture source text. Run `powershell -NoProfile -File scripts/bench-verify.ps1 -SelfTest` for its regression checks. File durations, samples and logs go under the user temp directory. It refuses an already-running suite and marks any foreign suite seen during measurement; discard contaminated runs. Keep other load, such as an open game, consistent between measurements. Add `-QueueSecond` to launch a second real verify while the first suite is active; both must exit successfully and `maxActiveTestRunners` must stay at one.

### Offline reliability and overhead

`npm run test:reliability` checks replay barriers, receipt metadata, output preservation and diagnostic exposure. `npm run benchmark:reliability -- <preserved-baseline-root>` compares repeated-output projection and fresh-process imports without providers or credentials. Without a baseline it is only a current/current smoke. Keep reports/baselines outside Git. `/optchat-perf payload on` enables numeric-only pre-provider payload byte measurements for this session; `payload off` disables their serialization overhead (default off). No instructions/history are deduplicated or removed. [Results and limits](docs/reliability-performance.md).

### Agent latency benchmark

`npm run benchmark:agents` makes real provider calls using synthetic tasks in a disposable
profile under ignored `scratchpad/`; it never reads your chat or edits project files.
It defaults to `openai-codex/gpt-6-luna`, comparing `medium` and `xhigh` in alternating
order. Override with `BENCH_PROVIDER`, `BENCH_MODEL`, and `BENCH_REPEATS` (1–10, default 2).
It uses your provider credentials and quota; run it explicitly, not in CI.

Set `BENCH_TASK=coding` to repair a seeded invoice module against immutable regression
tests. Coding trials verify the test file is unchanged and run the tests independently;
invalid trials fail the benchmark rather than counting as speed improvements.

Results are written to `scratchpad/agent-benchmark-<task>-results.json`. Each sample checks
completion state and either JSON output or passing regression tests, recording memory settling, view rendering,
session opening, first assistant activity, execution, and overall latency. First activity
is not necessarily a visible token. Failed samples remain in the results and fail the run.
Optional `Children` timing callbacks contain only phase names, IDs, durations, and prompt
lengths—not prompts or tool contents—and callback failures do not interrupt execution.

This small no-tool task measures startup and model overhead, not coding throughput.
Compare repeated samples and quality before drawing conclusions; a single pair, cold
startup, and provider caching can be misleading. The seeded coding workload is still synthetic,
not evidence of production coding throughput. Delete benchmark results when no longer needed.

### Upstream npm publishing

The retained workflow below describes upstream's npm release setup. This fork is installed from GitHub; its commits are not automatically published as `npm:pi-optchat`. Do not assume upstream's npm trusted-publishing authorization applies to this repository.

Pi's [package directory](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/packages.md) lists npm packages with the `pi-package` keyword, which the manifest already has. GitHub alone is not enough.

Publishing a GitHub release publishes to npm. The [Publish workflow](.github/workflows/publish.yml) uses npm trusted publishing, so no token or `npm login` is involved:

1. Merge a PR that bumps `version` in `package.json`.
2. `gh release create vX.Y.Z --target main --generate-notes`

The workflow checks that the tag matches `package.json`, runs the type check and tests, and publishes with provenance. It skips versions already on npm. To retry a tag, run it by hand: `gh workflow run publish.yml -f tag=vX.Y.Z`.

## Credits and license

Forked from [jonaslsaa/pi-optchat](https://github.com/jonaslsaa/pi-optchat), with additional development by [lennix1337](https://github.com/lennix1337).

Based on [Victor Taelin's OptChat recipe](https://gist.github.com/VictorTaelin/91837951a5ce5b38f341ec1ba1df6449) and [OptMem](https://github.com/VictorTaelin/OptMem). His revised gist (2026-10-08) calls his own version UniiChat. This is an independent Pi implementation, not Victor's official OptChat.

[Privacy policy](PRIVACY.md). MIT licensed. See [LICENSE](LICENSE) and [third-party notices](THIRD_PARTY_NOTICES.md).

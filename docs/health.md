# Rika health and cached quota

In an open OptChat profile with `assistant.json`, `/optchat-health` runs the registered monitors and displays their persisted state. Automatic rounds start after one minute, then run every five minutes. The full morning summary (`morning-full.md`) includes production, this PC and model quota; the 07:00 brief names only what is broken. A reading nobody repeated for 36 hours shows as ⚪ with its date, neither healthy nor broken.

Quota reads only `provider-failover-state.json` in `PI_CODING_AGENT_DIR` (default `~/.pi/agent`). It never calls providers, reads credentials, switches accounts or changes failover state. `pi-multi-account` continues to own routing and recovery.

- The fullest unexpired primary/secondary window describes each measured account. A current provider cooldown also counts as exhausted.
- At 90% or more, a still-serving account enters the forecast of the full morning summary. Reset times use Brasília time.
- Only exhaustion of every **monitored** account fails the probe. Two failed rounds produce one DM alert, without a model wake; recovery posts once.
- Missing, malformed or expired readings mean availability is unknown, not that every account is available. Cached usage is an estimate, not a live request or proof that an unmetered provider works.

`prodHealth.prometheusUrl` (optional) points to a Prometheus. Each of its alerting rules becomes one check: a rule that fires, or a Prometheus that does not answer, wakes the agent once, after two rounds. A recovery wakes nobody. Nothing goes to Slack; the state is in `prometheus-health.json`.

On Linux the machine is the agent's own, so low disk (`pc-health.json`) wakes the agent in the same way and sends no DM. Each service the user wrote in `~/.config/systemd/user` is also a check (`service-health.json`): one left in the `failed` state for two rounds wakes the agent. A service that is starting or restarting gives no reading.

The machine sense (`src/machine/`) runs there too, from `/proc`, every 15 s. A server is meant to be busy, so only memory over 85% becomes a message, which names who holds it; CPU per owner goes to the ledger. Once a day it surveys the home and temporary folders at idle priority (`~/.optchat/machine/house.json`): what fills the disk, what grew since the day before, folders over 200 MB untouched for 3 days, git worktrees, processes the agent left running for over a day, what Docker can free and a pending restart. The daily retro gets the survey with the order to put it in order; `machine` with view `home` shows it at any time. The survey itself deletes nothing.

Runtime files stay in the profile, outside Git: `prod-health.json`, `pc-health.json`, `quota-health.json`, `service-health.json`, and `self-fixes.json`. Production outage notifications route to `#dentai`; quota and a Windows or macOS PC route to the operator's DM. A real PC remedy is separate from quota: disk/maintenance failures can start the existing scheduled maintenance task; quota never starts a process.

Validation: inspect `.pi/checks.json`, then run the `quota-health` recipe. It uses disposable cache/profile files to verify boundary cases, registered routing, persistence, recovery and summary output without provider calls. Reload is needed to activate changed monitor registration; a passing offline check is not proof of live scheduling or Slack delivery.

## Weekly scoreboard

On Monday between 09:00 and noon (local time) the first five-minute check posts the Rika scoreboard to `#harness`, once per week (`slack-scoreboard.json` is written before the post, so a crash cannot post twice). It covers the seven days before the post:

- **First Slack response**: the bridge records each operator message as it arrives and each answer Slack accepted (the run's final answer or a `slack_send`) in `slack-metrics.jsonl`. It stores times, channel and a nudge flag only, never message text. A message pairs with the first later answer in its channel. Automatic posts (PR watch, morning summary, approvals, wake reports) are not answers.
- **Friction**: his Slack messages that chase ("terminou?"), repeat ("já falei") or correct ("era pra ser azul"), out of all of them. Each goes to `corrections.jsonl` with time, origin and cause, never text, and only the words he typed count, not a quoted thread. Cue matching misses about a third of the friction, so read the trend. Code: `src/corrections.ts`; day by day: `scripts/regua.mjs`.
- **Stuck commitments**: OptChat-owned items that are overdue, or have had no progress or next step for 24h, at posting time.
- **Gitwatch events without the model**: the change in Gitwatch's routing counters (`state.json` stats) since the previous post. The first post only records the baseline, and a counter reset shows as unmeasured, never as a negative week. These are routing decisions, not measured model turns.
- **Merged PRs**: PRs from `pr-watch.json` that merged during the week, split by whether their last CI was green. Green CI does not prove the real flow.
- **Actions without authorization** are reported as unmeasured: approval requests are logged, but executed effects are not audited.

A metric without a record says so instead of showing zero. Validation: `test/scoreboard.test.ts` and `test/corrections.test.ts` (part of `unit`); activation needs a reload, and live posting is unverified until the first Monday.

## Quota review trade-off

The initial working-tree quality check flagged short-horizon churn on `DailySummary` (0 → 5). The file had recently gained commitments, production, forecast and PC sections; this change adds a cached quota section through the same composition path. Review of the diff confirmed no scheduling, duplicate-post prevention or transport changes. Keeping that path avoids a parallel summary pipeline or moving code just to evade the metric. The historical churn warning is accepted for this change, not a claim that the file is stable; no baseline, budget or suppression was changed. A committed-range comparison (`8d50daf7..9c75121`) found zero structural gating findings, a minor complexity increase in `composeSummary` (29 → 30), and a new clone-shaped probe factory. Range mode cannot measure churn. Tests cover the registered monitor and daily-summary transport together; future structural regressions still require review.

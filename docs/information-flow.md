# Pi harness information flow

This map follows information across package boundaries. Arrows show transfers, not shared authority or a promise that every optional extension is enabled. “Pi” means the host: it dispatches hooks and tools and runs model turns. Host internals and external services are endpoints, not additional packages under review. Storage names refer to logical stores, not paths on a particular operator's machine.

Sources are pinned to the `origin/main` snapshots below. **Implicit** means the transitions live in flags, fields, timers, callbacks, or file presence rather than in one transition table. Pi-optchat's machine links go to its [state-machine catalog](state-machines.md); the code links below are authoritative where the catalog's line numbers have drifted.

| Package | Snapshot | Package | Snapshot |
| --- | --- | --- | --- |
| pi-optchat (including `assistant/`) | `0d04297d63e8` | pi-subagents | `8aee9a33d57b` |
| pi-multi-account | `31290e41b75a` | pi-goal-x | `a2fbf588d705` |
| pi-gitwatch | `e5077296894d` | pi-ripwire | `5c3f2c59dcfc` |
| pi-browser-harness | `10783b3867a1` | pi-vault | `a578b174ebec` |
| pi-wacli | `80b8aaded788` | pi-repl | `ea854b088993` |
| pi-agent-desktop | `96a9b962bb98` | | |

## 1. Terminal, profile, memory, and model boundary

```mermaid
flowchart LR
    T["Terminal input"] --> I["OptChat input hook"]
    I -->|local operator input| J["Pending input journal"]
    I -->|connected or headless join| W["Owner window over local socket"]
    W --> P["Pi owner turn"]
    J --> P
    P --> H["Run provenance and context hooks"]
    H --> M["Provider request and tool dispatch"]
    M --> P
    P --> S["Pi branch entries and tool results"]
    P --> L["OptChat memory log and summary tree"]
    L -->|selected view| H
    P -->|settlement| O["Terminal reply or owning channel bridge"]
    P --> Y["Sync lanes and local checkpoint"]
    J -->|recover missing text only| L
```

- **Input and reader.** The input hook handles joined and connected clients before the local profile path. The local non-extension path records text before letting Pi continue. Join and attached windows submit text to the owner, rather than opening a second writer. The journal uses receipts to recover text absent from memory without treating recovery as a new prompt. Sources: `pi-optchat/src/index.ts:1143-1172`, `pi-optchat/src/window-bridge.ts:88-212`, `pi-optchat/src/connected-window.ts:81-155`, `pi-optchat/src/inbox.ts:10-61`.
- **State and output.** `before_agent_start` distinguishes a matched terminal prompt, acknowledged Slack or handoff, wake, and other notices. Run boundaries/context go into the Pi branch; OptChat handles message ends separately, builds the model-facing context from memory, and flushes and schedules sync/checkpoint on settlement. The memory `main/` and `tree/` stores hold messages and summaries; `view.json` and `head.json` are derived state, not ingress queues. Sources: `pi-optchat/src/index.ts:1174-1233`, `pi-optchat/src/index.ts:1233-1318`, `pi-optchat/src/index.ts:1317-1439`, `pi-optchat/src/index.ts:1475-1545`, `pi-optchat/src/store.ts:265-280`.
- **Machines:** [Profile availability](state-machines.md#15-profile-availability--srcindexts222-inphase-srcprofile-phasets), [Profile lock and lease](state-machines.md#27-profile-lock-and-lease--srcprofilests165-lockprofile-195-holdprofile), [Connected-window connection](state-machines.md#24-connected-window-connection--srcwindow-bridgets95-servewindows-socket-handler) and [Connected-window client](state-machines.md#25-connected-window-client--srcconnected-windowts81-openconnectedwindow-liveturn-47) on the joined route; [Pending input journal](state-machines.md#33-pending-input-journal--srcinboxts10-inbox), [Main run](state-machines.md#16-main-run--srcindexts668-startrun-agent_settled-844), [Memory node build](state-machines.md#5-memory-node-build--srcmemoryts137-memory-357-pump-386-handlefailure-436-build), [Memory writer](state-machines.md#6-memory-writer--srcmemoryts266-enqueue-fields-writing-failed-stopped), [Compactor retry and cache priming](state-machines.md#32-compactor-retry-and-cache-priming--srccompactorts129-createcompressor-56-primefirst), [Sync lanes](state-machines.md#17-sync-lanes--srcsyncts137-lane-149-sync), [UI views with a disposed flag](state-machines.md#36-ui-views-with-a-disposed-flag) for the common run and projections. The profile can suspend intake for [Import](state-machines.md#26-import--srcimportjobts-pendingimport-31-prepareimport-runimport-98-discardimport). Protected tools add [Operation journal](state-machines.md#18-operation-journal--srcoperationsts41-operationjournal), [Effect approvals](state-machines.md#19-effect-approvals--srcauthorizationts215-effectapprovals-srcauthorization-hooksts148), and [Operational state grants](state-machines.md#31-operational-state-grants--srcoperational-statets247318) where an operation or grant is required (`pi-optchat/src/authorization-hooks.ts:148`, `pi-optchat/src/operations.ts:41`, `pi-optchat/src/operational-state.ts:247`).

### Provider routing: pi-multi-account

```mermaid
flowchart LR
    P["Pi request or worker launch model"] --> R["Model route and account choice"]
    U["Usage observations and cooldowns"] --> R
    R -->|Cursor provider| X["Local Cursor proxy"]
    X --> C["Cursor upstream"]
    C -->|stream or error| X
    X -->|SSE translated for Pi| P
    P -->|failover or recovery evidence| R
    R -->|route change or retry when eligible| P
```

Pi's model registry remains the caller-facing interface; the Cursor branch registers a provider against a local proxy. The loopback HTTP handler translates upstream streaming data back to Pi. Account availability and failover decide whether to switch or recover; they are not a retry policy for Slack or for arbitrary tool writes. For worker launch, pi-subagents sends a model-route request on the Pi event bus; pi-multi-account can answer with an eligible route. OptChat reads cached `provider-failover-state.json` for wake routing, not the upstream usage API. It can restore the original model after the turn. Sources: `pi-multi-account/cursor/index.ts:505-542`, `pi-multi-account/cursor/proxy.ts:509-570`, `pi-multi-account/cursor/proxy.ts:2290-2355`, `pi-subagents/src/shared/model-route.ts:28-58`, `pi-multi-account/index.ts:10235-10271`, `pi-multi-account/index.ts:3795`, `pi-optchat/src/quota-health.ts:12-27`, `pi-optchat/src/index.ts:1199-1206`.

**Machines:** [Wake model restore](state-machines.md#8-wake-model-restore--srcwake-modelts30-wakeon-46-wakeoff) on the OptChat wake route. **Implicit:** proxy start/listen/stop (server, start promise and stop epoch; `pi-multi-account/cursor/proxy.ts:328-349`); stream termination and upstream watchdog (`pi-multi-account/cursor/proxy.ts:2290-2355`); account eligibility, warm-up/pin, usage polling and persisted failover state (see code pointers in `pi-multi-account/docs/state-machines.md:175-297`). The recovery arbiter is separate from those flag clusters.

## 2. Slack and the optional assistant service

```mermaid
flowchart LR
    S["Slack message or interaction"] --> K["Assistant Socket Mode dispatcher"]
    K --> D["Relay owner and delivery dedupe"]
    D --> Q["SQLite per-profile relay queue"]
    D -->|assigned bot| B["Bot process for that profile"]
    Q -->|loopback inbox after cursor| P["OptChat bridge in owner Pi"]
    B --> P
    P -->|accepted inbound| A["Pi turn or local command"]
    P -->|cursor or acknowledgement| Q
    A --> P
    P -->|reply, progress, approval, explicit send| E["Assistant Slack write route"]
    E --> F["Outbox receipt and Slack API"]
    F --> S
    K -->|task intake path| T["Assistant task store"]
    H["Assistant web UI or work tracker"] -->|HTTP reads and mutations| T
    T -->|task state| H
```

- **Ingress.** `main.ts` wires the Slack channel/socket, coordinator relay and optional fleet. Relay storage separates `slack_relay` unread rows, `slack_seen` delivery dedupe, and `slack_acked` progress. Owner reconciliation can move unread rows with fresh sequences and transfer relevant seen IDs. The bot launcher opens a Pi process for its profile; it does not give a coordinator turn the bot's inbox. Sources: `pi-optchat/assistant/src/main.ts:401-448`, `pi-optchat/assistant/src/channels/slack-relay.ts:57-69`, `pi-optchat/assistant/src/channels/slack-relay.ts:130-172`, `pi-optchat/assistant/src/channels/slack-relay.ts:200-285`, `pi-optchat/assistant/src/channels/slack-bots.ts:147-206`.
- **Consumer and output.** The owner bridge checks readiness, polls after the saved cursor, and forwards ordinary input as a steered `[Slack]` user message. Local commands and approval actions have their own handling; an ordinary Slack message does not approve a protected effect. Attachments and voice conversion occur before dispatch when applicable. The bridge correlates output with inbound runs and sends final replies or progress through the assistant; the approval post can be updated after the effect settles. The HTTP route separates inbox reads and outgoing writes. Outgoing recorded effects use the Outbox: a lost receipt is not evidence the Slack API did nothing. Sources: `pi-optchat/src/slack-bridge.ts:46-57`, `pi-optchat/src/slack-bridge.ts:465-576`, `pi-optchat/src/slack-bridge.ts:1003-1090`, `pi-optchat/src/slack-bridge.ts:1130-1175`, `pi-optchat/assistant/src/http/server.ts:71-121`, `pi-optchat/assistant/src/channels/slack-relay.ts:239-254`, `pi-optchat/assistant/src/outbox/outbox.ts:53`.
- **Task plane.** The HTTP service and Slack task intake can change the assistant's task store; the web UI reads task state back. This is not the Pi chat journal. OptChat's work tracker mirrors task revision/status and serializes its updates. Sources: `pi-optchat/assistant/src/main.ts:211-247`, `pi-optchat/assistant/src/channels/slack.ts:45`, `pi-optchat/assistant/src/http/server.ts:219-249`, `pi-optchat/src/work-tracker.ts:52`.
- **Machines:** [Slack bridge poll](state-machines.md#12-slack-bridge-poll--srcslack-bridgets70-slackbridge-start-95-poll-111), [Slack bridge run facets](state-machines.md#13-slack-bridge-run-facets--srcslack-bridgets72-79), [Slack approval posts](state-machines.md#14-slack-approval-posts--srcslack-bridgets20-askapproval-decided-222-settled), [Profile availability](state-machines.md#15-profile-availability--srcindexts222-inphase-srcprofile-phasets), [Main run](state-machines.md#16-main-run--srcindexts668-startrun-agent_settled-844), [Effect approvals](state-machines.md#19-effect-approvals--srcauthorizationts215-effectapprovals-srcauthorization-hooksts148), [Work tracker](state-machines.md#28-work-tracker--srcwork-trackerts52-worktracker), [Assistant outbox](state-machines.md#38-assistant-outbox--assistantsrcoutboxoutboxts-outbox). Scheduled PR/scoreboard/morning notices and production-health reports have separate producers: [PR watch, morning summary, scoreboard](state-machines.md#29-pr-watch-morning-summary-scoreboard--srcslack-reportsts79163219) and [Production health round](state-machines.md#30-production-health-round--srcprod-healthts187-registerprodhealth) (`pi-optchat/src/slack-reports.ts:79`, `pi-optchat/src/prod-health.ts:187`).

### Other assistant producers: routines, executor, and signal spool

```mermaid
flowchart LR
    H["Configured HTTP webhook"] --> R["Assistant routine service"]
    T["Routine timer"] --> R
    R -->|creates task| K["Assistant task store"]
    K -->|eligible work when enabled| E["Draft executor and optional reviewed tool service"]
    E -->|draft or execution outcome| K
    S["Signal or outcome spool and HTTP journal API"] --> J["Assistant signal journal"]
    J -->|review, digest, or notice| O["API, notification center, or web view"]
```

These optional inputs are not additional Pi chat prompts. The service wires authenticated webhook acceptance to routines, and opens the executor only when configured. The executor reads the task store; the tool service is optional on top of that. Signal and outcome pollers use a separate `journal.sqlite`, with HTTP reads for metrics/review/digest. The [Work tracker](state-machines.md#28-work-tracker--srcwork-trackerts52-worktracker) is the OptChat-side client of task state, not the task executor. Assistant-side state includes task/executor status, spool polling, and notification delivery; reviewed browser work adds the [Assistant computer lifecycle](state-machines.md#37-assistant-computer-lifecycle--assistantsrccomputermanagerts-create-cleanup-adoptorphanedcreates) and [Environment actions](state-machines.md#39-environment-actions--assistantsrcenvironment-environment). Sources: `pi-optchat/assistant/src/http/hooks.ts:35-48`, `pi-optchat/assistant/src/main.ts:253-285`, `pi-optchat/assistant/src/main.ts:297-346`, `pi-optchat/assistant/src/http/server.ts:190-217`, `pi-optchat/assistant/src/runtime/open-executor.ts:16`.

## 3. WhatsApp: two consumers of wacli, not one pipeline

```mermaid
flowchart LR
    W["WhatsApp via wacli"] -->|messages list| O["OptChat polling bridge"]
    O --> C["Profile cursor and reply tracking"]
    O --> P["Pi steer"]
    P -->|matched turn result| O
    O -->|wacli send| W
    W -->|webhook or self-chat reconciliation| S["pi-wacli supervisor and filter"]
    S --> B["pi-wacli bridge"]
    B -->|prompt or media| P
    P -->|updates and final reply| B
    B -->|wacli send/edit| W
    A["OptChat pending approval event"] --> R["pi-wacli approval handler"]
    S -->|self-chat decision| R
    R -->|decision callback| A
    R -->|decision notice| P
```

- **OptChat direct.** If configured, session lifecycle starts/stops a `wacli messages list` poller. It filters the configured chat/operator and bot-marked echoes, records a profile cursor, and either handles a command locally or steers Pi. It tracks which prompt Pi saw before returning a final answer to the chat. This path consumes wacli command output, not a pi-wacli extension event. Sources: `pi-optchat/src/whatsapp-bridge.ts:40-123`, `pi-optchat/src/whatsapp-bridge.ts:142-151`, `pi-optchat/src/index.ts:1116`.
- **pi-wacli extension.** An interactive session starts the supervisor, discovers the self chat if necessary, and schedules list reconciliation for deliveries missed by the webhook. The filter and inbound handler route to the bridge or consume a self-chat approval decision. The bridge can handle media and send progress/final output to WhatsApp. OptChat emits approval events that carry a separate decision callback; conversation text and the approval decision are not interchangeable. Sources: `pi-wacli/src/index.ts:74-142`, `pi-wacli/src/index.ts:147-218`, `pi-wacli/src/bridge.ts:172-241`, `pi-wacli/src/bridge.ts:408-438`, `pi-wacli/src/approvals.ts:36-130`, `pi-optchat/src/index.ts:285-291`.
- **Machines:** [Profile availability](state-machines.md#15-profile-availability--srcindexts222-inphase-srcprofile-phasets) and [Main run](state-machines.md#16-main-run--srcindexts668-startrun-agent_settled-844) for the OptChat direct path, [Effect approvals](state-machines.md#19-effect-approvals--srcauthorizationts215-effectapprovals-srcauthorization-hooksts148) for the approval interop. **Implicit:** direct polling/reply fields (`pi-optchat/src/whatsapp-bridge.ts:40-66`); pi-wacli supervisor connection, child and retry timers (`pi-wacli/src/supervisor.ts:113-148`); session discovery/reconciliation timers (`pi-wacli/src/index.ts:45-50`, `pi-wacli/src/index.ts:165-218`); bridge reply tracking (`pi-wacli/src/bridge.ts:87-111`); approval waiting and expiry (`pi-wacli/src/approvals.ts:36-130`).

## 4. Heartbeat, wake, and autonomous continuation

```mermaid
flowchart LR
    A["Timer, due obligation, or explicit wake"] --> H["OptChat heartbeat round"]
    Q["Heartbeat checklist and commitments"] --> H
    R["Radar, usage, and recent state"] --> H
    H -->|skip or check| L["Heartbeat state and wake log"]
    H -->|wake needed and profile can run| P["Pi wake turn with optional model switch"]
    P -->|worker or reload continuation| P
    P -->|settles or is interrupted| L
    P -->|summary if reportable| S["Slack wake route"]
    P -->|restore| M["Main model"]
    T["Operator input or foreground work"] -->|disarm or interrupt| H
```

The per-profile heartbeat checks readiness, queued checklist work, commitments and optional radar. Radar output can be saved to `radar.md`; wake records carry outcomes in `heartbeat.json`. It can skip without a turn, or dispatch a wake using a selected model. Foreground operator input changes the epoch. At settlement the owner can wait for a worker report or a reload continuation, write the outcome, restore the main model and suppress a Slack report if there is no reportable delivery. Sources: `pi-optchat/src/index.ts:580-649`, `pi-optchat/src/heartbeat.ts:245-334`, `pi-optchat/src/heartbeat.ts:532-565`, `pi-optchat/src/heartbeat-queue.ts:17-38`, `pi-optchat/src/index.ts:1498-1534`, `pi-optchat/src/slack-bridge.ts:1000-1010`.

**Machines:** [Heartbeat](state-machines.md#7-heartbeat--srcheartbeatts245-heartbeat-arm-260-fire-296-wakerecord-220), [Wake model restore](state-machines.md#8-wake-model-restore--srcwake-modelts30-wakeon-46-wakeoff), [Commitment item](state-machines.md#9-commitment-item--srccommitmentsts19-statuses-readcommitments-62-addcommitment-89-updatecommitment-111), [Presence nudges](state-machines.md#10-presence-nudges--srccommitmentsts185-presence), [Self-reload ticket](state-machines.md#11-self-reload-ticket--srcself-reloadts45-registerselfreload-write-61), [Main run](state-machines.md#16-main-run--srcindexts668-startrun-agent_settled-844), [Catch-up windows](state-machines.md#34-catch-up-windows--srccatchupts22-catchupwindows), [Heartbeat queue](state-machines.md#35-heartbeat-queue--srcheartbeat-queuets). The relay and turn still share the same profile readiness gates as operator input.

### Goal continuation: pi-goal-x

```mermaid
flowchart LR
    U["Goal command or model goal tool"] --> G["Goal service and session focus"]
    G --> D["Persisted goal, ledger, and checkpoints"]
    D --> S["Goal scheduler and continuation gate"]
    S -->|next goal message when eligible| P["Pi turn"]
    P -->|turn accounting and settlement| G
    P -->|idle, backoff, or next step decision| S
    G --> V["Goal status and UI"]
```

This is a second turn producer, not a reader of OptChat's heartbeat queue. Goal changes feed persisted goal/focus state and the goal scheduler. Turn events drive accounting/continuation; stop, pause, blockers and budget can prevent dispatch. **Implicit:** persisted scheduler phase plus separate run flags; in-flight continuation dispatch, network backoff, transaction buffer, session focus, and the `agent_end`/`agent_settled` handshake. The goal record has named lifecycle states. Sources: `pi-goal-x/extensions/goal-state.ts:727-744`, `pi-goal-x/extensions/goal-events.ts:57-485`, `pi-goal-x/extensions/goal-scheduler.ts:200-207`, `pi-goal-x/docs/state-machines.md:36-150`, `pi-goal-x/docs/state-machines.md:171-175`. A dispatched goal message still passes OptChat's [Main run](state-machines.md#16-main-run--srcindexts668-startrun-agent_settled-844) if both extensions are installed.

Goal status has a second output: pi-goal-x emits `goal-x:status:v1`, which OptChat reads for its footer without triggering a turn (`pi-goal-x/extensions/goal-state.ts:546`, `pi-goal-x/extensions/goal-status-line.ts:10`, `pi-optchat/src/footer.ts:175`). OptChat's housekeeping compaction marker lets pi-goal-x skip the post-compaction reminder and continuation (it still flushes and persists the turn). It also lets pi-subagents skip its manual-compaction and watchdog hooks for that compaction (`pi-optchat/src/housekeeping.ts:3-4`, `pi-optchat/src/housekeeping.ts:47`, `pi-goal-x/extensions/goal-events.ts:261`, `pi-subagents/src/extension/index.ts:1119`, `pi-subagents/src/watchdog/register-main.ts:421`).

## 5. GitHub and gitwatch notices

```mermaid
flowchart LR
    W["Explicit watch or autowatch"] --> R["Watch registry"]
    R --> P["Interactive poller with lease"]
    G["GitHub PR and CI reads"] --> P
    P --> D["Saved snapshots, deltas and delivery state"]
    D --> V["State and notice events"]
    D --> C["Subscriber claim"]
    C -->|accepted by OptChat worker router| M["Worker guidance or manager report"]
    C -->|unclaimed or not targeted| S["Visible Pi notice"]
    S -->|wake enabled| T["Pi turn"]
    V --> U["OptChat projections"]
```

The interactive poller reads GitHub and compares saved snapshots; a noninteractive tool can record a watch for that poller. Subscriber claims carry structured events and display text, not a checked-out diff or run log. If no subscriber accepts, gitwatch delivers locally: a wake steers Pi, a quiet notice is display-only. Failed dispatch is uncertain and is not automatically replayed. OptChat's CI-to-worker subscriber checks its tracked binding before routing guidance or informing the manager. Sources: `pi-gitwatch/src/index.ts:14-30`, `pi-gitwatch/src/index.ts:113-204`, `pi-gitwatch/src/model.ts:216-242`, `pi-gitwatch/src/watcher.ts:262-279`, `pi-optchat/src/index.ts:243-245`, `pi-optchat/src/ci-back-to-worker.ts:11-54`. The OptChat waiting board also reads gitwatch's state and notice events, and can request its latest state (`pi-optchat/src/waiting-board.ts:301-320`).

**Machines:** [Subagent run](state-machines.md#20-subagent-run--srcrunsts36-moves-transition-srcagentsts124-children), [Run guidance](state-machines.md#21-run-guidance--srcrunsts23-srcagentsts286541585655) and [Main run](state-machines.md#16-main-run--srcindexts668-startrun-agent_settled-844) on the accepted dispatch route. **Implicit in gitwatch:** poller lease and timer ownership, per-repo poll health and notice delivery/dedupe (`pi-gitwatch/src/index.ts:14-30`, `pi-gitwatch/src/index.ts:166-204`, `pi-gitwatch/src/watcher.ts:166-205`, `pi-gitwatch/src/watcher.ts:262-279`). Snapshot/branch deltas are separate from the poller's run state (`pi-gitwatch/src/model.ts:100-170`). OptChat's own scheduled Slack PR report is [PR watch, morning summary, scoreboard](state-machines.md#29-pr-watch-morning-summary-scoreboard--srcslack-reportsts79163219), not a second name for this subscriber claim.

## 6. Managed shells and subagent reports

```mermaid
flowchart LR
    A["Pi shell tool call"] --> J["OptChat ShellJobs or foreground reaper"]
    J --> C["Child process"]
    C -->|stdout, stderr, exit| J
    J -->|status, retained output, durable state| V["Tool reads or reload recovery"]
    J -->|alert or completion| Q["OptChat pending reports"]
    M["Manager spawn, steer, stop or resume"] --> O["OptChat Children"]
    O --> N["Native OptChat child"]
    O -->|RPC when external| X["pi-subagents runtime"]
    X --> B["Worker session or background runner"]
    B --> D["Async status, session and result files"]
    D -->|read for status and control| O
    D -->|watch and batch| P["pi-subagents completion delivery"]
    P -->|native package delivery| T["Pi display or turn"]
    N -->|tell parent or completion| Q
    Q -->|display, steer or trigger| T
    T -->|observe settlement| Q
```

- **Shell.** A registered shell tool starts an owned process; status reads do not wait. Output and termination feed the job and its reporter. Same-process reload can hand off jobs; durable records cover separate recovery. Foreground `bash` uses the reaping operation wrapper instead. Report policy distinguishes alerts, completion, failure, and suppressed notifications. Sources: `pi-optchat/src/shells.ts:79-206`, `pi-optchat/src/shells.ts:281-387`, `pi-optchat/src/shells.ts:430-478`, `pi-optchat/src/shell-reaper.ts:124-181`.
- **OptChat owner.** `Children` owns native runs and guidance. A native child can send interim text via `tell_parent`, shown with the order and the report in the job's Slack thread (`SlackBridge.say`), where the Revisor's words read from a `ship.mjs` output also go (`SlackBridge.reviewed`); completion and shell notices use the manager report path. Turn-driving reports are saved in `pending-reports.json` before dispatch; quiet idle reports can be logged and displayed without a turn. The owner restores the saved journal and uses receipts/settlement to avoid treating an already observed report as new. A wake may hold settlement until worker evidence arrives. Sources: `pi-optchat/src/agents.ts:263`, `pi-optchat/src/agents.ts:856-878`, `pi-optchat/src/index.ts:459-541`, `pi-optchat/src/index.ts:799-840`, `pi-optchat/src/index.ts:1441-1527`.
- **pi-subagents package.** Request/ready/reply events correlate RPC by request ID. The package bridge dispatches control to the runtime. Async runners write status and result evidence; OptChat reads external run files for status/management, while pi-subagents has its own result watcher and completion notifier for native package delivery. These paths are not a single shared run table. Supervisor requests have their own file mailbox, separate from both completion channels. Sources: `pi-optchat/src/external-runs.ts:318-468`, `pi-optchat/src/external-runs.ts:583`, `pi-subagents/src/extension/rpc.ts:34-53`, `pi-subagents/src/extension/rpc.ts:847-878`, `pi-subagents/src/runs/background/subagent-runner.ts:3406`, `pi-subagents/src/runs/background/result-watcher.ts:211`, `pi-subagents/src/runs/background/completion-batcher.ts:101`, `pi-subagents/src/intercom/native-supervisor-channel.ts:191`.
- **Machines:** shells cross [Shell job](state-machines.md#1-shell-job--srcshellsts38-shelljobs-shelljobstate), [Shell hand-off across /reload](state-machines.md#2-shell-hand-off-across-reload--srcshellsts114-handoffshells-adoptshells), [Reaping shell process](state-machines.md#3-reaping-shell-process--srcshell-reaperts74-exited-112) and [Shell output alerts](state-machines.md#4-shell-output-alerts--srcshell-alertsts75-outputalerts); workers cross [Subagent run](state-machines.md#20-subagent-run--srcrunsts36-moves-transition-srcagentsts124-children), [Run guidance](state-machines.md#21-run-guidance--srcrunsts23-srcagentsts286541585655), [Children counters](state-machines.md#22-children-counters--srcagentsts131-139) and [pi-subagents RPC](state-machines.md#23-pi-subagents-rpc--srcexternal-runsts540-subagentrpccall); turn-driving reports also cross [Main run](state-machines.md#16-main-run--srcindexts668-startrun-agent_settled-844), and wake/reload recovery adds [Heartbeat](state-machines.md#7-heartbeat--srcheartbeatts245-heartbeat-arm-260-fire-296-wakerecord-220) and [Self-reload ticket](state-machines.md#11-self-reload-ticket--srcself-reloadts45-registerselfreload-write-61). **Implicit in pi-subagents:** file mailbox request/reply lifetime, runner disposition and status writers, result watcher ownership/epoch and debounce batching (code above and `pi-subagents/docs/state-machines/core.md:30-58`, `pi-subagents/docs/state-machines/runs.md:43-78`, `pi-subagents/docs/state-machines/runs.md:105-117`, `pi-subagents/docs/state-machines/runs.md:166-209`).

## 7. Tools that return information to Pi

A tool return goes to the calling Pi turn or worker. A receipt is a way to read retained output; it is not itself a turn, approval, or guarantee of a successful external effect. The next diagrams distinguish tools with a local queue or VM from those with only per-invocation state.

### Repository navigation and checks: pi-ripwire

```mermaid
flowchart LR
    P["Pi navigation or check call"] --> E["Root and operation validation"]
    E -->|CLI navigation| C["Ripwire child process"]
    E -->|resident search or task| M["Session MCP pool"]
    C --> I["Repository and index"]
    M --> I
    I --> R["Navigation receipt and bounded preview"]
    E -->|named check| K["Recipe, lock and check process"]
    A["Successful Pi edit or write"] -->|onEdit debounce| K
    K --> R
    R -->|result or evidence page| P
```

Navigation and named executable checks are different operations. CLI navigation accepts fixed actions; resident search/task is optional. Enabled `onEdit` checks can run after successful tool edits, and a named check can reuse the result for the same sources. The tools can return a bounded preview with retained output read back through the evidence tool. **Implicit:** MCP startup, admission, request correlation and idle expiry; check lock and run phase, plus per-root autocheck debounce/reuse. Sources: `pi-ripwire/src/index.ts:32-90`, `pi-ripwire/src/core.ts:187-210`, `pi-ripwire/src/core.ts:391`, `pi-ripwire/src/resident.ts:102-153`, `pi-ripwire/src/autocheck.ts:28`, `pi-ripwire/docs/state-machines.md:9-57`. The Pi-side call/result joins OptChat [Main run](state-machines.md#16-main-run--srcindexts668-startrun-agent_settled-844); there is no repository-check prompt queue in OptChat.

### Browser: pi-browser-harness and the assistant computer path

```mermaid
flowchart LR
    P["Pi browser_harness call"] --> C["Session controller"]
    C --> B["Python bridge and CDP tab"]
    B --> C
    C -->|result, image, retained receipt| P
    H["Assistant action or preview"] --> V["Environment adapter"]
    V --> D["Assistant computer and browser runtime"]
    D -->|action result or preview| H
```

The Pi tool uses a controller scoped through the extension, tracks tabs it opened, and reads results from an in-memory receipt cache. The controller dispatches through a Python bridge; its session queue is not a Pi input queue. **Implicit:** owned-tab map, operation lock, pending bridge request/worker state, local browser record and receipt eviction. Sources: `pi-browser-harness/src/index.ts:36-95`, `pi-browser-harness/src/controller.ts:57-195`, `pi-browser-harness/src/bridge-worker.ts:75-107`, `pi-browser-harness/src/bridge-worker.ts:156-195`, `pi-browser-harness/python/bridge.py:155-163`, `pi-browser-harness/docs/state-machines.md:7-55`.

The assistant has a separate managed computer lifecycle and environment action boundary. This diagram does not equate an assistant preview with the Pi tool's owned tab, or a running container with a successful browser action. **OptChat machines:** [Main run](state-machines.md#16-main-run--srcindexts668-startrun-agent_settled-844) for the Pi tool; [Assistant computer lifecycle](state-machines.md#37-assistant-computer-lifecycle--assistantsrccomputermanagerts-create-cleanup-adoptorphanedcreates) and [Environment actions](state-machines.md#39-environment-actions--assistantsrcenvironment-environment) for assistant computers/actions. Sources: `pi-optchat/assistant/src/runtime/tool-service.ts:57-69`, `pi-optchat/assistant/src/runtime/tool-browser.ts:6-18`, `pi-optchat/assistant/src/computer/manager.ts:239`, `pi-optchat/assistant/src/computer/manager.ts:565`, `pi-optchat/assistant/src/environment/local.ts:21-33`.

### Secret-backed execution: pi-vault

```mermaid
flowchart LR
    P["Pi vault tool or vault CLI"] --> V["Vault configuration and credential sources"]
    V -->|selected values in child environment| S["Child shell"]
    S --> R["Capture and redact output"]
    R -->|bounded output and exit evidence| P
    T["Other Pi tool results"] --> F["Vault tool-result redaction hook"]
    F --> P
```

The vault resolves configured names from supported sources. `vault_run` supplies selected values to a child; it redacts captured streams before clipping them for the caller. The separate Pi hook redacts known values from other tool results, and listing is metadata rather than a value readout. This is not a secret store in the chat log. **Implicit:** source-state cache keyed by file mtime; shell exit, timeout, abort, and single-settlement flags. Sources: `pi-vault/src/index.ts:20-78`, `pi-vault/src/state.ts:29`, `pi-vault/src/state.ts:88-109`, `pi-vault/src/vault-run.ts:71-107`, `pi-vault/src/process.ts:27-94`. The tool call belongs to [Main run](state-machines.md#16-main-run--srcindexts668-startrun-agent_settled-844); a protected OptChat effect may additionally use [Operation journal](state-machines.md#18-operation-journal--srcoperationsts41-operationjournal) and [Effect approvals](state-machines.md#19-effect-approvals--srcauthorizationts215-effectapprovals-srcauthorization-hooksts148).

### Computation and desktop: pi-repl and pi-agent-desktop

```mermaid
flowchart LR
    P["Pi tool call"] --> R["pi-repl kernel and worker VM"]
    R --> N["Accepted cells and retained outputs"]
    N -->|result or page| P
    P --> A["pi-agent-desktop command or JS cell"]
    A --> C["agent-desktop CLI and local OS"]
    C -->|observations and action results| A
    A -->|steps, text or image| P
    B["Pi session or branch boundary"] -->|reset kernel as applicable| R
```

- **pi-repl.** The kernel executes one cell at a time, keeps the VM and accepted compiler history on successful cells, and can drop VM state on failures or reset. Receipts read retained output; reading a receipt does not re-execute code. **Implicit:** session owner, VM presence/busy, per-cell settlement flag, history commit and receipt eviction. Sources: `pi-repl/src/index.ts:6-57`, `pi-repl/src/kernel.ts:9-113`, `pi-repl/src/compiler.ts:11-58`, `pi-repl/src/runtime.ts:6-18`.
- **pi-agent-desktop.** Despite the name this is a desktop-control tool, not a frontend transport for the Pi chat. It dispatches a command or a JS cell; helpers call the desktop CLI, and an acting cell can return a post-action screenshot. Cell context and output are local to the extension rather than an assistant HTTP inbox. **Implicit:** context retained between cells, active/in-flight calls, timeout and drain; physical versus semantic delivery is a command policy, not a chat lifecycle. Sources: `pi-agent-desktop/src/index.ts:6-45`, `pi-agent-desktop/src/exec.ts:23-43`, `pi-agent-desktop/src/exec.ts:57-85`, `pi-agent-desktop/src/exec.ts:140-180`, `pi-agent-desktop/src/cli.ts:83-110`.
- **OptChat machines:** [Main run](state-machines.md#16-main-run--srcindexts668-startrun-agent_settled-844) for both tool routes, with [Operation journal](state-machines.md#18-operation-journal--srcoperationsts41-operationjournal) and [Effect approvals](state-machines.md#19-effect-approvals--srcauthorizationts215-effectapprovals-srcauthorization-hooksts148) when OptChat requires an effect journal or an approval.

## Ranked simplifications

1. **Make WhatsApp ingress single-owner for a given self chat.** The direct poll and supervisor with reconciliation both read wacli and can steer Pi (`pi-optchat/src/whatsapp-bridge.ts:76-123`, `pi-wacli/src/index.ts:111-142`, `pi-wacli/src/index.ts:165-187`). Choose one owner in deployments that enable both. Measure adoption and preserve cursor, command, voice, and approval behavior before retiring either implementation; the code alone does not prove either is unused.
2. **Unify how the manager observes worker delivery, not who owns a run.** OptChat journals pending reports and separately reads external run state; pi-subagents has its own result watcher and completion notifier (`pi-optchat/src/index.ts:459-541`, `pi-optchat/src/external-runs.ts:438-468`, `pi-subagents/src/runs/background/result-watcher.ts:211`, `pi-subagents/src/runs/background/completion-batcher.ts:101`). Standardize delivery identity and distinguish produced, accepted and settled. Keep native and external execution ownership separate. This reduces duplicate reconciliation without granting notice text authority.
3. **Retire unused states only after checking consumers.** The pi-subagents run catalog records `rejected` as a valid run-level status that no runner produces (`pi-subagents/docs/state-machines/runs.md:43-61`). Check retained files and external readers before removing parser compatibility. Prefer deleting the unreachable producer-side branch over pretending an old status is impossible everywhere.
4. **Keep one assistant effect receipt contract.** The Slack relay already uses `Outbox`; the assistant worker still has a distinct effect-state path (`pi-optchat/assistant/src/channels/slack-relay.ts:239-254`, `pi-optchat/assistant/src/runtime/worker.ts:14-26`, `pi-optchat/assistant/src/runtime/worker.ts:235-271`). Reuse the terminal-result vocabulary and preserve the uncertain-send semantics before adding another delivery adapter. Do not merge the Slack inbound queue with the outbound effect journal.

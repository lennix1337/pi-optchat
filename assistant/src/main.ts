import { constants, existsSync, fstatSync, openSync, readSync, closeSync } from 'node:fs';
import type { Server } from 'node:http';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AclInspectionTimeout, checkConfigPrivacy, prepareDatabase } from './store/privacy.ts';
import { remoteOrigins } from './channels/origins.ts';
import { piVoiceProvider, validVoiceConfig, type VoiceConfig } from './voice.ts';
import { openArtifactService } from './artifacts/service.ts';
import { validExecutorConfig, type ExecutorConfig } from './runtime/executor-config.ts';
import { DisplayLearning } from './memory/display-learning.ts';
import type { NotificationChannel } from './notifications/center.ts';
import { validWeekly, weeklyNotice, weeklySchedule, type WeeklyConfig } from './briefing/weekly.ts';

const help = `Manual optional assistant server (Node.js >=24)
Usage: node assistant/src/main.ts --config <absolute-path> [--web]
       node assistant/src/main.ts --help

Supply a user-controlled secret JSON file outside Git, maximum 8192 bytes:
{"version":1,"profileId":"<nonblank>","databasePath":"<absolute durable path>","endpoint":"http://127.0.0.1:<port 1..65535>","token":"<nonempty ASCII printable without whitespace>"}
Optional Slack (Socket Mode, outbound connection only, no public endpoint):
"slack":{"appToken":"xapp-...","team":"T...","appId":"A...","operators":["U..."],"botToken":"xoxb-..."}
only the listed Slack users can suggest tasks; listing them is the operator's authorization.
With the optional botToken, the first operator's DMs become a chat with the OptChat session instead:
GET /v1/slack/inbox?after=<seq> queues them for the session, POST /v1/slack/send {text,threadTs} answers
in that operator's DM only, and POST /v1/slack/update {channel,ts,text} rewrites one of the bot's DM posts
(a decided approval loses its buttons).
Optional local notifications (Windows toast, fixed text per category, never task content):
"notifications":{"local":true}   true is the operator's consent; false revokes it.
Optional Google briefing (read-only; connect accounts first with assistant/scripts/google.mjs):
"google":{"connections":["<name>"],"timeZone":"<IANA>","dailyAt":"HH:MM"}
reads the named accounts' mail and agenda once a day after dailyAt; clients read it at GET /v1/briefing
and ask for a fresh one with POST /v1/briefing. Naming an account here is the operator's consent.
"bills":true inside "google" (off by default) lists bills with a due date found in that mail, by due date, flagging
those due within 3 days.
"trustedSenders":["<address>"] inside "google" (none by default) names senders whose bills can be started as tasks once Gmail has verified the sender domain.
Optional voice uses the existing Pi Voice/F5 local settings and model (no download or cloud call):
"voice":{"piVoicePath":"<absolute installed @earendil-works/pi-voice directory>","settingsPath":"<absolute pi-voice.json>"}
Portuguese must already be selected in /voice-settings. The panel records at most 30 seconds, then shows
an editable transcript for confirmation; audio is never saved. This does not change terminal F5.
Optional tool-free Pi draft executor (off when omitted; authorizes model usage for these channels only):
"executor":{"agentDir":"<absolute Pi config/credential root>","channels":["Pessoal","Voz"]}
Only human-created tasks (and tasks of routines the operator activated) in those exact channels run.
Model usage may consume quota/cost. Without
"provider"/"model" it rotates over every logged-in account's saved default, as pi-multi-account does;
with both it uses only that route. An account limit/auth/transport error waits for the next usable
account (at most 12 switches per task). No sends or provider retries; an interrupted
generation is never replayed automatically.
Optional isolated previews (default off): "executor":{...,"tools":true} lets the model propose showing short text in a
disposable, network-less browser container (Docker and the local image optchat-computer-browser:1 must exist; never pulled).
Every preview needs the local operator's review: node assistant/scripts/executor.mjs <config> reviews | approve <id> | deny <id>,
confirmed by typing in a real terminal. Model text, the panel and the HTTP API cannot decide a review; unanswered ones expire
after an hour and fail the task. No other tool exists.
After restoring a backup, queued/working task revisions are held (the original may have acted after the snapshot): the panel's
inspection lists them, the executor starts nothing for them, and executor.mjs <config> restored | reconcile <taskId> <revision>
ends one as failed so it can be requeued.
Optional routines (off when omitted): "routines":true
Runs the routines managed with assistant/scripts/routine.mjs. A routine starts paused; only an operator's
resume activates it. Each due slot becomes one queued task in the routine's channel (missed slots are
consolidated into one); the draft executor takes it when that channel is one of its channels.
Optional event routines (off when omitted; needs "routines":true):
"events":{"sources":{"<name>":{"format":"github"|"shared","secret":"<16-200 printable characters, no spaces>"}}}
Opens POST /v1/hooks/<name> on the same loopback endpoint. "github" checks X-Hub-Signature-256 (HMAC-SHA256 of the body)
with X-GitHub-Delivery and X-GitHub-Event; "shared" compares the X-Webhook-Secret header and takes X-Delivery-Id and an
optional X-Event-Type. The delivery id makes a retry harmless. Each event queues one task per active routine created
with --schedule '{"kind":"event","source":"<name>"}'; the body is kept as quoted data on the task's origin event
and never as instructions. Only the operator's own proxy can expose the port; the service never does.
Optional reviewed display learning: "learning":true opens only a local read-only panel view.
Propose/measure/review/apply/revert use assistant/scripts/display-learning.mjs and explicit terminal confirmation.
The retained dataset is synthetic; its score is not personal-learning efficacy. It never changes instructions or permissions.
Optional deterministic signal journal (off when omitted): "signals":true
Reads the profile's spool (<OPTCHAT_HOME>/profiles/<id>/signals/inbox.jsonl), stores each signal once, applies fixed
rules and enqueues fixed-text notices on channels that already have consent. It also keeps an outcome journal and a
weekly review of unverified work. No model call, task dispatch or tool use. Publish with
node assistant/scripts/signal.mjs --profile <id> --source <s> --kind <k> --subject <s> --summary <s>.
No other fields are accepted. Keep the token out of arguments and logs.
Config and database must be in private, owner-controlled directories; existing
files and SQLite sidecars must be private. No permissions are changed.
Activation is manual and requires operator permission; this installs no service.
--web explicitly enables the browser panel on the same loopback endpoint; off by default.
Optional "webOrigins":["https://<host>"] enables the panel (as --web does) and also accepts those exact HTTPS
origins, for a proxy the operator runs (e.g. tailscale serve, to reach the panel from the phone); the listener
stays on loopback. Listing an origin is the operator's consent.
Web authentication is not native-terminal approval authority.
The client uses its owner-profile assistant.json with version, profileId, endpoint and token.
Operation (start/stop/health/backup/restore, opt-in autostart): node assistant/scripts/<name>.mjs --help.
`;

/** `channels` maps project names to channel ids; the bot reads the operator's messages there and posts reports by name. */
export type SlackConfig = { appToken: string; team: string; appId: string; operators: string[]; botToken?: string; channels?: Record<string, string>; persona?: { name?: string; icon?: string } };
export type NotificationsConfig = { local: boolean };
export type EventsConfig = { sources: Record<string, import('./http/hooks.ts').HookSource> };
export type GoogleConfig = { connections: string[]; timeZone: string; dailyAt: string; meetingPrep?: boolean; weekly?: WeeklyConfig; bills?: boolean; trustedSenders?: string[] };
export type Config = { version: 1; profileId: string; databasePath: string; endpoint: string; token: string; slack?: SlackConfig; notifications?: NotificationsConfig; google?: GoogleConfig; webOrigins?: string[]; voice?: VoiceConfig; executor?: ExecutorConfig; routines?: true; events?: EventsConfig; learning?: true; signals?: true };
const BASE_KEYS = 'databasePath,endpoint,profileId,token,version';
const OPTIONAL_KEYS = ['slack', 'notifications', 'google', 'webOrigins', 'voice', 'executor', 'routines', 'events', 'learning', 'signals'];

function validWebOrigins(value: unknown): value is string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 4 || !value.every(origin => typeof origin === 'string')) return false;
  try { return remoteOrigins(value).size === value.length; } catch { return false; }
}

function validSenders(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= 50 && value.every(sender => typeof sender === 'string' && sender.length <= 254 && /^[^\s<>@,;"]+@[^\s<>@,;"]+$/.test(sender));
}

function validGoogle(value: unknown): value is GoogleConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const g = value as Record<string, unknown>;
  if (g.weekly !== undefined && !validWeekly(g.weekly)) return false;
  if (Object.keys(g).some(key => !['connections', 'dailyAt', 'timeZone', 'meetingPrep', 'weekly', 'bills', 'trustedSenders'].includes(key))
      || (Object.hasOwn(g, 'meetingPrep') && typeof g.meetingPrep !== 'boolean') || typeof g.dailyAt !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(g.dailyAt)
      || (g.bills !== undefined && typeof g.bills !== 'boolean') || (g.trustedSenders !== undefined && !validSenders(g.trustedSenders))) return false;
  if (!Array.isArray(g.connections) || g.connections.length < 1 || g.connections.length > 10 || new Set(g.connections).size !== g.connections.length ||
      !g.connections.every(name => typeof name === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(name))) return false;
  if (typeof g.timeZone !== 'string' || g.timeZone.length > 64) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: g.timeZone }); return true; } catch { return false; }
}

function validEvents(value: unknown): value is EventsConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).join(',') !== 'sources') return false;
  const sources = (value as { sources: unknown }).sources;
  if (!sources || typeof sources !== 'object' || Array.isArray(sources)) return false;
  const entries = Object.entries(sources);
  return entries.length >= 1 && entries.length <= 10 && entries.every(([name, source]) => /^[a-z0-9][a-z0-9_-]{0,63}$/.test(name) && !!source && typeof source === 'object' && !Array.isArray(source)
    && Object.keys(source).sort().join(',') === 'format,secret' && ['github', 'shared'].includes((source as Record<string, unknown>).format as string)
    && typeof (source as Record<string, unknown>).secret === 'string' && /^[\x21-\x7e]{16,200}$/.test((source as Record<string, string>).secret));
}

function validNotifications(value: unknown): value is NotificationsConfig {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).join(',') === 'local' &&
    typeof (value as Record<string, unknown>).local === 'boolean';
}

const OPTIONAL_CHECKS: Record<string, (value: unknown) => boolean> = { slack: validSlack, notifications: validNotifications, google: validGoogle, webOrigins: validWebOrigins, voice: validVoiceConfig, executor: validExecutorConfig, routines: value => value === true, events: validEvents, learning: value => value === true, signals: value => value === true };

function validPersona(value: unknown): value is { name?: string; icon?: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const p = value as Record<string, unknown>;
  if (!Object.keys(p).every(key => key === 'name' || key === 'icon') || (p.name === undefined && p.icon === undefined)) return false;
  const name = p.name === undefined || (typeof p.name === 'string' && p.name.trim() !== '' && p.name === p.name.trim() && p.name.length <= 80);
  const icon = p.icon === undefined || (typeof p.icon === 'string' && p.icon.length <= 2048 && (/^:[\w+.-]+:$/.test(p.icon) || URL.canParse(p.icon) && new URL(p.icon).protocol === 'https:'));
  return name && icon;
}

function validSlack(value: unknown): value is SlackConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const s = value as Record<string, unknown>;
  const keys = Object.keys(s);
  const allowed = ['appId', 'appToken', 'botToken', 'channels', 'operators', 'persona', 'team'];
  if (!keys.every(key => allowed.includes(key)) || !['appId', 'appToken', 'operators', 'team'].every(key => keys.includes(key))) return false;
  if ('botToken' in s && !(typeof s.botToken === 'string' && /^xoxb-[\x21-\x7e]+$/.test(s.botToken))) return false;
  if ('channels' in s && !('botToken' in s && validSlackChannels(s.channels))) return false;
  if ('persona' in s && !('botToken' in s && validPersona(s.persona))) return false;
  return typeof s.appToken === 'string' && /^xapp-[\x21-\x7e]+$/.test(s.appToken) &&
    typeof s.team === 'string' && /^T[A-Z0-9]{2,20}$/.test(s.team) &&
    typeof s.appId === 'string' && /^A[A-Z0-9]{2,20}$/.test(s.appId) &&
    Array.isArray(s.operators) && s.operators.length >= 1 && s.operators.length <= 20 &&
    s.operators.every(user => typeof user === 'string' && /^[UW][A-Z0-9]{2,20}$/.test(user));
}

function validSlackChannels(value: unknown): value is Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  return entries.length >= 1 && entries.length <= 20 && new Set(entries.map(([, id]) => id)).size === entries.length &&
    entries.every(([name, id]) => /^[a-z0-9][a-z0-9_-]{0,79}$/.test(name) && typeof id === 'string' && /^[CG][A-Z0-9]{2,20}$/.test(id));
}

export function readConfig(path: string): Config {
  if (!isAbsolute(path)) throw new Error('Invalid configuration path');

  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  let data: Buffer;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('Invalid configuration file');
    data = Buffer.alloc(8193);
    let count = 0;
    while (count < data.length) {
      const n = readSync(fd, data, count, data.length - count, null);
      if (!n) break;
      count += n;
    }
    if (count > 8192) throw new Error('Invalid configuration');
    data = data.subarray(0, count);
  } finally { closeSync(fd); }
  const value: unknown = JSON.parse(data.toString('utf8'));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid configuration');
  const v = value as Record<string, unknown>;
  const keys = Object.keys(v).filter(key => !OPTIONAL_KEYS.includes(key)).sort().join(',');
  if (keys !== BASE_KEYS || OPTIONAL_KEYS.some(key => key in v && !OPTIONAL_CHECKS[key](v[key])) || v.version !== 1 || ('events' in v && v.routines !== true) ||
      typeof v.profileId !== 'string' || !v.profileId.trim() || typeof v.databasePath !== 'string' ||
      !isAbsolute(v.databasePath) || v.databasePath.includes('\0') || v.databasePath === ':memory:' ||
      typeof v.token !== 'string' || !/^[\x21-\x7e]+$/.test(v.token) || typeof v.endpoint !== 'string' ||
      !/^http:\/\/127\.0\.0\.1:[0-9]+$/.test(v.endpoint)) throw new Error('Invalid configuration');
  const port = Number(v.endpoint.slice(v.endpoint.lastIndexOf(':') + 1));
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid configuration');
  return v as Config;
}

function privacyFailure(subject: string, error: unknown, files: string): string {
  if (error instanceof AclInspectionTimeout) return `${subject} privacy check timed out: the machine was too busy to inspect the ACL; retry.`;
  return `${subject} privacy check failed: use a private directory and ${files}; verify permissions and ACL inspection.`;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--help') { process.stdout.write(help); return; }
  if (!(args.length === 2 || (args.length === 3 && args[2] === '--web')) || args[0] !== '--config' || !isAbsolute(args[1])) { console.error('Usage: node assistant/src/main.ts --config <absolute-path> [--web] (or --help)'); process.exitCode = 1; return; }
  if (Number(process.versions.node.split('.')[0]) < 24) { console.error('Assistant server requires Node.js >=24.'); process.exitCode = 1; return; }
  try { checkConfigPrivacy(args[1]); }
  catch (error) { console.error(privacyFailure('Configuration', error, 'file')); process.exitCode = 1; return; }
  let config: Config;
  try { config = readConfig(args[1]); }
  catch { console.error('Configuration unavailable or invalid (see --help).'); process.exitCode = 1; return; }
  try { prepareDatabase(config.databasePath); }
  catch (error) { console.error(privacyFailure('Database', error, 'files')); process.exitCode = 1; return; }
  const { TaskStore } = await import('./store/db.ts');
  const { createAssistantServer } = await import('./http/server.ts');
  let store: InstanceType<typeof TaskStore>;
  try { store = new TaskStore(config.databasePath, config.profileId); }
  catch { console.error('Database could not be opened.'); process.exitCode = 1; return; }
  let server: ReturnType<typeof createAssistantServer>;
  const web = args[2] === '--web' || config.webOrigins !== undefined;
  const { serviceSetup } = await import('./service-setup.ts');
  const { osKeyProtector } = await import('./secrets/protector.ts');
  const extras = await startExtras(config, store, web);
  if (!extras) { store.close(); process.exitCode = 1; return; }
  const briefings = extras.server.briefings;
  let localNotificationsEnabled = config.notifications?.local ?? false;
  const setup = () => serviceSetup(
    { ...config, ...(localNotificationsEnabled ? { notifications: { local: true } } : { notifications: undefined }) },
    osKeyProtector(),
    { executor: () => store.latestResult('draft-executor'), ...(briefings ? { briefing: () => briefings.latest() } : {}) },
  );
  const setupActions = web ? createSetupActions(args[1], config, () => localNotificationsEnabled, async enabled => {
    localNotificationsEnabled = enabled;
    extras.setNotificationsConsent?.(enabled);
    return { local: localNotificationsEnabled };
  }) : undefined;
  let artifacts: ReturnType<typeof openArtifactService> | undefined;
  let workers: Workers | undefined;
  let learning: DisplayLearning | undefined;
  try {
    if (config.learning) {
      const path = join(dirname(config.databasePath), 'learning-display.sqlite');
      prepareDatabase(path);

      learning = new DisplayLearning({ databasePath: path, profileId: config.profileId, operatorAuthority: {} });
    }
    workers = await openWorkers(config, store);
    if (web) artifacts = openArtifactService({ databasePath: config.databasePath, profileId: config.profileId });
    server = createAssistantServer({ store, token: config.token, profileId: config.profileId, web, inspection: () => ({ learning: learning ? { current: learning.current(), proposals: learning.list() } : null, notices: extras.notices?.() ?? null, restored: store.restoreHolds() }), ...(web ? { setup, setupActions, artifacts, ...(config.webOrigins ? { webOrigins: config.webOrigins } : {}) } : {}), ...(config.voice ? { voice: piVoiceProvider(config.voice) } : {}), ...workers.server, ...extras.server });
  }
  catch (error) { await workers?.close(); artifacts?.close(); learning?.close(); extras.stop(); store.close(); console.error(`Server could not be initialized: ${error instanceof Error ? error.message : String(error)}`); process.exitCode = 1; return; }
  const running = workers;
  server.once('listening', () => running.start());
  serve(server, { async close() { await running.close(); artifacts?.close(); learning?.close(); extras.stop(); store.close(); } }, config);
}

type Workers = { server: { executor?: () => import('./runtime/task-executor.ts').ExecutorStatus; prompt?: import('./channels/web.ts').PromptSource; events?: import('./http/hooks.ts').EventIntake }; start(): void; close(): Promise<void> };


async function openWorkers(config: Config, store: import('./store/db.ts').TaskStore): Promise<Workers> {
  let routines: import('./routines/service.ts').RoutineService | undefined;
  let executor: import('./runtime/task-executor.ts').TaskExecutor | undefined;
  let toolService: Awaited<ReturnType<typeof import('./runtime/tool-service.ts').openToolService>> | undefined;
  const close = async () => { await executor?.close(); await toolService?.close(); await routines?.close(); };
  try {
    if (config.routines) {
      const { RoutineService } = await import('./routines/service.ts');
      routines = new RoutineService({ store, profileId: config.profileId, tasksDatabase: config.databasePath });
    }
    if (config.executor) {
      const { openTaskExecutor } = await import('./runtime/open-executor.ts');
      const vouching = routines;
      if (config.executor.tools) {
        const { openToolServiceIfDockerUp } = await import('./runtime/tool-service.ts');
        toolService = await openToolServiceIfDockerUp(config, store);
      }
      executor = openTaskExecutor(config, store, vouching ? origin => vouching.created(origin) : undefined, toolService?.tools);
    }
  } catch (error) { await close(); throw error; }
  const drafts = executor;
  return {
    server: {
      ...(drafts ? { executor: () => drafts.status(), prompt: (task: import('./contracts/tasks.ts').Task) => drafts.prompt(task) } : {}),
      ...(routines && config.events ? { events: { sources: config.events.sources, accept: (event: import('./routines/manager.ts').RoutineEvent) => routines!.acceptEvent(event) } } : {}),
    },

    start() {
      routines?.start(() => console.error('Routine pass failed; it keeps retrying.'));
      drafts?.start(() => console.error('Draft executor pass failed; it keeps retrying. See health.mjs for the current state.'));
    },
    close,
  };
}

type Notices = {
  stop(): void; announce(id: string, ref: string, category?: import('./notifications/center.ts').NotificationCategory): void;
  notify(input: import('./notifications/center.ts').NotificationInput): void;
  list(): import('./notifications/center.ts').NotificationRecord[];
  setConsent(enabled: boolean): void;
};
type Journal = { stop(): void; api: import('./http/server.ts').JournalApi };
type Briefings = { stop(): void; provider: import('./http/server.ts').BriefingProvider };

function createSetupActions(
  configPath: string,
  config: Config,
  getNotificationsLocal: () => boolean,
  setNotificationsLocal: (enabled: boolean) => Promise<{ local: boolean }>,
): import('./channels/web.ts').SetupActions {
  let googleConnectInFlight = false;
  const clientFile = join(dirname(config.databasePath), 'google-client.json');
  return {
    async startGoogleConsent({ name, email }) {
      if (!existsSync(clientFile)) throw new Error('google_client_missing');
      if (googleConnectInFlight) throw new Error('google_connect_busy');
      googleConnectInFlight = true;
      const { GoogleLocal } = await import('./connectors/google-local.ts');
      const { osKeyProtector } = await import('./secrets/protector.ts');
      const dir = dirname(config.databasePath);
      for (const dbName of ['vault.sqlite', 'google.sqlite', 'google-gateway.sqlite']) prepareDatabase(join(dir, dbName));
      let local: Awaited<ReturnType<typeof GoogleLocal.open>>;
      try {
        local = await GoogleLocal.open({ databasePath: config.databasePath, profileId: config.profileId, protector: osKeyProtector() });
      } catch (error) {
        googleConnectInFlight = false;
        throw error;
      }
      return new Promise((resolveUrl, rejectUrl) => {
        let settled = false;
        const connectPromise = local.connect({
          name,
          email,
          onUrl: (consentUrl: string) => {
            if (settled) return;
            settled = true;
            resolveUrl({ connectionName: name, email, consentUrl, status: 'pending' });
          },
        });
        void connectPromise.then(
          () => {},
          (error: unknown) => {
            if (!settled) {
              settled = true;
              rejectUrl(error);
            }
          },
        ).finally(() => {
          googleConnectInFlight = false;
          local.close();
        });
      });
    },
    setNotifications: setNotificationsLocal,
    describe() {
      const hasGoogleClient = existsSync(clientFile);
      return {
        storage: { terminalCommand: `node assistant/scripts/start.mjs --config "${configPath}" --web` },
        keys: { terminalCommand: `node assistant/scripts/init.mjs --config "${configPath}" --backup` },
        isolation: { terminalCommand: 'docker pull node:22.23.4-alpine3.23' },
        model: { terminalCommand: `node assistant/scripts/init.mjs --config "${configPath}" --backup` },
        google: {
          canConnect: hasGoogleClient,
          ...(!hasGoogleClient ? { terminalCommand: `node assistant/scripts/google.mjs client --config "${configPath}" --client-file <client.json>` } : {}),
        },
        notifications: {
          canToggleLocal: true,
          local: getNotificationsLocal(),
        },
      };
    },
  };
}

async function startExtras(config: Config, store: import('./store/db.ts').TaskStore, web = false): Promise<{ stop(): void; notices?: () => import('./notifications/center.ts').NotificationRecord[]; setNotificationsConsent?: (enabled: boolean) => void; server: { briefings?: import('./http/server.ts').BriefingProvider; slack?: import('./http/server.ts').SlackBridge; journal?: import('./http/server.ts').JournalApi } } | null> {
  let slack: Awaited<ReturnType<typeof startSlack>> | undefined;
  if (config.slack) {
    try { slack = await startSlack(config, config.slack, store); }
    catch { console.error('Slack channel could not be initialized.'); return null; }
  }

  let piWatch: import('./pi-watch.ts').PiWatch | undefined;
  const poster = slack?.bridge?.poster;
  if (poster) {
    const { PiWatch } = await import('./pi-watch.ts');
    piWatch = new PiWatch({ send: text => poster.send(text) });
    piWatch.start(() => console.error('Pi watch pass failed; it keeps retrying.'));
  }
  let notices: Notices | undefined;
  if (config.notifications) {
    try { notices = await startNotifications(config, config.notifications, store); }
    catch { slack?.stop(); console.error('Notifications could not be initialized.'); return null; }
  }
  let google: Briefings | undefined;
  if (config.google) {
    try { google = await startGoogle(config, config.google, notices); }
    catch { notices?.stop(); slack?.stop(); console.error('Google briefing could not be initialized.'); return null; }
  }
  let journal: Journal | undefined;
  if (config.signals) {
    try { journal = await startJournal(config, notices, web ? ['local', 'web'] : ['local']); }
    catch { google?.stop(); notices?.stop(); slack?.stop(); console.error('Signal journal could not be initialized.'); return null; }
  }
  return {
    stop() { piWatch?.stop(); journal?.stop(); google?.stop(); notices?.stop(); slack?.stop(); },
    ...(notices ? { notices: () => notices!.list(), setNotificationsConsent: (enabled: boolean) => notices!.setConsent(enabled) } : {}),
    server: { ...(google ? { briefings: google.provider } : {}), ...(slack?.bridge ? { slack: slack.bridge } : {}), ...(journal ? { journal: journal.api } : {}) },
  };
}


async function startJournal(config: Config, notices: Notices | undefined, channels: readonly NotificationChannel[]): Promise<Journal> {
  const { SignalStore } = await import('./journal/store.ts');
  const { SignalService } = await import('./journal/service.ts');
  const { SpoolPoller, spoolPath, outcomeSpoolPath } = await import('./journal/spool.ts');
  const path = join(dirname(config.databasePath), 'journal.sqlite');
  prepareDatabase(path);
  const store = new SignalStore(path, config.profileId);
  const service = new SignalService({ store, channels, ...(notices ? { notify: input => notices.notify(input) } : {}) });
  const poller = new SpoolPoller({ path: spoolPath(config.profileId), service });
  const outcomes = new SpoolPoller({ path: outcomeSpoolPath(config.profileId), service: { ingest: value => { service.recordOutcome(value); return {}; } } });
  poller.start(5000, () => console.error('Signal spool pass failed; it keeps retrying.'));
  outcomes.start(5000, () => console.error('Outcome spool pass failed; it keeps retrying.'));
  return { stop() { poller.stop(); outcomes.stop(); store.close(); }, api: service };
}


export function googleBriefingOptions(settings: GoogleConfig): { bills?: true; trustedSenders?: string[] } {
  return { ...(settings.bills ? { bills: true as const } : {}), ...(settings.trustedSenders ? { trustedSenders: [...new Set(settings.trustedSenders.map(sender => sender.toLowerCase()))] } : {}) };
}

async function startGoogle(config: Config, settings: GoogleConfig, notices: Notices | undefined): Promise<Briefings> {
  const { GoogleLocal } = await import('./connectors/google-local.ts');
  const { BriefingService } = await import('./briefing/service.ts');
  const { osKeyProtector } = await import('./secrets/protector.ts');
  const dir = dirname(config.databasePath);
  for (const name of ['vault.sqlite', 'google.sqlite', 'google-gateway.sqlite', 'briefings.sqlite']) prepareDatabase(join(dir, name));
  const local = await GoogleLocal.open({ databasePath: config.databasePath, profileId: config.profileId, protector: osKeyProtector(), ...googleBriefingOptions(settings) });
  const service = new BriefingService({
    local, connections: settings.connections, timeZone: settings.timeZone, dailyAt: settings.dailyAt, meetingPrep: settings.meetingPrep === true,
    ...(notices ? { onMeetingPrep: card => notices.notify({ id: card.cardId, ref: card.cardId, channel: 'local', category: 'meeting_prep_ready' }) } : {}),
    onReady: briefing => {
      console.log(`Google briefing ${briefing.localDate}: ${briefing.items.length} items; sources ${briefing.sources.map(s => `${s.sourceId} ${s.state}`).join(', ')}.`);
      notices?.announce(`briefing-${briefing.localDate}`, `briefing-${briefing.briefingId}`);
    },
    weekly: weeklySchedule(settings.weekly),
    onWeekly: briefing => {
      console.log(`Google weekly review ${briefing.localDate}: ${briefing.items.length} items; sources ${briefing.sources.map(s => `${s.sourceId} ${s.state}`).join(', ')}.`);
      notices?.announce(`weekly-${briefing.localDate}`, `briefing-${briefing.briefingId}`, weeklyNotice(briefing));
    },
  });
  service.start(60_000, error => console.error(`Google briefing failed: ${error instanceof Error && /^[a-z][a-z_]{0,63}$/.test(error.message) ? error.message : 'error'}.`));
  return { stop() { service.stop(); local.close(); }, provider: service };
}


async function startNotifications(config: Config, settings: NotificationsConfig, store: import('./store/db.ts').TaskStore): Promise<Notices> {
  const { createNotificationCenter } = await import('./notifications/center.ts');
  const { TaskNotifier, windowsToast } = await import('./notifications/task-notifier.ts');
  const path = join(dirname(config.databasePath), 'notifications.sqlite');
  prepareDatabase(path);
  const authority = {};
  const center = createNotificationCenter({ databasePath: path, operatorAuthority: authority });
  center.setConsent('local', settings.local, authority);
  if (process.platform !== 'win32') console.error('Local notifications need Windows; notices stay listed but are not shown.');
  const notifier = new TaskNotifier({ store, center, channel: 'local', transport: windowsToast() });
  notifier.start(2000, () => console.error('Notification delivery failed.'));
  return {
    stop() { notifier.stop(); center.close(); },
    list() { return center.list(50); },
    notify(input) { center.notify(input); },
    setConsent(enabled) { center.setConsent('local', enabled, authority); },

    announce(id, ref, category = 'briefing_ready') { try { center.notify({ id, channel: 'local', category, ref }); } catch { console.error('Notification could not be recorded.'); } },
  };
}





async function startSlack(config: Config, settings: SlackConfig, store: import('./store/db.ts').TaskStore): Promise<{ stop(): void; bridge?: import('./http/server.ts').SlackBridge }> {
  const { ChannelLedger } = await import('./channels/inbound.ts');
  const { SlackChannel } = await import('./channels/slack.ts');
  const { SlackSocket } = await import('./channels/slack-socket.ts');
  const { fleetView } = await import('./channels/slack-relay.ts');
  const ledgerPath = join(dirname(config.databasePath), 'channels.sqlite');
  prepareDatabase(ledgerPath);

  const authority = {};
  const ledger = new ChannelLedger({ databasePath: ledgerPath, profileId: config.profileId, operatorAuthority: authority });
  ledger.replaceSenders('slack', settings.team, settings.operators, 'operador', authority);
  let botProcesses: { stop(): void } | undefined;
  let bridge: import('./http/server.ts').SlackBridge | undefined;
  let openFleet: ((triggerId: string) => void) | undefined;
  let held: string[] = [];
  let openRelay: { close(): void } | undefined;
  try {
    if (settings.botToken) {
      const { SlackRelay, SlackPoster } = await import('./channels/slack-relay.ts');
      const relayPath = join(dirname(config.databasePath), 'slack-relay.sqlite');
      prepareDatabase(relayPath);
      const relay = new SlackRelay({ databasePath: relayPath, profileId: config.profileId });
      openRelay = relay;
      const posterOptions = { botToken: settings.botToken, operator: settings.operators[0], ...(settings.channels ? { channels: settings.channels } : {}), ...(settings.persona ? { persona: settings.persona } : {}) };
      const { startSlackFleet, heldByFleet } = await import('./channels/slack-bots.ts');
      const fleet = startSlackFleet({ service: config, databasePath: relayPath, poster: posterOptions, warn: message => console.warn(message) });
      const bots = fleet?.bots;
      botProcesses = fleet;
      const channels = bots && settings.channels ? Object.fromEntries(Object.entries(settings.channels).filter(([, channel]) => !bots.owners.has(channel))) : settings.channels;
      const poster = new SlackPoster(bots ? { ...posterOptions, channels: channels ?? {} } : posterOptions);
      held = heldByFleet(relay, fleet, message => console.warn(message));
      poster.adopt(held);
      relay.attach(poster);
      openFleet = (trigger: string) => {
        const failed = (error: unknown) => console.warn('Fleet modal not opened:', error instanceof Error ? error.message.slice(0, 120) : 'views_open_failed');
        try { void poster.openView(trigger, fleetView(bots?.status() ?? [])).catch(failed); } catch (error) { failed(error); }
      };
      bridge = { relay, poster, filesDir: dirname(config.databasePath), ...(channels ? { channels } : {}), ...(bots ? { bots } : {}) };
    }
    const relayChannels = new Set(Object.values(settings.channels ?? {}));
    const channel = new SlackChannel({ store, ledger, profileId: config.profileId, team: settings.team, appId: settings.appId, ...(bridge ? { relay: bridge.relay, relayChannels, heldChannels: new Set(held), ...(bridge.bots ? { bots: bridge.bots } : {}), ...(openFleet ? { openFleet } : {}) } : {}), reviewLink: id => `${config.endpoint}/#tarefa=${encodeURIComponent(id)}` });
    const socket = new SlackSocket({ appToken: settings.appToken, accept: payload => channel.accept(payload), log: line => console.log(line) });
    socket.start();
    const closers = [socket, botProcesses, ledger, bridge?.bots, bridge?.relay];
    return { stop() { for (const c of closers) if (c) 'stop' in c ? c.stop() : c.close(); }, ...(bridge ? { bridge } : {}) };
  } catch (error) {
    botProcesses?.stop();
    openRelay?.close();
    ledger.close();
    throw error;
  }
}

/**
 * The one log line a failed listen leaves, starting with a fixed `Listen failed: <code>` that `start.mjs` reads back.
 * On Windows, WinNAT/Hyper-V reserves TCP ranges that change at boot (`netsh interface ipv4 show excludedportrange
 * protocol=tcp`) and a listen inside one fails with EACCES, which looked like a bare "Listen failed." for five hours.
 */
export function listenFailureMessage(error: NodeJS.ErrnoException, port: number, platform: NodeJS.Platform = process.platform): string {
  const code = typeof error.code === 'string' && /^[A-Z0-9_]{1,40}$/.test(error.code) ? error.code : 'UNKNOWN';
  const where = `127.0.0.1:${port}`;
  if (code === 'EACCES') {
    return platform === 'win32'
      ? `Listen failed: EACCES on ${where}. Windows reserves this port (an excluded TCP port range: netsh interface ipv4 show excludedportrange protocol=tcp). Use a port below 49152 in the endpoint.`
      : `Listen failed: EACCES on ${where}. The port needs privileges or is not permitted; use an unprivileged port (1024-49151).`;
  }
  if (code === 'EADDRINUSE') {
    return `Listen failed: EADDRINUSE on ${where} (address in use). Another process listens on this port${platform === 'win32' ? ' (or Windows reserved it); use a port below 49152' : ''}.`;
  }
  return `Listen failed: ${code} on ${where}.`;
}

/** Exported for the shutdown test; `main` is the only production caller. */
export function serve(server: Server, store: { close(): void | Promise<void> }, config: Config): void {
  let closing = false;
  let stopWatch: NodeJS.Timeout | undefined;
  const shutdown = () => {
    if (closing) return;
    closing = true;
    clearInterval(stopWatch);
    const deadline = setTimeout(() => server.closeAllConnections(), 2000);
    server.closeIdleConnections();
    server.close(async () => {
      clearTimeout(deadline);
      try { await store.close(); } catch { console.error('Assistant resource shutdown failed.'); process.exitCode = 1; }
      console.log('Assistant stopped: admission closed, requests drained, database closed.');
      // external: Slack's WebSocket close handshake can wait about 10 seconds.
      setTimeout(() => process.exit(), 1500).unref();
    });
  };
  // external: Windows has no graceful signal for a detached process.
  const stopFile = process.env.OPTCHAT_ASSISTANT_STOP_FILE;
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  const port = Number(config.endpoint.slice(config.endpoint.lastIndexOf(':') + 1));
  server.once('error', (error: NodeJS.ErrnoException) => {
    console.error(listenFailureMessage(error, port));
    process.exitCode = 1;
    if (closing) return;
    closing = true;
    setTimeout(() => process.exit(1), 3000).unref();
    void Promise.resolve(store.close()).catch(() => { console.error('Assistant resource shutdown failed.'); }).finally(() => process.exit(1));
  });
  server.listen(port, '127.0.0.1', () => {
    if (stopFile && isAbsolute(stopFile)) stopWatch = setInterval(() => { if (existsSync(stopFile)) shutdown(); }, 200);
    const profile = config.profileId.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, ' ').slice(0, 200);
    console.log(`Assistant listening: profile ${profile} at ${config.endpoint}; database opened.`.replaceAll(config.token, '[redacted]'));
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main().catch(() => { console.error('Assistant startup failed.'); process.exitCode = 1; });
}

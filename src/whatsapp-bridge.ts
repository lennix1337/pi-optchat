import { execFile } from 'node:child_process';
import { constants, readFileSync } from 'node:fs';
import { mkdir, open, readlink, realpath, stat, unlink, type FileHandle } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, isAbsolute, join, sep } from 'node:path';
import { Type } from 'typebox';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { promptText } from './heartbeat.ts';
import { remoteCommand, type CommandState } from './remote-commands.ts';
import {
  accountLabel,
  activateLoggedInProvider,
  formatLoginReply,
  looksLikeOAuthCode,
  type LoginCompletionEvent,
  type RemoteLoginManager,
} from './remote-login.ts';
import { scrubSecrets } from './secret-scrub.ts';
import { finalText } from './slack-bridge.ts';
import { atomicWrite } from './store.ts';
import { transcribeAudio } from './transcribe.ts';

/**
 * The operator's WhatsApp as another door into this chat, through wacli (https://wacli.sh), a CLI linked to his
 * WhatsApp as a device. wacli's own `sync --follow` keeps its local store current; this bridge only reads that store
 * (`--read-only`) and sends replies through it. It reads ONE chat and accepts only the operator there, so a message
 * from anyone else never reaches the agent, and it writes only to that same chat: never to a third party.
 * Commands (`status`, `cota`, `modelo`...) are answered here without a model turn, like on Slack; anything else becomes
 * a `[WhatsApp] ` user message whose run's final answer goes back to the chat. An account switch is not approved from
 * here: that stays on Slack's Aprovar or the terminal.
 *
 * Config: `~/.pi/agent/optchat-whatsapp.json` = { "wacli": "path/to/wacli.exe", "chat": "<chat JID>",
 *   "operator": "<sender JID>" | "self", "account"?: "<wacli named account>" }. "self" is his own "Message yourself"
 * chat, where his messages are FromMe; replies there use `--allow-self` (WhatsApp may not show them on the phone).
 * Without the file the bridge stays off.
 */
export const WHATSAPP_PREFIX = '[WhatsApp] ';
export const WHATSAPP_CONFIG = join(process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent'), 'optchat-whatsapp.json');
/** Every reply starts with this, so the bridge never reads its own message back as the operator's (self chat). */
export const BOT_MARK = '\u{1f916} ';
const CURSOR = 'whatsapp-cursor.json';
const FILES_DIR = 'whatsapp-files';
const FILE_READS = 4;
const MAX_MEDIA_BYTES = 50 * 1024 * 1024;
const MAX_TEXT = 4000;
const MAX_CAPTION = 1024;
const MAX_CHUNKS = 5;
const MAX_QUOTED_TEXT = 240;
const TRUNCATION_NOTICE = '\n\n… (resposta truncada por limite do WhatsApp)';
const REACTION_SEEN = '\u{1f440}';
const REACTION_DONE = '\u2705';
const REACTION_FAILED = '\u274c';

const SECRET_NAME = /(?:^|[\\/])(?:\.env(?:\.[^\\/]*)?|\.npmrc|\.netrc|\.pgpass|\.pypirc|\.htpasswd|\.git-credentials|\.git[\\/]config|\.(?:bash|zsh)?(?:rc|_profile)|\.profile|shadow|\.s3cfg|\.boto|\.terraformrc|\.vault-token|wallet\.dat|\.[a-z]*_history|kubeconfig[^\\/]*|auth\.json|[^\\/]*(?:credential|secret|token|service[-_]?account|password|passwd)[^\\/]*|id_(?:rsa|dsa|ecdsa|ed25519)[^\\/]*|[^\\/]*\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ppk|gpg|p8|keytab|ovpn|tfstate(?:\.backup)?|db|sqlite3?))$/i;
const SECRET_DIR = /(?:^|[\\/])(?:\.ssh|\.gnupg|\.aws|\.azure|\.kube|\.docker|\.password-store|\.config[\\/](?:gcloud|gh))[\\/]/i;
const GENERATED_ROOTS = ['projetos', 'scratch', 'Downloads', 'Documents'];

const secretPath = (path: string) => SECRET_NAME.test(path) || SECRET_DIR.test(path);

async function generatedRoots(extraRoots?: readonly string[]): Promise<string[]> {
  const candidates = extraRoots
    ? [...extraRoots]
    : [tmpdir(), '/tmp', '/var/tmp', ...GENERATED_ROOTS.map(folder => join(homedir(), folder))];
  const resolved = await Promise.all(candidates.map(async root => {
    try { return await realpath(root); } catch { return undefined; }
  }));
  return resolved.filter((root): root is string => root !== undefined);
}

async function inGeneratedFolder(real: string, extraRoots?: readonly string[]): Promise<boolean> {
  return (await generatedRoots(extraRoots)).some(root => real.startsWith(root + sep));
}

async function openedPath(fd: number): Promise<string | undefined> {
  try { return await readlink(`/proc/self/fd/${fd}`); } catch { return undefined; }
}

async function openedFileIsValidated(fd: number, real: string, info: { dev: number | bigint; ino: number | bigint }): Promise<boolean> {
  const opened = await openedPath(fd);
  if (opened !== undefined) return opened === real;
  try {
    const validated = await stat(real);
    return validated.dev === info.dev && validated.ino === info.ino;
  } catch { return false; }
}

async function mapBounded<T, R>(items: readonly T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      out[index] = await run(items[index]!);
    }
  }));
  return out;
}

function safeCut(text: string, limit: number): number {
  let cut = Math.min(limit, text.length);
  if (cut > 1) {
    const code = text.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut--;
  }
  return cut;
}

function splitAtBoundary(remaining: string, limit: number): { head: string; tail: string } {
  if (remaining.length <= limit) return { head: remaining, tail: '' };
  const minCut = Math.floor(limit * 0.5);
  const para = remaining.lastIndexOf('\n\n', limit);
  if (para >= minCut) return { head: remaining.slice(0, para), tail: remaining.slice(para + 2) };
  const line = remaining.lastIndexOf('\n', limit);
  if (line >= minCut) return { head: remaining.slice(0, line), tail: remaining.slice(line + 1) };
  const space = remaining.lastIndexOf(' ', limit);
  if (space >= minCut) return { head: remaining.slice(0, space), tail: remaining.slice(space + 1) };
  const cut = safeCut(remaining, limit);
  return { head: remaining.slice(0, cut), tail: remaining.slice(cut) };
}

/** Splits an outgoing reply into BOT_MARK-prefixed chunks within `maxLength`, capped at `maxChunks`. */
export function chunkWhatsAppText(text: string, maxLength = MAX_TEXT, maxChunks = MAX_CHUNKS): string[] {
  const single = `${BOT_MARK}${text}`;
  if (single.length <= maxLength) return [single];

  const maxHeaderLen = `${BOT_MARK}(${maxChunks}/${maxChunks})\n`.length;
  const budget = Math.max(1, maxLength - maxHeaderLen);
  const finalBudget = Math.max(1, budget - TRUNCATION_NOTICE.length);
  const parts: string[] = [];
  let remaining = text;

  while (remaining.length > 0) {
    if (parts.length === maxChunks - 1) {
      if (remaining.length <= budget) {
        parts.push(remaining);
      } else {
        const { head } = splitAtBoundary(remaining, finalBudget);
        parts.push(`${head.trimEnd()}${TRUNCATION_NOTICE}`);
      }
      break;
    }
    if (remaining.length <= budget) {
      parts.push(remaining);
      break;
    }
    const { head, tail } = splitAtBoundary(remaining, budget);
    parts.push(head);
    remaining = tail;
  }

  if (parts.length === 1) return [`${BOT_MARK}${parts[0]}`];
  const total = parts.length;
  return parts.map((part, i) => `${BOT_MARK}(${i + 1}/${total})\n${part}`);
}

export type WhatsAppConfig = { wacli: string; chat: string; operator: string; account?: string };
type MediaKind = 'audio' | 'image' | 'video' | 'sticker' | 'document';
type InboundMedia = { kind: MediaKind; mimetype: string; filename: string; size?: number };
type RawMedia = {
  MediaType?: string;
  Type?: string;
  type?: string;
  MimeType?: string;
  MediaMimeType?: string;
  Mimetype?: string;
  mimetype?: string;
  Filename?: string;
  FileName?: string;
  MediaFilename?: string;
  filename?: string;
  MediaCaption?: string;
  Caption?: string;
  caption?: string;
  MediaSize?: number;
  FileLength?: number;
  Size?: number;
  size?: number;
};
type Message = RawMedia & {
  MsgID: string;
  ChatJID: string;
  SenderJID?: string;
  FromMe?: boolean;
  Text?: string;
  Timestamp: string;
  Media?: RawMedia | RawMedia[];
  Attachments?: RawMedia[];
  quoted_sender_name?: string;
  quotedSenderName?: string;
  QuotedSenderName?: string;
  quoted_text?: string;
  quotedText?: string;
  QuotedText?: string;
};
export type Runner = (file: string, args: readonly string[]) => Promise<string>;
export type ValidatedOutboundFile = { path: string; name: string; bytes: number };
export type WhatsAppSendResult = { textSent: boolean; files: ValidatedOutboundFile[] };

const defaultRunner: Runner = (file, args) => new Promise((resolve, reject) =>
  execFile(file, args as string[], { timeout: 60_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => error ? reject(error) : resolve(stdout)));

const MIME_BY_KIND: Readonly<Record<MediaKind, string>> = {
  audio: 'audio/ogg',
  image: 'image/jpeg',
  video: 'video/mp4',
  sticker: 'image/webp',
  document: 'application/octet-stream',
};

const EXT_BY_MIME: Readonly<Record<string, string>> = {
  'audio/ogg': 'ogg',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/wav': 'wav',
  'audio/webm': 'webm',
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'application/pdf': 'pdf',
  'text/plain': 'txt',
};

function sanitizeFilename(name: string): string {
  return basename(name.replace(/\\/g, '/')).replace(/[^\w.-]+/g, '_').replace(/^\.+/, '').slice(-120) || 'file';
}

function classifyMediaKind(rawType: string, rawMime: string): MediaKind | undefined {
  const t = rawType.trim().toLowerCase();
  const mime = rawMime.trim().toLowerCase();
  if (t === 'audio' || t === 'ptt' || t === 'voice' || t.startsWith('audio/') || mime.startsWith('audio/')) return 'audio';
  if (t === 'sticker') return 'sticker';
  if (t === 'image' || t === 'photo' || t.startsWith('image/') || mime.startsWith('image/')) return 'image';
  if (t === 'video' || t.startsWith('video/') || mime.startsWith('video/')) return 'video';
  if (t === 'document' || t === 'file' || t.startsWith('application/') || (mime && mime !== 'text/plain')) return 'document';
  if (mime === 'text/plain') return 'document';
  return undefined;
}

function parseMediaEntry(entry: RawMedia): InboundMedia | undefined {
  const rawType = typeof entry.MediaType === 'string' ? entry.MediaType
    : typeof entry.Type === 'string' ? entry.Type
      : typeof entry.type === 'string' ? entry.type : '';
  const rawMime = typeof entry.MimeType === 'string' ? entry.MimeType
    : typeof entry.MediaMimeType === 'string' ? entry.MediaMimeType
      : typeof entry.Mimetype === 'string' ? entry.Mimetype
        : typeof entry.mimetype === 'string' ? entry.mimetype : '';
  const rawName = typeof entry.Filename === 'string' ? entry.Filename
    : typeof entry.FileName === 'string' ? entry.FileName
      : typeof entry.MediaFilename === 'string' ? entry.MediaFilename
        : typeof entry.filename === 'string' ? entry.filename : '';
  const kind = classifyMediaKind(rawType, rawMime) ?? (rawName.trim() ? 'document' : undefined);
  if (!kind) return undefined;
  const mimetype = rawMime.trim() || (rawType.includes('/') ? rawType.trim() : MIME_BY_KIND[kind]);
  const baseMime = mimetype.split(';')[0]!.trim().toLowerCase();
  const ext = EXT_BY_MIME[baseMime] ?? (kind === 'document' ? 'bin' : kind);
  const filename = sanitizeFilename(rawName.trim() || `${kind}.${ext}`);
  const rawSize = entry.MediaSize ?? entry.FileLength ?? entry.Size ?? entry.size;
  const size = typeof rawSize === 'number' && Number.isFinite(rawSize) && rawSize >= 0 ? rawSize : undefined;
  return { kind, mimetype, filename, ...(size !== undefined ? { size } : {}) };
}

function extractMedia(m: Message): InboundMedia[] {
  const out: InboundMedia[] = [];
  if (Array.isArray(m.Attachments)) {
    for (const item of m.Attachments) {
      const parsed = parseMediaEntry(item);
      if (parsed) out.push(parsed);
    }
  }
  if (Array.isArray(m.Media)) {
    for (const item of m.Media) {
      const parsed = parseMediaEntry(item);
      if (parsed) out.push(parsed);
    }
  } else if (m.Media && typeof m.Media === 'object') {
    const parsed = parseMediaEntry(m.Media);
    if (parsed) out.push(parsed);
  }
  if (!out.length) {
    const parsed = parseMediaEntry(m);
    if (parsed) out.push(parsed);
  }
  return out;
}

function messageTextCandidates(m: Message): string[] {
  const values: unknown[] = [m.Text, m.MediaCaption, m.Caption, m.caption];
  if (m.Media && !Array.isArray(m.Media)) values.push(m.Media.MediaCaption, m.Media.Caption, m.Media.caption);
  return values.filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
}

function messageText(m: Message): string {
  return messageTextCandidates(m)[0]?.trim() ?? '';
}

function firstNonEmpty(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed) return trimmed;
    }
  }
  return undefined;
}

function quotedHeader(m: Message): string {
  const rawText = firstNonEmpty(m.quoted_text, m.quotedText, m.QuotedText);
  if (!rawText) return '';
  const compact = rawText.replace(/\s+/g, ' ');
  const snippet = compact.length > MAX_QUOTED_TEXT
    ? `${compact.slice(0, safeCut(compact, MAX_QUOTED_TEXT - 1)).trimEnd()}…`
    : compact;
  const sender = firstNonEmpty(m.quoted_sender_name, m.quotedSenderName, m.QuotedSenderName);
  return sender ? `[Respondendo a ${sender}: "${snippet}"]\n` : `[Respondendo: "${snippet}"]\n`;
}

function isReplyToRejection(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  if (/timed?\s*out|etimedout/i.test(message)) return false;
  return /reply[-_\s]?to|quot(?:e|ed|ing)|unknown flag|flag provided but not defined|not found|invalid.*(?:id|message|reply)|unsupported/i.test(message);
}

function parseWacliJson(raw: string): Record<string, unknown> | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

function assertWacliOk(raw: string): Record<string, unknown> | undefined {
  const out = parseWacliJson(raw);
  // external: wacli returns success, data and error fields and reports unpaired or locked stores as errors.
  if (out?.success === false) throw new Error(`wacli: ${String(out.error).slice(0, 200)}`);
  return out;
}

/** Validates a local file before sending it over WhatsApp: absolute path, allowed folder, non-credential, regular file, size cap, and secret scan. */
export async function validateOutboundFile(
  filePath: string,
  options: { maxBytes?: number; allowedRoots?: readonly string[] } = {},
): Promise<ValidatedOutboundFile> {
  const maxBytes = options.maxBytes ?? MAX_MEDIA_BYTES;
  if (!isAbsolute(filePath)) throw new Error(`Recusado (file_path_not_absolute): caminho deve ser absoluto: ${filePath}`);
  let real: string;
  try { real = await realpath(filePath); } catch { throw new Error(`Recusado (file_not_found): arquivo não encontrado: ${filePath}`); }
  if (!await inGeneratedFolder(real, options.allowedRoots)) {
    throw new Error(`Recusado (file_outside_generated_folders): arquivo fora das pastas permitidas: ${filePath}`);
  }
  if (secretPath(filePath) || secretPath(real)) {
    throw new Error(`Recusado (file_is_credential): arquivo de credencial não pode ser enviado: ${basename(filePath)}`);
  }
  let handle: FileHandle;
  try {
    handle = await open(real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code === 'ELOOP' ? 'file_changed' : 'file_not_found';
    throw new Error(`Recusado (${code}): não foi possível abrir ${filePath}`);
  }
  let bytes: Buffer;
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error(`Recusado (file_not_regular): não é um arquivo regular: ${filePath}`);
    if (!await openedFileIsValidated(handle.fd, real, info)) throw new Error(`Recusado (file_changed): arquivo alterado durante a validação: ${filePath}`);
    if (info.size === 0 || info.size > maxBytes) {
      throw new Error(`Recusado (file_size_not_allowed): tamanho inválido (${info.size} bytes; limite ${maxBytes})`);
    }
    bytes = await handle.readFile();
  } finally {
    await handle.close();
  }
  const text = bytes.toString('latin1');
  const scrubbed = scrubSecrets(text, bytes.includes(0) ? { skipEntropy: true } : undefined);
  if (scrubbed !== text) {
    throw new Error(`Recusado (file_has_secret): segredo detectado no conteúdo de ${basename(filePath)}`);
  }
  return { path: real, name: basename(filePath), bytes: bytes.length };
}

export function readWhatsAppConfig(file = WHATSAPP_CONFIG): WhatsAppConfig | undefined {
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(file, 'utf8')); } catch { return undefined; }
  const c = raw as Partial<WhatsAppConfig>;
  const jid = (v: unknown) => typeof v === 'string' && /^[\w.:-]+@[\w.]+$/.test(v);
  if (typeof c.wacli !== 'string' || !jid(c.chat) || !(c.operator === 'self' || jid(c.operator))) return undefined;
  return { wacli: c.wacli, chat: c.chat!, operator: c.operator!, ...(typeof c.account === 'string' ? { account: c.account } : {}) };
}

export class WhatsAppBridge {
  private timer: ReturnType<typeof setInterval> | undefined;
  private polling = false;
  private answering = false;
  private answeringMsgId: string | undefined;
  private readonly pending = new Set<string>();
  private readonly pendingMsgIds = new Map<string, string[]>();
  private readonly options: {
    intervalMs: number;
    run: Runner;
    now: () => number;
    warn: (text: string) => void;
    accepting: () => boolean;
    remoteLogin?: RemoteLoginManager;
    transcribe: (audioPath: string) => Promise<string>;
    maxMediaBytes: number;
    allowedRoots?: readonly string[];
  };

  constructor(private readonly pi: Pick<ExtensionAPI, 'sendUserMessage'>, private readonly config: WhatsAppConfig, private readonly dir: () => string | undefined,
    private readonly state: () => CommandState, options: Partial<WhatsAppBridge['options']> = {}) {
    this.options = {
      intervalMs: 5000,
      run: defaultRunner,
      now: Date.now,
      warn: () => {},
      accepting: () => true,
      transcribe: transcribeAudio,
      maxMediaBytes: MAX_MEDIA_BYTES,
      ...options,
    };
  }

  start(): void {
    this.stop();
    this.timer = setInterval(() => void this.poll().catch(error => this.options.warn(`WhatsApp pass failed; it retries: ${error instanceof Error ? error.message : String(error)}`)), this.options.intervalMs);
    this.timer.unref?.();
  }
  stop(): void { clearInterval(this.timer); this.answering = false; this.answeringMsgId = undefined; }

  /** Marks the current WhatsApp turn as already answered by `whatsapp_send`, suppressing a duplicate final reply. */
  answered(): void { this.answering = false; this.answeringMsgId = undefined; }

  private enqueuePending(prompt: string, msgId: string): void {
    this.pending.add(prompt);
    const ids = this.pendingMsgIds.get(prompt);
    if (ids) ids.push(msgId);
    else this.pendingMsgIds.set(prompt, [msgId]);
  }

  private dequeuePending(prompt: string, msgId: string): void {
    const ids = this.pendingMsgIds.get(prompt);
    if (ids) {
      const idx = ids.lastIndexOf(msgId);
      if (idx >= 0) ids.splice(idx, 1);
      if (ids.length === 0) {
        this.pendingMsgIds.delete(prompt);
        this.pending.delete(prompt);
      }
    } else {
      this.pending.delete(prompt);
    }
  }

  private async react(msgId: string | undefined, emoji: string): Promise<void> {
    if (!msgId) return;
    try {
      const stdout = await this.options.run(
        this.config.wacli,
        this.args(
          'send',
          'react',
          '--to',
          this.config.chat,
          '--id',
          msgId,
          '--emoji',
          emoji,
          ...(this.config.operator === 'self' ? ['--allow-self'] : []),
        ),
      );
      assertWacliOk(stdout);
    } catch {}
  }

  private async sendWithReplyToFallback(baseArgs: readonly string[], replyTo?: string): Promise<void> {
    const selfArgs = this.config.operator === 'self' ? ['--allow-self'] : [];
    if (!replyTo) {
      assertWacliOk(await this.options.run(this.config.wacli, this.args(...baseArgs, ...selfArgs)));
      return;
    }
    try {
      assertWacliOk(await this.options.run(this.config.wacli, this.args(...baseArgs, '--reply-to', replyTo, ...selfArgs)));
    } catch (error) {
      if (!isReplyToRejection(error)) throw error;
      assertWacliOk(await this.options.run(this.config.wacli, this.args(...baseArgs, ...selfArgs)));
    }
  }

  private args(...rest: string[]): string[] { return [...(this.config.account ? ['--account', this.config.account] : []), '--json', ...rest]; }

  /** The operator's own messages in the configured chat, never the bot's replies. */
  private fromOperator(m: Message): boolean {
    if (m.ChatJID !== this.config.chat) return false;
    const isOperator = this.config.operator === 'self' ? m.FromMe === true : m.FromMe !== true && m.SenderJID === this.config.operator;
    if (!isOperator) return false;
    const botPrefix = BOT_MARK.trim();
    const texts = messageTextCandidates(m);
    if (texts.some(t => t.trimStart().startsWith(botPrefix))) return false;
    return texts.length > 0 || extractMedia(m).length > 0;
  }

  /** One pass: new operator messages after the cursor, oldest first; the cursor moves past each one handled. */
  async poll(): Promise<number> {
    const dir = this.dir();
    if (!dir || this.polling || !this.options.accepting()) return 0;
    this.polling = true;
    try {
      const cursor = this.cursor(dir);
      if (!cursor) { this.save(dir, { after: new Date(this.options.now()).toISOString(), seen: [] }); return 0; }
      const out = assertWacliOk(await this.options.run(this.config.wacli, this.args('--read-only', 'messages', 'list', '--chat', this.config.chat, '--after', cursor.after, '--asc', '--limit', '20')));
      const data = out?.data as { messages?: unknown } | undefined;
      const messages: Message[] = Array.isArray(data?.messages) ? data.messages as Message[] : [];
      let handled = 0;
      for (const m of messages) {
        if (cursor.seen.includes(m.MsgID)) continue;
        let committed = false;
        const commitCursor = () => {
          if (committed) return;
          committed = true;
          cursor.seen = [...cursor.seen, m.MsgID].slice(-50);
          if (Date.parse(m.Timestamp) > Date.parse(cursor.after)) cursor.after = m.Timestamp;
          this.save(dir, cursor);
        };
        if (!this.fromOperator(m)) {
          commitCursor();
          continue;
        }
        let outboundAttempted = false;
        try {
          await this.handle(dir, m, () => {
            outboundAttempted = true;
            commitCursor();
          });
          commitCursor();
          handled++;
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          await this.react(m.MsgID, REACTION_FAILED);
          if (outboundAttempted) {
            this.options.warn(`WhatsApp message ${m.MsgID} not answered; not retried: ${detail}`);
          } else {
            this.options.warn(`WhatsApp message ${m.MsgID} failed before dispatch; will retry: ${detail}`);
            await this.send(
              `⚠️ Não consegui processar sua mensagem (${detail.slice(0, 160)}). Vou tentar novamente ou mande de novo.`,
              { replyTo: m.MsgID, reactDone: false },
            ).catch(() => {});
            break;
          }
        }
      }
      return handled;
    } finally { this.polling = false; }
  }

  private async downloadAttachment(dir: string, msgId: string, media: InboundMedia, index: number): Promise<string> {
    try {
      if (media.size !== undefined && media.size > this.options.maxMediaBytes) {
        throw new Error(`file_too_large (${media.size} bytes)`);
      }
      const folder = join(dir, FILES_DIR);
      await mkdir(folder, { recursive: true });
      const safeId = msgId.replace(/[^\w.-]+/g, '_').slice(0, 60) || 'msg';
      const suffix = index > 0 ? `-${index}` : '';
      const destPath = join(folder, `${this.options.now()}-${safeId}${suffix}-${media.filename}`);
      const out = assertWacliOk(await this.options.run(
        this.config.wacli,
        this.args('media', 'download', '--chat', this.config.chat, '--id', msgId, '--output', destPath),
      ));
      const data = (out?.data && typeof out.data === 'object' ? out.data : {}) as Record<string, unknown>;
      const returnedPath = typeof data.path === 'string' && data.path.trim() ? data.path.trim()
        : typeof data.Path === 'string' && data.Path.trim() ? data.Path.trim()
          : typeof data.output === 'string' && data.output.trim() ? data.output.trim()
            : destPath;
      const info = await stat(returnedPath);
      if (!info.isFile()) throw new Error('downloaded_not_regular');
      if (info.size > this.options.maxMediaBytes) {
        if (returnedPath.startsWith(folder + sep)) await unlink(returnedPath).catch(() => undefined);
        throw new Error(`file_too_large (${info.size} bytes)`);
      }
      const returnedMime = typeof data.mime_type === 'string' && data.mime_type.trim() ? data.mime_type.trim()
        : typeof data.mimetype === 'string' && data.mimetype.trim() ? data.mimetype.trim()
          : typeof data.MimeType === 'string' && data.MimeType.trim() ? data.MimeType.trim()
            : media.mimetype;
      const line = `- ${media.filename} [${returnedMime}]: ${returnedPath}`;
      if (media.kind === 'audio' || returnedMime.startsWith('audio/')) {
        try {
          const words = (await this.options.transcribe(returnedPath)).trim();
          return words ? `${line}\n  Transcrição: "${words}"` : `${line} (transcrição local vazia)`;
        } catch (error) {
          return `${line} (transcrição local falhou: ${error instanceof Error ? error.message : String(error)})`;
        }
      }
      const hint = media.kind === 'video' || returnedMime.startsWith('video/')
        ? ' (vídeo: transcreva o áudio dele)'
        : media.kind === 'image' || media.kind === 'sticker' || returnedMime.startsWith('image/')
          ? ' (veja com read)'
          : ' (documento: leia com read)';
      return `${line}${hint}`;
    } catch (error) {
      return `- ${media.filename} [${media.mimetype}]: não baixou (${error instanceof Error ? error.message : String(error)})`;
    }
  }

  private async handle(dir: string, m: Message, beforeOutboundSend: () => void): Promise<void> {
    await this.react(m.MsgID, REACTION_SEEN);
    const text = messageText(m);
    const mediaList = extractMedia(m);
    const quote = quotedHeader(m);
    if (!mediaList.length) {
      const state = this.state();
      const command = remoteCommand(text, state);
      if (!command) {
        const login = this.options.remoteLogin;
        if (login) {
          const loginStep = await login.tryConsumeInput(text);
          if (loginStep) {
            const activeModel = loginStep.provider && loginStep.text.startsWith('✅')
              ? await activateLoggedInProvider(loginStep.provider, state) : undefined;
            beforeOutboundSend();
            await this.send(formatLoginReply(loginStep.text, activeModel), { replyTo: m.MsgID });
            return;
          }
          if (login.activeProvider && looksLikeOAuthCode(text)) {
            beforeOutboundSend();
            await this.send(
              `🔐 O login de *${accountLabel(login.activeProvider)}* (\`${login.activeProvider}\`) aguarda autorização no navegador (ou mande *cancelar*).`,
              { replyTo: m.MsgID },
            );
            return;
          }
        }
        const message = `${WHATSAPP_PREFIX}${quote}${text}`;
        this.enqueuePending(message, m.MsgID);
        try {
          this.pi.sendUserMessage(message, { deliverAs: 'steer' });
        } catch (error) {
          this.dequeuePending(message, m.MsgID);
          throw error;
        }
        return;
      }
      const result = await command.command.run(state, command.arg);
      beforeOutboundSend();
      await this.send(
        result.confirm ? `${result.text} Troca de conta só com aprovação no Slack (botão Aprovar) ou no terminal; pelo WhatsApp não troco.` : result.text,
        { replyTo: m.MsgID },
      );
      return;
    }

    const indexed = mediaList.map((media, index) => ({ media, index }));
    const lines = await mapBounded(indexed, FILE_READS, ({ media, index }) => this.downloadAttachment(dir, m.MsgID, media, index));
    const body = text || '(sem texto: só anexo)';
    const message = `${WHATSAPP_PREFIX}${quote}${body}\n\nAnexos:\n${lines.join('\n')}`;
    this.enqueuePending(message, m.MsgID);
    try {
      this.pi.sendUserMessage(message, { deliverAs: 'steer' });
    } catch (error) {
      this.dequeuePending(message, m.MsgID);
      throw error;
    }
  }

  /** Sends a background device-code login completion or failure notice back to WhatsApp. */
  async handleBackgroundLogin(event: LoginCompletionEvent): Promise<void> {
    if (!this.dir()) return;
    const activeModel = event.ok ? await activateLoggedInProvider(event.provider, this.state()) : undefined;
    const text = formatLoginReply(event.text, activeModel);
    await this.send(text, { replyTo: undefined }).catch(error => {
      this.options.warn(`WhatsApp login completion not sent: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  /** Called for every user message of a run; a `[WhatsApp]` one makes this run answer in the chat. */
  sawUserMessage(text: string): void {
    if (!this.pending.delete(text)) return;
    this.answering = true;
    const ids = this.pendingMsgIds.get(text);
    this.answeringMsgId = ids?.shift();
    if (ids && ids.length > 0) this.pending.add(text);
    else this.pendingMsgIds.delete(text);
  }

  async runEnded(messages: readonly AgentMessage[]): Promise<void> {
    if (!this.answering) return;
    const replyTo = this.answeringMsgId;
    this.answering = false;
    this.answeringMsgId = undefined;
    const last = [...messages].reverse().find(m => m.role === 'assistant') as { stopReason?: string; errorMessage?: string } | undefined;
    const text = finalText(messages);
    const failed = last?.stopReason === 'error' || last?.stopReason === 'aborted';
    if (failed || !text) {
      const reason = last?.errorMessage?.trim() ? `: ${last.errorMessage.trim().slice(0, 160)}` : '';
      const notice = failed
        ? (text ? `⚠️ A execução terminou com erro${reason}.\n\n${text}` : `⚠️ A execução falhou${reason || ' sem resposta em texto'}.`)
        : 'Recebi, mas a execução terminou sem resposta em texto.';
      this.options.warn(failed
        ? `WhatsApp run ended with ${last?.stopReason}${reason}`
        : 'WhatsApp run ended without text reply.');
      await this.react(replyTo, REACTION_FAILED);
      try { await this.send(notice, { replyTo, reactDone: false }); }
      catch (error) { this.options.warn(`WhatsApp reply not sent: ${error instanceof Error ? error.message : String(error)}`); }
      return;
    }
    try { await this.send(text, { replyTo, reactDone: true }); }
    catch (error) {
      await this.react(replyTo, REACTION_FAILED);
      this.options.warn(`WhatsApp reply not sent: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Only ever to the configured chat. A send is not retried: WhatsApp may already have the message. */
  async send(text: string, options?: { replyTo?: string; reactDone?: boolean }): Promise<void> {
    const replyTo = options && 'replyTo' in options ? options.replyTo : this.answeringMsgId;
    const chunks = chunkWhatsAppText(text);
    for (let i = 0; i < chunks.length; i++) {
      const body = chunks[i]!;
      await this.sendWithReplyToFallback(
        ['send', 'text', '--to', this.config.chat, '--message', body],
        i === 0 ? replyTo : undefined,
      );
    }
    if (replyTo && options?.reactDone !== false) {
      await this.react(replyTo, REACTION_DONE);
    }
  }

  /** Sends text and optional validated local files to the configured chat with BOT_MARK captions and --allow-self when in self-chat mode. */
  async sendMessage(text: string, files?: readonly string[], options?: { replyTo?: string }): Promise<WhatsAppSendResult> {
    const replyTo = options && 'replyTo' in options ? options.replyTo : this.answeringMsgId;
    const fileList = Array.isArray(files) ? files : [];
    const validated: ValidatedOutboundFile[] = [];
    for (const filePath of fileList) {
      validated.push(await validateOutboundFile(filePath, {
        maxBytes: this.options.maxMediaBytes,
        allowedRoots: this.options.allowedRoots,
      }));
    }
    if (!validated.length) {
      await this.send(text, { replyTo, reactDone: true });
      return { textSent: true, files: [] };
    }
    const trimmed = text.trim();
    const captionFits = trimmed.length > 0 && (`${BOT_MARK}${trimmed}`).length <= MAX_CAPTION;
    let textSent = false;
    let quoted = false;
    if (trimmed.length > 0 && !captionFits) {
      await this.send(trimmed, { replyTo, reactDone: false });
      textSent = true;
      quoted = Boolean(replyTo);
    }
    for (let i = 0; i < validated.length; i++) {
      const file = validated[i]!;
      const caption = i === 0 && captionFits
        ? `${BOT_MARK}${trimmed}`
        : `${BOT_MARK}${file.name}`;
      await this.sendWithReplyToFallback(
        ['send', 'file', '--to', this.config.chat, '--file', file.path, '--caption', caption],
        !quoted && i === 0 ? replyTo : undefined,
      );
      if (i === 0 && replyTo) quoted = true;
    }
    if (replyTo) {
      await this.react(replyTo, REACTION_DONE);
    }
    return { textSent: textSent || captionFits, files: validated };
  }

  private cursor(dir: string): { after: string; seen: string[] } | undefined {
    try {
      const c = JSON.parse(readFileSync(join(dir, CURSOR), 'utf8'));
      return typeof c.after === 'string' && Array.isArray(c.seen) ? c : undefined;
    } catch { return undefined; }
  }
  private save(dir: string, cursor: { after: string; seen: string[] }): void { atomicWrite(join(dir, CURSOR), JSON.stringify(cursor)); }
}

/** Wires the bridge into Pi when the config file exists; the Slack bridge's command state is shared. */
export function registerWhatsAppBridge(
  pi: ExtensionAPI,
  dir: () => string | undefined,
  state: () => CommandState,
  accepting: () => boolean,
  remoteLogin?: RemoteLoginManager,
  options: Partial<ConstructorParameters<typeof WhatsAppBridge>[4]> & { config?: WhatsAppConfig } = {},
): WhatsAppBridge | undefined {
  const { config: explicitConfig, ...bridgeOptions } = options;
  const config = explicitConfig ?? readWhatsAppConfig();
  if (!config) return undefined;
  let warn: (text: string) => void = () => {};
  const bridge = new WhatsAppBridge(pi, config, dir, state, {
    warn: text => warn(text),
    accepting,
    ...(remoteLogin ? { remoteLogin } : {}),
    ...bridgeOptions,
  });
  pi.on('session_start', (_event, ctx) => { warn = text => ctx.ui.notify(text, 'warning'); bridge.start(); });
  pi.on('session_shutdown', () => bridge.stop());
  pi.on('message_end', ({ message }) => { const text = promptText(message); if (text !== undefined) bridge.sawUserMessage(text); });
  pi.on('agent_end', event => bridge.runEnded(event.messages));
  pi.registerTool({
    name: 'whatsapp_send',
    label: 'Message the operator on WhatsApp',
    exposure: 'deferred',
    defaultActive: false,
    description: "Send a message and optional local files (images, audio, PDFs, documents) to the operator's configured WhatsApp chat. Use when sharing generated files or replying proactively on WhatsApp; calling this suppresses a duplicate automatic final reply for the current WhatsApp turn. Never sends to any chat other than the configured operator chat.",
    parameters: Type.Object({
      text: Type.String({ minLength: 1, maxLength: 20000 }),
      files: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 500 }), {
        maxItems: 4,
        description: 'Absolute paths of generated files (in /tmp, ~/projetos, ~/scratch, ~/Downloads or ~/Documents) (pictures, audio, PDF, Markdown, CSV, ZIP...; 50 MB each; credential files and texts holding secrets are refused) to attach.',
      })),
    }, { additionalProperties: false }),
    async execute(_id, params) {
      const result = await bridge.sendMessage(params.text, params.files);
      bridge.answered();
      const suffix = result.files.length ? ` with ${result.files.length} file(s)` : '';
      return {
        content: [{ type: 'text', text: `Sent to the operator's WhatsApp${suffix}.` }],
        details: result,
      };
    },
  });
  return bridge;
}

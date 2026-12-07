// The WhatsApp worker: a child process that runs Baileys as a linked device and
// talks to the box over its IPC channel (see protocol.ts). It is the only file
// that imports `baileys`, so the library loads only when the channel is on and
// a crash in it cannot take the box down. What is forwarded, downloaded or
// dropped is decided in filters.ts and inbound.ts; this file owns the socket.
//
// Rules this file keeps:
// - The session lives in memory only; the box stores what `auth` reports.
// - Nothing the library bundles logs: Baileys gets a silent logger, and
//   silence-console.ts (imported first) turns `console` off before Baileys
//   and libsignal load. The worker writes to stderr only its own one-line
//   errors, never a phone number, chat id, name, message text, QR string or
//   session data.
// - No history sync. Messages upserted as "notify" (live) or "append" (the
//   offline backlog WhatsApp delivers after a reconnect, among other things)
//   from one-to-one chats are considered, by the same rules; see filters.ts.
//   This device's own sends are never upserted (`emitOwnEvents: false`).
// - A message sent more than ten minutes before the connection opened is not
//   forwarded. Those from an owner's chat are counted, and the box is told how
//   many per chat (`missed`) after the backlog has gone quiet; see missed.ts.
//   No content or id goes with the count.
// - Attachments are downloaded only for messages forwarded in full, into the
//   folder given as the first command-line argument; nothing downloaded is
//   opened. No thumbnails and no link previews are made, so sharp, jimp,
//   audio-decode and link-preview-js are never loaded.
// - It exits when the box's IPC channel closes.
import "./silence-console";
import makeWASocket, {
  BufferJSON,
  downloadMediaMessage,
  initAuthCreds,
  proto,
  type AnyMessageContent,
  type AuthenticationCreds,
  type AuthenticationState,
  type SignalDataSet,
  type SignalDataTypeMap,
  type WAMessage,
  type WASocket,
} from "baileys";
import { isAbsolute } from "node:path";
import type { Readable } from "node:stream";
import { closeDetail, closeReasonFor, digitsOf, mayRestart, outboundContent, ownChatIds, type Mode } from "./filters";
import { processInbound, readsUpsert } from "./inbound";
import { MissedReporter } from "./missed";
import { fromWorker, toWorker, type FromWorker, type ToWorker } from "./protocol";

const AUTH_THROTTLE_MS = 1_000;
const SENT_IDS = 200;

const silentLogger = {
  level: "silent",
  child: () => silentLogger,
  trace: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

const attachmentsArg = process.argv[2];
const attachmentsDir = typeof attachmentsArg === "string" && isAbsolute(attachmentsArg) ? attachmentsArg : null;

/** Sends a message to the box; resolves once it is handed to the IPC channel (or cannot be). */
function post(message: FromWorker): Promise<void> {
  const checked = fromWorker.safeParse(message);
  if (!checked.success || !process.send || !process.connected) return Promise.resolve();
  return new Promise((resolve) => {
    try {
      process.send!(checked.data, undefined, {}, () => resolve());
    } catch {
      resolve();
    }
  });
}

function logError(text: string): void {
  process.stderr.write(`whatsapp worker: ${text}\n`);
}

/** An error's class name only, never its message. */
function errorClass(error: unknown): string {
  const name = error instanceof Error ? error.constructor?.name || error.name : typeof error;
  return /^[A-Za-z0-9_$]{1,60}$/.test(name) ? name : "Error";
}

// ---- the session, in memory ------------------------------------------------

interface Session {
  state: AuthenticationState;
  serialize(): string;
}

function memorySession(serialized: string | null, onChange: () => void): Session {
  const stored = serialized ? (JSON.parse(serialized, BufferJSON.reviver) as { creds: AuthenticationCreds; keys: Record<string, unknown> }) : null;
  const creds: AuthenticationCreds = stored?.creds ?? initAuthCreds();
  const keys = new Map<string, unknown>(Object.entries(stored?.keys ?? {}));
  const state: AuthenticationState = {
    creds,
    keys: {
      get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
        const found: { [id: string]: SignalDataTypeMap[T] } = {};
        for (const id of ids) {
          let value = keys.get(`${type}-${id}`);
          if (value === undefined) continue;
          if (type === "app-state-sync-key") value = proto.Message.AppStateSyncKeyData.fromObject(value as object);
          found[id] = value as SignalDataTypeMap[T];
        }
        return found;
      },
      set: async (data: SignalDataSet) => {
        for (const [type, entries] of Object.entries(data)) {
          for (const [id, value] of Object.entries(entries ?? {})) {
            if (value) keys.set(`${type}-${id}`, value);
            else keys.delete(`${type}-${id}`);
          }
        }
        onChange();
      },
    },
  };
  return { state, serialize: () => JSON.stringify({ creds, keys: Object.fromEntries(keys) }, BufferJSON.replacer) };
}

// ---- state -------------------------------------------------------------------

let session: Session | null = null;
let socket: WASocket | null = null;
let open = false;
let mode: Mode = "dedicated";
let owners = new Set<string>();
let pairingUntil: number | null = null;
let ownNumber = "";
let ownIds: string[] = [];
let connectedAt = Date.now();
const restarts: number[] = [];
/** WhatsApp logged the device out: the session is dead and is never reported again. */
let loggedOut = false;
let authTimer: NodeJS.Timeout | null = null;
let lastAuthAt = 0;
const sentOrder: string[] = [];
const sentIds = new Set<string>();
let inboundQueue: Promise<void> = Promise.resolve();
let malformed = 0;
/** The current connection's count of stale messages (see missed.ts); closed with its socket. */
let missed: MissedReporter | null = null;

function flushAuth(): Promise<void> {
  if (authTimer) clearTimeout(authTimer);
  authTimer = null;
  if (!session || loggedOut) return Promise.resolve();
  lastAuthAt = Date.now();
  return post({ type: "auth", auth: session.serialize() });
}

/** Reports the session after a change, at most once a second. */
function authChanged(): void {
  if (authTimer || loggedOut) return;
  authTimer = setTimeout(() => void flushAuth(), Math.max(0, lastAuthAt + AUTH_THROTTLE_MS - Date.now()));
}

function rememberSent(id: string | null | undefined): void {
  if (!id || sentIds.has(id)) return;
  sentIds.add(id);
  sentOrder.push(id);
  while (sentOrder.length > SENT_IDS) sentIds.delete(sentOrder.shift()!);
}

// ---- the connection --------------------------------------------------------

/** A reporter for one socket: its report runs behind the inbound queue and only while that socket is the open one. */
function missedReporter(sock: WASocket): MissedReporter {
  return new MissedReporter({
    setTimer: (fn, ms) => {
      const timer = setTimeout(fn, ms);
      return () => clearTimeout(timer);
    },
    afterQueue: (fn) => {
      inboundQueue = inboundQueue.then(fn).catch(() => logError("missed messages could not be reported"));
    },
    report: (chat, count) => {
      if (socket === sock && open) void post({ type: "missed", chat, count });
    },
  });
}

function connect(): void {
  if (!session) return;
  connectedAt = Date.now();
  open = false;
  missed?.close();
  const sock = makeWASocket({
    auth: session.state,
    logger: silentLogger,
    printQRInTerminal: false,
    syncFullHistory: false,
    shouldSyncHistoryMessage: () => false,
    markOnlineOnConnect: false,
    // This device's own sends are not upserted back (the sent-id filter stays for the phone's copies).
    emitOwnEvents: false,
  });
  socket = sock;
  const reporter = missedReporter(sock);
  missed = reporter;

  sock.ev.on("creds.update", authChanged);

  sock.ev.on("connection.update", (update) => {
    if (socket !== sock) return;
    if (update.qr) void post({ type: "qr", qr: update.qr });
    if (update.connection === "open") {
      open = true;
      connectedAt = Date.now();
      ownIds = ownChatIds(sock.user);
      ownNumber = ownIds.length > 0 ? digitsOf(ownIds.find((id) => id.endsWith("@s.whatsapp.net")) ?? ownIds[0]) : "";
      void post({ type: "open", number: ownNumber, ownIds });
      reporter.opened();
    }
    // WhatsApp says the offline backlog is in; Baileys may still be decrypting some of it, so this only starts the quiet period.
    if (update.receivedPendingNotifications === true) reporter.backlogIn();
    if (update.connection === "close") void closed((update.lastDisconnect?.error as { output?: { statusCode?: unknown } } | undefined)?.output?.statusCode);
  });

  sock.ev.on("messages.upsert", ({ messages, type }) => {
    // "append" carries the offline backlog; both kinds go through the same filters and staleness rule.
    if (socket !== sock || !readsUpsert(type)) return;
    for (const message of messages) {
      inboundQueue = inboundQueue.then(() => handleInbound(sock, reporter, message)).catch(() => logError("an inbound message could not be handled"));
    }
  });
}

async function closed(rawStatus: unknown): Promise<void> {
  const status = typeof rawStatus === "number" ? rawStatus : undefined;
  socket = null;
  open = false;
  missed?.close();
  missed = null;
  let reason = closeReasonFor(status);
  if (reason === "restart") {
    // After the phone scans the code WhatsApp asks for a fresh connection with the new keys: not a loss, unless it keeps asking.
    const now = Date.now();
    if (mayRestart(restarts, now)) {
      restarts.push(now);
      connect();
      return;
    }
    reason = "lost";
  }
  if (reason === "lost") logError(`connection closed (${status ?? "no status"})`);
  if (reason === "logged-out") {
    loggedOut = true;
    if (authTimer) clearTimeout(authTimer);
    authTimer = null;
  } else {
    await flushAuth();
  }
  await post({ type: "close", reason, detail: closeDetail(reason, status) });
}

async function handleInbound(sock: WASocket, reporter: MissedReporter, message: WAMessage): Promise<void> {
  if (socket !== sock) return;
  const handled = await processInbound(
    message,
    { mode, isOwner: (chat) => owners.has(chat), ownIds, pairingUntil, now: Date.now(), sentIds, ownNumber, connectedAt, attachmentsDir },
    async (raw, signal) =>
      (await downloadMediaMessage(raw as WAMessage, "stream", { options: { signal } }, { logger: silentLogger, reuploadRequest: sock.updateMediaMessage })) as Readable,
  );
  if (handled === null) return;
  if (!("missed" in handled)) await post({ type: "message", message: handled.message });
  else reporter.count(handled.missed); // a closed reporter (an old connection) ignores it
}

async function send(message: Extract<ToWorker, { type: "send" }>): Promise<void> {
  try {
    if (!socket || !open) throw new Error("WhatsApp is not connected.");
    // Only a local file is sent (never a URL), and text with a file becomes its caption; see filters.ts.
    const content = outboundContent(message) as AnyMessageContent;
    const sent = await socket.sendMessage(message.to, content);
    const messageId = sent?.key?.id ?? undefined;
    rememberSent(messageId);
    await post({ type: "sent", id: message.id, ok: true, ...(messageId ? { messageId } : {}) });
  } catch (error) {
    await post({ type: "sent", id: message.id, ok: false, error: error instanceof Error && error.message.length <= 200 ? error.message : "Sending failed." });
  }
}

function typing(chat: string, on: boolean): void {
  if (!socket || !open || !owners.has(chat)) return;
  socket.sendPresenceUpdate(on ? "composing" : "paused", chat).catch(() => undefined);
}

async function shutdown(logout: boolean): Promise<never> {
  const sock = socket;
  socket = null;
  try {
    if (sock && logout) await sock.logout();
    else if (sock) await sock.end(undefined);
  } catch {
    logError(logout ? "logout did not complete" : "the connection did not close cleanly");
  }
  if (logout) loggedOut = true;
  else await flushAuth();
  process.exit(0);
}

// ---- the box ---------------------------------------------------------------------

process.on("message", (raw) => {
  const parsed = toWorker.safeParse(raw);
  if (!parsed.success) {
    malformed += 1;
    logError(`a message from the box did not parse and was dropped (${malformed} so far)`);
    return;
  }
  const message = parsed.data;
  switch (message.type) {
    case "start":
      if (session) return;
      mode = message.mode;
      owners = new Set(message.owners);
      pairingUntil = message.pairingUntil;
      try {
        session = memorySession(message.auth, authChanged);
      } catch {
        // A session that does not parse can never connect: the box forgets it and asks to link again.
        logError("the saved session could not be read");
        loggedOut = true;
        void post({ type: "close", reason: "logged-out", detail: "The saved session could not be read." });
        return;
      }
      connect();
      return;
    case "owners":
      owners = new Set(message.chats);
      return;
    case "pairing":
      pairingUntil = message.until;
      return;
    case "send":
      void send(message);
      return;
    case "typing":
      typing(message.chat, message.on);
      return;
    case "logout":
      void shutdown(true);
      return;
    case "stop":
      void shutdown(false);
      return;
  }
});

let failing = false;
/** An error nothing handled: save the session if possible, say which class of error it was, and exit non-zero. */
function fail(error: unknown): void {
  if (failing) return;
  failing = true;
  logError(`unexpected ${errorClass(error)}`);
  const exit = () => process.exit(1);
  setTimeout(exit, 2_000);
  try {
    flushAuth().then(exit, exit);
  } catch {
    exit();
  }
}

if (!process.send) {
  logError("no IPC channel: the worker is started by the app");
  process.exit(1);
}
process.on("disconnect", () => process.exit(0));
process.on("uncaughtException", fail);
process.on("unhandledRejection", fail);

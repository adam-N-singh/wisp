// The worker's handling of one inbound message, apart from the socket: the
// filters decide what is forwarded (or, for a stale message, counted), and an attachment is downloaded only for a
// message forwarded in full, into `<attachmentsDir>/<uuid>/<safe name>`, cut
// off (and the partial file deleted) as soon as it passes 20 MB. Nothing
// downloaded is opened, parsed or run here. The download itself is passed in,
// so this file does not import Baileys and is tested without it.
import { randomUUID } from "node:crypto";
import { createWriteStream, mkdirSync, type WriteStream } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { NOT_DOWNLOADED_TEXT, OVERSIZED_TEXT, planInbound, withNote, type FilterContext, type MediaPlan, type WaMessageLike } from "./filters";
import { MAX_MEDIA_BYTES, type InboundMessage } from "./protocol";

export const DOWNLOAD_TIMEOUT_MS = 120_000;

export class MediaTooLargeError extends Error {
  constructor() {
    super("The file is over the size limit.");
    this.name = "MediaTooLargeError";
  }
}

export interface InboundContext extends FilterContext {
  ownNumber: string;
  /** When the current connection was made; older offline backlog is dropped. */
  connectedAt: number;
  /** Where attachments go; null when the worker was given none (attachments are then not downloaded). */
  attachmentsDir: string | null;
}

/** Starts downloading a message's attachment; `signal` aborts it. */
export type Download = (raw: WaMessageLike, signal: AbortSignal) => Promise<Readable>;

/**
 * The `messages.upsert` kinds the worker reads: "notify" (live) and "append"
 * (in Baileys 7.0.2 the offline backlog after a reconnect, plus newsletter,
 * group-notification, call and invite stubs that the filters drop). Both go
 * through the same filters and staleness rule.
 */
export function readsUpsert(type: unknown): boolean {
  return type === "notify" || type === "append";
}

/** A message to forward to the box, or the chat a stale message is counted for. */
export type Handled = { message: InboundMessage } | { missed: string };

/** What to do with one message from WhatsApp, or null when nothing is done. */
export async function processInbound(raw: WaMessageLike, ctx: InboundContext, download: Download, timeoutMs = DOWNLOAD_TIMEOUT_MS): Promise<Handled | null> {
  const plan = planInbound(raw, ctx);
  if (plan === null) return null;
  if (plan.missed !== undefined) return { missed: plan.missed };
  return { message: await withMedia(plan.message, plan.media, raw, ctx.attachmentsDir, download, timeoutMs) };
}

async function withMedia(message: InboundMessage, media: MediaPlan | undefined, raw: WaMessageLike, attachmentsDir: string | null, download: Download, timeoutMs: number): Promise<InboundMessage> {
  if (media === undefined) return message;
  if (attachmentsDir === null) return withNote(message, NOT_DOWNLOADED_TEXT);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const source = await download(raw, controller.signal);
    const saved = await saveMedia(source, attachmentsDir, media.name, MAX_MEDIA_BYTES, controller.signal);
    const { kind, name, mime, durationMs } = media;
    return { ...message, media: { kind, path: saved.path, name, mime, bytes: saved.bytes, ...(durationMs !== undefined ? { durationMs } : {}) } };
  } catch (error) {
    return withNote(message, error instanceof MediaTooLargeError ? OVERSIZED_TEXT : NOT_DOWNLOADED_TEXT);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Writes `source` to `<dir>/<uuid>/<name>` (a new folder, a new file, mode
 * 0o600), counting the bytes as they arrive. Past `limit` it stops with
 * MediaTooLargeError; on that or any other failure the folder is deleted.
 */
export async function saveMedia(source: Readable, dir: string, name: string, limit: number, signal?: AbortSignal): Promise<{ path: string; bytes: number }> {
  const folder = join(dir, randomUUID());
  const path = join(folder, name);
  let bytes = 0;
  const counter = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      bytes += chunk.length;
      if (bytes > limit) done(new MediaTooLargeError());
      else done(null, chunk);
    },
  });
  let file: WriteStream | null = null;
  try {
    mkdirSync(folder, { recursive: true });
    file = createWriteStream(path, { flags: "wx", mode: 0o600 });
    if (signal) await pipeline(source, counter, file, { signal });
    else await pipeline(source, counter, file);
    return { path, bytes };
  } catch (error) {
    source.destroy();
    // On Windows a file still open can't be deleted: wait for the write stream to close first.
    if (file !== null && !file.closed) await new Promise<void>((resolve) => file!.once("close", () => resolve()));
    await rm(folder, { recursive: true, force: true, maxRetries: 5 });
    throw error;
  }
}

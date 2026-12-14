// The WhatsApp worker as a real child process: Node (Electron's, as Node) runs
// the worker bundle with the attachments folder as its first argument, and the
// box talks to it over IPC. A child that fails to start, exits, or whose IPC
// channel breaks under a send (Node reports that as an asynchronous 'error',
// which unheard would take the box down) is reported once as an exit; a send to
// a dead child does nothing. The worker's stderr goes to the box log a line at a
// time, each line capped and with anything that looks like a number or a chat
// id masked (the worker writes neither; this is a second guard).
import { type ChildProcess, spawn } from "node:child_process";
import { join } from "node:path";
import type { WorkerHandle } from "./whatsapp-linked/adapter";

/** The longest line of the worker's stderr the box log takes; the rest of a longer one is cut. */
export const LOG_LINE_CHARS = 300;

/**
 * The worker bundle beside the bundle in `bundleDir` (dist/box in the app, dist/box-server on a
 * server): dist/whatsapp-worker/main.mjs. In a packaged app dist/ is inside app.asar. Electron 44 as
 * Node loads this ES-module entry from there today, but asar support for ES modules is not something
 * to rely on, so as a safeguard the worker is unpacked (package.json's asarUnpack) and run from
 * app.asar.unpacked.
 */
export function workerScriptPath(bundleDir: string): string {
  return outsideAsar(join(bundleDir, "..", "whatsapp-worker", "main.mjs"));
}

/** The path with its `app.asar` folder (a whole path segment) changed to `app.asar.unpacked`; any other path as it is. */
export function outsideAsar(path: string): string {
  return path.replace(/([\\/])app\.asar(?=[\\/])/, "$1app.asar.unpacked");
}

export interface WorkerProcessOptions {
  /** dist/whatsapp-worker/main.mjs */
  workerPath: string;
  /** Absolute: where the worker downloads an owner's attachments. */
  attachmentsDir: string;
  /** The environment it runs with (a box server's has no model or cloud secrets). */
  env: NodeJS.ProcessEnv;
  log(line: string): void;
}

export function spawnWorkerProcess(options: WorkerProcessOptions): WorkerHandle {
  const child = spawn(process.execPath, [options.workerPath, options.attachmentsDir], {
    env: { ...options.env, ELECTRON_RUN_AS_NODE: "1" },
    stdio: ["ignore", "ignore", "pipe", "ipc"],
    windowsHide: true,
  });
  return workerHandle(child, options.log);
}

/** The child as the adapter sees it. */
export function workerHandle(child: ChildProcess, log: (line: string) => void): WorkerHandle {
  let exited = false;
  const exitListeners: Array<(code: number | null) => void> = [];
  const exit = (code: number | null) => {
    if (exited) return;
    exited = true;
    for (const listener of exitListeners.splice(0)) {
      try {
        listener(code);
      } catch {
        // A listener's failure must not keep the others from hearing it.
      }
    }
  };
  const fail = () => {
    try {
      child.kill();
    } catch {
      // Already gone.
    }
    exit(null);
  };
  child.on("exit", (code) => exit(code));
  child.on("error", fail);
  readLines(child, log);
  return {
    send(message) {
      if (exited || !child.connected) return;
      try {
        child.send(message, (error) => {
          if (error != null) fail();
        });
      } catch {
        fail();
      }
    },
    onMessage(fn) {
      child.on("message", (message) => fn(message));
    },
    onExit(fn) {
      if (!exited) exitListeners.push(fn);
      else queueMicrotask(() => fn(null));
    },
    kill() {
      try {
        child.kill();
      } catch {
        // Already gone.
      }
    },
  };
}

function readLines(child: ChildProcess, log: (line: string) => void): void {
  const stderr = child.stderr;
  if (stderr == null) return;
  let partial = "";
  const write = (line: string) => {
    const text = masked(line).trimEnd();
    if (text.length > 0) log(`[whatsapp] ${text.length > LOG_LINE_CHARS ? `${text.slice(0, LOG_LINE_CHARS)}…` : text}`);
  };
  stderr.setEncoding("utf8");
  stderr.on("data", (chunk: string) => {
    partial += chunk;
    const lines = partial.split(/\r?\n/);
    partial = lines.pop() ?? "";
    for (const line of lines) write(line);
    // A line that never ends is logged in pieces, not kept growing.
    if (partial.length > LOG_LINE_CHARS) {
      write(partial);
      partial = "";
    }
  });
  stderr.on("end", () => {
    write(partial);
    partial = "";
  });
  stderr.on("error", () => undefined);
}

/** A chat id (…@s.whatsapp.net, …@lid, …) or a run of five or more digits, as "…". */
function masked(line: string): string {
  return line.replace(/[^\s@]*@(?:s\.whatsapp\.net|lid|g\.us|c\.us|broadcast|newsletter)\b/gi, "…").replace(/\d{5,}/g, "…");
}

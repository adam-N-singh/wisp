// Where a path really is once links, junctions, 8.3 names and case are resolved: what the daemon's approval
// decisions (policy.ts, tools.ts) and the phone gate (phone-gate.ts) use to say a path is inside the agent's
// workspace. isInside (shared/paths.ts) stays lexical for its other callers.
import { lstatSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { isInside } from "../shared/paths";

const missing = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code === "ENOENT";

/**
 * On Windows, a path whose last part names an NTFS stream ("notes.md:s1", "notes.md::$DATA"): the file's path and
 * the stream part (from the first ":"). Null otherwise, and on other systems.
 */
export function ntfsStream(path: string): { file: string; stream: string } | null {
  if (process.platform !== "win32") return null;
  const full = resolve(path);
  const name = basename(full);
  const colon = name.indexOf(":");
  return colon < 0 ? null : { file: join(dirname(full), name.slice(0, colon)), stream: name.slice(colon) };
}

/**
 * `path` with its nearest existing ancestor resolved through links and junctions (realpathSync.native), the rest
 * of it as written; an NTFS stream is judged by its file (ntfsStream). Null when that can't be done for sure: a
 * link that leads nowhere or round in a loop, a folder that can't be read, a file where a folder should be, or any
 * other error than "not there".
 */
export function realPath(path: string): string | null {
  const stream = ntfsStream(path);
  if (stream != null) {
    const file = realPath(stream.file);
    return file == null ? null : `${file}${stream.stream}`;
  }
  let current = resolve(path);
  const rest: string[] = [];
  for (;;) {
    try {
      const real = realpathSync.native(current);
      if (rest.length === 0) return real;
      // What is missing hangs off the nearest thing that is there, which must be a folder (Windows reports a
      // file used as a folder as "not there").
      return statSync(real).isDirectory() ? join(real, ...rest.reverse()) : null;
    } catch (error) {
      if (!missing(error)) return null;
      try {
        lstatSync(current);
        return null; // It is there but can't be followed: a dangling link.
      } catch (inner) {
        if (!missing(inner)) return null;
      }
      // Not there: judge it by its parent.
      const parent = dirname(current);
      if (parent === current) return null;
      rest.push(basename(current));
      current = parent;
    }
  }
}

/** Whether `path` is inside `folder` once both are resolved through links and junctions (false when either can't be). */
export function insideReally(path: string, folder: string): boolean {
  const real = realPath(path);
  const root = realPath(folder);
  return real != null && root != null && isInside(real, root);
}

/** Whether `path` is inside `workspace` as written and once both are resolved through links and junctions. */
export function insideWorkspace(path: string, workspace: string): boolean {
  return isInside(path, workspace) && insideReally(path, workspace);
}

/**
 * Whether `path`, as written or once resolved through links, has a part named .git (in any case, with any trailing
 * dots and spaces, which Windows drops): a repository's settings, hooks and objects, which a write there changes.
 */
export function namesGitFolder(path: string): boolean {
  return [resolve(path), realPath(path) ?? ""].some((full) => full.split(/[\\/]+/).some((part) => /^\.git[. ]*$/i.test(part)));
}

/**
 * Whether a write to `path` stays in `workspace`: inside it as written and once resolved (insideWorkspace), not an
 * existing file with a second hard link, which may be a name for a file elsewhere, and not an NTFS stream.
 */
export function writesInside(path: string, workspace: string): boolean {
  if (ntfsStream(path) != null || !insideWorkspace(path, workspace)) return false;
  try {
    const stat = statSync(path);
    return !(stat.isFile() && stat.nlink > 1);
  } catch (error) {
    return missing(error); // Not there yet.
  }
}

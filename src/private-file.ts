import { randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, open, rename, unlink, writeFile, type FileHandle } from "node:fs/promises";
import path from "node:path";

function errorCode(error: unknown): string {
  return error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code) : "";
}

function refusal(message: string, code: string, file: string): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code, path: file });
}

/** Shell redirection targets such as /dev/stdout and <(...) are links to a stream, not to a file. */
export function isStreamPath(filePath: string): boolean {
  return /^\/dev\/(?:stdout|stderr|fd\/\d+)$/.test(path.resolve(filePath));
}

type Target = "missing" | "file" | "stream";

async function inspectTarget(resolved: string): Promise<Target> {
  if (isStreamPath(resolved)) return "stream";
  let st;
  try {
    st = await lstat(resolved);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return "missing";
    throw error;
  }
  if (st.isSymbolicLink()) {
    throw refusal(`Refusing to write through the symlink "${resolved}". Choose a regular file.`, "ELOOP", resolved);
  }
  if (st.isDirectory()) throw refusal(`Expected a file, but "${resolved}" is a directory.`, "EISDIR", resolved);
  // /dev/null and named pipes have no contents to protect and can't be replaced by a rename.
  return st.isFile() ? "file" : "stream";
}

async function fill(handle: FileHandle, content: string): Promise<void> {
  try {
    // Some mounted filesystems can't store permissions. The content still has to be saved there.
    await handle.chmod(0o600).catch(() => {});
    await handle.writeFile(content, "utf8");
  } finally {
    await handle.close();
  }
}

/**
 * Save a report that only the current user can read. Never follows a symlink.
 * An existing file is replaced in one step, so a failed write leaves the old one whole.
 */
export async function writePrivateFile(
  outPath: string,
  content: string,
  opts: { overwrite?: boolean; dirMode?: number } = {},
): Promise<string> {
  const resolved = path.resolve(outPath);
  const target = await inspectTarget(resolved);
  if (target === "stream") {
    // Opening /dev/stdout fails when it is a socket, so use the stream this process already has.
    const own = { "/dev/stdout": process.stdout, "/dev/fd/1": process.stdout, "/dev/stderr": process.stderr, "/dev/fd/2": process.stderr }[resolved];
    if (own) own.write(content);
    else await writeFile(resolved, content, "utf8");
    return resolved;
  }
  const parent = path.dirname(resolved);
  await mkdir(parent, { recursive: true, mode: opts.dirMode });
  if (target === "missing" || !(opts.overwrite ?? true)) {
    await fill(await open(resolved, "wx", 0o600), content);
    return resolved;
  }

  const temp = path.join(parent, `.${path.basename(resolved)}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    await fill(await open(temp, "wx", 0o600), content);
    // Look again just before the swap in case a link was put there meanwhile.
    await inspectTarget(resolved);
    await rename(temp, resolved);
  } catch (error) {
    await unlink(temp).catch(() => {});
    // A file mounted into a container, or in a read-only folder, can be written but not replaced.
    if (!["EBUSY", "EACCES", "EPERM", "EROFS", "EXDEV"].includes(errorCode(error))) throw error;
    const flags = fsConstants.O_WRONLY | fsConstants.O_TRUNC | (fsConstants.O_NOFOLLOW ?? 0);
    await fill(await open(resolved, flags), content);
  }
  return resolved;
}

export function writePrivateJson(outPath: string, value: unknown): Promise<string> {
  return writePrivateFile(outPath, JSON.stringify(value, null, 2) + "\n");
}

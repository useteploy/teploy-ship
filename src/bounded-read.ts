/**
 * Bounded reads of workspace files.
 *
 * THE PROBLEM. `executor.getFile` reads a whole file into the worker's memory
 * (the sandbox client buffers the response with `arrayBuffer()`, the daemon
 * reads it with ReadFile, LocalExecutor with readFile). Every path the worker
 * reads comes from a workspace the agent controls, so a caller that checks
 * the size only AFTER getFile has already lost: `truncate -s 50G f` (a sparse
 * file costs the agent no disk) or `ln -s /dev/zero f` and the worker runs
 * out of memory before any cap is consulted. Sizing first and then calling
 * getFile is no better: the agent swaps the file in between.
 *
 * THE MECHANISM. The bytes come back through exec instead: each exec runs
 * `dd` over at most one chunk of the file and base64s it, with the exec's
 * output capped, so the worker never holds more than one chunk — however
 * the agent swaps the file between execs — and stops as soon as the running
 * total passes the caller's cap. A symlink, a FIFO, a device or anything
 * else that is not a regular file is refused before it is read. A path that
 * is absolute or climbs out with `..` is refused, as getFile refuses it.
 *
 * This needs no executor or daemon change: exec, `dd`, `base64` and `wc`
 * are all the workspace side uses (coreutils or busybox).
 */

import { open } from "node:fs/promises";

import type { AgentExecutor } from "@neutron-build/agents";

/** Why a bounded read refused. `size` is what the workspace claimed (advisory: the agent controls it). */
export class BoundedReadError extends Error {
  constructor(
    message: string,
    readonly reason: "too-large" | "not-regular" | "missing" | "bad-path" | "failed",
    readonly size?: number,
  ) {
    super(message);
    this.name = "BoundedReadError";
  }
}

/** Read granularity: 64 KiB blocks, at most 128 of them (8 MiB) per exec. */
const BLOCK = 64 * 1024;
const MAX_BLOCKS = 128;

function quote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Options for a bounded read. */
export interface BoundedReadOptions {
  timeoutMs?: number;
  /**
   * Accept an absolute path. Only for a path the HARNESS built from its own
   * workdir and a checked relative part (the critic's read_file): exec is not
   * confined to the executor root the way getFile is.
   */
  absolute?: boolean;
}

/** The path getFile would accept: relative (unless `absolute`), no `..` segment, no NUL or newline. */
function checkPath(path: string, absolute: boolean): void {
  if (path === "" || (!absolute && path.startsWith("/")) || path.split("/").includes("..") || /[\0\n\r]/.test(path)) {
    throw new BoundedReadError(`refusing to read ${JSON.stringify(path)}: not a path inside the workspace`, "bad-path");
  }
}

/**
 * Stream `path` from the workspace in chunks to `sink`, refusing past
 * `maxBytes`. Returns the bytes read. Each chunk is at most
 * min(8 MiB, maxBytes + 1) bytes, so the worker holds at most one.
 */
async function streamBounded(
  executor: AgentExecutor,
  path: string,
  maxBytes: number,
  sink: (chunk: Buffer) => Promise<void> | void,
  options: BoundedReadOptions,
): Promise<number> {
  checkPath(path, options.absolute === true);
  const timeoutMs = options.timeoutMs ?? 120_000;
  const p = quote(path);
  // Enough blocks for one byte past the cap, so "exactly the cap" and "over it" differ.
  const blocks = Math.max(1, Math.min(MAX_BLOCKS, Math.ceil((maxBytes + 1) / BLOCK)));
  const chunkBytes = blocks * BLOCK;
  // base64 of one chunk, its line breaks (76 chars per 57 bytes), the size line, slack.
  const outputCap = Math.ceil(chunkBytes / 3) * 4 + Math.ceil(chunkBytes / 57) + 4096;
  let total = 0;
  for (let skip = 0; ; skip += blocks) {
    const first = skip === 0;
    const result = await executor.exec(
      [
        `if [ -L ${p} ]; then echo "ship-read: not-regular" >&2; exit 3; fi`,
        `if [ ! -e ${p} ]; then echo "ship-read: missing" >&2; exit 4; fi`,
        `if [ ! -f ${p} ]; then echo "ship-read: not-regular" >&2; exit 3; fi`,
        ...(first ? [`printf 'SIZE %s\\n' "$(wc -c < ${p} | tr -d ' ')"`] : []),
        `dd if=${p} bs=${BLOCK} skip=${skip} count=${blocks} 2>/dev/null | base64`,
      ].join("\n"),
      { timeoutMs, maxOutputBytes: outputCap },
    );
    if (result.timedOut === true) throw new BoundedReadError(`reading ${path} timed out`, "failed");
    if (result.exitCode === 3) throw new BoundedReadError(`${path} is not a regular file (a symlink, FIFO or device is never read)`, "not-regular");
    if (result.exitCode === 4) throw new BoundedReadError(`no such file: ${path}`, "missing");
    if (result.exitCode !== 0) throw new BoundedReadError(`reading ${path} failed (exit ${result.exitCode}): ${(result.stderr ?? "").slice(-300)}`, "failed");
    if (result.truncated === true) throw new BoundedReadError(`${path} changed while it was read (a chunk overran its cap)`, "failed");
    let body = result.stdout ?? "";
    if (first) {
      const match = /^SIZE (\d*)\n/.exec(body);
      if (match === null) throw new BoundedReadError(`reading ${path} failed: the workspace did not answer the read`, "failed");
      body = body.slice(match[0].length);
      const claimed = Number(match[1]);
      // An honest early refusal; the streamed total below is what is enforced.
      if (Number.isFinite(claimed) && claimed > maxBytes) {
        throw new BoundedReadError(`${path} is ${claimed} bytes, over the ${maxBytes} byte cap`, "too-large", claimed);
      }
    }
    const chunk = Buffer.from(body, "base64");
    total += chunk.byteLength;
    if (total > maxBytes) throw new BoundedReadError(`${path} is over the ${maxBytes} byte cap`, "too-large");
    if (chunk.byteLength > 0) await sink(chunk);
    if (chunk.byteLength < chunkBytes) return total;
  }
}

/** Read a workspace file into memory, refusing past `maxBytes` (and anything not a regular file). */
export async function readWorkspaceBytes(executor: AgentExecutor, path: string, maxBytes: number, options: BoundedReadOptions = {}): Promise<Uint8Array> {
  const parts: Buffer[] = [];
  await streamBounded(executor, path, maxBytes, (chunk) => void parts.push(chunk), options);
  return new Uint8Array(Buffer.concat(parts));
}

/** Read a workspace file as UTF-8 text, refusing past `maxBytes`. */
export async function readWorkspaceText(executor: AgentExecutor, path: string, maxBytes: number, options: BoundedReadOptions = {}): Promise<string> {
  return new TextDecoder().decode(await readWorkspaceBytes(executor, path, maxBytes, options));
}

/** Copy a workspace file to the worker file `dest` (created 0600, must not exist), refusing past `maxBytes`. */
export async function pullWorkspaceFile(executor: AgentExecutor, path: string, maxBytes: number, dest: string, timeoutMs = 300_000): Promise<number> {
  const handle = await open(dest, "wx", 0o600);
  try {
    return await streamBounded(executor, path, maxBytes, async (chunk) => void (await handle.write(chunk)), { timeoutMs });
  } finally {
    await handle.close();
  }
}

/**
 * Recognise one chunk command of a bounded read: for test executors that
 * answer reads from a map (see testing/bounded-read-fake.ts), so they stay
 * in step with the command this module sends.
 */
export function parseBoundedRead(command: string): { path: string; block: number; skip: number; blocks: number; first: boolean } | undefined {
  const head = /^if \[ -L '((?:[^']|'\\'')*)' \]; then echo "ship-read: not-regular"/.exec(command);
  const dd = /\ndd if='(?:[^']|'\\'')*' bs=(\d+) skip=(\d+) count=(\d+) 2>\/dev\/null \| base64$/.exec(command);
  if (head === null || dd === null) return undefined;
  return {
    path: head[1]!.replace(/'\\''/g, "'"),
    block: Number(dd[1]),
    skip: Number(dd[2]),
    blocks: Number(dd[3]),
    first: command.includes("\nprintf 'SIZE %s\\n'"),
  };
}

/**
 * Test support: let a fake executor that serves files from `getFile` answer
 * the bounded reads of bounded-read.ts too. The fake's own exec never sees
 * those commands, so a fake that records "every command a turn ran" records
 * only its own.
 */
import type { AgentExecutor, ExecOptions, ExecResult } from "@neutron-build/agents";

import { parseBoundedRead } from "../bounded-read.js";

export async function answerBoundedRead(command: string, getFile: (path: string) => Promise<Uint8Array>): Promise<ExecResult | undefined> {
  const read = parseBoundedRead(command);
  if (read === undefined) return undefined;
  let bytes: Uint8Array;
  try {
    bytes = await getFile(read.path);
  } catch {
    return { exitCode: 4, stdout: "", stderr: "ship-read: missing", timedOut: false, truncated: false };
  }
  const start = read.skip * read.block;
  const chunk = Buffer.from(bytes).subarray(start, start + read.blocks * read.block);
  const size = read.first ? `SIZE ${bytes.byteLength}\n` : "";
  return { exitCode: 0, stdout: size + chunk.toString("base64"), stderr: "", timedOut: false, truncated: false };
}

/** `executor` with bounded reads answered from its own getFile. */
export function withBoundedReads<T extends AgentExecutor>(executor: T): T {
  const exec = executor.exec.bind(executor);
  const getFile = executor.getFile.bind(executor);
  return {
    ...executor,
    ...(typeof executor.putFile === "function" ? { putFile: executor.putFile.bind(executor) } : {}),
    getFile,
    ...(typeof executor.destroy === "function" ? { destroy: executor.destroy.bind(executor) } : {}),
    async exec(command: string, options?: ExecOptions): Promise<ExecResult> {
      return (await answerBoundedRead(command, getFile)) ?? exec(command, options);
    },
  } as T;
}

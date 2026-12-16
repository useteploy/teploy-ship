import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { LocalExecutor, type AgentExecutor } from "@neutron-build/agents";

import { BoundedReadError, parseBoundedRead, pullWorkspaceFile, readWorkspaceBytes, readWorkspaceText } from "./bounded-read.js";

/** A real workspace whose getFile is a trap, and whose reads are counted. */
async function workspace(): Promise<{ inner: LocalExecutor; ex: AgentExecutor; stats: { reads: number; getFiles: number } }> {
  const inner = new LocalExecutor({ root: await mkdtemp(join(tmpdir(), "bounded-read-")) });
  const stats = { reads: 0, getFiles: 0 };
  const ex: AgentExecutor = {
    exec: async (command, options) => {
      if (parseBoundedRead(command) !== undefined) stats.reads++;
      return inner.exec(command, options);
    },
    putFile: inner.putFile.bind(inner),
    getFile: async (path) => {
      stats.getFiles++;
      return inner.getFile(path);
    },
    destroy: inner.destroy.bind(inner),
  };
  return { inner, ex, stats };
}

const refused = (reason: BoundedReadError["reason"]) => (e: unknown) => e instanceof BoundedReadError && e.reason === reason;

test("bounded read: exact bytes back, at and just past the cap", async () => {
  const { inner, ex, stats } = await workspace();
  await inner.exec("head -c 100000 /dev/urandom > r.bin");
  await inner.putFile("it's.txt", "it's fine\n");
  const want = await readFile(join((await inner.exec("pwd")).stdout.trim(), "r.bin"));
  assert.ok(Buffer.from(await readWorkspaceBytes(ex, "r.bin", 100_000)).equals(want), "exactly the cap is allowed");
  await assert.rejects(readWorkspaceBytes(ex, "r.bin", 99_999), refused("too-large"));
  assert.equal(await readWorkspaceText(ex, "it's.txt", 100), "it's fine\n", "a quote in the path is quoted, not run");
  assert.equal(stats.getFiles, 0);
});

test("bounded read: a 64 GiB sparse file, /dev/zero through a symlink and a FIFO are refused without being read", { timeout: 60_000 }, async () => {
  const { inner, ex, stats } = await workspace();
  await inner.exec("dd if=/dev/null of=sparse bs=1 seek=68719476736 2>/dev/null && ln -s /dev/zero zero && mkfifo fifo");
  await assert.rejects(readWorkspaceBytes(ex, "sparse", 1_000_000), refused("too-large"));
  await assert.rejects(readWorkspaceBytes(ex, "zero", 1_000_000), refused("not-regular"));
  await assert.rejects(readWorkspaceBytes(ex, "fifo", 1_000_000), refused("not-regular"));
  await assert.rejects(readWorkspaceBytes(ex, "absent", 1_000_000), refused("missing"));
  assert.equal(stats.reads, 4, "one exec each");
  assert.equal(stats.getFiles, 0);
});

test("bounded read: a file that lies about its size is still stopped at the cap", async () => {
  const { inner } = await workspace();
  await inner.exec("head -c 300000 /dev/zero > grows");
  // The agent's wc says 10 bytes; the stream is what counts.
  const liar: AgentExecutor = {
    ...inner,
    exec: (command, options) => inner.exec(command.replace(/"\$\(wc -c < [^)]*\)"/, "10"), options),
    getFile: inner.getFile.bind(inner),
    putFile: inner.putFile.bind(inner),
    destroy: inner.destroy.bind(inner),
  };
  await assert.rejects(readWorkspaceBytes(liar, "grows", 100_000), refused("too-large"));
});

test("bounded read: paths getFile would refuse are refused; an absolute path only when the harness asks", async () => {
  const { ex } = await workspace();
  for (const bad of ["/etc/passwd", "../x", "a/../../x", "", "a\nb"]) {
    await assert.rejects(readWorkspaceBytes(ex, bad, 10), refused("bad-path"), JSON.stringify(bad));
  }
  await assert.rejects(readWorkspaceBytes(ex, "/nonexistent-ship-test", 10, { absolute: true }), refused("missing"));
});

test("bounded read: a large file streams to disk in 8 MiB chunks", { timeout: 60_000 }, async () => {
  const { inner, ex, stats } = await workspace();
  await inner.exec("head -c 17000000 /dev/urandom > big");
  const dest = join(await mkdtemp(join(tmpdir(), "bounded-read-dest-")), "out");
  assert.equal(await pullWorkspaceFile(ex, "big", 20_000_000, dest), 17_000_000);
  assert.equal(stats.reads, 3);
  assert.ok((await readFile(dest)).equals(await readFile(join((await inner.exec("pwd")).stdout.trim(), "big"))));
});

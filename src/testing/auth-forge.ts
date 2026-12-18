import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";

import type { RepoRef } from "../git.js";

/**
 * A forge that REQUIRES the credential, for tests: git's smart HTTP backend
 * as CGI behind token-as-username Basic auth (the scheme Forgejo and GitHub
 * accept), serving the bare repositories under `root` (`acme/app.git` is
 * the ref returned). Shared by the SHIP-02 suites (git-hardened.test.ts)
 * and the run-lifecycle credential test (durable.test.ts).
 */

export const HTTP_BACKEND = (() => {
  try {
    const path = join(execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim(), "git-http-backend");
    return existsSync(path) ? path : null;
  } catch {
    return null;
  }
})();
export const SKIP_NO_HTTP_BACKEND = HTTP_BACKEND === null ? "git-http-backend is not installed" : false;

export interface Forge {
  ref: RepoRef;
  bare: string;
  /** Requests that carried the right credential. */
  authed: number;
  close(): Promise<void>;
}

export function listen(server: Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)));
}

export async function authForge(root: string, token: string): Promise<Forge> {
  const BASIC = Buffer.from(`${token}:`).toString("base64");
  const state = { authed: 0 };
  const server = createServer((req, res) => {
    if (req.headers.authorization !== `Basic ${BASIC}`) {
      res.writeHead(401, { "www-authenticate": 'Basic realm="forge"' }).end("auth required");
      return;
    }
    state.authed += 1;
    const url = new URL(req.url ?? "/", "http://forge");
    const cgi = spawn(HTTP_BACKEND!, [], {
      env: {
        PATH: process.env.PATH ?? "",
        GIT_PROJECT_ROOT: root,
        GIT_HTTP_EXPORT_ALL: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        REQUEST_METHOD: req.method ?? "GET",
        PATH_INFO: decodeURIComponent(url.pathname),
        QUERY_STRING: url.search.slice(1),
        CONTENT_TYPE: req.headers["content-type"] ?? "",
        ...(req.headers["content-length"] !== undefined ? { CONTENT_LENGTH: req.headers["content-length"] } : {}),
        ...(req.headers["content-encoding"] !== undefined ? { HTTP_CONTENT_ENCODING: String(req.headers["content-encoding"]) } : {}),
        ...(req.headers["git-protocol"] !== undefined ? { GIT_PROTOCOL: String(req.headers["git-protocol"]) } : {}),
        REMOTE_USER: "ship",
        REMOTE_ADDR: "127.0.0.1",
      },
    });
    req.pipe(cgi.stdin);
    cgi.stdin.on("error", () => undefined);
    let head = Buffer.alloc(0);
    let sent = false;
    cgi.stdout.on("data", (chunk: Buffer) => {
      if (sent) return void res.write(chunk);
      head = Buffer.concat([head, chunk]);
      const crlf = head.indexOf("\r\n\r\n");
      const lf = head.indexOf("\n\n");
      const end = crlf !== -1 && (lf === -1 || crlf < lf) ? crlf : lf;
      if (end === -1) return;
      const skip = end === crlf ? 4 : 2;
      let status = 200;
      const headers: Record<string, string> = {};
      for (const line of head.subarray(0, end).toString("latin1").split(/\r?\n/)) {
        const colon = line.indexOf(":");
        if (colon === -1) continue;
        const name = line.slice(0, colon).trim().toLowerCase();
        const value = line.slice(colon + 1).trim();
        if (name === "status") status = Number(value.split(" ")[0]);
        else headers[name] = value;
      }
      res.writeHead(status, headers);
      res.write(head.subarray(end + skip));
      sent = true;
    });
    cgi.on("close", () => {
      if (!sent) res.writeHead(500);
      res.end();
    });
  });
  const port = await listen(server);
  const base = `http://127.0.0.1:${port}`;
  return {
    ref: { kind: "forgejo", base, owner: "acme", repo: "app", cloneUrl: `${base}/acme/app.git` },
    bare: join(root, "acme", "app.git"),
    get authed() {
      return state.authed;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}


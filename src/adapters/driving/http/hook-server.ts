// The local HTTP server the tunnel forwards Inbots' webhook calls to: POST /hooks/<agentId>. It reads the raw
// body (the signature covers its exact bytes), hands it to core and answers from the result. Answers carry a
// status word only, never an error message, which may hold a path.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { ReceivedEvent, ReceiveResult } from "../../../core/networking/receive-event.ts";
import type { RunningServer } from "../../../core/networking/listen.ts";
import type { DebugLog } from "../../../ports/debug-log.ts";

export const MAX_EVENT_BYTES = 64 * 1024;
// Loopback only: the tunnel is the one way in from outside.
export const HOOK_HOST = "127.0.0.1";
const TIMEOUT_MS = 30_000;
// The inbox's folder-name rule (folder-agent-inbox.ts), copied because driving can't import driven; a test
// keeps the two equal. An id outside it can't be one of our agents, and it never reaches the inbox as a path.
export const SAFE_AGENT_ID = /^[A-Za-z0-9_-]{1,128}$/;

const HTTP_STATUS: Record<ReceiveResult["status"], number> = {
  accepted: 200,
  duplicate: 200,
  unknown_agent: 404,
  agent_unreadable: 500,
  secret_missing: 500,
  bad_signature: 401,
};

export async function startHookServer(
  options: { debug: DebugLog },
  port: number,
  onEvent: (event: ReceivedEvent) => Promise<ReceiveResult>,
): Promise<({ ok: true; port: number } & RunningServer) | { ok: false; type: "port_in_use" }> {
  const { debug } = options;
  const inFlight = new Set<Promise<void>>();
  const server = createServer({ headersTimeout: TIMEOUT_MS, requestTimeout: TIMEOUT_MS }, (request, response) => {
    const handled = handle(request, response).catch(() => {
      // A write to a gone client; nothing is left to answer.
    });
    inFlight.add(handled);
    void handled.finally(() => inFlight.delete(handled));
  });

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const agentId = agentIdOf(request.url ?? "");
    if (agentId === undefined) return refuse(response, "path", 404);
    if (request.method !== "POST") return refuse(response, "method", 405, { Allow: "POST" });
    const body = await readBody(request);
    if (body === "too_large") return refuse(response, "too_large", 413);
    if (body === "aborted") return; // the client left; nothing was queued
    const signature = request.headers["x-signature-256"];
    let status: string;
    let code: number;
    try {
      const result = await onEvent({ agentId, body, signature: typeof signature === "string" ? signature : undefined });
      status = result.status;
      code = HTTP_STATUS[result.status];
    } catch {
      // Core already logged the reason; the client gets no detail.
      status = "error";
      code = 500;
    }
    debug("http.hook", { agent_id: agentId, result: status, http: code });
    send(response, code, { status });
  }

  function refuse(response: ServerResponse, why: string, code: number, headers: Record<string, string> = {}): void {
    debug("http.hook_refused", { why, http: code });
    send(response, code, {}, headers);
  }

  const bound = await new Promise<"ok" | "port_in_use">((resolve, reject) => {
    server.once("error", (error: NodeJS.ErrnoException) => (error.code === "EADDRINUSE" ? resolve("port_in_use") : reject(error)));
    server.listen(port, HOOK_HOST, () => resolve("ok"));
  });
  if (bound === "port_in_use") return { ok: false, type: "port_in_use" };

  return {
    ok: true,
    port: (server.address() as AddressInfo).port,
    async close() {
      // Events in flight finish even while stopping: the client gets its answer, and nothing is half-queued.
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeIdleConnections();
      await Promise.all(inFlight);
      // Again: a keep-alive socket that answered meanwhile is idle now, and would hold close() for 5 s.
      server.closeIdleConnections();
      await closed;
    },
  };
}

function agentIdOf(url: string): string | undefined {
  const raw = /^\/hooks\/([^/?]+)(?:\?.*)?$/.exec(url)?.[1];
  if (raw === undefined) return undefined;
  let id: string;
  try {
    id = decodeURIComponent(raw);
  } catch {
    return undefined;
  }
  return SAFE_AGENT_ID.test(id) ? id : undefined;
}

async function readBody(request: IncomingMessage): Promise<string | "too_large" | "aborted"> {
  const declared = Number(request.headers["content-length"]);
  if (declared > MAX_EVENT_BYTES) return "too_large";
  // Events, not for-await: leaving a for-await destroys the socket, and the 413 would never reach the client.
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_EVENT_BYTES) return void chunks.push(chunk);
      request.removeAllListeners("data");
      request.pause();
      resolve("too_large");
    });
    // ponytail: decoded here, though the signature covers the bytes. A body that isn't UTF-8 reads as
    // bad_signature (401), not as broken; Inbots sends JSON, so pass bytes to core only if that changes.
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("close", () => resolve(request.complete ? Buffer.concat(chunks).toString("utf8") : "aborted"));
    request.on("error", () => resolve("aborted"));
  });
}

function send(response: ServerResponse, code: number, body: object, headers: Record<string, string> = {}): void {
  // Close after a refused body: the rest of it may still be arriving, and reading it is what we refused.
  response.writeHead(code, { "content-type": "application/json", ...headers, ...(code === 413 ? { connection: "close" } : {}) });
  response.end(JSON.stringify(body));
}

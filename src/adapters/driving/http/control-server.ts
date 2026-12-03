// The listener's control port: GET /listener says which listener answers (the lock's liveness probe), and
// POST /listener/stop with the lock's stop token asks it to stop cleanly (listen --force, listen stop).
import { timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { RunningServer } from "../../../core/networking/listen.ts";
import type { DebugLog } from "../../../ports/debug-log.ts";

// The lock probes exactly this address; bound elsewhere, a live listener would look stale.
export const CONTROL_HOST = "127.0.0.1";

export async function startControlServer(
  options: { debug: DebugLog },
  control: { instanceId: string; stopToken: string; onStop: () => void },
): Promise<RunningServer & { port: number }> {
  const { debug } = options;
  let stopped = false;
  const server = createServer((request, response) => {
    const route = request.url === "/listener" ? "listener" : request.url === "/listener/stop" ? "stop" : "other";
    let code = 404;
    let body = "{}";
    if (route === "listener" && request.method === "GET") {
      code = 200;
      body = JSON.stringify({ instanceId: control.instanceId });
    } else if (route === "stop" && request.method === "POST") {
      code = tokenMatches(request.headers["inbots-stop-token"], control.stopToken) ? 202 : 403;
    }
    debug("http.control", { route, http: code });
    request.resume();
    response.writeHead(code, { "content-type": "application/json" });
    response.end(body);
    if (code === 202 && !stopped) {
      stopped = true;
      control.onStop();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, CONTROL_HOST, () => resolve());
  });
  return {
    port: (server.address() as AddressInfo).port,
    close: () => {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections(); // nothing here is worth waiting for
      return closed;
    },
  };
}

function tokenMatches(given: string | string[] | undefined, expected: string): boolean {
  if (typeof given !== "string") return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

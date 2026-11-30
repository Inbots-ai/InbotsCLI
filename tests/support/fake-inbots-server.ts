// Tests the real HTTP adapter without the real server: a local node:http server that answers each
// "METHOD /path" from the test's routes and records every request it got.
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";

export type FakeRequest = { method: string; path: string; headers: IncomingHttpHeaders; body: unknown };

/** A reply, or "hang" to never answer (for the timeout and abort tests). */
export type FakeReply = { status: number; body?: unknown; rawBody?: string } | "hang";

export type FakeRoutes = Record<string, (request: FakeRequest) => FakeReply>;

export async function startFakeInbots(
  routes: FakeRoutes,
): Promise<{ baseUrl: string; requests: FakeRequest[]; close: () => Promise<void> }> {
  const requests: FakeRequest[] = [];
  const server = createServer(async (incoming, outgoing) => {
    let text = "";
    for await (const chunk of incoming) text += chunk;
    const request: FakeRequest = {
      method: incoming.method ?? "",
      path: incoming.url ?? "",
      headers: incoming.headers,
      body: text === "" ? undefined : JSON.parse(text),
    };
    requests.push(request);
    const route = routes[`${request.method} ${request.path}`];
    const reply: FakeReply = route ? route(request) : { status: 404, body: { success: false, error: "No such route" } };
    if (reply === "hang") return;
    outgoing.writeHead(reply.status, { "Content-Type": "application/json" });
    outgoing.end(reply.rawBody ?? (reply.body === undefined ? "" : JSON.stringify(reply.body)));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise((resolve, reject) => {
        // Hung requests and keep-alive sockets would keep close() waiting.
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

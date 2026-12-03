import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createFolderAgentInbox } from "../../src/adapters/driven/folder-agent-inbox.ts";
import { AGENT, agentInboxContract } from "../support/agent-inbox-contract.ts";
import { fakeDebugLog } from "../support/fake-debug-log.ts";

const signal = new AbortController().signal;
const parent = await mkdtemp(join(tmpdir(), "inbots-agent-inbox-"));
after(() => rm(parent, { recursive: true, force: true }));
let count = 0;

async function freshInbox() {
  const root = join(parent, String(count++));
  const debug = fakeDebugLog();
  return { inbox: createFolderAgentInbox({ root, debug: debug.log }), root, debug };
}

agentInboxContract("folder-agent-inbox", async () => {
  const { inbox, root } = await freshInbox();
  return { inbox, breakAgent: (agentId) => writeFile(join(root, agentId, "agent.json"), "{cut off") };
});

test("an event written to tmp/ and claimed before a crash is queued at the next start", async () => {
  const { inbox, root } = await freshInbox();
  await inbox.saveAgent(AGENT, signal);
  const temporary = join(root, AGENT.id, "tmp", "000000000000001-000001-aaaaaaaa.k1");
  await writeFile(temporary, "claimed body");
  await link(temporary, join(root, AGENT.id, "seen", "k1"));
  assert.equal(await inbox.finishInterruptedWrites(signal), 1);
  assert.equal((await inbox.takeNextEvent(AGENT.id, signal))?.body, "claimed body");
});

test("an event written to tmp/ but never claimed is dropped, so the server's retry is queued once", async () => {
  const { inbox, root } = await freshInbox();
  await inbox.saveAgent(AGENT, signal);
  await writeFile(join(root, AGENT.id, "tmp", "000000000000001-000001-aaaaaaaa.k1"), "unclaimed");
  assert.equal(await inbox.finishInterruptedWrites(signal), 0);
  assert.deepEqual(await readdir(join(root, AGENT.id, "tmp")), []);
  assert.deepEqual(await inbox.queueEvent(AGENT.id, "k1", "unclaimed", signal), { status: "queued" });
  assert.equal(await inbox.countUnreadEvents(AGENT.id, signal), 1);
});

test("a leftover tmp/ file whose key belongs to an earlier event is dropped, not queued twice", async () => {
  const { inbox, root } = await freshInbox();
  await inbox.saveAgent(AGENT, signal);
  await inbox.queueEvent(AGENT.id, "k1", "first", signal);
  await writeFile(join(root, AGENT.id, "tmp", "000000000000009-000001-bbbbbbbb.k1"), "first");
  assert.equal(await inbox.finishInterruptedWrites(signal), 0);
  assert.equal(await inbox.countUnreadEvents(AGENT.id, signal), 1);
});

test("ids that would leave the agents folder are never used as paths", async () => {
  const { inbox, root } = await freshInbox();
  await writeFile(join(parent, "agent.json"), "{}");
  for (const id of ["..", "../x", "a/b", "", "a\\b"]) {
    assert.deepEqual(await inbox.queueEvent(id, "k1", "body", signal), { status: "unknown_agent" }, id);
    assert.equal(await inbox.takeNextEvent(id, signal), undefined, id);
  }
  await assert.rejects(inbox.saveAgent({ ...AGENT, id: "../x" }, signal), /can't be used as a folder name/);
  await assert.rejects(inbox.queueEvent(AGENT.id, "../k", "body", signal), /event key/);
  assert.deepEqual(await readdir(root).catch(() => []), []);
});

test("folders are 0700 and event files 0600, readable by this user only", { skip: process.platform === "win32" }, async () => {
  const { inbox, root } = await freshInbox();
  await inbox.saveAgent(AGENT, signal);
  await inbox.queueEvent(AGENT.id, "k1", "body", signal);
  assert.equal((await stat(join(root, AGENT.id, "queue"))).mode & 0o777, 0o700);
  const [name] = await readdir(join(root, AGENT.id, "queue"));
  assert.ok(name);
  assert.equal((await stat(join(root, AGENT.id, "queue", name))).mode & 0o777, 0o600);
  assert.equal((await stat(join(root, AGENT.id, "agent.json"))).mode & 0o777, 0o600);
});

test("finishInterruptedWrites never touches a setup's agent.json mid-write", async () => {
  const { inbox, root } = await freshInbox();
  await inbox.saveAgent(AGENT, signal);
  await inbox.finishInterruptedWrites(signal);
  assert.deepEqual((await readdir(join(root, AGENT.id))).sort(), ["agent.json", "queue", "seen", "taken", "tmp"]);
});

test("a saveAgent whose rename fails leaves no agent.json temp file behind", async () => {
  const { inbox, root } = await freshInbox();
  await inbox.saveAgent(AGENT, signal);
  await rm(join(root, AGENT.id, "agent.json"));
  await mkdir(join(root, AGENT.id, "agent.json", "blocker"), { recursive: true }); // renaming onto a non-empty folder fails
  await assert.rejects(inbox.saveAgent(AGENT, signal));
  assert.deepEqual((await readdir(join(root, AGENT.id))).filter((name) => name.endsWith(".tmp")), []);
});

test("finishInterruptedWrites deletes a crash's old agent.json temp, never a fresh one a setup may be writing", async () => {
  const { inbox, root } = await freshInbox();
  await inbox.saveAgent(AGENT, signal);
  const old = join(root, AGENT.id, "agent.json.0badc0de.tmp");
  const fresh = join(root, AGENT.id, "agent.json.feedf00d.tmp");
  await writeFile(old, "{cut");
  await writeFile(fresh, "{half");
  const twoMinutesAgo = new Date(Date.now() - 2 * 60 * 1000);
  await utimes(old, twoMinutesAgo, twoMinutesAgo);
  await inbox.finishInterruptedWrites(signal);
  const left = await readdir(join(root, AGENT.id));
  assert.ok(!left.includes("agent.json.0badc0de.tmp"), "the old temp is gone");
  assert.ok(left.includes("agent.json.feedf00d.tmp"), "the fresh temp is left alone");
  assert.ok(left.includes("agent.json"));
});

test("a corrupt, wrong-shaped or unreadable agent.json is listed with its path and why", async () => {
  const { inbox, root } = await freshInbox();
  await inbox.saveAgent(AGENT, signal);
  const path = join(root, AGENT.id, "agent.json");
  await writeFile(path, "{cut off");
  const corrupt = (await inbox.readAgents(signal)).unreadable;
  assert.deepEqual(corrupt.map((agent) => [agent.id, agent.path]), [[AGENT.id, path]]);
  assert.match(corrupt[0]?.reason ?? "", /JSON/);
  await writeFile(path, JSON.stringify({ id: AGENT.id }));
  assert.deepEqual((await inbox.readAgents(signal)).unreadable, [{ id: AGENT.id, path, reason: "not an agent" }]);
  await rm(path);
  await mkdir(path); // a folder where the file should be: EISDIR
  assert.deepEqual((await inbox.readAgents(signal)).unreadable, [{ id: AGENT.id, path, reason: "EISDIR" }]);
});

test("a corrupt agent.json for one agent leaves readAgent working for the others; its error is plain words and the path goes to debug", async () => {
  const { inbox, root, debug } = await freshInbox();
  const broken = { ...AGENT, id: "ag2" };
  await inbox.saveAgent(AGENT, signal);
  await inbox.saveAgent(broken, signal);
  await writeFile(join(root, broken.id, "agent.json"), "{cut off");
  assert.deepEqual(await inbox.readAgent(AGENT.id, signal), AGENT);
  const path = join(root, broken.id, "agent.json");
  await assert.rejects(inbox.readAgent(broken.id, signal), (error: Error) => error.message.startsWith("this agent's settings on this machine are damaged (") && !error.message.includes(root));
  assert.deepEqual(debug.events.find((e) => e.event === "inbox.read_agent_failed")?.fields.path, path);
  assert.deepEqual((await inbox.readAgents(signal)).agents, [AGENT]);
});

test("readAgent never reads outside the agents folder", async () => {
  const { inbox } = await freshInbox();
  await writeFile(join(parent, "agent.json"), JSON.stringify(AGENT));
  for (const id of ["..", "../0", "a/b", ""]) assert.equal(await inbox.readAgent(id, signal), undefined, id);
});

test("a missing agents folder means no agents, not an error", async () => {
  const { inbox } = await freshInbox();
  assert.deepEqual(await inbox.readAgents(signal), { agents: [], unreadable: [] });
  assert.equal(await inbox.finishInterruptedWrites(signal), 0);
  assert.equal(await inbox.requeueStuckEvents(new Date(), signal), 0);
});

test("debug lines name the agent and the result, never the body", async () => {
  const { inbox, debug } = await freshInbox();
  await inbox.saveAgent(AGENT, signal);
  await inbox.queueEvent(AGENT.id, "k1", "secret-looking body", signal);
  await inbox.takeNextEvent(AGENT.id, signal);
  debug.assertNoSecrets(["secret-looking body"]);
});

// integration test for what happens when a claim lands on the box we are sitting on
// fit, a conversation that fits the landing box moves without compaction, only crowding costs a summary
// park, a fully leased fleet parks the session in place, nothing is compacted and no cloud model is used
// retry, a parked session moves itself the moment a box frees, with one notice per claim
// lending, a lease released while idle is not a claim, so it is a legal landing spot
// run with node --experimental-strip-types test/park.test.mjs
import http from "node:http";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { fingerprintProps } from "../extension/scoring.ts";
// harness.mjs pins SLICE_OF_PI_FLEET_KEY, so a fleetKey in the operator's own settings cannot make the
// mock claims in this suite look unattributable, imported for that effect alone
import "./harness.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// one sweep walks every discovered host across the whole announce range, so a tick can take
// several seconds, and fixed sleeps make a timing test flaky, so every step waits for the state
const waitFor = async (fn, why, ms = 30000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await fn()) return;
    await sleep(250);
  }
  throw new Error(`timed out after ${ms}ms waiting for ${why}`);
};
const serverId = (props) => `srv-${createHash("sha1").update(fingerprintProps(props)).digest("hex").slice(0, 10)}`;
const base = { model_alias: "model-alpha", model_ftype: "IQ2_S - 2.5 bpw", total_slots: 1, bos_token: "x", eos_token: "" };
// distinct model paths, otherwise all four servers fingerprint as one machine and fold into a single slot
const props = (tag, nctx) => ({ ...base, model_path: `/nix/store/${tag}/Model-Alpha-IQ2_S.gguf`, default_generation_settings: { n_ctx: nctx } });
const P_A = props("aaa", 262144);
const P_B = props("bbb", 262144);
const P_C = props("ccc", 131072);
const P_D = props("ddd", 262144);

function mockServer(p) {
  const state = { busy: false };
  return new Promise((res) => {
    const srv = http.createServer((req, r) => {
      if (req.url === "/props") return r.end(JSON.stringify(p));
      if (req.url === "/slots")
        return r.end(JSON.stringify([{ id: 0, n_ctx: p.default_generation_settings.n_ctx, is_processing: state.busy, speculative: false }]));
      r.writeHead(404).end();
    });
    srv.listen(0, "127.0.0.1", () => res({ srv, state, port: srv.address().port }));
  });
}

// a peer session announcing a claim, one per port, bound in order since the sweep stops at the first hole
function peer(port, initial) {
  const rec = { ...initial };
  return new Promise((res) => {
    const srv = http.createServer((req, r) => {
      if (req.url === "/lease") return r.end(JSON.stringify(rec));
      r.writeHead(404).end();
    });
    srv.listen(port, "127.0.0.1", () => res({ rec, srv }));
  });
}

async function main() {
  const A = await mockServer(P_A);
  const B = await mockServer(P_B);
  const C = await mockServer(P_C);
  const D = await mockServer(P_D);
  const PORT = 18950;
  process.env.SLICE_OF_PI_PORT = String(PORT);
  process.env.SLICE_OF_PI_POLL_MS = "700";
  delete process.env.SLICE_OF_PI_ALLOW_TAILNET_LEASE;

  const p1 = await peer(PORT + 1, {
    sessionId: "pi-holder-1", pid: 1111, hostname: "elsewhere", label: "holder one", cwd: "/tmp",
    model: "", leasing: null, modelName: "", leaseActiveAt: Date.now(), leaseIdleMs: 1800000, subagents: 0, childSids: [], ts: Date.now(), port: PORT + 1,
  });
  const p2 = await peer(PORT + 2, {
    sessionId: "pi-holder-2", pid: 2222, hostname: "ownerbox", label: "holder two", cwd: "/tmp",
    model: "", leasing: null, modelName: "", leaseActiveAt: Date.now(), leaseIdleMs: 300000, subagents: 0, childSids: [], ts: Date.now(), port: PORT + 2,
  });

  const models = [
    { provider: "box_a", id: "alpha.m", name: "A", baseUrl: `http://127.0.0.1:${A.port}/v1` },
    { provider: "box_b", id: "alpha.m", name: "B", baseUrl: `http://127.0.0.1:${B.port}/v1` },
    { provider: "box_c", id: "alpha.m", name: "C", baseUrl: `http://127.0.0.1:${C.port}/v1` },
    { provider: "box_d", id: "alpha.m", name: "D", baseUrl: `http://127.0.0.1:${D.port}/v1` },
    { provider: "anthropic", id: "claude-x", name: "Cloud", baseUrl: "https://api.anthropic.com/v1" },
  ];
  const keyA = `${serverId(P_A)}/alpha.m`;
  const keyB = `${serverId(P_B)}/alpha.m`;
  const keyC = `${serverId(P_C)}/alpha.m`;
  const keyD = `${serverId(P_D)}/alpha.m`;

  let compacted = 0;
  let entries = [];
  const handlers = {};
  const commands = {};
  const notes = [];
  const widgets = [];
  const ctx = {
    cwd: process.cwd(), hasUI: true, mode: "tui", scopedModels: [], model: models[0],
    sessionManager: { getSessionId: () => `park-mock-${process.pid}`, getSessionName: () => "park mock", getEntries: () => entries },
    modelRegistry: { getAll: () => models, getApiKeyAndHeaders: async () => ({ ok: false }) },
    compact: (o) => { compacted++; setTimeout(() => o?.onComplete?.({}), 20); },
    isIdle: () => true,
    ui: { notify: (m) => notes.push(String(m)), setWidget: (_i, l) => widgets.push(l.join("\n")), setStatus: () => {}, select: async () => undefined, custom: undefined, theme: { fg: (_c, s) => s } },
  };
  const tools = {};
  const pi = {
    on: (e, f) => (handlers[e] ||= []).push(f), registerCommand: (n, c) => (commands[n] = c), registerTool: (t) => (tools[t.name] = t),
    appendEntry: () => {}, sendMessage: () => {}, setModel: async (m) => { ctx.model = m; }, exec: async () => ({ code: 1, stdout: "", stderr: "" }),
  };
  const { default: factory } = await import("../extension/index.ts");
  factory(pi);
  for (const f of handlers["session_start"] ?? []) await f({ reason: "startup" }, ctx);
  await sleep(2200);

  const since = (n) => notes.slice(n).join(" | ");
  const lastWidget = () => widgets[widgets.length - 1] ?? "";
  // one assistant turn's usage is the honest size of the conversation on the current model
  const conversation = (tokens) => { entries = [{ type: "message", message: { role: "assistant", usage: { input: tokens, cacheRead: 0, cacheWrite: 0, output: 40 } } }]; };

  // 1, it fits the landing box, so the move costs nothing
  conversation(40_000); // 40k against a 262k window, 15%
  const n0 = notes.length;
  p1.rec.leasing = keyA;
  p1.rec.model = keyA;
  p1.rec.ts = Date.now();
  await waitFor(() => ctx.model.provider === "box_b", "the move onto the idle box");
  assert.equal(ctx.model.provider, "box_b", `moved off the leased box to the idle one: ${ctx.model.provider}`);
  assert.equal(compacted, 0, `a conversation at 15% of the landing window must not be compacted: ${since(n0)}`);
  assert.match(since(n0), /no compaction needed/, `the move says why nothing was summarised: ${since(n0)}`);
  assert.match(since(n0), /15% of its window/, `and prints the fill it measured: ${since(n0)}`);

  // 2, it would crowd the landing box, so it is compacted first
  // box_a stays leased by holder one, so the best fit left is the other 256k box
  conversation(230_000); // 230k against a 256k landing window, 88%, over the 80% line
  p2.rec.leasing = keyB;
  p2.rec.ts = Date.now();
  const n1 = notes.length;
  await waitFor(() => ctx.model.provider === "box_d", "the eviction to the roomiest free box");
  assert.equal(ctx.model.provider, "box_d", `evicted to the roomiest free box: ${ctx.model.provider}`);
  assert.equal(compacted, 1, `crowding the landing box costs a summary: ${since(n1)}`);
  assert.match(since(n1), /leaving on our terms, compacting first/, `and says so: ${since(n1)}`);
  assert.match(since(n1), /88% of its window/, `and prints the fill it measured: ${since(n1)}`);

  // 3, a fully leased or busy fleet parks the session instead of destroying it or fleeing to a cloud model
  B.state.busy = true;
  C.state.busy = true;
  p2.rec.leasing = keyD; // our own box, taken by its local owner
  p2.rec.ts = Date.now();
  const n2 = notes.length;
  await waitFor(() => /parked on box_d/.test(lastWidget()), "parking on the only box we stand on");
  assert.equal(ctx.model.provider, "box_d", `nowhere to go means staying put: ${ctx.model.provider}`);
  assert.notEqual(ctx.model.provider, "anthropic", "a cloud model is never a landing spot");
  assert.equal(compacted, 1, `parking must not touch the context: ${since(n2)}`);
  assert.match(since(n2), /parked here without compacting/, `the human is told plainly: ${since(n2)}`);
  assert.match(since(n2), /moves itself as soon as a box frees/, `and what happens next: ${since(n2)}`);
  assert.match(since(n2), /\d+ leased/, `and what is in the way: ${since(n2)}`);
  assert.match(lastWidget(), /parked on box_d \u00b7 peer [0-9a-f]{4} holds it/, `the status line carries the state: ${lastWidget()}`);
  // every holder is a tag, so no host, session name, working directory or session id of theirs reaches the screen
  const shown = notes.concat(widgets).join("\n");
  for (const secret of ["elsewhere", "ownerbox", "holder one", "holder two", "pi-holder-1", "pi-holder-2", "/tmp"]) {
    assert.ok(!shown.includes(secret), `the holder's own details must not reach the screen, found ${secret}:\n${shown}`);
  }

  // a full fleet must not nag, one notice per claim, checked over several sweeps
  await sleep(8000);
  assert.equal(since(n2).split("parked here").length - 1, 1, `staying parked is silent: ${since(n2)}`);

  // 4, a box frees, the parked session moves itself, and the fit rule still decides about compaction
  C.state.busy = false;
  const n3 = notes.length;
  await waitFor(() => ctx.model.provider === "box_c", "the parked session taking the box that freed");
  assert.equal(ctx.model.provider, "box_c", `the parked session took the box that freed: ${ctx.model.provider}`);
  assert.equal(compacted, 2, "the conversation would crowd a 128k box, so it was summarised on the way out");

  // 5, a lease that is held but currently idle-released lends its box, so it is a legal landing spot
  conversation(20_000);
  B.state.busy = true;
  D.state.busy = true;
  p1.rec.leasing = keyA;
  p1.rec.leaseActiveAt = Date.now();
  p1.rec.leaseIdleMs = 30 * 60_000;
  p1.rec.ts = Date.now();
  p2.rec.leasing = keyC;
  p2.rec.leaseActiveAt = Date.now();
  p2.rec.leaseIdleMs = 30 * 60_000;
  p2.rec.ts = Date.now();
  const n4 = notes.length;
  await waitFor(() => /parked on box_c/.test(lastWidget()), "parking when the only free box is leased");
  assert.match(lastWidget(), /parked on box_c/, `a respected claim on the only free box leaves nowhere to go: ${lastWidget()}`);
  assert.equal(compacted, 2, `and parking still costs nothing: ${since(n4)}`);

  // the same holder's lease ages past its own idle window, which lends the box back
  p1.rec.leaseActiveAt = Date.now() - 40 * 60_000;
  p1.rec.leaseIdleMs = 5 * 60_000;
  p1.rec.ts = Date.now();
  const n5 = notes.length;
  await waitFor(() => ctx.model.provider === "box_a", "the aged claim being judged as released by the timestamp path");
  assert.equal(ctx.model.provider, "box_a", `an idle-released lease is usable: ${ctx.model.provider} | ${since(n5)}`);
  assert.equal(compacted, 2, `and it fitted, so nothing was summarised for the move: ${since(n5)}`);
  assert.match(since(n5), /no compaction needed/, `the fit rule decided that: ${since(n5)}`);

  // 6, the holder releasing its lease unparks us without a move
  p1.rec.leasing = null;
  p1.rec.ts = Date.now();
  C.state.busy = true;
  B.state.busy = true;
  D.state.busy = true;
  p2.rec.leasing = keyA;
  p2.rec.leaseActiveAt = Date.now();
  p2.rec.ts = Date.now();
  await waitFor(() => /parked on box_a/.test(lastWidget()), "parking on box_a with a full fleet");
  assert.match(lastWidget(), /parked on box_a/, `a full fleet parks us where we stand: ${lastWidget()}`);
  p2.rec.leasing = null;
  p2.rec.ts = Date.now();
  const n6 = notes.length;
  await waitFor(() => /no longer leased/.test(since(n6)), "the holder releasing its lease");
  assert.match(since(n6), /no longer leased/, `the holder releasing is reported: ${since(n6)}`);
  assert.doesNotMatch(lastWidget(), /parked/, `and the state clears: ${lastWidget()}`);
  assert.equal(ctx.model.provider, "box_a", "we keep using the box that was lent back to us");

  // 7, an eviction that lands while the agent is generating is deferred to settle and must not be lost
  // this is the ordinary case, a human is mid-turn when the box's owner takes it back
  let idle = false;
  ctx.isIdle = () => idle;
  for (const f of handlers["agent_start"] ?? []) await f({}, ctx);
  const n7 = notes.length;
  p2.rec.leasing = keyA;
  p2.rec.leaseActiveAt = Date.now();
  p2.rec.ts = Date.now();
  await sleep(4000);
  assert.equal(ctx.model.provider, "box_a", `a mid-turn eviction moves nobody: ${ctx.model.provider}`);
  assert.doesNotMatch(since(n7), /parked here/, `and nothing is decided mid-turn: ${since(n7)}`);
  assert.equal(compacted, 2, `and nothing is destroyed mid-turn: ${since(n7)}`);
  idle = true;
  for (const f of handlers["agent_settled"] ?? []) await f({}, ctx);
  await waitFor(() => /parked on box_a/.test(lastWidget()), "the deferred eviction parking once the turn settled");
  assert.equal(compacted, 2, `parking after the turn still compacted nothing: ${since(n7)}`);

  // 8, while parked, prompts are held back instead of queueing behind whoever holds the box
  const send = async (text, extra = {}) => {
    const out = [];
    for (const fn of handlers["input"] ?? []) out.push(await fn({ text, source: "interactive", ...extra }, ctx));
    return out.find((r) => r && r.action && r.action !== "continue")?.action ?? "continue";
  };
  const n8 = notes.length;
  assert.equal(await send("summarise the diff"), "handled", "a parked prompt is held back");
  assert.match(since(n8), /prompt held back/, `the human is told at that moment: ${since(n8)}`);
  assert.ok(since(n8).includes("/models picks a box"), `and given what to do instead: ${since(n8)}`);
  assert.doesNotMatch(since(n8), /sends allow|lets one through/, `and nothing is offered to release the hold: ${since(n8)}`);
  const stFrom = notes.length;
  await commands.lease.handler("status", ctx);
  const status = notes.slice(stFrom).join(" | ");
  assert.match(status, /parked on /, "status reports the park");
  assert.doesNotMatch(status, /sends while parked/, "and no send policy row is left to toggle");

  // slash commands keep working, including built-ins, since holding them would lock the human out
  for (const cmd of ["/compact", "/models", "/rank", "/lease status"]) {
    assert.equal(await send(cmd), "continue", `${cmd} still reaches pi while parked`);
  }
  assert.equal(await send("", { images: [{ type: "image" }] }), "handled", "an image-only prompt is a prompt too");
  assert.equal(await send("queued by an extension", { source: "extension" }), "continue", "extension-injected messages are ours to route");

  // there is no flag that releases a park, the park itself is the answer
  const noFlag = notes.length;
  await commands.lease.handler("sends allow", ctx);
  assert.match(notes.slice(noFlag).join(" | "), /takes set_lease \| subagents/, "sends is refused as an unknown flag");
  assert.equal(await send("go ahead anyway"), "handled", "and the prompt is still held back");

  // the holder releasing its lease unparks us and the prompts flow again
  p2.rec.leasing = null;
  p2.rec.ts = Date.now();
  await waitFor(() => (handlers["input"] ? true : false) && !/parked/.test(lastWidget()), "unparking once the holder let go");
  assert.equal(await send("the box is ours again"), "continue", "sends flow once we are not parked");

  // 9, a conversation that was just compacted is not summarised again on its way out, even though
  // its last turn still reads as crowding the landing box
  conversation(230_000); // 88% of a 256k landing window, over the 80% line
  entries.push({ type: "compaction" });
  for (const m of [A, B, C, D]) m.state.busy = false;
  const n9 = notes.length;
  p2.rec.leasing = keyA;
  p2.rec.leaseActiveAt = Date.now();
  p2.rec.ts = Date.now();
  await waitFor(() => ctx.model.provider !== "box_a", "the eviction off the box its local owner took back");
  assert.equal(compacted, 2, `a session that was just compacted pays for no second summary: ${since(n9)}`);
  assert.match(since(n9), /just compacted/, `and the move says why nothing was summarised: ${since(n9)}`);

  for (const s of [p2, p1]) s.srv.close();
  for (const s of [A, B, C, D]) s.srv.close();
  console.log("park.test.mjs: all assertions passed (fit before compaction, park on a full fleet, no cloud target, idle lending, deferred eviction, held prompts, no second summary)");
  process.exit(0);
}

main().catch((e) => {
  console.error("FAIL:", e.message);
  process.exit(1);
});

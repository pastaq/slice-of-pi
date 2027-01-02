// integration test for live server dedup inside the extension
// mock llama.cpp servers stand in for the fleet, and identity must come from what each server reports on /props, never from provider naming
// lan_box and lan_box_vpn report identical /props, so they are one physical server with one slot, one lease and one fleet entry
// other_box reports a different context size, so it is a separate server
// run with node --experimental-strip-types test/identity.test.mjs
import http from "node:http";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { claimSigOf, claimSigned, fingerprintProps } from "../extension/scoring.ts";
import { foreignAnnounce, readLease, sleep, stubTailscale } from "./harness.mjs";

// an invented key, this is the suite that proves a claim has to be signed to move anything
const FLEET_KEY = "test-fleet-key";
const SIGNS = "sign-on-read"; // a claim the mock holder signs with the fleet key

// mirrors the extension's own derivation, a server's identity is a hash of what it reports on /props
// so every session computes the same id for one box
const serverId = (props) => `srv-${createHash("sha1").update(fingerprintProps(props)).digest("hex").slice(0, 10)}`;


const PROPS_A = {
  model_path: "/nix/store/aaaa-model/x.gguf",
  model_alias: "m-thing",
  model_ftype: "IQ2_S - 2.5 bpw",
  total_slots: 1,
  bos_token: "<tool_call>",
  eos_token: "",
  default_generation_settings: { n_ctx: 32768 },
};
const PROPS_C = { ...PROPS_A, default_generation_settings: { n_ctx: 262144 } };

function mockServer(props) {
  return new Promise((resolveP) => {
    const state = { busy: false };
    const srv = http.createServer((req, res) => {
      if (req.url === "/props") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(props));
      } else if (req.url === "/slots") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify([{ id: 0, n_ctx: 1, is_processing: state.busy, speculative: false }]));
      } else {
        res.writeHead(404).end();
      }
    });
    srv.listen(0, "127.0.0.1", () => resolveP({ srv, port: srv.address().port, state }));
  });
}

// a foreign pi session announcing a claim on a port inside our scan range
// rec is read live, so a test can release the claim without deleting the session, which is what really happens
// unlike a vanished announcer it is seen immediately, since a vanished peer is only dropped after the stale grace

async function main() {
  // a claim must be provable before it can move a conversation, see claimSigned
  const KEY = FLEET_KEY;
  const ts = new Date().toISOString();
  const now = Date.now();
  const holder = { sessionId: "sess-a", leasing: "srv-aaaa111122/alpha.m", leaseActiveAt: now - 1000, ts, holderNow: now, lastSeen: now, now };
  const signed = { ...holder, claimSig: claimSigOf(KEY, holder) };
  assert.ok(claimSigned("", holder), "a fleet with no key keeps signing nothing");
  assert.ok(claimSigned(KEY, signed), "a claim signed with the fleet key is honoured");
  assert.ok(!claimSigned(KEY, holder), "an unsigned claim is ignored once a key is set");
  assert.ok(!claimSigned(KEY, { ...signed, leasing: "srv-bbbb333344/other.m" }), "a captured signature cannot name another server");
  assert.ok(!claimSigned(KEY, { ...signed, sessionId: "sess-b" }), "nor another session");
  const stale = { ...holder, ts: new Date(now - 3 * 3600_000).toISOString(), holderNow: now - 3 * 3600_000, claimSig: claimSigOf(KEY, { ...holder, ts: new Date(now - 3 * 3600_000).toISOString() }) };
  assert.ok(!claimSigned(KEY, stale), "a captured claim ages out on its own timestamp instead of pinning a key");

  const a = await mockServer(PROPS_A);
  const b = await mockServer(PROPS_A); // same running config, different address
  const c = await mockServer(PROPS_C); // different running config

  const models = [
    { provider: "lan_box", id: "alpha.m", name: "Box Model", baseUrl: `http://127.0.0.1:${a.port}/v1` },
    { provider: "lan_box_vpn", id: "alpha.m", name: "Box Model", baseUrl: `http://127.0.0.1:${b.port}/v1` },
    { provider: "other_box", id: "alpha.m", name: "Other Box", baseUrl: `http://127.0.0.1:${c.port}/v1` },
  ];

  process.env.SLICE_OF_PI_PORT = "18890";
  process.env.SLICE_OF_PI_POLL_MS = "1000";
  process.env.SLICE_OF_PI_FLEET_KEY = FLEET_KEY; // so this suite covers the signed path, not only the unsigned one
  // a fixed tailscale view with no peers, so the suite's identity evidence comes from the mock
  // servers' /props and never from whatever fleet runs on the machine executing the suite
  stubTailscale({ Self: { HostName: "stub-host" }, Peer: {} });
  // a ceiling a human sets with /lease thinking, any is the default and session follows this session's own level
  process.env.SLICE_OF_PI_THINKING_CAP = "low";
  const { default: factory } = await import("../extension/index.ts");

  const handlers = {};
  const commands = {};
  const tools = {};
  const widgets = [];
  const notes = [];
const sent = [];
  const ctx = {
    cwd: process.cwd(),
    hasUI: true,
    mode: "tui",
    scopedModels: [],
    model: models[1], // claim through the TAILNET-ish twin first
    sessionManager: {
      getSessionId: () => `mock-id-${process.pid}`,
      getSessionName: () => "identity mock",
      getEntries: () => [],
    },
    modelRegistry: { getAll: () => models, getApiKeyAndHeaders: async () => ({ ok: false }) },
    ui: {
      notify: (msg, kind) => notes.push(String(msg)),
      setWidget: () => {},
      setStatus: (_id, s) => widgets.push(String(s)),
      select: async () => undefined,
      custom: undefined,
      theme: { fg: (_c, s) => s },
    },
  };
  const pi = {
    on: (ev, fn) => (handlers[ev] ||= []).push(fn),
    registerCommand: (n, c) => (commands[n] = c),
    registerTool: (t) => (tools[t.name] = t),
    appendEntry: () => {},
    sendMessage: (m) => sent.push(m),
    setModel: async (m) => {
      // real pi fires model_select on every setModel, including the programmatic moves the plugin makes
      // under reverting, so the mock fires it too and a reverting switch is exercised as it happens live
      const previousModel = ctx.model;
      ctx.model = m;
      for (const fn of handlers["model_select"] ?? []) await fn({ model: m, previousModel }, ctx);
    },
    exec: async () => ({ code: 1, stdout: "", stderr: "" }),
  };

  factory(pi);
  for (const fn of handlers["session_start"] ?? []) await fn({ reason: "startup" }, ctx);

  // arm the lease through the _vpn named twin, then read our own announcement
  await commands.lease.handler("set_lease on", ctx);
  await sleep(3500); // identity refresh + several ticks
  await commands.rank.handler("", ctx);

  const announcePort = Number(process.env.SLICE_OF_PI_PORT);
  const announce = await readLease(announcePort);

  // the announce publishes which build this session runs, so a mixed fleet is visible to peers
  // diagnosable without any registry
  const pkg = JSON.parse(await import("node:fs").then((fs) => fs.promises.readFile(new URL("../package.json", import.meta.url), "utf8")));
  assert.equal(announce.v, pkg.version, `announce reports the installed version (${announce.v} vs package.json ${pkg.version})`);
  assert.ok(/^\d+\.\d+\.\d+$/.test(announce.v), `semver in the announce: ${announce.v}`);

  const fleet = notes.find((n) => n.startsWith("fleet view")) ?? "";
  const bar = widgets[widgets.length - 1] ?? "";

  // dedup is derived from the servers, not their names
  assert.match(fleet, /^fleet view \(.*2 server\(s\) from live fingerprints/, `header counts live servers:\n${fleet}`);
  const serverLines = fleet.split("\n").filter((l) => /^ {2}\S+\s+(idle|busy|unreachable|error)/.test(l));
  assert.equal(serverLines.length, 2, `2 physical servers from 3 provider entries, got:\n${fleet}`);
  assert.match(fleet, /addresses folded into one slot: (lan_box·loopback \+ lan_box_vpn·loopback|lan_box_vpn·loopback \+ lan_box·loopback)/, "both addresses reported as one slot");
  assert.doesNotMatch(fleet, /other_box.*folded/, "the distinct server is not folded in");
  assert.match(bar, /\u26c1 2\/2 idle/, `the bar counts servers, not provider entries: ${bar}`);
  // the widget line as the human asked for it, our own box's state and this session's lease flag
  // not a tally of what strangers hold
  assert.match(bar, /\u29c8 idle/, `the bar shows whether the box we are on is free: ${bar}`);
  assert.match(bar, /\u2691 lan_box \u00b7 \u2699 remote/, `the filled flag is the claim and the gear is the delegation mode: ${bar}`);
  assert.doesNotMatch(bar, /remote claim/, "no claim tally in the status line");

  // the claim is self-describing, what the server runs and what we call it
  assert.ok(typeof announce.leasingFp === "string" && announce.leasingFp.includes("aaaa-model"), "claim publishes the live fingerprint of the claimed server");
  assert.equal(announce.leasingName, "lan_box_vpn/alpha.m", "claim publishes this session's own name for the server");

  // one lease identity for both addresses
  // a content hash, so it is the same id in every session's view whichever address that session uses
  assert.match(announce.leasing, /^srv-[0-9a-f]{10}\/alpha\.m$/, `lease announced under content-hash server id, got ${announce.leasing}`);

  // claiming via the other address of the same server must yield the same key
  ctx.model = models[0];
  await commands.lease.handler("set_lease off", ctx);
  await commands.lease.handler("set_lease on", ctx);
  await sleep(1500);
  const announce2 = await readLease(announcePort);
  assert.equal(announce2.leasing, announce.leasing, "LAN address and tailnet address of one server share one lease key");
  assert.ok(announce2.claimSig, "a claim we hold carries a signature");
  assert.equal(claimSigOf(FLEET_KEY, announce2), announce2.claimSig, "and it is signed over what the record itself publishes");

  // auto-release is on by default
  // the announce carries what a peer needs to judge the claim without asking us
  // when we last used the box, and how long we will hold it unused
  assert.equal(announce.leaseExpired, false, "a fresh claim is not expired");
  assert.equal(announce.leaseIdleMs, 30 * 60_000, "default idle window is 30 min");
  assert.equal(typeof announce.leaseActiveAt, "number", "announce carries the last-use timestamp peers judge by");

  // our own lease is never read as somebody else's claim
  // the announce is reachable from ourselves over loopback and our own tailnet IP
  // it must be matched on session id, not pid
  const statusSelf = await tools.fleet_status.execute("t", {}, undefined, undefined, ctx);
  assert.match(statusSelf.content[0].text, /this session claims lan_box(_vpn)?\/alpha\.m/, `own claim shown by name: ${statusSelf.content[0].text}`);
  assert.doesNotMatch(statusSelf.content[0].text, /^claimed by others: (?!none)/m, "we are not a foreign holder of our own key");

  // own-slot pass-through, a 1-slot server serving this conversation reads busy because we are generating on it
  // while our turn is in flight that busy interval is ours
  // so our own idle-by-attribution slot must be offered
  await commands.lease.handler("set_lease off", ctx);
  a.state.busy = true;
  b.state.busy = true; // same physical box, other address
  await sleep(1300);
  const idle = await tools.fleet_status.execute("t", {}, undefined, undefined, ctx);
  assert.match(idle.content[0].text, /busy .*\u2014 ours only while this session is generating/, "a busy own slot with nothing of ours in flight stays excluded");

  for (const fn of handlers["agent_start"] ?? []) await fn({}, ctx); // our turn starts
  await sleep(1300);
  const oursBusy = await tools.fleet_status.execute("t", {}, undefined, undefined, ctx);
  const ownLine = oursBusy.content[0].text.split("\n").find((l) => /^ +#\d +lan_box/.test(l));
  assert.ok(ownLine && !ownLine.includes("EXCLUDED"), `own slot passes through while our generation holds it:\n${ownLine}`);
  assert.match(ownLine, /own, queues behind your turn/, "the price of own-slot work is spelled out, not hidden");
  assert.match(oursBusy.content[0].text, /subagents: remote/, "fleet_status reports where subagents may run");

  for (const fn of handlers["agent_settled"] ?? []) await fn({ aborted: false }, ctx);
  await sleep(1300);
  const settled = await tools.fleet_status.execute("t", {}, undefined, undefined, ctx);
  assert.match(settled.content[0].text, /busy 1\/1 \u2014 ours only while this session is generating/, "once settled, a busy own slot is excluded again");
  // a model switch does not cancel an in-flight request, the old server keeps generating, so the key
  // we leave behind is published as draining and stays attributed until that server goes quiet
  for (const fn of handlers["agent_start"] ?? []) await fn({}, ctx);
  for (const fn of handlers["model_select"] ?? []) await fn({ model: models[2], previousModel: models[1] }, ctx);
  const drainingRec = await readLease(announcePort);
  assert.ok(drainingRec.draining, "the key left by a switch is published while its server generates");
  assert.equal(drainingRec.draining, drainingRec.active, "and equals the key the switched-away turn runs on");
  ctx.model = models[2]; // pi applies the selection itself
  const movedRec = await readLease(announcePort);
  assert.notEqual(movedRec.active, movedRec.draining, "the new model attributes its own server, the old one stays draining");
  a.state.busy = false;
  b.state.busy = false;
  await sleep(1600); // one poll sees the old server idle
  assert.equal((await readLease(announcePort)).draining, null, "draining ends once the server reads idle");
  ctx.model = models[1];
  for (const fn of handlers["agent_settled"] ?? []) await fn({ aborted: false }, ctx);
  // every move away from a fleet server drains its key, no turn flag or busy sample is required, since a
  // request can start and finish between polls and the flag can already be down when the event lands
  c.state.busy = true;
  await sleep(1300); // one poll must see that slot busy before the switch is judged
  for (const fn of handlers["model_select"] ?? []) await fn({ model: models[0], previousModel: models[2] }, ctx);
  assert.ok((await readLease(announcePort)).draining, "a busy old server is attributed after a switch with no turn in flight");
  ctx.model = models[0];
  c.state.busy = false;
  for (const fn of handlers["model_select"] ?? []) await fn({ model: models[1], previousModel: models[0] }, ctx);
  ctx.model = models[1];
  await sleep(1600); // one poll sees the old server idle
  assert.equal((await readLease(announcePort)).draining, null, "and that attribution ends once the server reads idle");
  // the live capture showed the miss: a named /models move runs under reverting, and attribution is not a
  // lease action, so the switch it makes must still drain the busy server it leaves behind
  // lan_box and lan_box_vpn are one identity and the poll takes the first answering address, so the whole
  // server must read busy for our current key's slot to show it
  a.state.busy = true;
  b.state.busy = true;
  await sleep(1300); // one poll sees that slot busy before the reverting move
  await commands.models.handler("other_box/alpha.m", ctx); // sets reverting, then setModel fires model_select
  const revRec = await readLease(announcePort);
  assert.ok(revRec.draining, "a switch made under reverting still attributes the busy server it leaves");
  a.state.busy = false;
  b.state.busy = false;
  await sleep(1600); // one poll sees the old server idle
  assert.equal((await readLease(announcePort)).draining, null, "and that attribution ends once the server reads idle");
  ctx.model = models[1];
  // own-slot dispatch while a lease is held
  // the child runs on the server this session is talking on, so our announcement must show that child
  // or a peer would read our own subagent as a competing holder of the key we lease
  process.env.SLICE_OF_PI_BIN = new URL("./stub-pi.sh", import.meta.url).pathname;
  await commands.lease.handler("set_lease on", ctx); // lease held on our own model

  // where children may run is a human setting, remote keeps them off this box
  // no tool parameter opens it, the child goes elsewhere or nowhere
  a.state.busy = true;
  b.state.busy = true; // 1-slot server, occupied by our own turn
  for (const fn of handlers["agent_start"] ?? []) await fn({}, ctx);
  const blocked = await tools.fleet_subagent.execute("t", { task: "dig around", model: "lan_box" }, undefined, undefined, ctx);
  assert.equal(blocked.isError, true, "this session's own box is refused while the setting is remote");
  assert.match(blocked.content[0].text, /Subagents is remote/, "the refusal says which rule applied, got: " + blocked.content[0].text);
  assert.match(blocked.content[0].text, /user sets Subagents/, "and points at who owns the decision");
  assert.equal(Number((await readLease(announcePort)).subagents), 0, "nothing was tasked");

  // a pin may be the provider/id spelling a model copies out of fleet_status, which has to find the same box
  // the bare address name finds, rather than answering that no candidate matches
  const pinned = await tools.fleet_subagent.execute("t", { task: "dig around", model: "lan_box/alpha.m" }, undefined, undefined, ctx);
  assert.equal(pinned.isError, true, "the provider/id spelling resolves to a box instead of to nothing");
  assert.match(pinned.content[0].text, /Subagents is remote/, "and the same rule refuses it as the bare name, got: " + pinned.content[0].text);

  // off means no delegation at all, both tools answer one terse line and work stays local
  await commands.lease.handler("subagents off", ctx);
  const bothTools = [
    ["fleet_subagent", () => tools.fleet_subagent.execute("t", { task: "dig around" }, undefined, undefined, ctx)],
    ["fleet_batch", () => tools.fleet_batch.execute("t", { tasks: [{ task: "one" }, { task: "two" }] }, undefined, undefined, ctx)],
  ];
  for (const [name, call] of bothTools) {
    const refused = await call();
    assert.equal(refused.isError, true, `${name} refuses while Subagents is off`);
    assert.match(refused.content[0].text, /delegation is off in this session/, `${name} says the setting is the user's, got: ${refused.content[0].text}`);
  }
  await commands.lease.handler("subagents local", ctx); // local means this box only, which is what the cases below need

  // enable it the way a human would, the /lease menu is TUI-only and this is the same flag
  // then the own server becomes a legitimate target
  await commands.lease.handler("subagents local", ctx); // the row in words

  // a leased box is never a dispatch target, including the very box this session leases, because our
  // own turn holds the only slot on a 1-slot server and a child there would queue behind us forever
  const leasedTarget = await tools.fleet_subagent.execute("t", { task: "audit something", model: "lan_box" }, undefined, undefined, ctx);
  assert.equal(leasedTarget.isError, true, "the box this session leases refuses a child while the lease is live");
  assert.match(leasedTarget.content[0].text, /never tasked/, "and the refusal says why, got: " + leasedTarget.content[0].text);

  // attribution still has to work, which it does on a box that is ours but not claimed, so the lease
  // comes off first and the own server becomes a legitimate target again
  await commands.lease.handler("set_lease off", ctx);

  // waiting for a child on this session's own box cannot work, this turn holds the only slot
  const waitedOwn = await tools.fleet_subagent.execute("t", { task: "audit something", model: "lan_box", wait: true }, undefined, undefined, ctx);
  assert.equal(waitedOwn.isError, true, "wait true on this session's own box is refused, got " + waitedOwn.content?.[0]?.text);
  assert.match(waitedOwn.content[0].text, /queues behind it/, "and the refusal explains the queue, got " + waitedOwn.content[0].text);
  // pinned to our own box, this test is about own-slot attribution
  // not about which box an unpinned dispatch prefers
  // fit preferring the roomier box is asserted in fit.test.mjs
  // detached by default, the call returns a job and the finished child reports itself later
  const dispatched = await tools.fleet_subagent.execute("t", { task: "audit something", model: "lan_box" }, undefined, undefined, ctx);
  assert.equal(dispatched.isError, false, `a detached dispatch returns a job: ${dispatched.content?.[0]?.text}`);
  assert.ok(dispatched.details?.jobId, "the call reports the job it started");
  assert.equal(dispatched.details?.detached, true, "and says the child is detached");
  // a child inherits no level from this session, so the ceiling has to reach the spawn and the answer must name it
  assert.equal(dispatched.details?.thinking, "low", "the reasoning hint is pulled down to the ceiling");
  assert.match(dispatched.content[0].text, /thinking low \(capped\)/, "and the dispatch line says it was capped, got: " + dispatched.content[0].text);
  // the announce record is rebuilt on the poll tick, so read it once the child shows up
  const readAnnounce = () => readLease(announcePort);
  const deadline = Date.now() + 12000;
  let during = await readAnnounce();
  while (!(Number(during.subagents) >= 1) && Date.now() < deadline) {
    await sleep(400);
    during = await readAnnounce();
  }
  assert.ok(Number(during.subagents) >= 1, `announcement reports the running child (subagents=${during.subagents})`);
  assert.ok(Array.isArray(during.childSids) && during.childSids.length >= 1, `child session id published so peers attribute its work to us, got ${JSON.stringify(during.childSids)}`);
  assert.match(during.childSids[0], /^pi-.*-child-/, "child id carries our lineage (own session id + child marker)");
  assert.ok(
    Array.isArray(during.childKeys) && during.childKeys.length >= 1 && during.childKeys.every((k) => k.endsWith("/alpha.m")),
    `child model keys published so the box they work on attributes their traffic, got ${JSON.stringify(during.childKeys)}`,
  );
  const followUpAt = sent.length + 1;
  const followDeadline = Date.now() + 20000;
  while (sent.length < followUpAt && Date.now() < followDeadline) await sleep(400);
  assert.ok(sent.length >= followUpAt, "the finished child arrives as a follow-up");
  assert.match(sent.at(-1).customType ?? "", /fleet-child-result/, "the follow-up carries the child result type");
  assert.match(sent.at(-1).content, /child done/, "the child's output came back on its own");
  const jobs = await tools.fleet_results.execute("t", {}, undefined, undefined, ctx);
  assert.match(jobs.content[0].text, /lan_box\//, "fleet_results names the box the child ran on, got " + jobs.content[0].text);
  const after = await readLease(announcePort);
  assert.equal(Number(after.subagents), 0, "child count released when the child exits");
  assert.deepEqual(after.childSids ?? [], [], "no stale child ids left published");
  assert.deepEqual(after.childKeys ?? [], [], "no stale child keys left published");
  // the ownslot alias is gone, subagents is the only spelling, and a stale alias must not silently work
  const aliasFrom = notes.length; // snapshot, do not clear, earlier notes are asserted later
  const beforeAlias = await tools.fleet_status.execute("t", {}, undefined, undefined, ctx);
  assert.match(beforeAlias.content[0].text, /subagents: local \u2014/, "fleet_status reports the flag before the alias attempt");
  await commands.lease.handler("ownslot off", ctx);
  assert.match(notes.slice(aliasFrom).join(" | "), /takes set_lease \| subagents/, "ownslot is refused as an unknown argument");
  const afterAlias = await tools.fleet_status.execute("t", {}, undefined, undefined, ctx);
  assert.match(afterAlias.content[0].text, /subagents: local \u2014/, "and the refusal changed nothing");
  await commands.lease.handler("subagents remote", ctx); // turn it off the only way that exists

  a.state.busy = false;
  b.state.busy = false;

  // lease gate, only local-network models may be claimed
  // a cloud or API model is a shared account and not a shared GPU
  // letting anyone claim the API model a session is talking on would lock that user out with nothing to migrate to
  const cloud = { provider: "anthropic", id: "claude-x", name: "Cloud", baseUrl: "https://api.anthropic.com/v1" };
  models.push(cloud);
  await commands.lease.handler("set_lease off", ctx); // start from a clean slate, nothing claimed
  ctx.model = cloud;
  const gateFrom = notes.length;
  await commands.lease.handler("set_lease on", ctx);
  const gateMsg = notes.slice(gateFrom).join(" | ");
  assert.match(gateMsg, /Unable to lease anthropic\/claude-x — .* is not one of our machines/, `a cloud model must not be claimable: ${gateMsg}`);
  const gateAnnounce = await readLease(announcePort);
  assert.equal(gateAnnounce.leasing, null, "a refused lease is not announced to the tailnet");
  assert.equal(ctx.model.provider, "anthropic", "refusing the lease does not move us off our model");

  // the lease follows the box this session stands on, so moving off a claimed box releases it
  // a move onto a cloud model takes no claim, it drops the one we held and announces nothing held
  // the flag stays on, so moving back onto a claimable box picks a claim up again by itself
  {
    await commands.lease.handler("set_lease off", ctx);
    ctx.model = models[0]; // lan_box, claimable
    const armFrom = notes.length;
    await commands.lease.handler("set_lease on", ctx);
    assert.match(notes.slice(armFrom).join(" | "), /now exclusively yours/, "armed on the local box");
    const fetchAnnounce = () => readLease(announcePort);
    const heldKey = (await fetchAnnounce()).leasing;
    assert.ok(heldKey && heldKey.endsWith("/alpha.m"), `the claim is published: ${heldKey}`);
    const heldStatusFrom = notes.length;
    await commands.lease.handler("status", ctx);
    assert.match(
      notes.slice(heldStatusFrom).join(" | "),
      /⚑ holding lan_box · expiration: \d+ min/,
      "status carries the flag and the claim as one merged line",
    );

    // pi applies a built-in selection itself and then fires model_select, the path that
    // used to drag the claim along onto whatever model we landed on
    for (const fn of handlers["model_select"] ?? []) await fn({ model: cloud, previousModel: models[0] }, ctx);
    ctx.model = cloud;
    await sleep(1200);
    const after = await fetchAnnounce();
    assert.equal(after.leasing, null, `moving off a claimed box must release the claim: ${after.leasing}`);
    assert.equal(after.leasingName ?? null, null, "no claim name survives the move either");
    assert.match(notes.slice(armFrom).join(" | "), /lease released/, "the move reports the release");
    const w = widgets[widgets.length - 1] ?? "";
    assert.match(w, /\u2691 off/, `nothing is held after the move: ${w}`);
    const stFrom = notes.length;
    await commands.lease.handler("status", ctx);
    assert.match(notes.slice(stFrom).join(" | "), /lease: none/, "the flag stays on with no box here to hold");

    // moving onto a claimable box takes it without being asked again
    const otherLeasable = models[2]; // other_box
    for (const fn of handlers["model_select"] ?? []) await fn({ model: otherLeasable, previousModel: cloud }, ctx);
    ctx.model = otherLeasable;
    await sleep(1200);
    const moved = await fetchAnnounce();
    assert.ok(moved.leasing && moved.leasing.endsWith("/alpha.m"), `a claimable box is claimed on arrival: ${moved.leasing}`);
    assert.notEqual(moved.leasing, heldKey, `and it is the new box, not the one we left: ${moved.leasing}`);

    await commands.lease.handler("set_lease off", ctx);
    ctx.model = cloud;
    await sleep(300);
  }

  // once released, the flag is what changes in the status line, not a tally of claims held by others
  {
    const w = widgets[widgets.length - 1] ?? "";
    assert.match(w, /\u2691 off/, `a released lease reads off: ${w}`);
  }

  // eviction, a foreign session claims the model we are talking on while we hold nothing
  // the victim must compact first, since the summary is written by the model that already has the context
  // then migrate to the next-best fitting local model
  // it must never keep generating on a model it no longer owns
  await commands.lease.handler("set_lease off", ctx);
  ctx.model = models[0]; // lan_box, currently unclaimed
  const stolenKey = announce.leasing; // srv-…/alpha.m, the key both addresses share
  const thiefRec = {
    sessionId: "pi-thief-4242",
    pid: 4242,
    hostname: "elsewhere",
    label: "thief session",
    cwd: "/tmp",
    model: stolenKey,
    leasing: stolenKey,
    leasingFp: fingerprintProps(PROPS_A), // self-describing, which server it claims
    leasingName: "lan_box/alpha.m",
    subagents: 0,
    ts: new Date().toISOString(),
    port: 18891,
  };
  // the stranger signs at read time while its claim is marked SIGNS, so a later change of claim cannot leave a stale signature behind
  const thief = await foreignAnnounce(18891, () => {
    const rec = { ...thiefRec };
    if (rec.claimSig === SIGNS) rec.claimSig = claimSigOf(FLEET_KEY, rec);
    return rec;
  });
  let compacted = 0;
  let compactInstructions = "";
  ctx.compact = (opts) => {
    compacted++;
    compactInstructions = String(opts?.customInstructions ?? "");
    setTimeout(() => opts?.onComplete?.({}), 30);
  };
  ctx.isIdle = () => true;
  // an unprovable claim moves nothing, with a fleet key set a stranger that cannot sign leaves us where we are
  thiefRec.claimSig = "00000000000000000000000000000000";
  await sleep(3500);
  assert.equal(compacted, 0, "a badly signed claim does not evict us");
  assert.equal(ctx.model.provider, "lan_box", "and we are still on the model it tried to take");
  thiefRec.claimSig = null;
  await sleep(3500);
  assert.equal(compacted, 0, "an unsigned claim does not evict us either");
  // now the same record with a signature made under the shared key, which is what a session of this fleet sends
  thiefRec.claimSig = SIGNS;
  const evictFrom = notes.length;
  await sleep(3500); // two poll ticks, discover the claim, then flee
  const evictMsgs = notes.slice(evictFrom).join(" | ");
  assert.equal(compacted, 1, "the evicted session compacts before switching models");
  assert.match(compactInstructions, /survives a switch to a different model/, "compaction is told WHY (it must survive the move)");
  // the holder is named by a tag of its session id, its host, session name and working directory stay off the screen
  assert.match(evictMsgs, /evicted from lan_box\/alpha\.m by peer [0-9a-f]{4}/, `the holder is named by tag: ${evictMsgs}`);
  for (const secret of ["elsewhere", "thief session", "/tmp", "pi-thief-4242"]) {
    assert.ok(!evictMsgs.includes(secret), `the holder's own details must not reach the notice, found ${secret}: ${evictMsgs}`);
  }
  assert.match(evictMsgs, /evicted from lan_box\/alpha\.m/, "the move is reported in names");
  assert.match(evictMsgs, /migrated to other_box\/alpha\.m/, `next-best free server picked: ${evictMsgs}`);
  assert.equal(ctx.model.provider, "other_box", `we are off the stolen model, on ${ctx.model.provider}`);
  const postAnnounce = await readLease(announcePort);
  assert.equal(postAnnounce.leasing, null, "an eviction does not quietly claim the new model for us");
  await sleep(2500);
  assert.equal(compacted, 1, "the same claim never triggers a second eviction");

  // the holder releasing is what ends the eviction pressure
  // the record is still there, so the claim disappears on the next poll
  // a crashed peer instead survives a stale grace, deliberately
  thiefRec.leasing = null;
  await sleep(1500);
  const releasedMsgs = notes.slice(evictFrom).join(" | ");
  assert.equal(compacted, 1, `releasing the claim does not send us fleeing again: ${releasedMsgs}`);

  const human = notes.filter((n) => n.includes("srv-")).concat(statusSelf.content[0].text.includes("srv-") ? ["fleet_status leaked a hash id"] : []);
  assert.equal(human.length, 0, `user-visible messages must show names, not hash ids: ${human.join(" | ")}`);
  assert.match(fleet, /lan_box|other_box/, "fleet output uses provider names");

  // claim by name, /lease set_lease with a provider/model claims it and moves this session onto it
  // the claim is set before the switch so our own guard does not bounce it
  // that is how you take a box a rival still holds
  await commands.lease.handler("set_lease off", ctx);
  ctx.model = models[0];
  await commands.lease.handler("set_lease on other_box/alpha.m", ctx);
  assert.equal(ctx.model.provider, "other_box", "the session moved onto the named model");
  const byName = await readLease(announcePort);
  assert.match(byName.leasing, /\/alpha\.m$/, `claim announced for the named model: ${byName.leasing}`);
  const nameStatus = await tools.fleet_status.execute("t", {}, undefined, undefined, ctx);
  assert.match(nameStatus.content[0].text, /this session claims other_box\/alpha\.m/, "and it is reported by name");
  await commands.lease.handler("set_lease off", ctx);
  await commands.lease.handler("set_lease on nosuch/thing", ctx);
  assert.match(notes[notes.length - 1], /no model named "nosuch\/thing"/, "an unresolvable name is refused, not guessed");
  assert.equal(notes.filter((n) => n.includes("srv-")).length, 0, "the new paths still speak in names");

  // a peer's claim under either address name blocks selection here
  const other = { provider: "lan_box", id: "alpha.m", name: "Box Model", baseUrl: `http://127.0.0.1:${a.port}/v1` };
  const prev = { provider: "other_box", id: "alpha.m", name: "Other Box", baseUrl: `http://127.0.0.1:${c.port}/v1` };
  // pi applies the selection itself then fires model_select, nothing is claimed here, so the guard must leave it alone
  ctx.model = other;
  for (const fn of handlers["model_select"] ?? []) await fn({ model: other, previousModel: prev }, ctx);
  assert.equal(ctx.model.provider, "lan_box", "unclaimed selection stands");
  thief.close();

  // auto ranking, the session ranks the fleet when it starts and again when a server comes back online
  // nobody has to ask
  // the notice says which slot is now the best free one
  const startRank = notes.find((n) => n.startsWith("slice-of-pi: fleet ranked")) ?? "";
  assert.match(startRank, /\(session start\)/, `session_start ranks the fleet: ${startRank}`);
  assert.match(startRank, /best free slot \S+  score \d+/, `the notice names the pick and its score: ${startRank}`);

  assert.equal(notes.filter((n) => n.includes("came back online")).length, 0, "nothing is 'back online' while everything is up");
  c.srv.close(); // other_box goes dark
  await sleep(2500); // a tick notices it unreachable
  assert.equal(notes.filter((n) => n.includes("came back online")).length, 0, "going dark is not coming back");
  c.srv.listen(c.port, "127.0.0.1"); // and answers again
  await sleep(3000); // the tick that sees it alive re-ranks
  const back = notes.filter((n) => n.includes("came back online")).join(" | ");
  assert.match(back, /other_box came back online/, `a host returning re-ranks: ${back}`);
  assert.match(back, /fleet ranked/, "and it is a ranking notice");
  assert.match(back, /best free slot \S+  score \d+/, `naming the best free slot: ${back}`);

  // /lease status, the flags, the claim and the ranking in one report
  await commands.lease.handler("status", ctx);
  const stt = notes[notes.length - 1];
  assert.match(stt, /lease: off/, `status reports the lease: ${stt}`);
  assert.doesNotMatch(stt, /holding /, "and reports no claim");
  assert.match(stt, /auto-release: on \u00b7 30 min idle/, "and the idle policy with its window");
  assert.match(stt, /subagents: remote —/, "and where subagents may run");
  assert.match(stt, /ranked \d\d:\d\d \(/, "and when the fleet was last ranked, and why");
  assert.doesNotMatch(stt, /srv-/, "status speaks in names, not hashes");

  // /models with a provider/model picks by name
  // claimed elsewhere is refused with the holder named and the takeover spelled out, free means selected
  thiefRec.leasing = `${serverId(PROPS_C)}/alpha.m`;
  thiefRec.leasingFp = fingerprintProps(PROPS_C); // self-describing, WHICH server
  thiefRec.leasingName = "other_box/alpha.m";
  await new Promise((r) => thief.listen(18891, "127.0.0.1", r));
  await sleep(1500);
  const pickFrom = notes.length;
  await commands.models.handler("other_box/alpha.m", ctx);
  const refused = notes.slice(pickFrom).join(" | ");
  assert.match(refused, /other_box\/alpha\.m is claimed by/, `a claimed name is refused: ${refused}`);
  assert.ok((refused.split(" | ").find((n) => n.includes("is claimed by")) ?? "").length <= 140, `the refusal stays short: ${refused}`);
  assert.match(refused, /is claimed by peer [0-9a-f]{4}/, "and the holder is named by tag");
  assert.ok(!/thief session|elsewhere/.test(refused), `and no host or session name of theirs reaches the screen: ${refused}`);
  assert.match(refused, /\/lease set_lease other_box\/alpha\.m/, "and it says how to take the box over");
  assert.equal(ctx.model.provider, "lan_box", "a refused pick does not move the session");
  thiefRec.leasing = null;
  await sleep(1500);
  await commands.models.handler("other_box/alpha.m", ctx);
  assert.equal(ctx.model.provider, "other_box", "once it is free, naming it selects it with no picker");
  await commands.models.handler("nosuch/thing", ctx);
  assert.match(notes[notes.length - 1], /no model named "nosuch\/thing"/, "an unknown name is refused, not guessed");
  thief.close();

  assert.equal(notes.filter((n) => n.includes("srv-")).length, 0, "every path still speaks in names, including the new ones");
  // a peer's raw fingerprint is model paths and quant details from their machine
  // nothing like that may reach user-visible text, however the peer publishes it
  thiefRec.leasing = `${fingerprintProps(PROPS_C)}/alpha.m`; // deliberately malformed
  thiefRec.leasingFp = fingerprintProps(PROPS_C);
  await sleep(1500);
  // a peer publishing a malformed claim key, a raw fingerprint where the server id belongs
  // must be rendered by the name it publishes
  // and its server details such as model paths, quant and tokens must never reach the screen
  ctx.model = models[0]; // stay on the unclaimed box while we probe this
  await new Promise((r) => thief.listen(18891, "127.0.0.1", r));
  thiefRec.leasing = `${fingerprintProps(PROPS_C)}/alpha.m`;
  thiefRec.leasingFp = fingerprintProps(PROPS_C);
  await sleep(2000);
  await commands.rank.handler("", ctx);
  const rankOut = notes[notes.length - 1];
  // the table names the box by host, and the peer's raw fingerprint never reaches the screen,
  // which is the whole point of the malformed claim, the machine-readable key is resolved away
  assert.match(rankOut, /other_box/, `the claimed box is shown by name:\n${rankOut}`);
  assert.ok(!rankOut.includes(fingerprintProps(PROPS_C)), "the published fingerprint stays out of the view");
  const leaky = notes.filter((n) => n.includes("/nix/store") || n.includes("IQ2_S") || n.includes("tool_call"));
  assert.equal(leaky.length, 0, `a peer's fingerprint leaked into user-visible text: ${leaky.slice(0, 2).join(" | ")}`);
  assert.match(rankOut, /EXCLUDED|excluded|other_box/, "and the claim still keys the slot it blocks");
  thiefRec.leasing = null;
  thief.close();

  // a holder we cannot argue with, a claim signed under the fleet key for the server its own fingerprint names
  // this is the state the picker must mark, since a contradicted or unsigned claim moves nothing
  const holderKey = `${serverId(PROPS_C)}/alpha.m`;
  const holderRec = {
    sessionId: "pi-holder-777",
    pid: 777,
    hostname: "elsewhere",
    label: "holder session",
    cwd: "/tmp",
    model: holderKey,
    leasing: holderKey,
    leasingFp: fingerprintProps(PROPS_C),
    leasingName: "other_box/alpha.m",
    subagents: 0,
    ts: new Date().toISOString(),
    port: 18891,
  };
  const leased = await foreignAnnounce(18891, () => ({ ...holderRec, claimSig: claimSigOf(FLEET_KEY, holderRec) }));
  await sleep(1500);

  // the picker reads as aligned columns, one identity per row, no fact stated twice, nothing dangling
  const listed = [];
  const picker = ctx.ui.select;
  ctx.ui.select = async (_t, items) => {
    listed.push(...items);
    return undefined;
  };
  await commands.models.handler("", ctx);
  ctx.ui.select = picker;
  assert.equal(listed.length, 3, `twins fold to one row, and a cloud entry keeps its own: ${JSON.stringify(listed)}`);
  for (const l of listed) {
    assert.ok(!l.includes("via"), `a row does not put reach into prose: ${l}`);
    assert.ok(!l.includes("/alpha.m"), `a row names the box once, not provider/model beside it: ${l}`);
    assert.ok(l.split("lan_box").length <= 2 && l.split("other_box").length <= 2, `the box appears once: ${l}`);
    assert.ok(!/\s$/.test(l), `and a row carries no trailing spaces: ${JSON.stringify(l)}`);
    assert.ok(!/peer [0-9a-f]{4}/.test(l), `no holder tag reaches a row: ${l}`);
  }
  // the state of a box is the last column, so a human scans one edge to see what is free
  const stateCol = listed.map((l) => l.match(/ (idle|busy )/)?.index ?? -1).filter((c) => c >= 0);
  assert.equal(stateCol.length, 2, `both fleet rows carry a state, and the cloud row carries none: ${JSON.stringify(listed)}`);
  assert.ok(stateCol.every((c) => c === stateCol[0]), `every row's state starts at the same column: ${stateCol.join(",")} in ${JSON.stringify(listed)}`);
  // ⚑ marks any leased box and ◀ the one we stand on, and a leased row still says busy or idle
  assert.match(listed[1], /⚑/, `a box leased by another session is flagged: ${listed[1]}`);
  assert.match(listed[0], /◀/, `the row we stand on is marked: ${listed[0]}`);
  assert.equal(listed.filter((l) => l.includes("⚑")).length, 1, `only the leased box is flagged: ${JSON.stringify(listed)}`);
  assert.match(listed[1], /(idle|busy )/, `and a leased row still shows its slot state: ${listed[1]}`);

  // a pin is an explicit choice of box, so a busy reading from the last poll must not be the last word,
  // and one fresh read of that server settles it, here a stale cache says busy while the box is already free
  // this box is ours, so local mode tasks it, and the pin is the provider/id spelling rather than the bare name
  await commands.lease.handler("set_lease off", ctx);
  await commands.lease.handler("subagents local", ctx);
  a.state.busy = true;
  await sleep(1300); // one poll caches that our own box is busy
  a.state.busy = false; // the box freed, and the cache has not caught up yet
  const stalePin = await tools.fleet_subagent.execute("t", { task: "dig around", model: "lan_box/alpha.m" }, undefined, undefined, ctx);
  assert.equal(stalePin.isError, false, `a fresh read clears the stale busy reading, got: ${stalePin.content?.[0]?.text}`);
  assert.ok(stalePin.details?.jobId, "and the child started on the box that was pinned");

  leased.close();
  a.srv.close();
  b.srv.close();
  c.srv.close();
  console.log("identity.test.mjs: all assertions passed (live-derived dedup, shared lease key, name rendering, aligned picker rows)");
  process.exit(0);
}

main().catch((e) => {
  console.error("FAIL:", e.message);
  process.exit(1);
});

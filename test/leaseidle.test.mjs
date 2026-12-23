// integration test for auto-release of an exclusive lease
// an idle session's agent cannot flip a flag since no turn is running to notice, so release comes from the poll timer and independently from every peer judging the published timestamp
// this run uses a tiny window through SLICE_OF_PI_LEASE_IDLE_MS and checks the whole loop
// claim, idle past the window, released as no claim so others are free, someone moves in, we are not chased off a box nothing of ours runs on, we use it again, re-claimed, and they are pushed out
// auto-release off means held indefinitely, with no window published to peers
// run with node --experimental-strip-types test/leaseidle.test.mjs
import http from "node:http";
import assert from "node:assert/strict";
import { claimRespected, fingerprintProps } from "../extension/scoring.ts";
import { FLEET_BODY_MAX, fleetText, loadConfig } from "../extension/index.ts";
import { foreignAnnounce, sleep } from "./harness.mjs";


const PROPS = {
  model_path: "/nix/store/idle-model/x.gguf",
  model_alias: "idle-m",
  total_slots: 1,
  default_generation_settings: { n_ctx: 32768 },
};
const FP = fingerprintProps(PROPS);

function mockServer(props) {
  return new Promise((resolveP) => {
    const srv = http.createServer((req, res) => {
      if (req.url === "/props") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(props));
      } else if (req.url === "/slots") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify([{ id: 0, n_ctx: 1, is_processing: false, speculative: false }]));
      } else res.writeHead(404).end();
    });
    srv.listen(0, "127.0.0.1", () => resolveP({ srv, port: srv.address().port }));
  });
}


async function main() {
  // a bad config value falls back instead of spinning the poll loop at the 1 ms floor or holding a lease forever
  for (const k of ["POLL_MS", "LEASE_IDLE_MS", "PORT"]) delete process.env[`SLICE_OF_PI_${k}`];
  process.env.SLICE_OF_PI_POLL_MS = "abc";
  process.env.SLICE_OF_PI_LEASE_IDLE_MS = "abc";
  process.env.SLICE_OF_PI_PORT = "9";
  const bad = loadConfig();
  assert.equal(bad.pollMs, 5000, `a non-numeric poll interval falls back to the default instead of firing at the 1 ms floor: ${bad.pollMs}`);
  assert.equal(bad.portBase, 1024, `a port under 1024 is clamped up: ${bad.portBase}`);
  assert.ok(Number.isFinite(bad.leaseIdleMs) && bad.leaseIdleMs > 0, `a non-numeric idle window is still a window: ${bad.leaseIdleMs}`);
  const fresh = Date.now();
  assert.ok(fresh - fresh < bad.leaseIdleMs, "a fresh lease sits inside its own window, so the release check can fire");
  for (const k of ["POLL_MS", "LEASE_IDLE_MS", "PORT"]) delete process.env[`SLICE_OF_PI_${k}`];

  // a fleet reply is capped as it streams, so a host that sends a fat body cannot fill our memory
  // a plain server reply is chunked and carries no length, so the cap has to count bytes as they arrive
  const fat = http.createServer((_q, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.write("[".padEnd(FLEET_BODY_MAX + 4096, "1"));
    res.end();
  });
  await new Promise((r) => fat.listen(0, "127.0.0.1", r));
  const fatUrl = `http://127.0.0.1:${fat.address().port}/lease`;
  assert.equal(await fleetText(await fetch(fatUrl)), null, `a body over the ${FLEET_BODY_MAX} byte cap is refused`);
  fat.close();
  const thin = http.createServer((_q, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"pid":7,"sessionId":"thin"}');
  });
  await new Promise((r) => thin.listen(0, "127.0.0.1", r));
  const thinUrl = `http://127.0.0.1:${thin.address().port}/lease`;
  assert.match(String(await fleetText(await fetch(thinUrl))), /"sessionId":"thin"/, "a normal fleet reply is read whole");
  thin.close();

  const box = await mockServer(PROPS);
  const models = [{ provider: "lan_box", id: "alpha.m", name: "Box", baseUrl: `http://127.0.0.1:${box.port}/v1` }];
  const idleMs = 1200;
  process.env.SLICE_OF_PI_PORT = "18940";
  process.env.SLICE_OF_PI_POLL_MS = "400";
  process.env.SLICE_OF_PI_LEASE_IDLE_MS = String(idleMs);
  const { default: factory } = await import("../extension/index.ts");

  const handlers = {};
  const commands = {};
  const tools = {};
  const widgets = [];
  const notes = [];
  let compacted = 0;
  const ctx = {
    cwd: process.cwd(),
    hasUI: true,
    mode: "tui",
    scopedModels: [],
    model: models[0],
    sessionManager: {
      getSessionId: () => `idle-host-${process.pid}`,
      getSessionName: () => "idle mock",
      getEntries: () => [],
    },
    modelRegistry: { getAll: () => models, getApiKeyAndHeaders: async () => ({ ok: false }) },
    ui: {
      notify: (msg, _kind) => notes.push(String(msg)),
      setStatus: (_id, s) => widgets.push(String(s)),
      select: async () => undefined,
      custom: undefined,
      theme: { fg: (_c, s) => s },
    },
  };
  const pi = {
      on: (ev, fn) => {
        if (!handlers[ev]) handlers[ev] = [];
        handlers[ev].push(fn);
      },
    registerCommand: (n, c) => (commands[n] = c),
    registerTool: (t) => (tools[t.name] = t),
    appendEntry: () => {},
    sendMessage: (_msg, opts) => {
      if (opts?.customType === "compact") compacted++;
    },
    setModel: async (m) => {
      ctx.model = m;
    },
    exec: async () => ({ code: 1, stdout: "", stderr: "" }),
  };

  factory(pi);
  for (const fn of handlers["session_start"] ?? []) await fn({ reason: "startup" }, ctx);

  const url = `http://127.0.0.1:${process.env.SLICE_OF_PI_PORT}/lease`;
  const read = async () => await (await fetch(url)).json();
  const since = (from) => notes.slice(from).join(" | ");

  // claim
  const n0 = notes.length;
  await commands.lease.handler("set_lease on", ctx);
  assert.match(since(n0), /auto-release: on · 1s idle/, "arming a lease states the idle window it will hold for");
  await sleep(900);
  const a = await read();
  const key = a.leasing;
  assert.match(key, /^srv-[0-9a-f]{10}\/alpha\.m$/, `claimed: ${a.leasing}`);
  assert.equal(a.leaseExpired, false, "fresh claim is not expired");
  assert.equal(a.leaseIdleMs, idleMs, "the holder publishes the window peers must judge by");
  assert.equal(typeof a.leaseActiveAt, "number", "the holder publishes WHEN it last used the box");

  // idle past the window
  const n1 = notes.length;
  await sleep(idleMs + 1400);
  const b = await read();
  assert.equal(b.leasing, null, "an unused lease is announced as NO claim — the box is open to everyone");
  assert.equal(b.leaseExpired, true, "the session still knows which box it had, so using it again re-claims it");
  assert.equal(ctx.model.provider, "lan_box", "an idle session is not churned off the model it merely lent out");
  assert.equal(compacted, 0, "nothing of ours was running, so nothing had to be compacted");
  assert.match(since(n1), /auto-released lan_box\/alpha\.m after \d+s unused/, "the human is told, in names not hashes");
  assert.match(widgets[widgets.length - 1] ?? "", /\u2691 [^·]+ lent \u00b7 \u2690/, `the bar shows the lent-out state: ${widgets[widgets.length - 1]}`);

  // the peer-side rule, judged from a record shaped exactly like the wire one
  // this half does not need the holder to cooperate at all
  // a holder that is asleep, crashed or an older build never releases, and its stale timestamp is what other sessions bypass
  assert.equal(
    claimRespected(key, {
      leaseExpired: false,
      leaseIdleMs: idleMs,
      leaseActiveAt: Date.now() - idleMs - 60_000,
      holderNow: Date.now(),
      lastSeen: Date.now(),
      now: Date.now(),
    }),
    false,
    "a stale claim from a holder that never released is not respected by peers",
  );
  assert.equal(
    claimRespected(key, { leaseExpired: false, leaseIdleMs: null, leaseActiveAt: Date.now() - 3 * 3600_000, holderNow: Date.now(), lastSeen: Date.now(), now: Date.now() }),
    true,
    "a holder that turned auto-release OFF is respected indefinitely",
  );
  // clock skew between machines is removed, so it cannot stretch or shrink a window
  const sig = (skew) => ({ leaseExpired: false, leaseIdleMs: idleMs, leaseActiveAt: Date.now() - idleMs - 60_000, holderNow: Date.now() + skew, lastSeen: Date.now(), now: Date.now() });
  assert.equal(claimRespected(key, sig(0)), false, "no skew: stale");
  assert.equal(claimRespected(key, sig(120_000)), false, "a holder 2 min ahead cannot extend its window by lying about its clock");
  assert.equal(claimRespected(key, sig(-60_000)), true, "a holder behind our clock really did use the box more recently than its timestamp suggests");

  // someone moves in while it is lent out
  const thiefRec = () => ({
    sessionId: "thief-session",
    pid: 99,
    hostname: "elsewhere",
    label: "thief",
    cwd: "/tmp",
    model: "alpha.m",
    leasing: key,
    leasingFp: FP,
    leasingName: "lan_box/alpha.m",
    leaseActiveAt: Date.now(), // actively using it
    leaseIdleMs: null, // holds until released
    leaseExpired: false,
    childSids: [],
    subagents: 0,
    ts: new Date().toISOString(),
  });
  const thief = await foreignAnnounce(Number(process.env.SLICE_OF_PI_PORT) + 1, thiefRec);
  await sleep(1500);
  assert.equal(compacted, 0, "we do not flee a box nothing of ours is running on");
  assert.equal(ctx.model.provider, "lan_box", "we stay put on the model we lent out");
  const st = await tools.fleet_status.execute("t", {}, undefined, undefined, ctx);
  assert.match(st.content[0].text, /claimed by others: lan_box\/alpha\.m \u00b7 peer [0-9a-f]{4}/, "their live claim on our released box is visible to us, by tag");
  assert.match(st.content[0].text, /EXCLUDED: claimed by peer [0-9a-f]{4}/, "and that slot is excluded as a subagent target while they hold it");
  assert.ok(!/elsewhere|thief/.test(st.content[0].text), "and no host or session name of theirs reaches the screen");
  assert.match(st.content[0].text, /idle-released lan_box\/alpha\.m/, "and our own released lease is not reported as a claim");

  // using it again re-claims it, inside the turn that uses it and not at the end of a slow poll pass
  const n3 = notes.length;
  for (const fn of handlers["agent_start"] ?? []) await fn({}, ctx); // a turn on the claimed model
  const c = await read();
  assert.equal(c.leasing, key, "using the box takes the claim back at once");
  assert.equal(c.leaseExpired, false, "and it is exclusive again");
  const reclaimMsg = since(n3);
  assert.match(reclaimMsg, /re-claiming it from peer [0-9a-f]{4}/, `re-claim names the holder being pushed out by tag: ${reclaimMsg}`);
  assert.ok(!/elsewhere|thief/.test(reclaimMsg), `and no host or session name of theirs reaches the screen: ${reclaimMsg}`);
  assert.match(reclaimMsg, /compact, then migrate/, "and states what happens to them — eviction, same as any other claim");
  assert.equal(ctx.model.provider, "lan_box", "we keep the box; they are the ones who move");

  // auto-release off means hold it
  // claiming over a live rival is the human choosing exclusivity, it succeeds and names who is pushed out
  await commands.lease.handler("set_lease off", ctx);
  const n4 = notes.length;
  await commands.lease.handler("set_lease on", ctx); // freshly claimed, over their claim
  assert.match(since(n4), /Currently on it: peer [0-9a-f]{4}/, "claiming over a rival names who is on it by tag instead of refusing");
  assert.match(since(n4), /being pushed out/, "and says who moves");
  assert.ok(!/elsewhere|thief/.test(since(n4)), `and no host or session name of theirs reaches the screen: ${since(n4)}`);
  assert.equal((await read()).leasing, key, "and the claim is ours again");
  await commands.lease.handler("autolease off", ctx);
  assert.match(since(n4), /auto-release off/, "the human can turn the policy off per session");
  await sleep(idleMs + 1400);
  const d = await read();
  assert.equal(d.leasing, key, "with auto-release off the lease is held however long the session is away");
  assert.equal(d.leaseExpired, false, "and it never reports itself as released");
  assert.equal(d.leaseIdleMs, null, "no window is published, so peers hold the claim indefinitely too");

  // the offered intervals are the configurable ones
  await commands.lease.handler("autolease 15", ctx);
  assert.match(since(n4), /auto-release window is now 15 min/, "a bare number picks the interval");
  await commands.lease.handler("autolease status", ctx);
  assert.match(since(n4), /auto-release OFF/, "status reports the current policy");
  const n5 = notes.length;
  await commands.lease.handler("autolease on", ctx);
  assert.match(since(n5), /auto-release on · 15 min idle/, "and turning it back on states the window");

  // one poll pass at a time, a port that answers late must not start a second pass on top of the first
  // the loopback sweep covers base..base+9 with a 900 ms probe timeout, so this port stalls every pass it is hit on
  const slowPort = Number(process.env.SLICE_OF_PI_PORT) + 2; // right after the thief announcer, the local sweep stops at the first refused port
  let slowHits = 0;
  const slowPeer = http.createServer((_q, res) => {
    slowHits++;
    setTimeout(() => {
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"nope":1}');
    }, 1200);
  });
  await new Promise((r) => slowPeer.listen(slowPort, "127.0.0.1", r));
  await sleep(3000);
  slowPeer.close();
  assert.ok(slowHits >= 1, `the slow port sits inside the loopback sweep, got ${slowHits} hits`);
  assert.ok(slowHits <= 4, `a pass in flight blocks the next instead of firing every 400 ms, got ${slowHits} hits in 3 s`);

  thief.close();
  box.srv.close();
  console.log("leaseidle.test.mjs: all assertions passed (idle-release, peer-side bypass, re-claim, hold-forever)");
  // the loaded extension holds its announce server and poll timer
  // suites that load it exit explicitly rather than waiting for handles that outlive the test
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

// integration test for where a session lands and what it may claim
// fit, an evicted conversation lands on the closest-matching and roomiest box, not on whatever sorts first alphabetically
// idle, an idle worse-fit box beats a perfect-fit busy box
// scope, a session may only lease a box it reaches on the local network
// mock llama.cpp servers stand in for the fleet on loopback and, when this host has one, on its own tailscale address, so the VPN-only case is tested with real addresses
// run with node --experimental-strip-types test/fit.test.mjs
import http from "node:http";
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { fingerprintProps } from "../extension/scoring.ts";
import { foreignAnnounce, readLease, sleep } from "./harness.mjs";

// the dual-homed mock runs on this host, its group anchors to this host's tailscale label and the server port
const tsSelf = (() => {
  try {
    const st = JSON.parse(execSync("tailscale status --json", { encoding: "utf8" }));
    return String(st?.Self?.HostName ?? st?.Self?.DNSName?.split(".")?.[0] ?? "").toLowerCase();
  } catch {
    return "";
  }
})();
const serverId = (props, label = "", port = "") => {
  const input = label ? `ts:${label}:${port}` : fingerprintProps(props);
  return `srv-${createHash("sha1").update(input).digest("hex").slice(0, 10)}`;
};

const FILE = "/nix/store/aaa-box-a-model-iq3ks/Model-Alpha-IQ3KS-00001-of-00003.gguf";
const base = { model_alias: "model-alpha", model_ftype: "IQ2_S - 2.5 bpw", total_slots: 1, bos_token: "<tool_call>", eos_token: "" };
const PROPS_SMALL = { ...base, model_path: FILE, default_generation_settings: { n_ctx: 32768 } };
const PROPS_MID = { ...base, model_path: FILE, default_generation_settings: { n_ctx: 131072 } };
const PROPS_BIG = { ...base, model_path: FILE, default_generation_settings: { n_ctx: 262144 } };
const PROPS_TERNARY = {
  ...base,
  model_ftype: null,
  model_alias: "model-alpha-box-b-model-b",
  model_path: "/nix/store/bbb-vpn1/models/Alpha-B/Alpha-B-TQ2_0.gguf",
  default_generation_settings: { n_ctx: 131072 },
};
const PROPS_VPN = { ...base, model_path: "/nix/store/ccc-other/Gamma-Instruct-8B-Q4_K_M.gguf", default_generation_settings: { n_ctx: 131072 } };
// the dual-homed box serves a different model, so it cannot fold into bbb_big's identity
// and it must not win a fit comparison it is not meant to be in
const PROPS_DUAL = { ...base, model_path: "/nix/store/ddd/Delta-MoE-8x7B-Q4_K_M.gguf", default_generation_settings: { n_ctx: 65536 } };

// one process on several addresses, bound to 0.0.0.0 so loopback and the tailscale address hit the same server
// exactly what a real box looks like
function mockServer(props, host = "127.0.0.1") {
  const state = { busy: false };
  return new Promise((resolveP) => {
    const srv = http.createServer((req, res) => {
      if (req.url === "/props") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(props));
      } else if (req.url === "/slots") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify([{ id: 0, n_ctx: props.default_generation_settings.n_ctx, is_processing: state.busy, speculative: false }]));
      } else res.writeHead(404).end();
    });
    srv.listen(0, host, () => resolveP({ srv, port: srv.address().port, state }));
  });
}


async function main() {
  const small = await mockServer(PROPS_SMALL);
  const mid = await mockServer(PROPS_MID);
  const big = await mockServer(PROPS_BIG);
  const ternary = await mockServer(PROPS_TERNARY);

  // this machine's tailscale address, if it has one
  let tsIp = "";
  try {
    tsIp = execSync("tailscale ip -4", { encoding: "utf8" }).trim().split("\n")[0] ?? "";
  } catch {
    /* no tailscale here */
  }
  // one server with two faces, loopback and tailnet, only when a tailnet exists here
  const dual = tsIp ? await mockServer(PROPS_DUAL, "0.0.0.0") : null;
  const vpnOnly = tsIp ? await mockServer(PROPS_VPN, "0.0.0.0") : null;

  const models = [
    // deliberately alphabetical, an idle 32k box that sorts first must not win
    { provider: "aaa_small", id: "alpha.m", name: "Alpha", baseUrl: `http://127.0.0.1:${small.port}/v1` },
    { provider: "bbb_big", id: "alpha.m", name: "Alpha", baseUrl: `http://127.0.0.1:${big.port}/v1` },
    { provider: "mid_home", id: "alpha.m", name: "Alpha", baseUrl: `http://127.0.0.1:${mid.port}/v1` },
    { provider: "ternary_box", id: "box-b.m", name: "Gyro", baseUrl: `http://127.0.0.1:${ternary.port}/v1` },
  ];
  if (dual && vpnOnly && tsIp) {
    models.push({ provider: "dual_local", id: "alpha.m", name: "Alpha", baseUrl: `http://127.0.0.1:${dual.port}/v1` });
    models.push({ provider: "dual_vpn", id: "alpha.m", name: "Alpha", baseUrl: `http://${tsIp}:${dual.port}/v1` });
    models.push({ provider: "vpn_only", id: "llama.m", name: "Llama", baseUrl: `http://${tsIp}:${vpnOnly.port}/v1` });
  }

  process.env.SLICE_OF_PI_PORT = "18920";
  process.env.SLICE_OF_PI_POLL_MS = "1000";
  delete process.env.SLICE_OF_PI_ALLOW_TAILNET_LEASE;
  const { default: factory } = await import("../extension/index.ts");

  const handlers = {};
  const commands = {};
  const notes = [];
  const widgets = [];
  let compacted = 0;
  const ctx = {
    cwd: process.cwd(),
    hasUI: true,
    mode: "tui",
    scopedModels: [],
    model: models[2], // mid_home, the box a thief is about to take
    sessionManager: { getSessionId: () => `fit-mock-${process.pid}`, getSessionName: () => "fit mock", getEntries: () => [] },
    modelRegistry: { getAll: () => models, getApiKeyAndHeaders: async () => ({ ok: false }) },
    compact: (opts) => {
      compacted++;
      setTimeout(() => opts?.onComplete?.({}), 20);
    },
    isIdle: () => true,
    ui: {
      notify: (m) => notes.push(String(m)),
      setStatus: (_id, s) => widgets.push(String(s)),
      select: async () => undefined,
      custom: undefined,
      theme: { fg: (_c, s) => s },
    },
  };
  const tools = {};
  const pi = {
    on: (ev, fn) => (handlers[ev] ||= []).push(fn),
    registerCommand: (n, c) => (commands[n] = c),
    registerTool: (t) => (tools[t.name] = t),
    appendEntry: () => {},
    sendMessage: () => {},
    setModel: async (m) => {
      ctx.model = m;
    },
    exec: async () => ({ code: 1, stdout: "", stderr: "" }),
  };
  factory(pi);
  for (const fn of handlers["session_start"] ?? []) await fn({ reason: "startup" }, ctx);
  await sleep(2500); // identity + slots populated

  const announce = () => readLease(Number(process.env.SLICE_OF_PI_PORT));

  // where a claim is announced from, one port reused
  // peers sweep the announce range and stop at the first refused port since ports bind in order, so a hole would hide the next holder
  // closes are awaited for the same reason, a fresh holder on a stale hole is a test artefact
  const THIEF_PORT = Number(process.env.SLICE_OF_PI_PORT) + 1;
  const closeSrv = (srv) => new Promise((r) => srv.close(() => r()));
  const thief = (leasing, who) => {
    const port = THIEF_PORT;
    const rec = {
      sessionId: who,
      pid: 700 + who.length,
      hostname: "elsewhere",
      label: `thief ${who}`,
      cwd: "/tmp",
      model: leasing,
      leasing,
      leasingFp: fingerprintProps(PROPS_MID),
      leasingName: "mid_home/alpha.m",
      subagents: 0,
      ts: new Date().toISOString(),
      port,
    };
    return foreignAnnounce(port, () => rec);
  };

  // 1, fit, evicted off the 131k box
  // three free landing spots, an idle 32k box that sorts first, an idle 262k box on the same weights, and a ternary-quant box
  // the roomy same-weights box must win
  const midKey = `${serverId(PROPS_MID)}/alpha.m`;
  let srv = await thief(midKey, "pi-thief-one");
  const evictFrom = notes.length;
  await sleep(3500);
  const evicted = notes.slice(evictFrom).join(" | ");
  assert.equal(compacted, 1, "the evicted session compacts before moving");
  assert.equal(ctx.model.provider, "bbb_big", `landed on the roomier same-weights box, not the alphabetically first 32k one (model ${ctx.model.provider}; msgs: ${evicted})`);
  assert.match(evicted, /migrated to bbb_big\/alpha\.m/, "the move is reported by name");
  assert.match(evicted, /fit \d/, "and says WHY in fit terms");
  assert.match(evicted, /ctx 256k/, "the report names the window it chose for");
  assert.match(evicted, /same 10\/10/, "and that it serves the same weights");
  assert.ok(/fit (\d(?:\.\d)?)/.exec(evicted)[1] !== "10.0", "fit is not saturated — a local box does not score 10/10 for reasons of distance alone");
  await closeSrv(srv);

  // 2, idle beats fit, the perfect box is busy so we land on the worse-fit idle one
  // availability is a gate, fit only orders what is available
  ctx.model = models[2]; // back on mid_home
  big.state.busy = true; // bbb_big occupied by someone else's turn
  await sleep(1500);
  compacted = 0;
  srv = await thief(midKey, "pi-thief-two");
  const evict2 = notes.length;
  await sleep(3500);
  const evicted2 = notes.slice(evict2).join(" | ");
  assert.equal(ctx.model.provider, "aaa_small", `a worse-fit IDLE box beats a perfect-fit BUSY one (model ${ctx.model.provider}; msgs: ${evicted2})`);
  assert.match(evicted2, /migrated to aaa_small\/alpha\.m/, "and the report says so");
  await closeSrv(srv);
  big.state.busy = false;

  // 3, scope, a box reachable only over the tailnet is not leasable from here
  // while the tailnet face of a box we also reach on the LAN is
  if (tsIp && dual && vpnOnly) {
    await commands.lease.handler("set_lease off", ctx);
    ctx.model = models.find((m) => m.provider === "vpn_only");
    const gateFrom = notes.length;
    await commands.lease.handler("set_lease on", ctx);
    const gateMsg = notes.slice(gateFrom).join(" | ");
    assert.match(gateMsg, /Not leasing vpn_only\/llama\.m — this session reaches it over the VPN only/, `a VPN-only box cannot be claimed: ${gateMsg}`);
    // it must not claim the model is unreachable, since this session is running on it over the tailnet
    // saying not found or not reachable reads like a broken box
    assert.doesNotMatch(gateMsg, /not found|not reachable|unreachable|local network/, `the refusal must not imply a broken box: ${gateMsg}`);
    // a refusal is one short line
    // the per-box reason belongs in /rank which marks the row, and the message itself must not lecture
    const refusal = gateMsg.split(" | ").find((n) => n.includes("Unable to lease")) ?? "";
    assert.doesNotMatch(refusal, /\n/, `the refusal is a single line: ${JSON.stringify(refusal)}`);
    assert.ok(refusal.length <= 90, `the refusal stays short (${refusal.length} chars): ${refusal}`);
    assert.equal((await announce()).leasing, null, "a refused lease is not announced");

    // the same machine reached on the LAN stays leasable through its VPN entry
    ctx.model = models.find((m) => m.provider === "dual_vpn");
    const okFrom = notes.length;
    await commands.lease.handler("set_lease on", ctx);
    const okMsg = notes.slice(okFrom).join(" | ");
    assert.doesNotMatch(okMsg, /Unable to lease/, `the tailnet face of a locally reachable box is leasable: ${okMsg}`);
    const ann = await announce();
    assert.equal(ann.leasing, serverId(PROPS_DUAL, tsSelf, String(dual.port)) + "/alpha.m", "and the claim lands on the identity both faces of the box share");
    await commands.lease.handler("set_lease off", ctx);

    // a claim never follows a move onto a box this session cannot claim
    // arming on a LAN-reachable box and then switching to a VPN-only model used to
    // re-point the claim at that model, which is precisely what the lease scope forbids
    {
      await commands.lease.handler("set_lease off", ctx);
      const localFace = models.find((m) => m.provider === "dual_local");
      ctx.model = localFace;
      const armFrom = notes.length;
      await commands.lease.handler("set_lease on", ctx);
      assert.match(notes.slice(armFrom).join(" | "), /now exclusively yours/, "armed through the LAN face");
      const heldKey = (await announce()).leasing;
      assert.equal(heldKey, serverId(PROPS_DUAL, tsSelf, String(dual.port)) + "/alpha.m", "the claim is published for the identity both faces of the box share");

      // pi applies a built-in selection itself and then fires model_select, the path that
      // used to drag the claim along onto the VPN-only box
      const vpnEntry = models.find((m) => m.provider === "vpn_only");
      for (const fn of handlers["model_select"] ?? []) await fn({ model: vpnEntry, previousModel: localFace }, ctx);
      ctx.model = vpnEntry;
      await sleep(1500);
      const afterLease = (await announce()).leasing;
      assert.equal(afterLease, null, `moving onto a VPN-only box must release the claim, not move it: ${afterLease}`);
      assert.match(notes.slice(armFrom).join(" | "), /lease released/, "the move reports the release");
      const w = widgets[widgets.length - 1] ?? "";
      assert.match(w, /\u2691 off/, `nothing is held after the move: ${w}`);

      // a move onto another claimable box does carry the claim, that is the intended semantics
      const otherLeasable = models.find((m) => m.provider === "bbb_big");
      for (const fn of handlers["model_select"] ?? []) await fn({ model: otherLeasable, previousModel: vpnEntry }, ctx);
      ctx.model = otherLeasable;
      await sleep(1500);
      assert.equal(
        (await announce()).leasing,
        `${serverId(PROPS_BIG)}/alpha.m`,
        "a claimable target does take the claim",
      );
      await commands.lease.handler("set_lease off", ctx);
      ctx.model = models[2];
    }

    // the menu greys the lease row out for a model that is not on the local network
    // no enabled or disabled to press, the row reads dim not available and carries no values
    // the real SettingsList needs pi's theme initialized, which the TUI does at startup
    // without it getSettingsListTheme throws
    initTheme();
    let menuOut = "";
    let menuInput = null;
    ctx.ui.custom = (factory) => {
      const tui = { requestRender: () => {} };
      const th = { fg: (c, str) => `[${c}]${str}[/]`, bold: (str) => `*${str}*` };
      const comp = factory(tui, th, {}, () => {});
      menuOut = comp.render(120).join("\n");
      menuInput = (data) => comp.handleInput(data);
      return Promise.resolve(undefined);
    };
    ctx.model = models.find((m) => m.provider === "vpn_only");
    await commands.lease.handler("", ctx);
    assert.match(menuOut, /slice-of-pi · lease: off/, `menu header reads the merged lease line: ${menuOut.split("\n")[0]}`);
    const subRow = menuOut.split("\n").find((l) => l.includes("Subagents")) ?? "";
    assert.match(subRow, /remote/, `the subagents row reads in words: ${subRow}`);
    assert.doesNotMatch(subRow, /enabled|disabled/, `and not in flag words: ${subRow}`);
    const leaseRow = menuOut.split("\n").find((l) => l.includes("Lease model")) ?? "";
    assert.match(leaseRow, /\[dim\][^\n]*not available/, `the lease row is greyed out, not toggled: ${leaseRow}`);
    assert.doesNotMatch(leaseRow, /enabled|disabled/, `an unleaseable row offers no values to cycle: ${leaseRow}`);
    // the label stays normal, nothing is wrong with the box since we are talking to it
    // only the value is muted, and it says what is missing
    assert.doesNotMatch(leaseRow, /\[dim\]Lease model/, `the row label is not greyed out: ${leaseRow}`);
    // and the menu carries no explanation of the rule
    // not available is the whole message, the README and /rank cover the why
    assert.doesNotMatch(menuOut, /LAN|local network|evict|\/models /, `the menu preaches: ${menuOut}`);
    assert.ok(menuOut.split("\n").filter((l) => l.includes("not available")).length === 1, "the row is one line, nothing under it");
    // pressing space on it must be inert, no claim and no announcement
    const before = (await announce()).leasing;
    try {
      menuInput(" ");
      menuInput(" ");
    } catch {
      // keybindings may be unavailable headless, rendering is the assertion
    }
    assert.equal((await announce()).leasing, before, "space on a greyed row changes nothing");

    // a locally reachable box gets the normal enabled or disabled row back
    ctx.model = models.find((m) => m.provider === "aaa_small");
    await commands.lease.handler("", ctx);
    const okRow = menuOut.split("\n").find((l) => l.includes("Lease model")) ?? "";
    assert.match(okRow, /disabled|enabled/, `a local model is leasable, so the row is live: ${okRow}`);
    assert.doesNotMatch(okRow, /not available/, "and is not greyed out");
    ctx.ui.custom = undefined;

    // /rank shows the scope, in names
    await commands.rank.handler("", ctx);
    const view = notes[notes.length - 1];
    assert.match(view, /vpn_only[^\n]*\n\s*tailnet only \u2014 not leasable/, `/rank marks the VPN-only box as unleaseable:\n${view}`);
    assert.match(view, /ctx 256k|ctx 131k/, "/rank shows the window each box is running");

    // and the escape hatch still works for whoever needs it
    process.env.SLICE_OF_PI_ALLOW_TAILNET_LEASE = "1";
    ctx.model = models.find((m) => m.provider === "vpn_only");
    const overFrom = notes.length;
    await commands.lease.handler("set_lease on", ctx);
    assert.doesNotMatch(notes.slice(overFrom).join(" | "), /Unable to lease/, "SLICE_OF_PI_ALLOW_TAILNET_LEASE=1 overrides the gate");
    process.env.SLICE_OF_PI_ALLOW_TAILNET_LEASE = "";
    await commands.lease.handler("set_lease off", ctx);
  } else {
    console.log("(no tailscale address on this host — the VPN-only scope checks were skipped)");
  }

  // 4, no hash ids in user-visible text, even with fit details added
  const leaked = notes.filter((n) => n.includes("srv-") || n.includes("/nix/store"));
  assert.equal(leaked.length, 0, `user-visible text leaked internals: ${leaked.slice(0, 2).join(" | ")}`);

  for (const s of [small, mid, big, ternary, dual, vpnOnly]) s?.srv.close();
  console.log("fit.test.mjs: all assertions passed (fit-based landing, idle-beats-fit, VPN-only lease scope)");
  process.exit(0);
}

main().catch((e) => {
  console.error("FAIL:", e.message);
  process.exit(1);
});

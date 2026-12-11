// peer-to-peer smoke test, two mock pi sessions in separate node processes must see each other's /lease announcements and enforce claims against each other
// they are reached over loopback and the tailscale addresses
// child mode is spawned automatically, children print NOTIFY, SET and READY lines that the parent asserts on
// port base 18790 keeps the real 8790 untouched
// run with node test/smoke.mjs

import { spawn } from "node:child_process";

const BASE = 18790;
const SPAN = 10;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// child

async function child(name) {
  process.env.SLICE_OF_PI_PORT = String(BASE);
  process.env.SLICE_OF_PI_POLL_MS = "1200";
  const { default: factory } = await import("../extension/index.ts");

  const handlers = {};
  const commands = {};
  // two models on one box, /lease set_lease with a provider/model resolves through the registry
  const models = [
    { provider: "testprov", id: "m1", name: "Model A", baseUrl: "http://127.0.0.1:9/v1" },
    { provider: "testprov", id: "m2", name: "Model B", baseUrl: "http://127.0.0.1:9/v1" },
  ];

  const ctx = {
    cwd: process.cwd(),
    hasUI: true,
    mode: "tui", // /lease and /lease guard on TUI mode
    scopedModels: [],
    model: models[name === "A" ? 0 : 1],
    sessionManager: {
      getSessionId: () => `mock-${name}-${process.pid}`,
      getSessionName: () => `mock session ${name}`,
      getEntries: () => [],
    },
    modelRegistry: { getAll: () => models, getApiKeyAndHeaders: async () => ({ ok: false }) },
    ui: {
      notify: (msg, kind) => console.log(`NOTIFY[${kind ?? "info"}]: ${msg}`),
      setWidget: () => {},
      setStatus: () => {},
      select: async () => undefined,
      theme: { fg: (_c, s) => s },
    },
  };
  const pi = {
    on: (ev, fn) => (handlers[ev] ||= []).push(fn),
    registerCommand: (n, c) => (commands[n] = c),
    registerTool: () => {},
    appendEntry: (t, d) => console.log(`APPEND ${t}: ${JSON.stringify(d)}`),
    sendMessage: (m) => console.log(`SEND ${m.customType}`),
    setModel: async (m) => {
      ctx.model = m;
      console.log(`SET ${m.provider}/${m.id}`);
    },
    exec: async () => ({ code: 1, stdout: "", stderr: "" }),
  };

  factory(pi);
  for (const fn of handlers["session_start"] ?? []) await fn({ reason: "startup" }, ctx);
  await commands.lease.handler("set_lease on", ctx);
  await sleep(4000); // several ticks, siblings must become visible
  await commands.rank.handler("", ctx);

  if (name === "A") {
    // reach for m2 through the built-in picker path while B claims it, and it must bounce back to m1
    // a real pi model entry always carries a baseUrl
    // the lease gate reads it to decide whether the target is a local-network box at all
    ctx.model = models[1];
    for (const fn of handlers["model_select"] ?? []) {
      await fn({ model: ctx.model, previousModel: { provider: "testprov", id: "m1" } }, ctx);
    }
  }
  console.log("READY");
  if (name === "A") {
    // later A deliberately takes m2 over B, since exclusivity is the human's call, and then B is pushed out
    // sequenced after B's own fleet view was printed
    // so neither assertion races the other
    await sleep(7000);
    await commands.lease.handler("set_lease on testprov/m2", ctx);
    console.log("READY2");
  }
  // stay alive, the parent kills us
}

// parent

async function parent() {
  const kids = ["A", "B"].map((name) => {
    const p = spawn(process.execPath, ["--experimental-strip-types", process.argv[1], "--child", name], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    return { name, p, get out() { return out; }, ready: false };
  });

  const deadline = Date.now() + 25000;
  for (const k of kids) {
    while (!k.out.includes("READY") && Date.now() < deadline) await sleep(200);
    if (!k.out.includes("READY")) fail(`${k.name} never became READY:\n${k.out}`);
  }

  // direct HTTP check, exactly two announcements on distinct ports, both leasing
  const found = [];
  for (let port = BASE; port < BASE + SPAN; port++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/lease`, { signal: AbortSignal.timeout(800) });
      if (res.ok) found.push(await res.json());
    } catch { /* free port */ }
  }
  const claims = found.filter((f) => f.leasing);
  console.log(`HTTP announcements: ${claims.map((c) => `${c.hostname} pid=${c.pid} :${c.port} leasing=${c.leasing}`).join(" | ")}`);

  const ok = [];
  const t = (name, cond) => { ok.push([name, cond]); };
  t("two sessions announced", claims.length === 2);
  t("distinct ports", new Set(claims.map((c) => c.port)).size === 2);
  t("ports are base and base+1", claims.map((c) => c.port).sort().join() === [BASE, BASE + 1].join());

  const a = kids.find((k) => k.name === "A").out;
  const b = kids.find((k) => k.name === "B").out;
  t("A claims its key", a.includes("exclusively yours") && a.includes("testprov/m1"));
  t("B claims its key", b.includes("exclusively yours") && b.includes("testprov/m2"));
  t("A sees B's claim by tag", a.includes("claims (1)") && a.includes("testprov/m2") && /peer [0-9a-f]{4}/.test(a));
  t("B sees A's claim by tag", b.includes("claims (1)") && b.includes("testprov/m1") && /peer [0-9a-f]{4}/.test(b));
  t("the announce carries no session name and no working directory", claims.every((c) => c.label === undefined && c.cwd === undefined));
  t("and neither name reaches the other session's screen", !a.includes("mock session B") && !b.includes("mock session A"));
  t("selecting B's key was refused outright", a.includes("is claimed") && a.includes("reverted to testprov/m1"));
  t("session flags persist a subagents field", a.includes('slice-of-pi-lease') && a.includes('"subagents":"remote"'));
  t("selection of B's key bounced", a.includes("testprov/m2 is claimed") && a.includes("reverted to testprov/m1") && a.includes("SET testprov/m1"));

  // A's deliberate takeover, which it performs after the first round of checks
  const takeDeadline = Date.now() + 12000;
  const aKid = kids.find((k) => k.name === "A");
  while (!aKid.out.includes("READY2") && Date.now() < takeDeadline) await sleep(200);
  const a2 = aKid.out;
  t("A can claim the key over B, naming who moves by tag", a2.includes("Currently on it:") && a2.includes("being pushed out") && /Currently on it: peer [0-9a-f]{4}/.test(a2) && !a2.includes("mock session B"));
  t("and A actually got onto it (claim first, then switch)", a2.includes("moved this session onto testprov/m2") && a2.includes("SET testprov/m2"));

  for (const k of kids) k.p.kill("SIGTERM");
  await sleep(300);
  for (const k of kids) k.p.kill("SIGKILL");

  let bad = 0;
  for (const [name, cond] of ok) {
    console.log(`${cond ? "PASS" : "FAIL"} ${name}`);
    if (!cond) bad++;
  }
  if (bad) {
    console.log("\n--- child A output ---\n" + a + "\n--- child B output ---\n" + b);
    process.exit(1);
  }
  console.log(`\nall ${ok.length} checks passed (peer-to-peer, no central server)`);
  process.exit(0);
}

function fail(msg) {
  console.error("FAIL " + msg);
  process.exit(1);
}

if (process.argv.includes("--child")) await child(process.argv[process.argv.indexOf("--child") + 1]);
else await parent();

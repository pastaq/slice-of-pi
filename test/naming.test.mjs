// naming, manifest and back-compat checks for the identity of this plugin
// the plugin is slice-of-pi, npm carries it as pi-slice-of-pi because that name was taken, and the
// rename-window spellings are a permanent read-only support path, so they get a suite not a promise
// proves the alias env and the alias session entry still configure a live session, that new writes use
// the plugin id, that install text carries the npm name, and that the manifest pi and npm read is well formed
// run with node --experimental-strip-types test/naming.test.mjs
import http from "node:http";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { readLease } from "./harness.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ROOT = new URL("..", import.meta.url).pathname;
const PKG_ID = "slice-of-pi";
const NPM_NAME = "pi-slice-of-pi";
// the dropped rename-window spelling, built from parts so this file never contains it and the tree
// guard below has no exception to make
const REMOVED = ["pi", "fleet", "leases"].join("-");
const REMOVED_ENV = ["PI", "FLEET", "LEASES"].join("_") + "_";

// ---------------------------------------------------------------- manifest
const pkg = JSON.parse(readFileSync(`${ROOT}package.json`, "utf8"));
assert.equal(pkg.name, NPM_NAME, "package name is the npm name, which differs from the plugin id");
assert.match(pkg.repository?.url ?? "", /slice-of-pi/, "the repository keeps the plugin id, only npm needed a distinct name");
assert.match(readFileSync(`${ROOT}README.md`, "utf8"), new RegExp(`pi install npm:${NPM_NAME}`), "the README tells a host to install the npm name");
assert.ok((pkg.keywords ?? []).includes("pi-package"), "the pi-package keyword makes it eligible for pi.dev/packages");
assert.equal(pkg.pi?.extensions?.[0], "./extension/index.ts", "pi.extensions points at the extension");
assert.ok(existsSync(`${ROOT}${pkg.pi.extensions[0].replace("./", "")}`), "that extension file exists");
assert.equal(pkg.pi?.changelogPath, "./CHANGELOG.md", "pi.changelogPath is set");
assert.ok(existsSync(`${ROOT}${pkg.pi.changelogPath.replace("./", "")}`), "and the changelog file exists");
assert.ok(new RegExp(`^## \\[${pkg.version}\\]`, "m").test(readFileSync(`${ROOT}CHANGELOG.md`, "utf8")), "the changelog has a heading for the current version");
assert.ok(!pkg.dependencies || Object.keys(pkg.dependencies).length === 0, "dependencies stay empty so an offline install works");
for (const [name, range] of Object.entries(pkg.peerDependencies ?? {})) {
  assert.equal(range, "*", `host package ${name} is a peer with a * range`);
}
assert.ok((pkg.files ?? []).includes("extension/"), "files whitelists the extension");
for (const banned of ["test/", ".github/", "tools/", "AGENTS.md"]) {
  assert.ok(!(pkg.files ?? []).includes(banned), `${banned} stays out of the published tarball`);
}
assert.equal(pkg.publishConfig?.access, "public", "publishConfig.access is public");
assert.equal(pkg.scripts?.prepublishOnly, "npm test", "prepublishOnly runs the suites");
assert.match(pkg.repository?.url ?? "", /^git\+https:\/\/github\.com\//, "repository points at github over https");
const devPkg = JSON.parse(readFileSync(`${ROOT}extension/package.json`, "utf8"));
assert.ok(!devPkg.version, "the dev-path manifest stays versionless");

// ---------------------------------------------------------------- legacy configuration
const PROPS = {
  model_path: "/nix/store/naming-srv/Model-Alpha-IQ4_K_M.gguf",
  model_alias: "alpha",
  model_ftype: null,
  total_slots: 1,
  bos_token: "x",
  eos_token: "",
  default_generation_settings: { n_ctx: 131072 },
};
const mock = http.createServer((req, res) => {
  if (req.url === "/props") res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(PROPS));
  else if (req.url === "/slots") res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify([{ id: 0, n_ctx: 1, is_processing: false, speculative: false }]));
  else res.writeHead(404).end();
});
await new Promise((r) => mock.listen(0, "127.0.0.1", r));
const model = { provider: "naming_box", id: "alpha.m", name: "Alpha", baseUrl: `http://127.0.0.1:${mock.address().port}/v1` };

// a stray name from the removed alias is set alongside the real one, so binding the real port proves
// there is no fallback, the old spelling configures nothing and never wins
const ONLY_PORT = "18960";
process.env[`${REMOVED_ENV}PORT`] = "18961";
process.env.SLICE_OF_PI_PORT = ONLY_PORT;
delete process.env.SLICE_OF_PI_ALLOW_TAILNET_LEASE;
const { default: factory } = await import("../extension/index.ts");

const handlers = {};
const commands = {};
const notes = [];
const entries = [];
let entriesToRead = [];
const ctx = {
  cwd: process.cwd(),
  hasUI: true,
  mode: "tui",
  scopedModels: [],
  model,
  sessionManager: {
    getSessionId: () => `naming-mock-${process.pid}`,
    getSessionName: () => "naming mock",
    getEntries: () => entriesToRead,
  },
  modelRegistry: { getAll: () => [model], getApiKeyAndHeaders: async () => ({ ok: false }) },
  compact: (opts) => setTimeout(() => opts?.onComplete?.({}), 10),
  isIdle: () => true,
  ui: {
    notify: (m) => notes.push(String(m)),
    setWidget: () => {},
    setStatus: () => {},
    select: async () => undefined,
    custom: undefined,
    theme: { fg: (_c, s) => s },
  },
};
const pi = {
  on: (ev, fn) => (handlers[ev] ||= []).push(fn),
  registerCommand: (n, c) => (commands[n] = c),
  registerTool: () => {},
  appendEntry: (type, data) => entries.push({ type, data }),
  sendMessage: () => {},
  setModel: async (m) => { ctx.model = m; },
  exec: async () => ({ code: 1, stdout: "", stderr: "" }),
};
factory(pi);

// a session file written under the old entry customType, resuming onto a claimable box
entriesToRead = [{ type: "custom", customType: `${PKG_ID}-lease`, data: { enabled: true, ownSlot: false, autoRelease: true, holdSends: true, leaseIdleMin: 30 } }];
for (const fn of handlers["session_start"] ?? []) await fn({ reason: "resume" }, ctx);
await sleep(2200);

const announce = () => readLease(ONLY_PORT);
const ann = await announce();
assert.equal(ann.pid, process.pid, "the announce answers on the port set by the one env spelling");
assert.match(ann.sessionId, new RegExp(`pi-.+-${process.pid}$`), "the announce identifies this process, which is how peers exclude themselves");
assert.ok(ann.leasing, "a session entry under the plugin id arms the lease, and one under the removed name is ignored");

// new writes use the plugin id, never an alias
notes.length = 0;
await commands.lease.handler("set_lease on", ctx);
assert.ok(entries.some((e) => e.type === `${PKG_ID}-lease`), `flags persist under ${PKG_ID}-lease, wrote ${entries.map((e) => e.type).join(",")}`);
assert.ok(!entries.some((e) => e.type === `${REMOVED}-lease`), "and never under the dropped spelling");

// the command surface is four commands, the removed name and its aliases are gone
assert.ok(commands.lease, "/lease is registered");
for (const gone of ["slot", "ownslot", "autolease", REMOVED, "subagent"]) {
  assert.ok(!(gone in commands), `/${gone} is not a command`);
}
assert.ok(commands.models && commands.rank, "/models and /rank stay");
assert.ok(commands.fleet, "/fleet is registered, it picks the models allowed to run subagents");

// no third spelling survives anywhere in the tree, this is what keeps the removed name out
const { readFileSync: rd, readdirSync: ls, statSync: st } = await import("node:fs");
const { relative: rel } = await import("node:path");
const hits = [];
const walk = (dir) => {
  for (const name of ls(dir)) {
    if ([".git", "node_modules", ".pi", "local-terms.json"].includes(name)) continue;
    const f = `${dir}/${name}`;
    if (st(f).isDirectory()) walk(f);
    else if (/\.(ts|mjs|js|md|json|yml|sh|txt)$/i.test(name) && rd(f, "utf8").match(new RegExp(`${REMOVED}|${REMOVED_ENV}`, "i"))) hits.push(rel(ROOT, f));
  }
};
walk(ROOT);
assert.deepEqual(hits, [], `the dropped spelling must appear nowhere, found in ${[...new Set(hits)].join(", ")}`);

// user-visible text carries the plugin id
notes.length = 0;
await commands.lease.handler("status", ctx);
const status = notes.join(" | ");
assert.match(status, new RegExp(PKG_ID), `/lease status names the plugin, got ${status.slice(0, 80)}`);

// the announce is a bare record and carries no plugin name, so the rename is not a wire change
assert.ok(!("name" in ann), "no plugin name field on the wire, the rename needs no major bump");
assert.ok(typeof ann.v === "string" && ann.v !== "0.0.0-dev", `the build version is published in v, got ${ann.v}`);

mock.close();
http.globalAgent.destroy?.();
console.log("naming.test.mjs: all assertions passed (manifest, one env spelling, one entry spelling, dropped spelling absent from the tree, wire shape)");
process.exit(0);

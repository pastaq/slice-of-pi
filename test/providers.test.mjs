// provider discovery, the menu row that decides which runner children go through
// a package counts as a provider only when it declares a pi extension entry that is really on disk,
// so a half-installed or foreign package must never show up in the list a human picks from
// run with node --experimental-strip-types test/providers.test.mjs
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { FOREIGN_PROVIDERS, providerEntries } from "../extension/index.ts";

const dir = mkdtempSync(`${tmpdir()}/slice-providers-`);
try {
  mkdirSync(`${dir}/alpha-agents/bundle`, { recursive: true });
  writeFileSync(`${dir}/alpha-agents/package.json`, JSON.stringify({ name: "alpha-agents", pi: { extensions: ["./bundle/index.js"] } }));
  writeFileSync(`${dir}/alpha-agents/bundle/index.js`, "");

  mkdirSync(`${dir}/beta-plain`, { recursive: true });
  writeFileSync(`${dir}/beta-plain/package.json`, JSON.stringify({ name: "beta-plain" }));

  mkdirSync(`${dir}/gamma-broken`, { recursive: true });
  writeFileSync(`${dir}/gamma-broken/package.json`, JSON.stringify({ name: "gamma-broken", pi: { extensions: ["./dist/missing.js"] } }));

  const found = providerEntries(dir, ["alpha-agents", "beta-plain", "gamma-broken", "delta-absent"]);
  assert.deepEqual(found.map((p) => p.name), ["alpha-agents"], "only a declared entry that exists on disk is a provider");
  assert.equal(found[0].entry, `${dir}/alpha-agents/bundle/index.js`, "the entry is the absolute path the child spawns with");

  assert.deepEqual(providerEntries(`${dir}/no-such-dir`), [], "a missing modules dir simply has no providers");
  assert.deepEqual(providerEntries(dir, ["beta-plain"]), [], "a package without a pi extension declaration is not a provider");

  const real = providerEntries(`${process.env.HOME}/.pi/agent/npm/node_modules`);
  for (const p of real) {
    assert.ok(existsSync(p.entry), `a discovered entry is on disk: ${p.name}`);
    assert.ok(p.name !== "slice-of-pi", "the native provider is never a foreign discovery");
  }

  // the known table holds the subagent systems we route to, and nothing that merely shares the ecosystem
  assert.deepEqual(Object.keys(FOREIGN_PROVIDERS).sort(), ["billion-context", "pi-subagents"], "the known table names both providers and nothing else");
  console.log("all assertions passed (provider discovery, known table, absent dirs)");
} finally {
  rmSync(dir, { recursive: true, force: true });
}

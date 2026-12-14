// provider discovery, the menu row that decides which runner children go through
// a package counts as a provider only when it declares a pi extension entry that is really on disk,
// so a half-installed or foreign package must never show up in the list a human picks from
// run with node --experimental-strip-types test/providers.test.mjs
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import {
  FOREIGN_PROVIDERS,
  PROVIDER_MONITOR,
  chordOf,
  configObject,
  orphanSidecars,
  providerEntries,
  providerRunRecord,
  sidOfSidecar,
  writeProviderRun,
} from "../extension/index.ts";

const dir = mkdtempSync(`${tmpdir()}/slice-providers-`);
try {
  mkdirSync(`${dir}/alpha-agents/bundle`, { recursive: true });
  writeFileSync(`${dir}/alpha-agents/package.json`, JSON.stringify({ name: "alpha-agents", pi: { extensions: ["./bundle/index.js"] } }));
  writeFileSync(`${dir}/alpha-agents/bundle/index.js`, "");

  mkdirSync(`${dir}/beta-plain`, { recursive: true });
  writeFileSync(`${dir}/beta-plain/package.json`, JSON.stringify({ name: "beta-plain" }));

  mkdirSync(`${dir}/gamma-broken`, { recursive: true });
  writeFileSync(`${dir}/gamma-broken/package.json`, JSON.stringify({ name: "gamma-broken", pi: { extensions: ["./dist/missing.js"] } }));

  mkdirSync(`${dir}/pi-better-harness/extensions/sandbox`, { recursive: true });
  mkdirSync(`${dir}/pi-better-harness/extensions/subagents`, { recursive: true });
  writeFileSync(`${dir}/pi-better-harness/package.json`, JSON.stringify({ name: "pi-better-harness", pi: { extensions: ["extensions/sandbox/index.ts", "extensions/subagents/index.ts"] } }));
  writeFileSync(`${dir}/pi-better-harness/extensions/sandbox/index.ts`, "");
  writeFileSync(`${dir}/pi-better-harness/extensions/subagents/index.ts`, "");

  const found = providerEntries(dir, ["alpha-agents", "beta-plain", "gamma-broken", "delta-absent"]);
  assert.deepEqual(found.map((p) => p.name), ["alpha-agents"], "only a declared entry that exists on disk is a provider");
  assert.equal(found[0].entry, `${dir}/alpha-agents/bundle/index.js`, "the entry is the absolute path the child spawns with");

  assert.deepEqual(providerEntries(`${dir}/no-such-dir`), [], "a missing modules dir simply has no providers");
  assert.deepEqual(providerEntries(dir, ["beta-plain"]), [], "a package without a pi extension declaration is not a provider");

  // the table names the runner inside a package that declares many extensions, so discovery skips its first entry
  const harness = providerEntries(dir, ["pi-better-harness"]);
  assert.deepEqual(harness.map((p) => p.name), ["pi-better-harness"], "a table name in the known list is discovered");
  assert.equal(harness[0].entry, `${dir}/pi-better-harness/extensions/subagents/index.ts`, "the runner entry is the named one, not the first declared");

  const real = providerEntries(`${process.env.HOME}/.pi/agent/npm/node_modules`);
  for (const p of real) {
    assert.ok(existsSync(p.entry), `a discovered entry is on disk: ${p.name}`);
    assert.ok(p.name !== "slice-of-pi", "the native provider is never a foreign discovery");
  }

  // the known table holds the subagent systems we route to, and nothing that merely shares the ecosystem
  assert.deepEqual(Object.keys(FOREIGN_PROVIDERS).sort(), ["billion-context", "pi-better-harness", "pi-subagents"], "the known table names the three runners and nothing else");

  // alt+s opens the monitor a provider owns, and the native runner keeps our own view
  assert.deepEqual(PROVIDER_MONITOR, { "pi-subagents": "subagents-fleet", "billion-context": "acp-fleet", "pi-better-harness": "subagents" }, "each known provider names the command it owns");

  // the pi-subagents fleet row we publish for one of our jobs, their registry caps identity and text at 160
  const longTask = "x".repeat(400);
  const running = providerRunRecord({ id: "job-1", task: longTask, provider: "gpu-a", modelId: "Model-Alpha", startedAt: 1000 }, "session-1", "running", 2000);
  assert.deepEqual(running, {
    id: "job-1",
    sessionId: "session-1",
    source: "slice-of-pi",
    label: `${"x".repeat(159)}…`, // clip keeps the total inside the cap and marks the cut
    state: "running",
    startedAt: 1000,
    updatedAt: 2000,
    currentAction: "gpu-a/Model-Alpha",
  }, "a running row carries no end time");

  const ended = providerRunRecord({ id: "job-1", task: "t", provider: "gpu-a", modelId: "Model-Alpha", startedAt: 1000 }, "session-1", "stopped", 3000);
  assert.equal(ended.endedAt, 3000, "an ended row carries the end time");
  assert.ok(Object.values(running).every((v) => typeof v !== "string" || v.length <= 160), "no field exceeds their identity or text cap");

  // their registry lives on a global Symbol, so a row we write is visible in their own fleet view, and their
  // snapshot revalidates it as untrusted input. Their update throws for an id it never saw, so the upsert is
  // what lands a row after a reload emptied their registry. Skipped where pi-subagents is not installed.
  const runsPath = `${process.env.HOME}/.pi/agent/npm/node_modules/pi-subagents/bundle/external-runs.js`;
  if (existsSync(runsPath)) {
    const their = await import(pathToFileURL(runsPath).href);
    const sid = "slice-provider-record-check";
    const job = { id: "job-x", task: "inspect the fleet", provider: "gpu-a", modelId: "Model-Alpha", startedAt: 1000 };
    writeProviderRun(their, providerRunRecord(job, sid, "running", 2000));
    const rows = their.snapshotExternalRuns(sid);
    assert.equal(rows.length, 1, "an upsert into an empty registry creates the row their fleet view shows");
    assert.equal(rows[0].id, "job-x", "their snapshot keeps our run id");
    assert.equal(rows[0].state, "running", "the state we set is the state they show");
    writeProviderRun(their, providerRunRecord(job, sid, "failed", 3000));
    assert.deepEqual([their.snapshotExternalRuns(sid)[0].state, their.snapshotExternalRuns(sid)[0].endedAt], ["failed", 3000], "an end we report reaches their row");
    writeProviderRun(their, providerRunRecord(job, sid, "running", 4000));
    const again = their.snapshotExternalRuns(sid)[0];
    assert.deepEqual([again.state, again.updatedAt, again.endedAt], ["running", 4000, undefined], "a live re-publish refreshes the row and clears the stale end");
    their.unregisterExternalRun(sid, "job-x");
    writeProviderRun(their, providerRunRecord(job, sid, "stopped", 5000));
    assert.deepEqual([their.snapshotExternalRuns(sid).length, their.snapshotExternalRuns(sid)[0]?.state], [1, "stopped"], "an end for a row a reload dropped is written again");
    their.unregisterExternalRun(sid, "job-x");
    assert.equal(their.snapshotExternalRuns(sid).length, 0, "unregistering leaves nothing behind");
  }
  // a sidecar is named <timestamp>_<session id>.jsonl and a row is ownerless once its manifest is gone
  assert.equal(sidOfSidecar("2026-12-13T00-31-40-053Z_pi-box-1-child-abc-1.jsonl"), "pi-box-1-child-abc-1");
  assert.equal(sidOfSidecar("notes.txt"), undefined, "a scratch file that is not a sidecar is left alone");
  assert.equal(sidOfSidecar("2026-12-13T00-31-40-053Z.jsonl"), undefined, "no separator means no session id");
  assert.equal(sidOfSidecar("2026-12-13T00-31-40-053Z_.jsonl"), undefined, "an empty session id is not a row");
  const rows = [
    "2026-12-13T00-31-40-053Z_box-child-a.jsonl",
    "2026-12-13T00-32-40-053Z_box-child-b.jsonl",
    "scratch.txt",
  ];
  assert.deepEqual(
    orphanSidecars(rows, (sid) => sid === "box-child-b"),
    ["2026-12-13T00-31-40-053Z_box-child-a.jsonl"],
    "only a row whose manifest is gone is ownerless",
  );
  // pi never fires a chord its key table cannot name, so a typo has to fall back rather than bind nothing
  assert.equal(chordOf("ctrl+g"), "ctrl+g");
  assert.equal(chordOf("f12"), "f12");
  assert.equal(chordOf("alt+pageUp"), "alt+pageUp");
  assert.equal(chordOf("ctrl+alt+k"), "ctrl+alt+k");
  assert.equal(chordOf("ctrl+shift+alt+super+t"), "ctrl+shift+alt+super+t");
  assert.equal(chordOf("alt+s"), "alt+s", "the default is its own valid value");
  assert.equal(chordOf("ctrl+ctrl+k"), "alt+s", "a repeated modifier is not a chord");
  assert.equal(chordOf("ctrl++"), "alt+s", "a plus is ambiguous inside a chord");
  assert.equal(chordOf("ctrl+pagedown"), "alt+s", "pi names pageDown with a capital D");
  assert.equal(chordOf("alt+enter2"), "alt+s", "a base key has to be one key");
  assert.equal(chordOf("meta+k"), "alt+s", "pi has no meta modifier");
  assert.equal(chordOf(undefined), "alt+s", "an absent setting keeps the default");
  assert.equal(chordOf(""), "alt+s", "an empty setting keeps the default");
  assert.equal(chordOf(null), "alt+s");
  // an array passes a plain object test yet reads as all defaults, so it must count as no file
  assert.equal(configObject(JSON.parse("[]")), undefined, "an empty array is not settings");
  assert.equal(configObject(JSON.parse('[{"subagentProvider": "alpha-agents"}]')), undefined, "an array of objects is not settings");
  assert.equal(configObject(JSON.parse("\"slice-of-pi\"")), undefined, "a bare string is not settings");
  assert.equal(configObject(null), undefined);
  assert.deepEqual(configObject({ subagentProvider: "alpha-agents" }), { subagentProvider: "alpha-agents" }, "a real object survives");
  console.log("all assertions passed (provider discovery, known table, absent dirs, ownerless sidecars, chords, settings shape)");
} finally {
  rmSync(dir, { recursive: true, force: true });
}

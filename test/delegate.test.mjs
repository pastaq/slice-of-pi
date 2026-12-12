// delegation, the doctrine reaches the prompt and the queue runs itself
// the advantage of this plugin is free boxes, so a model must be told to use them without being asked,
// and work a human queued must start on its own the moment a slot frees
// run with node --experimental-strip-types test/delegate.test.mjs
import http from "node:http";
import { createHash } from "node:crypto";
import { fingerprintProps, queueCounts } from "../extension/scoring.ts";
import { childBodyLines, childWidgetLines, clip, durOf, lastToolName, parseTranscript, scrollWindow, transcriptLines } from "../extension/transcript.ts";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { foreignAnnounce, readLease, sleep } from "./harness.mjs";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const STUB = fileURLToPath(new URL("./stub-pi.sh", import.meta.url));

const PROPS_A = {
  model_path: "/nix/store/delegate-a/Model-Alpha-IQ4_K_M.gguf",
  model_alias: "alpha",
  model_ftype: null,
  total_slots: 1,
  bos_token: "x",
  eos_token: "",
  default_generation_settings: { n_ctx: 262144 },
};
const PROPS_B = { ...PROPS_A, model_path: "/nix/store/delegate-b/Model-Beta-Q4_K_M.gguf" };

function mockServer(props) {
  const state = { busy: false };
  return new Promise((resolveP) => {
    const srv = http.createServer((req, res) => {
      if (req.url === "/props") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(props));
      } else if (req.url === "/slots") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify([{ id: 0, n_ctx: 1, is_processing: state.busy, speculative: false }]));
      } else res.writeHead(404).end();
    });
    srv.listen(0, "127.0.0.1", () => resolveP({ srv, port: srv.address().port, state }));
  });
}


const freshOpts = () => ({
  sections: {},
  toolGuidelines: {},
  promptGuidelines: [],
  selectedTools: [],
  hiddenTools: [],
  toolSnippets: {},
  appendSystemPrompt: "base prompt",
  contextFiles: [],
  skills: [],
});

async function main() {
  // a bounded child wait frees the slot while the child lives on, so the counters read the entries
  // and a running task is never counted as finished
  assert.deepEqual(
    queueCounts([{ status: "queued" }, { status: "running" }, { status: "done" }, { status: "failed" }, { status: "running" }]),
    { waiting: 1, running: 2, ended: 2 },
    "counts the queue by entry state",
  );

  const a = await mockServer(PROPS_A);
  const b = await mockServer(PROPS_B);
  const boxA = { provider: "box_a", id: "alpha.m", name: "Alpha", baseUrl: `http://127.0.0.1:${a.port}/v1` };
  const boxB = { provider: "box_b", id: "beta.m", name: "Beta", baseUrl: `http://127.0.0.1:${b.port}/v1` };
  const cloud = { provider: "cloud_api", id: "model-x", name: "Cloud", baseUrl: "https://api.cloud.example/v1" };
  const models = [boxA, boxB];

  process.env.SLICE_OF_PI_PORT = "18870";
  process.env.SLICE_OF_PI_POLL_MS = "700";
  process.env.SLICE_OF_PI_BIN = STUB; // a stub pi, no model and no network, it just holds a slot and prints
  const { default: factory } = await import("../extension/index.ts");

  const handlers = {};
  const commands = {};
  const tools = {};
  const shortcuts = {};
  const widgets = [];
  const notes = [];
  const sent = [];
  const ctx = {
    cwd: process.cwd(),
    hasUI: true,
    mode: "tui",
    scopedModels: [],
    model: boxA,
    sessionManager: { getSessionId: () => `delegate-mock-${process.pid}`, getSessionName: () => "delegate mock", getEntries: () => [] },
    modelRegistry: { getAll: () => models, getApiKeyAndHeaders: async () => ({ ok: false }) },
    compact: (opts) => setTimeout(() => opts?.onComplete?.({}), 10),
    isIdle: () => true,
    ui: {
      notify: (m, kind) => notes.push(String(m)),
      setWidget: (_id, lines) => widgets.push(lines.join("\n")),
      setStatus: () => {},
      select: async () => undefined,
      custom: undefined,
      theme: { fg: (_c, s) => s },
    },
  };
  const pi = {
    on: (ev, fn) => (handlers[ev] ||= []).push(fn),
    registerCommand: (n, c) => (commands[n] = c),
    registerShortcut: (n, s) => (shortcuts[n] = s),
    registerTool: (t) => (tools[t.name] = t),
    appendEntry: () => {},
    sendMessage: (m) => sent.push(m),
    setModel: async (m) => { ctx.model = m; },
    exec: async () => ({ code: 1, stdout: "", stderr: "" }),
  };
  factory(pi);
  for (const fn of handlers["session_start"] ?? []) await fn({ reason: "startup" }, ctx);

  // 0, turn one already has live state, session_start awaits the first poll rather than the doctrine guessing
  const turnOne = freshOpts();
  for (const fn of handlers["before_agent_start"] ?? []) await fn({ messageType: "user", prompt: "first prompt", systemPrompt: "base", systemPromptOptions: turnOne }, ctx);
  assert.match(turnOne.sections.fleet ?? "", /Idle and unclaimed right now/, `the first prompt is served with polled state, got: ${turnOne.sections.fleet}`);
  await sleep(1700); // identity and slot state settle

  // 1, the doctrine reaches the system prompt, as its own section, before the model is asked anything
  let opts = freshOpts();
  for (const fn of handlers["before_agent_start"] ?? []) await fn({ messageType: "user", prompt: "look into this", systemPrompt: "base prompt", systemPromptOptions: opts }, ctx);
  const doctrine = opts.sections.fleet ?? "";
  assert.ok(doctrine, "a fleet section is added to the system prompt every turn");
  assert.match(doctrine, /yours to spend/, "it says the fleet belongs to the model to use");
  assert.match(doctrine, /The cost is reasoning, not tool calls/, "and states what actually costs, so cheap local I/O stays local");
  assert.match(doctrine, /without waiting to be asked/, "and says to delegate unprompted");
  assert.match(doctrine, /fleet_subagent/, "naming the way to spend one idle slot");
  assert.match(doctrine, /fleet_batch/, "naming the cheap way to fan many steps out");
  assert.match(doctrine, /Idle and unclaimed right now, [12] of them/, "with live counts, got: " + doctrine);
  assert.match(doctrine, /ctx \d+k/, "and what each free box can hold");
  assert.match(doctrine, /never run on this session's own box/, "while holding the own-slot policy line");
  assert.ok((opts.toolGuidelines.fleet_subagent ?? []).length, "the delegation rule also sits with the tool rules");

  // 2, the tool text invites rather than apologises
  const desc = tools.fleet_subagent.description;
  assert.match(desc, /Default to this for delegable work/, "the description leads with preference");
  assert.match(desc, /Reach for it without being asked/, "and names unprompted use as the norm");
  assert.doesNotMatch(desc, /Do not use it for simple direct reads/, "the old discouragement is gone");
  assert.match(tools.fleet_subagent.promptSnippet, /prefer it over local grinding/, "the one-line snippet pushes the same way");

  // 3, when nothing is free the doctrine says so and stops advertising boxes
  a.state.busy = true;
  b.state.busy = true;
  await sleep(1200);
  opts = freshOpts();
  for (const fn of handlers["before_agent_start"] ?? []) await fn({ messageType: "user", prompt: "look into this", systemPrompt: "base", systemPromptOptions: opts }, ctx);
  assert.match(opts.sections.fleet, /Nothing is idle/, "a saturated fleet is reported as saturated");
  assert.doesNotMatch(opts.sections.fleet, /box_a\/alpha/, "and no busy box is offered as a target");

  // 4, a session with no fleet in view gets no section at all, so nothing is added for other people's setups
  const saved = models.splice(0, models.length, cloud);
  await sleep(900);
  opts = freshOpts();
  for (const fn of handlers["before_agent_start"] ?? []) await fn({ messageType: "user", prompt: "x", systemPrompt: "base", systemPromptOptions: opts }, ctx);
  assert.ok(!("fleet" in opts.sections), "no fleet, no section, got: " + JSON.stringify(Object.keys(opts.sections)));
  models.splice(0, models.length, ...saved);
  await sleep(900);

  // 5, a queued task waits while every box is busy, then starts itself with no prompt and no tool call
  a.state.busy = true;
  b.state.busy = true;
  await sleep(1200);
  await commands.lease.handler("queue read the changelog and summarise it", ctx);
  assert.match(notes.at(-1), /queued #1/, "the human gets an id back");
  assert.match(widgets.at(-1), /queue: 1 waiting/, "the status line shows the wait");
  await sleep(1600);
  assert.equal(sent.length, 0, "nothing ran while every box was busy");

  b.state.busy = false; // another box frees itself, nobody tells this session, box_a is ours and off limits
  const freedAt = Date.now();
  while (!sent.length && Date.now() - freedAt < 20000) await sleep(400);
  assert.ok(sent.length, "the queued task started on its own when the slot freed");
  assert.ok(Date.now() - freedAt < 15000, `it started within a poll or two, after ${Date.now() - freedAt}ms`);
  assert.equal(sent[0].customType, "fleet-queue-result", "the result comes back as its own message type");
  assert.match(sent[0].content, /\[queued task #1 · box_b\/beta\.m/, "and names the other box it ran on, never the one we talk to");
  assert.match(sent[0].content, /child done/, "the child's output is delivered");

  // 6, two queued tasks take two boxes rather than both aiming at the one still reporting idle
  // this session moves to an API model first, so neither fleet box is "ours" and both are eligible
  await pi.setModel(cloud);
  a.state.busy = false;
  b.state.busy = false;
  await sleep(1200);
  const before = sent.length;
  await commands.lease.handler("queue first independent task", ctx);
  await commands.lease.handler("queue second independent task", ctx);
  const bothAt = Date.now();
  while (sent.length < before + 2 && Date.now() - bothAt < 25000) await sleep(400);
  assert.equal(sent.length, before + 2, "both queued tasks ran");
  const boxes = sent.slice(before).map((m) => /queued task #\d+ · (\S+)/.exec(m.content)?.[1]);
  assert.equal(new Set(boxes).size, 2, `two queued tasks took two different boxes, got ${boxes.join(" and ")}`);

  // 7, a box another session claims is never used for queued work
  const fpB = fingerprintProps(PROPS_B);
  const keyB = `srv-${createHash("sha1").update(fpB).digest("hex").slice(0, 10)}/beta.m`;
  const thief = await foreignAnnounce(18871, () => ({
    sessionId: "pi-thief-queue",
    v: "0.1.0",
    pid: 4242,
    hostname: "elsewhere",
    label: "thief",
    cwd: "/tmp",
    model: "model-x",
    modelName: "Model X",
    leasing: keyB,
    leasingFp: fpB,
    leasingName: "box_b/beta.m",
    leaseActiveAt: new Date().toISOString(),
    leaseIdleMs: 1800000,
    leaseExpired: false,
    subagents: 0,
    childSids: [],
    ts: new Date().toISOString(),
    port: 18871,
  }));
  // the claim names box_b by fingerprint through a live peer record, so it must be excluded
  await sleep(1400);
  const claimedBefore = sent.length;
  await commands.lease.handler("queue a task that must avoid the claimed box", ctx);
  const avoidAt = Date.now();
  while (sent.length < claimedBefore + 1 && Date.now() - avoidAt < 20000) await sleep(400);
  assert.ok(sent.length >= claimedBefore + 1, "the task ran");
  const ranOn = /queued task #\d+ · (\S+)/.exec(sent.at(-1).content)?.[1] ?? "";
  assert.match(ranOn, /^box_a\//, `queued work avoided the box another session claims, got ${ranOn}`);
  await new Promise((r) => thief.close(r));

  // 8, listing and clearing are the same argument, and a cleared queue starts nothing
  await commands.lease.handler("queue", ctx);
  assert.match(notes.at(-1), /queue \(\d+\)|queue is empty/, "a bare queue lists");
  await commands.lease.handler("queue clear", ctx);
  assert.match(notes.at(-1), /queue cleared/, "clear says so");
  const clearedCount = sent.length;
  await sleep(1600);
  assert.equal(sent.length, clearedCount, "a cleared queue runs nothing");

  // 9, one fan-out call covers many steps and never puts two children on one box
  const batch = await tools.fleet_batch.execute("t", { tasks: [{ task: "summarise file one" }, { task: "summarise file two" }, { task: "summarise file three" }] }, undefined, undefined, ctx);
  const dispatched = batch.details?.dispatched ?? [];
  assert.ok(dispatched.length >= 1, "the batch dispatched what it could, got " + JSON.stringify(batch.details));
  assert.ok(dispatched.every((d) => d.jobId), "every dispatch reports a job id");
  assert.equal(new Set(dispatched.map((d) => `${d.provider}/${d.model}`)).size, dispatched.length, "each child got its own box");
  assert.match(batch.content[0].text, /dispatched/, "it says the work went out rather than finished");
  const followUpAt = sent.length + dispatched.length;
  const followDeadline = Date.now() + 24000;
  while (sent.length < followUpAt && Date.now() < followDeadline) await sleep(400);
  assert.ok(sent.length >= followUpAt, `the ${dispatched.length} children report themselves as follow-ups`);
  assert.match(sent.at(-1).customType ?? "", /fleet-child-result/, "and the follow-ups carry child results");

  // wait true brings the answers back inside the call, which is what wait is for
  const waitedBatch = await tools.fleet_batch.execute(
    "t",
    { wait: true, tasks: [{ task: "summarise one file" }, { task: "summarise another file" }] },
    undefined,
    undefined,
    ctx,
  );
  assert.match(waitedBatch.content[0].text, /ran in parallel/, "a waited fan-out reports what ran together, got " + waitedBatch.content[0].text);

  // a wait that ends is not a failure, the stub child runs 4s so a 50ms window always releases
  const releasedFollowAt = sent.length + 1;
  const released = await tools.fleet_subagent.execute(
    "t",
    { wait: true, wait_seconds: 0.05, task: "take a while" },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(released.isError, false, "a released wait answers as a normal result, got " + JSON.stringify(released.details));
  assert.equal(released.details?.stillRunning, true, "it says the child is still going");
  assert.match(released.content[0].text, /the wait released and the child is still running/, "and it points at fleet_results");
  assert.doesNotMatch(released.content[0].text, /ran NaN/, "the seconds it ran are real, a released wait has no finish time yet");
  const releasedDeadline = Date.now() + 20000;
  while (sent.length < releasedFollowAt && Date.now() < releasedDeadline) await sleep(400);
  assert.ok(sent.length >= releasedFollowAt, "the released child still reports itself when it finishes");

  // a batch wait that ends is a detach too, so that box stays taken until its child closes
  const held = await tools.fleet_batch.execute("t", { wait: true, tasks: [{ task: "take a while", wait_seconds: 0.05 }] }, undefined, undefined, ctx);
  assert.match(held.content[0].text, /still running/, "a released batch wait says the child is still going, got " + held.content[0].text);
  const heldBox = `${held.details?.ran?.[0]?.provider}/${held.details?.ran?.[0]?.model}`;
  assert.notEqual(heldBox, "undefined/undefined", "the released task names the box it went to");
  const next = await tools.fleet_batch.execute("t", { tasks: [{ task: "another step" }] }, undefined, undefined, ctx);
  const landed = next.details?.dispatched?.[0];
  assert.ok(!landed || `${landed.provider}/${landed.model}` !== heldBox, `a box whose child is still running is not offered again, got ${JSON.stringify(next.details?.dispatched)}`);
  const heldFollowAt = sent.length + 1;
  const heldDeadline = Date.now() + 20000;
  while (sent.length < heldFollowAt && Date.now() < heldDeadline) await sleep(400);
  assert.ok(sent.length >= heldFollowAt, "the released batch child reports itself when it finishes and frees its box");

  // 10, a box this session leases is never tasked, and the doctrine says so before a model has to ask
  // the lease follows the box this session stands on, so stand on a claimable one rather than the cloud
  const modelBefore = ctx.model;
  ctx.model = boxA;
  await commands.lease.handler("subagents local", ctx);
  await commands.lease.handler("set_lease on", ctx);
  const leaseNow = (await tools.fleet_status.execute("t", {}, undefined, undefined, ctx)).content[0].text;
  assert.match(leaseNow, /this session claims box_a/, "the case is not vacuous, the lease is armed on box_a, got " + leaseNow.split("\n").find((l) => l.includes("this session claims")));
  // a leased box is never tasked, and local offers nothing but that box, so nothing may run
  const leasedRun = await tools.fleet_batch.execute("t", { tasks: [{ task: "read one file and report what it holds" }] }, undefined, undefined, ctx);
  assert.equal(leasedRun.isError, true, "local with the lease live has no box to task, got " + leasedRun.content?.[0]?.text);
  assert.match(leasedRun.content[0].text, /never tasked/, "the refusal names the rule that applied, got: " + leasedRun.content[0].text);
  // drop the lease and local becomes real, the box under this session is the only target
  await commands.lease.handler("set_lease off", ctx);
  const localRun = await tools.fleet_batch.execute("t", { tasks: [{ task: "read one file" }, { task: "read another file" }] }, undefined, undefined, ctx);
  const wentLocal = localRun.details?.dispatched ?? [];
  assert.ok(wentLocal.length >= 1, "local tasks the box this session stands on, got " + JSON.stringify(localRun.details));
  assert.ok(wentLocal.every((d) => d.provider === "box_a"), "and nothing else, dispatched " + JSON.stringify(wentLocal));
  await commands.lease.handler("set_lease on", ctx);
  opts = freshOpts();
  for (const fn of handlers["before_agent_start"] ?? []) await fn({ messageType: "user", prompt: "x", systemPrompt: "base", systemPromptOptions: opts }, ctx);
  assert.match(opts.sections.fleet, /never tasked/, "the doctrine names that box as off limits, got " + opts.sections.fleet);
  await commands.lease.handler("set_lease off", ctx);
  await commands.lease.handler("subagents remote", ctx);
  ctx.model = modelBefore;

  // the queue shares one reservation ledger with dispatched children, so queued work never
  // lands on a child's box. quiesce first so both boxes are genuinely idle, hold one with a
  // detached child, and prove the queue takes the other instead of stacking on the busy one
  const keyA = `srv-${createHash("sha1").update(fingerprintProps(PROPS_A)).digest("hex").slice(0, 10)}/alpha.m`;
  let quiesceOpts = freshOpts();
  const quiesce = Date.now() + 30_000;
  while (Date.now() < quiesce) {
    quiesceOpts = freshOpts();
    for (const fn of handlers["before_agent_start"] ?? []) await fn({ messageType: "user", prompt: "x", systemPrompt: "base", systemPromptOptions: quiesceOpts }, ctx);
    if (/Idle and unclaimed right now, 2 of them/.test(quiesceOpts.sections.fleet ?? "")) break;
    await sleep(500);
  }
  assert.match(quiesceOpts.sections.fleet ?? "", /Idle and unclaimed right now, 2 of them/, "both boxes are back in the reservation ledger before the occupy case, got: " + (quiesceOpts.sections.fleet ?? ""));
  const occupy = await tools.fleet_batch.execute("t", { tasks: [{ task: "hold one box a while" }] }, undefined, undefined, ctx);
  const occ = occupy.details?.dispatched?.[0];
  assert.ok(occ, "the occupying child got a box, got " + JSON.stringify(occupy.details) + " / " + (occupy.content?.[0]?.text ?? ""));
  const wantFree = (occ.provider === "box_a" ? keyB : keyA).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  await commands.lease.handler("queue land on the free box not the busy one", ctx);
  const notesBefore = notes.length;
  await commands.lease.handler("queue", ctx);
  const listing = notes.slice(notesBefore).join("\n");
  assert.match(listing, new RegExp(`running on ${wantFree}`), "queued work lands on the free box while a child holds the other, got: " + listing);
  const bothDone = sent.length + 2, bothDeadline = Date.now() + 20000;
  while (sent.length < bothDone && Date.now() < bothDeadline) await sleep(300);
  assert.ok(sent.length >= bothDone, "the occupying child and the queued child both report themselves");
  await commands.lease.handler("queue clear", ctx);

  // 11, the doctrine names the queue, so the model knows queued work exists without being told
  a.state.busy = false;
  await commands.lease.handler("queue a task the doctrine should mention", ctx);
  opts = freshOpts();
  for (const fn of handlers["before_agent_start"] ?? []) await fn({ messageType: "user", prompt: "x", systemPrompt: "base", systemPromptOptions: opts }, ctx);
  assert.match(opts.sections.fleet, /Queue, \d+ human task/, "the section reports the queue, got: " + opts.sections.fleet);
  await commands.lease.handler("queue clear", ctx);

  // 12, twelve finished children leave the eight most recent, so a long session cannot grow the map forever
  let history = "";
  for (let i = 0; i < 12; i++) {
    await tools.fleet_subagent.execute("t", { task: `quick child ${i}`, wait: true }, undefined, undefined, ctx);
    history = (await tools.fleet_results.execute("t", {}, undefined, undefined, ctx)).content?.[0]?.text ?? "";
  }
  const finishedAt = history.split("\n").findIndex((l) => /^finished/.test(l));
  assert.ok(finishedAt >= 0, "fleet_results still reports a finished section, got " + history);
  const rows = history.slice(finishedAt).split("\n").filter((l) => l.startsWith("  ")).length;
  assert.ok(rows <= 8, "at most eight finished jobs survive, got " + rows);

  // 13, the children view renders a sidecar transcript and falls back to the child's stdout tail
  const entryLine = (o) => JSON.stringify(o);
  const assistantLine = (blocks) => entryLine({ type: "message", message: { role: "assistant", stopReason: "toolUse", content: blocks } });
  const resultLine = (name, ms, text, isError) =>
    entryLine({ type: "message", message: { role: "toolResult", toolCallId: "call-1", toolName: name, isError: isError === true, durationMs: ms, content: [{ type: "text", text }] } });
  const sidecar = [
    entryLine({ type: "session", id: "verify-child-13" }),
    assistantLine([{ type: "thinking", thinking: "invented thought" }]),
    assistantLine([{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "notes/model-a.md", limit: 20 } }, { type: "toolCall", id: "call-2", name: "bash", arguments: { command: "npm test" } }]),
    resultLine("read", 18, "invented file text", false),
    resultLine("bash", 8400, "3 passed", false),
    "not json at all",
    assistantLine([{ type: "text", text: "the child is done" }]),
  ].join("\n");
  const viewLines = transcriptLines(parseTranscript(sidecar));
  assert.deepEqual(
    viewLines,
    [
      "\u25b8 thinking  invented thought",
      "\u25b8 tool  read  {\"path\":\"notes/model-a.md\",\"limit\":20}",
      "\u25b8 tool  bash  {\"command\":\"npm test\"}",
      "\u21b3 read \u00b7 18ms \u00b7 invented file text",
      "\u21b3 bash \u00b7 8400ms \u00b7 3 passed",
      "\u25b8 text  the child is done",
    ],
    "the view renders tool calls, results and text in order, got: " + JSON.stringify(viewLines),
  );
  const errSidecar =
    assistantLine([{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "false" } }]) + "\n" + resultLine("bash", 5, "command failed", true);
  assert.deepEqual(
    transcriptLines(parseTranscript(errSidecar)),
    ["\u25b8 tool  bash  {\"command\":\"false\"}", "\u21b3 bash \u00b7 5ms \u00b7 error \u00b7 command failed"],
    "a failed tool call reads as an error, got: " + JSON.stringify(transcriptLines(parseTranscript(errSidecar))),
  );
  assert.equal(parseTranscript('{"type":"message","message":{"role":"user","content":"hi"}}\nbroken\n\n').length, 1, "a malformed line is skipped, the rest parses");
  assert.equal(clip("  a\n  b  ", 10), "a b", "clip collapses whitespace");
  assert.equal(clip("x".repeat(20), 5), "xxxx\u2026", "clip truncates with an ellipsis");
  assert.deepEqual(childBodyLines("", "", undefined), ["no output yet, the child writes its answer when it finishes"], "no sidecar and no output says so");
  assert.deepEqual(childBodyLines("the final answer", "", undefined), ["the final answer"], "the stdout tail stands in for a missing sidecar");
  assert.deepEqual(childBodyLines("", "stderr text", undefined), ["stderr text"], "stderr stands in when stdout is empty");
  assert.deepEqual(
    childBodyLines("", "", '{"type":"message","message":{"role":"user","content":"hi"}}'),
    ["no activity yet, entries appear as each step finishes"],
    "a transcript with no viewable entries says so",
  );
  assert.equal(childBodyLines("old stdout", "", sidecar).length, 6, "the sidecar wins over the stdout tail");
  assert.ok(shortcuts["alt+s"], "the children view registers alt+s as the terminal fallback");

  // 14, the widget rows a running child adds, one progress row each, the hint, then the count
  assert.deepEqual(childWidgetLines([]), [], "no running children add no lines");
  assert.deepEqual(
    childWidgetLines([{ label: "box_a/Model-Alpha", elapsedMs: 134_000, lastTool: "bash" }]),
    ["\u2699 box_a/Model-Alpha \u00b7 2m14s \u00b7 bash", "View subagent output with Alt+S", "1 subagent(s)"],
    "one running child gets a progress row, the hint, then the count",
  );
  assert.deepEqual(
    childWidgetLines([
      { label: "box_a/Model-Alpha", elapsedMs: 45_000 },
      { label: "box_b/Gamma-Instruct", elapsedMs: 3_720_000 },
    ]),
    [
      "\u2699 box_a/Model-Alpha \u00b7 45s",
      "\u2699 box_b/Gamma-Instruct \u00b7 1h02m",
      "View subagent output with Alt+S",
      "2 subagent(s)",
    ],
    "a child without a tool yet shows no tool, one hint serves all children",
  );
  assert.equal(durOf(9_000), "9s", "under a minute reads in seconds");
  assert.equal(durOf(3_720_000), "1h02m", "over an hour reads in hours and minutes");

  // the overlay scroll window clamps and reports a position
  const ten = Array.from({ length: 10 }, (_, i) => `l${i}`);
  assert.deepEqual(scrollWindow(["a", "b", "c"], 5, 0), { body: ["a", "b", "c"], pos: "", scrollY: 0 }, "content that fits shows whole with no position");
  assert.deepEqual(scrollWindow(ten, 4, 0), { body: ["l6", "l7", "l8", "l9"], pos: " 7-10/10", scrollY: 0 }, "scroll zero shows the latest window");
  assert.deepEqual(scrollWindow(ten, 4, 6), { body: ["l0", "l1", "l2", "l3"], pos: " 1-4/10", scrollY: 6 }, "scroll to the max shows the oldest window");
  assert.deepEqual(scrollWindow(ten, 4, 100), { body: ["l0", "l1", "l2", "l3"], pos: " 1-4/10", scrollY: 6 }, "scroll past the max is clamped");
  assert.deepEqual(scrollWindow(ten, 4, -5), { body: ["l6", "l7", "l8", "l9"], pos: " 7-10/10", scrollY: 0 }, "negative scroll is clamped to the bottom");
  assert.equal(lastToolName(sidecar), "bash", "the last tool call of the sidecar is the latest activity");
  assert.equal(lastToolName(assistantLine([{ type: "text", text: "hi" }])), undefined, "no tool call yet reads as undefined");
  assert.equal(lastToolName(undefined), undefined, "a missing sidecar reads as undefined");

  // 14b, the tool window renders the subagent's own transcript lines inline, which is the whole point
  const winTheme = { fg: (_c, s) => s };
  const renderWin = (tool, details) =>
    tool.renderResult({ content: [{ type: "text", text: "plain fallback" }], details }, { expanded: true, isPartial: false }, winTheme, {}).render(100);
  const subLines = renderWin(tools.fleet_subagent, {
    kind: "subagent", provider: "box_a", model: "Model-Alpha", taskClass: "code",
    running: true, elapsedMs: 65_000, lastTool: "bash", lines: ["\u25b8 tool  bash  {\"command\":\"npm test\"}"],
  });
  assert.ok(subLines.some((l) => /box_a\/Model-Alpha/.test(l) && /running/.test(l)), "a running subagent's window names the box and its state, got " + JSON.stringify(subLines));
  assert.ok(subLines.includes("\u25b8 tool  bash  {\"command\":\"npm test\"}"), "the window carries the child's transcript lines, got " + JSON.stringify(subLines));
  const batchLines = renderWin(tools.fleet_batch, {
    kind: "batch", total: 2, notRun: 1, running: false,
    children: [{ provider: "box_b", model: "Gamma-Instruct", taskClass: "code", exit: 0 }],
  });
  assert.ok(batchLines.some((l) => /box_b\/Gamma-Instruct/.test(l) && /exit 0/.test(l)), "a finished batch window lists each child and its exit, got " + JSON.stringify(batchLines));
  assert.deepEqual(renderWin(tools.fleet_subagent, undefined), ["plain fallback"], "with no details the window falls back to the result text");
  assert.ok(tools.fleet_subagent.renderCall({ task: "do a thing", task_class: "code" }, winTheme, {}).render(100).some((l) => /fleet_subagent/.test(l)), "the call window names the tool");

  // 15, kill reaches a stuck child, the command takes the number the view shows and k kills the selected one
  await sleep(4500); // every stub child above sleeps 4 seconds and has finished by now
  await commands.lease.handler("children kill 1", ctx);
  assert.ok(notes.some((n) => /is not running/.test(n)), "killing a finished child says so instead of pretending");
  await commands.lease.handler("children kill 0", ctx);
  assert.ok(notes.some((n) => /usage: \/lease children kill/.test(n)), "a number outside the view gets the usage line");
  a.state.busy = false;
  b.state.busy = false;
  const heldChild = await tools.fleet_subagent.execute("t", { task: "hold the slot until the kill arrives" }, undefined, undefined, ctx);
  const heldJob = heldChild.details;
  assert.ok(heldJob?.jobId, "a live child exists to kill, got " + JSON.stringify(heldChild.details));
  const childDir = join(tmpdir(), "pi-slice-of-pi", String(process.getuid?.() ?? 0), "children");
  const manifestPath = join(childDir, `${heldJob.jobId}.json`);
  assert.ok(existsSync(manifestPath), "the dispatched child left its manifest behind");
  let overlay = undefined;
  const realCustom = ctx.ui.custom;
  ctx.ui.custom = (renderFn) => {
    overlay = renderFn({ requestRender: () => {} }, { fg: (_c, s) => s }, { matches: (d, name) => d === "escape" && name === "tui.select.cancel" }, () => {});
    return Promise.resolve(overlay);
  };
  await commands.lease.handler("children", ctx);
  ctx.ui.custom = realCustom;
  assert.ok(overlay, "the children view opens when a custom screen is offered");
  overlay.handleInput("k"); // no selection yet, so k lands on the newest job, the one just dispatched
  assert.ok(notes.some((n) => /SIGTERM sent to child #\d+/.test(n)), "k sends SIGTERM to the selected child");
  let manifestGone = false;
  for (let waited = 0; waited < 5000 && !manifestGone; waited += 100) {
    await sleep(100);
    manifestGone = !existsSync(manifestPath);
  }
  assert.ok(manifestGone, "the killed child closes and its manifest goes with it");

  // 16, a child outlives a reload, its manifest on disk brings it back under the owner that spawned it
  const leaseRec = await readLease(18870);
  const dummy = spawn("bash", ["-c", "exec -a pi-fixture sleep 30"]);
  const fixtureSid = "pi-rediscover-fixture";
  const straySid = "pi-stray-fixture";
  mkdirSync(childDir, { recursive: true });
  writeFileSync(
    join(childDir, `${fixtureSid}.json`),
    JSON.stringify({ sid: fixtureSid, owner: leaseRec.sessionId, pid: dummy.pid, startedAt: Date.now(), provider: "box_a", modelId: "alpha.m", key: "box_a/alpha.m", task: "fixture", cwd: process.cwd() }),
  );
  writeFileSync(
    join(childDir, `${straySid}.json`),
    JSON.stringify({ sid: straySid, owner: "pi-someone-else-424242", pid: 999999999, startedAt: Date.now(), provider: "box_b", modelId: "beta.m", key: "box_b/beta.m", task: "stray", cwd: process.cwd() }),
  );
  for (const fn of handlers["session_start"] ?? []) await fn({ reason: "reload" }, ctx);
  assert.ok(notes.some((n) => /re-attached 1 child/.test(n)), "the manifest of a live child is adopted at session start");
  for (const fn of handlers["session_start"] ?? []) await fn({ reason: "reload" }, ctx);
  assert.equal(notes.filter((n) => /re-attached/.test(n)).length, 1, "a second reload does not adopt the same child twice");
  assert.ok(!existsSync(join(childDir, `${straySid}.json`)), "another session's manifest with a dead pid is garbage and is removed");
  assert.ok(existsSync(join(childDir, `${fixtureSid}.json`)), "the adopted manifest stays for the next reload");
  dummy.kill("SIGTERM");
  rmSync(join(childDir, `${fixtureSid}.json`), { force: true });

  a.srv.close();
  b.srv.close();
  http.globalAgent.destroy?.();
  console.log("delegate.test.mjs: all assertions passed (doctrine in prompt, tool invites, saturation is honest, no fleet no section, queue self-starts, one box per task, claims avoided, listing, kill reaches a stuck child, a reload re-attaches survivors)");
  process.exit(0);
}

main().catch((e) => {
  console.error("FAIL:", e.message);
  console.error((e.stack || "").split("\n").slice(1, 4).join("\n"));
  process.exit(1);
});

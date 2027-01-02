// unit tests for the benchmark suite, row parsers, archive helpers and ranker integration
// run with node --experimental-strip-types test/bench.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  SUITE_VERSION,
  _checkers,
  aggregateQuality,
  appendQualityRun,
  benchEvidenceOf,
  benchFailureReason,
  digestOf,
  SUITE_DRAWS,
  makeSuite,
  modelIdentityOf,
  parseGsm8kRow,
  parseMmluRow,
  parseSseCompletion,
  prefillRateFromPair,
  qualityPathOf,
  rngOf,
  scoreResponses,
  speedPathOf,
  suiteComparable,
} from "../extension/bench.ts";
import { fitScore, perfScore, rankCandidates } from "../extension/scoring.ts";

// version and comparability
assert.match(SUITE_VERSION, /^\d+\.\d+\.\d+$/, "the suite is versioned semantically");
assert.equal(suiteComparable("0.1.9"), false, "the prefill floor era is incomparable from 0.2.0");
assert.equal(suiteComparable("1.2.0"), false, "a major bump makes an archive incomparable");
assert.equal(suiteComparable("0.2.9"), true, "a patch bump keeps an archive comparable");
assert.equal(suiteComparable("0.3.9"), false, "the next minor is incomparable from the start");
assert.equal(SUITE_VERSION.split(".")[2], "0", "a minor bump starts at a clean patch position");

// the suite is seeded, the same seed yields identical prompts and the same answers score 1
const seed = 1234;
const tasks = makeSuite(seed);
assert.deepEqual(makeSuite(seed).map((t) => t.prompt), tasks.map((t) => t.prompt), "same seed means the same suite");
assert.notDeepEqual(makeSuite(seed + 1).map((t) => t.prompt), tasks.map((t) => t.prompt), "a different seed draws a different suite");
const classes = new Set(tasks.map((t) => t.class));
for (const cls of ["reasoning", "code", "research", "writing", "light"]) {
  assert.ok(classes.has(cls), `suite covers ${cls}`);
  const n = tasks.filter((t) => t.class === cls).length;
  assert.ok(n >= SUITE_DRAWS * 2, `${cls} holds ${n} tasks, at least twelve draws across its families`);
}
assert.equal(tasks.length, 12 * SUITE_DRAWS, "twelve families deep-drawn");

// answering each task with its canonical answer scores 1, checks that also proves every sampled expectation is consistent
const crafted = {};
for (const t of tasks) {
  if (t.answer !== undefined) crafted[t.id] = t.answer;
  else if (t.id.startsWith("code-array-length")) crafted[t.id] = `${t.prompt.match(/named (\w+)/)[1]}.length`;
  else if (t.id.startsWith("write-sentences")) {
    const want = Number(t.prompt.match(/exactly (\d+)/)[1]);
    crafted[t.id] = "The lantern stayed lit all night. ".repeat(want);
  } else if (t.id.startsWith("write-start")) {
    const word = t.prompt.match(/the word (\w+)/)[1];
    crafted[t.id] = `${word} glimmered over the quiet water.`;
  }
}
const perfect = scoreResponses(tasks, crafted);
assert.ok(perfect.every((s) => s.score === 1), `canonical answers all score 1 (${JSON.stringify(perfect)})`);
assert.deepEqual(scoreResponses(tasks, crafted), perfect, "scoring is deterministic");

// wrong or missing answers score zero, and a different seed's answer fails this seed's task
const junk = scoreResponses(tasks, { "light-exact-0": "perhaps", "reason-product-0": "0" });
assert.equal(junk.find((s) => s.id === "light-exact-0").score, 0, "a chatty word fails the exact check");
assert.equal(junk.find((s) => s.id === "reason-product-0").score, 0, "a wrong product fails");
const otherSeed = makeSuite(seed + 7);
assert.equal(tasks.find((t) => t.id === "reason-product-0").check(otherSeed.find((t) => t.id === "reason-product-0").answer), 0, "one seed's answer does not fit another seed's task");

// checker details, unicode folds so a correct subscripted answer still passes
assert.equal(_checkers.norm("H₂O"), "h2o", "NFKC folds subscripts");
assert.equal(_checkers.exactWord("H₂O", "h2o"), 1, "a subscripted formula matches the plain answer");
assert.equal(_checkers.firstNumber("the answer is -12.5 done"), -12.5);
assert.equal(_checkers.firstNumber("no digits here"), null);
assert.equal(_checkers.letterMatch("C. is correct", "C"), 1, "a letter inside prose still matches");
assert.equal(_checkers.letterMatch("B", "C"), 0, "the wrong letter fails");
assert.equal(_checkers.sentenceCount("One. Two! Three? tail"), 3);

// public row parsers, gsm8k scores on the final number after the marker
const gsm = parseGsm8kRow({ question: "Tom has 3 cats and gets 2 more. How many cats?", answer: "Step by step. #### 5" }, 41);
assert.equal(gsm.class, "reasoning", "gsm8k rows are reasoning tasks");
assert.equal(gsm.id, "gsm8k-41", "row ids carry the dataset offset for audit");
assert.equal(gsm.check("Tom has 5 cats."), 1, "the final number scores");
assert.equal(gsm.check("Step by step. #### 5"), 1, "a copied solution still scores on its final number");
assert.equal(gsm.check("4"), 0, "a wrong final number fails");
assert.equal(gsm.check("3 cats plus 2 more makes 5"), 1, "the final number scores even after reasoning mentions others");
assert.equal(parseGsm8kRow({ question: "no marker", answer: "no marker" }, 1), null, "a row without a final answer is dropped");
assert.equal(parseGsm8kRow(null, 1), null, "a missing row is dropped");

// mmlu rows check the letter of the sampled choice
const mmlu = parseMmluRow({ question: "Which gate?", choices: ["one", "two", "three", "four"], answer: 2 }, 7);
assert.equal(mmlu.class, "research", "mmlu rows are research tasks");
assert.ok(mmlu.prompt.includes("C. three"), "choices are labeled A to D");
assert.equal(mmlu.check("C"), 1, "the correct letter scores");
assert.equal(mmlu.check("C. three"), 1, "letter with text still matches");
assert.equal(mmlu.check("A"), 0, "the wrong letter fails");
assert.equal(parseMmluRow({ question: "q", choices: ["a"], answer: 0 }, 1), null, "a row without four choices is dropped");

// sse parsing, deltas concatenate and the final chunk carries server-measured timings
const body = [
  'data: {"choices":[{"delta":{"content":"Hel"}}]}',
  "",
  "garbage line",
  'data: {"choices":[{"delta":{"content":"lo"}}]}',
  'data: {"choices":[{"delta":{"content":""}}],"timings":{"prompt_per_second":61.5,"predicted_per_second":78.6}}',
  "data: [DONE]",
].join("\n");
const sse = parseSseCompletion(body);
assert.equal(sse.text, "Hello", "deltas concatenate");
assert.equal(sse.prefillTps, 61.5, "prompt_per_second becomes prefill speed");
assert.equal(sse.tps, 78.6, "predicted_per_second becomes decode speed");
// the raw prompt pair rides the same timings block, so prefill can be differenced rather than read off one
// short prompt, numbers below are one real box answering "hi" with the chat template around it
const timed = parseSseCompletion('data: {"choices":[{"delta":{"content":""}}],"timings":{"prompt_n":53,"prompt_ms":752.568,"prompt_per_second":70.425,"predicted_n":1,"predicted_ms":0.001,"predicted_per_second":0}}');
assert.equal(timed.promptN, 53, "the prompt tokens the server counted, template included");
assert.equal(timed.promptMs, 752.568, "and the prompt eval window in ms");

{
  // the same box on a long prompt, and the rate that pair implies, which is the box's steady state rather
  // than the per-request floor a short prompt divides by
  const short = { tokens: 53, ms: 752.568 };
  const long = { tokens: 12051, ms: 16848.1 };
  const pair = prefillRateFromPair(short, long);
  assert.ok(pair !== null && Math.abs(pair - 745.4) < 0.2, `the difference gives the honest rate, got ${pair}`);
  const shortRate = (53 / 752.568) * 1000;
  assert.ok(pair !== null && shortRate < pair / 5, `one short prompt reads an order of magnitude low, got ${shortRate.toFixed(1)} against ${pair === null ? "nothing" : pair.toFixed(0)}`);
  assert.equal(prefillRateFromPair({ tokens: 1000, ms: 500 }, { tokens: 2000, ms: 500 }), null, "an unchanged window measures nothing");
  assert.equal(prefillRateFromPair({ tokens: 2000, ms: 500 }, { tokens: 1000, ms: 900 }), null, "a long prompt with fewer tokens is not a difference");
  assert.equal(prefillRateFromPair({ tokens: null, ms: 500 }, { tokens: 2000, ms: 900 }), null, "a build without the pair yields nothing");
  assert.equal(prefillRateFromPair({ tokens: 1000, ms: 500 }, { tokens: 1010, ms: 20_000 }), null, "a rate under ten is a stalled box, not a measurement");
  assert.equal(prefillRateFromPair({ tokens: 1_000_000, ms: 1 }, { tokens: 2_000_000, ms: 2 }), null, "a window smaller than the tokens counted is nonsense");
}

const thinkOnly = parseSseCompletion(['data: {"choices":[{"delta":{"reasoning_content":"39"}}]}', 'data: {"choices":[{"delta":{"reasoning_content":"1"}}]}'].join("\n"));
assert.equal(thinkOnly.text, "391", "a thinking model that answers only in reasoning still scores");
const bothFields = parseSseCompletion(['data: {"choices":[{"delta":{"reasoning_content":"noise"}}]}', 'data: {"choices":[{"delta":{"content":"4"}}]}'].join("\n"));
assert.equal(bothFields.text, "4", "content wins over reasoning when the server streams both");

// failure reasons, an ok response over the body cap is reported as the cap, not as a status
assert.equal(benchFailureReason(200, true, "body"), null, "a good body has no failure reason");
assert.equal(benchFailureReason(500, false, null), "bench request failed, http 500", "a failed status reports its status");
assert.match(benchFailureReason(200, true, null), /body cap/, "an ok response over the cap names the cap, not 200");

// model signature, the weights' name and type decide identity, a different path or box settings do not
assert.equal(modelIdentityOf("/models/deep/Model-Alpha.gguf", "Q8_0"), modelIdentityOf("/other/place/model-alpha.GGUF", "q8_0"), "same weights under another path and case share one signature");
assert.notEqual(modelIdentityOf("/a/Model-Alpha.gguf", "Q8_0"), modelIdentityOf("/a/Model-Beta.gguf", "Q8_0"), "different weights differ");
assert.notEqual(modelIdentityOf("/a/Model-Alpha.gguf", "Q8_0"), modelIdentityOf("/a/Model-Alpha.gguf", "Q4_K_M"), "a different quant differs");
assert.equal(modelIdentityOf("C:\\models\\Model-Alpha.gguf"), "model-alpha.gguf|", "windows separators fold to the same base name");

// run history, repeated benches of one model average instead of overwriting, a dead run is recorded but never averaged
const emptyRun = { at: 1, quality: { light: 0, code: 0 } };
let rec = appendQualityRun(null, { at: 1, quality: { light: 8.75 }, seed: 1 }, SUITE_VERSION);
rec = appendQualityRun({ ...rec, sig: "s" }, { at: 2, quality: { light: 9.58 }, seed: 2 }, SUITE_VERSION);
assert.ok(Math.abs(rec.quality.light - (8.75 + 9.58) / 2) < 1e-9, "two runs average");
assert.equal(rec.runs.length, 2, "both runs kept newest first");
assert.equal(rec.runs[0].seed, 2, "the newest run leads");
rec = appendQualityRun(rec, emptyRun, SUITE_VERSION);
assert.ok(Math.abs(rec.quality.light - (8.75 + 9.58) / 2) < 1e-9, "an all zero run is recorded but not averaged");
assert.equal(rec.runs.length, 3, "the dead run is still kept for the audit trail");
for (let i = 0; i < 6; i++) rec = appendQualityRun(rec, { at: 10 + i, quality: { light: 10 } }, SUITE_VERSION);
assert.equal(rec.runs.length, 5, "the history is capped at five");
rec = appendQualityRun(rec, { at: 99, quality: { light: 4 } }, "9.9.9");
assert.equal(rec.runs.length, 1, "a record from another suite minor starts fresh");

// archive identity, file names are digests, a raw fingerprint never reaches a file name
const rawFp = "box one path and quant fingerprint";
const sig = digestOf(rawFp);
assert.equal(sig.length, 16, "digest is short and stable");
assert.equal(digestOf(rawFp), sig, "digest is stable");
assert.ok(qualityPathOf("/d", rawFp).includes(sig) && !qualityPathOf("/d", rawFp).includes("box"), "quality file is keyed by digest");
assert.notEqual(qualityPathOf("/d", rawFp), speedPathOf("/d", "srv-a", rawFp), "quality and speed live in separate files");
assert.equal(speedPathOf("/d", "srv-a", rawFp), speedPathOf("/d", "srv-a", rawFp), "speed path is stable per box and model");
assert.notEqual(speedPathOf("/d", "srv-a", rawFp), speedPathOf("/d", "srv-b", rawFp), "speed is a different file per box");

// evidence rules, a stale suite version is ignored, speed must clear a floor to count
const q = { sig, suite: SUITE_VERSION, at: 1, quality: { code: 8.5 } };
assert.deepEqual(benchEvidenceOf(q, null), { qualityByClass: { code: 8.5 } }, "current-suite quality counts");
assert.deepEqual(benchEvidenceOf({ ...q, suite: "0.0.9" }, null), {}, "a minor bump makes an archive incomparable");
assert.deepEqual(benchEvidenceOf({ ...q, suite: "1.1.0" }, null), {}, "a major bump makes an archive incomparable");
assert.deepEqual(benchEvidenceOf({ ...q, suite: "0.2.9" }, null), { qualityByClass: { code: 8.5 } }, "a patch bump keeps an archive comparable");
assert.deepEqual(benchEvidenceOf({ ...q, suite: "0.1.9" }, null), {}, "a record from the prefill floor era counts for nothing");
assert.deepEqual(benchEvidenceOf({ sig, suite: SUITE_VERSION, at: 1, quality: { code: 0, light: 0 } }, null), {}, "an all zero record is treated as no evidence");
assert.deepEqual(benchEvidenceOf(null, { sig, serverId: "s", suite: SUITE_VERSION, at: 1, tps: 40, prefillTps: 60 }), { tps: 40, prefillTps: 60 }, "speed applies without quality");
assert.deepEqual(benchEvidenceOf(null, { sig, serverId: "s", suite: SUITE_VERSION, at: 1, tps: 0.2, prefillTps: 4 }), {}, "speed under the floor is noise");
assert.equal(benchEvidenceOf(q, { sig, serverId: "s", suite: SUITE_VERSION, at: 1, tps: 40, prefillTps: null }).tps, 40, "quality and speed merge");
// decode kept its method across the bump so it still applies, prefill did not, so an old figure is refused
assert.deepEqual(benchEvidenceOf(null, { sig, serverId: "s", suite: "0.1.9", at: 1, tps: 40, prefillTps: 96 }), { tps: 40 }, "prefill from the floor era is refused");
assert.deepEqual(benchEvidenceOf(null, { sig, serverId: "s", at: 1, tps: 40, prefillTps: 96 }), { tps: 40 }, "a record without a suite version measured no usable prefill");

// ranker integration, bench evidence overrides inference on both axes
const base = { key: "srv-a/m", provider: "a", modelProfile: { quality: 5, speedEst: 5, sizeB: 7, activeB: null }, kind: "lan", rttMs: 2 };
const benchQ = { ...base, key: "srv-b/m", provider: "b", bench: { qualityByClass: { code: 9 } } };
const noBench = { ...base, key: "srv-c/m", provider: "c" };
assert.ok(perfScore(benchQ.modelProfile, null, "code", null, benchQ.bench) > perfScore(noBench.modelProfile, null, "code"), "bench quality lifts perf over inference");
const benchSpeed = { ...base, key: "srv-d/m", provider: "d", bench: { tps: 80 } };
assert.ok(perfScore(benchSpeed.modelProfile, null, "light", null, benchSpeed.bench) > perfScore(noBench.modelProfile, null, "light"), "bench speed lifts perf over the estimate");
assert.equal(
  perfScore(noBench.modelProfile, null, "code"),
  perfScore(noBench.modelProfile, null, "code", undefined, undefined),
  "an unbenchmarked model scores exactly as before, the inference prior stands",
);
const weak = { ...base, key: "srv-e/m", provider: "e", bench: { qualityByClass: { code: 1 } } };
const ranked = rankCandidates([weak, noBench], "code");
assert.equal(ranked.length, 2, "both stay in the ranking");
assert.equal(ranked[0].key, "srv-c/m", "weak bench quality ranks below a strong inference prior, not excluded");
assert.ok(ranked.some((r) => r.key === "srv-e/m" && r.benchQ === 1), "the measured quality is carried for display");

// fit also trusts bench speed, the same model faster on its own box
const fastBox = { ...base, key: "srv-f/m", provider: "f", nCtx: 32768, same: 10, bench: { tps: 95 } };
const slowBox = { ...fastBox, key: "srv-g/m", provider: "g", bench: { tps: 8 } };
assert.ok(fitScore(fastBox.modelProfile, 32768, 10, null, "code", null, "lan", 2, false, fastBox.bench).fit > fitScore(slowBox.modelProfile, 32768, 10, null, "code", null, "lan", 2, false, slowBox.bench).fit, "measured decode decides fit between identical models");

// the tool is never exposed to children, it is a command a human types and no registration as a tool
const ext = readFileSync(new URL("../extension/index.ts", import.meta.url), "utf8");
assert.ok(/pi\.registerCommand\("bench"/.test(ext), "bench is a human command");
assert.equal(/registerTool\(\s*\{?\s*name:\s*"bench"/.test(ext), false, "bench is never a taskable tool");
assert.equal((ext.match(/runBench\(/g) ?? []).length, 2, "runBench is defined once and called once, from the command handler only");
assert.ok(ext.includes("--sample"), "the public sample flag is parsed from the command args");
assert.ok(ext.includes('pi.appendEntry(entryType("bench")'), "a finished run lands as a durable transcript entry");
assert.ok(/typeof pi\.registerEntryRenderer === "function"/.test(ext), "the history renderer is guarded for older pi builds");
assert.ok(/void runBench\(/.test(ext), "the command returns at once, the suite works in the background");
assert.ok(/bench needs the box idle, a job is running on it right now/.test(ext), "a live /slots read gates the run before the first request");

console.log("all assertions passed (seeded suite, row parsers, sse, archive identity, ranker integration)");

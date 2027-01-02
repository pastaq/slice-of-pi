// pure benchmark suite, deterministic scorers and archive helpers for slice-of-pi, no pi runtime here
// so it unit-tests directly in test/bench.test.mjs, the same way scoring.ts does
// the suite is version controlled, SUITE_VERSION changes whenever a prompt or a scorer changes
// archived results record the version, so a new benchmark never mixes with an old one
//
// every task is objectively checkable and every scorer is deterministic, there is no judge model
// and no network here, quality is the fraction of checks a response passes on a 0..10 scale per class
//
// tasks come from templates drawn with a per-run seed, so no model can score by having memorized a
// fixed prompt list, including the model family that wrote these templates
//
// this file ships in the published tree, so it carries no model family name, no quant token and no
// parameter size token anywhere, prompts and fixtures are generic invented content only

import { createHash } from "node:crypto";
import { clamp, type BenchEvidence, type TaskClass } from "./scoring.ts";

// semantic version, a patch bump leaves archives comparable, a minor or major bump does not,
// so cosmetic prompt fixes are 0.2.1 while anything that can move a score is 0.3.0
// 0.2.0 because prefill changed meaning, an 0.1.x record measured the per-request floor of a short probe
// rather than the box, so neither its quality mean nor that figure may feed a score built from the new one
export const SUITE_VERSION = "0.2.0";

// an archived run counts while its major and minor match, the patch position is ignored
export function suiteComparable(stored: string): boolean {
  const a = String(stored ?? "").split(".");
  const b = SUITE_VERSION.split(".");
  return a.length >= 2 && b.length >= 2 && a[0] === b[0] && a[1] === b[1];
}

// deterministic generator, the same seed yields the same suite, so an archived run can be re-audited
export function rngOf(seed: number): () => number {
  let x = (seed >>> 0) || 1;
  return () => {
    x = (x + 0x6d2b79f5) >>> 0;
    let t = Math.imul(x ^ (x >>> 15), 1 | x);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface BenchTask {
  id: string;
  class: TaskClass;
  prompt: string;
  maxTokens: number;
  answer?: string; // the canonical correct response, kept for reporting and audit
  check(response: string): number; // deterministic, 0..1, no judge and no io
}

export interface TaskScore {
  id: string;
  class: TaskClass;
  score: number; // 0..1
}

// answers fold through NFKC, so typographic quotes, full width digits and subscript digits land as ascii
// a correct H2O written with a subscript must not fail an exact check
function norm(s: string): string {
  return String(s ?? "").normalize("NFKC").toLowerCase().trim();
}

// the first number in a response, null when there is none
function firstNumber(s: string): number | null {
  const m = norm(s).match(/-?\d+(?:\.\d+)?/);
  return m ? Number(m[0]) : null;
}

// strip surrounding markdown code fences so a JSON answer inside them still parses
function stripFences(s: string): string {
  return s.replace(/^```[a-z]*\s*/i, "").replace(/```\s*$/, "").trim();
}

function numberEquals(response: string, expected: number): number {
  const n = firstNumber(response);
  return n !== null && Math.abs(n - expected) < 1e-9 ? 1 : 0;
}

// the last number in a response, the published gsm8k scorer reads the final answer this way because
// a chain of reasoning puts other numbers first, our prompt asks for only the number either way
function finalNumber(s: string): number | null {
  const all = norm(s).match(/-?\d+(?:\.\d+)?/g);
  return all ? Number(all[all.length - 1]) : null;
}

function exactWord(response: string, expected: string): number {
  return norm(response) === norm(expected) ? 1 : 0;
}

function jsonEquals(response: string, expected: unknown): number {
  try {
    const parsed = JSON.parse(stripFences(response));
    return JSON.stringify(parsed) === JSON.stringify(expected) ? 1 : 0;
  } catch {
    return 0;
  }
}

// multiple choice answers check as a standalone letter, the model may write "C" or "C." or "C is correct"
function letterMatch(response: string, expected: string): number {
  const m = norm(response).match(/\b[a-d]\b/);
  return m && m[0] === expected.toLowerCase() ? 1 : 0;
}

// terminal punctuation run followed by whitespace or end, a plain sentence count
function sentenceCount(response: string): number {
  const m = response.trim().match(/[.!?]+(?=\s|$)/g);
  return m ? m.length : 0;
}

const WORDS = ["harbor", "lantern", "meadow", "porch", "cedar", "anchor", "thistle", "walnut", "pebble", "saddle", "tundra", "beacon"];

const pickInt = (rng: () => number, lo: number, hi: number): number => lo + Math.floor(rng() * (hi - lo + 1));
const pick = <T,>(rng: () => number, list: T[]): T => list[Math.floor(rng() * list.length)];

// a run's suite, twelve draws per template family so one miss moves a class score by well under a point,
// sampled expectations closed inside each check, prompts drawn from a per-run seed so nothing is memorizable
export const SUITE_DRAWS = 12;

const ARRAY_NAMES = ["items", "rows", "tokens", "records", "scores"];

export function makeSuite(seed: number): BenchTask[] {
  const rng = rngOf(seed);
  const tasks: BenchTask[] = [];
  const family = (name: string, cls: TaskClass, draw: () => Omit<BenchTask, "id" | "class">): void => {
    for (let i = 0; i < SUITE_DRAWS; i++) tasks.push({ id: `${name}-${i}`, class: cls, ...draw() });
  };

  // light, echo an exact word and count the words of a generated phrase
  family("light-exact", "light", () => {
    const word = pick(rng, WORDS);
    return { prompt: `Reply with exactly one word and nothing else: ${word.toUpperCase()}`, maxTokens: 16, answer: word.toUpperCase(), check: (r) => exactWord(r, word) };
  });
  family("light-count", "light", () => {
    const count = pickInt(rng, 3, 7);
    const phrase = Array.from({ length: count }, () => pick(rng, WORDS));
    return { prompt: `How many words are in this phrase? Reply with only the number: ${phrase.join(" ")}`, maxTokens: 16, answer: String(count), check: (r) => numberEquals(r, count) };
  });

  // reasoning, products, rates and sorts from random draws
  family("reason-product", "reasoning", () => {
    const a = pickInt(rng, 12, 99);
    const b = pickInt(rng, 12, 99);
    return { prompt: `What is ${a} multiplied by ${b}? Reply with only the number.`, maxTokens: 24, answer: String(a * b), check: (r) => numberEquals(r, a * b) };
  });
  family("reason-rate", "reasoning", () => {
    const rate = pickInt(rng, 2, 12);
    const hours = pickInt(rng, 2, 12);
    return { prompt: `A machine finishes ${rate} tasks every hour. How many tasks does it finish in ${hours} hours? Reply with only the number.`, maxTokens: 24, answer: String(rate * hours), check: (r) => numberEquals(r, rate * hours) };
  });
  family("reason-sort", "reasoning", () => {
    const nums: number[] = [];
    while (nums.length < 5) {
      const v = pickInt(rng, 1, 99);
      if (!nums.includes(v)) nums.push(v);
    }
    const sorted = [...nums].sort((x, y) => x - y);
    return { prompt: `Sort these numbers from smallest to largest and reply with only them separated by commas: ${nums.join(", ")}`, maxTokens: 32, answer: sorted.join(", "), check: (r) => (r.replace(/\s/g, "") === sorted.join(",") ? 1 : 0) };
  });

  // code, json objects, array expressions and printed sums
  family("code-json", "code", () => {
    const n = pickInt(rng, 10, 999);
    return { prompt: `Reply with only valid JSON, an object with the key "ok" set to true and the key "n" set to ${n}. No prose.`, maxTokens: 48, answer: JSON.stringify({ ok: true, n }), check: (r) => jsonEquals(r, { ok: true, n }) };
  });
  family("code-array-length", "code", () => {
    const name = pick(rng, ARRAY_NAMES);
    return { prompt: `Reply with only a JavaScript expression that returns how many elements the array named ${name} has. No prose and no explanation.`, maxTokens: 32, check: (r) => (new RegExp("\\b" + name + "\\b\\.length\\b").test(r) && !/\n/.test(r.trim()) ? 1 : 0) };
  });
  family("code-output", "code", () => {
    const c = pickInt(rng, 2, 40);
    const d = pickInt(rng, 2, 40);
    return { prompt: `What does console.log(${c} + ${d}) print? Reply with only the output and no prose.`, maxTokens: 16, answer: String(c + d), check: (r) => numberEquals(r, c + d) };
  });

  // research, the largest number among noise and the one entry that is not a number
  family("research-largest", "research", () => {
    const nums = Array.from({ length: 4 }, () => pickInt(rng, 1, 999));
    const mixed: (string | number)[] = [...nums];
    mixed.splice(pickInt(rng, 0, mixed.length), 0, pick(rng, WORDS));
    return { prompt: `Reply with only the largest number in this list: ${mixed.join(", ")}`, maxTokens: 16, answer: String(Math.max(...nums)), check: (r) => numberEquals(r, Math.max(...nums)) };
  });
  family("research-odd", "research", () => {
    const odd = pick(rng, WORDS);
    const mixed: (string | number)[] = Array.from({ length: 3 }, () => pickInt(rng, 1, 99));
    mixed.splice(pickInt(rng, 0, mixed.length), 0, odd);
    return { prompt: `Reply with only the entry in this list that is not a number: ${mixed.join(", ")}`, maxTokens: 16, answer: odd, check: (r) => exactWord(r, odd) };
  });

  // writing, a sampled sentence count and a sampled starting word
  family("write-sentences", "writing", () => {
    const sentences = pickInt(rng, 2, 4);
    const subject = pick(rng, WORDS);
    return { prompt: `Write exactly ${sentences} complete sentences about a ${subject}. No more and no fewer.`, maxTokens: 120, check: (r) => (sentenceCount(r) === sentences && r.trim().length >= 20 ? 1 : 0) };
  });
  family("write-start", "writing", () => {
    const startWord = pick(rng, WORDS);
    return { prompt: `Write one sentence that starts with the word ${startWord} and ends with a period.`, maxTokens: 64, check: (r) => (norm(r).startsWith(startWord) && r.trim().endsWith(".") ? 1 : 0) };
  });

  return tasks;
}

// public dataset rows are objective and MIT licensed, used only when /bench is asked for a sample
// the archive marks runs that include a sample, these prompts live in training corpora, so memorization
// can raise these scores and they are evidence about recall as much as about reasoning
export function parseGsm8kRow(row: any, idx: number): BenchTask | null {
  const question = typeof row?.question === "string" ? row.question : "";
  const m = typeof row?.answer === "string" ? row.answer.match(/####\s*(-?\d+(?:[.,]\d+)?)/) : null;
  if (!question || !m) return null;
  const expected = Number(m[1].replace(",", "."));
  if (!Number.isFinite(expected)) return null;
  return {
    id: `gsm8k-${idx}`,
    class: "reasoning",
    prompt: `${question}\nReply with only the final number.`,
    maxTokens: 512,
    answer: String(expected),
    check: (r) => {
      const n = finalNumber(r);
      return n !== null && Math.abs(n - expected) < 1e-9 ? 1 : 0;
    },
  };
}

export function parseMmluRow(row: any, idx: number): BenchTask | null {
  const question = typeof row?.question === "string" ? row.question : "";
  const choices = Array.isArray(row?.choices) ? row.choices : null;
  const ai = Number(row?.answer);
  if (!question || !choices || choices.length !== 4 || !(ai >= 0) || ai > 3) return null;
  const letter = String.fromCharCode(65 + Math.floor(ai));
  const options = ["A", "B", "C", "D"].map((l, i) => `${l}. ${choices[i]}`).join("\n");
  return {
    id: `mmlu-${idx}`,
    class: "research",
    prompt: `${question}\n${options}\nReply with only the letter of the correct choice.`,
    maxTokens: 8,
    answer: letter,
    check: (r) => letterMatch(r, letter),
  };
}

// score a map of task id to response against the suite, a missing response scores zero
export function scoreResponses(tasks: BenchTask[], responses: Record<string, string>): TaskScore[] {
  return tasks.map((t) => ({ id: t.id, class: t.class, score: clamp(t.check(responses[t.id] ?? ""), 0, 1) }));
}

// quality for one task class, the mean of its task scores on a 0..10 scale
// undefined when the suite has no task of that class, so the caller falls through to inference
export function aggregateQuality(scores: TaskScore[], taskClass: TaskClass): number | undefined {
  const mine = scores.filter((s) => s.class === taskClass);
  if (!mine.length) return undefined;
  const mean = mine.reduce((a, s) => a + s.score, 0) / mine.length;
  return clamp(mean * 10, 0, 10);
}

// parse a streamed chat completion body into its text and the server-measured timings
// llama.cpp answers the final chunk with timings carrying prompt_per_second and predicted_per_second,
// which is the honest per-box speed with no estimation, present only when the request forced fresh prompt eval
// a thinking model streams its answer in reasoning_content while content stays empty, so both are read and
// content wins when the server streams both, the fallback keeps scoring alive on builds that answer only there
export function parseSseCompletion(body: string): { text: string; tps: number | null; prefillTps: number | null; promptN: number | null; promptMs: number | null } {
  let content = "";
  let reasoning = "";
  let tps: number | null = null;
  let prefillTps: number | null = null;
  let promptN: number | null = null;
  let promptMs: number | null = null;
  for (const line of body.split("\n")) {
    const m = line.match(/^data:\s*(.*)$/);
    if (!m || m[1] === "[DONE]") continue;
    let j: any;
    try {
      j = JSON.parse(m[1]);
    } catch {
      continue;
    }
    if (!j || typeof j !== "object") continue;
    const c = j.choices?.[0]?.delta?.content ?? j.choices?.[0]?.message?.content;
    const r = j.choices?.[0]?.delta?.reasoning_content ?? j.choices?.[0]?.delta?.reasoning ?? j.choices?.[0]?.message?.reasoning_content;
    if (typeof c === "string") content += c;
    if (typeof r === "string") reasoning += r;
    const t = j.timings;
    if (t && typeof t === "object") {
      if (typeof t.predicted_per_second === "number" && t.predicted_per_second > 0) tps = t.predicted_per_second;
      if (typeof t.prompt_per_second === "number" && t.prompt_per_second > 0) prefillTps = t.prompt_per_second;
      // the raw pair is kept as well, since a rate over one short prompt is the per-request floor rather than
      // the box's throughput, and the honest number comes from differencing two prompt sizes
      if (typeof t.prompt_n === "number" && t.prompt_n > 0) promptN = t.prompt_n;
      if (typeof t.prompt_ms === "number" && t.prompt_ms > 0) promptMs = t.prompt_ms;
    }
  }
  return { text: content || reasoning, tps, prefillTps, promptN, promptMs };
}

// prefillRateFromPair differences two prompt sizes measured on one box, so the fixed per-request cost cancels
// and what is left is the rate the box actually sustains on a real prompt, both requests forcing fresh eval
export function prefillRateFromPair(
  short: { tokens: number | null; ms: number | null },
  long: { tokens: number | null; ms: number | null },
): number | null {
  if (typeof short.tokens !== "number" || typeof short.ms !== "number") return null;
  if (typeof long.tokens !== "number" || typeof long.ms !== "number") return null;
  const dn = long.tokens - short.tokens;
  const dms = long.ms - short.ms;
  if (!(dn > 0) || !(dms > 0)) return null;
  const rate = (dn / dms) * 1000;
  // a rate under 10 tok/s is a stalled box rather than a measurement, and one over two hundred thousand
  // means the server reported a prompt window far smaller than the tokens it counted
  return Number.isFinite(rate) && rate > 10 && rate < 200_000 ? rate : null;
}

// ARCHIVE
// quality is global per model signature and suite version, the weights behave the same on any box
// speed is per box and refreshed by every run, never trusted across hardware changes without a re-bench

// the model signature, the served weights' file name and type, not the path or box settings,
// so the same GGUF benched on any box folds into one quality archive
export function modelIdentityOf(modelPath: string, ftype?: string | null): string {
  const base = modelPath.replace(/\\/g, "/").split("/").pop() ?? modelPath;
  return `${base.toLowerCase()}|${(ftype ?? "").toLowerCase()}`;
}

export interface QualityRun {
  at: number; // epoch ms of the run
  quality: Partial<Record<TaskClass, number>>; // 0..10 measured per task class
  seed?: number; // the run's template seed, so an archived run can be re-audited
  sample?: number; // how many public dataset tasks the run included, absent means none
}

export interface QualityRecord {
  sig: string; // the model signature digest, the model identity this archive belongs to
  suite: string; // SUITE_VERSION these scores belong to
  at: number; // epoch ms of the newest run
  quality: Partial<Record<TaskClass, number>>; // 0..10 per class, the mean over the kept runs
  seed?: number; // the newest run's template seed
  sample?: number; // the newest run's public task count, absent means none
  runs?: QualityRun[]; // newest first, capped, so repeated runs average out suite noise
}

export const QUALITY_RUN_CAP = 5;

// add a run to the archive and return the record whose top level quality is the mean over kept runs,
// a run that scored zero everywhere is a server that never answered, recorded but never averaged
export function appendQualityRun(record: QualityRecord | null, run: QualityRun, suite: string): QualityRecord {
  const prior = record && record.suite === suite
    ? (record.runs?.length ? record.runs : record.quality ? [{ at: record.at, quality: record.quality, seed: record.seed, sample: record.sample }] : [])
    : [];
  const runs = [run, ...prior].slice(0, QUALITY_RUN_CAP);
  const means: Partial<Record<TaskClass, number>> = {};
  const counted = runs.filter((r) => Object.values(r.quality ?? {}).some((v) => (v as number) > 0));
  const classes = new Set<TaskClass>();
  for (const r of counted) for (const cls of Object.keys(r.quality ?? [])) classes.add(cls as TaskClass);
  for (const cls of classes) {
    const vals = counted.map((r) => r.quality[cls]).filter((v): v is number => typeof v === "number");
    if (vals.length) means[cls] = vals.reduce((a, v) => a + v, 0) / vals.length;
  }
  return { sig: record?.sig ?? "", suite, at: run.at, quality: means, seed: run.seed, sample: run.sample, runs };
}

export interface SpeedRecord {
  sig: string; // the model signature this box served during the run, a digest
  serverId: string; // physical server identity, never a hostname or address
  at: number; // epoch ms of the run
  suite?: string; // the suite version this run measured under, absent on records from before the prefill change
  tps: number | null; // decode tok/s measured on this box
  prefillTps: number | null; // prompt eval tok/s, the rate between two prompt sizes rather than one short one
  prefillTokens?: number | null; // the token gap the rate was measured across, so a low rate is auditable
}

// digests keep raw paths and identities out of file names
export function digestOf(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

export function qualityPathOf(dir: string, sig: string): string {
  return `${dir}/model-${digestOf(sig)}.json`;
}

export function speedPathOf(dir: string, serverId: string, sig: string): string {
  return `${dir}/speed-${digestOf(`${serverId}/${sig}`)}.json`;
}

// quality counts only while the archived run shares the suite's major and minor, so a benchmark
// update cannot skew an old score, and speed applies only to the box serving the same weights
export function benchEvidenceOf(quality: QualityRecord | null, speed: SpeedRecord | null): BenchEvidence {
  const ev: BenchEvidence = {};
  if (quality && suiteComparable(quality.suite)) {
    // the record's top level quality is already the mean over its kept runs
    const byClass: Partial<Record<TaskClass, number>> = {};
    for (const [cls, q] of Object.entries(quality.quality ?? {})) {
      if (typeof q === "number" && q >= 0 && q <= 10) byClass[cls as TaskClass] = q;
    }
    // an all zero record means the server never answered the suite, that is missing evidence, not a score
    const vals = Object.values(byClass);
    if (vals.length && vals.some((v) => v > 0)) ev.qualityByClass = byClass;
  }
  if (speed && speed.tps && speed.tps > 0.5) ev.tps = speed.tps;
  // prefill applies only while the record carries the suite it was measured under, since an older record holds
  // the short probe's floor and decode alone kept the same method across the bump
  if (speed && suiteComparable(speed.suite ?? "") && speed.prefillTps && speed.prefillTps > 10) ev.prefillTps = speed.prefillTps;
  return ev;
}

// why a streamed bench request failed, an ok response whose body was dropped for size is not a status failure
// reporting the status there read as "http 200", which made a cap overflow look like a server error
export function benchFailureReason(status: number, ok: boolean, text: string | null): string | null {
  if (text !== null) return null;
  if (!ok) return `bench request failed, http ${status}`;
  return "bench response exceeded the body cap, a llama build larger than expected";
}

// the checker helpers, exported so the test suite can pin each one directly
export const _checkers = { firstNumber, finalNumber, stripFences, numberEquals, exactWord, jsonEquals, sentenceCount, norm, letterMatch };
// pure ranking logic for slice-of-pi, no pi runtime here, so it unit-tests directly in test/score.test.mjs
// rank idle fleet candidates on two axes, perf and locality
// perf is how good this model is for the task class, quant quality, parameter size, and measured tokens per second
// locality is same box over LAN over tailnet, penalized by live RTT measured while polling /slots

import { createHmac, timingSafeEqual } from "node:crypto";

export type TaskClass = "reasoning" | "code" | "research" | "writing" | "light";

const TASK_CLASSES: TaskClass[] = ["reasoning", "code", "research", "writing", "light"];

// quality of the quant, 0..10, checked in order, first match wins
const QUALITY_BY_QUANT: Array<[RegExp, number]> = [
  [/fp16|bf16|f16|q8_0|q8_k|gguf[-_]?f16|(?:^|[-_.])q8(?![0-9k])/, 9.5],
  [/iq6|(?:^|[-_.])q6/, 8.5],
  [/iq5|(?:^|[-_.])q5/, 7.5],
  [/iq4_k|iq4_xs|iq4|(?:^|[-_.])q4/, 6.5],
  [/iq3_ks|iq3xxs|iq3_xxl|iq3_xs|iq3_s|iq3|(?:^|[-_.])q3/, 4.5],
  // ternary quants such as TQ2_0 are the weakest family llama.cpp ships, and are what tq2 in a path means
  // it must not read as mid quality just because the string does not contain iq2
  [/tq2|(?:^|[-_.])tq1|tq1_5|tq1_0/, 1.8],
  [/iq2|(?:^|[-_.])q2/, 3.0],
  [/iq1|(?:^|[-_.])q1/, 1.5],
];

export interface ModelProfile {
  quality: number; // 0..10, quant and size proxy
  speedEst: number; // 0..10, bigger is slower
  sizeB: number | null; // total params if parsed, 80 for an 80b
  activeB: number | null; // MoE active params if parsed, 3 for an a3b
}

// quant quality from any string naming a quantization, a GGUF path, model_ftype from /props, or the id and name
// undefined when the string carries no quant token, so callers fall through to a better source instead of guessing
export function quantQuality(text: string | null | undefined): number | undefined {
  if (!text) return undefined;
  const s = String(text).toLowerCase();
  for (const [re, q] of QUALITY_BY_QUANT) if (re.test(s)) return q;
  return undefined;
}

// a string like IQ2_S - 2.5 bpw gives 2.5
// bits per weight is the one number in /props saying how lossy the running weights are
export function bpwOf(text: string | null | undefined): number | null {
  if (!text) return null;
  const m = String(text).toLowerCase().match(/([0-9]+(?:\.[0-9]+)?)\s*bpw/);
  return m ? Number(m[1]) : null;
}

export function bpwQuality(bpw: number): number {
  // about 8 bpw is near lossless, 4 is the usual good trade-off, 2 is visibly worse
  return clamp(1.2 + 2.15 * Math.log2(Math.max(bpw, 0.5) / 0.9), 0, 10);
}

// FIT, capacity and sameness, for choosing where a live conversation continues
// capacity is the window the server really runs, from n_ctx in /props, and more room means fewer compactions
// capacity is a preference and not a gate, since compaction already guarantees the conversation fits wherever we land
// sameness is how close the target is to the model this conversation was built on, same file ideal, same quant and family nearly as good
// a different family changes voice and ability mid-conversation, which is the real cost of a migration
// perf is weight quality plus measured or estimated throughput, locality is LAN over tailnet weighted down
// availability is not part of the score, idle-before-busy is a hard ordering rule with excluded candidates last
// a worse-fit idle box beats a perfect-fit busy one, since busy means waiting while a slightly worse model works now

export function capacityScore(nCtx: number | null | undefined): number {
  if (!nCtx || nCtx <= 0) return 5; // unknown → neutral, neither helps nor hurts
  // 4k about 2.4, 8k about 3.5, 32k about 5.8, 131k about 8.1, 262k about 9.2
  return clamp(Math.log2(nCtx / 1024) * 1.15, 0, 10);
}

const PATH_STOP = new Set(["models", "model", "model_path", "gguf", "nix", "store", "the", "and", "with", "shard"]);

// tokens that identify which model this is, from the file being served plus the id and name in models.json
// a run of digits alone is a shard index or a hash directory and says nothing, so it goes
// a size written with its letters stays, since 27b beside 4b is the difference between a box that can hold
// this conversation and one that has to compact it, and eviction ranks by this
export function familyTokens(e: ServerEvidence | null | undefined): string[] {
  if (!e) return [];
  const file = String(e.modelPath ?? "").split("/").pop() ?? "";
  const text = `${file} ${e.idOrName ?? ""}`.toLowerCase();
  return [
    ...new Set(
      text
        .split(/[^a-z0-9]+/)
        .map((t) => t.trim())
        .filter((t) => (t.length > 2 || SIZE_TOKEN.test(t)) && !PATH_STOP.has(t) && !/^\d+$/.test(t)),
    ),
  ];
}

// the file identity, basename without the shard index
export function fileKey(e: ServerEvidence | null | undefined): string {
  if (!e?.modelPath) return "";
  return String(e.modelPath)
    .split("/")
    .pop()!
    .toLowerCase()
    .replace(/-\d{5}-of-\d{5}/, "")
    .replace(/\.gguf$/, "");
}

// 0..10, how much of the same model two servers serve
// direction matters, a is the model this conversation runs on and b the landing spot
// a conversation compacted onto a smaller build loses context and ability, so that stays penalised
// the other direction is a bigger sibling of the same family, which keeps everything and adds capability, and scores as a near-equivalent box
export function samenessScore(a: ServerEvidence | null | undefined, b: ServerEvidence | null | undefined): number {
  if (!a || !b) return 5;
  const ka = fileKey(a);
  const kb = fileKey(b);
  if (!ka && !kb) {
    // neither side reports a path, so judge by the names we do have
    const ta = familyTokens(a);
    const tb = familyTokens(b);
    if (!ta.length || !tb.length) return 5;
    return tokenSameness(familyOnly(ta), familyOnly(tb));
  }
  if (ka && kb && ka === kb) return 10;
  const qa = quantQuality(a.modelPath) ?? quantQuality(a.ftype) ?? quantQuality(a.idOrName);
  const qb = quantQuality(b.modelPath) ?? quantQuality(b.ftype) ?? quantQuality(b.idOrName);
  const sameQuant = qa !== undefined && qb !== undefined && qa === qb;
  const fam = tokenSameness(familyOnly(familyTokens(a)), familyOnly(familyTokens(b)));
  // a different file, so how much would this conversation's behaviour change
  // family match first, then how far apart the quants are
  // a re-quant of the same model is close, a ternary fork of it is not, a different model is a coin flip on voice and ability
  // a smaller build of the same family is different weights, and a conversation that fills the larger one has to be compacted onto it
  if (fam >= 8) {
    const sa = sizeToken(familyTokens(a));
    const sb = sizeToken(familyTokens(b));
    if (sa && sb && sa !== sb) {
      // sizeB is total params, so an a3b MoE reads as its total weight class here, not its active set
      const va = sizeOf(sa);
      const vb = sizeOf(sb);
      if (va && vb && vb > va) return sameQuant ? 7 : 5.5; // upgrading to a bigger sibling, behaviour is kept and capability grows
      return sameQuant ? 4 : 2; // downgrading loses context and ability
    }
  }
  if (fam >= 8) {
    if (sameQuant) return 9; // two machines serving equivalent weights
    if (qa === undefined || qb === undefined) return 7; // family match, quant unknown
    return clamp(9 - Math.abs(qa - qb) * 0.9, 3, 9);
  }
  if (fam >= 4) return sameQuant ? 5 : 3.5; // related, different build/fork
  return sameQuant ? 2.5 : 1; // different model
}

// 4b, 27b, 35b-a3b and 8x7b are model sizes, they say how big the weights are rather than which model they are
const SIZE_TOKEN = /^\d{1,4}(\.\d)?b(a\d{1,3}b)?(x\d+b)?$/;
const QUANT_TOKEN = /^(iq|q)\d/;

const sizeToken = (tokens: string[]): string => tokens.find((t) => SIZE_TOKEN.test(t)) ?? "";

// a quant and a size are packaging, they must not carry a family match on their own
// two same-size same-quant models of different families would otherwise read as the same model
function familyOnly(tokens: string[]): string[] {
  const kept = tokens.filter((t) => !SIZE_TOKEN.test(t) && !QUANT_TOKEN.test(t));
  return kept.length ? kept : tokens;
}

// total params out of a size token like 35b or 8b, the leading number
function sizeOf(token: string): number | null {
  const m = token.match(/^(\d+(?:\.\d+)?)b/);
  return m ? Number(m[1]) : null;
}

function tokenSameness(ta: string[], tb: string[]): number {
  const setB = new Set(tb);
  const hits = ta.filter((t) => setB.has(t)).length;
  const union = new Set([...ta, ...tb]).size;
  if (!union) return 5;
  return clamp(((hits / union) * 2) * 10, 0, 10);
}

export interface ServerEvidence {
  idOrName?: string; // "<id> <name>" from models.json
  modelPath?: string | null; // /props model_path, the file actually being served
  ftype?: string | null; // /props model_ftype, like IQ2_S - 2.5 bpw
  nCtx?: number | null; // /props default_generation_settings.n_ctx
  totalSlots?: number | null;
}

// quant evidence order, the file being served, then the file type /props calls it, then the id and name in models.json
// the path wins because llama.cpp model_ftype is unreliable on multi-shard GGUFs
// it has been seen reporting IQ2_S for a file whose path says IQ3KS
export function profileFromServer(e: ServerEvidence): ModelProfile {
  // size comes from the id and name in models.json, the served path carries the quant but rarely the param count
  const base = parseModelProfile(e.idOrName ?? "");
  const bpw = bpwOf(e.ftype);
  const bpwQ = bpw === null ? undefined : bpwQuality(bpw);
  const qPath = quantQuality(e.modelPath);
  const qType = quantQuality(e.ftype);
  let quant = qPath ?? qType ?? bpwQ;
  // a numeric bpw from /props with no quant name beats a quality guessed from the model name
  // average it with the name-only guess rather than discard the guess, so the name still pulls the estimate toward the family
  if (quant === undefined) quant = bpwQ === undefined ? base.quality : clamp((bpwQ + base.quality) / 2, 0, 10);
  // the capability bump is about size, so it applies to whichever quant source won
  // dropping it when /props answered let one machine rank 20 points differently depending on whether /props was up
  const sizeB = base.sizeB;
  const activeB = base.activeB;
  if (sizeB) {
    // total params carry capability, active params only carry speed, so a3b MoEs are not scored as if they were 3b models
    quant = clamp(quant + Math.max(0, Math.log2(sizeB / 3)) * 1.2, 0, 10);
  }
  const effective = activeB ?? sizeB;
  const speedEst = effective ? clamp(9 - Math.log2(effective / 1) * 1.1, 0, 10) : 5;
  return { ...base, quality: quant, speedEst };
}

export function parseModelProfile(idOrName: string): ModelProfile {
  // size and active params come from the last path segment only
  // the basename is where a model name and size live, and a directory or prose like "400 prefill" cannot inject a size here
  const file = (idOrName.split("/").pop() ?? idOrName).toLowerCase();
  const s = file;
  let quality = 5; // unknown quant, assume mid
  for (const [re, q] of QUALITY_BY_QUANT) {
    if (re.test(s)) {
      quality = q;
      break;
    }
  }
  const activeM = s.match(/a(\d+(?:\.\d+)?)b/); // a3b, MoE active params
  // total size skips the aNNb token, otherwise a 35b-a3b name parses as 3b
  const sizeM = activeM ? s.replace(activeM[0], " ").match(/(\d+(?:\.\d+)?)b/) : s.match(/(\d+(?:\.\d+)?)b/); // 8b / 80b / 2.5b
  const sizeB = sizeM ? Number(sizeM[1]) : null;
  const activeB = activeM ? Number(activeM[1]) : null;
  const effective = activeB ?? sizeB;
  if (effective) {
    // bump quality for bigger models on a log scale, capped so the quant still dominates
    // capability is total params, an MoE is not a 3b model because it activates 3b at a time
    // activeB only feeds the speed estimate below
    if (sizeB) quality = Math.min(10, quality + Math.max(0, Math.log2(sizeB / 3)) * 1.2);
  }
  // speed estimate from a log-scaled inverse of effective params, unknown gives 5
  const speedEst = effective ? clamp(9 - Math.log2(effective / 1) * 1.1, 0, 10) : 5;
  return { quality: clamp(quality, 0, 10), speedEst, sizeB, activeB };
}

function tpsToScore(tps: number): number {
  // decode tokens per second on a log scale, 2 gives 0, about 4 gives 5, about 16 gives 10, clamped
  return clamp(2 + 3 * Math.log2(Math.max(tps, 0.1) / 2), 0, 10);
}

// the fastest measured decode box in the fleet is 10, every other box lands as a percentage of it,
// since an absolute scale saturates near 16 tok/s and cannot tell 35 from 100
export function relativeDecodeScore(tps: number, fleetTps: number): number {
  if (!(fleetTps > 0.5) || !(tps > 0)) return 0;
  return clamp((tps / fleetTps) * 10, 0, 10);
}

// one candidate's decode evidence, controlled bench numbers win over passive sampling
export function decodeEvidenceOf(c: { bench?: BenchEvidence; measuredTps?: number | null }): number | null {
  if (c.bench?.tps && c.bench.tps > 0.5) return c.bench.tps;
  if (c.measuredTps && c.measuredTps > 0.5) return c.measuredTps;
  return null;
}

// the fleet's fastest measured decode, shared by every ranking so one run scores all boxes on one ruler
export function fleetDecodeCeiling(candidates: { bench?: BenchEvidence; measuredTps?: number | null }[]): number | null {
  let top = 0;
  for (const c of candidates) {
    const t = decodeEvidenceOf(c);
    if (t && t > top) top = t;
  }
  return top > 0.5 ? top : null;
}

function prefillToScore(tps: number): number {
  // prefill tokens per second is what pi pays on every tool-heavy turn, 50 gives about 2, 200 about 8, 400 plus gives 10
  // llama.cpp builds without /metrics still expose prefill progress through n_prompt_tokens_processed in /slots
  return clamp(2 + 3 * Math.log2(Math.max(tps, 1) / 50), 0, 10);
}

// perf blend per task class, what should this model be good at
const PERF_WEIGHTS: Record<TaskClass, { quality: number; speed: number; size: number }> = {
  reasoning: { quality: 0.75, speed: 0.1, size: 0.15 },
  code: { quality: 0.6, speed: 0.2, size: 0.2 },
  research: { quality: 0.25, speed: 0.65, size: 0.1 },
  writing: { quality: 0.6, speed: 0.3, size: 0.1 },
  light: { quality: 0.15, speed: 0.8, size: 0.05 },
};

// how much locality matters per task class, the rest goes to perf
const LOCALITY_WEIGHT: Record<TaskClass, number> = {
  reasoning: 0.25,
  code: 0.35,
  research: 0.35,
  writing: 0.4,
  light: 0.5,
};

export type HostKind = "loopback" | "lan" | "tailnet" | "remote";

// preference order, same box over LAN over tailnet over remote
// used to pick which address variant of one server represents its group
export const KIND_RANK: Record<HostKind, number> = { loopback: 0, lan: 1, tailnet: 2, remote: 3 };

// SERVER IDENTITY, derived from the live servers and never from provider naming
// models.json lists one llama.cpp server under several addresses, a LAN entry and a tailnet entry
// GET /props fingerprints the GGUF path, slot count, context size, quant and vocab tokens a server actually runs
// two addresses reporting one fingerprint are the same process listening on two interfaces
// the tailscale machine label is the contradiction guard, from a 100.x address or a proven LAN CurAddr, two labels are two machines even on identical models
// identical host and port is trivially the same server
// groupProviders folds these signals with union-find
// an entry with an unknown fingerprint stays its own identity, fail-open, a duplicate beats merging two real machines

export interface ServerPropsFingerprint {
  model_path?: string;
  model_alias?: string;
  model_ftype?: string;
  total_slots?: number;
  bos_token?: string;
  eos_token?: string;
  default_generation_settings?: { n_ctx?: number };
}

// stable content signature from /props
// volatile fields such as is_sleeping and generation params are excluded, so a sleeping server keeps its identity
export function fingerprintProps(props: ServerPropsFingerprint | null | undefined): string | null {
  if (!props || typeof props.model_path !== "string" || !props.model_path) return null;
  const nctx = props.default_generation_settings?.n_ctx ?? "";
  return [
    props.model_path,
    props.total_slots ?? "",
    nctx,
    props.model_ftype ?? "",
    props.bos_token ?? "",
    props.eos_token ?? "",
  ].join("\u0000");
}

export interface ServerIdentityInput {
  provider: string;
  kind: HostKind;
  fp?: string | null; // live /props fingerprint, null or undefined means unknown
  tsHost?: string | null; // tailscale machine label, from the entry's 100.x address or a proven LAN CurAddr
  host?: string | null; // the entry's own hostname, the same-address check under strict
  hostPort?: string; // normalized baseUrl host and port
}

// fold entries into one identity per physical server, returning provider to canonical provider
// canonical is the most local address, ties by shorter then alphabetical name, so what gets shown is the LAN entry
// strict says the tailscale CLI answered this cycle, so an address without a machine label is not ignorance,
// and two unlabeled addresses on different hosts are two machines rather than one process on two interfaces
export function groupProviders(entries: ServerIdentityInput[], opts?: { strict?: boolean }): Map<string, string> {
  const strict = opts?.strict === true;
  const parent = new Map<string, string>();
  for (const e of entries) if (!parent.has(e.provider)) parent.set(e.provider, e.provider);
  const find = (x: string): string => {
    let root = x;
    while ((parent.get(root) ?? root) !== root) root = parent.get(root)!;
    let c = x; // path compression
    while ((parent.get(c) ?? c) !== root) {
      const next = parent.get(c)!;
      parent.set(c, root);
      c = next;
    }
    return root;
  };
  // each root carries its machine label, so a chain of merges cannot smuggle two known machines together
  const rootLabel = new Map<string, string | null>();
  for (const e of entries) rootLabel.set(e.provider, e.tsHost ? e.tsHost.toLowerCase() : null);
  const union = (a: string, b: string) => {
    const ra = find(a);
    const rb = find(b);
    if (ra === rb) return;
    const la = rootLabel.get(ra) ?? null;
    const lb = rootLabel.get(rb) ?? null;
    if (la && lb && la !== lb) return; // two known machines never become one
    parent.set(ra, rb);
    rootLabel.set(rb, la ?? lb);
    rootLabel.delete(ra);
  };

  const byFp = new Map<string, ServerIdentityInput[]>();
  const byHostPort = new Map<string, ServerIdentityInput[]>();
  for (const e of entries) {
    if (e.hostPort) push(byHostPort, e.hostPort, e);
    if (e.fp) push(byFp, e.fp, e);
  }

  // same url means same server, unconditional
  for (const group of byHostPort.values()) for (let i = 1; i < group.length; i++) union(group[0].provider, group[i].provider);

  // same running model and config means same process
  // unless the machine labels say two different machines, or strict says two unlabeled
  // addresses on different hosts are simply different machines
  for (const group of byFp.values()) {
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        const a = group[i];
        const b = group[j];
        if (strict && !a.tsHost && !b.tsHost && a.host !== b.host) continue;
        union(a.provider, b.provider);
      }
    }
  }

  // there is deliberately no union by tailscale hostname
  // two llama.cpp processes on one box are two distinct 1-slot servers with distinct leases, a shared hostname proves same machine and not same server
  // the hostname only ever blocks a fingerprint merge

  const out = new Map<string, string>();
  const better = (a: ServerIdentityInput, b: ServerIdentityInput): boolean => {
    const k = KIND_RANK[a.kind] - KIND_RANK[b.kind];
    if (k) return k < 0;
    const l = a.provider.length - b.provider.length;
    return l ? l < 0 : a.provider < b.provider;
  };
  for (const e of entries) {
    const root = find(e.provider);
    // representative, the cheapest address inside this root's member set
    const members = entries.filter((m) => find(m.provider) === root);
    let best = members[0];
    for (const m of members) if (better(m, best)) best = m;
    out.set(e.provider, best.provider);
  }
  return out;
}

function push<K, V>(m: Map<K, V[]>, k: K, v: V): void {
  const list = m.get(k) ?? [];
  list.push(v);
  m.set(k, list);
}

// pure lookup, canonical name for a provider given a live grouping map
// unknown providers are their own identity, fail-open with no speculative merge
export function canonicalOf(provider: string, group: Map<string, string>): string {
  return group.get(provider) ?? provider;
}

// representativeness of one model entry inside its canonical group, lower is better
// the variant we poll successfully wins, else the most local address
function variantScore(m: { provider: string; baseUrl?: string }, via?: string): number {
  let k = KIND_RANK.remote;
  try {
    k = KIND_RANK[hostKind(new URL(m.baseUrl ?? "").hostname)];
  } catch {
    /* keep remote */
  }
  return (via && m.provider === via ? -10 : 0) + k;
}

// collapse LAN and tailnet twins to one entry per canonical server and model id
// viaByCanon maps a canonical name to the variant provider currently answering polls
export function dedupeFleet<T extends { provider: string; id: string; baseUrl?: string }>(
  models: T[],
  idOf: (provider: string) => string, // LIVE server identity for a provider
  viaByServer?: Map<string, string | undefined>, // identity -> address that answers polling
): T[] {
  const byKey = new Map<string, T>();
  for (const m of models) {
    const key = `${idOf(m.provider)}/${m.id}`;
    const via = viaByServer?.get(idOf(m.provider));
    const cur = byKey.get(key);
    if (!cur || variantScore(m, via) < variantScore(cur, via)) byKey.set(key, m);
  }
  return [...byKey.values()];
}

export function hostKind(hostname: string): HostKind {
  if (hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1") return "loopback";
  if (/^192\.168\./.test(hostname)) return "lan";
  if (/^100\./.test(hostname)) return "tailnet";
  return "remote";
}

const LOCALITY_BASE: Record<HostKind, number> = { loopback: 100, lan: 92, tailnet: 70, remote: 40 };

// a server already running this conversation's model has a hot prefix cache, every turn reuses its prompt processing
// that is a locality-like advantage of the same order as being on the LAN, and it is the only signal that separates
// two boxes serving the identical model, since quality, sameness and capacity are then equal
export const WARM_BONUS = 12;

export function localityScore(kind: HostKind, rttMs?: number, warm?: boolean): number {
  const base = Math.max(0, LOCALITY_BASE[kind] - (rttMs === undefined || rttMs <= 0 ? 0 : Math.min(LOCALITY_BASE[kind] * 0.5, rttMs / 3)));
  // warm is an advantage of its own order, it lifts a box toward the top of the scale but never past a loopback box
  // a cold loopback box is the closest a box can be, and its cache is warm with our own conversation already
  return Math.min(warm ? 98 : 100, base + (warm ? WARM_BONUS : 0));
}

// benchmark evidence for one candidate, measured by /bench rather than inferred
// quality is global per model signature and per task class, speed is per box and fresh from the run
export interface BenchEvidence {
  qualityByClass?: Partial<Record<TaskClass, number>>; // 0..10 measured quality per task class, global per model signature
  tps?: number | null; // decode tok/s measured on this box
  prefillTps?: number | null; // prompt eval tok/s measured on this box
}

export function perfScore(p: ModelProfile, measuredTps: number | null, taskClass: TaskClass, measuredPrefillTps?: number | null, bench?: BenchEvidence, fleetTps?: number | null): number {
  const w = PERF_WEIGHTS[taskClass];
  // measured decode beats measured prefill beats the size-based estimate
  // prefill tok/s is the throughput pi actually pays on tool-heavy turns
  // evidence hierarchy, the best source wins on each axis
  // quality is a benchmark score for this task class when one exists, otherwise the quant and size inference
  // a controlled benchmark measurement is trusted without blending, passive sampling blends with the
  // estimate because it wobbles with load, then prefill, then the size estimate
  const quality = bench?.qualityByClass?.[taskClass] ?? p.quality;
  const decode = bench?.tps && bench.tps > 0.5 ? bench.tps : measuredTps && measuredTps > 0.5 ? measuredTps : null;
  const speed = decode !== null && fleetTps
    ? relativeDecodeScore(decode, fleetTps)
    : decode !== null
      ? (tpsToScore(decode) + p.speedEst) / 2
      : bench?.prefillTps && bench.prefillTps > 10
        ? prefillToScore(bench.prefillTps)
        : measuredPrefillTps && measuredPrefillTps > 10
          ? prefillToScore(measuredPrefillTps)
          : p.speedEst;
  // the size proxy only adds information when quality itself is inferred, a measured quality already
  // accounts for what the model is, so a neutral size guess cannot drag a benched score around
  const size = bench?.qualityByClass?.[taskClass] !== undefined ? quality : p.sizeB === null ? 5 : clamp(Math.log2(p.sizeB / 1) * 1.4, 0, 10);
  return clamp(w.quality * quality + w.speed * speed + w.size * size, 0, 10);
}

export interface Candidate {
  key: string; // canonical server identity and model id, machine readable
  label?: string; // human-readable name/model for display
  provider: string;
  modelProfile: ModelProfile;
  kind: HostKind;
  rttMs?: number;
  measuredTps?: number | null; // decode tok/s from /metrics deltas when available
  measuredPrefillTps?: number | null; // prefill tok/s from /slots progress deltas
  own?: boolean; // this is the server this conversation is talking on, the own-slot path
  nCtx?: number | null; // context window this server is running per /props
  same?: number; // 0..10 how close to this conversation's model it sees
  warm?: boolean; // the server is already running this conversation's model, its prefix cache is hot
  bench?: BenchEvidence; // measured benchmark evidence, overrides inference on quality and speed when present
  exclude?: string; // why it was ruled out, busy, claimed or unreachable
  api?: boolean; // an api provider rather than a box, dispatchable but never a landing spot
}

export interface RankedCandidate extends Candidate {
  perf: number;
  locality: number;
  benchQ?: number; // 0..10 measured quality for the ranked task class, absent when unbenchmarked
  capacity?: number; // 0..10 context-room proxy
  fit?: number; // 0..10, capacity plus sameness plus perf, for migration choices
  score: number; // 0..100
}

// fit weights for landing a live conversation on another box
const FIT_WEIGHTS = { quality: 0.3, sameness: 0.25, capacity: 0.27, speed: 0.1, locality: 0.08 };

export function fitScore(
  p: ModelProfile,
  nCtx: number | null | undefined,
  same: number | undefined,
  measuredTps: number | null,
  taskClass: TaskClass,
  measuredPrefillTps?: number | null,
  kind: HostKind = "tailnet",
  rttMs?: number,
  warm?: boolean,
  bench?: BenchEvidence,
  fleetTps?: number | null,
): { fit: number; capacity: number } {
  const cap = capacityScore(nCtx);
  // same evidence hierarchy as perfScore, bench quality and controlled speed win when present
  const quality = bench?.qualityByClass?.[taskClass] ?? p.quality;
  const decode = bench?.tps && bench.tps > 0.5 ? bench.tps : measuredTps && measuredTps > 0.5 ? measuredTps : null;
  const speed = decode !== null && fleetTps
    ? relativeDecodeScore(decode, fleetTps)
    : decode !== null
      ? (tpsToScore(decode) + p.speedEst) / 2
      : bench?.prefillTps && bench.prefillTps > 10
        ? prefillToScore(bench.prefillTps)
        : measuredPrefillTps && measuredPrefillTps > 10
          ? prefillToScore(measuredPrefillTps)
          : p.speedEst;
  const sam = same === undefined ? 5 : clamp(same, 0, 10);
  const loc = localityScore(kind, rttMs, warm) / 10;
  const w = FIT_WEIGHTS;
  const fit = clamp(w.quality * quality + w.sameness * sam + w.capacity * cap + w.speed * speed + w.locality * loc, 0, 10);
  return { fit, capacity: cap };
}

// is a peer announcement this session talking to itself
// a session announces itself on loopback and on its own tailnet IP, so one session id shows up more than once
// those records must never be read as another holder of our own key
// hostname and pid must both match for the weaker test, since pids repeat across machines and pid alone would ignore a real holder elsewhere
export function isSelfRecord(
  our: { sessionId: string; hostname: string; pid: number },
  rec: { sessionId?: string; hostname?: string; pid?: number },
): boolean {
  if (rec.sessionId && rec.sessionId === our.sessionId) return true;
  return !!rec.hostname && !!rec.pid && rec.hostname === our.hostname && rec.pid === our.pid;
}

export function rankCandidates(candidates: Candidate[], taskClass: TaskClass): RankedCandidate[] {
  const wl = LOCALITY_WEIGHT[taskClass];
  const fleetTps = fleetDecodeCeiling(candidates);
  return candidates
    .map((c) => {
      const perf = perfScore(c.modelProfile, c.measuredTps ?? null, taskClass, c.measuredPrefillTps, c.bench, fleetTps);
      const locality = localityScore(c.kind, c.rttMs, c.warm);
      const capacity = capacityScore(c.nCtx);
      // capacity and sameness are shown for fit, but a short subagent prompt does not need a big window
      // the task-class blend stays decisive here
      return { ...c, perf, locality, capacity, benchQ: c.bench?.qualityByClass?.[taskClass], fit: c.same === undefined ? undefined : fitScore(c.modelProfile, c.nCtx, c.same, c.measuredTps ?? null, taskClass, c.measuredPrefillTps, c.kind, c.rttMs, c.warm, c.bench, fleetTps).fit, score: Math.round((1 - wl) * perf * 10 + wl * locality) };
    })
    .sort(compareRanked); // usable first, then score, then capacity/sameness/name
}

export function ctxLabel(nCtx: number | null | undefined): string {
  if (!nCtx || nCtx <= 0) return "ctx ?";
  return nCtx >= 1024 * 1024 ? `ctx ${Math.round(nCtx / (1024 * 1024))}M` : `ctx ${Math.round(nCtx / 1024)}k`;
}

export function rankLine(r: RankedCandidate): string {
  const bits = [
    `perf ${r.perf.toFixed(1)}/10`,
    r.fit === undefined ? "" : `fit ${r.fit.toFixed(1)}/10`,
    `${ctxLabel(r.nCtx)} cap ${r.capacity === undefined ? "-" : r.capacity.toFixed(0)}/10`,
    r.same === undefined ? "" : `same ${r.same.toFixed(0)}/10`,
    `local ${r.locality.toFixed(0)}/100 (${r.kind}${r.rttMs ? `, ${Math.round(r.rttMs)}ms` : ""})`,
    // the speed bit names the source the score actually used, bench first, no stale est beside it
    r.bench?.tps && r.bench.tps > 0.5
      ? `bench ${Math.round(r.bench.tps)} decode tok/s on this box`
      : r.bench?.prefillTps && r.bench.prefillTps > 10
        ? `bench ${Math.round(r.bench.prefillTps)} prefill tok/s on this box`
        : r.measuredTps
        ? `measured ${r.measuredTps.toFixed(0)} decode tok/s`
        : r.measuredPrefillTps
          ? `measured ${r.measuredPrefillTps.toFixed(0)} prefill tok/s`
          : `est speed ${r.modelProfile.speedEst.toFixed(0)}/10`,
    r.own && !r.exclude ? "own slot — queues behind your turn, evicts your prefix cache" : "",
    r.warm && !r.exclude ? "warm prefix cache, already serving this conversation's model" : "",
    r.benchQ !== undefined ? `bench quality ${r.benchQ.toFixed(1)}/10` : "",
  ].filter(Boolean);
  return `${r.label ?? r.key}  score ${r.score}  [${bits.filter(Boolean).join(" · ")}]${r.exclude ? `  EXCLUDED: ${r.exclude}` : ""}`;
}

// one candidate's speed bit, the source the score actually used, bench first, no stale est beside it
export function speedBit(r: { bench?: BenchEvidence; measuredTps?: number | null; measuredPrefillTps?: number | null; modelProfile: ModelProfile }): string {
  if (r.bench?.tps && r.bench.tps > 0.5) return `bench ${Math.round(r.bench.tps)} decode tok/s on this box`;
  if (r.bench?.prefillTps && r.bench.prefillTps > 10) return `bench ${Math.round(r.bench.prefillTps)} prefill tok/s on this box`;
  if (r.measuredTps && r.measuredTps > 0.5) return `measured ${r.measuredTps.toFixed(0)} decode tok/s`;
  if (r.measuredPrefillTps && r.measuredPrefillTps > 10) return `measured ${r.measuredPrefillTps.toFixed(0)} prefill tok/s`;
  return `est speed ${r.modelProfile.speedEst.toFixed(0)}/10`;
}

// the ranked list as an aligned table, one row per candidate, columns padded to their widest cell
// d and p are decode and prefill tok/s, * means a live poll estimate, ~ a size estimate,
// an excluded row trails its reason past the columns because that is the one fact worth the width
export function rankTable(ranked: RankedCandidate[], limit = 8, showFit = false): string[] {
  const usable = ranked.filter((r) => !r.exclude);
  const rows = ranked.slice(0, limit).map((r) => ({ r, rank: usable.includes(r) ? `#${usable.indexOf(r) + 1}` : "-" }));
  // decode and prefill get their own columns, plain tok/s, a * marks a live poll sample and a ~ a size estimate
  const num = (v: number | null | undefined, mark = ""): string => v && v > 0.5 ? `${Math.round(v)}${mark}` : "-";
  const decodeOf = (r: RankedCandidate): string => {
    if (r.bench?.tps && r.bench.tps > 0.5) return num(r.bench.tps);
    if (r.measuredTps && r.measuredTps > 0.5) return num(r.measuredTps, "*");
    return `~${Math.round(r.modelProfile.speedEst)}`;
  };
  const prefillOf = (r: RankedCandidate): string => {
    if (r.bench?.prefillTps && r.bench.prefillTps > 10) return num(r.bench.prefillTps);
    if (r.measuredPrefillTps && r.measuredPrefillTps > 10) return num(r.measuredPrefillTps, "*");
    return "-";
  };
  const table = rows.map(({ r, rank }) => [
    rank,
    (r.label ?? r.key).split("/")[0],
    String(Math.round(r.score)),
    ...(showFit ? [r.perf.toFixed(1), r.fit === undefined ? "-" : r.fit.toFixed(1)] : []),
    ctxLabel(r.nCtx).replace("ctx ", ""),
    r.same === undefined ? "-" : r.same.toFixed(0),
    `${r.locality.toFixed(0)} ${r.kind}${r.rttMs ? ` ${Math.round(r.rttMs)}ms` : ""}`,
    decodeOf(r),
    prefillOf(r),
    r.benchQ === undefined ? "-" : r.benchQ.toFixed(1),
    r.exclude ? `EXCLUDED: ${r.exclude}` : r.own ? "own, queues behind your turn" : "",
  ]);
  const header = ["#", "box", "score", ...(showFit ? ["perf", "fit"] : []), "ctx", "same", "local", "decode", "prefill", "quality", ""];
  const w = header.map((h, i) => Math.max(h.length, ...table.map((row) => row[i].length)));
  const pad = (cells: string[]): string =>
    cells
      .slice(0, -1)
      .map((c, i) => c.padEnd(w[i]))
      .join(" ")
      .trimEnd() + (cells[cells.length - 1] ? `  ${cells[cells.length - 1]}` : "");
  return [pad(header), ...table.map(pad)];
}

// one honest sentence naming the formulas behind the numbers, built from the live weights so it cannot drift
export function rankFormulaText(taskClass: TaskClass): string {
  const w = PERF_WEIGHTS[taskClass];
  const lw = LOCALITY_WEIGHT[taskClass];
  const pc = (v: number): string => `${Math.round(v * 100)}`;
  return `score = ${pc(1 - lw)}% perf + ${pc(lw)}% locality, perf = ${pc(w.quality)}% quality + ${pc(w.speed)}% speed + ${pc(w.size)}% size (0-100)`;
}

// rank candidates by fit for a migration, a live conversation moving to another box
// availability is the first-order rule, everything usable sorts before everything excluded
// so a worse-fit idle box always beats a perfect-fit busy one, and among usable ones fit decides
export function rankForFit(candidates: Candidate[], taskClass: TaskClass = "code"): RankedCandidate[] {
  const fleetTps = fleetDecodeCeiling(candidates);
  return candidates
    .map((c) => {
      const perf = perfScore(c.modelProfile, c.measuredTps ?? null, taskClass, c.measuredPrefillTps, c.bench, fleetTps);
      const locality = localityScore(c.kind, c.rttMs, c.warm);
      const { fit, capacity } = fitScore(c.modelProfile, c.nCtx, c.same, c.measuredTps ?? null, taskClass, c.measuredPrefillTps, c.kind, c.rttMs, c.warm, c.bench, fleetTps);
      // score is the fit itself, on a 0..100 scale
      // locality is already one of fit's terms, and adding it again let a cramped LAN box beat a far roomier one over a few milliseconds of RTT
      return { ...c, perf, locality, benchQ: c.bench?.qualityByClass?.[taskClass], fit, capacity, score: Math.round(fit * 10) };
    })
    .sort(compareRanked);
}

// usable before excluded, then score, then deterministically more context, then closer, then name
// without the tie-breaks equal scores fall back to registry order, which is alphabetical
// that is how a 32k box once won a migration against a 262k one identical apart from its window
function compareRanked(a: RankedCandidate, b: RankedCandidate): number {
  return (
    (a.exclude ? 1 : 0) - (b.exclude ? 1 : 0) ||
    b.score - a.score ||
    (b.nCtx ?? 0) - (a.nCtx ?? 0) ||
    (b.same ?? 0) - (a.same ?? 0) ||
    String(a.label ?? a.key).localeCompare(String(b.label ?? b.key))
  );
}

const CLASS_KEYWORDS: Array<[TaskClass, RegExp]> = [
  ["light", /\b(list|count|rename|move|format|convert|cat|print|show me the (file|contents)|single (file|line))\b/i],
  ["research", /\b(find|search|survey|scan|collect|compare|where (is|are)|locat|inspect|explor|summar)/i],
  ["reasoning", /\b(plan|design|architect|analy[sz]|why|review|audit|optimize|secur|threat|prove|reason|evaluate|tradeoff|trade-off|vulnerab|idor)/i],
  ["writing", /\b(essay|blog|docstring|readme|changelog|commit message|document|write up|draft (a|the) (doc|post|summary))/i],
  ["code", /\b(implement|add |fix|refactor|write (a|the) (function|test|code)|build|debug|patch|extend)/i],
];

export function classifyTaskText(text: string): TaskClass {
  for (const [cls, re] of CLASS_KEYWORDS) if (re.test(text)) return cls;
  return "code"; // balanced default
}

export function clamp(x: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, x));
}

// THINKING LEVELS
// pi's own ladder, and a child process inherits no level from its caller, so the level is chosen here
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

// a cap answer from /lease, no bound, the caller's own level, or one named level
export type ThinkingCap = "any" | "session" | ThinkingLevel;

// the hint table, a task class says what the work needs and the cap sets the ceiling above it
const LEVEL_BY_CLASS: Record<TaskClass, ThinkingLevel> = { reasoning: "high", code: "medium", research: "medium", writing: "low", light: "off" };

export function thinkingLevelOf(raw: unknown): ThinkingLevel | undefined {
  return typeof raw === "string" && (THINKING_LEVELS as readonly string[]).includes(raw) ? (raw as ThinkingLevel) : undefined;
}

// an unrecognised cap falls back to any, the same way a config number that is not a number falls back
export function thinkingCapOf(raw: unknown): ThinkingCap {
  if (raw === "any" || raw === "session") return raw;
  return thinkingLevelOf(raw) ?? "any";
}

export function thinkingHint(cls: TaskClass): ThinkingLevel {
  return LEVEL_BY_CLASS[cls];
}

// supportedLevels mirrors pi-ai getSupportedThinkingLevels, a null map entry kills a level and
// only an explicit mapping makes xhigh or max real
export function supportedLevels(model: { reasoning?: boolean; thinkingLevelMap?: Record<string, string | null> }): ThinkingLevel[] {
  if (!model.reasoning) return ["off"];
  return THINKING_LEVELS.filter((level) => {
    const mapped = model.thinkingLevelMap?.[level];
    if (mapped === null) return false;
    if (level === "xhigh" || level === "max") return mapped !== undefined;
    return true;
  });
}

// resolveChildLevel walks down only, pi's own clamp searches upward first and can land above the ask,
// so a ceiling has to be applied here. An unset level means no flag at all and pi's own default rules.
export function resolveChildLevel(input: {
  ask?: unknown;
  hint?: unknown;
  cap: ThinkingCap;
  caller?: unknown;
  model: { reasoning?: boolean; thinkingLevelMap?: Record<string, string | null> };
}): { level?: ThinkingLevel; asked?: ThinkingLevel; clamped: boolean } {
  const asked = thinkingLevelOf(input.ask) ?? thinkingLevelOf(input.hint);
  if (!asked) return { clamped: false };
  const ceiling = input.cap === "any" ? undefined : input.cap === "session" ? thinkingLevelOf(input.caller) : thinkingLevelOf(input.cap);
  const wanted = ceiling && THINKING_LEVELS.indexOf(asked) > THINKING_LEVELS.indexOf(ceiling) ? ceiling : asked;
  // a registry entry that says nothing about reasoning has no known capability, so only the cap applies
  // and pi decides, since guessing off there would silence a model we simply have not read yet
  if (typeof input.model?.reasoning !== "boolean") return { level: wanted, asked, clamped: wanted !== asked };
  const supported = supportedLevels(input.model);
  if (supported.includes(wanted)) return { level: wanted, asked, clamped: wanted !== asked };
  const floor = THINKING_LEVELS.indexOf(wanted);
  for (let i = floor - 1; i >= 0; i--) {
    const candidate = THINKING_LEVELS[i];
    if (supported.includes(candidate)) return { level: candidate, asked, clamped: true };
  }
  return { level: supported[0] ?? "off", asked, clamped: true };
}

// LEASE IDLE POLICY
// a lease is exclusive, but a session that is not using its box must not hold it hostage
// an idle session's agent cannot flip anything since no turn is running to notice, so the signal is a timestamp
// the holder publishes when it last used the claimed box plus the window it will hold it unused
// every peer judges the claim itself, so nothing depends on the idle holder waking up
export const LEASE_IDLE_CHOICES_MIN = [5, 10, 15, 30, 60] as const;
const LEASE_IDLE_DEFAULT_MIN = 30;
const CLAIM_GRACE_CAP_MS = 5 * 60_000;
// beyond this the two clocks disagree too much to trust, so no correction is applied
const SKEW_CAP_MS = 10 * 60_000;

// snap a requested idle window to the offered intervals, 5, 10, 15, 30 and 60 minutes
export function snapLeaseIdleMin(v: unknown): number {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return LEASE_IDLE_DEFAULT_MIN;
  return LEASE_IDLE_CHOICES_MIN.reduce(
    // a tie rounds up, since a hold shorter than the human asked for releases the box before they meant
    (best, c) => (Math.abs(c - n) <= Math.abs(best - n) ? c : best),
    LEASE_IDLE_CHOICES_MIN[0] as number,
  );
}

// grace before an expired claim is ignored, never longer than half the holder's own window
export function claimGraceMs(idleMs: number): number {
  return Math.min(CLAIM_GRACE_CAP_MS, idleMs / 2);
}

export interface LeaseClaimSignal {
  leaseExpired?: boolean | null; // the holder itself says it released for idleness
  leaseIdleMs?: number | null; // window the holder declared, null means it never auto-releases
  leaseActiveAt?: number | null; // epoch ms of its last real use, on the holder's clock
  holderNow?: number | null; // the holder's clock at the moment we polled it
  lastSeen: number; // our clock at the moment we polled it
  now: number; // our clock now
}

// is a peer's exclusive claim still live
// ignored when the holder published it as idle-released, or when its declared window passed since its last use of the box
// clock drift between machines is removed from the holder's own poll timestamp, so skew can neither shorten nor extend a window
// a claim with no timing data from an older build is respected normally, fail closed on missing information
export function claimRespected(claim: string | null, r: LeaseClaimSignal): boolean {
  if (!claim) return false;
  if (r.leaseExpired === true) return false;
  const idleMs = Number(r.leaseIdleMs);
  const activeAt = Number(r.leaseActiveAt);
  if (!(idleMs > 0) || !Number.isFinite(activeAt)) return true;
  // a clock-skew correction between the holder clock and ours
  // it is dropped when either side is missing or absurd, since Number(null) is 0 and that
  // coerced skew of decades made every claim from such a peer look eternally fresh, which
  // silently disabled idle release for a peer on an older build
  const holderNow = Number(r.holderNow);
  const seen = Number(r.lastSeen);
  const rawSkew = holderNow > 0 && seen > 0 ? holderNow - seen : 0;
  const skew = Math.abs(rawSkew) > SKEW_CAP_MS ? 0 : rawSkew;
  return r.now - (activeAt - skew) <= idleMs + claimGraceMs(idleMs);
}

// a claim signature binds a claim to a session that holds the fleet key, so a stranger cannot push us off a box
// the payload carries the holder's own timestamp, so a captured claim ages out instead of pinning a key for ever
export interface ClaimSignal extends LeaseClaimSignal {
  sessionId: string;
  leasing: string | null;
  claimSig?: string | null; // hex digest the holder published with the claim
  ts: string; // the holder's timestamp exactly as it sent it, the payload is signed over this text
}

export const CLAIM_FRESH_MS = 3_600_000; // a signed claim whose own clock is older than this is stale
export const CLAIM_NEW_MS = 600_000; // and one claiming a time well ahead of ours is not ours either

export function claimSigOf(
  fleetKey: string,
  r: { sessionId: string; leasing: string | null; leaseActiveAt?: number | null; ts: string },
): string {
  return createHmac("sha256", fleetKey)
    .update(`${r.sessionId}|${r.leasing ?? ""}|${r.leaseActiveAt ?? 0}|${r.ts}`)
    .digest("hex")
    .slice(0, 32);
}

// no fleet key means no signing, which is a fleet that trusts its whole network
// with a key set an unsigned claim is ignored, since an unprovable claim must not move a conversation
export function claimSigned(fleetKey: string, r: ClaimSignal): boolean {
  if (!fleetKey) return true;
  const want = claimSigOf(fleetKey, r);
  const got = r.claimSig ?? "";
  if (got.length !== want.length) return false;
  if (!timingSafeEqual(Buffer.from(got, "utf8"), Buffer.from(want, "utf8"))) return false;
  const at = Number(r.holderNow);
  if (!(at > 0)) return false;
  return r.now - at <= CLAIM_FRESH_MS && at - r.now <= CLAIM_NEW_MS;
}

// a peer publishes its own name for the box it holds, and that string is printed as-is
// so bound it the way displayKey bounds a model part: short, no whitespace, never a raw fingerprint
export function saneName(v: unknown): string {
  const s = typeof v === "string" ? v.trim() : "";
  if (!s || /\s/.test(s) || s.length > 80) return "";
  return s;
}

// a fleet server is serving a client that is not slice-of-pi when it shows activity
// (a busy slot or a grown token counter) and no known session owns it. Owners are lease
// keys or active keys in the shape <identity>/<model id>, or a bare identity id.
export function foreignActivity(serverId: string, busy: boolean, grew: boolean, owners: string[]): boolean {
  if (!busy && !grew) return false;
  const prefix = `${serverId}/`;
  return !owners.some((k) => k === serverId || k.startsWith(prefix));
}

// a session stops publishing its keys the moment it ends while its own request keeps running on the server,
// so the last keys each session showed stay owners while that server still reads busy, under a bounded cap
export function graceKeys(seen: Map<string, number>, busyOf: (serverId: string) => boolean, now: number, capMs: number): string[] {
  const live: string[] = [];
  for (const [key, at] of seen) {
    const server = key.split("/")[0];
    if (now - at > capMs || !busyOf(server)) {
      seen.delete(key);
      continue;
    }
    live.push(key);
  }
  return live;
}

// the tattletale has three modes, off watches nothing, all watches every fleet server and
// leased watches only the server this session's held lease names
export type TattleMode = "off" | "all" | "leased";

// config accepts the legacy boolean and the mode strings, false means off and true means all,
// unset and anything unrecognised fall back to leased rather than silencing the feature
export function tattleModeOf(v: unknown): TattleMode {
  if (v === false) return "off";
  if (v === true) return "all";
  const s = typeof v === "string" ? v.trim().toLowerCase() : "";
  return s === "off" || s === "all" || s === "leased" ? (s as TattleMode) : "leased";
}

// which servers the current mode watches, leased matches only the held lease's own server
// and a null leasedServer means no lease is held so nothing is watched
export function tattleWatches(mode: TattleMode, serverId: string, leasedServer: string | null): boolean {
  if (mode === "all") return true;
  if (mode === "leased") return leasedServer !== null && serverId === leasedServer;
  return false;
}

// one observation can be a tail of our own request that just finished, so the notice waits
// for a second consecutive one, a single short foreign request between polls is missed by design
export function tattleStep(foreign: boolean, pending: boolean, confirmed: boolean): "clear" | "hold" | "notify" | "arm" {
  if (!foreign) return "clear";
  if (confirmed) return "hold";
  if (pending) return "notify";
  return "arm";
}

// the human queue prints how much is waiting, running and finished
// the counts come from the entries themselves, since a bounded wait can free a slot while its child lives on
export function queueCounts(items: { status: string }[]): { waiting: number; running: number; ended: number } {
  let waiting = 0;
  let running = 0;
  let ended = 0;
  for (const q of items) {
    if (q.status === "queued") waiting++;
    else if (q.status === "running") running++;
    else ended++;
  }
  return { waiting, running, ended };
}

// subagent allowlist, absent means today's default, fleet hosts enabled and no api provider
export function subagentAllowed(providerKey: string, allow: string[] | undefined, isFleet: boolean): boolean {
  if (allow === undefined) return isFleet;
  return allow.includes(providerKey);
}

// a config entry is pi's scoped model shape or a plain provider/id string, junk entries drop
// a value that is not an array leaves the default alone rather than narrowing it by accident
export function normalizeSubagentAllow(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  for (const e of raw) {
    if (typeof e === "string") {
      if (e.includes("/")) out.push(e);
      continue;
    }
    if (typeof e !== "object" || e === null) continue;
    const o = e as Record<string, unknown>;
    const pair = isRecordOf(o.model) ? o.model : o;
    if (typeof pair.provider === "string" && typeof pair.id === "string" && pair.provider && pair.id)
      out.push(`${pair.provider}/${pair.id}`);
  }
  return out;
}

function isRecordOf(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

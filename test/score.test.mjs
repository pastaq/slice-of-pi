// unit tests for the pure ranking logic
// run with node --experimental-strip-types test/score.test.mjs
import assert from "node:assert/strict";
import {
  canonicalOf,
  classifyTaskText,
  dedupeFleet,
  fingerprintProps,
  foreignActivity,
  graceKeys,
  tattleModeOf,
  tattleWatches,
  tattleStep,
  groupProviders,
  KIND_RANK,
  localityScore,
  parseModelProfile,
  perfScore,
  profileFromServer,
  quantQuality,
  bpwOf,
  bpwQuality,
  capacityScore,
  familyTokens,
  samenessScore,
  rankForFit,
  rankCandidates,
  rankLine,
  relativeDecodeScore,
  fleetDecodeCeiling,
  rankFormulaText,
  rankTable,
  subagentAllowed,
  normalizeSubagentAllow,
  hostKind,
  isSelfRecord,
  LEASE_IDLE_CHOICES_MIN,
  claimGraceMs,
  claimRespected,
  saneName,
  snapLeaseIdleMin,
  resolveChildLevel,
  supportedLevels,
  thinkingCapOf,
  thinkingHint,
  thinkingLevelOf,
} from "../extension/scoring.ts";

// model profile inference from id and name
const iq3 = parseModelProfile("model-alpha-iq3_ks");
assert.equal(iq3.quality, 4.5, "iq3 quant → low quality");

const q8big = parseModelProfile("gamma-c-8b-q8_0");
assert.equal(q8big.quality, 10, "q8 + 8b size bump saturates quality");

const unknown = parseModelProfile("model-alpha-box-b-model-b");
assert.equal(unknown.quality, 5, "unknown quant → mid quality");

const moe = parseModelProfile("model-f-a3b-35b-a3b-q4_k");
assert.equal(moe.sizeB, 35, "an MoE keeps its total param count for capability");
assert.equal(moe.activeB, 3, "MoE active params parsed");
assert.ok(moe.quality > parseModelProfile("model-g-3b-q4_k").quality, "a 35b-a3b MoE out-ranks the same quant on a 3b model");
assert.ok(moe.speedEst > parseModelProfile("model-h-35b-dense-q4_k").speedEst, "but it decodes faster, active params carry the speed estimate");
// the size token must not swallow numbers that are not sizes
assert.equal(parseModelProfile("gamma 400 prefill").sizeB, null, "a bare number like 400 in a name is not a model size");

const fp16 = parseModelProfile("model-d-7b-fp16");
assert.ok(fp16.quality >= 9.5, "fp16 is top quality");

// task classification
assert.equal(classifyTaskText("plan the authentication redesign"), "reasoning");
assert.equal(classifyTaskText("audit every endpoint for IDOR"), "reasoning");
assert.equal(classifyTaskText("find where tokens are counted"), "research");
assert.equal(classifyTaskText("list all files under src and count them"), "light");
assert.equal(classifyTaskText("write the changelog entry"), "writing");
assert.equal(classifyTaskText("summarize this log file"), "research");
assert.equal(classifyTaskText("implement the retry backoff fix"), "code");
assert.equal(classifyTaskText("some totally unrelated gibble"), "code", "default is balanced code");

// locality, LAN beats tailnet and RTT penalizes
assert.ok(localityScore("lan", 1) > localityScore("tailnet", 10), "lan > tailnet");
assert.ok(localityScore("loopback") === 100);
assert.ok(localityScore("tailnet", 100) < localityScore("tailnet", 5), "RTT penalty");
assert.equal(hostKind("192.168.99.52"), "lan");
assert.equal(hostKind("100.99.65.169"), "tailnet");

// measured throughput overrides the size-based estimate for fast tasks
const small = parseModelProfile("model-a-a3b-flash-q4");
assert.ok(
  perfScore(small, 80, "research") > perfScore(small, null, "research"),
  "measured 80 t/s should beat a pessimistic estimate on research",
);

// prefill measurement, our llama.cpp builds have no /metrics but /slots exposes prefill progress
// the prefill signal beats the estimate
// and measured decode outranks measured prefill when both exist
assert.ok(
  perfScore(small, null, "research", 400) > perfScore(small, null, "research"),
  "measured 400 prefill tok/s should beat the size estimate",
);
assert.equal(
  perfScore(small, 6, "research", 900),
  perfScore(small, 6, "research"),
  "when decode is measured it takes precedence — prefill is ignored",
);
const prefillRank = rankCandidates(
  [
    { key: "slowbox/m", provider: "slowbox", modelProfile: small, kind: "lan", measuredPrefillTps: 60 },
    { key: "fastbox/m", provider: "fastbox", modelProfile: small, kind: "tailnet", measuredPrefillTps: 900 },
  ],
  "research",
);
assert.equal(prefillRank[0].key, "fastbox/m", "900 prefill tok/s on tailnet beats 60 on LAN for research");

// ranking, reasoning picks the big best-quant model even on the tailnet and slower to reach
// light picks the fast nearby slot instead
const big = {
  key: "gpu2/model-e-70b-q8_0",
  provider: "gpu2",
  modelProfile: parseModelProfile("model-e-70b-q8_0"),
  kind: "tailnet",
  rttMs: 12,
  measuredTps: 18,
};
const fast = {
  key: "mini1/model-alpha-iq3_ks",
  provider: "mini1",
  modelProfile: parseModelProfile("model-alpha-iq3_ks"),
  kind: "lan",
  rttMs: 1,
  measuredTps: 55,
};

const reasoning = rankCandidates([fast, big], "reasoning");
assert.equal(reasoning[0].key, big.key, "reasoning favors the 70b q8");

const light = rankCandidates([fast, big], "light");
assert.equal(light[0].key, fast.key, "light favors the fast LAN slot");

// excluded candidates sort last and never win
const busyBig = { ...big, exclude: "busy 2/4" };
const withBusy = rankCandidates([busyBig, fast], "reasoning");
assert.ok(!withBusy[0].exclude, "usable candidate outranks excluded");
assert.ok(withBusy[withBusy.length - 1].exclude, "excluded sinks to the bottom");

// live fingerprints, identity comes from what the server reports running
// the shapes below are /props payloads shaped like a real one
const propsDeskA = {
  model_path: "/nix/store/g5qa73l80jiz3af1a9rkgc8xp025v4dc-box-a-model-iq3ks/Model-Alpha-IQ3KS-00001-of-00003.gguf",
  model_alias: "model-alpha",
  model_ftype: "IQ2_S - 2.5 bpw",
  total_slots: 1,
  bos_token: "<tool_call>",
  eos_token: "",
  default_generation_settings: { n_ctx: 32768 },
};
const propsGpuA = { ...propsDeskA, default_generation_settings: { n_ctx: 262144 } };
const propsHomeA = {
  ...propsDeskA,
  model_path: "/nix/store/9xzpax2x06hk4j5nsr0lyzdfz5pb8l9m-box-a-model-iq3ks/Model-Alpha-IQ3KS-00001-of-00003.gguf",
  model_alias: "/nix/store/9xzpax2x06hk4j5nsr0lyzdfz5pb8l9m-box-a-model-iq3ks/Model-Alpha-IQ3KS-00001-of-00003.gguf",
  bos_token: "<|begin|>",
  default_generation_settings: { n_ctx: 262144 },
};

assert.ok(fingerprintProps(propsDeskA), "a real props payload fingerprints");
assert.notEqual(fingerprintProps(propsDeskA), fingerprintProps(propsGpuA), "context size separates two boxes");
assert.equal(
  fingerprintProps({ ...propsDeskA, is_sleeping: true, default_generation_settings: { n_ctx: 32768, temperature: 0.1, seed: 7 } }),
  fingerprintProps(propsDeskA),
  "volatile fields (sleeping, sampling params) do NOT change identity",
);
assert.equal(fingerprintProps(null), null, "no props → unknown identity");
assert.equal(fingerprintProps({ total_slots: 1 }), null, "props without model_path → unknown");

// grouping, same fingerprint means one server, and canonical is the most local address
const fpDeskA = fingerprintProps(propsDeskA);
const fpGpuA = fingerprintProps(propsGpuA);
const fpHomeA = fingerprintProps(propsHomeA);
const entries = [
  { provider: "desk1", kind: "lan", fp: fpDeskA, hostPort: "192.168.99.12:8080" },
  { provider: "desk1_vpn", kind: "tailnet", fp: fpDeskA, tsHost: "desk1", hostPort: "100.99.123.236:8080" },
  { provider: "gpu1", kind: "lan", fp: fpGpuA, hostPort: "192.168.99.20:8080" },
  { provider: "gpu1_vpn", kind: "tailnet", fp: fpGpuA, tsHost: "gpu1", hostPort: "100.99.94.99:8080" },
  { provider: "home1-vpn", kind: "tailnet", fp: fpHomeA, tsHost: "home1", hostPort: "100.99.101.90:8095" },
  { provider: "mini1-vpn", kind: "tailnet", fp: null, tsHost: "mini1", hostPort: "100.99.115.0:8095" }, // 401 on /props
];
const group = groupProviders(entries);
assert.equal(group.get("desk1_vpn"), "desk1", "tailnet address folds into the LAN name (same live config)");
assert.equal(group.get("desk1"), "desk1", "LAN entry is its own canonical");
assert.equal(group.get("gpu1_vpn"), "gpu1", "second box folds independently");
assert.equal(group.get("home1-vpn"), "home1-vpn", "distinct box stays its own server");
assert.equal(group.get("mini1-vpn"), "mini1-vpn", "unfingerprintable server stays its own (fail-open)");
assert.equal(new Set(group.values()).size, 4, "4 physical servers from 6 models.json entries");

// contradiction guard, two different machines serving a byte-identical config
const twin = { provider: "alpha", kind: "tailnet", fp: fpDeskA, tsHost: "alpha", hostPort: "100.99.1.1:8080" };
const other = { provider: "beta", kind: "tailnet", fp: fpDeskA, tsHost: "beta", hostPort: "100.99.2.2:8080" };
const clash = groupProviders([twin, other]);
assert.equal(clash.get("beta"), "beta", "tailscale says two hostnames → never merged, even with identical fingerprints");

// same box with two llama.cpp processes on two ports is two distinct slots
const boxA = { provider: "home1-model-a", kind: "tailnet", fp: fpHomeA, tsHost: "home1", hostPort: "100.99.101.90:8095" };
const boxB = { provider: "home1-model-b", kind: "tailnet", fp: fpGpuA, tsHost: "home1", hostPort: "100.99.101.90:8081" };
const twoProcs = groupProviders([boxA, boxB]);
assert.notEqual(twoProcs.get("home1-model-a"), twoProcs.get("home1-model-b"), "shared hostname is not shared identity — different ports stay separate");

// identical url is the same server even with nothing fingerprinted
const dup = groupProviders([
  { provider: "one", kind: "lan", fp: null, hostPort: "192.168.99.51:8080" },
  { provider: "two", kind: "lan", fp: null, hostPort: "192.168.99.51:8080" },
]);
assert.equal(dup.get("two"), "one", "same host:port → same server");

// machine labels from a LAN CurAddr proof, the two boxes of an identical-config fleet stay two servers
// an unlabeled entry between two labeled ones must not bridge them, the chain used to merge transitively
const chain = [
  { provider: "alpha-lan", kind: "lan", fp: fpDeskA, host: "192.***.99.21", tsHost: "alpha" },
  { provider: "quiet-lan", kind: "lan", fp: fpDeskA, host: "192.***.99.22" },
  { provider: "beta-lan", kind: "lan", fp: fpDeskA, host: "192.***.99.23", tsHost: "beta" },
];
const chainGroup = groupProviders(chain, { strict: true });
assert.equal(chainGroup.get("quiet-lan"), "alpha-lan", "one labeled and one unlabeled still merge fail-open, the twin invariant");
assert.notEqual(chainGroup.get("beta-lan"), chainGroup.get("alpha-lan"), "and the unlabeled middle does not bridge two known machines");
const chainRev = groupProviders([...chain].reverse(), { strict: true });
assert.equal(chainRev.get("quiet-lan"), "beta-lan", "the block holds in either order, the quiet entry joins whichever labeled machine it met first");

// strict same-address tightening, tailscale answered and neither entry carries a label
const quietA = { provider: "quiet-a", kind: "lan", fp: fpDeskA, host: "192.***.99.31" };
const quietB = { provider: "quiet-b", kind: "lan", fp: fpDeskA, host: "192.***.99.32" };
const quietSplit = groupProviders([quietA, quietB], { strict: true });
assert.notEqual(quietSplit.get("quiet-a"), quietSplit.get("quiet-b"), "strict: two unlabeled addresses on different hosts are two machines");
const quietSame = groupProviders([{ ...quietA }, { ...quietB, host: quietA.host }], { strict: true });
assert.equal(quietSame.get("quiet-b"), "quiet-a", "strict only separates different addresses, one host stays one server");
const quietOpen = groupProviders([quietA, quietB]);
assert.equal(quietOpen.get("quiet-b"), "quiet-a", "no tailscale data: the fingerprint merges them, fail-open stands");

// both faces of one twin proven to a single machine, the label folds them even under strict
const twinProof = groupProviders(
  [
    { provider: "twin-lan", kind: "lan", fp: fpDeskA, host: "192.***.99.41", tsHost: "gamma" },
    { provider: "twin-vpn", kind: "tailnet", fp: fpDeskA, host: "***.***.*.41", tsHost: "gamma" },
  ],
  { strict: true },
);
assert.equal(twinProof.get("twin-vpn"), "twin-lan", "one machine label on both faces folds them, LAN stays canonical");

// lease keys ride the live grouping, so both addresses claim the same slot
assert.equal(canonicalOf("desk1_vpn", group), "desk1");
assert.equal(canonicalOf("brand-new-provider", group), "brand-new-provider", "unknown provider is its own identity (fail-open)");
assert.ok(KIND_RANK.lan < KIND_RANK.tailnet, "LAN preferred over tailnet as connection order");
assert.equal(hostKind("192.168.99.12"), "lan");
assert.equal(hostKind("100.99.94.99"), "tailnet");

// fleet dedup, one entry per server, LAN first and the polled address wins
const idOf = (p) => group.get(p) ?? p;
const twins = [
  { provider: "desk1_vpn", id: "model-a", baseUrl: "http://100.99.123.236:8080/v1" },
  { provider: "desk1", id: "model-a", baseUrl: "http://192.168.99.12:8080/v1" },
];
assert.deepEqual(dedupeFleet(twins, idOf).map((m) => m.provider), ["desk1"], "one entry, LAN address represents by default");
assert.deepEqual(
  dedupeFleet(twins, idOf, new Map([["desk1", "desk1_vpn"]])).map((m) => m.provider),
  ["desk1_vpn"],
  "the address that actually answers polling represents (LAN asleep → tailnet works)",
);
const boxes = [
  { provider: "home1-vpn", id: "m", baseUrl: "http://100.99.101.90:8095/v1" },
  { provider: "mini1-vpn", id: "m", baseUrl: "http://100.99.115.0:8095/v1" },
];
assert.equal(dedupeFleet(boxes, idOf).length, 2, "distinct boxes stay separate entries");
const allSix = entries.map((e) => ({ provider: e.provider, id: "model-a", baseUrl: `http://${e.hostPort}/v1` }));
assert.equal(dedupeFleet(allSix, idOf).length, 4, "6 models.json entries → 4 live servers");

// session identity, a session must never be counted as a foreign holder of its own lease
// and a pid alone is never proof of identity
// pids collide across hosts, which would silently ignore a real remote holder
const SELF = { sessionId: "pi-laptop-2911463", hostname: "laptop", pid: 2911463 };
assert.equal(isSelfRecord(SELF, { sessionId: "pi-laptop-2911463", hostname: "desk1", pid: 999 }), true, "same session id over any address is us");
assert.equal(isSelfRecord(SELF, { sessionId: "pi-other-1", hostname: "laptop", pid: 2911463 }), true, "same host + same pid is us even if the id differs");
assert.equal(isSelfRecord(SELF, { sessionId: "pi-desk1-2911463", hostname: "desk1", pid: 2911463 }), false, "SAME pid on ANOTHER host is a real holder — must not be ignored");
assert.equal(isSelfRecord(SELF, { sessionId: "pi-desk1-7", hostname: "desk1", pid: 7 }), false, "a different session elsewhere is someone else");
assert.equal(isSelfRecord(SELF, { sessionId: "", hostname: "", pid: 0 }), false, "empty fields are not identity");

// lease idle policy, the window the holder offers and what peers do with it
for (const [want, got] of [[5, 5], [7, 5], [8, 10], [9, 10], [10, 10], [12, 10], [13, 15], [15, 15], [20, 15], [25, 30], [30, 30], [45, 60], [50, 60], [60, 60], [1000, 60], [0, 30], [undefined, 30], ["nope", 30]]) {
  assert.equal(snapLeaseIdleMin(want), got, `idle window ${String(want)} snaps to ${got} min (nearest interval, ties up)`);
}
// a tie between two intervals keeps at least what was asked, it never halves the hold
assert.equal(snapLeaseIdleMin(12.5), 15, "12.5 sits midway between 10 and 15 and must not be held for 10");
assert.equal(snapLeaseIdleMin(22.5), 30, "a midway ask rounds up to the longer hold");
assert.deepEqual([...LEASE_IDLE_CHOICES_MIN], [5, 10, 15, 30, 60], "the offered intervals are 5, 10, 15, 30 and 60");
// a peer's name for the box it holds is printed as-is, so it takes the same bound as a key part
assert.equal(saneName("box_b/Model-Alpha"), "box_b/Model-Alpha", "a normal claim name survives");
assert.equal(saneName("  box_b/Model-Alpha  "), "box_b/Model-Alpha", "surrounding space is trimmed");
assert.equal(saneName("two words"), "", "whitespace inside is not a name");
assert.equal(saneName(`srv-${"a".repeat(80)}`), "", "a peer cannot print a line of its own length");
assert.equal(saneName("x".repeat(81)), "", "over 80 chars is dropped");
assert.equal(saneName(null), "", "absent is empty");
assert.equal(saneName(7), "", "a number is not a name");
assert.equal(claimGraceMs(30 * 60_000), 5 * 60_000, "grace is capped at 5 min, not half an hour");
assert.equal(claimGraceMs(1500), 750, "short (test-sized) windows get a proportionate grace");

const NOW = 1_700_000_000_000;
const sig = (over) => ({ leaseExpired: false, leaseIdleMs: 30 * 60_000, leaseActiveAt: NOW, holderNow: NOW, lastSeen: NOW, now: NOW, ...over });
assert.equal(claimRespected("srv-1/m", sig({})), true, "a claim used inside its window is respected");
assert.equal(claimRespected("srv-1/m", sig({ leaseExpired: true })), false, "the holder saying it released is decisive");
assert.equal(claimRespected("srv-1/m", sig({ leaseActiveAt: NOW - 31 * 60_000 })), true, "31 min idle is inside window+grace — the holder itself releases at its window");
assert.equal(claimRespected("srv-1/m", sig({ leaseActiveAt: NOW - 36 * 60_000 })), false, "past window+grace the claim is bypassed: an asleep, crashed, or old-build holder cannot block us");
assert.equal(claimRespected("srv-1/m", sig({ leaseIdleMs: null, leaseActiveAt: NOW - 5 * 3600_000 })), true, "auto-release OFF is honoured: held indefinitely");
assert.equal(claimRespected("srv-1/m", sig({ leaseIdleMs: null, leaseActiveAt: null })), true, "an older build publishing no timing data is respected normally");
assert.equal(claimRespected(null, sig({})), false, "no claim, nothing to respect");
// Machine clock drift is removed from the holder's own timestamp, so it can
// neither stretch nor shrink the window.
assert.equal(claimRespected("srv-1/m", sig({ holderNow: NOW + 10 * 60_000, leaseActiveAt: NOW + 10 * 60_000 - 31 * 60_000 })), true, "a holder 10 min ahead is judged on OUR clock");
assert.equal(claimRespected("srv-1/m", sig({ holderNow: NOW - 10 * 60_000, leaseActiveAt: NOW - 10 * 60_000 - 41 * 60_000 })), false, "and so is a holder 10 min behind");

// A missing holder clock is not a skew of decades.
// Number(null) is 0, so a peer publishing no parseable ts used to be corrected by about fifty
// years, which made every claim from it look eternally fresh and silently switched idle release
// off for that peer, so its box stayed blocked until the process died.
assert.equal(claimRespected("srv-1/m", sig({ holderNow: null, leaseActiveAt: NOW - 36 * 60_000 })), false, "a null holder clock must not freeze the judgement");
assert.equal(claimRespected("srv-1/m", sig({ holderNow: null, leaseActiveAt: NOW - 60_000 })), true, "a fresh claim from the same peer is still respected");
assert.equal(claimRespected("srv-1/m", sig({ holderNow: 0, lastSeen: 0, leaseActiveAt: NOW - 36 * 60_000 })), false, "zero clocks are no evidence at all");
assert.equal(claimRespected("srv-1/m", sig({ holderNow: NOW - 365 * 24 * 3600_000, leaseActiveAt: NOW - 36 * 60_000 })), false, "an absurd skew is dropped rather than trusted");

// quant from live server evidence
// models.json ids say nothing about the weights actually loaded, one id on a 262k box and a 32k box, iq3 on one machine and ternary on another
// /props says what is really being served
assert.equal(quantQuality("Model-B-TQ2_0.gguf"), 1.8, "ternary TQ2 is the weakest family, not mid quality");
assert.equal(quantQuality("/nix/store/x-box-a-model-iq3ks/Model-Alpha-IQ3KS-00001-of-00003.gguf"), 4.5, "quant read from the file being served");
assert.equal(bpwOf("IQ2_S - 2.5 bpw"), 2.5, "bpw parsed from /props model_ftype");
assert.ok(bpwQuality(8) > bpwQuality(4) && bpwQuality(4) > bpwQuality(2), "bpw quality is monotonic");

const served = profileFromServer({
  idOrName: "model-alpha",
  modelPath: "/nix/store/aaa-box-a-model-iq3ks/Model-Alpha-IQ3KS-00001-of-00003.gguf",
  ftype: "IQ2_S - 2.5 bpw",
});
assert.equal(served.quality, 4.5, "the served FILE beats /props model_ftype (which misreports multi-shard GGUFs)");
const ternary = profileFromServer({ idOrName: "model-alpha-box-b-model-b", modelPath: "/nix/store/ccc-vpn1/models/Alpha-B/Alpha-B-TQ2_0.gguf" });
assert.ok(ternary.quality < served.quality, "a ternary box ranks below an iq3 box of the same family");
assert.equal(profileFromServer({ idOrName: "model-alpha-box-b-model-b" }).quality, 5, "no server evidence falls back to the name-based guess");
// the capability bump must survive /props answering, or one machine ranks 20 points differently
// depending on whether /props was up when it was last polled
const sized = profileFromServer({ idOrName: "gamma-c-80b", modelPath: "/nix/store/x/Gamma-C-80B-Q4_K_M.gguf" });
assert.ok(sized.quality >= 9, `a quant named by the served path still gets the size bump (got ${sized.quality})`);
assert.equal(
  profileFromServer({ idOrName: "gamma-c-80b" }).quality,
  sized.quality,
  "the same machine scores the same with and without /props",
);

// capacity, the window a server is actually running
assert.ok(capacityScore(262144) > capacityScore(131072) && capacityScore(131072) > capacityScore(32768), "capacity grows with n_ctx");
assert.equal(capacityScore(null), 5, "unknown capacity is neutral");
assert.ok(capacityScore(8192) < 4, "an 8k window is a poor landing spot");

// sameness, how close the weights are to what this conversation runs on
const IQ3 = { idOrName: "model-alpha", modelPath: "/nix/store/aaa-box-a-model-iq3ks/Model-Alpha-IQ3KS-00001-of-00003.gguf" };
const IQ3_OTHER_PATH = { idOrName: "model-alpha", modelPath: "/nix/store/bbb-copy/Model-Alpha-IQ3KS-00002-of-00003.gguf" };
const IQ3_REENCODED = { idOrName: "model-alpha", modelPath: "/nix/store/ddd/Model-Alpha-IQ3_KS.gguf" };
const IQ4_FILE = { idOrName: "model-alpha", modelPath: "/nix/store/eee/Model-Alpha-Q4_K_M.gguf" };
const TERNARY_BOX = { idOrName: "model-alpha-box-b-model-b", modelPath: "/nix/store/ccc-vpn1/models/Alpha-B/Alpha-B-TQ2_0.gguf" };
const OTHER_FAMILY = { idOrName: "gamma-c-8b", modelPath: "/nix/store/fff/Gamma-Instruct-8B-Q4_K_M.gguf" };
// the sameness ladder, widest to narrowest
// it is what makes a migration land on a box that behaves like the one being left
assert.equal(samenessScore(IQ3, IQ3_OTHER_PATH), 10, "the same weights from another store path or shard are the SAME model");
assert.equal(samenessScore(IQ3, IQ3_REENCODED), 9, "same family + same quant from a different file is a near-equivalent box");
assert.ok(samenessScore(IQ3, IQ4_FILE) < 9 && samenessScore(IQ3, IQ4_FILE) >= 5, "same family, different quant: close but a real change");
assert.ok(samenessScore(IQ3, TERNARY_BOX) < samenessScore(IQ3, IQ4_FILE), "a ternary fork is further away than a re-quant of the same file");
assert.equal(samenessScore(IQ3, OTHER_FAMILY), 1, "a different model is not a stand-in for this conversation");
assert.equal(samenessScore(IQ3, null), 5, "unknown evidence is neutral");

// size is part of the model, so eviction cannot read a small build as a stand-in for a big one
// a conversation that fills a 32k box has to be compacted again onto a 4b build of the same family
const ALPHA_8B = { idOrName: "model-alpha-8b", modelPath: "/nix/store/ggg/Model-Alpha-8B-IQ3_K_S.gguf" };
const ALPHA_4B = { idOrName: "model-alpha-4b", modelPath: "/nix/store/ggg/Model-Alpha-4B-IQ3_K_S.gguf" };
const ALPHA_8B_OTHER = { idOrName: "model-alpha-8b", modelPath: "/nix/store/hhh/Model-Alpha-8B-IQ3_K_S.gguf" };
const ALPHA_16B = { idOrName: "model-alpha-16b", modelPath: "/nix/store/jjj/Model-Alpha-16B-IQ3_K_S.gguf" };
assert.ok(familyTokens(ALPHA_4B).includes("4b"), "a size written with its letters is kept, it is what tells two builds apart");
assert.ok(!familyTokens(IQ3).some((t) => /^\d+$/.test(t)), "shard digits say nothing about the model");
assert.ok(samenessScore(ALPHA_8B, ALPHA_4B) < samenessScore(ALPHA_8B, ALPHA_8B_OTHER), "a much smaller build of the same family is a worse landing spot than one of the same size");
assert.ok(samenessScore(ALPHA_8B, ALPHA_8B_OTHER) >= 8, "same family, same size, same quant from another file is still a near-equivalent box");
// direction matters, compacting down loses context and ability, moving up to a bigger sibling keeps everything
assert.ok(samenessScore(ALPHA_16B, ALPHA_8B) <= 4, "compacting onto a smaller same-family build stays punished");
assert.ok(samenessScore(ALPHA_8B, ALPHA_16B) >= 5.5, "moving up to a bigger same-family build is not punished");

// warm prefix cache separates two boxes serving the identical model, the only signal that does
const WARM_BOX = { key: "srv-warm/m", provider: "warm", label: "warm/alpha", modelProfile: parseModelProfile("model-alpha-iq3_ks"), kind: "lan", rttMs: 2, nCtx: 262144, warm: true };
const COLD_BOX = { ...WARM_BOX, key: "srv-cold/m", provider: "cold", label: "cold/alpha", rttMs: 1 };
const warmRanked = rankCandidates([COLD_BOX, WARM_BOX], "code");
assert.ok(warmRanked[0].warm && warmRanked[1].warm, "both warm boxes outrank the closer cold one on the same model");
assert.ok(rankLine(warmRanked[0]).includes("warm prefix cache"), "the rank line says why the warm box wins");

// availability beats fit, an idle worse box outranks a busy perfect one
const PERFECT = { key: "srv-big/m", provider: "big", label: "big/m", modelProfile: { quality: 9.5, speedEst: 9, sizeB: 8, activeB: null }, kind: "loopback", nCtx: 262144, same: 10 };
const OKAY_IDLE = { ...PERFECT, key: "srv-small/m", provider: "small", label: "small/m", modelProfile: { quality: 4, speedEst: 8, sizeB: 3, activeB: null }, nCtx: 32768, same: 4 };
const BUSY_PERFECT = { ...PERFECT, key: "srv-busy/m", provider: "busy", label: "busy/m", exclude: "busy 1/1" };
const fitRanked = rankForFit([BUSY_PERFECT, OKAY_IDLE, PERFECT]);
assert.equal(fitRanked[0].key, "srv-big/m", "the best-fit idle box is the landing spot");
assert.ok(
  fitRanked.findIndex((r) => r.exclude) > fitRanked.findIndex((r) => !r.exclude),
  "every usable box ranks before any excluded one, however perfect its fit",
);
assert.ok(
  fitRanked.findIndex((r) => r.key === "srv-small/m") < fitRanked.findIndex((r) => r.key === "srv-busy/m"),
  "a worse-fit IDLE box beats a perfect-fit BUSY one — busy means waiting or colliding",
);

// tie-breaks must not fall through to alphabetical registry order
// that is how a 32k box won a migration against an identical 262k one
const TIE_SMALL = { key: "srv-a/m", provider: "desk1", label: "desk1/alpha", modelProfile: { quality: 5, speedEst: 5, sizeB: null, activeB: null }, kind: "loopback", nCtx: 32768 };
const TIE_BIG = { ...TIE_SMALL, key: "srv-b/m", provider: "gpu1", label: "gpu1/alpha", nCtx: 262144 };
const tied = rankCandidates([TIE_SMALL, TIE_BIG], "code");
assert.equal(tied[0].label, "gpu1/alpha", "equal scores pick the roomier box, not the alphabetically first one");
assert.equal(rankForFit([TIE_SMALL, TIE_BIG])[0].label, "gpu1/alpha", "and the same for fit ranking");

// capacity beats distance, a conversation with a long history should land on the far but 8x roomier box
// and a cramped box must never be best fit while a roomy same-weights box is idle
// this is the desk1 bug
const CRAMPED_LAN = { key: "srv-tiny/m", provider: "desk1", label: "desk1/alpha", modelProfile: { quality: 4.5, speedEst: 5, sizeB: null, activeB: null }, kind: "lan", rttMs: 5, nCtx: 32768, same: 10 };
const ROOMY_TAILNET = { ...CRAMPED_LAN, key: "srv-huge/m", provider: "far1", label: "far1/alpha", kind: "tailnet", rttMs: 25, nCtx: 262144 };
const fitPick = rankForFit([CRAMPED_LAN, ROOMY_TAILNET])[0];
assert.equal(fitPick.label, "far1/alpha", `the roomier box wins the fit even from further away (got ${fitPick.label})`);
assert.ok(ROOMY_TAILNET.nCtx / CRAMPED_LAN.nCtx >= 8, "sanity: the example really is 8x the window");

// tattletale attribution, a busy or token-growing server no known session owns is a foreign client
assert.equal(foreignActivity("srv-a", true, false, []), true, "busy with no owners is foreign");
assert.equal(foreignActivity("srv-a", true, false, ["srv-a/m"]), false, "a lease key on the server attributes it");
assert.equal(foreignActivity("srv-a", false, true, ["srv-b/m"]), true, "token growth on an unowned server is foreign");
assert.equal(foreignActivity("srv-a", false, true, ["srv-a/m"]), false, "and our own active key attributes it");
assert.equal(foreignActivity("srv-a", false, false, []), false, "a quiet server never tattles");
assert.equal(foreignActivity("srv-a", true, false, ["srv-ab/m"]), true, "a sibling identity is not an owner");

// the notice waits for a second consecutive observation, one tail from our own finished request is not enough
assert.equal(tattleStep(false, false, false), "clear", "a quiet server clears any state");
assert.equal(tattleStep(true, false, false), "arm", "the first foreign observation only arms");
assert.equal(tattleStep(false, true, false), "clear", "one quiet poll disarms a pending server");
assert.equal(tattleStep(true, true, false), "notify", "a second consecutive observation notifies");
assert.equal(tattleStep(true, true, true), "hold", "a confirmed episode stays quiet");

// the tattletale mode, config keeps the legacy boolean and the new strings, unset falls back to leased
assert.equal(tattleModeOf(false), "off", "legacy false is off");
assert.equal(tattleModeOf(true), "all", "legacy true is all");
assert.equal(tattleModeOf(undefined), "leased", "unset is leased");
assert.equal(tattleModeOf("all"), "all", "the all string passes through");
assert.equal(tattleModeOf("leased"), "leased", "the leased string passes through");
assert.equal(tattleModeOf(" OFF "), "off", "a padded uppercase string still parses");
assert.equal(tattleModeOf(42), "leased", "a number is not a mode and falls back to leased");

// which servers a mode watches, leased matches only the held lease's own server
assert.equal(tattleWatches("all", "srv-a", null), true, "all watches every server even with no lease");
assert.equal(tattleWatches("leased", "srv-a", "srv-a"), true, "leased watches the held lease's server");
assert.equal(tattleWatches("leased", "srv-b", "srv-a"), false, "leased ignores every other server");
assert.equal(tattleWatches("leased", "srv-a", null), false, "leased with no lease held watches nothing");
assert.equal(tattleWatches("off", "srv-a", "srv-a"), false, "off watches nothing at all");

// the request a session leaves behind keeps running after that session ends and stops publishing keys, so
// the last keys it showed keep owning the server while it reads busy and release the moment it reads quiet
const graced = new Map([["srv-a/m", 1000], ["srv-b/m", 1000], ["srv-c/m", 500]]);
assert.deepEqual(graceKeys(graced, (id) => id !== "srv-b", 2_000, 10_000), ["srv-a/m", "srv-c/m"], "a busy server keeps a vanished session's key, a quiet one releases it");
assert.equal(graced.has("srv-b/m"), false, "a quiet server's grace key leaves the map");
assert.deepEqual(graceKeys(graced, () => true, 2_000, 1_000), ["srv-a/m"], "the cap expires an old key even while its server stays busy");

// fleet-relative decode, the fastest measured box is 10 and the rest land as a percentage of it
{
  const base = { modelProfile: { quality: 5, speedEst: 5, sizeB: 3, activeB: null }, kind: "lan", nCtx: 262144, same: 10 };
  const fast = { key: "srv-f/m", provider: "f", ...base, bench: { tps: 100 } };
  const slow = { key: "srv-g/m", provider: "g", ...base, bench: { tps: 35 } };
  assert.equal(relativeDecodeScore(100, 100), 10, "the fastest measured box scores 10");
  assert.equal(relativeDecodeScore(50, 100), 5, "half the fleet top lands at 5");
  assert.equal(relativeDecodeScore(35, 100), 3.5, "a third of the fleet top lands at 3.5");
  assert.equal(fleetDecodeCeiling([slow, fast]), 100, "the ceiling is the fleet's fastest decode");
  assert.equal(fleetDecodeCeiling([{ key: "x", provider: "x", ...base }]), null, "no measurements means no ceiling and the old ruler stays");
  const ranked = rankCandidates([fast, slow], "light");
  assert.equal(ranked[0].key, "srv-f/m", "the faster box wins a speed-weighted class");
  const gap = ranked[0].perf - ranked[1].perf;
  assert.ok(gap > 4, `a 3x decode gap moves perf by ${gap.toFixed(1)}, not zero`);
  assert.ok(rankLine(ranked[0]).includes("bench 100 decode tok/s"), "the line names the source the score used");
  assert.ok(!rankLine(ranked[0]).includes("est speed"), "no stale est speed sits beside a bench number");
  const cold = rankCandidates([{ ...fast, bench: undefined }], "light");
  assert.ok(!rankLine(cold[0]).includes("bench"), "an unbenchmarked line keeps the old display");
}

// the rank table has a header and aligned columns, notes run last so numbers never shift
{
  const base = { modelProfile: { quality: 5, speedEst: 5, sizeB: 3, activeB: null }, kind: "lan", nCtx: 262144, same: 10 };
  const ranked = rankCandidates([
    { key: "srv-a/m", provider: "a", label: "short", ...base, bench: { tps: 100, prefillTps: 230, qualityByClass: { light: 9 } } },
    { key: "srv-b/m", provider: "b", label: "a much longer model name here", ...base, exclude: "busy 1/1" },
  ], "light");
  const table = rankTable(ranked);
  assert.ok(table[0].startsWith("#  box") && table[0].includes("decode") && table[0].includes("prefill") && table[0].includes("quality"), "the header names every column in plain words");
  assert.ok(!table[0].includes("bench q"), "no cryptic bench header survives");
  assert.ok(table[1].startsWith("#1 short"), `the usable row ranks first: ${table[1]}`);
  assert.ok(table[2].includes("EXCLUDED: busy 1/1") && table[2].trimStart().startsWith("-"), `the excluded row keeps its reason: ${table[2]}`);
  assert.ok(table[1].includes("100") && table[1].includes("230"), `speed lands as plain tok/s numbers: ${table[1]}`);
  assert.ok(rankFormulaText("code").includes("60% quality") && rankFormulaText("code").includes("35% locality"), "the title states the real weights, straight from the live tables");
}

// the subagent allowlist, absent means today's default of fleet hosts only and no api provider
{
  assert.equal(subagentAllowed("srv-a/M", undefined, true), true, "absent keeps a fleet box enabled");
  assert.equal(subagentAllowed("openai/gpt-x", undefined, false), false, "absent leaves an api provider disabled");
  assert.equal(subagentAllowed("openai/gpt-x", ["openai/gpt-x"], false), true, "an explicit list enables the api row");
  assert.equal(subagentAllowed("srv-a/M", ["openai/gpt-x"], true), false, "a list that names nothing else closes the box");
  assert.equal(subagentAllowed("srv-a/M", [], true), false, "an empty list means no subagent at all, even a fleet box");
  assert.deepEqual(normalizeSubagentAllow(undefined), undefined, "absent config leaves the default alone");
  assert.deepEqual(normalizeSubagentAllow("openai/gpt-x"), undefined, "a value that is not an array never narrows the default");
  assert.deepEqual(
    normalizeSubagentAllow(["srv-a/M", { model: { provider: "openai", id: "gpt-x" } }, { provider: "cerebro", id: "M" }, 7, "noslash", {}]),
    ["srv-a/M", "openai/gpt-x", "cerebro/M"],
    "plain pairs and pi's scoped model shape both read, junk drops",
  );
  assert.deepEqual(normalizeSubagentAllow([]), [], "an explicit empty list survives as empty");
}

// the thinking ladder, a child process inherits no level from its caller so the level is chosen here
{
  assert.equal(thinkingLevelOf("high"), "high", "a level name reads");
  assert.equal(thinkingLevelOf("ultra"), undefined, "a name off the ladder is not a level");
  assert.equal(thinkingCapOf("any"), "any", "no bound");
  assert.equal(thinkingCapOf("session"), "session", "the caller's own level");
  assert.equal(thinkingCapOf("medium"), "medium", "a named level caps");
  assert.equal(thinkingCapOf("ultra"), "any", "an unrecognised cap falls back to no bound");
  assert.equal(thinkingCapOf(undefined), "any", "absent config leaves no bound");
  assert.equal(thinkingHint("reasoning"), "high", "reasoning work asks for the ceiling this fleet can serve");
  assert.equal(thinkingHint("light"), "off", "light work asks for no thinking at all");

  assert.deepEqual(supportedLevels({ reasoning: false }), ["off"], "a model without reasoning thinks only off");
  assert.deepEqual(supportedLevels({ reasoning: true }), ["off", "minimal", "low", "medium", "high"], "xhigh and max need an explicit mapping to be real");
  assert.deepEqual(supportedLevels({ reasoning: true, thinkingLevelMap: { high: "xhigh" } }), ["off", "minimal", "low", "medium", "high"], "a level mapped to another name stays a valid ask");
  assert.deepEqual(supportedLevels({ reasoning: true, thinkingLevelMap: { xhigh: "xhigh" } }).includes("xhigh"), true, "an explicit mapping makes xhigh real");
  assert.deepEqual(supportedLevels({ reasoning: true, thinkingLevelMap: { medium: null } }), ["off", "minimal", "low", "high"], "a level mapped to null is dropped");

  const REASONER = { reasoning: true };
  const MAPPER = { reasoning: true, thinkingLevelMap: { high: "xhigh" } };
  const FLAT = { reasoning: false };

  assert.deepEqual(resolveChildLevel({ ask: "high", cap: "any", model: REASONER }), { level: "high", asked: "high", clamped: false }, "no bound leaves an ask untouched");
  assert.deepEqual(resolveChildLevel({ hint: thinkingHint("reasoning"), cap: "any", model: MAPPER }), { level: "high", asked: "high", clamped: false }, "the class hint fills in when nothing was asked");
  assert.deepEqual(resolveChildLevel({ cap: "any", model: REASONER }), { clamped: false }, "nothing asked and nothing hinted means no flag at all");
  assert.deepEqual(resolveChildLevel({ ask: "high", cap: "session", caller: "off", model: REASONER }), { level: "off", asked: "high", clamped: true }, "a session cap at off holds a child down");
  assert.deepEqual(resolveChildLevel({ ask: "high", cap: "low", model: REASONER }), { level: "low", asked: "high", clamped: true }, "a named cap below the ask wins");
  assert.deepEqual(resolveChildLevel({ ask: "medium", cap: "session", caller: "high", model: REASONER }), { level: "medium", asked: "medium", clamped: false }, "a session cap above the ask changes nothing");
  assert.deepEqual(resolveChildLevel({ ask: "high", cap: "session", model: REASONER }), { level: "high", asked: "high", clamped: false }, "a session cap with no caller level bounds nothing");
  assert.deepEqual(resolveChildLevel({ ask: "xhigh", cap: "any", model: MAPPER }), { level: "high", asked: "xhigh", clamped: true }, "an ask the model has no mapping for walks down, never up to max");
  assert.deepEqual(resolveChildLevel({ ask: "high", cap: "any", model: FLAT }), { level: "off", asked: "high", clamped: true }, "a model without reasoning thinks off");
  assert.deepEqual(resolveChildLevel({ ask: "high", cap: "any", model: {} }), { level: "high", asked: "high", clamped: false }, "a model we have not read yet keeps the ask and pi decides");
  assert.deepEqual(resolveChildLevel({ ask: "high", cap: "low", model: {} }), { level: "low", asked: "high", clamped: true }, "an unknown model is still bound by the cap");
  assert.deepEqual(
    resolveChildLevel({ ask: "low", cap: "any", model: { reasoning: true, thinkingLevelMap: { low: null, minimal: null } } }),
    { level: "off", asked: "low", clamped: true },
    "a gap below the ask falls to the nearest level at or below it and never rounds up",
  );
  assert.deepEqual(resolveChildLevel({ ask: "ultra", hint: "medium", cap: "any", model: REASONER }), { level: "medium", asked: "medium", clamped: false }, "a typo in the argument never reaches the spawn, the hint wins");
}

console.log("score.test.mjs: all assertions passed");

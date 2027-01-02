// slice-of-pi, tailscale fleet control for pi, peer-to-peer with no central server
// /lease claims this session's model, every session serves GET /lease on 8790 and up, and peers poll each other
// a dead session stops answering and vanishes at the next peer poll, so there is no TTL bookkeeping and nothing to deploy
// a model claimed elsewhere is blocked here, red in /models, and a built-in selection onto it is reverted naming the holder
// fail-open by construction, an unreachable peer claims nothing
// fleet slot state comes from each llama.cpp provider's /slots endpoint
// fleet_subagent and /lease dispatch run a headless pi --print on an idle unclaimed fleet slot
// config lives in ~/.pi/agent/slice-of-pi.json with fleetPortBase and pollMs, or env SLICE_OF_PI_PORT and SLICE_OF_PI_POLL_MS

import { spawn, execFile } from "node:child_process";
import { hostname, homedir, tmpdir } from "node:os";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import http from "node:http";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { calculateContextTokens, getLastAssistantUsage, getSettingsListTheme } from "@earendil-works/pi-coding-agent";
import { Container, Text, type Component, matchesKey, type SettingItem, SettingsList, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { createHash } from "node:crypto";
import {
  claimRespected,
  claimSigOf,
  claimSigned,
  classifyTaskText,
  dedupeFleet as dedupeFleetPure,
  fingerprintProps,
  type BenchEvidence,
  foreignActivity,
  graceKeys,
  groupProviders,
  hostKind,
  isSelfRecord,
  KIND_RANK,
  LEASE_IDLE_CHOICES_MIN,
  parseModelProfile,
  profileFromServer,
  rankCandidates,
  rankForFit,
  rankLine,
  rankFormulaText,
  rankTable,
  resolveChildLevel,
  supportedLevels,
  thinkingCapOf,
  thinkingHint,
  thinkingLevelOf,
  subagentAllowed,
  normalizeSubagentAllow,
  samenessScore,
  fileKey,
  ctxLabel,
  queueCounts,
  saneName,
  snapLeaseIdleMin,
  tattleModeOf,
  tattleWatches,
  tattleStep,
  type TattleMode,
  type Candidate,
  type HostKind,
  type RankedCandidate,
  type ServerEvidence,
  type ServerIdentityInput,
  type TaskClass,
  THINKING_LEVELS,
  type ThinkingCap,
  type ThinkingLevel,
} from "./scoring.ts";
import {
  SUITE_VERSION,
  appendQualityRun,
  makeSuite,
  modelIdentityOf,
  parseGsm8kRow,
  parseMmluRow,
  type BenchTask,
  aggregateQuality,
  benchEvidenceOf,
  benchFailureReason,
  rngOf,
  digestOf,
  parseSseCompletion,
  prefillRateFromPair,
  qualityPathOf,
  scoreResponses,
  speedPathOf,
  type QualityRecord,
  type SpeedRecord,
} from "./bench.ts";
import {
  childBodyLines,
  clip,
  createJournal,
  durOf,
  endedTurn,
  journalApply,
  journalSteer,
  keepPinned,
  lastToolName,
  panelHeight,
  parseTranscript,
  rosterWidth,
  scrollWindow,
  tailText,
  viewLines,
  type ViewLine,
  type ViewTint,
  type Journal,
} from "./transcript.ts";

// pi does not export its Model type, and this is the object ctx.model hands us
type Model = NonNullable<ExtensionContext["model"]>;

// identity, the plugin is slice-of-pi, and npm needed a distinct name because slice-of-pi is taken
const PKG_ID = "slice-of-pi";
const NPM_NAME = "pi-slice-of-pi";
const ENV_PREFIX = "SLICE_OF_PI_";

// env lookup in SLICE_OF_PI_PORT style, one spelling, no fallback to hunt for
function envOf(name: string): string | undefined {
  return process.env[`${ENV_PREFIX}${name}`];
}

// one bounded config number, a bad value falls back rather than spinning the poll loop or holding a lease forever
function numOf(raw: unknown, fallback: number, min: number, max: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

// one capped fleet reply, a peer that streams a fat body is refused as the cap is passed
// every fleet reply is a small JSON document, and a chunked body carries no length, so the cap is on bytes read
export const FLEET_BODY_MAX = 65536;
export async function fleetText(res: Response, max = FLEET_BODY_MAX): Promise<string | null> {
  if (!res.ok) return null;
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) return null;
  const reader = res.body?.getReader();
  if (!reader) return null;
  const decode = new TextDecoder();
  let text = "";
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text;
    bytes += value?.byteLength ?? 0;
    if (bytes > max) {
      await reader.cancel();
      return null;
    }
    text += decode.decode(value, { stream: true });
  }
}

// one JSON domain type, the honest shape before callers narrow it
type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

// json stores land through a temp file and a rename, so a concurrent reader sees the old file or the new one and never half a file
function writeJsonAtomic(file: string, text: string): void {
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, text);
  renameSync(tmp, file);
}

// a fleet reply we could not read or could not parse is the same thing, no value
function parseJson(text: string | null): JsonValue {
  if (text === null) return null;
  try {
    return JSON.parse(text) as JsonValue;
  } catch {
    return null;
  }
}

// session entry customType, one spelling for reads and writes alike
function entryType(kind: string): string {
  return `${PKG_ID}-${kind}`;
}
function isEntryType(type: unknown, kind: string): boolean {
  return type === entryType(kind);
}

// the subagent providers we know how to hand work to, native is always available
const NATIVE_PROVIDER = PKG_ID;
// the chord that opens our children view, the settings file may name another
const CHILD_SHORTCUT = "alt+s";
// name to runner extension inside the package, empty means the first declared pi extension, a package with many extensions names its own
export const FOREIGN_PROVIDERS: Record<string, string> = {
  "pi-subagents": "",
  "billion-context": "",
  "pi-better-harness": "extensions/subagents/index.ts",
};

// the monitor each known provider owns, alt+s opens it instead of ours when that provider is selected
export const PROVIDER_MONITOR: Record<string, string> = { "pi-subagents": "subagents-fleet", "billion-context": "acp-fleet", "pi-better-harness": "subagents" };

// pi-subagents shows work owned by another extension in its fleet view, one display record per job
export type ProviderRunRecord = {
  id: string;
  sessionId: string;
  source: string;
  label: string;
  state: "running" | "completed" | "failed" | "stopped";
  startedAt: number;
  updatedAt: number;
  endedAt?: number;
  currentAction?: string;
};

export function providerRunRecord(
  job: { id: string; task: string; provider: string; modelId: string; startedAt: number },
  sessionId: string,
  state: ProviderRunRecord["state"],
  now: number,
): ProviderRunRecord {
  const rec: ProviderRunRecord = {
    id: job.id,
    sessionId,
    source: PKG_ID,
    label: clip(job.task, 160),
    state,
    startedAt: job.startedAt,
    updatedAt: now,
    currentAction: `${job.provider}/${job.modelId}`.slice(0, 160),
  };
  if (state !== "running") rec.endedAt = now;
  return rec;
}

export type ProviderRunApi = {
  registerExternalRun?: (run: ProviderRunRecord) => unknown;
  updateExternalRun?: (sessionId: string, id: string, patch: Partial<ProviderRunRecord>) => unknown;
};

// their update throws for an id it never saw and their register throws for one it did, so a row is written either way
export function writeProviderRun(api: ProviderRunApi, rec: ProviderRunRecord): void {
  // they take an absent end time on a live row, so a re-publish clears a stale one
  const patch = { state: rec.state, updatedAt: rec.updatedAt, endedAt: rec.endedAt, currentAction: rec.currentAction };
  try {
    api.updateExternalRun?.(rec.sessionId, rec.id, patch);
    return;
  } catch {
    // no row for this job yet, it was never registered or the registry died with an earlier process
  }
  try {
    api.registerExternalRun?.(rec);
  } catch {
    // their registry is full or a reload re-registered the same job, the row it holds stands
  }
}

// a package counts as a provider when it declares a pi extension entry that is really on disk
export function providerEntries(modulesDir: string, known: string[] = Object.keys(FOREIGN_PROVIDERS)): Array<{ name: string; entry: string }> {
  const found: Array<{ name: string; entry: string }> = [];
  for (const name of known) {
    try {
      const pkg = JSON.parse(readFileSync(`${modulesDir}/${name}/package.json`, "utf8")) as { pi?: { extensions?: string[] } };
      const rel = FOREIGN_PROVIDERS[name] || pkg?.pi?.extensions?.[0];
      if (rel && existsSync(join(modulesDir, name, rel))) found.push({ name, entry: join(modulesDir, name, rel) });
    } catch {
      // a package that is not installed or unreadable simply is not a provider
    }
  }
  return found;
}

// installed version, read from the package root one level up, so only package.json can drift
const PKG_VERSION: string = (() => {
  for (const rel of ["../package.json", "./package.json"]) {
    try {
      const j = JSON.parse(readFileSync(new URL(rel, import.meta.url), "utf8"));
      if ((j?.name === NPM_NAME || j?.name === PKG_ID) && typeof j.version === "string") return j.version;
    } catch {
      /* no manifest at this path */
    }
  }
  return "0.0.0-dev";
})();

const SLOTS_TIMEOUT_MS = 3000;
const DISCOVER_CACHE_MS = 60_000;
const IDENTITY_REFRESH_MS = 60_000; // re-fingerprint fleet /props this often
const PEER_STALE_MS = 15_000;
const FOREIGN_GRACE_MS = 120_000; // how long a vanished session's last keys keep owning a busy server

interface PeerSession {
  ip: string;
  port: number;
  pid: number;
  sessionId: string;
  // a peer host is read for self-detection only, it never reaches a notice
  hostname: string;
  model: string;
  // the server the holder is generating against right now, null when idle, so a peer can attribute busy samples
  active?: string | null;
  // the key we left on a model switch whose in-flight request is still generating, attributed until it goes quiet
  draining?: string | null;
  modelName?: string | null; // the holder's own name for that model
  leasing: string | null; // model key this session exclusively claims
  leasingFp?: string | null; // live /props fingerprint of the claimed server
  leasingName?: string | null; // how the claiming session names that server, display fallback
  childSids?: string[]; // subagent sessions this session spawned
  childKeys?: string[]; // model keys those children generate against, so peers attribute their traffic
  // published idle-release policy, peers judge the claim themselves because an idle session runs no turn that could flip a flag
  leaseActiveAt?: number | null; // epoch ms of the holder's last real use of the box, on the holder clock
  leaseIdleMs?: number | null; // idle window the holder declared, null means holds until released
  leaseExpired?: boolean; // holder released the claim for idleness
  holderNow?: number | null; // holder clock when we polled it, which removes skew
  claimSig?: string | null; // claim signature over the holder's own session, claim and timestamp
  subagents: number;
  ts: string;
  lastSeen: number;
}

interface SlotView {
  provider: string;
  state: "idle" | "busy" | "unreachable" | "error" | "external";
  busy: number | null;
  slots: number | null;
  url: string;
  error: string;
  checkedAt: number;
  via?: string; // variant provider actually polled, LAN twin or tailnet twin
  rttMs?: number; // measured while polling /slots, the locality signal
  tps?: number | null; // decode tok/s measured from /metrics deltas when the build serves it
  prefillTps?: number | null; // prefill tok/s measured from /slots progress deltas
  nCtx?: number | null; // context window the server is running per /props, its capacity
  kind?: HostKind; // address that answered, loopback or lan means this box is local to us
}

interface ProfileOverride {
  quality?: number; // 0..10, overrides quant and size inference
  tps?: number; // pretend measured decode throughput
  prefillTps?: number; // pretend measured prefill throughput
}

// exported for the config guard case in test/leaseidle.test.mjs
// a sidecar row is named <timestamp>_<session id>.jsonl, and the timestamp holds no underscore
export function sidOfSidecar(name: string): string | undefined {
  const under = name.indexOf("_");
  if (under < 0 || !name.endsWith(".jsonl")) return undefined;
  const sid = name.slice(under + 1, name.length - ".jsonl".length);
  return sid === "" ? undefined : sid;
}

// a sidecar is ownerless once its manifest is gone, since adoption deletes the manifest of any pid that died
export function orphanSidecars(names: string[], owned: (sid: string) => boolean): string[] {
  const out: string[] = [];
  for (const name of names) {
    const sid = sidOfSidecar(name);
    if (sid !== undefined && !owned(sid)) out.push(name);
  }
  return out;
}

const SHORTCUT_MODS = new Set(["ctrl", "shift", "alt", "super"]);

// pi-tui's own key names, pageUp and pageDown included, so a base key is never lowercased
const SHORTCUT_BASES = new Set(
  "abcdefghijklmnopqrstuvwxyz0123456789`-=[]\\;',./!@#$%^&*()_{}|~:<>?"
    .split("")
    .concat([
      "f1", "f2", "f3", "f4", "f5", "f6", "f7", "f8", "f9", "f10", "f11", "f12",
      "escape", "esc", "enter", "return", "tab", "space", "backspace", "delete",
      "insert", "clear", "home", "end", "pageUp", "pageDown", "up", "down", "left", "right",
    ]),
);

// pi never fires a chord it cannot name, so a setting that is not a key falls back rather than bind nothing
// exported for the chord guard case in test/providers.test.mjs
export function chordOf(value: unknown, fallback = CHILD_SHORTCUT): string {
  if (typeof value !== "string") return fallback;
  const parts = value.trim().split("+");
  const base = parts.pop();
  if (base === undefined || !SHORTCUT_BASES.has(base)) return fallback;
  if (new Set(parts).size !== parts.length) return fallback;
  for (const mod of parts) if (!SHORTCUT_MODS.has(mod)) return fallback;
  return parts.length === 0 ? base : `${parts.join("+")}+${base}`;
}

// a settings file must parse to an object, an array or a primitive is treated as no file since reading its properties only yields defaults
// thinking visibility follows pi's own setting, the project copy of settings.json wins, default visible
export function hideThinkingBlock(cwd: string): boolean {
  let hide = false;
  for (const path of [`${homedir()}/.pi/agent/settings.json`, `${cwd}/.pi/settings.json`]) {
    try {
      const cfg = configObject(JSON.parse(readFileSync(path, "utf8")));
      if (cfg && typeof cfg.hideThinkingBlock === "boolean") hide = cfg.hideThinkingBlock;
    } catch {
      // an absent or unreadable settings file keeps the answer we already have
    }
  }
  return hide;
}

export function configObject(parsed: unknown): Record<string, unknown> | undefined {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  return parsed as Record<string, unknown>;
}

export function loadConfig(): {
  portBase: number;
  portSpan: number;
  pollMs: number;
  queueParallel: number;
  leaseIdleMs: number;
  fleetKey: string;
  subagentProvider: string;
  childShortcut: string;
  profiles: Record<string, ProfileOverride>;
  allowTailnetLease: boolean;
  tattletale: TattleMode;
  // models a human allowed to run subagents, absent means fleet hosts only, see subagentAllowed
  subagentModels?: string[];
  // the ceiling a child may think at, set with /lease thinking, any means no bound
  subagentThinkingCap: ThinkingCap;
} {
  let cfg: Record<string, unknown> = {};
  for (const file of [`${PKG_ID}.json`]) {
    try {
      const parsed = configObject(JSON.parse(readFileSync(`${homedir()}/.pi/agent/${file}`, "utf8")));
      if (parsed) {
        cfg = parsed;
        break;
      }
    } catch {
      /* optional file, either name */
    }
  }
  const idleDefault = snapLeaseIdleMin(cfg.leaseIdleMins) * 60_000;
  return {
    portBase: numOf(envOf("PORT") || cfg.fleetPortBase, 8790, 1024, 65535),
    portSpan: numOf(cfg.fleetPortSpan, 10, 1, 64),
    pollMs: numOf(envOf("POLL_MS") || cfg.pollMs, 5000, 200, 3_600_000),
    // how many queued tasks may run at once, clamped so a queue cannot take the whole fleet
    queueParallel: numOf(cfg.queueParallel, 2, 1, 4),
    // auto-release window in minutes, snapped to 5 15 30 60, default 30
    // SLICE_OF_PI_LEASE_IDLE_MS sets raw milliseconds for tests and skips snapping
    leaseIdleMs: envOf("LEASE_IDLE_MS")
      ? numOf(envOf("LEASE_IDLE_MS"), idleDefault, 250, 86_400_000)
      : idleDefault,
    // shared secret that makes a claim provable, empty means claims are unsigned
    fleetKey: String(envOf("FLEET_KEY") ?? cfg.fleetKey ?? ""),
    // which runner children go through, native is plain pi, a foreign name must be a discovered provider
    subagentProvider: String(envOf("SUBAGENT_PROVIDER") ?? cfg.subagentProvider ?? NATIVE_PROVIDER),
    // the ceiling a child may think at, session means this session's own level and a level name caps there,
    // none is the default so an ask reaches the box, and an unrecognised value falls back to none
    subagentThinkingCap: thinkingCapOf(envOf("THINKING_CAP") ?? cfg.subagentThinkingCap),
    // the chord that opens the children view, an unnameable chord falls back to alt+s
    childShortcut: chordOf(envOf("CHILD_SHORTCUT") ?? cfg.childShortcut),
    profiles: (cfg.fleetProfiles ?? {}) as Record<string, ProfileOverride>,
    // escape hatch allowing a tailnet-only server to be leased, off by default, see leaseScope
    allowTailnetLease:
      cfg.allowTailnetLeases === true || ["1", "true", "yes"].includes(String(envOf("ALLOW_TAILNET_LEASE") ?? "").toLowerCase()),
    // tattles about clients hitting fleet servers without slice-of-pi, off all or leased
    tattletale: tattleModeOf(cfg.tattletale),
    // a suite pins its own fake fleet, so it also pins the allowlist the way SLICE_OF_PI_FLEET_KEY isolates claims,
    // "default" asks for today's default of every box and no api provider, a comma list of provider/id narrows it
    subagentModels:
      envOf("SUBAGENT_ALLOW") === undefined
        ? normalizeSubagentAllow(cfg.subagentModels)
        : envOf("SUBAGENT_ALLOW") === "default"
          ? undefined
          : normalizeSubagentAllow(String(envOf("SUBAGENT_ALLOW")).split(",")),
  };
}

// human-readable idle window, sub-minute values only exist through the env override
function clockOf(ms: number): string {
  return new Date(ms).toTimeString().slice(0, 5);
}

function minsOf(ms: number): string {
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))}s`;
  const m = ms / 60_000;
  return Number.isInteger(m) ? `${m} min` : `${m.toFixed(1)} min`;
}

// a provider is in the fleet when baseUrl is a raw host on the tailnet, LAN or localhost, meaning one of our llama.cpp boxes
// cloud providers are never claimed and never probed
function isFleetHost(baseUrl: string | undefined): boolean {
  if (!baseUrl) return false;
  try {
    const h = new URL(baseUrl).hostname;
    return /^100\./.test(h) || /^192\.168\./.test(h) || h === "localhost" || h === "127.0.0.1";
  } catch {
    return false;
  }
}

const isTsIp = (ip: string) => /^100\./.test(ip);

function urlHostPort(baseUrl: string): string {
  try {
    const u = new URL(baseUrl);
    return `${u.hostname}:${u.port || (u.protocol === "https:" ? "443" : "80")}`;
  } catch {
    return "";
  }
}

function slotsUrl(baseUrl: string): string {
  let root = baseUrl.replace(/\/+$/, "");
  if (root.endsWith("/v1")) root = root.slice(0, -3);
  return `${root}/slots`;
}

// a child answers get_messages with its whole conversation on one rpc line, the cap only bounds a stream that never ends
export const RPC_LINE_CAP = 16 * 1024 * 1024;

// feed one stdout chunk through the line buffer, hand every complete line to onLine, a partial line past the cap is dropped
export function feedRpcBuffer(lineBuf: string, chunk: string, cap: number, onLine: (line: string) => void): string {
  let buf = lineBuf + chunk;
  let nl = buf.indexOf("\n");
  while (nl >= 0) {
    onLine(buf.slice(0, nl));
    buf = buf.slice(nl + 1);
    nl = buf.indexOf("\n");
  }
  return buf.length > cap ? "" : buf;
}

// a settled child that never answers get_messages must not hold its slot forever, this bounded fallback closes it
export const SETTLE_GRACE_MS = 10_000;

// returns arm and clear handles for a one-shot fallback timer, arm rearms and clear cancels, the timer is unref'd so it can never keep pi -p alive
export function armSettleFallback(onTimeout: () => void, graceMs: number): { arm: () => void; clear: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const clear = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
  const arm = (): void => {
    clear();
    timer = setTimeout(onTimeout, graceMs);
    timer.unref?.();
  };
  return { arm, clear };
}

export default function (pi: ExtensionAPI) {
  const cfg = loadConfig();
  const sessionId = `pi-${hostname()}-${process.pid}`;
  const self = { sessionId, hostname: hostname(), pid: process.pid };

  // true while this session is generating on the server it talks to
  // on a 1-slot server our own turn is what makes that slot busy, and without this a foreign job would look like ours
  let agentActive = false;
  let agentActiveSince = 0;
  const ACTIVE_MAX_MS = 15 * 60_000; // a missed settle must not mark a slot ours forever
  const ourTurnActive = () => agentActive && Date.now() - agentActiveSince < ACTIVE_MAX_MS;

  // a model switch does not cancel an in-flight request, the old server keeps generating with nobody
  // publishing it, so the key we left stays attributed until that server reads idle or the window ends
  let drainKey: string | undefined;
  let drainUntil = 0;
  const DRAIN_MAX_MS = 10 * 60_000;

  // live child subagents, session id to the model key each runs on
  // a child's work is never mistaken for a foreign holder of the slot its parent leased
  // a child running on the leased box is real use of it, which keeps the lease from idle-releasing
  const childKeys = new Map<string, string>();
  // a fan-out picks several boxes before any child starts, and a slot still reads idle until the child's
  // first request lands, so a pick reserves its box or a batch would stack several children on one slot
  const reservedKeys = new Set<string>();

  let ctxRef: ExtensionContext | null = null; // latest ctx, the http handler and discovery run outside event callbacks
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let server: http.Server | undefined;
  let myPort: number | undefined;
  let reverting = false;

  // HUMAN QUEUE, work the human wrote, started by the plugin the moment a slot frees
  // the tasks come from a person, so nothing spends a GPU on a guess, and nothing runs again after a restart
  type QueueItem = { id: number; task: string; cls: TaskClass; cwd: string; addedAt: number; status: "queued" | "running" | "done" | "failed"; key?: string; note?: string };
  const queue: QueueItem[] = [];
  let queueSeq = 0;
  let queueActive = 0;
  const QUEUE_CAP = 20;

  function queueLine(): string {
    if (!queue.length) return "queue: empty";
    const c = queueCounts(queue);
    return `queue: ${c.waiting} waiting, ${c.running} running, ${c.ended} finished`;
  }

  let leasingEnabled = false; // lease flag from /lease, persisted per session
  // where this session's children may run, one list drives the /lease row, the status line and the parser
  const SUBAGENT_MODES = ["remote", "local", "off"] as const;
  type SubagentMode = (typeof SUBAGENT_MODES)[number];
  let subagentMode: SubagentMode = "remote"; // an entry from before the tri-state starts off, see session_start
  // which models may run subagents, absent means fleet hosts only, /fleet edits it and ctrl+s saves it
  let subagentAllow = cfg.subagentModels;
  let legacySubagents = false;
  let tattleMode: TattleMode = cfg.tattletale; // off, all or leased, the config file keeps the choice
  // the ceiling children may think at, /lease thinking edits it and the config file keeps the choice
  let thinkingCap: ThinkingCap = cfg.subagentThinkingCap;
  // foreign subagent plugins found at start, native is always in the list
  const providerModulesDir = join(homedir(), ".pi/agent/npm/node_modules");
  const foreignProviders = providerEntries(providerModulesDir);
  const providerList = [NATIVE_PROVIDER, ...foreignProviders.map((p) => p.name)];
  let providerName = providerList.includes(cfg.subagentProvider) ? cfg.subagentProvider : NATIVE_PROVIDER;
  let heldKey: string | undefined; // key we claim while leasingEnabled
  let heldProvider: string | undefined; // provider name we claim through, for fingerprint publishing
  let heldModelId: string | undefined; // model id of the claim, so the key survives a registry refresh

  // AUTO-RELEASE, a lease that goes unused gives the box back
  // an idle session runs no turn so its own agent cannot notice, and one hour away must not block a 1-slot GPU for that hour
  // the holder's poll timer releases the lease, and the holder publishes last use plus window so every peer stops respecting the claim alone
  // released means announced as no claim, the session stays on the model with nothing running and nothing to migrate
  // using it again re-claims it, and whoever moved in is evicted like any other claim
  // default on for 30 minutes, /lease autolease or a bare number of minutes changes it
  let autoRelease = true;
  let leaseIdleMs = cfg.leaseIdleMs;
  let lastLeaseUseAt = Date.now(); // epoch ms, the timestamp peers judge the claim by
  let leaseExpired = false; // armed but idle-released

  // EVICTION, being pushed off the model this session is already talking on
  // exclusivity must never lock a running session out of its own conversation, so the victim leaves on its own terms
  // compact first, the summary is written by the model that already holds the context so it also fits a smaller fallback
  // then migrate to the best fit by rankForFit, window plus weight sameness plus quality, idle before busy
  // ctx.compact aborts an in-flight run so this only fires when idle, and mid-turn we wait for agent_settled
  let evicting = false;
  const fledAt = new Map<string, number>(); // "key|holder session" → when we left it
  const RE_FLEE_MS = 60_000; // a re-claim of that key after an idle release may evict us again
  const FLEE_MEMORY_MS = 10 * 60_000;
  let pendingEvict: { key: string; holder: PeerSession } | undefined;
  // a full fleet parks us on the box we were pushed off rather than destroying the context
  let parked: { key: string; holderId: string; tag: string; since: number } | undefined;
  const parkedNoted = new Map<string, number>(); // one notice per foreign claim, a full fleet must not nag
  const EVICT_COMPACT_WAIT_MS = 90_000; // compaction can queue behind the holder

  // a wedged child must not hold a queue slot or a command forever, one bound read where it is used
  // SLICE_OF_PI_CHILD_WAIT_MS is raw milliseconds so a test can watch the wait release
  function childWaitMs(): number {
    return numOf(envOf("CHILD_WAIT_MS"), 30 * 60_000, 250, 24 * 3_600_000);
  }
  // a conversation at or under this share of the landing box's window moves without compaction
  const COMPACTION_FILL = 0.8;

  // LIVE SERVER IDENTITY, decided from the servers and never from provider naming
  // one llama.cpp box is often listed twice in models.json, once by LAN address and once by tailnet address
  // GET /props fingerprints the GGUF path, slot count, context size, quant and vocab tokens, so one fingerprint means one process
  // tailscale status gives a machine label per address, tailnet or proven LAN CurAddr, two labels are two machines even on byte-identical models
  // identical host and port is trivially the same server
  // the identity id is the machine label hash when tailscale names the box and the fingerprint hash otherwise, so every session agrees on the id for a box
  // that makes a LAN lease block the tailnet entry too, while two boxes running identical GGUFs stay separate
  // an address we cannot fingerprint keeps its own provider name, fail-open, a duplicate beats a false merge
  let idByProvider = new Map<string, string>(); // provider -> server identity id
  let nameById = new Map<string, string>(); // identity -> display name, the most local member
  const fpByProvider = new Map<string, { fp: string | null; at: number }>();
  const tsHostByIp = new Map<string, string>(); // machine label by address, tailnet or proven LAN CurAddr
  let tsCliOk = false; // the tailscale CLI answered this cycle, grouping tightens its contradiction guard when true
  let identityAt = 0;

  const identityOf = (provider: string) => idByProvider.get(provider) ?? provider;

  // our server id for a fingerprint another session published
  const idForFingerprint = (fp: string): string | undefined => {
    for (const [prov, rec] of fpByProvider) if (rec.fp === fp) return idByProvider.get(prov);
    return undefined;
  };

  // resolve a peer's lease key into our view of the fleet, using the fingerprint it publishes
  // a key we cannot settle is left untouched, fail-open
  const resolvePeerKey = (key: string, fp?: string | null, name?: string | null): string => {
    if (!key) return key;
    // a peer's own model name wins when its key is malformed, since a published fingerprint is not a key
    const modelPart = (k: string): string => {
      if (name?.includes("/")) return name.slice(name.indexOf("/") + 1);
      if (name) return name;
      const segs = k.split("/");
      return segs[segs.length - 1] ?? "";
    };
    const i = key.indexOf("/");
    const srv = i < 0 ? key : key.slice(0, i);
    if (!isSrvId(srv)) {
      const local = fp ? idForFingerprint(fp) : undefined;
      return local ? `${local}/${modelPart(key)}` : key;
    }
    if (nameById.has(srv) || !fp) return key;
    const local = idForFingerprint(fp);
    if (!local) return key;
    return i < 0 ? local : `${local}/${modelPart(key)}`;
  };
  // provider/model lease key in canonical server identity, content derived, so LAN and tailnet views of one box agree
  // a session with no model resolves to no key, which matches nothing rather than crashing a comparison
  const modelKey = (m: { provider: string; id: string } | undefined) => (m ? `${identityOf(m.provider)}/${m.id}` : "");
  const canonKey = (key: string): string => {
    if (!key) return key;
    const i = key.indexOf("/");
    if (i < 0) return identityOf(key);
    const prov = key.slice(0, i);
    // a peer may name the server by its own provider name, map what we can
    const mapped = [...idByProvider.entries()].find(([, id]) => id === prov)?.[0] ?? prov;
    return `${identityOf(mapped)}/${key.slice(i + 1)}`;
  };
  // a server identity is a content hash or a provider name, short and without whitespace
  // anything else is a peer publishing something we cannot key on, such as a raw /props fingerprint from its own machine
  // never echo that into user-visible text
  const isSrvId = (v: string): boolean => v.length > 0 && !/\s/.test(v) && v.length <= 64;
  const saneModel = (v: string): boolean => v.length > 0 && !/\s/.test(v) && v.length <= 80;

  const displayKey = (key: string): string => {
    if (!key) return key;
    const i = key.indexOf("/");
    if (i < 0) return isSrvId(key) ? (nameById.get(key) ?? key) : "an unknown server";
    const srv = isSrvId(key.slice(0, i)) ? (nameById.get(key.slice(0, i)) ?? key.slice(0, i)) : "an unknown server";
    const model = saneModel(key.slice(i + 1)) ? key.slice(i + 1) : "an unknown model";
    return `${srv}/${model}`;
  };

  // render a peer's claim, using the canonical name when we recognize the server
  // a server missing from our models.json is shown with the name its holder uses, not a bare content hash
  const displayClaim = (rec: PeerSession): string => {
    const key = rec.leasing ?? rec.model;
    if (!key) return "nothing";
    const i = key.indexOf("/");
    const srv = i > 0 ? key.slice(0, i) : key;
    if (nameById.has(srv) && saneModel(i > 0 ? key.slice(i + 1) : "")) return displayKey(key);
    // not a server we can name, so show the holder's own name and never a fingerprint
    const mine = rec.leasingName;
    return mine ? mine : displayKey(key);
  };

  let discovered: string[] = [];
  let discoveredAt = 0;
  const peers = new Map<string, PeerSession>(); // ip and port -> last answer
  const slots = new Map<string, SlotView>();
  const metrics = new Map<string, { toks: number; at: number; busy: number; tps: number | null }>();
  const prefillSamples = new Map<string, { idTask: unknown; proc: number; at: number; tps: number | null }>();
  // tattletale, servers seen serving a client without slice-of-pi and the token counter each last showed
  const tattled = new Map<string, number>();
  const tattleToks = new Map<string, number>();
  // servers seen foreign once but not yet twice, a notice waits for the second consecutive observation
  const tattlePending = new Set<string>();
  // the keys every session last published, kept while their server still reads busy so the request a
  // session leaves behind when it ends is still attributed to it
  const lastSeenKeys = new Map<string, number>();

  // OUR ENDPOINT

  function selfRecord() {
    const c = ctxRef;
    const nowIso = new Date().toISOString();
    const claim = leasingEnabled && heldKey && !leaseExpired ? heldKey : null;
    return {
      sessionId,
      // the build this session runs, so a mixed fleet becomes visible instead of silently mis-resolving claims
      v: PKG_VERSION,
      pid: process.pid,
      hostname: hostname(),
      model: c?.model ? modelKey(c.model) : "",
      // the server we are generating against right now, so a peer never mistakes our turn for a foreign client
      active: ourTurnActive() && c?.model && isFleetHost(c.model.baseUrl) ? modelKey(c.model) : null,
      // the server an in-flight request outlived after a model switch, so a peer keeps attributing it to us
      draining: drainKey && Date.now() < drainUntil ? drainKey : null,
      // what we call our own model, so peers can name it when their fleet view of this server differs from ours
      modelName: c?.model?.provider && c?.model?.id ? `${c.model.provider}/${c.model.id}` : null,
      // an idle-released claim is published as no claim, the box is free until this session uses it again
      leasing: claim,
      // with a fleet key set a claim only counts when it carries this signature, so a stranger cannot move us
      claimSig: claim && cfg.fleetKey ? claimSigOf(cfg.fleetKey, { sessionId, leasing: claim, leaseActiveAt: lastLeaseUseAt, ts: nowIso }) : null,
      // publish what the claimed server actually runs, so a peer that cannot fingerprint it still resolves the claim to the right slot
      leasingFp: leasingEnabled && heldProvider ? fpByProvider.get(heldProvider)?.fp ?? null : null,
      // and what this session CALLS it, for peers whose fleet view differs
      leasingName: leasingEnabled && !leaseExpired && heldProvider && c?.model ? `${heldProvider}/${c.model.id}` : null,
      // when we last really used the claimed box, and how long we will hold it unused
      // peers judge these on their own clock with skew removed, so an idle session never blocks anyone by itself
      leaseActiveAt: leasingEnabled && heldKey ? lastLeaseUseAt : null,
      leaseIdleMs: leasingEnabled && heldKey && autoRelease ? leaseIdleMs : null,
      leaseExpired: leasingEnabled ? leaseExpired : false,
      subagents: childKeys.size,
      // our children claim nothing, but a peer that sees one must know it is ours and not a rival holder
      childSids: [...childKeys.keys()],
      // and the keys they generate against, so the box they work on never mistakes them for a foreign client
      childKeys: [...childKeys.values()],
      ts: nowIso,
      port: myPort ?? cfg.portBase,
    };
  }

  function startServer(): Promise<void> {
    return new Promise((resolve) => {
      const srv = http.createServer((req, res) => {
        const path = (req.url || "/").split("?")[0];
        if (req.method === "GET" && (path === "/lease" || path === "/")) {
          res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
          res.end(JSON.stringify(selfRecord()));
          return;
        }
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not found", hint: "GET /lease" }));
      });
      let settled = false;
      const onListening = () => {
        if (settled) return;
        settled = true;
        // read the real port from the socket, a stale listening callback from a failed attempt reports the wrong one
        const addr = srv.address();
        myPort = typeof addr === "object" && addr ? addr.port : cfg.portBase;
        srv.removeAllListeners("error");
        srv.on("error", () => {}); // swallow later socket errors, fail open
        resolve();
      };
      const tryBind = (port: number) => {
        if (settled) return;
        if (port >= cfg.portBase + cfg.portSpan) {
          settled = true;
          ctxRef?.ui.notify(`slice-of-pi: ports ${cfg.portBase}-${cfg.portBase + cfg.portSpan - 1} all busy — this session cannot announce itself`, "warning");
          resolve();
          return;
        }
        srv.once("error", (e: NodeJS.ErrnoException) => {
          if (!settled && (e.code === "EADDRINUSE" || e.code === "EACCES")) tryBind(port + 1);
          else if (!settled) {
            settled = true;
            resolve();
          }
        });
        srv.once("listening", onListening);
        srv.listen(port, "0.0.0.0");
        // unref so this socket can never be what keeps a process running, a one-shot pi -p has to be able to exit
        srv.unref();
      };
      tryBind(cfg.portBase);
      server = srv;
    });
  }

  // TAILSCALE DISCOVERY

  async function tailscaleHosts(): Promise<string[]> {
    const out: string[] = [];
    tsCliOk = false;
    try {
      const { stdout } = await new Promise<{ stdout: string }>((resolveP, reject) => {
        execFile("tailscale", ["status", "--json"], { timeout: 2500 }, (err, so) => (err ? reject(err) : resolveP({ stdout: so })));
      });
      const st = JSON.parse(stdout);
      tsCliOk = true; // a fresh answer, identity grouping may tighten its contradiction guard
      // hostname per tailnet address, the identity contradiction guard
      // two different hostnames are two machines even if a later probe shows byte-identical model config
      const note = (name: string | undefined, ips: string[] | undefined) => {
        for (const ip of ips ?? []) {
          if (!isTsIp(ip)) continue;
          out.push(ip);
          if (name) tsHostByIp.set(ip, String(name).toLowerCase());
        }
      };
      note(st?.Self?.HostName ?? st?.Self?.DNSName?.split(".")?.[0], st?.Self?.TailscaleIPs);
      for (const peer of Object.values(st?.Peer ?? {}) as any[]) {
        const name = peer?.HostName ?? peer?.DNSName?.split(".")?.[0];
        if (peer?.Online === false) {
          // an asleep box keeps its label in the guard map, its addresses stay out of the poll list
          for (const ip of peer?.TailscaleIPs ?? []) if (isTsIp(ip) && name) tsHostByIp.set(ip, String(name).toLowerCase());
          continue;
        }
        note(name, peer?.TailscaleIPs);
        // a direct LAN CurAddr proves which machine a 192.168.x entry is, the label is set only so the proof survives a relay fallback
        const cur = typeof peer?.CurAddr === "string" ? peer.CurAddr.replace(/:[0-9]+$/, "") : "";
        if (cur && name && hostKind(cur) === "lan") tsHostByIp.set(cur, String(name).toLowerCase());
      }
    } catch {
      /* tailscale CLI missing or down, fall back below */
    }
    return out;
  }

  function urlHosts(): string[] {
    // fleet baseUrls always point at our boxes, used as a discovery fallback when the tailscale CLI is unavailable
    const out: string[] = [];
    try {
      for (const m of ctxRef?.modelRegistry.getAll() ?? []) {
        const base = m.baseUrl;
        if (!base || !isFleetHost(base)) continue;
        const h = new URL(base).hostname;
        // probe tailnet and LAN addresses, LAN answers faster and reaches boxes whose tailnet peer is asleep
        // duplicates seen on both are collapsed by sessionId in pollPeers
        if (isTsIp(h) || /^192\.168\./.test(h)) out.push(h);
      }
    } catch {
      /* no ctx yet */
    }
    return out;
  }

  async function discoverHosts(): Promise<string[]> {
    if (discovered.length && Date.now() - discoveredAt < DISCOVER_CACHE_MS) return discovered;
    const ips = new Set<string>(["127.0.0.1"]); // sibling sessions on this box
    for (const ip of await tailscaleHosts()) ips.add(ip);
    for (const ip of urlHosts()) ips.add(ip);
    discovered = [...ips];
    discoveredAt = Date.now();
    return discovered;
  }

  // PEER POLLING

  type Probe = { kind: "data"; rec: PeerSession } | { kind: "refused" } | { kind: "slow" };

  async function probe(ip: string, port: number, timeoutMs: number): Promise<Probe> {
    try {
      const res = await fetch(`http://${ip}:${port}/lease`, { signal: AbortSignal.timeout(timeoutMs) });
      const j = (await fleetText(res).then(parseJson)) as Partial<PeerSession> | null;
      if (!j) return { kind: "refused" };
      if (typeof j?.pid !== "number" || typeof j?.sessionId !== "string") return { kind: "refused" };
      // only pid and sessionId are required, anything else absent or wrongly typed reads as no value rather than throwing
      const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
      const num = (v: unknown): number | null => (typeof v === "number" ? v : null);
      // a key a peer publishes is translated into our view of the fleet
      // its own name for the box or model settles a key we cannot reproduce
      const peerKey = (key: string | null, holderName: string | null): string | null =>
        key ? resolvePeerKey(canonKey(key), str(j.leasingFp), holderName) : null;
      const ts = String(j.ts ?? "");
      // a peer's own names are printed as-is, so they take the same bound as the model part of a key
      const holderModel = saneName(j.modelName) || null;
      const holderLease = saneName(j.leasingName) || null;
      return {
        kind: "data",
        rec: {
          ip,
          port,
          pid: j.pid,
          sessionId: j.sessionId,
          hostname: String(j.hostname ?? ""),
          modelName: holderModel,
          model: peerKey(str(j.model), holderModel) ?? "",
          active: str(j.active),
          draining: str(j.draining),
          leasing: peerKey(str(j.leasing), holderLease),
          leasingFp: str(j.leasingFp),
          leasingName: holderLease,
          childSids: Array.isArray(j.childSids) ? j.childSids.map(String) : [],
          childKeys: Array.isArray(j.childKeys) ? j.childKeys.map((k) => canonKey(String(k))) : [],
          leaseActiveAt: num(j.leaseActiveAt),
          leaseIdleMs: num(j.leaseIdleMs),
          leaseExpired: j.leaseExpired === true,
          holderNow: Number.isFinite(Date.parse(ts)) ? Date.parse(ts) : null,
          claimSig: str(j.claimSig),
          subagents: Number(j.subagents ?? 0),
          ts,
          lastSeen: Date.now(),
        },
      };
    } catch (e) {
      const name = (e as Error)?.name;
      return name === "AbortError" || name === "TimeoutError" ? { kind: "slow" } : { kind: "refused" };
    }
  }

  async function scanHost(ip: string): Promise<PeerSession[] | undefined> {
    // canary on the base port, a timeout may mean the host is asleep, so keep whatever we knew before
    const local = ip === "127.0.0.1";
    const first = await probe(ip, cfg.portBase, 900);
    if (first.kind === "slow") return undefined;
    const recs: PeerSession[] = [];
    if (first.kind === "data") recs.push(first.rec);
    // keep sweeping, a foreign app on the port pushes sessions up the range and a gap ends the sweep
    for (let port = cfg.portBase + 1; port < cfg.portBase + cfg.portSpan; port++) {
      const p = await probe(ip, port, local ? 900 : 1400);
      if (p.kind === "data") recs.push(p.rec);
      else if (p.kind === "refused") break; // ports bind in order, a gap means no more sessions
      else return undefined; // went slow mid-sweep, keep the stale view
    }
    return recs;
  }

  async function pollPeers() {
    const hosts = await discoverHosts();
    // keyed by sessionId so one session reached over both loopback and its tailnet address counts once
    const fresh = new Map<string, PeerSession>();
    const definitive = new Set<string>(); // hosts that answered, empty or not
    await Promise.all(
      hosts.map(async (ip) => {
        const recs = await scanHost(ip);
        if (recs === undefined) return; // host asleep or unreachable, keep the stale view until eviction
        definitive.add(ip);
        for (const rec of recs) {
          // ourselves, seen over loopback or our own tailnet address
          // match on session id first, pids collide across hosts, so a pid alone would ignore a real holder elsewhere
          if (isSelfRecord(self, rec)) continue;
          const prev = fresh.get(rec.sessionId);
          // one session seen over several addresses of one box keeps the most local address as its contact
          if (!prev || KIND_RANK[hostKind(rec.ip)] < KIND_RANK[hostKind(prev.ip)]) fresh.set(rec.sessionId, rec);
        }
      }),
    );
    // a record another host reports as one of its children is that host's own subagent work, not a rival holder
    // dropped after the sweep so parent and child resolve in either order, and on the own-slot path it runs on our leased key
    const childOf = (id: string) => [...fresh.values()].some((p) => p.childSids?.includes(id));
    for (const id of [...fresh.keys()]) if (childOf(id)) fresh.delete(id);

    const now = Date.now();
    for (const [id, rec] of [...peers]) {
      const updated = fresh.get(id);
      if (updated) peers.set(id, updated);
      else if (definitive.has(rec.ip)) peers.delete(id); // its host answered without it
      else if (rec.lastSeen < now - PEER_STALE_MS) peers.delete(id);
    }
    for (const [id, rec] of fresh) if (!peers.has(id)) peers.set(id, rec);
  }

  // TATTLETALE
  // every session key we can attribute activity to, ours including a switched-away server, our
  // children's, and every peer claim, in-flight model or draining server
  function knownOwnerKeys(): string[] {
    const keys: string[] = [];
    const stamp = (k: string | null | undefined): void => {
      if (!k) return;
      keys.push(k);
      lastSeenKeys.set(k, Date.now());
    };
    const m = ctxRef?.model;
    if (ourTurnActive() && m && isFleetHost(m.baseUrl)) stamp(modelKey(m));
    stamp(drainKey);
    for (const k of childKeys.values()) stamp(k);
    for (const r of peers.values()) {
      stamp(r.leasing);
      stamp(r.active);
      stamp(r.draining);
      // a peer's children are that peer's traffic, attributed the same unsigned way as its active model
      for (const k of r.childKeys ?? []) stamp(k);
    }
    const busyOf = (id: string): boolean => (slots.get(id)?.busy ?? 0) > 0;
    keys.push(...graceKeys(lastSeenKeys, busyOf, Date.now(), FOREIGN_GRACE_MS));
    return keys;
  }

  // a fleet server serving a client that is not slice-of-pi gets one notice per episode,
  // re-armed once the server goes quiet or its activity becomes attributable again
  function checkTattle(): void {
    if (!ctxRef) return;
    const owners = knownOwnerKeys();
    // leased mode watches only the server the held lease names, an idle released lease still names it
    const leasedServer = leasingEnabled && heldKey ? heldKey.split("/")[0] : null;
    for (const [id, s] of slots) {
      // a server outside the current mode loses its state, so a mode switch never leaves a stale episode
      if (!tattleWatches(tattleMode, id, leasedServer)) {
        tattled.delete(id);
        tattleToks.delete(id);
        tattlePending.delete(id);
        continue;
      }
      if (s.state !== "idle" && s.state !== "busy") {
        tattled.delete(id);
        tattleToks.delete(id);
        continue;
      }
      // a bench run is our own deliberate traffic on the leased box, not a foreign client
      if (benchRunning && leasedServer !== null && id === leasedServer) {
        tattled.delete(id);
        tattlePending.delete(id);
        continue;
      }
      const toks = metrics.get(id)?.toks;
      const prevToks = tattleToks.get(id);
      if (toks !== undefined) tattleToks.set(id, toks);
      const grew = prevToks !== undefined && toks !== undefined && toks > prevToks;
      const step = tattleStep(foreignActivity(id, (s.busy ?? 0) > 0, grew, owners), tattlePending.has(id), tattled.has(id));
      if (step === "clear") {
        tattled.delete(id);
        tattlePending.delete(id);
        continue;
      }
      if (step === "hold") continue;
      if (step === "notify") {
        tattlePending.delete(id);
        tattled.set(id, Date.now());
        safeNotify(ctxRef, `slice-of-pi: ${tattleLabel(id)} is serving a client without slice-of-pi`, "warning");
        continue;
      }
      tattlePending.add(id);
    }
  }

  // IDENTITY REFRESH, fingerprint every fleet address with live GET /props and recompute which entries are one server
  // runs from the poll loop, so identity is learned as servers come and go and never assumed from a provider name

  const propsUrl = (baseUrl: string) => `${baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "")}/props`;

  function safeHost(baseUrl: string | undefined): string {
    try {
      return baseUrl ? new URL(baseUrl).hostname : "";
    } catch {
      return "";
    }
  }

  async function fetchProps(model: any, baseUrl: string): Promise<any | null> {
    let apiKey: string | undefined;
    try {
      const auth = await ctxRef?.modelRegistry.getApiKeyAndHeaders(model);
      apiKey = auth?.ok ? auth.apiKey : undefined;
    } catch {
      /* ignore */
    }
    const headers = apiKey && apiKey !== "none" ? { authorization: `Bearer ${apiKey}` } : {};
    try {
      const res = await fetch(propsUrl(baseUrl), { headers, signal: AbortSignal.timeout(SLOTS_TIMEOUT_MS) });
      // 401, no /props or an oversized body, identity and specs stay unknown
      const j = parseJson(await fleetText(res));
      return j && typeof j === "object" ? j : null;
    } catch {
      return null;
    }
  }

  // what each provider's server reports about itself, the GGUF it serves, its quant and the window it loaded
  // models.json only carries an id like model-a, which says nothing about the weights or window running
  // identity comes from this, and so does every judgement about how good or how roomy a box is
  const propsByProvider = new Map<string, { props: any; at: number }>();

  // evidence about a registry model, what its server says and what models.json calls it
  function evidenceOf(m: { provider?: string; id?: string; name?: string } | null | undefined): ServerEvidence | null {
    if (!m?.provider) return null;
    const props = propsByProvider.get(m.provider)?.props ?? null;
    return {
      idOrName: `${m.id ?? ""} ${m.name ?? ""}`.trim(),
      modelPath: props?.model_path ?? null,
      ftype: props?.model_ftype ?? null,
      nCtx: props?.default_generation_settings?.n_ctx ?? null,
      totalSlots: props?.total_slots ?? null,
    };
  }

  async function refreshIdentity(force = false): Promise<void> {
    if (!force && Date.now() - identityAt < IDENTITY_REFRESH_MS) return;
    identityAt = Date.now();
    await tailscaleHosts(); // populates tsHostByIp, the contradiction guard

    const reps = new Map<string, { provider: string; baseUrl: string; kind: HostKind; model: any }>();
    for (const m of fleetModels()) {
      if (reps.has(m.provider) || !m.baseUrl) continue;
      reps.set(m.provider, { provider: m.provider, baseUrl: m.baseUrl, kind: hostKind(safeHost(m.baseUrl)), model: m });
    }

    // fingerprints are sticky on failure, a brief outage or a 401 keeps the last known one
    // only a successful read of different content moves one, so a server's identity and an active lease cannot flap
    await Promise.all(
      [...reps.values()].map(async (r) => {
        const props = await fetchProps(r.model, r.baseUrl);
        const fp = fingerprintProps(props);
        if (fp) {
          fpByProvider.set(r.provider, { fp, at: Date.now() });
          propsByProvider.set(r.provider, { props, at: Date.now() });
        } else {
          if (!fpByProvider.has(r.provider)) fpByProvider.set(r.provider, { fp: null, at: Date.now() });
          // keep the last known specs through a brief outage so capacity and sameness do not flap because /props timed out once
          if (!propsByProvider.has(r.provider)) propsByProvider.set(r.provider, { props: null, at: Date.now() });
        }
      }),
    );

    const entries: ServerIdentityInput[] = [...reps.values()].map((r) => ({
      provider: r.provider,
      kind: r.kind,
      fp: fpByProvider.get(r.provider)?.fp ?? null,
      tsHost: tsHostByIp.get(safeHost(r.baseUrl)) ?? null,
      host: safeHost(r.baseUrl),
      hostPort: urlHostPort(r.baseUrl),
    }));

    const group = groupProviders(entries, { strict: tsCliOk }); // provider -> representative provider
    const members = new Map<string, ServerIdentityInput[]>();
    for (const e of entries) {
      const rep = group.get(e.provider) ?? e.provider;
      const list = members.get(rep) ?? [];
      list.push(e);
      members.set(rep, list);
    }

    const groups = [...members.entries()].map(([rep, list]) => {
      const fpOf = list.map((m) => fpByProvider.get(m.provider)?.fp).find((f): f is string => typeof f === "string") ?? null;
      const label = list.map((m) => m.tsHost).find((t): t is string => typeof t === "string" && t.length > 0) ?? null;
      const repHostPort = list.find((m) => m.provider === rep)?.hostPort ?? "";
      // the machine label anchors the id when tailscale names the box, the content hash when it does not,
      // every session computes the same id for a process whichever address its models.json reaches
      // so a lease taken over LAN blocks the tailnet entry too, while two byte-identical boxes stay distinct
      const port = repHostPort.slice(repHostPort.lastIndexOf(":") + 1);
      const labelKey = `ts:${label}:${port}`;
      const base = label
        ? `srv-${createHash("sha1").update(labelKey).digest("hex").slice(0, 10)}`
        : fpOf
          ? `srv-${createHash("sha1").update(fpOf).digest("hex").slice(0, 10)}`
          : rep;
      return { rep, list, id: base, hostPort: repHostPort };
    });
    // identical configs on two hosts still compute one fingerprint hash, a deterministic suffix by
    // representative address keeps their lease keys distinct, every session sorts the same way
    const idCounts = new Map<string, number>();
    for (const g of groups) idCounts.set(g.id, (idCounts.get(g.id) ?? 0) + 1);
    const seenId = new Set<string>();
    const byHostPort = (a: (typeof groups)[number], b: (typeof groups)[number]) => {
      if (a.hostPort !== b.hostPort) return a.hostPort < b.hostPort ? -1 : 1;
      if (a.rep !== b.rep) return a.rep < b.rep ? -1 : 1;
      return 0;
    };
    const sorted = [...groups].sort(byHostPort);
    for (const g of sorted) {
      if ((idCounts.get(g.id) ?? 0) < 2) continue;
      if (!seenId.has(g.id)) {
        seenId.add(g.id);
        continue;
      }
      g.id = `${g.id}-${createHash("sha1").update(g.hostPort).digest("hex").slice(0, 8)}`;
    }
    const nextId = new Map<string, string>();
    const nextName = new Map<string, string>();
    for (const g of groups) {
      nextName.set(g.id, g.rep);
      for (const m of g.list) nextId.set(m.provider, g.id);
    }
    // measured state and our own claim survive a regroup
    // the previous key is a recorded identity or the bare provider name while unfingerprinted, so the move to a content hash migrates slots, throughput samples and leases cleanly
    const fold = new Map<string, string>();
    for (const prov of reps.keys()) {
      const oldId = idByProvider.get(prov) ?? prov;
      const newId = nextId.get(prov);
      if (newId && newId !== oldId) fold.set(oldId, newId);
    }
    idByProvider = nextId;
    nameById = nextName;
    for (const [oldId, newId] of fold) {
      const s = slots.get(oldId);
      if (s) {
        slots.delete(oldId);
        if (!slots.has(newId)) slots.set(newId, { ...s, provider: nextName.get(newId) ?? s.provider });
      }
      const mt = metrics.get(oldId);
      if (mt) {
        metrics.delete(oldId);
        metrics.set(newId, mt);
      }
      const ps = prefillSamples.get(oldId);
      if (ps) {
        prefillSamples.delete(oldId);
        prefillSamples.set(newId, ps);
      }
    }
    // our own claim re-derives from the provider we hold, so the announced key always carries the current server identity
    // this stays right even when the grouping changes mid-lease, a reload or two addresses only just folding together
    if (leasingEnabled && heldProvider && heldModelId) heldKey = `${identityOf(heldProvider)}/${heldModelId}`;
  }

  // SLOT POLLING

  // fleet servers are deduplicated by live identity, addresses reporting the same model and config are one 1-slot server
  // each server is polled once per tick, LAN address first when it answers, tailnet IP as fallback
  // an asleep LAN entry never hides a busy slot, because the tailnet address still reports the true state
  interface Variant {
    provider: string; // real models.json provider, pi --model needs it
    baseUrl: string;
    kind: HostKind;
    model: any; // a model object for this provider, for api-key lookup
  }

  function fleetGroups(): Map<string, Variant[]> {
    const byProvider = new Map<string, Variant>();
    for (const m of ctxRef?.modelRegistry.getAll() ?? []) {
      const base = m.baseUrl;
      if (!base || !isFleetHost(base) || byProvider.has(m.provider)) continue;
      byProvider.set(m.provider, { provider: m.provider, baseUrl: base, kind: hostKind(safeHost(base)), model: m });
    }
    const groups = new Map<string, Variant[]>();
    for (const v of byProvider.values()) {
      const id = identityOf(v.provider);
      const list = groups.get(id) ?? [];
      list.push(v);
      groups.set(id, list);
    }
    for (const list of groups.values()) list.sort((a, b) => KIND_RANK[a.kind] - KIND_RANK[b.kind]); // LAN first, tailnet fallback
    return groups;
  }

  // returns servers that answered this tick after being unreachable, which is worth re-ranking for
  async function pollSlots(): Promise<string[]> {
    const back: string[] = [];
    const groups = fleetGroups();
    await Promise.all(
      [...groups].map(async ([id, variants]) => {
        const prev = slots.get(id);
        const name = nameById.get(id) ?? id;
        let lastUrl = "";
        let lastError = "";
        for (const v of variants) {
          // LAN first, try the most local address and fall through to tailnet
          let apiKey: string | undefined;
          try {
            const auth = await ctxRef?.modelRegistry.getApiKeyAndHeaders(v.model);
            apiKey = auth?.ok ? auth.apiKey : undefined;
          } catch {
            /* ignore */
          }
          const url = slotsUrl(v.baseUrl);
          lastUrl = url;
          const headers: Record<string, string> = apiKey && apiKey !== "none" ? { authorization: `Bearer ${apiKey}` } : {};
          const t0 = Date.now();
          try {
            const res = await fetch(url, { headers, signal: AbortSignal.timeout(SLOTS_TIMEOUT_MS) });
            const rttMs = Date.now() - t0;
            const data = parseJson(await fleetText(res));
            if (Array.isArray(data)) {
              const servers = data as Array<{ is_processing?: boolean }>;
              const busy = servers.filter((s) => s.is_processing).length;
              const tps = await measureTps(id, url, headers, busy, prev?.tps ?? null);
              const prefillTps = measurePrefill(id, data, prev?.prefillTps ?? null);
              slots.set(id, {
                provider: name,
                state: busy > 0 ? "busy" : "idle",
                busy,
                slots: data.length,
                url,
                error: "",
                checkedAt: Date.now(),
                rttMs,
                tps,
                prefillTps,
                via: v.provider,
                kind: v.kind, // answered locally, so leasable from here
                nCtx: propsByProvider.get(v.provider)?.props?.default_generation_settings?.n_ctx ?? prev?.nCtx ?? null,
              });
              if (prev?.state === "unreachable") back.push(name);
              return; // first answering address wins, one poll per physical server
            }
            lastError = `http ${res.status}`;
          } catch (e) {
            lastError = String((e as Error).message ?? e); // this address is down, try the twin
          }
        }
        slots.set(id, {
          provider: name,
          state: "unreachable",
          busy: null,
          slots: null,
          url: lastUrl,
          error: prev?.state === "unreachable" ? prev.error : lastError,
          checkedAt: Date.now(),
          rttMs: prev?.rttMs,
          tps: prev?.tps,
          prefillTps: prev?.prefillTps,
          via: prev?.via,
          kind: prev?.kind, // keep the last known locality/capacity while it is dark
          nCtx: prev?.nCtx ?? null,
        });
      }),
    );
    return back;
  }

  function fleetModels() {
    return ctxRef?.modelRegistry.getAll().filter((m) => isFleetHost(m.baseUrl)) ?? [];
  }

  // collapse one physical server's addresses into a single entry per server and model id
  // the representative is the address we poll successfully, else the most local one, and subagents run against its real provider name so pi --model works
  function dedupeFleet(list: any[]): any[] {
    const via = new Map<string, string | undefined>();
    for (const [id, s] of slots) via.set(id, s.via);
    return dedupeFleetPure(list, identityOf, via);
  }

  function fleetModelsDeduped(): any[] {
    return dedupeFleet(fleetModels());
  }

  // measured decode throughput, diffing llama.cpp's eval-token counter between polls
  // sampled only across intervals where a slot was processing, so an idle server never fakes a speed
  // EWMA smoothed, and absent falls back to an estimate
  async function measureTps(provider: string, slotsEndpoint: string, headers: Record<string, string>, busy: number, prevTps: number | null): Promise<number | null> {
    // the allowlist already held before this call, checking it at the sink keeps a future caller from widening it
    if (!isFleetHost(slotsEndpoint)) return prevTps;
    const url = slotsEndpoint.replace(/\/slots$/, "/metrics");
    try {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(SLOTS_TIMEOUT_MS) });
      const txt = await fleetText(res);
      if (txt === null) return prevTps;
      const m = txt.match(/^\s*(?:llm:|llama:)?(?:eval|generation)_tokens_total\s+(\d+(?:\.\d+)?)/m);
      if (!m) return prevTps;
      const toks = Number(m[1]);
      const now = Date.now();
      const last = metrics.get(provider);
      let tps = prevTps;
      if (last && now - last.at > 1000 && toks > last.toks && (busy > 0 || last.busy > 0)) {
        const inst = ((toks - last.toks) / (now - last.at)) * 1000;
        if (inst > 0.2) tps = last.tps ? last.tps * 0.6 + inst * 0.4 : inst;
      }
      metrics.set(provider, { toks, at: now, busy, tps });
      return tps;
    } catch {
      return prevTps; // this llama.cpp build has no /metrics, ours answer 501, so prefill uses the path below
    }
  }

  // prefill throughput needs no /metrics, /slots reports n_prompt_tokens_processed for the in-flight task
  // the delta over wall time while one id_task keeps processing is prefill tok/s, the throughput pi pays on tool-heavy turns
  // cached prefix tokens never count, so this measures real GPU work
  // a finished prefill stops the counter, so decode never pollutes it
  function measurePrefill(provider: string, data: any[], prevTps: number | null): number | null {
    const s0 = Array.isArray(data) ? data[0] : null;
    const now = Date.now();
    if (!s0 || !s0.is_processing || typeof s0.n_prompt_tokens_processed !== "number") return prevTps;
    const last = prefillSamples.get(provider);
    let tps = prevTps;
    if (last && last.idTask === s0.id_task && now - last.at > 1000) {
      const d = s0.n_prompt_tokens_processed - last.proc;
      if (d > 0) {
        const inst = (d / (now - last.at)) * 1000;
        if (inst > 5) tps = last.tps ? last.tps * 0.6 + inst * 0.4 : inst;
      }
    }
    prefillSamples.set(provider, { idTask: s0.id_task, proc: s0.n_prompt_tokens_processed, at: now, tps });
    return tps;
  }

  // BENCHMARK
  // /bench measures the leased model on speed and quality, typed by a human and never automatic
  // quality archives globally per model signature, identical weights score once for the whole fleet
  // speed archives per box and is measured fresh every run, a hardware change needs a re-bench
  // the suite is version controlled, an archived run only counts while its suite version matches
  const benchDir = join(homedir(), ".pi/agent", PKG_ID, "bench");
  const BENCH_REQUEST_TIMEOUT_MS = 120_000;
  // a 200 line probe stream is tens of kilobytes, far beyond the fleet JSON body cap
  const BENCH_BODY_CAP = 4_194_304;
  let benchRunning = false; // our own bench traffic on the leased box is not a foreign client
  const benchStatusKey = `${PKG_ID}-bench`; // its own status key, the main bar keeps drawing underneath
  // the probe asks for long verbatim output so decode runs long enough to time honestly
  const BENCH_PROBE_PROMPT = "Repeat the word fleet over and over, one word per line, until you have written 200 lines. Write nothing else.";
  const BENCH_PROBE_TOKENS = 280;
  // prefill needs a prompt long enough to dominate the per-request floor, so the same filler is measured at two
  // sizes and differenced, a rate over the short one alone reports that floor rather than the box
  const PREFILL_UNIT = "the quick brown fox jumps over the lazy dog. ";
  const PREFILL_SHORT_UNITS = 200; // about 2k prompt tokens
  const PREFILL_LONG_UNITS = 800; // about 8k, a few seconds of real prompt eval even on a slow box

  const benchReads = new Map<string, { mtimeMs: number; rec: unknown }>(); // parsed archive keyed by mtime, reads ride every poll

  function readBenchRecord<T>(file: string): T | null {
    try {
      const st = statSync(file);
      const hit = benchReads.get(file);
      if (hit && hit.mtimeMs === st.mtimeMs) return hit.rec as T;
      const j = parseJson(readFileSync(file, "utf8"));
      const rec = j && typeof j === "object" && !Array.isArray(j) ? (j as T) : null;
      benchReads.set(file, { mtimeMs: st.mtimeMs, rec });
      return rec;
    } catch {
      return null; // no archive for this model or box, the ranker falls through to inference
    }
  }

  // the model signature, the served weights' name and type only, so the same GGUF benched on any
  // box folds into one quality archive, and raw paths stay out of file names through the digest
  function benchSig(ev: ServerEvidence | null): string | null {
    return ev?.modelPath ? digestOf(modelIdentityOf(ev.modelPath, ev.ftype)) : null;
  }

  function benchEvidenceFor(serverId: string, ev: ServerEvidence | null): BenchEvidence | undefined {
    const sig = benchSig(ev);
    if (!sig) return undefined;
    const e = benchEvidenceOf(
      readBenchRecord<QualityRecord>(qualityPathOf(benchDir, sig)),
      readBenchRecord<SpeedRecord>(speedPathOf(benchDir, serverId, sig)),
    );
    return Object.keys(e).length ? e : undefined;
  }

  // one streamed chat completion, cache_prompt false so the probe pays a real prefill on this box
  async function benchCompletion(baseUrl: string, apiKey: string | undefined, prompt: string, maxTokens: number): Promise<{ text: string; tps: number | null; prefillTps: number | null; promptN: number | null; promptMs: number | null }> {
    const root = baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "");
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (apiKey && apiKey !== "none") headers.authorization = `Bearer ${apiKey}`;
    const res = await fetch(`${root}/v1/chat/completions`, {
      method: "POST",
      headers,
      // temperature 0 for determinism, reasoning off so the answer lands in content and thinking
      // tokens cannot eat the suite budget, template kwargs are ignored by templates that lack them
      body: JSON.stringify({ messages: [{ role: "user", content: prompt }], max_tokens: maxTokens, temperature: 0, stream: true, cache_prompt: false, reasoning: false, chat_template_kwargs: { thinking: false, enable_thinking: false } }),
      signal: AbortSignal.timeout(BENCH_REQUEST_TIMEOUT_MS),
    });
    const body = await fleetText(res, BENCH_BODY_CAP);
    // a missing body always carries a reason to report, either a failed request or a build larger than the cap
    if (body === null) throw new Error(benchFailureReason(res.status, res.ok, null) ?? "bench request returned no body");
    return parseSseCompletion(body);
  }

  // a seeded sample of two objective public suites, MIT licensed, scored exactly like the built-in tasks
  // these prompts live in training corpora, so a sample run measures recall as well as reasoning,
  // which is why the archive records the sample count and the flag stays opt in
  async function benchPublicSamples(rng: () => number): Promise<BenchTask[]> {
    const wanted = [
      { dataset: "openai/gsm8k", config: "main", split: "test", n: 10, parse: parseGsm8kRow },
      { dataset: "cais/mmlu", config: "global_facts", split: "test", n: 10, parse: parseMmluRow },
    ];
    const out: BenchTask[] = [];
    for (const w of wanted) {
      try {
        const infoRes = await fetch(`https://datasets-server.huggingface.co/info?dataset=${encodeURIComponent(w.dataset)}`, { signal: AbortSignal.timeout(BENCH_REQUEST_TIMEOUT_MS) });
        const info = parseJson(await fleetText(infoRes, BENCH_BODY_CAP)) as any;
        const total = Number(info?.dataset_info?.[w.config]?.splits?.[w.split]?.num_examples);
        if (!Number.isFinite(total) || total <= 0) continue;
        const offset = Math.floor(rng() * Math.max(1, total - w.n));
        const url = `https://datasets-server.huggingface.co/rows?dataset=${encodeURIComponent(w.dataset)}&config=${w.config}&split=${w.split}&offset=${offset}&length=${w.n}`;
        const rowsRes = await fetch(url, { signal: AbortSignal.timeout(BENCH_REQUEST_TIMEOUT_MS) });
        const rows = parseJson(await fleetText(rowsRes, BENCH_BODY_CAP)) as any;
        if (!Array.isArray(rows?.rows)) continue;
        rows.rows.forEach((entry: any, i: number) => {
          const t = w.parse(entry?.row, offset + i);
          if (t) out.push(t);
        });
      } catch {
        // an unreachable public server adds nothing, the built-in suite still scores
      }
    }
    return out;
  }

  // one bench line in the footer, its own key so the main bar keeps drawing underneath
  function benchStatus(text: string | undefined): void {
    try {
      if (typeof ctxRef?.ui.setStatus === "function") ctxRef.ui.setStatus(benchStatusKey, text === undefined ? undefined : `slice-of-pi: ${text}`);
    } catch {
      /* a stale ctx at the end of a run is nothing to report */
    }
  }

  // a fresh read of /slots on the address that answers this box's polls, so a tailnet-only box is judged
  // by the same live truth a poll sees rather than whatever the cache held, fail open on a failed probe
  async function benchLiveBusy(target: { baseUrl: string }, apiKey: string | undefined): Promise<boolean | null> {
    try {
      const headers: Record<string, string> = apiKey && apiKey !== "none" ? { authorization: `Bearer ${apiKey}` } : {};
      const res = await fetch(slotsUrl(target.baseUrl), { headers, signal: AbortSignal.timeout(SLOTS_TIMEOUT_MS) });
      const data = parseJson(await fleetText(res));
      if (!Array.isArray(data)) return null;
      return data.some((s: any) => s?.is_processing);
    } catch {
      return null;
    }
  }

  // runs detached from the command handler, so the session keeps prompting while the suite works,
  // progress rides the footer and every finished run lands as a durable transcript entry
  async function runBench(ctx: ExtensionCommandContext, model: Model, wantSample: boolean): Promise<void> {
    const serverId = identityOf(model.provider);
    const st = slots.get(serverId);
    // our own server reads busy because we are generating on it, which is no reason to refuse a bench of our own model between turns
    const ownKey = ctx.model ? modelKey(ctx.model) : leasingEnabled ? heldKey : undefined;
    const ours = Boolean(ownKey) && ownKey === `${serverId}/${model.id}`;
    if (st && st.state === "busy" && !(ours && !ourTurnActive() && childKeys.size === 0)) {
      ctx.ui.notify("bench needs the box idle, clean numbers cannot share a slot", "warning");
      return;
    }
    // the address that answers polls is the one we talk to, so a tailnet-only box benches over the tailnet
    const variants = fleetGroups().get(serverId) ?? [];
    const target = (st?.via ? variants.find((v) => v.provider === st.via) : undefined) ?? variants.find((v) => v.model.id === model.id) ?? variants[0];
    if (!target?.baseUrl) {
      ctx.ui.notify("bench found no address for that server, run /rank to check it", "error");
      return;
    }
    let apiKey: string | undefined;
    try {
      const auth = await ctx.modelRegistry.getApiKeyAndHeaders(target.model);
      apiKey = auth?.ok ? auth.apiKey : undefined;
    } catch {
      /* unauthenticated server, headers stay bare */
    }
    const liveBusy = await benchLiveBusy(target, apiKey);
    if (liveBusy === true && !(ours && !ourTurnActive() && childKeys.size === 0)) {
      ctx.ui.notify("bench needs the box idle, a job is running on it right now", "warning");
      return;
    }
    // templates draw from a per-run seed, so no model can score by having memorized a fixed prompt list
    const seed = Date.now() % 0x7fffffff;
    const tasks = makeSuite(seed);
    let samples = 0;
    if (wantSample) {
      const got = await benchPublicSamples(rngOf(seed ^ 0x5f3759df));
      tasks.push(...got);
      samples = got.length;
      if (!samples) ctx.ui.notify("bench could not reach the public dataset server, scoring the built-in suite only", "warning");
    }
    const benchName = displayKey(modelKey(model)) ?? displayKey(`${serverId}/${model.id}`);
    ctx.ui.notify(`bench started on ${benchName}, ${tasks.length + 1} runs${samples ? ` including ${samples} public samples` : ""}, the footer tracks it and the session stays usable`, "info");
    const responses: Record<string, string> = {};
    let probe: { text: string; tps: number | null; prefillTps: number | null; promptN: number | null; promptMs: number | null };
    let prefillShort: { promptN: number | null; promptMs: number | null };
    let prefillLong: { promptN: number | null; promptMs: number | null };
    benchRunning = true;
    let done = 0;
    const total = tasks.length + 4; // warmup, the speed probe and both prefill probes included
    const tick = (): void => benchStatus(`bench ${benchName} ${++done}/${total}`);
    try {
      // one short warmup so first-request costs never land in the probe
      await benchCompletion(target.baseUrl, apiKey, tasks[0].prompt, 8);
      tick();
      for (const t of tasks) {
        responses[t.id] = (await benchCompletion(target.baseUrl, apiKey, t.prompt, t.maxTokens)).text;
        tick();
      }
      probe = await benchCompletion(target.baseUrl, apiKey, BENCH_PROBE_PROMPT, BENCH_PROBE_TOKENS);
      tick();
      // the larger prompt goes first, so a cache left by the smaller one cannot make the larger one look cheaper
      prefillLong = await benchCompletion(target.baseUrl, apiKey, PREFILL_UNIT.repeat(PREFILL_LONG_UNITS), 1);
      tick();
      prefillShort = await benchCompletion(target.baseUrl, apiKey, PREFILL_UNIT.repeat(PREFILL_SHORT_UNITS), 1);
      tick();
    } catch (e) {
      ctx.ui.notify(`bench aborted, ${e instanceof Error ? e.message : String(e)}`, "error");
      return;
    } finally {
      benchRunning = false;
      benchStatus(undefined);
    }
    const scores = scoreResponses(tasks, responses);
    // an all zero suite across every class means the server did not answer the suite at all,
    // archiving that would poison the model's global quality score, so it is a failed run instead
    if (scores.every((s) => s.score === 0)) {
      ctx.ui.notify("bench scored zero on every task, nothing archived, the server did not answer the suite", "error");
      return;
    }
    const ev = evidenceOf({ provider: target.provider, id: target.model?.id, name: target.model?.name });
    const sig = benchSig(ev);
    if (!sig) {
      ctx.ui.notify("bench could not fingerprint the served model, nothing archived", "error");
      return;
    }
    const at = Date.now();
    const byClass: Partial<Record<import("./scoring.ts").TaskClass, number>> = {};
    for (const cls of [...new Set(scores.map((s) => s.class))]) {
      const q = aggregateQuality(scores, cls);
      if (q !== undefined) byClass[cls] = q;
    }
    // reruns average into the archive instead of overwriting it, suite noise shrinks with every run
    const qualityPath = qualityPathOf(benchDir, sig);
    const quality = appendQualityRun(readBenchRecord<QualityRecord>(qualityPath), { at, quality: byClass, seed, sample: samples }, SUITE_VERSION);
    quality.sig = sig;
    // the gap the rate was measured across rides along, so an odd figure stays auditable
    const prefillGap = prefillLong.promptN !== null && prefillShort.promptN !== null ? prefillLong.promptN - prefillShort.promptN : null;
    const speed: SpeedRecord = {
      sig,
      serverId,
      suite: SUITE_VERSION,
      at,
      tps: probe.tps,
      prefillTps: prefillRateFromPair({ tokens: prefillShort.promptN, ms: prefillShort.promptMs }, { tokens: prefillLong.promptN, ms: prefillLong.promptMs }),
      prefillTokens: prefillGap,
    };
    try {
      mkdirSync(benchDir, { recursive: true });
      writeJsonAtomic(qualityPath, JSON.stringify(quality));
      writeJsonAtomic(speedPathOf(benchDir, serverId, sig), JSON.stringify(speed));
      benchReads.delete(qualityPath);
      benchReads.delete(speedPathOf(benchDir, serverId, sig));
    } catch {
      ctx.ui.notify("bench could not write its archive, the run is lost", "error");
      return;
    }
    const qBits = Object.entries(quality.quality).map(([c, v]) => `${c} ${(v as number).toFixed(1)}`).join(" ");
    const prefillBit = speed.prefillTps
      ? `prefill ${Math.round(speed.prefillTps)} tok/s over a ${Math.round((speed.prefillTokens ?? 0) / 1000)}k token difference`
      : "prefill not available";
    const sBits = [speed.tps ? `decode ${Math.round(speed.tps)} tok/s` : "", prefillBit].filter(Boolean).join(", ");
    const summary = `${benchName}: ${qBits}${sBits ? ` | ${sBits}` : ""} | archived`;
    // the entry persists in the transcript, one block per run surviving reload and scrollback,
    // the notice is the same words as a toast, a transient echo rather than the record
    pi.appendEntry(entryType("bench"), { at, name: benchName, suite: SUITE_VERSION, summary });
    ctx.ui.notify(`bench ${summary}`, "info");
  }

  // RANKING

  // every fleet model scored for a task class, with busy, claimed and unreachable ones kept and given a reason so callers can explain
  // gated applies the /fleet allowlist, dispatch reads it gated and conversation landing reads it open,
  // because the allowlist chooses what a child may run, not where a human's conversation may live
  function buildCandidates(includeOwn = false, gated = true): Candidate[] {
    const out: Candidate[] = [];
    // sameness is measured against the model this conversation runs on, keeping the same weights or at least quant and family preserves how it behaves
    const curEv = evidenceOf(ctxRef?.model);
    const currentKey = ctxRef?.model ? modelKey(ctxRef.model) : "";
    const ownKey = currentKey || (leasingEnabled ? heldKey ?? "" : "");
    for (const m of fleetModelsDeduped()) {
      const key = modelKey(m);
      const offAllow = gated && !subagentAllowed(`${m.provider}/${m.id}`, subagentAllow, true); // a /fleet decision, kept visible with a reason below
      if (!includeOwn && (key === currentKey || (leasingEnabled && key === heldKey))) continue; // busy running us
      const s = slots.get(identityOf(m.provider));
      const prof = cfg.profiles[key] ?? cfg.profiles[m.provider];
      const isOwn = Boolean(ownKey) && key === ownKey;
      let exclude: string | undefined;
      if (!s) exclude = "not polled yet";
      else if (s.state === "unreachable") exclude = `unreachable (${s.error || "?"})`;
      else if (s.state === "error") exclude = `endpoint error (${s.error || "?"})`;
      else if (s.state === "busy") {
        // our own server reads busy because we are generating on it, which is no reason to refuse an own-slot child that simply queues behind
        // only while this session is running, or has a child in flight, do we call that busy interval ours, so a foreign job still excludes it
        if (isOwn && (ourTurnActive() || childKeys.size > 0)) exclude = undefined;
        else if (isOwn) exclude = `busy ${s.busy}/${s.slots} — ours only while this session is generating; nothing of ours is in flight now`;
        else exclude = `busy ${s.busy}/${s.slots}`;
      }
      // a box this session leases is never a dispatch target, a 1-slot server cannot serve our own turn
      // and a child at once, the child queues behind us while we sit waiting on it, a deadlock not a gain
      if (leasingEnabled && heldKey && key === heldKey && !leaseExpired) exclude = "leased to this session, never tasked";
      const claim = leasedByOther(key);
      if (!exclude && claim) exclude = `claimed by ${peerTag(claim)}`;
      // the allowlist is a human decision, so it outranks a transient state and says why the row cannot be tasked
      if (offAllow) exclude = "off the /fleet allowlist";
      // evidence order, what the server says it serves through /props, then the id and name in models.json
      // a provider whose /props 401s falls back to names
      const ev = evidenceOf(m);
      let modelProfile = ev?.modelPath || ev?.ftype ? profileFromServer(ev) : parseModelProfile(`${m.id} ${m.name ?? ""}`);
      if (prof?.quality !== undefined) modelProfile = { ...modelProfile, quality: prof.quality };
      const nCtx = s?.nCtx ?? ev?.nCtx ?? null;
      let kind: HostKind = "remote";
      try {
        kind = hostKind(new URL(m.baseUrl ?? "").hostname);
      } catch {
        /* keep remote */
      }
      out.push({
        key,
        label: displayKey(key),
        // a box already running this conversation's model has a hot prefix cache
        warm: Boolean(curEv && ev && fileKey(curEv) && fileKey(curEv) === fileKey(ev)),
        provider: m.provider,
        own: isOwn,
        modelProfile,
        kind,
        rttMs: s?.rttMs,
        measuredTps: prof?.tps ?? s?.tps ?? null,
        measuredPrefillTps: prof?.prefillTps ?? s?.prefillTps ?? null,
        nCtx,
        same: samenessScore(curEv, ev),
        bench: benchEvidenceFor(identityOf(m.provider), ev),
        exclude,
      });
    }
    return out;
  }

  function rankSection(cls: TaskClass, limit = 8, includeOwn = false): string[] {
    const ranked = rankCandidates(buildCandidates(includeOwn), cls);
    return [`ranked for task class "${cls}", ${rankFormulaText(cls)}, * live poll, ~ size estimate:`, ...rankTable(ranked, limit).map((l) => `  ${l}`)];
  }

  // LEASE VIEWS

  // the claim a peer's record actually imposes on us
  // a holder that has not touched the box inside its own idle window plus grace blocks nothing, even while it still publishes the claim
  // an idle, crashed or stuck holder cannot hold a GPU hostage
  // a holder publishing no window, auto-release off, is respected indefinitely
  // a claim must be provable before it can move a conversation
  // with a fleet key set an unsigned claim is ignored, and a signed one ages out on the holder's own timestamp
  // a published fingerprint that settles to a different server than its own claim key names is contradicted
  function claimOf(r: PeerSession): string | null {
    if (!claimSigned(cfg.fleetKey, { ...r, now: Date.now() })) return null;
    if (contradictedClaim(r)) return null;
    return claimRespected(r.leasing, {
      leaseExpired: r.leaseExpired,
      leaseIdleMs: r.leaseIdleMs,
      leaseActiveAt: r.leaseActiveAt,
      holderNow: r.holderNow,
      lastSeen: r.lastSeen,
      now: Date.now(),
    })
      ? r.leasing
      : null;
  }

  function contradictedClaim(r: PeerSession): boolean {
    const key = r.leasing;
    const fp = r.leasingFp;
    if (!key || !fp) return false;
    const i = key.indexOf("/");
    const srv = i > 0 ? key.slice(0, i) : key;
    const local = idForFingerprint(fp);
    return Boolean(local) && local !== srv;
  }

  function holdersOf(key: string): PeerSession[] {
    return [...peers.values()].filter((r) => claimOf(r) === key);
  }

  function leasedByOther(key: string): PeerSession | undefined {
    return holdersOf(key)[0];
  }

  // A holder is a short tag of its session id and nothing else. No host, no address, no session name
  // and no working directory reaches a notice, since the holder may be working on something confidential.
  function peerTag(r: PeerSession): string {
    return `peer ${createHash("sha1").update(r.sessionId).digest("hex").slice(0, 4)}`;
  }

  // UI

  // background timers outlive the session ctx after an exit, a reload or a replaced session
  // pi's ctx getters throw a stale ctx error once the runner is invalidated, so stop the loop rather than let it escape
  function isStaleCtxError(e: unknown): boolean {
    return /stale|invalidated/i.test(e instanceof Error ? e.message : String(e));
  }

  function stopLoop() {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = undefined;
  }

  // notify from a background path where the ctx may be stale, since a session can end while a timer is in flight
  // an unhandled rejection from an extension takes the whole process down, so these paths swallow it and stop the loop
  function safeNotify(ctx: ExtensionContext | ExtensionCommandContext, msg: string, kind: "info" | "warning" | "error"): void {
    try {
      ctx.ui.notify(msg, kind);
    } catch (e) {
      if (isStaleCtxError(e)) stopLoop();
    }
  }

  // the box half of a claim key in names, the model half is implied by the model this
  // session stands on, since a llama.cpp server serves one model at a time
  function boxNameOf(key: string): string {
    const i = key.indexOf("/");
    const srv = i < 0 ? key : key.slice(0, i);
    return nameById.get(srv) ?? srv;
  }

  // tattle targets carry the polled port so the socket check on that box is copy-paste ready
  function tattleLabel(key: string): string {
    const url = slots.get(key)?.url ?? "";
    let port = "";
    try {
      const u = new URL(url);
      port = u.port || (u.protocol === "https:" ? "443" : "80");
    } catch {
      // an unusable url still tattles, the box name alone is enough
    }
    return port ? `${boxNameOf(key)}:${port}` : boxNameOf(key);
  }

  // One lease reading for every surface, so a flag and a claim cannot disagree.
  // off is the flag itself, none means armed with no box here that may be held, and
  // holding carries when an unused box goes back to the fleet.
  function leaseText(): string {
    if (!leasingEnabled) return "lease: off";
    if (!heldKey) return "lease: none";
    const box = boxNameOf(heldKey);
    if (leaseExpired) return `⚑ holding ${box} · lent out while idle`;
    return `⚑ holding ${box} · expiration: ${autoRelease ? minsOf(leaseIdleMs) : "off"}`;
  }

  // where this session's subagents may run, the same words as the /lease row and /lease status
  function subagentText(): string {
    return `subagents: ${subagentMode}`;
  }

  // the row in a few words, the long version lives in the README and in a refusal that needs explaining
  function subagentWhy(): string {
    if (subagentMode === "local") return "this box only";
    if (subagentMode === "off") return "no delegation";
    return "other boxes only";
  }

  // what each tattletale mode watches, in a few words
  function tattleWhy(mode: TattleMode): string {
    if (mode === "off") return "foreign clients go unreported";
    if (mode === "leased") return "only this session's leased box reports foreign clients";
    return "any server serving a client without slice-of-pi gets a notice";
  }

  function renderWidget() {
    const ctx = ctxRef;
    if (!ctx) return;
    let hasUI = false;
    try {
      hasUI = ctx.hasUI;
    } catch (e) {
      if (isStaleCtxError(e)) stopLoop();
      return;
    }
    if (!hasUI) return;
    // canonical server identities, LAN and tailnet twins count once
    const providers = new Set(slots.keys());
    // which servers a peer holds, by identity id
    // an idle-released claim is not a claim, so it must not dim a slot or a picker row
    const claimedOn = new Set<string>();
    for (const r of peers.values()) {
      const key = claimOf(r);
      const i = key ? key.indexOf("/") : -1;
      if (key && i >= 0) claimedOn.add(key.slice(0, i));
    }
    let idle = 0;
    for (const p of providers) {
      if (slots.get(p)?.state === "idle" && !claimedOn.has(p)) idle++;
    }
    // is the box this conversation runs on free right now, realtime rather than waiting for the next poll
    // our own turn or an own-slot child occupies the 1-slot server even while the last /slots answer said idle
    const here = ctx.model ? slots.get(identityOf(ctx.model.provider)) : undefined;
    const oursActive = agentActive || childKeys.size > 0;
    let slotState = "n/a"; // no slot record, a cloud or API model, or nothing polled yet
    if (oursActive) slotState = "busy";
    else if (here?.state === "idle") slotState = "idle";
    else if (here?.state === "busy") slotState = "busy";
    else if (here?.state === "unreachable" || here?.state === "error") slotState = "down";
    // total server count, even before the first successful poll
    const total = providers.size || new Set(fleetModels().map((m) => identityOf(m.provider))).size;
    // one compact line in the common status bar, icons carry the states and rare states append their words
    let leaseCell = "\u2691 off";
    if (leasingEnabled && heldKey) {
      leaseCell = `\u2691 ${boxNameOf(heldKey)}`;
      if (leaseExpired) leaseCell += " lent";
    }
    const parts = [`\u26c1 ${idle}/${total} idle`, `\u29c8 ${slotState}`, leaseCell, `\u2699 ${subagentMode}`];
    if (parked) parts.push(`parked on ${boxNameOf(parked.key)} \u00b7 ${parked.tag} holds it`);
    parts.push(myPort ? `\u21c6 :${myPort}` : "\u21c6 silent");
    // the counts come from the entries, since a bounded wait frees a slot while its child lives on
    const c = queueCounts(queue);
    if (c.waiting || c.running) parts.push(`\u2261 ${c.waiting} waiting${c.running ? `, ${c.running} running` : ""}`);
    if (evicting) parts.push("\u21bb migrating");
    // a live child adds its count and the chord that opens the viewer, the per-child detail lives there
    let live = 0;
    for (const j of childJobs.values()) if (j.status === "running") live++;
    if (live) parts.push(`\u2316 (${live}) ${cfg.childShortcut}`);
    if (typeof ctx.ui.setStatus === "function") ctx.ui.setStatus(PKG_ID, `slice-of-pi: ${parts.join(" \u00b7 ")}`);
  }

  // a compact one-line description of a candidate for the prompt block, the long rankLine is for /rank
  function briefLine(c: RankedCandidate): string {
    // the content-hash server id is useless to a model that wants to pin a box, so show the name it would type
    const bits = [displayKey(c.key)];
    if (c.nCtx) bits.push(`ctx ${Math.round(c.nCtx / 1024)}k`);
    if (c.measuredTps) bits.push(`${Math.round(c.measuredTps)} tok/s`);
    else if (c.measuredPrefillTps) bits.push(`${Math.round(c.measuredPrefillTps)} prefill tok/s`);
    return bits.join(" ");
  }

  // DELEGATION DOCTRINE, so the model reaches for the fleet without being asked
  // the model behind a candidate key, the registry can refresh while a pick is already in flight
  function modelForKey(key: string) {
    // a cloud key is not a fleet entry, so the registry itself answers when no box carries it
    return (
      fleetModelsDeduped().find((m) => modelKey(m) === key) ??
      (ctxRef?.modelRegistry.getAll() ?? []).find((m: any) => modelKey(m) === key)
    );
  }

  // the key this session stands on, a llama.cpp server holds one model at a time
  function ownModelKey(): string {
    if (ctxRef?.model) return modelKey(ctxRef.model);
    return leasingEnabled ? heldKey ?? "" : "";
  }

  // every name that reaches the server behind a candidate key: id, address name, provider aliases, model name
  function namesForServerKey(key: string): string[] {
    const cut = key.indexOf("/");
    const id = cut > 0 ? key.slice(0, cut) : key;
    const modelId = cut > 0 ? key.slice(cut + 1) : "";
    const out = [id, nameById.get(id) ?? id];
    // a pin may be the provider/id spelling from models.json that a model copies out of fleet_status, so the
    // composite belongs here too and not only the bare address name a human would type
    for (const [prov, pid] of idByProvider) if (pid === id) {
      out.push(prov);
      if (modelId) out.push(`${prov}/${modelId}`);
    }
    for (const m of fleetModels()) if (modelKey(m) === key && m.name) out.push(m.name);
    return out.map((s) => String(s).toLowerCase());
  }

  // an enabled api model is a dispatchable candidate with no box under it, it never leases, claims or slots anything.
  // the child's pi process runs on this host and talks to the provider with keys this machine already holds.
  function apiCandidates(): Candidate[] {
    const all = (ctxRef?.modelRegistry.getAll() ?? []) as any[];
    const curEv = evidenceOf(ctxRef?.model);
    const out: Candidate[] = [];
    for (const m of all) {
      if (isFleetHost(m.baseUrl)) continue; // boxes ride buildCandidates, which honors the allowlist there
      if (!subagentAllowed(`${m.provider}/${m.id}`, subagentAllow, false)) continue;
      out.push({
        key: modelKey(m),
        label: `${m.provider}/${m.name ?? m.id}`,
        provider: m.provider,
        modelProfile: parseModelProfile(`${m.id} ${m.name ?? ""}`),
        kind: "remote",
        api: true,
        nCtx: typeof m.contextWindow === "number" ? m.contextWindow : null,
        same: samenessScore(curEv, evidenceOf(m)),
      });
    }
    return out;
  }

  // remote excludes this box but reaches api providers, local offers nothing but this box, off has no candidates at all
  function candidatesFor(mode: SubagentMode): Candidate[] {
    if (mode === "off") return [];
    const all = buildCandidates(mode === "local");
    if (mode === "local") return all.filter((c) => c.key === ownModelKey());
    return [...all, ...apiCandidates()];
  }

  // the slots a child could actually land on now, exclusions stay out so no path offers a busy or claimed box
  function freeCandidates(cls: TaskClass, reserved: Set<string> = new Set()): RankedCandidate[] {
    return rankCandidates(candidatesFor(subagentMode), cls).filter((c) => !c.exclude && !reserved.has(c.key));
  }

  // a system prompt section is the only lever that reliably changes what a model volunteers to do
  // it is rebuilt every turn from live slot state, so it can never advertise a box that is busy
  function doctrineText(): string {
    if (!fleetModels().length) return ""; // no llama.cpp fleet in this session's models file, nothing to say
    if (subagentMode === "off") {
      return "Delegation is off in this session, /lease subagents off. fleet_subagent and fleet_batch will refuse, so do the work yourself and do not offer to delegate. fleet_status still reads the fleet.";
    }
    const usable = freeCandidates("code", reservedKeys);
    const lines: string[] = [];
    lines.push("Fleet capacity is yours to spend, and using it is the default rather than a favour.");
    if (usable.length) {
      lines.push(`Idle and unclaimed right now, ${usable.length} of them: ${usable.slice(0, 3).map(briefLine).join(" · ")}.`);
      lines.push("Delegate without waiting to be asked. Any self-contained step belongs on a fleet slot, a research pass, log or test analysis, a large grep or search, a build, a lint run, drafting, a corpus summary, a second opinion from another model.");
      lines.push("Keep for yourself the decisions, the edits, and anything that needs this conversation, since a child never sees it and must be told everything.");
      lines.push("Independent steps go out together. One fleet_batch call fans a list of tasks across several boxes at once and costs a single tool call where the same job done locally costs twenty of them and a chunk of your context window, so reach for it before reading a list of files one at a time, and use fleet_subagent when there is only the one step.");
      lines.push("Not delegating has a cost you are paying now, your own context window is the scarce resource and a free box elsewhere is capacity you own and are not using.");
      lines.push("Dispatch is detached, the call returns a job id and the finished child reports itself as a follow-up, so you keep working. Set wait true only when the answer must arrive inside the call, and fleet_results prints what is in flight.");
    } else if (![...slots.values()].some((sv) => sv.state === "idle" || sv.state === "busy")) {
      // an empty slot map is a session that has not polled yet, saying "busy" would send the model to work locally for nothing
      lines.push("Slot state is not polled yet in this session. Do not offer to delegate, call fleet_status first and read what is actually free.");
    } else {
      lines.push("Nothing is idle right now, every box is busy or claimed. Do not offer to delegate, say the fleet is busy and work locally.");
    }
    if (leasingEnabled && heldKey && !leaseExpired) {
      lines.push(`Policy, ${boxNameOf(heldKey)} is leased to this session and is never tasked, a 1-slot server cannot serve our turn and a child at once, so children go to the rest of the fleet.`);
    } else if (subagentMode === "local") {
      lines.push("Policy, children run on this session's own box only, dispatch is detached so a child starts once your turn releases the slot.");
    } else {
      lines.push("Policy, children never run on this session's own box, keep them on the rest of the fleet.");
    }
    if (parked) lines.push(`This session is parked, ${parked.tag} holds ${boxNameOf(parked.key)}, so nothing of ours runs there.`);
    lines.push("The cost is reasoning, not tool calls. Opening a file or running a grep here costs nothing, while a child costs a whole model run, so what belongs on the fleet is work that has to think, a long analysis, a draft, a large output that needs judging, a second opinion from another model. Sending out a step that only opens a file is worse than doing it here, and reading a list of files one at a time when eight could go out together is the other way round.");
    const c = queueCounts(queue);
    if (c.waiting || c.running) lines.push(`Queue, ${c.waiting} human task(s) waiting and ${c.running} running, they start themselves as slots free.`);
    return lines.join("\n");
  }

  function queueSummary(): string {
    if (!queue.length) return "queue is empty, /lease queue <task> adds work that starts when a slot frees";
    return `queue (${queue.length}):\n` + queue.map((q) => `  #${q.id} ${q.status} · ${q.cls} · ${q.task.slice(0, 70)}${q.note ? ` · ${q.note}` : ""}`).join("\n");
  }

  // queued work starts on its own, on the next poll, as soon as a slot is actually free
  // nothing here invents a task, the tasks are the human's, and the plugin only owns the timing
  function pumpQueue(): void {
    const ctx = ctxRef;
    if (!ctx || !queue.some((q) => q.status === "queued")) return;
    while (queueActive < cfg.queueParallel) {
      const next = queue.find((q) => q.status === "queued");
      if (!next) break;
      // one ledger with dispatch and batch, so a queue child sees the box a detached child still holds,
      // and it holds its own box there until the child closes rather than until /slots reports it busy
      const free = freeCandidates(next.cls, reservedKeys)[0];
      const model = free ? modelForKey(free.key) : undefined;
      if (!model) break; // still saturated, retried on the next poll at no cost
      queueActive++;
      reservedKeys.add(free.key);
      next.status = "running";
      next.key = free.key;
      next.note = `running on ${free.key}`;
      const childSid = `${self.sessionId}-queue-${next.id}-${Date.now().toString(36)}`;
      const { job, done } = startChild(model, next.task, next.cwd, next.cls, childSid);
      // the wait is bounded so a wedged child cannot stop the queue draining for the rest of the session,
      // while the entry and its box stay held until the child really closes
      void waitOrRelease(done, job, childWaitMs())
        .then((r) => {
          if (r.gaveUp) {
            next.note = `still running after ${minsOf(childWaitMs())}, it reports itself when it finishes`;
            return;
          }
          next.status = r.code === 0 ? "done" : "failed";
          next.note = `exit ${r.code ?? "ended"} on ${model.provider}/${model.id}`;
          pi.sendMessage({
            customType: "fleet-queue-result",
            content: `[queued task #${next.id} · ${model.provider}/${model.id} · class ${next.cls} · exit ${r.code ?? "ended"}]\n\n${r.text.slice(0, 20000)}`,
            display: true,
          });
        })
        .catch((e) => {
          next.status = "failed";
          next.note = (e as Error).message;
        })
        .finally(() => {
          reservedKeys.delete(free.key);
          queueActive--;
          renderWidget();
        });
    }
    renderWidget();
  }

  let inFlight: Promise<void> | undefined;

  // one pass at a time, a slow probe outlives the poll interval and two passes would reconcile the same maps
  // an overlapping caller waits for the pass in flight instead of starting a second one
  async function tick(): Promise<void> {
    if (inFlight) return inFlight;
    inFlight = (async () => {
      try {
        await refreshIdentity();
        const back = await pollSlots();
        // a switched-away server that reads idle needs no more attributing, the window bounds a hung one
        if (drainKey && (Date.now() >= drainUntil || slots.get(drainKey.split("/")[0])?.state === "idle")) drainKey = undefined;
        await pollPeers();
        renderWidget();
        enforceClaimScope(); // a resumed claim is checked once against what the box really is
        checkLeaseIdle(); // an unused lease gives the box back, using it again takes it back
        checkEviction(); // a claim may have appeared on the model we are using
        checkPark(); // a parked session retries for a landing spot without touching its context
        checkTattle(); // a server serving a client without slice-of-pi gets one notice per episode
        pumpQueue(); // queued human work starts itself the moment a slot is free
        // a box coming back is the only event that changes the ranking on its own, so re-rank and say so
        if (back.length) await refreshRank(`${back.join(", ")} came back online`);
      } catch (e) {
        // a stale ctx retires the loop quietly, while transient fetch or exec failures are tolerated and retried next tick
        if (isStaleCtxError(e)) stopLoop();
      }
    })().finally(() => {
      inFlight = undefined;
    });
    return inFlight;
  }

  // the ranking is recomputed when it really changes, at session start and when a server comes back, and cached for /lease status
  let lastRank: { at: number; trigger: string; klass: TaskClass; best?: RankedCandidate } | undefined;

  async function refreshRank(trigger: string): Promise<void> {
    const ctx = ctxRef;
    if (!ctx) return;
    const klass: TaskClass = "code"; // no task text, what a general dispatch wants
    const best = rankCandidates(candidatesFor(subagentMode), klass)[0];
    lastRank = { at: Date.now(), trigger, klass, best };
    safeNotify(
      ctx,
      `slice-of-pi: fleet ranked (${trigger}) — ${best ? `best free slot ${rankLine(best)}` : "no idle, unclaimed slot right now"}`,
      "info",
    );
    renderWidget();
  }

  function startLoop(): Promise<void> {
    if (pollTimer) clearInterval(pollTimer);
    // returned so session_start can await it, a doctrine built before the first poll would call a free fleet busy
    const first = tick();
    pollTimer = setInterval(() => void tick(), cfg.pollMs);
    pollTimer.unref?.();
    return first;
  }

  // MODEL GUARD

  async function bounce(model: any, previousModel?: any) {
    const ctx = ctxRef;
    if (!ctx) return;
    const key = modelKey(model);
    const other = leasedByOther(key);
    if (!other) return;
    if (typeof ctx.ui?.notify !== "function") return;
    ctx.ui.notify(`${displayKey(key)} is claimed by ${peerTag(other)}`, "error");
    reverting = true;
    try {
      const free = (m: any) => !leasedByOther(modelKey(m));
      const target = previousModel && free(previousModel) ? previousModel : ctx.modelRegistry.getAll().find((m) => isFleetHost(m.baseUrl) && free(m));
      if (target) {
        await pi.setModel(target);
        ctx.ui.notify(`slice-of-pi: reverted to ${displayKey(modelKey(target))} (that model is free)`, "info");
      } else {
        ctx.ui.notify("slice-of-pi: every fleet model is claimed. Run /rank to see who holds them.", "error");
      }
    } finally {
      reverting = false;
    }
  }

  // EVICTION

  // where we can move to, ranked by fit rather than the dispatch score
  // fit is the window a server actually runs, how close its weights are to the ones this conversation was built on, then quality and speed
  // locality weighs lightly because a migration lands inside a live conversation
  // availability is a gate and not a score, only idle, unclaimed and reachable servers are landing spots
  // a worse-fit idle box beats a perfect-fit busy one, since busy means waiting while a slightly worse model works right now
  // capacity is not a gate, compaction already guarantees the conversation fits, so a small window stays a valid last resort
  function migrationTarget(fromKey: string): { model?: any; ranked: RankedCandidate[] } {
    const ctx = ctxRef;
    if (!ctx) return { ranked: [] };
    // api providers are dispatchable but never a landing spot, eviction and parking move between boxes only
    const ranked = rankForFit(buildCandidates(false, false), "code").filter((c) => c.key !== fromKey && !c.api);
    for (const c of ranked) {
      if (c.exclude) continue; // busy, claimed or unreachable is never a landing spot
      const m = ctx.modelRegistry.getAll().find((mm: any) => modelKey(mm) === c.key);
      if (m) return { model: m, ranked };
    }
    // fleet only, a cloud or API model is never a landing spot
    // a session with nowhere to go parks visibly rather than being moved onto another class of model
    return { ranked };
  }

  // why a landing spot was picked and what the runner-up lacked, in names
  function migrationWhy(ranked: RankedCandidate[], pickedKey: string): string {
    const picked = ranked.find((r) => r.key === pickedKey);
    if (!picked) return "";
    const bits = [
      `fit ${picked.fit?.toFixed(1) ?? "?"}/10`,
      `${ctxLabel(picked.nCtx)}${picked.capacity === undefined ? "" : ` cap ${picked.capacity.toFixed(0)}/10`}`,
      `same ${picked.same?.toFixed(0) ?? "?"}/10`,
      `perf ${picked.perf.toFixed(1)}/10`,
      picked.kind,
    ];
    const runner = ranked.find((r) => !r.exclude && r.key !== pickedKey);
    const skipped = runner ? ` · next ${displayKey(runner.key)} fit ${runner.fit?.toFixed(1) ?? "?"}` : "";
    return ` [${bits.join(" · ")}]${skipped}`;
  }

  // IDLE-RELEASE

  // only activity on the key we claim counts as use of the claimed box, activity on another model must not keep a lease alive
  const usingHeldKey = () => Boolean(heldKey) && ctxRef !== null && Boolean(ctxRef.model) && modelKey(ctxRef.model) === heldKey;
  const childOnHeldKey = () => Boolean(heldKey) && [...childKeys.values()].some((k) => k === heldKey);

  // stamp real use of the claimed box, the timestamp every peer judges by
  function noteLeaseUse(): void {
    if (!leasingEnabled || !heldKey) return;
    lastLeaseUseAt = Date.now();
    // fresh use reclaims an idle-released box at once, a poll pass can be slow and peers must not see it free while we generate on it
    if (leaseExpired && autoRelease) reclaimLease();
  }

  // runs on the poll timer and not on an agent turn, since an idle session has no turn that could notice anything
  // peers make the same judgement from the published timestamp, so neither side waits for the idle holder
  function checkLeaseIdle(): void {
    const now = Date.now();
    for (const [k, t] of [...fledAt]) if (now - t > FLEE_MEMORY_MS) fledAt.delete(k);
    for (const [k, t] of [...parkedNoted]) if (now - t > FLEE_MEMORY_MS) parkedNoted.delete(k);
    if (!leasingEnabled || !heldKey) return;

    // real GPU use on the leased box refreshes the window, our own turn, a child of ours running there, or that slot busy while ours is in flight
    // a foreign job on the box is not our use, and holding a lease because of it would be dishonest
    if ((usingHeldKey() && ourTurnActive()) || childOnHeldKey()) lastLeaseUseAt = now;

    if (leaseExpired) {
      // in use again inside the window takes it back, and anyone who moved in is pushed out by their own eviction path
      if (autoRelease && now - lastLeaseUseAt < leaseIdleMs) reclaimLease();
      return;
    }
    if (!autoRelease) return;
    if (now - lastLeaseUseAt <= leaseIdleMs) return;

    leaseExpired = true;
    try {
      ctxRef?.ui.notify(
        `⚑ auto-released ${displayKey(heldKey)} after ${minsOf(leaseIdleMs)} unused — every session can use it now. Using it again re-claims it (whoever moved in gets compacted and migrated).`,
        "info",
      );
    } catch {
      /* stale ctx, the flags still hold and the loop is stopping anyway */
    }
    renderWidget();
  }

  function reclaimLease(): void {
    if (!heldKey) return;
    leaseExpired = false;
    const rivals = holdersOf(heldKey);
    try {
      if (rivals.length) {
        ctxRef?.ui.notify(
          `⚑ ${displayKey(heldKey)} is in use again — re-claiming it from ${peerTag(rivals[0])}. They are now the ones being pushed out: compact, then migrate.`,
          "warning",
        );
      } else {
        ctxRef?.ui.notify(`slice-of-pi: re-claimed ${displayKey(heldKey)} (idle-released, in use again)`, "info");
      }
    } catch {
      /* stale ctx */
    }
    renderWidget();
  }

  // The landing spot comes from evictOrPark, so compaction only ever runs on a move that has
  // somewhere to land, and a full fleet costs the conversation nothing.
  function flee(key: string, holder: PeerSession, target: any): void {
    const ctx = ctxRef;
    if (!ctx || evicting || !target) return;
    evicting = true;
    // remember the departure so one claim does not chase us twice
    // only for RE_FLEE_MS, since a holder that auto-released and then re-claimed the same box is a new claim
    fledAt.set(`${key}|${holder.sessionId}`, Date.now());
    const tag = peerTag(holder);
    const { ranked } = migrationTarget(key);
    let migrated = false; // exactly one migration per eviction, watchdog or not
    const finish = (note: string) => {
      if (migrated) return;
      migrated = true;
      reverting = true; // our own move must not drag an armed lease onto the new model
      void pi
        .setModel(target)
        .then(() => {
          reverting = false;
          evicting = false;
          parked = undefined; // parked only until there is somewhere to go
          safeNotify(
            ctx,
            `slice-of-pi: evicted from ${displayKey(key)} by ${tag}${note} \u2192 migrated to ${displayKey(modelKey(target))}${migrationWhy(ranked, modelKey(target))}`,
            "info",
          );
          pi.appendEntry(entryType("evict"), { from: key, by: holder.sessionId, to: modelKey(target), note });
        })
        .catch((e: unknown) => {
          reverting = false;
          evicting = false;
          safeNotify(ctx, `slice-of-pi: eviction migration to ${displayKey(modelKey(target))} failed: ${(e as Error).message}`, "error");
        });
    };

    const need = compactionNeeded(target);
    ctx.ui.notify(
      `⚑ ${displayKey(key)} was leased by ${tag} — ${need.compact ? "leaving on our terms, compacting first" : "moving as we are, no compaction needed"}${need.note}`,
      "warning",
    );
    if (need.compact && typeof ctx.compact === "function") {
      const watchdog = setTimeout(() => {
        safeNotify(ctx, `slice-of-pi: compaction is still queued behind the holder on that 1-slot server — migrating now; run /compact afterwards if you want it tighter`, "warning");
        finish(" (compaction left queued)");
      }, EVICT_COMPACT_WAIT_MS);
      watchdog.unref?.();
      ctx.compact({
        customInstructions:
          "Summarise the working state so it survives a switch to a different model: the goal, decisions and why, file paths and identifiers touched, commands run with their results, and open questions. Keep paths, identifiers and error strings verbatim.",
        onComplete: () => {
          clearTimeout(watchdog);
          finish(" (compacted)");
        },
        onError: (err: Error) => {
          clearTimeout(watchdog);
          ctx.ui.notify(`slice-of-pi: compaction failed (${err.message}) — migrating anyway; run /compact when idle`, "warning");
          finish(" (compaction failed)");
        },
      });
      return;
    }
    finish(need.compact ? " (no compaction available)" : "");
  }

  // the branch this session stands on, oldest first, exactly what pi reads for its own compaction
  function branchEntries(): any[] {
    const sm: any = ctxRef?.sessionManager;
    if (typeof sm?.getBranch === "function") return sm.getBranch();
    return typeof sm?.getEntries === "function" ? sm.getEntries() : [];
  }

  // the newest entry is a compaction, so the window already holds a summary and a second one
  // would be paid for with nothing left to fit
  function justCompacted(): boolean {
    return branchEntries().at(-1)?.type === "compaction";
  }

  // tokens this conversation holds on its current model, from pi's own usage math on its last
  // assistant turn, so our fill and pi's own compaction threshold are the same measurement
  function contextTokens(): number | undefined {
    const usage = getLastAssistantUsage(branchEntries());
    if (!usage) return undefined;
    const tokens = calculateContextTokens(usage);
    return tokens > 0 ? tokens : undefined;
  }

  // the window the landing box is actually running, which is what has to hold the conversation,
  // not the window its file was built for
  function landingWindow(m: any): number | undefined {
    return slots.get(identityOf(m?.provider))?.nCtx ?? evidenceOf(m)?.nCtx ?? m?.contextWindow ?? undefined;
  }

  // binary rounding, so a 131072 token window reads 128k here exactly as it does on a picker row
  function kOf(n: number): string {
    return n >= 1024 ? `${Math.round(n / 1024)}k` : String(n);
  }

  // Compaction is only worth what it costs when the conversation would crowd the box it lands on.
  // A conversation within COMPACTION_FILL of that box's running window moves exactly as it is,
  // since a summary loses paths and identifiers and burns a generation on the box being left.
  function compactionNeeded(target: any): { compact: boolean; note: string } {
    if (justCompacted()) return { compact: false, note: " — just compacted, there is nothing further to fit" };
    const tokens = contextTokens();
    const win = landingWindow(target);
    if (!tokens || !win) return { compact: true, note: " — context size unknown, compacting to be safe" };
    const pct = Math.round((tokens / win) * 100);
    if (tokens <= COMPACTION_FILL * win) return { compact: false, note: ` — ${kOf(tokens)} of ${kOf(win)} there is ${pct}% of its window` };
    return { compact: true, note: ` — ${kOf(tokens)} of ${kOf(win)} there is ${pct}% of its window` };
  }

  // Park or leave, decided before anything is destroyed.
  // Compaction is lossy and it costs a real generation on the very box we are being pushed
  // off, so it runs only once a landing spot exists.
  function evictOrPark(key: string, holder: PeerSession): void {
    const ctx = ctxRef;
    if (!ctx || evicting) return;
    const { model: target } = migrationTarget(key);
    if (target) return flee(key, holder, target);
    park(key, holder);
  }

  // No box in the fleet is free, so we stay here as a guest with no compaction and no move.
  // Nothing of ours runs on this box, children included, since the holder's claim excludes it
  // from every candidate list, and the poll loop re-checks for a landing spot cheaply.
  function park(key: string, holder: PeerSession): void {
    const ctx = ctxRef;
    if (!ctx) return;
    const now = Date.now();
    const stamp = `${key}|${holder.sessionId}`;
    parked = { key, holderId: holder.sessionId, tag: peerTag(holder), since: now };
    fledAt.set(stamp, now);
    if (!parkedNoted.has(stamp)) {
      parkedNoted.set(stamp, now);
      const { ranked } = migrationTarget(key);
      safeNotify(
        ctx,
        `slice-of-pi: ${displayKey(key)} is leased by ${parked.tag} and no box in the fleet is free \u2014 parked here without compacting, nothing of ours runs on it, and this session moves itself as soon as a box frees${blockedWhy(ranked)}`,
        "warning",
      );
    }
    renderWidget();
    pi.appendEntry(entryType("park"), { at: key, by: holder.sessionId });
  }

  // one clause naming what is in the way, so the notice is actionable without /rank
  function blockedWhy(ranked: RankedCandidate[]): string {
    const reasons = new Map<string, number>();
    for (const c of ranked) {
      if (!c.exclude) continue;
      let why = "unreachable";
      if (c.exclude.includes("claimed by")) why = "leased";
      else if (c.exclude.startsWith("busy")) why = "busy";
      else if (c.exclude === "off the /fleet allowlist") why = "not allowed";
      reasons.set(why, (reasons.get(why) ?? 0) + 1);
    }
    const parts = [...reasons.entries()].map(([why, n]) => `${n} ${why}`);
    return parts.length ? ` \u2014 ${parts.join(", ")}` : "";
  }

  // runs on the poll timer while parked, a retry costs nothing and destroys nothing
  // the moment a box frees, the conversation is moved, compacted only if it has to be
  function checkPark(): void {
    const ctx = ctxRef;
    if (!ctx || !parked || evicting) return;
    if (modelKey(ctx.model) !== parked.key) {
      parked = undefined; // the human picked another model, nothing left to retry
      renderWidget();
      return;
    }
    const holder = leasedByOther(parked.key);
    if (!holder) {
      const was = parked;
      parked = undefined;
      // the claim is over, so forget that we ever fled it, a later claim by the same session
      // is a new claim and must be judged again rather than swallowed by the reflee window
      fledAt.delete(`${was.key}|${was.holderId}`);
      parkedNoted.delete(`${was.key}|${was.holderId}`);
      safeNotify(ctx, `slice-of-pi: ${displayKey(was.key)} is no longer leased, it is yours to use again`, "info");
      renderWidget();
      return;
    }
    const idle = typeof ctx.isIdle === "function" ? ctx.isIdle() : !agentActive;
    if (!idle) return; // never compact mid-turn
    const { model: target } = migrationTarget(parked.key);
    if (!target) return; // still full, stay parked, no notice and no compaction
    fledAt.delete(`${parked.key}|${parked.holderId}`); // this move waited for a box, the old claim does not block it
    flee(parked.key, holder, target);
  }

  // called from the poll loop and from agent_settled, when a foreign session now claims the model we are talking on
  function checkEviction(): void {
    const ctx = ctxRef;
    if (!ctx?.model || evicting) return;
    // eviction is for a session a human is actually using
    // a headless one-shot has no long-lived context worth preserving and nobody to watch it leave, so it would only churn
    // it still sees claims and is still refused them in /models
    if (ctx.mode !== "tui" || !ctx.hasUI) return;
    const key = modelKey(ctx.model);
    // our claim is armed, and that includes the idle-released case where nothing of ours is running, so there is nothing to compact or migrate
    // we stay put instead of drifting off a box we merely lent out, since checkLeaseIdle re-claims it on next use
    if (leasingEnabled && heldKey === key) return;
    const holder = leasedByOther(key);
    if (!holder) return;
    const last = fledAt.get(`${key}|${holder.sessionId}`);
    if (last && Date.now() - last < RE_FLEE_MS) return; // just left this exact claim
    // ctx.compact aborts whatever the agent is doing, so never fire it mid-turn
    const idle = typeof ctx.isIdle === "function" ? ctx.isIdle() : !agentActive;
    if (!idle) {
      pendingEvict = { key, holder };
      return;
    }
    evictOrPark(key, holder);
  }

  // SUBAGENTS

  const batchSchema = {
    type: "object",
    required: ["tasks"],
    additionalProperties: false,
    properties: {
      wait: {
        type: "boolean",
        description: "Set true only when every answer is needed inside this call, default false, results arrive as follow-ups",
      },
      tasks: {
        type: "array",
        minItems: 1,
        maxItems: 8,
        description: "Independent tasks to run at the same time, one per box",
        items: {
          type: "object",
          required: ["task"],
          additionalProperties: false,
          properties: {
            task: { type: "string", description: "One focused, self-contained task, a child never sees this conversation" },
            cwd: { type: "string", description: "Working directory for this task (default: this session's cwd)" },
            wait_seconds: { type: "number", description: "With wait true, seconds to keep waiting for this task before releasing it (default 600), the task keeps running" },
            task_class: {
              type: "string",
              enum: ["auto", "reasoning", "code", "research", "writing", "light"],
              description: "What this task needs from a model, auto infers it from the text",
            },
            thinking: {
              type: "string",
              enum: [...THINKING_LEVELS],
              description: "How hard this child thinks, the /lease cap bounds it and the target model clamps it down",
            },
          },
        },
      },
    },
  };

  const subagentSchema = {
    type: "object",
    required: ["task"],
    additionalProperties: false,
    properties: {
      task: { type: "string", description: "The task for the subagent to complete autonomously" },
      task_class: {
        type: "string",
        enum: ["auto", "reasoning", "code", "research", "writing", "light"],
        description: 'What the task needs from the remote model. "auto" (default) infers from the task text. reasoning → biggest/best-quant model wins; research/light → fastest idle slot wins; code/writing balance both. Locality: LAN slots outrank tailnet slots, weighted more for interactive/light tasks.',
      },
      thinking: {
        type: "string",
        enum: [...THINKING_LEVELS],
        description: "How hard this child thinks, the /lease cap bounds it and the target model clamps it down",
      },
      model: { type: "string", description: "Pin a fleet model (provider, provider/id, or name substring). Must be idle and unclaimed." },
      cwd: { type: "string", description: "Working directory for the subagent (default: this session's cwd)" },
      wait: {
        type: "boolean",
        description: "Set true only when the answer is needed inside this call, default false. A child runs either way, and results arrive as a follow-up.",
      },
      wait_seconds: {
        type: "number",
        description: "With wait true, how long to keep waiting before releasing the call (default 600). Releasing never stops the child, it reports itself when done.",
      },
    },
  };

  const steerSchema = {
    type: "object",
    required: ["job", "message"],
    additionalProperties: false,
    properties: {
      job: { type: "string", description: "Job id printed by fleet_subagent or fleet_batch, the exact string after · job" },
      message: { type: "string", description: "Words for the running child, they enter after its current turn" },
    },
  };

  // does a human or model name point at the box this session stands on, names fold through every spelling
  function pinNamesOwnBox(pin: string): boolean {
    const own = ownModelKey();
    if (!own || !pin) return false;
    return namesForServerKey(own).some((n) => n.includes(pin.toLowerCase()));
  }

  // why nothing was usable, in the words of the setting that excluded it
  function modeNote(pin?: string): string {
    if (subagentMode === "remote" && pin && pinNamesOwnBox(pin)) {
      return "\n\n(this box is this session's own and Subagents is remote, so it is never tasked. The user sets Subagents in /lease.)";
    }
    if (subagentMode === "local" && leasingEnabled && heldKey && !leaseExpired) {
      return "\n\n(Subagents is local, so only this session's box may be tasked, and that box is leased to this session and never tasked. Turn the lease off or set Subagents remote in /lease.)";
    }
    return "";
  }

  // best performance for the task class plus locality wins, and the full ranking comes back so callers can explain why nothing was usable
  function pickIdleSlot(pin?: string, taskClass: TaskClass = "code"): { model: { provider: string; id: string } | undefined; ranked: RankedCandidate[]; chosen?: RankedCandidate } {
    let cands = candidatesFor(subagentMode);
    if (pin) {
      // a pin is a human name like gpu-a or gpu-a_vpn, while candidate keys carry the content-hash server id
      // match every address name that folds into the candidate's server, so either spelling finds the one entry
      const want = pin.toLowerCase();
      cands = cands.filter((c) => namesForServerKey(c.key).some((n) => n.includes(want)));
    }
    const ranked = rankCandidates(cands, taskClass);
    const chosen = ranked.find((c) => !c.exclude && !reservedKeys.has(c.key));
    const model = chosen ? modelForKey(chosen.key) : undefined;
    return { model, ranked, chosen };
  }

  // one child, owned by this plugin rather than by the turn that started it
  // nothing here kills a child, a request already in flight on a shared box must finish on its own terms,
  // and a turn that is aborted or steered must not take GPU work with it
  type ChildJob = {
    id: string;
    provider: string;
    modelId: string;
    key: string;
    task: string;
    cwd: string;
    cls: TaskClass;
    startedAt: number;
    finishedAt?: number;
    out: string;
    err: string;
    code: number | null;
    status: "running" | "done";
    detached: boolean;
    // the thinking level the child was told to run at, and whether a cap or the model's own support pulled it down
    thinking?: ThinkingLevel;
    thinkingClamped?: boolean;
    pid?: number;
    rediscovered?: boolean;
    runner: string;
    // the live transcript journal fed by the rpc stream, the children view renders it as a mini session
    journal: Journal;
  };
  const childJobs = new Map<string, ChildJob>();
  // the live process and last steering text per child, a steering message rides the child's rpc stdin
  const childProcs = new Map<string, { proc: ReturnType<typeof spawn>; steer?: string; steerAt?: number }>();
  // a finished job is history, and a session that runs children all day cannot keep every one of them
  const CHILD_HISTORY = 8;
  // a chatty child streams for as long as it runs, so only the tail it ends on is kept
  const CHILD_OUT_KEEP = 65_536;
  // the tool-call window shows a bounded tail of the child's activity, enough to follow without swallowing the transcript
  const WINDOW_LINES = 16;

  // scratch space under the system temp dir, one dir per user so hosts with several users do not mix children
  function childSessionDir(): string {
    return join(tmpdir(), "pi-slice-of-pi", String(process.getuid?.() ?? 0), "children");
  }

  // pi names a sidecar file with a timestamp prefix and the session id as a suffix, so a child is found by its id alone
  function findChildSession(sid: string): string | undefined {
    try {
      const suffix = `_${sid}.jsonl`;
      return readdirSync(childSessionDir()).find((f) => f.endsWith(suffix));
    } catch {
      return undefined;
    }
  }

  function readChildTranscript(sid: string): string | undefined {
    const file = findChildSession(sid);
    if (!file) return undefined;
    try {
      return readFileSync(join(childSessionDir(), file), "utf8");
    } catch {
      return undefined;
    }
  }

  function removeChildSession(sid: string): void {
    const file = findChildSession(sid);
    if (!file) return;
    try {
      unlinkSync(join(childSessionDir(), file));
    } catch {
      // a sidecar that is already gone or unreachable is not worth failing a prune over
    }
  }

  // the /lease id names the process and changes every restart, the session file names the same session across one, so the manifest keys ownership on it
  function ownerToken(): string {
    return parentSessionId() || sessionId;
  }

  // a child outlives a reload, the manifest on disk is what ties a surviving pid back to this session
  function childManifestPath(sid: string): string {
    return join(childSessionDir(), `${sid}.json`);
  }

  function writeChildManifest(sid: string, job: ChildJob): void {
    try {
      mkdirSync(childSessionDir(), { recursive: true });
      // a half-written manifest would poison adoption, so it lands through the atomic seam
      writeJsonAtomic(
        childManifestPath(sid),
        JSON.stringify({
          sid,
          owner: ownerToken(),
          pid: job.pid,
          startedAt: job.startedAt,
          provider: job.provider,
          modelId: job.modelId,
          key: job.key,
          task: job.task,
          cwd: job.cwd,
          cls: job.cls,
          thinking: job.thinking,
          thinkingClamped: job.thinkingClamped,
          runner: job.runner,
        }),
      );
    } catch {
      // scratch space is unavailable, the child runs as before and rediscovery simply finds nothing
    }
  }

  function removeChildManifest(sid: string): void {
    try {
      unlinkSync(childManifestPath(sid));
    } catch {
      // a manifest that is already gone is not worth failing over
    }
  }

  // pid alive and still a pi child, procfs guards against pid reuse, without it the pid check is all there is
  function childAlive(pid: number | undefined): boolean {
    if (!pid) return false;
    try {
      process.kill(pid, 0);
    } catch {
      return false;
    }
    try {
      return readFileSync(`/proc/${pid}/cmdline`, "utf8").includes("pi");
    } catch {
      return true;
    }
  }

  // pi ends an rpc session when its stdin closes, so EOF asks for an orderly exit and a slow dispose still gets one signal
  function closeChildProc(proc: ReturnType<typeof spawn>, signal = true): void {
    const stdin = proc.stdin;
    if (stdin) {
      // a pipe whose reader is gone answers with EPIPE, which is the exit we asked for
      stdin.on("error", () => {});
      stdin.end();
    }
    if (!signal || !proc.pid) return;
    const pid = proc.pid;
    const killTimer = setTimeout(() => {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        // already gone
      }
    }, 8000);
    killTimer.unref?.();
  }

  // a child we spawned keeps its rpc channel, an adopted one never had one, so a rider is possible for half the roster
  function sendChildLine(job: ChildJob, type: "steer" | "follow_up" | "abort", message?: string): boolean {
    const entry = childProcs.get(job.id);
    const stdin = entry?.proc.stdin;
    if (!stdin) return false;
    const msgId = type === "steer" ? "st1" : "fu1";
    const line = message === undefined ? { id: "ab1", type } : { id: msgId, type, message };
    try {
      stdin.write(`${JSON.stringify(line)}\n`);
    } catch {
      // the pipe is gone, the child has already ended
      return false;
    }
    // steering enters history at the moment we send it, the way pi shows it, and the child's own record folds away
    if (message !== undefined) journalSteer(job.journal, message);
    // words written while the child sat settled are remembered, get_messages runs them instead of closing over them
    if (message !== undefined && entry) {
      entry.steer = message;
      entry.steerAt = Date.now();
    }
    return true;
  }

  // killing is what a stuck child needs, SIGTERM gives it the chance to exit cleanly
  function killChildJob(job: ChildJob): boolean {
    // an adopted child whose turn ended sits on stdin with nobody to feed it, so a finished one is closeable when we adopted it
    const killable = job.status === "running" || (job.rediscovered === true && childAlive(job.pid));
    if (!killable || !job.pid) return false;
    try {
      process.kill(job.pid, "SIGTERM");
    } catch {
      return false;
    }
    return true;
  }

  // a reloaded session holds no pipe, so a surviving child's own transcript is the only record of how it ended
  function adoptedResult(sid: string): { text: string; endedAt?: number } | undefined {
    const raw = readChildTranscript(sid);
    return raw === undefined ? undefined : endedTurn(parseTranscript(raw));
  }

  // its turn ended while no instance of this plugin owned the pipes, the transcript carries the answer back into the run
  function reapFinishedChild(job: ChildJob, turn: { text: string; endedAt?: number }): void {
    job.status = "done";
    job.code = null; // no exit code to read, the header says ended rather than a number we never saw
    job.finishedAt = turn.endedAt ?? Date.now(); // the sidecar timestamp is when the turn really closed
    job.out = keepTail(job.out, turn.text);
    publishProviderRun(job, "completed");
    removeChildManifest(job.id);
    childKeys.delete(job.id);
    reservedKeys.delete(job.key);
    try {
      deliverChild(job, { text: turn.text, code: null });
    } catch {
      // a session that cannot take a message this early still keeps the answer in the job for fleet_results
    }
    // its turn is over and nobody owns its stdin, so the orphan gets the one signal a normal finish sends
    killChildJob(job);
    pruneChildJobs();
  }

  // a reloaded session finds children that outlived it, one manifest per child, adopted only by its owner
  let rediscoverTimer: ReturnType<typeof setInterval> | undefined;
  function rediscoverChildren(notify?: (msg: string, kind: "info" | "error") => void): void {
    let files: string[];
    try {
      files = readdirSync(childSessionDir());
    } catch {
      return;
    }
    let adopted = 0;
    let recovered = 0;
    for (const f of files) {
      if (!f.endsWith(".json")) continue;
      const sid = f.slice(0, -".json".length);
      let m: any;
      try {
        m = JSON.parse(readFileSync(join(childSessionDir(), f), "utf8"));
      } catch {
        removeChildManifest(sid);
        continue;
      }
      // the process id also matches so a manifest written before the session-file owner existed still adopts within its own process
      if (!m || (m.owner !== ownerToken() && m.owner !== sessionId)) {
        // another session's child is left alone, a dead pid is garbage from a session that never came back
        if (m && !childAlive(m.pid)) removeChildManifest(sid);
        continue;
      }
      if (childJobs.has(sid)) continue;
      if (!childAlive(m.pid)) {
        removeChildManifest(sid);
        continue;
      }
      const job: ChildJob = {
        id: sid,
        provider: typeof m.provider === "string" ? m.provider : "unknown",
        modelId: typeof m.modelId === "string" ? m.modelId : "",
        key: typeof m.key === "string" ? m.key : `${m.provider}/${m.modelId}`,
        task: typeof m.task === "string" ? m.task : "",
        cwd: typeof m.cwd === "string" ? m.cwd : process.cwd(),
        cls: classifyTaskText(typeof m.task === "string" ? m.task : ""),
        // a manifest from an older build recorded no level, and an unknown level says nothing rather than guessing
        thinking: thinkingLevelOf(m.thinking),
        thinkingClamped: m.thinkingClamped === true,
        startedAt: typeof m.startedAt === "number" ? m.startedAt : Date.now(),
        out: "",
        err: "",
        code: null,
        status: "running",
        detached: true,
        pid: m.pid,
        rediscovered: true,
        runner: typeof m.runner === "string" ? m.runner : NATIVE_PROVIDER,
        journal: createJournal(),
      };
      childJobs.set(sid, job);
      const ended = adoptedResult(sid);
      if (ended !== undefined) {
        reapFinishedChild(job, ended);
        recovered++;
        continue;
      }
      publishProviderRun(job, "running");
      // a peer must see through childSids that this child is ours, and dispatch must not stack a second child on its box
      childKeys.set(sid, job.key);
      reservedKeys.add(job.key);
      adopted++;
    }
    if (recovered > 0) notify?.(`slice-of-pi: recovered ${recovered} finished child result(s) written before the reload`, "info");
    if (adopted > 0) {
      notify?.(`slice-of-pi: re-attached ${adopted} child(ren) that outlived the reload`, "info");
      startRediscoverPoll();
      renderWidget();
    }
  }

  // rediscovered children have no close event to lean on, so liveness is polled until the last one ends
  function startRediscoverPoll(): void {
    if (rediscoverTimer) return;
    rediscoverTimer = setInterval(() => {
      let anyAlive = false;
      for (const j of childJobs.values()) {
        if (!j.rediscovered || j.status !== "running") continue;
        const ended = adoptedResult(j.id);
        if (ended !== undefined) {
          // the turn is over and no pipe will report it, so the transcript ends the job and returns its answer
          reapFinishedChild(j, ended);
          continue;
        }
        if (childAlive(j.pid)) {
          anyAlive = true;
          continue;
        }
        j.status = "done";
        j.finishedAt = Date.now();
        publishProviderRun(j, "stopped"); // no exit code to read, so the row says stopped and not completed
        removeChildManifest(j.id);
        childKeys.delete(j.id);
        reservedKeys.delete(j.key);
        if (ctxRef) safeNotify(ctxRef, `slice-of-pi: rediscovered child ${j.id} ended`, "info");
        pruneChildJobs();
      }
      renderWidget();
      if (!anyAlive && rediscoverTimer) {
        clearInterval(rediscoverTimer);
        rediscoverTimer = undefined;
      }
    }, 5000);
    rediscoverTimer.unref?.();
  }

  // the eight most recent finished jobs are what fleet_results and the human still ask for
  function pruneChildJobs(): void {
    const done = [...childJobs.values()].filter((j) => j.status === "done");
    if (done.length <= CHILD_HISTORY) return;
    done.sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0));
    for (const j of done.slice(CHILD_HISTORY)) {
      childJobs.delete(j.id);
      removeChildSession(j.id);
      removeChildManifest(j.id);
    }
  }

  // adoption drops the manifest of a dead pid, so what is left without one belongs to no session and nothing will read it
  function pruneOrphanSessions(): void {
    const dir = childSessionDir();
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of orphanSidecars(names, (sid) => existsSync(childManifestPath(sid)))) {
      try {
        unlinkSync(join(dir, name));
      } catch {
        // another session took it first
      }
    }
  }

  function keepTail(text: string, chunk: string): string {
    const kept = text + chunk;
    return kept.length > CHILD_OUT_KEEP ? kept.slice(-CHILD_OUT_KEEP) : kept;
  }

  // a chosen provider owns its own monitor, alt+s opens theirs and our view stays for the native runner
  function openProviderMonitor(): boolean {
    const cmd = PROVIDER_MONITOR[providerName];
    if (!cmd) return false;
    const commands = typeof pi.getCommands === "function" ? pi.getCommands() : [];
    if (!commands.some((c) => c.name === cmd)) return false;
    pi.sendUserMessage(`/${cmd}`, { expandPromptTemplates: true });
    return true;
  }

  // pi-subagents lists work owned by another extension in its fleet view through a registry held on
  // a global Symbol, so importing their copy shares their state rather than duplicating it
  let providerRunApi: ProviderRunApi | null | undefined;

  async function loadProviderRunApi(): Promise<typeof providerRunApi> {
    if (providerRunApi !== undefined) return providerRunApi;
    try {
      const mod = await import(pathToFileURL(join(providerModulesDir, "pi-subagents", "bundle", "external-runs.js")).href);
      providerRunApi = typeof mod.registerExternalRun === "function" ? mod : null;
    } catch {
      providerRunApi = null; // pi-subagents is not installed here, there is no fleet view to feed
    }
    return providerRunApi;
  }

  // their registry keys rows by the pi session, the same identity they resolve for themselves
  function parentSessionId(): string {
    const sm: any = ctxRef?.sessionManager;
    const id = sm?.getSessionFile?.() ?? sm?.getSessionId?.();
    return typeof id === "string" ? id : "";
  }

  // one display row for our job in the provider's view, fail open, a rejected record changes nothing else
  function publishProviderRun(job: ChildJob, state: ProviderRunRecord["state"]): void {
    if (job.runner !== "pi-subagents") return;
    const sid = parentSessionId();
    if (!sid) return;
    void loadProviderRunApi().then((api) => {
      if (api) writeProviderRun(api, providerRunRecord(job, sid, state, Date.now()));
    });
  }

  function startChild(
    model: { provider: string; id: string },
    task: string,
    cwd: string,
    cls: TaskClass,
    childSid: string,
    onUpdate?: (r: { content: { type: "text"; text: string }[]; details: unknown }) => void,
    ask?: unknown,
  ): { job: ChildJob; done: Promise<{ text: string; code: number | null }> } {
    const bin = envOf("BIN") || "pi";
    const key = `${identityOf(model.provider)}/${model.id}`;
    // a child inherits no level from us, so the level is chosen here, an ask from the tool first, then the class hint,
    // then the /lease cap, and it only ever walks down since pi's own clamp would search upward past what we asked
    const level = resolveChildLevel({
      ask,
      hint: thinkingHint(cls),
      cap: thinkingCap,
      caller: ctxRef?.thinkingLevel,
      model: modelForKey(key) ?? {},
    });
    const onHeld = Boolean(heldKey) && key === heldKey;
    // register before it starts, a peer must see through childSids that this child is ours and not a rival holder
    childKeys.set(childSid, key);
    // a child on the leased box is use of it, so the lease must not idle-release under its own running work
    if (onHeld) noteLeaseUse();
    const job: ChildJob = {
      id: childSid,
      provider: model.provider,
      modelId: model.id,
      key,
      task,
      cwd,
      cls,
      startedAt: Date.now(),
      out: "",
      err: "",
      code: null,
      status: "running",
      detached: false,
      thinking: level.level,
      thinkingClamped: level.clamped,
      runner: providerName,
      journal: createJournal(),
    };
    childJobs.set(job.id, job);
    journalSteer(job.journal, task); // the history opens on the prompt, the way a pi session does
    publishProviderRun(job, "running");
    const done = new Promise<{ text: string; code: number | null }>((resolveP, reject) => {
      // a child keeps a session sidecar in scratch space so the children view can show its tool calls
      const sessionArgs: string[] = [];
      try {
        mkdirSync(childSessionDir(), { recursive: true });
        sessionArgs.push("--session-id", childSid, "--session-dir", childSessionDir());
      } catch {
        // scratch space is unavailable, the child runs as before and the view falls back to its stdout tail
      }
      // rpc mode keeps the channel open after the first prompt, so a running child can be steered
      const flags = ["--mode", "rpc", "--no-extensions", ...sessionArgs, "--model", `${model.provider}/${model.id}`];
      if (level.level) flags.push("--thinking", level.level);
      // the runner is re-resolved at spawn so a package installed or fixed since session start reaches the child
      const provider = providerEntries(providerModulesDir).find((p) => p.name === providerName);
      if (provider) {
        // the chosen runner rides in the child, its plugin answers there while we still pick box and model
        flags.splice(flags.indexOf("--no-extensions"), 1);
        flags.push("--extension", provider.entry);
      }
      const child = spawn(bin, flags, {
        cwd,
        // a child that announces itself carries our lineage, so peers attribute it to this session
        env: provider?.name === "billion-context" ? { ...process.env, PI_ACP_DELEGATE_FORCE_ENABLE: "true" } : process.env,
        // rpc commands ride stdin and an open channel closes the child on EOF, so stdin ends when the run settles
        stdio: ["pipe", "pipe", "pipe"],
      });
      job.pid = child.pid;
      childProcs.set(childSid, { proc: child });
      try {
        child.stdin?.write(`${JSON.stringify({ id: "p1", type: "prompt", message: task })}\n`);
      } catch {
        // stdin is gone, the process error handler reports it
      }
      // the manifest is how a reloaded session finds this child still running
      writeChildManifest(childSid, job);
      let lastPush = 0;
      let lineBuf = "";
      let finalText = "";
      // the settle we read the answEr at, stEering written aftEr it was nEvEr consumEd by the child
      let lastSettleAt = 30;
      // a settled child that never answers get_messages must not hold the slot forever
      const settleFallback = armSettleFallback(() => closeChildProc(child), SETTLE_GRACE_MS);
      type RpcRecord = {
        type?: string;
        id?: string;
        command?: string;
        success?: boolean;
        error?: string;
        data?: { messages?: Array<{ role?: string; content?: unknown }> };
        assistantMessageEvent?: Record<string, unknown>;
        message?: unknown;
      };
      // rpc stdout is JSONL, a text delta builds the tail the views show, agent_settled ends the run
      const handleRpcLine = (s: string): void => {
        if (!s.trim()) return;
        let rec: RpcRecord;
        try {
          rec = JSON.parse(s) as RpcRecord;
        } catch {
          // a stub pi or a bare print stays plain text
          job.out = keepTail(job.out, `${s}\n`);
          return;
        }
        // every stream event feeds the journal so the view shows thinking and tools in real time
        journalApply(job.journal, rec);
        if (rec.type === "message_update" && rec.assistantMessageEvent?.type === "text_delta") {
          job.out = keepTail(job.out, String(rec.assistantMessageEvent.delta ?? ""));
          return;
        }
        if (rec.type === "agent_settled") {
          lastSettleAt = Date.now();
          try {
            child.stdin?.write(`${JSON.stringify({ id: "gm1", type: "get_messages" })}\n`);
          } catch {
            // the channel is gone, closEr resolves with thE streamEd tail
          }
          // if the answer never arrives this closes the child rather than let it hold the slot forever
          settleFallback.arm();
          return;
        }
        if (rec.type !== "response") return;
        if (rec.success === false) {
          job.err = keepTail(job.err, `${String(rec.error ?? "rpc error")}\n`);
          return;
        }
        if (rec.command === "get_messages" && rec.id === "gm1") {
          // the answer arrived, the fallback is no longer needed
          settleFallback.clear();
          const msgs = rec.data?.messages ?? [];
          for (let i = msgs.length - 1; i >= 0; i--) {
            const m = msgs[i];
            if (m?.role !== "assistant" || !Array.isArray(m.content)) continue;
            const parts = (m.content as Array<{ type?: string; text?: string }>).filter((p) => p?.type === "text");
            const text = parts.map((p) => String(p.text ?? "")).join("\n").trim();
            if (text) {
              finalText = text;
              break;
            }
          }
          const entry = childProcs.get(childSid);
          // steering written after the settled turn was queued into an idle child and would die with it, so it runs as a fresh prompt first
          if (entry?.steer && (entry.steerAt ?? 0) > lastSettleAt) {
            const pending = entry.steer;
            entry.steer = undefined;
            try {
              child.stdin?.write(`${JSON.stringify({ id: "p2", type: "prompt", message: pending })}\n`);
              return;
            } catch {
              // the channel is gone, the close below takes the run
            }
          }
          // the answer is read and no steering waits, so EOF takes the process and its announce port with it
          closeChildProc(child);
        }
      };
      child.stdout?.on("data", (d) => {
        lineBuf = feedRpcBuffer(lineBuf, String(d), RPC_LINE_CAP, handleRpcLine);
        const now = Date.now();
        if (onUpdate && now - lastPush > 2000) {
          lastPush = now;
          const transcript = readChildTranscript(job.id);
          onUpdate({
            content: [{ type: "text", text: `subagent on ${model.provider}/${model.id} running\u2026\n${job.out.slice(-2000)}` }],
            details: {
              kind: "subagent",
              provider: model.provider,
              model: model.id,
              taskClass: cls,
              running: true,
              elapsedMs: now - job.startedAt,
              lastTool: lastToolName(transcript),
              lines: childBodyLines(job.out, job.err, transcript).slice(-WINDOW_LINES),
            },
          });
        }
      });
      child.stderr?.on("data", (d) => {
        job.err = keepTail(job.err, String(d));
      });
      child.on("error", (e) => {
        settleFallback.clear();
        job.status = "done";
        job.finishedAt = Date.now();
        publishProviderRun(job, "failed");
        pruneChildJobs();
        childKeys.delete(childSid);
        childProcs.delete(childSid);
        removeChildManifest(childSid);
        reservedKeys.delete(key);
        if (onHeld) noteLeaseUse();
        renderWidget();
        reject(e);
      });
      child.on("close", (code) => {
        settleFallback.clear();
        job.code = code;
        job.status = "done";
        job.finishedAt = Date.now();
        publishProviderRun(job, code === 0 ? "completed" : "failed");
        pruneChildJobs();
        childKeys.delete(childSid);
        childProcs.delete(childSid);
        removeChildManifest(childSid);
        reservedKeys.delete(key);
        if (onHeld) noteLeaseUse(); // the work finished on our box, recently
        renderWidget();
        resolveP({ text: finalText || job.out.trim() || (job.err.trim() ? `stderr:\n${job.err.trim()}` : "(no output)"), code });
      });
    });
    return { job, done };
  }

  // the children view, one toggle shared by alt+s and /lease children
  let childViewClose: (() => void) | undefined;

  // the subagent allowlist editor, a second gate under pi's own /scoped_models scope.
  // every model the registry knows is listed, not just our boxes, so a human can enable an api provider and pay per token on purpose.
  // it borrows the look of pi's Model Configuration dialog, a bordered panel that replaces the text entry,
  // and the look of its keys, each chord read from the keybinding manager so a rebind in pi reaches us too.
  // edits apply to this session at once, ctrl+s persists them to the config file.
  function openFleetSelector(ctx: ExtensionContext): void {
    if (ctx.mode !== "tui" || typeof ctx.ui.custom !== "function") {
      ctx.ui.notify("slice-of-pi: /fleet needs TUI mode, the subagentModels key in the config file edits it directly", "info");
      return;
    }
    void ctx.ui
      .custom((tui, theme, keybindings, done) => {
        // the manager stores these chords lowercase, pi spells them capitalized in its own dialogs,
        // and the manager's matches() is typed against its own keybinding table, so one cast opens both
        const kb = keybindings as unknown as { matches(data: string, action: string): boolean; getKeys(action: string): string[] };
        const keyOf = (action: string): string => {
          const keys = kb.getKeys(action);
          return keys.length ? keys.map((k) => k.replace(/\b[a-z]/g, (c) => c.toUpperCase())).join("/") : "";
        };
        const scoped: any[] = ctx.scopedModels?.length ? (ctx.scopedModels as any[]).map((s) => s.model) : ctx.modelRegistry.getAll();
        const reps = new Set(dedupeFleet(scoped.filter((m: any) => isFleetHost(m.baseUrl))));
        type Row = { provKey: string; id: string; name: string; provider: string; tail: string; fleet: boolean };
        const rows: Row[] = [];
        for (const m of scoped) {
          const fleet = isFleetHost(m.baseUrl);
          if (fleet && !reps.has(m)) continue; // a LAN and tailnet twin folds into one row
          rows.push({
            provKey: `${m.provider}/${m.id}`,
            id: String(m.id),
            name: String(m.name ?? m.id),
            provider: m.provider,
            tail: fleet ? (slots.get(identityOf(m.provider))?.state ?? "not polled") : "api",
            fleet,
          });
        }
        rows.sort((a, b) => Number(b.fleet) - Number(a.fleet) || a.provider.localeCompare(b.provider) || a.name.localeCompare(b.name));
        // absent means today's default, every box enabled and no api provider
        const sel = new Set(subagentAllow ?? rows.filter((r) => r.fleet).map((r) => r.provKey));
        const here = `${ctx.model?.provider}/${ctx.model?.id}`;
        const index0 = rows.findIndex((r) => r.provKey === here);
        let index = index0 >= 0 ? index0 : 0;
        let dirty = false;
        let status = "";
        let query = "";
        const filtered = (): Row[] => {
          const q = query.trim().toLowerCase();
          if (!q) return rows;
          return rows.filter((r) => `${r.id} ${r.name} ${r.provider}`.toLowerCase().includes(q));
        };
        let closed = false;
        const close = (): void => {
          if (closed) return;
          closed = true;
          subagentAllow = [...sel]; // the edits ride this session even unsaved, saving makes them permanent
          done(undefined);
        };
        const toggle = (r: Row): void => {
          status = ""; // a saved notice goes stale the moment the selection moves again
          if (sel.has(r.provKey)) sel.delete(r.provKey);
          else sel.add(r.provKey);
        };
        const toggleProvider = (r: Row): void => {
          // any row on means switch the whole provider off, else switch on every row that is still off
          const anyOn = rows.some((x) => x.provider === r.provider && sel.has(x.provKey));
          for (const x of rows) if (x.provider === r.provider && sel.has(x.provKey) === anyOn) toggle(x);
        };
        const save = (): void => {
          subagentAllow = [...sel];
          saveConfigSetting(
            "subagentModels",
            [...sel].map((k) => ({ provider: k.slice(0, k.indexOf("/")), id: k.slice(k.indexOf("/") + 1) })),
          );
          dirty = false;
          status = theme.fg("success", "  Subagent selection saved to the config file.");
        };
        return {
          capturesViewportInput: true,
          render(width: number): string[] {
            const hr = theme.fg("border", "\u2500".repeat(Math.max(1, width)));
            const list = filtered();
            if (index >= list.length) index = Math.max(0, list.length - 1);
            // pi keeps the cursor mid-list: the window centers on it and stops at the last page
            const maxVisible = Math.max(4, Math.min(10, rows.length, (tui.terminal.rows ?? 24) - 16));
            const top = Math.max(0, Math.min(index - Math.floor(maxVisible / 2), list.length - maxVisible));
            const out: string[] = [hr, ""];
            out.push(theme.fg("accent", theme.bold("Subagent Configuration")));
            out.push(theme.fg("muted", `Session-only. ${keyOf("app.models.save")} to save to the config file.`));
            out.push("");
            out.push(`  > ${query}`);
            out.push("");
            if (list.length === 0) out.push(theme.fg("muted", "  No matching models"));
            for (const r of list.slice(top, top + maxVisible)) {
              const cur = list[index]?.provKey === r.provKey;
              const arrow = cur ? theme.fg("accent", "\u2192 ") : "  ";
              const mark = sel.has(r.provKey) ? theme.fg("accent", "\u2713 ") : "  ";
              const idText = cur ? theme.fg("accent", r.id) : r.id;
              const tail = r.tail === "api" ? theme.fg("muted", " [api]") : theme.fg(r.tail === "idle" ? "muted" : "warning", ` [${r.tail}]`);
              const where = r.provKey === here ? theme.fg("accent", " \u25c0") : "";
              out.push(truncateToWidth(`${arrow}${mark}${idText}${theme.fg("muted", ` (${r.name})`)}${tail}${where}`, width, ""));
            }
            if (top > 0 || top + maxVisible < list.length) out.push(theme.fg("muted", `  (${index + 1}/${list.length})`));
            out.push("");
            out.push(theme.fg("muted", `  Model Name: ${list[index]?.name ?? "none"}`));
            if (status) out.push(status);
            out.push("");
            const on = rows.filter((r) => sel.has(r.provKey)).length;
            const legend = [
              `${keyOf("tui.select.confirm")} toggle`,
              `${keyOf("app.models.enableAll")} all`,
              `${keyOf("app.models.clearAll")} clear`,
              `${keyOf("app.models.toggleProvider")} provider`,
              `${keyOf("app.models.save")} save`,
              `${on}/${rows.length} enabled`,
            ];
            out.push(theme.fg("dim", `  ${legend.join(" \u00b7 ")} `) + (dirty ? theme.fg("warning", "(unsaved)") : ""));
            out.push(hr);
            return out;
          },
          handleInput(data: string): void {
            // the chords are read from the manager and never guessed, app.model.cycleForward also answers to ctrl+p
            // while the editor holds the keyboard, and an idle editor yields it, so a panel that keeps the keyboard wins the key
            if (kb.matches(data, "tui.select.up") || kb.matches(data, "tui.select.down")) {
              const list = filtered();
              if (list.length === 0) return;
              const d = kb.matches(data, "tui.select.up") ? -1 : 1;
              index = Math.min(list.length - 1, Math.max(0, index + d));
              tui.requestRender();
              return;
            }
            if (kb.matches(data, "app.models.enableAll")) {
              for (const r of filtered()) if (!sel.has(r.provKey)) toggle(r);
              dirty = true;
              tui.requestRender();
              return;
            }
            if (kb.matches(data, "app.models.clearAll")) {
              for (const r of filtered()) if (sel.has(r.provKey)) toggle(r);
              dirty = true;
              tui.requestRender();
              return;
            }
            if (kb.matches(data, "app.models.toggleProvider")) {
              const r = filtered()[index];
              if (r) {
                toggleProvider(r);
                dirty = true;
              }
              tui.requestRender();
              return;
            }
            if (kb.matches(data, "app.models.save")) {
              save();
              tui.requestRender();
              return;
            }
            if (kb.matches(data, "tui.select.confirm")) {
              const r = filtered()[index];
              if (r) {
                toggle(r);
                dirty = true;
              }
              tui.requestRender();
              return;
            }
            if (matchesKey(data, "ctrl+c")) {
              if (query) {
                query = "";
              } else {
                close();
              }
              tui.requestRender();
              return;
            }
            if (matchesKey(data, "escape")) {
              close();
              return;
            }
            // anything left is typing, a new query moves the cursor to the top row like pi's own search
            // shortcut: pasted text arrives as one chunk and drops, single keystrokes filter the list
            const prev = query;
            if (matchesKey(data, "backspace")) query = query.slice(0, -1);
            else if (data.length === 1 && data >= " " && data !== "\x7f") query += data;
            if (query !== prev && query) index = 0;
            tui.requestRender();
          },
          invalidate(): void {},
          dispose(): void {
            close();
          },
        };
      })
      .catch(() => {});
  }

  // /fleet picks which models may run subagents, every model the registry knows and not only the fleet boxes.
  // The same picker pi uses for scoped models, aimed at a smaller question, what is allowed to work on your behalf.
  pi.registerCommand("fleet", {
    description: "Choose the subagent allowlist. Enter toggles, ctrl+a all, ctrl+x none, ctrl+p provider, ctrl+s saves to the config file, esc closes with the session copy kept.",
    handler: async (_args, ctx) => {
      ctxRef = ctx;
      openFleetSelector(ctx);
    },
  });

  function toggleChildView(ctx: ExtensionContext): void {
    if (childViewClose) {
      childViewClose();
      return;
    }
    if (ctx.mode !== "tui" || typeof ctx.ui.custom !== "function") {
      ctx.ui.notify("slice-of-pi: the children view needs TUI mode, fleet_results prints the jobs", "info");
      return;
    }
    if (childJobs.size === 0) {
      ctx.ui.notify("slice-of-pi: no subagents started this session", "info");
      return;
    }
    void ctx.ui
      .custom(
        (tui, theme, keybindings, done) => {
          let selKey: string | undefined;
          let viewTop = 0;
          let follow = true;
          let lastLen = 0;
          let lastJobId: string | undefined;
          let expanded = false;
          let draft: string | undefined;
          let draftMode: "steer" | "follow_up" = "steer";
          let closed = false;
          let timer: ReturnType<typeof setInterval> | undefined;
          const stop = (): void => {
            if (timer) clearInterval(timer);
            timer = undefined;
          };
          const close = (): void => {
            if (closed) return;
            closed = true;
            stop();
            if (childViewClose === close) childViewClose = undefined;
            done(undefined);
          };
          // a child writes as it works, so a slow poll keeps both panes live
          timer = setInterval(() => {
            try {
              tui.requestRender();
            } catch {
              closed = true;
              stop();
              if (childViewClose === close) childViewClose = undefined;
            }
          }, 500);
          timer.unref?.();
          childViewClose = close;
          const sortedJobs = (): ChildJob[] => [...childJobs.values()].sort((a, b) => a.startedAt - b.startedAt);
          const selected = (): { jobs: ChildJob[]; index: number } => {
            const jobs = sortedJobs();
            let index = jobs.findIndex((j) => j.id === selKey);
            if (index < 0) {
              // a vanished job or no selection yet, so prefer a running child and fall back to the newest
              const running = jobs.filter((j) => j.status === "running").pop();
              index = running ? jobs.indexOf(running) : jobs.length - 1;
              selKey = jobs[index]?.id;
            }
            return { jobs, index };
          };
          const cut = (s: string, w: number): string => {
            if (w <= 0) return "";
            if (s.length > w) return `${s.slice(0, Math.max(0, w - 1))}\u2026`;
            return s;
          };
          const pad = (s: string, w: number): string => `${s}${" ".repeat(Math.max(0, w - visibleWidth(s)))}`;
          const padLeft = (s: string, w: number): string => `${" ".repeat(Math.max(0, w - visibleWidth(s)))}${s}`;
          const edge = (s: string): string => theme.fg("border", s);
          // the same theme tokens pi's own components use, so the pane reads like a mini pi window.
          // blocks paint to the full pane width so the background tint forms a block, the way pi paints its boxes.
          // a block fills the whole row so the tint reads as a block, the way pi boxes a user row or a tool run
          type BlockBg = "userMessageBg" | "toolSuccessBg" | "toolErrorBg" | "toolPendingBg";
          const blockOf = (tint: ViewTint): BlockBg =>
            tint === "err" ? "toolErrorBg" : tint === "pending" ? "toolPendingBg" : "toolSuccessBg";
          const block = (body: string, raw: string, w: number, tok: BlockBg): string =>
            theme.bg(tok, `${body}${" ".repeat(Math.max(0, w - visibleWidth(raw)))}`);
          // viewLines carries the one column inset pi pads its output with, so paint adds none of its own
          const paint = (l: ViewLine, w: number): string => {
            if (l.kind === "gap") return "";
            const bg = l.tint === undefined ? undefined : blockOf(l.tint);
            if (l.kind === "pad") return bg === undefined ? "" : block("", "", w, bg);
            if (l.kind === "user") return block(theme.fg("userMessageText", l.text), l.text, w, "userMessageBg");
            if (l.kind === "thinking" || l.kind === "thinkingLabel") return theme.italic(theme.fg("thinkingText", l.text));
            if (bg === undefined) return l.text;
            if (l.kind === "tool") {
              const head = theme.fg("toolTitle", theme.bold(l.text));
              const raw = l.args === undefined ? l.text : `${l.text} ${l.args}`;
              const body = l.args === undefined ? head : `${head} ${theme.fg("muted", l.args)}`;
              return block(body, raw, w, bg);
            }
            const body = l.kind === "hint" ? theme.fg("muted", l.text) : theme.fg("toolOutput", l.text);
            return block(body, l.text, w, bg);
          };
          const rowsOf = (): number => (typeof process.stdout.rows === "number" && process.stdout.rows > 0 ? process.stdout.rows : 24);
          const okJob = (j: ChildJob): boolean => j.status === "running" || j.code === 0 || j.code === null;
          const stateOf = (j: ChildJob): string => {
            const dur = durOf(Math.max(0, (j.finishedAt ?? Date.now()) - j.startedAt));
            if (j.status === "running") return `run ${dur}`;
            if (j.code === null) return `ended ${dur}`;
            return j.code === 0 ? `done ${dur}` : `exit ${j.code}`;
          };
          // the roster is cut before it is coloured, so the width math never counts escape codes
          const rosterRow = (j: ChildJob, w: number, isSel: boolean): string => {
            let glyph = "\u2717";
            if (j.status === "running") glyph = "\u2699";
            else if (okJob(j)) glyph = "\u2713";
            const state = stateOf(j);
            const label = cut(`${isSel ? "\u25b8" : " "} ${glyph} ${j.provider}/${j.modelId}`, w - state.length - 1);
            // a running child is the interesting row, a failed one must not hide in the muted column
            const stateColor = j.status === "running" ? "accent" : okJob(j) ? "success" : "error";
            return theme.fg(isSel ? "accent" : "muted", pad(`${label} ${theme.fg(stateColor, state)}`, w));
          };
          const bodyLines = (job: ChildJob, bw: number): string[] => {
            // a live child journals its own stream, an adopted one has the sidecar as its only full record
            const sidecar = tailText(readChildTranscript(job.id) ?? "", CHILD_OUT_KEEP);
            const entries = job.journal.messages.length > 0 ? job.journal.messages : parseTranscript(sidecar);
            // blocks inset their text by one column, so the wrap leaves room for the inset and the tint still fills the row
            const hide = hideThinkingBlock(job.cwd); // the human's own thinking setting, read fresh each render
            const lines = viewLines(entries, expanded, Math.max(12, bw - 2), job.status === "running", hide).map((l) =>
              paint(l, bw),
            );
            if (lines.length > 0) return lines;
            return childBodyLines(job.out, job.err, sidecar).map((l) => cut(l, bw));
          };
          const sendDraft = (job: ChildJob): void => {
            const mode = draftMode;
            const text = (draft ?? "").trim();
            draft = undefined;
            if (!text) return;
            if (!sendChildLine(job, mode, text)) {
              safeNotify(ctx, `slice-of-pi: ${job.id} has no live channel, it was adopted or has ended`, "info");
              return;
            }
            safeNotify(ctx, `slice-of-pi: ${mode} sent to ${job.id}`, "info");
          };
          const draftInput = (job: ChildJob, data: string): void => {
            if (matchesKey(data, "escape")) {
              draft = undefined;
            } else if (matchesKey(data, "return")) {
              sendDraft(job);
            } else if (data === "\t") {
              draftMode = draftMode === "steer" ? "follow_up" : "steer";
            } else if (matchesKey(data, "backspace")) {
              draft = (draft ?? "").slice(0, -1);
            } else if (data.length === 1 && data >= " ") {
              // a paste or an escape sequence arrives as more than one character and does not belong in a draft
              draft = (draft ?? "") + data;
            } else {
              return;
            }
            tui.requestRender();
          };
          return {
            render(width: number): string[] {
              const { jobs, index } = selected();
              if (jobs.length === 0) return ["no subagents left to show"];
              const job = jobs[index];
              const inner = Math.max(30, width - 2);
              const rw = rosterWidth(inner);
              const bw = Math.max(12, inner - rw - 1);
              const h = panelHeight(rowsOf());
              const bodyH = Math.max(4, h - 6);
              const left: string[] = [theme.fg("accent", pad(` children ${jobs.length}`, rw))];
              for (let i = 0; i < jobs.length && left.length < bodyH; i++) left.push(rosterRow(jobs[i], rw, i === index));
              const all = bodyLines(job, bw);
              if (job.id !== lastJobId) {
                lastJobId = job.id;
                follow = true;
              } else if (!follow) {
                // scrolled up to review, so pin that content instead of sliding it off as new lines land.
                // a re-render after a toggle is not growth, so an unknown baseline counts as none.
                viewTop = keepPinned(false, viewTop, lastLen < 0 ? 0 : all.length - lastLen);
              }
              lastLen = all.length;
              const win = scrollWindow(all, Math.max(4, bodyH - 3), viewTop);
              viewTop = win.scrollY;
              follow = viewTop === 0; // back at the last line, so following resumes
              const tool = lastToolName(readChildTranscript(job.id));
              const head = `${theme.fg("accent", cut(`${job.provider}/${job.modelId}`, 40))} \u00b7 ${theme.fg(okJob(job) ? "success" : "error", stateOf(job))} \u00b7 runner ${cut(job.runner, 20)}`;
              const right: string[] = [
                pad(head, bw),
                pad(`${theme.fg("muted", "task")} ${cut(clip(job.task, 200), bw - 5)}`, bw),
                pad(
                  `${tool ? `tool ${cut(tool, 20)} \u00b7 ` : ""}${expanded ? "expanded" : "transcript"} \u00b7 ${follow ? "following end" : `+${viewTop} from end`}${win.pos}`,
                  bw,
                ),
                // viewLines already wrapped to the pane width, and a raw-length cut would chop the color codes
                ...win.body.map((l) => pad(l, bw)),
              ];
              const position = `${index + 1}/${jobs.length}`;
              const legend =
                draft !== undefined
                  ? ` ${theme.fg("accent", draftMode)} ${cut(draft ?? "", inner - draftMode.length - 24)} \u00b7 Tab steer or follow \u00b7 return send \u00b7 esc cancel`
                  : ` up/down child \u00b7 K/J or PgUp/PgDn scroll \u00b7 Home top \u00b7 End follow \u00b7 Enter expand \u00b7 s steer \u00b7 i abort \u00b7 k kill \u00b7 q close \u00b7 ${position}`;
              let note = "\u00b7 ended";
              if (draft !== undefined) note = "\u00b7 writing";
              else if (job.status === "running") note = "\u00b7 live";
              const title = ` ${theme.bold("Children inspector")} ${theme.fg("dim", note)}`;
              const head2 = `${title}${padLeft(theme.fg("dim", stateOf(job)), inner - visibleWidth(title))}`;
              const out: string[] = [edge(`\u256d${"\u2500".repeat(inner)}\u256e`)];
              out.push(`${edge("\u2502")}${pad(head2, inner)}${edge("\u2502")}`);
              out.push(edge(`\u251c${"\u2500".repeat(rw)}\u252c${"\u2500".repeat(bw)}\u2524`));
              for (let i = 0; i < bodyH; i++) out.push(`${edge("\u2502")}${pad(left[i] ?? "", rw)}${edge("\u2502")}${pad(right[i] ?? "", bw)}${edge("\u2502")}`);
              out.push(edge(`\u251c${"\u2500".repeat(rw)}\u2534${"\u2500".repeat(bw)}\u2524`));
              out.push(`${edge("\u2502")}${pad(theme.fg("dim", legend), inner)}${edge("\u2502")}`);
              out.push(edge(`\u2570${"\u2500".repeat(inner)}\u256f`));
              return out;
            },
            handleInput(data: string): void {
              const { jobs, index } = selected();
              if (draft !== undefined) {
                if (jobs.length === 0) {
                  draft = undefined;
                  return;
                }
                draftInput(jobs[index], data);
                return;
              }
              if (keybindings.matches(data, "tui.select.cancel") || matchesKey(data, "alt+s") || data === "q") {
                close();
                return;
              }
              if (jobs.length === 0) return;
              const job = jobs[index];
              const up = keybindings.matches(data, "tui.select.up");
              const down = keybindings.matches(data, "tui.select.down");
              if (up || down) {
                selKey = jobs[Math.min(jobs.length - 1, Math.max(0, index + (up ? -1 : 1)))].id;
                viewTop = 0;
                follow = true;
                tui.requestRender();
                return;
              }
              // upper case K and J scroll so lower case k stays the kill lever
              if (data === "K" || data === "J") {
                viewTop = data === "K" ? viewTop + 1 : Math.max(0, viewTop - 1);
                follow = viewTop === 0;
                tui.requestRender();
                return;
              }
              if (matchesKey(data, "pageUp") || matchesKey(data, "pageDown")) {
                const step = Math.max(4, panelHeight(rowsOf()) - 6);
                viewTop = matchesKey(data, "pageUp") ? viewTop + step : Math.max(0, viewTop - step);
                follow = viewTop === 0;
                tui.requestRender();
                return;
              }
              if (matchesKey(data, "home")) {
                viewTop = Number.MAX_SAFE_INTEGER; // scrollWindow clamps to the first line
                follow = false;
                tui.requestRender();
                return;
              }
              if (matchesKey(data, "end")) {
                viewTop = 0;
                follow = true;
                tui.requestRender();
                return;
              }
              if (matchesKey(data, "return")) {
                expanded = !expanded;
                lastLen = -1; // a re-render is not growth, so the pinned row must not jump
                tui.requestRender();
                return;
              }

              if (data === "s") {
                draft = "";
                draftMode = "steer";
                tui.requestRender();
                return;
              }
              if (data === "i") {
                if (!sendChildLine(job, "abort")) {
                  safeNotify(ctx, `slice-of-pi: ${job.id} has no live channel, it was adopted or has ended`, "info");
                  return;
                }
                safeNotify(ctx, `slice-of-pi: abort sent to ${job.id}`, "info");
                tui.requestRender();
                return;
              }
              if (data !== "k") return;
              if (killChildJob(job)) {
                safeNotify(ctx, `slice-of-pi: SIGTERM sent to child #${index + 1} ${job.id}`, "info");
                tui.requestRender();
              }
            },
            invalidate(): void {},
            dispose(): void {
              try {
                close();
              } catch {
                // the ui is already gone, there is nothing left to clean up
              }
            },
          };
        },
        { overlay: true, overlayOptions: { width: "95%", minWidth: 60, maxHeight: "85%", anchor: "center", margin: 1 } },
      )
      .catch(() => {});
  }

  // hand a child to the extension rather than to the turn, so the call can return while it runs
  function detachChild(job: ChildJob, done: Promise<{ text: string; code: number | null }>): void {
    job.detached = true;
    done
      .then((r) => deliverChild(job, r))
      .catch(() => {});
  }

  // a child nobody waited for reports itself into the conversation, the same path the human queue uses
  function deliverChild(job: ChildJob, r: { text: string; code: number | null }): void {
    pi.sendMessage({
      customType: "fleet-child-result",
      content: `[child ${job.provider}/${job.modelId} \u00b7 task class ${job.cls} \u00b7 runner ${job.runner} \u00b7 exit ${r.code ?? "ended"} \u00b7 ${durOf((job.finishedAt ?? Date.now()) - job.startedAt)}]\n\n${r.text.slice(0, 20000)}`,
      display: true,
    });
    renderWidget();
  }

  // waiting is a choice the caller makes, and giving up on the wait never stops the child
  function waitOrRelease(
    done: Promise<{ text: string; code: number | null }>,
    job: ChildJob,
    waitMs?: number,
  ): Promise<{ text: string; code: number | null; gaveUp?: boolean }> {
    if (!waitMs) return done;
    return new Promise((resolveP) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        job.detached = true;
        done
          .then((r) => deliverChild(job, r))
          .catch(() => {});
        resolveP({
          text: `job ${job.id} is still running on ${job.provider}/${job.modelId}, it reports itself when it finishes, fleet_results prints what is in flight`,
          code: null,
          gaveUp: true,
        });
      }, waitMs);
      timer.unref?.();
      done
        .then((r) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolveP({ text: r.text, code: r.code });
        })
        .catch(() => {});
    });
  }

  // what a human or the model wants to know, which children are running and what finished unattended
  // the level a child runs at, said only when it is known, since an adopted child from an older build has none
  function thinkText(job: ChildJob, sep = " \u00b7 "): string {
    if (!job.thinking) return "";
    return `${sep}thinking ${job.thinking}${job.thinkingClamped ? " (capped)" : ""}`;
  }

  function jobLines(): string[] {
    const all = [...childJobs.values()];
    const live = all.filter((j) => j.status === "running");
    const doneJobs = all.filter((j) => j.status === "done").sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0)).slice(0, CHILD_HISTORY);
    const lines: string[] = [];
    lines.push(live.length ? `running (${live.length}):` : "running: none");
    for (const j of live)
      lines.push(
        `  ${j.provider}/${j.modelId} \u00b7 class ${j.cls}${thinkText(j)} \u00b7 runner ${j.runner} \u00b7 ${Math.round((Date.now() - j.startedAt) / 1000)}s \u00b7 ${j.detached ? "detached" : "awaited"} \u00b7 ${j.out.trim() ? "output so far" : "no output yet"}`,
      );
    lines.push(doneJobs.length ? `finished:` : "finished: none");
    for (const j of doneJobs)
      lines.push(`  ${j.provider}/${j.modelId}${thinkText(j)} \u00b7 runner ${j.runner} \u00b7 exit ${j.code ?? "ended"} \u00b7 ${j.task.slice(0, 60)}`);
    return lines;
  }


  // REGISTRATION

  // what is in flight and what finished unattended, the pair to a detached dispatch
  pi.registerTool({
    name: "fleet_results",
    label: "Fleet jobs",
    description: [
      "Print the children this session started, which are still running and which finished since you last looked.",
      "A detached dispatch returns a job id and the result arrives later as a follow-up, this is how you check on one.",
    ].join(" "),
    promptSnippet: "check which fleet children are running and what finished via fleet_results",
    promptGuidelines: ["Call fleet_results when you need to know whether a dispatched child is done, it never starts work of its own."],
    parameters: { type: "object", properties: {}, additionalProperties: false },
    async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
      ctxRef = ctx;
      return { content: [{ type: "text", text: jobLines().join("\n") }], details: undefined };
    },
  });

  pi.registerTool({
    name: "fleet_status",
    label: "Fleet status",
    description:
      "Live tailscale fleet state: which provider slots are idle/busy/unreachable right now, which models other sessions have claimed exclusively, what this session claims, and whether this session's own server is available as a subagent target. Claims whose holder has not used the box inside its own idle window are auto-released and are NOT listed as claims (that slot is free). Read this before delegating work or choosing a fleet model. Cheap and refreshed on demand.",
    promptSnippet: "check which cluster machines are idle and which models are claimed via fleet_status",
    promptGuidelines: [
      "Call fleet_status before delegating with fleet_subagent if you do not know what is idle right now; fleet_subagent picks automatically, so do not poll fleet_status repeatedly.",
    ],
    parameters: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
      ctxRef = ctx;
      await tick();
      const lines: string[] = [];
      for (const s of [...slots.values()].sort((a, b) => a.provider.localeCompare(b.provider))) {
        const cell = s.busy !== null && s.slots !== null ? `${s.busy}/${s.slots} busy` : s.state;
        const speed = s.prefillTps ? ` · ${Math.round(s.prefillTps)} prefill tok/s` : "";
        let via = "";
        try {
          if (s.via && s.via !== s.provider && s.url) {
            const h = new URL(s.url).hostname;
            via = ` · via ${hostKind(h)} ${h}`; // reached over the twin's address
          }
        } catch {
          /* url unparseable, omit */
        }
        const cap = s.nCtx ? ` \u00b7 ${ctxLabel(s.nCtx)}` : "";
        const reach = s.kind && s.kind !== "loopback" && s.kind !== "lan" ? " \u00b7 VPN only, not leasable" : "";
        lines.push(`${s.provider}: ${s.state} (${cell}${cap}${speed}${via}${reach})${s.error ? ` ${s.error}` : ""}`);
      }
      // an idle-released peer claim is not a claim, that slot is free
      const claims = [...peers.values()].filter((r) => claimOf(r));
      lines.push(claims.length ? `claimed by others: ${claims.map((r) => `${displayClaim(r)} \u00b7 ${peerTag(r)}`).join(", ")}` : "claimed by others: none");
      if (tattled.size) lines.push(`tattletale: ${[...tattled.keys()].map(tattleLabel).join(", ")} serving a client without slice-of-pi`);
      lines.push(cfg.fleetKey ? "claims are signed with the fleet key" : "claims are unsigned, set fleetKey so a stranger cannot move us");
      let claimLine = "";
      if (!leasingEnabled || !heldKey) claimLine = `this session claims nothing (model ${ctx.model ? displayKey(modelKey(ctx.model)) : "?"})`;
      else if (leaseExpired) claimLine = `this session idle-released ${displayKey(heldKey)} — not blocking anyone, and using it again takes it back (whoever is on it then compacts and migrates)`;
      else claimLine = `this session claims ${displayKey(heldKey)} on model ${ctx.model ? displayKey(modelKey(ctx.model)) : "?"}`;
      lines.push(claimLine);
      // show our own server too, with the own-slot flag on it is a legitimate target
      // rankLine spells out its price of queueing behind your turn and evicting your prefix cache, so the choice is informed
      lines.push(
      `subagents: ${subagentMode} — ${subagentWhy()}`
      );
      if (parked) lines.push(`parked: pushed off ${displayKey(parked.key)} by ${parked.tag}, no fleet box was free, staying there as a guest until one frees, and its prompts are held back, nothing is sent while parked`);
      lines.push("leases: only boxes reachable on the LAN/loopback can be claimed; a VPN-only box cannot be leased from here");
      // where a live conversation would land if it moved, fit of window capacity and how close the weights are
      // availability is the gate, so this never suggests a busy box
      const fitAll = rankForFit(buildCandidates(false, false), "code");
      const fitBest = fitAll.find((r) => !r.exclude);
      lines.push(`best fit for this conversation to live on: ${fitBest ? rankLine(fitBest) : "nothing free"}`);
      if (fitBest) {
        const why = fitAll.filter((r) => !r.exclude && r.key !== fitBest.key).slice(0, 2).map((r) => `${displayKey(r.key)} fit ${r.fit?.toFixed(1) ?? "?"}`);
        if (why.length) lines.push(`  runners-up: ${why.join(" · ")}`);
      }
      lines.push(...rankSection("code", 8, true));
      return { content: [{ type: "text", text: lines.join("\n") || "no fleet providers found" }], details: undefined };
    },
  });

  // the live window a fleet child streams into, a plain Component like the children view returns
  function childWindow(build: (width: number) => string[]): Component {
    return { render: (width: number) => build(width), invalidate(): void {} };
  }
  function contentLines(result: { content?: unknown }): string[] {
    const content = Array.isArray(result.content) ? result.content : [];
    return content
      .map((c) => (c && typeof c === "object" && (c as { type?: string }).type === "text" ? String((c as { text?: string }).text ?? "") : ""))
      .filter((t) => t.length > 0);
  }
  // defensive because details is a union across a call's dispatch, wait, error and off paths
  type FleetWin = {
    kind?: string;
    provider?: string;
    model?: string;
    taskClass?: string;
    running?: boolean;
    detached?: boolean;
    exit?: number | null;
    stillRunning?: boolean;
    elapsedMs?: number;
    lastTool?: string;
    lines?: string[];
    jobId?: string;
    total?: number;
    notRun?: number;
    thinking?: string;
    children?: { provider?: string; model?: string; taskClass?: string; thinking?: string; running?: boolean; detached?: boolean; exit?: number | null; lastTool?: string; jobId?: string }[];
  };

  pi.registerTool({
    name: "fleet_subagent",
    label: "Fleet subagent",
    description:
      [
        "Default to this for delegable work, free fleet capacity is wasted capacity and it is yours to spend.",
        "Runs one focused task to completion on an idle slot elsewhere in the tailscale cluster, a headless pi with full tools, and waits for its result. Several calls in one turn run at the same time on different boxes.",
        "Leave the choice of box to the plugin or pin one with `model`. Candidates are ranked by performance for the task class, quant and size quality against measured tokens-per-second, reasoning favours the biggest best-quant model while research and light favour the fastest slot, then locality, same box over LAN over tailnet, weighted by live RTT. Set task_class or leave auto. A child thinks at the level the class hints at, so set `thinking` only when this one task needs more or less than that.",
        "Reach for it without being asked whenever a step is self-contained, slow, context-heavy or parallelisable, a research pass, log analysis, a test or lint run, a large grep or search, a build, drafting, a corpus summary, a second opinion from another model.",
        "Keep for yourself the work that needs this conversation, the decisions, the edits, the judgement about what the user asked, and anything you would have to re-explain at the cost of your own context.",
        "The child does NOT see this conversation, so make each task self-contained with explicit files, a goal, and the shape of the answer you want.",
        "Synthesize what comes back instead of forwarding a child's conclusions, and when nothing is free say the fleet is busy rather than retrying in a loop.",
        "Where children may run is a human decision in the Subagents row of /lease, remote means other boxes only, local means this box only, off means no delegation at all.",
      ].join(" "),
    promptSnippet: "delegate self-contained or parallel work to idle cluster machines via fleet_subagent, prefer it over local grinding",
    promptGuidelines: [
      "Default to fleet_subagent for self-contained work while the fleet has an idle slot, since doing locally what a free box could do wastes capacity you own and spends the context window you need for judgement.",
      "When two or more steps are independent, dispatch them all in one turn, they run at the same time on different machines, and parallel children beat one long local grind.",
      "Keep local the work that needs this conversation, the decisions, the edits, and anything you would have to re-explain to a child.",
      "Call fleet_status if you do not know what is idle right now, but do not poll it repeatedly, fleet_subagent picks the box itself.",
      "Make each task self-contained and give independent calls distinct scopes or perspectives, a child never sees this conversation.",
      "Synthesize results yourself rather than reporting a child's opinion as fact.",
      "If nothing is idle, say the fleet is busy and do the work yourself, the Subagents row is a human setting and you do not change it.",
    ],
    parameters: subagentSchema,
    renderCall(args, theme, _context) {
      const a = (args ?? {}) as { task?: unknown; wait?: unknown; task_class?: unknown };
      const cls = a.task_class && a.task_class !== "auto" ? String(a.task_class) : "auto";
      return childWindow(() => [
        `${theme.fg("accent", "fleet_subagent")} \u00b7 ${theme.fg("muted", `class ${cls} \u00b7 ${a.wait === true ? "waiting" : "detached"}`)}`,
        theme.fg("muted", `  task: ${clip(String(a.task ?? ""), 90)}`),
      ]);
    },
    renderResult(result, _options, theme, _context) {
      const d = result.details as FleetWin | undefined;
      return childWindow(() => {
        if (!d || d.kind !== "subagent") return contentLines(result);
        const head = `${d.provider}/${d.model}`;
        let state: string;
        let color: "success" | "muted" | "error";
        if (d.detached) {
          state = `dispatched${d.jobId ? ` \u00b7 job ${d.jobId}` : ""}`;
          color = "muted";
        } else if (d.running) {
          state = `running ${durOf(d.elapsedMs ?? 0)}${d.lastTool ? ` \u00b7 ${d.lastTool}` : ""}`;
          color = "success";
        } else if (d.stillRunning) {
          state = "wait released \u00b7 still running";
          color = "muted";
        } else {
          state = `exit ${d.exit ?? "?"}${d.elapsedMs !== undefined ? ` \u00b7 ${durOf(d.elapsedMs)}` : ""}`;
          color = d.exit === 0 ? "muted" : "error";
        }
        const think = d.thinking ? ` \u00b7 thinking ${d.thinking}` : "";
        const lines = [`${theme.fg("accent", head)} \u00b7 ${theme.fg("muted", `class ${d.taskClass ?? "?"}${think}`)} \u00b7 ${theme.fg(color, state)}`];
        const body = d.lines ?? [];
        if (body.length) {
          lines.push(theme.fg("borderMuted", "\u2500".repeat(24)));
          for (const l of body) lines.push(l);
        }
        return lines;
      });
    },
    async execute(_toolCallId, params, _signal, onUpdate, ctx) {
      ctxRef = ctx;
      const task = String(params.task ?? "");
      const pin = params.model ? String(params.model) : undefined;
      const cls: TaskClass = params.task_class && params.task_class !== "auto" ? (String(params.task_class) as TaskClass) : classifyTaskText(task);
      if (subagentMode === "off") {
        return {
          isError: true,
          content: [{ type: "text", text: "delegation is off in this session, the Subagents row of /lease is a human setting, do this locally" }],
          details: undefined,
        };
      }
      let sel = pickIdleSlot(pin, cls);
      // a pin names a box the caller chose on purpose, so before answering no, ask that box itself instead of
      // trusting the slot state our last poll cached, one refresh on the refusal path only
      if (pin && !sel.model && sel.ranked.some((r) => (r.exclude ?? "").startsWith("busy"))) {
        await pollSlots();
        sel = pickIdleSlot(pin, cls);
      }
      const { model, ranked, chosen } = sel;
      if (!model) {
        const head = pin
          ? `no idle/unclaimed candidate matches "${pin}" for task class "${cls}"`
          : `no fleet slot is idle and unclaimed right now (task class "${cls}")`;
        return {
          isError: true,
          content: [{ type: "text", text: [head + ":", ...ranked.slice(0, 6).map((r) => `  ${rankLine(r)}`)].join("\n") + modeNote(pin) }],
          details: undefined,
        };
      }
      renderWidget();
      const childSid = `${self.sessionId}-child-${Date.now().toString(36)}-${childKeys.size + 1}`;
      const own = chosen ? chosen.key === ownModelKey() : false;
      if (own && params.wait === true) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "waiting for a child on this session's own box cannot work, this turn holds the only slot and the child queues behind it, drop wait and the child starts when this turn ends",
            },
          ],
          details: undefined,
        };
      }
      try {
        const { job, done } = startChild(model, task, String(params.cwd ?? "") || ctx.cwd, cls, childSid, onUpdate, params.thinking);
        if (params.wait !== true) {
          detachChild(job, done);
          renderWidget();
          return {
            isError: false,
            content: [
              {
                type: "text",
                text: `dispatched to ${model.provider}/${model.id} (task class ${cls}${thinkText(job, ", ")}), job ${job.id}. Results arrive as a follow-up when it finishes, fleet_results prints what is in flight.`,
              },
            ],
            details: { kind: "subagent", jobId: job.id, provider: model.provider, model: model.id, taskClass: cls, thinking: job.thinking, detached: true },
          };
        }
        const r = await waitOrRelease(done, job, Number(params.wait_seconds ?? 600) * 1000);
        const caveat = own
          ? "\n\n(note: ran on this session's own server, which serves one request at a time, so your next turn re-reads its prefix cache)"
          : "";
        const rtt = chosen?.rttMs ? `, ${Math.round(chosen.rttMs)}ms` : "";
        let speed = "";
        if (chosen?.measuredTps) speed = `, ${chosen.measuredTps.toFixed(0)} decode tok/s`;
        else if (chosen?.measuredPrefillTps) speed = `, ${chosen.measuredPrefillTps.toFixed(0)} prefill tok/s`;
        let head = "";
        if (r.gaveUp) {
          head = `ran ${model.provider}/${model.id} for ${Math.round(((job.finishedAt ?? Date.now()) - job.startedAt) / 1000)}s, the wait released and the child is still running, check with fleet_results`;
        } else {
          head = `[subagent ${model.provider}/${model.id} exit=${r.code ?? "ended"} \u00b7 task class ${cls}${thinkText(job)} \u00b7 score ${chosen?.score ?? "?"} (${chosen?.kind}${rtt}${speed}${own ? " \u00b7 OWN SLOT" : ""}) \u00b7 ${durOf((job.finishedAt ?? Date.now()) - job.startedAt)}]`;
        }
        return {
          // a wait that released is not a failure, the child is still going and reports itself later
          isError: r.code !== 0 && !r.gaveUp,
          content: [{ type: "text", text: `${head}\n\n${r.text}${caveat}` }],
          details: {
            kind: "subagent",
            provider: model.provider,
            model: model.id,
            cwd: params.cwd || ctx.cwd,
            exit: r.code,
            taskClass: cls,
            thinking: job.thinking,
            thinkingClamped: job.thinkingClamped,
            score: chosen?.score,
            locality: chosen?.kind,
            stillRunning: r.gaveUp === true,
            running: false,
            elapsedMs: (job.finishedAt ?? Date.now()) - job.startedAt,
            lines: childBodyLines(job.out, job.err, readChildTranscript(job.id)).slice(-WINDOW_LINES),
          },
        };
      } catch (e) {
        return { isError: true, content: [{ type: "text", text: `subagent failed: ${(e as Error).message}` }], details: undefined };
      } finally {
        // a detached child is released by its own close handler, not by the call that dispatched it
        if (!childJobs.get(childSid)?.detached) childKeys.delete(childSid);
        renderWidget();
      }
    },
  });

  // a child runs until it ends, this is how the human corrects one while it works
  pi.registerTool({
    name: "fleet_steer",
    label: "Steer a child",
    description: [
      "Send words to a fleet child that is still running, they enter after its current turn, the way steering works in a live session.",
      "Use it when a child is going the wrong way, to add a constraint that was forgotten, or to tell it to wrap up early.",
      "Needs the job id from a detached dispatch, a waiting call ends with its child already finished.",
      "If the child settles before the words land they enter as a follow-up rather than being lost.",
    ].join(" "),
    promptSnippet: "correct a running fleet child mid-run via fleet_steer",
    promptGuidelines: ["Steer a running child with fleet_steer and its job id instead of waiting for a wrong answer to finish."],
    parameters: steerSchema,
    async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
      const job = childJobs.get(String(params.job));
      const message = String(params.message ?? "").trim();
      if (!job || !message) {
        return { isError: true, content: [{ type: "text", text: `no child for job ${String(params.job)}, fleet_results prints live jobs` }], details: undefined };
      }
      const entry = childProcs.get(job.id);
      if (job.status !== "running" || !entry) {
        return { isError: true, content: [{ type: "text", text: `job ${job.id} is not running any more` }], details: undefined };
      }
      entry.steer = message;
      entry.steerAt = Date.now();
      try {
        entry.proc.stdin?.write(`${JSON.stringify({ id: "st1", type: "steer", message })}\n`);
      } catch {
        return { isError: true, content: [{ type: "text", text: `job ${job.id} lost its input channel, the child is ending` }], details: undefined };
      }
      return { content: [{ type: "text", text: `job ${job.id} steered, the words enter after the child's current turn` }], details: undefined };
    },
  });

  // one call fans a set of independent steps out across several boxes at once
  // this is the point of the plugin, work that costs twenty local tool calls costs one call here
  pi.registerTool({
    name: "fleet_batch",
    label: "Fleet batch",
    description:
      [
        "Dispatch a set of independent tasks to the fleet in one call, each to its own idle slot, all running at the same time.",
        "One call replaces many, so a job that would take twenty local reads and greps costs a single tool call and the boxes work in parallel.",
        "Give 1 to 8 tasks, each self-contained with explicit files, a goal, and the shape of the answer, since a child never sees this conversation.",
        "Give each task a distinct scope, two tasks reading the same thing is one task.",
        "Tasks past the free capacity come back as not run, and another call finishes them.",
        "Nothing runs on this session's own box unless the Subagents row of /lease is set to local.",
        "Synthesize what comes back, a child's conclusion is not a fact until you have checked it.",
      ].join(" "),
    promptSnippet: "fan a set of independent tasks out to the fleet in one call via fleet_batch instead of grinding many local tool calls",
    promptGuidelines: [
      "Reach for fleet_batch before grinding through a list of files, repos or logs locally, one fan-out call beats twenty local reads and spends far less of your context window.",
      "Read every task in the batch before calling, a child cannot ask what you meant.",
      "Give each task a distinct scope so the children do not repeat each other.",
      "Synthesize the results yourself and say which parts came from a child rather than from your own reading.",
    ],
    parameters: batchSchema,
    renderCall(args, theme, _context) {
      const a = (args ?? {}) as { tasks?: unknown[]; wait?: unknown };
      const tasks = Array.isArray(a.tasks) ? a.tasks : [];
      return childWindow(() => [
        `${theme.fg("accent", "fleet_batch")} \u00b7 ${theme.fg("muted", `${tasks.length} task(s) \u00b7 ${a.wait === true ? "waiting" : "detached"}`)}`,
      ]);
    },
    renderResult(result, _options, theme, _context) {
      const d = result.details as FleetWin | undefined;
      return childWindow(() => {
        if (!d || d.kind !== "batch") return contentLines(result);
        const total = d.total ?? d.children?.length ?? 0;
        const state = d.running ? "running" : "done";
        const lines = [
          `${theme.fg("accent", "fleet_batch")} \u00b7 ${theme.fg("muted", `${total} task(s), ${d.notRun ?? 0} not run`)} \u00b7 ${theme.fg(d.running ? "success" : "muted", state)}`,
        ];
        const children = d.children ?? [];
        if (children.length) {
          lines.push(theme.fg("borderMuted", "\u2500".repeat(24)));
          for (const c of children) {
            let st: string;
            let col: "success" | "muted" | "error";
            if (c.detached) {
              st = `dispatched${c.jobId ? ` \u00b7 job ${c.jobId}` : ""}`;
              col = "muted";
            } else if (c.running) {
              st = `running${c.lastTool ? ` \u00b7 ${c.lastTool}` : ""}`;
              col = "success";
            } else {
              st = `exit ${c.exit ?? "?"}`;
              col = c.exit === 0 ? "muted" : "error";
            }
            const think = c.thinking ? ` \u00b7 thinking ${c.thinking}` : "";
            lines.push(`  ${theme.fg("muted", `${c.provider}/${c.model}`)} \u00b7 ${theme.fg("muted", `${c.taskClass ?? "?"}${think}`)} \u00b7 ${theme.fg(col, st)}`);
          }
        }
        return lines;
      });
    },
    async execute(_toolCallId, params, _signal, onUpdate, ctx) {
      ctxRef = ctx;
      if (subagentMode === "off") {
        return {
          isError: true,
          content: [{ type: "text", text: "delegation is off in this session, the Subagents row of /lease is a human setting, do this locally" }],
          details: undefined,
        };
      }
      const tasks = (params.tasks ?? []) as Array<{ task?: string; cwd?: string; wait_seconds?: number; task_class?: string; thinking?: string }>;
      // picks run one at a time so each child lands on a different box, then they all run together
      const picked: Array<{ model: { provider: string; id: string }; key: string; q: (typeof tasks)[number]; cls: TaskClass; sid?: string }> = [];
      const skipped: Array<(typeof tasks)[number]> = [];
      for (const q of tasks) {
        const cls: TaskClass = q.task_class && q.task_class !== "auto" ? (q.task_class as TaskClass) : classifyTaskText(q.task ?? "");
        const { model, chosen } = pickIdleSlot(undefined, cls);
        if (!q.task || !model || !chosen) {
          skipped.push(q);
          continue;
        }
        reservedKeys.add(chosen.key);
        picked.push({ model, key: chosen.key, q, cls });
      }
      if (!picked.length) {
        return {
          isError: true,
          content: [{ type: "text", text: `nothing is free for a fan-out of ${tasks.length} task(s), do it yourself or say the fleet is busy${modeNote()}` }],
          details: undefined,
        };
      }
      renderWidget();
      // the batch window aggregates every child's live state into one push, children report through startChild's onUpdate
      const live = new Map<string, { provider: string; model: string; cls: TaskClass; thinking?: string; startedAt: number; lastTool?: string }>();
      const pushBatch = (): void => {
        if (!onUpdate) return;
        const children = [...live.values()].map((c) => ({
          provider: c.provider,
          model: c.model,
          taskClass: c.cls,
          thinking: c.thinking,
          elapsedMs: Date.now() - c.startedAt,
          lastTool: c.lastTool,
        }));
        onUpdate({
          content: [{ type: "text", text: `fleet_batch: ${children.length} child(ren) running\u2026` }],
          details: { kind: "batch", running: true, total: picked.length, notRun: skipped.length, children },
        });
      };
      const runOne = async (p: (typeof picked)[number], i: number) => {
        const { model: m, key, q, cls } = p;
        const childSid = `${self.sessionId}-child-${Date.now().toString(36)}-b${i}`;
        p.sid = childSid;
        live.set(childSid, { provider: m.provider, model: m.id, cls, startedAt: Date.now() });
        // the ask rides the item, so one batch can hold a heavy pass and a light one at different levels
        const { job, done } = startChild(m, String(q.task ?? ""), String(q.cwd ?? "") || ctx.cwd, cls, childSid, (r) => {
          const entry = live.get(childSid);
          if (entry) entry.thinking = job.thinking;
          const lastTool = (r.details as { lastTool?: string } | undefined)?.lastTool;
          if (entry && lastTool) entry.lastTool = lastTool;
          pushBatch();
        }, q.thinking);
        if (params.wait !== true) {
          detachChild(job, done);
          return { m, cls, code: null, out: "", err: false, job };
        }
        try {
          const r = await waitOrRelease(done, job, (q.wait_seconds ?? 600) * 1000);
          return { m, cls, code: r.code, out: r.text || "", err: r.code !== 0 && !r.gaveUp, job };
        } catch (e) {
          return { m, cls, code: -1, out: (e as Error).message, err: true, job };
        } finally {
          // a detached child keeps its reservation and its registration until it closes
          // a released wait is a detach, the child is still on that box and its close handler frees it
          if (params.wait === true && !childJobs.get(childSid)?.detached) {
            reservedKeys.delete(key);
            childKeys.delete(childSid);
          }
        }
      };
      try {
        const results = await Promise.all(picked.map((p, i) => runOne(p, i)));
        const blocks = results.map((r) => `[${r.m.provider}/${r.m.id} exit=${r.code ?? "ended"} · ${r.cls}${thinkText(r.job)}]\n${r.out.slice(0, 8000)}`);
        if (skipped.length)
          blocks.push(
            `not run for want of a free slot, ${skipped.length} task(s):\n${skipped.map((q) => `  - ${String(q.task ?? "").slice(0, 200)}`).join("\n")}` + modeNote(),
          );
        if (params.wait !== true) {
          return {
            isError: skipped.length > 0,
            content: [
              {
                type: "text",
                text:
                  `${results.length} task(s) dispatched, ${skipped.length} not run\n\n` +
                  results.map((r) => `  job ${r.job.id} on ${r.m.provider}/${r.m.id} (class ${r.cls}${thinkText(r.job, ", ")})`).join("\n") +
                  (skipped.length ? "\n\n" + blocks.join("\n\n") : "") +
                  "\n\nResults arrive as follow-ups as each finishes, fleet_results prints what is in flight.",
              },
            ],
            details: {
              kind: "batch",
              running: true,
              dispatched: results.map((r) => ({ jobId: r.job.id, provider: r.m.provider, model: r.m.id, taskClass: r.cls })),
              notRun: skipped.length,
              subagents: subagentMode,
              total: picked.length,
              children: results.map((r) => ({ provider: r.m.provider, model: r.m.id, taskClass: r.cls, detached: true, jobId: r.job.id })),
            },
          };
        }
        return {
          isError: results.some((r) => r.err),
          content: [{ type: "text", text: `${results.length} task(s) ran in parallel, ${skipped.length} not run\n\n${blocks.join("\n\n---\n\n")}` }],
          details: {
            kind: "batch",
            running: false,
            ran: results.map((r) => ({ provider: r.m.provider, model: r.m.id, exit: r.code, taskClass: r.cls })),
            notRun: skipped.length,
            subagents: subagentMode,
            total: picked.length,
            children: results.map((r) => ({ provider: r.m.provider, model: r.m.id, taskClass: r.cls, exit: r.code, detached: false })),
          },
        };
      } finally {
        // a child that is still running keeps its box, its close handler frees the reservation
        // dropping it here would offer a busy slot to the next pick
        for (const p of picked) if (!p.sid || !childJobs.get(p.sid)?.detached) reservedKeys.delete(p.key);
        renderWidget();
      }
    },
  });

  // every session flag lives behind one /lease menu, applied through the same setters
  // state persists in the session file so /resume keeps it, and both flags default off
  function persistFlags(): void {
    pi.appendEntry(entryType("lease"), {
      enabled: leasingEnabled,
      subagents: subagentMode,
      subagentProvider: providerName,
      subagentThinkingCap: thinkingCap,
      autoRelease,
      leaseIdleMin: Math.round(leaseIdleMs / 60_000),
    });
  }

  // Release the claim and keep the lease flag on, so the next box we may claim picks a
  // claim up again without asking. Nothing is announced as held afterwards.
  function dropClaim(): string {
    const was = heldKey ?? "";
    heldKey = undefined;
    heldProvider = undefined;
    heldModelId = undefined;
    leaseExpired = false;
    return was;
  }

  // The lease follows the box this session stands on, it does not outlive the move.
  // Moving onto a box we may claim takes that box, and moving onto one we may not claim,
  // a VPN-only entry or a cloud model, releases the box we held and claims nothing.
  // So a claim never sits on a box we are no longer using, and never on a box this
  // session has no right to reserve.
  function moveClaimWithSession(model: any): { moved: boolean; dropped: string } {
    const was = heldKey ?? "";
    const scope = leaseScope(model);
    if (!scope.ok) return { moved: false, dropped: dropClaim() };
    heldKey = modelKey(model);
    heldProvider = model.provider;
    heldModelId = model.id;
    leaseExpired = false;
    lastLeaseUseAt = Date.now(); // arriving on a box counts as using it, so the idle window starts here
    return { moved: true, dropped: was === heldKey ? "" : was };
  }

  // shared flag setters, used by the /lease menu and by /lease arguments
  // can this session lock up this server, two gates
  // gate one, it must be one of our own machines and not a cloud or API model
  // a cloud model is a shared account rather than a shared GPU, so a stranger claiming it would lock you out with nothing to migrate to
  // gate two, it must be local to this session, reachable on loopback or LAN, not only over the tailnet
  // a lease evicts whoever uses the box, so it is only fair when we are standing next to it
  // leasing a box we reach through a VPN alone would push people off a box they use on their own LAN, and if our VPN drops the claim blocks a machine nobody there can release
  // both gates read live evidence and never the provider's name
  // a vpn-named entry can be the tailnet face of a box we also reach on the LAN, and a plain-named entry can be tailnet-only
  function leaseScope(model: any): { ok: boolean; code: "local" | "cloud" | "vpn-only"; why: string } {
    const host = safeHost(model?.baseUrl);
    const kind = host ? hostKind(host) : "remote";
    const id = identityOf(model?.provider);
    if (kind === "remote") return { ok: false, code: "cloud", why: `${host || "that model"} is not one of our machines` };
    if (kind === "loopback" || kind === "lan") return { ok: true, code: "local", why: kind };
    // a tailnet address, or no url on the entry at all
    if (tailnetLeaseAllowed()) return { ok: true, code: "local", why: "tailnet (allowTailnetLeases override)" };
    const ev = localEvidence(id);
    if (ev.ok) return { ok: true, code: "local", why: `same box, reached locally via ${ev.via}` };
    // the box is reachable over the tailnet, which is how this session is talking to it, so this is a note and not an error
    // leasing it would evict people on its LAN whom this session cannot see, while running on it is fine
    return { ok: false, code: "vpn-only", why: `reached over the tailnet only${ev.twin ? ` (${ev.twin} is its LAN entry, not answering from here)` : ""}` };
  }

  // the escape hatch is read live so it can be flipped without restarting a session, for tests and one-off overrides
  // the config file part is read once at startup
  function tailnetLeaseAllowed(): boolean {
    return cfg.allowTailnetLease || ["1", "true", "yes"].includes(String(envOf("ALLOW_TAILNET_LEASE") ?? "").toLowerCase());
  }

  // one-shot check after a resume, a claim armed while resuming onto a model this session
  // may not claim is dropped once the first poll identifies that box, so no session ever
  // announces a lease it has no right to hold
  let pendingStartScopeCheck = false;
  function enforceClaimScope(): void {
    if (!pendingStartScopeCheck) return;
    const ctx = ctxRef;
    if (!ctx?.model) return;
    if (!slots.has(identityOf(ctx.model.provider))) return; // nothing learned about this box yet
    pendingStartScopeCheck = false;
    if (!leasingEnabled || !heldKey) return;
    if (leaseScope(ctx.model).ok) return;
    dropClaim();
    safeNotify(ctx, `slice-of-pi: lease released, this model is not claimable from here`, "info");
  }

  // live evidence that a server is local to us, its slot record answered on loopback or LAN
  function localEvidence(id: string): { ok: boolean; via?: string; twin?: string } {
    if (!id) return { ok: false };
    const s = slots.get(id);
    if (s && (s.kind === "loopback" || s.kind === "lan")) return { ok: true, via: s.via ?? s.provider };
    const twin = (ctxRef?.modelRegistry.getAll() ?? []).find(
      (m: any) => identityOf(m.provider) === id && (hostKind(safeHost(m.baseUrl)) === "loopback" || hostKind(safeHost(m.baseUrl)) === "lan"),
    );
    return { ok: false, twin: twin?.provider };
  }

  // resolve what a human typed into /lease or /models, provider/model, a provider taking its first model, or a bare model id
  // matching uses the names people see in /models and /rank, never the content-hash lease key
  function resolveModelRef(ref: string, ctx: ExtensionCommandContext): Model | undefined {
    const all = ctx.modelRegistry.getAll();
    const needle = ref.trim().replace(/^\/+|\/+$/g, "");
    if (!needle) return undefined;
    return all.find((m) => `${m.provider}/${m.id}` === needle) ?? all.find((m) => m.provider === needle) ?? all.find((m) => m.id === needle);
  }

  // what arming a lease did
  // off-network is the case the /lease menu greys out, since a model unreachable on the local network is not claimable and the row reads not available
  type LeaseResult = { ok: boolean; code: "leased" | "released" | "off-network" | "no-model" };
  const NOT_AVAILABLE = "not available";

  // the claim, its persisted flag, and the move onto it
  // with an explicit target the claim is set before the switch, otherwise our own guard would bounce us off a model a rival still holds, which is the take-it-back case a human reaches for here
  async function setLeaseFor(ctx: ExtensionCommandContext, on: boolean, target?: Model): Promise<LeaseResult> {
    const model = target ?? ctx.model;
    if (!model) {
      ctx.ui.notify("slice-of-pi: no model selected", "error");
      return { ok: false, code: "no-model" };
    }
    const key = `${identityOf(model.provider)}/${model.id}`;
    if (!on) {
      // name the box that was actually held, which is not the current model when a
      // claim-by-name armed the target before the switch to it
      const was = heldKey ?? key;
      leasingEnabled = false;
      heldKey = undefined;
      heldProvider = undefined;
      heldModelId = undefined;
      persistFlags();
      ctx.ui.notify(`slice-of-pi: claim released for ${displayKey(was)}`, "info");
      renderWidget();
      return { ok: true, code: "released" };
    }
    // one line that is true, a VPN-only box is reachable because we are using it and leasing is simply not offered from here
    // /rank marks the row with the detail
    const scope = leaseScope(model);
    if (!scope.ok) {
      ctx.ui.notify(
        scope.code === "vpn-only"
          ? `slice-of-pi: Not leasing ${displayKey(key)} — this session reaches it over the VPN only`
          : `slice-of-pi: Unable to lease ${displayKey(key)} — ${scope.why}`,
        scope.code === "vpn-only" ? "info" : "error",
      );
      return { ok: false, code: "off-network" };
    }
    // claiming over somebody who already holds it is allowed, that is the human explicitly choosing exclusivity
    // they are named and they are the ones who move, refused the model in their /models, then compacted and migrated once idle
    // on a 1-slot box their running turn finishes first and ours queues behind it
    const others = holdersOf(key);
    leasingEnabled = true;
    heldKey = key;
    heldProvider = model.provider; // what we fingerprint to publish alongside the claim
    heldModelId = model.id;
    leaseExpired = false;
    lastLeaseUseAt = Date.now(); // the window starts now, on the clock peers judge by
    const rivalNote = others.length
      ? `\nCurrently on it: ${peerTag(others[0])}, they are the ones being pushed out. Their running turn finishes first.`
      : "";
    persistFlags();
    const autoLine = autoRelease ? `on \u00b7 ${minsOf(leaseIdleMs)} idle` : "off";
    ctx.ui.notify(
      leasingEnabled && heldKey
        ? `slice-of-pi: ${displayKey(heldKey)} is now exclusively yours (announcing on :${myPort ?? "?"})${rivalNote}\nauto-release: ${autoLine}`
        : "slice-of-pi: could not claim that model",
      "info",
    );
    // if the claim was for a model we are not on, move this session onto it
    // the guard sees our own claim and lets the switch through, so the rival is the one that has to move
    if (target && modelKey(ctx.model) !== key) {
      await pi.setModel(target);
      ctx.ui.notify(`slice-of-pi: moved this session onto ${displayKey(key)} to hold it`, "info");
    }
    renderWidget();
    return { ok: true, code: "leased" };
  }

  function setAutoReleaseFor(ctx: ExtensionCommandContext, on: boolean): void {
    autoRelease = on;
    if (!on) leaseExpired = false; // turning it off means hold it, so an expired lease comes back
    noteLeaseUse();
    persistFlags();
    ctx.ui.notify(
      autoRelease
        ? `slice-of-pi: auto-release on \u00b7 ${minsOf(leaseIdleMs)} idle`
        : "slice-of-pi: auto-release off \u00b7 held until released",
      "info",
    );
    renderWidget();
  }

  function setLeaseIdleFor(ctx: ExtensionCommandContext, mins: number): void {
    leaseIdleMs = snapLeaseIdleMin(mins) * 60_000;
    leaseExpired = false;
    noteLeaseUse();
    persistFlags();
    ctx.ui.notify(
      `slice-of-pi: auto-release window is now ${minsOf(leaseIdleMs)} idle${autoRelease ? "" : " · policy is off"}`,
      "info",
    );
    renderWidget();
  }

  // the subagents row in words, remote, local or off, and no ownslot alias to remember
  function subagentModeFrom(arg: string, current: SubagentMode): SubagentMode {
    return SUBAGENT_MODES.includes(arg as SubagentMode) ? (arg as SubagentMode) : nextMode(current);
  }

  function nextMode(current: SubagentMode): SubagentMode {
    return SUBAGENT_MODES[(SUBAGENT_MODES.indexOf(current) + 1) % SUBAGENT_MODES.length];
  }

  // every /lease flag takes the same argument shape, on, off, or bare to toggle
  function nextFlag(arg: string, current: boolean): boolean {
    if (arg === "on") return true;
    if (arg === "off") return false;
    return !current;
  }

  // our tools are the front door while delegation is on, a foreign subagent front door is hidden
  function isForeignFrontDoor(n: string): boolean {
    return n === "subagent" || n.startsWith("subagent_");
  }

  function applyToolLoadout(): void {
    try {
      const active = pi.getActiveTools();
      // off means the human wants another plugin's tool to answer, hand back anything we hid
      if (subagentMode === "off") {
        const hidden = pi.getAllTools().map((t) => t.name).filter((n) => isForeignFrontDoor(n) && !active.includes(n));
        if (hidden.length) pi.setActiveTools([...active, ...hidden]);
        return;
      }
      const kept = active.filter((n) => !isForeignFrontDoor(n));
      if (kept.length !== active.length) pi.setActiveTools(kept);
    } catch {
      // the loadout stays as pi set it
    }
  }

  function setSubagentModeFor(ctx: ExtensionCommandContext, mode: SubagentMode): void {
    subagentMode = mode;
    legacySubagents = false;
    applyToolLoadout();
    persistFlags();
    ctx.ui.notify(`slice-of-pi: ${subagentText()} — ${subagentWhy()}`, "info");
    renderWidget();
  }

  // the tattletale row, the mode belongs to the person so it goes to the file every session reads at start
  function setTattleFor(ctx: ExtensionCommandContext, mode: TattleMode): void {
    tattleMode = mode;
    saveConfigSetting("tattletale", mode);
    ctx.ui.notify(`slice-of-pi: tattletale ${mode} — ${tattleWhy(mode)}`, "info");
    renderWidget();
  }

  // a personal choice goes to the file every session reads at start, read-modify-write so other keys stay untouched
  function saveConfigSetting(key: string, value: unknown): void {
    const file = join(homedir(), ".pi/agent", `${PKG_ID}.json`);
    let fileCfg: Record<string, unknown> = {};
    if (existsSync(file)) {
      try {
        const parsed = configObject(parseJson(readFileSync(file, "utf8")));
        if (!parsed) return;
        fileCfg = parsed;
      } catch {
        // a file we cannot read stays as it is, since overwriting it would take another key with it
        return;
      }
    }
    fileCfg[key] = value;
    try {
      writeJsonAtomic(file, `${JSON.stringify(fileCfg, null, 2)}\n`);
    } catch {
      // a home we cannot write leaves the choice for this session only
    }
  }

  function setProviderFor(ctx: ExtensionCommandContext, name: string): void {
    const want = name.trim().toLowerCase();
    if (want && !providerList.includes(want)) {
      ctx.ui.notify(`slice-of-pi: no provider named "${want}". available: ${providerList.join(", ")}`, "error");
      return;
    }
    providerName = want ? want : providerList[(providerList.indexOf(providerName) + 1) % providerList.length];
    saveConfigSetting("subagentProvider", providerName);
    persistFlags();
    ctx.ui.notify(`slice-of-pi: subagent provider ${providerName === NATIVE_PROVIDER ? "slice-of-pi, children run as plain focused tasks" : providerName}`, "info");
    renderWidget();
  }

  const CAP_ANSWERS = ["any", "session", ...THINKING_LEVELS];

  // one terse line, any is a note that nothing bounds a child rather than a claim that no child thinks
  function capText(cap: ThinkingCap): string {
    if (cap === "any") return "any, nothing bounds a child";
    if (cap === "session") return "session, capped at this session's level";
    return cap;
  }

  // the ceiling is one /lease answer, any leaves an ask untouched, session caps at this session's own level
  function setThinkingCapFor(ctx: ExtensionCommandContext, raw: string): void {
    const want = raw.trim().toLowerCase();
    if (!want) {
      ctx.ui.notify(`slice-of-pi: subagent thinking is ${capText(thinkingCap)}. available: ${CAP_ANSWERS.join(", ")}`, "info");
      return;
    }
    const next = want === "any" || want === "session" ? want : thinkingLevelOf(want);
    if (!next) {
      ctx.ui.notify(`slice-of-pi: no thinking level named "${want}". available: ${CAP_ANSWERS.join(", ")}`, "error");
      return;
    }
    thinkingCap = next;
    saveConfigSetting("subagentThinkingCap", next);
    persistFlags();
    ctx.ui.notify(`slice-of-pi: subagent thinking is ${capText(next)}`, "info");
    renderWidget();
  }

  async function toggleLeaseFor(ctx: ExtensionCommandContext): Promise<LeaseResult> {
    const key = ctx.model ? modelKey(ctx.model) : "";
    // armed on this exact model releases it, otherwise claim the current model
    return setLeaseFor(ctx, !(leasingEnabled && heldKey === key));
  }

  // /lease is the single control surface for this session's flags
  // bare opens pi's own settings list, the same component as /settings, where space or enter toggles and esc closes
  // an argument applies the change directly, which is the path scripts and tests use
  // there is no /ownslot, /autolease, /fleet or /subagent command, since /lease owns the flags, /models owns selection and /rank owns the fleet view
  pi.registerCommand("lease", {
    description:
      "Session flags & fleet. Bare = menu (space toggles, esc closes). Args: set_lease [on|off|<provider/model>] · subagents [local|remote] · tattletale [off|all|leased] · autolease [on|off|minutes] · queue <task> · dispatch <task> · subagent_provider [name] · thinking [any|session|<level>] · children [kill <#>] · status",
    handler: async (args, ctx) => {
      ctxRef = ctx;
      const raw = args.trim();
      if (raw) {
        const [head, ...rest] = raw.split(/\s+/);
        const tail = rest.join(" ").trim();
        const lower = tail.toLowerCase();
        const which = head.toLowerCase();

        if (which === "set_lease") {
          // covers /lease set_lease, /lease set_lease on or off, and /lease set_lease with a provider/model that claims that model and moves onto it
          // somebody else holding it is not a refusal, they get pushed out
          const ref = lower.startsWith("on ") ? tail.slice(3).trim() : tail;
          if (!tail) await toggleLeaseFor(ctx);
          else if (lower === "on") await setLeaseFor(ctx, true);
          else if (lower === "off") await setLeaseFor(ctx, false);
          else {
            const target = resolveModelRef(ref, ctx);
            if (!target) {
              ctx.ui.notify(`slice-of-pi: no model named "${ref}" in the registry (/rank prints the names)`, "error");
              return;
            }
            await setLeaseFor(ctx, true, target);
          }
          return;
        }
        if (which === "subagents") {
          // the row in words, remote, local or off, and there is no ownslot alias to remember
          setSubagentModeFor(ctx, subagentModeFrom(lower, subagentMode));
          return;
        }
        if (which === "tattletale") {
          if (!tail) {
            ctx.ui.notify(`slice-of-pi: tattletale is ${tattleMode} — ${tattleWhy(tattleMode)}`, "info");
            return;
          }
          if (lower === "off" || lower === "all" || lower === "leased") {
            setTattleFor(ctx, lower);
            return;
          }
          ctx.ui.notify(`slice-of-pi: /lease tattletale takes off | all | leased — got "${tail}"`, "error");
          return;
        }
        if (which === "thinking" || which === "thinkingcap") {
          setThinkingCapFor(ctx, tail);
          return;
        }
        if (which === "subagent_provider" || which === "subagentprovider") {
          if (!tail) {
            ctx.ui.notify(`slice-of-pi: subagent provider is ${providerName}. available: ${providerList.join(", ")}`, "info");
            return;
          }
          setProviderFor(ctx, tail);
          return;
        }
        if (which === "autolease") {
          if (lower === "status") {
            const autoCell = autoRelease ? `ON — a lease unused for ${minsOf(leaseIdleMs)} is released, then re-claimed on next use` : "OFF — held until released";
            let claimCell = "no claim held";
            if (heldKey) {
              if (leaseExpired) claimCell = `${displayKey(heldKey)} (currently idle-released)`;
              else claimCell = `${displayKey(heldKey)} (claimed, last use ${minsOf(Math.max(0, Date.now() - lastLeaseUseAt))} ago)`;
            }
            ctx.ui.notify(`slice-of-pi: auto-release ${autoCell} \u00b7 ${claimCell}`, "info");
          } else if (/^[0-9]+(\.[0-9]+)?$/.test(lower)) {
            // a bare number sets the interval, which is the thing people actually want
            setLeaseIdleFor(ctx, Number(lower));
          } else if (lower && lower !== "on" && lower !== "off") {
            ctx.ui.notify(`slice-of-pi: /lease autolease takes on|off|minutes, minutes snap to ${LEASE_IDLE_CHOICES_MIN.join("|")} — got "${tail}"`, "error");
          } else {
            setAutoReleaseFor(ctx, nextFlag(lower, autoRelease));
          }
          return;
        }
        if (which === "queue") {
          if (!tail) {
            ctx.ui.notify(`slice-of-pi: ${queueSummary()}`, "info");
            return;
          }
          if (lower === "clear") {
            queue.length = 0;
            renderWidget();
            ctx.ui.notify("slice-of-pi: queue cleared", "info");
            return;
          }
          if (queue.length >= QUEUE_CAP) {
            ctx.ui.notify(`slice-of-pi: queue holds ${QUEUE_CAP} tasks, /lease queue clear empties it`, "error");
            return;
          }
          const item = { id: ++queueSeq, task: tail, cls: classifyTaskText(tail), cwd: ctx.cwd, addedAt: Date.now(), status: "queued" as const };
          queue.push(item);
          renderWidget();
          void pumpQueue();
          ctx.ui.notify(`slice-of-pi: queued #${item.id} as ${item.cls}, it starts on its own when a slot is free`, "info");
          return;
        }
        if (which === "dispatch") {
          if (!tail) {
            ctx.ui.notify("usage: /lease dispatch <task>", "info");
            return;
          }
          await dispatchSubagent(ctx, tail);
          return;
        }
        if (which === "children") {
          if (lower.startsWith("kill")) {
            // the numbers are the ones the children view shows, oldest first
            const jobs = [...childJobs.values()].sort((a, b) => a.startedAt - b.startedAt);
            const n = Number(lower.slice(4).trim());
            const job = jobs[n - 1];
            if (!job) {
              ctx.ui.notify("usage: /lease children kill <#>, the numbers the children view shows", "info");
              return;
            }
            if (killChildJob(job)) ctx.ui.notify(`slice-of-pi: SIGTERM sent to child #${n} ${job.id}`, "info");
            else ctx.ui.notify(`slice-of-pi: child #${n} ${job.id} is not running`, "info");
            return;
          }
          toggleChildView(ctx);
          return;
        }
        if (which === "status") {
          leaseStatus(ctx);
          return;
        }
        ctx.ui.notify(`slice-of-pi: /lease takes set_lease | subagents | tattletale | autolease | queue | dispatch | children | status — got "${head}"`, "error");
        return;
      }

      if (ctx.mode !== "tui" || typeof ctx.ui.custom !== "function") {
        ctx.ui.notify(
          "slice-of-pi: the menu needs TUI mode. In scripts use: /lease set_lease [on|off|<provider/model>] · /lease subagents [local|remote] · /lease tattletale [off|all|leased] · /lease autolease [on|off|minutes] · /lease dispatch <task> · /lease status",
          "error",
        );
        return;
      }
      const key = ctx.model ? displayKey(modelKey(ctx.model)) : "no model";
      const leaseable = leaseScope(ctx.model).ok;
      const leaseValue = leasingEnabled ? "enabled" : "disabled";
      await ctx.ui.custom((tui, theme, _kb, done) => {
        // a model this session cannot reach on the local network is not claimable, so the row reads dim not available and carries no values at all
        const leaseItem: SettingItem = leaseable
          ? { id: "lease", label: `Lease model · ${key}`, currentValue: leaseValue, values: ["enabled", "disabled"] }
          : {
              id: "lease",
              label: `Lease model · ${key}`,
              // muted value, no values to press, and no explanation, the row says not available and that is the whole message
              // the rule and the reason live in the README and in /rank, not as a paragraph in the menu
              currentValue: theme.fg("dim", NOT_AVAILABLE),
              values: [],
            };
        const items: SettingItem[] = [leaseItem,
          {
            id: "subagents",
            label: "Subagents domain:",
            currentValue: subagentMode,
            values: ["remote", "local", "off"],
          },
          {
            id: "subagent_provider",
            label: "Subagent provider:",
            currentValue: providerName,
            values: providerList,
          },
          {
            id: "thinking",
            label: "Subagent thinking:",
            currentValue: thinkingCap,
            values: CAP_ANSWERS,
          },
          { id: "tattletale", label: "Tattletale reporting:", currentValue: tattleMode, values: ["all", "leased", "off"] },
          { id: "autolease", label: "Lease idle policy:", currentValue: autoRelease ? "timeout" : "retain", values: ["timeout", "retain"] },
          {
            id: "idle",
            label: "Lease idle timeout:",
            currentValue: `${snapLeaseIdleMin(leaseIdleMs / 60_000)} min`,
            values: LEASE_IDLE_CHOICES_MIN.map((m) => `${m} min`),
          },
        ];
        const container = new Container();
        container.addChild(
          new (class {
            render(_width: number) {
              // one line, SettingsList already prints the key hints, and /lease status plus /rank carry the detail when it is wanted
              return [theme.fg("accent", theme.bold(`${PKG_ID} · ${leaseText()}`)), ""];
            }
            invalidate() {}
          })(),
        );
        const settingsList = new SettingsList(
          items,
          Math.min(items.length, 10),
          getSettingsListTheme(),
          async (id: string, newValue: string) => {
            if (id === "lease") {
              // the lease row spells its values enabled and disabled, the flag rows spell them on and off
              const on = newValue === "enabled";
              // unreachable from here, the row has no values, so this cannot fire
              if (!leaseable) return;
              const r = await setLeaseFor(ctx, on);
              if (!r.ok) {
                // refused because the holder is elsewhere or no model is set, flip the row back
                const item = items.find((i) => i.id === "lease");
                if (item) item.currentValue = r.code === "off-network" ? theme.fg("dim", NOT_AVAILABLE) : "disabled";
              }
            } else if (id === "subagents") {
              setSubagentModeFor(ctx, newValue as SubagentMode);
            } else if (id === "subagent_provider") {
              setProviderFor(ctx, newValue);
            } else if (id === "thinking") {
              setThinkingCapFor(ctx, newValue);
            } else if (id === "tattletale") {
              setTattleFor(ctx, newValue as TattleMode);
            } else if (id === "autolease") {
              setAutoReleaseFor(ctx, newValue === "timeout");
            } else if (id === "idle") {
              setLeaseIdleFor(ctx, Number(newValue.replace(/[^0-9.]/g, "")));
            }
            tui.requestRender();
          },
          () => done(undefined),
        );
        container.addChild(settingsList);
        return {
          capturesViewportInput: settingsList.capturesViewportInput,
          render(width: number) {
            return container.render(width);
          },
          invalidate() {
            container.invalidate();
          },
          handleInput(data: string) {
            settingsList.handleInput?.(data);
            tui.requestRender();
          },
        };
      });
      renderWidget();
    },
  });

  // the view is a key away and shares one toggle with /lease children
  // alt+s is the default since ctrl+shift+s is eaten by most terminals before pi sees it, and the file or env may name another
  // the guard keeps a pi that predates the shortcut API loading the rest of the extension
  if (typeof pi.registerShortcut === "function") {
    pi.registerShortcut(cfg.childShortcut as Parameters<typeof pi.registerShortcut>[0], {
      description: "Open the selected provider's subagent monitor, ours when native is selected",
      handler: (ctx) => {
        if (openProviderMonitor()) return;
        toggleChildView(ctx);
      },
    });
  }

  // one place that reports every flag and the claim, so there is no per-flag status command to remember
  function leaseStatus(ctx: ExtensionCommandContext): void {
    let claim = "nothing claimed";
    if (heldKey) {
      const holders = holdersOf(heldKey);
      if (leaseExpired) claim = `${displayKey(heldKey)} idle-released \u00b7 lent to others`;
      else claim = `${displayKey(heldKey)} claimed${holders.length ? ` (+${holders.map((r) => peerTag(r)).join("; ")})` : ""}`;
    }
    const bestCell = lastRank?.best ? rankLine(lastRank.best) : "none";
    const rank = lastRank ? `ranked ${clockOf(lastRank.at)} (${lastRank.trigger}) — best free ${bestCell}` : "not ranked yet";
    ctx.ui.notify(
      [
        `${PKG_ID} v${PKG_VERSION} · announce :${myPort ?? "NOT BOUND"} · ${peers.size} peer session(s) seen`,
        `${leaseText()}${heldKey ? ` — ${claim}` : ""}`,
        `auto-release: ${autoRelease ? `on · ${minsOf(leaseIdleMs)} idle` : "off"}`,
        `queue: ${queueLine()}`,
        ...(tattled.size
          ? [`tattletale: ${[...tattled.keys()].map((k) => tattleLabel(k)).join(", ")} serving a client without slice-of-pi`]
          : []),
        `${subagentText()} — ${subagentWhy()}`,
        ...(parked
          ? [
              `parked on ${displayKey(parked.key)} — held by ${parked.tag}, moves when a box frees`,
            ]
          : []),
        rank,
      ].join("\n"),
      "info",
    );
  }

  // human-side dispatch uses the same selection logic and child bookkeeping as the fleet_subagent tool
  // so a /lease dispatch is a real subagent, counted in the widget, attributed to us, and use of a lease on that box
  async function dispatchSubagent(ctx: ExtensionCommandContext, task: string): Promise<void> {
    const cls = classifyTaskText(task);
    const { model, ranked, chosen } = pickIdleSlot(undefined, cls);
    if (!model) {
      ctx.ui.notify(["slice-of-pi: no fleet slot is idle and unclaimed:", ...ranked.slice(0, 6).map((r) => `  ${rankLine(r)}`)].join("\n"), "error");
      return;
    }
    renderWidget();
    const childSid = `${selfRecord().sessionId}-child-${Date.now().toString(36)}-${childKeys.size + 1}`;
    ctx.ui.notify(`slice-of-pi: subagent starting on ${model.provider}/${model.id} (class ${cls}, score ${chosen?.score ?? "?"})…`, "info");
    try {
      const { job, done } = startChild(model, task, ctx.cwd, cls, childSid);
      const r = await waitOrRelease(done, job, childWaitMs());
      if (r.gaveUp) {
        ctx.ui.notify(`slice-of-pi: the child on ${model.provider}/${model.id} is still running after ${minsOf(childWaitMs())}, it reports itself when it finishes`, "info");
        return;
      }
      pi.sendMessage({
        customType: "subagent-result",
        content: `[subagent ${model.provider}/${model.id} exit=${r.code ?? "ended"} · task class ${cls} · score ${chosen?.score ?? "?"}]

${r.text}`,
        display: true,
      });
    } catch (e) {
      ctx.ui.notify(`slice-of-pi: subagent failed: ${(e as Error).message}`, "error");
    } finally {
      // a child that is still running keeps its registration, its close handler frees it
      if (!childJobs.get(childSid)?.detached) childKeys.delete(childSid);
      renderWidget();
    }
  }

  // durable history blocks need an entry renderer, guard it the way the footer guards setStatus
  if (typeof pi.registerEntryRenderer === "function") {
    pi.registerEntryRenderer(entryType("bench"), (entry, _options, theme) => {
      const data = entry.data as { at: number; name: string; suite: string; summary: string } | undefined;
      if (!data?.summary) return undefined;
      const when = new Date(data.at ?? 0).toISOString().slice(0, 16).replace("T", " ");
      return new Text(`${theme.fg("accent", "bench")} ${theme.fg("dim", `v${data.suite} \u00b7 ${when}`)}\n${data.summary}`, 1, 0);
    });
  }

  pi.registerCommand("bench", {
    description: "Benchmark the current model, or one named, on speed and quality, human triggered only, runs in the background, results persist in history. Usage: /bench [model] [--sample]",
    handler: async (args, ctx) => {
      ctxRef = ctx;
      if (benchRunning) {
        ctx.ui.notify("bench already running, the footer tracks it", "warning");
        return;
      }
      const rest = args.trim().replace(/(?:^|\s)--sample(?=\s|$)/, "").trim();
      const model = rest ? resolveModelRef(rest, ctx) ?? ctx.model : ctx.model;
      if (!model) {
        ctx.ui.notify("bench: no model selected", "warning");
        return;
      }
      // detached on purpose, an awaited minutes-long run would hold the command context and freeze the session
      const wantSample = /(?:^|\s)--sample(?=\s|$)/.test(args.trim());
      void runBench(ctx, model, wantSample).catch(() => undefined);
    },
  });

  pi.registerCommand("models", {
    description: "Pick a fleet model — claimed elsewhere is red and cannot be selected. Or name one: /models <provider/model>",
    handler: async (args, ctx) => {
      ctxRef = ctx;
      // the named form selects directly with no picker
      // a model another session holds is refused with the holder named, and taking it over is /lease set_lease with a name
      if (args.trim()) {
        const target = resolveModelRef(args.trim(), ctx);
        if (!target) {
          ctx.ui.notify(`slice-of-pi: no model named "${args.trim()}" (/rank prints the names)`, "error");
          return;
        }
        const key = modelKey(target);
        const other = leasedByOther(key);
        if (other) {
          ctx.ui.notify(`${displayKey(key)} is claimed by ${peerTag(other)} \u2014 take it with /lease set_lease ${args.trim()}`, "error");
          return;
        }
        if (key === (ctx.model ? modelKey(ctx.model) : "")) {
          ctx.ui.notify(`${displayKey(key)} is already active`, "info");
          return;
        }
        reverting = true;
        try {
          await pi.setModel(target);
        } finally {
          reverting = false;
        }
        if (leasingEnabled) {
          heldKey = key;
          heldProvider = target.provider;
          heldModelId = target.id;
          noteLeaseUse();
          ctx.ui.notify(`slice-of-pi: claim moved to ${displayKey(key)}`, "info");
        }
        renderWidget();
        return;
      }
      const scoped = ctx.scopedModels?.length ? (ctx.scopedModels as any[]).map((s) => s.model) : ctx.modelRegistry.getAll();
      const theme = ctx.ui.theme as { fg(tone: string, text: string): string };
      const cur = ctx.model ? modelKey(ctx.model) : "";
      // LAN and tailnet twins of one server collapse to a single entry, the representative address we poll successfully, LAN first
      // cloud providers are never deduped, only our own boxes
      const reps = new Set(dedupeFleet(scoped.filter((m: any) => isFleetHost(m.baseUrl))));
      // four cells every row has, the label a human reads, the box it lives on, how we reach it, the room it runs,
      // then what that box is doing. The reach says VPN only once, since reaching it that way is also why it cannot be leased.
      const rows: { m: any; cells: string[]; state: string; tone: string; whole: string; flags: string }[] = [];
      for (const m of scoped) {
        const fleet = isFleetHost(m.baseUrl);
        if (fleet && !reps.has(m)) continue; // twin folded into the representative
        const key = modelKey(m);
        const other = leasedByOther(key);
        const slot = slots.get(identityOf(m.provider));
        let reach = "";
        if (fleet) {
          try {
            reach = hostKind(new URL(m.baseUrl ?? "").hostname);
          } catch {
            /* an address we cannot read leaves the reach cell empty */
          }
          if (slot?.kind === "tailnet") reach = "vpn only";
        }
        const mine = leasingEnabled && heldKey === key;
        let state = "";
        let tone = "dim";
        if (slot?.state === "busy") {
          state = `busy ${slot.busy}/${slot.slots}`;
          tone = "warning";
        } else if (slot?.state === "idle") {
          state = "idle";
          tone = "success";
        } else if (slot && slot.state !== "external") {
          state = slot.state;
        }
        // ⚑ says a box is leased by anyone, ◀ says this is the model you stand on. Who holds a foreign
        // claim is a detail for the refusal and for /rank, so no holder tag reaches a row.
        const flags = `${other || mine ? " \u2691" : ""}${key === cur ? " \u25c0" : ""}`;
        // a red row and a green row are how a claim reads at a glance, so the whole row keeps its colour
        let whole = "";
        if (other) whole = "error";
        else if (mine) whole = "success";
        rows.push({
          m,
          cells: [m.name || m.id, m.provider, reach, fleet && slot?.nCtx ? kOf(slot.nCtx) : ""],
          state,
          tone,
          whole,
          flags,
        });
      }
      // pad every cell to the widest in its column, so each row's state starts at the same place
      const w = [0, 1, 2, 3].map((i) => Math.max(1, ...rows.map((r) => visibleWidth(r.cells[i] ?? ""))));
      const pad = (s: string, i: number) => s + " ".repeat(Math.max(0, w[i] - visibleWidth(s)));
      const items: string[] = rows.map((r) => {
        const cells = r.cells.map((c, i) => pad(c, i)).join("  ");
        if (r.whole) return theme.fg(r.whole, `${cells}${r.state ? `  ${r.state}` : ""}${r.flags}`);
        const cols = `${pad(r.cells[0], 0)}  ${theme.fg("dim", pad(r.cells[1], 1))}  ${theme.fg("dim", pad(r.cells[2], 2))}  ${theme.fg("dim", pad(r.cells[3], 3))}`;
        const tail = r.state || r.flags ? `  ${theme.fg(r.tone, `${r.state}${r.flags}`)}` : "";
        return tail ? `${cols}${tail}` : cols.trimEnd(); // a cloud row has no state, so it ends where its cells do
      });
      const picked: any[] = rows.map((r) => r.m);
      const choice = await ctx.ui.select("Models (red is claimed by another session, ⚑ any lease, ◀ where you are)", items);
      if (choice === undefined) return;
      const m = picked[items.indexOf(choice)];
      if (!m) return;
      const key = modelKey(m);
      const other = leasedByOther(key);
      if (other) {
        ctx.ui.notify(`${displayKey(key)} is claimed by ${peerTag(other)}`, "error");
        return;
      }
      // twins share one lease key, so if we claim this box by either address, picking the representative keeps our canonical heldKey untouched
      if (key === cur) {
        ctx.ui.notify(`${displayKey(key)} is already active`, "info");
        return;
      }
      reverting = true;
      try {
        await pi.setModel(m);
      } finally {
        reverting = false;
      }
      if (leasingEnabled) {
        const moved = moveClaimWithSession(m);
        if (moved.moved) ctx.ui.notify(`slice-of-pi: claim moved to ${displayKey(key)}`, "info");
        else if (moved.dropped) ctx.ui.notify(`slice-of-pi: lease released, ${displayKey(key)} is not claimable from here`, "info");
      }
      renderWidget();
    },
  });

  // /rank is the fleet view, one row per physical server, who claims what, and the candidates scored for the task
  // ranking also happens on its own at session start and whenever a server comes back online
  pi.registerCommand("rank", {
    description: "Fleet view + ranking: servers, slot state, claims, and candidates scored for the task. Usage: /rank [task text] [reasoning|code|research|writing|light]",
    handler: async (args, ctx) => {
      ctxRef = ctx;
      let text = args.trim();
      let cls: TaskClass | undefined;
      const m = text.match(/\b(reasoning|code|research|writing|light)\b\s*$/i);
      if (m) {
        cls = m[1].toLowerCase() as TaskClass;
        text = text.slice(0, m.index).trim();
      }
      const klass = cls ?? classifyTaskText(text || "general task");
      await tick();
      const lines: string[] = [
        `fleet view (announce :${myPort ?? "none"}, ${discovered.length} host(s) discovered, ${slots.size} server(s) from live fingerprints)`,
      ];
      for (const [id, st] of [...slots.entries()].sort((x, y) => x[1].provider.localeCompare(y[1].provider))) {
        const cell = st.busy !== null && st.slots !== null ? `${st.busy}/${st.slots}` : "-";
        const speed = st.prefillTps ? `${Math.round(st.prefillTps)} tok/s` : "";
        // every models.json address that the live fingerprint says is this server
        const addrs = [...idByProvider.entries()]
          .filter(([, sid]) => sid === id)
          .map(([prov]) => {
            const mm = ctxRef?.modelRegistry.getAll().find((x) => x.provider === prov);
            return `${prov}·${hostKind(safeHost(mm?.baseUrl))}`;
          })
          .sort((a, b) => a.localeCompare(b));
        const cap = ctxLabel(st.nCtx);
        lines.push(
          `  ${st.provider.padEnd(22)} ${st.state.padEnd(11)} ${String(cell).padEnd(6)} ${cap.padEnd(9)} ${speed.padEnd(11)} ${st.error || st.url}`,
        );
        if (st.kind && st.kind !== "loopback" && st.kind !== "lan") {
          lines.push(`  ${"".padEnd(22)} ${st.kind} only \u2014 not leasable`);
        }
        if (addrs.length > 1) lines.push(`  ${"".padEnd(22)} addresses folded into one slot: ${addrs.join(" + ")}`);
      }
      const claims = [...peers.values()].filter((r) => claimOf(r));
      lines.push(claims.length ? `claims (${claims.length}):` : "claims: none");
      for (const r of claims) lines.push(`  ${displayClaim(r)}  ←  ${peerTag(r)}`);
      if (leasingEnabled && heldKey) lines.push(leaseExpired ? `  you idle-released ${displayKey(heldKey)} (free until you use it again)` : `  you claim ${displayKey(heldKey)}`);
      lines.push("");
      lines.push(`ranking${text ? ` for "${text}"` : ""} \u2192 task class "${klass}":`);
      lines.push(...rankSection(klass, 12, true));
      // where this conversation would land if it had to move, by eviction or a manual /models move, ranked by fit of capacity, sameness and quality
      // availability is the gate, so an idle weaker box outranks a busy perfect one
      const fitRanked = rankForFit(buildCandidates(false, false), "code");
      lines.push("best fit for THIS conversation to live on (fit = capacity + sameness + quality; idle before busy):");
      lines.push(...rankTable(fitRanked, 8, true).map((l) => `  ${l}`));
      lastRank = { at: Date.now(), trigger: text ? `"/rank ${text}"` : "/rank", klass, best: rankCandidates(buildCandidates(true), klass)[0] };
      ctx.ui.notify(lines.join("\n"), "info");
    },
  });

  // DELEGATION DOCTRINE IN THE PROMPT
  // pi exposes systemPromptOptions as mutable prompt sections on before_agent_start, and sections are
  // replaced independently, so this rides every turn without touching the transcript or the user's prompt
  pi.on("before_agent_start", async (event: any, ctx) => {
    ctxRef = ctx;
    const opts = event?.systemPromptOptions;
    // a forced prompt belongs to whoever set it, and sections are not what it is made of
    if (!opts || typeof opts !== "object" || opts.forceSystemPrompt) return;
    try {
      const block = doctrineText();
      if (!block) return;
      if (opts.sections && typeof opts.sections === "object") opts.sections.fleet = block;
      // the rule also sits with the tool rules, where a model looks when it is deciding what to call
      if (opts.toolGuidelines && typeof opts.toolGuidelines === "object") {
        opts.toolGuidelines.fleet_subagent = ["Default to fleet_subagent for self-contained work while the fleet has an idle slot, and dispatch independent steps together in one turn rather than doing them locally."];
      }
    } catch {
      /* prompt shaping is advisory, it must never break a turn */
    }
  });

  // LIFECYCLE

  pi.on("session_start", async (_event, ctx) => {
    ctxRef = ctx;
    // children outlive a reload, adopt the ones whose manifest names this session
    rediscoverChildren((msg, kind) => safeNotify(ctx, msg, kind));
    // sidecars of sessions that never came back are left behind by their owners, this session is the one that clears them
    pruneOrphanSessions();
    try {
      for (const e of ctx.sessionManager.getEntries() as any[]) {
        if (e?.type === "custom" && isEntryType(e?.customType, "lease")) {
          leasingEnabled = e?.data?.enabled === true;
          const stored = e?.data?.subagents;
          subagentMode = stored === "remote" || stored === "local" || stored === "off" ? stored : "off";
          if (stored === undefined && typeof e?.data?.ownSlot === "boolean") legacySubagents = true;
          const storedProvider = e?.data?.subagentProvider;
          if (typeof storedProvider === "string" && providerList.includes(storedProvider)) providerName = storedProvider;
          // an entry written before the cap existed keeps the config file's choice, and an env override outranks it
          const storedCap = envOf("THINKING_CAP") ?? e?.data?.subagentThinkingCap;
          if (storedCap !== undefined) thinkingCap = thinkingCapOf(storedCap);
          // sessions written before auto-release existed default to on
          autoRelease = e?.data?.autoRelease !== false;
          // an env override is tuning or test intent and outranks the persisted choice
          leaseIdleMs = envOf("LEASE_IDLE_MS")
            ? Number(envOf("LEASE_IDLE_MS"))
            : snapLeaseIdleMin(e?.data?.leaseIdleMin ?? cfg.leaseIdleMs / 60_000) * 60_000;
        }
      if (legacySubagents) {
        safeNotify(
          ctx,
          "slice-of-pi: subagents: off. The stored own-slot setting no longer exists and no new state means the same thing, choose remote or local in /lease.",
          "info",
        );
      }
      }
    } catch {
      /* best effort */
    }
    // armed optimistically on resume, enforceClaimScope drops it a tick later if this
    // model turns out not to be claimable, which gives identity and slots time to settle
    if (leasingEnabled && ctx.model) {
      heldKey = modelKey(ctx.model);
      heldProvider = ctx.model.provider;
      heldModelId = ctx.model.id;
    }
    applyToolLoadout();
    // like billion's stand-down notice: name what we found and where to pick it, one line, only when there is a choice
    if (foreignProviders.length) {
      ctx.ui.notify(`slice-of-pi: subagent providers found: ${providerList.join(", ")} \u00b7 pick in /lease, now ${providerName}`, "info");
    }
    if (envOf("SUBAGENT_PROVIDER")) {
      ctx.ui.notify(`slice-of-pi: the environment pins the runner to ${providerName}, /lease still saves the file but the environment wins`, "info");
    }
    await startServer();
    // turn one is served with polled state rather than an empty map, but a fleet that is down must not make session start crawl
    const grace = new Promise((r) => { const t = setTimeout(r, 1500); t.unref?.(); });
    await Promise.race([startLoop(), grace]);
    if (leasingEnabled && heldKey) ctx.ui.notify(`slice-of-pi: re-claiming ${displayKey(heldKey)} for this resumed session`, "info");
    pendingStartScopeCheck = true;
    renderWidget();
    await refreshRank("session start");
  });

  // our own generation in flight is the only honest evidence that a busy slot on our server is our own work
  // agent_settled rather than agent_end closes the run, so retries and queued follow-ups stay covered
  // ACTIVE_MAX_MS bounds it in case a settle is ever missed
  pi.on("agent_start", async () => {
    agentActive = true;
    agentActiveSince = Date.now();
    // a turn on the claimed box is use of it, and it is also what re-claims an idle-released lease since the poll sees the fresh stamp
    if (usingHeldKey()) noteLeaseUse();
  });
  pi.on("agent_settled", async () => {
    agentActive = false;
    agentActiveSince = 0;
    if (usingHeldKey()) noteLeaseUse();
    if (pendingEvict) {
      const wanted = pendingEvict;
      pendingEvict = undefined;
      const ctx = ctxRef;
      // the claim may have been released, or the user may have moved already
      const holder = ctx?.model && modelKey(ctx.model) === wanted.key ? leasedByOther(wanted.key) : undefined;
      if (holder) evictOrPark(wanted.key, holder);
    }
  });

  // progress inside a turn keeps the active stamp fresh, a long turn stays attributable and a missed
  // settle still expires once the events stop
  pi.on("tool_call", () => {
    if (agentActive) agentActiveSince = Date.now();
  });
  pi.on("message_end", () => {
    if (agentActive) agentActiveSince = Date.now();
  });

  pi.on("session_shutdown", async (event) => {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = undefined;
    leasingEnabled = false;
    heldKey = undefined;
    heldProvider = undefined;
    heldModelId = undefined;
    agentActive = false;
    leaseExpired = false;
    childKeys.clear();
    // peers poll /lease over keep-alive connections, so close alone waits for those sockets to idle out and holds the port
    // dropping them makes this session's claim disappear at once and frees the port for the next session here
    // children are not killed, since SIGKILL mid-request corrupts KV cache state on a shared box
    // a quit leaves nobody to read a result, so each child is asked to exit through its stdin, and reload, new or resume keep them running
    // pi exits the process after shutdown, so an unref'd backstop timer would die with it, one detached helper delivers the delayed signal for every pid we no longer hold a timer for
    if (event.reason === "quit") {
      const pids: number[] = [];
      for (const entry of childProcs.values()) {
        closeChildProc(entry.proc, false);
        if (entry.proc.pid) pids.push(entry.proc.pid);
      }
      for (const j of childJobs.values()) {
        if (j.rediscovered && j.status === "running" && j.pid && childAlive(j.pid)) pids.push(j.pid);
      }
      if (pids.length) {
        try {
          spawn("sh", ["-c", `sleep 8; kill -TERM ${pids.join(" ")} 2>/dev/null`], { stdio: "ignore" }).unref();
        } catch {
          // no helper could start, so signal now rather than never
          for (const pid of pids) {
            try {
              process.kill(pid, "SIGTERM");
            } catch {
              // already gone
            }
          }
        }
      }
    }
    const srv = server;
    server = undefined;
    if (srv) {
      try {
        srv.closeAllConnections?.();
      } catch {
        /* nothing to drop */
      }
      srv.close();
    }
  });

  // A parked session never sends its own prompts, there is no flag to release them, the park is
  // itself the answer. It says so at the moment the human would otherwise wonder. Slash commands
  // still pass, including the built-in ones, so /models, /rank, /lease and /compact all work while
  // parked, and extension injected messages pass since those are ours to route.
  pi.on("input", async (event: any, ctx) => {
    if (!parked) return { action: "continue" };
    const text = String(event?.text ?? "");
    if (event?.source === "extension") return { action: "continue" };
    if (!text.trim() && !event?.images?.length) return { action: "continue" };
    if (text.startsWith("/")) return { action: "continue" };
    ctx.ui.notify(
      `slice-of-pi: prompt held back, ${parked.tag} holds ${displayKey(parked.key)} and this session has no box of its own, so nothing was sent. Nothing is sent while parked, /models picks a box and /rank shows who holds what`,
      "warning",
    );
    return { action: "handled" };
  });

  pi.on("model_select", async (event, ctx) => {
    ctxRef = ctx;
    const key = modelKey(event.model);
    if (leasedByOther(key)) {
      await bounce(event.model, (event as { previousModel?: typeof event.model }).previousModel);
      return;
    }
    // a switch does not cancel an in-flight request, the old server keeps generating whoever asked for the
    // move, so its key stays attributed to us until that server reads quiet, see drainKey. The live capture
    // proved the miss: our own picker and take paths run under reverting, and gating drain on it leaked the
    // orphan, while a turn flag or a busy sample misses requests that start and finish between polls
    const prev = (event as { previousModel?: typeof event.model }).previousModel;
    if (prev && isFleetHost(prev.baseUrl)) {
      const prevKey = modelKey(prev);
      if (prevKey !== key) {
        drainKey = prevKey;
        drainUntil = Date.now() + DRAIN_MAX_MS;
      }
    }
    // our own moves carry the lease with them, see moveClaimWithSession
    if (leasingEnabled && !reverting) {
      const moved = moveClaimWithSession(event.model);
      if (moved.moved) ctx.ui.notify(`slice-of-pi: claim moved to ${displayKey(key)}`, "info");
      else if (moved.dropped) ctx.ui.notify(`slice-of-pi: lease released, ${displayKey(key)} is not claimable from here`, "info");
    }
    // moving back onto a key we idle-released is a deliberate return, so stamp the use and take it back instead of waiting for the poll
    if (leasingEnabled && heldKey === key && leaseExpired && !reverting) {
      noteLeaseUse();
      reclaimLease();
    }
  });
}

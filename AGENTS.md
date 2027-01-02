# Agent Instructions

Guidance for agents working here. `CLAUDE.md` and `GEMINI.md` are symlinks, so edit this file. Add a rule
only when it is genuinely required to work on slice-of-pi. Shipping detail lives in `README.md` and in the
release workflow itself.

## General

slice-of-pi is a pi plugin for a tailscale cluster of llama.cpp boxes, published on npm as
`pi-slice-of-pi`. Fully peer-to-peer, every session serves its own `GET /lease` and polls its peers, so there
is no central server, no registry and nothing to deploy. TypeScript through jiti, zero runtime dependencies.

## Legal

- Only human beings can be credited in commits, so no `Co-Developed-By` or `Co-Authored-By` naming a model.
  Assisted work uses `Assisted-by: LLM` and nothing more.
- Using AI to respond to human reviewers is prohibited.

## Permissions, hard rules

- No `git commit`, `tag`, `push`, `rebase`, `reset` or staging without an explicit yes in this conversation.
  Permission from an earlier turn does not carry over.
- An agent never commits, tags, pushes or publishes, the CI workflow does on a human dispatch. Prepare files
  and print commands.
- Nothing about our machines enters this tree, read the section below before writing any file here.
- Never kill, signal or restart a pi session or a llama.cpp server on any host. Those processes hold leases,
  in-flight generations and KV cache state that belong to the human's work.
- Never edit a live session's `models.json`, never deploy or activate config on a host, never repair a blocked
  test by touching a running system. Report the blocker with evidence.
- Installing on a host writes `~/.pi/agent/settings.json` and files under `~/.pi/agent`, which needs an
  explicit yes, and so does `npm publish`.

## Environment data never enters the tree, hard rules

Absolute, because this repository is published to GitHub and npm. Anything here is public forever and a leak
cannot be unstored, only rewritten.

- Nothing about our machines is written into this tree in code, tests, fixtures, docs, comments, commits or
  changelog entries. No box names, hostnames, tailscale names, ssh ports, account names, personal domains,
  absolute home paths, ip addresses, serial or machine ids, gpu hardware strings or model file names.
- No live output is ever saved into the tree. A `/lease`, `/rank`, `fleet_status`, `/props`, `/slots` or
  `GET /lease` reading, a `models.json` excerpt, a transcript, a log, a captured body or a diff of real state
  is evidence for the conversation and never a file. Quote it in the reply.
- Fixtures are invented rather than copied, `box_a`, `box_b`, `gpu-a`, `Model-Alpha`, `Gamma-Instruct`,
  `Delta-MoE`, addresses only from `192.168.99` for LAN, `100.99` for tailnet, and loopback. A fixture from a
  real box is a leak even when it looks redacted, since the shape of a real fleet is itself the data.
- No secrets in any form, tokens, api keys, authorization headers, TLS or ssh material, cookie values, live
  session ids, and nothing read out of `~/.pi/agent`.
- Quant and size tokens are GGUF vocabulary and appear only in `extension/scoring.ts` and `test/` where the
  scorer must recognise them. Prose never names a quant, a size or a model family.
- The gate is `node tools/leakcheck.mjs`, the last step of `npm test` and a step of the release workflow.
  Private machine names come from `local-terms.json`, gitignored, or `~/.config/slice-of-pi/leak-terms.json`,
  which never enters the repo, and both are exempt since naming what is banned is their job. A clone without a
  terms file gets generic rules only, so run the checker on a machine holding the terms before any push.
- Files matched by `git check-ignore` are exempt by decision, an ignored file cannot be committed and `files`
  in `package.json` is the real whitelist. The checker prints how many files it skipped. A capture in an
  ignored file is not caught, so scratch captures of live state live outside the tree.
- Never widen a rule, never add an exemption, never call a finding acceptable to pass the gate, the checker
  gains rules only. Report a finding with file and line and delete the data. If data is already in the tree,
  report it and stop, since scrubbing history rewrites commits and needs an explicit yes, and anything
  published is public and unrecoverable.

## Code guidelines

- Keep code flat, prefer early return and early continue.
- Comments are one line with no em dash, parentheses, semicolon or colon mid sentence. Keep a comment that
  carries a rule, an invariant or a reason, drop one that restates the code.
- Documentation follows the same style. Punctuation inside code spans and fenced blocks is program text and
  stays as it is.
- Never bundle `@earendil-works/pi-coding-agent` or `@earendil-works/pi-tui`, pi supplies them and a copy
  creates duplicate registries. `dependencies` stays empty so an offline install works.
- Background paths never throw. A stale ctx ends the loop through `stopLoop`, and every timer and socket we own
  is `unref`'d so the plugin cannot keep a one-shot `pi -p` alive.
- Fail open everywhere. An unreachable peer claims nothing, an unknown field is ignored, an address that cannot
  be fingerprinted keeps its provider name as identity.
- User-visible text is one terse line and always true. A greyed row says `not available` and nothing else, a
  VPN-only refusal is a note rather than an error, and a peer's raw fingerprint never reaches the screen.
- Before writing a helper, check whether it exists. `nextFlag`, `minsOf`, `displayKey`, `resolvePeerKey`,
  `claimOf` and `rankLine` cover the common shapes.
- Match established naming. Identity ids are `srv-<hash>`, lease keys are `<identity>/<model id>`, the address
  a poll answered through is the variant provider, the entry shown to the human is the canonical provider, and
  config keys are camelCase in `slice-of-pi.json`.
- Every behaviour change gains a case in the matching suite. Ten suites plus leakcheck are the gate.

## Invariants that must not break

- A holder is named by a short tag of its session id and never by its host, address, session name or working
  directory, since a peer may be working on something confidential. `label` and `cwd` are not published and
  `peerTag` is the only way a holder reaches a notice.
- A claim is a live announcement, not stored state, and it disappears at the next peer poll once the session is
  gone.

- A claim is honoured only when it can be attributed. With `fleetKey` set, in `slice-of-pi.json` or
  `SLICE_OF_PI_FLEET_KEY`, a claim carries an HMAC over the holder's own session id, claim key, last use
  and timestamp, and a claim that is unsigned, badly signed or contradicted by the fingerprint it
  publishes moves nothing. The signature covers the holder's timestamp, so a captured `/lease` body ages
  out within an hour instead of pinning a key. With no key the fleet trusts its whole network and
  `fleet_status` says so.
- Only loopback and LAN reachable machines can be leased. Cloud and tailnet-only boxes are refused with a note
  about scope, not a claim that the box is broken.
- The lease tracks the box the session stands on, so a model switch carries the claim to a box it may claim or
  releases it.
- Idle beats busy as a hard ordering rule for landing spots. Capacity is a preference and never a gate, since a
  conversation that would crowd its landing box is compacted for it.
- Dispatch ranks by performance for the task class plus locality. Eviction and migration rank by fit, which is
  window capacity, weight sameness and quality.
- An idle lease is released by the holder's poll timer and independently by every peer judging the published
  timestamp with skew removed, so an asleep, crashed or old-build holder blocks nobody. Apply skew only when
  both clocks are present and sane.
- Real use of a claimed box is our own turn or one of our children on it, never a foreign job, and using it
  again re-claims it.
- A leased box is never a dispatch target, not even this session's own. On a `--parallel 1` server our turn
  holds the only slot, so a child there queues behind us while we wait on it. An idle-released lease lends its
  box and may be tasked once lent.
- Eviction runs only in an interactive session and only when idle, picks the landing spot before it compacts,
  compacts only past 80% of that window, runs once per claim, and never quietly claims the model it lands on.
- Context size is pi's own usage math, `calculateContextTokens` over `getLastAssistantUsage`, and a newest entry of type
  compaction means nothing further to fit, so a session that was just compacted is never summarised twice.
- A fleet with no free box parks the session where it is, with no compaction, migration or claim, retries every
  poll, and moves when a box frees. Cloud and API models are never landing spots.
- Bench is evidence, never a task. `/bench` runs only in an interactive session against the current model or one named, over whichever address answers that box's polls, so a tailnet-only box benches too, and a live `/slots` read must find the target idle, the command returns at once and the suite works in the background, progress rides the footer under its own status key, and every finished run lands as a durable transcript entry that survives reload and scrollback, it is not a tool so no child can take it, and it never starts itself. Quality archives globally per model signature, which is the served weights' file name and type, never the path or box settings, so the same GGUF benched on any box folds into one archive. The archive keeps up to five runs newest first and scores their mean, so reruns average out suite noise, and a run that scored zero everywhere is recorded but never averaged. Scores count only while the suite major and minor match, a patch bump keeps an archive comparable, speed is per box and re-measured every run, and an unbenchmarked model falls to the inference prior rather than a gate. Prefill is the difference between two prompt sizes measured on one box, since a rate over one short prompt reports the fixed per-request cost rather than the hardware, and it is recorded with the token gap it was measured over so a low rate stays auditable. A pair that contradicts itself, an unchanged window or a window smaller than the tokens counted, records nothing rather than a guess, and the bench line says prefill is not available in that case. A speed record carries the suite version it was measured under, and prefill applies only while that matches the running suite, so the 0.1.0 figures, which held the short probe's floor, feed nothing after the bump to 0.2.0, while decode still applies across it because its probe kept the same method. Decode speed ranks relative to the fleet's fastest measured box, that box scores 10.0 and every other lands as a percentage of it, so a 3x gap moves the score instead of saturating; with no measurements anywhere the size-based estimate still rules.
- Nothing spawns on its own. The three spawn paths are `fleet_subagent`, `fleet_batch`, and `/lease dispatch`
  when a human types, and the queue self-starts queued work when a slot frees without ever inventing a task.
- A child outlives a reload. Every spawn writes a manifest beside its sidecar in scratch space, the owner
  session re-attaches only the manifests naming it, liveness is a pid check against procfs, and adopted
  children are polled until the last one ends. `k` in the children view and `/lease children kill <#>` send
  SIGTERM to a stuck child and nothing more. Pi ends an rpc child when its stdin closes, so EOF is the orderly
  exit we use, one SIGTERM after eight seconds is the backstop, a finished child is closed once its answer is
  read, and a quit closes every live child while a reload, new or resume leaves them running. A sidecar whose
  manifest is gone is pruned at startup, since adoption drops the manifest of any pid that died.
- A parked session never sends the human's prompts, there is no flag that releases the hold, the park is
  itself the answer. Slash commands always pass, and the departure memory is forgotten when the claim ends, so a
  later claim by the same session is judged afresh.
- Eviction detected mid-turn is deferred to `agent_settled`, which then chooses between moving and parking and
  must never drop it.
- A chosen provider's plugin keeps its own settings. We route to its runner and never edit, mirror or
  emulate its config from our plugin.
- Delegation is stated every turn and never enforced by refusing local work, since the cost is reasoning rather
  than tool calls. Do not reintroduce a bound on `bash` or `read`, it was measured and removed, a strong model
  delegated with zero refusals and a weak one answered 127000 characters out of recall.
- One fan-out call is cheaper than the local grind it replaces. A pick reserves its box until its child
  finishes, or a batch would stack children on one slot, and tasks past the free capacity are reported as not
  run rather than hidden.
- Where children may run is a human setting with three answers, `remote` other boxes only and the default,
  `local` this box only, `off` no delegation at all. No tool parameter opens it, and `off` answers both tools
  with one terse line so the work stays local.
- A child starts as a fresh pi and inherits no thinking level from us, so the level is chosen at dispatch
  from the class hint, bounded by the `/lease thinking` ceiling, then pulled down to what the target model
  actually supports. Only a downward walk is allowed, since pi's own clamp searches upward first and would
  hand a child a level above what was asked or above the ceiling. A registry entry with nothing to say about
  reasoning keeps the ask and lets pi decide, and an adopted child from an older build says nothing rather than
  guessing a level it never recorded.
- Dispatch is detached, the call returns a job id and the result arrives as a follow-up. Nothing kills a
  child mid-request, a wait that ends releases the call and leaves the child running, and a child on this
  session's own box is never waited for, since our turn holds the only slot there.
- One physical server is one identity, from live `GET /props` fingerprints plus the tailscale hostname
  contradiction guard, never from provider naming. LAN and tailnet twins fold into one entry, two processes on
  one box stay separate, and self-detection matches on session id because pids collide across hosts.

## Wire contract

`GET /lease` publishes `sessionId`, `v`, `pid`, `hostname`, `model`, `modelName`, `active`, `draining`,
`leasing`, `leasingFp`, `leasingName`, `leaseActiveAt`, `leaseIdleMs`, `leaseExpired`, `claimSig`,
`subagents`, `childSids`, `childKeys`, `ts` and
`port`.

- `draining` names the server an in-flight request outlived after a model switch, peers attribute it until the server reads idle.
- `childKeys` are the model keys this session's subagents generate against, so a peer attributes their traffic to the holder instead of tattling on it.
- Adding a field is minor, readers ignore what they do not know.
- Changing a field's meaning or the content-hash lease key derivation is major, since a peer that cannot resolve
  a key stops blocking that slot.
- Every session publishes its own build in `v`, which is how a mixed fleet is visible without a registry.
- The record carries no plugin name, so a rename is never a major release.

## Where things live

| Path | What |
|---|---|
| `extension/index.ts` | discovery, polling, lease state, guard, eviction, subagents, the queue, `/lease`, `/models`, `/rank`, the fleet tools, and the startup notice naming discovered subagent providers |
| `extension/scoring.ts` | pure logic, quant and size quality, perf by task class, locality, fingerprinting, union-find grouping, fit and dispatch ranking, peer claim judgement, the thinking ladder and the child level choice |
| `extension/bench.ts` | the benchmark suite with `SUITE_VERSION`, deterministic checkers, the sse timing parse and archive identity, pure |
| `extension/transcript.ts` | the children view, sidecar transcript parsing and body lines, pure |
| `tools/leakcheck.mjs` | the privacy gate, nothing about our machines may reach the published tree |
| `test/` | ten suites, `run.mjs` gives each a child process with a bounded timeout, `harness.mjs` holds only agreed helpers, and a suite reads this session's announce record only through `readLease(port)` there, so a wire change is one test edit |

## Commands

- `npm test` runs `test/run.mjs`, one child per suite so an open handle cannot hang the gate silently, then
  leakcheck. `npm pack --dry-run` prints the published file list.
- One suite is `node --experimental-strip-types test/score.test.mjs`, the rest are `bench`, `fit`, `park`, `identity`,
  `leaseidle`, `naming`, `providers`, `transcript` and `smoke` as plain `node test/smoke.mjs`.
- `timeout 240 pi -p "Reply with exactly: ok"` from a directory using this extension proves the real pi loader
  accepts the change.
- Config is `~/.pi/agent/slice-of-pi.json`, one spelling with no fallback, overridable by `SLICE_OF_PI_PORT`,
  `SLICE_OF_PI_POLL_MS`, `SLICE_OF_PI_BIN`, `SLICE_OF_PI_CHILD_WAIT_MS`, `SLICE_OF_PI_LEASE_IDLE_MS`,
  `SLICE_OF_PI_SUBAGENT_PROVIDER`, `SLICE_OF_PI_THINKING_CAP`, `SLICE_OF_PI_CHILD_SHORTCUT`,
  `SLICE_OF_PI_ALLOW_TAILNET_LEASE` and `SLICE_OF_PI_SUBAGENT_ALLOW`. The allowlist env reads `default` or a comma list of `provider/id`, and a
  suite pins it the way it pins `SLICE_OF_PI_FLEET_KEY`, since its mock fleet is not in a human's saved list.
  The allowlist gates dispatch only, never eviction, parking or a best-fit landing read.
  `/lease subagent_provider` writes `subagentProvider` back to that file read-modify-write, other keys
  untouched, and an env value beats it. `/lease thinking` writes `subagentThinkingCap` the same way, its
  answers are `any`, `session` or a level name, `any` is the default, and an answer pi cannot name falls
  back to `any` rather than reaching a spawn. A config number that is not a number falls back to its
  default rather than reaching a timer or a lease, and a `childShortcut` that is not a chord pi can name falls
  back to `alt+s` rather than binding nothing. `tattletale: false` silences the notice about clients hitting fleet servers without slice-of-pi. `SLICE_OF_PI_CHILD_WAIT_MS` is milliseconds and is what a
  test uses to watch a bounded wait release.
- Read-only live checks are always allowed. `curl http://127.0.0.1:8790/lease` returns this session's own
  announce record, ports `8790` and up hold the other sessions on the host, and `fleet_status` shows the fleet
  as this session sees it.

## Verification habits

Back every claim with evidence, the tests, a live `/lease` or `/props` read, the real `package.json`, or pi's
own source under `~/.npm-global/lib/node_modules/@earendil-works/pi-coding-agent`, and where there is no
evidence say so instead of asserting.

A suite that fakes peers pins `SLICE_OF_PI_FLEET_KEY` before importing the extension, since a real
`fleetKey` in the operator's own settings makes those mock claims look unattributable and the move or
release the suite waits for never happens.

Never stub the line under test. Two defects reached CI that way, a nested quote in a script a local simulation
had replaced with a stub, and bump arithmetic only a real run exposed. Extract the script or call path verbatim
from the file that ships it and run that.

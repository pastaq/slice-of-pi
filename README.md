# slice-of-pi

Pi plugin for a tailscale cluster of llama.cpp boxes. Fully peer-to-peer, every session announces
itself, there is nothing to deploy.

```bash
pi install npm:pi-slice-of-pi
```

- Holds an exclusive lease on the model your session uses. Peers see the claim and refuse that model.
- Tracks idle and busy slots across the tailnet by polling each llama.cpp provider's own `/slots`.
- Puts work on idle slots. `fleet_subagent` runs one step, `fleet_batch` fans out up to eight, and
  `/lease queue` runs work you wrote the moment a slot frees.

Discovery is `tailscale status --json`. Each session serves `GET /lease` on port 8790 upward and
polls every peer plus `127.0.0.1` every 5 seconds. No state is stored anywhere, a dead session
disappears at the next poll, and an unreachable peer claims nothing.

## Commands

`/lease` owns the flags and the queue, `/models` owns selection, `/rank` owns the fleet view.

| command | effect |
| --- | --- |
| `/lease` | settings list, space toggles, esc closes |
| `/lease set_lease on\|off` | claim or release this session's model |
| `/lease set_lease <provider/model>` | claim that model and move onto it, naming the session pushed off by tag |
| `/lease autolease on\|off\|5\|15\|30\|60` | idle-release policy, default on at 30 minutes |
| `/lease subagents remote\|local\|off` | where children may run, other boxes, this box only, or no delegation, default remote |
| `/lease subagent_provider [name]` | which runner children go through, `slice-of-pi` native or a discovered provider, bare shows the list, the Subagent provider row cycles it, the choice is stored in the config file, another session names the providers it found at startup, a run through `pi-subagents` also shows in their own fleet view |
| `/lease queue <task>` | queue your own work, `queue` lists, `queue clear` empties, 20 items and 2 running |
| `/lease dispatch <task>` | run one task on the best idle unclaimed slot |
| `/lease children` | the inspector for this session's subagents, `childShortcut` opens it when the native runner is selected, up and down pick a child, K and J scroll, Enter switches to the raw tail, s steers, i aborts, k kills, `children kill <#>` kills by the number the view shows |
| `/lease status` | every flag, the claim, and the last ranking |
| `/models`, `/models <provider/model>` | picker, or select without the picker |
| `/rank [task text]` | one row per physical server with slots, context window, measured throughput, lease scope and claims, then candidates ranked for a subagent and for this conversation |

The tools the model sees are `fleet_subagent` for one step, `fleet_batch` for 1 to 8 independent tasks
in one call, `fleet_steer` to correct a running child, `fleet_status` for what is free right now, and
`fleet_results` for the children in flight.

## Behaviour worth knowing

**A leased box is never a dispatch target**, not by another session and not by the session holding it.
A llama.cpp server that serves one request at a time holds that slot for the owning turn, so a child
placed there would wait behind the turn that spawned it while that turn waits on the child. The rule holds
at any slot count, since a lease means the machine is spoken for.

**A lease needs loopback or LAN reachability.** A box reachable only over the tailnet cannot be
leased, since that would let a remote session push people off a machine they are using on their own
network and keep blocking it after its own VPN drops. `/lease` refuses with a note rather than an
error, selection stays available, and `allowTailnetLeases: true` overrides it.

**An idle lease releases itself.** Default on at 30 minutes, choices 5, 15, 30 and 60. The holder's
poll timer releases it and every peer also judges the published timestamp on its own clock, so an
asleep or crashed holder blocks nobody. A released lease lends its box, and using the model again
re-claims it.

**The lease follows the box you stand on.** Switching models off a claimed box releases it.

**If another session claims the model you are talking on, the conversation moves.** The landing spot
is picked before anything is compacted, idle always beats busy, and compaction runs only when the
conversation would fill more than 80 percent of that window. With no free box the session parks, your
prompts are held with a note, slash commands still pass, and it moves as soon as a slot frees.

The line above the editor carries the same state:

```
⛁ fleet: 3/5 idle · slot: idle · ⚑ holding gpu1 · expiration: 30 min · subagents: remote · announce:8790
```

`slot:` is the box this conversation runs on and it is live rather than poll-stale, because the session's
own turn or one of its children on that server reads busy at once.

The widget keeps only the fleet line, since per-child detail lives in the viewer. While children run the
status bar gains the running count and the chord that opens the view:

```
subagents 2 running · view alt+s
```

## Delegation

Every turn carries a live `fleet` section in the system prompt, built from current slot state, so it
can never advertise a box that is busy. It names the idle boxes, states where children may run, and says
what belongs on a slot. The argument is economics, a local read costs nothing while a child costs a whole
model run, so the steps that have to think go out and free local I/O stays local. One fan-out
call is cheaper than the local grind it replaces, which is why `fleet_batch` exists. A dispatch is detached,
the call returns a job id, your turn keeps running, and the finished child reports itself as a follow-up.

A child's work is watchable while it runs. Every child keeps a session sidecar in scratch space under the
system temp dir, the status bar names the running count and the chord that opens the view, and `/lease children` opens a framed two-pane panel, centred over the editor with the
key legend along the bottom, our roster of runs on the left and the output of the selected one on the right. Tool calls, results and text appear as each step finishes. up and down pick a
child, K and J scroll, PageUp and PageDown page, Home and End jump, Enter switches to the raw stdout tail,
s drafts a steering message with Tab choosing steer or follow-up, i asks the child to stop its turn, k sends
SIGTERM, esc closes. Steering and abort reach a child we spawned, since we hold its channel, and a child
adopted from an earlier session says so instead of pretending. The fleet_subagent and fleet_batch tool calls render the same window inline, so a running child's
progress is in the session without opening the view. Transcripts are pruned with the job history, and a child
whose sidecar is missing shows its stdout
tail instead. `/lease children kill <#>` does the same by the number the view shows, which is what a stuck
child needs. A child also outlives a reload. Every spawn leaves a small manifest in the same scratch dir, and
the session that spawned it re-attaches the survivors at startup, names them in one notice, and polls until
the last one ends. A child that had already finished is recovered from its own sidecar, so its answer arrives
as a follow-up instead of sitting unread in scratch space, and the process behind it gets the one SIGTERM
a normal finish sends so it cannot linger on its announce port holding a slot. Pi ends a child by closing
its stdin, so a finished child is closed as soon as its answer is read and quitting pi closes every live
child, while a reload leaves them running. A sidecar whose manifest is gone belongs to a session that never
came back and is cleared at startup.

A bound on local tool calls was implemented, measured, and removed. A capable model delegated on its
own with no refusals and did its cheap reads locally, a weak one answered a refusal by writing a very
long reply out of recall. Refusing free local work to buy GPU time is backwards.

## Config

`~/.pi/agent/slice-of-pi.json`, one spelling and no fallback.

```json
{ "fleetPortBase": 8790, "fleetPortSpan": 10, "pollMs": 5000, "leaseIdleMins": 30, "fleetProfiles": {} }
```

`fleetProfiles` pins per-box quality and throughput when the live read is not enough. `subagentProvider`
names the runner children go through, and `/lease subagent_provider` writes the choice back to this file,
so it survives a session. `childShortcut` names the chord that opens the children view, `alt+s` by default,
and a chord pi cannot name falls back to that default rather than binding nothing. Env overrides are
`SLICE_OF_PI_PORT`, `SLICE_OF_PI_POLL_MS`, `SLICE_OF_PI_BIN`, `SLICE_OF_PI_LEASE_IDLE_MS`,
`SLICE_OF_PI_SUBAGENT_PROVIDER`, `SLICE_OF_PI_CHILD_SHORTCUT` and `SLICE_OF_PI_ALLOW_TAILNET_LEASE`, and an
env value beats the file.

`GET /lease` is unauthenticated on the tailnet and publishes session id, version, pid, hostname, model and
claim. It is how claims resolve across different `models.json` views.

A session name and a working directory are never published and never printed, since a peer may be working
on something confidential. Every surface that reports a holder, the eviction notice, a claim refusal, the
status bar, `/lease status`, `/rank` and `fleet_status`, names it as a short tag of its session id, `peer 3f9a`,
and a peer's raw fingerprint is never printed either.

## Tests

`npm test` runs nine suites, each in its own child process with a bounded timeout, then the privacy
gate. Types are checked by `npm run typecheck`, which needs `npm i` for typescript and the peer
declarations, so it is a step of the release workflow rather than part of `npm test`. One suite on its own:

```bash
node --experimental-strip-types test/fit.test.mjs
node test/smoke.mjs
```

The gate is `tools/leakcheck.mjs`. It fails the build on any real hostname, address outside loopback
and the two synthetic test ranges, model family name, home path or hardware string anywhere in this
tree, since the tree is published.

## Releases

A release is a manually run workflow dispatch. CI installs peers, runs the gate, bumps `package.json`,
writes the CHANGELOG entry from the commits in the range, publishes that tree to npm, and only then commits,
tags `v<version>`, pushes and opens the GitHub release with the same body. Publishing first means a registry
rejection leaves no tag and no release behind, so a retry is not mistaken for a taken version.

The version comes from the commits since the last tag, `feat` for minor, `fix` or `perf` for patch, a bang
or a `BREAKING CHANGE` footer for major, and typing a version at dispatch overrides it. A range of only
maintenance commits refuses rather than inventing a number. Entry titles are commit subjects without their
type prefix, grouped under Features, Bug fixes and Chores with empty groups omitted, and the GitHub release
carries the same text.

Publishing uses npm trusted publishing. The credential is the runner's OpenID Connect id token,
which npm trades for a one-time publishing token, so no npm secret lives on the repository. npm
generates provenance itself, and `npm audit signatures` in a project that installs the package shows
it. Trusted publishing needs npm CLI 11.5.1 or later and Node 22.14.0 or higher, so CI uses Node 24.

Hosts install from npm and `pi update --extensions` keeps them current. A development box links a
checkout instead, and the managed install and the symlink must never both exist on one host, since that
loads the extension twice with two announce ports and two claims.

## Further reading

- [`AGENTS.md`](./AGENTS.md) for the permissions rules, the code and documentation style, the
  invariants that must not break, and the `/lease` wire contract.
- [`AGENTS.md`](./AGENTS.md) also carries the permissions rules agents must follow and the invariants that
  must not break.
- [`CHANGELOG.md`](./CHANGELOG.md) is generated by CI from the commits in a release and feeds pi's extension
  updates banner.

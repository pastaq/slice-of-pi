# slice-of-pi

## Introduction

A pi plugin for a tailscale cluster of llama.cpp boxes. Install it in every session on every machine and
the cluster behaves like one pool: each session announces itself, peers see each other, and there is no
central server, registry or daemon to deploy.

Who benefits:

- **Anyone running several pi sessions, or several people sharing one cluster.** A session takes an
  exclusive lease on the model it talks on, peers see the claim and refuse that model, and a second
  conversation cannot quietly pile onto a box someone is using. If another session claims the model you
  are on, your conversation moves to the best free box itself, or parks with a note when nothing is free.
- **Anyone who wants maximum throughput out of the hardware.** Idle and busy slots are tracked across the
  tailnet by polling each llama.cpp server's own `/slots`, work is placed only on idle unclaimed slots, and
  every turn's system prompt carries live fleet state so the model never advertises a box that is busy.
- **Anyone who already has a subagent manager they like.** Children can run through the plugin's own
  native runner or through a discovered provider such as `pi-subagents`, `billion-context` or
  `pi-better-harness`. The choice is one row in `/lease` and it persists in a settings file. The plugin
  routes to the runner you picked and never edits its settings.
- **Anyone who wants subagents on other machines.** `fleet_subagent` puts one step on the best idle box,
  `fleet_batch` fans out up to eight independent tasks at once, `fleet_steer` corrects a running child
  mid-run, and `/lease queue` runs work you wrote the moment a slot frees. Dispatch is detached, so a call
  returns a job id and the finished child reports itself back as a follow-up. Children outlive a reload and
  can be inspected, steered, aborted and killed from a two-pane viewer.

Privacy is a feature too. A session's name and working directory are never published, every surface that
reports a holder names it as a short tag of its session id such as `peer 3f9a`, and an unreachable peer
claims nothing.

## Installation and removal

```bash
pi install npm:pi-slice-of-pi
```

That adds the package and its settings entry under `~/.pi/agent`. Nothing else to set up on a box that
already runs pi against llama.cpp providers on the tailnet. Hosts stay current with:

```bash
pi update --extensions
```

To take it back out:

```bash
pi remove npm:pi-slice-of-pi
```

`pi uninstall` is an alias for `pi remove`. Removal takes the settings entry with it; the optional config
file described under Usage is yours to keep or delete.

A development box links a checkout instead of installing from npm. The managed install and the symlink
must never both exist on one host, since that loads the extension twice with two announce ports and two
claims.

## Usage

Every session that has the plugin serves `GET /lease` on port 8790 upward and polls every peer plus
`127.0.0.1` every 5 seconds. Discovery is `tailscale status --json`. No state is stored anywhere, a dead
session disappears at the next poll.

The common status bar carries the fleet state in one compact line:

```text
slice-of-pi: ⛁ 3/5 idle · ⧈ idle · ⚑ gpu1 · ⚙ remote · ⇆ :8790
```

| icon | state | reads |
| --- | --- | --- |
| `⛁` | fleet | idle servers over total, peers' claims do not count as idle |
| `⧈` | this box | `idle`, `busy`, `down`, or `n/a` for a cloud or API model, live rather than poll-stale since your own turn or child reads busy at once |
| `⚑` | lease | the box you hold, `off` when nothing is held, `lent` while an idle lease has lent the box out |
| `⚙` | delegation | where children may run, `remote`, `local` or `off`, the same gear the children view puts on a tool call |
| `⇆` | announce | your port, or `silent` when the server could not bind |
| `≡` | queue | your queued work, only while something waits or runs |
| `↻` | eviction | `migrating`, only while your conversation is being moved off a claimed box, chosen so it cannot be read as the announce arrows |
| `⌖` | children | running count and the chord that opens the children view, only while children run |

A parked session appends `parked on <box> · <tag> holds it`, the tag naming the holder, and says nothing else in place of guessing a landing spot.

```text
slice-of-pi: ⛁ 3/5 idle · ⧈ busy · ⚑ gpu1 · ⚙ remote · ⇆ :8790 · ≡ 2 waiting · ⌖ (2) alt+s
```

### Commands

`/lease` owns the flags and the queue, `/models` owns selection, `/rank` owns the fleet view, `/fleet` owns the allowlist of models that may run subagents.

| command | effect |
| --- | --- |
| `/lease` | settings list, space toggles, esc closes |
| `/lease set_lease on\|off` | claim or release this session's model |
| `/lease set_lease <provider/model>` | claim that model and move onto it, naming the session pushed off by tag |
| `/lease autolease on\|off\|minutes` | idle-release policy, minutes snap to 5, 10, 15, 30 or 60, default on at 30 minutes |
| `/lease subagents remote\|local\|off` | where children may run, other boxes, this box only, or no delegation, default remote |
| `/lease subagent_provider [name]` | which runner children go through, `slice-of-pi` native or a discovered provider, bare shows the list, the Subagent provider row cycles it, the choice is stored in the config file, and a run through `pi-subagents` also shows in their own fleet view |
| `/lease thinking [any\|session\|<level>]` | the ceiling a child may think at, `any` means nothing bounds it and is the default, `session` caps at this session's own level, a level name caps there, bare shows the choice, the Subagent thinking row cycles it, and the level is stored in the config file |
| `/lease queue <task>` | queue your own work, `queue` lists, `queue clear` empties, 20 items and 2 running |
| `/lease dispatch <task>` | run one task on the best idle unclaimed slot |
| `/lease children` | the inspector for this session's subagents, `childShortcut` opens it when the native runner is selected, up and down pick a child, K and J scroll and pin, Enter expands, s steers, i aborts, k kills, `children kill <#>` kills by the number the view shows |
| `/lease status` | every flag, the claim, and the last ranking |
| `/models`, `/models <provider/model>` | picker, or select without the picker |
| `/fleet` | pick which models may run subagents, fleet boxes and api providers alike, Enter toggles, ctrl+a all, ctrl+x none, ctrl+p a whole provider, ctrl+s saves to the config file, esc closes keeping the session copy, and with nothing saved every fleet box stays enabled and no api provider runs a child |
| `/rank [task text]` | one row per physical server with slots, context window, measured throughput, lease scope and claims, then candidates ranked for a subagent and for this conversation |
| `/bench [model] [--sample]` | measure the current model, or one named, on speed and quality with the versioned suite, tasks drawn from seeded templates so no model can memorize the prompt list, `--sample` adds ten seeded questions each from two public MIT datasets, fails open offline, typed by a human only, quality archived globally per model signature, the weights' name and type, and averaged over the last five runs, speed per box, prefill measured as the difference between two prompt sizes so the fixed per-request cost cancels rather than being read off one short prompt, an unbenchmarked model keeps the inference prior |

The tools the model sees are `fleet_subagent` for one step, `fleet_batch` for 1 to 8 independent tasks in
one call, `fleet_steer` to correct a running child, `fleet_status` for what is free right now, and
`fleet_results` for the children in flight.

A child starts as a fresh pi and inherits no thinking level from the session that spawned it, so the level
is chosen here. The task class hints at what the work needs, reasoning work asks for `high`, code and
research ask for `medium`, writing asks for `low` and light work asks for `off`. A call may name `thinking`
for one task, `/lease thinking` sets a ceiling above all of them, and the target model's own supported
levels decide the last step down. A level the model has no mapping for walks down to the nearest one it
can serve and never up, so a child never out-thinks what was asked or what the human allowed. The dispatch
line names the level the child runs at and marks it capped when something pulled it down.

### Leases

A leased box is never a dispatch target, not by another session and not by the session holding it. A
llama.cpp server that serves one request at a time holds that slot for the owning turn, so a child placed
there would wait behind the turn that spawned it while that turn waits on the child.

A lease needs loopback or LAN reachability. A box reachable only over the tailnet cannot be leased, since
that would let a remote session push people off a machine they are using on their own network and keep
blocking it after its own VPN drops. `/lease` refuses with a note rather than an error, selection stays
available, and `allowTailnetLeases: true` overrides it.

An idle lease releases itself, on by default at 30 minutes, the offered choices are 5, 10, 15, 30 and 60. The holder's poll
timer releases it and every peer also judges the published timestamp on its own clock, so an asleep or
crashed holder blocks nobody. A released lease lends its box, and using the model again re-claims it. The
lease follows the box you stand on, so switching models off a claimed box releases it.

If another session claims the model you are talking on, the conversation moves. The landing spot is picked
before anything is compacted, idle always beats busy, and compaction runs only when the conversation would
fill more than 80 percent of that window. With no free box the session parks, your prompts are held with a
note, slash commands still pass, and it moves as soon as a slot frees.

### Tattletale

The tattletale has three modes. `leased`, the default, checks the one box this session's lease names, so
only requests against a host you are leasing that are not yours get reported, and with no lease held
nothing is watched. `all` widens the check to every fleet server each poll cycle for activity it cannot
attribute to a slice-of-pi session. `off` disables the feature entirely.

`/lease tattletale off | all | leased` switches modes and the `/lease` menu carries the same row. The choice
is written to the config file, so every session on this host reads it at start.

A session announces the model it is using through `GET /lease`, so tokens moving on a server no
session claims means a client is running without the plugin, a script or someone's own terminal pointed at
the port. The session gets one warning per episode naming the box and port, the state stays visible in
`/lease status` and `fleet_status`, and the notice re-arms once the server goes quiet or its activity
becomes attributable again.

The server carries no record of who its clients are over HTTP, so the notice cannot name the client. Run a
socket check on the named box while the request is in flight to see it, then map the address with
`tailscale status` on that box:

```bash
ssh <you>@<box> "ss -tn state established '( sport = :8080 )'"
```

The config file carries the mode as `"tattletale": "off" | "all" | "leased"`. The legacy boolean still
works, `"tattletale": false` means off, `"tattletale": true` means all, and an unset key means leased.

### Runners

The runner is the subagent system children go through. Currently supported:

| runner | notes |
| --- | --- |
| `slice-of-pi` | native, the default, children are plain focused pi tasks and our own viewer steers them |
| `pi-subagents` | their fleet view also lists our jobs, and their own tools answer inside the child |
| `billion-context` | rides in the child so its delegation answers there while we still pick box and model |
| `pi-better-harness` | its subagent entry is the runner, its own panel opens with `/subagents`, it publishes no fleet rows |

A runner is only offered once its package is installed, detection reads the known table in
`extension/index.ts`. If you would like another subagent tool supported, open a new issue.

### Children

Every turn carries a live `fleet` section in the system prompt, built from current slot state, so it can
never advertise a box that is busy. It names the idle boxes, states where children may run, and says what
belongs on a slot. The argument is economics. A local read costs nothing while a child costs a whole model
run, so the steps that have to think go out and free local I/O stays local. One fan-out call is cheaper
than the local grind it replaces, which is why `fleet_batch` exists. A bound on local tool calls was
implemented, measured and removed. A capable model delegated on its own with no refusals and did its cheap
reads locally, a weak one answered a refusal by writing a very long reply out of recall. Refusing free
local work to buy GPU time is backwards.

A child's work is watchable while it runs. A live child streams its own turns over its rpc channel into a
journal, and every child keeps a session sidecar in scratch space under the system temp dir, so a child we
adopted or crashed still has a full record. `/lease children` opens a framed two-pane panel, centred over
the editor with the key legend along the bottom, our roster of runs on the left and the transcript of the
selected one on the right, laid out the way a pi window lays out its own. User turns are blocks, thinking
streams in real time and follows the `hideThinkingBlock` setting so a hidden run shows one `Thinking...`
line, and a tool call is one tinted block that previews ten result lines and says how many more there are.
Up and down pick a child, K and J scroll and pin what you are reading until you reach the last row again,
PageUp and PageDown page, Home and End jump, Enter expands thinking and every tool call in place,
s drafts a steering message with Tab choosing steer or follow-up, i asks
the child to stop its turn, k sends SIGTERM, esc closes. Steering and abort reach a child we spawned, since we hold its channel, and a child adopted from
an earlier session says so instead of pretending. The `fleet_subagent` and `fleet_batch` tool calls render
the same window inline, so a running child's progress is in the session without opening the view.

A child outlives a reload. Every spawn leaves a small manifest in the same scratch dir, and the session
that spawned it re-attaches the survivors at startup, names them in one notice, and polls until the last
one ends. A child that had already finished is recovered from its own sidecar, so its answer arrives as a
follow-up instead of sitting unread in scratch space. Pi ends a child by closing its stdin, so a finished
child is closed as soon as its answer is read and quitting pi closes every live child, while a reload
leaves them running. A sidecar whose manifest is gone belongs to a session that never came back and is
cleared at startup.

### Config

`~/.pi/agent/slice-of-pi.json`, one spelling and no fallback.

```json
{ "fleetPortBase": 8790, "fleetPortSpan": 10, "pollMs": 5000, "leaseIdleMins": 30, "fleetProfiles": {} }
```

`fleetProfiles` pins per-box quality and throughput when the live read is not enough. `subagentModels`
lists the models a child may run, plain `provider/id` strings or pi's scoped model shape, and `/fleet`
writes that key, while an absent key means every fleet box enabled and no api provider, so a child on an
api model happens only when a human enabled it and pays for the tokens on purpose. `subagentProvider`
names the runner children go through, and `/lease subagent_provider` writes the choice back to this file,
so it survives a session. `subagentThinkingCap` is the ceiling a child may think at, `any` by default so
nothing bounds an ask, `session` to cap at the level this session runs at, or a level name to cap there,
and `/lease thinking` writes that key. `childShortcut` names the chord that opens the children view, `alt+s` by default,
and a chord pi cannot name falls back to that default rather than binding nothing. Env overrides are
`SLICE_OF_PI_PORT`, `SLICE_OF_PI_POLL_MS`, `SLICE_OF_PI_BIN`, `SLICE_OF_PI_LEASE_IDLE_MS`,
`SLICE_OF_PI_SUBAGENT_PROVIDER`, `SLICE_OF_PI_THINKING_CAP`, `SLICE_OF_PI_CHILD_SHORTCUT`,
`SLICE_OF_PI_ALLOW_TAILNET_LEASE` and `SLICE_OF_PI_SUBAGENT_ALLOW`, and an env value beats the file. The allowlist env reads `default` for
today's fleet boxes with no api provider, or a comma list of `provider/id`, and a suite pins it the way it
pins `SLICE_OF_PI_FLEET_KEY`, since its mock fleet is not in a human's saved list.

`GET /lease` is unauthenticated on the tailnet and publishes session id, version, pid, hostname, model and
claim. It is how claims resolve across different `models.json` views. A session name and a working
directory are never published and never printed, since a peer may be working on something confidential.

## Tests

`npm test` runs nine suites, each in its own child process with a bounded timeout, then the privacy
gate. Types are checked by `npm run typecheck`, which needs `npm i` for typescript and the peer
declarations, so it is a step of the release workflow rather than part of `npm test`. One suite on its own:

```bash
node --experimental-strip-types test/fit.test.mjs
node test/smoke.mjs
```

The gate is `tools/leakcheck.mjs`. It fails the build on any real hostname, address outside loopback and
the two synthetic test ranges, model family name, home path or hardware string anywhere in this tree,
since the tree is published.

## Releases

A release is a manually run workflow dispatch. CI installs peers, runs the gate, bumps `package.json`,
writes the CHANGELOG entry from the commits in the range, publishes that tree to npm, and only then
commits, tags `v<version>`, pushes and opens the GitHub release with the same body. Publishing first means
a registry rejection leaves no tag and no release behind, so a retry is not mistaken for a taken version.

The version comes from the commits since the last tag, `feat` for minor, `fix` or `perf` for patch, a bang
or a `BREAKING CHANGE` footer for major, and typing a version at dispatch overrides it. A range of only
maintenance commits refuses rather than inventing a number. Entry titles are commit subjects without their
type prefix, grouped under Features, Bug fixes and Chores with empty groups omitted, and the GitHub release
carries the same text.

Publishing uses npm trusted publishing. The credential is the runner's OpenID Connect id token, which npm
trades for a one-time publishing token, so no npm secret lives on the repository. npm generates
provenance itself, and `npm audit signatures` in a project that installs the package shows it. Trusted
publishing needs npm CLI 11.5.1 or later and Node 22.14.0 or higher, so CI uses Node 24.

## Further reading

- [`AGENTS.md`](./AGENTS.md) for the permissions rules, the code and documentation style, the invariants
  that must not break, and the `/lease` wire contract.
- [`CHANGELOG.md`](./CHANGELOG.md) is generated by CI from the commits in a release and feeds pi's
  extension updates banner.

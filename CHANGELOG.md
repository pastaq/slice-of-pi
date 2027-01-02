# Changelog

Pi shows these entries under **Extension Updates** on the launch after a package update. CI generates each
entry from the commits in the release range, titles only, grouped under Features, Bug fixes and Chores, with
empty groups omitted. Headings match the `version` field in `package.json`.

## [0.10.0] - 2027-01-02

### Features

- add thinking level knobs to fleet dispatch

### Bug fixes

- differ two prompt sizes for prefill
- re-read a pinned box before calling it busy
- match a pin given in the provider/id spelling

## [0.9.1] - 2026-12-31

### Bug fixes

- Drop unwanted emoji from fleet tools

## [0.9.0] - 2026-12-30

### Features

- gate subagent dispatch behind the /fleet allowlist

## [0.8.0] - 2026-12-30

### Features

- stream child transcripts into the children view
- Improve ranking and add benchmarking tool

## [0.7.4] - 2026-12-23

### Bug fixes

- re-claim an idle-released lease at once on fresh use
- Add missing toggle for tattletale to TUI, clean up existing TUI

## [0.7.2] - 2026-12-18

### Bug fixes

- drain the server a model switch leaves

## [0.7.1] - 2026-12-18

### Bug fixes

- Don't report a terminated session as a telltale breach.

## [0.7.0] - 2026-12-17

### Features

- Add tattletale to inform when someone isn't using slice-of-pi

## [0.6.3] - 2026-12-17

### Bug fixes

- bounded settle fallback so a lost answer cannot hang a child run
- raise and extract the child rpc line cap so whole-conversation answers are not dropped

## [0.6.2] - 2026-12-16

### Bug fixes

- identity id anchored to the machine label, not the shared fingerprint
- machine-label aware grouping, no transitive bridges

### Chores

- synthetic-block addresses in the grouping fixtures
- fixed tailscale stub so the identity suite reads no host fleet

## [0.6.1] - 2026-12-14

### Bug fixes

- Use pi footer instead of custom widget for fleet status.

### Chores

- Update README.md

## [0.6.0] - 2026-12-14

### Features

- name the runner inside a package that declares many extensions
- inspect children in a framed two-pane view
- show our children in the provider's own fleet view
- route fleet children through a chosen subagent provider

### Bug fixes

- close the child and settings holes found in review
- read the answer of a child that finished while we were away
- end a child cleanly and clear sidecars that lost their owner

### Chores

- clear the pi-lens sweep on index.ts
- describe the runner choice, the child end rules and the view
- pin the fleet key in the suites that fake peers

## [0.5.0] - 2026-12-12

### Features

- watch subagent output live in a children view
- add pure transcript helpers for the children view

### Chores

- document the subagent children view
- cover the children view and its scroll window

## [0.4.0] - 2026-12-11

### Features

- bound the wait for a child and count the queue honestly
- make a peer claim provable with a fleet key

### Bug fixes

- measure context size with pi's own usage math
- keep a batch box reserved while its child still runs
- keep poll ticks from running on top of each other
- bound the claim name a peer publishes
- unref the compaction watchdog
- drop a dead quant alternative
- round an idle window tie up
- keep model size in migration fit
- bound the child job list and what a child can stream
- cap every fleet response we read
- bound every fleet config number
- autocompact when switching models if context doesnt fit

### Chores

- prove queued work avoids a child's busy box
- read the announce record through one test seam
- stop exporting what has no consumer
- prove a claim has to be signed to move anything
- typecheck the extension

## [0.3.1] - 2026-12-11

### Bug fixes

- Hide session details from other users on the network

## [0.3.0] - 2026-12-11

### Features

- Dispatch detaches and reports itself as a follow-up.
- Subagents row with three answers, remote, local, off.

### Bug fixes

- Keep lease text terse.
- Report a released wait as a child still running.
- Read each settings row from its own values.

### Chores

- One mode list, one name folder, one detach path.
- Release by OIDC

## [0.2.1] - 2026-12-10

### Bug fixes

- Block parked sessions from running on a leased host.

### Chores

- Remove first person agent perspective from documentation

## [0.2.0] - 2026-12-10

### Features

- Initial release

## [0.1.0] - 2026-12-09

### Features

- exclusive model leases announced peer to peer
- idle and busy slot tracking across the tailnet
- `fleet_subagent`, `fleet_batch` and `fleet_status` for work on idle slots
- `/lease`, `/models` and `/rank`, plus the fleet status line
- auto-release of an unused lease, default 30 minutes
- eviction to the best fitting idle box, and parking when the fleet is full
- fleet de-duplication from live `/props` fingerprints

### Chores

- privacy gate that fails the build on any real machine data

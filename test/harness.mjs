import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
// shared test helpers, only what every copy already agreed on
// the per-suite mock llama.cpp servers stay in their own files, they answer different endpoints and
// track different state, so unifying them would hide real differences rather than remove duplication
export const sleep = (ms) => new Promise((resolveP) => setTimeout(resolveP, ms));

// a fake tailscale CLI, the suite replaces the real one so identity evidence is fixed instead of read
// from whatever fleet happens to run on the dev machine. The script prints the given status JSON and
// exits with the given code. One fixed dir under tmp, run.mjs runs suites one at a time and the next
// run overwrites it. Call before importing the extension, PATH is read when the CLI is spawned.
export function stubTailscale(statusJson, { exitCode = 0 } = {}) {
  const dir = path.join(os.tmpdir(), "slice-of-pi-tailscale-stub");
  fs.mkdirSync(dir, { recursive: true });
  const body = typeof statusJson === "string" ? statusJson : JSON.stringify(statusJson);
  const bin = path.join(dir, "tailscale");
  fs.writeFileSync(bin, `#!/usr/bin/env bash\ncat <<'STUB_EOF'\n${body}\nSTUB_EOF\nexit ${exitCode}\n`);
  fs.chmodSync(bin, 0o755);
  process.env.PATH = `${dir}:${process.env.PATH}`;
  return bin;
}

// a fleetKey in the operator's own settings would make every mock claim in these suites unattributable, so
// an integration suite pins the key unless it chooses one, which is what identity.test does further down
process.env.SLICE_OF_PI_FLEET_KEY ??= "";
process.env.SLICE_OF_PI_SUBAGENT_ALLOW ??= "default";

// a peer session that announces on a fixed port, rec is read per request so a test can move the claim
export function foreignAnnounce(port, rec) {
  return new Promise((resolveP) => {
    const srv = http.createServer((req, res) => {
      if (req.url === "/lease") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(rec()));
      } else res.writeHead(404).end();
    });
    srv.listen(port, "127.0.0.1", () => resolveP(srv));
  });
}


// one seam for reading this session's own announce record, so a wire change is one test edit
export const leaseUrl = (port) => `http://127.0.0.1:${port}/lease`;
export async function readLease(port) {
  return await (await fetch(leaseUrl(port))).json();
}

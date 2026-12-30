// one runner for every suite, each in its own child process
// a suite with an open handle used to hang the gate silently, now the runner bounds it and says which
// suite is at fault, and a failure stops nothing, every suite reports before the tally
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const PER_SUITE_MS = Number(process.env.PI_TEST_TIMEOUT_MS || 240_000);
const SUITES = process.argv.length > 2
  ? process.argv.slice(2)
  : [
      "score.test.mjs",
      "bench.test.mjs",
      "fit.test.mjs",
      "park.test.mjs",
      "identity.test.mjs",
      "leaseidle.test.mjs",
      "naming.test.mjs",
      "providers.test.mjs",
      "transcript.test.mjs",
      "childrpc.test.mjs",
      "smoke.mjs",
    ];

function runSuite(name) {
  return new Promise((resolveP) => {
    const plain = name === "smoke.mjs"; // smoke runs as plain node, it loads no types
    // a bare name is a suite in this directory, anything with a path runs where it stands
    const target = resolve(name.includes("/") ? name : `${HERE}${name}`);
    const args = plain ? [target] : ["--experimental-strip-types", target];
    const child = spawn(process.execPath, args, { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, PER_SUITE_MS);
    timer.unref?.();
    const take = (chunk) => {
      out += String(chunk);
      process.stdout.write(chunk);
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        console.error(`${name}: FAIL, no exit within ${Math.round(PER_SUITE_MS / 1000)} s, killed. A suite must end in an explicit exit.`);
        resolveP({ name, ok: false, timedOut });
        return;
      }
      resolveP({ name, ok: code === 0, code });
    });
  });
}

const results = [];
for (const s of SUITES) results.push(await runSuite(s));

console.log(`\ngate, ${results.filter((r) => r.ok).length} of ${results.length} suites passed`);
for (const r of results) if (!r.ok) console.error(`  failed, ${r.name}${r.timedOut ? " timed out" : ` exit ${r.code}`}`);
process.exit(results.every((r) => r.ok) ? 0 : 1);

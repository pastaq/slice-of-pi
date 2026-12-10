// leakcheck, nothing about our boxes ships or gets published, no host, address, path, model, quant or hardware name
// run by npm test so a pasted fleet detail fails the release instead of the fleet
import { readFileSync, readdirSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, relative } from "node:path";

// pass a directory to scan a published tarball instead of the working tree
const ROOT = (process.argv[2] ?? new URL("..", import.meta.url).pathname).replace(/\/$/, "");

// synthetic fixture addresses this project is allowed to contain, 10/8 reads as lan and
// 100.64.0.0/10 is the tailnet range, so 10.99 and 100.99 keep the classifiers honest while naming nothing real
// the classifier calls any 192.168 address lan and any 100. address tailnet, so fixtures use
// the 192.168.99 and 100.99 blocks and nothing else in those ranges is allowed
const OK_IP = /^\b(?:192\.168\.99\.\d{1,3}|100\.99\.\d{1,3}\.\d{1,3}|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|0\.0\.0\.0)\b/;

// terms that describe our own machines live outside the published tree
// local-terms.json is gitignored, ~/.config/slice-of-pi/leak-terms.json never enters the repo at all,
// so the checker can name what it bans without publishing a map of the fleet
function personalTerms() {
  const out = [];
  const files = [
    `${process.env.HOME ?? ""}/.config/slice-of-pi/leak-terms.json`,
    join(ROOT, "local-terms.json"),
  ];
  for (const f of files) {
    try {
      const raw = JSON.parse(readFileSync(f, "utf8"));
      const list = Array.isArray(raw) ? raw : raw?.terms ?? [];
      for (const t of list) if (typeof t === "string" && t.length > 2) out.push(t);
    } catch {
      /* optional file */
    }
  }
  return [...new Set(out)];
}

const TERMS = personalTerms();
const word = (t) => new RegExp(`\\b${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "gi");

const BANNED = [
  // machines and identities, only if the local terms file names them
  ...TERMS.map((t) => [word(t), `a private term from local-terms.json, ${t}`]),
  [/\/home\/[a-z0-9_.-]+\//gi, "an absolute home path"],
  [/\b(?:\/Users\/|\/Volumes\/)\w+\//g, "an absolute home path"],
  // models and weights, fleet data rather than format knowledge
  [/\b(?:qwen|gemma|gemma[0-9]|llama[- ]?[0-9]|mistral|mixtral|deepseek|phi-[0-9]|yi-[0-9]|command-r|megakayin|hermes|neuralchat)\b/gi, "a model family name"],
  [/\b(?:flash-next|uncensored|hhhzig|zigddd)\b/gi, "a fleet model file name"],
  // hardware
  [/\b(?:strix|gfx1151|rdna[0-9]?|radeon|nvidia|rocm|cuda|metal|mi[0-9]{3}|jetson|mac ?mini|oracle[ -]spi|napkin|strix halo)\b/gi, "a hardware description"],
  // addresses, loopback and the synthetic blocks are the only allowed numbers
  [/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/g, "an address that is not loopback or a synthetic block"],
];

// GGUF quant vocabulary is a public file-format fact that the scorer must recognise to work,
// it names no box of ours, so it is allowed in the parser and in fixtures but never in prose
// quant and parameter-size vocabulary is a public file-format fact the scorer parses to do its job,
// it names no box of ours, so it is allowed in the parser and in fixtures but never in prose
const FMT = [/\b(?:IQ[0-9]_[A-Z]{1,2}[A-Za-z0-9]*|TQ2_?[01]|Q[0-9]_[KMLS][0-9]?|FP16|BF16)\b/g, "a quant"];
const SIZE = [/\b\d{1,3}(?:x\d+)?B(?:[-_]A?\d{1,3}[A-Z0-9]*)?\b/gi, "a model size"];
const FMT_OK = [/^extension[\/]scoring\.ts$/, /^test[\/]/];

// gitignored files are exempt by decision, they cannot be committed and the tarball whitelist is the
// real publish gate, so a scratch capture in an ignored file is reported as skipped rather than silent
function ignoredFiles() {
  try {
    // stderr is silenced because scanning a tarball or a fresh copy has no git behind it, and the
    // answer there is simply that nothing is exempt, not an error to show the human
    const out = execFileSync("git", ["ls-files", "--others", "--ignored", "--exclude-standard", "-z"], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return new Set(out.split("\0").filter(Boolean).map((p) => p.replace(/^\.\//, "")));
  } catch {
    return new Set(); // a tarball scan has no git checkout behind it, so nothing is exempt there
  }
}
const IGNORED = ignoredFiles();

const SKIP_DIRS = new Set([".git", "node_modules", ".pi"]);
// patch, diff and log are scanned too, a scratch capture of live state is exactly what must not land
const TEXT = /\.(ts|mjs|js|md|json|yml|yaml|sh|txt|patch|diff|log|csv|env|ini|toml|attributes|license)$/i;

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (TEXT.test(name) || !name.includes(".")) out.push(p);
  }
  return out;
}

const findings = [];
const skipped = [];

function linesHint(file) {
  try {
    return `${readFileSync(file, "utf8").split("\n").length} lines`;
  } catch {
    return "unreadable";
  }
}
for (const file of walk(ROOT)) {
  const rel = relative(ROOT, file);
  if (rel === "tools/leakcheck.mjs" || rel === "local-terms.json") continue; // these name what is banned, that is their job
  if (IGNORED.has(rel)) {
    skipped.push(`${rel}:${linesHint(file)}`);
    continue;
  }
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    continue; // binary or unreadable
  }
  const fmtAllowed = FMT_OK.some((re) => re.test(rel));
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const rules = fmtAllowed ? BANNED : [...BANNED, FMT, SIZE];
    for (const [re, what] of rules) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(line)) !== null) {
        if (what.startsWith("an address") && OK_IP.test(m[0])) continue;
        findings.push(`${rel}:${i + 1}: ${what} :: ${line.trim().slice(0, 96)}`);
        if (!re.global) break;
      }
    }
  }
}

// one finding per line and rule, deduped
const seen = new Set();
const uniq = findings.filter((f) => (seen.has(f) ? false : seen.add(f)));

if (uniq.length) {
  console.error(`leakcheck: ${uniq.length} finding(s)`);
  for (const f of uniq.slice(0, 40)) console.error("  " + f);
  if (uniq.length > 40) console.error(`  ... and ${uniq.length - 40} more`);
  process.exit(1);
}
const note = skipped.length ? `, ${skipped.length} gitignored file(s) skipped, ${skipped.join(", ")}` : "";
console.log(`leakcheck: clean, no box names, addresses, paths, model names, sizes or hardware in the project${note}`);

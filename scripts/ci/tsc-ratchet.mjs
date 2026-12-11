// TypeScript ratchet for CI (#243). Copied from the appahouse-kit workflow.
//
//   node scripts/ci/tsc-ratchet.mjs count <out.json> [cwd]
//   node scripts/ci/tsc-ratchet.mjs compare <base.json> <head.json>
//
// `count` runs tsc and writes the number of errors per file. `compare` fails
// only when a file has more errors than on the base branch, so the existing
// errors never block a merge and the count can only go down.
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { relative, resolve } from "node:path";

const [mode, a, b] = process.argv.slice(2);
const total = (counts) => Object.values(counts).reduce((x, y) => x + y, 0);

if (mode === "count") {
  const cwd = b ?? process.cwd();
  const run = spawnSync("npx", ["tsc", "--noEmit", "--pretty", "false", "-p", "tsconfig.json"], {
    cwd,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  const out = `${run.stdout}\n${run.stderr}`;
  const counts = {};
  const key = (file) => relative(cwd, resolve(cwd, file));
  for (const m of out.matchAll(/^(.+?)\(\d+,\d+\): error TS\d+/gm)) {
    counts[key(m[1])] = (counts[key(m[1])] ?? 0) + 1;
  }
  if (run.status !== 0 && Object.keys(counts).length === 0) {
    console.error(out.slice(-4000));
    console.error("tsc failed without reporting errors it could parse");
    process.exit(1);
  }
  writeFileSync(a, JSON.stringify(counts));
  console.log(`tsc: ${total(counts)} errors in ${Object.keys(counts).length} files`);
} else if (mode === "compare") {
  const base = JSON.parse(readFileSync(a, "utf8"));
  const head = JSON.parse(readFileSync(b, "utf8"));
  const worse = Object.entries(head).filter(([f, n]) => n > (base[f] ?? 0));
  const better = Object.entries(base).filter(([f, n]) => (head[f] ?? 0) < n);
  console.log(`tsc: ${total(head)} errors on this branch, ${total(base)} on the base branch`);
  for (const [f, n] of better) console.log(`  fewer: ${f} ${n} -> ${head[f] ?? 0}`);
  for (const [f, n] of worse) console.log(`::error file=${f}::tsc errors went from ${base[f] ?? 0} to ${n} in this file`);
  if (worse.length) process.exit(1);
} else {
  console.error("usage: tsc-ratchet.mjs count <out.json> [cwd] | compare <base.json> <head.json>");
  process.exit(2);
}

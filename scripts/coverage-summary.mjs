#!/usr/bin/env node
/**
 * Prints per-directory coverage for a Vitest/v8 `coverage-final.json`.
 * Usage: node scripts/coverage-summary.mjs main/app/frontend/coverage/coverage-final.json
 */
import { readFileSync } from "node:fs";
import path from "node:path";

const file = process.argv[2] ?? "coverage/coverage-final.json";
const data = JSON.parse(readFileSync(file, "utf8"));

const groups = new Map();
for (const [name, entry] of Object.entries(data)) {
  const relative = name.replace(/\\/g, "/").split("/src/").pop();
  const top = relative.split("/")[0] === relative ? "(root)" : relative.split("/")[0];
  const g = groups.get(top) ?? { total: 0, covered: 0 };
  for (const counts of Object.values(entry.s)) {
    g.total += 1;
    if (counts > 0) g.covered += 1;
  }
  groups.set(top, g);
}

console.log("### Frontend statement coverage by directory\n");
console.log("| directory | covered | statements | % |");
console.log("|---|---|---|---|");
for (const [top, g] of [...groups].sort()) {
  const pct = g.total ? (100 * g.covered) / g.total : 100;
  console.log(`| ${top} | ${g.covered} | ${g.total} | ${pct.toFixed(1)}% |`);
}

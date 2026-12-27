import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import test from "node:test";

const FONTS = "next/font/google queries have exactly one entry";

/** Runs scripts/build.mjs against a stand-in `next` that ends each run as told: "ok", or the error it prints. */
function run(...ends: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "build-"));
  mkdirSync(join(dir, ".next/cache"), { recursive: true });
  const next = `#!${process.execPath}
const fs = require('node:fs');
const n = fs.existsSync("runs") ? Number(fs.readFileSync("runs", "utf8")) : 0;
fs.writeFileSync("runs", String(n + 1));
const end = ${JSON.stringify(ends)}[n];
if (end !== "ok") { console.error(end); process.exitCode = 1; }`;
  writeFileSync(join(dir, "next"), next);
  chmodSync(join(dir, "next"), 0o755);
  const { status } = spawnSync(process.execPath, [resolve("scripts/build.mjs")], {
    cwd: dir,
    env: { ...process.env, PATH: dir + delimiter + process.env.PATH, BUILD_RETRY_WAIT_MS: "0" },
  });
  return { status, runs: Number(readFileSync(join(dir, "runs"), "utf8")), cache: existsSync(join(dir, ".next/cache")) };
}

test("a good build runs once and keeps its cache", () => {
  assert.deepEqual(run("ok"), { status: 0, runs: 1, cache: true });
});
test("a build Google Fonts broke is tried again from a clean cache", () => {
  assert.deepEqual(run(FONTS, "ok"), { status: 0, runs: 2, cache: false });
  assert.equal(run("Failed to fetch `Oswald` from Google Fonts.", "ok").status, 0);
});
test("it gives up after three", () => {
  const r = run(FONTS, FONTS, FONTS, "ok");
  assert.deepEqual([r.status, r.runs], [1, 3]);
});
test("a real error stops at once", () => {
  const r = run("Type error: x is not a number", "ok");
  assert.deepEqual([r.status, r.runs], [1, 1]);
});

/**
 * `next build`, run again when Google Fonts is what broke it.
 *
 * next/font/google downloads its fonts during every build. Now and then Google answers with a font address Next.js
 * can't read ("next/font/google queries have exactly one entry"), and the whole build fails on code that builds fine
 * a minute later. On 2026-12-23 the same commit passed on two Vercel projects and failed on a third.
 *
 * Only that failure is retried. Any other build error stops at once, exactly as before.
 */
import { spawn } from "node:child_process";
import { rmSync } from "node:fs";

const TRIES = 3;
const WAIT_MS = Number(process.env.BUILD_RETRY_WAIT_MS ?? 10_000);
const FONTS = /next\/font\/google queries have exactly one entry|Failed to fetch `[^`]+` from Google Fonts/;

/** Runs the build with its output shown as it comes; says how it ended and whether the fonts broke it. */
function build() {
  return new Promise((resolve) => {
    let fonts = false;
    let tail = "";
    const child = spawn("next", ["build", ...process.argv.slice(2)], { stdio: ["inherit", "pipe", "pipe"], shell: process.platform === "win32" });
    const show = (to) => (chunk) => {
      to.write(chunk);
      // The end of the last chunk is kept, so a message split across two is still seen.
      tail = (tail + chunk).slice(-4_000 - chunk.length);
      fonts ||= FONTS.test(tail);
    };
    child.stdout.on("data", show(process.stdout));
    child.stderr.on("data", show(process.stderr));
    child.on("error", (e) => {
      console.error(e.message);
      resolve({ code: 1, fonts: false });
    });
    child.on("close", (code) => resolve({ code: code ?? 1, fonts }));
  });
}

for (let attempt = 1; ; attempt++) {
  const { code, fonts } = await build();
  if (code === 0 || !fonts || attempt === TRIES) {
    process.exitCode = code;
    break;
  }
  console.warn(`\nGoogle Fonts broke this build, not the code. Trying again (${attempt + 1} of ${TRIES}).\n`);
  rmSync(".next/cache", { recursive: true, force: true });
  await new Promise((r) => setTimeout(r, WAIT_MS));
}

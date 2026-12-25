import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

/**
 * Clients are never emailed on a timer. A stray unsigned copy of an agreement
 * once kept reminding a client for three months after launch.
 */
test("the daily job only emails the team", () => {
  const source = readFileSync(new URL("../app/api/cron/reminders/route.ts", import.meta.url), "utf8");
  for (const clientAddress of ["clientRecipients", "signer.email", "sendEmail(o.invitedEmail", "sendWeeklyDigests"]) {
    assert.ok(!source.includes(clientAddress), `the daily job must not use ${clientAddress}`);
  }
});

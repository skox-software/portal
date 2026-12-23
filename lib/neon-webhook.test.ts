import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { test } from "node:test";
import { renderEmail } from "./email.ts";
import { readCode, verifyNeonWebhook } from "./neon-webhook.ts";

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const keys = [{ ...publicKey.export({ format: "jwk" }), kid: "k1" }];
const encode = (text: string) => Buffer.from(text).toString("base64url");
const now = 1_800_000_000_000;
const body = JSON.stringify({ event_type: "send.otp", user: { email: "a@example.com" }, event_data: { otp_code: "123456" } });

function signed(text: string, timestamp = String(now)) {
  const header = encode('{"alg":"EdDSA","kid":"k1"}');
  const sig = sign(null, Buffer.from(`${header}.${encode(`${timestamp}.${encode(text)}`)}`), privateKey);
  return { signature: `${header}..${sig.toString("base64url")}`, kid: "k1", timestamp };
}

test("accepts Neon's signature and refuses anything changed, old or unknown", () => {
  const good = signed(body);
  assert.equal(verifyNeonWebhook(body, good, keys, now), true);
  assert.equal(verifyNeonWebhook(body.replace("a@", "b@"), good, keys, now), false);
  assert.equal(verifyNeonWebhook(body, { ...good, timestamp: String(now + 1) }, keys, now), false);
  assert.equal(verifyNeonWebhook(body, good, keys, now + 6 * 60_000), false);
  assert.equal(verifyNeonWebhook(body, { ...good, kid: "k2" }, keys, now), false);
  assert.equal(verifyNeonWebhook(body, { ...good, signature: "a..b" }, keys, now), false);
  assert.equal(verifyNeonWebhook(body, { signature: null, kid: null, timestamp: null }, keys, now), false);
});

test("reads emailed codes only", () => {
  assert.deepEqual(readCode(JSON.parse(body)), { email: "a@example.com", code: "123456", minutes: null });
  assert.equal(readCode({ event_type: "user.created", user: { email: "a@example.com" } }), null);
  assert.equal(readCode({ event_type: "send.otp", user: { email: "a@example.com" }, event_data: { otp_code: "123456", delivery_preference: "sms" } }), null);
  assert.equal(readCode(null), null);
});

test("the code shows in both versions of the email", () => {
  const { html, text } = renderEmail({ subject: "s", preheader: "p", heading: "h", paragraphs: [], code: "123456" });
  assert.match(html, />123456</);
  assert.match(text, /123456/);
});

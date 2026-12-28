import { createPublicKey, verify, type JsonWebKey } from "node:crypto";

/**
 * Neon Auth's webhook signature (neon.com/docs/auth/guides/webhooks): a
 * detached Ed25519 JWS over `timestamp.base64url(body)`. Pure, so it can be
 * tested alone.
 */
const TOLERANCE_MS = 5 * 60_000;

export type SigningKey = JsonWebKey & { kid?: string };

export function verifyNeonWebhook(
  body: string,
  headers: { signature: string | null; kid: string | null; timestamp: string | null },
  keys: SigningKey[],
  now = Date.now(),
): boolean {
  const { signature, kid, timestamp } = headers;
  if (!signature || !kid || !timestamp || !/^\d+$/.test(timestamp)) return false;
  if (Math.abs(now - Number(timestamp)) > TOLERANCE_MS) return false;
  const jwk = keys.find((key) => key.kid === kid);
  const [header, middle, sig, extra] = signature.split(".");
  if (!jwk || jwk.crv !== "Ed25519" || !header || middle !== "" || !sig || extra !== undefined) return false;
  const encode = (text: string) => Buffer.from(text, "utf8").toString("base64url");
  try {
    return verify(
      null,
      Buffer.from(`${header}.${encode(`${timestamp}.${encode(body)}`)}`),
      createPublicKey({ key: jwk, format: "jwk" }),
      Buffer.from(sig, "base64url"),
    );
  } catch {
    return false;
  }
}

/** The address and code in a `send.otp` event, or null when it isn't an emailed code. */
export function readCode(event: unknown): { email: string; code: string; minutes: number | null } | null {
  const e = event as { event_type?: unknown; user?: { email?: unknown }; event_data?: { otp_code?: unknown; delivery_preference?: unknown; expires_at?: unknown } } | null;
  const email = e?.user?.email;
  const code = e?.event_data?.otp_code;
  if (e?.event_type !== "send.otp" || e.event_data?.delivery_preference === "sms") return null;
  if (typeof email !== "string" || typeof code !== "string" || !/^\d{4,10}$/.test(code)) return null;
  const left = Math.round((Date.parse(String(e.event_data?.expires_at)) - Date.now()) / 60_000);
  return { email, code, minutes: left > 0 ? left : null };
}

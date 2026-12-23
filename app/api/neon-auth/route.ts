import { eq } from "drizzle-orm";
import { getDb } from "@/lib/db";
import { memberships } from "@/lib/db/schema";
import { sendEmail } from "@/lib/email";
import { readCode, verifyNeonWebhook, type SigningKey } from "@/lib/neon-webhook";
import { normalizeEmail } from "@/lib/permissions";

/**
 * Neon Auth hands us each sign-in code here, so the email comes from UnBusy
 * and looks like every other portal email. Without this webhook Neon sends
 * its own, from "Neon Auth". It is switched on in Neon (Auth, Webhooks, event
 * send.otp); switching it off there brings Neon's own email back at once.
 *
 * Signed with Neon's published keys; anything unsigned is refused. A failed
 * send answers 500 so Neon tries again.
 */

export const dynamic = "force-dynamic";

let keys: SigningKey[] = [];

async function signingKeys(kid: string | null) {
  if (keys.some((key) => key.kid === kid)) return keys;
  const response = await fetch(`${process.env.NEON_AUTH_BASE_URL?.replace(/\/$/, "")}/.well-known/jwks.json`, {
    cache: "no-store",
    signal: AbortSignal.timeout(3000),
  });
  if (!response.ok) throw new Error(`Neon Auth keys answered ${response.status}`);
  keys = ((await response.json()) as { keys?: SigningKey[] }).keys ?? [];
  return keys;
}

export async function POST(request: Request) {
  const header = (name: string) => request.headers.get(`neon-better-auth-${name}`);
  const signature = header("signature");
  const kid = header("signature-kid");
  if (!signature || !kid) return new Response("Bad signature", { status: 401 });

  const body = await request.text();
  let known: SigningKey[];
  try {
    known = await signingKeys(kid);
  } catch (error) {
    console.error("[neon-auth] could not read the signing keys", error);
    return new Response("Keys unavailable", { status: 503 });
  }
  if (!verifyNeonWebhook(body, { signature, kid, timestamp: header("timestamp") }, known)) {
    return new Response("Bad signature", { status: 401 });
  }

  const found = readCode(JSON.parse(body));
  if (!found) return new Response(null, { status: 200 });

  // The portal is invite-only. Neon would take a code request for any address,
  // so without this anyone could have us email strangers.
  const [invited] = await getDb()
    .select({ id: memberships.id })
    .from(memberships)
    .where(eq(memberships.email, normalizeEmail(found.email)))
    .limit(1);
  if (!invited) return new Response(null, { status: 200 });

  const sent = await sendEmail(found.email, {
    subject: "Your UnBusy sign-in code",
    preheader: "Use this code to sign in to your client portal.",
    heading: "Your sign-in code",
    paragraphs: ["Enter this code on the sign-in page:"],
    code: found.code,
    footnote: `${found.minutes ? `It works for ${found.minutes} minute${found.minutes === 1 ? "" : "s"}. ` : ""}If you didn’t ask for it, you can ignore this email.`,
  });
  return new Response(null, { status: sent ? 200 : 500 });
}

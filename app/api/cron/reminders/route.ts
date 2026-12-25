import { and, eq, isNotNull, ne, sql } from "drizzle-orm";
import { getDb } from "@/lib/db";
import { clients, onboardings, projects } from "@/lib/db/schema";
import { timingSafeEqual } from "node:crypto";
import { previousMonth, periodLabel } from "@/lib/commission-math";
import { describeFollowUp, remindersByPerson, salesToday } from "@/lib/follow-up";
import { dueFollowUps } from "@/lib/follow-up-data";
import { staffOf } from "@/lib/staff-filter";
import { eventInsert } from "@/lib/events";
import { events, memberships, workspaces } from "@/lib/db/schema";
import { draftStatements } from "@/lib/statements";
import { repProfiles } from "@/lib/db/schema";
import { pruneRateEvents } from "@/lib/rate-limit";
import { sendEmail } from "@/lib/email";
import { ownerRecipients, portalLink, staffRecipients } from "@/lib/notify";

/**
 * The daily job for the team: paused onboardings, commission statements and
 * follow-ups. It never emails clients. Clients only hear from the portal when
 * a person does something (lib/client-email-policy.test.ts guards this).
 * Vercel Cron calls this with the CRON_SECRET bearer token.
 */
export const maxDuration = 60;

const DAY = 86_400_000;

export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  const given = Buffer.from(request.headers.get("authorization") ?? "");
  const expected = Buffer.from(`Bearer ${secret ?? ""}`);
  if (!secret || given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return new Response("Unauthorized", { status: 401 });
  }
  await pruneRateEvents().catch(() => {});
  const db = getDb();
  const now = new Date();
  let sent = 0;

  // Onboarding: a heads-up to UnBusy when a client has been paused for five days.
  const openOnboardings = await db
    .select({ onboarding: onboardings, project: projects, client: clients })
    .from(onboardings)
    .innerJoin(projects, eq(projects.id, onboardings.projectId))
    .innerJoin(clients, eq(clients.id, projects.clientId))
    .where(and(ne(onboardings.status, "completed"), isNotNull(onboardings.welcomeSentAt)))
    .limit(200);
  for (const { onboarding: o, project, client } of openOnboardings) {
    const since = o.lastActivityAt ?? o.welcomeSentAt ?? o.createdAt;
    const idle = Math.floor((now.getTime() - since.getTime()) / DAY);
    if (idle >= 5 && !o.staffAlertedAt) {
      const staff = await staffRecipients(o.workspaceId);
      await sendEmail(staff, {
        subject: `${client.name} paused onboarding ${idle} days ago`,
        preheader: "A personal note or quick call usually gets things moving.",
        heading: `${client.name} could use a personal nudge`,
        paragraphs: [
          `${o.invitedEmail} hasn't touched their setup for ${project.name} in ${idle} days. The portal doesn't remind clients by itself.`,
          "A short personal message or a quick call usually gets things moving.",
        ],
        cta: { label: "Open onboarding", href: portalLink("/admin/onboard") },
      });
      await db.update(onboardings).set({ staffAlertedAt: now }).where(eq(onboardings.id, o.id));
      sent++;
    }
  }

  // Commission statements for last month. Runs every day but only drafts what's missing,
  // so a skipped cron on the 1st catches up the next day.
  let statements = 0;
  const period = previousMonth(salesToday(now));
  const repWorkspaces = await db.selectDistinct({ ws: repProfiles.workspaceId }).from(repProfiles);
  for (const { ws } of repWorkspaces) {
    try {
      const drafted = await draftStatements(ws, period);
      statements += drafted.length;
      if (drafted.length) {
        await sendEmail(await ownerRecipients(ws), {
          subject: `${drafted.length} commission statement${drafted.length === 1 ? "" : "s"} to approve`,
          preheader: `${periodLabel(period.start)} closed.`,
          heading: `${periodLabel(period.start)} is ready to approve`,
          paragraphs: [`${drafted.length} sales rep statement${drafted.length === 1 ? " is" : "s are"} waiting for your approval. Check the lines, approve, pay, then mark each one paid.`],
          cta: { label: "Review statements", href: portalLink("/admin/commissions") },
        });
      }
    } catch (error) {
      console.error("[cron] statements failed", { ws, error });
    }
  }

  // Follow-ups due today or overdue: one email per person, once a day.
  let followUps = 0;
  try {
    followUps = await sendFollowUpReminders(now);
  } catch (error) {
    console.error("[cron] follow-up reminders failed", error);
  }

  return Response.json({ ok: true, sent, statements, followUps });
}

/**
 * The morning reminder: each person gets one email listing the leads and
 * clients they said they'd get back to, due today or overdue. Unowned ones go
 * to the whole team. A `follow_up.reminded` event per person per day stops a
 * second email if the cron runs twice.
 */
async function sendFollowUpReminders(now: Date) {
  const db = getDb();
  const today = salesToday(now);
  let sent = 0;
  for (const { id: ws } of await db.select({ id: workspaces.id }).from(workspaces)) {
    const due = await dueFollowUps(ws, today);
    if (!due.length) continue;
    const team = (await db.select({ email: memberships.email }).from(memberships).where(staffOf(ws))).map((m) => m.email.toLowerCase());
    const already = new Set(
      (
        await db
          .select({ who: events.subjectId })
          .from(events)
          .where(and(eq(events.workspaceId, ws), eq(events.verb, "follow_up.reminded"), sql`${events.payload}->>'date' = ${today}`))
      ).map((e) => e.who),
    );
    for (const [email, items] of remindersByPerson(due, team)) {
      if (already.has(email)) continue;
      const overdue = items.filter((i) => i.dueOn < today).length;
      const shown = items.slice(0, 25);
      await sendEmail(email, {
        subject: `${items.length} follow-up${items.length === 1 ? "" : "s"} today${overdue ? ` (${overdue} overdue)` : ""}`,
        preheader: shown.slice(0, 3).map((i) => i.name).join(", ") + (items.length > 3 ? "…" : ""),
        heading: items.length === 1 ? `Reach back out to ${items[0].name}` : `${items.length} people to reach back out to`,
        paragraphs: [
          "These are the leads and clients you set a reminder for. Open one to call or email, then mark it done or move it to another day.",
          ...(items.length > shown.length ? [`Showing the first ${shown.length}; the rest are on the Clients page under Due today.`] : []),
        ],
        details: shown.map((i) => ({ label: i.name, value: [describeFollowUp(i.dueOn, today), i.note].filter(Boolean).join(" · ") })),
        cta: { label: "Open today's follow-ups", href: portalLink("/admin/clients?view=due") },
      });
      await eventInsert({ workspaceId: ws, actorId: "system", verb: "follow_up.reminded", subjectType: "membership", subjectId: email, payload: { date: today, count: items.length } });
      sent++;
    }
  }
  return sent;
}

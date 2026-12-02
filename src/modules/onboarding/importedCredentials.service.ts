import crypto from "crypto";
import bcrypt from "bcrypt";
import type { Prisma } from "@prisma/client";
import prisma from "../../database/prisma.js";
import { sendImportedCredentialsEmail } from "../../config/mailer.js";

/**
 * Emails each imported player their own username and password.
 *
 * Runs in the background (hundreds of emails take minutes). The password is saved only after its
 * email was accepted by the SMTP server, so a failed email never locks anyone out of their old login.
 * `credentialsSentAt` records who has been emailed, so a stopped or restarted job carries on where it left off.
 */

/** Imports store a placeholder (dummy_<aadhaar>@example.com) when no email was given; those can't be emailed. */
export const isPlaceholderEmail = (email: string | null | undefined) => !email || /@example\.(com|org|net)$/i.test(email.trim());

const PLACEHOLDER_EMAIL: Prisma.StudentWhereInput = {
  OR: [
    { email: { endsWith: "@example.com", mode: "insensitive" } },
    { email: { endsWith: "@example.org", mode: "insensitive" } },
    { email: { endsWith: "@example.net", mode: "insensitive" } },
  ],
};

/** Imported, approved players with a real email address. */
const EMAILABLE: Prisma.StudentWhereInput = { isImported: true, status: "APPROVED", NOT: PLACEHOLDER_EMAIL };

/** 10 characters, easy to type from an email: no 0/O, 1/l/I. Always has upper, lower and a digit. */
export function generateLoginPassword(): string {
  const upper = "ABCDEFGHJKLMNPQRSTUVWXYZ";
  const lower = "abcdefghijkmnpqrstuvwxyz";
  const digits = "23456789";
  const all = upper + lower + digits;
  const pick = (set: string) => set[crypto.randomInt(set.length)]!;
  const chars = [pick(upper), pick(lower), pick(digits), ...Array.from({ length: 7 }, () => pick(all))];
  for (let i = chars.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j]!, chars[i]!];
  }
  return chars.join("");
}

type Recipient = { id: string; fullName: string; email: string; tempId: string; permanentId: string | null };

/** Emails one player a new password, then saves it. Throws if the email could not be sent (nothing is changed then). */
export async function sendCredentialsTo(player: Recipient): Promise<void> {
  const password = generateLoginPassword();
  await sendImportedCredentialsEmail({
    toEmail: player.email,
    toName: player.fullName,
    // Login accepts the Player ID, the temporary ID or the email; the ID is what they'll keep using.
    username: player.permanentId || player.tempId,
    password,
  });
  await prisma.student.update({
    where: { id: player.id },
    data: { password: await bcrypt.hash(password, 10), credentialsSentAt: new Date() },
  });
}

// ── Background job ──────────────────────────────────────────────────────────────

export interface CredentialsJobState {
  running: boolean;
  startedAt: string | null;
  finishedAt: string | null;
  sent: number;
  failed: number;
  /** Why the last run stopped early, if it did */
  stoppedReason: string | null;
  /** The most recent failures: who and why */
  failures: { name: string; email: string; error: string }[];
}

const job: CredentialsJobState = {
  running: false, startedAt: null, finishedAt: null, sent: 0, failed: 0, stoppedReason: null, failures: [],
};
// Set when a start is requested during a run (e.g. another import finished): the run goes round once more.
let rerun = false;

/** After this many failures in a row the SMTP server is refusing us (most often the provider's daily limit). */
const MAX_CONSECUTIVE_FAILURES = 5;
/** Pause between emails so the SMTP provider doesn't throttle a burst. */
const GAP_MS = 400;
const BATCH = 25;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export const getCredentialsJob = (): CredentialsJobState => ({ ...job, failures: [...job.failures] });

/** Starts emailing everyone not yet emailed. Safe to call any time; a running job just picks up new players too. */
export function startCredentialsJob(): CredentialsJobState {
  if (job.running) {
    rerun = true;
    return getCredentialsJob();
  }
  Object.assign(job, { running: true, startedAt: new Date().toISOString(), finishedAt: null, sent: 0, failed: 0, stoppedReason: null, failures: [] });
  void run();
  return getCredentialsJob();
}

async function run() {
  // Players that failed in this run are skipped until the next run, so one bad address can't stall the rest.
  const skip = new Set<string>();
  let consecutiveFailures = 0;
  try {
    do {
      rerun = false;
      for (;;) {
        const batch = await prisma.student.findMany({
          where: { ...EMAILABLE, credentialsSentAt: null, id: { notIn: [...skip] } },
          select: { id: true, fullName: true, email: true, tempId: true, permanentId: true },
          orderBy: { createdAt: "asc" },
          take: BATCH,
        });
        if (!batch.length) break;
        for (const player of batch) {
          try {
            await sendCredentialsTo(player);
            job.sent++;
            consecutiveFailures = 0;
          } catch (err) {
            const error = err instanceof Error ? err.message : String(err);
            job.failed++;
            consecutiveFailures++;
            skip.add(player.id);
            job.failures = [{ name: player.fullName, email: player.email, error }, ...job.failures].slice(0, 50);
            console.error(`[Credentials] Could not email ${player.email}:`, error);
            if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
              job.stoppedReason = `Stopped after ${MAX_CONSECUTIVE_FAILURES} emails in a row failed (last error: ${error}). The email provider's daily sending limit may have been reached; start again later to continue.`;
              return;
            }
          }
          await sleep(GAP_MS);
        }
      }
    } while (rerun);
  } catch (err) {
    job.stoppedReason = `Stopped by an error: ${err instanceof Error ? err.message : String(err)}`;
    console.error("[Credentials] Job failed:", err);
  } finally {
    job.running = false;
    job.finishedAt = new Date().toISOString();
    console.log(`[Credentials] Run finished: ${job.sent} sent, ${job.failed} failed${job.stoppedReason ? ` (${job.stoppedReason})` : ""}`);
  }
}

// ── Summary for the admin page ─────────────────────────────────────────────────

export async function getCredentialsSummary() {
  const imported: Prisma.StudentWhereInput = { isImported: true, status: "APPROVED" };
  const [total, emailable, sent, profileCompleted, paid, noEmail] = await Promise.all([
    prisma.student.count({ where: imported }),
    prisma.student.count({ where: EMAILABLE }),
    prisma.student.count({ where: { ...EMAILABLE, credentialsSentAt: { not: null } } }),
    prisma.student.count({ where: { ...imported, profileCompletedAt: { not: null } } }),
    prisma.student.count({ where: { ...imported, isPaid: true } }),
    prisma.student.findMany({
      where: { ...imported, ...PLACEHOLDER_EMAIL },
      select: {
        id: true, fullName: true, tempId: true, permanentId: true, mobileNumber: true, alternateMobileNumber: true,
        club: { select: { name: true } }, district: { select: { name: true } },
      },
      orderBy: { fullName: "asc" },
    }),
  ]);
  return {
    total,
    emailable,
    sent,
    pending: emailable - sent,
    profileCompleted,
    paid,
    noEmail: noEmail.map((p) => ({
      id: p.id,
      fullName: p.fullName,
      username: p.permanentId || p.tempId,
      // Imports store "PND…" when no mobile was given
      mobile: !p.mobileNumber.startsWith("PND") ? p.mobileNumber : p.alternateMobileNumber || null,
      club: p.club?.name ?? null,
      district: p.district?.name ?? null,
    })),
    job: getCredentialsJob(),
  };
}

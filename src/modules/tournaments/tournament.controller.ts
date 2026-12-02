import type { Request, Response } from "express";
import prisma from "../../database/prisma.js";
import { getRazorpay, getRazorpayKeySecret, sendPaymentNotConfigured } from "../../config/razorpay.js";
import { recordCheckoutPayment } from "../payments/ledger.service.js";
import crypto from "crypto";
import bcrypt from "bcrypt";
import xlsx from "xlsx";
import fs from "fs";
import { PDFDocument, rgb, StandardFonts } from "pdf-lib";
import { sendNotificationToUser } from "../../socket/socket.js";
import { sendEventRegistrationEmail, sendNewTournamentAnnouncement } from "../../config/mailer.js";
import { resolveMapLink } from "../../helpers/mapLink.helper.js";
import { findOfficial } from "../../helpers/official.helper.js";
import { awardTournamentPoints, awardPlayerTournamentPoints } from "../points/points.service.js";
import { startCredentialsJob } from "../onboarding/importedCredentials.service.js";
import { eligibleAgeGroups, findAgeGroup, normalizeCategoryInput, ownAgeGroup, resolveAgeGroup, tournamentAgeGroups, weightCategoryFor, weightClasses, yearInIndia } from "./categories.js";

// Age groups and weight classes live in ./categories.ts (ported from the standalone tournament app):
// age = tournament year − birth year, so nothing is hard-coded to one season.
export const getAgeGroup = (dob: Date | null, category?: string, onDate: Date = new Date()): string => {
  const r = resolveAgeGroup(dob, { date: onDate }, category);
  if ("ageGroup" in r) return r.ageGroup;
  return (dob && ownAgeGroup(dob, onDate)) || category || "Senior";
};

export const getWeightCategory = (weightKg: number, gender: string, ageGroup: string): string =>
  weightCategoryFor(weightKg, gender, ageGroup);

// ─── HELPER: Create or Get Tournament Draw ──────────────────────────────────
const createOrGetDraw = async (tournamentId: string, gender: string, ageGroup: string, weightCategory: string, exactAge: number = 0) => {
  try {
    const draw = await prisma.tournamentDraw.upsert({
      where: {
        tournamentId_ageGroup_exactAge_gender_weightCategory: {
          tournamentId,
          ageGroup,
          exactAge,
          gender,
          weightCategory,
        },
      },
      update: {}, // No update needed, just get existing
      create: {
        tournamentId,
        ageGroup,
        exactAge,
        gender,
        weightCategory,
        rounds: { participants: [] }, // Initialize empty rounds
      },
    });
    return draw;
  } catch (error) {
    console.error("Error creating/getting draw:", error);
    return null;
  }
};

// ─── Zone rules ──────────────────────────────────────────────────────────────
// Zonal tournaments store the zone name (District.zoneName) as zoneId.
// State-level roles may use any zone; everyone else only their own district's zone.
const ZONE_OFFICER_ROLES = ["ZONE_PRESIDENT", "ZONE_SECRETARY"];
const STATE_WIDE_ROLES = ["STATE_PRESIDENT", "STATE_SECRETARY", "CEO", "SUPER_ADMIN"];

const DISTRICT_OFFICER_ROLES = ["DISTRICT_PRESIDENT", "DISTRICT_SECRETARY"];

/** The user's own district — officials use their assigned district, as at login. */
async function getUserDistrictId(userId: string, role: string): Promise<string | null> {
  if (role === "CLUB") {
    const club = await prisma.club.findUnique({ where: { id: userId }, select: { districtId: true } });
    return club?.districtId ?? null;
  }
  const official = await findOfficial(userId);
  return official?.assignedDistrictId ?? official?.districtId ?? null;
}

/** Zone of the user's own district. */
async function getUserZoneName(userId: string, role: string): Promise<string | null> {
  const districtId = await getUserDistrictId(userId, role);
  if (!districtId) return null;
  const district = await prisma.district.findUnique({ where: { id: districtId }, select: { zoneName: true } });
  return district?.zoneName ?? null;
}

type ManagedTournament = { clubId: string | null; officialId: string | null; officialCoachId?: string | null; level?: string | null; zoneId?: string | null; districtId?: string | null };

/**
 * Who may run a tournament (edit it, handle registrations, mats, draws, results):
 * Super Admin / CEO, its creator or host club, the zone officers of a zonal
 * tournament's zone, and the district officers of a district tournament's district.
 * So a zonal/district tournament the Super Admin creates is handed to that zone's
 * or district's president and secretary — and no other officials.
 */
export async function canManageTournament(userId: string, role: string, t: ManagedTournament): Promise<boolean> {
  if (role === "SUPER_ADMIN" || role === "CEO") return true;
  if (t.clubId === userId || t.officialId === userId || t.officialCoachId === userId) return true;
  if (ZONE_OFFICER_ROLES.includes(role) && t.level === "ZONE" && t.zoneId) {
    return (await getUserZoneName(userId, role)) === t.zoneId;
  }
  if (DISTRICT_OFFICER_ROLES.includes(role) && t.level === "DISTRICT" && t.districtId) {
    return (await getUserDistrictId(userId, role)) === t.districtId;
  }
  return false;
}

/** Returns an error message when a zonal tournament's zone isn't allowed for this user, else null. */
async function checkTournamentZone(userId: string, role: string, level: string, zoneId: string | null | undefined): Promise<string | null> {
  if (level !== "ZONE") return null;
  if (!zoneId) return "Select a zone for a zonal tournament";
  const zoneExists = await prisma.district.findFirst({ where: { zoneName: zoneId }, select: { id: true } });
  if (!zoneExists) return `Unknown zone "${zoneId}"`;
  if (STATE_WIDE_ROLES.includes(role)) return null;
  const ownZone = await getUserZoneName(userId, role);
  return ownZone === zoneId ? null : `You can only hold zonal tournaments in your own zone${ownZone ? ` (${ownZone})` : ""}`;
}

// ─── CLUB: Create Tournament ─────────────────────────────────────────────────
const TOURNAMENT_LEVELS = ["CLUB", "DISTRICT", "ZONE", "STATE", "NATIONAL", "OTHER"];

/** The level's name when the level is OTHER (required then), else null. */
function resolveLevelOther(level: unknown, levelOther: unknown): { value: string | null } | { error: string } {
  if (!TOURNAMENT_LEVELS.includes(String(level))) return { error: "Choose a valid level" };
  if (level !== "OTHER") return { value: null };
  const name = String(levelOther ?? "").trim().replace(/\s+/g, " ");
  if (name.length < 2 || name.length > 60) return { error: "Enter the level name for \"Other\" (2–60 characters)" };
  return { value: name };
}

export const createTournament = async (req: Request, res: Response) => {
  const { userId, role } = (req as any).user;
  const isCoachOfficial = (req as any).user.accountType === "COACH";

  const isClub = role === "CLUB";
  const isOfficial = ["DISTRICT_PRESIDENT", "DISTRICT_SECRETARY", "ZONE_PRESIDENT", "ZONE_SECRETARY", "STATE_PRESIDENT", "STATE_SECRETARY", "CEO", "SUPER_ADMIN"].includes(role);

  if (!isClub && !isOfficial) {
    return res.status(403).json({ error: "Only clubs or authorized officials can create tournaments" });
  }

  const { title, dateFrom, dateTo, location, description, entryFee, numberOfMats, ageFrom, ageTo, category, gender, allowBPL, beltEligibility, bannerImage, level, levelOther, zoneId, districtId: requestedDistrictId, clubId: requestedClubId, mapLink } = req.body;

  if (!title || !dateFrom || !location || !description || entryFee === undefined || !level) {
    return res.status(400).json({ error: "Required fields missing" });
  }
  const categories = normalizeCategoryInput(category);
  if ("error" in categories) return res.status(400).json({ error: categories.error });
  if (!categories.value) return res.status(400).json({ error: "Pick at least one age group" });
  const levelName = resolveLevelOther(level, levelOther);
  if ("error" in levelName) return res.status(400).json({ error: levelName.error });
  const fee = Number(entryFee);
  if (entryFee === "" || !Number.isInteger(fee) || fee < 0) return res.status(400).json({ error: "Entry fee must be a whole number of rupees (0 for a free tournament)" });
  if (dateTo && new Date(dateTo) < new Date(dateFrom)) return res.status(400).json({ error: "The end date cannot be before the start date" });

  try {
    const map = resolveMapLink(mapLink);
    if (map.error) return res.status(400).json({ error: map.error });

    const zoneError = await checkTournamentZone(userId, role, level, zoneId);
    if (zoneError) return res.status(403).json({ error: zoneError });

    // Work out which district / host club the tournament belongs to, so the right
    // district officers (or club) manage it — whoever created it.
    let districtId: string | null = null;
    let hostClubId: string | null = isClub ? userId : null;
    if (level === "DISTRICT") {
      const ownDistrict = STATE_WIDE_ROLES.includes(role) ? null : await getUserDistrictId(userId, role);
      districtId = requestedDistrictId || ownDistrict;
      if (!districtId) return res.status(400).json({ error: "Select a district for a district tournament" });
      const district = await prisma.district.findUnique({ where: { id: districtId }, select: { zoneName: true } });
      if (!district) return res.status(400).json({ error: "Unknown district" });
      if (!STATE_WIDE_ROLES.includes(role)) {
        // Zone officers may pick any district in their zone; clubs and district officers only their own.
        const allowed = ZONE_OFFICER_ROLES.includes(role)
          ? district.zoneName === (await getUserZoneName(userId, role))
          : districtId === ownDistrict;
        if (!allowed) return res.status(403).json({ error: "You can only hold district tournaments in your own district" });
      }
    } else if (level === "CLUB" && !isClub) {
      if (!requestedClubId) return res.status(400).json({ error: "Select the host club" });
      const club = await prisma.club.findUnique({ where: { id: requestedClubId }, select: { id: true, districtId: true } });
      if (!club) return res.status(400).json({ error: "Unknown club" });
      hostClubId = club.id;
      districtId = club.districtId ?? null;
    }

    // Initial approval setup based on level
    let districtApproval = level === "NATIONAL" ? "PENDING" : "APPROVED";
    let stateApproval = ["NATIONAL", "STATE", "ZONE", "DISTRICT"].includes(level) ? "PENDING" : "APPROVED";
    let superAdminApproval = "PENDING";
    let ceoApproval = ["NATIONAL", "STATE", "ZONE"].includes(level) ? "PENDING" : "NOT_REQUIRED";
    // Zonal tournaments are first approved by the zone officers of that zone,
    // unless a zone officer (or someone above) created it.
    const zoneApproval = level === "ZONE" && !ZONE_OFFICER_ROLES.includes(role) && !STATE_WIDE_ROLES.includes(role) ? "PENDING" : "NOT_REQUIRED";
    let initialStatus = "PENDING";

    if (isOfficial) {
      if (role === "STATE_PRESIDENT" || role === "STATE_SECRETARY" || role === "CEO" || role === "SUPER_ADMIN") {
        districtApproval = "NOT_REQUIRED";
        stateApproval = "NOT_REQUIRED";
      } else if (role === "DISTRICT_PRESIDENT" || role === "DISTRICT_SECRETARY" || role === "ZONE_PRESIDENT" || role === "ZONE_SECRETARY") {
        districtApproval = "NOT_REQUIRED";
        // stateApproval remains PENDING
      }

      // Super Admin sits above the approval chain — their own tournaments
      // shouldn't wait in their own (or anyone else's) approval queue.
      if (role === "SUPER_ADMIN") {
        districtApproval = "APPROVED";
        stateApproval = "APPROVED";
        superAdminApproval = "APPROVED";
        ceoApproval = "APPROVED";
        initialStatus = "APPROVED";
      }
    }

    const tournament = await prisma.tournament.create({
      data: {
        title,
        date: new Date(dateFrom),
        dateTo: dateTo ? new Date(dateTo) : null,
        location,
        description,
        entryFee: Number(entryFee),
        numberOfMats: numberOfMats ? Number(numberOfMats) : 1,
        ageFrom: Number(ageFrom || 0),
        ageTo: Number(ageTo || 100),
        category: categories.value,
        gender: gender || "BOTH",
        allowBPL: Boolean(allowBPL),
        beltEligibility: beltEligibility || null,
        bannerImage: bannerImage || null,
        mapLink: map.mapLink ?? null,
        level,
        levelOther: levelName.value,
        zoneId: level === "ZONE" ? zoneId : null,
        districtId,
        clubId: hostClubId,
        officialId: (isOfficial && role !== "SUPER_ADMIN" && !isCoachOfficial) ? userId : null,
        officialCoachId: isCoachOfficial ? userId : null,
        status: initialStatus as any,
        districtApproval: districtApproval as any,
        zoneApproval: zoneApproval as any,
        stateApproval: stateApproval as any,
        superAdminApproval: superAdminApproval as any,
        ceoApproval: ceoApproval as any,
      },
    });

    if (isClub) {
      // Notify all paid players of this club who are currently online
      const paidPlayers = await prisma.student.findMany({
        where: { clubId: userId, isPaid: true, status: "APPROVED" },
        select: { id: true, fullName: true },
      });

      for (const player of paidPlayers) {
        sendNotificationToUser(player.id, {
          type: "NEW_TOURNAMENT",
          message: `Your club has proposed a new tournament: "${title}" on ${new Date(dateFrom).toLocaleDateString("en-IN")}. It is currently waiting for approvals.`,
          tournamentId: tournament.id,
          createdAt: new Date().toISOString(),
        });
      }
    }

    return res.status(201).json({ message: "Tournament created successfully", tournament });
  } catch (error) {
    console.error("Error creating tournament:", error);
    return res.status(500).json({ error: "Internal Server Error" });
  }
};

// ─── START TOURNAMENT (Close Registrations) ──────────────────────────────────
export const startTournament = async (req: Request, res: Response) => {
  const { userId, role } = (req as any).user;
  const id = req.params.id as string;

  try {
    const tournament = await prisma.tournament.findUnique({ where: { id } });
    if (!tournament) return res.status(404).json({ error: "Tournament not found" });

    if (!(await canManageTournament(userId, role, tournament))) {
      return res.status(403).json({ error: "You don't have permission to close registration for this tournament" });
    }

    // Closes registration only; weigh-in opens next, and each category is started separately.
    const updated = await prisma.tournament.update({
      where: { id },
      data: { registrationClosed: true }
    });

    return res.json({ message: "Registration closed. Weigh-in is open.", tournament: updated });
  } catch (error) {
    console.error("Error starting tournament:", error);
    return res.status(500).json({ error: "Internal Server Error" });
  }
};

// ─── CLUB: Get My Tournaments ────────────────────────────────────────────────
export const getClubTournaments = async (req: Request, res: Response) => {
  const { userId, role } = (req as any).user;

  const isClub = role === "CLUB";
  const isOfficial = ["DISTRICT_PRESIDENT", "DISTRICT_SECRETARY", "ZONE_PRESIDENT", "ZONE_SECRETARY", "STATE_PRESIDENT", "STATE_SECRETARY", "CEO", "SUPER_ADMIN"].includes(role);

  if (!isClub && !isOfficial) {
    return res.status(403).json({ error: "Access denied" });
  }

  try {
    let whereClause: any = isClub
      ? { clubId: userId }
      : (role === "SUPER_ADMIN" ? { officialId: null, officialCoachId: null, clubId: null } : { OR: [{ officialId: userId }, { officialCoachId: userId }] });

    // Zone / district officers also manage every zonal / district tournament held
    // in their zone / district — including ones the Super Admin created for them.
    if (ZONE_OFFICER_ROLES.includes(role)) {
      const ownZone = await getUserZoneName(userId, role);
      if (ownZone) whereClause = { OR: [{ officialId: userId }, { officialCoachId: userId }, { level: "ZONE", zoneId: ownZone }] };
    } else if (DISTRICT_OFFICER_ROLES.includes(role)) {
      const ownDistrict = await getUserDistrictId(userId, role);
      if (ownDistrict) whereClause = { OR: [{ officialId: userId }, { officialCoachId: userId }, { level: "DISTRICT", districtId: ownDistrict }] };
    }

    const tournaments = await prisma.tournament.findMany({
      where: whereClause,
      include: {
        _count: { select: { registrations: true } },
        registrations: { where: { status: "PENDING" }, select: { id: true }, take: 1 },
        club: { select: { name: true, district: { select: { id: true, name: true, zoneName: true } } } },
        official: { select: { assignedDistrict: { select: { id: true, name: true, zoneName: true } }, district: { select: { id: true, name: true, zoneName: true } } } },
        officialCoach: { select: { assignedDistrict: { select: { id: true, name: true, zoneName: true } }, district: { select: { id: true, name: true, zoneName: true } } } },
        district: { select: { id: true, name: true, zoneName: true } },
      },
      orderBy: { date: "asc" },
    });

    const result = tournaments.map((t: any) => ({
      ...t,
      registrationCount: t._count.registrations,
      hasPendingPlayers: t.registrations.length > 0,
      official: t.official ?? t.officialCoach ?? null,
      officialCoach: undefined,
      registrations: undefined,
      _count: undefined,
    }));

    return res.json(result);
  } catch (error) {
    console.error("Error fetching club tournaments:", error);
    return res.status(500).json({ error: "Internal Server Error" });
  }
};

// ─── CLUB: Get All Approved Tournaments ──────────────────────────────────────
export const getApprovedTournaments = async (req: Request, res: Response) => {
  const { role } = (req as any).user;

  if (role !== "CLUB") {
    return res.status(403).json({ error: "Access denied" });
  }

  try {
    const tournaments = await prisma.tournament.findMany({
      where: { status: "APPROVED" },
      include: {
        _count: { select: { registrations: true } },
        registrations: { where: { status: "PENDING" }, select: { id: true }, take: 1 },
        club: { select: { name: true, district: { select: { name: true } } } },
      },
      orderBy: { date: "desc" },
    });

    const result = tournaments.map((t: any) => ({
      ...t,
      registrationCount: t._count.registrations,
      hasPendingPlayers: t.registrations.length > 0,
      official: t.official ?? t.officialCoach ?? null,
      officialCoach: undefined,
      registrations: undefined,
      _count: undefined,
    }));

    return res.json(result);
  } catch (error) {
    console.error("Error fetching approved tournaments:", error);
    return res.status(500).json({ error: "Internal Server Error" });
  }
};

// ─── CLUB: Get Registrations for a Tournament ────────────────────────────────
export const getTournamentRegistrations = async (req: Request, res: Response) => {
  const { userId, role } = (req as any).user;
  const id = req.params.id as string;

  const isClub = role === "CLUB";
  const isOfficial = ["DISTRICT_PRESIDENT", "DISTRICT_SECRETARY", "ZONE_PRESIDENT", "ZONE_SECRETARY", "STATE_PRESIDENT", "STATE_SECRETARY", "CEO", "SUPER_ADMIN"].includes(role);

  if (!isClub && !isOfficial) {
    return res.status(403).json({ error: "Access denied" });
  }

  try {
    const tournament = await prisma.tournament.findUnique({ where: { id } });
    if (!tournament) return res.status(404).json({ error: "Tournament not found" });
    // State officials may look at any tournament's registrations; changing them needs canManageTournament.
    if (!STATE_WIDE_ROLES.includes(role) && !(await canManageTournament(userId, role, tournament))) {
      return res.status(403).json({ error: "This tournament does not belong to you" });
    }

    const registrations = await prisma.tournamentRegistration.findMany({
      where: { tournamentId: id },
      include: {
        player: {
          select: { id: true, fullName: true, permanentId: true, tempId: true, email: true, gender: true, age: true, dob: true, belt: true, club: { select: { id: true, name: true } }, district: { select: { name: true } }, representingDistrict: { select: { name: true } } },
        },
        coach: { select: { id: true, fullName: true } }
      },
      orderBy: { createdAt: "asc" },
    });

    const formattedRegistrations = registrations.map((reg: any) => ({
      ...reg,
      ageGroup: reg.ageGroup || getAgeGroup(reg.player.dob)
    }));

    return res.json(formattedRegistrations);
  } catch (error) {
    console.error("Error fetching tournament registrations:", error);
    return res.status(500).json({ error: "Internal Server Error" });
  }
};

// ─── CLUB: Get Messages for a Registration ───────────────────────────────────
export const getRegistrationMessages = async (req: Request, res: Response) => {
  const regId = req.params.regId as string;
  try {
    const messages = await prisma.tournamentRegistrationMessage.findMany({
      where: { registrationId: regId },
      orderBy: { createdAt: "asc" },
    });
    return res.json(messages);
  } catch (error) {
    console.error("Error fetching registration messages:", error);
    return res.status(500).json({ error: "Internal Server Error" });
  }
};

// ─── CLUB: Approve or Reject a Registration ──────────────────────────────────
export const updateRegistrationStatus = async (req: Request, res: Response) => {
  const { userId, role } = (req as any).user;
  const tournamentId = req.params.id as string;
  const regId = req.params.regId as string;
  const { status, message } = req.body;

  const isClub = role === "CLUB";
  const isOfficial = ["DISTRICT_PRESIDENT", "DISTRICT_SECRETARY", "ZONE_PRESIDENT", "ZONE_SECRETARY", "STATE_PRESIDENT", "STATE_SECRETARY", "CEO", "SUPER_ADMIN"].includes(role);

  if (!isClub && !isOfficial) {
    return res.status(403).json({ error: "Access denied" });
  }

  if (!["APPROVED", "REJECTED"].includes(status)) {
    return res.status(400).json({ error: "Status must be APPROVED or REJECTED" });
  }

  try {
    const tournament = await prisma.tournament.findUnique({ where: { id: tournamentId } });
    if (!tournament) return res.status(404).json({ error: "Tournament not found" });
    if (!(await canManageTournament(userId, role, tournament))) return res.status(403).json({ error: "This tournament does not belong to you" });

    const existingRegistration = await prisma.tournamentRegistration.findUnique({
      where: { id: regId },
      include: { player: { select: { id: true, fullName: true, email: true } } },
    });
    
    if (!existingRegistration) return res.status(404).json({ error: "Registration not found" });
    if (existingRegistration.status === status) {
      return res.json({ message: `Registration is already ${status.toLowerCase()}`, registration: existingRegistration });
    }

    const registration = await prisma.tournamentRegistration.update({
      where: { id: regId },
      data: { status },
      include: { player: { select: { id: true, fullName: true, email: true } } },
    });

    const defaultNotificationMsg = status === "APPROVED"
      ? `Your registration for "${tournament.title}" has been approved by the club!`
      : `Your registration for "${tournament.title}" has been rejected by the club.`;

    const defaultChatMsg = status === "APPROVED"
      ? `Registration Approved.`
      : `Registration Rejected.`;

    const finalNotificationMsg = message?.trim() || defaultNotificationMsg;
    const finalChatMsg = message?.trim() || defaultChatMsg;

    // Save message to DB as a chat record
    await prisma.tournamentRegistrationMessage.create({
      data: {
        registrationId: regId,
        senderRole: role,
        senderName: "Club",
        message: `[${status}] ${finalChatMsg}`,
      },
    });

    sendNotificationToUser(registration.playerId, {
      type: "TOURNAMENT_REG_UPDATE",
      message: finalNotificationMsg,
      tournamentId,
      createdAt: new Date().toISOString(),
    });

    if (status === "APPROVED" && registration.player.email) {
      try {
        await sendEventRegistrationEmail({
          toEmail: registration.player.email,
          toName: registration.player.fullName,
          eventName: tournament.title,
          eventDate: new Date(tournament.date).toLocaleDateString("en-IN"),
          eventLocation: tournament.location,
          amountPaid: tournament.entryFee,
          paymentId: registration.paymentId || "Free/BPL Registration",
        });
      } catch (err) {
        console.error("Failed to send approval email:", err);
      }
    }

    return res.json({ message: `Registration ${status.toLowerCase()} successfully`, registration });
  } catch (error) {
    console.error("Error updating registration status:", error);
    return res.status(500).json({ error: "Internal Server Error" });
  }
};

export const disqualifyRegistration = async (req: Request, res: Response) => {
  const regId = req.params.regId as string;
  const { currentWeight, reason, note } = req.body;
  const { userId, role } = (req as any).user;
  // WEIGHT = failed the weigh-in limit (default, needs the weight); ABSENT = did not report
  const absent = reason === "ABSENT";
  if (!absent && (currentWeight === undefined || currentWeight === null || currentWeight === "")) {
    return res.status(400).json({ error: "Enter the weigh-in weight, or choose Absent" });
  }

  try {
    const registration = await prisma.tournamentRegistration.findUnique({
      where: { id: regId },
      include: { tournament: true, player: true },
    });

    if (!registration) return res.status(404).json({ error: "Registration not found" });
    if (!(await canManageTournament(userId, role, registration.tournament))) {
      return res.status(403).json({ error: "Unauthorized" });
    }
    // Absent = not at the tournament at all, so every category the player entered goes too.
    const others = absent
      ? await prisma.tournamentRegistration.findMany({
          where: { tournamentId: registration.tournamentId, playerId: registration.playerId, id: { not: regId }, status: { not: "DISQUALIFIED" } },
          select: { id: true },
        })
      : [];
    if (registration.status === "DISQUALIFIED" && others.length === 0) {
      return res.status(400).json({ error: "This player is already disqualified" });
    }
    const regIds = [...(registration.status === "DISQUALIFIED" ? [] : [regId]), ...others.map((r) => r.id)];

    const message = absent
      ? `Player was disqualified: absent (did not report for the tournament).${note ? ` Note: ${String(note).slice(0, 300)}` : ""}`
      : `Player was disqualified. Actual weigh-in weight: ${currentWeight}kg.`;
    await prisma.$transaction([
      prisma.tournamentRegistrationMessage.createMany({
        data: regIds.map((id) => ({ registrationId: id, senderRole: "SYSTEM", senderName: "Tournament Admin", message })),
      }),
      prisma.tournamentRegistration.updateMany({
        where: { id: { in: regIds } },
        data: {
          status: "DISQUALIFIED",
          weighInStatus: "DISQUALIFIED",
          weighedAt: new Date(),
          ...(!absent && currentWeight && { weighInWeight: String(currentWeight) }),
        },
      }),
    ]);
    const updated = await prisma.tournamentRegistration.findUnique({ where: { id: regId } });

    // A disqualified player earns no points from this tournament (only this player's points change).
    await awardPlayerTournamentPoints(registration.tournamentId, registration.playerId);

    const extra = regIds.length - 1;
    return res.json({
      message: absent
        ? `Player disqualified as absent${extra > 0 ? ` in all ${regIds.length} of their categories` : ""}`
        : "Player disqualified",
      registration: updated,
      disqualifiedRegIds: regIds,
    });
  } catch (error) {
    console.error("Error disqualifying registration:", error);
    return res.status(500).json({ error: "Internal Server Error" });
  }
};

/**
 * Undo a disqualification (wrong player, mistake at the scale, absent player turned up): back to
 * APPROVED with the weigh-in cleared, so the player is weighed again (or disqualified again).
 */
export const reinstateRegistration = async (req: Request, res: Response) => {
  const regId = req.params.regId as string;
  const { userId, role } = (req as any).user;
  const note = String(req.body?.note ?? "").trim().slice(0, 300);
  try {
    const registration = await prisma.tournamentRegistration.findUnique({ where: { id: regId }, include: { tournament: true } });
    if (!registration) return res.status(404).json({ error: "Registration not found" });
    if (!(await canManageTournament(userId, role, registration.tournament))) {
      return res.status(403).json({ error: "Unauthorized" });
    }
    if (registration.tournament.status === "CLOSED") return res.status(400).json({ error: "This tournament is already completed" });
    if (registration.status !== "DISQUALIFIED") return res.status(400).json({ error: "This player is not disqualified" });

    const updated = await prisma.tournamentRegistration.update({
      where: { id: regId },
      data: { status: "APPROVED", weighInStatus: null, weighInWeight: null, weighedAt: null },
    });
    await prisma.tournamentRegistrationMessage.create({
      data: {
        registrationId: regId,
        senderRole: "SYSTEM",
        senderName: "Tournament Admin",
        message: `Disqualification removed; player reinstated for weigh-in.${note ? ` Note: ${note}` : ""}`,
      },
    });
    await awardPlayerTournamentPoints(updated.tournamentId, updated.playerId);
    return res.json({ message: "Player reinstated: weigh them in again", registration: updated });
  } catch (error) {
    console.error("Error reinstating registration:", error);
    return res.status(500).json({ error: "Internal Server Error" });
  }
};

// True once a category's bracket has been generated — from then on players
// can't be moved into or out of it without resetting the draw.
async function hasGeneratedDraw(tournamentId: string, ageGroup: string, gender: string, weightCategory: string): Promise<boolean> {
  const draws = await prisma.tournamentDraw.findMany({
    where: { tournamentId, ageGroup, gender, weightCategory },
    select: { rounds: true },
  });
  return draws.some(d => {
    let rounds: unknown = d.rounds;
    if (typeof rounds === "string") {
      try { rounds = JSON.parse(rounds); } catch { return false; }
    }
    return Array.isArray(rounds) && rounds.length > 0;
  });
}

// ─── Moving a player between drawn categories ────────────────────────────────
type MoveCat = { ageGroup: string; weightCategory: string };
const isRRRounds = (rounds: any[]) => {
  const id: string = rounds?.[0]?.[0]?.matchId ?? "";
  return id.startsWith("rr_") && !id.startsWith("rr_rep") && !id.startsWith("rr_bronze");
};
const playedMatch = (m: any) => m?.status === "IN_PROGRESS" || (m?.status === "COMPLETED" && !m.slotA?.isBye && !m.slotB?.isBye);
const BYE = { playerId: null, playerName: "BYE", club: "", isBye: true };
const TBD = { playerId: null, playerName: "TBD", club: "", isBye: false };
const parseRounds = (r: unknown): any[] => {
  let x = r;
  if (typeof x === "string") { try { x = JSON.parse(x); } catch { x = []; } }
  return Array.isArray(x) ? JSON.parse(JSON.stringify(x)) : [];
};

/** Takes the player out of a draw: first-round place becomes a BYE (round robin: their matches go). */
function removeFromRounds(rounds: any[], playerId: string): { rounds: any[]; error?: string } {
  const all = rounds.flat();
  if (all.some((m: any) => playedMatch(m) && (m.slotA?.playerId === playerId || m.slotB?.playerId === playerId))) {
    return { rounds, error: "has already played in this category" };
  }
  if (isRRRounds(rounds)) {
    const kept = rounds.map((r: any[]) => r.filter((m: any) => m.slotA?.playerId !== playerId && m.slotB?.playerId !== playerId)).filter((r: any[]) => r.length > 0);
    return { rounds: kept };
  }
  // elimination: their first-round slot becomes a BYE; anywhere they had already been moved on
  // (through a BYE) goes back to TBD so the bracket re-advances from the first round
  const first = rounds[0] ?? [];
  for (const m of first) {
    for (const side of ["slotA", "slotB"]) {
      if (m[side]?.playerId === playerId) {
        m[side] = { ...BYE };
        m.status = "PENDING"; m.winnerId = null;
      }
    }
  }
  for (let ri = 1; ri < rounds.length; ri++) {
    for (const m of rounds[ri]) {
      for (const side of ["slotA", "slotB"]) if (m[side]?.playerId === playerId) m[side] = { ...TBD };
      if (m.winnerId === playerId) { m.status = "PENDING"; m.winnerId = null; }
    }
  }
  return { rounds };
}

/** Puts the player into a draw: a free BYE place (elimination) or a match with everyone (round robin). */
function addToRounds(rounds: any[], slot: any): { rounds: any[]; error?: string } {
  const pid = slot.playerId;
  if (rounds.flat().some((m: any) => m.slotA?.playerId === pid || m.slotB?.playerId === pid)) return { rounds };
  if (isRRRounds(rounds)) {
    const pool: any[] = [];
    for (const m of rounds.flat()) for (const sd of [m.slotA, m.slotB]) if (sd?.playerId && !pool.some((p) => p.playerId === sd.playerId)) pool.push(sd);
    let number = Math.max(0, ...rounds.flat().map((m: any) => Number(m.matchNumber) || 0));
    const stamp = Date.now();
    const busy = (r: any[], id: string) => r.some((m: any) => m.slotA?.playerId === id || m.slotB?.playerId === id);
    for (const opp of pool) {
      let ri = rounds.findIndex((r: any[]) => !r.some(playedMatch) && !busy(r, pid) && !busy(r, opp.playerId));
      if (ri < 0) { rounds.push([]); ri = rounds.length - 1; }
      number += 1;
      rounds[ri].push({
        matchId: `rr_r${ri + 1}_m${rounds[ri].length + 1}_${stamp}_${number}`, round: ri + 1, matchNumber: number,
        matNumber: rounds[0]?.[0]?.matNumber ?? 1, status: "PENDING", winnerId: null,
        slotA: { ...opp }, slotB: { ...slot },
      });
    }
    return { rounds };
  }
  // elimination: prefer a BYE facing a real player (a real fight), then an empty BYE v BYE place
  const first = rounds[0] ?? [];
  const nextFree = (mi: number) => {
    const nm = rounds[1]?.[Math.floor(mi / 2)];
    return !nm || !playedMatch(nm);
  };
  const pickMatch = (wantOpponent: boolean) => first.findIndex((m: any, mi: number) => {
    const byes = [m.slotA?.isBye, m.slotB?.isBye].filter(Boolean).length;
    return nextFree(mi) && (wantOpponent ? byes === 1 : byes === 2);
  });
  let mi = pickMatch(true);
  if (mi < 0) mi = pickMatch(false);
  if (mi < 0) return { rounds, error: "has no free place (no BYE left)" };
  const m = first[mi];
  const side = m.slotA?.isBye ? "slotA" : "slotB";
  m[side] = { ...slot };
  m.status = "PENDING"; m.winnerId = null;
  // whoever had been moved on through that BYE goes back to TBD in the next round
  const nm = rounds[1]?.[Math.floor(mi / 2)];
  if (nm) { nm[mi % 2 === 0 ? "slotA" : "slotB"] = { ...TBD }; nm.status = "PENDING"; nm.winnerId = null; }
  return { rounds };
}

/**
 * Moves a registration's player out of the old category's draw and into the new one's (when those
 * draws exist), so a weight / age-group change no longer needs the draws reset. Refuses (no change)
 * if the player already fought in the old category or the new bracket has no free place.
 */
async function movePlayerBetweenDraws(tournamentId: string, gender: string, playerId: string, from: MoveCat, to: MoveCat): Promise<string | null> {
  const student = await prisma.student.findUnique({
    where: { id: playerId },
    select: { fullName: true, club: { select: { name: true } }, district: { select: { name: true } }, coach: { select: { fullName: true } } },
  });
  const slot = {
    playerId, playerName: student?.fullName ?? "Player", club: student?.club?.name || student?.district?.name || "",
    isBye: false, coachName: student?.coach?.fullName || "",
  };
  const draws = await prisma.tournamentDraw.findMany({ where: { tournamentId, gender, OR: [from, to] } });
  const updates: { id: string; rounds: any[] }[] = [];

  for (const d of draws.filter((x) => x.ageGroup === from.ageGroup && x.weightCategory === from.weightCategory)) {
    const rounds = parseRounds(d.rounds);
    if (!rounds.flat().some((m: any) => m.slotA?.playerId === playerId || m.slotB?.playerId === playerId)) continue;
    const r = removeFromRounds(rounds, playerId);
    if (r.error) return `${slot.playerName} ${r.error} (${from.ageGroup} ${from.weightCategory}) and can't be moved`;
    updates.push({ id: d.id, rounds: r.rounds });
  }
  const target = draws.find((x) => x.ageGroup === to.ageGroup && x.weightCategory === to.weightCategory && parseRounds(x.rounds).length > 0);
  if (target) {
    const r = addToRounds(parseRounds(target.rounds), slot);
    if (r.error) return `The ${to.ageGroup} ${to.weightCategory} draw ${r.error}. Redraw that category to add ${slot.playerName}.`;
    updates.push({ id: target.id, rounds: r.rounds });
  }
  await prisma.$transaction(updates.map((u) => prisma.tournamentDraw.update({ where: { id: u.id }, data: { rounds: u.rounds } })));
  return null;
}

// ─── CLUB/OFFICIAL: Weigh-In a Registration ──────────────────────────────────
// After the tournament starts (registration closed) every player is weighed
// before their category's draw; the scale weight decides the weight class.
//   CHECK   → reports the class the weight falls in (nothing is saved)
//   CONFIRM → the weight fits the registered class: cleared to play
//   MOVE    → moved to the class (and, optionally, age group) the weight fits
// A player who can't be moved is disqualified through the /disqualify route.
export const weighInRegistration = async (req: Request, res: Response) => {
  const { userId, role } = (req as any).user;
  const tournamentId = req.params.id as string;
  const regId = req.params.regId as string;
  const { actualWeight, action, ageGroup: requestedAgeGroup } = req.body;

  const w = Number(actualWeight);
  if (!Number.isFinite(w) || w < 10 || w > 250) {
    return res.status(400).json({ error: "Enter the scale weight in kg (10–250)" });
  }
  if (!["CHECK", "CONFIRM", "MOVE"].includes(action)) {
    return res.status(400).json({ error: "action must be CHECK, CONFIRM or MOVE" });
  }

  try {
    const tournament = await prisma.tournament.findUnique({ where: { id: tournamentId } });
    if (!tournament) return res.status(404).json({ error: "Tournament not found" });
    if (!(await canManageTournament(userId, role, tournament))) {
      return res.status(403).json({ error: "This tournament does not belong to you" });
    }
    if (!tournament.registrationClosed) {
      return res.status(400).json({ error: "Start the tournament (close registration) before weigh-in" });
    }
    if (tournament.status === "CLOSED") {
      return res.status(400).json({ error: "This tournament is already completed" });
    }

    const registration = await prisma.tournamentRegistration.findUnique({
      where: { id: regId },
      include: { player: { select: { fullName: true, dob: true, gender: true } } },
    });
    if (!registration || registration.tournamentId !== tournamentId) {
      return res.status(404).json({ error: "Registration not found" });
    }
    if (registration.status !== "APPROVED") {
      return res.status(400).json({ error: `Only approved players can be weighed in (this entry is ${registration.status})` });
    }

    const ageGroup = requestedAgeGroup || registration.ageGroup;
    if (ageGroup !== registration.ageGroup) {
      const eligible = registration.player.dob ? eligibleAgeGroups(registration.player.dob, tournament.date, tournament.category) : [];
      if (!eligible.includes(ageGroup)) {
        return res.status(400).json({ error: `${registration.player.fullName} is not eligible for ${ageGroup} by birth year` });
      }
    }
    const weightCategory = getWeightCategory(w, registration.player.gender, ageGroup);
    const fits = ageGroup === registration.ageGroup && weightCategory === registration.weightCategory;

    if (action === "CHECK") {
      return res.json({ ageGroup, weightCategory, fits });
    }
    if (action === "CONFIRM" && !fits) {
      return res.status(400).json({ error: `${w}kg is ${ageGroup} ${weightCategory}, not the registered ${registration.weightCategory}. Move the player or disqualify them.` });
    }
    if (action === "MOVE") {
      if (fits) {
        return res.status(400).json({ error: "The weight already fits the registered category — confirm instead" });
      }
      const clash = await prisma.tournamentRegistration.findFirst({
        where: { tournamentId, playerId: registration.playerId, ageGroup, weightCategory, NOT: { id: regId } },
      });
      if (clash) {
        return res.status(400).json({ error: `${registration.player.fullName} is already entered in ${ageGroup} ${weightCategory}` });
      }
      // drawn categories: take the player out of the old draw and into the new one
      const moveError = await movePlayerBetweenDraws(tournamentId, registration.gender, registration.playerId,
        { ageGroup: registration.ageGroup, weightCategory: registration.weightCategory }, { ageGroup, weightCategory });
      if (moveError) return res.status(400).json({ error: moveError });
    }

    const updated = await prisma.tournamentRegistration.update({
      where: { id: regId },
      data: {
        weighInWeight: String(w),
        weighInStatus: "PASSED",
        weighedAt: new Date(),
        ...(action === "MOVE" && { ageGroup, weightCategory, weight: String(w) }),
      },
    });

    if (action === "MOVE") {
      await prisma.tournamentRegistrationMessage.create({
        data: {
          registrationId: regId,
          senderRole: "SYSTEM",
          senderName: "Tournament Admin",
          message: `Weigh-in ${w}kg: moved from ${registration.ageGroup} ${registration.weightCategory} to ${ageGroup} ${weightCategory}.`,
        },
      });
    }

    return res.json({
      message: action === "MOVE" ? `Moved to ${ageGroup} ${weightCategory}` : "Weigh-in confirmed",
      registration: updated,
    });
  } catch (error) {
    console.error("Error recording weigh-in:", error);
    return res.status(500).json({ error: "Internal Server Error" });
  }
};

// ─── Representing (district or unit), confirmed at weigh-in ─────────────────
// A player may play for a district other than the one on their address, or for a unit (a
// department or institution team). It is set per tournament and applies to all of the player's
// entries in that tournament.
export const updateRegistrationRepresenting = async (req: Request, res: Response) => {
  const { userId, role } = (req as any).user;
  const tournamentId = req.params.id as string;
  const regId = req.params.regId as string;
  const representing = String(req.body?.representing ?? "").toUpperCase();
  const districtInput = String(req.body?.district ?? "").trim();
  const unitInput = String(req.body?.unit ?? "").trim().replace(/\s+/g, " ");

  if (representing !== "DISTRICT" && representing !== "UNIT") {
    return res.status(400).json({ error: "Choose District or Unit" });
  }
  try {
    const tournament = await prisma.tournament.findUnique({ where: { id: tournamentId } });
    if (!tournament) return res.status(404).json({ error: "Tournament not found" });
    if (!(await canManageTournament(userId, role, tournament))) {
      return res.status(403).json({ error: "This tournament does not belong to you" });
    }
    if (tournament.status === "CLOSED") {
      return res.status(400).json({ error: "This tournament is already completed" });
    }
    const registration = await prisma.tournamentRegistration.findUnique({ where: { id: regId }, select: { tournamentId: true, playerId: true } });
    if (!registration || registration.tournamentId !== tournamentId) {
      return res.status(404).json({ error: "Registration not found" });
    }

    let representingDistrict = "";
    let representingUnit = "";
    if (representing === "DISTRICT") {
      if (!districtInput) return res.status(400).json({ error: "Pick the district the player represents" });
      const district = await prisma.district.findFirst({ where: { name: { equals: districtInput, mode: "insensitive" } }, select: { name: true } });
      if (!district) return res.status(400).json({ error: `Unknown district: ${districtInput}` });
      representingDistrict = district.name;
    } else {
      if (unitInput.length < 2 || unitInput.length > 120) return res.status(400).json({ error: "Enter the unit's name (2–120 characters)" });
      // Reuse the spelling of a unit already entered (any tournament), so one unit isn't listed twice.
      const known = await prisma.tournamentRegistration.findFirst({
        where: { representing: "UNIT", representingUnit: { equals: unitInput, mode: "insensitive" } },
        select: { representingUnit: true },
      });
      representingUnit = known?.representingUnit || unitInput;
    }

    const data = { representing, representingDistrict, representingUnit, representingConfirmedAt: new Date() };
    await prisma.tournamentRegistration.updateMany({ where: { tournamentId, playerId: registration.playerId }, data });
    return res.json({ message: representing === "DISTRICT" ? `Representing ${representingDistrict} district` : `Representing ${representingUnit}`, ...data });
  } catch (error) {
    console.error("Error updating representing:", error);
    return res.status(500).json({ error: "Internal Server Error" });
  }
};

/** Unit names already entered in any tournament, for the weigh-in suggestions. */
export const getRepresentingUnits = async (_req: Request, res: Response) => {
  try {
    const rows = await prisma.tournamentRegistration.findMany({
      where: { representing: "UNIT", NOT: { representingUnit: "" } },
      select: { representingUnit: true },
      distinct: ["representingUnit"],
      orderBy: { representingUnit: "asc" },
    });
    return res.json({ units: rows.map((r) => r.representingUnit) });
  } catch (error) {
    console.error("Error listing units:", error);
    return res.status(500).json({ error: "Internal Server Error" });
  }
};

// ─── CLUB/OFFICIAL: Update Registration Metrics (Weight/Height) ───────────────
export const updateRegistrationMetrics = async (req: Request, res: Response) => {
  const { userId, role } = (req as any).user;
  const tournamentId = req.params.id as string;
  const regId = req.params.regId as string;
  const { weight, height, belt, clubId, coachId, ageGroup } = req.body;

  const isClub = role === "CLUB";
  const isOfficial = ["DISTRICT_PRESIDENT", "DISTRICT_SECRETARY", "ZONE_PRESIDENT", "ZONE_SECRETARY", "STATE_PRESIDENT", "STATE_SECRETARY", "CEO", "SUPER_ADMIN"].includes(role);

  if (!isClub && !isOfficial) {
    return res.status(403).json({ error: "Access denied" });
  }

  try {
    const tournament = await prisma.tournament.findUnique({ where: { id: tournamentId } });
    if (!tournament) return res.status(404).json({ error: "Tournament not found" });
    if (!(await canManageTournament(userId, role, tournament))) {
      return res.status(403).json({ error: "This tournament does not belong to you" });
    }

    if (tournament.status === "CLOSED") {
      return res.status(400).json({ error: "Cannot edit metrics for a completed tournament" });
    }

    const registration = await prisma.tournamentRegistration.findUnique({
      where: { id: regId },
      include: { player: { select: { gender: true } } },
    });

    if (!registration) return res.status(404).json({ error: "Registration not found" });

    const effectiveWeight = weight || registration.weight;
    const effectiveAgeGroup = ageGroup || registration.ageGroup;
    const weightCategory = effectiveWeight
      ? getWeightCategory(Number(effectiveWeight), registration.player.gender, effectiveAgeGroup)
      : registration.weightCategory;

    // A category change moves the player between brackets: not allowed once
    // either bracket is drawn, and the new category needs a fresh weigh-in.
    const categoryChanged = effectiveAgeGroup !== registration.ageGroup || weightCategory !== registration.weightCategory;
    if (categoryChanged) {
      // drawn categories: take the player out of the old draw and into the new one
      const moveError = await movePlayerBetweenDraws(tournamentId, registration.gender, registration.playerId,
        { ageGroup: registration.ageGroup, weightCategory: registration.weightCategory }, { ageGroup: effectiveAgeGroup, weightCategory });
      if (moveError) return res.status(400).json({ error: moveError });
    }

    const updatedRegistration = await prisma.tournamentRegistration.update({
      where: { id: regId },
      data: {
        weight: weight || registration.weight,
        height: height || registration.height,
        belt: belt !== undefined ? belt : registration.belt,
        ageGroup: effectiveAgeGroup,
        weightCategory,
        coachId: coachId !== undefined ? (coachId || null) : registration.coachId,
        ...(categoryChanged && { weighInStatus: null, weighInWeight: null, weighedAt: null }),
      },
    });

    if (weight || height || belt !== undefined || clubId !== undefined || coachId !== undefined) {
      await prisma.student.update({
        where: { id: registration.playerId },
        data: {
          ...(weight && { weight }),
          ...(height && { height }),
          ...(belt !== undefined && { belt }),
          ...(clubId !== undefined && { clubId: clubId || null }),
          ...(coachId !== undefined && { coachId: coachId || null }),
        }
      });
    }

    return res.json({ message: "Metrics updated successfully", registration: updatedRegistration });
  } catch (error) {
    console.error("Error updating registration metrics:", error);
    return res.status(500).json({ error: "Internal Server Error" });
  }
};

// ─── CLUB: Send Reply to a Player Registration ───────────────────────────────
export const sendRegistrationReply = async (req: Request, res: Response) => {
  const { userId, role } = (req as any).user;
  const tournamentId = req.params.id as string;
  const regId = req.params.regId as string;
  const { message } = req.body;

  const isClub = role === "CLUB";
  const isOfficial = ["DISTRICT_PRESIDENT", "DISTRICT_SECRETARY", "ZONE_PRESIDENT", "ZONE_SECRETARY", "STATE_PRESIDENT", "STATE_SECRETARY", "CEO", "SUPER_ADMIN"].includes(role);

  if (!isClub && !isOfficial) return res.status(403).json({ error: "Access denied" });
  if (!message?.trim()) return res.status(400).json({ error: "Message is required" });

  try {
    const tournament = await prisma.tournament.findUnique({ where: { id: tournamentId } });
    if (!tournament) return res.status(404).json({ error: "Tournament not found" });
    if (!(await canManageTournament(userId, role, tournament))) return res.status(403).json({ error: "This tournament does not belong to you" });

    const registration = await prisma.tournamentRegistration.findUnique({
      where: { id: regId },
      select: { playerId: true },
    });
    if (!registration) return res.status(404).json({ error: "Registration not found" });

    // Save to DB
    await prisma.tournamentRegistrationMessage.create({
      data: {
        registrationId: regId,
        senderRole: role,
        senderName: "Club",
        message: message.trim(),
      },
    });

    sendNotificationToUser(registration.playerId, {
      type: "TOURNAMENT_REG_UPDATE",
      message: message.trim(),
      tournamentId,
      createdAt: new Date().toISOString(),
    });

    return res.json({ message: "Reply sent successfully" });
  } catch (error) {
    console.error("Error sending registration reply:", error);
    return res.status(500).json({ error: "Internal Server Error" });
  }
};

// ─── CLUB: Update Tournament ─────────────────────────────────────────────────
export const updateTournament = async (req: Request, res: Response) => {
  const { userId, role } = (req as any).user;
  const id = req.params.id as string;

  const isClub = role === "CLUB";
  const isOfficial = ["DISTRICT_PRESIDENT", "DISTRICT_SECRETARY", "ZONE_PRESIDENT", "ZONE_SECRETARY", "STATE_PRESIDENT", "STATE_SECRETARY", "CEO", "SUPER_ADMIN"].includes(role);

  if (!isClub && !isOfficial) {
    return res.status(403).json({ error: "Only clubs and officials can update tournaments" });
  }

  const { title, dateFrom, dateTo, location, description, entryFee, numberOfMats, ageFrom, ageTo, category, gender, allowBPL, beltEligibility, bannerImage, level, levelOther, zoneId, mapLink } = req.body;

  try {
    const tournament = await prisma.tournament.findUnique({ where: { id } });
    if (!tournament) return res.status(404).json({ error: "Tournament not found" });
    if (!(await canManageTournament(userId, role, tournament))) return res.status(403).json({ error: "This tournament does not belong to you" });

    const map = resolveMapLink(mapLink);
    if (map.error) return res.status(400).json({ error: map.error });

    if (entryFee !== undefined && (entryFee === "" || !Number.isInteger(Number(entryFee)) || Number(entryFee) < 0)) {
      return res.status(400).json({ error: "Entry fee must be a whole number of rupees (0 for a free tournament)" });
    }
    const nextLevel = level || tournament.level;
    const levelName = level !== undefined || levelOther !== undefined ? resolveLevelOther(nextLevel, levelOther ?? tournament.levelOther) : null;
    if (levelName && "error" in levelName) return res.status(400).json({ error: levelName.error });
    const categories = category !== undefined ? normalizeCategoryInput(category) : null;
    if (categories && "error" in categories) return res.status(400).json({ error: categories.error });
    if (categories && !categories.value) return res.status(400).json({ error: "Pick at least one age group" });
    const nextFrom = dateFrom ? new Date(dateFrom) : tournament.date;
    const nextTo = dateTo !== undefined ? (dateTo ? new Date(dateTo) : null) : tournament.dateTo;
    if (nextTo && nextTo < nextFrom) return res.status(400).json({ error: "The end date cannot be before the start date" });

    if (level !== undefined || zoneId !== undefined) {
      const nextLevel = level || tournament.level;
      const nextZone = zoneId !== undefined ? zoneId : tournament.zoneId;
      const zoneError = await checkTournamentZone(userId, role, nextLevel, nextZone);
      if (zoneError) return res.status(403).json({ error: zoneError });
    }

    const updated = await prisma.tournament.update({
      where: { id },
      data: {
        ...(title && { title }),
        ...(dateFrom && { date: new Date(dateFrom) }),
        ...(dateTo !== undefined && { dateTo: dateTo ? new Date(dateTo) : null }),
        ...(location && { location }),
        ...(description && { description }),
        ...(entryFee !== undefined && { entryFee: Number(entryFee) }),
        ...(numberOfMats !== undefined && { numberOfMats: Number(numberOfMats) }),
        ...(ageFrom !== undefined && { ageFrom: Number(ageFrom) }),
        ...(ageTo !== undefined && { ageTo: Number(ageTo) }),
        ...(categories && { category: categories.value }),
        ...(gender && { gender }),
        ...(allowBPL !== undefined && { allowBPL: Boolean(allowBPL) }),
        ...(beltEligibility !== undefined && { beltEligibility }),
        ...(bannerImage !== undefined && { bannerImage }),
        ...(map.mapLink !== undefined && { mapLink: map.mapLink }),
        ...(level && { level }),
        ...(levelName && { levelOther: levelName.value }),
        ...(zoneId !== undefined && { zoneId }),
      },
    });

    return res.json({ message: "Tournament updated successfully", tournament: updated });
  } catch (error) {
    console.error("Error updating tournament:", error);
    return res.status(500).json({ error: "Internal Server Error" });
  }
};

// ─── CLUB: Delete Tournament ──────────────────────────────────────────────────
export const deleteTournament = async (req: Request, res: Response) => {
  const { userId, role } = (req as any).user;
  const id = req.params.id as string;

  const isClub = role === "CLUB";
  const isOfficial = ["DISTRICT_PRESIDENT", "DISTRICT_SECRETARY", "ZONE_PRESIDENT", "ZONE_SECRETARY", "STATE_PRESIDENT", "STATE_SECRETARY", "CEO", "SUPER_ADMIN"].includes(role);

  if (!isClub && !isOfficial) {
    return res.status(403).json({ error: "Only clubs and officials can delete tournaments" });
  }

  try {
    const tournament = await prisma.tournament.findUnique({ where: { id } });
    if (!tournament) return res.status(404).json({ error: "Tournament not found" });
    if (role !== "SUPER_ADMIN" && role !== "CEO" && tournament.clubId !== userId && tournament.officialId !== userId && tournament.officialCoachId !== userId) return res.status(403).json({ error: "This tournament does not belong to you" });

    // Delete registrations first (FK constraint)
    await prisma.tournamentRegistration.deleteMany({ where: { tournamentId: id } });
    await prisma.tournament.delete({ where: { id } });

    return res.json({ message: "Tournament deleted successfully" });
  } catch (error) {
    console.error("Error deleting tournament:", error);
    return res.status(500).json({ error: "Internal Server Error" });
  }
};

// ─── PLAYER: Get Club Tournaments ────────────────────────────────────────────
export const getPlayerTournaments = async (req: Request, res: Response) => {
  const { userId, role } = (req as any).user;

  if (role !== "PLAYER" && role !== "STUDENT") {
    return res.status(403).json({ error: "Only players can access this endpoint" });
  }

  try {
    const player = await prisma.student.findUnique({
      where: { id: userId },
      select: { clubId: true, isPaid: true, isBPL: true },
    });

    if (!player) return res.status(404).json({ error: "Player not found" });
    if (!player.clubId) return res.json([]); // Player not linked to a club

    const tournaments = await prisma.tournament.findMany({
      where: { clubId: player.clubId, status: { in: ["APPROVED", "CLOSED"] } },
      include: {
        _count: { select: { registrations: true } },
        registrations: {
          where: { playerId: userId },
          select: { id: true, status: true, isPaid: true, placement: true, ageGroup: true, weightCategory: true, gender: true },
        },
      },
      orderBy: { date: "desc" },
    });

    const concludedDraws = await prisma.tournamentDraw.findMany({
      where: {
        tournamentId: { in: tournaments.map((t: any) => t.id) },
        isConcluded: true
      },
      select: {
        tournamentId: true,
        ageGroup: true,
        gender: true,
        weightCategory: true
      }
    });

    const concludedDrawsSet = new Set(
      concludedDraws.map((d: any) => `${d.tournamentId}_${d.ageGroup}_${d.gender}_${d.weightCategory}`)
    );

    const result = tournaments.map((t: any) => {
      const myReg = t.registrations[0] || null;
      let isCategoryConcluded = false;
      if (myReg) {
        const drawKey = `${t.id}_${myReg.ageGroup}_${myReg.gender}_${myReg.weightCategory}`;
        isCategoryConcluded = concludedDrawsSet.has(drawKey);
      }

      return {
        ...t,
        registrationCount: t._count.registrations,
        myRegistration: myReg ? {
          ...myReg,
          isCategoryConcluded
        } : null,
      myRegistrations: t.registrations || [],
        registrations: undefined,
        _count: undefined,
      };
    });

    return res.json(result);
  } catch (error) {
    console.error("Error fetching player tournaments:", error);
    return res.status(500).json({ error: "Internal Server Error" });
  }
};

// ─── PLAYER: Get Category Participants ───────────────────────────────────────
export const getCategoryParticipants = async (req: Request, res: Response) => {
  const { tournamentId, ageGroup, gender, weightCategory } = req.query;

  if (!tournamentId || !ageGroup || !gender || !weightCategory) {
    return res.status(400).json({ error: "Missing required query parameters" });
  }

  try {
    const participants = await prisma.tournamentRegistration.findMany({
      where: {
        tournamentId: tournamentId as string,
        ageGroup: ageGroup as string,
        gender: gender as any,
        weightCategory: weightCategory as string,
        status: "APPROVED"
      },
      include: {
        player: { select: { fullName: true, club: { select: { name: true } }, district: { select: { name: true } } } }
      },
      orderBy: { player: { fullName: "asc" } }
    });

    const formatted = participants.map((p: any) => ({
      id: p.id,
      name: p.player?.fullName || "Unknown",
      club: p.player?.club?.name || "-",
      district: p.player?.district?.name || "-"
    }));

    return res.json(formatted);
  } catch (error) {
    console.error("Error fetching category participants:", error);
    return res.status(500).json({ error: "Internal Server Error" });
  }
};

// ─── PLAYER: Get District / State / National Matches ─────────────────────────
// District matches: level=DISTRICT, club in player's district
// State matches:    level=STATE, approved
// National matches: level=NATIONAL, approved
export const getPlayerPublicMatches = async (req: Request, res: Response) => {
  const { userId, role } = (req as any).user;

  if (role !== "PLAYER" && role !== "STUDENT") {
    return res.status(403).json({ error: "Only players can access this endpoint" });
  }

  try {
    const player = await prisma.student.findUnique({
      where: { id: userId },
      select: {
        districtId: true,
        isPaid: true,
        isBPL: true,
        gender: true,
        district: { select: { zoneName: true } }
      },
    });

    if (!player) return res.status(404).json({ error: "Player not found" });

    // District-level: tournaments of the player's district, matching player's gender
    const districtTournaments = await prisma.tournament.findMany({
      where: {
        status: { in: ["APPROVED", "CLOSED"] },
        level: "DISTRICT",
        districtId: player.districtId,
        OR: [
          { gender: "BOTH" },
          { gender: player.gender }
        ]
      },
      include: {
        _count: { select: { registrations: true } },
        registrations: { where: { playerId: userId }, select: { id: true, status: true, isPaid: true, placement: true, ageGroup: true, weightCategory: true, gender: true } },
        club: { select: { name: true, district: { select: { id: true, name: true, zoneName: true } } } },
      },
      orderBy: { date: "desc" },
    });

    // Zonal-level: level=ZONE, match tournament's zoneId with player's zone, matching player's gender
    const zonalTournaments = await prisma.tournament.findMany({
      where: {
        status: { in: ["APPROVED", "CLOSED"] },
        level: "ZONE",
        zoneId: player.district?.zoneName ?? "",
        OR: [
          { gender: "BOTH" },
          { gender: player.gender }
        ]
      },
      include: {
        _count: { select: { registrations: true } },
        registrations: { where: { playerId: userId }, select: { id: true, status: true, isPaid: true, placement: true, ageGroup: true, weightCategory: true, gender: true } },
        club: { select: { name: true, district: { select: { id: true, name: true, zoneName: true } } } },
      },
      orderBy: { date: "desc" },
    });

    // State & National: open to all players, but must match gender
    const stateNationalTournaments = await prisma.tournament.findMany({
      where: {
        status: { in: ["APPROVED", "CLOSED"] },
        level: { in: ["STATE", "NATIONAL"] },
        OR: [
          { gender: "BOTH" },
          { gender: player.gender }
        ]
      },
      include: {
        _count: { select: { registrations: true } },
        registrations: { where: { playerId: userId }, select: { id: true, status: true, isPaid: true, placement: true, ageGroup: true, weightCategory: true, gender: true } },
        club: { select: { name: true, district: { select: { id: true, name: true, zoneName: true } } } },
      },
      orderBy: { date: "desc" },
    });

    const tournamentIds = [
      ...districtTournaments.map((t: any) => t.id),
      ...zonalTournaments.map((t: any) => t.id),
      ...stateNationalTournaments.map((t: any) => t.id)
    ];

    const concludedDraws = await prisma.tournamentDraw.findMany({
      where: {
        tournamentId: { in: tournamentIds },
        isConcluded: true
      },
      select: {
        tournamentId: true,
        ageGroup: true,
        gender: true,
        weightCategory: true
      }
    });

    const concludedDrawsSet = new Set(
      concludedDraws.map((d: any) => `${d.tournamentId}_${d.ageGroup}_${d.gender}_${d.weightCategory}`)
    );

    const mapTournament = (t: any) => {
      const myReg = t.registrations[0] || null;
      let isCategoryConcluded = false;
      if (myReg) {
        const drawKey = `${t.id}_${myReg.ageGroup}_${myReg.gender}_${myReg.weightCategory}`;
        isCategoryConcluded = concludedDrawsSet.has(drawKey);
      }

      return {
        ...t,
        registrationCount: t._count.registrations,
        myRegistration: myReg ? {
          ...myReg,
          isCategoryConcluded
        } : null,
        myRegistrations: t.registrations || [],
      registrations: undefined,
        _count: undefined,
      };
    };

    return res.json({
      district: districtTournaments.map(mapTournament),
      zonal: zonalTournaments.map(mapTournament),
      stateAndNational: stateNationalTournaments.map(mapTournament),
    });
  } catch (error) {
    console.error("Error fetching player public matches:", error);
    return res.status(500).json({ error: "Internal Server Error" });
  }
};

// ─── PLAYER: Create Tournament Payment Order ────────────────────────────────
export const createTournamentPaymentOrder = async (req: Request, res: Response) => {
  const { userId, role } = (req as any).user;
  const { tournamentId, height, weight, coachId, category } = req.body;

  if (role !== "PLAYER" && role !== "STUDENT") {
    return res.status(403).json({ error: "Only players can register for tournaments" });
  }

  if (!tournamentId) {
    return res.status(400).json({ error: "tournamentId is required" });
  }

  try {
    const player = await prisma.student.findUnique({
      where: { id: userId },
      select: { clubId: true, districtId: true, isPaid: true, isBPL: true, age: true, gender: true, permanentId: true },
    });

    if (!player) return res.status(404).json({ error: "Player not found" });
    if (!player.permanentId) {
      return res.status(403).json({ error: "You need an issued Player ID before joining a tournament. Complete your registration first." });
    }

    const tournament = await prisma.tournament.findUnique({
      where: { id: tournamentId },
      include: { club: { select: { districtId: true } } },
    });
    if (!tournament) return res.status(404).json({ error: "Tournament not found" });
    if (tournament.registrationClosed) {
      return res.status(400).json({ error: "Registration for this tournament is closed" });
    }

    // ── Access restriction based on tournament level ──────────────────────
    if (tournament.level === "DISTRICT") {
      // District match: player must be from the tournament's district
      const tournamentDistrictId = tournament.districtId ?? tournament.club?.districtId;
      if (!tournamentDistrictId || tournamentDistrictId !== player.districtId) {
        return res.status(403).json({ error: "This district match is only open to players from the same district" });
      }
    } else if ((tournament.level as any) === "CLUB") {
      // Club tournament: player must belong to the same club
      if (tournament.clubId !== player.clubId) {
        return res.status(403).json({ error: "This tournament is only for members of the organising club" });
      }
    }
    // STATE and NATIONAL: no restriction — any player can register

    // ── Age and Gender validation ───────────────────────────────────────────
    if (tournament.ageFrom && player.age < tournament.ageFrom) {
      return res.status(403).json({ error: `You must be at least ${tournament.ageFrom} years old to join this tournament.` });
    }
    if (tournament.ageTo && player.age > tournament.ageTo) {
      return res.status(403).json({ error: `You must be at most ${tournament.ageTo} years old to join this tournament.` });
    }
    if (tournament.gender && tournament.gender !== "BOTH" && tournament.gender !== player.gender) {
      return res.status(403).json({ error: `This tournament is restricted to ${tournament.gender} players only.` });
    }

    // ─── Calculate ageGroup and weightCategory ──
    const playerData = await prisma.student.findUnique({
      where: { id: userId },
      select: { dob: true, gender: true, age: true },
    });

    if (!playerData) {
      return res.status(404).json({ error: "Player data not found" });
    }

    const playerGender = playerData.gender === "FEMALE" ? "FEMALE" : "MALE";
    const resolved = resolveAgeGroup(playerData.dob, tournament, category);
    if ("error" in resolved) return res.status(400).json({ error: resolved.error });
    const ageGroup = resolved.ageGroup;
    const weightCategory = weight ? getWeightCategory(Number(weight), playerGender, ageGroup) : "ALL";

    // Check duplicate
    const existing = await prisma.tournamentRegistration.findUnique({
      where: { 
        tournamentId_playerId_ageGroup_weightCategory: { 
          tournamentId, 
          playerId: userId,
          ageGroup,
          weightCategory
        } 
      },
    });
    if (existing) return res.status(400).json({ error: "You have already registered for this category in this tournament" });

    // Handle Free/BPL Registration
    const isFree = tournament.entryFee === 0 || (tournament.allowBPL && player.isBPL);
    if (isFree) {
      const registration = await prisma.tournamentRegistration.create({
        data: {
          tournamentId,
          playerId: userId,
          status: "APPROVED",
          isPaid: true, // It's free, so consider it paid
          height: height || null,
          weight: weight || null,
          coachId: coachId || null,
          ageGroup,
          weightCategory,
          gender: playerGender,
        },
      });

      // ─── Auto-create or get tournament draw based on player's category ──
      if (playerData && weight) {
        // Get tournament's gender (could be MALE, FEMALE, or BOTH)
        const tournamentGender = tournament.gender === "BOTH" ? playerGender : tournament.gender;

        await createOrGetDraw(tournamentId, tournamentGender, ageGroup, weightCategory, player.age);
      }


      const freOrganiserId = tournament.clubId || tournament.officialId || tournament.officialCoachId;
      if (freOrganiserId) {
        sendNotificationToUser(freOrganiserId, {
          type: "NEW_TOURNAMENT_REGISTRATION",
          message: `A player has successfully registered for your tournament "${tournament.title}".`,
          tournamentId,
          createdAt: new Date().toISOString(),
        });
      }

      return res.json({ isFree: true, message: "Registered successfully for free tournament.", registration });
    }

    const receipt = `trn_${tournamentId.substring(0, 10)}_${userId.substring(0, 10)}`;
    const razorpay = getRazorpay();
    if (!razorpay) return sendPaymentNotConfigured(res);

    const order = await razorpay.orders.create({
      amount: Math.round(tournament.entryFee * 100),
      currency: "INR",
      receipt,
    });

    return res.json(order);
  } catch (error) {
    console.error("Error creating tournament payment order:", error);
    return res.status(500).json({ error: "Failed to create payment order" });
  }
};

// ─── PLAYER: Verify Payment & Register ───────────────────────────────────────
export const verifyTournamentPayment = async (req: Request, res: Response) => {
  const { userId, role } = (req as any).user;
  const { tournamentId, razorpay_payment_id, razorpay_order_id, razorpay_signature, height, weight, coachId, category } = req.body;

  if (role !== "PLAYER" && role !== "STUDENT") {
    return res.status(403).json({ error: "Only players can register for tournaments" });
  }

  if (!tournamentId || !razorpay_payment_id || !razorpay_order_id || !razorpay_signature) {
    return res.status(400).json({ error: "Missing required payment fields" });
  }

  try {
    // Verify Razorpay signature
    const keySecret = getRazorpayKeySecret();
    if (!keySecret) return sendPaymentNotConfigured(res);
    const hmac = crypto.createHmac("sha256", keySecret);
    hmac.update(razorpay_order_id + "|" + razorpay_payment_id);
    const generatedSignature = hmac.digest("hex");

    if (generatedSignature !== razorpay_signature) {
      return res.status(400).json({ error: "Invalid payment signature" });
    }

    const tournament = await prisma.tournament.findUnique({ where: { id: tournamentId } });
    if (!tournament) return res.status(404).json({ error: "Tournament not found" });

    // ─── Calculate ageGroup and weightCategory ──
    const playerData = await prisma.student.findUnique({
      where: { id: userId },
      select: { dob: true, gender: true, age: true, fullName: true },
    });

    if (!playerData) return res.status(404).json({ error: "Player not found" });

    const playerGender = playerData.gender === "FEMALE" ? "FEMALE" : "MALE";
    const resolved = resolveAgeGroup(playerData.dob, tournament, category);
    if ("error" in resolved) return res.status(400).json({ error: resolved.error });
    const ageGroup = resolved.ageGroup;
    const weightCategory = weight ? getWeightCategory(Number(weight), playerGender, ageGroup) : "ALL";

    const existing = await prisma.tournamentRegistration.findFirst({
      where: {
        tournamentId,
        playerId: userId,
        ageGroup,
        weightCategory,
      },
    });
    if (existing) return res.status(400).json({ error: "Already registered for this category in this tournament" });

    const registration = await prisma.tournamentRegistration.create({
      data: {
        tournamentId,
        playerId: userId,
        status: "APPROVED",
        isPaid: true,
        paymentId: razorpay_payment_id,
        height: height || null,
        weight: weight || null,
        coachId: coachId || null,
        ageGroup,
        weightCategory,
        gender: playerGender,
      },
    });

    await recordCheckoutPayment({
      purpose: "TOURNAMENT",
      payerType: "PLAYER",
      payerId: userId,
      payerName: playerData.fullName,
      referenceId: tournament.id,
      referenceTitle: tournament.title,
      orderId: razorpay_order_id,
      paymentId: razorpay_payment_id,
      expectedPaise: Math.round(tournament.entryFee * 100),
    });

    // ─── Auto-create or get tournament draw based on player's category ──
    if (playerData && weight) {
      // Get tournament's gender (could be MALE, FEMALE, or BOTH)
      const tournamentGender = tournament.gender === "BOTH" ? playerGender : tournament.gender;

      await createOrGetDraw(tournamentId, tournamentGender, ageGroup, weightCategory, playerData.age);
    }

    // Update the student's global profile with latest height/weight
    if (height || weight) {
      await prisma.student.update({
        where: { id: userId },
        data: {
          ...(height && { height: height }),
          ...(weight && { weight: weight })
        }
      });
    }

    // Notify the organiser (club or official) that a new player registered
    const organiserId = tournament.clubId || tournament.officialId || tournament.officialCoachId;
    if (organiserId) {
      sendNotificationToUser(organiserId, {
        type: "NEW_TOURNAMENT_REGISTRATION",
        message: `A player has paid and successfully registered for your tournament "${tournament.title}".`,
        tournamentId,
        createdAt: new Date().toISOString(),
      });
    }

    return res.status(201).json({
      message: "Payment verified. Registration successful.",
      registration,
    });
  } catch (error) {
    console.error("Error verifying tournament payment:", error);
    return res.status(500).json({ error: "Payment verification failed" });
  }
};

// ─── ADMIN: Get Tournaments Pending Approval ────────────────────────────────
export const getAdminTournaments = async (req: Request, res: Response) => {
  const { role } = (req as any).user;

  try {
    let whereClause: any = {};

    if (role === "DISTRICT_PRESIDENT" || role === "DISTRICT_SECRETARY") {
      whereClause = { status: "PENDING", districtApproval: "PENDING", level: "NATIONAL" };
    } else if (ZONE_OFFICER_ROLES.includes(role)) {
      // Zone officers approve only zonal tournaments held in their own zone.
      const ownZone = await getUserZoneName((req as any).user.userId, role);
      if (!ownZone) return res.json([]);
      whereClause = { status: "PENDING", zoneApproval: "PENDING", level: "ZONE", zoneId: ownZone };
    } else if (role === "STATE_PRESIDENT" || role === "STATE_SECRETARY") {
      whereClause = {
        status: "PENDING",
        stateApproval: "PENDING",
        zoneApproval: { in: ["APPROVED", "NOT_REQUIRED"] },
        level: { in: ["NATIONAL", "STATE", "ZONE", "DISTRICT"] }
      };
    } else if (role === "SUPER_ADMIN") {
      // Super Admin sees all pending — both their own queue and CEO's queue combined
      whereClause = {
        status: "PENDING",
        OR: [
          { superAdminApproval: "PENDING" },
          { ceoApproval: "PENDING" },
        ],
      };
    } else if (role === "CEO") {
      // CEO sees all pending — same as Super Admin (no level restriction)
      whereClause = {
        status: "PENDING",
        OR: [
          { ceoApproval: "PENDING" },
          { superAdminApproval: "PENDING" },
        ],
      };
    } else {
      return res.status(403).json({ error: "Access denied" });
    }

    const tournaments = await prisma.tournament.findMany({
      where: whereClause,
      include: {
        _count: { select: { registrations: true } },
        registrations: { where: { status: "PENDING" }, select: { id: true }, take: 1 },
        club: { select: { name: true, district: { select: { id: true, name: true, zoneName: true } } } },
        official: { select: { assignedDistrict: { select: { id: true, name: true, zoneName: true } }, district: { select: { id: true, name: true, zoneName: true } } } },
        officialCoach: { select: { assignedDistrict: { select: { id: true, name: true, zoneName: true } }, district: { select: { id: true, name: true, zoneName: true } } } },
        district: { select: { id: true, name: true, zoneName: true } },
      },
      orderBy: { createdAt: "desc" },
    });

    const result = tournaments.map((t: any) => ({
      ...t,
      registrationCount: t._count.registrations,
      hasPendingPlayers: t.registrations.length > 0,
      official: t.official ?? t.officialCoach ?? null,
      officialCoach: undefined,
      registrations: undefined,
      _count: undefined,
    }));

    return res.json(result);
  } catch (error) {
    console.error("Error fetching admin tournaments:", error);
    return res.status(500).json({ error: "Internal Server Error" });
  }
};

// ─── ADMIN: Get Tournaments Approved By This Role ────────────────────────────
export const getAdminApprovedTournaments = async (req: Request, res: Response) => {
  const { role } = (req as any).user;

  try {
    let whereClause: any = {};

    if (role === "DISTRICT_PRESIDENT" || role === "DISTRICT_SECRETARY") {
      whereClause = { districtApproval: "APPROVED" };
    } else if (ZONE_OFFICER_ROLES.includes(role)) {
      const ownZone = await getUserZoneName((req as any).user.userId, role);
      if (!ownZone) return res.json([]);
      whereClause = { zoneApproval: "APPROVED", level: "ZONE", zoneId: ownZone };
    } else if (role === "STATE_PRESIDENT" || role === "STATE_SECRETARY") {
      whereClause = { stateApproval: "APPROVED" };
    } else if (role === "SUPER_ADMIN") {
      whereClause = { superAdminApproval: "APPROVED" };
    } else if (role === "CEO") {
      whereClause = { ceoApproval: "APPROVED" };
    } else {
      return res.status(403).json({ error: "Access denied" });
    }

    const tournaments = await prisma.tournament.findMany({
      where: whereClause,
      include: {
        _count: { select: { registrations: true } },
        registrations: { where: { status: "PENDING" }, select: { id: true }, take: 1 },
        club: { select: { name: true, district: { select: { id: true, name: true, zoneName: true } } } },
        official: { select: { assignedDistrict: { select: { id: true, name: true, zoneName: true } }, district: { select: { id: true, name: true, zoneName: true } } } },
        officialCoach: { select: { assignedDistrict: { select: { id: true, name: true, zoneName: true } }, district: { select: { id: true, name: true, zoneName: true } } } },
        district: { select: { id: true, name: true, zoneName: true } },
      },
      orderBy: { createdAt: "desc" },
    });

    const result = tournaments.map((t: any) => ({
      ...t,
      registrationCount: t._count.registrations,
      hasPendingPlayers: t.registrations.length > 0,
      official: t.official ?? t.officialCoach ?? null,
      officialCoach: undefined,
      registrations: undefined,
      _count: undefined,
    }));

    return res.json(result);
  } catch (error) {
    console.error("Error fetching admin approved tournaments:", error);
    return res.status(500).json({ error: "Internal Server Error" });
  }
};

// ─── ADMIN: Approve or Reject Tournament ────────────────────────────────────
export const approveTournament = async (req: Request, res: Response) => {
  const { role } = (req as any).user;
  const id = req.params.id as string;
  const { status, remark, message } = req.body;

  if (!["APPROVED", "REJECTED"].includes(status)) {
    return res.status(400).json({ error: "Status must be APPROVED or REJECTED" });
  }

  if (status === "REJECTED" && !remark && !message) {
    return res.status(400).json({ error: "Rejection remark is required" });
  }

  try {
    const tournament = await prisma.tournament.findUnique({ where: { id } });
    if (!tournament) return res.status(404).json({ error: "Tournament not found" });

    const isZoneOfficer = ZONE_OFFICER_ROLES.includes(role);
    if (isZoneOfficer) {
      const ownZone = await getUserZoneName((req as any).user.userId, role);
      if (tournament.level !== "ZONE" || !ownZone || tournament.zoneId !== ownZone) {
        return res.status(403).json({ error: "Zone officers can only approve zonal tournaments in their own zone" });
      }
      if (tournament.zoneApproval !== "PENDING") {
        return res.status(409).json({ error: `Zone approval is already ${tournament.zoneApproval}` });
      }
    }

    const rejectionText = remark || message || "";
    let dataToUpdate: any = {};

    if (status === "REJECTED") {
      dataToUpdate = { status: "REJECTED", rejectionRemark: rejectionText };
      if (isZoneOfficer) dataToUpdate.zoneApproval = "REJECTED";
      if (role.startsWith("DISTRICT")) dataToUpdate.districtApproval = "REJECTED";
      if (role.startsWith("STATE")) dataToUpdate.stateApproval = "REJECTED";
      if (role === "SUPER_ADMIN") dataToUpdate.superAdminApproval = "REJECTED";
      if (role === "CEO") dataToUpdate.ceoApproval = "REJECTED";
    } else {
      if (isZoneOfficer) dataToUpdate.zoneApproval = "APPROVED";
      if (role.startsWith("DISTRICT")) dataToUpdate.districtApproval = "APPROVED";
      if (role.startsWith("STATE")) dataToUpdate.stateApproval = "APPROVED";
      if (role === "SUPER_ADMIN") dataToUpdate.superAdminApproval = "APPROVED";
      if (role === "CEO") dataToUpdate.ceoApproval = "APPROVED";

      const distApp = dataToUpdate.districtApproval || tournament.districtApproval;
      const zoneApp = dataToUpdate.zoneApproval || tournament.zoneApproval;
      const stateApp = dataToUpdate.stateApproval || tournament.stateApproval;
      const saApp = dataToUpdate.superAdminApproval || tournament.superAdminApproval;
      const ceoApp = dataToUpdate.ceoApproval || tournament.ceoApproval;

      // Super Admin and CEO can bypass lower-level approvals
      if (role === "SUPER_ADMIN" || role === "CEO") {
        dataToUpdate.status = "APPROVED";
        dataToUpdate.districtApproval = "APPROVED";
        if (tournament.zoneApproval === "PENDING") dataToUpdate.zoneApproval = "APPROVED";
        dataToUpdate.stateApproval = "APPROVED";
        dataToUpdate.superAdminApproval = "APPROVED";
        dataToUpdate.ceoApproval = "APPROVED";
      } else {
        const allDone = ["APPROVED", "NOT_REQUIRED"].includes(distApp) &&
                        ["APPROVED", "NOT_REQUIRED"].includes(zoneApp) &&
                        ["APPROVED", "NOT_REQUIRED"].includes(stateApp) &&
                        ["APPROVED", "NOT_REQUIRED"].includes(saApp) &&
                        ["APPROVED", "NOT_REQUIRED"].includes(ceoApp);
        if (allDone) {
          dataToUpdate.status = "APPROVED";
        }
      }
    }

    const updated = await prisma.tournament.update({ where: { id }, data: dataToUpdate });

    const notifyId = tournament.clubId || tournament.officialId || tournament.officialCoachId;
    if (dataToUpdate.status === "APPROVED") {
      if (notifyId) {
        const customMsg = message?.trim();
        sendNotificationToUser(notifyId, {
          type: "TOURNAMENT_APPROVED",
          message: customMsg || `Your tournament "${tournament.title}" has been approved and is now live!`,
          tournamentId: id,
          createdAt: new Date().toISOString(),
        });
      }

      // Background task to send announcement emails to eligible players
      (async () => {
        try {
          const playerWhereClause: any = { status: "APPROVED" };

          if (tournament.level === "DISTRICT" && (tournament.districtId || tournament.clubId)) {
            const club = tournament.districtId ? null : await prisma.club.findUnique({ where: { id: tournament.clubId! }, select: { districtId: true } });
            const districtId = tournament.districtId ?? club?.districtId;
            if (districtId) {
              playerWhereClause.districtId = districtId;
            }
          } else if (tournament.level === "ZONE" && tournament.zoneId) {
            playerWhereClause.district = { zoneName: tournament.zoneId };
          } else if ((tournament.level as string) === "CLUB" && tournament.clubId) {
            playerWhereClause.clubId = tournament.clubId;
          }

          if (tournament.gender !== "BOTH") {
            playerWhereClause.gender = tournament.gender;
          }

          const eligiblePlayers = await prisma.student.findMany({
            where: playerWhereClause,
            select: { email: true, fullName: true },
          });

          for (const player of eligiblePlayers) {
            if (player.email) {
              await sendNewTournamentAnnouncement({
                toEmail: player.email,
                toName: player.fullName,
                tournamentTitle: tournament.title,
                tournamentDate: new Date(tournament.date).toLocaleDateString("en-IN"),
                tournamentLevel: tournament.level
              }).catch((err: any) => console.error("Failed to send announcement to", player.email, err));
            }
          }
        } catch (err) {
          console.error("Error sending bulk announcement emails:", err);
        }
      })();

    } else if (status === "REJECTED" && notifyId) {
      const customMsg = message?.trim();
      sendNotificationToUser(notifyId, {
        type: "TOURNAMENT_REJECTED",
        message: customMsg || `Your tournament "${tournament.title}" was rejected. Reason: ${rejectionText}`,
        tournamentId: id,
        createdAt: new Date().toISOString(),
      });
    }

    return res.json({ message: `Tournament ${status.toLowerCase()} successfully`, tournament: updated });
  } catch (error) {
    console.error("Error approving tournament:", error);
    return res.status(500).json({ error: "Internal Server Error" });
  }
};

// ─── ADMIN: Send Reply to Tournament Creator ─────────────────────────────────
export const sendTournamentReply = async (req: Request, res: Response) => {
  const { userId, role } = (req as any).user;
  const id = req.params.id as string;
  const { message } = req.body;

  const allowed = ["SUPER_ADMIN", "CEO", "DISTRICT_PRESIDENT", "DISTRICT_SECRETARY",
    "STATE_PRESIDENT", "STATE_SECRETARY", "ZONE_PRESIDENT", "ZONE_SECRETARY", "CLUB"];
  if (!allowed.includes(role)) return res.status(403).json({ error: "Access denied" });
  if (!message?.trim()) return res.status(400).json({ error: "Message is required" });

  try {
    const tournament = await prisma.tournament.findUnique({ where: { id } });
    if (!tournament) return res.status(404).json({ error: "Tournament not found" });

    // Verify user is either a reviewing official or the tournament creator
    const isCreator = (role === "CLUB" && tournament.clubId === userId) || (tournament.officialId === userId) || (tournament.officialCoachId === userId);
    const isReviewer = ["SUPER_ADMIN", "CEO", "DISTRICT_PRESIDENT", "DISTRICT_SECRETARY", "STATE_PRESIDENT", "STATE_SECRETARY", "ZONE_PRESIDENT", "ZONE_SECRETARY"].includes(role);

    if (!isCreator && !isReviewer) {
      return res.status(403).json({ error: "You are not authorized to send messages for this tournament" });
    }

    let senderName = "Official";
    if (role === "SUPER_ADMIN") {
      senderName = "Super Admin";
    } else if (role === "CLUB") {
      const club = await prisma.club.findUnique({
        where: { id: userId },
        select: { name: true }
      });
      if (club) senderName = club.name;
    } else {
      const official = await findOfficial(userId);
      if (official) senderName = official.fullName;
    }

    // Save message to database
    const replyMessage = await prisma.tournamentMessage.create({
      data: {
        tournamentId: id,
        senderRole: role,
        senderName: senderName,
        message: message.trim(),
      }
    });

    // Notify appropriate parties via WebSocket
    if (isReviewer) {
      // If a reviewer commented, notify the creator
      const creatorId = tournament.clubId || tournament.officialId || tournament.officialCoachId;
      if (creatorId) {
        sendNotificationToUser(creatorId, {
          type: "TOURNAMENT_APPROVED",
          message: `${senderName} commented on your tournament: "${message.trim()}"`,
          tournamentId: id,
          createdAt: replyMessage.createdAt.toISOString(),
        });
      }
    } else if (isCreator) {
      // If the creator commented, we can notify admins (e.g. using sendNotificationToAdmins if imported)
      try {
        const { sendNotificationToAdmins } = await import("../../socket/socket.js");
        sendNotificationToAdmins({
          type: "NEW_TOURNAMENT",
          tournamentId: id,
          message: `Tournament creator (${senderName}) left a comment on "${tournament.title}": "${message.trim()}"`,
        });
      } catch (wsErr) {
        console.error("WS notify admins error:", wsErr);
      }
    }

    return res.json({ message: "Reply sent successfully", reply: replyMessage });
  } catch (error) {
    console.error("Error sending tournament reply:", error);
    return res.status(500).json({ error: "Internal Server Error" });
  }
};

// ─── ANY AUTHORIZED: Get Tournament Messages ──────────────────────────────────
export const getTournamentMessages = async (req: Request, res: Response) => {
  const id = req.params.id as string;
  try {
    const messages = await prisma.tournamentMessage.findMany({
      where: { tournamentId: id },
      orderBy: { createdAt: "asc" }
    });
    return res.json(messages);
  } catch (error) {
    console.error("Error fetching tournament messages:", error);
    return res.status(500).json({ error: "Internal Server Error" });
  }
};

// ─── ANY AUTHORIZED: Get Tournament By Id ────────────────────────────────────
export const getTournamentById = async (req: Request, res: Response) => {
  const id = req.params.id as string;
  try {
    const tournament = await prisma.tournament.findUnique({
      where: { id },
      include: {
        club: { select: { name: true, district: { select: { id: true, name: true, zoneName: true } } } }
      }
    });
    if (!tournament) return res.status(404).json({ error: "Tournament not found" });
    return res.json(tournament);
  } catch (error) {
    console.error("Error fetching tournament by ID:", error);
    return res.status(500).json({ error: "Internal Server Error" });
  }
};

// ─── ANY AUTHORIZED: Get Tournament Draws ────────────────────────────────────
export const getTournamentDraws = async (req: Request, res: Response) => {
  const id = req.params.id as string;
  try {
    const draws = await prisma.tournamentDraw.findMany({
      where: { tournamentId: id }
    });
    return res.json(draws);
  } catch (error) {
    console.error("Error fetching draws:", error);
    return res.status(500).json({ error: "Internal Server Error" });
  }
};

// ─── HELPER: Auto-advance winner to next round ──────────────────────────────
/** A finished match with a real result: its winner is one of its two fighters. */
const isLockedResult = (m: any): boolean =>
  m?.status === "COMPLETED" && !!m.winnerId &&
  (m.winnerId === m.slotA?.playerId || m.winnerId === m.slotB?.playerId);

/**
 * Completed matches can't be changed by a later save. Returns the first offending match, or null.
 * Allowed: repechage / bronze matches whose fighters were re-routed (the old result belonged to
 * other players), and void results whose "winner" was never in the match.
 */
const findChangedLockedResult = (currentRounds: unknown, incomingRounds: unknown, allowMatchId?: string): any | null => {
  if (!Array.isArray(currentRounds) || !Array.isArray(incomingRounds)) return null;
  const incoming = new Map<string, any>();
  for (const r of incomingRounds) if (Array.isArray(r)) for (const m of r) if (m?.matchId) incoming.set(m.matchId, m);
  for (const r of currentRounds) {
    if (!Array.isArray(r)) continue;
    for (const m of r) {
      if (!isLockedResult(m) || m.slotA?.isBye || m.slotB?.isBye) continue;
      if (allowMatchId && m.matchId === allowMatchId) continue; // the organiser's result correction
      const next = incoming.get(m.matchId);
      if (!next) continue;
      const sameFighters = next.slotA?.playerId === m.slotA?.playerId && next.slotB?.playerId === m.slotB?.playerId;
      if (!sameFighters) continue;
      if (next.status !== "COMPLETED" || next.winnerId !== m.winnerId) return m;
    }
  }
  return null;
};

/**
 * For a live correction: every match that has been played (not a BYE walkover) or is in progress
 * must still be in the draw with the same fighters, status and winner. Returns the first that isn't.
 */
const findChangedPlayedMatch = (currentRounds: unknown, incomingRounds: unknown): any | null => {
  if (!Array.isArray(currentRounds) || !Array.isArray(incomingRounds)) return null;
  const incoming = new Map<string, any>();
  for (const r of incomingRounds) if (Array.isArray(r)) for (const m of r) if (m?.matchId) incoming.set(m.matchId, m);
  for (const r of currentRounds) {
    if (!Array.isArray(r)) continue;
    for (const m of r) {
      const played = (m?.status === "COMPLETED" && !m.slotA?.isBye && !m.slotB?.isBye) || m?.status === "IN_PROGRESS";
      if (!played) continue;
      const next = incoming.get(m.matchId);
      if (!next || next.slotA?.playerId !== m.slotA?.playerId || next.slotB?.playerId !== m.slotB?.playerId ||
          next.status !== m.status || (next.winnerId ?? null) !== (m.winnerId ?? null)) return m;
    }
  }
  return null;
};

/** Main-bracket rounds only: repechage / bronze rounds (rr_ matches) don't follow the "next round" rule. */
const mainRoundCount = (rounds: any[]): number =>
  rounds.some((r) => Array.isArray(r) && r.some((m: any) => typeof m?.matchId === "string" && (m.matchId.startsWith("rr_rep") || m.matchId.startsWith("rr_bronze"))))
    ? rounds.length - 2
    : rounds.length;

const autoAdvanceWinner = (rounds: any[]): any[] => {
  // Round robin: every match stands alone, nobody advances to the next round
  const firstId: string = rounds?.[0]?.[0]?.matchId ?? "";
  if (firstId.startsWith("rr_") && !firstId.startsWith("rr_rep") && !firstId.startsWith("rr_bronze")) return rounds;
  // Process each main-bracket round from first to second-to-last
  for (let roundIdx = 0; roundIdx < mainRoundCount(rounds) - 1; roundIdx++) {
    const currentRound = rounds[roundIdx];
    const nextRound = rounds[roundIdx + 1];

    // Check each match in current round
    for (let matchIdx = 0; matchIdx < currentRound.length; matchIdx++) {
      const match = currentRound[matchIdx];

      // If match is completed and has a winner
      if (match.status === "COMPLETED" && match.winnerId) {
        // Find which slot in next round this winner should occupy
        const nextMatchIdx = Math.floor(matchIdx / 2);
        const isFirstSlot = matchIdx % 2 === 0; // Slots A and B alternate

          if (nextMatchIdx < nextRound.length) {
            const nextMatch = nextRound[nextMatchIdx];
            const isWinnerA = match.winnerId === match.slotA.playerId;
            const winnerSlot = {
              playerId: match.winnerId,
              regId: isWinnerA ? (match.slotA as any).regId : (match.slotB as any).regId,
              playerName: isWinnerA ? match.slotA.playerName : match.slotB.playerName,
              club: isWinnerA ? match.slotA.club : match.slotB.club,
              isBye: false,
              seedNumber: isWinnerA ? match.slotA.seedNumber : match.slotB.seedNumber,
            };

            // Update the appropriate slot (A or B) if it's TBD
            if (isFirstSlot && nextMatch.slotA.playerName === "TBD") {
              nextRound[nextMatchIdx].slotA = winnerSlot;
            } else if (!isFirstSlot && nextMatch.slotB.playerName === "TBD") {
              nextRound[nextMatchIdx].slotB = winnerSlot;
            }
            
            // Bronze Match Logic: If this is the semi-final and a bronze match exists
            if (roundIdx === mainRoundCount(rounds) - 2 && nextRound.length > 1) {
              const loserSlot = {
                playerId: isWinnerA ? match.slotB.playerId : match.slotA.playerId,
                regId: isWinnerA ? (match.slotB as any).regId : (match.slotA as any).regId,
                playerName: isWinnerA ? match.slotB.playerName : match.slotA.playerName,
                club: isWinnerA ? match.slotB.club : match.slotA.club,
                isBye: false,
                seedNumber: isWinnerA ? match.slotB.seedNumber : match.slotA.seedNumber,
              };

              const bronzeMatch = nextRound[1];
              if (isFirstSlot && bronzeMatch.slotA.playerName === "TBD") {
                nextRound[1].slotA = loserSlot;
              } else if (!isFirstSlot && bronzeMatch.slotB.playerName === "TBD") {
                nextRound[1].slotB = loserSlot;
              }
            }
          }
      }
    }
  }

  return rounds;
};

// ─── ADMIN/CLUB: Save Tournament Draw ────────────────────────────────────────
// A user may modify a match/draw if they own the tournament (club/official),
// are a global admin, or are the referee assigned to that draw's specific mat —
// a coach assigned to Mat 1 must not be able to edit matches on Mat 2.
async function canModifyTournamentMatch(
  userId: string,
  role: string,
  tournament: ManagedTournament,
  matNumber: number,
  tournamentId: string
): Promise<boolean> {
  if (role !== "COACH" && (await canManageTournament(userId, role, tournament))) return true;
  if (role === "COACH") {
    const isAssigned = await prisma.tournamentMat.findFirst({
      where: { tournamentId, refereeId: userId, matNumber }
    });
    return !!isAssigned;
  }
  return false;
}

// ─── Start / un-start one category ───────────────────────────────────────────
// The organiser decides which categories run and when. A category can start once registration is
// closed and its draw is made; it can be un-started only while none of its matches has been played.
/**
 * Scoreboard timing for a category: regular match time and golden score limit (seconds).
 * applyToAgeGroup = also set it on every other weight of the same age group and gender.
 * Matches already running keep their clock; the scoreboard picks this up for matches not yet begun.
 */
export const setCategoryTiming = async (req: Request, res: Response) => {
  const { userId, role } = (req as any).user;
  const id = req.params.id as string;
  const { ageGroup, exactAge = 0, gender, weightCategory, matchDuration, goldenScoreLimit, applyToAgeGroup } = req.body;
  if (!ageGroup || !gender || !weightCategory) {
    return res.status(400).json({ error: "ageGroup, gender and weightCategory are required" });
  }
  const duration = matchDuration === null ? null : Number(matchDuration);
  if (duration !== null && (!Number.isInteger(duration) || duration < 30 || duration > 900)) {
    return res.status(400).json({ error: "Match time must be between 0:30 and 15:00" });
  }
  const gsLimit = goldenScoreLimit === null || goldenScoreLimit === undefined || Number(goldenScoreLimit) === 0 ? null : Number(goldenScoreLimit);
  if (gsLimit !== null && (!Number.isInteger(gsLimit) || gsLimit < 10 || gsLimit > 900)) {
    return res.status(400).json({ error: "Golden score limit must be between 0:10 and 15:00, or unlimited" });
  }
  try {
    const tournament = await prisma.tournament.findUnique({ where: { id } });
    if (!tournament) return res.status(404).json({ error: "Tournament not found" });
    if (!(await canManageTournament(userId, role, tournament))) {
      return res.status(403).json({ error: "This tournament does not belong to you" });
    }
    if (tournament.status === "CLOSED") return res.status(400).json({ error: "This tournament is already completed" });

    const where = applyToAgeGroup
      ? { tournamentId: id, ageGroup, gender, exactAge: Number(exactAge) }
      : { tournamentId: id, ageGroup, gender, exactAge: Number(exactAge), weightCategory };
    const result = await prisma.tournamentDraw.updateMany({ where, data: { matchDuration: duration, goldenScoreLimit: gsLimit } });
    if (result.count === 0) return res.status(400).json({ error: "Make and save this category's draw first" });

    const updated = await prisma.tournamentDraw.findMany({
      where, select: { ageGroup: true, exactAge: true, gender: true, weightCategory: true, matchDuration: true, goldenScoreLimit: true },
    });
    return res.json({ message: `Timing saved for ${result.count} ${result.count === 1 ? "category" : "categories"}`, draws: updated });
  } catch (error) {
    console.error("Error saving category timing:", error);
    return res.status(500).json({ error: "Internal Server Error" });
  }
};

/**
 * Organiser-only reset of a started category whose draw went wrong: the category stops, its draw
 * and every result in it are cleared, so it can be drawn and started again. Mat and timing stay.
 * Not allowed once the category is concluded (certificates / points already issued).
 */
export const resetCategory = async (req: Request, res: Response) => {
  const { userId, role } = (req as any).user;
  const id = req.params.id as string;
  const { ageGroup, exactAge = 0, gender, weightCategory, reason } = req.body;
  if (!ageGroup || !gender || !weightCategory) {
    return res.status(400).json({ error: "ageGroup, gender and weightCategory are required" });
  }
  const why = String(reason ?? "").trim();
  if (why.length < 5) return res.status(400).json({ error: "Give a reason for the reset (at least 5 characters)" });
  try {
    const tournament = await prisma.tournament.findUnique({ where: { id } });
    if (!tournament) return res.status(404).json({ error: "Tournament not found" });
    if (!(await canManageTournament(userId, role, tournament))) {
      return res.status(403).json({ error: "Only the organiser can reset a category" });
    }
    if (tournament.status === "CLOSED") return res.status(400).json({ error: "This tournament is already completed" });

    const draw = await prisma.tournamentDraw.findUnique({
      where: { tournamentId_ageGroup_exactAge_gender_weightCategory: { tournamentId: id, ageGroup, exactAge: Number(exactAge), gender, weightCategory } },
    });
    if (!draw) return res.status(404).json({ error: "This category has no draw" });
    if (draw.isConcluded) return res.status(400).json({ error: "This category is concluded (certificates issued) and can't be reset" });

    const rounds = Array.isArray(draw.rounds) ? (draw.rounds as any[]) : [];
    const played = rounds.flat().filter((m: any) => m?.status === "IN_PROGRESS" || (m?.status === "COMPLETED" && !m.slotA?.isBye && !m.slotB?.isBye)).length;
    await prisma.tournamentDraw.update({ where: { id: draw.id }, data: { rounds: [], startedAt: null } });
    console.info(`[category reset] tournament=${id} ${ageGroup}/${exactAge}/${gender}/${weightCategory} by user=${userId} (${role}); ${played} played match(es) cleared; reason: ${why.slice(0, 300)}`);
    return res.json({ message: `${ageGroup} ${weightCategory} reset: draw and ${played} result${played === 1 ? "" : "s"} cleared. Make the draw again, then Start.` });
  } catch (error) {
    console.error("Error resetting category:", error);
    return res.status(500).json({ error: "Internal Server Error" });
  }
};

export const setCategoryStarted = async (req: Request, res: Response) => {
  const { userId, role } = (req as any).user;
  const id = req.params.id as string;
  const { ageGroup, exactAge = 0, gender, weightCategory, started } = req.body;
  if (!ageGroup || !gender || !weightCategory || typeof started !== "boolean") {
    return res.status(400).json({ error: "ageGroup, gender, weightCategory and started are required" });
  }
  try {
    const tournament = await prisma.tournament.findUnique({ where: { id } });
    if (!tournament) return res.status(404).json({ error: "Tournament not found" });
    if (!(await canManageTournament(userId, role, tournament))) {
      return res.status(403).json({ error: "This tournament does not belong to you" });
    }
    if (tournament.status === "CLOSED") return res.status(400).json({ error: "This tournament is already completed" });
    if (started && !tournament.registrationClosed) return res.status(400).json({ error: "Close registration before starting a category" });

    const draw = await prisma.tournamentDraw.findUnique({
      where: { tournamentId_ageGroup_exactAge_gender_weightCategory: { tournamentId: id, ageGroup, exactAge: Number(exactAge), gender, weightCategory } },
    });
    const rounds = Array.isArray(draw?.rounds) ? (draw!.rounds as any[]) : [];
    if (!draw || rounds.length === 0) return res.status(400).json({ error: "Make and save this category's draw first" });

    if (!started) {
      const played = rounds.some((round: any[]) => Array.isArray(round) && round.some((m: any) =>
        m?.status === "IN_PROGRESS" || (m?.status === "COMPLETED" && !m.slotA?.isBye && !m.slotB?.isBye)));
      if (played) return res.status(400).json({ error: "Matches in this category have already been played; it can't be stopped" });
    }

    const updated = await prisma.tournamentDraw.update({
      where: { id: draw.id },
      data: { startedAt: started ? (draw.startedAt ?? new Date()) : null },
    });
    return res.json({
      message: started ? `${ageGroup} ${weightCategory} started on Mat ${updated.matNumber}` : `${ageGroup} ${weightCategory} is no longer started`,
      startedAt: updated.startedAt,
    });
  } catch (error) {
    console.error("Error starting category:", error);
    return res.status(500).json({ error: "Internal Server Error" });
  }
};

export const saveTournamentDraw = async (req: Request, res: Response) => {
  const { userId, role } = (req as any).user;
  const id = req.params.id as string;
  const { ageGroup, exactAge, gender, weightCategory, matNumber, rounds, correction } = req.body;
  // Organiser changing the winner of a finished match (from the draw sheet): that one locked result may change
  const resultEdit = typeof req.body?.resultEdit === "string" ? (req.body.resultEdit as string) : undefined;

  const isClub = role === "CLUB";
  const isOfficial = ["DISTRICT_PRESIDENT", "DISTRICT_SECRETARY", "ZONE_PRESIDENT", "ZONE_SECRETARY", "STATE_PRESIDENT", "STATE_SECRETARY", "CEO", "SUPER_ADMIN"].includes(role);
  const isCoach = role === "COACH";

  if (!isClub && !isOfficial && !isCoach) {
    return res.status(403).json({ error: "Only authorized personnel can save draws" });
  }

  if (!ageGroup || exactAge === undefined || !gender || !weightCategory || !rounds) {
    return res.status(400).json({ error: "Missing required draw parameters" });
  }

  try {
    const tournament = await prisma.tournament.findUnique({ where: { id } });
    if (!tournament) return res.status(404).json({ error: "Tournament not found" });

    const allowed = await canModifyTournamentMatch(userId, role, tournament, matNumber ? Number(matNumber) : 1, id);
    if (!allowed) {
      return res.status(403).json({
        error: isCoach ? "You are not assigned as a referee to this mat" : "This tournament does not belong to you"
      });
    }

    // Generating (or re-shuffling) a bracket needs the whole category weighed
    // in first. Score updates during play always carry a started match, so
    // they're never blocked by this.
    const hasStartedMatch = Array.isArray(rounds) && rounds.some((round: any[]) =>
      Array.isArray(round) && round.some((m: any) =>
        m?.status === "IN_PROGRESS" || (m?.status === "COMPLETED" && !m.slotA?.isBye && !m.slotB?.isBye)
      )
    );
    if (!hasStartedMatch) {
      const notWeighed = await prisma.tournamentRegistration.count({
        where: {
          tournamentId: id,
          ageGroup,
          gender,
          weightCategory,
          status: "APPROVED",
          ...(Number(exactAge) !== 0 && { player: { age: Number(exactAge) } }),
          OR: [{ weighInStatus: null }, { weighInStatus: { not: "PASSED" } }],
        },
      });
      if (notWeighed > 0) {
        return res.status(400).json({ error: `${notWeighed} player(s) in ${ageGroup} ${gender} ${weightCategory} still need weigh-in before the draw` });
      }
    }

    const current = await prisma.tournamentDraw.findUnique({
      where: { tournamentId_ageGroup_exactAge_gender_weightCategory: { tournamentId: id, ageGroup, exactAge: Number(exactAge), gender, weightCategory } },
      select: { startedAt: true, rounds: true, isConcluded: true },
    });
    if (resultEdit) {
      if (!(await canManageTournament(userId, role, tournament))) {
        return res.status(403).json({ error: "Only the organiser can change a match result" });
      }
      if (current?.isConcluded) {
        return res.status(400).json({ error: "This category is concluded (certificates issued): its results can't be changed" });
      }
      const all = (r: unknown) => (Array.isArray(r) ? r.flat() : []) as any[];
      const before = all(current?.rounds).find((m) => m?.matchId === resultEdit);
      const after = all(rounds).find((m) => m?.matchId === resultEdit);
      if (!before || !after) return res.status(404).json({ error: "Match not found in this draw" });
      const sameFighters = before.slotA?.playerId === after.slotA?.playerId && before.slotB?.playerId === after.slotB?.playerId;
      if (!sameFighters || !isLockedResult(after)) {
        return res.status(400).json({ error: "A corrected result needs the same two fighters and one of them as winner" });
      }
    }
    // Once a category has started its draw is locked: score updates are fine, new pairings are not.
    if (current?.startedAt) {
      if (correction === true) {
        // Live correction by the organiser (a draw made wrong): unplayed matches may change,
        // played or running ones must stay exactly as they are.
        if (!(await canManageTournament(userId, role, tournament))) {
          return res.status(403).json({ error: "Only the organiser can correct a live draw" });
        }
        const frozen = findChangedPlayedMatch(current.rounds, rounds);
        if (frozen) {
          return res.status(409).json({ error: `Match ${frozen.matchNumber ?? ""} (${frozen.slotA?.playerName} v ${frozen.slotB?.playerName}) has been played or is in progress and can't be changed` });
        }
      } else {
        const pairs = (r: any) => (Array.isArray(r) && Array.isArray(r[0]) ? r[0] : []).map((m: any) => `${m?.slotA?.playerId ?? "-"}|${m?.slotB?.playerId ?? "-"}`).join(",");
        if (pairs(current.rounds) !== pairs(rounds)) {
          return res.status(400).json({ error: `The ${ageGroup} ${weightCategory} category has started, so its draw can no longer be changed` });
        }
      }
    }
    if (hasStartedMatch) {
      if (!current?.startedAt) {
        return res.status(400).json({ error: `Start the ${ageGroup} ${weightCategory} category before playing its matches` });
      }
    }
    const changed = current ? findChangedLockedResult(current.rounds, rounds, resultEdit) : null;
    if (changed) {
      return res.status(409).json({ error: `Match ${changed.matchNumber ?? ""} (${changed.slotA?.playerName} v ${changed.slotB?.playerName}) is already completed and locked` });
    }

    // Auto-advance winners to next round
    const updatedRounds = autoAdvanceWinner(JSON.parse(JSON.stringify(rounds)));

    const draw = await prisma.tournamentDraw.upsert({
      where: {
        tournamentId_ageGroup_exactAge_gender_weightCategory: {
          tournamentId: id,
          ageGroup,
          exactAge: Number(exactAge),
          gender,
          weightCategory,
        }
      },
      update: {
        matNumber: matNumber ? Number(matNumber) : 1,
        rounds: updatedRounds
      },
      create: {
        tournamentId: id,
        ageGroup,
        exactAge: Number(exactAge),
        gender,
        weightCategory,
        matNumber: matNumber ? Number(matNumber) : 1,
        rounds: updatedRounds
      }
    });
    return res.json({ message: "Draw saved successfully", draw });
  } catch (error) {
    console.error("Error saving draw:", error);
    return res.status(500).json({ error: "Internal Server Error" });
  }
};

// ─── ADMIN/CLUB/OFFICIAL: Submit Final Results ───────────────────────────────
export const submitTournamentResults = async (req: Request, res: Response) => {
  const { userId, role } = (req as any).user;
  const id = req.params.id as string;
  const { results, ageGroup, exactAge, gender, weightCategory } = req.body;

  const isClub = role === "CLUB";
  const isOfficial = ["DISTRICT_PRESIDENT", "DISTRICT_SECRETARY", "ZONE_PRESIDENT", "ZONE_SECRETARY", "STATE_PRESIDENT", "STATE_SECRETARY", "CEO", "SUPER_ADMIN"].includes(role);

  if (!isClub && !isOfficial) {
    return res.status(403).json({ error: "Only clubs and officials can submit results" });
  }

  try {
    const tournament = await prisma.tournament.findUnique({ where: { id } });
    if (!tournament) return res.status(404).json({ error: "Tournament not found" });
    if (!(await canManageTournament(userId, role, tournament))) return res.status(403).json({ error: "This tournament does not belong to you" });

    // Ensure all registrations/players are in this tournament
    const regIds = results.map((r: any) => r.regId).filter(Boolean);
    const playerIds = results.map((r: any) => r.playerId).filter(Boolean);

    let validRegistrations;
    if (regIds.length > 0) {
      validRegistrations = await prisma.tournamentRegistration.findMany({
        where: { id: { in: regIds }, tournamentId: id },
      });
      if (validRegistrations.length !== regIds.length) {
        return res.status(400).json({ error: "One or more registrations are invalid for this tournament" });
      }
    } else {
      validRegistrations = await prisma.tournamentRegistration.findMany({
        where: { tournamentId: id, playerId: { in: playerIds } },
      });
      if (validRegistrations.length !== playerIds.length) {
        return res.status(400).json({ error: "One or more players are not registered in this tournament" });
      }
    }

    // Use a transaction to update placements
    await prisma.$transaction(
      results.map((r: any) => {
        if (r.regId) {
          return prisma.tournamentRegistration.update({
            where: { id: r.regId },
            data: { placement: r.placement },
          });
        } else {
          return prisma.tournamentRegistration.updateMany({
            where: { tournamentId: id, playerId: r.playerId },
            data: { placement: r.placement },
          });
        }
      })
    );

    // Placement and sportsmanship points follow the submitted results.
    await awardTournamentPoints(id);

    let isTournamentClosed = false;

    if (ageGroup && gender && weightCategory) {
      // Conclude the specific category draw
      await prisma.tournamentDraw.update({
        where: {
          tournamentId_ageGroup_exactAge_gender_weightCategory: {
            tournamentId: id,
            ageGroup,
            exactAge: exactAge !== undefined ? Number(exactAge) : 0,
            gender,
            weightCategory,
          }
        },
        data: { isConcluded: true }
      });

      // Check if all draws are concluded
      const allDraws = await prisma.tournamentDraw.findMany({
        where: { tournamentId: id }
      });
      // Placeholder draws created at registration ({ participants: [] }) never get a
      // bracket, so they must not block the tournament from closing.
      const realDraws = allDraws.filter((d: any) => Array.isArray(d.rounds) && d.rounds.length > 0);
      const allConcluded = realDraws.every((d: any) => d.isConcluded);
      if (allConcluded && realDraws.length > 0) {
        await prisma.tournament.update({
          where: { id },
          data: { status: "CLOSED" },
        });
        isTournamentClosed = true;
      }
    } else {
      // Legacy behavior: conclude the entire tournament
      await prisma.tournamentDraw.updateMany({
        where: { tournamentId: id },
        data: { isConcluded: true }
      });
      await prisma.tournament.update({
        where: { id },
        data: { status: "CLOSED" },
      });
      isTournamentClosed = true;
    }

    return res.json({ 
      message: isTournamentClosed ? "Results submitted successfully. Tournament is now closed." : "Category results submitted successfully.",
      isTournamentClosed
    });
  } catch (error) {
    console.error("Error submitting results:", error);
    return res.status(500).json({ error: "Internal Server Error" });
  }
};

export const getTournamentMats = async (req: Request, res: Response) => {
  const { id } = req.params;
  try {
    const mats = await prisma.tournamentMat.findMany({
      where: { tournamentId: id as string },
      include: { referee: { select: { fullName: true, permanentId: true, tempId: true } } },
      orderBy: { matNumber: 'asc' }
    });
    return res.json({ mats });
  } catch (error) {
    console.error("Error fetching tournament mats:", error);
    return res.status(500).json({ error: "Internal Server Error" });
  }
};

// Mats and their officials can be changed at any time (before or during the tournament); the
// admin screen saves after every change. Every mat 1..totalMats gets a row, with or without a
// referee, so unassigned mats are kept. A referee's scoring rights follow the row, so a change
// takes effect on their next action.
export const saveTournamentMats = async (req: Request, res: Response) => {
  const { id } = req.params;
  const { assignments, totalMats: totalMatsInput } = req.body as {
    assignments?: { matNumber: number; refereeId?: string | null }[];
    totalMats?: number;
  };
  const { userId, role } = (req as any).user;
  try {
    const tournament = await prisma.tournament.findUnique({ where: { id: id as string } });
    if (!tournament) return res.status(404).json({ error: "Tournament not found" });
    if (!(await canManageTournament(userId, role, tournament))) {
      return res.status(403).json({ error: "This tournament does not belong to you" });
    }
    if (tournament.status === "CLOSED") {
      return res.status(400).json({ error: "This tournament is already completed" });
    }

    const list = Array.isArray(assignments) ? assignments : [];
    const totalMats = totalMatsInput !== undefined
      ? Number(totalMatsInput)
      : Math.max(0, ...list.map((a) => Number(a.matNumber) || 0));
    if (!Number.isInteger(totalMats) || totalMats < 1 || totalMats > 50) {
      return res.status(400).json({ error: "Number of mats must be between 1 and 50" });
    }

    // Resolve referee IDs (UUID, Temp ID or Permanent ID).
    const refereeByMat = new Map<number, string>();
    for (const a of list) {
      const matNumber = Number(a.matNumber);
      if (!Number.isInteger(matNumber) || matNumber < 1 || matNumber > totalMats || !a.refereeId) continue;
      const referee = await prisma.coachReferee.findFirst({
        where: { OR: [{ id: a.refereeId }, { tempId: a.refereeId }, { permanentId: a.refereeId }] },
        select: { id: true, fullName: true },
      });
      if (!referee) return res.status(400).json({ error: `Mat ${matNumber}: referee not found` });
      const elsewhere = [...refereeByMat.entries()].find(([, rid]) => rid === referee.id);
      if (elsewhere) return res.status(400).json({ error: `${referee.fullName} is already on Mat ${elsewhere[0]}. One referee can't run two mats.` });
      refereeByMat.set(matNumber, referee.id);
    }

    // Mats being removed must not have draws scheduled on them.
    const stranded = await prisma.tournamentDraw.findMany({
      where: { tournamentId: id as string, matNumber: { gt: totalMats } },
      select: { matNumber: true },
      distinct: ["matNumber"],
    });
    if (stranded.length) {
      const mats = stranded.map((d) => `Mat ${d.matNumber}`).join(", ");
      return res.status(400).json({ error: `${mats} already has draws. Move those categories to another mat before removing it.` });
    }

    const rows = Array.from({ length: totalMats }, (_, i) => ({
      tournamentId: id as string,
      matNumber: i + 1,
      refereeId: refereeByMat.get(i + 1) ?? null,
    }));
    await prisma.$transaction([
      prisma.tournamentMat.deleteMany({ where: { tournamentId: id as string } }),
      prisma.tournamentMat.createMany({ data: rows }),
      prisma.tournament.update({ where: { id: id as string }, data: { numberOfMats: totalMats } }),
    ]);

    const mats = await prisma.tournamentMat.findMany({
      where: { tournamentId: id as string },
      include: { referee: { select: { fullName: true, permanentId: true, tempId: true } } },
      orderBy: { matNumber: "asc" },
    });
    return res.json({ message: "Mats saved", mats });
  } catch (error) {
    console.error("Error saving tournament mats:", error);
    return res.status(500).json({ error: "Internal Server Error" });
  }
};

export const getRefereeMats = async (req: Request | any, res: Response) => {
  try {
    const refereeId = req.user?.userId;
    if (!refereeId) return res.status(401).json({ error: "Unauthorized" });

    const mats = await prisma.tournamentMat.findMany({
      where: { refereeId },
      include: {
        tournament: {
          select: { id: true, title: true, date: true, status: true, location: true }
        }
      },
      orderBy: { tournament: { date: 'desc' } }
    });

    return res.json({ mats });
  } catch (error) {
    console.error("Error fetching referee mats:", error);
    return res.status(500).json({ error: "Internal Server Error" });
  }
};

export const submitMatchResult = async (req: Request, res: Response) => {
  const { userId, role } = (req as any).user;
  const { id, matchId } = req.params;
  const { winnerId } = req.body;

  try {
    const tournament = await prisma.tournament.findUnique({ where: { id: id as string } });
    if (!tournament) return res.status(404).json({ error: "Tournament not found" });

    const draws = await prisma.tournamentDraw.findMany({ where: { tournamentId: id as string } });

    let targetDraw: (typeof draws)[number] | null = null;
    let targetMatch: any = null;
    for (const draw of draws) {
      const rounds: any[][] = draw.rounds as any[][];
      for (const round of rounds) {
        const match = round.find((m: any) => m.matchId === matchId);
        if (match) { targetDraw = draw; targetMatch = match; break; }
      }
      if (targetMatch) break;
    }

    if (!targetDraw || !targetMatch) return res.status(404).json({ error: "Match not found" });
    if (!targetDraw.startedAt) return res.status(400).json({ error: `The ${targetDraw.ageGroup} ${targetDraw.weightCategory} category hasn't been started yet` });

    const allowed = await canModifyTournamentMatch(userId, role, tournament, targetDraw.matNumber, id as string);
    if (!allowed) return res.status(403).json({ error: "You are not authorized to update this match" });

    if (isLockedResult(targetMatch)) return res.status(409).json({ error: "This match is already completed and locked" });
    if (winnerId !== targetMatch.slotA?.playerId && winnerId !== targetMatch.slotB?.playerId) {
      return res.status(400).json({ error: "The winner must be one of the two fighters in this match" });
    }
    targetMatch.winnerId = winnerId;
    targetMatch.status = "COMPLETED";

    await prisma.tournamentDraw.update({
      where: { id: targetDraw.id },
      data: { rounds: targetDraw.rounds as any }
    });

    return res.json({ message: "Match result saved successfully" });
  } catch (error) {
    console.error("Error saving match result:", error);
    return res.status(500).json({ error: "Internal Server Error" });
  }
};

export const updateMatchState = async (req: Request, res: Response) => {
  const { userId, role } = (req as any).user;
  const { id, matchId } = req.params;
  const { scoreA, scoreB, logs, timeLeft, status } = req.body;

  try {
    const tournament = await prisma.tournament.findUnique({ where: { id: id as string } });
    if (!tournament) return res.status(404).json({ error: "Tournament not found" });

    const draws = await prisma.tournamentDraw.findMany({ where: { tournamentId: id as string } });

    let targetDraw: (typeof draws)[number] | null = null;
    let targetMatch: any = null;
    for (const draw of draws) {
      const rounds: any[][] = draw.rounds as any[][];
      for (const round of rounds) {
        const match = round.find((m: any) => m.matchId === matchId);
        if (match) { targetDraw = draw; targetMatch = match; break; }
      }
      if (targetMatch) break;
    }

    if (!targetDraw || !targetMatch) return res.status(404).json({ error: "Match not found" });
    if (!targetDraw.startedAt) return res.status(400).json({ error: `The ${targetDraw.ageGroup} ${targetDraw.weightCategory} category hasn't been started yet` });

    const allowed = await canModifyTournamentMatch(userId, role, tournament, targetDraw.matNumber, id as string);
    if (!allowed) return res.status(403).json({ error: "You are not authorized to update this match" });

    if (isLockedResult(targetMatch)) return res.status(409).json({ error: "This match is already completed and locked" });
    if (status === "COMPLETED") return res.status(400).json({ error: "Declare the winner to complete a match" });
    if (scoreA !== undefined) targetMatch.scoreA = scoreA;
    if (scoreB !== undefined) targetMatch.scoreB = scoreB;
    if (logs !== undefined) targetMatch.logs = logs;
    if (timeLeft !== undefined) targetMatch.timeLeft = timeLeft;
    if (status !== undefined) targetMatch.status = status;

    await prisma.tournamentDraw.update({
      where: { id: targetDraw.id },
      data: { rounds: targetDraw.rounds as any }
    });

    return res.json({ message: "Match state updated successfully" });
  } catch (error) {
    console.error("Error updating match state:", error);
    return res.status(500).json({ error: "Internal Server Error" });
  }
};

// Matches an Excel column value regardless of exact header wording — case,
// spacing, punctuation, and unit suffixes like "(kg)"/"(cm)" are ignored, so
// "Player Name" / "Full Name" / "full_name" all resolve to the same field.
function normalizeHeader(s: string): string {
  return s.toLowerCase().replace(/\(.*?\)/g, "").replace(/[^a-z0-9]/g, "");
}

function pickField(row: Record<string, any>, aliases: string[]): any {
  const normalizedRow: Record<string, any> = {};
  for (const key of Object.keys(row)) {
    normalizedRow[normalizeHeader(key)] = row[key];
  }
  for (const alias of aliases) {
    const value = normalizedRow[normalizeHeader(alias)];
    if (value !== undefined && value !== null && value !== "") return value;
  }
  return undefined;
}

// Excel serial dates arrive as plain numbers, which `new Date(n)` would wrongly
// read as milliseconds since 1970.
function parseImportDob(value: any): Date | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  return typeof value === "number" ? new Date((value - (25567 + 2)) * 86400 * 1000) : new Date(value);
}

/** Name words, lower-cased and sorted, so "T.S. Parvathy" and "Parvathy T S" compare equal. */
const nameKey = (name: any) => String(name ?? "").toLowerCase().split(/[^a-z]+/).filter(Boolean).sort().join(" ");
const dayKey = (d: Date) => d.toISOString().slice(0, 10);

// Finds the bulk-import row's existing player. Aadhaar and Student ID identify a
// player on their own. Email and Phone do not: in an Entries export they are
// usually the coach's or club's contact, shared by many players, so a player
// found through them only counts when their name (and date of birth, if given)
// also match the row. Otherwise one player would swallow every other row with
// the same contact.
async function findStudentForImport(ids: { aadhaar?: string; studentId?: any; email?: any; mobile?: any; fullName?: any; dob?: Date }) {
  if (ids.aadhaar) {
    const s = await prisma.student.findUnique({ where: { aadhaarNumber: ids.aadhaar } });
    if (s) return s;
  }
  if (ids.studentId) {
    const id = String(ids.studentId).trim();
    const s = await prisma.student.findFirst({ where: { OR: [{ permanentId: id }, { tempId: id }] } });
    if (s) return s;
  }
  const isSamePerson = (s: { fullName: string; dob: Date | null }) =>
    !!ids.fullName && nameKey(s.fullName) === nameKey(ids.fullName) &&
    (!ids.dob || isNaN(ids.dob.getTime()) || (!!s.dob && dayKey(s.dob) === dayKey(ids.dob)));
  // A player who imported behind a shared contact got placeholders, with the
  // shared phone kept as their alternate number, so look there too.
  const contact = [
    ...(ids.email ? [{ email: { equals: String(ids.email).trim(), mode: "insensitive" as const } }] : []),
    ...(ids.mobile ? [{ mobileNumber: String(ids.mobile).trim() }, { alternateMobileNumber: String(ids.mobile).trim() }] : []),
  ];
  if (!contact.length) return null;
  const candidates = await prisma.student.findMany({ where: { OR: contact } });
  return candidates.find(isSamePerson) ?? null;
}

// Finds an existing Student by Aadhaar number, or creates one with the same
// defaults the bulk-import flow has always used (auto-approved, tempId
// auto-generated, password hashed from mobile number). Shared by the Excel
// bulk-import path (which resolves district/taluk/club/coach by name before
// calling this) and the single-player "Create New Player" admin flow (which
// already has resolved IDs from dropdowns).
/** Trimmed father's name (max 100 chars), or undefined when blank. */
const fatherNameOf = (v: unknown) => {
  const s = v == null ? "" : String(v).trim().replace(/\s+/g, " ").slice(0, 100);
  return s || undefined;
};

async function findOrCreateStudentByAadhaar(input: {
  aadhaarNumber: string;
  fullName?: string;
  fatherName?: string;
  email?: string;
  mobileNumber?: string;
  alternateMobileNumber?: string;
  dob?: Date;
  gender?: string;
  districtId?: string;
  talukId?: string;
  schoolName?: string;
  bloodGroup?: string;
  annualIncome?: number;
  grade?: string;
  weight?: string | null;
  height?: string | null;
  belt?: string | null;
  clubId?: string | null;
  coachId?: string | null;
}): Promise<{ student: Awaited<ReturnType<typeof prisma.student.create>> } | { error: string }> {
  const existing = await prisma.student.findUnique({ where: { aadhaarNumber: input.aadhaarNumber } });
  if (existing) {
    // Fill in a father's name the existing record is missing (it is printed on certificates).
    if (input.fatherName && !existing.fatherName) {
      return { student: await prisma.student.update({ where: { id: existing.id }, data: { fatherName: input.fatherName } }) };
    }
    return { student: existing };
  }

  if (!input.fullName || !input.dob || !input.gender || !input.districtId || !input.talukId) {
    return { error: "Player not found and missing required fields to create new player (Full Name, DOB, Gender, District, Taluk)" };
  }
  if (isNaN(input.dob.getTime())) {
    return { error: "Invalid Date of Birth format" };
  }

  const age = new Date().getFullYear() - input.dob.getFullYear();
  // No mobile given: a unique placeholder (the column is unique, so a shared "0000000000" would block the next player).
  const mobileNumber = input.mobileNumber || `PND${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
  const email = input.email || `dummy_${input.aadhaarNumber}@example.com`;
  const hashedPassword = await bcrypt.hash(String(mobileNumber), 10);

  try {
    const student = await prisma.student.create({
      data: {
        tempId: `TMP${crypto.randomBytes(4).toString("hex").toUpperCase()}`,
        districtId: input.districtId,
        talukId: input.talukId,
        fullName: input.fullName,
        fatherName: input.fatherName || null,
        dob: input.dob,
        age,
        gender: input.gender.toUpperCase() === "FEMALE" ? "FEMALE" : "MALE",
        mobileNumber: String(mobileNumber),
        ...(input.alternateMobileNumber && { alternateMobileNumber: input.alternateMobileNumber }),
        email: String(email),
        aadhaarNumber: input.aadhaarNumber,
        password: hashedPassword,
        status: "APPROVED", // Auto-approved from admin-side creation
        isImported: true, // completes their profile and pays before using the dashboard; credentials are emailed
        pincode: "000000",
        bloodGroup: input.bloodGroup || "UNKNOWN",
        address: "Unknown",
        city: "Unknown",
        state: "Tamil Nadu",
        addressPincode: "000000",
        nationality: "Indian",
        annualIncome: input.annualIncome ?? 0,
        schoolName: input.schoolName || "Unknown",
        grade: input.grade || "Unknown",
        weight: input.weight || null,
        height: input.height || null,
        belt: input.belt || null,
        clubId: input.clubId || null,
        coachId: input.coachId || null,
      },
    });
    // Email the new player their own username and password (in the background; a running job picks them up).
    startCredentialsJob();
    return { student };
  } catch (e) {
    return { error: `Failed to create player: ${e instanceof Error ? e.message : String(e)}` };
  }
}

// ─── CLUB/OFFICIAL: Bulk Import Players from Excel ───────────────────────────
export const bulkImportRegistrations = async (req: Request, res: Response) => {
  const { userId, role } = (req as any).user;
  const tournamentId = req.params.id as string;
  const file = req.file;

  const isClub = role === "CLUB";
  const isOfficial = ["SUPER_ADMIN", "CEO", "STATE_PRESIDENT", "STATE_SECRETARY", "ZONE_PRESIDENT", "ZONE_SECRETARY", "DISTRICT_PRESIDENT", "DISTRICT_SECRETARY"].includes(role);

  if (!isClub && !isOfficial) {
    if (file) fs.unlinkSync(file.path);
    return res.status(403).json({ error: "Access denied" });
  }

  if (!file) {
    return res.status(400).json({ error: "No Excel file uploaded" });
  }

  try {
    const tournament = await prisma.tournament.findUnique({ where: { id: tournamentId } });
    if (!tournament) {
      fs.unlinkSync(file.path);
      return res.status(404).json({ error: "Tournament not found" });
    }

    if (!(await canManageTournament(userId, role, tournament))) {
      fs.unlinkSync(file.path);
      return res.status(403).json({ error: "This tournament does not belong to you" });
    }

    // Compare against the end of the tournament's last day, not its start-of-day
    // timestamp — otherwise this blocks imports from the moment the tournament's
    // calendar date begins, even hours before it actually starts.
    const tournamentEnd = new Date(tournament.dateTo || tournament.date);
    tournamentEnd.setHours(23, 59, 59, 999);

    if (tournament.registrationClosed || tournamentEnd < new Date()) {
      fs.unlinkSync(file.path);
      return res.status(400).json({ error: "Registrations are closed or tournament has already started" });
    }

    // Parse Excel file
    const workbook = xlsx.readFile(file.path);
    const sheetName = workbook.SheetNames[0];
    const sheet = workbook.Sheets[sheetName as string];
    const data = xlsx.utils.sheet_to_json<any>(sheet as any);

    fs.unlinkSync(file.path); // clean up

    // Each row is independent, so rows are processed with bounded concurrency
    // instead of one-at-a-time — a 1000-row sheet processed serially (several
    // awaited DB round trips + a bcrypt hash per row) took minutes and looked
    // frozen to the client; batching cuts that down substantially.
    const processRow = async (row: any, index: number): Promise<{ ok: boolean; row: number; error?: string }> => {
      const rowNum = index + 2; // Assuming header is row 1
      try {
        // A tournament "Entries" export masks Aadhaar ("XXXX XXXX 1234"), so only a
        // full 12-digit number is used; such rows find the player by Student ID,
        // Email or Phone instead.
        const aadhaarDigits = String(pickField(row, ["Aadhaar Number", "Aadhaar", "AadhaarNumber"]) ?? "").replace(/\D/g, "");
        const aadhaar = aadhaarDigits.length === 12 ? aadhaarDigits : undefined;
        const studentIdInput = pickField(row, ["Student ID", "Player ID", "Permanent ID", "Temp ID"]);
        const emailInput = pickField(row, ["Email"]);
        const mobileInput = pickField(row, ["Mobile Number", "Mobile", "Phone"]);
        const ageGroupInput = pickField(row, ["Age Group"]);
        const weight = pickField(row, ["Weight", "Weight (kg)", "Weight entered"]);
        const height = pickField(row, ["Height", "Height (cm)"]);
        const belt = pickField(row, ["Belt", "Belt Rank", "Belt Colour", "Belt Color"]);
        const fullNameInput = pickField(row, ["Full Name", "Name", "FullName", "Player Name"]);
        const dobInput = parseImportDob(pickField(row, ["Date of Birth", "DOB"]));
        const coachIdInput = pickField(row, ["Coach ID", "Coach Id", "CoachId", "Coach"]);
        const clubName = pickField(row, ["Club", "Club Name"]);
        const paymentStatusInput = pickField(row, ["Payment Status", "Payment", "Paid", "Payment_Status"]);
        const isPaid = paymentStatusInput
          ? ["paid", "yes", "true", "y", "1"].includes(String(paymentStatusInput).trim().toLowerCase())
          : false;

        if (!aadhaar && !studentIdInput && !emailInput && !mobileInput) {
          return { ok: false, row: rowNum, error: "Give the 12-digit Aadhaar number, Student ID, Email or Phone to find the player" };
        }

        // Coach ID is optional — matches a coach's Mobile Number (recommended,
        // since it's known up-front without waiting on a system-generated ID),
        // Temp ID, or Permanent ID; all three are resolved internally. If it
        // doesn't match anything, the registration is still created without a coach.
        // Club is optional — matches by name (case-insensitive). Only applied
        // when creating a brand-new player; falls back to the tournament's own
        // club if the sheet doesn't specify one.
        const [coach, club, existingPlayer] = await Promise.all([
          coachIdInput
            ? prisma.coachReferee.findFirst({
                where: {
                  OR: [
                    { mobileNumber: String(coachIdInput).trim() },
                    { tempId: String(coachIdInput).trim() },
                    { permanentId: String(coachIdInput).trim() },
                  ],
                },
              })
            : Promise.resolve(null),
          clubName
            ? prisma.club.findFirst({ where: { name: { equals: String(clubName).trim(), mode: "insensitive" } } })
            : Promise.resolve(null),
          findStudentForImport({ aadhaar, studentId: studentIdInput, email: emailInput, mobile: mobileInput, fullName: fullNameInput, dob: dobInput }),
        ]);
        const resolvedCoachId: string | null = coach?.id || null;
        const resolvedClubId: string | null = club?.id || null;

        let player = existingPlayer;
        if (!player) {
          // Attempt to create new player from Excel data
          const fullName = fullNameInput;
          const dobStr = pickField(row, ["Date of Birth", "DOB"]);
          // Email and Phone are unique per player. When another player already
          // holds them (a shared coach/club contact), the new player gets
          // placeholders instead of failing, and the shared phone is kept as
          // their alternate number.
          const [emailTaken, mobileTaken] = await Promise.all([
            emailInput ? prisma.student.findFirst({ where: { email: { equals: String(emailInput).trim(), mode: "insensitive" } }, select: { id: true } }) : null,
            mobileInput ? prisma.student.findUnique({ where: { mobileNumber: String(mobileInput).trim() }, select: { id: true } }) : null,
          ]);
          const email = emailTaken ? undefined : emailInput;
          const mobileNumber = mobileTaken ? undefined : mobileInput;
          const genderStr = pickField(row, ["Gender", "Sex"]);
          // Home district, else (out-of-state players, or a spelling this list doesn't
          // use, e.g. "VILLUPURAM") the district they represent in an Entries export.
          const homeDistrictName = pickField(row, ["District Name", "District"]);
          const repDistrictName = pickField(row, ["Representing district / unit", "Representing District"]);
          const districtName = homeDistrictName ?? repDistrictName;
          const talukName = pickField(row, ["Taluk Name", "Taluk"]);
          const schoolName = pickField(row, ["School Name", "School", "Institution"]);

          if (!fullName || !dobStr || !genderStr || !districtName) {
            return { ok: false, row: rowNum, error: `Player not found and missing required fields to create new player (Full Name, DOB, Gender, District)` };
          }

          const dob = dobInput!;
          if (isNaN(dob.getTime())) {
            return { ok: false, row: rowNum, error: `Invalid Date of Birth format` };
          }

          // Find District and Taluk by name (Excel gives names, not IDs). An Entries
          // export has no Taluk column, so fall back to the district's own taluk
          // (same name), else its first one alphabetically.
          const findDistrict = (name: any) => name
            ? prisma.district.findFirst({ where: { name: { equals: String(name).trim(), mode: "insensitive" } } })
            : Promise.resolve(null);
          const district = (await findDistrict(homeDistrictName)) ?? (await findDistrict(repDistrictName));
          if (!district) {
            const tried = [homeDistrictName, repDistrictName].filter((n, i, a) => n && a.indexOf(n) === i).join(" / ");
            return { ok: false, row: rowNum, error: `District not found: ${tried}` };
          }
          const taluk = talukName
            ? await prisma.taluk.findFirst({ where: { name: { equals: talukName, mode: "insensitive" }, districtId: district.id } })
            : (await prisma.taluk.findFirst({ where: { districtId: district.id, name: { equals: district.name, mode: "insensitive" } } }))
              ?? (await prisma.taluk.findFirst({ where: { districtId: district.id }, orderBy: { name: "asc" } }));
          if (!taluk) {
            return { ok: false, row: rowNum, error: talukName ? `Taluk not found: ${talukName}` : `No taluks found for district ${district.name}` };
          }

          const created = await findOrCreateStudentByAadhaar({
            // No full Aadhaar (an Entries export masks it): a 12-character "PND…"
            // placeholder keeps the unique column filled without ever matching a
            // real 12-digit number; the player can correct it on their profile.
            aadhaarNumber: aadhaar ?? `PND${crypto.randomBytes(5).toString("hex").toUpperCase().slice(0, 9)}`,
            fullName: String(fullName),
            fatherName: fatherNameOf(pickField(row, ["Father Name", "Father's Name", "Fathers Name", "Father"])),
            email: email ? String(email) : undefined,
            mobileNumber: mobileNumber ? String(mobileNumber) : undefined,
            alternateMobileNumber: mobileTaken && mobileInput ? String(mobileInput).trim() : undefined,
            dob,
            gender: String(genderStr),
            districtId: district.id,
            talukId: taluk.id,
            schoolName: schoolName ? String(schoolName) : undefined,
            bloodGroup: pickField(row, ["Blood Group"]) ? String(pickField(row, ["Blood Group"])) : undefined,
            annualIncome: pickField(row, ["Annual Income"]) ? Number(pickField(row, ["Annual Income"])) : undefined,
            grade: pickField(row, ["Grade"]) ? String(pickField(row, ["Grade"])) : undefined,
            weight: weight ? String(weight) : null,
            height: height ? String(height) : null,
            belt: belt ? String(belt) : null,
            clubId: resolvedClubId || tournament.clubId || null,
            coachId: resolvedCoachId,
          });
          if ("error" in created) {
            return { ok: false, row: rowNum, error: created.error };
          }
          player = created.student;
        }

        // Existing players: only a missing father's name is filled in from the sheet; stored data is never changed.
        const sheetFatherName = fatherNameOf(pickField(row, ["Father Name", "Father's Name", "Fathers Name", "Father"]));
        if (sheetFatherName && !player.fatherName) {
          player = await prisma.student.update({ where: { id: player.id }, data: { fatherName: sheetFatherName } });
        }

        if (player.status !== "APPROVED") {
          return { ok: false, row: rowNum, error: `Player ${player.fullName} is not APPROVED` };
        }

        // An "Age group" column (one row per entry, as in an Entries export) picks
        // the group, so a player can be entered in e.g. Junior and Senior on two rows.
        let ageGroup: string;
        if (ageGroupInput) {
          const eligible = player.dob ? eligibleAgeGroups(player.dob, tournament.date, tournament.category) : [];
          const match = eligible.find(g => normalizeHeader(g) === normalizeHeader(String(ageGroupInput)));
          if (!match) {
            return { ok: false, row: rowNum, error: `${player.fullName} is not eligible for ${ageGroupInput} by birth year` };
          }
          ageGroup = match;
        } else {
          const resolved = resolveAgeGroup(player.dob, tournament);
          if ("error" in resolved) return { ok: false, row: rowNum, error: `${player.fullName}: ${resolved.error}` };
          ageGroup = resolved.ageGroup;
        }
        const weightCategory = weight ? getWeightCategory(Number(weight), player.gender, ageGroup) : "ALL";

        // Check if already registered in this category
        const existingReg = await prisma.tournamentRegistration.findFirst({
          where: { tournamentId, playerId: player.id, ageGroup, weightCategory }
        });
        if (existingReg) {
          return { ok: false, row: rowNum, error: `Player already registered for ${ageGroup} ${weightCategory} in this tournament` };
        }

        await prisma.tournamentRegistration.create({
          data: {
            tournamentId,
            playerId: player.id,
            coachId: resolvedCoachId || player.coachId, // Coach ID from the sheet takes priority, else whatever the player's own profile has
            status: "APPROVED", // Auto-approve since imported by club/admin
            isPaid,
            weight: weight ? String(weight) : player.weight,
            height: height ? String(height) : player.height,
            belt: belt ? String(belt) : player.belt,
            ageGroup,
            weightCategory,
            gender: player.gender,
          }
        });
        return { ok: true, row: rowNum };
      } catch (e) {
        return { ok: false, row: rowNum, error: e instanceof Error ? e.message : String(e) };
      }
    };

    // Rows that share any identifier (Student ID, Email, Phone or Aadhaar) run
    // one after another, in sheet order: a player's own Junior and Senior rows,
    // and every player behind one shared coach contact. Otherwise two rows race
    // to create players with the same unique Email/Phone and one of them fails.
    const parent = data.map((_: any, i: number) => i);
    const root = (i: number): number => (parent[i] === i ? i : (parent[i] = root(parent[i]!)));
    const firstRowWith = new Map<string, number>();
    data.forEach((row: any, i: number) => {
      const keys = [
        ["id", pickField(row, ["Student ID", "Player ID", "Permanent ID", "Temp ID"])],
        ["email", pickField(row, ["Email"])],
        ["phone", pickField(row, ["Mobile Number", "Mobile", "Phone"])],
        ["aadhaar", pickField(row, ["Aadhaar Number", "Aadhaar", "AadhaarNumber"])],
      ] as const;
      for (const [kind, value] of keys) {
        if (value === undefined) continue;
        if (kind === "aadhaar" && String(value).replace(/\D/g, "").length !== 12) continue; // masked: shared "XXXX XXXX 1234" is not an identity
        const k = `${kind}:${String(value).trim().toLowerCase()}`;
        const seen = firstRowWith.get(k);
        if (seen === undefined) firstRowWith.set(k, i);
        else parent[root(i)] = root(seen);
      }
    });
    const groups = new Map<number, number[]>();
    data.forEach((_: any, i: number) => {
      const r = root(i);
      groups.set(r, [...(groups.get(r) || []), i]);
    });
    const groupList = [...groups.values()];

    const CONCURRENCY = 10;
    const results: { ok: boolean; row: number; error?: string }[] = new Array(data.length);
    let cursor = 0;
    const worker = async () => {
      while (cursor < groupList.length) {
        for (const current of groupList[cursor++]!) {
          results[current] = await processRow(data[current], current);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, groupList.length) }, worker));

    const successCount = results.filter(r => r.ok).length;
    const failedResults = results.filter(r => !r.ok).sort((a, b) => a.row - b.row);
    const errors = failedResults.map(r => ({ row: r.row, error: r.error }));

    return res.json({
      message: `Bulk import completed. ${successCount} successful, ${failedResults.length} failed.`,
      successCount,
      failedCount: failedResults.length,
      errors
    });
  } catch (error) {
    console.error("Error during bulk import:", error);
    if (file && fs.existsSync(file.path)) fs.unlinkSync(file.path);
    return res.status(500).json({ error: "Internal Server Error", ...(process.env.NODE_ENV !== "production" && { details: error instanceof Error ? error.message : String(error) }) });
  }
};

// ─── Admin: Add a player to a tournament — either an existing approved      ──
// ─── player (`studentId`), or a brand-new one (`newPlayer`, same field set  ──
// ─── as the bulk-import Excel flow, resolved through the same shared helper)─
export const addManualRegistration = async (req: Request, res: Response) => {
  const tournamentId = req.params.id as string;
  const { studentId, newPlayer, weight, height, belt } = req.body;

  if (!studentId && !newPlayer) {
    return res.status(400).json({ error: "Please select a player or provide new player details." });
  }

  try {
    const tournament = await prisma.tournament.findUnique({ where: { id: tournamentId } });
    if (!tournament) return res.status(404).json({ error: "Tournament not found" });
    const { userId, role } = (req as any).user;
    if (!(await canManageTournament(userId, role, tournament))) {
      return res.status(403).json({ error: "This tournament does not belong to you" });
    }
    if (tournament.registrationClosed) {
      return res.status(400).json({ error: "The tournament has started — no new players can be added" });
    }

    let player;
    if (studentId) {
      player = await prisma.student.findUnique({ where: { id: studentId } });
      if (!player) return res.status(404).json({ error: "Player not found" });
    } else {
      // Quick add: only the name and the category (age group, gender, weight class) are required.
      // Anything left blank gets a placeholder the admin can correct on the player's profile later.
      const { fullName, fatherName, gender, dob, aadhaarNumber, districtId, talukId, mobileNumber, email, schoolName, bloodGroup, annualIncome, grade, clubId, coachId } = newPlayer || {};
      const name = String(fullName ?? "").trim().replace(/\s+/g, " ");
      if (name.length < 2) return res.status(400).json({ error: "Enter the player's full name" });
      if (gender !== "MALE" && gender !== "FEMALE") return res.status(400).json({ error: "Choose Boys or Girls" });
      const quickAgeGroup = String(req.body.ageGroup ?? "");
      const contested = tournamentAgeGroups(tournament.category);
      if (!findAgeGroup(quickAgeGroup) || (contested.length && !contested.includes(quickAgeGroup))) {
        return res.status(400).json({ error: "Choose one of this tournament's age groups" });
      }

      let parsedDob: Date;
      if (dob) {
        parsedDob = new Date(dob);
        if (isNaN(parsedDob.getTime())) return res.status(400).json({ error: "Invalid Date of Birth." });
      } else {
        // No date of birth: 1 July of the year that puts them at the group's youngest age for this tournament.
        parsedDob = new Date(Date.UTC(yearInIndia(tournament.date) - findAgeGroup(quickAgeGroup)!.minAge, 6, 1));
      }
      const aadhaarDigits = String(aadhaarNumber ?? "").replace(/\D/g, "");
      if (aadhaarNumber && aadhaarDigits.length !== 12) return res.status(400).json({ error: "Aadhaar number must have 12 digits" });

      // District / taluk: as given, else the tournament's (or host club's) district and its own or first taluk.
      let resolvedDistrictId = districtId ? String(districtId) : "";
      if (!resolvedDistrictId) {
        const club = tournament.clubId ? await prisma.club.findUnique({ where: { id: tournament.clubId }, select: { districtId: true } }) : null;
        resolvedDistrictId = tournament.districtId || club?.districtId
          || (await prisma.district.findFirst({ orderBy: { name: "asc" }, select: { id: true } }))?.id || "";
      }
      let resolvedTalukId = talukId ? String(talukId) : "";
      if (!resolvedTalukId && resolvedDistrictId) {
        const district = await prisma.district.findUnique({ where: { id: resolvedDistrictId }, select: { name: true } });
        resolvedTalukId = (district && (await prisma.taluk.findFirst({ where: { districtId: resolvedDistrictId, name: { equals: district.name, mode: "insensitive" } }, select: { id: true } }))?.id)
          || (await prisma.taluk.findFirst({ where: { districtId: resolvedDistrictId }, orderBy: { name: "asc" }, select: { id: true } }))?.id || "";
      }
      if (!resolvedDistrictId || !resolvedTalukId) return res.status(400).json({ error: "Choose the player's district and taluk" });

      const created = await findOrCreateStudentByAadhaar({
        aadhaarNumber: aadhaarDigits || `PND${crypto.randomBytes(5).toString("hex").toUpperCase().slice(0, 9)}`,
        fullName: name,
        fatherName: fatherNameOf(fatherName),
        email: email ? String(email) : undefined,
        mobileNumber: mobileNumber ? String(mobileNumber).trim() : undefined,
        dob: parsedDob,
        gender: String(gender),
        districtId: resolvedDistrictId,
        talukId: resolvedTalukId,
        schoolName: schoolName ? String(schoolName) : undefined,
        bloodGroup: bloodGroup ? String(bloodGroup) : undefined,
        annualIncome: annualIncome !== undefined ? Number(annualIncome) : undefined,
        grade: grade ? String(grade) : undefined,
        weight: weight ? String(weight) : null,
        height: height ? String(height) : null,
        belt: belt ? String(belt) : null,
        clubId: clubId ? String(clubId) : null,
        coachId: coachId ? String(coachId) : null,
      });
      if ("error" in created) {
        return res.status(400).json({ error: created.error });
      }
      player = created.student;
    }
    if (player.status !== "APPROVED") {
      return res.status(400).json({ error: "Only approved players can be added to a tournament" });
    }

    if (tournament.gender && tournament.gender !== "BOTH" && tournament.gender !== player.gender) {
      return res.status(400).json({ error: `This tournament is restricted to ${tournament.gender} players only.` });
    }

    const resolved = resolveAgeGroup(player.dob, tournament, req.body.ageGroup);
    if ("error" in resolved) return res.status(400).json({ error: `${player.fullName}: ${resolved.error}` });
    const ageGroup = resolved.ageGroup;
    // A weight class picked in the form wins; otherwise it follows from the weight (or "ALL" until weigh-in).
    const pickedClass = req.body.weightCategory ? String(req.body.weightCategory) : "";
    if (pickedClass && !weightClasses(ageGroup, player.gender).includes(pickedClass)) {
      return res.status(400).json({ error: `${pickedClass} is not a ${ageGroup} weight class for ${player.gender === "FEMALE" ? "girls" : "boys"}` });
    }
    const weightCategory = pickedClass || (weight ? getWeightCategory(Number(weight), player.gender, ageGroup) : "ALL");

    const existing = await prisma.tournamentRegistration.findFirst({
      where: { tournamentId, playerId: player.id, ageGroup, weightCategory },
    });
    if (existing) {
      return res.status(400).json({ error: "This player is already registered for this category in this tournament" });
    }

    const registration = await prisma.tournamentRegistration.create({
      data: {
        tournamentId,
        playerId: player.id,
        coachId: player.coachId,
        status: "APPROVED",
        isPaid: true, // admin-added, bypasses payment
        weight: weight ? String(weight) : player.weight,
        height: height ? String(height) : player.height,
        belt: belt ? String(belt) : player.belt,
        ageGroup,
        weightCategory,
        gender: player.gender,
      },
      include: { player: { select: { fullName: true } } },
    });

    return res.json({ message: "Player added to tournament.", registration });
  } catch (error) {
    console.error("Error adding manual registration:", error);
    return res.status(500).json({ error: "Internal Server Error" });
  }
};

// ─── Export Tournament Completion Report ───────────────────────────────────
export const downloadTournamentReport = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    const tournament = await prisma.tournament.findUnique({
      where: { id: id as string },
      include: {
        club: { select: { name: true, district: { select: { id: true, name: true, zoneName: true } } } },
        official: { select: { fullName: true } },
        officialCoach: { select: { fullName: true } },
        registrations: {
          include: {
            player: {
              select: {
                id: true,
                fullName: true,
                gender: true,
                dob: true,
                club: { select: { name: true } },
                district: { select: { name: true } },
                mobileNumber: true,
                email: true,
                permanentId: true,
                tempId: true,
              },
            },
          },
        },
        draws: true,
      },
    });

    if (!tournament) {
      return res.status(404).json({ error: "Tournament not found" });
    }

    const regs = tournament.registrations;
    const totalPlayers = regs.length;
    const maleCount = regs.filter((r) => r.gender === "MALE" || r.player?.gender === "MALE").length;
    const femaleCount = regs.filter((r) => r.gender === "FEMALE" || r.player?.gender === "FEMALE").length;
    const otherCount = totalPlayers - maleCount - femaleCount;

    // Group registrations by Category / Age Group & Weight Category & Gender
    const categoryMap: Record<string, {
      ageGroup: string;
      weightCategory: string;
      gender: string;
      males: number;
      females: number;
      total: number;
      firstPlace: string[];
      secondPlace: string[];
      thirdPlace: string[];
    }> = {};

    for (const reg of regs) {
      const key = `${reg.ageGroup} | ${reg.gender} | ${reg.weightCategory}`;
      if (!categoryMap[key]) {
        categoryMap[key] = {
          ageGroup: reg.ageGroup,
          weightCategory: reg.weightCategory,
          gender: reg.gender,
          males: 0,
          females: 0,
          total: 0,
          firstPlace: [],
          secondPlace: [],
          thirdPlace: [],
        };
      }
      const cat = categoryMap[key];
      cat.total += 1;
      const g = reg.gender || reg.player?.gender;
      if (g === "MALE") cat.males += 1;
      else if (g === "FEMALE") cat.females += 1;

      const playerName = reg.player?.fullName || "Unknown";
      const clubName = reg.player?.club?.name ? ` (${reg.player.club.name})` : "";
      const playerStr = `${playerName}${clubName}`;

      if (reg.placement === "FIRST") {
        cat.firstPlace.push(playerStr);
      } else if (reg.placement === "SECOND") {
        cat.secondPlace.push(playerStr);
      } else if (reg.placement === "THIRD") {
        cat.thirdPlace.push(playerStr);
      }
    }

    // ─── Build PDF Report ──────────────────────────────────────────────────
    const pdfDoc = await PDFDocument.create();
    const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
    const boldFont = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

    const pageWidth = 595.28; // A4 portrait
    const pageHeight = 841.89;
    const margin = 40;

    const black = rgb(0.1, 0.1, 0.1);
    const gray = rgb(0.4, 0.4, 0.4);
    const orange = rgb(1, 0.45, 0);
    const lightLine = rgb(0.85, 0.85, 0.85);

    let page = pdfDoc.addPage([pageWidth, pageHeight]);
    let y = pageHeight - margin;

    const ensureSpace = (needed: number) => {
      if (y - needed < margin) {
        page = pdfDoc.addPage([pageWidth, pageHeight]);
        y = pageHeight - margin;
      }
    };

    const drawText = (
      text: string,
      opts: { size?: number; bold?: boolean; color?: ReturnType<typeof rgb>; x?: number } = {}
    ) => {
      const { size = 10, bold = false, color = black, x = margin } = opts;
      page.drawText(text || "", { x, y, size, font: bold ? boldFont : font, color });
    };

    const drawLine = () => {
      page.drawLine({
        start: { x: margin, y },
        end: { x: pageWidth - margin, y },
        thickness: 0.5,
        color: lightLine,
      });
    };

    const drawSectionHeader = (title: string) => {
      ensureSpace(40);
      y -= 10;
      drawText(title, { size: 13, bold: true, color: orange });
      y -= 6;
      drawLine();
      y -= 20;
    };

    // ── Title ──
    const title = "TOURNAMENT SUMMARY REPORT";
    const titleWidth = boldFont.widthOfTextAtSize(title, 20);
    drawText(title, { size: 20, bold: true, x: pageWidth / 2 - titleWidth / 2 });
    y -= 18;
    drawText(`Generated: ${new Date().toLocaleString()}`, { size: 9, color: gray });
    y -= 25;
    drawLine();
    y -= 25;

    // ── Tournament Info ──
    const infoRows: [string, string][] = [
      ["Tournament Title", tournament.title],
      [
        "Date",
        new Date(tournament.date).toLocaleDateString() +
          (tournament.dateTo ? ` to ${new Date(tournament.dateTo).toLocaleDateString()}` : ""),
      ],
      ["Location", tournament.location],
      ["Level", tournament.level],
      ["Category", tournament.category || "General"],
      ["Status", tournament.status],
      ["Organized By", tournament.club?.name || tournament.official?.fullName || tournament.officialCoach?.fullName || "N/A"],
    ];
    for (const [label, value] of infoRows) {
      ensureSpace(20);
      drawText(`${label}:`, { size: 10, bold: true, x: margin });
      drawText(String(value), { size: 10, x: margin + 150 });
      y -= 18;
    }

    // ── Participation Metrics ──
    drawSectionHeader("PARTICIPATION METRICS");
    const metricRows: [string, string | number][] = [
      ["Total Players Registered", totalPlayers],
      ["Male Players", maleCount],
      ["Female Players", femaleCount],
      ["Other / Unspecified", otherCount],
      ["Total Categories / Divisions", Object.keys(categoryMap).length],
    ];
    for (const [label, value] of metricRows) {
      ensureSpace(20);
      drawText(`${label}:`, { size: 10, bold: true, x: margin });
      drawText(String(value), { size: 10, x: margin + 220 });
      y -= 18;
    }

    // ── Category Breakdown & Winners ──
    drawSectionHeader("CATEGORY BREAKDOWN & WINNERS");
    for (const cat of Object.values(categoryMap)) {
      ensureSpace(85);
      drawText(`${cat.ageGroup} · ${cat.gender} · ${cat.weightCategory}`, { size: 11, bold: true });
      y -= 16;
      drawText(`Players: ${cat.total} (M: ${cat.males}, F: ${cat.females})`, { size: 9, color: gray });
      y -= 15;
      drawText(`Gold (1st): ${cat.firstPlace.join(", ") || "N/A"}`, { size: 9 });
      y -= 14;
      drawText(`Silver (2nd): ${cat.secondPlace.join(", ") || "N/A"}`, { size: 9 });
      y -= 14;
      drawText(`Bronze (3rd): ${cat.thirdPlace.join(", ") || "N/A"}`, { size: 9 });
      y -= 22;
    }

    // ── Full Player Roster (table) ──
    drawSectionHeader("FULL PLAYER ROSTER");
    const columns = [
      { label: "TNJA ID", width: 65 },
      { label: "Name", width: 110 },
      { label: "Category", width: 105 },
      { label: "Club", width: 90 },
      { label: "District", width: 70 },
      { label: "Placement", width: 45 },
      { label: "Payment", width: 30 },
    ];

    const drawTableHeader = () => {
      ensureSpace(30);
      let colX = margin;
      for (const col of columns) {
        drawText(col.label, { size: 8.5, bold: true, x: colX, color: black });
        colX += col.width;
      }
      y -= 6;
      drawLine();
      y -= 14;
    };

    drawTableHeader();

    for (const reg of regs) {
      const pageBeforeRow = page;
      ensureSpace(16);
      if (page !== pageBeforeRow) {
        drawTableHeader();
      }
      const rowValues = [
        reg.player?.permanentId || reg.player?.tempId || "N/A",
        reg.player?.fullName || "N/A",
        `${reg.ageGroup} ${reg.gender || reg.player?.gender || ""} ${reg.weightCategory}`,
        reg.player?.club?.name || "N/A",
        reg.player?.district?.name || "N/A",
        reg.placement || "-",
        reg.isPaid ? "Paid" : "Due",
      ];
      let colX = margin;
      rowValues.forEach((val, i) => {
        const col = columns[i];
        if (!col) return;
        const maxChars = Math.floor(col.width / 4.2);
        const text = String(val).length > maxChars ? String(val).slice(0, maxChars - 1) + "…" : String(val);
        drawText(text, { size: 8, x: colX, color: gray });
        colX += col.width;
      });
      y -= 15;
    }

    const pdfBytes = await pdfDoc.save();

    const safeTitle = tournament.title.replace(/[^a-zA-Z0-9_-]/g, "_");
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename=Tournament_Report_${safeTitle}.pdf`);
    return res.end(Buffer.from(pdfBytes));
  } catch (error) {
    console.error("Error generating tournament report:", error);
    return res.status(500).json({ error: "Internal Server Error" });
  }
};

// ─── Fill in players' father's names from an Excel sheet ─────────────────────
// POST /tournaments/:id/registrations/father-names (multipart "file")
// Matches each row to a player registered in this tournament, in this order:
//   1. the full 12-digit Aadhaar number;
//   2. this site's Student ID;
//   3. full name + mobile number + date of birth, all three together (sheets from the separate
//      tournament app carry their own IDs).
// A masked Aadhaar ("XXXX XXXX 1234") must agree with the player's stored number, and a row that
// fits more than one player is skipped. Only a father's name the player does not have yet is filled in. Nothing else is read from the
// sheet or changed: no players or entries are created, and names, weights and categories stay as
// they are. Works after registration has closed (certificates are made after the tournament).
export const importFatherNames = async (req: Request, res: Response) => {
  const { userId, role } = (req as any).user;
  const tournamentId = req.params.id as string;
  const file = req.file;
  const cleanup = () => { if (file && fs.existsSync(file.path)) fs.unlinkSync(file.path); };

  if (!file) return res.status(400).json({ error: "No Excel file uploaded" });
  try {
    const tournament = await prisma.tournament.findUnique({ where: { id: tournamentId } });
    if (!tournament) { cleanup(); return res.status(404).json({ error: "Tournament not found" }); }
    if (!(await canManageTournament(userId, role, tournament))) { cleanup(); return res.status(403).json({ error: "This tournament does not belong to you" }); }

    const workbook = xlsx.readFile(file.path);
    const sheet = workbook.Sheets[workbook.SheetNames[0] as string];
    const rows = xlsx.utils.sheet_to_json<any>(sheet as any);
    cleanup();

    // Players entered in this tournament, by Aadhaar.
    const regs = await prisma.tournamentRegistration.findMany({
      where: { tournamentId },
      select: { player: { select: { id: true, fullName: true, aadhaarNumber: true, permanentId: true, tempId: true, fatherName: true, dob: true, mobileNumber: true, alternateMobileNumber: true } } },
    });
    type RegPlayer = (typeof regs)[number]["player"];
    const uniquePlayers = [...new Map(regs.map((r) => [r.player.id, r.player])).values()];
    const phoneKey = (v: unknown) => String(v ?? "").replace(/\D/g, "").slice(-10);
    const hasPhone = (pl: RegPlayer, phone: string) => !!phone && (phoneKey(pl.mobileNumber) === phone || phoneKey(pl.alternateMobileNumber) === phone);
    /** A masked Aadhaar's visible digits must fit; players with a placeholder Aadhaar can't be checked. */
    const aadhaarFits = (pl: RegPlayer, digits: string) => !digits || !/^\d{12}$/.test(pl.aadhaarNumber) || pl.aadhaarNumber.endsWith(digits);
    const byAadhaar = new Map(regs.map((r) => [r.player.aadhaarNumber, r.player]));
    const byStudentId = new Map<string, (typeof regs)[number]["player"]>();
    for (const { player } of regs) {
      if (player.permanentId) byStudentId.set(player.permanentId.trim().toUpperCase(), player);
      if (player.tempId) byStudentId.set(player.tempId.trim().toUpperCase(), player);
    }

    const errors: { row: number; error: string }[] = [];
    const filled = new Set<string>();
    let alreadyHad = 0;
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const rowNum = i + 2;
      const fatherName = fatherNameOf(pickField(row, ["Father Name", "Father's Name", "Fathers Name", "Father"]));
      if (!fatherName) continue; // nothing to add from this row
      const aadhaar = String(pickField(row, ["Aadhaar Number", "Aadhaar", "AadhaarNumber"]) ?? "").replace(/\D/g, "");
      const studentId = String(pickField(row, ["Student ID", "Player ID", "Permanent ID", "Temp ID"]) ?? "").trim().toUpperCase();
      const fullName = pickField(row, ["Full Name", "Name", "FullName", "Player Name"]);
      const dob = parseImportDob(pickField(row, ["Date of Birth", "DOB"]));
      const day = dob && !isNaN(dob.getTime()) ? dayKey(dob) : "";
      const phone = phoneKey(pickField(row, ["Phone", "Mobile Number", "Mobile"]));
      const who = fullName ? String(fullName).trim() : studentId || `row ${rowNum}`;

      let player: RegPlayer | undefined;
      if (aadhaar.length === 12) {
        player = byAadhaar.get(aadhaar);
        if (!player) { errors.push({ row: rowNum, error: `${who}: no player with this Aadhaar is entered in this tournament` }); continue; }
      } else {
        const masked = aadhaar; // "" or the visible last digits
        player = studentId ? byStudentId.get(studentId) : undefined;
        if (!player && day) {
          // A birth date saved at Indian midnight is the previous day in UTC, so either reading counts.
          const sameDay = uniquePlayers.filter((pl) => pl.dob && (dayKey(pl.dob) === day || dayKey(new Date(pl.dob.getTime() + 5.5 * 3600e3)) === day) && aadhaarFits(pl, masked));
          const found = fullName && phone
            ? sameDay.filter((pl) => nameKey(pl.fullName) === nameKey(fullName) && hasPhone(pl, phone))
            : [];
          if (found.length > 1) { errors.push({ row: rowNum, error: `${who}: matches more than one player; skipped` }); continue; }
          player = found[0];
        }
        if (!player) { errors.push({ row: rowNum, error: `${who}: no player in this tournament with the same name, mobile number and date of birth` }); continue; }
        if (!aadhaarFits(player, masked)) {
          errors.push({ row: rowNum, error: `${who}: Aadhaar ending ${masked} does not match the player found; skipped` });
          continue;
        }
      }
      if (player.fatherName || filled.has(player.id)) { alreadyHad++; continue; }
      await prisma.student.update({ where: { id: player.id }, data: { fatherName } });
      player.fatherName = fatherName;
      filled.add(player.id);
    }

    return res.json({
      message: `Father's name added for ${filled.size} player(s). ${alreadyHad} already had one and were left unchanged.`,
      filledCount: filled.size,
      alreadyHadCount: alreadyHad,
      failedCount: errors.length,
      errors,
    });
  } catch (error) {
    cleanup();
    console.error("Error importing father's names:", error);
    return res.status(500).json({ error: "Internal Server Error" });
  }
};

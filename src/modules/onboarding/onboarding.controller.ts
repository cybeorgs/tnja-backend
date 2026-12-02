import type { Request, Response } from "express";
import { z } from "zod";
import prisma from "../../database/prisma.js";
import { isSandboxConfigured, initDigilockerSession, SandboxError, sendAadhaarNotConfigured } from "../../config/sandbox.js";
import { isValidAadhaarFormat, findAadhaarConflict, createDigilockerSessionToken, isAadhaarVerified } from "../../helpers/aadhaar.helper.js";
import { isVerified } from "../../helpers/otpVerification.helper.js";
import { isSmsConfigured } from "../../config/sms.js";
import { findEmailOwner, findMobileOwner } from "../../helpers/contactConflict.helper.js";
import { getCredentialsSummary, isPlaceholderEmail, sendCredentialsTo, startCredentialsJob } from "./importedCredentials.service.js";

/**
 * Imported players (created by an import, not self-registered) log in with emailed credentials, then:
 *   1. review the details the import stored and fill in what's missing,
 *   2. verify their Aadhaar through DigiLocker (it must be their own number),
 *   3. pay the membership fee (see payments; the player dashboard reports PROFILE_INCOMPLETE → PAYMENT_DUE).
 */

/** Values the imports store when a column was empty; the player sees them as blank fields to fill in. */
const PLACEHOLDERS = new Set(["unknown", "n/a", "na", "-", "000000", "none", "nil"]);

const blankIfPlaceholder = (v: string | null | undefined) => {
  const s = (v ?? "").trim();
  return PLACEHOLDERS.has(s.toLowerCase()) ? "" : s;
};

const dayString = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : "");

/** Stored in Student.addressDetails. */
interface AddressDetails {
  aadhaar: { house: string; street: string; landmark: string; locality: string; city: string; pincode: string; state: string } | null;
  residentialSameAsAadhaar: boolean;
  residential: { house: string; street: string; locality: string; city: string; pincode: string; district: string } | null;
}

/** "104/99, Sarvamaniya South Street, Tholuthalangudi": the non-empty parts, comma separated, a repeated part once
 * (a town and its district often share a name). */
const joinParts = (parts: string[]) =>
  parts.map((p) => p.trim()).filter((p, i, all) => p && all.findIndex((q) => q.toLowerCase() === p.toLowerCase()) === i).join(", ");

const PROFILE_SELECT = {
  id: true, isImported: true, profileCompletedAt: true, aadhaarVerifiedAt: true, status: true,
  fullName: true, fatherName: true, gender: true, dob: true, bloodGroup: true,
  mobileNumber: true, emergencyMobileNumber: true, email: true, aadhaarNumber: true,
  address: true, city: true, state: true, addressPincode: true, pincode: true, districtId: true, talukId: true,
  addressDetails: true,
  institutionType: true, schoolName: true, grade: true, degreeDepartment: true,
  profilePhoto: true, height: true, weight: true,
  club: { select: { name: true } }, coach: { select: { fullName: true } },
} as const;

const playerIdOf = (req: Request): string | null => {
  const { userId, role } = (req as any).user ?? {};
  return role === "PLAYER" && typeof userId === "string" ? userId : null;
};

// GET /api/players/me/onboarding
export const getOnboarding = async (req: Request, res: Response) => {
  const id = playerIdOf(req);
  if (!id) return res.status(403).json({ error: "Only players complete a player profile." });
  try {
    const p = await prisma.student.findUnique({ where: { id }, select: PROFILE_SELECT });
    if (!p) return res.status(404).json({ error: "Player not found" });
    const details = (p.addressDetails ?? null) as AddressDetails | null;
    const aadhaarParts = details?.aadhaar ?? null;
    const residential = details?.residential ?? null;

    const profile = {
      fullName: p.fullName.trim(),
      fatherName: blankIfPlaceholder(p.fatherName),
      gender: p.gender,
      dob: dayString(p.dob),
      bloodGroup: blankIfPlaceholder(p.bloodGroup),
      mobileNumber: p.mobileNumber.startsWith("PND") ? "" : p.mobileNumber,
      emergencyMobileNumber: p.emergencyMobileNumber ?? "",
      email: isPlaceholderEmail(p.email) ? "" : p.email,
      // Imports store "PND…" when no Aadhaar was given: the player enters theirs.
      aadhaarNumber: isValidAadhaarFormat(p.aadhaarNumber) ? p.aadhaarNumber : "",
      // Address as per Aadhaar, in parts. Records saved before the parts existed have one line: shown as the street.
      addressHouse: aadhaarParts?.house ?? "",
      addressStreet: aadhaarParts ? aadhaarParts.street ?? "" : blankIfPlaceholder(p.address),
      addressLandmark: aadhaarParts?.landmark ?? "",
      addressLocality: aadhaarParts?.locality ?? "",
      city: blankIfPlaceholder(p.city),
      state: blankIfPlaceholder(p.state) || "Tamil Nadu",
      addressPincode: blankIfPlaceholder(p.addressPincode) || blankIfPlaceholder(p.pincode),
      // Residential address, when it isn't the Aadhaar address
      resHouse: residential?.house ?? "",
      resStreet: residential?.street ?? "",
      resLocality: residential?.locality ?? "",
      resCity: residential?.city ?? "",
      resPincode: residential?.pincode ?? "",
      resDistrict: residential?.district ?? "",
      districtId: p.districtId,
      talukId: p.talukId,
      institutionType: p.institutionType || "SCHOOL",
      schoolName: blankIfPlaceholder(p.schoolName),
      grade: blankIfPlaceholder(p.grade),
      degreeDepartment: p.degreeDepartment ?? "",
      profilePhoto: p.profilePhoto ?? "",
      height: blankIfPlaceholder(p.height),
      weight: blankIfPlaceholder(p.weight),
    };
    const optional = new Set(["degreeDepartment", "addressStreet", "addressLandmark", "addressLocality", "resHouse", "resStreet", "resLocality", "resCity", "resPincode", "resDistrict"]);
    const missing = Object.entries(profile).filter(([k, v]) => !optional.has(k) && !v).map(([k]) => k);

    return res.json({
      required: p.isImported && !p.profileCompletedAt,
      completedAt: p.profileCompletedAt,
      aadhaarVerified: !!p.aadhaarVerifiedAt,
      residentialSameAsAadhaar: details?.residentialSameAsAadhaar ?? true,
      // Imported mobile numbers were never confirmed: verified by SMS OTP when the SMS gateway is set up.
      mobileOtpRequired: isSmsConfigured(),
      profile,
      missing,
      club: p.club?.name ?? null,
      coach: p.coach?.fullName ?? null,
    });
  } catch (error) {
    console.error("[getOnboarding]", error);
    return res.status(500).json({ error: "Could not load your details." });
  }
};

// Each start opens a paid Sandbox session: one per player every 15 s at most (route limits cap the rest).
const START_COOLDOWN_MS = 15 * 1000;
const lastStartAt = new Map<string, number>();

// POST /api/players/me/aadhaar/digilocker/start
// Like the registration start, but the player's own Aadhaar (already on their record) is allowed.
// The result is checked through the shared POST /api/auth/aadhaar/digilocker/check.
export const startOnboardingDigilocker = async (req: Request, res: Response) => {
  const id = playerIdOf(req);
  if (!id) return res.status(403).json({ error: "Only players can verify here." });
  const { aadhaarNumber } = req.body ?? {};
  if (!isValidAadhaarFormat(aadhaarNumber)) {
    return res.status(400).json({ error: "Please enter a valid 12-digit Aadhaar number." });
  }
  if (!isSandboxConfigured()) return sendAadhaarNotConfigured(res);

  try {
    const player = await prisma.student.findUnique({ where: { id }, select: { aadhaarNumber: true } });
    if (!player) return res.status(404).json({ error: "Player not found" });
    if (aadhaarNumber !== player.aadhaarNumber) {
      const conflict = await findAadhaarConflict(aadhaarNumber);
      if (conflict) return res.status(400).json({ error: conflict });
    } else {
      const blocked = await prisma.blockedAadhaar.findUnique({ where: { aadhaarNumber }, select: { id: true } });
      if (blocked) return res.status(400).json({ error: "This Aadhaar number is blocked. Please contact the TNJA office." });
    }

    const now = Date.now();
    const last = lastStartAt.get(id);
    if (last && now - last < START_COOLDOWN_MS) {
      return res.status(429).json({ error: `Please wait ${Math.ceil((START_COOLDOWN_MS - (now - last)) / 1000)} seconds before trying again.` });
    }
    lastStartAt.set(id, now);
    for (const [key, at] of lastStartAt) if (now - at > START_COOLDOWN_MS) lastStartAt.delete(key);

    const { sessionId, authorizationUrl } = await initDigilockerSession();
    return res.json({ authorizationUrl, digilockerSessionToken: createDigilockerSessionToken(aadhaarNumber, sessionId) });
  } catch (error) {
    if (error instanceof SandboxError) return res.status(error.status >= 500 ? 502 : 400).json({ error: error.message });
    console.error("[startOnboardingDigilocker]", error);
    return res.status(500).json({ error: "Failed to start Aadhaar verification." });
  }
};

const BLOOD_GROUPS = ["O+ve", "O-ve", "A+ve", "A-ve", "B+ve", "B-ve", "AB+ve", "AB-ve"];
const positiveNumber = (label: string) =>
  z.string().trim().refine((v) => Number(v) > 0 && Number(v) < 400, `Enter a valid ${label}`);

const onboardingSchema = z.object({
  fullName: z.string().trim().min(3, "Full name is required"),
  fatherName: z.string().trim().min(2, "Father's name is required").max(100),
  gender: z.enum(["MALE", "FEMALE"]),
  dob: z.string().refine((v) => !isNaN(Date.parse(v)), "Enter a valid date of birth"),
  bloodGroup: z.string().refine((v) => BLOOD_GROUPS.includes(v), "Select your blood group"),
  mobileNumber: z.string().trim().regex(/^[6-9][0-9]{9}$/, "Enter a valid 10-digit mobile number"),
  emergencyMobileNumber: z.string().trim().regex(/^[6-9][0-9]{9}$/, "Enter a valid 10-digit emergency mobile number"),
  email: z.string().trim().email("Enter a valid email address"),
  aadhaarNumber: z.string().refine(isValidAadhaarFormat, "Enter a valid 12-digit Aadhaar number"),
  addressHouse: z.string().trim().min(1, "House / building number is required"),
  addressStreet: z.string().trim().optional().default(""),
  addressLandmark: z.string().trim().optional().default(""),
  addressLocality: z.string().trim().optional().default(""),
  city: z.string().trim().min(2, "City is required"),
  state: z.string().trim().min(2, "State is required"),
  addressPincode: z.string().trim().regex(/^[1-9][0-9]{5}$/, "Enter a valid 6-digit pincode"),
  districtId: z.string().uuid("Select your district"),
  talukId: z.string().uuid("Select your taluk"),
  institutionType: z.enum(["SCHOOL", "COLLEGE", "DIPLOMA"]),
  schoolName: z.string().trim().min(2, "School / college name is required"),
  grade: z.string().trim().min(1, "Standard / year is required"),
  degreeDepartment: z.string().trim().optional().default(""),
  profilePhoto: z.string().trim().min(1, "Upload your photo"),
  height: positiveNumber("height"),
  weight: positiveNumber("weight"),
  residentialSameAsAadhaar: z.boolean().default(true),
  resHouse: z.string().trim().optional().default(""),
  resStreet: z.string().trim().optional().default(""),
  resLocality: z.string().trim().optional().default(""),
  resCity: z.string().trim().optional().default(""),
  resPincode: z.string().trim().optional().default(""),
  resDistrict: z.string().trim().optional().default(""),
  aadhaarVerificationToken: z.string().optional(),
  emailVerificationToken: z.string().optional(),
  mobileVerificationToken: z.string().optional(),
}).superRefine((d, ctx) => {
  if (d.emergencyMobileNumber === d.mobileNumber) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["emergencyMobileNumber"], message: "The emergency number must be different from your own mobile number" });
  }
  if (!d.residentialSameAsAadhaar) {
    if (!d.resHouse) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["resHouse"], message: "Enter your residential house / building number" });
    if (d.resCity.length < 2) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["resCity"], message: "Enter your residential village / town / city" });
    if (!/^[1-9][0-9]{5}$/.test(d.resPincode)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["resPincode"], message: "Enter a valid 6-digit residential pincode" });
  }
});

// PUT /api/players/me/onboarding
export const completeOnboarding = async (req: Request, res: Response) => {
  const id = playerIdOf(req);
  if (!id) return res.status(403).json({ error: "Only players complete a player profile." });

  const parsed = onboardingSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return res.status(400).json({ error: issue?.message || "Please check your details.", field: issue?.path[0] });
  }
  const d = parsed.data;

  try {
    const player = await prisma.student.findUnique({
      where: { id },
      select: { isImported: true, aadhaarNumber: true, aadhaarVerifiedAt: true, email: true, mobileNumber: true },
    });
    if (!player) return res.status(404).json({ error: "Player not found" });
    if (!player.isImported) return res.status(400).json({ error: "Your profile does not need completing." });

    // Aadhaar: verified through DigiLocker, unless this same number was verified before.
    const aadhaarChanged = d.aadhaarNumber !== player.aadhaarNumber;
    const needsAadhaarCheck = aadhaarChanged || !player.aadhaarVerifiedAt;
    if (needsAadhaarCheck && !isAadhaarVerified(d.aadhaarVerificationToken, d.aadhaarNumber)) {
      return res.status(400).json({ error: "Please verify your Aadhaar through DigiLocker.", field: "aadhaarNumber" });
    }
    if (aadhaarChanged) {
      const conflict = await findAadhaarConflict(d.aadhaarNumber);
      if (conflict) return res.status(400).json({ error: conflict, field: "aadhaarNumber" });
    }

    // Email: a new address must be verified by OTP (credentials and receipts go there) and not used by anyone else.
    const emailChanged = d.email.toLowerCase() !== player.email.trim().toLowerCase();
    if (emailChanged) {
      if (!isVerified("email", d.emailVerificationToken, d.email)) {
        return res.status(400).json({ error: "Please verify your email address with the OTP.", field: "email" });
      }
      const owner = await findEmailOwner(d.email);
      if (owner) return res.status(400).json({ error: owner, field: "email" });
    }
    // Mobile: confirmed by SMS OTP (the imported number may be a parent's, a typo or a placeholder).
    // Skipped only when SMS verification isn't configured, so players aren't locked out.
    if (isSmsConfigured() && !isVerified("mobile", d.mobileVerificationToken, d.mobileNumber)) {
      return res.status(400).json({ error: "Please verify your mobile number with the OTP.", field: "mobileNumber" });
    }
    if (d.mobileNumber !== player.mobileNumber) {
      const owner = await findMobileOwner(d.mobileNumber);
      if (owner) return res.status(400).json({ error: owner, field: "mobileNumber" });
    }

    const taluk = await prisma.taluk.findUnique({ where: { id: d.talukId }, select: { districtId: true } });
    if (!taluk || taluk.districtId !== d.districtId) {
      return res.status(400).json({ error: "Select a taluk in your district.", field: "talukId" });
    }

    const dob = new Date(d.dob);
    const now = new Date();
    await prisma.student.update({
      where: { id },
      data: {
        fullName: d.fullName,
        fatherName: d.fatherName,
        gender: d.gender,
        dob,
        age: now.getFullYear() - dob.getFullYear(),
        bloodGroup: d.bloodGroup,
        mobileNumber: d.mobileNumber,
        emergencyMobileNumber: d.emergencyMobileNumber,
        email: d.email,
        aadhaarNumber: d.aadhaarNumber,
        address: joinParts([d.addressHouse, d.addressStreet, d.addressLandmark, d.addressLocality]),
        residentialAddress: d.residentialSameAsAadhaar
          ? null
          : `${joinParts([d.resHouse, d.resStreet, d.resLocality, d.resCity, d.resDistrict])} - ${d.resPincode}`,
        addressDetails: {
          aadhaar: { house: d.addressHouse, street: d.addressStreet, landmark: d.addressLandmark, locality: d.addressLocality, city: d.city, pincode: d.addressPincode, state: d.state },
          residentialSameAsAadhaar: d.residentialSameAsAadhaar,
          residential: d.residentialSameAsAadhaar
            ? null
            : { house: d.resHouse, street: d.resStreet, locality: d.resLocality, city: d.resCity, pincode: d.resPincode, district: d.resDistrict },
        } satisfies AddressDetails,
        city: d.city,
        state: d.state,
        addressPincode: d.addressPincode,
        pincode: d.addressPincode,
        districtId: d.districtId,
        talukId: d.talukId,
        institutionType: d.institutionType,
        schoolName: d.schoolName,
        grade: d.grade,
        degreeDepartment: d.institutionType === "SCHOOL" ? null : d.degreeDepartment || null,
        profilePhoto: d.profilePhoto,
        height: d.height,
        weight: d.weight,
        profileCompletedAt: now,
        ...(needsAadhaarCheck && { aadhaarVerifiedAt: now }),
      },
    });
    return res.json({ message: "Your details are saved." });
  } catch (error) {
    console.error("[completeOnboarding]", error);
    return res.status(500).json({ error: "Could not save your details. Please try again." });
  }
};

// ── Admin: emailing credentials to imported players ───────────────────────────

// GET /api/admin/imported-players/credentials
export const getImportedCredentials = async (_req: Request, res: Response) => {
  try {
    return res.json(await getCredentialsSummary());
  } catch (error) {
    console.error("[getImportedCredentials]", error);
    return res.status(500).json({ error: "Could not load imported players." });
  }
};

// POST /api/admin/imported-players/credentials/send — emails everyone not yet emailed (in the background)
export const sendImportedCredentials = async (_req: Request, res: Response) => {
  return res.json({ job: startCredentialsJob() });
};

// POST /api/admin/imported-players/:id/credentials — a new password for one player, emailed now
export const resendPlayerCredentials = async (req: Request, res: Response) => {
  try {
    const player = await prisma.student.findUnique({
      where: { id: String(req.params.id) },
      select: { id: true, fullName: true, email: true, tempId: true, permanentId: true, isImported: true },
    });
    if (!player || !player.isImported) return res.status(404).json({ error: "Imported player not found." });
    if (isPlaceholderEmail(player.email)) return res.status(400).json({ error: "This player has no email address on record." });
    await sendCredentialsTo(player);
    return res.json({ message: `New login details emailed to ${player.email}.` });
  } catch (error) {
    console.error("[resendPlayerCredentials]", error);
    return res.status(502).json({ error: `Could not send the email: ${error instanceof Error ? error.message : "unknown error"}` });
  }
};

import { Router } from "express";
import { authenticateJWT, authorize } from "../../middleware/authMiddleware.js";
import { limits } from "../../middleware/rateLimit.js";
import {
  getOnboarding, startOnboardingDigilocker, completeOnboarding,
  getImportedCredentials, sendImportedCredentials, resendPlayerCredentials,
} from "./onboarding.controller.js";

const router = Router();

// Imported players: review / complete their profile and verify Aadhaar before paying the membership fee.
router.get("/players/me/onboarding", authenticateJWT, getOnboarding);
router.put("/players/me/onboarding", authenticateJWT, completeOnboarding);
router.post("/players/me/aadhaar/digilocker/start", authenticateJWT, limits.aadhaarStart, startOnboardingDigilocker);

// Admin: email imported players their own login credentials.
const admins = authorize(["SUPER_ADMIN", "CEO"]);
router.get("/admin/imported-players/credentials", authenticateJWT, admins, getImportedCredentials);
router.post("/admin/imported-players/credentials/send", authenticateJWT, admins, sendImportedCredentials);
router.post("/admin/imported-players/:id/credentials", authenticateJWT, admins, resendPlayerCredentials);

export default router;

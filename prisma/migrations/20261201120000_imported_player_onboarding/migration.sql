-- Imported player onboarding: own credentials by email, profile completion with DigiLocker Aadhaar, then the membership fee.
ALTER TABLE "Student" ADD COLUMN "isImported" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Student" ADD COLUMN "credentialsSentAt" TIMESTAMP(3);
ALTER TABLE "Student" ADD COLUMN "profileCompletedAt" TIMESTAMP(3);
ALTER TABLE "Student" ADD COLUMN "aadhaarVerifiedAt" TIMESTAMP(3);

-- Players created by the imports so far: the tournament import / admin "Create New Player" (TMP + 8 hex)
-- and the admin Excel import (STU + 6 digits, the default when the sheet gave no Temporary ID).
UPDATE "Student" SET "isImported" = true
WHERE "tempId" ~ '^TMP[0-9A-F]{8}$' OR "tempId" ~ '^STU[0-9]{6}$';

-- Every imported player pays the membership fee online, even if the import marked them paid,
-- unless a captured online payment already exists for them.
UPDATE "Student" s SET "isPaid" = false
WHERE s."isImported" = true AND s."isBPL" = false
  AND NOT EXISTS (
    SELECT 1 FROM "RegistrationPayment" p
    WHERE p."applicantType" = 'PLAYER' AND p."applicantId" = s."id" AND p."status" = 'CAPTURED'
  );

-- Profile completion: emergency contact, Aadhaar address parts and a residential address when it differs.
ALTER TABLE "Student" ADD COLUMN "emergencyMobileNumber" TEXT;
ALTER TABLE "Student" ADD COLUMN "residentialAddress" TEXT;
ALTER TABLE "Student" ADD COLUMN "addressDetails" JSONB;

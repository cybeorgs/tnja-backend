-- Player registration: root coach (by name) and the unit a player represents instead of a district.
ALTER TABLE "Student" ADD COLUMN "rootCoach" TEXT;
ALTER TABLE "Student" ADD COLUMN "representingUnit" TEXT;

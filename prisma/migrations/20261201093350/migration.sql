-- DropForeignKey
ALTER TABLE "CoachReferee" DROP CONSTRAINT "CoachReferee_talukId_fkey";

-- AddForeignKey
ALTER TABLE "CoachReferee" ADD CONSTRAINT "CoachReferee_talukId_fkey" FOREIGN KEY ("talukId") REFERENCES "Taluk"("id") ON DELETE SET NULL ON UPDATE CASCADE;

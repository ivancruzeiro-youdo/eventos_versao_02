-- Aceite do termo passa a ser por candidatura, com as condições da vaga (17/12/2026)
DROP INDEX IF EXISTS "VagaTermAcceptance_termId_freelancerId_key";
ALTER TABLE "VagaTermAcceptance" ADD COLUMN IF NOT EXISTS "conditions" JSONB;
CREATE INDEX IF NOT EXISTS "VagaTermAcceptance_termId_idx" ON "VagaTermAcceptance"("termId");
CREATE INDEX IF NOT EXISTS "VagaTermAcceptance_applicationId_idx" ON "VagaTermAcceptance"("applicationId");

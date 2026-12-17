-- Termo de aceite das vagas de freelancer (17/12/2026)
CREATE TABLE IF NOT EXISTS "VagaTerm" (
  "id" TEXT NOT NULL,
  "serviceId" TEXT,
  "version" INTEGER NOT NULL,
  "title" TEXT NOT NULL,
  "content" TEXT NOT NULL,
  "active" BOOLEAN NOT NULL DEFAULT true,
  "createdByName" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "VagaTerm_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "VagaTerm_serviceId_active_idx" ON "VagaTerm"("serviceId", "active");

CREATE TABLE IF NOT EXISTS "VagaTermAcceptance" (
  "id" TEXT NOT NULL,
  "termId" TEXT NOT NULL,
  "freelancerId" TEXT NOT NULL,
  "applicationId" TEXT,
  "ip" TEXT,
  "userAgent" TEXT,
  "acceptedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "VagaTermAcceptance_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "VagaTermAcceptance_termId_freelancerId_key" ON "VagaTermAcceptance"("termId", "freelancerId");
CREATE INDEX IF NOT EXISTS "VagaTermAcceptance_freelancerId_idx" ON "VagaTermAcceptance"("freelancerId");
DO $$ BEGIN
  ALTER TABLE "VagaTermAcceptance" ADD CONSTRAINT "VagaTermAcceptance_termId_fkey" FOREIGN KEY ("termId") REFERENCES "VagaTerm"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

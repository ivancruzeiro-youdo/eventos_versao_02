-- Alteração manual de vaga manda sobre o sync (pedido em 17/12/2026)
ALTER TABLE "EventService" ADD COLUMN IF NOT EXISTS "manualEditedAt" TIMESTAMP(3);
ALTER TABLE "EventService" ADD COLUMN IF NOT EXISTS "manualEditedByName" TEXT;
ALTER TABLE "EventService" ADD COLUMN IF NOT EXISTS "syncSuggestedSlots" INTEGER;

CREATE TABLE IF NOT EXISTS "EventServiceRemoval" (
  "id" TEXT NOT NULL,
  "eventId" TEXT NOT NULL,
  "serviceId" TEXT NOT NULL,
  "maxSlots" INTEGER NOT NULL,
  "removedById" TEXT,
  "removedByName" TEXT,
  "lastNoticeSlots" INTEGER,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "EventServiceRemoval_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "EventServiceRemoval_eventId_serviceId_key" ON "EventServiceRemoval"("eventId", "serviceId");
DO $$ BEGIN
  ALTER TABLE "EventServiceRemoval" ADD CONSTRAINT "EventServiceRemoval_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "Event"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

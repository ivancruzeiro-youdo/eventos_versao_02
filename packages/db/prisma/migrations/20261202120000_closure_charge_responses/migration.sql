CREATE TABLE "EventClosureChargeResponse" (
  "id" TEXT NOT NULL,
  "closureId" TEXT NOT NULL,
  "chargeKey" TEXT NOT NULL,
  "description" TEXT NOT NULL,
  "amount" DOUBLE PRECISION NOT NULL,
  "status" TEXT NOT NULL,
  "note" TEXT,
  "respondentName" TEXT,
  "respondedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "EventClosureChargeResponse_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "EventClosureChargeResponse_closureId_fkey" FOREIGN KEY ("closureId") REFERENCES "EventClosure"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "EventClosureChargeResponse_closureId_chargeKey_key" ON "EventClosureChargeResponse"("closureId", "chargeKey");
CREATE INDEX "EventClosureChargeResponse_closureId_idx" ON "EventClosureChargeResponse"("closureId");

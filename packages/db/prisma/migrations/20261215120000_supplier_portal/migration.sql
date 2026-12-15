-- AlterTable
ALTER TABLE "EventSchedule" ADD COLUMN     "visibleToSuppliers" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "Person" ADD COLUMN     "faceConsentAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "EventProfessional" ADD COLUMN     "addedBy" TEXT,
ADD COLUMN     "checklistSubmittedAt" TIMESTAMP(3),
ADD COLUMN     "companyName" TEXT,
ADD COLUMN     "invitedAt" TIMESTAMP(3),
ADD COLUMN     "responsibleId" TEXT,
ADD COLUMN     "rulesAccepted" JSONB,
ADD COLUMN     "rulesAcceptedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "SupplierCredential" (
    "id" TEXT NOT NULL,
    "cpf" TEXT NOT NULL,
    "passwordHash" TEXT NOT NULL,
    "lastLoginAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SupplierCredential_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SupplierQuestion" (
    "id" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "type" "QuestionType" NOT NULL,
    "required" BOOLEAN NOT NULL DEFAULT false,
    "options" JSONB,
    "allVenues" BOOLEAN NOT NULL DEFAULT false,
    "order" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SupplierQuestion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SupplierQuestionVenueLink" (
    "id" TEXT NOT NULL,
    "venueId" TEXT NOT NULL,
    "questionId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SupplierQuestionVenueLink_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EventSupplierAnswer" (
    "id" TEXT NOT NULL,
    "professionalId" TEXT NOT NULL,
    "questionId" TEXT NOT NULL,
    "answer" JSONB NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "EventSupplierAnswer_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "SupplierCredential_cpf_key" ON "SupplierCredential"("cpf");

-- CreateIndex
CREATE INDEX "SupplierQuestionVenueLink_questionId_idx" ON "SupplierQuestionVenueLink"("questionId");

-- CreateIndex
CREATE UNIQUE INDEX "SupplierQuestionVenueLink_venueId_questionId_key" ON "SupplierQuestionVenueLink"("venueId", "questionId");

-- CreateIndex
CREATE INDEX "EventSupplierAnswer_questionId_idx" ON "EventSupplierAnswer"("questionId");

-- CreateIndex
CREATE UNIQUE INDEX "EventSupplierAnswer_professionalId_questionId_key" ON "EventSupplierAnswer"("professionalId", "questionId");

-- CreateIndex
CREATE INDEX "EventProfessional_responsibleId_idx" ON "EventProfessional"("responsibleId");

-- AddForeignKey
ALTER TABLE "EventProfessional" ADD CONSTRAINT "EventProfessional_responsibleId_fkey" FOREIGN KEY ("responsibleId") REFERENCES "EventProfessional"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupplierQuestionVenueLink" ADD CONSTRAINT "SupplierQuestionVenueLink_venueId_fkey" FOREIGN KEY ("venueId") REFERENCES "Venue"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupplierQuestionVenueLink" ADD CONSTRAINT "SupplierQuestionVenueLink_questionId_fkey" FOREIGN KEY ("questionId") REFERENCES "SupplierQuestion"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EventSupplierAnswer" ADD CONSTRAINT "EventSupplierAnswer_professionalId_fkey" FOREIGN KEY ("professionalId") REFERENCES "EventProfessional"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EventSupplierAnswer" ADD CONSTRAINT "EventSupplierAnswer_questionId_fkey" FOREIGN KEY ("questionId") REFERENCES "SupplierQuestion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../server.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { sendSupplierInvite, supplierQuestionsForEvent, isAnswered } from '../lib/supplier-portal.js';

// Lado da equipe YouDO do portal do fornecedor: biblioteca de perguntas do checklist (Locais →
// "Checklist do fornecedor"), situação de cada fornecedor no evento e reenvio de convite.

const questionSchema = z.object({
  text: z.string().trim().min(1),
  type: z.enum(['text', 'textarea', 'select', 'multiselect', 'checkbox', 'date', 'number']),
  required: z.boolean().default(false),
  options: z.array(z.string().trim().min(1)).nullable().optional(),
  allVenues: z.boolean().default(false),
  venueIds: z.array(z.string()).default([]),
});

const STAFF = ['admin', 'event_owner', 'operator'];

function serializeQuestion(q: any) {
  return {
    id: q.id, text: q.text, type: q.type, required: q.required, options: q.options ?? null, allVenues: q.allVenues, order: q.order,
    venues: (q.venueLinks ?? []).map((l: any) => ({ id: l.venue.id, name: l.venue.name })),
    answerCount: q._count?.answers ?? 0,
  };
}

const questionInclude = { venueLinks: { include: { venue: { select: { id: true, name: true } } } }, _count: { select: { answers: true } } };

export async function supplierAdminRoutes(app: FastifyInstance) {
  app.get('/supplier-questions', { preHandler: [requireAuth, requireRole(STAFF)] }, async () => {
    const questions = await (prisma as any).supplierQuestion.findMany({ include: questionInclude, orderBy: [{ order: 'asc' }, { createdAt: 'asc' }] });
    return { success: true, questions: questions.map(serializeQuestion) };
  });

  app.post('/supplier-questions', { preHandler: [requireAuth, requireRole(STAFF)] }, async (request, reply) => {
    const parsed = questionSchema.safeParse(request.body);
    if (!parsed.success) return reply.status(400).send({ error: 'Dados inválidos.' });
    const d = parsed.data;
    const order = ((await (prisma as any).supplierQuestion.aggregate({ _max: { order: true } }))._max.order ?? 0) + 1;
    const q = await (prisma as any).supplierQuestion.create({
      data: {
        text: d.text, type: d.type, required: d.required, options: d.options?.length ? d.options : undefined, allVenues: d.allVenues, order,
        venueLinks: d.allVenues || !d.venueIds.length ? undefined : { create: d.venueIds.map((venueId) => ({ venueId })) },
      },
      include: questionInclude,
    });
    return reply.status(201).send({ success: true, question: serializeQuestion(q) });
  });

  app.patch('/supplier-questions/:id', { preHandler: [requireAuth, requireRole(STAFF)] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = questionSchema.safeParse(request.body);
    if (!parsed.success) return reply.status(400).send({ error: 'Dados inválidos.' });
    const d = parsed.data;
    const exists = await (prisma as any).supplierQuestion.findUnique({ where: { id }, select: { id: true } });
    if (!exists) return reply.status(404).send({ error: 'Pergunta não encontrada.' });
    await prisma.$transaction([
      (prisma as any).supplierQuestionVenueLink.deleteMany({ where: { questionId: id } }),
      (prisma as any).supplierQuestion.update({
        where: { id },
        data: {
          text: d.text, type: d.type, required: d.required, options: d.options?.length ? d.options : null, allVenues: d.allVenues,
          venueLinks: d.allVenues || !d.venueIds.length ? undefined : { create: d.venueIds.map((venueId) => ({ venueId })) },
        },
      }),
    ]);
    const q = await (prisma as any).supplierQuestion.findUnique({ where: { id }, include: questionInclude });
    return { success: true, question: serializeQuestion(q) };
  });

  // Só exclui sem respostas — nunca perde o que um fornecedor respondeu.
  app.delete('/supplier-questions/:id', { preHandler: [requireAuth, requireRole(STAFF)] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const answers = await (prisma as any).eventSupplierAnswer.count({ where: { questionId: id } });
    if (answers > 0) return reply.status(409).send({ error: `Esta pergunta já tem ${answers} resposta(s) de fornecedores e não pode ser excluída. Edite o texto ou desvincule dos espaços.` });
    await (prisma as any).supplierQuestion.delete({ where: { id } });
    return { success: true };
  });

  // Situação de cada fornecedor responsável do evento: convite, regras, checklist (com respostas),
  // equipe e fotos. Membros de equipe vêm dentro do responsável.
  app.get('/events/:eventId/suppliers', { preHandler: [requireAuth, requireRole(STAFF)] }, async (request, reply) => {
    const { eventId } = request.params as { eventId: string };
    const user = (request as any).user;
    const event = await prisma.event.findUnique({ where: { id: eventId }, select: { employerId: true } });
    if (!event) return reply.status(404).send({ error: 'Evento não encontrado.' });
    if (user.role !== 'admin' && user.employerId && event.employerId !== user.employerId) return reply.status(403).send({ error: 'Acesso negado.' });

    const [rows, questions] = await Promise.all([
      (prisma as any).eventProfessional.findMany({
        where: { eventId, responsibleId: null },
        include: {
          person: { select: { id: true, name: true, cpf: true, whatsapp: true, photoUrl: true, faceConsentAt: true } },
          answers: { select: { questionId: true, answer: true, updatedAt: true } },
          team: {
            include: { person: { select: { id: true, name: true, cpf: true, whatsapp: true, photoUrl: true, faceConsentAt: true } } },
            orderBy: { createdAt: 'asc' },
          },
        },
        orderBy: { createdAt: 'asc' },
      }),
      supplierQuestionsForEvent(eventId),
    ]);

    const suppliers = rows.map((r: any) => {
      const byQ = new Map(r.answers.map((a: any) => [a.questionId, a.answer]));
      const people = [r, ...r.team];
      return {
        id: r.id,
        role: r.role,
        companyName: r.companyName,
        addedBy: r.addedBy,
        invitedAt: r.invitedAt,
        rulesAcceptedAt: r.rulesAcceptedAt,
        checklistSubmittedAt: r.checklistSubmittedAt,
        checkedInAt: r.checkedInAt,
        person: r.person,
        canLogin: !!r.person.cpf,
        checklist: questions.map((q: any) => ({ id: q.id, text: q.text, type: q.type, required: q.required, answer: byQ.get(q.id) ?? null })),
        answeredCount: questions.filter((q: any) => isAnswered(byQ.get(q.id))).length,
        questionCount: questions.length,
        missingPhotos: people.filter((p: any) => !p.person.photoUrl).length,
        team: r.team.map((m: any) => ({ id: m.id, role: m.role, checkedInAt: m.checkedInAt, rulesAcceptedAt: m.rulesAcceptedAt, person: m.person })),
      };
    });
    return { success: true, suppliers };
  });

  // Reenvia (ou envia pela primeira vez) o convite do portal por WhatsApp.
  app.post('/event-professionals/:id/invite', { preHandler: [requireAuth, requireRole(STAFF)] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const result = await sendSupplierInvite(id, { force: true });
    if (!result.sent) return reply.status(400).send({ error: result.reason ?? 'Não foi possível enviar o convite.' });
    return { success: true };
  });
}

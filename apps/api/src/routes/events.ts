import { eventVenuesWithQuestions } from '../lib/venue-questions.js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../server.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { EventStatus } from '@youdo/db';
import { applyVenueActivityTemplates } from '../lib/venue-activity-templates.js';
import { registrarCheckinsUserp } from '../services/userp-checkin.js';
import { cancelEventVagas } from '../lib/event-vagas.js';
import { chargeLines, summarizeChargeResponses } from '../lib/closure-charges.js';

// Nome de quem fez a alteração manual (o JWT só traz id/e-mail).
async function manualEditorName(request: any): Promise<string | null> {
  const sub = request?.user?.sub;
  if (!sub) return null;
  const u = await (prisma as any).user.findUnique({ where: { id: sub }, select: { name: true, email: true } }).catch(() => null);
  return u?.name || u?.email || null;
}

const createEventSchema = z.object({
  name: z.string().min(1),
  publicName: z.string().min(1, 'Campo obrigatório'),
  clientName: z.string().min(1),
  venueIds: z.array(z.string()).optional(),
  setupAt: z.string().datetime().optional(),
  startAt: z.string().datetime().optional(),
  teardownAt: z.string().datetime().optional(),
  checkoutAt: z.string().datetime().optional(),
  notes: z.string().optional(),
});

const updateEventSchema = createEventSchema.partial();

const statusTransitionSchema = z.object({
  status: z.enum(['confirmed', 'in_progress', 'completed', 'cancelled']),
  reason: z.string().optional(),
});

export async function eventRoutes(app: FastifyInstance) {
  // List events
  app.get('/', { preHandler: requireAuth }, async (request, reply) => {
    const user = (request as any).user;
    
    let whereClause: any = {};
    
    if (user.role === 'event_owner') {
      whereClause = { employerId: user.employerId };
    } else if (user.role === 'operator') {
      whereClause = { employerId: user.employerId };
    }
    // admin sees all events

    const events = await prisma.event.findMany({
      where: whereClause,
      include: {
        venues: { include: { venue: true } },
        _count: { select: { guests: true } },
        npsOrganizador: { select: { submittedAt: true } },
      },
      orderBy: { createdAt: 'desc' },
    });

    return { success: true, events };
  });

  // Eventos a menos de N dias (default 5) que ainda não bateram um dos 3 critérios de prontidão:
  // mão de obra preenchida, plano do evento preenchido, plano confirmado pelo cliente. Endpoint
  // separado (não incluído no GET / de cima) de propósito — os joins pra calcular isso são caros
  // (services+aplicações, itens+perguntas+respostas, aprovações do cliente) e só valem a pena
  // pro punhado de eventos na janela de alerta, não pra lista inteira de eventos.
  app.get('/readiness-alerts', { preHandler: requireAuth }, async (request, reply) => {
    const user = (request as any).user;
    const withinDays = Math.max(1, Math.min(30, Number((request.query as any)?.withinDays) || 5));

    let whereClause: any = {};
    if (user.role === 'event_owner' || user.role === 'operator') {
      whereClause = { employerId: user.employerId };
    }

    const now = new Date();
    const limit = new Date(now.getTime() + withinDays * 24 * 60 * 60_000);

    const candidates = await prisma.event.findMany({
      where: { ...whereClause, status: { in: ['draft', 'confirmed'] }, startAt: { gte: now, lte: limit } },
      select: { id: true, name: true, startAt: true },
      orderBy: { startAt: 'asc' },
    });

    const results: { id: string; name: string; startAt: Date | null; missing: string[] }[] = [];

    for (const ev of candidates) {
      const missing: string[] = [];

      // 1. Mão de obra preenchida — mesma lógica de "vagas preenchidas" já usada na aba Mão de
      // Obra (EventMaoDeObraTab): aprovadas casadas por NOME do cargo (FreelancerApplication.role
      // === FreelancerService.name), comparado ao maxSlots de CADA EventService individualmente
      // — replica de propósito o mesmo critério que o operador já vê naquela tela, pra este
      // alerta nunca discordar do que a aba mostra.
      const [services, approvedApps] = await Promise.all([
        (prisma as any).eventService.findMany({ where: { eventId: ev.id }, select: { maxSlots: true, service: { select: { name: true } } } }),
        (prisma as any).freelancerApplication.findMany({ where: { eventId: ev.id, status: 'approved' }, select: { role: true } }),
      ]);
      if (services.length > 0) {
        const approvedByRole = new Map<string, number>();
        for (const a of approvedApps) approvedByRole.set(a.role, (approvedByRole.get(a.role) ?? 0) + 1);
        const staffFilled = services.every((s: any) => (approvedByRole.get(s.service?.name) ?? 0) >= s.maxSlots);
        if (!staffFilled) missing.push('staff');
      }

      // 2/3. Plano do evento — só perguntas de local (venue) e de item/produto (plan_q), igual
      // à aba "Plano" do evento — NÃO inclui horário de A&B (ab_time) nem cronograma (schedule),
      // que são conceitos separados na própria tela do cliente.
      const eventPlan = await prisma.event.findUnique({
        where: { id: ev.id },
        select: {
          items: { select: { id: true, product: { select: { questions: { select: { id: true, required: true } } } }, answers: { select: { questionId: true, answer: true } } } },
          venueAnswers: { select: { questionId: true, answer: true } },
        },
      });

      let unanswered = 0;
      const approvalChecks: { itemType: string; itemId: string }[] = [];
      for (const v of await eventVenuesWithQuestions(prisma, ev.id)) {
        for (const q of v.venue?.questions ?? []) {
          const ans = eventPlan!.venueAnswers.find((a: any) => a.questionId === q.id);
          const answered = ans?.answer !== null && ans?.answer !== undefined && ans?.answer !== '';
          if (!answered && q.required) unanswered++;
          if (answered) approvalChecks.push({ itemType: 'venue_q', itemId: q.id });
        }
      }
      for (const item of eventPlan?.items ?? []) {
        for (const q of item.product?.questions ?? []) {
          const ans = item.answers.find((a: any) => a.questionId === q.id);
          const answered = ans?.answer !== null && ans?.answer !== undefined && ans?.answer !== '';
          if (!answered && q.required) unanswered++;
          if (answered) approvalChecks.push({ itemType: 'plan_q', itemId: `${item.id}_${q.id}` });
        }
      }

      if (unanswered > 0) missing.push('planFilled');

      if (approvalChecks.length > 0) {
        const approvals = await (prisma as any).clientApproval.findMany({
          where: { eventId: ev.id, itemType: { in: ['plan_q', 'venue_q'] } },
          select: { itemType: true, itemId: true },
        });
        const approvedSet = new Set(approvals.map((a: any) => `${a.itemType}:${a.itemId}`));
        const unconfirmed = approvalChecks.filter(c => !approvedSet.has(`${c.itemType}:${c.itemId}`)).length;
        if (unconfirmed > 0) missing.push('planConfirmed');
      }

      if (missing.length > 0) {
        results.push({ id: ev.id, name: ev.name, startAt: ev.startAt, missing });
      }
    }

    return { success: true, withinDays, events: results };
  });

  // Create event
  app.post('/', { preHandler: [requireAuth, requireRole(['admin', 'event_owner', 'operator'])] }, async (request, reply) => {
    const user = (request as any).user;
    const data = createEventSchema.parse(request.body);

    const employerId = user.role === 'admin'
      ? (request.body as any).employerId || user.employerId
      : user.employerId;

    // Mesma checagem do PATCH — evita criar um evento já nascendo com término antes do início
    // (ex.: evento de madrugada com a data de término esquecida no dia do início).
    if (data.startAt && data.teardownAt) {
      const s = new Date(data.startAt);
      const t = new Date(data.teardownAt);
      if (t.getTime() <= s.getTime()) {
        const suggested = new Date(t.getTime() + 24 * 60 * 60_000);
        return reply.status(400).send({
          error:
            `Término (${t.toISOString()}) não pode ser antes ou igual ao início (${s.toISOString()}). ` +
            `Se o evento termina de madrugada, ajuste a DATA de término para o dia seguinte — ex.: ${suggested.toISOString()}.`,
        });
      }
    }

    const event = await prisma.event.create({
      data: {
        name: data.name,
        publicName: data.publicName,
        clientName: data.clientName,
        employerId,
        setupAt: data.setupAt ? new Date(data.setupAt) : null,
        startAt: data.startAt ? new Date(data.startAt) : null,
        teardownAt: data.teardownAt ? new Date(data.teardownAt) : null,
        checkoutAt: data.checkoutAt ? new Date(data.checkoutAt) : null,
        notes: data.notes,
        venues: data.venueIds ? {
          create: data.venueIds.map(venueId => ({ venueId })),
        } : undefined,
      },
      include: {
        venues: { include: { venue: true } },
      },
    });

    // TODO: Log to AuditLog

    if (data.venueIds?.length) {
      for (const venueId of data.venueIds) {
        await applyVenueActivityTemplates(event.id, venueId, event.setupAt);
      }
    }

    return reply.status(201).send({ success: true, event });
  });

  // Get event details
  app.get('/:id', { preHandler: requireAuth }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const user = (request as any).user;

    const event = await prisma.event.findUnique({
      where: { id },
      include: {
        venues: { include: { venue: true } },
        guests: {
          select: {
            id: true,
            name: true,
            status: true,
          },
        },
        employer: true,
        _count: {
          select: { guests: true },
        },
        contracts: {
          select: { id: true, externalId: true, rawJson: true, adendo: true },
          orderBy: { createdAt: 'asc' },
        },
        npsOrganizador: { select: { submittedAt: true } },
        closure: { select: { abExcessQty: true, abExcessUnitValue: true, charges: { orderBy: { createdAt: 'asc' } }, chargeResponses: { orderBy: { respondedAt: 'asc' } } } },
        degustacao: { include: { links: { orderBy: { createdAt: 'desc' }, include: { guests: { select: { id: true, status: true, checkedInAt: true } } } } } },
      },
    });

    if (!event) {
      return reply.status(404).send({ error: 'Event not found' });
    }

    // Check permissions
    if (user.role !== 'admin' && event.employerId !== user.employerId) {
      return reply.status(403).send({ error: 'Access denied' });
    }

    // Cobranças lançadas no encerramento + resposta do cliente (aceitou/contestou) — só o necessário
    // pro painel do evento; o detalhamento completo fica no relatório de encerramento.
    const { closure, ...eventRest } = event as any;
    const lines = closure ? chargeLines(closure) : [];
    const chargeBilling = closure && lines.length
      ? { lines, responses: closure.chargeResponses, ...summarizeChargeResponses(lines, closure.chargeResponses) }
      : null;

    return { success: true, event: { ...eventRest, chargeBilling } };
  });

  // Update event
  app.patch('/:id', { preHandler: [requireAuth, requireRole(['admin', 'event_owner', 'operator'])] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const data = updateEventSchema.parse(request.body);
    const user = (request as any).user;

    const eventBefore = await prisma.event.findUnique({
      where: { id },
      select: { employerId: true, name: true, publicName: true, clientName: true, setupAt: true, startAt: true, teardownAt: true, checkoutAt: true, notes: true },
    });

    if (!eventBefore) {
      return reply.status(404).send({ error: 'Event not found' });
    }

    if (user.role !== 'admin' && eventBefore.employerId !== user.employerId) {
      return reply.status(403).send({ error: 'Access denied' });
    }

    // Término não pode ficar antes (ou no mesmo instante) do início. Sem essa checagem, um
    // evento que atravessa a madrugada (ex.: início 22:00, término 06:00) fica fácil de salvar
    // com a data de término esquecida no mesmo dia do início — o datetime-local tem campo de
    // data próprio, mas em vários eventos reais ficou parado na data do início porque só o
    // horário foi ajustado. Isso silenciosamente manda pra Acessos uma janela de acesso físico
    // que termina antes de começar (achado ao investigar por que o Acessos recebia data errada).
    const effectiveStartAt = data.startAt ? new Date(data.startAt) : eventBefore.startAt;
    const effectiveTeardownAt = data.teardownAt ? new Date(data.teardownAt) : eventBefore.teardownAt;
    if (effectiveStartAt && effectiveTeardownAt && effectiveTeardownAt.getTime() <= effectiveStartAt.getTime()) {
      const suggested = new Date(effectiveTeardownAt.getTime() + 24 * 60 * 60_000);
      return reply.status(400).send({
        error:
          `Término (${effectiveTeardownAt.toISOString()}) não pode ser antes ou igual ao início (${effectiveStartAt.toISOString()}). ` +
          `Se o evento termina de madrugada, ajuste a DATA de término para o dia seguinte — ex.: ${suggested.toISOString()}.`,
      });
    }

    const updated = await prisma.event.update({
      where: { id },
      data: {
        name: data.name,
        publicName: data.publicName,
        clientName: data.clientName,
        setupAt: data.setupAt ? new Date(data.setupAt) : undefined,
        startAt: data.startAt ? new Date(data.startAt) : undefined,
        teardownAt: data.teardownAt ? new Date(data.teardownAt) : undefined,
        checkoutAt: data.checkoutAt ? new Date(data.checkoutAt) : undefined,
        notes: data.notes,
      },
      include: {
        venues: { include: { venue: true } },
      },
    });

    // Log to AuditLog
    await (prisma as any).auditLog.create({
      data: {
        userId: user.id,
        action: 'update',
        entityType: 'Event',
        entityId: id,
        before: { name: eventBefore.name, publicName: eventBefore.publicName, clientName: eventBefore.clientName, startAt: eventBefore.startAt, teardownAt: eventBefore.teardownAt, setupAt: eventBefore.setupAt, checkoutAt: eventBefore.checkoutAt, notes: eventBefore.notes },
        after: { name: data.name, publicName: data.publicName, clientName: data.clientName, startAt: data.startAt, teardownAt: data.teardownAt, setupAt: data.setupAt, checkoutAt: data.checkoutAt, notes: data.notes },
        ip: request.ip,
      },
    });

    // When teardownAt changes, recalculate endAt for all EventService entries
    if (data.teardownAt) {
      const newEndBase = new Date(data.teardownAt);
      const eventServices = await (prisma as any).eventService.findMany({
        where: { eventId: id },
        include: { service: true },
      });
      for (const es of eventServices) {
        const endOffset: number = es.service?.endOffsetMinutes ?? 60;
        await (prisma as any).eventService.update({
          where: { id: es.id },
          data: { endAt: new Date(newEndBase.getTime() + endOffset * 60_000) },
        });
      }
    }

    return { success: true, event: updated };
  });

  // Delete event
  app.delete('/:id', { preHandler: requireAuth }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const user = (request as any).user;
    const event = await prisma.event.findUnique({ where: { id } });
    if (!event) return reply.status(404).send({ error: 'Not found' });
    if (user.role !== 'admin' && event.employerId !== user.employerId) {
      return reply.status(403).send({ error: 'Access denied' });
    }
    await prisma.event.delete({ where: { id } });
    return { success: true };
  });

  // Update event status (state machine)
  app.patch('/:id/status', { preHandler: [requireAuth, requireRole(['admin', 'event_owner', 'operator'])] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const { status, reason } = statusTransitionSchema.parse(request.body);
    const user = (request as any).user;

    const event = await prisma.event.findUnique({
      where: { id },
    });

    if (!event) {
      return reply.status(404).send({ error: 'Event not found' });
    }

    if (user.role !== 'admin' && event.employerId !== user.employerId) {
      return reply.status(403).send({ error: 'Access denied' });
    }

    // State machine validation
    const validTransitions: Record<string, string[]> = {
      draft: ['confirmed', 'in_progress', 'cancelled'],
      confirmed: ['in_progress', 'cancelled'],
      in_progress: ['completed', 'cancelled'],
      completed: [],
      cancelled: [],
      encerrado: [],
    };

    if (!validTransitions[event.status].includes(status)) {
      return reply.status(400).send({
        error: 'Invalid status transition',
        from: event.status,
        to: status,
        allowed: validTransitions[event.status],
      });
    }

    // Check-in de espaço na Userp: ao contrário do check-out (sempre fire-and-forget), aqui o
    // pedido foi explícito — se o check-in travar (falha real, não "sem pendente"/já feito),
    // mostra o motivo pro operador e NÃO inicia o evento, em vez de iniciar e só logar
    // escondido. Roda ANTES de atualizar o status, exatamente pra poder bloquear a transição.
    if (status === 'in_progress') {
      try {
        const result = await registrarCheckinsUserp(id, user.id);
        if (!result.ok) {
          return reply.status(502).send({
            error: `Falha ao registrar check-in na Userp — evento não iniciado. ${result.failures.join(' | ')}`,
          });
        }
      } catch (err: any) {
        return reply.status(502).send({
          error: `Falha ao registrar check-in na Userp — evento não iniciado. ${err.message}`,
        });
      }
    }

    const updated = await prisma.event.update({
      where: { id },
      data: { status: status as EventStatus },
    });

    // TODO: Log to AuditLog with reason

    // Evento cancelado não pode deixar vaga ativa nem ninguém aprovado nele: cancela as vagas e as
    // candidaturas (com retrato no AuditLog pra recuperar) e avisa os freelancers por WhatsApp. Se
    // falhar, a varredura de 5 em 5 min (workers/event-vagas-sweep.ts) refaz — não derruba o cancelamento.
    if (status === 'cancelled') {
      try {
        await cancelEventVagas(prisma, id, { notify: true, userId: user.id, reason: reason || 'evento cancelado' });
      } catch (err: any) {
        console.error(`[events] falha ao cancelar vagas do evento ${id}:`, err.message);
      }
    }

    return { success: true, event: updated };
  });

  // List event services (Taxas)
  app.get('/:id/services', { preHandler: requireAuth }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const services = await (prisma as any).eventService.findMany({
      where: { eventId: id },
      include: {
        service: true,
        files: { orderBy: { createdAt: 'asc' } },
        linkedChecklists: {
          include: {
            checklist: { include: { items: { orderBy: { order: 'asc' } } } },
          },
        },
      },
      orderBy: { createdAt: 'asc' },
    });
    return { success: true, services };
  });

  // Create event service (Taxa)
  app.post('/:id/services', { preHandler: requireAuth }, async (request, reply) => {
    const { id: eventId } = request.params as { id: string };
    const { serviceId, maxSlots, valuePerHour, startAt, endAt, notes, status } = request.body as any;
    if (!serviceId) return reply.status(400).send({ error: 'serviceId obrigatório.' });
    const editor = await manualEditorName(request);
    const svc = await (prisma as any).eventService.create({
      data: {
        eventId,
        serviceId,
        maxSlots: maxSlots ?? 1,
        valuePerHour: valuePerHour ?? 0,
        startAt: startAt ? new Date(startAt) : null,
        endAt: endAt ? new Date(endAt) : null,
        notes: notes ?? null,
        status: status ?? 'active',
        // vaga criada à mão também é alteração manual: o sync não mexe no nº de vagas dela
        manualEditedAt: new Date(),
        manualEditedByName: editor,
      },
      include: { service: true },
    });
    // recriou à mão uma vaga que tinha sido apagada → o cargo volta a existir no evento
    await (prisma as any).eventServiceRemoval.deleteMany({ where: { eventId, serviceId } });
    return reply.status(201).send({ success: true, service: svc });
  });

  // Update event service
  app.patch('/:id/services/:svcId', { preHandler: requireAuth }, async (request, reply) => {
    const { svcId } = request.params as { id: string; svcId: string };
    const data = request.body as any;
    const current = await (prisma as any).eventService.findUnique({ where: { id: svcId } });
    if (!current) return reply.status(404).send({ error: 'Vaga não encontrada.' });
    // "Voltar a seguir o contrato": tira a marca de alteração manual; o próximo sync ajusta.
    if (data.followContract === true) {
      const updated = await (prisma as any).eventService.update({
        where: { id: svcId }, data: { manualEditedAt: null, manualEditedByName: null }, include: { service: true },
      });
      return { success: true, service: updated };
    }
    const sameTime = (a: Date | null, b: any) => (a ? a.getTime() : null) === (b ? new Date(b).getTime() : null);
    const touched =
      (data.maxSlots !== undefined && Number(data.maxSlots) !== current.maxSlots) ||
      (data.valuePerHour !== undefined && Number(data.valuePerHour) !== current.valuePerHour) ||
      (data.startAt && !sameTime(current.startAt, data.startAt)) ||
      (data.endAt && !sameTime(current.endAt, data.endAt));
    const editor = touched ? await manualEditorName(request) : null;
    const updated = await (prisma as any).eventService.update({
      where: { id: svcId },
      data: {
        maxSlots: data.maxSlots,
        valuePerHour: data.valuePerHour,
        startAt: data.startAt ? new Date(data.startAt) : undefined,
        endAt: data.endAt ? new Date(data.endAt) : undefined,
        notes: data.notes,
        status: data.status,
        // alteração manual de nº de vagas/horário/valor manda sobre o sync (ver applyMaxSlots)
        ...(touched ? { manualEditedAt: new Date(), manualEditedByName: editor } : {}),
      },
      include: { service: true },
    });
    return { success: true, service: updated };
  });

  // Delete event service
  app.delete('/:id/services/:svcId', { preHandler: requireAuth }, async (request, reply) => {
    const { id: eventId, svcId } = request.params as { id: string; svcId: string };
    const svc = await (prisma as any).eventService.findUnique({ where: { id: svcId }, include: { service: { select: { name: true } } } });
    if (!svc) return { success: true };
    const user = (request as any).user;
    const editor = await manualEditorName(request);
    await (prisma as any).eventService.delete({ where: { id: svcId } });
    // Apagada à mão = o sync não recria (antes recriava no dia seguinte). Só registra se não
    // sobrou outra vaga do mesmo cargo no evento.
    const others = await (prisma as any).eventService.count({ where: { eventId: svc.eventId, serviceId: svc.serviceId } });
    if (others === 0) {
      await (prisma as any).eventServiceRemoval.upsert({
        where: { eventId_serviceId: { eventId: svc.eventId, serviceId: svc.serviceId } },
        create: { eventId: svc.eventId, serviceId: svc.serviceId, maxSlots: svc.maxSlots, removedById: user?.sub ?? null, removedByName: editor },
        update: { maxSlots: svc.maxSlots, removedById: user?.sub ?? null, removedByName: editor, lastNoticeSlots: null, createdAt: new Date() },
      });
    }
    await (prisma as any).eventComment.create({ data: { eventId: svc.eventId, userId: null, isSystem: true,
      content: `Vaga de ${svc.service?.name ?? 'cargo'} (${svc.maxSlots} vaga(s)) apagada por ${editor ?? 'operador'}. A sincronização com a Userp não vai recriá-la.` } }).catch(() => undefined);
    return { success: true };
  });

  // Operator manually assigns a freelancer to a service slot (creates approved FreelancerApplication)
  app.post('/:id/applications', { preHandler: requireAuth }, async (request, reply) => {
    const { id: eventId } = request.params as { id: string };
    const { freelancerId, role } = request.body as any;
    if (!freelancerId || !role) return reply.status(400).send({ error: 'freelancerId e role obrigatórios' });

    const freelancer = await prisma.freelancer.findUnique({ where: { id: freelancerId }, select: { status: true } });
    if (!freelancer) return reply.status(404).send({ error: 'Freelancer não encontrado' });
    if (freelancer.status === 'suspended') {
      return reply.status(400).send({ error: 'Este freelancer está suspenso e não pode ser atribuído a vagas.' });
    }

    const existing = await (prisma as any).freelancerApplication.findFirst({
      where: { freelancerId, eventId, role },
    });

    if (existing?.status === 'approved') {
      return reply.status(409).send({ error: 'Freelancer já confirmado para esta função.' });
    }

    // Mesmo limite de vagas que a aprovação manual em freelancers.ts já respeita — essa
    // atribuição direta pelo operador criava a application já como 'approved' sem checar
    // maxSlots (bug real: evento com Bartender maxSlots=2 acabou com 3 aprovados).
    const slot = await (prisma as any).eventService.findFirst({
      where: { eventId, service: { name: role } },
    });

    try {
      await prisma.$transaction(async (tx: any) => {
        if (slot) {
          const approvedCount = await tx.freelancerApplication.count({
            where: { eventId, role, status: 'approved' },
          });
          if (approvedCount >= slot.maxSlots) {
            throw new Error('SLOT_FULL');
          }
        }
        if (existing) {
          await tx.freelancerApplication.update({ where: { id: existing.id }, data: { status: 'approved' } });
        } else {
          await tx.freelancerApplication.create({
            data: { freelancerId, eventId, role, status: 'approved', appliedAt: new Date() },
          });
        }
      });
    } catch (err: any) {
      if (err.message === 'SLOT_FULL') {
        return reply.status(409).send({
          error: `As ${slot!.maxSlots} vaga(s) de ${role} já estão preenchidas. Aumente o número de vagas no evento antes de atribuir mais alguém.`,
        });
      }
      throw err;
    }
    return reply.status(201).send({ success: true });
  });

  // ─── Plano do Evento ──────────────────────────────────────────────────────

  // GET /events/:id/plan-overview — all product questions + venue questions with current answers
  app.get('/:id/plan-overview', { preHandler: requireAuth }, async (request) => {
    const { id: eventId } = request.params as { id: string };

    // Load items with product questions + existing item answers
    const items = await (prisma as any).eventItem.findMany({
      where: { eventId },
      include: {
        product: { include: { questions: { orderBy: { order: 'asc' } } } },
        answers: {
          include: {
            updatedBy: { select: { id: true, name: true } },
            history: { include: { user: { select: { id: true, name: true } } }, orderBy: { createdAt: 'desc' } },
          },
        },
      },
      orderBy: { category: 'asc' },
    });

    // Load venue questions + existing venue answers
    const eventVenues = await eventVenuesWithQuestions(prisma, eventId);
    const venueAnswers = await (prisma as any).eventVenueAnswer.findMany({
      where: { eventId },
      include: {
        updatedBy: { select: { id: true, name: true } },
        history: { include: { user: { select: { id: true, name: true } } }, orderBy: { createdAt: 'desc' } },
      },
    });

    return { success: true, items, eventVenues, venueAnswers };
  });

  // PUT /events/:id/venue-answers/:questionId — upsert venue question answer
  app.put('/:id/venue-answers/:questionId', { preHandler: requireAuth }, async (request, reply) => {
    const { id: eventId, questionId } = request.params as { id: string; questionId: string };
    const user = (request as any).user;
    const { answer } = request.body as { answer: any };

    const existing = await (prisma as any).eventVenueAnswer.findUnique({
      where: { eventId_questionId: { eventId, questionId } },
    });
    if (existing) {
      await (prisma as any).eventVenueAnswer.update({ where: { id: existing.id }, data: { answer, updatedById: user?.id ?? null } });
      await (prisma as any).eventVenueAnswerHistory.create({ data: { answerId: existing.id, before: existing.answer, after: answer, userId: user?.id ?? null } });
    } else {
      const created = await (prisma as any).eventVenueAnswer.create({ data: { eventId, questionId, answer, updatedById: user?.id ?? null } });
      await (prisma as any).eventVenueAnswerHistory.create({ data: { answerId: created.id, before: null, after: answer, userId: user?.id ?? null } });
    }
    return { success: true };
  });

  // Generate (or regenerate) unique client portal link for an event
  app.post('/:id/generate-client-token', { preHandler: requireAuth }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const clientToken = crypto.randomUUID();
    const event = await prisma.event.update({
      where: { id },
      data: { clientToken },
      select: { id: true, clientToken: true, reservationNumber: true },
    });
    return { success: true, event };
  });

  // Set or update the reservation number for an event
  app.patch('/:id/reservation-number', { preHandler: requireAuth }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const { reservationNumber } = request.body as { reservationNumber: string };
    if (!reservationNumber?.trim()) {
      return reply.status(400).send({ error: 'Número de reserva obrigatório' });
    }
    const event = await prisma.event.update({
      where: { id },
      data: { reservationNumber: reservationNumber.trim() },
      select: { id: true, clientToken: true, reservationNumber: true },
    });
    return { success: true, event };
  });

  // GET /:id/tab-badges — lightweight summary of pending items per tab
  app.get('/:id/tab-badges', { preHandler: requireAuth }, async (request) => {
    const { id: eventId } = request.params as { id: string };

    const [
      abItems,
      infraItems,
      entretenimentoItems,
      staffSlots,
      teamCount,
      planItems,
      planVenues,
      planVenueAnswers,
      openActivities,
    ] = await Promise.all([
      // A&B items: any item with no choices selected AND no answers
      (prisma as any).eventItem.findMany({
        where: { eventId, category: 'ab' },
        select: {
          id: true,
          choices: { where: { chosen: { isEmpty: false } }, select: { id: true } },
          answers: { select: { id: true } },
        },
      }),
      // Infra items
      (prisma as any).eventItem.findMany({
        where: { eventId, category: 'infra' },
        select: {
          id: true,
          choices: { where: { chosen: { isEmpty: false } }, select: { id: true } },
        },
      }),
      // Entretenimento items: mesmo critério do A&B — pode ter perguntas de configuração
      // (ex.: repertório de banda), não só subitens.
      (prisma as any).eventItem.findMany({
        where: { eventId, category: 'entretenimento' },
        select: {
          id: true,
          choices: { where: { chosen: { isEmpty: false } }, select: { id: true } },
          answers: { select: { id: true } },
        },
      }),
      // Mão de obra: slots where filledCount < quantity
      (prisma as any).eventStaffSlot.findMany({
        where: { eventItem: { eventId } },
        select: { quantity: true, filledCount: true },
      }),
      // Team members
      (prisma as any).eventMember.count({ where: { eventId } }),
      // Plan: items with product questions + their answers
      (prisma as any).eventItem.findMany({
        where: { eventId },
        select: {
          product: { select: { questions: { select: { id: true } } } },
          answers: { select: { questionId: true, answer: true } },
        },
      }),
      // Plan: venue questions (cada pergunta compartilhada por 2+ espaços conta uma vez)
      eventVenuesWithQuestions(prisma, eventId),
      // Plan: venue answers
      (prisma as any).eventVenueAnswer.findMany({
        where: { eventId },
        select: { questionId: true, answer: true },
      }),
      // Atividades: open activities
      (prisma as any).eventActivity.count({ where: { eventId, status: 'open' } }),
    ]);

    const abPending = abItems.filter((i: any) => i.choices.length === 0 && i.answers.length === 0).length;
    const infraPending = infraItems.filter((i: any) => i.choices.length === 0).length;
    const entretenimentoPending = entretenimentoItems.filter((i: any) => i.choices.length === 0 && i.answers.length === 0).length;
    const staffPending = (staffSlots as any[]).some((s: any) => s.filledCount < s.quantity);

    // Compute plan completeness
    let totalQ = 0, answeredQ = 0;
    for (const item of planItems as any[]) {
      if (!item.product?.questions) continue;
      for (const q of item.product.questions) {
        totalQ++;
        const ans = (item.answers as any[]).find(a => a.questionId === q.id);
        if (ans && ans.answer !== null && ans.answer !== '' && !(Array.isArray(ans.answer) && ans.answer.length === 0)) answeredQ++;
      }
    }
    for (const ev of planVenues as any[]) {
      if (!ev.venue?.questions) continue;
      for (const q of ev.venue.questions) {
        totalQ++;
        const ans = (planVenueAnswers as any[]).find(a => a.questionId === q.id);
        if (ans && ans.answer !== null && ans.answer !== '') answeredQ++;
      }
    }

    return {
      food: abPending > 0,
      infra: infraPending > 0,
      entretenimento: entretenimentoPending > 0,
      maoDeObra: staffPending,
      team: teamCount === 0,
      plan: totalQ > 0 && answeredQ < totalQ,
      atividades: (openActivities as number) > 0,
    };
  });
}

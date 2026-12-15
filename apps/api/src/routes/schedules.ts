import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../server.js';
import { requireAuth } from '../middleware/auth.js';
import { normalizePhone, sendWhatsAppAlert } from '../lib/notifications.js';
import { mergeServiceWindows } from '../lib/service-windows.js';

const createScheduleSchema = z.object({
  name: z.string().min(1),
  teamId: z.string().min(1, 'Selecione um time'),
  startAt: z.string(),
  endAt: z.string(),
  description: z.string().nullable().optional(),
  fileId: z.string().nullable().optional(),
  alarmMinutesBefore: z.number().int().min(0).max(1440).nullable().optional(),
  alarmMessage: z.string().max(500).nullable().optional(),
  visibleToSuppliers: z.boolean().optional(),
});

const updateScheduleSchema = createScheduleSchema.partial();

const scheduleInclude = {
  team: { select: { id: true, name: true } },
  file: {
    select: {
      id: true,
      name: true,
      mimeType: true,
    },
  },
};

function fmtDateTime(d: Date): string {
  return d.toLocaleString('pt-BR', {
    day: '2-digit', month: '2-digit', year: 'numeric',
    hour: '2-digit', minute: '2-digit',
    timeZone: 'America/Sao_Paulo',
  });
}

function alarmLabel(minutes: number): string {
  return minutes === 0 ? 'na hora do início' : `${minutes} min antes`;
}

function fmtTime(d: Date): string {
  return d.toLocaleString('pt-BR', {
    hour: '2-digit', minute: '2-digit',
    timeZone: 'America/Sao_Paulo',
  });
}

async function addScheduleHistory(params: {
  eventId: string;
  scheduleId: string;
  userId: string | null;
  content: string;
}) {
  await (prisma as any).eventComment.create({
    data: {
      eventId: params.eventId,
      eventScheduleId: params.scheduleId,
      userId: params.userId,
      isSystem: true,
      content: params.content,
    },
  });
}

// Avisa por WhatsApp todos os usuários vinculados ao time responsável por uma atividade
// de cronograma, quando ela é criada ou alterada. Nunca lança — um erro no envio (número
// inválido, webhook fora do ar) não pode impedir a criação/edição da atividade em si.
async function notifyTeamMembers(params: {
  teamId: string;
  eventName: string;
  scheduleName: string;
  startAt: Date;
  endAt: Date;
  changeType: 'criada' | 'alterada' | 'removida';
}) {
  const { teamId, eventName, scheduleName, startAt, endAt, changeType } = params;
  try {
    const team = await (prisma as any).team.findUnique({
      where: { id: teamId },
      include: { members: { include: { user: { select: { name: true, phone: true } } } } },
    });
    if (!team) return;

    const titulo = changeType === 'criada' ? '📅 Nova atividade no cronograma' : changeType === 'alterada' ? '📅 Atividade do cronograma alterada' : '📅 Atividade do cronograma removida';

    for (const member of team.members) {
      const phone = member.user?.phone ? normalizePhone(member.user.phone) : null;
      if (!phone) continue;

      const mensagem = {
        titulo,
        detalhe: `Olá ${member.user.name}! Uma atividade do time ${team.name} foi ${changeType}. Evento: ${eventName} · Atividade: ${scheduleName} · Horário: ${fmtDateTime(startAt)}–${fmtTime(endAt)}`,
        acao: 'Acesse https://eventos.youdobrasil.com.br para ver os detalhes.',
      };

      const ok = await sendWhatsAppAlert(phone, mensagem);
      if (!ok) console.error(`notifyTeamMembers: falha ao enviar WhatsApp para ${member.user.name} (time ${team.name})`);
    }
  } catch (err: any) {
    console.error('notifyTeamMembers: erro inesperado:', err.message);
  }
}

// Find an existing activity of the same team whose time range overlaps [startAt, endAt).
async function findTeamConflict(params: {
  eventId: string;
  teamId: string;
  startAt: Date;
  endAt: Date;
  excludeId?: string;
}) {
  const { eventId, teamId, startAt, endAt, excludeId } = params;
  return prisma.eventSchedule.findFirst({
    where: {
      eventId,
      teamId,
      ...(excludeId ? { id: { not: excludeId } } : {}),
      // overlap: existing.startAt < new.endAt AND existing.endAt > new.startAt
      startAt: { lt: endAt },
      endAt: { gt: startAt },
    },
    select: { id: true, name: true, startAt: true, endAt: true },
  });
}

// Tenant isolation: non-admin Users may only touch schedules belonging to their own
// employer's events (same pattern as guests.ts / events.ts / devices.ts). Freelancer-
// derived sessions have no employerId concept and are exempt, same rationale as elsewhere.
async function checkEventAccess(user: any, eventId: string): Promise<boolean> {
  if (user.role === 'admin' || user.employerId === undefined) return true;
  const event = await prisma.event.findUnique({ where: { id: eventId }, select: { employerId: true } });
  return !!event && event.employerId === user.employerId;
}

export async function scheduleRoutes(app: FastifyInstance) {
  // Get schedules for an event
  app.get('/events/:id/schedules', { preHandler: requireAuth }, async (request, reply) => {
    const { id: eventId } = request.params as { id: string };
    const user = (request as any).user;
    if (!(await checkEventAccess(user, eventId))) return reply.status(403).send({ error: 'Access denied' });

    const schedules = await prisma.eventSchedule.findMany({
      where: { eventId },
      include: scheduleInclude,
      orderBy: { startAt: 'asc' },
    });

    // Itens de A&B/Entretenimento com horário de início/fim definido, pra exibir junto no
    // cronograma. São devolvidos separados (e não como EventSchedule) de propósito:
    // EventSchedule exige teamId, recusa sobreposição entre times com 409 e dispara WhatsApp —
    // nada disso deve acontecer ao salvar o horário de um item desses. O merge é só visual, no
    // front, que usa `category` pra badge/ícone (A&B vs Entretenimento).
    const abServiceItemsRaw = await prisma.eventItem.findMany({
      where: { eventId, category: { in: ['ab', 'entretenimento'] }, serviceStartAt: { not: null } },
      select: {
        id: true, name: true, quantity: true, unit: true, category: true,
        serviceStartAt: true, serviceEndAt: true,
        serviceWindows: { orderBy: { sortOrder: 'asc' } },
      },
    });
    // Item com 2-3 janelas de horário vira 2-3 entradas no cronograma (uma por janela) — o
    // front (EventScheduleTab) não precisa saber de EventItemServiceWindow, só recebe mais
    // linhas com o mesmo id-base sufixado.
    const abServiceItems = abServiceItemsRaw
      .flatMap((item) =>
        mergeServiceWindows(item).map((w, idx) => ({
          id: idx === 0 ? item.id : `${item.id}#${idx}`,
          name: item.name,
          quantity: item.quantity,
          unit: item.unit,
          category: item.category,
          serviceStartAt: w.startAt,
          serviceEndAt: w.endAt,
        })),
      )
      .sort((a, b) => a.serviceStartAt.getTime() - b.serviceStartAt.getTime());

    return { success: true, schedules, abServiceItems };
  });

  // Get history for a schedule
  app.get('/schedules/:id/history', { preHandler: requireAuth }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const user = (request as any).user;

    const schedule = await prisma.eventSchedule.findUnique({ where: { id }, select: { eventId: true } });
    if (!schedule) return reply.status(404).send({ error: 'Atividade não encontrada' });
    if (!(await checkEventAccess(user, schedule.eventId))) return reply.status(403).send({ error: 'Access denied' });

    const history = await (prisma as any).eventComment.findMany({
      where: { eventScheduleId: id, isSystem: true },
      include: { user: { select: { id: true, name: true } } },
      orderBy: { createdAt: 'asc' },
    });

    return { success: true, history };
  });

  // Create a schedule for an event
  app.post('/events/:id/schedules', { preHandler: requireAuth }, async (request, reply) => {
    const { id: eventId } = request.params as { id: string };
    const user = (request as any).user;
    if (!(await checkEventAccess(user, eventId))) return reply.status(403).send({ error: 'Access denied' });
    const data = createScheduleSchema.parse(request.body);
    const userId = (request.user as any)?.sub ?? null;

    const startAt = new Date(data.startAt);
    const endAt = new Date(data.endAt);

    if (endAt <= startAt) {
      return reply.status(400).send({ error: 'A data/hora de fim deve ser posterior à de início' });
    }

    const conflict = await findTeamConflict({ eventId, teamId: data.teamId, startAt, endAt });
    if (conflict) {
      return reply.status(409).send({
        error: `Conflito de horário: o time já possui a atividade "${conflict.name}" nesse período`,
        conflict,
      });
    }

    const schedule = await prisma.eventSchedule.create({
      data: {
        eventId,
        teamId: data.teamId,
        name: data.name,
        startAt,
        endAt,
        description: data.description,
        fileId: data.fileId,
        alarmMinutesBefore: data.alarmMinutesBefore ?? null,
        alarmMessage: data.alarmMessage?.trim() || null,
        visibleToSuppliers: data.visibleToSuppliers ?? false,
      },
      include: { ...scheduleInclude, team: { select: { id: true, name: true } } },
    });

    await addScheduleHistory({
      eventId,
      scheduleId: schedule.id,
      userId,
      content: `Atividade criada: "${schedule.name}" · ${fmtDateTime(startAt)}–${fmtTime(endAt)}${schedule.team ? ` · Time: ${schedule.team.name}` : ''}${schedule.alarmMinutesBefore != null ? ` · Alarme: ${alarmLabel(schedule.alarmMinutesBefore)}` : ''}`,
    });

    if (schedule.teamId) {
      const event = await prisma.event.findUnique({ where: { id: eventId }, select: { name: true } });
      notifyTeamMembers({
        teamId: schedule.teamId,
        eventName: event?.name ?? '—',
        scheduleName: schedule.name,
        startAt,
        endAt,
        changeType: 'criada',
      });
    }

    return reply.status(201).send({ success: true, schedule });
  });

  // Update a schedule
  app.patch('/schedules/:id', { preHandler: requireAuth }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const user = (request as any).user;
    const data = updateScheduleSchema.parse(request.body);
    const userId = (request.user as any)?.sub ?? null;

    const current = await prisma.eventSchedule.findUnique({
      where: { id },
      include: { team: { select: { id: true, name: true } } },
    });
    if (!current) {
      return reply.status(404).send({ error: 'Atividade não encontrada' });
    }
    if (!(await checkEventAccess(user, current.eventId))) return reply.status(403).send({ error: 'Access denied' });

    const startAt = data.startAt ? new Date(data.startAt) : current.startAt;
    const endAt = data.endAt ? new Date(data.endAt) : current.endAt;
    const teamId = data.teamId ?? current.teamId;

    if (endAt <= startAt) {
      return reply.status(400).send({ error: 'A data/hora de fim deve ser posterior à de início' });
    }

    if (teamId) {
      const conflict = await findTeamConflict({
        eventId: current.eventId,
        teamId,
        startAt,
        endAt,
        excludeId: id,
      });
      if (conflict) {
        return reply.status(409).send({
          error: `Conflito de horário: o time já possui a atividade "${conflict.name}" nesse período`,
          conflict,
        });
      }
    }

    // Build diff description
    const changes: string[] = [];
    if (data.name && data.name !== current.name) changes.push(`nome: "${current.name}" → "${data.name}"`);
    if (data.startAt && startAt.getTime() !== current.startAt.getTime()) changes.push(`início: ${fmtDateTime(current.startAt)} → ${fmtDateTime(startAt)}`);
    if (data.endAt && endAt.getTime() !== current.endAt.getTime()) changes.push(`fim: ${fmtTime(current.endAt)} → ${fmtTime(endAt)}`);
    if (data.teamId && data.teamId !== current.teamId) changes.push(`time alterado`);
    if (data.description !== undefined && data.description !== current.description) changes.push(`descrição atualizada`);
    const newAlarm = data.alarmMinutesBefore !== undefined ? data.alarmMinutesBefore : current.alarmMinutesBefore;
    const newAlarmMsg = data.alarmMessage !== undefined ? (data.alarmMessage?.trim() || null) : current.alarmMessage;
    const alarmChanged = newAlarm !== current.alarmMinutesBefore || newAlarmMsg !== current.alarmMessage;
    const startChanged = !!data.startAt && startAt.getTime() !== current.startAt.getTime();
    if (alarmChanged) changes.push(newAlarm == null ? 'alarme removido' : `alarme: ${alarmLabel(newAlarm)}`);
    if (data.visibleToSuppliers !== undefined && data.visibleToSuppliers !== (current as any).visibleToSuppliers) changes.push(data.visibleToSuppliers ? 'visível para fornecedores' : 'oculta dos fornecedores');

    const schedule = await prisma.eventSchedule.update({
      where: { id },
      data: {
        ...(data.name && { name: data.name }),
        ...(data.teamId && { teamId: data.teamId }),
        ...(data.startAt && { startAt }),
        ...(data.endAt && { endAt }),
        ...(data.description !== undefined && { description: data.description }),
        ...(data.fileId !== undefined && { fileId: data.fileId }),
        ...(data.alarmMinutesBefore !== undefined && { alarmMinutesBefore: data.alarmMinutesBefore }),
        ...(data.alarmMessage !== undefined && { alarmMessage: data.alarmMessage?.trim() || null }),
        ...(data.visibleToSuppliers !== undefined && { visibleToSuppliers: data.visibleToSuppliers }),
        ...((newAlarm !== current.alarmMinutesBefore || startChanged) && { alarmSentAt: null }),
      },
      include: scheduleInclude,
    });

    const changeSummary = changes.length > 0 ? changes.join('; ') : 'sem alterações detectadas';
    await addScheduleHistory({
      eventId: current.eventId,
      scheduleId: id,
      userId,
      content: `Atividade editada: "${schedule.name}" · ${changeSummary}`,
    });

    if (changes.length > 0) {
      const event = await prisma.event.findUnique({ where: { id: current.eventId }, select: { name: true } });
      const teamChanged = data.teamId && data.teamId !== current.teamId;

      if (schedule.teamId) {
        notifyTeamMembers({
          teamId: schedule.teamId,
          eventName: event?.name ?? '—',
          scheduleName: schedule.name,
          startAt,
          endAt,
          changeType: 'alterada',
        });
      }
      // O time anterior deixou de ter essa atividade — avisa que ela saiu da agenda dele.
      if (teamChanged && current.teamId) {
        notifyTeamMembers({
          teamId: current.teamId,
          eventName: event?.name ?? '—',
          scheduleName: schedule.name,
          startAt,
          endAt,
          changeType: 'removida',
        });
      }
    }

    return { success: true, schedule };
  });

  // Delete a schedule
  app.delete('/schedules/:id', { preHandler: requireAuth }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const user = (request as any).user;
    const userId = (request.user as any)?.sub ?? null;

    const current = await prisma.eventSchedule.findUnique({
      where: { id },
      include: { team: { select: { id: true, name: true } } },
    });
    if (!current) {
      return reply.status(404).send({ error: 'Atividade não encontrada' });
    }
    if (!(await checkEventAccess(user, current.eventId))) return reply.status(403).send({ error: 'Access denied' });

    // Register history BEFORE delete (FK will become null after delete via SET NULL)
    await addScheduleHistory({
      eventId: current.eventId,
      scheduleId: id,
      userId,
      content: `Atividade removida: "${current.name}" · ${fmtDateTime(current.startAt)}–${fmtTime(current.endAt)}${current.team ? ` · Time: ${current.team.name}` : ''}`,
    });

    await prisma.eventSchedule.delete({ where: { id } });

    return { success: true };
  });
}

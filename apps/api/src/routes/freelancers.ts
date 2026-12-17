import type { FastifyInstance } from 'fastify';
import { requiredTermsFor, opportunityConditions, termStatusForApplications } from '../lib/vaga-terms.js';
import { z } from 'zod';
import { prisma } from '../server.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import bcrypt from 'bcryptjs';
import * as acessosClient from '../services/acessos.js';
import { syncFreelancerAcesso, revokeApplicationAcesso } from '../lib/acesso-sync.js';
import { restoreEventVagas } from '../lib/event-vagas.js';

// Shared `select` for every Freelancer row ever returned to a client — passwordHash
// (bcrypt) must never leave the server, this is the single place that decides what's safe.
const FREELANCER_SAFE_SELECT = {
  id: true, name: true, email: true, cpf: true, phone: true, birthDate: true,
  status: true, strikeCount: true, fotoBase64: true, createdAt: true, updatedAt: true,
} as const;

// Descanso mínimo entre o fim de um turno e o início do outro — não basta não sobrepor, tem
// que sobrar pelo menos esse tanto de intervalo corrido entre os dois. Implementado como um
// teste de sobreposição comum, só que com o turno já existente "inflado" em MIN_REST_MS pra
// cada lado: newStart < existingEnd + MIN_REST_MS && newEnd > existingStart - MIN_REST_MS
// cobre tanto sobreposição literal (caso G=0) quanto intervalo curto demais entre os dois,
// nos dois sentidos (novo antes ou depois do existente), numa única checagem.
const MIN_REST_MS = 10 * 60 * 60 * 1000;

/** Acha um turno (aprovado ou pendente) que o freelancer JÁ tem em qualquer evento e que viola
 *  o descanso mínimo de 10h corridas contra o novo turno [candidateStart, candidateEnd] —
 *  usado tanto na auto-candidatura quanto na aprovação manual pelo staff, pra fechar a mesma
 *  brecha nos dois lugares (mesmo padrão do fix de maxSlots acima). `excludeApplicationId`
 *  evita a própria candidatura sendo (re)aprovada contar contra si mesma. */
// Mensagem de conflito de descanso: horário SEMPRE em São Paulo (o servidor roda em UTC — a mensagem
// antiga mostrava 3h a mais) e com o nome do evento, pra o freelancer saber de qual turno se trata.
function describeRestConflict(c: { role: string; startAt: Date; endAt: Date; eventName: string }): string {
  const f = (d: Date) => d.toLocaleString('pt-BR', {
    timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit',
  });
  return `"${c.role}" no evento "${c.eventName}" (${f(c.startAt)} às ${f(c.endAt)})`;
}

async function findRestConflict(
  freelancerId: string,
  candidateStart: Date,
  candidateEnd: Date,
  excludeApplicationId?: string,
): Promise<{ role: string; startAt: Date; endAt: Date; eventName: string } | null> {
  const activeApps = await prisma.freelancerApplication.findMany({
    where: {
      freelancerId,
      status: { in: ['pending', 'approved'] },
      // Evento cancelado não ocupa horário de ninguém (a candidatura dele também é cancelada ao
      // cancelar o evento; este filtro cobre a janela até a varredura e cancelamentos por SQL).
      event: { status: { not: 'cancelled' } },
      ...(excludeApplicationId ? { id: { not: excludeApplicationId } } : {}),
    },
    select: { eventId: true, role: true },
  });
  if (activeApps.length === 0) return null;

  const eventIds = activeApps.map(a => a.eventId);
  const roles = [...new Set(activeApps.map(a => a.role))];

  const candidateSlots = await prisma.eventService.findMany({
    where: {
      eventId: { in: eventIds },
      service: { name: { in: roles } },
      startAt: { lt: new Date(candidateEnd.getTime() + MIN_REST_MS) },
      endAt: { gt: new Date(candidateStart.getTime() - MIN_REST_MS) },
    },
    include: { service: true, event: { select: { name: true } } },
  });

  const appSet = new Set(activeApps.map(a => `${a.eventId}::${a.role}`));
  const conflict = candidateSlots.find(s => s.startAt && s.endAt && appSet.has(`${s.eventId}::${s.service.name}`));
  return conflict ? { role: conflict.service.name, startAt: conflict.startAt!, endAt: conflict.endAt!, eventName: (conflict as any).event.name } : null;
}

/** Intervalo mínimo em NÚMERO DE EVENTOS (não tempo corrido) entre dois eventos onde o mesmo
 *  freelancer trabalha no mesmo serviço — configurado por serviço em FreelancerService.
 *  minEventIntervalCount. A "fila" conta só eventos que têm pelo menos uma vaga desse MESMO
 *  serviço, ordenados por startAt; um evento sem vaga do serviço nem entra na contagem. Ex.:
 *  intervalo=1, freelancer já trabalha no 1º evento da fila → bloqueado no 2º, liberado no 3º
 *  (exatamente 1 evento de vaga desse serviço entre os dois). */
async function findEventIntervalConflict(
  freelancerId: string,
  serviceId: string,
  serviceName: string,
  candidateEventId: string,
  excludeApplicationId?: string,
): Promise<{ minInterval: number; gap: number; conflictEventName: string; conflictEventStartAt: Date } | null> {
  const service = await prisma.freelancerService.findUnique({ where: { id: serviceId }, select: { minEventIntervalCount: true } });
  const minInterval = service?.minEventIntervalCount ?? 0;
  if (minInterval <= 0) return null;

  // Fila cronológica só dos eventos com vaga deste serviço — eventos sem startAt não têm como
  // entrar numa ordem, ficam de fora (mesmo critério de "inconclusivo, não bloqueia" já usado
  // em outros pontos deste arquivo).
  const slots = await prisma.eventService.findMany({
    where: { serviceId, event: { startAt: { not: null }, status: { not: 'cancelled' } } },
    select: { eventId: true },
    orderBy: { event: { startAt: 'asc' } },
    distinct: ['eventId'],
  });
  const sequence = slots.map(s => s.eventId);
  const candidateIndex = sequence.indexOf(candidateEventId);
  if (candidateIndex === -1) return null; // evento candidato sem vaga/startAt — nada a comparar

  const activeApps = await prisma.freelancerApplication.findMany({
    where: {
      freelancerId, role: serviceName,
      status: { in: ['pending', 'approved'] },
      event: { status: { not: 'cancelled' } },
      ...(excludeApplicationId ? { id: { not: excludeApplicationId } } : {}),
    },
    select: { eventId: true },
  });

  let closest: { eventId: string; gap: number } | null = null;
  for (const app of activeApps) {
    const idx = sequence.indexOf(app.eventId);
    if (idx === -1 || idx === candidateIndex) continue;
    const gap = Math.abs(idx - candidateIndex) - 1; // eventos com vaga deste serviço estritamente entre os dois
    if (gap < minInterval && (!closest || gap < closest.gap)) closest = { eventId: app.eventId, gap };
  }
  if (!closest) return null;

  const conflictEvent = await prisma.event.findUnique({ where: { id: closest.eventId }, select: { name: true, startAt: true } });
  if (!conflictEvent?.startAt) return null; // não deveria acontecer (estava na sequência), defensivo
  return { minInterval, gap: closest.gap, conflictEventName: conflictEvent.name, conflictEventStartAt: conflictEvent.startAt };
}

// Resultado explícito do que aconteceu — antes a função só devolvia void e engolia tanto o
// "nem tentei" (sem vaga/mapeamento) quanto o "tentei e falhou", os dois em silêncio total
// (nem log). Isso é o que fazia 11 candidaturas aprovadas de um evento pra amanhã nunca
// aparecerem como fornecedor na Acessos sem nenhum rastro pra diagnosticar. Usado tanto pelo
// disparo automático (fire-and-forget, ignora o retorno) quanto pelo reenvio manual abaixo
// (que precisa mostrar pro operador exatamente por que não foi, ou se falhou de verdade).
type GrantResult =
  | { attempted: false; reason: string }
  | { attempted: true; status: 'granted' | 'error'; reason?: string };

/** Valida que a candidatura tem vaga cadastrada e portaria mapeada, e delega o cálculo da
 *  janela + envio pra syncFreelancerAcesso (lib/acesso-sync.ts) — que olha TODOS os
 *  compromissos aprovados do freelancer (não só este evento) vigentes ou nas próximas 48h,
 *  já que a Acessos tem um cadastro único por CPF e cada envio SUBSTITUI a lista inteira de
 *  portarias/janelas. Se o evento desta candidatura for daqui a mais de 48h, o envio não
 *  acontece agora — o robô diário (workers/acesso-sync.ts) cuida disso quando a data chegar
 *  mais perto, sem depender de mais nenhuma ação manual. */
async function handleAcessoGrant(applicationId: string): Promise<GrantResult> {
  const application = await prisma.freelancerApplication.findUnique({
    where: { id: applicationId },
    include: {
      event: {
        include: {
          services: {
            include: { service: { include: { acessoMappings: true } } },
          },
        },
      },
    },
  });

  if (!application) return { attempted: false, reason: 'Candidatura não encontrada.' };

  const slot = application.event.services.find(
    (s: any) => s.service.name === application.role,
  );

  if (!slot) {
    return { attempted: false, reason: `Nenhuma vaga de "${application.role}" cadastrada neste evento (aba Mão de Obra).` };
  }
  if (!slot.service.acessoMappings.length) {
    return { attempted: false, reason: `O serviço "${application.role}" não tem nenhuma portaria mapeada em Admin → Acessos por Serviço.` };
  }

  return syncFreelancerAcesso(application.freelancerId, applicationId);
}

// A lógica mora em lib/acesso-sync.ts (também usada ao cancelar as vagas de um evento cancelado).
const handleAcessoRevoke = revokeApplicationAcesso;

const applySchema = z.object({
  role: z.string().min(1),
});

const penaltySchema = z.object({
  reason: z.string().min(1),
  severity: z.enum(['light', 'medium', 'grave']),
  eventId: z.string().optional(),
});

const updateApplicationSchema = z.object({
  status: z.enum(['approved', 'rejected']),
});

const loginSchema = z.object({
  email: z.string().email(),
  cpf: z.string().min(11),
  password: z.string().min(6),
});

const registerSchema = z.object({
  name: z.string().min(2),
  email: z.string().email(),
  cpf: z.string().min(11),
  phone: z.string().optional(),
  password: z.string().min(6),
});

// Vagas (EventService ativo) em que o sync REDUZIU o maxSlots abaixo do número de aprovados
// (overflowSince marcado por applyMaxSlots em sync-events.ts) e que continuam excedidas. Só essas
// pedem decisão: uma vaga desatualizada por outro motivo (ex.: não subiu junto com o contrato)
// não significa que alguém deva sair. O sync nunca mexe em quem já foi aprovado. Eventos que
// já começaram (data de hoje ou anterior, fuso de SP) ficam de fora — pedir pra cancelar
// alguém no dia do evento, ou depois, não faz sentido; a decisão vira operacional.
async function computeSlotOverflow(eventId: string) {
  const event = await prisma.event.findUnique({
    where: { id: eventId },
    select: { employerId: true, status: true, startAt: true },
  });
  if (!event) return null;

  const sp = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(d);
  const started = event.startAt ? sp(event.startAt) <= sp(new Date()) : false;
  if (started || event.status === 'encerrado' || event.status === 'cancelled') {
    return { event, overflows: [] as any[] };
  }

  const services = await prisma.eventService.findMany({
    where: { eventId, status: 'active', overflowSince: { not: null } },
    select: { maxSlots: true, service: { select: { name: true } } },
  });
  const slotsByRole = new Map<string, number>();
  for (const s of services) slotsByRole.set(s.service.name, (slotsByRole.get(s.service.name) ?? 0) + s.maxSlots);
  if (slotsByRole.size === 0) return { event, overflows: [] as any[] };

  const approved = await prisma.freelancerApplication.findMany({
    where: { eventId, status: 'approved', role: { in: [...slotsByRole.keys()] } },
    select: {
      id: true, role: true, appliedAt: true,
      freelancer: { select: { id: true, name: true, phone: true } },
    },
    orderBy: { appliedAt: 'asc' },
  });

  const byRole = new Map<string, typeof approved>();
  for (const a of approved) byRole.set(a.role, [...(byRole.get(a.role) ?? []), a]);

  const overflows = [...byRole.entries()]
    .filter(([role, apps]) => apps.length > (slotsByRole.get(role) ?? 0))
    .map(([role, apps]) => ({
      role,
      maxSlots: slotsByRole.get(role) ?? 0,
      approvedCount: apps.length,
      excess: apps.length - (slotsByRole.get(role) ?? 0),
      applications: apps.map(a => ({ id: a.id, name: a.freelancer.name, phone: a.freelancer.phone, appliedAt: a.appliedAt })),
    }));
  return { event, overflows };
}

export async function freelancerRoutes(app: FastifyInstance) {
  // Freelancer login
  app.post('/freelancers/auth/login', async (request, reply) => {
    const { email, cpf, password } = loginSchema.parse(request.body);

    const freelancer = await prisma.freelancer.findFirst({
      where: {
        email,
        cpf: cpf.replace(/\D/g, ''),
      },
    });

    if (!freelancer) {
      return reply.status(401).send({ error: 'Invalid credentials' });
    }

    if (!freelancer.passwordHash) {
      return reply.status(401).send({ error: 'Password not set' });
    }

    const valid = await bcrypt.compare(password, freelancer.passwordHash);
    if (!valid) {
      return reply.status(401).send({ error: 'Invalid credentials' });
    }

    if (freelancer.status === 'suspended') {
      return reply.status(403).send({ error: 'Account suspended' });
    }

    // Create token
    const token = await reply.jwtSign({
      sub: freelancer.id,
      email: freelancer.email,
      name: freelancer.name,
      role: 'freelancer',
    });

    reply.setCookie('token', token, {
      path: '/',
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
    });

    return {
      success: true,
      freelancer: {
        id: freelancer.id,
        name: freelancer.name,
        email: freelancer.email,
      },
    };
  });

  // Freelancer registration
  app.post('/freelancers/auth/register', async (request, reply) => {
    const data = registerSchema.parse(request.body);

    // Check if email or CPF already exists
    const existing = await prisma.freelancer.findFirst({
      where: {
        OR: [
          { email: data.email },
          { cpf: data.cpf.replace(/\D/g, '') },
        ],
      },
    });

    if (existing) {
      return reply.status(400).send({ error: 'Email or CPF already registered' });
    }

    const passwordHash = await bcrypt.hash(data.password, 10);

    const freelancer = await prisma.freelancer.create({
      data: {
        name: data.name,
        email: data.email,
        cpf: data.cpf.replace(/\D/g, ''),
        phone: data.phone,
        passwordHash,
        status: 'active',
      },
    });

    // Auto login after registration
    const token = await reply.jwtSign({
      sub: freelancer.id,
      email: freelancer.email,
      name: freelancer.name,
      role: 'freelancer',
    });

    reply.setCookie('token', token, {
      path: '/',
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      maxAge: 7 * 24 * 60 * 60 * 1000,
    });

    return reply.status(201).send({
      success: true,
      freelancer: {
        id: freelancer.id,
        name: freelancer.name,
        email: freelancer.email,
      },
    });
  });

  // Freelancer logout
  app.post('/freelancers/auth/logout', async (request, reply) => {
    reply.clearCookie('token', { path: '/' });
    return { success: true };
  });

  // Get current freelancer
  app.get('/freelancers/me', { preHandler: requireAuth }, async (request, reply) => {
    const user = (request as any).user;
    
    if (user.role !== 'freelancer') {
      return reply.status(403).send({ error: 'Freelancer access only' });
    }

    const freelancer = await prisma.freelancer.findUnique({
      where: { id: user.id },
      select: {
        ...FREELANCER_SAFE_SELECT,
        penalties: {
          orderBy: { createdAt: 'desc' },
          take: 5,
        },
        _count: {
          select: {
            applications: { where: { status: 'approved' } },
          },
        },
      },
    });

    if (!freelancer) {
      return reply.status(404).send({ error: 'Freelancer not found' });
    }

    return { success: true, freelancer };
  });

  // List jobs grouped by event for freelancer portal
  app.get('/freelancer/jobs', { preHandler: requireAuth }, async (request, reply) => {
    const user = (request as any).user;
    
    if (user.role !== 'freelancer') {
      return reply.status(403).send({ error: 'Freelancer access only' });
    }

    // Get this freelancer's registered service IDs
    const myServices = await prisma.freelancerServiceLink.findMany({
      where: { freelancerId: user.id },
      select: { serviceId: true },
    });
    const myServiceIds = myServices.map((s: any) => s.serviceId);

    // Sem nenhum serviço vinculado (autocadastro novo, ainda sem liberação do operacional) o
    // freelancer não vê vaga nenhuma. Antes o filtro era simplesmente omitido e ele via TODAS
    // as vagas do sistema, inclusive de cargos que não tem (caso Gustavo Samuel, 17/11/2026).
    if (myServiceIds.length === 0) {
      return { success: true, jobs: [], noServices: true };
    }

    // Get all active (non-cancelled) applications for this freelancer
    const myApplications = await prisma.freelancerApplication.findMany({
      where: { freelancerId: user.id, status: { not: 'cancelled' } },
      select: { id: true, eventId: true, role: true, status: true },
    });
    const myAppMap = new Map(myApplications.map((a: any) => [`${a.eventId}::${a.role}`, { status: a.status, id: a.id }]));

    const slotFilter: any = {
      status: 'active',
      startAt: { gte: new Date() },
      serviceId: { in: myServiceIds },
    };

    const events = await prisma.event.findMany({
      where: {
        status: { in: ['confirmed', 'in_progress'] },
        services: { some: slotFilter },
      },
      include: {
        venues: { include: { venue: { select: { name: true, city: true, address: true } } } },
        employer: { select: { name: true } },
        services: {
          where: slotFilter,
          include: { service: { select: { id: true, name: true, description: true } } },
          orderBy: { startAt: 'asc' },
        },
      },
      orderBy: { startAt: 'asc' },
    });

    // Count approved applications per event+role in one query
    const eventIds = events.map((e: any) => e.id);
    const approvedCounts = eventIds.length > 0 ? await prisma.freelancerApplication.groupBy({
      by: ['eventId', 'role'],
      where: { eventId: { in: eventIds }, status: 'approved' },
      _count: { id: true },
    }) : [];
    const approvedMap = new Map((approvedCounts as any[]).map(c => [`${c.eventId}::${c.role}`, c._count.id]));

    // Enrich each slot with filledSlots and myStatus, then hide slots that are already
    // full — unless the freelancer already has an application on it (approved/pending),
    // otherwise they'd lose visibility of their own confirmed slot once it fills up.
    const enriched = (events as any[])
      .map(event => {
        const services = event.services
          .map((slot: any) => {
            const filledSlots = approvedMap.get(`${event.id}::${slot.service.name}`) ?? 0;
            const myStatus = myAppMap.get(`${event.id}::${slot.service.name}`)?.status ?? null;
            return {
              ...slot,
              filledSlots,
              myStatus,
              myApplicationId: myAppMap.get(`${event.id}::${slot.service.name}`)?.id ?? null,
            };
          })
          .filter((slot: any) => slot.filledSlots < slot.maxSlots || slot.myStatus !== null);
        return { ...event, services };
      })
      .filter(event => event.services.length > 0);

    return { success: true, jobs: enriched };
  });

  // Apply for a job slot (jobId = EventService ID)
  app.post('/freelancer/jobs/:jobId/apply', { preHandler: requireAuth }, async (request, reply) => {
    const user = (request as any).user;

    if (user.role !== 'freelancer') {
      return reply.status(403).send({ error: 'Freelancer access only' });
    }

    // requireAuth já bloqueia login/sessão de freelancer suspenso, mas essa checagem fica
    // duplicada aqui de propósito — se o middleware um dia mudar, a candidatura continua
    // protegida sem depender dele.
    if (user.status === 'suspended') {
      return reply.status(403).send({ error: 'Sua conta está suspensa e não pode se candidatar a vagas.' });
    }

    const { jobId } = request.params as { jobId: string };

    const slot = await prisma.eventService.findUnique({
      where: { id: jobId },
      include: { service: true, event: true },
    });

    if (!slot) {
      return reply.status(404).send({ error: 'Vaga não encontrada' });
    }

    if (!['confirmed', 'in_progress'].includes(slot.event.status)) {
      return reply.status(400).send({ error: 'Evento não está aceitando candidaturas' });
    }

    // Só pode se candidatar a cargo que tem vinculado no perfil (a listagem já filtra, mas uma
    // tela desatualizada ou uma chamada direta à API não pode furar essa regra).
    const hasService = await prisma.freelancerServiceLink.findUnique({
      where: { freelancerId_serviceId: { freelancerId: user.id, serviceId: slot.serviceId } },
      select: { id: true },
    });
    if (!hasService) {
      return reply.status(403).send({ error: `Você não tem o cargo "${slot.service.name}" liberado no seu perfil. Fale com a equipe para liberar.` });
    }

    const existing = await prisma.freelancerApplication.findFirst({
      where: { freelancerId: user.id, eventId: slot.eventId, role: slot.service.name },
    });

    if (existing && existing.status !== 'cancelled') {
      return reply.status(400).send({ error: 'Você já se candidatou para esta vaga' });
    }

    // Termo de aceite (geral + do cargo, versão ativa): aceite a CADA candidatura, sem ele não se candidata.
    const pendingTerms = await requiredTermsFor(prisma, slot.serviceId);
    const acceptedIds = new Set<string>(Array.isArray((request.body as any)?.acceptedTermIds) ? (request.body as any).acceptedTermIds : []);
    const missingTerms = pendingTerms.filter((t: any) => !acceptedIds.has(t.id));
    if (missingTerms.length > 0) {
      return reply.status(428).send({ error: 'Para se candidatar, leia e aceite o termo da vaga.', code: 'TERMS_REQUIRED', terms: missingTerms });
    }

    // Bloqueia sobreposição de turno E descanso menor que 10h corridas entre o fim de um e o
    // início do outro (findRestConflict cobre os dois casos numa única checagem).
    if (slot.startAt && slot.endAt) {
      const conflict = await findRestConflict(user.id, slot.startAt, slot.endAt);
      if (conflict) {
        return reply.status(400).send({
          error: `Conflito de horário: você já tem ${describeRestConflict(conflict)}. Esse turno sobrepõe esta vaga ou deixa menos de 10h de descanso entre um e outro.`,
        });
      }
    }

    // Intervalo mínimo em número de eventos (config por serviço), independente de horário.
    const intervalConflict = await findEventIntervalConflict(user.id, slot.serviceId, slot.service.name, slot.eventId);
    if (intervalConflict) {
      const date = intervalConflict.conflictEventStartAt.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });
      return reply.status(400).send({
        error: `"${slot.service.name}" exige pelo menos ${intervalConflict.minInterval} evento(s) de intervalo — você já tem esse serviço em "${intervalConflict.conflictEventName}" (${date}), só ${intervalConflict.gap} evento(s) de distância.`,
      });
    }

    // Conta aprovados e cria/atualiza a candidatura na mesma transação, pra reduzir (não
    // elimina 100%, o Postgres roda em Read Committed aqui) a janela de corrida entre duas
    // candidaturas simultâneas disputando a última vaga.
    let application;
    try {
      application = await prisma.$transaction(async (tx) => {
        const approvedCount = await tx.freelancerApplication.count({
          where: { eventId: slot.eventId, role: slot.service.name, status: 'approved' },
        });
        if (approvedCount >= slot.maxSlots) {
          throw new Error('SLOT_FULL');
        }

        return existing
          ? tx.freelancerApplication.update({
              where: { id: existing.id },
              data: { status: 'approved', appliedAt: new Date() },
            })
          : tx.freelancerApplication.create({
              data: { freelancerId: user.id, eventId: slot.eventId, role: slot.service.name, status: 'approved' },
            });
      });
    } catch (err: any) {
      if (err.message === 'SLOT_FULL') {
        return reply.status(409).send({ error: 'Esta vaga acabou de ser preenchida por outro freelancer.' });
      }
      throw err;
    }

    // Registra o aceite do termo nesta candidatura, com o retrato das condições da vaga.
    if (pendingTerms.length > 0) {
      const ip = (request.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() || request.ip || null;
      const ua = (request.headers['user-agent'] as string) || null;
      const conditions = await opportunityConditions(prisma, slot.id).catch(() => null);
      for (const t of pendingTerms) {
        await (prisma as any).vagaTermAcceptance.create({
          data: { termId: t.id, freelancerId: user.id, applicationId: application.id, conditions: conditions ? JSON.parse(JSON.stringify(conditions)) : undefined, ip, userAgent: ua },
        }).catch((err: any) => console.error(`[freelancers] falha ao registrar aceite do termo ${t.id}:`, err.message));
      }
    }

    // Concede acesso físico assim que aprovado (fire-and-forget)
    handleAcessoGrant(application.id).catch(err => console.error(`[freelancers] Falha ao conceder acesso pra candidatura ${application.id}:`, err.message));

    return reply.status(201).send({ success: true, application });
  });

  // Get my applications
  app.get('/freelancer/applications', { preHandler: requireAuth }, async (request, reply) => {
    const user = (request as any).user;
    
    if (user.role !== 'freelancer') {
      return reply.status(403).send({ error: 'Freelancer access only' });
    }

    // Evento cancelado continua na lista (o freelancer precisa ver que acabou, em vez de achar que
    // ainda vai trabalhar), mas some depois de 7 dias da data pra não virar entulho.
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    const applications = await prisma.freelancerApplication.findMany({
      where: {
        freelancerId: user.id,
        // A candidatura de evento cancelado é cancelada junto (lib/event-vagas.ts), mas segue na lista
        // com o aviso "Evento cancelado" — por isso candidatura cancelada só some se o evento NÃO
        // for cancelado (cancelada pelo próprio freelancer).
        OR: [{ status: { not: 'cancelled' } }, { event: { status: 'cancelled' } }],
        NOT: { event: { status: 'cancelled', startAt: { lt: sevenDaysAgo } } },
      },
      include: {
        event: {
          select: {
            id: true,
            name: true,
            status: true,
            startAt: true,
            venues: { include: { venue: { select: { name: true, city: true, address: true } } } },
            services: {
            include: {
              service: { select: { name: true } },
              files: { select: { id: true, name: true, mimeType: true, sizeBytes: true } },
              linkedChecklists: {
                include: {
                  checklist: {
                    include: {
                      items: {
                        orderBy: { order: 'asc' },
                        include: {
                          doneBy: { select: { id: true, name: true } },
                          doneByFreelancer: { select: { id: true, name: true } },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
            employer: { select: { name: true } },
            npsOrganizador: { select: { score: true, submittedAt: true } },
          },
        },
      },
      orderBy: { appliedAt: 'desc' },
    });

    // Enrich each application with its matching slot details
    const enriched = applications.map((app: any) => {
      const slot = app.event.services.find((s: any) => s.service.name === app.role);
      const briefing = slot ? {
        notes: slot.notes ?? null,
        files: slot.files ?? [],
        checklists: (slot.linkedChecklists ?? []).map((lc: any) => lc.checklist),
      } : null;
      return { ...app, slot: slot ?? null, briefing };
    });

    return { success: true, applications: enriched };
  });

  // Freelancer marca/desmarca um item do checklist da própria vaga — sempre grava quem (o
  // próprio freelancer) e quando, nunca só visualização. Ownership verificado: o item precisa
  // pertencer a um checklist vinculado (EventServiceChecklist) a uma vaga cujo serviço bate
  // com uma candidatura APROVADA desse freelancer no mesmo evento — não dá pra marcar item de
  // checklist de vaga que não é sua.
  app.patch('/freelancer/checklist-items/:id', { preHandler: requireAuth }, async (request, reply) => {
    const user = (request as any).user;
    const { id } = request.params as { id: string };
    const { done } = request.body as { done: boolean };

    if (user.role !== 'freelancer') {
      return reply.status(403).send({ error: 'Freelancer access only' });
    }
    if (typeof done !== 'boolean') {
      return reply.status(400).send({ error: '"done" precisa ser true ou false.' });
    }

    const item = await prisma.checklistItem.findUnique({
      where: { id },
      select: {
        checklist: {
          select: {
            eventId: true,
            linkedServices: { select: { service: { select: { service: { select: { name: true } } } } } },
          },
        },
      },
    });
    if (!item?.checklist) return reply.status(404).send({ error: 'Item não encontrado.' });

    const roles = item.checklist.linkedServices.map((ls: any) => ls.service.service.name);
    const hasApproved = roles.length > 0 && await prisma.freelancerApplication.findFirst({
      where: {
        freelancerId: user.id,
        eventId: item.checklist.eventId,
        role: { in: roles },
        status: 'approved',
      },
      select: { id: true },
    });
    if (!hasApproved) {
      return reply.status(403).send({ error: 'Este checklist não pertence a uma vaga sua neste evento.' });
    }

    const updated = await prisma.checklistItem.update({
      where: { id },
      data: {
        done,
        doneAt: done ? new Date() : null,
        doneByFreelancerId: done ? user.id : null,
        doneByUserId: null,
      },
      include: {
        doneBy: { select: { id: true, name: true } },
        doneByFreelancer: { select: { id: true, name: true } },
      },
    });

    return { success: true, item: updated };
  });

  // Cancel an application
  app.patch('/freelancer/applications/:id/cancel', { preHandler: requireAuth }, async (request, reply) => {
    const user = (request as any).user;
    const { id } = request.params as { id: string };

    const application = await prisma.freelancerApplication.findFirst({
      where: { id, freelancerId: user.id },
      include: { event: { select: { startAt: true } } },
    });

    if (!application) {
      return reply.status(404).send({ error: 'Candidatura não encontrada' });
    }

    if (!['pending', 'approved'].includes(application.status)) {
      return reply.status(400).send({ error: 'Esta candidatura não pode ser cancelada' });
    }

    // Only allow cancelling up to 48h before the event starts
    if (application.event.startAt) {
      const hoursUntilEvent =
        (application.event.startAt.getTime() - Date.now()) / 3_600_000;
      if (hoursUntilEvent < 48) {
        return reply.status(400).send({
          error: 'Cancelamento permitido somente até 48h antes do evento',
        });
      }
    }

    const updated = await prisma.freelancerApplication.update({
      where: { id },
      data: { status: 'cancelled' },
    });

    handleAcessoRevoke(id).catch(err => console.error(`[freelancers] Falha ao revogar acesso pra candidatura ${id}:`, err.message));

    return { success: true, application: updated };
  });

  // Get freelancer profile
  app.get('/freelancer/profile', { preHandler: requireAuth }, async (request, reply) => {
    const user = (request as any).user;
    
    if (user.role !== 'freelancer') {
      return reply.status(403).send({ error: 'Freelancer access only' });
    }

    const freelancer = await prisma.freelancer.findUnique({
      where: { id: user.id },
      select: {
        ...FREELANCER_SAFE_SELECT,
        penalties: {
          orderBy: { createdAt: 'desc' },
        },
        services: {
          include: { service: { select: { id: true, name: true } } },
        },
        _count: {
          select: {
            applications: { where: { status: 'approved' } },
          },
        },
      },
    });

    return { success: true, profile: freelancer };
  });

  // Freelancer sets their own photo (used pelo sistema de acessos) — usa o id do JWT,
  // nunca um :id de URL, pra um freelancer não poder trocar a foto de outro.
  app.patch('/freelancer/profile/photo', { preHandler: requireAuth }, async (request, reply) => {
    const user = (request as any).user;
    if (user.role !== 'freelancer') {
      return reply.status(403).send({ error: 'Freelancer access only' });
    }

    const { fotoBase64 } = request.body as { fotoBase64?: string };
    if (!fotoBase64 || !/^data:image\/(jpeg|jpg|png|webp);base64,/.test(fotoBase64)) {
      return reply.status(400).send({ error: 'Foto inválida' });
    }

    const freelancer = await prisma.freelancer.update({
      where: { id: user.id },
      data: { fotoBase64 },
      select: FREELANCER_SAFE_SELECT,
    });
    return { success: true, freelancer };
  });

  // List applications for an event (employer view)
  app.get('/events/:id/applications', { preHandler: requireAuth }, async (request, reply) => {
    const { id: eventId } = request.params as { id: string };
    const user = (request as any).user;

    const event = await prisma.event.findUnique({
      where: { id: eventId },
      select: { employerId: true },
    });

    if (!event) {
      return reply.status(404).send({ error: 'Event not found' });
    }

    if (user.role !== 'admin' && event.employerId !== user.employerId) {
      return reply.status(403).send({ error: 'Access denied' });
    }

    const applications = await prisma.freelancerApplication.findMany({
      where: { eventId },
      include: {
        freelancer: {
          select: {
            id: true,
            name: true,
            email: true,
            phone: true,
            strikeCount: true,
          },
        },
      },
      orderBy: { appliedAt: 'desc' },
    });

    const termStatus = await termStatusForApplications(prisma, applications.map((a: any) => ({ id: a.id, freelancerId: a.freelancerId, role: a.role })));
    return { success: true, applications: applications.map((a: any) => ({ ...a, terms: termStatus.get(a.id) ?? null })) };
  });

  // Vagas excedidas do evento (mais aprovados que vagas) — ver computeSlotOverflow.
  app.get('/events/:id/slot-overflow', { preHandler: requireAuth }, async (request, reply) => {
    const { id: eventId } = request.params as { id: string };
    const user = (request as any).user;
    const result = await computeSlotOverflow(eventId);
    if (!result) return reply.status(404).send({ error: 'Event not found' });
    if (user.role !== 'admin' && result.event.employerId !== user.employerId) {
      return reply.status(403).send({ error: 'Access denied' });
    }
    return { success: true, overflows: result.overflows };
  });

  // O operador escolhe QUEM sai de uma vaga excedida — exatamente o excesso, nem mais nem
  // menos, pra não sobrar ninguém além das vagas e não tirar gente à toa. Remove do mesmo jeito
  // que o botão "Remover" da Mão de Obra (status rejected + revoga o acesso).
  app.post('/events/:id/slot-overflow/resolve', { preHandler: requireAuth }, async (request, reply) => {
    const { id: eventId } = request.params as { id: string };
    const user = (request as any).user;
    const { role, removeApplicationIds } = z.object({
      role: z.string().min(1),
      removeApplicationIds: z.array(z.string().min(1)),
    }).parse(request.body);

    const result = await computeSlotOverflow(eventId);
    if (!result) return reply.status(404).send({ error: 'Event not found' });
    if (user.role !== 'admin' && result.event.employerId !== user.employerId) {
      return reply.status(403).send({ error: 'Access denied' });
    }

    const overflow = result.overflows.find((o: any) => o.role === role);
    if (!overflow) {
      return reply.status(409).send({ error: `A vaga de ${role} não está mais excedida.` });
    }

    const ids = [...new Set(removeApplicationIds)];
    const allowed = new Set(overflow.applications.map((a: any) => a.id));
    if (ids.some(id => !allowed.has(id))) {
      return reply.status(400).send({ error: 'Seleção inválida: há candidatura que não está aprovada nesta vaga.' });
    }
    if (ids.length !== overflow.excess) {
      return reply.status(400).send({ error: `Selecione exatamente ${overflow.excess} pessoa(s) para remover da vaga de ${role}.` });
    }

    const removed = overflow.applications.filter((a: any) => ids.includes(a.id));
    await prisma.freelancerApplication.updateMany({
      where: { id: { in: ids }, eventId, role, status: 'approved' },
      data: { status: 'rejected' },
    });
    await prisma.eventService.updateMany({
      where: { eventId, status: 'active', overflowSince: { not: null }, service: { name: role } },
      data: { overflowSince: null },
    });
    for (const id of ids) {
      handleAcessoRevoke(id).catch(err => console.error(`[freelancers] Falha ao revogar acesso pra candidatura ${id}:`, err.message));
    }

    await (prisma as any).eventComment.create({
      data: {
        eventId,
        userId: (request.user as any)?.sub ?? null,
        isSystem: true,
        content: `Vaga de ${role} excedida (${overflow.approvedCount} aprovados para ${overflow.maxSlots} vaga(s)): removido(s) da vaga por ${user.name || user.email}: ${removed.map((a: any) => a.name).join(', ')}.`,
      },
    });

    return { success: true, removed: removed.map((a: any) => a.id) };
  });

  // Update application status (approve/reject)
  app.patch('/applications/:id/status', { preHandler: requireAuth }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const { status } = updateApplicationSchema.parse(request.body);
    const user = (request as any).user;

    const application = await prisma.freelancerApplication.findUnique({
      where: { id },
      include: { event: true },
    });

    if (!application) {
      return reply.status(404).send({ error: 'Application not found' });
    }

    if (user.role !== 'admin' && application.event.employerId !== user.employerId) {
      return reply.status(403).send({ error: 'Access denied' });
    }

    // Aprovação manual (staff) precisa do MESMO limite de vagas que a auto-candidatura já
    // respeita (linha ~454 acima) — sem isso dava pra aprovar candidatura manualmente à vontade
    // e passar do maxSlots do serviço sem nenhum aviso (bug real: evento com Bartender maxSlots=3
    // acabou com 4 aprovados). Só verifica ao MUDAR pra approved — reprovar/cancelar não precisa.
    let updated;
    if (status === 'approved' && application.status !== 'approved') {
      const slot = await prisma.eventService.findFirst({
        where: { eventId: application.eventId, service: { name: application.role } },
      });

      // Mesmo descanso mínimo de 10h exigido na auto-candidatura (findRestConflict acima) —
      // aprovar manualmente não pode contornar essa regra.
      if (slot?.startAt && slot?.endAt) {
        const conflict = await findRestConflict(application.freelancerId, slot.startAt, slot.endAt, application.id);
        if (conflict) {
          return reply.status(409).send({
            error: `Conflito de horário: este freelancer já tem ${describeRestConflict(conflict)}. Esse turno sobrepõe esta vaga ou deixa menos de 10h de descanso entre um e outro.`,
          });
        }
      }

      // Mesmo intervalo mínimo em número de eventos exigido na auto-candidatura.
      if (slot) {
        const intervalConflict = await findEventIntervalConflict(application.freelancerId, slot.serviceId, application.role, application.eventId, application.id);
        if (intervalConflict) {
          const date = intervalConflict.conflictEventStartAt.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });
          return reply.status(409).send({
            error: `"${application.role}" exige pelo menos ${intervalConflict.minInterval} evento(s) de intervalo — este freelancer já tem esse serviço em "${intervalConflict.conflictEventName}" (${date}), só ${intervalConflict.gap} evento(s) de distância.`,
          });
        }
      }

      try {
        updated = await prisma.$transaction(async (tx) => {
          if (slot) {
            const approvedCount = await tx.freelancerApplication.count({
              where: { eventId: application.eventId, role: application.role, status: 'approved' },
            });
            if (approvedCount >= slot.maxSlots) {
              throw new Error('SLOT_FULL');
            }
          }
          return tx.freelancerApplication.update({ where: { id }, data: { status } });
        });
      } catch (err: any) {
        if (err.message === 'SLOT_FULL') {
          return reply.status(409).send({
            error: `As ${slot!.maxSlots} vaga(s) de ${application.role} já estão preenchidas. Aumente o número de vagas no evento antes de aprovar mais alguém.`,
          });
        }
        throw err;
      }
    } else {
      updated = await prisma.freelancerApplication.update({
        where: { id },
        data: { status },
      });
    }

    // Integração com sistema de acessos (fire-and-forget)
    if (status === 'approved') {
      handleAcessoGrant(id).catch(err => console.error(`[freelancers] Falha ao conceder acesso pra candidatura ${id}:`, err.message));
    } else if (status === 'rejected') {
      handleAcessoRevoke(id).catch(err => console.error(`[freelancers] Falha ao revogar acesso pra candidatura ${id}:`, err.message));
    }

    return { success: true, application: updated };
  });

  // Reenvio manual pra Acessos — cobre candidaturas já aprovadas que nunca foram enviadas
  // (ex.: mapeamento de serviço configurado DEPOIS da aprovação; o envio automático só
  // dispara uma vez, no momento da aprovação, então isso nunca se autocorrige sozinho).
  // Ao contrário do fire-and-forget automático, aqui a resposta é aguardada de propósito —
  // é uma ação manual do operador, que precisa saber na hora se funcionou ou não.
  // Recupera as vagas que o cancelamento do evento fechou (usa o retrato do AuditLog gravado no
  // cancelamento). O evento precisa já ter sido reaberto. `reassign: false` só reabre as vagas pra
  // novas candidaturas; `reassign: true` também religa as MESMAS pessoas que estavam aprovadas —
  // pulando quem já tem conflito de horário, está suspenso ou perdeu a vaga pra outra pessoa — e
  // avisa cada uma por WhatsApp (notify: false desliga). Devolve o que foi religado e o que ficou de fora.
  app.post('/events/:id/vagas/restore', { preHandler: [requireAuth, requireRole(['admin', 'event_owner', 'operator'])] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = z.object({ reassign: z.boolean().default(false), notify: z.boolean().default(true) }).parse(request.body ?? {});
    const user = (request as any).user;

    const ev = await prisma.event.findUnique({ where: { id }, select: { employerId: true } });
    if (!ev) return reply.status(404).send({ error: 'Evento não encontrado.' });
    if (user.role !== 'admin' && ev.employerId !== user.employerId) return reply.status(403).send({ error: 'Access denied' });

    const result = await restoreEventVagas(prisma, id, {
      reassign: body.reassign, notify: body.notify, userId: user.id || null,
      checkConflict: async (freelancerId, start, end, excludeId) => {
        const c = await findRestConflict(freelancerId, start, end, excludeId);
        return c ? { role: c.role, eventName: c.eventName } : null;
      },
    });
    if (result.error) return reply.status(result.status ?? 400).send({ error: result.error });

    // Acesso físico das pessoas religadas (fire-and-forget; só vale pra turnos nas próximas 48h)
    for (const r of result.reassigned) {
      syncFreelancerAcesso(r.freelancerId, null).catch(err => console.error(`[freelancers] Falha ao reenviar acesso de ${r.freelancerId}:`, err.message));
    }
    await (prisma as any).eventComment.create({
      data: {
        eventId: id, userId: user.id || null, isSystem: true,
        content: `Vagas de freelancer recuperadas por ${user.name || user.email}: ${result.reactivatedServices} vaga(s) reaberta(s)${body.reassign ? `, ${result.reassigned.length} freelancer(s) religado(s)${result.skipped.length ? `, ${result.skipped.length} não religado(s) (${result.skipped.map(s => `${s.name} — ${s.reason}`).join('; ')})` : ''}` : ''}.`,
      },
    }).catch(() => undefined);
    return { success: true, ...result };
  });

  app.post('/applications/:id/resend-access', { preHandler: [requireAuth, requireRole(['admin', 'event_owner', 'operator'])] }, async (request, reply) => {
    const { id } = request.params as { id: string };

    const application = await prisma.freelancerApplication.findUnique({ where: { id }, include: { event: true } });
    if (!application) return reply.status(404).send({ error: 'Candidatura não encontrada.' });
    if (application.status !== 'approved') {
      return reply.status(400).send({ error: 'Só é possível reenviar acesso para candidaturas aprovadas.' });
    }

    const result = await handleAcessoGrant(id);
    if (!result.attempted) {
      return reply.status(400).send({ error: result.reason });
    }
    if (result.status === 'error') {
      return reply.status(502).send({ error: `A Acessos rejeitou o envio: ${result.reason || 'erro desconhecido'}` });
    }
    return { success: true };
  });

  // --- Admin CRUD ---

  // List all freelancers (employer view)
  app.get('/freelancers', { preHandler: requireAuth }, async (request) => {
    const query = request.query as { search?: string; status?: string; page?: string; limit?: string };
    const page = Math.max(1, parseInt(query.page || '1'));
    const limit = Math.min(200, parseInt(query.limit || '20'));
    const skip = (page - 1) * limit;

    const where: any = {};
    if (query.status && query.status !== 'all') where.status = query.status;
    if (query.search) {
      const cpfSearch = query.search.replace(/\D/g, '');
      where.OR = [
        { name: { contains: query.search, mode: 'insensitive' } },
        { email: { contains: query.search, mode: 'insensitive' } },
        ...(cpfSearch ? [{ cpf: { contains: cpfSearch } }] : []),
        { phone: { contains: query.search } },
      ];
    }

    const [total, items] = await Promise.all([
      prisma.freelancer.count({ where }),
      (prisma as any).freelancer.findMany({
        where,
        orderBy: { name: 'asc' },
        skip,
        take: limit,
        select: {
          id: true, name: true, email: true, cpf: true, phone: true,
          birthDate: true, status: true, strikeCount: true, fotoBase64: true,
          createdAt: true, updatedAt: true,
          services: { include: { service: true } },
          _count: { select: { penalties: true, applications: { where: { status: 'approved' } } } },
        },
      }),
    ]);

    const totalActive = await prisma.freelancer.count({ where: { status: 'active' } });
    const totalSuspended = await prisma.freelancer.count({ where: { status: 'suspended' } });

    return { success: true, freelancers: items, total, page, limit, totalActive, totalSuspended };
  });

  // Get single freelancer
  app.get('/freelancers/:id', { preHandler: requireAuth }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const freelancer = await (prisma as any).freelancer.findUnique({
      where: { id },
      select: {
        ...FREELANCER_SAFE_SELECT,
        services: { include: { service: true } },
        penalties: { orderBy: { createdAt: 'desc' }, take: 10 },
        _count: { select: { applications: { where: { status: 'approved' } } } },
      },
    });
    if (!freelancer) return reply.status(404).send({ error: 'Freelancer não encontrado' });
    return { success: true, freelancer };
  });

  // Create freelancer (admin/employer)
  app.post('/freelancers', { preHandler: requireAuth }, async (request, reply) => {
    const { name, email, cpf, phone, birthDate, status } = request.body as {
      name: string; email: string; cpf: string; phone?: string;
      birthDate?: string; status?: string;
    };
    const cleanCpf = cpf.replace(/\D/g, '');
    const existing = await prisma.freelancer.findFirst({ where: { OR: [{ email }, { cpf: cleanCpf }] } });
    if (existing) return reply.status(400).send({ error: 'E-mail ou CPF já cadastrado' });

    const { fotoBase64 } = request.body as { fotoBase64?: string };
    const freelancer = await (prisma.freelancer.create as any)({
      data: {
        name, email, cpf: cleanCpf, phone: phone || null,
        birthDate: birthDate ? new Date(birthDate) : null,
        status: status || 'active',
        fotoBase64: fotoBase64 || null,
      },
      select: FREELANCER_SAFE_SELECT,
    });
    return reply.status(201).send({ success: true, freelancer });
  });

  // Update freelancer
  app.patch('/freelancers/:id', { preHandler: requireAuth }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const { name, email, cpf, phone, birthDate, status, fotoBase64 } = request.body as any;
    const data: any = {};
    if (name !== undefined) data.name = name;
    if (email !== undefined) data.email = email;
    if (cpf !== undefined) data.cpf = cpf.replace(/\D/g, '');
    if (phone !== undefined) data.phone = phone;
    if (birthDate !== undefined) data.birthDate = birthDate ? new Date(birthDate) : null;
    if (status !== undefined) data.status = status;
    if (fotoBase64 !== undefined) data.fotoBase64 = fotoBase64 || null;
    const freelancer = await prisma.freelancer.update({ where: { id }, data, select: FREELANCER_SAFE_SELECT });
    return { success: true, freelancer };
  });

  // Delete freelancer
  app.delete('/freelancers/:id', { preHandler: requireAuth }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const f = await prisma.freelancer.findUnique({ where: { id } });
    if (!f) return reply.status(404).send({ error: 'Freelancer não encontrado' });
    await prisma.freelancer.delete({ where: { id } });
    return { success: true };
  });

  // Apply penalty to freelancer
  app.post('/freelancers/:id/penalties', { 
    preHandler: [requireAuth, requireRole(['admin', 'event_owner'])] 
  }, async (request, reply) => {
    const { id: freelancerId } = request.params as { id: string };
    const data = penaltySchema.parse(request.body);
    const user = (request as any).user;

    const freelancer = await prisma.freelancer.findUnique({
      where: { id: freelancerId },
    });

    if (!freelancer) {
      return reply.status(404).send({ error: 'Freelancer not found' });
    }

    const penalty = await prisma.freelancerPenalty.create({
      data: {
        freelancerId,
        eventId: data.eventId,
        reason: data.reason,
        severity: data.severity,
        appliedByUserId: user.id,
      },
    });

    // Update strike count
    let strikeIncrement = 0;
    if (data.severity === 'grave') strikeIncrement = 1;
    if (data.severity === 'medium') strikeIncrement = 0.5;

    const newStrikeCount = freelancer.strikeCount + strikeIncrement;
    const newStatus = newStrikeCount >= 3 ? 'suspended' : freelancer.status;

    await prisma.freelancer.update({
      where: { id: freelancerId },
      data: {
        strikeCount: newStrikeCount,
        status: newStatus,
      },
    });

    return reply.status(201).send({ success: true, penalty });
  });
}

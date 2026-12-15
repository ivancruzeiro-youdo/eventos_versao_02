import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import bcrypt from 'bcryptjs';
import { randomInt, createHash, timingSafeEqual } from 'crypto';
import { prisma } from '../server.js';
import { kvDel, kvGetJson, kvSetJson } from '../lib/redis.js';
import { uploadBufferToS3 } from '../lib/s3.js';
import { getFloorPlanUrl } from './layout.js';
import { loadEventRules } from '../lib/event-rules.js';
import {
  cpfValid, isAnswered, maskPhone, onlyDigits, sendAccessCode, supplierEventName, supplierQuestionsForEvent,
} from '../lib/supplier-portal.js';

// Portal do fornecedor — sessão própria (cookie httpOnly `supplier_token`, papel 'supplier'),
// separada do cookie `token` da equipe/freelancer. O JWT carrega só o CPF: tudo que o fornecedor
// vê vem dos vínculos EventProfessional de pessoas com esse CPF.

const COOKIE = 'supplier_token';
const SESSION_DAYS = 7;
const CODE_TTL_S = 10 * 60;
const CODE_MAX_ATTEMPTS = 5;
const CODE_RESEND_S = 60;
const PHOTO_MAX_BYTES = 3 * 1024 * 1024;

const sha = (v: string) => createHash('sha256').update(v).digest('hex');
const codeKey = (cpf: string) => `supplier-otp:${sha(cpf)}`;
const resendKey = (cpf: string) => `supplier-otp-sent:${sha(cpf)}`;

// Status em que o evento aparece pro fornecedor.
const VISIBLE_STATUSES = ['draft', 'confirmed', 'in_progress', 'completed', 'encerrado'];

const cpfSchema = z.string().transform(onlyDigits).refine(cpfValid, 'CPF inválido.');

interface SupplierSession { cpf: string }

function setSession(app: FastifyInstance, reply: FastifyReply, cpf: string) {
  // sub não-uuid de propósito: se alguém puser este JWT no cookie `token` da equipe, o
  // requireAuth procura um User com esse id, não acha e devolve 401.
  const token = app.jwt.sign({ sub: `supplier:${cpf}`, cpf, role: 'supplier' }, { expiresIn: `${SESSION_DAYS}d` });
  reply.setCookie(COOKIE, token, {
    path: '/',
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    maxAge: SESSION_DAYS * 24 * 60 * 60,
  });
}

async function requireSupplier(request: FastifyRequest, reply: FastifyReply) {
  const token = (request.cookies as any)?.[COOKIE];
  if (!token) return reply.status(401).send({ error: 'Faça login para continuar.' });
  try {
    const payload = request.server.jwt.verify(token) as { cpf?: string; role?: string };
    if (payload.role !== 'supplier' || !payload.cpf) throw new Error('papel inválido');
    (request as any).supplier = { cpf: payload.cpf } as SupplierSession;
  } catch {
    reply.clearCookie(COOKIE, { path: '/' });
    return reply.status(401).send({ error: 'Sessão expirada. Entre novamente.' });
  }
}

const sessionOf = (request: FastifyRequest) => (request as any).supplier as SupplierSession;

// Vínculos (como responsável ou membro) de quem tem este CPF.
async function linksOf(cpf: string, eventId?: string) {
  return (prisma as any).eventProfessional.findMany({
    where: { person: { cpf }, ...(eventId ? { eventId } : {}) },
    include: { person: { select: { id: true, name: true, whatsapp: true, photoUrl: true, faceConsentAt: true } } },
    orderBy: { createdAt: 'asc' },
  });
}

// O vínculo de quem está logado neste evento — responsável tem prioridade sobre membro.
async function myLinkInEvent(cpf: string, eventId: string) {
  const links = await linksOf(cpf, eventId);
  return links.find((l: any) => !l.responsibleId) ?? links[0] ?? null;
}

async function loadEventFor(cpf: string, eventId: string, reply: FastifyReply) {
  const link = await myLinkInEvent(cpf, eventId);
  if (!link) { reply.status(404).send({ error: 'Evento não encontrado.' }); return null; }
  const event = await prisma.event.findUnique({ where: { id: eventId }, select: { id: true, status: true } });
  if (!event || !VISIBLE_STATUSES.includes(event.status)) { reply.status(404).send({ error: 'Evento não disponível.' }); return null; }
  return { link, event };
}

async function hasAnyLink(cpf: string): Promise<boolean> {
  const n = await (prisma as any).eventProfessional.count({ where: { person: { cpf }, event: { status: { in: VISIBLE_STATUSES } } } });
  return n > 0;
}

// WhatsApp pra mandar o código: o do vínculo mais recente que tenha número.
async function phoneFor(cpf: string): Promise<string | null> {
  const people = await (prisma as any).person.findMany({
    where: { cpf, whatsapp: { not: null }, professionalLinks: { some: {} } },
    select: { whatsapp: true, updatedAt: true },
    orderBy: { updatedAt: 'desc' },
  });
  return people.find((p: any) => onlyDigits(p.whatsapp).length >= 10)?.whatsapp ?? null;
}

export async function supplierPortalRoutes(app: FastifyInstance) {
  // ── Autenticação ────────────────────────────────────────────────────────────

  app.post('/fornecedor/auth/login', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (request, reply) => {
    const parsed = z.object({ cpf: cpfSchema, password: z.string().min(1) }).safeParse(request.body);
    if (!parsed.success) return reply.status(400).send({ error: 'Informe CPF e senha válidos.' });
    const { cpf, password } = parsed.data;

    const cred = await (prisma as any).supplierCredential.findUnique({ where: { cpf } });
    const ok = cred ? await bcrypt.compare(password, cred.passwordHash) : false;
    if (!ok) return reply.status(401).send({ error: 'CPF ou senha incorretos. Se ainda não criou senha, entre com o código pelo WhatsApp.' });
    if (!(await hasAnyLink(cpf))) return reply.status(403).send({ error: 'Você não tem eventos vinculados no momento.' });

    await (prisma as any).supplierCredential.update({ where: { cpf }, data: { lastLoginAt: new Date() } });
    setSession(app, reply, cpf);
    return { success: true };
  });

  // Envia o código de 6 dígitos pro WhatsApp cadastrado. Resposta genérica quando o CPF não tem
  // vínculo, pra não confirmar quem está cadastrado.
  app.post('/fornecedor/auth/code', { config: { rateLimit: { max: 5, timeWindow: '10 minutes' } } }, async (request, reply) => {
    const parsed = z.object({ cpf: cpfSchema }).safeParse(request.body);
    if (!parsed.success) return reply.status(400).send({ error: 'CPF inválido.' });
    const { cpf } = parsed.data;
    const generic = { success: true, sent: false, message: 'Se este CPF estiver vinculado a algum evento, enviamos um código para o WhatsApp cadastrado.' };

    if (await kvGetJson(resendKey(cpf))) {
      return reply.status(429).send({ error: 'Aguarde 1 minuto para pedir um novo código.' });
    }
    if (!(await hasAnyLink(cpf))) return generic;
    const phone = await phoneFor(cpf);
    if (!phone) return reply.status(400).send({ error: 'Não há WhatsApp cadastrado para este CPF. Peça à equipe YouDO para atualizar seu cadastro.' });

    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    await kvSetJson(codeKey(cpf), { hash: sha(`${cpf}:${code}`), attempts: 0 }, CODE_TTL_S);
    await kvSetJson(resendKey(cpf), 1, CODE_RESEND_S);
    const sent = await sendAccessCode(phone, code);
    if (!sent) {
      await kvDel(codeKey(cpf));
      await kvDel(resendKey(cpf));
      return reply.status(502).send({ error: 'Não foi possível enviar o código agora. Tente novamente em instantes.' });
    }
    return { success: true, sent: true, maskedPhone: maskPhone(phone) };
  });

  app.post('/fornecedor/auth/verify', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (request, reply) => {
    const parsed = z.object({ cpf: cpfSchema, code: z.string().transform(onlyDigits) }).safeParse(request.body);
    if (!parsed.success) return reply.status(400).send({ error: 'Dados inválidos.' });
    const { cpf, code } = parsed.data;

    const stored = await kvGetJson<{ hash: string; attempts: number }>(codeKey(cpf));
    if (!stored) return reply.status(400).send({ error: 'Código expirado ou inexistente. Peça um novo.' });
    const a = Buffer.from(stored.value.hash, 'hex');
    const b = Buffer.from(sha(`${cpf}:${code}`), 'hex');
    if (code.length !== 6 || !timingSafeEqual(a, b)) {
      const attempts = stored.value.attempts + 1;
      if (attempts >= CODE_MAX_ATTEMPTS) {
        await kvDel(codeKey(cpf));
        return reply.status(400).send({ error: 'Muitas tentativas. Peça um novo código.' });
      }
      await kvSetJson(codeKey(cpf), { ...stored.value, attempts }, stored.ttlSeconds);
      return reply.status(400).send({ error: `Código incorreto. Restam ${CODE_MAX_ATTEMPTS - attempts} tentativa(s).` });
    }
    await kvDel(codeKey(cpf));
    if (!(await hasAnyLink(cpf))) return reply.status(403).send({ error: 'Você não tem eventos vinculados no momento.' });

    const cred = await (prisma as any).supplierCredential.findUnique({ where: { cpf }, select: { id: true } });
    if (cred) await (prisma as any).supplierCredential.update({ where: { cpf }, data: { lastLoginAt: new Date() } });
    setSession(app, reply, cpf);
    return { success: true, hasPassword: !!cred };
  });

  app.post('/fornecedor/auth/password', { preHandler: requireSupplier }, async (request, reply) => {
    const parsed = z.object({ password: z.string().min(6, 'A senha precisa ter ao menos 6 caracteres.').max(100) }).safeParse(request.body);
    if (!parsed.success) return reply.status(400).send({ error: parsed.error.issues[0]?.message ?? 'Senha inválida.' });
    const { cpf } = sessionOf(request);
    const passwordHash = await bcrypt.hash(parsed.data.password, 10);
    await (prisma as any).supplierCredential.upsert({ where: { cpf }, create: { cpf, passwordHash }, update: { passwordHash } });
    return { success: true };
  });

  app.post('/fornecedor/auth/logout', async (_request, reply) => {
    reply.clearCookie(COOKIE, { path: '/' });
    return { success: true };
  });

  app.get('/fornecedor/me', { preHandler: requireSupplier }, async (request) => {
    const { cpf } = sessionOf(request);
    const [links, cred] = await Promise.all([
      linksOf(cpf),
      (prisma as any).supplierCredential.findUnique({ where: { cpf }, select: { id: true } }),
    ]);
    const person = links[links.length - 1]?.person ?? null;
    return { success: true, me: { cpf, name: person?.name ?? '', personId: person?.id ?? null, hasPhoto: !!person?.photoUrl, hasPassword: !!cred } };
  });

  // ── Eventos ─────────────────────────────────────────────────────────────────

  app.get('/fornecedor/events', { preHandler: requireSupplier }, async (request) => {
    const { cpf } = sessionOf(request);
    const since = new Date(Date.now() - 30 * 86_400_000);
    const links = await (prisma as any).eventProfessional.findMany({
      where: {
        person: { cpf },
        event: { status: { in: VISIBLE_STATUSES }, OR: [{ startAt: null }, { startAt: { gte: since } }] },
      },
      include: {
        event: { select: { id: true, publicName: true, status: true, startAt: true, setupAt: true, teardownAt: true, venues: { select: { venue: { select: { name: true } } } } } },
        team: { select: { id: true } },
      },
    });

    // Um evento por linha (se a pessoa tiver dois vínculos no mesmo evento, vale o de responsável).
    const byEvent = new Map<string, any>();
    for (const l of links) {
      const cur = byEvent.get(l.eventId);
      if (!cur || (cur.responsibleId && !l.responsibleId)) byEvent.set(l.eventId, l);
    }
    const now = Date.now();
    const events = [...byEvent.values()].map((l: any) => ({
      id: l.event.id,
      name: supplierEventName(l.event),
      status: l.event.status,
      startAt: l.event.startAt,
      setupAt: l.event.setupAt,
      teardownAt: l.event.teardownAt,
      venues: l.event.venues.map((v: any) => v.venue.name),
      role: l.role,
      companyName: l.companyName,
      isResponsible: !l.responsibleId,
      rulesAccepted: !!l.rulesAcceptedAt,
      checklistSubmitted: !!l.checklistSubmittedAt,
      teamCount: l.team.length,
      past: l.event.startAt ? new Date(l.event.startAt).getTime() < now - 12 * 3600_000 : false,
    }));
    events.sort((a, b) => (a.past === b.past ? (new Date(a.startAt ?? 0).getTime() - new Date(b.startAt ?? 0).getTime()) * (a.past ? -1 : 1) : a.past ? 1 : -1));
    return { success: true, events };
  });

  app.get('/fornecedor/events/:eventId', { preHandler: requireSupplier }, async (request, reply) => {
    const { eventId } = request.params as { eventId: string };
    const ctx = await loadEventFor(sessionOf(request).cpf, eventId, reply);
    if (!ctx) return;

    const event: any = await prisma.event.findUnique({
      where: { id: eventId },
      select: {
        id: true, publicName: true, status: true, setupAt: true, startAt: true, teardownAt: true, checkoutAt: true,
        venues: { select: { venue: { select: { id: true, name: true, address: true, city: true, state: true } } } },
      },
    });
    const responsibleId = ctx.link.responsibleId ?? ctx.link.id;
    const [teamCount, questions, answersCount] = await Promise.all([
      (prisma as any).eventProfessional.count({ where: { responsibleId } }),
      supplierQuestionsForEvent(eventId),
      (prisma as any).eventSupplierAnswer.count({ where: { professionalId: responsibleId } }),
    ]);

    return {
      success: true,
      event: {
        id: event.id,
        name: supplierEventName(event),
        status: event.status,
        setupAt: event.setupAt,
        startAt: event.startAt,
        teardownAt: event.teardownAt,
        checkoutAt: event.checkoutAt,
        venues: event.venues.map((v: any) => {
          const full = [v.venue.address, v.venue.city, v.venue.state].filter(Boolean).join(', ');
          return { id: v.venue.id, name: v.venue.name, address: full || null, mapsUrl: full ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(full)}` : null };
        }),
      },
      me: {
        professionalId: ctx.link.id,
        role: ctx.link.role,
        companyName: ctx.link.companyName,
        isResponsible: !ctx.link.responsibleId,
        rulesAcceptedAt: ctx.link.rulesAcceptedAt,
        checklistSubmittedAt: ctx.link.responsibleId ? null : ctx.link.checklistSubmittedAt,
        hasPhoto: !!ctx.link.person.photoUrl,
        personId: ctx.link.person.id,
      },
      summary: { teamCount, questionCount: questions.length, answeredCount: answersCount },
    };
  });

  app.get('/fornecedor/events/:eventId/schedule', { preHandler: requireSupplier }, async (request, reply) => {
    const { eventId } = request.params as { eventId: string };
    const ctx = await loadEventFor(sessionOf(request).cpf, eventId, reply);
    if (!ctx) return;
    const schedules = await (prisma as any).eventSchedule.findMany({
      where: { eventId, visibleToSuppliers: true },
      select: { id: true, name: true, startAt: true, endAt: true, description: true },
      orderBy: { startAt: 'asc' },
    });
    return { success: true, schedules };
  });

  // Layout: só os layouts finalizados pela equipe (isLocked) ou feitos pelo cliente — os mesmos
  // que o cliente enxerga como definitivos. Somente leitura.
  app.get('/fornecedor/events/:eventId/layout', { preHandler: requireSupplier }, async (request, reply) => {
    const { eventId } = request.params as { eventId: string };
    const ctx = await loadEventFor(sessionOf(request).cpf, eventId, reply);
    if (!ctx) return;

    const [eventVenues, layouts, cfgRow] = await Promise.all([
      prisma.eventVenue.findMany({
        where: { eventId },
        include: { venue: { select: { id: true, name: true, floorPlanS3Key: true, floorPlanWidthMeters: true, floorPlanHeightMeters: true } as any } },
        orderBy: { id: 'asc' },
      }),
      (prisma as any).eventLayout.findMany({
        where: { eventId, OR: [{ isLocked: true }, { createdByClient: true }] },
        select: { id: true, venueId: true, name: true, elements: true },
        orderBy: { createdAt: 'asc' },
      }),
      (prisma as any).eventLayoutConfig.findUnique({ where: { id: 'default' } }),
    ]);

    const venues = await Promise.all((eventVenues as any[]).map(async (ev) => ({
      venueId: ev.venueId,
      venueName: ev.venue?.name ?? '',
      floorPlanUrl: ev.venue?.floorPlanS3Key ? await getFloorPlanUrl(ev.venue.floorPlanS3Key) : null,
      floorPlanWidthMeters: ev.venue?.floorPlanWidthMeters ?? null,
      floorPlanHeightMeters: ev.venue?.floorPlanHeightMeters ?? null,
    })));
    const elements = await Promise.all(((cfgRow?.config?.elements ?? []) as any[]).map(async (el) => ({
      type: el.type, label: el.label, widthMeters: el.widthMeters, heightMeters: el.heightMeters,
      ...(el.iconS3Key ? { iconUrl: await getFloorPlanUrl(el.iconS3Key) } : {}),
    })));
    return { success: true, venues, layouts, elements };
  });

  app.get('/fornecedor/events/:eventId/rules', { preHandler: requireSupplier }, async (request, reply) => {
    const { eventId } = request.params as { eventId: string };
    const ctx = await loadEventFor(sessionOf(request).cpf, eventId, reply);
    if (!ctx) return;
    const rules = await loadEventRules(eventId);
    return { success: true, rules, acceptedAt: ctx.link.rulesAcceptedAt ?? null };
  });

  app.post('/fornecedor/events/:eventId/rules/accept', { preHandler: requireSupplier }, async (request, reply) => {
    const { eventId } = request.params as { eventId: string };
    const ctx = await loadEventFor(sessionOf(request).cpf, eventId, reply);
    if (!ctx) return;
    const rules = await loadEventRules(eventId);
    const ip = (request.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() ?? request.ip ?? null;
    const now = new Date();
    await (prisma as any).eventProfessional.update({
      where: { id: ctx.link.id },
      data: { rulesAcceptedAt: now, rulesAccepted: { ip, userAgent: request.headers['user-agent'] ?? null, rules } },
    });
    return { success: true, acceptedAt: now };
  });

  // ── Checklist (só o responsável responde) ───────────────────────────────────

  app.get('/fornecedor/events/:eventId/checklist', { preHandler: requireSupplier }, async (request, reply) => {
    const { eventId } = request.params as { eventId: string };
    const ctx = await loadEventFor(sessionOf(request).cpf, eventId, reply);
    if (!ctx) return;
    const responsibleId = ctx.link.responsibleId ?? ctx.link.id;
    const [questions, answers, responsible] = await Promise.all([
      supplierQuestionsForEvent(eventId),
      (prisma as any).eventSupplierAnswer.findMany({ where: { professionalId: responsibleId }, select: { questionId: true, answer: true } }),
      (prisma as any).eventProfessional.findUnique({ where: { id: responsibleId }, select: { checklistSubmittedAt: true } }),
    ]);
    return {
      success: true,
      canEdit: !ctx.link.responsibleId,
      submittedAt: responsible?.checklistSubmittedAt ?? null,
      questions,
      answers: Object.fromEntries(answers.map((a: any) => [a.questionId, a.answer])),
    };
  });

  app.put('/fornecedor/events/:eventId/checklist', { preHandler: requireSupplier }, async (request, reply) => {
    const { eventId } = request.params as { eventId: string };
    const ctx = await loadEventFor(sessionOf(request).cpf, eventId, reply);
    if (!ctx) return;
    if (ctx.link.responsibleId) return reply.status(403).send({ error: 'Só o responsável pelo fornecedor responde o checklist.' });

    const parsed = z.object({ answers: z.record(z.any()), submit: z.boolean().optional() }).safeParse(request.body);
    if (!parsed.success) return reply.status(400).send({ error: 'Dados inválidos.' });
    const { answers, submit } = parsed.data;

    const questions = await supplierQuestionsForEvent(eventId);
    const valid = new Map<string, any>(questions.map((q: any) => [q.id, q]));
    const toSave = Object.entries(answers).filter(([qid]) => valid.has(qid));

    if (submit) {
      const merged = new Map<string, unknown>(
        ((await (prisma as any).eventSupplierAnswer.findMany({ where: { professionalId: ctx.link.id }, select: { questionId: true, answer: true } })) as any[])
          .map((a) => [a.questionId, a.answer]),
      );
      for (const [qid, ans] of toSave) merged.set(qid, ans);
      const missing = questions.filter((q: any) => q.required && !isAnswered(merged.get(q.id)));
      if (missing.length) return reply.status(400).send({ error: `Responda as perguntas obrigatórias: ${missing.map((q: any) => q.text).join('; ')}` });
    }

    await prisma.$transaction(toSave.map(([questionId, answer]) =>
      (prisma as any).eventSupplierAnswer.upsert({
        where: { professionalId_questionId: { professionalId: ctx.link.id, questionId } },
        create: { professionalId: ctx.link.id, questionId, answer: answer ?? null },
        update: { answer: answer ?? null },
      }),
    ));
    if (submit) {
      await (prisma as any).eventProfessional.update({ where: { id: ctx.link.id }, data: { checklistSubmittedAt: new Date() } });
    }
    return { success: true, saved: toSave.length, submitted: !!submit };
  });

  // ── Equipe (só o responsável cadastra) ──────────────────────────────────────

  app.get('/fornecedor/events/:eventId/team', { preHandler: requireSupplier }, async (request, reply) => {
    const { eventId } = request.params as { eventId: string };
    const ctx = await loadEventFor(sessionOf(request).cpf, eventId, reply);
    if (!ctx) return;
    const responsibleId = ctx.link.responsibleId ?? ctx.link.id;
    const rows = await (prisma as any).eventProfessional.findMany({
      where: { OR: [{ id: responsibleId }, { responsibleId }] },
      include: { person: { select: { id: true, name: true, cpf: true, whatsapp: true, photoUrl: true, faceConsentAt: true } } },
      orderBy: { createdAt: 'asc' },
    });
    const canEdit = !ctx.link.responsibleId;
    return {
      success: true,
      canEdit,
      team: rows.map((r: any) => ({
        id: r.id,
        personId: r.person.id,
        name: r.person.name,
        cpf: canEdit || r.person.id === ctx.link.person.id ? r.person.cpf : null,
        whatsapp: canEdit ? r.person.whatsapp : null,
        role: r.role,
        isResponsible: !r.responsibleId,
        isMe: r.person.id === ctx.link.person.id,
        hasPhoto: !!r.person.photoUrl,
        checkedInAt: r.checkedInAt,
      })),
    };
  });

  app.post('/fornecedor/events/:eventId/team', { preHandler: requireSupplier }, async (request, reply) => {
    const { eventId } = request.params as { eventId: string };
    const ctx = await loadEventFor(sessionOf(request).cpf, eventId, reply);
    if (!ctx) return;
    if (ctx.link.responsibleId) return reply.status(403).send({ error: 'Só o responsável cadastra a equipe.' });

    const parsed = z.object({
      name: z.string().trim().min(5, 'Informe o nome completo.').max(120),
      cpf: cpfSchema,
      whatsapp: z.string().optional().nullable(),
      role: z.string().trim().max(60).optional().nullable(),
    }).safeParse(request.body);
    if (!parsed.success) return reply.status(400).send({ error: parsed.error.issues[0]?.message ?? 'Dados inválidos.' });
    const data = parsed.data;
    if (!data.name.includes(' ')) return reply.status(400).send({ error: 'Informe o nome completo (nome e sobrenome).' });

    const event = await prisma.event.findUnique({ where: { id: eventId }, select: { employerId: true } });
    if (!event) return reply.status(404).send({ error: 'Evento não encontrado.' });

    // Reaproveita o cadastro por CPF (mesma pessoa em vários eventos/fornecedores).
    let person = await (prisma as any).person.findFirst({ where: { employerId: event.employerId, cpf: data.cpf } });
    if (!person) {
      person = await (prisma as any).person.create({
        data: { employerId: event.employerId, name: data.name, cpf: data.cpf, whatsapp: onlyDigits(data.whatsapp) || null },
      });
    } else if (!person.whatsapp && onlyDigits(data.whatsapp)) {
      person = await (prisma as any).person.update({ where: { id: person.id }, data: { whatsapp: onlyDigits(data.whatsapp) } });
    }

    const existing = await (prisma as any).eventProfessional.findUnique({ where: { eventId_personId: { eventId, personId: person.id } } });
    if (existing) return reply.status(409).send({ error: 'Esta pessoa já está cadastrada neste evento.' });

    const member = await (prisma as any).eventProfessional.create({
      data: {
        eventId, personId: person.id, responsibleId: ctx.link.id, addedBy: 'supplier',
        role: data.role?.trim() || ctx.link.role, companyName: ctx.link.companyName,
      },
    });
    return reply.status(201).send({ success: true, member: { id: member.id, personId: person.id, name: person.name, hasPhoto: !!person.photoUrl } });
  });

  app.delete('/fornecedor/events/:eventId/team/:memberId', { preHandler: requireSupplier }, async (request, reply) => {
    const { eventId, memberId } = request.params as { eventId: string; memberId: string };
    const ctx = await loadEventFor(sessionOf(request).cpf, eventId, reply);
    if (!ctx) return;
    if (ctx.link.responsibleId) return reply.status(403).send({ error: 'Só o responsável altera a equipe.' });
    const member = await (prisma as any).eventProfessional.findUnique({ where: { id: memberId } });
    if (!member || member.responsibleId !== ctx.link.id) return reply.status(404).send({ error: 'Membro não encontrado.' });
    if (member.checkedInAt) return reply.status(400).send({ error: 'Esta pessoa já fez check-in no evento e não pode ser removida.' });
    await (prisma as any).eventProfessional.delete({ where: { id: memberId } });
    return { success: true };
  });

  // ── Foto facial (a própria ou de alguém da sua equipe) ──────────────────────

  app.post('/fornecedor/people/:personId/photo', { preHandler: requireSupplier, bodyLimit: 6 * 1024 * 1024 }, async (request, reply) => {
    const { personId } = request.params as { personId: string };
    const { cpf } = sessionOf(request);
    const parsed = z.object({ imageBase64: z.string().min(100), consent: z.literal(true) }).safeParse(request.body);
    if (!parsed.success) return reply.status(400).send({ error: 'Envie a foto e confirme o consentimento para uso no controle de acesso.' });

    // Pode: a própria pessoa (mesmo CPF) ou membro de uma equipe da qual quem está logado é responsável.
    const target = await (prisma as any).person.findUnique({ where: { id: personId }, select: { id: true, cpf: true, photoUrl: true } });
    if (!target) return reply.status(404).send({ error: 'Pessoa não encontrada.' });
    let allowed = target.cpf === cpf;
    if (!allowed) {
      allowed = (await (prisma as any).eventProfessional.count({
        where: { personId, responsible: { responsibleId: null, person: { cpf } } },
      })) > 0;
    }
    if (!allowed) return reply.status(403).send({ error: 'Sem permissão para alterar a foto desta pessoa.' });
    // O cadastro da pessoa é compartilhado entre eventos: o responsável cadastra a foto de quem ainda
    // não tem, mas trocar uma foto existente só a própria pessoa (entrando no portal com o CPF dela).
    if (target.cpf !== cpf && target.photoUrl) {
      return reply.status(403).send({ error: 'Esta pessoa já tem foto cadastrada. Para trocar, ela mesma deve entrar no portal com o CPF dela.' });
    }

    const m = parsed.data.imageBase64.match(/^data:(image\/(jpeg|png|webp));base64,(.+)$/);
    if (!m) return reply.status(400).send({ error: 'Formato de imagem inválido (use JPG, PNG ou WEBP).' });
    const buffer = Buffer.from(m[3], 'base64');
    if (buffer.length > PHOTO_MAX_BYTES) return reply.status(400).send({ error: 'Foto muito grande (máx. 3MB).' });

    const s3Key = `people/${personId}/photo`;
    try {
      await uploadBufferToS3(s3Key, buffer, m[1]);
    } catch {
      return reply.status(502).send({ error: 'Erro ao salvar a foto. Tente novamente.' });
    }
    await (prisma as any).person.update({ where: { id: personId }, data: { photoUrl: s3Key, faceConsentAt: new Date() } });
    return { success: true };
  });
}

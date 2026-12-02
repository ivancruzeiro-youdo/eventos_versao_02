import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../server.js';
import { requireAuth } from '../middleware/auth.js';
import { randomUUID } from 'crypto';
import { registrarCheckoutsUserp, type CheckoutResult } from '../services/userp-checkin.js';

const CHECKOUT_WAIT_MS = 25_000;
import { computeClosureBilling } from '../lib/closure-billing.js';
import { chargeLines, summarizeChargeResponses } from '../lib/closure-charges.js';

const closureSchema = z.object({
  itensQuebrados: z.string().optional(),
  situacoesReportadas: z.string().optional(),
  abExcessQty: z.number().min(0).optional(),
  abExcessUnitValue: z.number().min(0).optional(),
  // Itens avulsos a cobrar (quebrados/danificados, taxas extra) — descrição + valor
  // unitário + quantidade; o subtotal de cada um é calculado, nunca recebido do cliente.
  charges: z
    .array(
      z.object({
        description: z.string().min(1),
        unitValue: z.number().min(0),
        quantity: z.number().min(0.01),
      }),
    )
    .optional(),
  // Cobranças propostas que o operador retirou na confirmação — motivo obrigatório. Só visão interna.
  removedCharges: z
    .array(
      z.object({
        kind: z.enum(['ab_excess', 'item']),
        description: z.string().min(1),
        unitValue: z.number().min(0),
        quantity: z.number().min(0),
        reason: z.string().trim().min(5, 'Informe o motivo de retirar a cobrança (mínimo 5 caracteres).'),
      }),
    )
    .optional(),
  // attachments sent as array of base64 objects
  attachments: z
    .array(
      z.object({
        filename: z.string(),
        mimeType: z.string(),
        sizeBytes: z.number().int().positive(),
        dataBase64: z.string(),
      }),
    )
    .optional(),
});

const chargeResponseSchema = z.object({
  respondentName: z.string().trim().max(120).optional(),
  responses: z
    .array(
      z.object({
        key: z.string().min(1),
        status: z.enum(['accepted', 'contested']),
        note: z.string().trim().max(1000).optional(),
      }),
    )
    .min(1),
});

const npsSubmitSchema = z.object({
  score: z.number().int().min(0).max(10),
  comentario: z.string().optional(),
  respondenteName: z.string().optional(),
  imagemBase64: z.string().optional(),
});

// Visão pública (cliente) das cobranças do encerramento — nunca inclui cobranças retiradas (interno).
function publicBilling(closure: any) {
  const lines = chargeLines(closure);
  const responses = closure.chargeResponses ?? [];
  const summary = summarizeChargeResponses(lines, responses);
  return {
    lines,
    total: summary.total,
    observation: closure.itensQuebrados?.trim() || null,
    responded: responses.length > 0,
    responses: responses.map((r: any) => ({ key: r.chargeKey, status: r.status, note: r.note })),
  };
}

export async function closureRoutes(app: FastifyInstance) {
  // POST /events/:id/encerrar — create closure record, set status encerrado, generate NPS token
  app.post('/events/:id/encerrar', { preHandler: requireAuth }, async (request, reply) => {
    const { id: eventId } = request.params as { id: string };
    const user = (request as any).user;

    if (!['admin', 'event_owner', 'operator'].includes(user.role)) {
      return reply.status(403).send({ error: 'Sem permissão' });
    }

    const event = await prisma.event.findUnique({
      where: { id: eventId },
      include: { closure: true },
    });

    if (!event) return reply.status(404).send({ error: 'Evento não encontrado' });
    if (event.closure) return reply.status(400).send({ error: 'Evento já encerrado' });

    const body = closureSchema.parse(request.body);
    const npsToken = randomUUID();

    // Snapshot A&B contracted quantity vs. actual check-ins, for excedente billing.
    // Só itens com unit "Pessoa" contam pro "contratado" — um item medido em "Unidade"
    // (ex.: barril de chopp) ou "Litro"/"Período" não escala com o número de convidados,
    // então sua quantity não representa headcount (um barril de chopp com quantity=50 não
    // significa "contratado pra 50 pessoas").
    const [abItems, guests] = await Promise.all([
      (prisma as any).eventItem.findMany({ where: { eventId, category: 'ab' }, select: { quantity: true, unit: true } }),
      prisma.guest.findMany({ where: { eventId }, select: { status: true } }),
    ]);
    const abPersonItems = abItems.filter((i: any) => i.unit === 'Pessoa');
    const abContractedQty = abPersonItems.length > 0 ? Math.max(...abPersonItems.map((i: any) => i.quantity)) : null;
    const abCheckedInCount = guests.filter((g) => g.status === 'checked_in').length;

    const closure = await (prisma as any).eventClosure.create({
      data: {
        eventId,
        itensQuebrados: body.itensQuebrados ?? null,
        situacoesReportadas: body.situacoesReportadas ?? null,
        abContractedQty,
        abCheckedInCount,
        abExcessQty: body.abExcessQty ?? null,
        abExcessUnitValue: body.abExcessUnitValue ?? null,
        attachments: body.attachments?.length
          ? {
              create: body.attachments.map((a) => ({
                filename: a.filename,
                mimeType: a.mimeType,
                sizeBytes: a.sizeBytes,
                dataBase64: a.dataBase64,
              })),
            }
          : undefined,
        charges: body.charges?.length
          ? { create: body.charges.map((c) => ({ description: c.description, unitValue: c.unitValue, quantity: c.quantity })) }
          : undefined,
        removedCharges: body.removedCharges?.length
          ? {
              create: body.removedCharges.map((c) => ({
                kind: c.kind, description: c.description, unitValue: c.unitValue, quantity: c.quantity,
                reason: c.reason.trim(), removedById: user.id ?? null, removedByName: user.name || user.email || null,
              })),
            }
          : undefined,
        npsOrganizador: {
          create: {
            eventId,
            token: npsToken,
          },
        },
      },
      include: {
        attachments: true,
        charges: true,
        npsOrganizador: true,
      },
    });

    await prisma.event.update({
      where: { id: eventId },
      data: { status: 'encerrado' as any },
    });

    // Cobranças retiradas ficam registradas para a visão interna: trilha de auditoria + comentário
    // de sistema no histórico do evento (quem retirou, o que era e o motivo).
    if (body.removedCharges?.length) {
      try {
        const fmt = (v: number) => v.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        const who = user.name || user.email || 'usuário';
        const linhas = body.removedCharges.map((c) =>
          `• ${c.description}: ${c.quantity} x R$ ${fmt(c.unitValue)} = R$ ${fmt(c.quantity * c.unitValue)} — motivo: ${c.reason.trim()}`);
        await prisma.auditLog.create({
          data: {
            userId: user.id ?? null, action: 'closure_charges_removed', entityType: 'Event', entityId: eventId,
            after: { removed: body.removedCharges.map((c) => ({ ...c, reason: c.reason.trim() })) } as any,
          },
        });
        await prisma.eventComment.create({
          data: {
            eventId, userId: null, isSystem: true,
            content: `Encerramento — ${who} retirou ${body.removedCharges.length} cobrança(s) ao cliente:\n${linhas.join('\n')}`,
          },
        });
      } catch (err: any) {
        console.error(`[closure] evento ${eventId}: falha ao registrar cobranças retiradas: ${err.message}`);
      }
    }

    // Registra o check-out de espaço na Userp ao encerrar. O encerramento em si NUNCA depende
    // disso (o evento já está encerrado acima) — mas esperamos o resultado por até 25s pra o
    // operador ver na hora, num aviso, quando a baixa não pôde ser feita e por quê. Se a Userp
    // demorar mais que isso, a resposta sai como "pendente" e o resultado final fica registrado
    // no histórico do evento (a chamada continua em segundo plano).
    const checkoutPromise: Promise<CheckoutResult> = registrarCheckoutsUserp(eventId, user.id).catch((err: any) => {
      console.error(`[userp-checkin] evento ${eventId}: ${err.message}`);
      return {
        ok: false, registered: 0,
        problems: [{ contract: null, kind: 'error' as const, message: 'Erro inesperado ao registrar o check-out na Userp.', detail: err.message }],
      };
    });
    const checkoutOutcome = await Promise.race([
      checkoutPromise,
      new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), CHECKOUT_WAIT_MS)),
    ]);
    const checkout = checkoutOutcome === 'timeout' ? { ok: null, pending: true, registered: 0, problems: [] } : checkoutOutcome;

    const npsUrl = `${process.env.WEB_URL || 'https://eventos.youdobrasil.com.br'}/nps/org/${npsToken}`;

    return reply.status(201).send({ success: true, closure, npsUrl, checkout });
  });

  // GET /events/:id/closure — get closure details
  app.get('/events/:id/closure', { preHandler: requireAuth }, async (request, reply) => {
    const { id: eventId } = request.params as { id: string };

    const closure = await (prisma as any).eventClosure.findUnique({
      where: { eventId },
      include: {
        event: { select: { name: true } },
        attachments: {
          select: {
            id: true,
            filename: true,
            mimeType: true,
            sizeBytes: true,
            createdAt: true,
            // omit dataBase64 from list for performance
          },
        },
        charges: { orderBy: { createdAt: 'asc' } },
        removedCharges: { orderBy: { createdAt: 'asc' } },
        chargeResponses: { orderBy: { respondedAt: 'asc' } },
        npsOrganizador: {
          select: {
            id: true,
            token: true,
            score: true,
            comentario: true,
            respondenteName: true,
            submittedAt: true,
            createdAt: true,
          },
        },
      },
    });

    if (!closure) return reply.status(404).send({ error: 'Encerramento não encontrado' });

    const npsUrl = closure.npsOrganizador
      ? `${process.env.WEB_URL || 'https://eventos.youdobrasil.com.br'}/nps/org/${closure.npsOrganizador.token}`
      : null;

    // Convidados que realmente fizeram check-in — separado do resto do relatório porque não
    // vem do EventClosure (preenchido manualmente no encerramento), e sim do check-in em tempo
    // real feito durante o evento (Guest.checkedInAt).
    const [checkedInGuests, notCheckedInGuests] = await Promise.all([
      prisma.guest.findMany({
        where: { eventId, checkedInAt: { not: null } },
        select: { id: true, name: true, checkedInAt: true },
        orderBy: { checkedInAt: 'asc' },
      }),
      prisma.guest.findMany({
        where: { eventId, checkedInAt: null },
        select: { id: true, name: true },
        orderBy: { name: 'asc' },
      }),
    ]);

    // Mesmo cálculo usado no envio do check-out da Userp (cobra_obs/cobra_valor) — a tela de
    // relatório mostra exatamente o que foi (ou será, se ainda não foi encerrado) cobrado.
    const billing = computeClosureBilling(closure);

    const lines = chargeLines(closure);
    const chargeSummary = summarizeChargeResponses(lines, closure.chargeResponses ?? []);

    return { success: true, closure, npsUrl, checkedInGuests, notCheckedInGuests, billing, chargeLines: lines, chargeSummary };
  });

  // GET /closure/attachments/:id — download a single attachment (base64)
  app.get('/closure/attachments/:id', { preHandler: requireAuth }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const attachment = await (prisma as any).closureAttachment.findUnique({ where: { id } });
    if (!attachment) return reply.status(404).send({ error: 'Anexo não encontrado' });
    return { success: true, attachment };
  });

  // GET /nps-org/:token — PUBLIC — survey info
  app.get('/nps-org/:token', async (request, reply) => {
    const { token } = request.params as { token: string };

    const nps = await (prisma as any).eventNPSOrganizador.findUnique({
      where: { token },
      include: {
        closure: { include: { charges: { orderBy: { createdAt: 'asc' } }, chargeResponses: { orderBy: { respondedAt: 'asc' } } } },
        event: {
          select: {
            name: true, startAt: true, clientName: true,
            // Link de avaliação no Google é por espaço (cada Venue tem endereço/perfil
            // próprio) — manda todos os espaços do evento com link cadastrado, pra tela
            // de nota 10 oferecer o(s) botão(ões) certo(s).
            venues: { select: { venue: { select: { id: true, name: true, googleReviewUrl: true } } } },
          },
        },
      },
    });

    if (!nps) return reply.status(404).send({ error: 'Pesquisa não encontrada' });

    const googleReviewVenues = (nps.event.venues ?? [])
      .map((ev: any) => ev.venue)
      .filter((v: any) => !!v.googleReviewUrl);

    return {
      success: true,
      event: { ...nps.event, venues: undefined },
      googleReviewVenues,
      alreadySubmitted: !!nps.submittedAt,
      score: nps.score,
      // As cobranças só aparecem depois que a pesquisa foi respondida (é a tela seguinte dela).
      billing: nps.submittedAt ? publicBilling(nps.closure) : null,
    };
  });

  // POST /nps-org/:token — PUBLIC — submit NPS
  app.post('/nps-org/:token', async (request, reply) => {
    const { token } = request.params as { token: string };

    const nps = await (prisma as any).eventNPSOrganizador.findUnique({ where: { token } });

    if (!nps) return reply.status(404).send({ error: 'Pesquisa não encontrada' });
    if (nps.submittedAt) return reply.status(400).send({ error: 'Pesquisa já respondida' });

    const body = npsSubmitSchema.parse(request.body);

    const updated = await (prisma as any).eventNPSOrganizador.update({
      where: { token },
      data: {
        score: body.score,
        comentario: body.comentario ?? null,
        respondenteName: body.respondenteName ?? null,
        imagemBase64: body.imagemBase64 ?? null,
        submittedAt: new Date(),
      },
    });

    const closure = await (prisma as any).eventClosure.findUnique({
      where: { id: nps.closureId },
      include: { charges: { orderBy: { createdAt: 'asc' } }, chargeResponses: true },
    });

    return { success: true, nps: updated, billing: publicBilling(closure) };
  });

  // POST /nps-org/:token/charges — PUBLIC — cliente aceita ou contesta cada cobrança (uma única vez)
  app.post('/nps-org/:token/charges', async (request, reply) => {
    const { token } = request.params as { token: string };

    const nps = await (prisma as any).eventNPSOrganizador.findUnique({
      where: { token },
      include: { closure: { include: { charges: true, chargeResponses: true } } },
    });
    if (!nps) return reply.status(404).send({ error: 'Pesquisa não encontrada' });
    if (!nps.submittedAt) return reply.status(400).send({ error: 'Responda a pesquisa antes de avaliar as cobranças.' });

    const parsed = chargeResponseSchema.safeParse(request.body);
    if (!parsed.success) return reply.status(400).send({ error: 'Dados inválidos.' });
    const body = parsed.data;

    const lines = chargeLines(nps.closure);
    if (lines.length === 0) return reply.status(400).send({ error: 'Não há cobranças neste evento.' });
    if (nps.closure.chargeResponses.length > 0) return reply.status(409).send({ error: 'As cobranças já foram respondidas.' });

    // Tem que responder exatamente as cobranças existentes — nada faltando, nada de chave desconhecida.
    const byKey = new Map(body.responses.map((r) => [r.key, r]));
    if (byKey.size !== body.responses.length || byKey.size !== lines.length || lines.some((l) => !byKey.has(l.key))) {
      return reply.status(400).send({ error: 'Responda todas as cobranças (aceitar ou contestar).' });
    }
    for (const r of byKey.values()) {
      if (r.status === 'contested' && (r.note ?? '').length < 5) {
        return reply.status(400).send({ error: 'Informe o motivo de cada contestação (mínimo 5 caracteres).' });
      }
    }

    const respondentName = body.respondentName || nps.respondenteName || null;
    try {
      await (prisma as any).eventClosureChargeResponse.createMany({
        data: lines.map((l) => {
          const r = byKey.get(l.key)!;
          return {
            closureId: nps.closureId,
            chargeKey: l.key,
            description: l.description,
            amount: l.amount,
            status: r.status,
            note: r.status === 'contested' ? r.note : null,
            respondentName,
          };
        }),
      });
    } catch (err: any) {
      if (err?.code === 'P2002') return reply.status(409).send({ error: 'As cobranças já foram respondidas.' });
      throw err;
    }

    // Trilha pra equipe: comentário de sistema no histórico do evento + auditoria.
    try {
      const fmt = (v: number) => v.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      const rows = lines.map((l) => {
        const r = byKey.get(l.key)!;
        return r.status === 'accepted'
          ? `• ${l.description}: R$ ${fmt(l.amount)} — aceita`
          : `• ${l.description}: R$ ${fmt(l.amount)} — CONTESTADA: ${r.note}`;
      });
      const contested = lines.filter((l) => byKey.get(l.key)!.status === 'contested');
      const who = respondentName ? `(${respondentName}) ` : '';
      const head = contested.length
        ? `Cobranças do encerramento — cliente ${who}contestou ${contested.length} de ${lines.length}:`
        : `Cobranças do encerramento — cliente ${who}aceitou todas (${lines.length}):`;
      await prisma.eventComment.create({ data: { eventId: nps.eventId, userId: null, isSystem: true, content: `${head}\n${rows.join('\n')}` } });
      await prisma.auditLog.create({
        data: {
          userId: null, action: 'closure_charges_responded', entityType: 'Event', entityId: nps.eventId,
          after: { respondentName, responses: lines.map((l) => ({ key: l.key, amount: l.amount, ...byKey.get(l.key) })) } as any,
        },
      });
    } catch (err: any) {
      console.error(`[closure] evento ${nps.eventId}: falha ao registrar resposta das cobranças: ${err.message}`);
    }

    const closure = await (prisma as any).eventClosure.findUnique({
      where: { id: nps.closureId },
      include: { charges: { orderBy: { createdAt: 'asc' } }, chargeResponses: true },
    });
    return { success: true, billing: publicBilling(closure) };
  });

  // GET /events/:id/nps-org — admin view NPS result
  app.get('/events/:id/nps-org', { preHandler: requireAuth }, async (request, reply) => {
    const { id: eventId } = request.params as { id: string };

    const nps = await (prisma as any).eventNPSOrganizador.findUnique({
      where: { eventId },
      include: {
        event: { select: { name: true, startAt: true } },
      },
    });

    if (!nps) return reply.status(404).send({ error: 'NPS não encontrado para este evento' });

    const npsUrl = `${process.env.WEB_URL || 'https://eventos.youdobrasil.com.br'}/nps/org/${nps.token}`;

    return { success: true, nps, npsUrl };
  });
}

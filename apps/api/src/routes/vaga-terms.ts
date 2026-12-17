import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../server.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { requiredTermsFor, opportunityConditions } from '../lib/vaga-terms.js';

const publishSchema = z.object({
  serviceId: z.string().nullable().optional(),
  title: z.string().trim().min(3),
  content: z.string().trim().min(20),
});

export async function vagaTermRoutes(app: FastifyInstance) {
  // Admin: todos os termos (ativos e versões antigas) com nº de aceites.
  app.get('/vaga-terms', { preHandler: [requireAuth, requireRole(['admin'])] }, async () => {
    const terms = await (prisma as any).vagaTerm.findMany({
      orderBy: [{ serviceId: 'asc' }, { version: 'desc' }],
      include: { _count: { select: { acceptances: true } } },
    });
    const services = await prisma.freelancerService.findMany({ select: { id: true, name: true }, orderBy: { name: 'asc' } });
    return { success: true, terms, services };
  });

  // Admin: publica uma nova versão do termo (geral ou de um cargo) e desativa a anterior.
  app.post('/vaga-terms', { preHandler: [requireAuth, requireRole(['admin'])] }, async (request, reply) => {
    const body = publishSchema.parse(request.body);
    const serviceId = body.serviceId || null;
    if (serviceId) {
      const svc = await prisma.freelancerService.findUnique({ where: { id: serviceId }, select: { id: true } });
      if (!svc) return reply.status(400).send({ error: 'Cargo não encontrado.' });
    }
    const user = (request as any).user;
    const u = await prisma.user.findUnique({ where: { id: user.sub }, select: { name: true, email: true } }).catch(() => null);
    const term = await prisma.$transaction(async (tx: any) => {
      const last = await tx.vagaTerm.findFirst({ where: { serviceId }, orderBy: { version: 'desc' }, select: { version: true } });
      await tx.vagaTerm.updateMany({ where: { serviceId, active: true }, data: { active: false } });
      return tx.vagaTerm.create({
        data: { serviceId, version: (last?.version ?? 0) + 1, title: body.title, content: body.content, active: true, createdByName: u?.name || u?.email || null },
      });
    });
    await prisma.auditLog.create({ data: { userId: user.sub, action: 'vaga_term_published', entityType: 'VagaTerm', entityId: term.id, after: { serviceId, version: term.version, title: term.title } } }).catch(() => undefined);
    return reply.status(201).send({ success: true, term });
  });

  // Admin: deixa de exigir o termo daquele escopo (as versões e os aceites ficam guardados).
  app.post('/vaga-terms/:id/deactivate', { preHandler: [requireAuth, requireRole(['admin'])] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const term = await (prisma as any).vagaTerm.update({ where: { id }, data: { active: false } }).catch(() => null);
    if (!term) return reply.status(404).send({ error: 'Termo não encontrado.' });
    const user = (request as any).user;
    await prisma.auditLog.create({ data: { userId: user.sub, action: 'vaga_term_deactivated', entityType: 'VagaTerm', entityId: id, after: { serviceId: term.serviceId, version: term.version } } }).catch(() => undefined);
    return { success: true };
  });

  // Freelancer: termo(s) a aceitar nesta candidatura + condições da oportunidade.
  app.get('/freelancer/jobs/:jobId/terms', { preHandler: requireAuth }, async (request, reply) => {
    const user = (request as any).user;
    if (user.role !== 'freelancer') return reply.status(403).send({ error: 'Freelancer access only' });
    const { jobId } = request.params as { jobId: string };
    const slot = await prisma.eventService.findUnique({ where: { id: jobId }, select: { id: true, serviceId: true } });
    if (!slot) return reply.status(404).send({ error: 'Vaga não encontrada' });
    const terms = await requiredTermsFor(prisma, slot.serviceId);
    return { success: true, terms, conditions: terms.length ? await opportunityConditions(prisma, slot.id) : null };
  });
}

import Fastify from 'fastify';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import jwt from '@fastify/jwt';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import pino from 'pino';
import { prisma } from '@youdo/db';

import { authRoutes } from './routes/auth.js';
import { eventRoutes } from './routes/events.js';
import { guestRoutes } from './routes/guests.js';
import { freelancerRoutes } from './routes/freelancers.js';
import { planRoutes } from './routes/plans.js';
import { fileRoutes } from './routes/files.js';
import { npsRoutes } from './routes/nps.js';
import { adminRoutes } from './routes/admin.js';
import { uerpRoutes } from './routes/uerp.js';
import { reportRoutes } from './routes/reports.js';
import { briefingTemplateRoutes } from './routes/briefing-templates.js';
import { checklistTemplateRoutes } from './routes/checklist-templates.js';
import { briefingRoutes } from './routes/briefings.js';
import { commentRoutes } from './routes/comments.js';
import { scheduleRoutes } from './routes/schedules.js';
import { teamRoutes } from './routes/teams.js';
import { productQuestionRoutes } from './routes/product-questions.js';
import { servicesRoutes } from './routes/services.js';
import { syncEventsRoutes } from './routes/sync-events.js';
import { kitchenRoutes } from './routes/kitchen.js';
import { kitchenPlanRoutes } from './routes/kitchen-plan.js';
import { acessosRoutes } from './routes/acessos.js';
import { closureRoutes } from './routes/closure.js';
import { clientRoutes } from './routes/client.js';
import { supplierRoutes } from './routes/suppliers.js';
import { peopleRoutes } from './routes/people.js';
import { supplierPortalRoutes } from './routes/supplier-portal.js';
import { supplierAdminRoutes } from './routes/supplier-admin.js';
import { activitiesRoutes } from './routes/activities.js';
import { layoutRoutes } from './routes/layout.js';
import { parkingRoutes } from './routes/parking.js';
import { alignmentRoutes } from './routes/alignment.js';
import { giftRoutes } from './routes/gifts.js';
import { deviceRoutes } from './routes/devices.js';
import { eventMediaRoutes } from './routes/event-media.js';
import { spotifyRoutes } from './routes/spotify.js';
import { desktopReleaseRoutes } from './routes/desktop-releases.js';
import { aiChatRoutes } from './routes/ai-chat.js';
import { kitchenDisplayRoutes } from './routes/kitchen-display.js';
import { kitchenVoiceRoutes } from './routes/kitchen-voice.js';
import { degustacaoRoutes } from './routes/degustacoes.js';
import { vagaTermRoutes } from './routes/vaga-terms.js';

const logger = pino({
  transport: {
    target: 'pino-pretty',
    options: {
      colorize: true,
    },
  },
});

const app = Fastify({
  logger,
  // Default (1MB) é fino demais pra payloads JSON com foto em base64 (ex.: fotoBase64 de
  // freelancer/pessoa) — um JPEG comprimido no cliente já cabe bem aqui, mas isso é rede de
  // segurança pra qualquer envio que escape da compressão do lado do front.
  bodyLimit: 8 * 1024 * 1024,
});

// Prisma client is imported from @youdo/db
export { prisma };

// Health check
app.get('/health', async () => {
  return {
    status: 'ok',
    timestamp: new Date().toISOString(),
    version: '2.0.0',
    commit: process.env.GIT_SHA || null,
  };
});

// Error handler
app.setErrorHandler((error, request, reply) => {
  app.log.error(error);
  
  if (error.statusCode === 429) {
    return reply.status(429).send({
      error: 'Too many requests',
      message: 'Rate limit exceeded',
    });
  }

  // Prisma error names/messages (e.g. "PrismaClientKnownRequestError") are internal
  // implementation detail, not something a client should ever see raw — the full error is
  // already logged above for debugging. Everything else (zod validation errors, etc.) keeps
  // its existing shape, since some routes rely on that message reaching the client.
  if (error.name?.startsWith('Prisma')) {
    return reply.status(error.statusCode || 500).send({
      error: 'Erro interno. Tente novamente em alguns instantes.',
    });
  }

  reply.status(error.statusCode || 500).send({
    error: error.name,
    message: error.message,
  });
});

// Start server
const start = async () => {
  try {
    // Register plugins
    // CORS first to ensure it handles preflight before helmet
    await app.register(cors, {
      origin: ['http://localhost:3000', 'http://127.0.0.1:3000'],
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
    });
    await app.register(helmet, {
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    });

    // A stable JWT secret is required in production: without it the server would
    // silently fall back to a dev secret, invalidating every existing session
    // cookie (and rotating the secret on each deploy) → "Invalid token" on /me.
    if (!process.env.JWT_SECRET && process.env.NODE_ENV === 'production') {
      throw new Error('JWT_SECRET must be set in production');
    }

    await app.register(jwt, {
      secret: process.env.JWT_SECRET || 'dev-secret-change-in-production',
      cookie: {
        cookieName: 'token',
        signed: false,
      },
    });

    await app.register(cookie);

    await app.register(rateLimit, {
      max: 300,
      timeWindow: '1 minute',
      // Por padrão a chave é o IP — em qualquer escritório com várias pessoas atrás do mesmo
      // IP (NAT/proxy corporativo, muito comum aqui), todo mundo dividia a MESMA cota de 100
      // req/min pro sistema inteiro. Um usuário sozinho navegando (Next.js prefetch de link +
      // várias chamadas /api/v2 em paralelo por página) já bate perto disso; com 2-3 pessoas
      // no mesmo IP, qualquer um deles estourava e via "Rate limit exceeded" em coisas que não
      // tinham nada a ver com o que ele mesmo estava fazendo. Decodifica o JWT (sem validar —
      // só precisa do sub como identificador estável) pra dar cota POR USUÁRIO logado; sem
      // cookie de sessão (rotas públicas), cai pro IP como antes.
      keyGenerator: (request) => {
        const token = (request as any).cookies?.token;
        if (token) {
          try {
            const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
            if (payload?.sub) return `user:${payload.sub}`;
          } catch { /* token ausente/malformado — cai pro IP abaixo */ }
        }
        return request.ip;
      },
    });

    // Swagger documentation
    await app.register(swagger, {
      openapi: {
        info: {
          title: 'YOUDO Experience API',
          description: 'API REST para gestão de eventos',
          version: '2.0.0',
        },
        servers: [
          {
            url: 'http://localhost:3001',
          },
        ],
      },
    });

    await app.register(swaggerUi, {
      routePrefix: '/documentation',
    });

    // Register routes
    await app.register(authRoutes, { prefix: '/api/v2/auth' });
    await app.register(eventRoutes, { prefix: '/api/v2/events' });
    await app.register(guestRoutes, { prefix: '/api/v2' });
    await app.register(freelancerRoutes, { prefix: '/api/v2' });
    await app.register(vagaTermRoutes, { prefix: '/api/v2' });
    await app.register(planRoutes, { prefix: '/api/v2' });
    await app.register(fileRoutes, { prefix: '/api/v2' });
    await app.register(npsRoutes, { prefix: '/api/v2' });
    await app.register(adminRoutes, { prefix: '/api/v2/admin' });
    await app.register(uerpRoutes, { prefix: '/api/v2' });
    await app.register(reportRoutes, { prefix: '/api/v2/reports' });
    await app.register(briefingTemplateRoutes, { prefix: '/api/v2' });
    await app.register(checklistTemplateRoutes, { prefix: '/api/v2' });
    await app.register(briefingRoutes, { prefix: '/api/v2' });
    await app.register(commentRoutes, { prefix: '/api/v2' });
    await app.register(scheduleRoutes, { prefix: '/api/v2' });
    await app.register(teamRoutes, { prefix: '/api/v2' });
    await app.register(productQuestionRoutes, { prefix: '/api/v2' });
    await app.register(servicesRoutes, { prefix: '/api/v2' });
  await app.register(syncEventsRoutes, { prefix: '/api/v2' });
  await app.register(kitchenRoutes, { prefix: '/api/v2' });
  await app.register(kitchenPlanRoutes, { prefix: '/api/v2' });
  await app.register(kitchenDisplayRoutes, { prefix: '/api/v2' });
  await app.register(kitchenVoiceRoutes, { prefix: '/api/v2' });
  await app.register(degustacaoRoutes, { prefix: '/api/v2' });
  await app.register(acessosRoutes, { prefix: '/api/v2' });
  await app.register(closureRoutes, { prefix: '/api/v2' });
  await app.register(clientRoutes, { prefix: '/api/v2' });
  await app.register(supplierRoutes, { prefix: '/api/v2' });
  await app.register(peopleRoutes, { prefix: '/api/v2' });
  await app.register(supplierPortalRoutes, { prefix: '/api/v2' });
  await app.register(supplierAdminRoutes, { prefix: '/api/v2' });
  await app.register(activitiesRoutes, { prefix: '/api/v2' });
  await app.register(layoutRoutes, { prefix: '/api/v2' });
  await app.register(parkingRoutes, { prefix: '/api/v2' });
  await app.register(giftRoutes, { prefix: '/api/v2' });
  await app.register(alignmentRoutes, { prefix: '/api/v2' });
  await app.register(deviceRoutes, { prefix: '/api/v2' });
  await app.register(eventMediaRoutes, { prefix: '/api/v2' });
  await app.register(spotifyRoutes, { prefix: '/api/v2' });
  await app.register(desktopReleaseRoutes, { prefix: '/api/v2' });
  await app.register(aiChatRoutes, { prefix: '/api/v2' });

    const port = parseInt(process.env.PORT || '3001', 10);
    const host = process.env.HOST || '0.0.0.0';
    
    await app.listen({ port, host });
    app.log.info(`Server running at http://${host}:${port}`);

    const { startActivityAlerts } = await import('./workers/activity-alerts.js');
    startActivityAlerts((msg) => app.log.info(msg));

    const { startMediaRetentionWorker } = await import('./workers/media-retention.js');
    startMediaRetentionWorker((msg) => app.log.info(msg));

    // Trava contra código velho/config faltando (lib/boot-guard.ts): com problema, o sync
    // automático de contratos não liga — foi ele que estragou eventos no incidente de 17/12.
    const { bootGuard } = await import('./lib/boot-guard.js');
    const bootOk = await bootGuard(prisma, (msg) => app.log.info(msg)).catch((e: any) => { app.log.error(`boot-guard falhou: ${e.message}`); return true; });
    if (bootOk) {
      const { startContractSyncScheduler } = await import('./workers/contract-sync.js');
      startContractSyncScheduler(app, (msg) => app.log.info(msg));
    } else {
      app.log.error('contract-sync: NÃO iniciado — boot-guard encontrou problema (ver api_boot_alert no AuditLog).');
    }

    const { startAcessoSyncScheduler } = await import('./workers/acesso-sync.js');
    startAcessoSyncScheduler((msg) => app.log.info(msg));

    const { startScheduleAlarms } = await import('./workers/schedule-alarms.js');
    startScheduleAlarms((msg) => app.log.info(msg));

    const { startPendencyAlerts } = await import('./workers/pendency-alerts.js');
    startPendencyAlerts((msg) => app.log.info(msg));

    const { startKitchenWeeklyActivity } = await import('./workers/kitchen-weekly-activity.js');
    startKitchenWeeklyActivity((msg) => app.log.info(msg));

    const { startVagaReminders } = await import('./workers/vaga-reminders.js');
    startVagaReminders((msg) => app.log.info(msg));

    const { startEventVagasSweep } = await import('./workers/event-vagas-sweep.js');
    startEventVagasSweep((msg) => app.log.info(msg));
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }
};

start();

// Trava contra "código velho em produção" (incidente de 17/12/2026: o container da API foi
// recriado a partir de uma imagem de agosto e sem o docker/.env — rodou meio dia com código de
// 4 meses atrás e sem chave do YouDoChat, e o sync diário estragou eventos).
//
// Cada deploy (scripts/deploy.sh api) grava no AuditLog um `api_deploy` com o commit (GIT_SHA)
// que está indo pra imagem. Ao subir, a API compara o próprio GIT_SHA (gravado na imagem no
// build) com o último deploy registrado e confere as variáveis de ambiente obrigatórias. Se não
// bater, registra `api_boot_alert` e avisa os admins por WhatsApp (se der — sem a chave do
// YouDoChat não dá, e aí fica o erro alto no log + o registro).
import { normalizePhone, sendWhatsAppAlert } from './notifications.js';

const REQUIRED_ENV = ['DATABASE_URL', 'JWT_SECRET', 'YOUDOCHAT_API_KEY', 'AWS_S3_BUCKET', 'WEB_URL'];

export async function bootGuard(db: any, log: (msg: string) => void): Promise<boolean> {
  if (process.env.NODE_ENV !== 'production') return true;
  const sha = process.env.GIT_SHA || '';
  const problems: string[] = [];

  const missing = REQUIRED_ENV.filter((k) => !process.env[k]);
  if (missing.length) problems.push(`variáveis de ambiente vazias: ${missing.join(', ')} (container recriado fora de docker/ ou sem o docker/.env?)`);

  const lastDeploy = await db.auditLog.findFirst({ where: { action: 'api_deploy' }, orderBy: { createdAt: 'desc' } }).catch(() => null);
  const expected: string | undefined = (lastDeploy?.after as any)?.sha;
  if (!sha) problems.push('imagem sem GIT_SHA — não foi gerada pelo scripts/deploy.sh (imagem antiga?)');
  else if (expected && expected !== sha) problems.push(`código rodando (${sha.slice(0, 7)}) é diferente do último deploy (${expected.slice(0, 7)}, ${new Date(lastDeploy.createdAt).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })})`);

  await db.auditLog.create({ data: { action: 'api_boot', entityType: 'System', entityId: 'api', after: { sha: sha || null, ok: problems.length === 0, problems } } }).catch(() => undefined);
  if (problems.length === 0) { log(`boot-guard: ok (código ${sha.slice(0, 7)})`); return true; }

  const msg = `boot-guard: API DE PRODUÇÃO SUBIU COM PROBLEMA — ${problems.join(' | ')}`;
  console.error(`\n${'!'.repeat(80)}\n${msg}\n${'!'.repeat(80)}\n`);
  await db.auditLog.create({ data: { action: 'api_boot_alert', entityType: 'System', entityId: 'api', after: { sha: sha || null, problems } } }).catch(() => undefined);

  if (!process.env.YOUDOCHAT_API_KEY) return false;
  const admins = await db.user.findMany({ where: { role: 'admin', phone: { not: null } }, select: { phone: true } }).catch(() => []);
  for (const a of admins) {
    const phone = a.phone ? normalizePhone(a.phone) : null;
    if (!phone) continue;
    await sendWhatsAppAlert(phone, {
      titulo: '🚨 Sistema de Eventos: API subiu com código/configuração errados',
      detalhe: problems.join(' | '),
      acao: 'Sincronização automática com a Userp SUSPENSA até corrigir. Refaça o deploy pelo scripts/deploy.sh api (nunca recriar o container à mão).',
    });
  }
  return false;
}

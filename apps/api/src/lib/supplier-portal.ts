import { prisma } from '../server.js';
import { normalizePhone, sendWhatsAppAlert } from './notifications.js';
import { sendWhatsAppTemplate, YOUDOCHAT_INBOX } from './youdochat.js';

// Portal do fornecedor (/fornecedor): login por CPF, eventos vinculados via EventProfessional,
// checklist por espaço (SupplierQuestion) e cadastro de equipe com foto.

export const SUPPLIER_PORTAL_URL = `${process.env.WEB_URL || 'https://eventos.youdobrasil.com.br'}/fornecedor`;
const TZ = 'America/Sao_Paulo';

export function onlyDigits(v: string | null | undefined): string {
  return String(v ?? '').replace(/\D/g, '');
}

export function cpfValid(digits: string): boolean {
  if (digits.length !== 11 || /^(\d)\1{10}$/.test(digits)) return false;
  const calc = (len: number) => {
    let sum = 0;
    for (let i = 0; i < len; i++) sum += parseInt(digits[i]) * (len + 1 - i);
    const r = (sum * 10) % 11;
    return r === 10 ? 0 : r;
  };
  return calc(9) === parseInt(digits[9]) && calc(10) === parseInt(digits[10]);
}

// "(41) •••••-1234" — só pra pessoa reconhecer pra qual número o código foi.
export function maskPhone(phone: string): string {
  const d = onlyDigits(phone).replace(/^55(?=\d{10,11}$)/, '');
  if (d.length < 10) return '••••';
  return `(${d.slice(0, 2)}) •••••-${d.slice(-4)}`;
}

export function fmtSp(d: Date | null | undefined, opts: Intl.DateTimeFormatOptions = { dateStyle: 'short', timeStyle: 'short' }): string {
  if (!d) return 'a definir';
  return new Intl.DateTimeFormat('pt-BR', { timeZone: TZ, ...opts }).format(d);
}

// Nome mostrado ao fornecedor: o nome público do evento (nunca o nome/razão social do cliente).
export function supplierEventName(event: { publicName?: string | null }): string {
  return event.publicName?.trim() || 'Evento';
}

// Código de acesso de 6 dígitos. Enquanto não houver template de autenticação aprovado na Meta,
// vai pelo template de aviso (aviso_youdo_3); com SUPPLIER_OTP_TEMPLATE definido, usa esse
// template passando só o código como {{1}}.
export async function sendAccessCode(phone: string, code: string): Promise<boolean> {
  const to = normalizePhone(phone);
  if (!to) return false;
  const template = process.env.SUPPLIER_OTP_TEMPLATE;
  if (template) {
    try {
      await sendWhatsAppTemplate(to, { name: template, language: 'pt_BR', valores: [code] }, { inboxId: YOUDOCHAT_INBOX.avisosOficial, agentName: 'Avisos Automáticos' });
      return true;
    } catch (err: any) {
      console.error(`[supplier-portal] falha ao enviar código (template ${template}): ${err.message}`);
      return false;
    }
  }
  return sendWhatsAppAlert(to, {
    titulo: `Seu código de acesso: ${code}`,
    detalhe: 'Use este código para entrar no Portal do Fornecedor YouDO. Ele vale por 10 minutos.',
    acao: 'Se não foi você que pediu, ignore esta mensagem.',
  });
}

// Convite do portal pro fornecedor responsável (nunca pra membro de equipe — quem cadastra a
// equipe é o responsável). Precisa de CPF (login) e WhatsApp. Registra invitedAt e um comentário.
export async function sendSupplierInvite(professionalId: string, opts: { force?: boolean } = {}): Promise<{ sent: boolean; reason?: string }> {
  const pro = await (prisma as any).eventProfessional.findUnique({
    where: { id: professionalId },
    include: {
      person: { select: { name: true, cpf: true, whatsapp: true } },
      event: { select: { id: true, publicName: true, startAt: true, setupAt: true, status: true, venues: { select: { venue: { select: { name: true } } } } } },
    },
  });
  if (!pro) return { sent: false, reason: 'Fornecedor não encontrado.' };
  if (pro.responsibleId) return { sent: false, reason: 'Membro de equipe não recebe convite.' };
  if (pro.invitedAt && !opts.force) return { sent: false, reason: 'Convite já enviado.' };
  if (['cancelled', 'encerrado'].includes(pro.event.status)) return { sent: false, reason: 'Evento cancelado ou encerrado.' };
  if (!pro.person.cpf) return { sent: false, reason: 'Sem CPF cadastrado — o login do portal é pelo CPF.' };
  const phone = pro.person.whatsapp ? normalizePhone(pro.person.whatsapp) : null;
  if (!phone) return { sent: false, reason: 'Sem WhatsApp cadastrado.' };

  const venues = pro.event.venues.map((v: any) => v.venue.name).join(' + ');
  const ok = await sendWhatsAppAlert(phone, {
    titulo: `Portal do Fornecedor YouDO — ${supplierEventName(pro.event)}`,
    detalhe: `Olá ${pro.person.name.split(' ')[0]}! Você foi vinculado como ${pro.role} ao evento de ${fmtSp(pro.event.startAt, { dateStyle: 'short' })}${venues ? ` (${venues})` : ''}. Montagem a partir de ${fmtSp(pro.event.setupAt ?? pro.event.startAt)}.`,
    acao: `Entre com seu CPF em ${SUPPLIER_PORTAL_URL} para ver horários, endereço, cronograma e regras, responder o checklist e cadastrar sua equipe (nome, CPF e foto).`,
  });
  if (!ok) return { sent: false, reason: 'Falha no envio do WhatsApp.' };

  await (prisma as any).eventProfessional.update({ where: { id: professionalId }, data: { invitedAt: new Date() } });
  await prisma.eventComment.create({
    data: { eventId: pro.event.id, userId: null, isSystem: true, content: `Portal do fornecedor: convite enviado por WhatsApp para ${pro.person.name} (${pro.role}).` },
  }).catch(() => {});
  return { sent: true };
}

// Convite automático ao vincular — nunca derruba quem chamou (falha só vira log).
export function autoInviteSupplier(professionalId: string): void {
  sendSupplierInvite(professionalId).catch((err) => console.error(`[supplier-portal] convite ${professionalId}: ${err.message}`));
}

// Perguntas do checklist que valem para o evento: as marcadas "todos os espaços" + as vinculadas
// a algum espaço do evento.
export async function supplierQuestionsForEvent(eventId: string) {
  const venueIds = (await prisma.eventVenue.findMany({ where: { eventId }, select: { venueId: true } })).map((v) => v.venueId);
  return (prisma as any).supplierQuestion.findMany({
    where: { OR: [{ allVenues: true }, ...(venueIds.length ? [{ venueLinks: { some: { venueId: { in: venueIds } } } }] : [])] },
    orderBy: [{ order: 'asc' }, { createdAt: 'asc' }],
    select: { id: true, text: true, type: true, required: true, options: true },
  });
}

export function isAnswered(answer: unknown): boolean {
  if (answer === null || answer === undefined) return false;
  if (typeof answer === 'string') return answer.trim().length > 0;
  if (Array.isArray(answer)) return answer.length > 0;
  return true;
}

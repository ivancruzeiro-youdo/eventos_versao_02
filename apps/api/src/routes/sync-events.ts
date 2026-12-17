import { ensureKitchenStaff } from '../lib/kitchen-staff.js';
import type { FastifyInstance } from 'fastify';
import { prisma } from '../server.js';
import { requireAuth } from '../middleware/auth.js';
import { applyVenueActivityTemplates } from '../lib/venue-activity-templates.js';
import { getUserpToken, userpFetch } from '../lib/userp-auth.js';
import { mergeServiceWindows } from '../lib/service-windows.js';
import { publishKitchenEvent } from '../lib/kitchen-events.js';
import { collectSimulationEmails, lookupSimulations, type UserpSimulation } from '../lib/userp-simulations.js';
import { archiveContract, restoreContractArchive, type RemovalReason } from '../lib/contract-archive.js';
import { cancelEventVagas, restoreEventVagas } from '../lib/event-vagas.js';
import { padraoIdsOf, findRemovableVenueLinks, eventIsOnlyLounge3 } from '../lib/event-venues.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
//
// Todas as chamadas à Userp aqui passam por userpFetch() (userp-auth.ts) em vez de fetch()
// cru: sessão única por conta na Userp — um login concorrente (nosso ou de fora) invalida o
// token cacheado, e sem retry isso vira um 401 espúrio ("Erro ao listar contratos: 401")
// mesmo com credenciais corretas. userpFetch já refaz a chamada 1x com token novo nesse caso
// (mesmo fix já aplicado em degustacoes.ts/fetchUserpEntidade).

// Atualização automática de quantidades ao abrir o evento (userp-status): a tela chama a rota 2x
// por abertura (banner + saúde dos contratos), então uma trava por evento impede duas importações
// simultâneas, e o intervalo mínimo evita repetir se a Userp insistir em divergir do que a
// importação consegue gravar.
const quantitySyncLock = new Set<string>();
const lastQuantitySync = new Map<string, number>();
const QUANTITY_SYNC_MIN_GAP_MS = 10 * 60 * 1000;

// Atualiza o maxSlots de uma vaga vinda do sync. Quando o sync REDUZ a vaga abaixo do número de
// freelancers já aprovados, o sync não mexe em ninguém — marca overflowSince e o operador
// escolhe quem sai (GET/POST /events/:id/slot-overflow). A marca some sozinha quando deixa de
// haver excesso (alguém removido ou vaga voltou a subir).
// Vaga apagada à mão (EventServiceRemoval): o sync não recria. Avisa uma vez por número pedido.
async function skipRemovedService(eventId: string, serviceId: string, maxSlots: number): Promise<boolean> {
  const rem = await (prisma as any).eventServiceRemoval.findUnique({ where: { eventId_serviceId: { eventId, serviceId } } });
  if (!rem) return false;
  if (rem.lastNoticeSlots !== maxSlots) {
    await (prisma as any).eventServiceRemoval.update({ where: { id: rem.id }, data: { lastNoticeSlots: maxSlots } });
    const svc = await (prisma as any).freelancerService.findUnique({ where: { id: serviceId }, select: { name: true } });
    await (prisma as any).eventComment.create({ data: { eventId, userId: null, isSystem: true,
      content: `Sincronização UERP — o contrato pede ${maxSlots} vaga(s) de ${svc?.name ?? 'cargo'}, mas essa vaga foi apagada à mão${rem.removedByName ? ` por ${rem.removedByName}` : ''}. Não foi recriada; se precisar, crie de novo na aba Mão de Obra.` } });
  }
  return true;
}

async function applyMaxSlots(existingSvc: any, newMax: number): Promise<void> {
  // Alteração manual manda: vaga com nº de vagas/horário/valor mexido à mão nunca é sobrescrita.
  // Só avisa (uma vez por mudança do contrato) quando o contrato passa a pedir outro número.
  if (existingSvc.manualEditedAt) {
    if (existingSvc.syncSuggestedSlots !== newMax) {
      await (prisma as any).eventService.update({ where: { id: existingSvc.id }, data: { syncSuggestedSlots: newMax } });
      if (newMax !== existingSvc.maxSlots) {
        const svc = await (prisma as any).freelancerService.findUnique({ where: { id: existingSvc.serviceId }, select: { name: true } });
        await (prisma as any).eventComment.create({ data: { eventId: existingSvc.eventId, userId: null, isSystem: true,
          content: `Sincronização UERP — o contrato agora pede ${newMax} vaga(s) de ${svc?.name ?? 'cargo'}, mas a vaga foi ajustada à mão${existingSvc.manualEditedByName ? ` por ${existingSvc.manualEditedByName}` : ''} para ${existingSvc.maxSlots}. Mantido o ajuste manual; para seguir o contrato, use "Voltar a seguir o contrato" na vaga.` } });
      }
    }
    return;
  }
  if (existingSvc.syncSuggestedSlots !== newMax) {
    await (prisma as any).eventService.update({ where: { id: existingSvc.id }, data: { syncSuggestedSlots: newMax } });
  }
  let overflowSince: Date | null = existingSvc.overflowSince ?? null;
  if (newMax < existingSvc.maxSlots || overflowSince) {
    const svc = await (prisma as any).freelancerService.findUnique({ where: { id: existingSvc.serviceId }, select: { name: true } });
    const approved = svc
      ? await (prisma as any).freelancerApplication.count({ where: { eventId: existingSvc.eventId, role: svc.name, status: 'approved' } })
      : 0;
    overflowSince = approved > newMax ? (overflowSince ?? new Date()) : null;
  }
  const changed = newMax !== existingSvc.maxSlots || overflowSince?.getTime() !== (existingSvc.overflowSince?.getTime() ?? undefined);
  if (!changed) return;
  await (prisma as any).eventService.update({ where: { id: existingSvc.id }, data: { maxSlots: newMax, overflowSince } });
}

// Fetch paginated list of contract IDs from the satelite experience API (includes real start/end times)
// Só contratos "Vigente" (filtro do próprio endpoint) — sem isso a listagem trazia ~4,5 mil
// contratos de qualquer status e cada um virava uma chamada de detalhe só pra ser descartado.
// Quando o detalhe (contracts-details.php) passar a expor o campo status, a checagem de
// vigência pode sair da listagem e ir pra lá, sem precisar carregar o contrato inteiro.
async function fetchContratoIds(): Promise<number[]> {
  const all: number[] = [];
  let start = 0;
  const limit = 200;
  while (true) {
    const res = await userpFetch(`/api/userp-satelite/experience/contracts-paginated.php?start=${start}&limit=${limit}&order_by=contrato_desc&status=Vigente`, {
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) throw new Error(`Erro ao listar contratos: ${res.status}`);
    const data: any = await res.json();
    const items: any[] = data?.items || [];
    for (const c of items) all.push(c.codlocacontrato);
    if (!data?.has_more || items.length === 0) break;
    start = data?.next_start ?? (start + limit);
  }
  return all;
}

// Ids dos secundários VIGENTES de um principal. contracts-details lista TODOS os secundários
// (inclusive os de simulação anulada/cancelada, sem status neles — o `status` do detalhe só vem no
// principal), enquanto contracts-secondary devolve só os vigentes. Medido nos eventos recentes: dos
// 8 secundários que o detalhe lista e este endpoint não, 7 tinham simulação anulada/cancelada.
// null = consulta falhou (inconclusivo) — quem chama NÃO pode tratar isso como "nenhum vigente".
async function fetchValidSecondaryIds(mainContractId: number): Promise<Set<string> | null> {
  try {
    const res = await userpFetch(`/api/userp-satelite/experience/contracts-secondary.php?codlocacontrato=${mainContractId}`, {
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) return null;
    const data: any = await res.json();
    if (!data?.success) return null;
    return new Set((data.items || []).map((s: any) => String(s.codlocacontrato)));
  } catch {
    return null;
  }
}

// Fetch full contract details (has inicio_evento/fim_evento/data_checkin with real time, and produtos)
async function fetchContratoDetails(codlocacontrato: number): Promise<any | null> {
  const res = await userpFetch(`/api/userp-satelite/experience/contracts-details.php?codlocacontrato=${codlocacontrato}`, {
    headers: { Accept: 'application/json' },
  });
  if (!res.ok) return null;
  let data: any;
  try { data = await res.json(); } catch { return null; }
  if (!data?.success) return null;
  const contracts = data?.contracts ?? null;

  // Secundário anulado/cancelado sai de TUDO que o sync calcula a partir daqui (soma de
  // quantidades, itens vivos, vínculo): cada produto perde só a quantidade que vinha dele, e só
  // some por inteiro se não sobrar nenhum outro contrato com o mesmo produto. Só filtra quando o
  // principal está Vigente — principal Encerrado = evento encerrado, o filtro só geraria ruído —
  // e nunca quando a consulta dos vigentes falha.
  if (contracts?.secondary?.length && String(contracts.main?.status ?? 'Vigente') === 'Vigente') {
    const valid = await fetchValidSecondaryIds(codlocacontrato);
    if (valid) contracts.secondary = contracts.secondary.filter((s: any) => valid.has(String(s.codlocacontrato)));
  }
  return contracts;
}

// Usuários vinculados ao contrato (tb_loca_contrato_usuarios) — vem do endpoint de LISTAGEM
// de contratos (contratos/index.php?codlocacontrato=X), não do endpoint de detalhe usado pelo
// resto do sync (experience/contracts-details.php), que não tem esse campo. `null` = falha de
// rede/auth (estado inconclusivo — NUNCA deve ser tratado como "lista vazia", senão o prune em
// syncContractUsers apagaria vínculos reais por causa de uma falha passageira).
async function fetchContratoUsuarios(codlocacontrato: number): Promise<{ usuarios: any[]; adendo: string | null } | null> {
  const res = await userpFetch(`/api/userp-satelite/contratos/index.php?codlocacontrato=${codlocacontrato}`, {
    headers: { Accept: 'application/json' },
  });
  if (!res.ok) return null;
  let data: any;
  try { data = await res.json(); } catch { return null; }
  const item = data?.items?.[0];
  const usuarios = item?.usuarios;
  // Nome do campo replica o typo da própria Userp (tb_loca_simulacoes.adentos_aos_termos).
  const adendo: string | null = typeof item?.adentos_aos_termos === 'string' && item.adentos_aos_termos.trim()
    ? item.adentos_aos_termos.trim()
    : null;
  return { usuarios: Array.isArray(usuarios) ? usuarios : [], adendo };
}

// Upsert dos usuários de UM contrato já persistido localmente (EventContractUser), e remove os
// que não vieram mais na resposta (usuário desvinculado do contrato no Userp). Também
// atualiza EventContract.adendo — mesma chamada, sem custo extra.
async function syncContractUsers(eventContractId: string, codlocacontrato: number): Promise<void> {
  const result = await fetchContratoUsuarios(codlocacontrato);
  if (result === null) return; // falha ao consultar — não mexe no que já está salvo
  const { usuarios, adendo } = result;

  await (prisma as any).eventContract.update({ where: { id: eventContractId }, data: { adendo } });

  const seenIds: number[] = [];
  for (const u of usuarios) {
    const usuarioId = Number(u.usuario_id);
    if (!usuarioId) continue;
    seenIds.push(usuarioId);
    const data = {
      contUserId: Number(u.contuser_id) || 0,
      nome: u.usr_nome || '(sem nome)',
      telefone: u.usr_fones || null,
      email: u.usr_email || null,
      documento: u.usr_documento || null,
      acessaApp: !!u.acessa_app,
      acessaUnidade: !!u.acessa_unidade,
      acessoConsultivo: !!u.acesso_consultivo,
    };
    await (prisma as any).eventContractUser.upsert({
      where: { eventContractId_usuarioId: { eventContractId, usuarioId } },
      create: { eventContractId, usuarioId, ...data },
      update: data,
    });
  }
  await (prisma as any).eventContractUser.deleteMany({
    where: { eventContractId, usuarioId: { notIn: seenIds } },
  });
}

// Distinguish a confirmed "contract no longer exists" (safe to act on) from a transient/other
// error (inconclusive — must never be treated as evidence the contract was removed).
async function contratoStatus(codlocacontrato: number): Promise<'found' | 'not_found' | 'error'> {
  let res: Response;
  try {
    res = await userpFetch(`/api/userp-satelite/experience/contracts-details.php?codlocacontrato=${codlocacontrato}`, {
      headers: { Accept: 'application/json' },
    });
  } catch {
    return 'error';
  }
  let data: any;
  try { data = await res.json(); } catch { return 'error'; }
  if (res.ok && data?.success) return 'found';
  if (data?.error === 'not_found' || res.status === 404) {
    // O endpoint de detalhes às vezes responde "não encontrado" para contrato que existe e está
    // Vigente (aconteceu com o 5419 da Bianca Parizotto — o evento foi retirado por engano). Antes
    // de afirmar que sumiu, confere na LISTAGEM de contratos; se ela falhar, é inconclusivo.
    try {
      const lr = await userpFetch(`/api/userp-satelite/contratos/index.php?codlocacontrato=${codlocacontrato}`, {
        headers: { Accept: 'application/json' },
      });
      if (!lr.ok) return 'error';
      const ld: any = await lr.json();
      const item = ld?.items?.[0];
      if (item && String(item.codlocacontrato) === String(codlocacontrato) && String(item.status ?? '') === 'Vigente') return 'found';
      return 'not_found';
    } catch {
      return 'error';
    }
  }
  return 'error';
}

async function getArchivedContractIds(): Promise<string[]> {
  const rows = await (prisma as any).eventContractArchive.findMany({
    where: { restoredAt: null },
    select: { contractExternalId: true },
  });
  return rows.map((r: any) => String(r.contractExternalId));
}

// Datas da Userp vêm como "2026-06-29 12:16:06" — mostra como o operador lê.
function fmtUserpDate(s: string | null | undefined): string {
  const m = String(s || '').match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/);
  return m ? `${m[3]}/${m[2]}/${m[1]} ${m[4]}:${m[5]}` : String(s || '');
}

function describeRemovalReason(reason: RemovalReason, externalId: string, sim: UserpSimulation | null): string {
  const num = sim?.numero ? ` (nº ${sim.numero})` : '';
  if (reason === 'cancelled') return `Contrato ${externalId}: a simulação${num} foi CANCELADA na Userp em ${fmtUserpDate(sim?.canceladaEm)}.`;
  if (reason === 'annulled') return `Contrato ${externalId}: a simulação${num} foi ANULADA na Userp em ${fmtUserpDate(sim?.anuladaEm)}.`;
  if (reason === 'missing') return `Contrato ${externalId} não foi mais encontrado na Userp.`;
  return `Contrato ${externalId} foi desvinculado do contrato principal na Userp.`;
}

// Reavalia na hora de confirmar (nada de confiar só na proposta de antes): simulação
// cancelada/anulada tem precedência; senão vale o mesmo critério da proposta — contrato
// principal = não existe mais; secundário = saiu da lista de secundários do principal. (Antes o
// secundário era checado por consulta avulsa, que SEMPRE dá 404 pra secundário ainda vinculado e
// 200 pra um que foi desvinculado mas ainda existe — ou seja, travava justamente o caso real.)
async function verifyContractRemoval(
  eventContracts: any[],
  contract: any,
): Promise<{ ok: true; reason: RemovalReason; simulation: UserpSimulation | null } | { ok: false; message: string }> {
  const main = eventContracts[0];
  const isMain = main.id === contract.id;
  const mainDetail = await fetchContratoDetails(Number(main.externalId));
  const fresh = isMain
    ? mainDetail?.main
    : (mainDetail?.secondary ?? []).find((s: any) => String(s.codlocacontrato || '') === String(contract.externalId));

  const simId = Number(fresh?.sim_id ?? (contract.rawJson as any)?.sim_id);
  const sims = simId > 0
    ? await lookupSimulations([simId], collectSimulationEmails(mainDetail?.main, main.rawJson))
    : new Map<number, UserpSimulation>();
  const simulation = sims.get(simId) ?? null;
  if (simulation?.cancelada) return { ok: true, reason: 'cancelled', simulation };
  if (simulation?.anulada) return { ok: true, reason: 'annulled', simulation };

  if (isMain) {
    const status = await contratoStatus(Number(contract.externalId));
    if (status === 'not_found') return { ok: true, reason: 'missing', simulation };
    return { ok: false, message: 'O contrato voltou a existir no Userp (ou a checagem falhou) — remoção cancelada.' };
  }
  if (mainDetail === null) {
    return { ok: false, message: 'Não foi possível consultar o contrato principal no Userp agora — tente de novo em instantes.' };
  }
  if (fresh) return { ok: false, message: 'O contrato ainda está vinculado ao contrato principal no Userp — remoção cancelada.' };
  return { ok: true, reason: 'unlinked', simulation };
}

// Fetch all contracts with details, filtering to today-or-future by data_checkin (date-only comparison)
async function fetchContratos(): Promise<any[]> {
  const today = new Date().toISOString().slice(0, 10);
  const ids = await fetchContratoIds();
  const results: any[] = [];
  // A Userp não expõe data nenhuma na listagem paginada (contracts-paginated.php) — só dá pra
  // saber a data de um contrato buscando o detalhe individual (contracts-details.php), então
  // esse fetch é 1 round-trip por contrato VIGENTE que existe na Userp inteira, não só os já
  // importados aqui. Com ~420 contratos e lotes de 10, isso media uns 13-14s medidos em
  // produção (POST /events/sync-preview) — só a tela "Sincronizar Contratos Userp" sente isso,
  // não o carregamento normal de eventos. Lote maior reduz proporcionalmente (menos rodadas
  // sequenciais); 25 é um meio-termo — não tentamos tudo de uma vez pra não arriscar sobrecarregar
  // a Userp com centenas de requisições simultâneas.
  const BATCH_SIZE = 25;
  for (let i = 0; i < ids.length; i += BATCH_SIZE) {
    const batch = ids.slice(i, i + BATCH_SIZE);
    const details = await Promise.all(batch.map(id => fetchContratoDetails(id)));
    for (const d of details) {
      if (!d) continue;
      const main = d.main;
      if (!main) continue;
      // data_checkin costuma vir preenchido, mas nem sempre — contrato 5412 (Michele Ribeiro do
      // Amaral) tinha data_checkin null com inicio_evento futuro (12/09/2026) e sumia da lista
      // de sincronização porque '' < qualquer_data é sempre true, filtrando como "já passou" um
      // contrato que nem tinha data de checkin definida ainda. Cai pro inicio_evento nesse caso;
      // se nenhum dos dois vier preenchido, não filtra (melhor mostrar de mais que sumir sozinho).
      const checkinRaw = main.data_checkin || main.inicio_evento || '';
      const checkin: string = String(checkinRaw).slice(0, 10);
      if (checkin && checkin < today) continue; // skip past events
      // Attach secondary contracts too
      results.push({ ...main, _secondary: d.secondary || [] });
    }
  }
  return results;
}

// Determine category from product categoryName
function mapCategory(categoryName: string | null): 'ab' | 'infra' | 'staff' | 'venue' | 'entretenimento' | null {
  if (!categoryName) return null;
  const n = categoryName.toLowerCase();
  if (n.includes('alimento') || n.includes('bebida') || n.includes(' a&b') || n.includes('a & b') || n.includes('fornecimento de alimento')) return 'ab';
  if (n.includes('equipe') || n.includes('apoio') || n.includes('staff') || n.includes('fornecimento de equipe')) return 'staff';
  if (n.includes('infraestrutura') || n.includes('infra') || n.includes('loca') || n.includes('equipamento')) return 'infra';
  if (n.includes('entretenimento')) return 'entretenimento';
  return null;
}

// "Hora"/"Horas" como unidade do produto significa que a quantidade contratada é DURAÇÃO, não
// cabeça — ex.: "Técnico de Som" 4 "Hora" é 1 vaga de 4h, nunca 4 vagas de 1h cada. "Pessoa"/
// "Unidade"/qualquer outra coisa continua sendo headcount de verdade.
function isHourlyUnit(unit: string | null | undefined): boolean {
  return !!unit && /hora/i.test(unit);
}

// Soma, no banco, a quantidade (cabeça) de TODOS os itens de equipe do evento cujo produto está
// ligado a este cargo — usada onde o sync só tem um item na mão (reimportação de item retirado).
async function staffQtyFromEvent(eventId: string, serviceId: string): Promise<number> {
  const rows = await (prisma as any).eventItem.findMany({
    where: { eventId, category: 'staff', quantity: { gt: 0 }, product: { services: { some: { serviceId } } } },
    select: { quantity: true, unit: true },
  });
  return rows.filter((r: any) => !isHourlyUnit(r.unit)).reduce((n: number, r: any) => n + Number(r.quantity), 0);
}

// Business rule: contracted Garçom/Bartender headcount is automatically split across
// specialized roles instead of a single flat service. Responsável roles are always
// guaranteed (never dropped for small contracts, per business decision); Garçom/Montador
// takes 40% of the total (rounded up, minimum 2) from whatever's left after the
// Responsável de Salão seat, and the remainder stays as base Garçom.
// `noSalaoResponsavel`: evento só no Lounge 3 não leva o Responsável de salão (ver eventIsOnlyLounge3).
async function resolveStaffAllocations(
  svc: { id: string; name: string },
  qty: number,
  unit?: string | null,
  opts: { noSalaoResponsavel?: boolean } = {}
): Promise<{ serviceId: string; maxSlots: number; durationHours?: number }[]> {
  // Serviço contratado por hora não é headcount — vira 1 vaga com a duração contratada, e não
  // passa pelo split de Garçom/Bartender (que é puramente sobre número de pessoas).
  if (isHourlyUnit(unit)) {
    return qty > 0 ? [{ serviceId: svc.id, maxSlots: 1, durationHours: qty }] : [];
  }

  const total = Math.ceil(qty);
  if (total <= 0) return [];

  if (svc.name === 'Garçom') {
    const montadorSvc = await (prisma as any).freelancerService.findFirst({ where: { name: 'Garçom/Montador' } });
    const responsavelSvc = await (prisma as any).freelancerService.findFirst({ where: { name: 'Responsavel de salão' } });
    if (!montadorSvc || !responsavelSvc) {
      console.warn(`[resolveStaffAllocations] Cargo "Garçom/Montador" ou "Responsavel de salão" não encontrado no FreelancerService — split desativado, criando ${total} vaga(s) de Garçom sem divisão.`);
      return [{ serviceId: svc.id, maxSlots: total }]; // roles not configured — fall back to flat
    }

    const responsavelCount = opts.noSalaoResponsavel ? 0 : 1; // always guaranteed — exceto no Lounge 3
    const remaining = total - responsavelCount;
    const montadorCount = Math.max(Math.min(remaining, Math.max(Math.ceil(total * 0.4), 2)), 0);
    const baseCount = Math.max(remaining - montadorCount, 0);

    const out: { serviceId: string; maxSlots: number }[] = responsavelCount > 0 ? [{ serviceId: responsavelSvc.id, maxSlots: responsavelCount }] : [];
    if (montadorCount > 0) out.push({ serviceId: montadorSvc.id, maxSlots: montadorCount });
    if (baseCount > 0) out.push({ serviceId: svc.id, maxSlots: baseCount });
    return out;
  }

  if (svc.name === 'Bartender') {
    const responsavelBarSvc = await (prisma as any).freelancerService.findFirst({ where: { name: 'Responsanvel do Bar' } });
    if (!responsavelBarSvc) {
      console.warn(`[resolveStaffAllocations] Cargo "Responsanvel do Bar" não encontrado no FreelancerService — split desativado, criando ${total} vaga(s) de Bartender sem divisão.`);
      return [{ serviceId: svc.id, maxSlots: total }];
    }

    const responsavelCount = 1; // fixed, always exactly 1 per event
    const baseCount = Math.max(total - responsavelCount, 0);

    const out: { serviceId: string; maxSlots: number }[] = [{ serviceId: responsavelBarSvc.id, maxSlots: responsavelCount }];
    if (baseCount > 0) out.push({ serviceId: svc.id, maxSlots: baseCount });
    return out;
  }

  return [{ serviceId: svc.id, maxSlots: total }];
}

// Padrões (venues/espaços) contratados podem vir tanto no contrato principal quanto em
// qualquer contrato SECUNDÁRIO dele — achado real: contrato 5490 (padrao 107 = "Lounge 2") foi
// importado como secundário de 4954, e como só o padrao_id/padroes do contrato principal era
// escaneado, o evento ficou só com "Lounge 1" mesmo com "Lounge 2" genuinamente contratado.
// Mesma regra de lib/event-venues.ts (padroes manda; padrao_id só quando padroes vem vazio).
function collectPadraoIds(relatedRaw: any[]): Set<string> {
  return padraoIdsOf(relatedRaw);
}

// Group contracts by (cliente, data_checkin) — same event (one main per key already, but keep for merge)
// data_checkin pode vir null (contrato sem check-in agendado ainda, ex. 5412) — cai pro
// inicio_evento pra não gerar uma chave com data vazia (evento nasceria com nome tipo
// "Cliente — ", sem data nenhuma no título). Quando os DOIS vierem null (achado real: contrato
// do "Alexandre Stadnik Peixoto"), a chave fica mesmo com a data vazia de propósito — não dá
// pra saber a data do evento, e decidimos NÃO adivinhar (nem "hoje" nem qualquer outra): o
// preview abaixo detecta esse caso pelo startDate vazio e bloqueia a importação, mostrando o
// motivo pro operador em vez de criar um evento com data errada.
function groupContracts(contracts: any[]): Map<string, any[]> {
  const map = new Map<string, any[]>();
  for (const c of contracts) {
    const dateRaw = c.data_checkin || c.inicio_evento || '';
    const key = `${c.cliente}__${String(dateRaw).slice(0, 10)}`;
    if (!map.has(key)) map.set(key, []);
    map.get(key)!.push(c);
  }
  return map;
}

// Build items snapshot from experience contracts — Userp composes a contract family
// additively (main + every secondary each contribute their own headcount/quantity for the
// SAME product; the true total is the SUM across all of them — e.g. main has 5 Garçom, a
// secondary adds 2 more → 7 total, never a replacement of one by the other). Aggregates by
// resolved product identity across the whole family; a genuine duplicate LINE within the
// SAME single contract still stays as a separate occurrence (rare, but some contracts do
// list the same product twice on purpose — that's what the "agrupar duplicados" toggle is
// for, via collapseItemsSnapshot).
// Fields: product_id, name, qtde, details.category, details.unity
function buildItemsSnapshot(contracts: any[]): { name: string; qty: number; unit: string; externalProductCode: string | null; categoryName: string | null; occurrenceIndex: number; sourceContractExternalId: string | null }[] {
  type Item = { name: string; qty: number; unit: string; externalProductCode: string | null; categoryName: string | null; occurrenceIndex: number; sourceContractExternalId: string | null };
  const primary = new Map<string, Item>();
  // Achado real: a Userp tem DUAS entradas de catálogo diferentes chamadas "Finger Food 6"
  // (product_id 275 e 20) — quando um contrato secundário lança um ajuste negativo (-100) usando
  // o SKU 20 pra cancelar o positivo (+100) lançado com o SKU 275, os dois viram `key` diferentes
  // aqui e nunca se encontram: o negativo cai como um item "novo" sem nada pra descontar, e o
  // positivo original nunca é zerado (some do saldo mas continua aparecendo em A&B). Índice por
  // nome normalizado resolve isso — mesmo nome, produtos catalogados diferentes, soma junto.
  const byName = new Map<string, Item>();
  const extras: Item[] = [];
  const extraCounts: Record<string, number> = {};

  for (const c of contracts) {
    const mainContractId = String(c.codlocacontrato || '') || null;
    const produtos: any[] = c.produtos || [];
    const secondary: any[] = c._secondary || [];
    const groups: { items: any[]; contractId: string | null }[] = [
      { items: produtos, contractId: mainContractId },
      ...secondary.map((s: any) => ({ items: (s.produtos || []) as any[], contractId: String(s.codlocacontrato || '') || mainContractId })),
    ];

    for (const { items, contractId } of groups) {
      const seenInThisContract = new Set<string>();
      for (const p of items) {
        // product_id is the real, stable catalog id (matches Product.externalId) — the old
        // "prodct-id" key never existed in the payload (typo), which silently fell through to
        // p.id — a per-contract-LINE id, unique even for the same product on different
        // contracts. That made every cross-contract occurrence of e.g. "Garçom" look like a
        // brand new, never-seen product, so main's and a secondary's lines collided at
        // occurrence 0 and the later one just overwrote the former's quantity instead of the
        // two being recognized as the same product and summed.
        const extId = String(p.product_id ?? p['prodct-id'] ?? '');
        const key = extId || String(p.name || p.details?.description || '');
        if (!key) continue;
        const qty = Number(p.qtde || 1);
        const base: Item = {
          name: p.name || p.details?.description || key,
          qty,
          unit: p.details?.unity || '',
          externalProductCode: extId || null,
          categoryName: p.details?.category || null,
          occurrenceIndex: 0,
          sourceContractExternalId: contractId,
        };

        if (seenInThisContract.has(key)) {
          const occ = (extraCounts[key] ?? 0) + 1;
          extraCounts[key] = occ;
          extras.push({ ...base, occurrenceIndex: occ });
          continue;
        }
        seenInThisContract.add(key);

        const existing = primary.get(key);
        if (existing) {
          existing.qty += qty; // additive across contracts — main + secondary compose, never replace
        } else {
          const nameKey = base.name.trim().toLowerCase();
          const existingByName = byName.get(nameKey);
          if (existingByName) {
            // Mesmo nome, product_id diferente (catálogo duplicado na Userp) — soma no item já
            // existente em vez de criar um segundo, pra um ajuste negativo com outro SKU
            // conseguir zerar/reduzir o total de verdade.
            existingByName.qty += qty;
          } else {
            primary.set(key, base);
            byName.set(nameKey, base);
          }
        }
      }
    }
  }

  return [...primary.values(), ...extras];
}

// Collapse duplicate products by summing quantities (used when operator chooses to group)
function collapseItemsSnapshot(items: { name: string; qty: number; unit: string; externalProductCode: string | null; categoryName: string | null; occurrenceIndex: number; sourceContractExternalId: string | null }[]) {
  const map: Record<string, typeof items[0]> = {};
  for (const item of items) {
    const key = item.externalProductCode || item.name;
    if (map[key]) {
      map[key].qty += item.qty;
    } else {
      map[key] = { ...item, occurrenceIndex: 0 };
    }
  }
  return Object.values(map);
}

// ---------------------------------------------------------------------------
// Preview struct
// ---------------------------------------------------------------------------
interface PreviewEventItem {
  name: string;
  qty: number;
  unit: string;
  externalProductCode: string | null;
  occurrenceIndex: number;
  category: 'ab' | 'infra' | 'staff' | 'venue' | 'entretenimento' | 'unknown';
  productId: string | null;
  productName: string | null;
  venueId: string | null;
  venueName: string | null;
  subitems: { group: string; items: string[] }[];
  staffServices: { id: string; name: string }[];
  missing: boolean;
  missingReason: string;
  sourceContractExternalId: string | null;
}

interface PreviewEvent {
  key: string;           // clientCode__startDate
  clientCode: string;
  startDate: string;
  clientName: string;
  existingEventId: string | null;
  action: 'create' | 'update' | 'no_change';
  contractIds: string[];
  items: PreviewEventItem[];
  canImport: boolean;
  blockingReasons: string[];
  hasDuplicates: boolean;
  duplicateNames: string[];
}

// ---------------------------------------------------------------------------
// Route
// ---------------------------------------------------------------------------

export async function syncEventsRoutes(app: FastifyInstance) {
  // DEBUG: raw contract sample — first Experience contract full object
  app.get('/events/debug-raw-contract', { preHandler: requireAuth }, async (_request, reply) => {
    const path = '/api/userp-satelite/contratos/index.php?start=0&limit=1&familia=experience&sort_field=data_inicio&sort_dir=ASC';
    const res = await userpFetch(path, { headers: { Accept: 'application/json' } });
    const raw = await res.json();
    return { status: res.status, total: raw.total, filters: raw.filters, firstItem: raw.items?.[0] ?? null };
  });

  // DEBUG: detalhe cru de UM contrato (mesma chamada que fetchContratoDetails já faz) — pra
  // inspecionar campos novos que a Userp passou a devolver (ex.: usuário(s) do contrato) antes
  // de decidir onde/como parsear e persistir.
  app.get('/events/debug-contract-details/:codlocacontrato', { preHandler: requireAuth }, async (request, reply) => {
    const { codlocacontrato } = request.params as { codlocacontrato: string };
    const path = `/api/userp-satelite/experience/contracts-details.php?codlocacontrato=${codlocacontrato}`;
    const res = await userpFetch(path, { headers: { Accept: 'application/json' } });
    const raw = await res.text();
    let parsed: any = null;
    try { parsed = JSON.parse(raw); } catch { /* corpo não-JSON — devolve cru mesmo */ }
    return { path, status: res.status, ok: res.ok, parsed, rawText: parsed ? undefined : raw.slice(0, 3000) };
  });

  // DEBUG: probe Userp experience-specific endpoints
  app.get('/events/debug-probe-endpoints', { preHandler: requireAuth }, async (_request, reply) => {
    const paths = [
      '/api/userp-satelite/contratos-experience/index.php?start=0&limit=1',
      '/api/userp-satelite/contratos/index.php?start=0&limit=1&tipo=experience',
      '/api/userp-satelite/contratos/index.php?start=0&limit=1&tipo_contrato=experience',
      '/api/userp-satelite/contratos/index.php?start=0&limit=1&familia=experience',
      '/api/userp-satelite/contratos/index.php?start=0&limit=200&sort_field=data_inicio&sort_dir=ASC',
      '/api/userp-satelite/produtos-experience/index.php?start=0&limit=1',
    ];
    const results: any[] = [];
    for (const p of paths) {
      const res = await userpFetch(p, { headers: { Accept: 'application/json' } });
      let body: any;
      try { body = await res.json(); } catch { body = null; }
      results.push({
        path: p,
        status: res.status,
        total: body?.total ?? null,
        topKeys: body ? Object.keys(body) : [],
        firstItemKeys: body?.items?.[0] ? Object.keys(body.items[0]) : [],
        firstItemFamilia: body?.items?.[0]?.familia ?? null,
        firstItemDataInicio: body?.items?.[0]?.data_inicio ?? null,
      });
    }
    return { results };
  });

  // POST /events/sync-preview  — fetch contracts, resolve products/venues, return preview
  app.post('/events/sync-preview', { preHandler: requireAuth }, async (request, reply) => {
    const user = (request as any).user;
    const employerId: string = user.employerId;
    if (!employerId) return reply.status(400).send({ error: 'Usuário sem employerId.' });

    let rawContracts: any[];
    try {
      rawContracts = await fetchContratos();
    } catch (e: any) {
      return reply.status(502).send({ error: e.message });
    }
    // Contrato arquivado (cancelado/anulado/removido do evento, ainda não restaurado) não volta
    // sozinho pela sincronização — só a restauração manual o traz de volta.
    const archivedIds = new Set(await getArchivedContractIds());
    if (archivedIds.size > 0) {
      rawContracts = rawContracts
        .map(c => ({ ...c, _secondary: (c._secondary || []).filter((s: any) => !archivedIds.has(String(s.codlocacontrato))) }))
        .filter(c => !archivedIds.has(String(c.codlocacontrato)));
    }

    // Load all products and venues once
    const [allProducts, allVenues] = await Promise.all([
      (prisma as any).product.findMany({ include: { services: { include: { service: true } } } }),
      (prisma as any).venue.findMany({ where: { employerId } }),
    ]);

    const productByExtId: Map<string, any> = new Map();
    const productByName: Map<string, any> = new Map();
    for (const p of allProducts) {
      if (p.externalId) productByExtId.set(String(p.externalId), p);
      productByName.set(p.name.trim().toLowerCase(), p);
    }
    const venueByName: Map<string, any> = new Map();
    for (const v of allVenues) venueByName.set(v.name.trim().toLowerCase(), v);

    // Load existing contracts (to know which events already exist)
    const existingContracts = await (prisma as any).eventContract.findMany({
      select: { externalId: true, eventId: true, clientCode: true, startDate: true },
    });
    const existingContractIds = new Set(existingContracts.map((c: any) => String(c.externalId)));
    // Identidade do evento vem do codlocacontrato, que é imutável. A chave
    // clientCode__startDate depende de data_checkin, que MUDA no UERP quando o evento é
    // remarcado — e aí a chave antiga nunca mais casava, o evento parecia novo e cada
    // sincronização criava uma duplicata (14 eventos do mesmo contrato, na prática).
    // Mantemos a chave por data só como fallback pra eventos importados antes disso.
    const eventIdByContractId: Map<string, string> = new Map();
    const keyToEventId: Map<string, string> = new Map();
    for (const c of existingContracts) {
      eventIdByContractId.set(String(c.externalId), c.eventId);
      keyToEventId.set(`${c.clientCode}__${c.startDate}`, c.eventId);
    }

    const grouped = groupContracts(rawContracts);
    const previews: PreviewEvent[] = [];

    for (const [key, contracts] of grouped) {
      const [clientCode, startDate] = key.split('__');
      const clientName = contracts[0]?.razaosocial || contracts[0]?.cliente_info?.razaosocial || clientCode;

      // Determine action — use codlocacontrato as external ID
      const newContractIds = contracts.map((c: any) => String(c.codlocacontrato || ''));

      // Procura o evento primeiro pelos contratos deste grupo (inclui os secundários, que
      // também identificam o evento), e só cai na chave por data se nenhum contrato for
      // conhecido — ou seja, se o evento realmente nunca foi importado.
      const identifyingIds = [
        ...newContractIds,
        ...contracts.flatMap((c: any) => (c._secondary || []).map((s: any) => String(s.codlocacontrato || ''))),
      ].filter(Boolean);
      let existingEventId: string | null = null;
      for (const cid of identifyingIds) {
        const mapped = eventIdByContractId.get(cid);
        if (mapped) { existingEventId = mapped; break; }
      }
      if (!existingEventId) existingEventId = keyToEventId.get(key) || null;

      const hasNewContracts = newContractIds.some(id => !existingContractIds.has(id));
      const action: 'create' | 'update' | 'no_change' = !existingEventId
        ? 'create'
        : hasNewContracts ? 'update' : 'no_change';

      const rawItems = buildItemsSnapshot(contracts);
      const blockingReasons: string[] = [];
      const previewItems: PreviewEventItem[] = [];

      // Sem data_checkin nem inicio_evento em NENHUM contrato do grupo — não dá pra saber
      // quando o evento acontece. Bloqueia a importação em vez de adivinhar uma data (ver
      // groupContracts acima); o operador precisa corrigir isso direto na Userp primeiro.
      if (!startDate) {
        blockingReasons.push(
          'Contrato sem data de check-in nem de início do evento na Userp — não é possível determinar a data do evento. Corrija no Userp antes de importar.'
        );
      }

      for (const ri of rawItems) {
        let product: any = null;
        if (ri.externalProductCode) product = productByExtId.get(ri.externalProductCode);
        if (!product) product = productByName.get(ri.name.trim().toLowerCase());

        const category = product ? mapCategory(product.categoryName) : mapCategory(ri.categoryName);

        // Check if it could be a venue (also try categoryName hint)
        const isVenueCat = ri.categoryName?.toLowerCase().includes('espa') || ri.categoryName?.toLowerCase().includes('local') || ri.categoryName?.toLowerCase().includes('sala');
        const venueMatch = venueByName.get(ri.name.trim().toLowerCase()) || (isVenueCat ? null : null);

        let missing = false;
        let missingReason = '';

        if (venueMatch) {
          previewItems.push({
            name: ri.name, qty: ri.qty, unit: ri.unit,
            externalProductCode: ri.externalProductCode,
            occurrenceIndex: ri.occurrenceIndex,
            category: 'venue',
            productId: null, productName: null,
            venueId: venueMatch.id, venueName: venueMatch.name,
            subitems: [], staffServices: [],
            missing: false, missingReason: '',
            sourceContractExternalId: ri.sourceContractExternalId,
          });
          continue;
        }

        if (!product) {
          missing = true;
          missingReason = `Produto "${ri.name}" não encontrado. Importe-o em Produtos primeiro.`;
          blockingReasons.push(missingReason);
        } else if (!category) {
          missingReason = `Produto "${ri.name}" sem categoria mapeada (${product.categoryName}).`;
        }

        const subitems: { group: string; items: string[] }[] = product?.subitems || [];
        const staffServices: { id: string; name: string }[] = (product?.services || []).map((l: any) => ({
          id: l.service?.id || l.serviceId,
          name: l.service?.name || '',
        }));

        // Staff items without a linked service cannot create job slots — block import
        const resolvedCategory = category || 'unknown';
        if (!missing && resolvedCategory === 'staff' && staffServices.length === 0) {
          missing = true;
          missingReason = `Produto de equipe "${ri.name}" não possui serviço vinculado. Vincule um serviço ao produto em Produtos.`;
          blockingReasons.push(missingReason);
        }

        previewItems.push({
          name: ri.name, qty: ri.qty, unit: ri.unit,
          externalProductCode: ri.externalProductCode,
          occurrenceIndex: ri.occurrenceIndex,
          category: resolvedCategory,
          productId: product?.id || null,
          productName: product?.name || null,
          venueId: null, venueName: null,
          subitems, staffServices,
          missing, missingReason,
          sourceContractExternalId: ri.sourceContractExternalId,
        });
      }

      const duplicateNames = [...new Set(
        previewItems.filter(i => i.occurrenceIndex > 0).map(i => i.name)
      )];
      previews.push({
        key, clientCode, startDate, clientName,
        existingEventId,
        action,
        contractIds: newContractIds,
        items: previewItems,
        canImport: blockingReasons.length === 0,
        blockingReasons,
        hasDuplicates: duplicateNames.length > 0,
        duplicateNames,
      });
    }

    previews.sort((a, b) => a.startDate.localeCompare(b.startDate));

    return { success: true, previews };
  });

  // POST /events/sync-import  — actually create/update events
  app.post('/events/sync-import', { preHandler: requireAuth }, async (request, reply) => {
    const user = (request as any).user;
    const employerId: string = user.employerId;
    if (!employerId) return reply.status(400).send({ error: 'Usuário sem employerId.' });

    const { previews, groupDuplicates = false } = request.body as { previews: PreviewEvent[]; groupDuplicates?: boolean };
    if (!Array.isArray(previews) || previews.length === 0) {
      return reply.status(400).send({ error: 'Nenhum evento para importar.' });
    }

    try {
      await getUserpToken();
    } catch (e: any) {
      return reply.status(400).send({ error: e.message });
    }

    // Parse a UERP local-time string ("YYYY-MM-DD HH:MM:SS") as BRT (fixed UTC-3, no DST since 2019)
    function parseBrt(s: string | null | undefined): Date | null {
      if (!s) return null;
      const iso = s.trim().replace(' ', 'T');
      const d = new Date(`${iso}-03:00`);
      return isNaN(d.getTime()) ? null : d;
    }

    const results: { key: string; action: string; eventId: string }[] = [];
    // Falhas que impedem importar ESTE item específico sem derrubar o lote inteiro (ex.:
    // contrato sem data_checkin nem inicio_evento — já devia ter sido barrado no preview via
    // blockingReasons, mas isso é reenviado pelo front, então pode chegar desatualizado; essa
    // é a segunda trava, pra nunca mais um contrato assim quebrar o create() com 500 e travar
    // os outros itens do lote junto — ver commit anterior sobre "Alexandre Stadnik Peixoto").
    const errors: { key: string; error: string }[] = [];

    for (const preview of previews) {
      if (!preview.canImport) continue;
      const { key, clientCode, startDate, clientName, existingEventId, action, contractIds, items } = preview;

      if (!startDate) {
        errors.push({ key, error: 'Contrato sem data de check-in nem de início do evento na Userp — corrija na Userp antes de importar.' });
        continue;
      }

      // Fetch raw contract details for each contractId to store rawJson
      const relatedRaw: any[] = [];
      for (const cid of contractIds) {
        if (!cid) continue;
        const detail = await fetchContratoDetails(Number(cid)).catch(() => null);
        if (detail?.main) relatedRaw.push({ ...detail.main, _secondary: detail.secondary || [] });
      }

      let eventId = existingEventId || '';
      let effectiveAction = action;

      // O `previews` chega do frontend, então `action` pode estar velho: reenvio do mesmo
      // payload, duplo clique, outra aba aberta, ou um preview gerado antes de outro
      // operador importar o mesmo evento. Reconfere agora, pela identidade imutável do
      // contrato, se o evento já existe — sem isso, um "create" velho cria uma duplicata.
      if (effectiveAction === 'create') {
        const ids = contractIds.filter(Boolean);
        const already = ids.length
          ? await (prisma as any).eventContract.findFirst({
              where: { externalId: { in: ids } },
              select: { eventId: true },
            })
          : null;
        if (already) {
          eventId = already.eventId;
          effectiveAction = 'update';
        }
      }

      if (effectiveAction === 'create') {
        // Prefer real times from Userp (inicio_evento/fim_evento/data_checkin); fall back to the
        // old fixed placeholder (noon-to-7pm BRT) when Userp's hour fields aren't filled in.
        const primaryRaw = relatedRaw[0] || null;
        const setupAtObj = parseBrt(primaryRaw?.data_checkin);
        const startAtObj = parseBrt(primaryRaw?.inicio_evento) || new Date(`${startDate}T15:00:00.000Z`); // fallback: 12:00 BRT
        const teardownAtObj = parseBrt(primaryRaw?.fim_evento) || new Date(startAtObj.getTime() + 7 * 60 * 60_000); // fallback: +7h
        const checkoutAtObj = parseBrt(primaryRaw?.data_checkout);
        const ev = await (prisma as any).event.create({
          data: {
            name: `${clientName} — ${startDate}`,
            clientName,
            employerId,
            status: 'confirmed',
            ...(setupAtObj ? { setupAt: setupAtObj } : {}),
            startAt: startAtObj,
            teardownAt: teardownAtObj,
            ...(checkoutAtObj ? { checkoutAt: checkoutAtObj } : {}),
          },
        });
        eventId = ev.id;

        // Link all venues via padroes[] array -> Venue.externalId
        const allPadraoIds = collectPadraoIds(relatedRaw);
        for (const pid of allPadraoIds) {
          const venue = await (prisma as any).venue.findFirst({ where: { externalId: pid } });
          if (venue) {
            await (prisma as any).eventVenue.create({ data: { eventId, venueId: venue.id } });
            await applyVenueActivityTemplates(eventId, venue.id, setupAtObj ?? null);
          }
        }
      }

      // Padrões (espaços) que um contrato JÁ citava e deixou de citar nesta sincronização. Só conta
      // quando o contrato ainda cita algum padrão (troca de espaço na Userp, ex.: Lounge 1 → Lounge 2);
      // payload sem padrão nenhum é tratado como dado incompleto, não como "saiu do espaço".
      const droppedPadroes = new Set<string>();
      const trackDroppedPadroes = (oldRaw: any, newRaw: any) => {
        const before = padraoIdsOf([oldRaw]);
        const after = padraoIdsOf([newRaw]);
        if (after.size === 0) return;
        for (const p of before) if (!after.has(p)) droppedPadroes.add(p);
      };

      // Upsert contracts (main + their secondaries)
      for (const rc of relatedRaw) {
        const extId = String(rc.codlocacontrato || '');
        if (!extId) continue;
        const exists = await (prisma as any).eventContract.findFirst({ where: { externalId: extId } });
        let contractId: string;
        if (exists) {
          trackDroppedPadroes(exists.rawJson, rc);
          // Reescreve também clientCode/startDate: antes só o rawJson era atualizado, então
          // um evento remarcado no UERP ficava com o startDate antigo pra sempre e a chave
          // de deduplicação nunca se corrigia (gerando uma duplicata por sincronização).
          await (prisma as any).eventContract.update({
            where: { id: exists.id },
            data: { rawJson: rc, clientCode, startDate },
          });
          contractId = exists.id;
        } else {
          const created = await (prisma as any).eventContract.create({
            data: { eventId, externalId: extId, clientCode, startDate, rawJson: rc },
          });
          contractId = created.id;
        }
        // Usuários vinculados ao contrato (Pessoas do contrato no Userp) — endpoint separado
        // do detalhe usado acima, então roda à parte, tanto no import quanto em toda
        // atualização (sync roda de novo pra todo evento já importado).
        await syncContractUsers(contractId, Number(extId));

        // Also upsert secondary contracts — they don't appear in the paginated list and
        // can't be fetched individually, so they must be tracked via their parent's details.
        for (const sec of (rc._secondary || [])) {
          const secExtId = String(sec.codlocacontrato || '');
          if (!secExtId) continue;
          const secExists = await (prisma as any).eventContract.findFirst({ where: { externalId: secExtId } });
          let secContractId: string;
          if (secExists) {
            trackDroppedPadroes(secExists.rawJson, sec);
            await (prisma as any).eventContract.update({
              where: { id: secExists.id },
              data: { rawJson: sec, clientCode, startDate },
            });
            secContractId = secExists.id;
          } else {
            const createdSec = await (prisma as any).eventContract.create({
              data: { eventId, externalId: secExtId, clientCode, startDate, rawJson: sec },
            });
            secContractId = createdSec.id;
          }
          await syncContractUsers(secContractId, Number(secExtId));
        }
      }

      // Sync venues from padroes[] (additive; a retirada de espaço fica só pro bloco logo abaixo)
      {
        const allPadraoIds = collectPadraoIds(relatedRaw);
        // Só busca o setupAt do evento se algum espaço novo realmente precisar dele — a
        // maioria das sincronizações não adiciona espaço nenhum aqui.
        let currentCheckInAt: Date | null | undefined;
        for (const pid of allPadraoIds) {
          const venue = await (prisma as any).venue.findFirst({ where: { externalId: pid } });
          if (venue) {
            const exists = await (prisma as any).eventVenue.findFirst({ where: { eventId, venueId: venue.id } });
            if (!exists) {
              await (prisma as any).eventVenue.create({ data: { eventId, venueId: venue.id } });
              if (currentCheckInAt === undefined) {
                const ev = await (prisma as any).event.findUnique({ where: { id: eventId }, select: { setupAt: true } });
                currentCheckInAt = ev?.setupAt ?? null;
              }
              await applyVenueActivityTemplates(eventId, venue.id, currentCheckInAt ?? null);
            }
          }
        }
      }

      // Espaço que um contrato deixou de citar (padrão trocado na Userp) e que nenhum contrato do
      // evento cita mais: sai, com as mesmas travas do arquivamento (layout, playlist, observação,
      // resposta exclusiva). Espaço adicionado à mão pelo operador nunca entra aqui — só padrão que
      // um contrato JÁ citou e parou de citar.
      if (droppedPadroes.size > 0) {
        const currentRows = await (prisma as any).eventContract.findMany({ where: { eventId }, select: { rawJson: true } });
        const stillCited = padraoIdsOf(currentRows.map((r: any) => r.rawJson));
        const stale = [...droppedPadroes].filter(p => !stillCited.has(p));
        const removable = await findRemovableVenueLinks(prisma, eventId, stale);
        if (removable.length > 0) {
          await (prisma as any).eventVenue.deleteMany({ where: { id: { in: removable.map(r => r.id) } } });
          await (prisma as any).eventComment.create({
            data: {
              eventId, userId: null, isSystem: true,
              content: `Sincronização UERP — espaço retirado: ${removable.map(r => r.name).join(', ')}. O contrato mudou de espaço na Userp e nenhum contrato do evento cita mais esse espaço.`,
            },
          });
        }
      }

      // Snapshot before changes (for diff + system comment)
      const oldItemsSnap = await (prisma as any).eventItem.findMany({
        where: { eventId },
        select: { id: true, name: true, quantity: true, productId: true },
      });

      // Track changes for system comment
      const syncAddedItems: string[] = [];
      const syncUpdatedQty: { name: string; oldQty: number; newQty: number }[] = [];
      // Item de A&B cuja soma entre contratos (principal + secundário) zerou ou foi a negativo
      // — ex.: contrato principal com "Finger Food 01" 90pax + contrato secundário com o mesmo
      // item a -70pax deve resultar em 20pax exibidos; se o saldo for <= 0, o item não faz mais
      // sentido na lista (não dá pra servir 0 ou menos pessoas) e é removido, sempre com registro
      // em comentário — nunca fica um item de A&B com quantidade 0 parado na lista.
      const syncRemovedZeroedItems: { name: string; oldQty: number }[] = [];

      // Fallback only — every item should carry its own sourceContractExternalId now
      // (tagged per-product in buildItemsSnapshot), pointing at the exact main/secondary
      // contract it came from instead of always the batch's primary contract.
      const primaryContractId = contractIds[0] || null;

      const resolvedItems = groupDuplicates ? (collapseItemsSnapshot(items as any) as unknown as PreviewEventItem[]) : items;

      // Vagas de equipe: o cargo é único por evento, então produtos DIFERENTES ligados ao mesmo cargo
      // (ex.: Limpeza + Limpeza durante evento → Aux Limpeza; Assessoria + Serviços extras) têm que
      // SOMAR. Antes cada item sobrescrevia a quantidade do anterior e valia só o último processado.
      // Só entra quantidade de cabeça (> 0, unidade que não é "Hora"); o resto segue como era.
      const staffQtyByService = new Map<string, number>();
      for (const it of resolvedItems) {
        if (it.category !== 'staff' || isHourlyUnit(it.unit) || !(it.qty > 0)) continue;
        for (const s of it.staffServices) staffQtyByService.set(s.id, (staffQtyByService.get(s.id) ?? 0) + it.qty);
      }
      const noSalaoResponsavel = await eventIsOnlyLounge3(prisma, eventId);

      for (const item of resolvedItems) {
        const itemContractId = item.sourceContractExternalId || primaryContractId;

        if (item.category === 'venue' && item.venueId) {
          // Upsert EventVenue link
          const exists = await (prisma as any).eventVenue.findFirst({ where: { eventId, venueId: item.venueId } });
          if (!exists) {
            await (prisma as any).eventVenue.create({ data: { eventId, venueId: item.venueId } });
          }
          // Upsert venue EventItem
          const existingVenueItem = await (prisma as any).eventItem.findFirst({ where: { eventId, venueId: item.venueId } });
          if (!existingVenueItem) {
            await (prisma as any).eventItem.create({
              data: {
                eventId,
                venueId: item.venueId,
                sourceContractId: itemContractId,
                category: 'venue',
                name: item.name,
                quantity: item.qty,
                unit: item.unit || null,
              },
            });
            syncAddedItems.push(item.name);
          }
          continue;
        }

        if (!item.productId) continue;

        // Upsert by (eventId, productId, occurrenceIndex) — preserves choices/answers/history
        const occIdx = item.occurrenceIndex ?? 0;
        const existing = await (prisma as any).eventItem.findFirst({
          where: { eventId, productId: item.productId, occurrenceIndex: occIdx },
        });

        // A&B com saldo <= 0 depois de somar contrato principal + secundário(s) — o desconto
        // de um contrato secundário (ex.: -70pax) já foi somado ao positivo do principal em
        // buildItemsSnapshot; se o resultado não sobrou nada pra servir, o item some da lista
        // (não fica um "Finger Food 01: 0 Pessoa" parado no A&B), com o motivo em comentário.
        if (item.category === 'ab' && item.qty <= 0) {
          // Remove TODAS as linhas do mesmo produto/ocorrência: se houver duplicata (ex.: item
          // importado duas vezes em syncs antigos), apagar só a primeira deixava a outra no A&B
          // com a quantidade antiga mesmo com o comentário dizendo que o item foi removido.
          const toRemove = await (prisma as any).eventItem.findMany({
            where: { eventId, productId: item.productId, occurrenceIndex: occIdx },
          });
          for (const row of toRemove) {
            await (prisma as any).kitchenEventMenu.updateMany({ where: { eventItemId: row.id }, data: { eventItemId: null } });
            await (prisma as any).eventItem.delete({ where: { id: row.id } });
            syncRemovedZeroedItems.push({ name: item.name, oldQty: row.quantity });
          }
          // Se não existia ainda, nunca chega a ser criado — nada a remover, só não entra na lista.
          continue;
        }

        let eventItemId: string;

        if (existing) {
          // Update quantity and tag sourceContractId if not yet set
          const oldQty: number = existing.quantity;
          const newQty: number = item.qty;
          await (prisma as any).eventItem.update({
            where: { id: existing.id },
            data: {
              quantity: newQty,
              name: item.name,
              unit: item.unit || existing.unit || null,
              ...(existing.sourceContractId == null && itemContractId
                ? { sourceContractId: itemContractId }
                : {}),
            },
          });
          eventItemId = existing.id;
          if (Math.abs(oldQty - newQty) > 0.001) {
            syncUpdatedQty.push({ name: item.name, oldQty, newQty });
          }
        } else {
          // New item — create with sourceContractId and occurrenceIndex
          const eventItem = await (prisma as any).eventItem.create({
            data: {
              eventId,
              productId: item.productId,
              sourceContractId: itemContractId,
              category: item.category === 'unknown' ? 'other' : item.category,
              name: item.name,
              quantity: item.qty,
              unit: item.unit || null,
              occurrenceIndex: occIdx,
            },
          });
          eventItemId = eventItem.id;
          syncAddedItems.push(item.name);
        }

        // Staff: upsert EventService slots (never delete — they carry notes/briefings/checklists)
        if (item.category === 'staff' && item.staffServices.length > 0) {
          const eventRecord = await (prisma as any).event.findUnique({ where: { id: eventId }, select: { startAt: true, teardownAt: true } });
          const eventStartAt: Date = eventRecord?.startAt ?? new Date(`${startDate}T12:00:00`);
          const eventEndBase: Date = eventRecord?.teardownAt ?? eventStartAt;
          for (const svc of item.staffServices) {
            const qtyForService = isHourlyUnit(item.unit) ? item.qty : (staffQtyByService.get(svc.id) ?? item.qty);
            const allocations = await resolveStaffAllocations(svc, qtyForService, item.unit, { noSalaoResponsavel });
            for (const alloc of allocations) {
              const existingSvc = await (prisma as any).eventService.findFirst({ where: { eventId, serviceId: alloc.serviceId } });
              if (existingSvc) {
                // Update maxSlots only — preserve all operator-entered data
                await applyMaxSlots(existingSvc, alloc.maxSlots);
              } else {
                if (await skipRemovedService(eventId, alloc.serviceId, alloc.maxSlots)) continue;
                const svcData = await (prisma as any).freelancerService.findUnique({ where: { id: alloc.serviceId } });
                if (!svcData) {
                  console.error(`[sync-events] FreelancerService ${alloc.serviceId} não encontrado ao criar EventService pro item "${item.name}" (evento ${eventId}) — vaga será criada com valorPorHora=0 e horário padrão -60/+60min. Verifique se o serviço foi renomeado/excluído.`);
                }
                const startOffset: number = svcData?.startOffsetMinutes ?? -60;
                const endOffset: number = svcData?.endOffsetMinutes ?? 60;
                const svcStart = new Date(eventStartAt.getTime() + startOffset * 60_000);
                // Contratado por hora: término = início + duração contratada, não o offset de
                // término padrão (que é sobre "quando a pessoa vai embora do evento", conceito
                // que não se aplica a uma vaga cuja duração já veio do próprio contrato).
                const svcEnd = alloc.durationHours != null
                  ? new Date(svcStart.getTime() + alloc.durationHours * 60 * 60_000)
                  : new Date(eventEndBase.getTime() + endOffset * 60_000);
                await (prisma as any).eventService.create({
                  data: {
                    eventId,
                    serviceId: alloc.serviceId,
                    productName: item.name,
                    maxSlots: alloc.maxSlots,
                    valuePerHour: svcData?.hourlyRate ?? 0,
                    startAt: svcStart,
                    endAt: svcEnd,
                    status: 'active',
                  },
                });
              }
            }
          }
        }
      }

      // Louça (equipe de cozinha): vaga automática pela faixa de A&B do dia. Nunca derruba o sync.
      try {
        await ensureKitchenStaff(prisma, eventId);
      } catch (err: any) {
        console.error(`[sync-events] falha ao criar vagas de Louça (evento ${eventId}):`, err.message);
      }

      // Datas remarcadas no UERP: avisa em vez de sobrescrever. O evento pode ter horários
      // ajustados à mão pelo operador (o resto deste import nunca sobrescreve dado humano),
      // mas uma divergência silenciosa é pior — foi assim que um evento ficou marcado 5 dias
      // depois da data real, com freelancer já inscrito. Aqui a equipe vê e decide.
      if (effectiveAction !== 'create') {
        const primaryRaw = relatedRaw[0] || null;
        const uerpStart = parseBrt(primaryRaw?.inicio_evento);
        const evNow = await (prisma as any).event.findUnique({
          where: { id: eventId },
          select: { startAt: true },
        });
        const curStart: Date | null = evNow?.startAt ?? null;
        const sameDay = uerpStart && curStart
          && uerpStart.toISOString().slice(0, 10) === curStart.toISOString().slice(0, 10);
        if (uerpStart && curStart && !sameDay) {
          await (prisma as any).eventComment.create({
            data: {
              eventId,
              userId: null,
              isSystem: true,
              content:
                `ATENÇÃO — data divergente do UERP (contrato ${contractIds.filter(Boolean).join(', ')}):\n` +
                `no sistema: ${curStart.toISOString().slice(0, 10)}\n` +
                `no UERP: ${uerpStart.toISOString().slice(0, 10)}\n\n` +
                `A data não foi alterada automaticamente para não sobrescrever ajustes manuais. ` +
                `Confira e corrija o evento se necessário.`,
            },
          });
        }
      }

      // Auto system comment — only when there are real changes
      if (effectiveAction !== 'create' && (syncAddedItems.length > 0 || syncUpdatedQty.length > 0 || syncRemovedZeroedItems.length > 0)) {
        const lines: string[] = [
          `Sincronização UERP — contrato(s): ${contractIds.filter(Boolean).join(', ')}`,
        ];
        if (syncAddedItems.length > 0) {
          lines.push('');
          lines.push('Adicionados:');
          syncAddedItems.forEach(n => lines.push(`+ ${n}`));
        }
        if (syncUpdatedQty.length > 0) {
          lines.push('');
          lines.push('Quantidades atualizadas:');
          syncUpdatedQty.forEach(u => lines.push(`${u.name}: ${u.oldQty} → ${u.newQty}`));
        }
        if (syncRemovedZeroedItems.length > 0) {
          lines.push('');
          lines.push('Removidos do A&B (saldo zerado/negativo após contrato secundário):');
          syncRemovedZeroedItems.forEach(r => lines.push(`- ${r.name} (era ${r.oldQty})`));
        }
        await (prisma as any).eventComment.create({
          data: {
            eventId,
            userId: null,
            isSystem: true,
            content: lines.join('\n'),
          },
        });
      }

      // Compute diff for sync log
      const newItemsSnap = items.map(i => ({ name: i.name, qty: i.qty }));
      const oldSnap = oldItemsSnap.map((i: any) => ({ name: i.name, qty: i.quantity }));
      const diff = effectiveAction !== 'no_change' ? { old: oldSnap, new: newItemsSnap } : null;

      await (prisma as any).eventSyncLog.create({
        data: {
          eventId,
          action: effectiveAction,
          diff,
          triggeredBy: user.id || null,
        },
      });

      results.push({ key, action: effectiveAction, eventId });
    }

    return { success: true, results, errors };
  });

  // GET /events/:id/userp-status — check USERP for unimported contracts linked to this event
  app.get('/events/:id/userp-status', { preHandler: requireAuth }, async (request, reply) => {
    const { id: eventId } = request.params as { id: string };
    const user = (request as any).user;
    const employerId: string = user.employerId;

    // Evento encerrado/cancelado é terminal — não faz sentido oferecer importar contrato novo
    // nem "confirmar remoção" de um que sumiu da Userp (evento já aconteceu e foi fechado; a
    // Userp pode até já ter apagado o contrato depois, isso não deve reabrir nada aqui). Sem
    // essa checagem o evento oferecia "alterar" mesmo encerrado, só porque um contrato antigo
    // não existia mais lá — nem chega a chamar a Userp nesse caso.
    const eventStatus = await prisma.event.findUnique({ where: { id: eventId }, select: { status: true } });
    if (eventStatus?.status === 'encerrado' || eventStatus?.status === 'cancelled') {
      return { success: true, status: 'closed', pendingRemovals: [], pendingItemRemovals: [], contractHealth: [] };
    }

    // 1. Get this event's already-imported contracts
    const eventContracts = await (prisma as any).eventContract.findMany({
      where: { eventId },
      select: { id: true, externalId: true, clientCode: true, startDate: true, rawJson: true },
      orderBy: { createdAt: 'asc' },
    });

    if (eventContracts.length === 0) {
      return { success: true, status: 'no_contracts', pendingRemovals: [], pendingItemRemovals: [] };
    }

    const { clientCode, startDate } = eventContracts[0];

    // 2. Get all globally imported contract IDs from DB (to diff against USERP)
    const allImportedContracts = await (prisma as any).eventContract.findMany({
      select: { externalId: true },
    });
    const globalImportedIds = new Set(allImportedContracts.map((c: any) => String(c.externalId)));
    // Contrato arquivado (cancelado/anulado/removido, ainda não restaurado) não conta como
    // "novo" — senão, se ele continuasse na lista de secundários do principal, seria proposto
    // pra importar de novo logo depois de ser retirado.
    for (const a of await getArchivedContractIds()) globalImportedIds.add(a);

    try {
      await getUserpToken();
    } catch (e: any) {
      return reply.status(400).send({ error: e.message });
    }

    // A verificação ao abrir o evento usa SÓ o detalhe dos contratos do próprio evento
    // (contracts-details). Antes ela também listava a Userp inteira e buscava o detalhe de cada
    // contrato ainda não importado (~4.300) só pra ver se era do mesmo cliente/data — levava
    // ~100 s por abertura (mediana medida nos logs). Contrato novo e independente continua
    // sendo descoberto pelo sync global (Sincronizar Contratos / worker diário), não aqui.

    // Check secondaries of already-imported event contracts for new entries.
    // Secondary contracts never appear in the paginated list — they're only accessible
    // via their parent main contract's details endpoint. We re-fetch each main contract
    // to detect secondaries added after the original import.
    const secondaryPending: { secId: string; mainDetail: any }[] = [];
    const detailByExternalId = new Map<string, any | null>();
    // Um contrato de cada vez, sequencial, era o gargalo real desse endpoint: ele roda sempre
    // que a página do evento abre, e cada contrato faz 2 chamadas de rede pra Userp (detalhe +
    // usuários). Um evento com 5+ contratos somava 10+ round-trips em série — 9-16s medidos em
    // produção, tempo de sobra pro navegador desistir e mostrar "failed to fetch". Em paralelo,
    // o tempo total cai pra ~1 round-trip (o mais lento dos contratos), não a soma de todos.
    const detailResults = await Promise.all(eventContracts.map(async (ec: any) => {
      const [detail] = await Promise.all([
        fetchContratoDetails(Number(ec.externalId)),
        // Não é o único lugar que dispara isso (sync-import também sincroniza), mas é o que
        // roda sempre que a página do evento é aberta — sem isso, "Usuários do Contrato" só
        // atualizava depois de uma importação manual, e o operador nunca reimporta um evento
        // já criado.
        syncContractUsers(ec.id, Number(ec.externalId)),
      ]);
      return { ec, detail };
    }));
    for (const { ec, detail } of detailResults) {
      detailByExternalId.set(ec.externalId, detail);
      if (!detail?.secondary?.length) continue;
      for (const sec of detail.secondary) {
        const secId = String(sec.codlocacontrato || '');
        if (secId && !globalImportedIds.has(secId)) {
          secondaryPending.push({ secId, mainDetail: detail });
        }
      }
    }

    // Health check: does each locally-stored contract still match the current UERP state?
    // - missing (main contract only): fetchContratoDetails returned null for a direct lookup by
    //   its own id — meaningful ONLY for the primary contract. Secondary contracts 404 on that
    //   same direct lookup even when perfectly valid (Userp only resolves them via their parent's
    //   own `secondary[]` list, never standalone) — so "missing" is left false for them and the
    //   only trustworthy signal is unlinkedInUerp below.
    // - unlinkedInUerp: contract was imported as a secondary, but no longer appears in the
    //   main contract's current `secondary[]` list (link was broken on the UERP side)
    const mainDetail = detailByExternalId.get(eventContracts[0].externalId);
    const mainSecondaryIds = new Set(
      (mainDetail?.secondary ?? []).map((s: any) => String(s.codlocacontrato || ''))
    );
    // Status da simulação de cada contrato (cancelada/anulada) — é a causa real de um contrato
    // "sumir" ou ser desvinculado do principal (ex.: simulação cancelada e substituída por
    // outra), e o que a gente precisa mostrar pro operador. O detalhe do contrato traz o sim_id;
    // o e-mail de quem pediu a simulação é a ponte pro endpoint de simulações.
    const simIdByExternalId = new Map<string, number>();
    eventContracts.forEach((ec: any, i: number) => {
      const fresh = i === 0
        ? detailByExternalId.get(ec.externalId)?.main
        : (mainDetail?.secondary ?? []).find((s: any) => String(s.codlocacontrato || '') === String(ec.externalId));
      const simId = Number(fresh?.sim_id ?? (ec.rawJson as any)?.sim_id);
      if (simId > 0) simIdByExternalId.set(ec.externalId, simId);
    });
    const simulations = await lookupSimulations(
      [...simIdByExternalId.values()],
      collectSimulationEmails(mainDetail?.main, eventContracts[0].rawJson),
    );

    const contractHealth = eventContracts.map((ec: any, i: number) => {
      const simId = simIdByExternalId.get(ec.externalId);
      const simulation: UserpSimulation | null = (simId && simulations.get(simId)) || null;
      const cancelledInUerp = !!simulation && (simulation.cancelada || simulation.anulada);
      if (i === 0) {
        const detail = detailByExternalId.get(ec.externalId);
        return { id: ec.id, externalId: ec.externalId, missing: detail === null, unlinkedInUerp: false, simulation, cancelledInUerp };
      }
      const unlinkedInUerp = mainDetail !== null && !mainSecondaryIds.has(String(ec.externalId));
      return { id: ec.id, externalId: ec.externalId, missing: false, unlinkedInUerp, simulation, cancelledInUerp };
    });

    // Removal proposals: contracts that left UERP (simulação cancelada/anulada, contrato que
    // sumiu, ou desvinculado do principal) — list what would be retired, but never touch
    // anything here. O arquivamento só acontece via
    // POST /events/:id/contracts/:contractId/confirm-removal, depois do operador confirmar — e
    // mesmo ali nada é apagado de verdade (ver archiveContract).
    const pendingRemovals: {
      contractId: string; externalId: string; clientCode: string; startDate: string;
      reason: RemovalReason;
      simulation: UserpSimulation | null;
      items: { id: string; name: string; category: string; quantity: number }[];
    }[] = [];
    for (let i = 0; i < contractHealth.length; i++) {
      const h = contractHealth[i];
      let reason: RemovalReason | null = null;
      if (h.simulation?.cancelada) {
        // A simulação do contrato foi cancelada na Userp — é a explicação de verdade, tem
        // precedência sobre "sumiu"/"desvinculado" (que são só o efeito dela).
        reason = 'cancelled';
      } else if (h.simulation?.anulada) {
        reason = 'annulled';
      } else if (i === 0 && h.missing) {
        // Primary contract: a direct lookup is meaningful, but double-check via contratoStatus
        // to distinguish a real 404 from a transient error before proposing removal.
        const status = await contratoStatus(Number(h.externalId));
        if (status === 'not_found') reason = 'missing';
      } else if (i > 0 && h.unlinkedInUerp) {
        // Secondary contract: already confirmed via the primary's own secondary[] list above —
        // no further (unreliable) standalone lookup needed.
        reason = 'unlinked';
      }
      if (!reason) continue;
      const ec = eventContracts.find((c: any) => c.id === h.id);
      const items = await (prisma as any).eventItem.findMany({
        where: { eventId, sourceContractId: h.externalId },
        select: { id: true, name: true, category: true, quantity: true },
      });
      pendingRemovals.push({
        contractId: h.id, externalId: h.externalId,
        clientCode: ec?.clientCode ?? '', startDate: ec?.startDate ?? '',
        reason, simulation: h.simulation,
        items,
      });
    }

    // Live product list (by name, lowercased) for every contract that's still linked and
    // valid (main + secondaries not flagged missing/unlinked) — built once, reused below by
    // both the reconciliation (add-missing) and removal-detection (drop-orphaned) passes.
    const liveNamesByContract = new Map<string, Set<string>>();
    for (let i = 0; i < contractHealth.length; i++) {
      const h = contractHealth[i];
      if (h.missing || h.unlinkedInUerp || h.cancelledInUerp) continue; // gone entirely — handled by pendingRemovals above
      const liveProducts: any[] | undefined = i === 0
        ? detailByExternalId.get(h.externalId)?.main?.produtos
        : (mainDetail?.secondary ?? []).find((s: any) => String(s.codlocacontrato || '') === String(h.externalId))?.produtos;
      if (!liveProducts) continue; // couldn't verify this contract's current product list — inconclusive
      liveNamesByContract.set(
        h.externalId,
        new Set(liveProducts.map((p: any) => String(p.name || p.details?.description || '').trim().toLowerCase()))
      );
    }
    // Union across all valid contracts — checking removal-eligibility against this instead of
    // only the item's own recorded sourceContractId avoids false positives when that field is
    // stale/wrong (e.g. items imported before per-item contract tracking existed): a product
    // that's live under a DIFFERENT valid contract than the one it happens to be tagged with
    // must never be proposed for removal.
    const allLiveNames = new Set<string>();
    for (const set of liveNamesByContract.values()) for (const n of set) allLiveNames.add(n);
    const validExternalIds = [...liveNamesByContract.keys()];

    // Quantidade líquida por produto somando TODOS os contratos válidos (principal +
    // secundários) — mesmo critério aditivo do buildItemsSnapshot usado pelo sync principal.
    // Sem isso, um produto descontratado via contrato secundário (qtde negativa lá, cujo saldo
    // com o principal já fica <= 0 e por isso o sync diário remove o EventItem corretamente)
    // era reimportado aqui pela quantidade CRUA de um único contrato (o principal, sempre
    // iterado primeiro) — desfazendo a remoção certa todo santo dia, sempre que alguém abria a
    // página do evento. Bug real de produção: "Pacote de Bebidas 2" oscilando removido/
    // reimportado diariamente num evento com descontratação parcial via contrato secundário.
    const nettedQtyByName = new Map<string, number>();
    for (let i = 0; i < contractHealth.length; i++) {
      const h = contractHealth[i];
      if (!liveNamesByContract.has(h.externalId)) continue;
      const liveProducts: any[] = i === 0
        ? detailByExternalId.get(h.externalId)?.main?.produtos ?? []
        : (mainDetail?.secondary ?? []).find((s: any) => String(s.codlocacontrato || '') === String(h.externalId))?.produtos ?? [];
      for (const p of liveProducts) {
        const key = String(p.name || p.details?.description || '').trim().toLowerCase();
        if (!key) continue;
        nettedQtyByName.set(key, (nettedQtyByName.get(key) ?? 0) + Number(p.qtde || 1));
      }
    }

    // Reconciliation: a live product in a still-valid contract with no matching EventItem
    // anywhere in the event (by name) is imported right now — purely additive, so unlike
    // removal this needs no confirmation step, same as a normal periodic sync would do.
    const reimportedNames: string[] = [];
    if (validExternalIds.length > 0) {
      const existingItems = await (prisma as any).eventItem.findMany({ where: { eventId }, select: { name: true } });
      const existingNames = new Set(existingItems.map((it: any) => it.name.trim().toLowerCase()));

      const [allProducts, eventRecord] = await Promise.all([
        (prisma as any).product.findMany({ include: { services: { include: { service: true } } } }),
        (prisma as any).event.findUnique({ where: { id: eventId }, select: { startAt: true, teardownAt: true } }),
      ]);
      const productByName = new Map<string, any>();
      for (const p of allProducts) productByName.set(p.name.trim().toLowerCase(), p);

      for (let i = 0; i < contractHealth.length; i++) {
        const h = contractHealth[i];
        const liveNames = liveNamesByContract.get(h.externalId);
        if (!liveNames) continue;
        const liveProducts: any[] = i === 0
          ? detailByExternalId.get(h.externalId)?.main?.produtos ?? []
          : (mainDetail?.secondary ?? []).find((s: any) => String(s.codlocacontrato || '') === String(h.externalId))?.produtos ?? [];

        for (const p of liveProducts) {
          const pname = String(p.name || p.details?.description || '').trim();
          if (!pname || existingNames.has(pname.toLowerCase())) continue;

          const product = productByName.get(pname.toLowerCase());
          if (!product) continue; // not in our catalog — nothing we can safely auto-create

          // Saldo líquido entre todos os contratos, não a quantidade crua desta única linha —
          // ver comentário em nettedQtyByName acima. Saldo <= 0 = descontratado, não reimporta.
          const qty = nettedQtyByName.get(pname.toLowerCase()) ?? Number(p.qtde || 1);
          if (qty <= 0) continue;

          const category = mapCategory(product.categoryName) || 'other';
          const newItem = await (prisma as any).eventItem.create({
            data: {
              eventId, productId: product.id, sourceContractId: h.externalId,
              category, name: pname, quantity: qty, unit: p.details?.unity || null,
            },
          });
          existingNames.add(pname.toLowerCase());

          // Devolve o plano já preenchido se esse mesmo nome tinha sido removido por
          // confirm-removal há pouco (ver EventItemRemovalSnapshot) — produto que voltou a
          // existir sob outro contrato não deveria perder respostas/escolhas/horário.
          const snapshot = await (prisma as any).eventItemRemovalSnapshot.findFirst({
            where: { eventId, name: { equals: pname, mode: 'insensitive' } },
            orderBy: { createdAt: 'desc' },
          });
          let restored = false;
          if (snapshot) {
            // answer/escolha/janela vêm de um campo Json — datas voltam como string ISO, não
            // Date, e um questionId de pergunta removida do produto depois quebraria a FK; não
            // deixa um snapshot problemático travar a reconciliação do resto dos itens.
            try {
              const answers = (snapshot.answers as any[]) || [];
              const choices = (snapshot.choices as any[]) || [];
              const serviceWindows = (snapshot.serviceWindows as any[]) || [];
              await prisma.$transaction([
                ...(snapshot.notes || snapshot.serviceStartAt
                  ? [(prisma as any).eventItem.update({
                      where: { id: newItem.id },
                      data: { notes: snapshot.notes, serviceStartAt: snapshot.serviceStartAt, serviceEndAt: snapshot.serviceEndAt },
                    })]
                  : []),
                ...answers.map((a: any) => (prisma as any).eventItemAnswer.create({
                  data: { eventItemId: newItem.id, questionId: a.questionId, answer: a.answer, updatedById: a.updatedById },
                })),
                ...choices.map((c: any) => (prisma as any).eventItemChoice.create({
                  data: {
                    eventItemId: newItem.id, label: c.label, chosen: c.chosen, maxChoices: c.maxChoices,
                    confirmedAt: c.confirmedAt ? new Date(c.confirmedAt) : null, confirmedById: c.confirmedById,
                  },
                })),
                ...serviceWindows.map((w: any) => (prisma as any).eventItemServiceWindow.create({
                  data: { eventItemId: newItem.id, startAt: new Date(w.startAt), endAt: new Date(w.endAt), sortOrder: w.sortOrder },
                })),
                (prisma as any).eventItemRemovalSnapshot.delete({ where: { id: snapshot.id } }),
              ]);
              restored = true;
            } catch (err) {
              console.error(`[sync-events] falha ao restaurar snapshot do item "${pname}" (evento ${eventId}):`, err);
            }
          }
          reimportedNames.push(restored ? `${pname} (plano recuperado)` : pname);

          // Staff: upsert EventService slots (never delete/duplicate — existingSvc short-circuits)
          if (category === 'staff') {
            const staffServices: { id: string; name: string }[] = (product.services || []).map((l: any) => ({
              id: l.service?.id || l.serviceId, name: l.service?.name || '',
            }));
            const eventStartAt: Date = eventRecord?.startAt ?? new Date(`${startDate}T12:00:00`);
            const eventEndBase: Date = eventRecord?.teardownAt ?? eventStartAt;
            const noSalaoResponsavel = await eventIsOnlyLounge3(prisma, eventId);
            for (const svc of staffServices) {
              // Soma com os outros produtos do evento ligados ao mesmo cargo (ver staffQtyFromEvent)
              const unityName = p.details?.unity || null;
              const qtyForService = isHourlyUnit(unityName) ? qty : ((await staffQtyFromEvent(eventId, svc.id)) || qty);
              const allocations = await resolveStaffAllocations(svc, qtyForService, unityName, { noSalaoResponsavel });
              for (const alloc of allocations) {
                const existingSvc = await (prisma as any).eventService.findFirst({ where: { eventId, serviceId: alloc.serviceId } });
                if (existingSvc) {
                  await applyMaxSlots(existingSvc, alloc.maxSlots);
                } else {
                  if (await skipRemovedService(eventId, alloc.serviceId, alloc.maxSlots)) continue;
                  const svcData = await (prisma as any).freelancerService.findUnique({ where: { id: alloc.serviceId } });
                  const startOffset: number = svcData?.startOffsetMinutes ?? -60;
                  const endOffset: number = svcData?.endOffsetMinutes ?? 60;
                  const svcStart = new Date(eventStartAt.getTime() + startOffset * 60_000);
                  const svcEnd = alloc.durationHours != null
                    ? new Date(svcStart.getTime() + alloc.durationHours * 60 * 60_000)
                    : new Date(eventEndBase.getTime() + endOffset * 60_000);
                  await (prisma as any).eventService.create({
                    data: {
                      eventId, serviceId: alloc.serviceId, productName: pname, maxSlots: alloc.maxSlots,
                      valuePerHour: svcData?.hourlyRate ?? 0,
                      startAt: svcStart,
                      endAt: svcEnd,
                      status: 'active',
                    },
                  });
                }
              }
            }
          }
        }
      }

      if (reimportedNames.length > 0) {
        await (prisma as any).eventComment.create({
          data: {
            eventId, userId: null, isSystem: true,
            content: `Reconciliação automática com o Userp: item(ns) ausente(s) no sistema foram reimportados — ${reimportedNames.join(', ')}.`,
          },
        });
      }
    }

    // Individual products dropped from a contract that's still linked and valid (different
    // from the whole-contract case above) — e.g. the contract still exists, but this one
    // product line was removed/replaced in Userp. Same detect-only, confirm-to-delete pattern
    // via POST /events/:id/items/:itemId/confirm-removal.
    //
    // Também inclui item com sourceContractId nulo, DESDE QUE tenha productId — sinal de que
    // veio de sync (nunca é preenchido em item criado manualmente), só que de antes desse campo
    // existir. Sem isso, um item importado nessa janela ficava invisível pra sempre nessa
    // checagem mesmo depois do produto sumir de verdade do contrato na Userp — caso real: um
    // "Pacote de Bebidas 1" (produto antigo, trocado por outro na Userp dentro do MESMO
    // contrato) nunca aparecia como pendência de remoção, e o evento ficava com os dois pra
    // sempre. A verificação contra allLiveNames logo abaixo (união de todos os contratos
    // válidos, não só o que o item aponta) já cobre o caso de falso positivo.
    const pendingItemRemovals: {
      itemId: string; name: string; category: string; quantity: number; contractExternalId: string | null;
    }[] = [];
    if (validExternalIds.length > 0) {
      const itemsFromValidContracts = await (prisma as any).eventItem.findMany({
        where: {
          eventId,
          OR: [
            { sourceContractId: { in: validExternalIds } },
            { sourceContractId: null, productId: { not: null } },
          ],
        },
        select: { id: true, name: true, category: true, quantity: true, sourceContractId: true },
      });
      for (const it of itemsFromValidContracts) {
        if (!allLiveNames.has(it.name.trim().toLowerCase())) {
          pendingItemRemovals.push({
            itemId: it.id, name: it.name, category: it.category, quantity: it.quantity,
            contractExternalId: it.sourceContractId,
          });
        }
      }
    }

    // Quantidade dos itens que já existem x soma dos contratos VÁLIDOS (principal + secundários
    // vigentes — o filtro está em fetchContratoDetails). Antes só o sync diário (05h) corrigia isso:
    // abrir o evento não comparava nada, então uma quantidade errada ficava na tela até o dia
    // seguinte. Só compara nomes que existem dos dois lados (item faltando/sobrando já tem fluxo
    // próprio) e nunca com remoção de contrato pendente, que precisa ser resolvida antes.
    const quantityDiffs: { name: string; from: number; to: number }[] = [];
    const hasHealthIssue = pendingRemovals.length > 0 || contractHealth.some((h: any) => h.missing || h.unlinkedInUerp);
    if (mainDetail?.main && !hasHealthIssue) {
      const snap = buildItemsSnapshot([{ ...mainDetail.main, _secondary: mainDetail.secondary ?? [] }]);
      const dbItems = await (prisma as any).eventItem.findMany({ where: { eventId }, select: { name: true, quantity: true } });
      const norm = (n: string) => String(n || '').trim().toLowerCase();
      const dbSum = new Map<string, number>();
      for (const i of dbItems) dbSum.set(norm(i.name), (dbSum.get(norm(i.name)) ?? 0) + i.quantity);
      const snapSum = new Map<string, number>();
      for (const i of snap) snapSum.set(norm(i.name), (snapSum.get(norm(i.name)) ?? 0) + i.qty);
      for (const [name, to] of snapSum) {
        const from = dbSum.get(name);
        if (from !== undefined && to > 0 && from !== to) quantityDiffs.push({ name, from, to });
      }
    }
    const quantityOnly = secondaryPending.length === 0 && quantityDiffs.length > 0;

    if (secondaryPending.length === 0 && quantityDiffs.length === 0) {
      return { success: true, status: 'up_to_date', contractHealth, pendingRemovals, pendingItemRemovals };
    }

    const pendingContracts: any[] = [];
    if (quantityOnly) {
      pendingContracts.push({ ...mainDetail.main, _secondary: mainDetail.secondary ?? [] });
    }

    // For secondary-triggered updates, push the parent main contract (with full secondary list)
    // so buildItemsSnapshot sees all products. Secondary contracts can't be fetched individually.
    for (const { mainDetail } of secondaryPending) {
      const mainId = String(mainDetail.main?.codlocacontrato || '');
      if (!pendingContracts.find((p: any) => String(p.codlocacontrato) === mainId)) {
        pendingContracts.push({ ...mainDetail.main, _secondary: mainDetail.secondary });
      }
    }

    if (pendingContracts.length === 0) {
      return { success: true, status: 'up_to_date', contractHealth, pendingRemovals, pendingItemRemovals };
    }

    // 6. Build preview (same structure as sync-preview) so frontend can pass to sync-import
    const [allProducts, allVenues] = await Promise.all([
      (prisma as any).product.findMany({ include: { services: { include: { service: true } } } }),
      (prisma as any).venue.findMany({ where: { employerId } }),
    ]);

    const productByExtId = new Map<string, any>();
    const productByName = new Map<string, any>();
    for (const p of allProducts) {
      if (p.externalId) productByExtId.set(String(p.externalId), p);
      productByName.set(p.name.trim().toLowerCase(), p);
    }
    const venueByName = new Map<string, any>();
    for (const v of allVenues) venueByName.set(v.name.trim().toLowerCase(), v);

    const clientName = pendingContracts[0]?.razaosocial || pendingContracts[0]?.cliente_info?.razaosocial || clientCode;
    const newContractIds = pendingContracts.map((c: any) => String(c.codlocacontrato || ''));
    const rawItems = buildItemsSnapshot(pendingContracts);
    const blockingReasons: string[] = [];
    const previewItems: PreviewEventItem[] = [];

    for (const ri of rawItems) {
      let product: any = null;
      if (ri.externalProductCode) product = productByExtId.get(ri.externalProductCode);
      if (!product) product = productByName.get(ri.name.trim().toLowerCase());
      const category = product ? mapCategory(product.categoryName) : mapCategory(ri.categoryName);
      const venueMatch = venueByName.get(ri.name.trim().toLowerCase());

      if (venueMatch) {
        previewItems.push({
          name: ri.name, qty: ri.qty, unit: ri.unit,
          externalProductCode: ri.externalProductCode,
          occurrenceIndex: ri.occurrenceIndex,
          category: 'venue',
          productId: null, productName: null,
          venueId: venueMatch.id, venueName: venueMatch.name,
          subitems: [], staffServices: [],
          missing: false, missingReason: '',
          sourceContractExternalId: ri.sourceContractExternalId,
        });
        continue;
      }

      let missing = false;
      let missingReason = '';
      if (!product) {
        missing = true;
        missingReason = `Produto "${ri.name}" não encontrado.`;
        blockingReasons.push(missingReason);
      }

      const subitems = product?.subitems || [];
      const staffServices = (product?.services || []).map((l: any) => ({
        id: l.service?.id || l.serviceId,
        name: l.service?.name || '',
      }));
      const resolvedCategory = category || 'unknown';

      if (!missing && resolvedCategory === 'staff' && staffServices.length === 0) {
        missing = true;
        missingReason = `Produto de equipe "${ri.name}" sem serviço vinculado.`;
        blockingReasons.push(missingReason);
      }

      previewItems.push({
        name: ri.name, qty: ri.qty, unit: ri.unit,
        externalProductCode: ri.externalProductCode,
        occurrenceIndex: ri.occurrenceIndex,
        category: resolvedCategory,
        productId: product?.id || null, productName: product?.name || null,
        venueId: null, venueName: null,
        subitems, staffServices,
        missing, missingReason,
        sourceContractExternalId: ri.sourceContractExternalId,
      });
    }

    const duplicateNames = [...new Set(
      previewItems.filter(i => i.occurrenceIndex > 0).map(i => i.name)
    )];
    const preview: PreviewEvent = {
      key: `${clientCode}__${startDate}`,
      clientCode, startDate, clientName,
      existingEventId: eventId,
      action: 'update',
      contractIds: newContractIds,
      items: previewItems,
      canImport: blockingReasons.length === 0,
      blockingReasons,
      hasDuplicates: duplicateNames.length > 0,
      duplicateNames,
    };

    // Só quantidades divergentes (nenhum contrato novo): aplica sozinho, pela MESMA importação que o
    // sync diário usa (sync-import), só pra este evento. Se não puder (importação bloqueada, falha
    // ou já tentou há pouco), cai no fluxo de sempre e oferece o botão de atualizar.
    if (quantityOnly && preview.canImport && !quantitySyncLock.has(eventId)
        && Date.now() - (lastQuantitySync.get(eventId) ?? 0) > QUANTITY_SYNC_MIN_GAP_MS) {
      quantitySyncLock.add(eventId);
      lastQuantitySync.set(eventId, Date.now());
      try {
        const inj = await app.inject({
          method: 'POST',
          url: '/api/v2/events/sync-import',
          headers: {
            'content-type': 'application/json',
            cookie: (request.headers.cookie as string) ?? '',
            ...(request.headers.authorization ? { authorization: request.headers.authorization as string } : {}),
          },
          payload: { previews: [preview], groupDuplicates: false },
        });
        const body = inj.statusCode === 200 ? JSON.parse(inj.payload || '{}') : null;
        if (body?.success && !(body.errors?.length)) {
          return { success: true, status: 'synced', quantityChanges: quantityDiffs, contractHealth, pendingRemovals, pendingItemRemovals };
        }
      } catch (err: any) {
        console.error(`[userp-status] falha ao atualizar quantidades do evento ${eventId}:`, err.message);
      } finally {
        quantitySyncLock.delete(eventId);
      }
    }
    if (quantityOnly && quantitySyncLock.has(eventId)) {
      return { success: true, status: 'up_to_date', contractHealth, pendingRemovals, pendingItemRemovals };
    }

    // Build display list: new main contracts + newly-discovered secondary contracts
    const mainContractDisplayIds = new Set(
      pendingContracts
        .filter((c: any) => !secondaryPending.some(s => String(s.mainDetail.main?.codlocacontrato) === String(c.codlocacontrato)))
        .map((c: any) => String(c.codlocacontrato))
    );
    const displayContracts = quantityOnly
      ? [{
          id: String(mainDetail.main.codlocacontrato),
          clientName: `Quantidades diferentes da Userp: ${quantityDiffs.map(d => `${d.name} ${d.from}→${d.to}`).join(', ')}`,
          startDate,
        }]
      : [
      ...pendingContracts
        .filter((c: any) => mainContractDisplayIds.has(String(c.codlocacontrato)))
        .map((c: any) => ({
          id: String(c.codlocacontrato),
          clientName: c.razaosocial || c.cliente_info?.razaosocial || clientCode,
          startDate: String(c.data_checkin || '').slice(0, 10) || startDate,
        })),
      ...secondaryPending.map(({ secId, mainDetail }) => ({
        id: secId,
        clientName: `Complemento do contrato #${mainDetail.main?.codlocacontrato}`,
        startDate,
      })),
    ];

    return {
      success: true,
      status: 'pending',
      pendingContracts: displayContracts,
      preview,
      contractHealth,
      pendingRemovals,
      pendingItemRemovals,
    };
  });

  // POST /events/:id/items/:itemId/confirm-removal — operator-confirmed removal of a single
  // item whose product dropped off a contract that's still linked and otherwise valid
  // (contrast with confirm-removal below, which removes an entire contract).
  app.post('/events/:id/items/:itemId/confirm-removal', { preHandler: requireAuth }, async (request, reply) => {
    const { id: eventId, itemId } = request.params as { id: string; itemId: string };
    const user = (request as any).user;

    const eventForGuard = await prisma.event.findUnique({ where: { id: eventId }, select: { status: true } });
    if (eventForGuard?.status === 'encerrado' || eventForGuard?.status === 'cancelled') {
      return reply.status(409).send({ error: 'Evento encerrado — não é mais possível alterar contratos/itens.' });
    }

    const item = await (prisma as any).eventItem.findFirst({ where: { id: itemId, eventId } });
    if (!item) return reply.status(404).send({ error: 'Item não encontrado neste evento.' });
    // sourceContractId nulo só bloqueia aqui se o item também não tiver productId — aí sim é
    // provavelmente manual, nunca veio de sync, e não faz sentido "confirmar remoção contra o
    // Userp" dele. Item com productId e sourceContractId nulo é sync de antes desse campo
    // existir (ver pendingItemRemovals acima) — a re-checagem abaixo já confirma contra TODOS
    // os contratos válidos do evento antes de apagar, então não depende desse campo.
    if (!item.sourceContractId && !item.productId) {
      return reply.status(400).send({ error: 'Este item não tem contrato de origem registrado.' });
    }

    try {
      await getUserpToken();
    } catch (e: any) {
      return reply.status(400).send({ error: e.message });
    }

    // Re-check right before deleting against the UNION of every still-valid contract linked to
    // this event (not just item.sourceContractId's own one) — that field can be stale/wrong for
    // items imported before per-item contract tracking existed, and trusting it alone here would
    // risk deleting a product that's actually still live under a different valid contract.
    const eventContracts = await (prisma as any).eventContract.findMany({ where: { eventId }, orderBy: { createdAt: 'asc' } });
    const mainExternalId = eventContracts[0]?.externalId;
    const mainDetail = mainExternalId ? await fetchContratoDetails(Number(mainExternalId)) : null;
    if (!mainDetail) {
      return reply.status(409).send({ error: 'Não foi possível confirmar o estado atual no Userp — remoção cancelada.' });
    }
    const mainSecondaryIds = new Set((mainDetail.secondary ?? []).map((s: any) => String(s.codlocacontrato || '')));
    const allLiveNames = new Set<string>();
    for (const p of mainDetail.main?.produtos ?? []) {
      allLiveNames.add(String(p.name || p.details?.description || '').trim().toLowerCase());
    }
    for (const ec of eventContracts.slice(1)) {
      if (!mainSecondaryIds.has(String(ec.externalId))) continue; // unlinked — not part of the valid union
      const secProducts = (mainDetail.secondary ?? []).find((s: any) => String(s.codlocacontrato || '') === String(ec.externalId))?.produtos ?? [];
      for (const p of secProducts) {
        allLiveNames.add(String(p.name || p.details?.description || '').trim().toLowerCase());
      }
    }
    if (allLiveNames.has(item.name.trim().toLowerCase())) {
      return reply.status(409).send({ error: 'Este produto voltou a existir num contrato válido do Userp — remoção cancelada.' });
    }

    // KitchenEventMenu.eventItemId has no cascade rule — null it out before deleting the item.
    await (prisma as any).kitchenEventMenu.updateMany({ where: { eventItemId: item.id }, data: { eventItemId: null } });
    await (prisma as any).eventItem.delete({ where: { id: item.id } });

    const categoryLabel: Record<string, string> = { ab: 'A&B', infra: 'Infraestrutura', staff: 'Mão de Obra', venue: 'Local' };
    await (prisma as any).eventComment.create({
      data: {
        eventId, userId: user.id || null, isSystem: true,
        content: `Item "${item.name}" (${categoryLabel[item.category] || item.category}, qtd. ${item.quantity}) não foi mais encontrado ${item.sourceContractId ? `no contrato ${item.sourceContractId}` : 'em nenhum contrato válido'} do Userp e foi removido por ${user.name || user.email}.`,
      },
    });

    return { success: true };
  });

  // POST /events/:id/contracts/:contractId/confirm-removal — operator-confirmed removal of a
  // contract that no longer exists in Userp, plus the items it contributed to A&B/Infra/Staff.
  app.post('/events/:id/contracts/:contractId/confirm-removal', { preHandler: requireAuth }, async (request, reply) => {
    const { id: eventId, contractId } = request.params as { id: string; contractId: string };
    const user = (request as any).user;

    const eventForGuard = await prisma.event.findUnique({ where: { id: eventId }, select: { status: true } });
    if (eventForGuard?.status === 'encerrado' || eventForGuard?.status === 'cancelled') {
      return reply.status(409).send({ error: 'Evento encerrado — não é mais possível alterar contratos/itens.' });
    }

    const contract = await (prisma as any).eventContract.findFirst({ where: { id: contractId, eventId } });
    if (!contract) return reply.status(404).send({ error: 'Contrato não encontrado neste evento.' });

    try {
      await getUserpToken();
    } catch (e: any) {
      return reply.status(400).send({ error: e.message });
    }

    // Re-avalia na hora de confirmar — evita retirar algo que voltou desde que a proposta foi
    // mostrada. Simulação cancelada/anulada na Userp tem precedência (é a causa real).
    const eventContracts = await (prisma as any).eventContract.findMany({ where: { eventId }, orderBy: { createdAt: 'asc' } });
    const verdict = await verifyContractRemoval(eventContracts, contract);
    if (!verdict.ok) return reply.status(409).send({ error: verdict.message });

    // Nada é apagado de verdade: contrato + itens + escolhas/respostas (com histórico) + horários
    // + comentários + vagas + vínculos da cozinha ficam em EventContractArchive e podem ser
    // restaurados (POST .../contract-archives/:archiveId/restore).
    const { archive, items } = await archiveContract(prisma, {
      eventId, contract, reason: verdict.reason, simulation: verdict.simulation, user,
    });

    // Achado real: contrato removido cujos produtos continuavam vigentes sob OUTRO contrato do
    // mesmo evento — a reconciliação automática (no próximo sync) recriava o mesmo item minutos
    // depois, mas em branco, perdendo tudo que já tinha sido preenchido (respostas, escolhas,
    // horário de serviço). Guarda um snapshot por item pra essa reconciliação poder devolver o
    // que já existia (o arquivo acima continua com o original completo, pra restauração manual).
    const itemsWithPlanData = items.filter((i: any) =>
      i.answers.length > 0 || i.choices.length > 0 || i.serviceWindows.length > 0 || i.serviceStartAt || i.notes
    );
    if (itemsWithPlanData.length > 0) {
      await (prisma as any).eventItemRemovalSnapshot.createMany({
        data: itemsWithPlanData.map((i: any) => ({
          eventId, name: i.name, notes: i.notes,
          serviceStartAt: i.serviceStartAt, serviceEndAt: i.serviceEndAt,
          answers: i.answers.map((a: any) => ({ questionId: a.questionId, answer: a.answer, updatedById: a.updatedById })),
          choices: i.choices.map((c: any) => ({ label: c.label, chosen: c.chosen, maxChoices: c.maxChoices, confirmedAt: c.confirmedAt, confirmedById: c.confirmedById })),
          serviceWindows: i.serviceWindows.map((w: any) => ({ startAt: w.startAt, endAt: w.endAt, sortOrder: w.sortOrder })),
        })),
      });
    }

    // Sem nenhum contrato sobrando, o evento não representa mais nada real no Userp — sem
    // isso ele ficava "Confirmado" pra sempre e nunca saía do calendário, mesmo depois do
    // único contrato que o sustentava ser removido (nem por sync automático nem manual: nada
    // além do EventContract em si era tocado aqui).
    const remainingContracts = await (prisma as any).eventContract.count({ where: { eventId } });
    const willCancelEvent = remainingContracts === 0;
    if (willCancelEvent) {
      const before = await prisma.event.findUnique({ where: { id: eventId }, select: { status: true } });
      await prisma.event.update({ where: { id: eventId }, data: { status: 'cancelled' as any } });
      await (prisma as any).eventContractArchive.update({ where: { id: archive.id }, data: { eventStatusBefore: before?.status ?? null } });
      // Evento cancelado → vagas e candidaturas canceladas (com retrato pra recuperar) + aviso aos freelancers.
      try { await cancelEventVagas(prisma, eventId, { notify: true, userId: user.id || null, reason: 'último contrato removido do evento' }); }
      catch (err: any) { console.error(`[sync-events] falha ao cancelar vagas do evento ${eventId}:`, err.message); }
    }

    const categoryLabel: Record<string, string> = { ab: 'A&B', infra: 'Infraestrutura', staff: 'Mão de Obra', venue: 'Local' };
    const lines = [
      `${describeRemovalReason(verdict.reason, contract.externalId, verdict.simulation)} Retirado do sistema por ${user.name || user.email}.`,
      'Nada foi apagado: o contrato e os itens ficaram arquivados, com escolhas, respostas e comentários, e podem ser restaurados.',
    ];
    if (items.length > 0) {
      lines.push('');
      lines.push('Itens arquivados:');
      items.forEach((i: any) => lines.push(`- ${i.name} (${categoryLabel[i.category] || i.category}) — qtd. ${i.quantity}`));
    } else {
      lines.push('Nenhum item vinculado a esse contrato.');
    }
    if (willCancelEvent) {
      lines.push('');
      lines.push('Este era o último contrato do evento — evento marcado como Cancelado automaticamente.');
    }

    await (prisma as any).eventComment.create({
      data: { eventId, userId: user.id || null, isSystem: true, content: lines.join('\n') },
    });

    return { success: true, removedItems: items.length, eventCancelled: willCancelEvent, archiveId: archive.id };
  });

  // GET /events/:id/contract-archives — contratos retirados do evento (cancelados/anulados/
  // removidos) que ainda podem ser restaurados, com o resumo do que cada um guarda.
  app.get('/events/:id/contract-archives', { preHandler: requireAuth }, async (request) => {
    const { id: eventId } = request.params as { id: string };
    const rows = await (prisma as any).eventContractArchive.findMany({
      where: { eventId },
      orderBy: { archivedAt: 'desc' },
    });
    return {
      success: true,
      archives: rows.map((a: any) => ({
        id: a.id,
        contractExternalId: a.contractExternalId,
        reason: a.reason,
        reasonDetail: a.reasonDetail,
        archivedAt: a.archivedAt,
        archivedByName: a.archivedByName,
        restoredAt: a.restoredAt,
        restoredByName: a.restoredByName,
        items: (a.items as any[]).map(s => ({
          name: s.item.name, category: s.item.category, quantity: s.item.quantity,
          answers: s.answers.length, choices: s.choices.length, comments: s.comments.length,
        })),
      })),
    };
  });

  // POST /events/:id/contract-archives/:archiveId/restore — devolve o contrato arquivado e tudo
  // que dependia dele (mesmos ids). Recusa se o contrato já foi vinculado a outro evento.
  app.post('/events/:id/contract-archives/:archiveId/restore', { preHandler: requireAuth }, async (request, reply) => {
    const { id: eventId, archiveId } = request.params as { id: string; archiveId: string };
    const user = (request as any).user;
    const result = await restoreContractArchive(prisma, archiveId, eventId, user);
    if ('error' in result) return reply.status((result as { status: number }).status).send({ error: result.error });

    // Evento reaberto → as vagas que o cancelamento fechou voltam a ficar disponíveis. As mesmas
    // pessoas NÃO são reaprovadas sozinhas (foram avisadas do cancelamento): o operador decide em
    // POST /events/:id/vagas/restore { reassign: true }.
    let vagasReabertas = 0;
    if (result.reopened) {
      try { vagasReabertas = (await restoreEventVagas(prisma, eventId, { reassign: false, userId: user.id || null })).reactivatedServices; }
      catch (err: any) { console.error(`[sync-events] falha ao reabrir vagas do evento ${eventId}:`, err.message); }
    }

    await (prisma as any).eventComment.create({
      data: {
        eventId, userId: user.id || null, isSystem: true,
        content: `Contrato ${result.archive.contractExternalId} restaurado por ${user.name || user.email} — ${result.restoredItems} item(ns) de volta, com escolhas, respostas e comentários.${result.reopened ? ' Evento reaberto.' : ''}${vagasReabertas ? ` ${vagasReabertas} vaga(s) de freelancer reaberta(s) — os freelancers que estavam nelas continuam cancelados até alguém religá-los (POST /events/:id/vagas/restore).` : ''}${result.skippedAnswers ? ` ${result.skippedAnswers} resposta(s) ignorada(s) porque a pergunta do produto não existe mais.` : ''}`,
      },
    });
    return { success: true, restoredItems: result.restoredItems, reopened: result.reopened };
  });

  // GET /events/:id/sync-history
  app.get('/events/:id/sync-history', { preHandler: requireAuth }, async (request) => {
    const { id } = request.params as { id: string };
    const logs = await (prisma as any).eventSyncLog.findMany({
      where: { eventId: id },
      orderBy: { syncedAt: 'desc' },
    });
    return { success: true, logs };
  });

  // GET /events/:id/contract-users — usuários vinculados aos contratos do evento no Userp
  // (tb_loca_contrato_usuarios), exibidos na aba Pessoas. Um mesmo usuário pode aparecer em
  // mais de um contrato (principal + secundários) — dedupe por usuarioId, mantendo a lista de
  // contratos em que ele aparece pra dar contexto.
  app.get('/events/:id/contract-users', { preHandler: requireAuth }, async (request) => {
    const { id } = request.params as { id: string };
    const contracts = await (prisma as any).eventContract.findMany({
      where: { eventId: id },
      select: { id: true, externalId: true, users: true },
    });

    const byUsuarioId = new Map<number, any>();
    for (const c of contracts) {
      for (const u of c.users) {
        const existing = byUsuarioId.get(u.usuarioId);
        if (existing) {
          existing.contracts.push(c.externalId);
        } else {
          byUsuarioId.set(u.usuarioId, {
            usuarioId: u.usuarioId,
            nome: u.nome,
            telefone: u.telefone,
            email: u.email,
            documento: u.documento,
            acessaApp: u.acessaApp,
            acessaUnidade: u.acessaUnidade,
            acessoConsultivo: u.acessoConsultivo,
            contracts: [c.externalId],
          });
        }
      }
    }

    return { success: true, users: [...byUsuarioId.values()] };
  });

  // GET /events/:id/items — items contratados
  app.get('/events/:id/items', { preHandler: requireAuth }, async (request) => {
    const { id } = request.params as { id: string };
    const items = await (prisma as any).eventItem.findMany({
      where: { eventId: id },
      include: {
        choices: true,
        slots: true,
        product: { include: { questions: { orderBy: { order: 'asc' } } } },
        answers: { include: { updatedBy: { select: { id: true, name: true } } } },
        serviceWindows: { orderBy: { sortOrder: 'asc' } },
      },
      orderBy: { category: 'asc' },
    });
    const itemsWithWindows = items.map((item: any) => ({ ...item, windows: mergeServiceWindows(item) }));
    return { success: true, items: itemsWithWindows };
  });

  // PATCH /events/:id/items/:itemId/service-times — até 3 janelas de horário de serviço do
  // item (A&B/Entretenimento) — ex.: 20h-21h + 21h30-22h + 22h30-23h30. Exibido no cronograma
  // como merge visual; não cria EventSchedule (ver schedules.ts). A janela mais cedo sempre fica
  // em serviceStartAt/serviceEndAt (compat com TELA COZINHA e âncora do plano de cozinha, que só
  // leem esses dois campos); as demais em EventItemServiceWindow.
  app.patch('/events/:id/items/:itemId/service-times', { preHandler: requireAuth }, async (request, reply) => {
    const { id: eventId, itemId } = request.params as { id: string; itemId: string };
    const user = (request as any).user;
    const { windows } = request.body as { windows: { startAt: string; endAt: string }[] };

    if (!Array.isArray(windows)) return reply.status(400).send({ error: 'Lista de horários inválida.' });
    if (windows.length > 3) return reply.status(400).send({ error: 'No máximo 3 janelas de horário.' });

    const item = await (prisma as any).eventItem.findFirst({
      where: { id: itemId, eventId },
      select: { id: true, name: true, serviceStartAt: true, serviceEndAt: true, serviceWindows: { orderBy: { sortOrder: 'asc' } } },
    });
    if (!item) return reply.status(404).send({ error: 'Item não encontrado neste evento.' });

    const parsed: { startAt: Date; endAt: Date }[] = [];
    for (const w of windows) {
      const start = new Date(w.startAt);
      const end = new Date(w.endAt);
      if (isNaN(start.getTime())) return reply.status(400).send({ error: 'Horário de início inválido.' });
      if (isNaN(end.getTime())) return reply.status(400).send({ error: 'Horário de fim inválido.' });
      if (end <= start) return reply.status(400).send({ error: 'O horário de fim deve ser depois do início.' });
      parsed.push({ startAt: start, endAt: end });
    }
    parsed.sort((a, b) => a.startAt.getTime() - b.startAt.getTime());

    const [first, ...rest] = parsed;

    await prisma.$transaction([
      (prisma as any).eventItem.update({
        where: { id: itemId },
        data: {
          serviceStartAt: first?.startAt ?? null,
          serviceEndAt: first?.endAt ?? null,
          serviceTimesUpdatedAt: new Date(),
          serviceTimesUpdatedById: user?.id ?? null,
        },
      }),
      (prisma as any).eventItemServiceWindow.deleteMany({ where: { eventItemId: itemId } }),
      ...(rest.length > 0
        ? [
            (prisma as any).eventItemServiceWindow.createMany({
              data: rest.map((w, idx) => ({ eventItemId: itemId, startAt: w.startAt, endAt: w.endAt, sortOrder: idx + 1 })),
            }),
          ]
        : []),
    ]);

    // TELA COZINHA: se este item já tem saídas programadas na sequência (KitchenServicePlanEntry
    // vinculada por eventItemId), desloca todas elas pelo mesmo delta do horário de início —
    // preserva o espaçamento já planejado entre os itens (o "contexto"), só move o bloco inteiro
    // junto com o novo horário do A&B, em vez de deixar a cozinha desalinhada ou exigir reajustar
    // item por item. Mesmo princípio do deslocamento em cascata quando o âncora do plano muda
    // (POST .../plan) — aqui é escopado só às saídas deste item específico, não o plano inteiro.
    const oldStart = item.serviceStartAt;
    const newStart = first?.startAt ?? null;
    if (oldStart && newStart && newStart.getTime() !== oldStart.getTime()) {
      const delta = newStart.getTime() - oldStart.getTime();
      const kitchenEntries = await (prisma as any).kitchenServicePlanEntry.findMany({
        where: { eventItemId: itemId },
        select: { id: true, serveAt: true, planId: true },
      });
      if (kitchenEntries.length > 0) {
        await prisma.$transaction(
          kitchenEntries.map((e: any) => (prisma as any).kitchenServicePlanEntry.update({
            where: { id: e.id },
            data: { serveAt: new Date(e.serveAt.getTime() + delta) },
          }))
        );
        const deltaMin = Math.round(delta / 60_000);
        try {
          await (prisma as any).kitchenServicePlanLog.create({
            data: {
              planId: kitchenEntries[0].planId,
              action: 'shift',
              detail: `Horário de serviço de "${item.name}" mudou — ${kitchenEntries.length} saída(s) já programada(s) na sequência deslocada(s) em ${deltaMin >= 0 ? '+' : ''}${deltaMin} min`,
              userId: user?.id ?? null,
              userName: user?.name || user?.email || null,
            },
          });
        } catch (err) {
          // Nunca lança — falha ao gravar o log não pode impedir a alteração de horário em si.
          console.error('[sync-events] falha ao gravar log do plano de cozinha:', err);
        }
        // Avisa PCs com a TELA COZINHA aberta pra esse evento, na hora, em vez de esperar o poll.
        publishKitchenEvent(eventId, 'plan-changed');
      }
    }

    const updated = await (prisma as any).eventItem.findUnique({
      where: { id: itemId },
      include: { serviceWindows: { orderBy: { sortOrder: 'asc' } } },
    });

    // Registro de auditoria no próprio item, mesmo padrão do histórico de cronograma.
    const fmt = (d: Date | null) =>
      d ? d.toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: 'America/Sao_Paulo' }) : '—';
    const fmtWindows = (ws: { startAt: Date; endAt: Date }[]) =>
      ws.length === 0 ? 'sem horário' : ws.map(w => `${fmt(w.startAt)} → ${fmt(w.endAt)}`).join(' + ');
    const antes = fmtWindows(mergeServiceWindows(item));
    const depois = fmtWindows(parsed);
    await (prisma as any).eventComment.create({
      data: {
        eventId,
        eventItemId: itemId,
        userId: user?.id ?? null,
        isSystem: true,
        content: `Horário de serviço alterado por ${user?.name || user?.email || 'sistema'}: ${antes} → ${depois}`,
      },
    });

    return { success: true, item: { ...updated, windows: mergeServiceWindows(updated) } };
  });

  // PATCH /events/:id/items/:itemId/choices — save client choices with history
  app.patch('/events/:id/items/:itemId/choices', { preHandler: requireAuth }, async (request, reply) => {
    const { itemId } = request.params as { id: string; itemId: string };
    const user = (request as any).user;
    const { choices } = request.body as { choices: { label: string; chosen: string[] }[] };
    for (const c of choices) {
      const existing = await (prisma as any).eventItemChoice.findFirst({ where: { eventItemId: itemId, label: c.label } });
      if (!existing) continue;
      const before: string[] = existing.chosen ?? [];
      // Making a selection auto-confirms the choice (no separate confirm step);
      // clearing the selection reverts it to pending.
      const hasSelection = (c.chosen?.length ?? 0) > 0;
      await (prisma as any).eventItemChoice.update({
        where: { id: existing.id },
        data: {
          chosen: c.chosen,
          confirmedAt: hasSelection ? new Date() : null,
          confirmedById: hasSelection ? (user?.id ?? null) : null,
        },
      });
      await (prisma as any).eventItemChoiceHistory.create({
        data: { choiceId: existing.id, before, after: c.chosen, userId: user?.id ?? null },
      });
    }
    return { success: true };
  });

  // POST /events/:id/items/:itemId/choices/confirm — confirm current choices
  app.post('/events/:id/items/:itemId/choices/confirm', { preHandler: requireAuth }, async (request, reply) => {
    const { itemId } = request.params as { id: string; itemId: string };
    const user = (request as any).user;
    const now = new Date();
    await (prisma as any).eventItemChoice.updateMany({
      where: { eventItemId: itemId },
      data: { confirmedAt: now, confirmedById: user?.id ?? null },
    });
    return { success: true };
  });

  // GET /events/:id/items/:itemId/choices/:choiceId/history
  app.get('/events/:id/items/:itemId/choices/:choiceId/history', { preHandler: requireAuth }, async (request) => {
    const { choiceId } = request.params as { id: string; itemId: string; choiceId: string };
    const history = await (prisma as any).eventItemChoiceHistory.findMany({
      where: { choiceId },
      include: { user: { select: { id: true, name: true } } },
      orderBy: { createdAt: 'desc' },
    });
    return { success: true, history };
  });

  // PUT /events/:id/items/:itemId/answers/:questionId — upsert answer with history
  app.put('/events/:id/items/:itemId/answers/:questionId', { preHandler: requireAuth }, async (request, reply) => {
    const { itemId, questionId } = request.params as { id: string; itemId: string; questionId: string };
    const user = (request as any).user;
    const { answer } = request.body as { answer: any };
    const existing = await (prisma as any).eventItemAnswer.findUnique({ where: { eventItemId_questionId: { eventItemId: itemId, questionId } } });
    if (existing) {
      await (prisma as any).eventItemAnswer.update({ where: { id: existing.id }, data: { answer, updatedById: user?.id ?? null } });
      await (prisma as any).eventItemAnswerHistory.create({ data: { answerId: existing.id, before: existing.answer, after: answer, userId: user?.id ?? null } });
    } else {
      const created = await (prisma as any).eventItemAnswer.create({ data: { eventItemId: itemId, questionId, answer, updatedById: user?.id ?? null } });
      await (prisma as any).eventItemAnswerHistory.create({ data: { answerId: created.id, before: null, after: answer, userId: user?.id ?? null } });
    }
    return { success: true };
  });

  // GET /events/:id/items/:itemId/comments — all comments including soft-deleted (history)
  app.get('/events/:id/items/:itemId/comments', { preHandler: requireAuth }, async (request) => {
    const { itemId } = request.params as { id: string; itemId: string };
    const comments = await (prisma as any).eventComment.findMany({
      where: { eventItemId: itemId },
      include: {
        user: { select: { id: true, name: true } },
        deletedBy: { select: { id: true, name: true } },
      },
      orderBy: { createdAt: 'asc' },
    });
    return { success: true, comments };
  });

  // POST /events/:id/items/:itemId/comments — add comment
  app.post('/events/:id/items/:itemId/comments', { preHandler: requireAuth }, async (request, reply) => {
    const { id: eventId, itemId } = request.params as { id: string; itemId: string };
    const { content } = request.body as { content: string };
    const user = (request as any).user;
    if (!content?.trim()) return reply.status(400).send({ error: 'Conteúdo obrigatório.' });
    const comment = await (prisma as any).eventComment.create({
      data: { eventId, eventItemId: itemId, userId: user.id, content: content.trim() },
      include: {
        user: { select: { id: true, name: true } },
        deletedBy: { select: { id: true, name: true } },
      },
    });
    return reply.status(201).send({ success: true, comment });
  });

  // DELETE /events/:id/items/:itemId/comments/:commentId — soft-delete
  app.delete('/events/:id/items/:itemId/comments/:commentId', { preHandler: requireAuth }, async (request, reply) => {
    const { commentId } = request.params as { id: string; itemId: string; commentId: string };
    const user = (request as any).user;
    const existing = await (prisma as any).eventComment.findUnique({ where: { id: commentId } });
    if (!existing) return reply.status(404).send({ error: 'Comentário não encontrado.' });
    if (existing.deletedAt) return reply.status(409).send({ error: 'Já excluído.' });
    if (existing.userId !== user.id && user.role !== 'admin') {
      return reply.status(403).send({ error: 'Sem permissão.' });
    }
    const comment = await (prisma as any).eventComment.update({
      where: { id: commentId },
      data: { deletedAt: new Date(), deletedById: user.id },
      include: {
        user: { select: { id: true, name: true } },
        deletedBy: { select: { id: true, name: true } },
      },
    });
    return { success: true, comment };
  });

  // GET /events/:id/items/:itemId/answers — get answers with history
  app.get('/events/:id/items/:itemId/answers', { preHandler: requireAuth }, async (request) => {
    const { itemId } = request.params as { id: string; itemId: string };
    const answers = await (prisma as any).eventItemAnswer.findMany({
      where: { eventItemId: itemId },
      include: {
        updatedBy: { select: { id: true, name: true } },
        history: { include: { user: { select: { id: true, name: true } } }, orderBy: { createdAt: 'desc' } },
      },
    });
    return { success: true, answers };
  });
}

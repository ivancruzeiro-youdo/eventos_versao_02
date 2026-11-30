// Espaços (EventVenue) que deixaram de ser justificados por qualquer contrato do evento — seja
// porque o único contrato que citava o padrão foi arquivado (lib/contract-archive.ts), seja porque
// o contrato mudou de padrão na Userp (sync em routes/sync-events.ts). Recebe o cliente do banco
// por parâmetro pra poder rodar em script.

// Espaços (padrões da Userp) citados por contratos — no principal ou em qualquer secundário,
// mesma regra do sync (collectPadraoIds em sync-events.ts).
// `padroes` (os espaços da simulação) manda; o `padrao_id` do contrato só vale quando `padroes` vem
// vazio. Quando o cliente troca de espaço na Userp, o padrao_id do contrato fica velho (ex.: 106 =
// Lounge 1) e `padroes` traz o espaço atual (107 = Lounge 2) — somar os dois deixava o espaço
// antigo no evento pra sempre (atitude marketing 25/11/2026: 2 em 233 contratos).
export function padraoIdsOf(raws: any[]): Set<string> {
  const ids = new Set<string>();
  const scan = (rc: any) => {
    if (!rc) return;
    const fromList = (rc.padroes || []).map((p: any) => p?.padrao).filter(Boolean).map(String);
    if (fromList.length > 0) fromList.forEach((id: string) => ids.add(id));
    else if (rc.padrao_id) ids.add(String(rc.padrao_id));
  };
  for (const rc of raws) {
    scan(rc);
    for (const sec of rc?._secondary || []) scan(sec);
  }
  return ids;
}

export interface RemovableVenueLink { id: string; venueId: string; name: string }

/** Entre os espaços do evento cujo padrão (Venue.externalId) está em `orphanPadroes`, devolve os
 *  que podem sair sem perder nada: sem layout, sem playlist do Spotify, sem observação e sem
 *  resposta de pergunta EXCLUSIVA dele. Pergunta de espaço compartilhada com outro espaço que
 *  continua no evento não trava — a resposta segue valendo pro que fica (antes, "Vai ter Brinde?"
 *  — ligada ao Lounge 1, 2 e 3 — segurava o Lounge 1 num evento que já era só Lounge 3). */
export async function findRemovableVenueLinks(db: any, eventId: string, orphanPadroes: string[]): Promise<RemovableVenueLink[]> {
  if (orphanPadroes.length === 0) return [];
  const [links, allLinks] = await Promise.all([
    db.eventVenue.findMany({
      where: { eventId, venue: { externalId: { in: orphanPadroes } } },
      select: { id: true, venueId: true, notes: true, venue: { select: { name: true } }, _count: { select: { spotifyPlaylists: true } } },
    }),
    db.eventVenue.findMany({ where: { eventId }, select: { venueId: true } }),
  ]);
  const candidateIds = new Set<string>(links.map((l: any) => l.venueId));
  const keepIds: string[] = allLinks.map((l: any) => l.venueId as string).filter((id: string) => !candidateIds.has(id));

  const out: RemovableVenueLink[] = [];
  for (const l of links) {
    if (l.notes && String(l.notes).trim()) continue;
    const [answers, layouts] = await Promise.all([
      db.eventVenueAnswer.count({
        where: {
          eventId,
          question: {
            venueLinks: { some: { venueId: l.venueId } },
            ...(keepIds.length ? { NOT: { venueLinks: { some: { venueId: { in: keepIds } } } } } : {}),
          },
        },
      }),
      db.eventLayout.count({ where: { eventId, venueId: l.venueId } }),
    ]);
    if (answers === 0 && layouts === 0 && l._count.spotifyPlaylists === 0) out.push({ id: l.id, venueId: l.venueId, name: l.venue?.name ?? '' });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Endereço e regras por espaço usadas nas vagas automáticas (Louça, Responsável de salão)
// ---------------------------------------------------------------------------------------------

/** Chave estável do endereço de um espaço: rua + número, sem acento/pontuação/caixa. Os cadastros
 *  escrevem o mesmo endereço de jeitos diferentes ("Rua Piquiri 390 - Curitiba/PR" no Lounge 1/2,
 *  "Rua Piquiri, 390" no Rooftop) — todos viram "rua piquiri 390". Sem número, usa o texto todo. */
export function addressKey(address: string | null | undefined): string {
  const norm = (address ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!norm) return 'sem-endereco';
  const m = norm.match(/^(.*?)\s(\d+)\b/);
  return m ? `${m[1].trim()} ${m[2]}` : norm;
}

/** Lounge 3 (padrão 123 na Userp) fica em outro endereço e tem regras próprias. */
export const LOUNGE3_PADRAO = '123';
export const isLounge3 = (v: { externalId?: string | null; name?: string | null }) =>
  v.externalId === LOUNGE3_PADRAO || /^lounge\s*3$/i.test((v.name ?? '').trim());

/** O evento acontece SOMENTE no Lounge 3 (todos os espaços vinculados são o Lounge 3)? Evento sem
 *  espaço ou com algum outro espaço junto não conta. */
export async function eventIsOnlyLounge3(db: any, eventId: string): Promise<boolean> {
  const links = await db.eventVenue.findMany({ where: { eventId }, select: { venue: { select: { name: true, externalId: true } } } });
  return links.length > 0 && links.every((l: any) => isLounge3(l.venue ?? {}));
}

/** Endereço (chave) a que um evento pertence pra contar a Louça. Evento em espaços de endereços
 *  diferentes vai pro endereço com mais espaços; empate → ordem alfabética do nome do espaço. */
export async function eventAddressKey(db: any, eventId: string): Promise<string> {
  const links = await db.eventVenue.findMany({ where: { eventId }, select: { venue: { select: { name: true, address: true } } } });
  if (links.length === 0) return 'sem-endereco';
  const byKey = new Map<string, { n: number; first: string }>();
  for (const l of links) {
    const k = addressKey(l.venue?.address);
    const name = l.venue?.name ?? '';
    const cur = byKey.get(k);
    byKey.set(k, { n: (cur?.n ?? 0) + 1, first: cur && cur.first < name ? cur.first : name });
  }
  return [...byKey.entries()].sort((a, b) => b[1].n - a[1].n || a[1].first.localeCompare(b[1].first))[0][0];
}

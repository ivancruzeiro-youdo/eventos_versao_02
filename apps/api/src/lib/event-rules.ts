import { prisma } from '../server.js';

export interface EventRule {
  id: string;
  text: string;
  venues: { id: string; name: string }[];
}

// Regras do evento: junta as regras vinculadas a todos os espaços e mostra cada uma UMA vez
// (a mesma regra vinculada a 2 lounges aparece com os dois nomes), na ordem do 1º espaço que a tem.
// Usada pelo portal do cliente e pelo portal do fornecedor (mesmas regras, aceites separados).
export async function loadEventRules(eventId: string): Promise<EventRule[]> {
  const eventVenues = await prisma.eventVenue.findMany({
    where: { eventId },
    include: { venue: { select: { id: true, name: true, ruleLinks: { orderBy: { order: 'asc' }, include: { rule: { select: { id: true, text: true } } } } } as any } },
    orderBy: { id: 'asc' },
  });
  const byRule = new Map<string, EventRule>();
  for (const ev of eventVenues as any[]) {
    for (const l of ev.venue.ruleLinks) {
      const cur: EventRule = byRule.get(l.rule.id) ?? { id: l.rule.id, text: l.rule.text, venues: [] };
      if (!cur.venues.some(v => v.id === ev.venue.id)) cur.venues.push({ id: ev.venue.id, name: ev.venue.name });
      byRule.set(l.rule.id, cur);
    }
  }
  return [...byRule.values()];
}

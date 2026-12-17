// Termo de aceite das vagas: termo geral (serviceId nulo) + termo do cargo, só a versão ativa.
// O aceite é POR CANDIDATURA — o termo diz que cada oportunidade é uma contratação independente
// e que o aceite fica associado à oportunidade e às suas condições (função, remuneração, local,
// período). Sem nenhum termo ativo, nada é exigido (a candidatura segue como antes).

const TZ = 'America/Sao_Paulo';

export async function activeTermsForService(db: any, serviceId: string) {
  return db.vagaTerm.findMany({
    where: { active: true, OR: [{ serviceId: null }, { serviceId }] },
    orderBy: [{ serviceId: 'asc' }, { createdAt: 'asc' }],
    select: { id: true, serviceId: true, version: true, title: true, content: true },
  });
}

/** Termos que precisam ser aceitos nesta candidatura (toda versão ativa aplicável ao cargo). */
export async function requiredTermsFor(db: any, serviceId: string) {
  return activeTermsForService(db, serviceId);
}

/** Retrato das condições da oportunidade, mostrado antes do aceite e gravado junto dele. */
export async function opportunityConditions(db: any, slotId: string) {
  const slot = await db.eventService.findUnique({
    where: { id: slotId },
    include: {
      service: { select: { name: true } },
      event: { select: { id: true, name: true, startAt: true, venues: { include: { venue: { select: { name: true, address: true } } } } } },
    },
  });
  if (!slot) return null;
  const hours = slot.startAt && slot.endAt ? Math.max(0, (new Date(slot.endAt).getTime() - new Date(slot.startAt).getTime()) / 3_600_000) : null;
  const fmt = (d: Date | null) => (d ? new Date(d).toLocaleString('pt-BR', { timeZone: TZ, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : null);
  return {
    slotId: slot.id,
    vagaCode: slot.code,
    eventId: slot.event.id,
    event: slot.event.name,
    role: slot.service.name,
    startAt: slot.startAt,
    endAt: slot.endAt,
    startLabel: fmt(slot.startAt),
    endLabel: fmt(slot.endAt),
    hours: hours != null ? Math.round(hours * 100) / 100 : null,
    valuePerHour: slot.valuePerHour,
    total: hours != null ? Math.round(hours * slot.valuePerHour * 100) / 100 : null,
    venues: (slot.event.venues || []).map((v: any) => [v.venue?.name, v.venue?.address].filter(Boolean).join(' — ')),
  };
}

/** Situação do aceite de cada candidatura (versão ativa do termo geral + do cargo, nesta candidatura). */
export async function termStatusForApplications(db: any, apps: { id: string; freelancerId: string; role: string }[]) {
  const out = new Map<string, { required: number; accepted: number; lastAcceptedAt: Date | null }>();
  if (apps.length === 0) return out;
  const terms = await db.vagaTerm.findMany({ where: { active: true }, select: { id: true, serviceId: true } });
  if (terms.length === 0) return out;
  const services = await db.freelancerService.findMany({ where: { name: { in: [...new Set(apps.map((a) => a.role))] } }, select: { id: true, name: true } });
  const svcByName = new Map<string, string>(services.map((s: any) => [s.name, s.id]));
  const acc = await db.vagaTermAcceptance.findMany({
    where: { applicationId: { in: apps.map((a) => a.id) }, termId: { in: terms.map((t: any) => t.id) } },
    select: { termId: true, applicationId: true, acceptedAt: true },
  });
  for (const a of apps) {
    const sid = svcByName.get(a.role);
    const req = terms.filter((t: any) => t.serviceId === null || t.serviceId === sid);
    const mine = acc.filter((x: any) => x.applicationId === a.id && req.some((t: any) => t.id === x.termId));
    const accepted = new Set(mine.map((x: any) => x.termId)).size;
    const last = mine.reduce((m: Date | null, x: any) => (!m || x.acceptedAt > m ? x.acceptedAt : m), null);
    out.set(a.id, { required: req.length, accepted, lastAcceptedAt: last });
  }
  return out;
}

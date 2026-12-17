// Termo de aceite das vagas: termo geral (serviceId nulo) + termo do cargo, só a versão ativa.
// Sem nenhum termo ativo, nada é exigido (a candidatura segue como antes).

export async function activeTermsForService(db: any, serviceId: string) {
  return db.vagaTerm.findMany({
    where: { active: true, OR: [{ serviceId: null }, { serviceId }] },
    orderBy: [{ serviceId: 'asc' }, { createdAt: 'asc' }],
    select: { id: true, serviceId: true, version: true, title: true, content: true },
  });
}

/** Termos ativos que esta pessoa ainda não aceitou para o cargo da vaga. */
export async function pendingTermsFor(db: any, freelancerId: string, serviceId: string) {
  const terms = await activeTermsForService(db, serviceId);
  if (terms.length === 0) return [];
  const accepted = await db.vagaTermAcceptance.findMany({
    where: { freelancerId, termId: { in: terms.map((t: any) => t.id) } },
    select: { termId: true },
  });
  const done = new Set(accepted.map((a: any) => a.termId));
  return terms.filter((t: any) => !done.has(t.id));
}

/** Situação do aceite de cada candidatura (versão ativa do termo geral + do cargo). */
export async function termStatusForApplications(db: any, apps: { id: string; freelancerId: string; role: string }[]) {
  const out = new Map<string, { required: number; accepted: number; lastAcceptedAt: Date | null }>();
  if (apps.length === 0) return out;
  const services = await db.freelancerService.findMany({ where: { name: { in: [...new Set(apps.map((a) => a.role))] } }, select: { id: true, name: true } });
  const svcByName = new Map<string, string>(services.map((s: any) => [s.name, s.id]));
  const terms = await db.vagaTerm.findMany({ where: { active: true }, select: { id: true, serviceId: true } });
  if (terms.length === 0) return out;
  const acc = await db.vagaTermAcceptance.findMany({
    where: { freelancerId: { in: [...new Set(apps.map((a) => a.freelancerId))] }, termId: { in: terms.map((t: any) => t.id) } },
    select: { termId: true, freelancerId: true, acceptedAt: true },
  });
  for (const a of apps) {
    const sid = svcByName.get(a.role);
    const req = terms.filter((t: any) => t.serviceId === null || t.serviceId === sid);
    const mine = acc.filter((x: any) => x.freelancerId === a.freelancerId && req.some((t: any) => t.id === x.termId));
    const last = mine.reduce((m: Date | null, x: any) => (!m || x.acceptedAt > m ? x.acceptedAt : m), null);
    out.set(a.id, { required: req.length, accepted: mine.length, lastAcceptedAt: last });
  }
  return out;
}

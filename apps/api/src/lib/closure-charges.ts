// Cobranças lançadas automaticamente no encerramento (excedente de A&B + itens avulsos), vistas como
// linhas individuais que o cliente pode aceitar ou contestar no link do NPS. Mesma fonte de valores do
// computeClosureBilling (o que vai pra Userp), só que linha a linha.
export interface ChargeLine {
  key: string; // 'ab_excess' | id do EventClosureCharge
  kind: 'ab_excess' | 'item';
  description: string;
  quantity: number;
  unitValue: number;
  amount: number;
}

export interface ChargeResponseRow {
  chargeKey: string;
  description: string;
  amount: number;
  status: string;
  note: string | null;
  respondentName: string | null;
  respondedAt: Date | string;
}

interface ClosureLike {
  abExcessQty?: number | null;
  abExcessUnitValue?: number | null;
  charges?: { id: string; description: string; unitValue: number; quantity: number }[];
}

const round2 = (n: number) => Math.round(n * 100) / 100;

export const AB_EXCESS_KEY = 'ab_excess';

export function chargeLines(closure: ClosureLike): ChargeLine[] {
  const lines: ChargeLine[] = [];
  if (closure.abExcessQty && closure.abExcessUnitValue) {
    lines.push({
      key: AB_EXCESS_KEY,
      kind: 'ab_excess',
      description: 'A&B excedente (convidados acima do contratado)',
      quantity: closure.abExcessQty,
      unitValue: closure.abExcessUnitValue,
      amount: round2(closure.abExcessQty * closure.abExcessUnitValue),
    });
  }
  for (const c of closure.charges ?? []) {
    lines.push({
      key: c.id,
      kind: 'item',
      description: c.description,
      quantity: c.quantity,
      unitValue: c.unitValue,
      amount: round2(c.quantity * c.unitValue),
    });
  }
  return lines;
}

export type ChargeResponseState = 'none' | 'pending' | 'accepted' | 'contested';

// none = nada a cobrar; pending = há cobrança e o cliente ainda não respondeu; contested = ao menos
// uma linha contestada; accepted = todas aceitas.
export function summarizeChargeResponses(lines: ChargeLine[], responses: ChargeResponseRow[]) {
  const total = round2(lines.reduce((n, l) => n + l.amount, 0));
  let state: ChargeResponseState = 'none';
  if (lines.length > 0) {
    if (responses.length === 0) state = 'pending';
    else state = responses.some((r) => r.status === 'contested') ? 'contested' : 'accepted';
  }
  const contestedTotal = round2(responses.filter((r) => r.status === 'contested').reduce((n, r) => n + r.amount, 0));
  const first = responses[0];
  return {
    state,
    total,
    contestedTotal,
    respondentName: first?.respondentName ?? null,
    respondedAt: first?.respondedAt ?? null,
  };
}

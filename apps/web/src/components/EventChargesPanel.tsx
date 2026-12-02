'use client';

import Link from 'next/link';
import { Receipt, ThumbsUp, Flag, Clock } from 'lucide-react';

export interface ChargeBilling {
  state: 'none' | 'pending' | 'accepted' | 'contested';
  total: number;
  contestedTotal: number;
  respondentName: string | null;
  respondedAt: string | null;
  lines: { key: string; description: string; quantity: number; unitValue: number; amount: number }[];
  responses: { chargeKey: string; status: 'accepted' | 'contested'; note: string | null }[];
}

function fmtBrl(v: number): string {
  return v.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

// Cobranças lançadas automaticamente no encerramento + o que o cliente respondeu no link do NPS
// (aceitou ou contestou cada uma). Aparece no detalhe do evento pra equipe agir nas contestações.
export default function EventChargesPanel({ eventId, billing, hideLink }: { eventId: string; billing: ChargeBilling; hideLink?: boolean }) {
  const tone =
    billing.state === 'contested'
      ? 'border-red-300 bg-red-50'
      : billing.state === 'accepted'
      ? 'border-green-300 bg-green-50'
      : 'border-amber-300 bg-amber-50';

  return (
    <div className={`mt-3 rounded-xl border px-5 py-4 ${tone}`}>
      <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
        <h3 className="text-sm font-semibold flex items-center gap-2">
          <Receipt size={15} /> Cobranças do encerramento
        </h3>
        {billing.state === 'contested' && (
          <span className="inline-flex items-center gap-1 text-xs font-semibold text-red-700 bg-white border border-red-300 rounded-full px-2.5 py-0.5">
            <Flag size={12} /> Cliente contestou — R$ {fmtBrl(billing.contestedTotal)}
          </span>
        )}
        {billing.state === 'accepted' && (
          <span className="inline-flex items-center gap-1 text-xs font-semibold text-green-700 bg-white border border-green-300 rounded-full px-2.5 py-0.5">
            <ThumbsUp size={12} /> Cliente aceitou
          </span>
        )}
        {billing.state === 'pending' && (
          <span className="inline-flex items-center gap-1 text-xs font-semibold text-amber-700 bg-white border border-amber-300 rounded-full px-2.5 py-0.5">
            <Clock size={12} /> Aguardando resposta do cliente
          </span>
        )}
      </div>

      <div className="divide-y divide-black/5 bg-white/70 rounded-lg border border-black/5">
        {billing.lines.map((l) => {
          const r = billing.responses.find((x) => x.chargeKey === l.key);
          return (
            <div key={l.key} className="px-3 py-2 text-sm">
              <div className="flex items-center justify-between gap-3">
                <span className="min-w-0">
                  {l.description} <span className="text-xs text-muted-foreground">({l.quantity} × R$ {fmtBrl(l.unitValue)})</span>
                </span>
                <span className="flex items-center gap-2 shrink-0">
                  {r?.status === 'contested' && <span className="text-xs font-medium text-red-700">Contestada</span>}
                  {r?.status === 'accepted' && <span className="text-xs font-medium text-green-700">Aceita</span>}
                  <span className="font-medium">R$ {fmtBrl(l.amount)}</span>
                </span>
              </div>
              {r?.status === 'contested' && r.note && (
                <p className="text-xs text-red-800 mt-1"><strong>Motivo do cliente:</strong> {r.note}</p>
              )}
            </div>
          );
        })}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 mt-3 text-xs text-muted-foreground">
        <span>
          Total: <strong className="text-foreground">R$ {fmtBrl(billing.total)}</strong>
          {billing.respondedAt && (
            <> · respondido {billing.respondentName ? `por ${billing.respondentName} ` : ''}em {new Date(billing.respondedAt).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })}</>
          )}
        </span>
        {!hideLink && <Link href={`/events/${eventId}/closure`} className="text-primary hover:underline font-medium">Ver relatório de encerramento →</Link>}
      </div>
    </div>
  );
}

'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Calendar, MapPin, ChevronRight, CheckCircle2, AlertCircle, Users, Loader2 } from 'lucide-react';
import SupplierHeader from '@/components/supplier/SupplierHeader';
import { supplierApi, fmtDate, fmtTime } from '@/lib/supplier-api';

interface SupplierEvent {
  id: string;
  name: string;
  status: string;
  startAt: string | null;
  setupAt: string | null;
  teardownAt: string | null;
  venues: string[];
  role: string;
  companyName: string | null;
  isResponsible: boolean;
  rulesAccepted: boolean;
  checklistSubmitted: boolean;
  teamCount: number;
  past: boolean;
}

function Pending({ ev }: { ev: SupplierEvent }) {
  const items: string[] = [];
  if (!ev.rulesAccepted) items.push('aceitar regras');
  if (ev.isResponsible && !ev.checklistSubmitted) items.push('enviar checklist');
  if (!items.length) {
    return <span className="inline-flex items-center gap-1 text-xs text-green-700"><CheckCircle2 size={13} /> Tudo certo</span>;
  }
  return <span className="inline-flex items-center gap-1 text-xs text-amber-700"><AlertCircle size={13} /> Falta: {items.join(', ')}</span>;
}

export default function SupplierHomePage() {
  const router = useRouter();
  const [events, setEvents] = useState<SupplierEvent[]>([]);
  const [name, setName] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    Promise.all([supplierApi('/me'), supplierApi('/events')])
      .then(([me, ev]) => { setName(me.me?.name ?? ''); setEvents(ev.events ?? []); })
      .catch((err) => {
        if (err.status === 401) router.replace('/fornecedor/login');
        else setError(err.message);
      })
      .finally(() => setLoading(false));
  }, [router]);

  const upcoming = events.filter((e) => !e.past);
  const past = events.filter((e) => e.past);

  const card = (ev: SupplierEvent) => (
    <Link key={ev.id} href={`/fornecedor/eventos/${ev.id}`} className={`block bg-card border rounded-2xl p-4 hover:border-primary/50 transition ${ev.past ? 'opacity-70' : ''}`}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 space-y-1.5">
          <p className="font-semibold truncate">{ev.name}</p>
          <p className="text-sm text-muted-foreground flex items-center gap-1.5"><Calendar size={14} className="shrink-0" /> {fmtDate(ev.startAt)}</p>
          {ev.venues.length > 0 && <p className="text-sm text-muted-foreground flex items-center gap-1.5"><MapPin size={14} className="shrink-0" /> {ev.venues.join(' + ')}</p>}
          <p className="text-xs text-muted-foreground">
            Montagem {fmtTime(ev.setupAt ?? ev.startAt)} · Desmontagem {fmtTime(ev.teardownAt)}
          </p>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-1">
            <span className="text-xs font-medium bg-primary/10 text-primary px-2 py-0.5 rounded-full">{ev.role}</span>
            {ev.isResponsible && <span className="text-xs text-muted-foreground inline-flex items-center gap-1"><Users size={12} /> Equipe: {ev.teamCount}</span>}
            {!ev.past && <Pending ev={ev} />}
            {ev.status === 'encerrado' && <span className="text-xs text-muted-foreground">Encerrado</span>}
          </div>
        </div>
        <ChevronRight size={18} className="text-muted-foreground shrink-0 mt-1" />
      </div>
    </Link>
  );

  return (
    <div className="min-h-screen bg-background">
      <SupplierHeader name={name} />
      <main className="max-w-3xl mx-auto px-4 py-6 space-y-6">
        <div>
          <h1 className="text-xl font-bold">Meus eventos</h1>
          <p className="text-sm text-muted-foreground">Horários, endereço, regras, checklist e equipe de cada evento.</p>
        </div>

        {loading ? (
          <div className="flex justify-center py-16"><Loader2 className="animate-spin text-muted-foreground" /></div>
        ) : error ? (
          <p className="text-sm text-destructive text-center py-10">{error}</p>
        ) : events.length === 0 ? (
          <div className="text-center py-16 text-muted-foreground">
            <p>Nenhum evento vinculado no momento.</p>
            <p className="text-sm mt-1">Quando você for vinculado a um evento, ele aparece aqui.</p>
          </div>
        ) : (
          <>
            {upcoming.length > 0 && <section className="space-y-3">{upcoming.map(card)}</section>}
            {past.length > 0 && (
              <section className="space-y-3">
                <h2 className="text-sm font-semibold text-muted-foreground uppercase tracking-wide">Recentes</h2>
                {past.map(card)}
              </section>
            )}
          </>
        )}
      </main>
    </div>
  );
}

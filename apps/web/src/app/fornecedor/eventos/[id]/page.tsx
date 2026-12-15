'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import {
  ArrowLeft, Calendar, Clock, MapPin, Navigation, ListChecks, ScrollText, LayoutGrid, Users, Info,
  CheckCircle2, AlertCircle, Loader2, Plus, Trash2, ScanFace, UserCheck,
} from 'lucide-react';
import SupplierHeader from '@/components/supplier/SupplierHeader';
import SupplierLayoutViewer from '@/components/supplier/SupplierLayoutViewer';
import FaceCaptureModal from '@/components/supplier/FaceCaptureModal';
import QuestionInput, { answered, type SupplierQuestion } from '@/components/supplier/QuestionInput';
import { supplierApi, fmtDate, fmtDateTime, fmtTime, formatCpf, formatPhone, cpfValid } from '@/lib/supplier-api';

interface EventData {
  event: {
    id: string; name: string; status: string;
    setupAt: string | null; startAt: string | null; teardownAt: string | null; checkoutAt: string | null;
    venues: { id: string; name: string; address: string | null; mapsUrl: string | null }[];
  };
  me: {
    professionalId: string; role: string; companyName: string | null; isResponsible: boolean;
    rulesAcceptedAt: string | null; checklistSubmittedAt: string | null; hasPhoto: boolean; personId: string;
  };
  summary: { teamCount: number; questionCount: number; answeredCount: number };
}

type Tab = 'resumo' | 'cronograma' | 'layout' | 'regras' | 'checklist' | 'equipe';

const TABS: { id: Tab; label: string; icon: any }[] = [
  { id: 'resumo', label: 'Resumo', icon: Info },
  { id: 'cronograma', label: 'Cronograma', icon: Clock },
  { id: 'layout', label: 'Layout', icon: LayoutGrid },
  { id: 'regras', label: 'Regras', icon: ScrollText },
  { id: 'checklist', label: 'Checklist', icon: ListChecks },
  { id: 'equipe', label: 'Equipe', icon: Users },
];

export default function SupplierEventPage() {
  const params = useParams();
  const router = useRouter();
  const eventId = params.id as string;
  const [data, setData] = useState<EventData | null>(null);
  const [name, setName] = useState('');
  const [tab, setTab] = useState<Tab>('resumo');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      const [me, ev] = await Promise.all([supplierApi('/me'), supplierApi<EventData>(`/events/${eventId}`)]);
      setName(me.me?.name ?? '');
      setData(ev);
    } catch (err: any) {
      if (err.status === 401) router.replace('/fornecedor/login');
      else setError(err.message);
    } finally {
      setLoading(false);
    }
  }, [eventId, router]);

  useEffect(() => { load(); }, [load]);

  return (
    <div className="min-h-screen bg-background">
      <SupplierHeader name={name} />
      <main className="max-w-3xl mx-auto px-4 py-5 space-y-4">
        <Link href="/fornecedor" className="text-sm text-muted-foreground hover:text-foreground inline-flex items-center gap-1"><ArrowLeft size={14} /> Meus eventos</Link>

        {loading ? (
          <div className="flex justify-center py-16"><Loader2 className="animate-spin text-muted-foreground" /></div>
        ) : error || !data ? (
          <p className="text-sm text-destructive text-center py-10">{error || 'Evento não encontrado.'}</p>
        ) : (
          <>
            <div>
              <h1 className="text-xl font-bold">{data.event.name}</h1>
              <p className="text-sm text-muted-foreground">{fmtDate(data.event.startAt)} · {data.me.role}{data.me.companyName ? ` · ${data.me.companyName}` : ''}</p>
            </div>

            <nav className="flex gap-1 overflow-x-auto border-b -mx-4 px-4">
              {TABS.map(({ id, label, icon: Icon }) => (
                <button key={id} onClick={() => setTab(id)}
                  className={`flex items-center gap-1.5 px-3 py-2 text-sm font-medium border-b-2 -mb-px whitespace-nowrap transition ${tab === id ? 'border-primary text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground'}`}>
                  <Icon size={15} /> {label}
                </button>
              ))}
            </nav>

            {tab === 'resumo' && <SummaryTab data={data} onGo={setTab} onReload={load} />}
            {tab === 'cronograma' && <ScheduleTab eventId={eventId} data={data} />}
            {tab === 'layout' && <SupplierLayoutViewer eventId={eventId} />}
            {tab === 'regras' && <RulesTab eventId={eventId} onAccepted={load} />}
            {tab === 'checklist' && <ChecklistTab eventId={eventId} onSubmitted={load} />}
            {tab === 'equipe' && <TeamTab eventId={eventId} onChanged={load} />}
          </>
        )}
      </main>
    </div>
  );
}

// ── Resumo ────────────────────────────────────────────────────────────────────

function SummaryTab({ data, onGo, onReload }: { data: EventData; onGo: (t: Tab) => void; onReload: () => void }) {
  const { event, me, summary } = data;
  const [photoOpen, setPhotoOpen] = useState(false);
  const todo: { label: string; tab?: Tab; action?: () => void }[] = [];
  if (!me.rulesAcceptedAt) todo.push({ label: 'Ler e aceitar as regras do espaço', tab: 'regras' });
  if (me.isResponsible && summary.questionCount > 0 && !me.checklistSubmittedAt) todo.push({ label: `Responder o checklist (${summary.answeredCount}/${summary.questionCount})`, tab: 'checklist' });
  if (!me.hasPhoto) todo.push({ label: 'Cadastrar sua foto para o acesso', action: () => setPhotoOpen(true) });
  if (me.isResponsible) todo.push({ label: summary.teamCount ? `Conferir sua equipe (${summary.teamCount} pessoa(s))` : 'Cadastrar quem vai trabalhar com você', tab: 'equipe' });

  const times = [
    { label: 'Montagem', value: event.setupAt },
    { label: 'Início do evento', value: event.startAt },
    { label: 'Desmontagem', value: event.teardownAt },
    { label: 'Saída do espaço', value: event.checkoutAt },
  ].filter((t) => t.value);

  return (
    <div className="space-y-4">
      {todo.length > 0 && (
        <div className="bg-amber-50 border border-amber-200 rounded-2xl p-4 dark:bg-amber-950/30 dark:border-amber-900">
          <p className="font-semibold text-sm mb-2 flex items-center gap-1.5 text-amber-900 dark:text-amber-200"><AlertCircle size={16} /> O que falta</p>
          <ul className="space-y-1.5">
            {todo.map((t) => (
              <li key={t.label}>
                <button onClick={() => (t.action ? t.action() : t.tab && onGo(t.tab))} className="text-sm text-left text-amber-900 dark:text-amber-200 underline underline-offset-2">{t.label}</button>
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="bg-card border rounded-2xl p-4 space-y-3">
        <p className="font-semibold flex items-center gap-2"><Calendar size={16} /> Horários</p>
        <div className="grid grid-cols-2 gap-3">
          {times.map((t) => (
            <div key={t.label} className="bg-muted/40 rounded-xl p-3">
              <p className="text-xs text-muted-foreground">{t.label}</p>
              <p className="font-semibold">{fmtDateTime(t.value)}</p>
            </div>
          ))}
        </div>
        {times.length === 0 && <p className="text-sm text-muted-foreground">Horários ainda não definidos.</p>}
      </div>

      <div className="bg-card border rounded-2xl p-4 space-y-3">
        <p className="font-semibold flex items-center gap-2"><MapPin size={16} /> Local</p>
        {event.venues.map((v) => (
          <div key={v.id} className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="font-medium">{v.name}</p>
              {v.address && <p className="text-sm text-muted-foreground">{v.address}</p>}
            </div>
            {v.mapsUrl && (
              <a href={v.mapsUrl} target="_blank" rel="noopener noreferrer" className="shrink-0 flex items-center gap-1.5 text-sm px-3 py-1.5 border rounded-lg hover:bg-accent">
                <Navigation size={14} /> Mapa
              </a>
            )}
          </div>
        ))}
      </div>

      <div className="bg-card border rounded-2xl p-4 flex items-center justify-between gap-3">
        <div>
          <p className="font-semibold flex items-center gap-2"><ScanFace size={16} /> Sua foto para o acesso</p>
          <p className="text-sm text-muted-foreground">{me.hasPhoto ? 'Foto cadastrada.' : 'Usada para liberar sua entrada por reconhecimento facial.'}</p>
        </div>
        <button onClick={() => setPhotoOpen(true)} className="shrink-0 text-sm px-3 py-1.5 border rounded-lg hover:bg-accent">{me.hasPhoto ? 'Trocar' : 'Cadastrar'}</button>
      </div>

      {photoOpen && (
        <FaceCaptureModal personId={me.personId} personName="você" onClose={() => setPhotoOpen(false)} onSaved={() => { setPhotoOpen(false); onReload(); }} />
      )}
    </div>
  );
}

// ── Cronograma ────────────────────────────────────────────────────────────────

function ScheduleTab({ eventId, data }: { eventId: string; data: EventData }) {
  const [items, setItems] = useState<{ id: string; name: string; startAt: string; endAt: string; description: string | null }[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    supplierApi(`/events/${eventId}/schedule`).then((r) => setItems(r.schedules ?? [])).catch((e) => setError(e.message)).finally(() => setLoading(false));
  }, [eventId]);

  // Marcos do evento entram junto com as atividades, na ordem do horário.
  const marks = [
    { id: 'm-setup', name: 'Início da montagem', startAt: data.event.setupAt },
    { id: 'm-start', name: 'Início do evento', startAt: data.event.startAt },
    { id: 'm-teardown', name: 'Desmontagem', startAt: data.event.teardownAt },
  ].filter((m) => m.startAt) as { id: string; name: string; startAt: string }[];
  const rows = [
    ...marks.map((m) => ({ ...m, endAt: null as string | null, description: null as string | null, mark: true })),
    ...items.map((i) => ({ ...i, mark: false })),
  ].sort((a, b) => new Date(a.startAt).getTime() - new Date(b.startAt).getTime());

  if (loading) return <p className="text-sm text-muted-foreground py-8 text-center">Carregando…</p>;
  if (error) return <p className="text-sm text-destructive py-8 text-center">{error}</p>;

  return (
    <div className="space-y-2">
      {items.length === 0 && <p className="text-sm text-muted-foreground">A equipe ainda não publicou atividades do cronograma para fornecedores. Os horários principais estão abaixo.</p>}
      <ol className="relative border-l pl-5 space-y-4 ml-2">
        {rows.map((r) => (
          <li key={r.id} className="relative">
            <span className={`absolute -left-[27px] top-1 w-3 h-3 rounded-full border-2 ${r.mark ? 'bg-primary border-primary' : 'bg-background border-primary'}`} />
            <p className="text-sm font-semibold">{fmtTime(r.startAt)}{r.endAt ? ` – ${fmtTime(r.endAt)}` : ''} <span className="font-normal text-muted-foreground">· {new Date(r.startAt).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit' })}</span></p>
            <p className={r.mark ? 'text-sm text-primary font-medium' : 'text-sm'}>{r.name}</p>
            {r.description && <p className="text-xs text-muted-foreground whitespace-pre-wrap mt-0.5">{r.description}</p>}
          </li>
        ))}
      </ol>
    </div>
  );
}

// ── Regras ────────────────────────────────────────────────────────────────────

function RulesTab({ eventId, onAccepted }: { eventId: string; onAccepted: () => void }) {
  const [rules, setRules] = useState<{ id: string; text: string; venues: { id: string; name: string }[] }[]>([]);
  const [acceptedAt, setAcceptedAt] = useState<string | null>(null);
  const [checked, setChecked] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    supplierApi(`/events/${eventId}/rules`).then((r) => { setRules(r.rules ?? []); setAcceptedAt(r.acceptedAt); }).catch((e) => setError(e.message)).finally(() => setLoading(false));
  }, [eventId]);

  async function accept() {
    setBusy(true);
    setError('');
    try {
      const r = await supplierApi(`/events/${eventId}/rules/accept`, { body: {} });
      setAcceptedAt(r.acceptedAt);
      onAccepted();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  if (loading) return <p className="text-sm text-muted-foreground py-8 text-center">Carregando…</p>;

  return (
    <div className="space-y-4">
      {rules.length === 0 ? (
        <p className="text-sm text-muted-foreground">Nenhuma regra cadastrada para este espaço.</p>
      ) : (
        <ol className="space-y-2">
          {rules.map((r, i) => (
            <li key={r.id} className="bg-card border rounded-xl p-3 flex gap-3">
              <span className="text-sm font-semibold text-muted-foreground w-5 shrink-0">{i + 1}.</span>
              <div className="min-w-0">
                <p className="text-sm whitespace-pre-wrap">{r.text}</p>
                {r.venues.length > 1 && <p className="text-xs text-muted-foreground mt-1">{r.venues.map((v) => v.name).join(', ')}</p>}
              </div>
            </li>
          ))}
        </ol>
      )}

      {acceptedAt ? (
        <p className="text-sm text-green-700 flex items-center gap-1.5"><CheckCircle2 size={16} /> Regras aceitas em {fmtDateTime(acceptedAt)}.</p>
      ) : rules.length > 0 && (
        <div className="bg-card border rounded-2xl p-4 space-y-3">
          <label className="flex items-start gap-2 text-sm cursor-pointer">
            <input type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} className="mt-0.5" />
            <span>Li e concordo com as regras do espaço, e vou repassá-las a toda a minha equipe.</span>
          </label>
          <button onClick={accept} disabled={!checked || busy} className="w-full py-2.5 rounded-xl bg-primary text-primary-foreground font-semibold disabled:opacity-50 flex items-center justify-center gap-2">
            {busy && <Loader2 size={16} className="animate-spin" />} Aceitar regras
          </button>
        </div>
      )}
      {error && <p className="text-sm text-destructive">{error}</p>}
    </div>
  );
}

// ── Checklist ─────────────────────────────────────────────────────────────────

function ChecklistTab({ eventId, onSubmitted }: { eventId: string; onSubmitted: () => void }) {
  const [questions, setQuestions] = useState<SupplierQuestion[]>([]);
  const [answers, setAnswers] = useState<Record<string, any>>({});
  const [canEdit, setCanEdit] = useState(false);
  const [submittedAt, setSubmittedAt] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<'save' | 'submit' | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    supplierApi(`/events/${eventId}/checklist`)
      .then((r) => { setQuestions(r.questions ?? []); setAnswers(r.answers ?? {}); setCanEdit(r.canEdit); setSubmittedAt(r.submittedAt); })
      .catch((e) => setMsg({ ok: false, text: e.message }))
      .finally(() => setLoading(false));
  }, [eventId]);

  async function send(submit: boolean) {
    setBusy(submit ? 'submit' : 'save');
    setMsg(null);
    try {
      await supplierApi(`/events/${eventId}/checklist`, { method: 'PUT', body: { answers, submit } });
      if (submit) { setSubmittedAt(new Date().toISOString()); onSubmitted(); }
      setMsg({ ok: true, text: submit ? 'Checklist enviado. Obrigado!' : 'Respostas salvas.' });
    } catch (e: any) {
      setMsg({ ok: false, text: e.message });
    } finally {
      setBusy(null);
    }
  }

  if (loading) return <p className="text-sm text-muted-foreground py-8 text-center">Carregando…</p>;
  if (questions.length === 0) return <p className="text-sm text-muted-foreground">Não há checklist para este evento.</p>;

  const missing = questions.filter((q) => q.required && !answered(answers[q.id])).length;

  return (
    <div className="space-y-4">
      {!canEdit && <p className="text-sm text-muted-foreground bg-muted/40 rounded-lg p-3">Quem responde o checklist é o responsável pelo fornecedor. Você pode acompanhar as respostas aqui.</p>}
      {submittedAt && <p className="text-sm text-green-700 flex items-center gap-1.5"><CheckCircle2 size={16} /> Enviado em {fmtDateTime(submittedAt)}{canEdit ? ' — você ainda pode corrigir e reenviar.' : '.'}</p>}

      {questions.map((q) => (
        <div key={q.id} className="bg-card border rounded-xl p-4 space-y-2">
          <p className="text-sm font-medium">{q.text}{q.required && <span className="text-destructive ml-1">*</span>}</p>
          <QuestionInput q={q} value={answers[q.id]} onChange={(v) => setAnswers((p) => ({ ...p, [q.id]: v }))} disabled={!canEdit} />
        </div>
      ))}

      {canEdit && (
        <div className="sticky bottom-0 bg-background/95 backdrop-blur py-3 space-y-2">
          {missing > 0 && <p className="text-xs text-muted-foreground">{missing} pergunta(s) obrigatória(s) sem resposta.</p>}
          <div className="grid grid-cols-2 gap-2">
            <button onClick={() => send(false)} disabled={!!busy} className="py-2.5 rounded-xl border font-medium hover:bg-accent disabled:opacity-50 flex items-center justify-center gap-2">
              {busy === 'save' && <Loader2 size={16} className="animate-spin" />} Salvar rascunho
            </button>
            <button onClick={() => send(true)} disabled={!!busy || missing > 0} className="py-2.5 rounded-xl bg-primary text-primary-foreground font-semibold disabled:opacity-50 flex items-center justify-center gap-2">
              {busy === 'submit' && <Loader2 size={16} className="animate-spin" />} {submittedAt ? 'Reenviar' : 'Enviar checklist'}
            </button>
          </div>
        </div>
      )}
      {msg && <p className={`text-sm ${msg.ok ? 'text-green-700' : 'text-destructive'}`}>{msg.text}</p>}
    </div>
  );
}

// ── Equipe ────────────────────────────────────────────────────────────────────

interface Member { id: string; personId: string; name: string; cpf: string | null; whatsapp: string | null; role: string; isResponsible: boolean; isMe: boolean; hasPhoto: boolean; checkedInAt: string | null }

function TeamTab({ eventId, onChanged }: { eventId: string; onChanged: () => void }) {
  const [team, setTeam] = useState<Member[]>([]);
  const [canEdit, setCanEdit] = useState(false);
  const [loading, setLoading] = useState(true);
  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState({ name: '', cpf: '', whatsapp: '', role: '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [photoFor, setPhotoFor] = useState<Member | null>(null);

  const load = useCallback(async () => {
    try {
      const r = await supplierApi(`/events/${eventId}/team`);
      setTeam(r.team ?? []);
      setCanEdit(r.canEdit);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  }, [eventId]);
  useEffect(() => { load(); }, [load]);

  const cpfOk = cpfValid(form.cpf);
  const nameOk = form.name.trim().includes(' ') && form.name.trim().length >= 5;

  async function add() {
    setBusy(true);
    setError('');
    try {
      await supplierApi(`/events/${eventId}/team`, { body: { name: form.name.trim(), cpf: form.cpf.replace(/\D/g, ''), whatsapp: form.whatsapp.replace(/\D/g, '') || null, role: form.role.trim() || null } });
      setForm({ name: '', cpf: '', whatsapp: '', role: '' });
      setAdding(false);
      await load();
      onChanged();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  async function remove(m: Member) {
    if (!confirm(`Remover ${m.name} da equipe deste evento?`)) return;
    try {
      await supplierApi(`/events/${eventId}/team/${m.id}`, { method: 'DELETE' });
      await load();
      onChanged();
    } catch (e: any) {
      alert(e.message);
    }
  }

  if (loading) return <p className="text-sm text-muted-foreground py-8 text-center">Carregando…</p>;

  const missingPhotos = team.filter((m) => !m.hasPhoto).length;
  const input = 'w-full border rounded-lg px-3 py-2 text-sm bg-background focus:outline-none focus:ring-2 focus:ring-primary';

  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        Cadastre todas as pessoas que vão entrar no evento com você: nome completo, CPF e foto do rosto. A foto é usada para liberar a entrada por reconhecimento facial.
      </p>
      {missingPhotos > 0 && <p className="text-sm text-amber-700 flex items-center gap-1.5"><AlertCircle size={15} /> {missingPhotos} pessoa(s) sem foto.</p>}

      <div className="space-y-2">
        {team.map((m) => (
          <div key={m.id} className="bg-card border rounded-xl p-3 flex items-center gap-3">
            {m.hasPhoto ? (
              <img src={`/api/v2/people/${m.personId}/photo`} alt={m.name} className="w-11 h-11 rounded-full object-cover border shrink-0" />
            ) : (
              <div className="w-11 h-11 rounded-full bg-muted flex items-center justify-center text-sm font-semibold text-muted-foreground shrink-0">
                {m.name.split(' ').map((w) => w[0]).join('').slice(0, 2).toUpperCase()}
              </div>
            )}
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium truncate">{m.name} {m.isResponsible && <span className="text-xs text-muted-foreground font-normal">(responsável)</span>}</p>
              <p className="text-xs text-muted-foreground">{[m.role, m.cpf ? formatCpf(m.cpf) : null, m.whatsapp ? formatPhone(m.whatsapp) : null].filter(Boolean).join(' · ')}</p>
              {m.checkedInAt && <p className="text-xs text-green-700 flex items-center gap-1"><UserCheck size={11} /> Entrou às {fmtTime(m.checkedInAt)}</p>}
            </div>
            {(m.isMe || (canEdit && !m.hasPhoto)) && (
              <button onClick={() => setPhotoFor(m)} className={`shrink-0 text-xs px-2.5 py-1.5 rounded-lg border flex items-center gap-1 ${m.hasPhoto ? 'hover:bg-accent' : 'border-amber-400 text-amber-800 bg-amber-50'}`}>
                <ScanFace size={13} /> {m.hasPhoto ? 'Foto' : 'Tirar foto'}
              </button>
            )}
            {canEdit && !m.isResponsible && !m.checkedInAt && (
              <button onClick={() => remove(m)} className="shrink-0 p-1.5 text-muted-foreground hover:text-destructive" aria-label="Remover"><Trash2 size={15} /></button>
            )}
          </div>
        ))}
      </div>

      {canEdit && (adding ? (
        <div className="bg-card border rounded-2xl p-4 space-y-3">
          <p className="font-semibold text-sm">Nova pessoa da equipe</p>
          <input placeholder="Nome completo" value={form.name} onChange={(e) => setForm((p) => ({ ...p, name: e.target.value }))} className={input} autoFocus />
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <input placeholder="CPF" inputMode="numeric" value={formatCpf(form.cpf)} onChange={(e) => setForm((p) => ({ ...p, cpf: e.target.value }))} className={input} />
              {form.cpf.replace(/\D/g, '').length === 11 && !cpfOk && <p className="text-xs text-destructive mt-1">CPF inválido.</p>}
            </div>
            <input placeholder="WhatsApp (opcional)" inputMode="tel" value={formatPhone(form.whatsapp)} onChange={(e) => setForm((p) => ({ ...p, whatsapp: e.target.value }))} className={input} />
          </div>
          <input placeholder="Função (ex.: assistente, auxiliar de montagem)" value={form.role} onChange={(e) => setForm((p) => ({ ...p, role: e.target.value }))} className={input} />
          <div className="flex gap-2 justify-end">
            <button onClick={() => { setAdding(false); setError(''); }} className="px-3 py-2 text-sm border rounded-lg hover:bg-accent">Cancelar</button>
            <button onClick={add} disabled={!nameOk || !cpfOk || busy} className="px-4 py-2 text-sm rounded-lg bg-primary text-primary-foreground font-semibold disabled:opacity-50 flex items-center gap-2">
              {busy && <Loader2 size={14} className="animate-spin" />} Adicionar
            </button>
          </div>
        </div>
      ) : (
        <button onClick={() => setAdding(true)} className="w-full py-3 rounded-xl border-2 border-dashed text-sm font-medium text-muted-foreground hover:border-primary hover:text-primary flex items-center justify-center gap-2">
          <Plus size={16} /> Adicionar pessoa
        </button>
      ))}
      {error && <p className="text-sm text-destructive">{error}</p>}

      {photoFor && (
        <FaceCaptureModal personId={photoFor.personId} personName={photoFor.name} onClose={() => setPhotoFor(null)}
          onSaved={() => { setPhotoFor(null); load(); onChanged(); }} />
      )}
    </div>
  );
}

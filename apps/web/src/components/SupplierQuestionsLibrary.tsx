'use client';

import { useEffect, useState } from 'react';
import { Plus, Check, X, Edit2, Trash2, MapPin, Globe } from 'lucide-react';
import { venuesApi } from '@/lib/api';

type QType = 'text' | 'textarea' | 'select' | 'multiselect' | 'checkbox' | 'date' | 'number';

interface SupplierQuestion {
  id: string;
  text: string;
  type: QType;
  required: boolean;
  options: string[] | null;
  allVenues: boolean;
  venues: { id: string; name: string }[];
  answerCount: number;
}

const TYPE_LABEL: Record<QType, string> = {
  text: 'Texto curto', textarea: 'Texto longo', select: 'Escolha única', multiselect: 'Múltipla escolha',
  checkbox: 'Sim / Não', date: 'Data', number: 'Número',
};

interface Form { text: string; type: QType; required: boolean; options: string; allVenues: boolean; venueIds: string[] }
const EMPTY: Form = { text: '', type: 'text', required: false, options: '', allVenues: true, venueIds: [] };

// Checklist do Portal do Fornecedor: perguntas cadastradas uma vez e vinculadas a todos os espaços
// ou a espaços específicos. O fornecedor responde as perguntas dos espaços do evento dele.
export default function SupplierQuestionsLibrary() {
  const [questions, setQuestions] = useState<SupplierQuestion[]>([]);
  const [venues, setVenues] = useState<{ id: string; name: string }[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState<string | 'new' | null>(null);
  const [form, setForm] = useState<Form>(EMPTY);
  const [busy, setBusy] = useState(false);

  async function load() {
    try {
      const res = await fetch('/api/v2/supplier-questions', { credentials: 'include' });
      if (!res.ok) throw new Error();
      setQuestions((await res.json()).questions ?? []);
      setError('');
    } catch {
      setError('Não foi possível carregar as perguntas.');
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => {
    load();
    venuesApi.list().then((r: any) => setVenues((r.venues ?? []).map((v: any) => ({ id: v.id, name: v.name })))).catch(() => {});
  }, []);

  function startEdit(q?: SupplierQuestion) {
    setEditing(q ? q.id : 'new');
    setForm(q ? {
      text: q.text, type: q.type, required: q.required, options: (q.options ?? []).join('\n'),
      allVenues: q.allVenues, venueIds: q.venues.map((v) => v.id),
    } : EMPTY);
  }

  const needsOptions = form.type === 'select' || form.type === 'multiselect';
  const options = form.options.split('\n').map((o) => o.trim()).filter(Boolean);
  const valid = form.text.trim() && (!needsOptions || options.length >= 2) && (form.allVenues || form.venueIds.length > 0);

  async function save() {
    if (!valid) return;
    setBusy(true);
    try {
      const body = { text: form.text.trim(), type: form.type, required: form.required, options: needsOptions ? options : null, allVenues: form.allVenues, venueIds: form.allVenues ? [] : form.venueIds };
      const res = await fetch(editing === 'new' ? '/api/v2/supplier-questions' : `/api/v2/supplier-questions/${editing}`, {
        method: editing === 'new' ? 'POST' : 'PATCH', credentials: 'include',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      if (!res.ok) { alert((await res.json().catch(() => ({}))).error || 'Não foi possível salvar.'); return; }
      setEditing(null);
      await load();
    } finally {
      setBusy(false);
    }
  }

  async function remove(q: SupplierQuestion) {
    if (!confirm('Excluir esta pergunta do checklist de fornecedores?')) return;
    const res = await fetch(`/api/v2/supplier-questions/${q.id}`, { method: 'DELETE', credentials: 'include' });
    if (!res.ok) { alert((await res.json().catch(() => ({}))).error || 'Não foi possível excluir.'); return; }
    await load();
  }

  const editor = (
    <div className="border rounded-lg p-3 bg-muted/20 space-y-3">
      <textarea autoFocus placeholder="Pergunta (ex.: Qual veículo vai usar para descarga? Placa?)" value={form.text}
        onChange={(e) => setForm({ ...form, text: e.target.value })} rows={2} className="w-full text-sm px-2 py-1.5 border rounded bg-background resize-none" />
      <div className="flex flex-wrap items-center gap-3">
        <select value={form.type} onChange={(e) => setForm({ ...form, type: e.target.value as QType })} className="text-sm border rounded px-2 py-1 bg-background">
          {(Object.keys(TYPE_LABEL) as QType[]).map((t) => <option key={t} value={t}>{TYPE_LABEL[t]}</option>)}
        </select>
        <label className="flex items-center gap-1.5 text-sm"><input type="checkbox" checked={form.required} onChange={(e) => setForm({ ...form, required: e.target.checked })} /> Obrigatória</label>
      </div>
      {needsOptions && (
        <div>
          <p className="text-xs text-muted-foreground mb-1">Opções (uma por linha, mínimo 2)</p>
          <textarea value={form.options} onChange={(e) => setForm({ ...form, options: e.target.value })} rows={3} className="w-full text-sm px-2 py-1.5 border rounded bg-background resize-none" />
        </div>
      )}
      <div className="space-y-2">
        <label className="flex items-center gap-1.5 text-sm"><input type="checkbox" checked={form.allVenues} onChange={(e) => setForm({ ...form, allVenues: e.target.checked })} /> Vale para todos os espaços</label>
        {!form.allVenues && (
          <div className="flex flex-wrap gap-1.5">
            {venues.map((v) => {
              const on = form.venueIds.includes(v.id);
              return (
                <button key={v.id} type="button" onClick={() => setForm({ ...form, venueIds: on ? form.venueIds.filter((x) => x !== v.id) : [...form.venueIds, v.id] })}
                  className={`text-xs px-2 py-1 rounded border ${on ? 'bg-primary text-primary-foreground border-primary' : 'hover:bg-muted'}`}>{v.name}</button>
              );
            })}
          </div>
        )}
      </div>
      <div className="flex justify-end gap-2">
        <button onClick={() => setEditing(null)} className="text-xs px-2 py-1 border rounded hover:bg-muted transition flex items-center gap-1"><X size={11} /> Cancelar</button>
        <button onClick={save} disabled={busy || !valid} className="text-xs px-3 py-1 rounded bg-primary text-primary-foreground hover:bg-primary/90 transition flex items-center gap-1 disabled:opacity-50"><Check size={11} /> {busy ? 'Salvando...' : 'Salvar'}</button>
      </div>
    </div>
  );

  return (
    <div className="bg-card rounded-lg border shadow-sm">
      <div className="px-6 py-4 border-b flex items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-medium text-card-foreground">Checklist do fornecedor</h2>
          <p className="text-xs text-muted-foreground mt-0.5">
            Perguntas que o responsável de cada fornecedor responde no Portal do Fornecedor. Vincule a todos os espaços ou a espaços específicos.
          </p>
        </div>
        <button onClick={() => startEdit()} className="flex items-center gap-1.5 text-xs px-3 py-1.5 rounded-md bg-primary text-primary-foreground hover:bg-primary/90 transition shrink-0">
          <Plus className="size-3.5" /> Nova pergunta
        </button>
      </div>

      <div className="p-4 space-y-2">
        {loading && <p className="text-sm text-muted-foreground text-center py-6">Carregando...</p>}
        {error && <p className="text-sm text-destructive text-center py-4">{error} <button onClick={load} className="underline">Tentar novamente</button></p>}
        {!loading && !error && questions.length === 0 && editing !== 'new' && <p className="text-sm text-muted-foreground text-center py-6 italic">Nenhuma pergunta cadastrada.</p>}

        {questions.map((q) => editing === q.id ? <div key={q.id}>{editor}</div> : (
          <div key={q.id} className="border rounded-lg flex items-start justify-between gap-3 px-3 py-2.5 hover:bg-muted/30 transition">
            <div className="flex-1 min-w-0">
              <p className="text-sm leading-snug">{q.text}{q.required && <span className="text-destructive ml-1">*</span>}</p>
              <div className="flex flex-wrap items-center gap-1.5 mt-1.5">
                <span className="text-[11px] bg-primary/10 text-primary px-2 py-0.5 rounded">{TYPE_LABEL[q.type]}</span>
                {q.allVenues
                  ? <span className="inline-flex items-center gap-1 text-[11px] bg-muted px-2 py-0.5 rounded"><Globe size={10} /> Todos os espaços</span>
                  : q.venues.map((v) => <span key={v.id} className="inline-flex items-center gap-1 text-[11px] bg-muted px-2 py-0.5 rounded"><MapPin size={10} />{v.name}</span>)}
                {q.answerCount > 0 && <span className="text-[11px] text-muted-foreground">{q.answerCount} resposta(s)</span>}
              </div>
            </div>
            <div className="flex items-center gap-1 shrink-0">
              <button onClick={() => startEdit(q)} className="p-1 rounded hover:bg-muted transition text-muted-foreground hover:text-foreground"><Edit2 size={13} /></button>
              <button onClick={() => remove(q)} disabled={q.answerCount > 0} title={q.answerCount > 0 ? 'Já tem respostas' : 'Excluir'}
                className="p-1 rounded hover:bg-muted transition text-muted-foreground hover:text-destructive disabled:opacity-30"><Trash2 size={13} /></button>
            </div>
          </div>
        ))}

        {editing === 'new' && editor}
      </div>
    </div>
  );
}

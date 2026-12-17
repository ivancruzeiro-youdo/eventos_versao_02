'use client';

import { useEffect, useMemo, useState } from 'react';
import Layout from '@/components/Layout';
import { FileSignature, History, X } from 'lucide-react';

interface Term {
  id: string;
  serviceId: string | null;
  version: number;
  title: string;
  content: string;
  active: boolean;
  createdByName: string | null;
  createdAt: string;
  _count: { acceptances: number };
}
interface Service { id: string; name: string }

const fmt = (d: string) => new Date(d).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });

export default function AdminVagaTermsPage() {
  const [terms, setTerms] = useState<Term[]>([]);
  const [services, setServices] = useState<Service[]>([]);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState<{ serviceId: string | null; title: string; content: string } | null>(null);
  const [historyOf, setHistoryOf] = useState<string | null | undefined>(undefined);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  async function load() {
    setLoading(true);
    try {
      const res = await fetch('/api/v2/vaga-terms', { credentials: 'include' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Não foi possível carregar os termos.');
      setTerms(data.terms || []);
      setServices(data.services || []);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => { load(); }, []);

  const activeByScope = useMemo(() => {
    const m = new Map<string, Term>();
    for (const t of terms) if (t.active) m.set(t.serviceId ?? 'geral', t);
    return m;
  }, [terms]);
  const serviceName = (id: string | null) => (id ? services.find(s => s.id === id)?.name ?? 'Cargo removido' : 'Geral (todas as vagas)');

  async function publish() {
    if (!editing) return;
    setSaving(true); setError('');
    try {
      const res = await fetch('/api/v2/vaga-terms', {
        method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(editing),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Não foi possível publicar.');
      setEditing(null);
      await load();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setSaving(false);
    }
  }

  async function deactivate(t: Term) {
    if (!confirm(`Parar de exigir o termo "${serviceName(t.serviceId)}"?\n\nAs versões e os aceites já feitos continuam guardados.`)) return;
    await fetch(`/api/v2/vaga-terms/${t.id}/deactivate`, { method: 'POST', credentials: 'include' });
    await load();
  }

  const scopes: (string | null)[] = [null, ...services.map(s => s.id)];

  return (
    <Layout>
      <div className="mb-8 flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-foreground mb-1">Termo das Vagas</h1>
          <p className="text-muted-foreground text-sm max-w-2xl">
            O freelancer só consegue se candidatar depois de marcar &quot;Li e aceito&quot; — em toda candidatura, com as condições da vaga
            (função, local, período e remuneração) gravadas junto do aceite. O termo geral vale para todas as vagas; o de um cargo é exigido junto com o geral.
          </p>
        </div>
      </div>

      {error && <p className="mb-4 text-sm text-destructive">{error}</p>}
      {loading ? (
        <p className="text-muted-foreground text-sm">Carregando…</p>
      ) : (
        <div className="border rounded-xl divide-y bg-card">
          {scopes.map(scope => {
            const t = activeByScope.get(scope ?? 'geral');
            const versions = terms.filter(x => x.serviceId === scope);
            return (
              <div key={scope ?? 'geral'} className="px-4 py-3 flex flex-col sm:flex-row sm:items-center gap-2">
                <div className="flex-1 min-w-0">
                  <p className={`font-medium ${scope === null ? 'text-foreground' : 'text-sm'}`}>{serviceName(scope)}</p>
                  {t ? (
                    <p className="text-xs text-muted-foreground">
                      <span className="text-green-700 font-medium">Exigido</span> · &quot;{t.title}&quot; · versão {t.version} · {t._count.acceptances} aceite(s) · publicado {fmt(t.createdAt)}{t.createdByName ? ` por ${t.createdByName}` : ''}
                    </p>
                  ) : (
                    <p className="text-xs text-muted-foreground">Sem termo</p>
                  )}
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  {versions.length > 0 && (
                    <button onClick={() => setHistoryOf(scope)} className="text-xs px-2 py-1 rounded hover:bg-muted text-muted-foreground flex items-center gap-1">
                      <History size={12} /> Versões
                    </button>
                  )}
                  {t && (
                    <button onClick={() => deactivate(t)} className="text-xs px-2 py-1 rounded hover:bg-destructive/10 text-muted-foreground hover:text-destructive">
                      Parar de exigir
                    </button>
                  )}
                  <button
                    onClick={() => setEditing({ serviceId: scope, title: t?.title ?? (scope === null ? 'Termo de prestação de serviço' : `Termo — ${serviceName(scope)}`), content: t?.content ?? '' })}
                    className="text-xs px-3 py-1.5 rounded bg-primary text-primary-foreground flex items-center gap-1"
                  >
                    <FileSignature size={12} /> {t ? 'Nova versão' : 'Criar termo'}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {editing && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 px-4" onClick={() => !saving && setEditing(null)}>
          <div className="bg-background rounded-xl w-full max-w-2xl max-h-[90vh] flex flex-col" onClick={e => e.stopPropagation()}>
            <div className="px-5 py-4 border-b flex items-center justify-between">
              <p className="font-semibold">{serviceName(editing.serviceId)} — publicar termo</p>
              <button onClick={() => setEditing(null)} className="p-1 rounded hover:bg-muted"><X size={16} /></button>
            </div>
            <div className="px-5 py-4 space-y-3 overflow-y-auto">
              <label className="block text-sm">
                <span className="text-muted-foreground text-xs">Título</span>
                <input className="mt-1 w-full border rounded-md px-3 py-2 bg-background" value={editing.title} onChange={e => setEditing({ ...editing, title: e.target.value })} />
              </label>
              <label className="block text-sm">
                <span className="text-muted-foreground text-xs">Texto do termo (o freelancer lê exatamente isto)</span>
                <textarea className="mt-1 w-full border rounded-md px-3 py-2 bg-background min-h-[320px] font-[inherit] leading-relaxed" value={editing.content} onChange={e => setEditing({ ...editing, content: e.target.value })} />
              </label>
              <p className="text-xs text-muted-foreground">Ao publicar, esta vira a versão exigida a partir da próxima candidatura; os aceites anteriores continuam guardados com a versão que foi aceita.</p>
            </div>
            <div className="px-5 py-3 border-t flex justify-end gap-2">
              <button onClick={() => setEditing(null)} disabled={saving} className="px-4 py-2 text-sm rounded border">Cancelar</button>
              <button onClick={publish} disabled={saving || editing.title.trim().length < 3 || editing.content.trim().length < 20}
                className="px-4 py-2 text-sm rounded bg-primary text-primary-foreground disabled:opacity-40">
                {saving ? 'Publicando…' : 'Publicar'}
              </button>
            </div>
          </div>
        </div>
      )}

      {historyOf !== undefined && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 px-4" onClick={() => setHistoryOf(undefined)}>
          <div className="bg-background rounded-xl w-full max-w-2xl max-h-[90vh] flex flex-col" onClick={e => e.stopPropagation()}>
            <div className="px-5 py-4 border-b flex items-center justify-between">
              <p className="font-semibold">Versões — {serviceName(historyOf)}</p>
              <button onClick={() => setHistoryOf(undefined)} className="p-1 rounded hover:bg-muted"><X size={16} /></button>
            </div>
            <div className="px-5 py-4 space-y-5 overflow-y-auto">
              {terms.filter(x => x.serviceId === historyOf).map(v => (
                <div key={v.id}>
                  <p className="text-sm font-medium">
                    Versão {v.version} · &quot;{v.title}&quot; {v.active && <span className="text-green-700 text-xs">(exigida)</span>}
                  </p>
                  <p className="text-xs text-muted-foreground">{fmt(v.createdAt)}{v.createdByName ? ` · ${v.createdByName}` : ''} · {v._count.acceptances} aceite(s)</p>
                  <p className="mt-2 text-sm whitespace-pre-line text-foreground/80 border-l-2 pl-3">{v.content}</p>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </Layout>
  );
}

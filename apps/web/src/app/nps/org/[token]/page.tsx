'use client';

import { useEffect, useState, useRef } from 'react';
import { useParams } from 'next/navigation';
import { npsOrgApi } from '@/lib/api';
import { CheckCircle, Upload, X, Star, Receipt, ThumbsUp, Flag } from 'lucide-react';

interface BillingLine { key: string; description: string; quantity: number; unitValue: number; amount: number }
interface Billing {
  lines: BillingLine[];
  total: number;
  observation: string | null;
  responded: boolean;
  responses: { key: string; status: 'accepted' | 'contested'; note: string | null }[];
}

function fmtBrl(v: number): string {
  return v.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

const SCORE_LABELS: Record<number, string> = {
  0: 'Péssimo', 1: 'Muito ruim', 2: 'Ruim', 3: 'Abaixo do esperado', 4: 'Insatisfatório',
  5: 'Regular', 6: 'Razoável', 7: 'Bom', 8: 'Muito bom', 9: 'Excelente', 10: 'Incrível!',
};

function scoreColor(score: number): string {
  if (score >= 9) return 'bg-green-500 text-white border-green-500';
  if (score === 8) return 'bg-blue-500 text-white border-blue-500';
  if (score === 7) return 'bg-yellow-400 text-white border-yellow-400';
  return 'bg-red-500 text-white border-red-500';
}

function scoreIdleColor(score: number): string {
  if (score >= 9) return 'border-green-300 text-green-700 hover:bg-green-50';
  if (score === 8) return 'border-blue-300 text-blue-700 hover:bg-blue-50';
  if (score === 7) return 'border-yellow-300 text-yellow-700 hover:bg-yellow-50';
  return 'border-red-300 text-red-700 hover:bg-red-50';
}

export default function NpsOrgPage() {
  const params = useParams();
  const token = params.token as string;
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [event, setEvent] = useState<{ name: string; clientName?: string } | null>(null);
  const [googleReviewVenues, setGoogleReviewVenues] = useState<{ id: string; name: string; googleReviewUrl: string }[]>([]);
  const [alreadySubmitted, setAlreadySubmitted] = useState(false);
  const [existingScore, setExistingScore] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);

  const [selectedScore, setSelectedScore] = useState<number | null>(null);
  const [comentario, setComentario] = useState('');
  const [respondenteName, setRespondenteName] = useState('');
  const [imageBase64, setImageBase64] = useState('');
  const [imagePreview, setImagePreview] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [error, setError] = useState('');

  // Cobranças lançadas automaticamente no encerramento — aparecem depois da nota, pro cliente
  // aceitar ou contestar cada uma.
  const [billing, setBilling] = useState<Billing | null>(null);
  const [decisions, setDecisions] = useState<Record<string, { status: 'accepted' | 'contested'; note: string }>>({});
  const [chargesSubmitting, setChargesSubmitting] = useState(false);
  const [chargesError, setChargesError] = useState('');

  useEffect(() => {
    load();
  }, [token]);

  async function load() {
    try {
      const res = await npsOrgApi.get(token);
      setEvent(res.event);
      setGoogleReviewVenues(res.googleReviewVenues || []);
      setAlreadySubmitted(res.alreadySubmitted);
      setBilling(res.billing || null);
      if (res.score !== null && res.score !== undefined) setExistingScore(res.score);
    } catch {
      setNotFound(true);
    } finally {
      setLoading(false);
    }
  }

  async function handleImageChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      setError('Apenas imagens são aceitas.');
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      setError('Imagem muito grande. Máximo 5MB.');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const b64 = reader.result as string;
      setImageBase64(b64);
      setImagePreview(b64);
    };
    reader.readAsDataURL(file);
    if (fileInputRef.current) fileInputRef.current.value = '';
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (selectedScore === null) {
      setError('Selecione uma nota antes de enviar.');
      return;
    }
    setError('');
    setSubmitting(true);
    try {
      const res = await npsOrgApi.submit(token, {
        score: selectedScore,
        comentario: comentario || undefined,
        respondenteName: respondenteName || undefined,
        imagemBase64: imageBase64 || undefined,
      });
      setBilling(res.billing || null);
      setSubmitted(true);
    } catch (err: any) {
      setError(err.message || 'Erro ao enviar pesquisa');
    } finally {
      setSubmitting(false);
    }
  }

  function setDecision(key: string, status: 'accepted' | 'contested') {
    setDecisions(prev => ({ ...prev, [key]: { status, note: prev[key]?.note ?? '' } }));
  }

  function setNote(key: string, note: string) {
    setDecisions(prev => ({ ...prev, [key]: { status: 'contested', note } }));
  }

  function acceptAll() {
    if (!billing) return;
    setDecisions(Object.fromEntries(billing.lines.map(l => [l.key, { status: 'accepted' as const, note: '' }])));
  }

  async function submitCharges() {
    if (!billing) return;
    setChargesError('');
    for (const l of billing.lines) {
      const d = decisions[l.key];
      if (!d) { setChargesError('Escolha aceitar ou contestar em todas as cobranças.'); return; }
      if (d.status === 'contested' && d.note.trim().length < 5) {
        setChargesError('Explique o motivo de cada cobrança contestada (mínimo 5 caracteres).');
        return;
      }
    }
    setChargesSubmitting(true);
    try {
      const res = await npsOrgApi.respondCharges(token, {
        respondentName: respondenteName || undefined,
        responses: billing.lines.map(l => ({ key: l.key, status: decisions[l.key].status, note: decisions[l.key].note.trim() || undefined })),
      });
      setBilling(res.billing);
    } catch (err: any) {
      setChargesError(err.message || 'Erro ao enviar resposta');
    } finally {
      setChargesSubmitting(false);
    }
  }

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background">
        <div className="animate-spin rounded-full h-10 w-10 border-b-2 border-primary" />
      </div>
    );
  }

  if (notFound) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background p-4">
        <div className="text-center">
          <p className="text-muted-foreground text-lg">Pesquisa não encontrada.</p>
          <p className="text-sm text-muted-foreground mt-2">Verifique o link ou entre em contato com o organizador.</p>
        </div>
      </div>
    );
  }

  if (alreadySubmitted || submitted) {
    // Nota efetiva: se acabou de enviar agora, é a nota escolhida nesta sessão; se a pesquisa
    // já tinha sido respondida antes (recarregou a página, por exemplo), é a nota já salva.
    const finalScore = submitted ? selectedScore : existingScore;

    return (
      <div className="min-h-screen flex items-center justify-center bg-background p-4">
        <div className={`text-center w-full ${billing && billing.lines.length > 0 ? 'max-w-lg' : 'max-w-sm'}`}>
          <CheckCircle className="text-green-500 mx-auto mb-4" size={56} />
          <h1 className="text-2xl font-bold mb-2">Obrigado!</h1>
          <p className="text-muted-foreground">
            {submitted
              ? 'Sua avaliação foi registrada com sucesso.'
              : 'Esta pesquisa já foi respondida.'}
          </p>
          {finalScore !== null && (
            <div className="mt-4 text-4xl font-bold">
              {finalScore >= 9 ? '🌟' : finalScore >= 7 ? '👍' : '🙏'}
            </div>
          )}

          {billing && billing.lines.length > 0 && (
            <div className="mt-8 bg-card border rounded-2xl p-5 text-left">
              <div className="flex items-center gap-2 mb-1">
                <Receipt size={18} className="text-orange-500" />
                <h2 className="font-semibold">Cobranças do evento</h2>
              </div>
              <p className="text-xs text-muted-foreground mb-4">
                {billing.responded
                  ? 'Obrigado! Sua resposta sobre as cobranças foi registrada. Nossa equipe vai analisar qualquer contestação e retornar.'
                  : 'Estas cobranças foram lançadas automaticamente no encerramento do evento. Confira e aceite ou conteste cada uma.'}
              </p>

              <div className="space-y-3">
                {billing.lines.map(l => {
                  const saved = billing.responses.find(r => r.key === l.key);
                  const d = decisions[l.key];
                  return (
                    <div key={l.key} className="border rounded-xl p-3">
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <p className="text-sm font-medium">{l.description}</p>
                          <p className="text-xs text-muted-foreground">{l.quantity} × R$ {fmtBrl(l.unitValue)}</p>
                        </div>
                        <p className="text-sm font-bold shrink-0">R$ {fmtBrl(l.amount)}</p>
                      </div>

                      {billing.responded ? (
                        <div className="mt-2">
                          {saved?.status === 'contested' ? (
                            <>
                              <span className="inline-flex items-center gap-1 text-xs font-medium text-red-700 bg-red-50 border border-red-200 rounded-full px-2 py-0.5"><Flag size={11} /> Contestada</span>
                              {saved.note && <p className="text-xs text-muted-foreground mt-1.5">Motivo: {saved.note}</p>}
                            </>
                          ) : (
                            <span className="inline-flex items-center gap-1 text-xs font-medium text-green-700 bg-green-50 border border-green-200 rounded-full px-2 py-0.5"><ThumbsUp size={11} /> Aceita</span>
                          )}
                        </div>
                      ) : (
                        <div className="mt-3">
                          <div className="grid grid-cols-2 gap-2">
                            <button type="button" onClick={() => setDecision(l.key, 'accepted')}
                              className={`flex items-center justify-center gap-1.5 py-2 rounded-lg border text-sm font-medium transition ${d?.status === 'accepted' ? 'bg-green-600 text-white border-green-600' : 'hover:bg-green-50 border-green-300 text-green-700'}`}>
                              <ThumbsUp size={14} /> Aceitar
                            </button>
                            <button type="button" onClick={() => setDecision(l.key, 'contested')}
                              className={`flex items-center justify-center gap-1.5 py-2 rounded-lg border text-sm font-medium transition ${d?.status === 'contested' ? 'bg-red-600 text-white border-red-600' : 'hover:bg-red-50 border-red-300 text-red-700'}`}>
                              <Flag size={14} /> Contestar
                            </button>
                          </div>
                          {d?.status === 'contested' && (
                            <textarea
                              rows={2}
                              value={d.note}
                              onChange={(e) => setNote(l.key, e.target.value)}
                              placeholder="Explique por que está contestando esta cobrança"
                              className="mt-2 w-full border rounded-lg px-3 py-2 text-sm bg-background resize-none focus:outline-none focus:ring-2 focus:ring-primary"
                            />
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              <div className="flex items-center justify-between mt-4 pt-3 border-t">
                <span className="text-sm font-semibold">Total</span>
                <span className="text-lg font-bold">R$ {fmtBrl(billing.total)}</span>
              </div>

              {billing.observation && (
                <p className="text-xs text-muted-foreground whitespace-pre-wrap mt-3"><strong>Observações:</strong> {billing.observation}</p>
              )}

              {!billing.responded && (
                <>
                  {chargesError && (
                    <div className="bg-destructive/10 text-destructive text-sm rounded-lg px-4 py-3 mt-4">{chargesError}</div>
                  )}
                  <div className="flex flex-col sm:flex-row gap-2 mt-4">
                    <button type="button" onClick={acceptAll}
                      className="sm:flex-1 py-2.5 rounded-xl border text-sm font-medium hover:bg-accent transition">
                      Aceitar todas
                    </button>
                    <button type="button" onClick={submitCharges} disabled={chargesSubmitting}
                      className="sm:flex-1 py-2.5 rounded-xl bg-primary text-primary-foreground text-sm font-semibold hover:bg-primary/90 disabled:opacity-50 transition-opacity">
                      {chargesSubmitting ? 'Enviando...' : 'Enviar resposta'}
                    </button>
                  </div>
                </>
              )}
            </div>
          )}

          {/* Nota máxima: convida a espalhar a experiência com uma avaliação pública também —
              só nesse caso, pra não pedir pra quem teve uma experiência mediana ou ruim. O link
              é por espaço (cada Venue tem endereço/perfil próprio no Google) — se o evento usou
              mais de um espaço com link cadastrado, mostra um botão pra cada um. Some da tela
              se nenhum espaço do evento tiver link cadastrado ainda. */}
          {finalScore === 10 && googleReviewVenues.length > 0 && (
            <div className="mt-8 bg-card border rounded-2xl p-6 text-left">
              <div className="flex justify-center gap-1 mb-3">
                {Array.from({ length: 5 }, (_, i) => (
                  <Star key={i} size={22} className="fill-yellow-400 text-yellow-400" />
                ))}
              </div>
              <p className="text-center font-semibold mb-1">Que ótimo que você adorou! 🎉</p>
              <p className="text-center text-sm text-muted-foreground mb-5">
                Você poderia deixar essa mesma nota pra gente no Google? Ajuda muito outras pessoas a conhecerem nosso trabalho.
              </p>
              <div className="space-y-2">
                {googleReviewVenues.map(v => (
                  <a
                    key={v.id}
                    href={v.googleReviewUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex items-center justify-center gap-2 w-full py-3 rounded-xl bg-primary text-primary-foreground font-semibold text-base hover:bg-primary/90 transition-opacity"
                  >
                    <Star size={18} className="fill-current" />
                    Avaliar {googleReviewVenues.length > 1 ? v.name : 'no Google'}
                  </a>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-background">
      <div className="max-w-lg mx-auto px-4 py-10">
        {/* Header */}
        <div className="text-center mb-8">
          <p className="text-sm text-muted-foreground uppercase tracking-wide mb-1">Pesquisa de Satisfação</p>
          <h1 className="text-2xl font-bold">{event?.name}</h1>
          {event?.clientName && (
            <p className="text-sm text-muted-foreground mt-1">{event.clientName}</p>
          )}
        </div>

        <form onSubmit={handleSubmit} className="space-y-6">
          {/* NPS Score */}
          <div className="bg-card border rounded-2xl p-6">
            <p className="text-center font-semibold mb-1">
              De 0 a 10, como você avalia o evento?
            </p>
            <p className="text-center text-xs text-muted-foreground mb-5">
              0 = Péssimo &nbsp;·&nbsp; 10 = Excelente
            </p>

            <div className="grid grid-cols-11 gap-1.5">
              {Array.from({ length: 11 }, (_, i) => (
                <button
                  key={i}
                  type="button"
                  onClick={() => setSelectedScore(i)}
                  className={`aspect-square rounded-lg border-2 text-sm font-bold transition-all ${
                    selectedScore === i
                      ? scoreColor(i)
                      : `bg-background ${scoreIdleColor(i)}`
                  }`}
                >
                  {i}
                </button>
              ))}
            </div>

            {selectedScore !== null && (
              <p className="text-center mt-3 text-sm font-medium text-muted-foreground">
                {SCORE_LABELS[selectedScore]}
              </p>
            )}
          </div>

          {/* Name */}
          <div className="bg-card border rounded-2xl p-5">
            <label className="block text-sm font-semibold mb-2">Seu nome (opcional)</label>
            <input
              type="text"
              placeholder="Como quer ser identificado"
              value={respondenteName}
              onChange={(e) => setRespondenteName(e.target.value)}
              className="w-full border rounded-lg px-3 py-2 text-sm bg-background focus:outline-none focus:ring-2 focus:ring-primary"
            />
          </div>

          {/* Comment */}
          <div className="bg-card border rounded-2xl p-5">
            <label className="block text-sm font-semibold mb-2">Comentário (opcional)</label>
            <textarea
              rows={4}
              placeholder="O que você achou do evento? O que poderia ser melhorado?"
              value={comentario}
              onChange={(e) => setComentario(e.target.value)}
              className="w-full border rounded-lg px-3 py-2 text-sm bg-background resize-none focus:outline-none focus:ring-2 focus:ring-primary"
            />
          </div>

          {/* Image */}
          <div className="bg-card border rounded-2xl p-5">
            <label className="block text-sm font-semibold mb-2">Foto (opcional)</label>
            <input ref={fileInputRef} type="file" accept="image/*" onChange={handleImageChange} className="hidden" />

            {imagePreview ? (
              <div className="relative inline-block">
                <img src={imagePreview} alt="preview" className="max-h-40 rounded-lg border object-contain" />
                <button
                  type="button"
                  onClick={() => { setImageBase64(''); setImagePreview(''); }}
                  className="absolute -top-2 -right-2 bg-destructive text-white rounded-full p-0.5"
                >
                  <X size={14} />
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="flex items-center gap-2 px-4 py-2 border-2 border-dashed rounded-lg text-sm text-muted-foreground hover:border-primary hover:text-primary transition-colors"
              >
                <Upload size={16} />
                Adicionar foto
              </button>
            )}
          </div>

          {error && (
            <div className="bg-destructive/10 text-destructive text-sm rounded-lg px-4 py-3">
              {error}
            </div>
          )}

          <button
            type="submit"
            disabled={submitting || selectedScore === null}
            className="w-full py-3 rounded-xl bg-primary text-primary-foreground font-semibold text-base hover:bg-primary/90 disabled:opacity-50 transition-opacity"
          >
            {submitting ? 'Enviando...' : 'Enviar Avaliação'}
          </button>
        </form>

        <p className="text-center text-xs text-muted-foreground mt-6">
          Powered by YouDO Experience
        </p>
      </div>
    </div>
  );
}

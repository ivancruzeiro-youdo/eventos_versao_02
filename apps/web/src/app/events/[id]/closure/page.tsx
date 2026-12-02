'use client';

import { useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import Link from 'next/link';
import Layout from '@/components/Layout';
import { closureApi } from '@/lib/api';
import EventChargesPanel, { type ChargeBilling } from '@/components/EventChargesPanel';
import { Copy, CheckCircle, FileText, AlertTriangle, Star, Car, Gift, Download, X, Loader2, Users, Clock, UserX, FileDown } from 'lucide-react';
import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';

function fmtBrl(v: number): string {
  return v.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

// Baixa a foto (URL presignada do S3) e reduz pra um JPEG pequeno em base64 — jsPDF só
// consegue embutir bytes de imagem reais, nunca uma URL remota. Redimensionar evita PDFs
// gigantes quando há muitas fotos (cada uma vem em resolução de câmera de celular).
//
// Usa <img> + URL de blob local em vez de createImageBitmap: o blob: URL é tratado como
// mesma origem pelo canvas (não "mancha"/taint), então funciona mesmo que o decoder nativo
// de createImageBitmap rejeite algum JPEG de câmera (perfil de cor/orientação EXIF incomum
// já causou isso em produção) — <img>/canvas é o caminho mais tolerante entre navegadores.
async function loadImageAsJpegDataUrl(url: string, maxSize = 500): Promise<string | null> {
  let objectUrl: string | null = null;
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`fetch falhou: ${res.status}`);
    const blob = await res.blob();
    objectUrl = URL.createObjectURL(blob);
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('falha ao decodificar imagem'));
      el.src = objectUrl!;
    });
    const scale = Math.min(1, maxSize / Math.max(img.naturalWidth, img.naturalHeight));
    const w = Math.max(1, Math.round(img.naturalWidth * scale));
    const h = Math.max(1, Math.round(img.naturalHeight * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, w, h);
    return canvas.toDataURL('image/jpeg', 0.75);
  } catch (err) {
    console.warn('[export-pdf] falha ao carregar foto para o PDF:', url, err);
    return null;
  } finally {
    if (objectUrl) URL.revokeObjectURL(objectUrl);
  }
}

function NpsScore({ score }: { score: number }) {
  let colorClass = 'text-red-600 bg-red-50 border-red-200';
  if (score >= 9) colorClass = 'text-green-600 bg-green-50 border-green-200';
  else if (score === 8) colorClass = 'text-blue-600 bg-blue-50 border-blue-200';
  else if (score === 7) colorClass = 'text-yellow-600 bg-yellow-50 border-yellow-200';

  return (
    <span className={`inline-flex items-center justify-center w-14 h-14 rounded-full border-2 text-2xl font-bold ${colorClass}`}>
      {score}
    </span>
  );
}

export default function ClosurePage() {
  const params = useParams();
  const eventId = params.id as string;
  const [closure, setClosure] = useState<any>(null);
  const [billing, setBilling] = useState<{ obs: string; valor: number } | null>(null);
  const [chargeBilling, setChargeBilling] = useState<ChargeBilling | null>(null);
  const [npsUrl, setNpsUrl] = useState('');
  const [checkedInGuests, setCheckedInGuests] = useState<{ id: string; name: string; checkedInAt: string }[]>([]);
  const [notCheckedInGuests, setNotCheckedInGuests] = useState<{ id: string; name: string }[]>([]);
  const [parkingEntries, setParkingEntries] = useState<any[]>([]);
  const [giftEntries, setGiftEntries] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const [loadingAttachmentId, setLoadingAttachmentId] = useState<string | null>(null);
  const [viewingAttachment, setViewingAttachment] = useState<{ filename: string; mimeType: string; dataBase64: string } | null>(null);
  const [attachmentError, setAttachmentError] = useState('');
  const [exportingCars, setExportingCars] = useState(false);
  const [exportingGifts, setExportingGifts] = useState(false);

  useEffect(() => {
    load();
  }, []);

  async function load() {
    try {
      const [res, parkingRes, giftRes] = await Promise.all([
        closureApi.getClosure(eventId),
        closureApi.getParkingEntries(eventId).catch(() => ({ entries: [] })),
        closureApi.getGiftEntries(eventId).catch(() => ({ entries: [] })),
      ]);
      setClosure(res.closure);
      setBilling(res.billing || null);
      setChargeBilling(res.chargeLines?.length ? { ...res.chargeSummary, lines: res.chargeLines, responses: res.closure.chargeResponses ?? [] } : null);
      setNpsUrl(res.npsUrl || '');
      setCheckedInGuests(res.checkedInGuests || []);
      setNotCheckedInGuests(res.notCheckedInGuests || []);
      setParkingEntries(parkingRes.entries || []);
      setGiftEntries(giftRes.entries || []);
    } catch (err: any) {
      setError(err.message || 'Erro ao carregar encerramento');
    } finally {
      setLoading(false);
    }
  }

  function copyUrl() {
    navigator.clipboard.writeText(npsUrl);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }

  function exportGuestsPdf() {
    const doc = new jsPDF();
    const eventName = closure?.event?.name || 'Evento';
    let y = 15;

    doc.setFontSize(14);
    doc.text(`Lista de Convidados — ${eventName}`, 14, y);
    y += 6;
    doc.setFontSize(9);
    doc.setTextColor(120);
    doc.text(`Gerado em ${new Date().toLocaleString('pt-BR')}`, 14, y);
    doc.setTextColor(0);
    y += 8;

    doc.setFontSize(11);
    doc.text(`Fizeram check-in (${checkedInGuests.length})`, 14, y);
    y += 3;
    autoTable(doc, {
      startY: y,
      head: [['Nome', 'Horário do check-in']],
      body: checkedInGuests.map(g => [
        g.name,
        new Date(g.checkedInAt).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }),
      ]),
      theme: 'striped',
      headStyles: { fillColor: [16, 122, 87] },
      margin: { left: 14, right: 14 },
    });
    y = (doc as any).lastAutoTable.finalY + 10;

    if (y > 270) { doc.addPage(); y = 15; }
    doc.setFontSize(11);
    doc.text(`Não compareceram (${notCheckedInGuests.length})`, 14, y);
    y += 3;
    autoTable(doc, {
      startY: y,
      head: [['Nome']],
      body: notCheckedInGuests.map(g => [g.name]),
      theme: 'striped',
      headStyles: { fillColor: [148, 148, 148] },
      margin: { left: 14, right: 14 },
    });

    doc.save(`convidados-${eventName.replace(/[^\w-]+/g, '_')}.pdf`);
  }

  // Grade de fotos + legenda, igual à exibição na própria tela (cards com foto e nome) —
  // usado tanto pra Veículos quanto pra Presentes, únicas duas seções que têm foto.
  async function exportPhotoGridPdf(
    entries: { id: string; photoUrl: string; guestName: string }[],
    title: string,
    filenamePrefix: string,
  ) {
    const doc = new jsPDF();
    const eventName = closure?.event?.name || 'Evento';
    const marginX = 14;
    const pageWidth = doc.internal.pageSize.getWidth();
    const pageHeight = doc.internal.pageSize.getHeight();
    const cols = 3;
    const gap = 5;
    const cellWidth = (pageWidth - marginX * 2 - gap * (cols - 1)) / cols;
    const imgHeight = cellWidth * 0.75;
    const rowHeight = imgHeight + 8;

    let y = 15;
    doc.setFontSize(14);
    doc.text(`${title} — ${eventName}`, marginX, y);
    y += 6;
    doc.setFontSize(9);
    doc.setTextColor(120);
    doc.text(`Gerado em ${new Date().toLocaleString('pt-BR')}`, marginX, y);
    doc.setTextColor(0);
    y += 6;
    doc.setFontSize(11);
    doc.text(`${title} (${entries.length})`, marginX, y);
    y += 8;

    // Baixa todas as fotos em paralelo antes de desenhar, pra não travar o layout esperando
    // uma imagem de cada vez.
    const images = await Promise.all(entries.map(e => loadImageAsJpegDataUrl(e.photoUrl)));

    const rows = Math.ceil(entries.length / cols);
    for (let r = 0; r < rows; r++) {
      if (y + rowHeight > pageHeight - 10) {
        doc.addPage();
        y = 15;
      }
      for (let c = 0; c < cols; c++) {
        const idx = r * cols + c;
        if (idx >= entries.length) break;
        const x = marginX + c * (cellWidth + gap);
        const dataUrl = images[idx];
        if (dataUrl) {
          try {
            doc.addImage(dataUrl, 'JPEG', x, y, cellWidth, imgHeight);
          } catch (err) {
            console.warn('[export-pdf] falha ao inserir foto no PDF:', entries[idx].guestName, err);
            doc.setDrawColor(210);
            doc.rect(x, y, cellWidth, imgHeight);
          }
        } else {
          doc.setDrawColor(210);
          doc.rect(x, y, cellWidth, imgHeight);
        }
        doc.setFontSize(8);
        doc.setTextColor(50);
        doc.text(entries[idx].guestName || '', x, y + imgHeight + 4, { maxWidth: cellWidth });
        doc.setTextColor(0);
      }
      y += rowHeight;
    }

    doc.save(`${filenamePrefix}-${eventName.replace(/[^\w-]+/g, '_')}.pdf`);
  }

  async function exportCarsPdf() {
    setExportingCars(true);
    try {
      await exportPhotoGridPdf(parkingEntries, 'Veículos Estacionados', 'veiculos');
    } finally {
      setExportingCars(false);
    }
  }

  async function exportGiftsPdf() {
    setExportingGifts(true);
    try {
      await exportPhotoGridPdf(giftEntries, 'Presentes', 'presentes');
    } finally {
      setExportingGifts(false);
    }
  }

  async function openAttachment(a: { id: string; filename: string; mimeType: string }) {
    setAttachmentError('');
    setLoadingAttachmentId(a.id);
    try {
      const res = await closureApi.getAttachment(a.id);
      const full = res.attachment;
      if (full.mimeType.startsWith('image/')) {
        setViewingAttachment(full);
      } else {
        downloadAttachment(full);
      }
    } catch (err: any) {
      setAttachmentError(err.message || 'Erro ao carregar anexo');
    } finally {
      setLoadingAttachmentId(null);
    }
  }

  function downloadAttachment(a: { filename: string; mimeType: string; dataBase64: string }) {
    const link = document.createElement('a');
    link.href = `data:${a.mimeType};base64,${a.dataBase64}`;
    link.download = a.filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  }

  if (loading) {
    return (
      <Layout>
        <div className="text-center py-12">
          <div className="animate-spin rounded-full h-10 w-10 border-b-2 border-primary mx-auto" />
        </div>
      </Layout>
    );
  }

  if (error || !closure) {
    return (
      <Layout>
        <div className="text-center py-12">
          <p className="text-destructive mb-4">{error || 'Encerramento não encontrado'}</p>
          <Link href={`/events/${eventId}`} className="text-primary hover:underline text-sm">
            Voltar ao Evento
          </Link>
        </div>
      </Layout>
    );
  }

  const nps = closure.npsOrganizador;

  return (
    <Layout>
      <div className="max-w-2xl mx-auto space-y-6">
        {/* Breadcrumb */}
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Link href="/events" className="hover:text-foreground">Eventos</Link>
          <span>/</span>
          <Link href={`/events/${eventId}`} className="hover:text-foreground">Detalhes</Link>
          <span>/</span>
          <span className="text-foreground">Encerramento</span>
        </div>

        <div className="flex items-center justify-between gap-3">
          <h1 className="text-2xl font-bold">Relatório de Encerramento</h1>
          {(checkedInGuests.length > 0 || notCheckedInGuests.length > 0) && (
            <button
              onClick={exportGuestsPdf}
              className="shrink-0 flex items-center gap-1.5 px-3 py-1.5 border rounded-lg text-sm font-medium hover:bg-accent transition"
            >
              <FileDown size={15} /> Exportar PDF
            </button>
          )}
        </div>

        {/* NPS Card */}
        <div className="bg-card border rounded-xl p-5">
          <div className="flex items-center gap-2 mb-4">
            <Star size={16} className="text-yellow-500" />
            <h2 className="font-semibold">NPS do Evento</h2>
          </div>

          {nps?.submittedAt ? (
            <div className="space-y-4">
              <div className="flex items-center gap-4">
                <NpsScore score={nps.score} />
                <div>
                  <p className="text-sm text-muted-foreground">Nota</p>
                  <p className="font-bold text-lg">{nps.score}/10</p>
                  {nps.respondenteName && (
                    <p className="text-sm text-muted-foreground">por {nps.respondenteName}</p>
                  )}
                </div>
              </div>
              {nps.comentario && (
                <div className="bg-muted rounded-lg p-3">
                  <p className="text-sm italic">"{nps.comentario}"</p>
                </div>
              )}
              <p className="text-xs text-muted-foreground">
                Respondido em {new Date(nps.submittedAt).toLocaleString('pt-BR')}
              </p>
            </div>
          ) : (
            <div>
              <div className="flex items-center gap-2 text-yellow-600 mb-3">
                <AlertTriangle size={16} />
                <span className="text-sm font-medium">Aguardando resposta</span>
              </div>
              {npsUrl && (
                <div>
                  <p className="text-sm text-muted-foreground mb-2">
                    Compartilhe este link para coletar o NPS:
                  </p>
                  <div className="flex items-center gap-2 bg-muted rounded-lg px-3 py-2">
                    <span className="text-xs font-mono break-all flex-1">{npsUrl}</span>
                    <button
                      onClick={copyUrl}
                      className="shrink-0 p-1.5 rounded hover:bg-accent"
                      title="Copiar"
                    >
                      {copied ? (
                        <CheckCircle size={14} className="text-green-500" />
                      ) : (
                        <Copy size={14} />
                      )}
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Cobranças lançadas + resposta do cliente (aceitar/contestar) no link do NPS */}
        {chargeBilling && <div className="-mt-3"><EventChargesPanel eventId={eventId} billing={chargeBilling} hideLink /></div>}

        {/* A&B excedente */}
        {!!closure.abExcessQty && (
          <div className="bg-card border rounded-xl p-5">
            <div className="flex items-center gap-2 mb-3">
              <AlertTriangle size={16} className="text-amber-500" />
              <h2 className="font-semibold">Excedente de A&B confirmado</h2>
            </div>
            <p className="text-sm text-muted-foreground">
              Contratado: <strong className="text-foreground">{closure.abContractedQty}</strong> · Check-ins: <strong className="text-foreground">{closure.abCheckedInCount}</strong> · Cobrança adicional confirmada: <strong className="text-foreground">{closure.abExcessQty}</strong> pessoa{closure.abExcessQty === 1 ? '' : 's'}
              {!!closure.abExcessUnitValue && (
                <> × R$ {fmtBrl(closure.abExcessUnitValue)} = <strong className="text-foreground">R$ {fmtBrl(closure.abExcessQty * closure.abExcessUnitValue)}</strong></>
              )}.
            </p>
          </div>
        )}

        {/* Itens cobrados do cliente */}
        {closure.charges?.length > 0 && (
          <div className="bg-card border rounded-xl p-5">
            <div className="flex items-center gap-2 mb-3">
              <AlertTriangle size={16} className="text-orange-500" />
              <h2 className="font-semibold">Itens Cobrados do Cliente</h2>
            </div>
            <div className="divide-y">
              {closure.charges.map((c: any) => (
                <div key={c.id} className="flex items-center justify-between py-2 text-sm">
                  <span className="text-muted-foreground">{c.description} <span className="text-xs">({c.quantity} × R$ {fmtBrl(c.unitValue)})</span></span>
                  <span className="font-medium shrink-0 pl-2">R$ {fmtBrl(c.quantity * c.unitValue)}</span>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Cobranças retiradas no encerramento — visão interna, com o motivo */}
        {closure.removedCharges?.length > 0 && (
          <div className="bg-card border border-amber-300 dark:border-amber-800 rounded-xl p-5">
            <div className="flex items-center gap-2 mb-1">
              <AlertTriangle size={16} className="text-amber-600" />
              <h2 className="font-semibold">Cobranças retiradas (interno)</h2>
            </div>
            <p className="text-xs text-muted-foreground mb-3">Não foram enviadas ao cliente nem à Userp.</p>
            <div className="divide-y">
              {closure.removedCharges.map((c: any) => (
                <div key={c.id} className="py-2 text-sm">
                  <div className="flex items-center justify-between">
                    <span>{c.description} <span className="text-xs text-muted-foreground">({c.quantity} × R$ {fmtBrl(c.unitValue)})</span></span>
                    <span className="font-medium shrink-0 pl-2 line-through text-muted-foreground">R$ {fmtBrl(c.quantity * c.unitValue)}</span>
                  </div>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    <strong>Motivo:</strong> {c.reason} — {c.removedByName || 'usuário'}, {new Date(c.createdAt).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })}
                  </p>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Total geral a cobrar (excedente A&B + itens) */}
        {billing && billing.valor > 0 && (
          <div className="bg-orange-50 dark:bg-orange-950/30 border border-orange-300 dark:border-orange-800 rounded-xl p-5 flex items-center justify-between">
            <h2 className="font-semibold text-orange-900 dark:text-orange-300">Total a cobrar do cliente</h2>
            <p className="text-xl font-bold text-orange-900 dark:text-orange-300">R$ {fmtBrl(billing.valor)}</p>
          </div>
        )}

        {/* Itens Quebrados */}
        {closure.itensQuebrados && (
          <div className="bg-card border rounded-xl p-5">
            <div className="flex items-center gap-2 mb-3">
              <AlertTriangle size={16} className="text-orange-500" />
              <h2 className="font-semibold">Itens Quebrados / Danificados</h2>
            </div>
            <p className="text-sm whitespace-pre-wrap text-muted-foreground">{closure.itensQuebrados}</p>
          </div>
        )}

        {/* Situações Reportadas */}
        {closure.situacoesReportadas && (
          <div className="bg-card border rounded-xl p-5">
            <div className="flex items-center gap-2 mb-3">
              <FileText size={16} className="text-blue-500" />
              <h2 className="font-semibold">Situações Reportadas</h2>
            </div>
            <p className="text-sm whitespace-pre-wrap text-muted-foreground">{closure.situacoesReportadas}</p>
          </div>
        )}

        {/* Convidados Presentes */}
        {checkedInGuests.length > 0 && (
          <div className="bg-card border rounded-xl p-5">
            <div className="flex items-center gap-2 mb-3">
              <Users size={16} className="text-emerald-600" />
              <h2 className="font-semibold">Convidados Presentes ({checkedInGuests.length})</h2>
            </div>
            <div className="divide-y">
              {checkedInGuests.map(g => (
                <div key={g.id} className="flex items-center justify-between py-2 text-sm">
                  <span className="truncate pr-2">{g.name}</span>
                  <span className="flex items-center gap-1.5 text-xs text-muted-foreground shrink-0">
                    <Clock size={12} />
                    {new Date(g.checkedInAt).toLocaleString('pt-BR', {
                      day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit',
                    })}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Não Compareceram */}
        {notCheckedInGuests.length > 0 && (
          <div className="bg-card border rounded-xl p-5">
            <div className="flex items-center gap-2 mb-3">
              <UserX size={16} className="text-muted-foreground" />
              <h2 className="font-semibold">Não Compareceram ({notCheckedInGuests.length})</h2>
            </div>
            <div className="divide-y">
              {notCheckedInGuests.map(g => (
                <div key={g.id} className="py-2 text-sm text-muted-foreground truncate">
                  {g.name}
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Veículos Estacionados */}
        {parkingEntries.length > 0 && (
          <div className="bg-card border rounded-xl p-5">
            <div className="flex items-center justify-between gap-3 mb-3">
              <div className="flex items-center gap-2">
                <Car size={16} className="text-slate-500" />
                <h2 className="font-semibold">Veículos Estacionados ({parkingEntries.length})</h2>
              </div>
              <button
                onClick={exportCarsPdf}
                disabled={exportingCars}
                className="shrink-0 flex items-center gap-1.5 px-3 py-1.5 border rounded-lg text-sm font-medium hover:bg-accent transition disabled:opacity-50"
              >
                {exportingCars ? <Loader2 size={15} className="animate-spin" /> : <FileDown size={15} />}
                {exportingCars ? 'Gerando…' : 'Exportar PDF'}
              </button>
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
              {parkingEntries.map((p: any) => (
                <div key={p.id} className="border rounded-lg overflow-hidden bg-muted/50">
                  <img src={p.photoUrl} alt={p.guestName} className="w-full h-32 object-cover" />
                  <p className="text-xs font-medium truncate px-2 py-1.5" title={p.guestName}>{p.guestName}</p>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Presentes */}
        {giftEntries.length > 0 && (
          <div className="bg-card border rounded-xl p-5">
            <div className="flex items-center justify-between gap-3 mb-3">
              <div className="flex items-center gap-2">
                <Gift size={16} className="text-slate-500" />
                <h2 className="font-semibold">Presentes ({giftEntries.length})</h2>
              </div>
              <button
                onClick={exportGiftsPdf}
                disabled={exportingGifts}
                className="shrink-0 flex items-center gap-1.5 px-3 py-1.5 border rounded-lg text-sm font-medium hover:bg-accent transition disabled:opacity-50"
              >
                {exportingGifts ? <Loader2 size={15} className="animate-spin" /> : <FileDown size={15} />}
                {exportingGifts ? 'Gerando…' : 'Exportar PDF'}
              </button>
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
              {giftEntries.map((p: any) => (
                <div key={p.id} className="border rounded-lg overflow-hidden bg-muted/50">
                  <img src={p.photoUrl} alt={p.guestName} className="w-full h-32 object-cover" />
                  <p className="text-xs font-medium truncate px-2 py-1.5" title={p.guestName}>{p.guestName}</p>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Anexos */}
        {closure.attachments?.length > 0 && (
          <div className="bg-card border rounded-xl p-5">
            <h2 className="font-semibold mb-3">Anexos ({closure.attachments.length})</h2>
            {attachmentError && <p className="text-xs text-destructive mb-2">{attachmentError}</p>}
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
              {closure.attachments.map((a: any) => (
                <button
                  key={a.id}
                  onClick={() => openAttachment(a)}
                  disabled={loadingAttachmentId === a.id}
                  className="border rounded-lg p-3 text-center bg-muted/50 hover:bg-muted transition disabled:opacity-60"
                >
                  <div className="text-2xl mb-1">
                    {loadingAttachmentId === a.id ? (
                      <Loader2 size={22} className="mx-auto animate-spin text-muted-foreground" />
                    ) : a.mimeType.startsWith('image/') ? '🖼️' : '📄'}
                  </div>
                  <p className="text-xs font-medium truncate" title={a.filename}>{a.filename}</p>
                  <p className="text-xs text-muted-foreground">{(a.sizeBytes / 1024).toFixed(0)} KB</p>
                  <p className="text-xs text-primary mt-1">
                    {a.mimeType.startsWith('image/') ? 'Ver' : 'Baixar'}
                  </p>
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Modal de visualização de imagem */}
        {viewingAttachment && (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
            onClick={(e) => e.target === e.currentTarget && setViewingAttachment(null)}
          >
            <div className="bg-background w-full max-w-2xl overflow-hidden rounded-2xl shadow-xl">
              <div className="flex items-center justify-between border-b px-5 py-3">
                <p className="text-sm font-medium truncate pr-2">{viewingAttachment.filename}</p>
                <div className="flex items-center gap-1 shrink-0">
                  <button
                    onClick={() => downloadAttachment(viewingAttachment)}
                    className="p-1.5 rounded hover:bg-accent"
                    title="Baixar"
                  >
                    <Download size={16} />
                  </button>
                  <button
                    onClick={() => setViewingAttachment(null)}
                    className="p-1.5 rounded hover:bg-accent"
                    title="Fechar"
                  >
                    <X size={16} />
                  </button>
                </div>
              </div>
              <div className="max-h-[75vh] overflow-auto bg-black/5 flex items-center justify-center p-2">
                <img
                  src={`data:${viewingAttachment.mimeType};base64,${viewingAttachment.dataBase64}`}
                  alt={viewingAttachment.filename}
                  className="max-w-full max-h-[70vh] object-contain"
                />
              </div>
            </div>
          </div>
        )}

        <div className="pb-8">
          <Link
            href={`/events/${eventId}`}
            className="text-sm text-muted-foreground hover:text-foreground"
          >
            ← Voltar ao Evento
          </Link>
        </div>
      </div>
    </Layout>
  );
}

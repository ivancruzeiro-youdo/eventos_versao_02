'use client';

import { useEffect, useState } from 'react';
import { ELEMENT_ICONS } from '@/components/layout-element-icons';
import { supplierApi } from '@/lib/supplier-api';

interface LayoutElement { id: string; type: string; x: number; y: number; rotation: number }
interface Layout { id: string; venueId: string | null; name: string; elements: LayoutElement[] }
interface ElementCfg { type: string; label: string; widthMeters?: number; heightMeters?: number; iconUrl?: string }
interface VenueInfo { venueId: string; venueName: string; floorPlanUrl: string | null; floorPlanWidthMeters: number | null; floorPlanHeightMeters: number | null }

// Layout do evento, somente leitura — mesma renderização da visualização do portal do cliente
// (planta + elementos posicionados em fração da planta + legenda com contagem).
export default function SupplierLayoutViewer({ eventId }: { eventId: string }) {
  const [venues, setVenues] = useState<VenueInfo[]>([]);
  const [layouts, setLayouts] = useState<Layout[]>([]);
  const [configs, setConfigs] = useState<ElementCfg[]>([]);
  const [venueId, setVenueId] = useState<string | null>(null);
  const [layoutId, setLayoutId] = useState<string | null>(null);
  const [imgAspect, setImgAspect] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    supplierApi(`/events/${eventId}/layout`)
      .then((res) => {
        setVenues(res.venues ?? []);
        setLayouts(res.layouts ?? []);
        setConfigs(res.elements ?? []);
        setVenueId(res.venues?.[0]?.venueId ?? null);
      })
      .catch((err) => setError(err.message))
      .finally(() => setLoading(false));
  }, [eventId]);

  const venue = venues.find((v) => v.venueId === venueId) ?? null;
  const venueLayouts = layouts.filter((l) => (l.venueId ? l.venueId === venueId : venueId === venues[0]?.venueId));
  useEffect(() => { setLayoutId(venueLayouts[0]?.id ?? null); setImgAspect(null); }, [venueId, layouts.length]); // eslint-disable-line react-hooks/exhaustive-deps
  const active = venueLayouts.find((l) => l.id === layoutId) ?? null;

  if (loading) return <p className="text-sm text-muted-foreground py-8 text-center">Carregando layout…</p>;
  if (error) return <p className="text-sm text-destructive py-8 text-center">{error}</p>;
  if (!venues.length) return <p className="text-sm text-muted-foreground py-8 text-center">Nenhum espaço vinculado ao evento.</p>;

  const W = venue?.floorPlanWidthMeters ?? null;
  const H = venue?.floorPlanHeightMeters ?? null;
  const elements = active?.elements ?? [];
  const counts: Record<string, number> = {};
  for (const el of elements) counts[el.type] = (counts[el.type] ?? 0) + 1;
  const legend = Object.entries(counts).map(([type, count]) => ({ type, count, cfg: configs.find((c) => c.type === type) }))
    .sort((a, b) => (a.cfg?.label ?? a.type).localeCompare(b.cfg?.label ?? b.type));

  function style(el: LayoutElement): React.CSSProperties {
    const cfg = configs.find((c) => c.type === el.type);
    const base: React.CSSProperties = { position: 'absolute', left: `${el.x * 100}%`, top: `${el.y * 100}%`, transform: `translate(-50%, -50%) rotate(${el.rotation}deg)`, pointerEvents: 'none' };
    if (W && H && cfg?.widthMeters && cfg?.heightMeters) return { ...base, width: `${(cfg.widthMeters / W) * 100}%`, height: `${(cfg.heightMeters / H) * 100}%` };
    return { ...base, width: '6%', aspectRatio: '1' };
  }

  return (
    <div className="space-y-3">
      {venues.length > 1 && (
        <div className="flex gap-2 overflow-x-auto pb-1">
          {venues.map((v) => (
            <button key={v.venueId} onClick={() => setVenueId(v.venueId)}
              className={`px-3 py-1.5 rounded-full text-sm border whitespace-nowrap ${v.venueId === venueId ? 'bg-primary text-primary-foreground border-primary' : 'hover:bg-accent'}`}>
              {v.venueName}
            </button>
          ))}
        </div>
      )}
      {venueLayouts.length > 1 && (
        <select value={layoutId ?? ''} onChange={(e) => setLayoutId(e.target.value)} className="border rounded-lg px-3 py-2 text-sm bg-background">
          {venueLayouts.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
        </select>
      )}

      {!venue?.floorPlanUrl ? (
        <p className="text-sm text-muted-foreground py-8 text-center border rounded-xl">Planta do espaço ainda não cadastrada.</p>
      ) : !active ? (
        <p className="text-sm text-muted-foreground py-8 text-center border rounded-xl">O layout deste espaço ainda não foi finalizado.</p>
      ) : (
        <div className="border rounded-xl p-2 bg-muted/20 overflow-auto">
          <div className="relative w-full" style={{ aspectRatio: imgAspect ? `${imgAspect}` : (W && H ? `${W}/${H}` : undefined) }}>
            <img src={venue.floorPlanUrl} alt="Planta baixa" className="absolute inset-0 w-full h-full" style={{ objectFit: 'fill' }} draggable={false}
              onLoad={(e) => { const i = e.target as HTMLImageElement; setImgAspect(i.naturalWidth / i.naturalHeight); }} />
            {elements.map((el) => {
              const cfg = configs.find((c) => c.type === el.type);
              return (
                <div key={el.id} style={style(el)}>
                  {cfg?.iconUrl ? <img src={cfg.iconUrl} alt={el.type} className="w-full h-full object-contain drop-shadow" draggable={false} />
                    : <div className="w-full h-full drop-shadow">{ELEMENT_ICONS[el.type]}</div>}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {legend.length > 0 && (
        <div className="border rounded-xl bg-card p-3">
          <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wide mb-2">Legenda</p>
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
            {legend.map(({ type, count, cfg }) => (
              <div key={type} className="flex items-center gap-2 p-1.5 rounded-lg bg-muted/30">
                <div className="w-7 h-7 shrink-0">
                  {cfg?.iconUrl ? <img src={cfg.iconUrl} alt={type} className="w-full h-full object-contain" /> : (ELEMENT_ICONS[type] ?? <div className="w-full h-full bg-muted rounded" />)}
                </div>
                <span className="text-xs truncate flex-1">{cfg?.label ?? type}</span>
                <span className="text-xs font-semibold text-primary">×{count}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

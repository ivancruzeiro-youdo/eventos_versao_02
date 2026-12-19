'use client';

import { useEffect, useRef, useState } from 'react';
import { Upload, Trash2, Pencil, Check, X, Video, Image as ImageIcon, Music, ArrowUp, ArrowDown, MonitorPlay, Ban, Download, FolderUp, Folder, ChevronDown, ChevronRight, Repeat } from 'lucide-react';
import { planUpload, uploadPlan, uploadSummary, folderNameOf, groupByFolder } from '@/lib/media-upload';

interface MediaAsset {
  id: string;
  name: string;
  mediaType: 'video' | 'image' | 'audio';
  mimeType: string;
  sizeBytes: number;
  durationSec: number | null;
  order: number;
  comment: string | null;
  deletedAt: string | null;
  folder: string | null;
}

interface Props {
  eventId: string;
}

const MAX_SIZE_BYTES: Record<'video' | 'image' | 'audio', number> = {
  video: 2 * 1024 * 1024 * 1024,
  image: 50 * 1024 * 1024,
  audio: 2 * 1024 * 1024 * 1024,
};

function formatSize(bytes: number) {
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  if (!bytes) return '0 B';
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${(bytes / Math.pow(k, i)).toFixed(1)} ${sizes[i]}`;
}

function mediaIcon(type: string) {
  if (type === 'video') return <Video size={16} className="text-blue-500 shrink-0" />;
  if (type === 'audio') return <Music size={16} className="text-purple-500 shrink-0" />;
  return <ImageIcon size={16} className="text-green-500 shrink-0" />;
}

export default function EventMediaTab({ eventId }: Props) {
  const [assets, setAssets] = useState<MediaAsset[]>([]);
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<string>('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [editComment, setEditComment] = useState('');
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const [openFolders, setOpenFolders] = useState<Record<string, boolean>>({});

  useEffect(() => { load(); }, [eventId]);

  async function load() {
    setLoading(true);
    try {
      const res = await fetch(`/api/v2/events/${eventId}/media`, { credentials: 'include' });
      if (res.ok) {
        const data = await res.json();
        setAssets(data.assets || []);
      }
    } finally {
      setLoading(false);
    }
  }

  async function handleFiles(e: React.ChangeEvent<HTMLInputElement>, isFolder: boolean) {
    const files = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (!files.length) return;
    const plan = planUpload(files, MAX_SIZE_BYTES, { folder: isFolder });
    if (!plan.ok.length) {
      alert(isFolder ? 'Nenhuma foto ou vídeo encontrado nesta pasta.' : 'Formato não suportado — envie vídeo, imagem ou áudio.');
      return;
    }
    let folder: string | null = null;
    if (isFolder) {
      const name = prompt(`Nome da pasta (${plan.ok.length} foto(s)/vídeo(s)). No painel de LED ela toca em loop.`, folderNameOf(files));
      if (name === null) return;
      folder = name.trim() || folderNameOf(files);
    }

    setUploading(true);
    try {
      const res = await uploadPlan(plan, folder, {
        presign: (body) => fetch(`/api/v2/events/${eventId}/media/presign`, {
          method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        }),
        confirm: (body) => fetch(`/api/v2/events/${eventId}/media/confirm`, {
          method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        }),
        onProgress: setUploadProgress,
      });
      const summary = uploadSummary(res, plan.skipped);
      if (summary) alert(summary);
      if (folder) setOpenFolders((p) => ({ ...p, [folder!]: true }));
      await load();
    } finally {
      setUploading(false);
      setUploadProgress('');
    }
  }

  async function renameFolder(name: string) {
    const to = prompt('Novo nome da pasta:', name);
    if (!to?.trim() || to.trim() === name) return;
    const r = await fetch(`/api/v2/events/${eventId}/media-folder`, {
      method: 'PATCH', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ from: name, to }),
    });
    if (!r.ok) alert((await r.json().catch(() => ({}))).error || 'Não foi possível renomear.');
    load();
  }

  async function removeFolder(name: string, count: number) {
    if (!confirm(`Remover a pasta "${name}" e as ${count} mídia(s) dela? Isso também some do painel de LED do espaço.`)) return;
    await fetch(`/api/v2/events/${eventId}/media-folder?name=${encodeURIComponent(name)}`, { method: 'DELETE', credentials: 'include' });
    load();
  }

  function openRename(asset: MediaAsset) {
    setEditingId(asset.id);
    setEditName(asset.name);
    setEditComment(asset.comment || '');
  }

  async function saveRename(assetId: string) {
    if (!editName.trim()) return;
    await fetch(`/api/v2/events/${eventId}/media/${assetId}`, {
      method: 'PATCH', credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: editName.trim(), comment: editComment }),
    });
    setEditingId(null);
    load();
  }

  async function download(assetId: string) {
    setDownloadingId(assetId);
    try {
      const res = await fetch(`/api/v2/events/${eventId}/media/${assetId}/download`, { credentials: 'include' });
      const data = await res.json();
      if (res.ok && data.downloadUrl) {
        window.open(data.downloadUrl, '_blank');
      } else {
        alert(data.error || 'Erro ao gerar link de download.');
      }
    } finally {
      setDownloadingId(null);
    }
  }

  async function remove(assetId: string, name: string) {
    if (!confirm(`Remover "${name}"? Isso também some do painel de LED do espaço.`)) return;
    await fetch(`/api/v2/events/${eventId}/media/${assetId}`, { method: 'DELETE', credentials: 'include' });
    load();
  }

  async function move(index: number, direction: -1 | 1) {
    const target = index + direction;
    if (target < 0 || target >= assets.length) return;
    const a = assets[index];
    const b = assets[target];
    const reordered = [...assets];
    reordered[index] = b;
    reordered[target] = a;
    setAssets(reordered);
    await Promise.all([
      fetch(`/api/v2/events/${eventId}/media/${a.id}`, {
        method: 'PATCH', credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ order: target }),
      }),
      fetch(`/api/v2/events/${eventId}/media/${b.id}`, {
        method: 'PATCH', credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ order: index }),
      }),
    ]);
  }

  if (loading) return <div className="py-12 text-center text-muted-foreground">Carregando...</div>;

  return (
    <div className="space-y-4">
      <div className="bg-card border rounded-xl p-4">
        <div className="flex items-center gap-2 mb-1">
          <MonitorPlay size={16} className="text-primary" />
          <p className="text-sm font-semibold">Mídia do Painel de LED</p>
        </div>
        <p className="text-xs text-muted-foreground mb-3">
          Vídeos, imagens e áudios que o dispositivo instalado no espaço baixa e exibe no painel de LED durante o evento.
          Limites: vídeo/áudio até 2GB, imagem até 50MB. Arquivos são excluídos automaticamente 4 dias após o evento ser encerrado.
        </p>
        {uploading ? (
          <div className="px-4 py-3 border-2 border-dashed rounded-lg text-sm text-muted-foreground text-center">{uploadProgress || 'Enviando…'}</div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <label className="flex items-center justify-center gap-2 px-4 py-3 border-2 border-dashed rounded-lg cursor-pointer text-sm transition hover:border-primary hover:bg-muted/40">
              <Upload size={16} className="text-muted-foreground" />
              <span className="text-muted-foreground">Enviar vídeo, imagem ou áudio</span>
              <input ref={fileInputRef} type="file" multiple accept="video/*,image/*,audio/*" className="hidden" onChange={(e) => handleFiles(e, false)} />
            </label>
            <label className="flex items-center justify-center gap-2 px-4 py-3 border-2 border-dashed rounded-lg cursor-pointer text-sm transition hover:border-primary hover:bg-muted/40"
              title="Todas as fotos e vídeos da pasta viram uma apresentação que o painel toca em loop">
              <FolderUp size={16} className="text-muted-foreground" />
              <span className="text-muted-foreground">Enviar pasta (apresentação em loop)</span>
              <input ref={folderInputRef} type="file" multiple className="hidden" onChange={(e) => handleFiles(e, true)}
                {...({ webkitdirectory: '', directory: '' } as any)} />
            </label>
          </div>
        )}
      </div>

      {assets.length === 0 ? (
        <div className="bg-card border rounded-xl p-8 text-center text-muted-foreground text-sm">
          Nenhuma mídia enviada para este evento ainda.
        </div>
      ) : (
        <div className="space-y-2">
          {groupByFolder(assets).map((row) => {
            if (row.kind === 'folder') {
              const open = !!openFolders[row.name];
              const live = row.assets.filter((a) => !a.deletedAt);
              const photos = live.filter((a) => a.mediaType === 'image').length;
              const videos = live.filter((a) => a.mediaType === 'video').length;
              return (
                <div key={`f-${row.name}`} className="bg-card border rounded-xl overflow-hidden">
                  <div className="px-4 py-3 flex items-center gap-3">
                    <button onClick={() => setOpenFolders((p) => ({ ...p, [row.name]: !open }))} className="text-muted-foreground">
                      {open ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
                    </button>
                    <Folder size={16} className="text-amber-500 shrink-0" />
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-medium truncate">{row.name}</p>
                      <p className="text-xs text-muted-foreground mt-0.5 flex items-center gap-1">
                        <Repeat size={11} /> Apresentação em loop · {photos} foto(s){videos ? ` · ${videos} vídeo(s)` : ''} · {formatSize(live.reduce((t, a) => t + a.sizeBytes, 0))}
                      </p>
                    </div>
                    <button onClick={() => renameFolder(row.name)} title="Renomear pasta" className="p-1.5 text-muted-foreground hover:text-primary rounded"><Pencil size={14} /></button>
                    <button onClick={() => removeFolder(row.name, row.assets.length)} title="Remover pasta" className="p-1.5 text-muted-foreground hover:text-destructive rounded"><Trash2 size={14} /></button>
                  </div>
                  {open && (
                    <div className="border-t divide-y">
                      {row.assets.map((a) => (
                        <div key={a.id} className={`px-4 py-2 pl-12 flex items-center gap-3 ${a.deletedAt ? 'opacity-60' : ''}`}>
                          {mediaIcon(a.mediaType)}
                          <p className={`text-xs flex-1 truncate ${a.deletedAt ? 'line-through' : ''}`}>{a.name}</p>
                          <span className="text-[11px] text-muted-foreground">{formatSize(a.sizeBytes)}</span>
                          {!a.deletedAt && (
                            <>
                              <button onClick={() => download(a.id)} disabled={downloadingId === a.id} title="Baixar" className="p-1 text-muted-foreground hover:text-primary disabled:opacity-40 rounded"><Download size={13} /></button>
                              <button onClick={() => remove(a.id, a.name)} title="Remover" className="p-1 text-muted-foreground hover:text-destructive rounded"><Trash2 size={13} /></button>
                            </>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            }
            const asset = row.asset;
            const i = row.index;
            return (
            asset.deletedAt ? (
              <div key={asset.id} className="bg-muted/30 border border-dashed rounded-xl px-4 py-3 flex items-center gap-3 opacity-70">
                <Ban size={16} className="text-muted-foreground shrink-0" />
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-medium truncate line-through">{asset.name}</p>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    Excluído automaticamente em {new Date(asset.deletedAt).toLocaleDateString('pt-BR')} (retenção de 4 dias após o encerramento)
                  </p>
                </div>
              </div>
            ) : (
            <div key={asset.id} className="bg-card border rounded-xl px-4 py-3 flex items-center gap-3">
              {mediaIcon(asset.mediaType)}
              <div className="flex-1 min-w-0">
                {editingId === asset.id ? (
                  <div className="space-y-1.5">
                    <div className="flex items-center gap-2">
                      <input
                        autoFocus
                        value={editName}
                        onChange={e => setEditName(e.target.value)}
                        onKeyDown={e => { if (e.key === 'Escape') setEditingId(null); }}
                        placeholder="Nome"
                        className="flex-1 text-sm px-2 py-1 border rounded bg-background"
                      />
                      <button onClick={() => saveRename(asset.id)} className="p-1 text-green-600 hover:bg-green-50 rounded"><Check size={14} /></button>
                      <button onClick={() => setEditingId(null)} className="p-1 text-muted-foreground hover:bg-muted rounded"><X size={14} /></button>
                    </div>
                    <input
                      value={editComment}
                      onChange={e => setEditComment(e.target.value)}
                      onKeyDown={e => { if (e.key === 'Enter') saveRename(asset.id); if (e.key === 'Escape') setEditingId(null); }}
                      placeholder="Comentário — ex: usar às 20h, tocar na abertura"
                      className="w-full text-xs px-2 py-1 border rounded bg-background"
                    />
                  </div>
                ) : (
                  <p className="text-sm font-medium truncate">{asset.name}</p>
                )}
                <p className="text-xs text-muted-foreground mt-0.5">{formatSize(asset.sizeBytes)}</p>
                {editingId !== asset.id && asset.comment && (
                  <p className="text-xs text-muted-foreground italic mt-0.5">{asset.comment}</p>
                )}
              </div>
              <div className="flex items-center gap-1 shrink-0">
                <button onClick={() => move(i, -1)} disabled={i === 0} className="p-1.5 text-muted-foreground hover:text-foreground disabled:opacity-30 rounded"><ArrowUp size={14} /></button>
                <button onClick={() => move(i, 1)} disabled={i === assets.length - 1} className="p-1.5 text-muted-foreground hover:text-foreground disabled:opacity-30 rounded"><ArrowDown size={14} /></button>
                <button
                  onClick={() => download(asset.id)}
                  disabled={downloadingId === asset.id}
                  title="Baixar"
                  className="p-1.5 text-muted-foreground hover:text-primary disabled:opacity-40 rounded"
                >
                  <Download size={14} />
                </button>
                <button onClick={() => openRename(asset)} className="p-1.5 text-muted-foreground hover:text-primary rounded"><Pencil size={14} /></button>
                <button onClick={() => remove(asset.id, asset.name)} className="p-1.5 text-muted-foreground hover:text-destructive rounded"><Trash2 size={14} /></button>
              </div>
            </div>
            )
            );
          })}
        </div>
      )}
    </div>
  );
}

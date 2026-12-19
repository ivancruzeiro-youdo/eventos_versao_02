// Upload de mídia do painel de LED (equipe e portal do cliente): um ou vários arquivos, ou uma
// pasta inteira. Pasta = grupo de fotos/vídeos que o app do painel toca em loop.

export type MediaKind = 'video' | 'image' | 'audio';

export function mediaTypeFromMime(mimeType: string): MediaKind | null {
  if (mimeType === 'image/svg+xml') return null;
  if (mimeType.startsWith('video/')) return 'video';
  if (mimeType.startsWith('image/')) return 'image';
  if (mimeType.startsWith('audio/')) return 'audio';
  return null;
}

// Alguns navegadores/Windows não preenchem file.type para .heic/.mov etc. vindos de pasta.
const EXT_MIME: Record<string, string> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp',
  mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', m4v: 'video/mp4',
  mp3: 'audio/mpeg', wav: 'audio/wav',
  heic: 'image/heic', heif: 'image/heif', avif: 'image/avif', tif: 'image/tiff', tiff: 'image/tiff',
  mkv: 'video/x-matroska', avi: 'video/x-msvideo',
};

// Fotos que o app do painel (Windows) abre em qualquer PC. Vídeo de qualquer formato funciona
// (o app usa decodificadores próprios), mas foto é aberta pelo Windows: WebP/AVIF/TIFF dependem
// do PC e HEIC (iPhone) não abre sem extensão paga — por isso essas são convertidas para JPG
// aqui no navegador antes de enviar. Se o navegador também não conseguir abrir (HEIC no
// Chrome/Edge), o arquivo é recusado com orientação, em vez de virar tela preta no evento.
const PANEL_SAFE_IMAGES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/bmp']);

async function toJpeg(file: File): Promise<File> {
  const bmp = await createImageBitmap(file);
  try {
    const canvas = document.createElement('canvas');
    canvas.width = bmp.width;
    canvas.height = bmp.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('canvas');
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bmp, 0, 0);
    const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/jpeg', 0.92));
    if (!blob) throw new Error('toBlob');
    return new File([blob], file.name.replace(/\.[^.]+$/, '') + '.jpg', { type: 'image/jpeg' });
  } finally {
    bmp.close();
  }
}
export function mimeOf(file: File): string {
  if (file.type) return file.type;
  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
  return EXT_MIME[ext] ?? '';
}

// Nome da pasta escolhida (primeiro segmento do caminho relativo).
export function folderNameOf(files: File[]): string {
  const rel = (files[0] as any)?.webkitRelativePath as string | undefined;
  return rel?.split('/')[0]?.trim() || 'Pasta';
}

const collator = new Intl.Collator('pt-BR', { numeric: true, sensitivity: 'base' });
export function sortByPath(files: File[]): File[] {
  return [...files].sort((a, b) => collator.compare((a as any).webkitRelativePath || a.name, (b as any).webkitRelativePath || b.name));
}

export interface UploadPlan {
  ok: { file: File; mime: string; kind: MediaKind }[];
  skipped: { name: string; reason: string }[];
}

// Separa o que dá pra enviar. Em pasta só entram fotos e vídeos (é uma apresentação);
// arquivos de sistema (.DS_Store, Thumbs.db) e outros formatos são ignorados com aviso.
export function planUpload(files: File[], maxSize: Record<MediaKind, number>, opts: { folder: boolean }): UploadPlan {
  const plan: UploadPlan = { ok: [], skipped: [] };
  for (const file of opts.folder ? sortByPath(files) : files) {
    if (file.name.startsWith('.') || /^thumbs\.db$/i.test(file.name) || /^desktop\.ini$/i.test(file.name)) continue;
    const mime = mimeOf(file);
    const kind = mediaTypeFromMime(mime);
    if (!kind || (opts.folder && kind === 'audio')) { plan.skipped.push({ name: file.name, reason: 'formato não suportado' }); continue; }
    if (file.size > maxSize[kind]) { plan.skipped.push({ name: file.name, reason: `maior que ${Math.round(maxSize[kind] / 1048576)}MB` }); continue; }
    plan.ok.push({ file, mime, kind });
  }
  return plan;
}

export interface UploadCallbacks {
  presign: (body: { filename: string; mimeType: string; sizeBytes: number }) => Promise<Response>;
  confirm: (body: Record<string, unknown>) => Promise<Response>;
  onProgress: (text: string) => void;
}

// Envia em sequência (uma por vez — muitas fotos em paralelo saturam a conexão do cliente e
// fazem tudo falhar junto). Erro num arquivo não interrompe os demais.
export async function uploadPlan(plan: UploadPlan, folder: string | null, cb: UploadCallbacks): Promise<{ sent: number; failed: string[] }> {
  const failed: string[] = [];
  let sent = 0;
  const total = plan.ok.length;
  for (let i = 0; i < total; i++) {
    let { file, mime } = plan.ok[i];
    const prefix = total > 1 ? `Enviando ${i + 1} de ${total}` : 'Enviando';
    cb.onProgress(`${prefix}: ${file.name}`);
    if (plan.ok[i].kind === 'image' && !PANEL_SAFE_IMAGES.has(mime)) {
      try {
        file = await toJpeg(file);
        mime = 'image/jpeg';
      } catch {
        const heic = /heic|heif/i.test(mime) || /\.(heic|heif)$/i.test(file.name);
        plan.skipped.push({
          name: file.name,
          reason: heic
            ? 'foto HEIC do iPhone — envie em JPG (no iPhone: Ajustes › Câmera › Formatos › Mais compatível) ou envie pelo Safari'
            : 'formato de foto não suportado — envie em JPG ou PNG',
        });
        continue;
      }
    }
    try {
      const pre = await cb.presign({ filename: file.name, mimeType: mime, sizeBytes: file.size });
      if (!pre.ok) throw new Error((await pre.json().catch(() => ({}))).error || 'presign');
      const { uploadUrl, s3Key, mediaType } = await pre.json();
      const put = await fetch(uploadUrl, { method: 'PUT', headers: { 'Content-Type': mime }, body: file });
      if (!put.ok) throw new Error('upload');
      const conf = await cb.confirm({ name: file.name, mediaType, mimeType: mime, sizeBytes: file.size, s3Key, folder });
      if (!conf.ok) throw new Error('confirm');
      sent++;
    } catch {
      failed.push(file.name);
    }
  }
  return { sent, failed };
}

export function uploadSummary(res: { sent: number; failed: string[] }, skipped: UploadPlan['skipped']): string | null {
  const parts: string[] = [];
  if (res.failed.length) parts.push(`${res.failed.length} arquivo(s) falharam no envio: ${res.failed.slice(0, 5).join(', ')}${res.failed.length > 5 ? '…' : ''}. Tente enviar de novo.`);
  if (skipped.length) parts.push(`${skipped.length} arquivo(s) ignorado(s): ${skipped.slice(0, 5).map((s) => `${s.name} (${s.reason})`).join(', ')}${skipped.length > 5 ? '…' : ''}`);
  return parts.length ? `${res.sent} enviado(s).\n\n${parts.join('\n\n')}` : null;
}

// Agrupa a lista para exibição: itens soltos e pastas, na ordem do primeiro item de cada pasta.
export type MediaRow<T> = { kind: 'item'; asset: T; index: number } | { kind: 'folder'; name: string; assets: T[] };
export function groupByFolder<T extends { folder?: string | null }>(assets: T[]): MediaRow<T>[] {
  const rows: MediaRow<T>[] = [];
  const byFolder = new Map<string, T[]>();
  assets.forEach((a, index) => {
    if (!a.folder) { rows.push({ kind: 'item', asset: a, index }); return; }
    let list = byFolder.get(a.folder);
    if (!list) { list = []; byFolder.set(a.folder, list); rows.push({ kind: 'folder', name: a.folder, assets: list }); }
    list.push(a);
  });
  return rows;
}

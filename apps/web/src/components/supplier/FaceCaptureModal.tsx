'use client';

import { useEffect, useRef, useState } from 'react';
import { Camera, ImageUp, Loader2, RotateCcw, X, ScanFace } from 'lucide-react';
import { supplierApi } from '@/lib/supplier-api';

// Reduz o frame pra um tamanho de foto de identificação antes de virar base64 (o frame cru de
// câmera de celular vira um arquivo enorme à toa) — mesmo cuidado do perfil do freelancer.
function toJpegDataUrl(source: CanvasImageSource, w: number, h: number, maxDim = 720): string {
  const scale = Math.min(1, maxDim / Math.max(w, h));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(w * scale);
  canvas.height = Math.round(h * scale);
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/jpeg', 0.88);
}

interface Props {
  personId: string;
  personName: string;
  onClose: () => void;
  onSaved: () => void;
}

// Foto facial pro controle de acesso: câmera frontal (ou arquivo, se a câmera não abrir), prévia,
// consentimento explícito (LGPD — dado biométrico) e envio.
export default function FaceCaptureModal({ personId, personName, onClose, onSaved }: Props) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const [cameraOn, setCameraOn] = useState(false);
  const [preview, setPreview] = useState<string | null>(null);
  const [consent, setConsent] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  function stopCamera() {
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    setCameraOn(false);
  }

  async function startCamera() {
    setError('');
    setPreview(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user', width: { ideal: 1280 } }, audio: false });
      streamRef.current = stream;
      setCameraOn(true);
      requestAnimationFrame(() => { if (videoRef.current) videoRef.current.srcObject = stream; });
    } catch {
      // Sem câmera ou permissão negada: o seletor de arquivo no celular já oferece a câmera.
      fileRef.current?.click();
    }
  }

  useEffect(() => {
    startCamera();
    return () => stopCamera();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function capture() {
    const v = videoRef.current;
    if (!v || !v.videoWidth) return;
    setPreview(toJpegDataUrl(v, v.videoWidth, v.videoHeight));
    stopCamera();
  }

  function onFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (!file.type.startsWith('image/')) { setError('Selecione uma imagem.'); return; }
    const img = new Image();
    img.onload = () => {
      setPreview(toJpegDataUrl(img, img.naturalWidth, img.naturalHeight));
      URL.revokeObjectURL(img.src);
      stopCamera();
    };
    img.src = URL.createObjectURL(file);
  }

  async function save() {
    if (!preview || !consent) return;
    setSaving(true);
    setError('');
    try {
      await supplierApi(`/people/${personId}/photo`, { body: { imageBase64: preview, consent: true } });
      onSaved();
    } catch (err: any) {
      setError(err.message || 'Não foi possível salvar a foto.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/70 flex items-end sm:items-center justify-center p-0 sm:p-4" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="bg-background w-full sm:max-w-md rounded-t-2xl sm:rounded-2xl max-h-[95vh] overflow-y-auto">
        <div className="flex items-center justify-between px-5 py-3 border-b">
          <div className="min-w-0">
            <p className="font-semibold flex items-center gap-2"><ScanFace size={18} /> Foto para acesso</p>
            <p className="text-xs text-muted-foreground truncate">{personName}</p>
          </div>
          <button onClick={() => { stopCamera(); onClose(); }} className="p-1.5 rounded hover:bg-accent" aria-label="Fechar"><X size={18} /></button>
        </div>

        <div className="p-5 space-y-4">
          <ul className="text-xs text-muted-foreground space-y-1 list-disc pl-4">
            <li>Rosto inteiro, de frente, olhando para a câmera.</li>
            <li>Lugar bem iluminado, sem boné, óculos escuros ou máscara.</li>
            <li>Só uma pessoa na foto.</li>
          </ul>

          <div className="relative aspect-[3/4] bg-black rounded-xl overflow-hidden">
            {preview ? (
              <img src={preview} alt="Prévia da foto" className="w-full h-full object-cover" />
            ) : cameraOn ? (
              <>
                <video ref={videoRef} autoPlay playsInline muted className="w-full h-full object-cover -scale-x-100" />
                <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
                  <div className="w-[62%] aspect-[3/4] rounded-[50%] border-2 border-white/80 shadow-[0_0_0_9999px_rgba(0,0,0,0.35)]" />
                </div>
              </>
            ) : (
              <div className="w-full h-full flex items-center justify-center text-white/70 text-sm px-6 text-center">
                Câmera indisponível. Envie uma foto do arquivo.
              </div>
            )}
          </div>

          <input ref={fileRef} type="file" accept="image/*" capture="user" className="hidden" onChange={onFile} />

          {!preview ? (
            <div className="grid grid-cols-2 gap-2">
              <button onClick={capture} disabled={!cameraOn} className="py-3 rounded-xl bg-primary text-primary-foreground font-semibold flex items-center justify-center gap-2 disabled:opacity-50">
                <Camera size={18} /> Tirar foto
              </button>
              <button onClick={() => fileRef.current?.click()} className="py-3 rounded-xl border font-medium flex items-center justify-center gap-2 hover:bg-accent">
                <ImageUp size={18} /> Arquivo
              </button>
            </div>
          ) : (
            <>
              <label className="flex items-start gap-2 text-sm bg-muted/50 rounded-lg p-3 cursor-pointer">
                <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} className="mt-0.5" />
                <span>
                  Autorizo o uso desta foto pela YouDO exclusivamente para identificação e liberação de acesso
                  (reconhecimento facial) nos eventos em que {personName.split(' ')[0]} vai trabalhar, conforme a LGPD.
                </span>
              </label>
              <div className="grid grid-cols-2 gap-2">
                <button onClick={startCamera} className="py-3 rounded-xl border font-medium flex items-center justify-center gap-2 hover:bg-accent">
                  <RotateCcw size={16} /> Tirar outra
                </button>
                <button onClick={save} disabled={!consent || saving} className="py-3 rounded-xl bg-primary text-primary-foreground font-semibold flex items-center justify-center gap-2 disabled:opacity-50">
                  {saving && <Loader2 size={16} className="animate-spin" />} Salvar foto
                </button>
              </div>
            </>
          )}

          {error && <div className="bg-destructive/10 text-destructive text-sm rounded-lg px-3 py-2">{error}</div>}
        </div>
      </div>
    </div>
  );
}

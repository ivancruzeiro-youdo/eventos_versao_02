'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Briefcase, KeyRound, MessageCircle, ArrowLeft, Loader2 } from 'lucide-react';
import { supplierApi, formatCpf, cpfValid } from '@/lib/supplier-api';

type Step = 'cpf' | 'password' | 'code' | 'newPassword';

export default function SupplierLoginPage() {
  const router = useRouter();
  const [step, setStep] = useState<Step>('cpf');
  const [cpf, setCpf] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [maskedPhone, setMaskedPhone] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [info, setInfo] = useState('');
  const [resendIn, setResendIn] = useState(0);

  // Já logado → vai direto pra lista de eventos.
  useEffect(() => {
    supplierApi('/me').then(() => router.replace('/fornecedor')).catch(() => {});
  }, [router]);

  useEffect(() => {
    if (resendIn <= 0) return;
    const t = setTimeout(() => setResendIn((s) => s - 1), 1000);
    return () => clearTimeout(t);
  }, [resendIn]);

  const cpfDigits = cpf.replace(/\D/g, '');
  const cpfOk = cpfValid(cpfDigits);

  function reset(next: Step) {
    setError('');
    setInfo('');
    setStep(next);
  }

  async function run(fn: () => Promise<void>) {
    setBusy(true);
    setError('');
    try {
      await fn();
    } catch (err: any) {
      setError(err.message || 'Algo deu errado. Tente novamente.');
    } finally {
      setBusy(false);
    }
  }

  const loginWithPassword = () => run(async () => {
    await supplierApi('/auth/login', { body: { cpf: cpfDigits, password } });
    router.replace('/fornecedor');
  });

  const requestCode = () => run(async () => {
    const res = await supplierApi<{ sent: boolean; maskedPhone?: string; message?: string }>('/auth/code', { body: { cpf: cpfDigits } });
    setCode('');
    setResendIn(60);
    setMaskedPhone(res.maskedPhone ?? '');
    setInfo(res.sent ? '' : (res.message ?? ''));
    setStep('code');
  });

  const verifyCode = () => run(async () => {
    const res = await supplierApi<{ hasPassword: boolean }>('/auth/verify', { body: { cpf: cpfDigits, code } });
    if (res.hasPassword) router.replace('/fornecedor');
    else reset('newPassword');
  });

  const savePassword = () => run(async () => {
    await supplierApi('/auth/password', { body: { password: newPassword } });
    router.replace('/fornecedor');
  });

  const input = 'w-full border rounded-xl px-4 py-3 text-base bg-background focus:outline-none focus:ring-2 focus:ring-primary';
  const primaryBtn = 'w-full py-3 rounded-xl bg-primary text-primary-foreground font-semibold flex items-center justify-center gap-2 hover:bg-primary/90 disabled:opacity-50 transition';
  const secondaryBtn = 'w-full py-3 rounded-xl border font-medium flex items-center justify-center gap-2 hover:bg-accent disabled:opacity-50 transition';

  return (
    <div className="min-h-screen bg-background flex items-center justify-center px-4 py-10">
      <div className="w-full max-w-sm">
        <div className="text-center mb-8">
          <div className="mx-auto mb-3 w-12 h-12 rounded-2xl bg-primary/10 text-primary flex items-center justify-center">
            <Briefcase size={24} />
          </div>
          <h1 className="text-2xl font-bold">Portal do Fornecedor</h1>
          <p className="text-sm text-muted-foreground mt-1">YouDO Experience</p>
        </div>

        <div className="bg-card border rounded-2xl p-6 space-y-4 shadow-sm">
          {step !== 'cpf' && step !== 'newPassword' && (
            <button onClick={() => reset('cpf')} className="text-sm text-muted-foreground flex items-center gap-1 hover:text-foreground">
              <ArrowLeft size={14} /> {formatCpf(cpfDigits)}
            </button>
          )}

          {step === 'cpf' && (
            <>
              <div>
                <label htmlFor="cpf" className="block text-sm font-medium mb-1.5">CPF</label>
                <input id="cpf" inputMode="numeric" autoComplete="username" placeholder="000.000.000-00" value={formatCpf(cpf)}
                  onChange={(e) => setCpf(e.target.value)} className={input} autoFocus />
                {cpfDigits.length === 11 && !cpfOk && <p className="text-xs text-destructive mt-1">CPF inválido.</p>}
              </div>
              <button disabled={!cpfOk || busy} onClick={requestCode} className={primaryBtn}>
                {busy ? <Loader2 size={18} className="animate-spin" /> : <MessageCircle size={18} />} Receber código no WhatsApp
              </button>
              <button disabled={!cpfOk || busy} onClick={() => reset('password')} className={secondaryBtn}>
                <KeyRound size={18} /> Entrar com senha
              </button>
            </>
          )}

          {step === 'password' && (
            <form onSubmit={(e) => { e.preventDefault(); loginWithPassword(); }} className="space-y-4">
              <div>
                <label htmlFor="pw" className="block text-sm font-medium mb-1.5">Senha</label>
                <input id="pw" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} className={input} autoFocus />
              </div>
              <button type="submit" disabled={!password || busy} className={primaryBtn}>
                {busy && <Loader2 size={18} className="animate-spin" />} Entrar
              </button>
              <button type="button" disabled={busy} onClick={requestCode} className="w-full text-sm text-primary hover:underline">
                Esqueci a senha / entrar com código pelo WhatsApp
              </button>
            </form>
          )}

          {step === 'code' && (
            <form onSubmit={(e) => { e.preventDefault(); verifyCode(); }} className="space-y-4">
              <p className="text-sm text-muted-foreground">
                {maskedPhone ? <>Enviamos um código de 6 dígitos para o WhatsApp <strong className="text-foreground">{maskedPhone}</strong>.</> : info}
              </p>
              <input inputMode="numeric" autoComplete="one-time-code" maxLength={6} placeholder="000000" value={code}
                onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                className={`${input} text-center text-2xl tracking-[0.5em] font-semibold`} autoFocus />
              <button type="submit" disabled={code.length !== 6 || busy} className={primaryBtn}>
                {busy && <Loader2 size={18} className="animate-spin" />} Entrar
              </button>
              <button type="button" disabled={resendIn > 0 || busy} onClick={requestCode} className="w-full text-sm text-primary hover:underline disabled:text-muted-foreground disabled:no-underline">
                {resendIn > 0 ? `Reenviar código em ${resendIn}s` : 'Reenviar código'}
              </button>
            </form>
          )}

          {step === 'newPassword' && (
            <form onSubmit={(e) => { e.preventDefault(); savePassword(); }} className="space-y-4">
              <div>
                <p className="font-semibold">Crie uma senha (opcional)</p>
                <p className="text-sm text-muted-foreground mt-1">Com senha você entra sem precisar do código. Você sempre pode entrar pelo WhatsApp também.</p>
              </div>
              <input type="password" autoComplete="new-password" placeholder="Mínimo 6 caracteres" value={newPassword} onChange={(e) => setNewPassword(e.target.value)} className={input} autoFocus />
              <button type="submit" disabled={newPassword.length < 6 || busy} className={primaryBtn}>
                {busy && <Loader2 size={18} className="animate-spin" />} Salvar senha
              </button>
              <button type="button" onClick={() => router.replace('/fornecedor')} className="w-full text-sm text-muted-foreground hover:text-foreground">
                Agora não
              </button>
            </form>
          )}

          {error && <div className="bg-destructive/10 text-destructive text-sm rounded-lg px-3 py-2">{error}</div>}
        </div>

        <p className="text-center text-xs text-muted-foreground mt-6">
          O acesso é liberado para fornecedores vinculados a um evento YouDO. Dúvidas? Fale com a equipe que te contratou.
        </p>
      </div>
    </div>
  );
}

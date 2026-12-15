'use client';

export interface SupplierQuestion {
  id: string;
  text: string;
  type: 'text' | 'textarea' | 'select' | 'multiselect' | 'checkbox' | 'date' | 'number';
  required: boolean;
  options: string[] | null;
}

const field = 'w-full border rounded-lg px-3 py-2 text-sm bg-background focus:outline-none focus:ring-2 focus:ring-primary disabled:opacity-70';

// Campo de resposta do checklist do fornecedor conforme o tipo da pergunta.
export default function QuestionInput({ q, value, onChange, disabled }: { q: SupplierQuestion; value: any; onChange: (v: any) => void; disabled?: boolean }) {
  const opts = Array.isArray(q.options) ? q.options : [];
  switch (q.type) {
    case 'textarea':
      return <textarea rows={3} value={value ?? ''} onChange={(e) => onChange(e.target.value)} disabled={disabled} className={`${field} resize-none`} />;
    case 'number':
      return <input type="number" inputMode="decimal" value={value ?? ''} onChange={(e) => onChange(e.target.value === '' ? null : Number(e.target.value))} disabled={disabled} className={field} />;
    case 'date':
      return <input type="date" value={value ?? ''} onChange={(e) => onChange(e.target.value)} disabled={disabled} className={field} />;
    case 'checkbox':
      return (
        <div className="flex gap-2">
          {['Sim', 'Não'].map((o) => (
            <button key={o} type="button" disabled={disabled} onClick={() => onChange(o === 'Sim')}
              className={`px-4 py-2 rounded-lg border text-sm ${value === (o === 'Sim') ? 'bg-primary text-primary-foreground border-primary' : 'hover:bg-accent'}`}>{o}</button>
          ))}
        </div>
      );
    case 'select':
      return (
        <select value={value ?? ''} onChange={(e) => onChange(e.target.value)} disabled={disabled} className={field}>
          <option value="">Selecione…</option>
          {opts.map((o) => <option key={o} value={o}>{o}</option>)}
        </select>
      );
    case 'multiselect': {
      const arr: string[] = Array.isArray(value) ? value : [];
      return (
        <div className="flex flex-wrap gap-2">
          {opts.map((o) => {
            const on = arr.includes(o);
            return (
              <button key={o} type="button" disabled={disabled} onClick={() => onChange(on ? arr.filter((x) => x !== o) : [...arr, o])}
                className={`px-3 py-1.5 rounded-full border text-sm ${on ? 'bg-primary text-primary-foreground border-primary' : 'hover:bg-accent'}`}>{o}</button>
            );
          })}
        </div>
      );
    }
    default:
      return <input type="text" value={value ?? ''} onChange={(e) => onChange(e.target.value)} disabled={disabled} className={field} />;
  }
}

export function answered(v: any): boolean {
  if (v === null || v === undefined) return false;
  if (typeof v === 'string') return v.trim().length > 0;
  if (Array.isArray(v)) return v.length > 0;
  return true;
}

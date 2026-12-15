'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Briefcase, LogOut } from 'lucide-react';
import { supplierApi } from '@/lib/supplier-api';

export default function SupplierHeader({ name }: { name?: string }) {
  const router = useRouter();

  async function logout() {
    await supplierApi('/auth/logout', { body: {} }).catch(() => {});
    router.replace('/fornecedor/login');
  }

  return (
    <header className="sticky top-0 z-30 bg-card/95 backdrop-blur border-b">
      <div className="max-w-3xl mx-auto px-4 h-14 flex items-center justify-between gap-3">
        <Link href="/fornecedor" className="flex items-center gap-2 font-semibold">
          <span className="w-8 h-8 rounded-lg bg-primary/10 text-primary flex items-center justify-center"><Briefcase size={16} /></span>
          <span className="hidden sm:inline">Portal do Fornecedor</span>
        </Link>
        <div className="flex items-center gap-3 min-w-0">
          {name && <span className="text-sm text-muted-foreground truncate">{name}</span>}
          <button onClick={logout} className="flex items-center gap-1.5 text-sm px-3 py-1.5 border rounded-lg hover:bg-accent transition shrink-0">
            <LogOut size={14} /> Sair
          </button>
        </div>
      </div>
    </header>
  );
}

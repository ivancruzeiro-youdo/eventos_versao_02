'use client';

import { useEffect, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import Link from 'next/link';
import Layout from '@/components/Layout';
import EventPlanTab from '@/components/EventPlanTab';
import EventGuestsTab from '@/components/EventGuestsTab';
import EventCommentsTab from '@/components/EventCommentsTab';
import EventFilesTab from '@/components/EventFilesTab';
import EventScheduleTab from '@/components/EventScheduleTab';
import EventItemsTab from '@/components/EventItemsTab';
import EventMediaTab from '@/components/EventMediaTab';
import EventMaoDeObraTab from '@/components/EventMaoDeObraTab';
import EventTaxasTab from '@/components/EventTaxasTab';
import EventActivitiesTab from '@/components/EventActivitiesTab';
import EventLayoutTab from '@/components/EventLayoutTab';
import EventKitchenTab from '@/components/EventKitchenTab';
import EventTeamTab from '@/components/EventTeamTab';
import EventProfessionalsTab from '@/components/EventProfessionalsTab';
import EventSpotifyPlaylist from '@/components/EventSpotifyPlaylist';
import UserpStatusBanner from '@/components/UserpStatusBanner';
import CheckinLimitAlert from '@/components/CheckinLimitAlert';
import EventChargesPanel, { type ChargeBilling } from '@/components/EventChargesPanel';
import { eventsApi, guestsApi, degustacoesApi } from '@/lib/api';
import { formatDateTime, getStatusColor, getStatusLabel, getEventDisplayStatus, formatPhone, formatCpf } from '@/lib/utils';
import {
  MessageCircle, FileText, Clock, CheckSquare, Users,
  ClipboardList, Briefcase, UtensilsCrossed, HardHat, Trash2, ChevronDown,
  Calendar, MapPin, Pencil, Check, X, Copy, UserCog, ChefHat, LogOut, Star, Plus,
  GripVertical, Printer, Mail, Phone, CreditCard, FileSignature, Receipt, ListTodo, LayoutGrid, AlertTriangle, Camera, MonitorPlay, Music, Wine, PartyPopper,
  ExternalLink, Loader2,
} from 'lucide-react';

interface EventContract {
  id: string;
  externalId: string;
  adendo: string | null;
  rawJson: {
    cliente_info?: {
      razaosocial?: string;
      cnpj_cpf?: string;
      email?: string;
      enderecoemail?: string;
      fone?: string;
      numerotelefone?: string;
    };
    [key: string]: any;
  };
}

interface Event {
  id: string;
  name: string;
  publicName: string | null;
  clientName: string;
  status: string;
  setupAt: string | null;
  startAt: string | null;
  teardownAt: string | null;
  checkoutAt: string | null;
  notes: string | null;
  clientToken: string | null;
  reservationNumber: string | null;
  venues: { venue: { id: string; name: string; address: string | null } }[];
  guests: { id: string; name: string; phone: string | null; cpf: string | null; status: string }[];
  _count?: { guests: number };
  contracts?: EventContract[];
  npsOrganizador?: { submittedAt: string | null } | null;
  chargeBilling?: ChargeBilling | null;
  degustacao?: {
    visibility: string;
    maxGuests: number;
    links: { id: string; token: string; nome: string; userpEntidadeId: number; email: string | null; enrolledEventId: string | null; enrolledGuestNames: string[]; notes: string | null; guests?: { id: string; status: string; checkedInAt: string | null }[] }[];
  } | null;
}

interface ChecklistItem {
  id: string;
  text: string;
  done: boolean;
  doneAt?: string;
  doneBy?: { name: string };
  doneByFreelancer?: { name: string };
  order: number;
}

interface EventChecklist {
  id: string;
  title: string;
  items: ChecklistItem[];
}

const tabs = [
  { id: 'comments', label: 'Comentários', icon: MessageCircle },
  { id: 'atividades', label: 'Atividades', icon: ListTodo },
  { id: 'files', label: 'Arquivos', icon: FileText },
  { id: 'schedule', label: 'Cronograma', icon: Clock },
  { id: 'checklists', label: 'Checklists', icon: CheckSquare },
  { id: 'guests', label: 'Convidados', icon: Users },
  { id: 'plan', label: 'Plano do Evento', icon: ClipboardList },
  { id: 'mao-de-obra', label: 'Mão de Obra', icon: Briefcase },
  { id: 'food', label: 'A&B', icon: UtensilsCrossed },
  { id: 'infra', label: 'Infraestrutura', icon: HardHat },
  { id: 'entretenimento', label: 'Entretenimento', icon: PartyPopper },
  { id: 'kitchen', label: 'Cozinha', icon: ChefHat },
  { id: 'team', label: 'Pessoas', icon: UserCog },
  { id: 'professionals', label: 'Profissionais', icon: Camera },
  { id: 'layout', label: 'Layout', icon: LayoutGrid },
  { id: 'media', label: 'Mídia', icon: MonitorPlay },
  { id: 'spotify', label: 'Spotify', icon: Music },
];

// Datas da Userp vêm como "2026-06-29 12:16:06".
function fmtUserpDate(v: string | null | undefined): string {
  const m = String(v || '').match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/);
  return m ? `${m[3]}/${m[2]}/${m[1]} às ${m[4]}:${m[5]}` : String(v || '');
}

function removalHeadline(pr: {
  externalId: string; reason: 'cancelled' | 'annulled' | 'missing' | 'unlinked';
  simulation: { numero: string | null; canceladaEm: string | null; anuladaEm: string | null } | null;
}): string {
  const num = pr.simulation?.numero ? ` (nº ${pr.simulation.numero})` : '';
  if (pr.reason === 'cancelled') return `Contrato ${pr.externalId}: a simulação${num} foi CANCELADA no UERP em ${fmtUserpDate(pr.simulation?.canceladaEm)}.`;
  if (pr.reason === 'annulled') return `Contrato ${pr.externalId}: a simulação${num} foi ANULADA no UERP em ${fmtUserpDate(pr.simulation?.anuladaEm)}.`;
  if (pr.reason === 'missing') return `Contrato ${pr.externalId} não foi mais encontrado no UERP.`;
  return `Contrato ${pr.externalId} foi desvinculado do contrato principal no UERP.`;
}

function removalExplanation(reason: 'cancelled' | 'annulled' | 'missing' | 'unlinked'): string {
  if (reason === 'cancelled') return 'Uma simulação cancelada deixa de valer — o contrato costuma ser substituído por outro. Para sair do sistema, é preciso confirmar.';
  if (reason === 'annulled') return 'Uma simulação anulada deixa de valer. Para sair do sistema, é preciso confirmar.';
  if (reason === 'missing') return 'O contrato não existe mais no UERP. Para sair do sistema, é preciso confirmar.';
  return 'O contrato ainda existe no UERP, mas não está mais ligado a este como secundário. Para sair do sistema, é preciso confirmar.';
}

export default function EventDetailPage() {
  const params = useParams();
  const eventId = params.id as string;
  const [event, setEvent] = useState<Event | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [activeTab, setActiveTab] = useState('comments');

  // Checklist state
  const [checklists, setChecklists] = useState<EventChecklist[]>([]);
  const [checklistLoading, setChecklistLoading] = useState(false);
  const [templates, setTemplates] = useState<{id: string; title: string}[]>([]);
  const [expandedChecklistId, setExpandedChecklistId] = useState<string | null>(null);
  const [newItemTexts, setNewItemTexts] = useState<Record<string, string>>({});
  const [editingItem, setEditingItem] = useState<{ id: string; text: string } | null>(null);
  const [dragItemId, setDragItemId] = useState<string | null>(null);
  const [dragOverItemId, setDragOverItemId] = useState<string | null>(null);

  // Briefing state
  const [briefing, setBriefing] = useState<any>(null);
  const [briefingTemplates, setBriefingTemplates] = useState<{id: string; title: string}[]>([]);

  // Tab badges (pending indicators)
  const [tabBadges, setTabBadges] = useState<Record<string, boolean>>({});
  const [contractHealth, setContractHealth] = useState<Record<string, { missing: boolean; unlinkedInUerp: boolean; cancelledInUerp: boolean }>>({});
  const [pendingRemovals, setPendingRemovals] = useState<{
    contractId: string; externalId: string; clientCode: string; startDate: string;
    reason: 'cancelled' | 'annulled' | 'missing' | 'unlinked';
    simulation: { numero: string | null; canceladaEm: string | null; anuladaEm: string | null } | null;
    items: { id: string; name: string; category: string; quantity: number }[];
  }[]>([]);
  const [confirmingRemovalId, setConfirmingRemovalId] = useState<string | null>(null);
  const [pendingItemRemovals, setPendingItemRemovals] = useState<{
    itemId: string; name: string; category: string; quantity: number; contractExternalId: string | null;
  }[]>([]);
  const [confirmingItemRemovalId, setConfirmingItemRemovalId] = useState<string | null>(null);

  // Inline date editing
  const [editingDates, setEditingDates] = useState(false);
  const [dateForm, setDateForm] = useState({ setupAt: '', startAt: '', teardownAt: '', checkoutAt: '' });
  const [savingDates, setSavingDates] = useState(false);

  // Inline public name editing
  const [editingPublicName, setEditingPublicName] = useState(false);
  const [publicNameForm, setPublicNameForm] = useState('');
  const [savingPublicName, setSavingPublicName] = useState(false);

  // Client portal
  const [showClientPanel, setShowClientPanel] = useState(false);
  const [reservationInput, setReservationInput] = useState('');
  const [savingReservation, setSavingReservation] = useState(false);
  const [generatingToken, setGeneratingToken] = useState(false);

  // Degustação — link público via entidade Userp
  const [userpEntidadeInput, setUserpEntidadeInput] = useState('');
  const [generatingLink, setGeneratingLink] = useState(false);
  const [linkError, setLinkError] = useState('');
  const [expandedLinkId, setExpandedLinkId] = useState<string | null>(null);
  const [expandedAdendoIds, setExpandedAdendoIds] = useState<Set<string>>(new Set());
  const [deletingLinkId, setDeletingLinkId] = useState<string | null>(null);
  const [editingLinkId, setEditingLinkId] = useState<string | null>(null);
  const [editGuestNames, setEditGuestNames] = useState<string[]>([]);
  const [savingGuests, setSavingGuests] = useState(false);
  const [editGuestsError, setEditGuestsError] = useState('');
  const [editingNotesLinkId, setEditingNotesLinkId] = useState<string | null>(null);
  const [notesDraft, setNotesDraft] = useState('');
  const [savingNotes, setSavingNotes] = useState(false);
  const [notesError, setNotesError] = useState('');
  const [leadInfoByLink, setLeadInfoByLink] = useState<Record<string, { simulacoes: any[]; contratos: any[] }>>({});
  const [loadingLeadInfoId, setLoadingLeadInfoId] = useState<string | null>(null);
  const [leadInfoError, setLeadInfoError] = useState<Record<string, string>>({});

  function toLocalInput(iso: string | null): string {
    if (!iso) return '';
    // Convert UTC ISO to America/Sao_Paulo local datetime-local input value
    const d = new Date(iso);
    const tzOffset = -3 * 60; // BRT = UTC-3
    const local = new Date(d.getTime() + tzOffset * 60_000);
    return local.toISOString().slice(0, 16);
  }

  function openDateEdit() {
    setDateForm({
      setupAt: toLocalInput(event!.setupAt),
      startAt: toLocalInput(event!.startAt),
      teardownAt: toLocalInput(event!.teardownAt),
      checkoutAt: toLocalInput(event!.checkoutAt),
    });
    setEditingDates(true);
  }

  function openPublicNameEdit() {
    setPublicNameForm(event!.publicName || '');
    setEditingPublicName(true);
  }

  async function savePublicName() {
    if (!publicNameForm.trim()) { alert('Campo obrigatório.'); return; }
    setSavingPublicName(true);
    try {
      const response = await fetch(`/api/v2/events/${eventId}`, {
        method: 'PATCH',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ publicName: publicNameForm.trim() }),
      });
      if (!response.ok) {
        const error = await response.json().catch(() => ({}));
        alert(error.error || 'Erro ao salvar o nome de divulgação.');
        return;
      }
      await loadEvent();
      setEditingPublicName(false);
    } catch (err) {
      alert('Erro ao salvar o nome de divulgação.');
    } finally {
      setSavingPublicName(false);
    }
  }

  async function saveDates() {
    setSavingDates(true);
    try {
      const toUTC = (local: string) => local ? new Date(local + ':00-03:00').toISOString() : undefined;
      const response = await fetch(`/api/v2/events/${eventId}`, {
        method: 'PATCH',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          setupAt: toUTC(dateForm.setupAt),
          startAt: toUTC(dateForm.startAt),
          teardownAt: toUTC(dateForm.teardownAt),
          checkoutAt: toUTC(dateForm.checkoutAt),
        }),
      });
      if (!response.ok) {
        const error = await response.json().catch(() => ({}));
        alert(error.error || 'Erro ao salvar as datas do evento.');
        return;
      }
      await loadEvent();
      setEditingDates(false);
    } catch (err) {
      alert('Erro ao salvar as datas do evento.');
    } finally {
      setSavingDates(false);
    }
  }

  useEffect(() => {
    loadEvent();
    loadChecklist();
    loadTabBadges();
    loadContractHealth();
    loadSlotOverflow();
  }, [eventId]);

  async function loadTabBadges() {
    try {
      const r = await fetch(`/api/v2/events/${eventId}/tab-badges`, { credentials: 'include' });
      if (r.ok) setTabBadges(await r.json());
    } catch { /* silent */ }
  }

  type SlotOverflow = {
    role: string; maxSlots: number; approvedCount: number; excess: number;
    applications: { id: string; name: string; phone: string | null }[];
  };
  const [slotOverflows, setSlotOverflows] = useState<SlotOverflow[]>([]);
  const [overflowSelection, setOverflowSelection] = useState<Record<string, string[]>>({});
  const [resolvingOverflowRole, setResolvingOverflowRole] = useState<string | null>(null);

  async function loadSlotOverflow() {
    try {
      const r = await fetch(`/api/v2/events/${eventId}/slot-overflow`, { credentials: 'include' });
      if (!r.ok) return;
      const data = await r.json();
      setSlotOverflows(data.overflows ?? []);
    } catch { /* silent */ }
  }

  function toggleOverflowPick(role: string, appId: string) {
    setOverflowSelection(prev => {
      const cur = prev[role] ?? [];
      return { ...prev, [role]: cur.includes(appId) ? cur.filter(i => i !== appId) : [...cur, appId] };
    });
  }

  async function resolveOverflow(o: SlotOverflow) {
    const ids = overflowSelection[o.role] ?? [];
    const names = o.applications.filter(a => ids.includes(a.id)).map(a => a.name).join(', ');
    if (!confirm(`Remover da vaga de ${o.role}: ${names}?\n\nA candidatura fica como "Removido" e o acesso é revogado.`)) return;
    setResolvingOverflowRole(o.role);
    try {
      const r = await fetch(`/api/v2/events/${eventId}/slot-overflow/resolve`, {
        method: 'POST', credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role: o.role, removeApplicationIds: ids }),
      });
      if (!r.ok) {
        const err = await r.json().catch(() => ({}));
        alert(err.error || 'Erro ao remover da vaga.');
        return;
      }
      setOverflowSelection(prev => ({ ...prev, [o.role]: [] }));
      await loadSlotOverflow();
    } finally {
      setResolvingOverflowRole(null);
    }
  }

  async function loadContractHealth() {
    try {
      const r = await fetch(`/api/v2/events/${eventId}/userp-status`, { credentials: 'include' });
      if (!r.ok) return;
      const data = await r.json();
      if (data.status === 'synced') {
        // A rota atualizou as quantidades nesta chamada (a outra, do banner, pode ter chegado
        // depois e visto "em dia") — recarrega uma vez pra a tela refletir os números novos.
        try {
          const key = `userp_synced_reload_${eventId}`;
          if (Date.now() - Number(sessionStorage.getItem(key) || 0) > 60_000) {
            sessionStorage.setItem(key, String(Date.now()));
            setTimeout(() => window.location.reload(), 1500);
          }
        } catch { /* sem sessionStorage: segue sem recarregar */ }
      }
      const map: Record<string, { missing: boolean; unlinkedInUerp: boolean; cancelledInUerp: boolean }> = {};
      for (const h of data.contractHealth ?? []) map[h.id] = { missing: h.missing, unlinkedInUerp: h.unlinkedInUerp, cancelledInUerp: !!h.cancelledInUerp };
      setContractHealth(map);
      setPendingRemovals(data.pendingRemovals ?? []);
      setPendingItemRemovals(data.pendingItemRemovals ?? []);
    } catch { /* silent */ }
  }

  async function confirmRemoval(contractId: string) {
    setConfirmingRemovalId(contractId);
    try {
      const r = await fetch(`/api/v2/events/${eventId}/contracts/${contractId}/confirm-removal`, {
        method: 'POST', credentials: 'include',
      });
      if (!r.ok) {
        const err = await r.json().catch(() => ({}));
        alert(err.error || 'Erro ao remover o contrato.');
        return;
      }
      await Promise.all([loadEvent(), loadContractHealth()]);
    } catch {
      alert('Erro ao remover o contrato.');
    } finally {
      setConfirmingRemovalId(null);
    }
  }

  async function confirmItemRemoval(itemId: string) {
    setConfirmingItemRemovalId(itemId);
    try {
      const r = await fetch(`/api/v2/events/${eventId}/items/${itemId}/confirm-removal`, {
        method: 'POST', credentials: 'include',
      });
      if (!r.ok) {
        const err = await r.json().catch(() => ({}));
        alert(err.error || 'Erro ao remover o item.');
        return;
      }
      await Promise.all([loadEvent(), loadContractHealth()]);
    } catch {
      alert('Erro ao remover o item.');
    } finally {
      setConfirmingItemRemovalId(null);
    }
  }

  async function loadChecklist() {
    try {
      setChecklistLoading(true);
      const response = await fetch(`/api/v2/events/${eventId}/checklists`, { credentials: 'include' });
      if (response.ok) {
        const data = await response.json();
        setChecklists(data.checklists || []);
      }
    } catch (err) {
      // Silently fail - checklist might not exist yet
    } finally {
      setChecklistLoading(false);
    }
  }

  async function loadChecklistTemplates() {
    try {
      const response = await fetch('/api/v2/checklist-templates', { credentials: 'include' });
      const data = await response.json();
      if (data.success) {
        setTemplates(data.templates);
      }
    } catch (err) {
      console.error('Failed to load templates');
    }
  }

  async function applyTemplate(templateId: string) {
    try {
      const response = await fetch(`/api/v2/events/${eventId}/checklist/apply-template`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ templateId }),
      });
      const data = await response.json();
      if (data.success) {
        loadChecklist();
      }
    } catch (err) {
      alert('Erro ao aplicar template');
    }
  }

  async function deleteChecklist(checklistId: string) {
    if (!confirm('Tem certeza que deseja excluir este checklist?')) return;
    
    try {
      const response = await fetch(`/api/v2/checklists/${checklistId}`, {
        method: 'DELETE',
        credentials: 'include',
      });
      if (response.ok) {
        loadChecklist();
      }
    } catch (err) {
      alert('Erro ao excluir checklist');
    }
  }

  async function toggleChecklistItem(itemId: string, done: boolean) {
    try {
      await fetch(`/api/v2/checklist-items/${itemId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ done }),
      });
      loadChecklist();
    } catch (err) {
      alert('Erro ao atualizar item');
    }
  }

  async function addChecklistItem(checklistId: string) {
    const text = (newItemTexts[checklistId] || '').trim();
    if (!text) return;
    try {
      await fetch(`/api/v2/checklists/${checklistId}/items`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ text }),
      });
      setNewItemTexts((prev) => ({ ...prev, [checklistId]: '' }));
      loadChecklist();
    } catch (err) {
      alert('Erro ao adicionar item');
    }
  }

  async function saveChecklistItemText(itemId: string, text: string) {
    if (!text.trim()) return;
    try {
      await fetch(`/api/v2/checklist-items/${itemId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ text: text.trim() }),
      });
      setEditingItem(null);
      loadChecklist();
    } catch (err) {
      alert('Erro ao editar item');
    }
  }

  async function deleteChecklistItem(itemId: string) {
    if (!confirm('Remover este item?')) return;
    try {
      await fetch(`/api/v2/checklist-items/${itemId}`, {
        method: 'DELETE',
        credentials: 'include',
      });
      loadChecklist();
    } catch (err) {
      alert('Erro ao remover item');
    }
  }

  async function handleDrop(checklistId: string) {
    if (!dragItemId || !dragOverItemId || dragItemId === dragOverItemId) {
      setDragItemId(null);
      setDragOverItemId(null);
      return;
    }
    const checklist = checklists.find(c => c.id === checklistId);
    if (!checklist) return;

    const items = [...checklist.items];
    const fromIdx = items.findIndex(i => i.id === dragItemId);
    const toIdx   = items.findIndex(i => i.id === dragOverItemId);
    const [moved] = items.splice(fromIdx, 1);
    items.splice(toIdx, 0, moved);
    const reordered = items.map((item, idx) => ({ ...item, order: idx }));

    setChecklists(prev => prev.map(c => c.id === checklistId ? { ...c, items: reordered } : c));
    setDragItemId(null);
    setDragOverItemId(null);

    await fetch(`/api/v2/checklists/${checklistId}/reorder`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ items: reordered.map(i => ({ id: i.id, order: i.order })) }),
    });
  }

  function printChecklist(checklist: EventChecklist) {
    const done  = checklist.items.filter(i => i.done).length;
    const total = checklist.items.length;
    const rows  = checklist.items.map((item, i) => `
      <div class="item ${item.done ? 'done' : ''}">
        <span class="num">${i + 1}.</span>
        <span class="box">${item.done ? '✓' : ''}</span>
        <div class="text">
          ${item.text}
          ${item.done && (item as any).doneAt
            ? `<div class="by">Concluído por ${(item as any).doneBy?.name || '—'} em ${new Date((item as any).doneAt).toLocaleString('pt-BR')}</div>`
            : ''}
        </div>
      </div>`).join('');

    const html = `<!DOCTYPE html><html><head><meta charset="utf-8">
      <title>${checklist.title}</title>
      <style>
        body{font-family:Arial,sans-serif;max-width:720px;margin:32px auto;padding:0 20px;color:#111}
        h1{font-size:18px;font-weight:bold;border-bottom:2px solid #000;padding-bottom:6px;margin-bottom:4px}
        .meta{color:#666;font-size:12px;margin-bottom:16px}
        .item{display:flex;align-items:flex-start;gap:8px;padding:7px 0;border-bottom:1px solid #eee}
        .num{min-width:22px;color:#888;font-size:12px;padding-top:1px}
        .box{min-width:16px;height:16px;border:1.5px solid #999;display:inline-flex;align-items:center;justify-content:center;font-size:11px;margin-top:1px;font-weight:bold;color:#16a34a}
        .text{flex:1;font-size:13px;line-height:1.4}
        .done .text{text-decoration:line-through;color:#999}
        .by{font-size:10px;color:#2563eb;margin-top:2px}
        @media print{body{margin:0}}
      </style></head><body>
      <h1>${checklist.title}</h1>
      <p class="meta">${done} de ${total} itens concluídos &nbsp;·&nbsp; Impresso em ${new Date().toLocaleString('pt-BR')}</p>
      ${rows}
    </body></html>`;

    const win = window.open('', '_blank');
    if (win) { win.document.write(html); win.document.close(); win.focus(); win.print(); }
  }

  async function loadEvent() {
    try {
      setLoading(true);
      const response = await eventsApi.get(eventId);
      setEvent(response.event);
    } catch (err: any) {
      setError(err.message || 'Erro ao carregar evento');
    } finally {
      setLoading(false);
    }
  }

  async function handleStatusChange(newStatus: string) {
    try {
      await eventsApi.updateStatus(eventId, newStatus);
      loadEvent();
    } catch (err: any) {
      alert('Erro ao alterar status: ' + err.message);
    }
  }

  function copyReceptionistUrl() {
    const url = `${window.location.origin}/checkin`;
    navigator.clipboard.writeText(url);
    alert('URL da recepcionista copiada: ' + url);
  }

  async function generateClientToken() {
    setGeneratingToken(true);
    try {
      const res = await fetch(`/api/v2/events/${eventId}/generate-client-token`, {
        method: 'POST', credentials: 'include',
      });
      if (res.ok) await loadEvent();
    } finally { setGeneratingToken(false); }
  }

  async function handleGenerateLink() {
    const userpEntidadeId = parseInt(userpEntidadeInput, 10);
    if (!userpEntidadeId) { setLinkError('Informe um código de entidade válido.'); return; }
    setLinkError('');
    setGeneratingLink(true);
    try {
      await degustacoesApi.createLink(eventId, userpEntidadeId);
      setUserpEntidadeInput('');
      await loadEvent();
    } catch (err: any) {
      setLinkError(err.message || 'Erro ao gerar link');
    } finally {
      setGeneratingLink(false);
    }
  }

  // Convite de degustação: quantos dos convidados inscritos já fizeram check-in. Ordem da lista:
  // 0 = inscrito sem nenhum check-in (precisa de atenção), 1 = check-in parcial, 2 = todos já
  // entraram, 3 = link pendente (ninguém inscrito, não há quem esperar).
  function linkCheckin(link: { enrolledEventId: string | null; guests?: { status: string; checkedInAt: string | null }[] }) {
    const total = link.guests?.length ?? 0;
    const done = (link.guests ?? []).filter(g => g.status === 'checked_in' || g.checkedInAt).length;
    const rank = !link.enrolledEventId || total === 0 ? 3 : done === 0 ? 0 : done < total ? 1 : 2;
    return { total, done, rank };
  }

  function copyDegustacaoLinkUrl(token: string) {
    const url = `${window.location.origin}/degustacao/${token}`;
    navigator.clipboard.writeText(url);
    alert('Link copiado: ' + url);
  }

  async function handleDeleteLink(linkId: string) {
    if (!confirm('Remover este link? Só é possível enquanto ninguém se inscreveu por ele.')) return;
    setDeletingLinkId(linkId);
    try {
      await degustacoesApi.deleteLink(eventId, linkId);
      await loadEvent();
    } catch (err: any) {
      alert(err.message || 'Erro ao remover link');
    } finally {
      setDeletingLinkId(null);
    }
  }

  function startEditGuests(linkId: string, currentNames: string[]) {
    setEditingLinkId(linkId);
    setEditGuestNames(currentNames.length ? [...currentNames] : ['']);
    setEditGuestsError('');
  }

  function cancelEditGuests() {
    setEditingLinkId(null);
    setEditGuestNames([]);
    setEditGuestsError('');
  }

  function updateEditGuestName(i: number, value: string) {
    setEditGuestNames(prev => prev.map((n, idx) => idx === i ? value : n));
  }

  function addEditGuestName(maxGuests: number) {
    if (editGuestNames.length >= maxGuests) return;
    setEditGuestNames(prev => [...prev, '']);
  }

  function removeEditGuestName(i: number) {
    setEditGuestNames(prev => prev.filter((_, idx) => idx !== i));
  }

  async function saveEditGuests(linkId: string) {
    setSavingGuests(true);
    setEditGuestsError('');
    try {
      const clean = editGuestNames.map(n => n.trim()).filter(Boolean);
      await degustacoesApi.updateLinkGuests(eventId, linkId, clean);
      await loadEvent();
      setEditingLinkId(null);
      setEditGuestNames([]);
    } catch (err: any) {
      setEditGuestsError(err.message || 'Erro ao salvar convidados');
    } finally {
      setSavingGuests(false);
    }
  }

  async function loadLeadInfo(linkId: string) {
    setLoadingLeadInfoId(linkId);
    setLeadInfoError(prev => ({ ...prev, [linkId]: '' }));
    try {
      const res = await degustacoesApi.getLeadInfo(eventId, linkId);
      setLeadInfoByLink(prev => ({ ...prev, [linkId]: { simulacoes: res.simulacoes || [], contratos: res.contratos || [] } }));
    } catch (err: any) {
      setLeadInfoError(prev => ({ ...prev, [linkId]: err.message || 'Erro ao buscar simulações e contratos' }));
    } finally {
      setLoadingLeadInfoId(null);
    }
  }

  function startEditNotes(linkId: string, current: string | null) {
    setEditingNotesLinkId(linkId);
    setNotesDraft(current || '');
    setNotesError('');
  }

  function cancelEditNotes() {
    setEditingNotesLinkId(null);
    setNotesDraft('');
    setNotesError('');
  }

  async function saveNotes(linkId: string) {
    setSavingNotes(true);
    setNotesError('');
    try {
      await degustacoesApi.updateLinkNotes(eventId, linkId, notesDraft.trim() || null);
      await loadEvent();
      setEditingNotesLinkId(null);
      setNotesDraft('');
    } catch (err: any) {
      setNotesError(err.message || 'Erro ao salvar observação');
    } finally {
      setSavingNotes(false);
    }
  }

  async function saveReservationNumber() {
    if (!reservationInput.trim()) return;
    setSavingReservation(true);
    try {
      const res = await fetch(`/api/v2/events/${eventId}/reservation-number`, {
        method: 'PATCH',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reservationNumber: reservationInput.trim() }),
      });
      if (res.ok) { await loadEvent(); setReservationInput(''); }
    } finally { setSavingReservation(false); }
  }

  function copyClientUrl() {
    if (!event?.clientToken) return;
    const url = `${window.location.origin}/client/${event.clientToken}`;
    navigator.clipboard.writeText(url);
    alert('Link do cliente copiado!');
  }

  if (loading) {
    return (
      <Layout>
        <div className="text-center py-12">
          <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-primary mx-auto"></div>
          <p className="text-muted-foreground mt-4">Carregando...</p>
        </div>
      </Layout>
    );
  }

  if (error || !event) {
    return (
      <Layout>
        <div className="text-center py-12">
          <p className="text-destructive">{error || 'Evento não encontrado'}</p>
          <Link href="/events" className="mt-4 text-primary hover:underline block">Voltar aos Eventos</Link>
        </div>
      </Layout>
    );
  }

  const confirmedGuests = event.guests?.filter((g: any) => g.status === 'confirmed').length || 0;
  const checkedInGuests = event.guests?.filter((g: any) => g.status === 'checked_in').length || 0;
  const pendingGuests = event.guests?.filter((g: any) => g.status === 'pending').length || 0;
  const declinedGuests = event.guests?.filter((g: any) => g.status === 'declined').length || 0;

  return (
    <Layout>
      {/* Header */}
      <div className="mb-6">
        <div className="flex items-center gap-2 text-sm text-muted-foreground mb-2">
          <Link href="/events" className="hover:text-foreground">Eventos</Link>
          <span>/</span>
          <span className="text-foreground">{event.name}</span>
        </div>
        <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
          <div>
            <h1 className="text-2xl font-bold text-foreground">{event.name}</h1>
            {editingPublicName ? (
              <div className="flex items-center gap-2 mt-1">
                <input
                  autoFocus
                  value={publicNameForm}
                  onChange={e => setPublicNameForm(e.target.value)}
                  onKeyDown={e => { if (e.key === 'Enter') savePublicName(); if (e.key === 'Escape') setEditingPublicName(false); }}
                  placeholder="Nome do evento (como cliente divulga)"
                  className="px-2 py-1 text-sm border rounded-md bg-background focus:outline-none focus:ring-2 focus:ring-primary/30 w-72 max-w-full"
                />
                <button onClick={savePublicName} disabled={savingPublicName}
                  className="p-1.5 text-success hover:bg-success/10 rounded transition disabled:opacity-50">
                  <Check size={14} />
                </button>
                <button onClick={() => setEditingPublicName(false)}
                  className="p-1.5 text-muted-foreground hover:bg-muted rounded transition">
                  <X size={14} />
                </button>
              </div>
            ) : (
              <button onClick={openPublicNameEdit} className="flex items-center gap-1.5 mt-1 group">
                {event.publicName ? (
                  <span className="text-sm text-muted-foreground group-hover:text-foreground transition">{event.publicName}</span>
                ) : (
                  <span className="flex items-center gap-1 text-sm text-destructive font-medium">
                    <AlertTriangle size={12} /> Preencher nome de divulgação (obrigatório)
                  </span>
                )}
                <Pencil size={11} className="text-muted-foreground opacity-0 group-hover:opacity-100 transition shrink-0" />
              </button>
            )}
          </div>
          <div className="flex items-center gap-2">
            <span className={`px-3 py-1 rounded-full text-sm font-medium ${getStatusColor(getEventDisplayStatus(event))}`}>
              {getStatusLabel(getEventDisplayStatus(event))}
            </span>
            <button
              onClick={copyReceptionistUrl}
              className="px-3 py-1 border rounded-lg text-sm bg-background hover:bg-accent flex items-center gap-1"
              title="Copiar URL da recepcionista"
            >
              <Copy size={14} />
              <span className="hidden sm:inline">Recepcionista</span>
            </button>
            <button
              onClick={() => { setShowClientPanel(v => !v); setReservationInput(event?.reservationNumber || ''); }}
              className="px-3 py-1 border rounded-lg text-sm bg-background hover:bg-accent flex items-center gap-1"
              title="Portal do cliente"
            >
              <UserCog size={14} />
              <span className="hidden sm:inline">Cliente</span>
            </button>

            {/* Iniciar Evento: visível em draft e confirmed */}
            {(event.status === 'draft' || event.status === 'confirmed') && (
              <button
                onClick={() => handleStatusChange('in_progress')}
                className="px-3 py-1 border border-green-500 rounded-lg text-sm bg-green-50 text-green-700 hover:bg-green-100 flex items-center gap-1 font-medium"
              >
                <Check size={14} />
                Iniciar Evento
              </button>
            )}

            {/* Encerrar Evento: visível em in_progress e completed */}
            {(event.status === 'in_progress' || event.status === 'completed') && (
              <Link
                href={`/events/${eventId}/encerrar`}
                className="px-3 py-1 border border-orange-400 rounded-lg text-sm bg-orange-50 text-orange-700 hover:bg-orange-100 flex items-center gap-1 font-medium"
              >
                <LogOut size={14} />
                Encerrar Evento
              </Link>
            )}

            {/* Informar NPS / Ver relatório: visível após encerrado */}
            {event.status === 'encerrado' && (
              <Link
                href={`/events/${eventId}/closure`}
                className="px-3 py-1 border border-blue-400 rounded-lg text-sm bg-blue-50 text-blue-700 hover:bg-blue-100 flex items-center gap-1 font-medium"
              >
                <Star size={14} />
                {event.npsOrganizador?.submittedAt ? 'Ver relatório do evento' : 'Informar NPS'}
              </Link>
            )}
          </div>
        </div>

        {/* Cobranças do encerramento + resposta do cliente no link do NPS */}
        {event.chargeBilling && <EventChargesPanel eventId={eventId} billing={event.chargeBilling} />}

        {/* Client portal panel */}
        {showClientPanel && (
          <div className="mt-3 bg-blue-50 border border-blue-200 rounded-xl px-5 py-4">
            <h3 className="text-sm font-semibold text-blue-900 mb-3 flex items-center gap-2">
              <UserCog size={15} /> Portal do Cliente
            </h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              {/* Reservation number */}
              <div>
                <p className="text-xs font-medium text-blue-700 mb-1">Número de Reserva (senha do cliente)</p>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={reservationInput}
                    onChange={e => setReservationInput(e.target.value)}
                    placeholder={event.reservationNumber || 'Ex: RES-2024-001'}
                    className="flex-1 px-3 py-1.5 border rounded-lg text-sm bg-white"
                  />
                  <button
                    onClick={saveReservationNumber}
                    disabled={savingReservation || !reservationInput.trim()}
                    className="px-3 py-1.5 bg-blue-600 text-white rounded-lg text-sm font-medium disabled:opacity-50"
                  >
                    {savingReservation ? '...' : 'Salvar'}
                  </button>
                </div>
                {event.reservationNumber && (
                  <p className="text-xs text-blue-600 mt-1">Atual: <strong>{event.reservationNumber}</strong></p>
                )}
              </div>
              {/* Link */}
              <div>
                <p className="text-xs font-medium text-blue-700 mb-1">Link único do cliente</p>
                {event.clientToken ? (
                  <div className="flex gap-2">
                    <input
                      readOnly
                      value={`${typeof window !== 'undefined' ? window.location.origin : ''}/client/${event.clientToken}`}
                      className="flex-1 px-3 py-1.5 border rounded-lg text-xs bg-white text-gray-600"
                    />
                    <button
                      onClick={copyClientUrl}
                      className="px-3 py-1.5 bg-white border border-blue-300 text-blue-700 rounded-lg text-sm font-medium hover:bg-blue-50"
                      title="Copiar link"
                    >
                      <Copy size={14} />
                    </button>
                    <button
                      onClick={generateClientToken}
                      disabled={generatingToken}
                      className="px-3 py-1.5 bg-white border border-blue-300 text-blue-600 rounded-lg text-xs hover:bg-blue-50 disabled:opacity-50"
                      title="Gerar novo link (invalida o anterior)"
                    >
                      {generatingToken ? '...' : 'Novo'}
                    </button>
                  </div>
                ) : (
                  <button
                    onClick={generateClientToken}
                    disabled={generatingToken}
                    className="px-4 py-1.5 bg-blue-600 text-white rounded-lg text-sm font-medium disabled:opacity-50"
                  >
                    {generatingToken ? 'Gerando...' : 'Gerar Link'}
                  </button>
                )}
              </div>
            </div>
          </div>
        )}

        {/* Degustação — geração de link público via Userp */}
        {event.degustacao?.visibility === 'publico' && (
          <div className="mt-3 bg-card border rounded-xl px-5 py-4">
            <div className="flex items-center justify-between mb-1">
              <h3 className="text-sm font-semibold text-foreground flex items-center gap-2">
                <Wine size={15} className="text-amber-600" /> Links de Degustação
              </h3>
              {event.degustacao.links.length > 0 && (
                <span className="text-xs px-2 py-0.5 rounded-full bg-amber-50 text-amber-700 font-medium">
                  {event.degustacao.links.length} gerado{event.degustacao.links.length !== 1 ? 's' : ''}
                </span>
              )}
            </div>
            <p className="text-xs text-muted-foreground mb-3">
              Cada convidado da degustação (pessoa/empresa) tem seu próprio link, gerado a partir do código da entidade no Userp. Gere um por convidado, quantos precisar.
              {' '}Escolha os itens do menu na aba A&B antes de gerar o primeiro link — o convidado vê o que foi escolhido.
            </p>

            <div className="flex gap-2 mb-3">
              <input
                type="text"
                inputMode="numeric"
                value={userpEntidadeInput}
                onChange={e => setUserpEntidadeInput(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter' && !generatingLink) handleGenerateLink(); }}
                placeholder="Código da entidade no Userp"
                className="flex-1 max-w-xs px-3 py-1.5 border rounded-lg text-sm bg-background"
              />
              <button
                onClick={handleGenerateLink}
                disabled={generatingLink || !userpEntidadeInput.trim()}
                className="px-3 py-1.5 bg-amber-600 text-white rounded-lg text-sm font-medium hover:bg-amber-700 transition disabled:opacity-50 flex items-center gap-1.5 shrink-0"
              >
                <Plus size={14} /> {generatingLink ? 'Gerando...' : 'Gerar Link'}
              </button>
            </div>
            {linkError && <p className="text-xs text-destructive mb-3">{linkError}</p>}

            {event.degustacao.links.length === 0 ? (
              <p className="text-xs text-muted-foreground italic">Nenhum link gerado ainda.</p>
            ) : (
              <div className="border rounded-lg divide-y overflow-hidden">
                {[...event.degustacao.links]
                  .sort((a, b) => linkCheckin(a).rank - linkCheckin(b).rank || a.nome.localeCompare(b.nome, 'pt-BR'))
                  .map(link => {
                  const enrolled = !!link.enrolledEventId;
                  const checkin = linkCheckin(link);
                  const guestCount = link.enrolledGuestNames?.length ?? 0;
                  const isExpanded = expandedLinkId === link.id;
                  return (
                    <div key={link.id} className="bg-background">
                      <button
                        onClick={() => setExpandedLinkId(isExpanded ? null : link.id)}
                        className="w-full flex items-center gap-3 px-3 py-2 text-left cursor-pointer hover:bg-muted/40"
                      >
                        <div className="flex-1 min-w-0">
                          <p className="text-sm font-medium truncate">{link.nome}</p>
                          <p className="text-xs text-muted-foreground">Userp #{link.userpEntidadeId}</p>
                          {link.notes && (
                            <p className="text-xs text-amber-800 truncate mt-0.5">📝 {link.notes}</p>
                          )}
                        </div>
                        {enrolled && checkin.total > 0 && (
                          <span className={`text-xs px-2 py-0.5 rounded-full font-medium shrink-0 ${
                            checkin.rank === 2 ? 'bg-green-100 text-green-700' : checkin.rank === 1 ? 'bg-blue-100 text-blue-700' : 'bg-amber-100 text-amber-700'
                          }`}>
                            {checkin.rank === 0 ? 'Aguardando check-in' : `Check-in ${checkin.done}/${checkin.total}`}
                          </span>
                        )}
                        {enrolled ? (
                          <span className="text-xs px-2 py-0.5 rounded-full bg-green-100 text-green-700 font-medium flex items-center gap-1 shrink-0">
                            <Check size={11} /> {guestCount} convidado{guestCount !== 1 ? 's' : ''}
                          </span>
                        ) : (
                          <span className="text-xs px-2 py-0.5 rounded-full bg-gray-100 text-gray-500 font-medium shrink-0">
                            Pendente
                          </span>
                        )}
                        <ChevronDown size={14} className={`text-muted-foreground shrink-0 transition-transform ${isExpanded ? 'rotate-180' : ''}`} />
                        <span
                          role="button"
                          onClick={(e) => { e.stopPropagation(); copyDegustacaoLinkUrl(link.token); }}
                          className="p-1.5 text-amber-700 hover:bg-amber-50 rounded-lg shrink-0"
                          title="Copiar link"
                        >
                          <Copy size={14} />
                        </span>
                        {!enrolled && (
                          <span
                            role="button"
                            onClick={(e) => { e.stopPropagation(); handleDeleteLink(link.id); }}
                            className="p-1.5 text-muted-foreground hover:bg-red-50 hover:text-destructive rounded-lg shrink-0"
                            title="Remover link"
                          >
                            {deletingLinkId === link.id ? <span className="text-xs">...</span> : <Trash2 size={14} />}
                          </span>
                        )}
                      </button>
                      {isExpanded && (
                        <div className="px-3 pb-2.5 pl-4 space-y-2.5">
                          {/* Observação interna — visível pra equipe mesmo em link pendente,
                              nunca aparece pro convidado no link público. */}
                          <div>
                            {editingNotesLinkId === link.id ? (
                              <div className="space-y-1.5">
                                <textarea
                                  autoFocus
                                  rows={2}
                                  value={notesDraft}
                                  onChange={e => setNotesDraft(e.target.value)}
                                  placeholder="Observações do demonstrador (só a equipe vê)"
                                  className="w-full px-2.5 py-1.5 border rounded-lg text-xs bg-background"
                                />
                                {notesError && <p className="text-xs text-destructive">{notesError}</p>}
                                <div className="flex gap-2">
                                  <button
                                    onClick={() => saveNotes(link.id)}
                                    disabled={savingNotes}
                                    className="px-3 py-1 bg-primary text-primary-foreground rounded-lg text-xs font-medium disabled:opacity-50"
                                  >
                                    {savingNotes ? 'Salvando...' : 'Salvar'}
                                  </button>
                                  <button onClick={cancelEditNotes} disabled={savingNotes} className="px-3 py-1 border rounded-lg text-xs">
                                    Cancelar
                                  </button>
                                </div>
                              </div>
                            ) : (
                              <div className="flex items-start gap-2">
                                <p className="flex-1 text-xs text-muted-foreground italic">
                                  {link.notes || 'Sem observações do demonstrador.'}
                                </p>
                                <button
                                  onClick={() => startEditNotes(link.id, link.notes)}
                                  className="text-xs text-primary flex items-center gap-1 hover:underline shrink-0"
                                >
                                  <Pencil size={11} /> Editar
                                </button>
                              </div>
                            )}
                          </div>

                          {/* Simulações e contratos do lead na Userp — busca sob demanda (não
                              automática, pra não gerar chamadas desnecessárias) por e-mail. */}
                          <div className="border-t pt-2">
                            {leadInfoByLink[link.id] ? (
                              <div className="space-y-2">
                                {leadInfoByLink[link.id].simulacoes.length === 0 && leadInfoByLink[link.id].contratos.length === 0 ? (
                                  <p className="text-xs text-muted-foreground italic">Nenhuma simulação ou contrato encontrado para este e-mail.</p>
                                ) : (
                                  <>
                                    {leadInfoByLink[link.id].simulacoes.map((s: any) => (
                                      <div key={`sim-${s.id}`} className="flex items-center gap-2 text-xs">
                                        <Receipt size={12} className="text-amber-600 shrink-0" />
                                        <span className="flex-1 truncate">
                                          Simulação {s.simNumero || s.id}
                                          {s.empreendimento ? ` · ${s.empreendimento}` : ''}
                                          {s.valor ? ` · R$ ${Number(s.valor).toLocaleString('pt-BR')}` : ''}
                                          {s.cancelada ? ' · Cancelada' : s.anulada ? ' · Anulada' : ''}
                                        </span>
                                        {s.urlSimulacao && (
                                          <a href={s.urlSimulacao} target="_blank" rel="noopener noreferrer" className="text-primary hover:underline flex items-center gap-0.5 shrink-0">
                                            Ver <ExternalLink size={10} />
                                          </a>
                                        )}
                                      </div>
                                    ))}
                                    {leadInfoByLink[link.id].contratos.map((c: any) => (
                                      <div key={`cont-${c.codlocacontrato}`} className="flex items-center gap-2 text-xs">
                                        <FileSignature size={12} className="text-emerald-600 shrink-0" />
                                        <span className="flex-1 truncate">
                                          Contrato #{c.codlocacontrato} · {c.status}
                                          {c.empreendimento ? ` · ${c.empreendimento}` : ''}
                                          {c.valor ? ` · R$ ${Number(c.valor).toLocaleString('pt-BR')}` : ''}
                                        </span>
                                        {c.urlAceite && (
                                          <a href={c.urlAceite} target="_blank" rel="noopener noreferrer" className="text-primary hover:underline flex items-center gap-0.5 shrink-0">
                                            Ver <ExternalLink size={10} />
                                          </a>
                                        )}
                                      </div>
                                    ))}
                                  </>
                                )}
                              </div>
                            ) : link.email ? (
                              <button
                                onClick={() => loadLeadInfo(link.id)}
                                disabled={loadingLeadInfoId === link.id}
                                className="text-xs text-primary flex items-center gap-1 hover:underline disabled:opacity-50"
                              >
                                {loadingLeadInfoId === link.id ? (
                                  <><Loader2 size={11} className="animate-spin" /> Buscando...</>
                                ) : (
                                  <><Receipt size={11} /> Ver simulações e contratos na Userp</>
                                )}
                              </button>
                            ) : (
                              <p className="text-xs text-muted-foreground italic">Sem e-mail cadastrado — não é possível buscar simulações/contratos.</p>
                            )}
                            {leadInfoError[link.id] && <p className="text-xs text-destructive mt-1">{leadInfoError[link.id]}</p>}
                          </div>

                          {enrolled && (
                          editingLinkId === link.id ? (
                            <div className="space-y-1.5">
                              {editGuestNames.map((name, i) => (
                                <div key={i} className="flex items-center gap-2">
                                  <input
                                    type="text"
                                    value={name}
                                    onChange={e => updateEditGuestName(i, e.target.value)}
                                    placeholder={`Convidado ${i + 1}`}
                                    className="flex-1 px-2.5 py-1 border rounded-lg text-xs bg-background"
                                  />
                                  <button onClick={() => removeEditGuestName(i)} className="p-1 text-muted-foreground hover:text-destructive shrink-0">
                                    <X size={13} />
                                  </button>
                                </div>
                              ))}
                              {editGuestNames.length < event.degustacao!.maxGuests && (
                                <button
                                  onClick={() => addEditGuestName(event.degustacao!.maxGuests)}
                                  className="text-xs text-primary flex items-center gap-1 hover:underline"
                                >
                                  <Plus size={12} /> Adicionar convidado
                                </button>
                              )}
                              {editGuestsError && <p className="text-xs text-destructive">{editGuestsError}</p>}
                              <div className="flex gap-2 pt-1">
                                <button
                                  onClick={() => saveEditGuests(link.id)}
                                  disabled={savingGuests}
                                  className="px-3 py-1 bg-primary text-primary-foreground rounded-lg text-xs font-medium disabled:opacity-50"
                                >
                                  {savingGuests ? 'Salvando...' : 'Salvar'}
                                </button>
                                <button onClick={cancelEditGuests} disabled={savingGuests} className="px-3 py-1 border rounded-lg text-xs">
                                  Cancelar
                                </button>
                              </div>
                            </div>
                          ) : (
                            <div className="space-y-1.5">
                              {guestCount > 0 ? (
                                <ul className="text-xs text-muted-foreground space-y-0.5">
                                  {link.enrolledGuestNames.map((name, i) => (
                                    <li key={i}>• {name}</li>
                                  ))}
                                </ul>
                              ) : (
                                <p className="text-xs text-muted-foreground italic">Sem nomes registrados.</p>
                              )}
                              <button
                                onClick={() => startEditGuests(link.id, link.enrolledGuestNames)}
                                className="text-xs text-primary flex items-center gap-1 hover:underline"
                              >
                                <Pencil size={11} /> Editar convidados
                              </button>
                            </div>
                          )
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* Info card */}
        <div className="mt-4 bg-card border rounded-xl px-5 py-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
            <div className="flex items-start gap-2">
              <Users size={15} className="text-primary mt-0.5 shrink-0" />
              <div>
                <p className="text-xs text-muted-foreground">Contratante</p>
                <p className="font-semibold text-sm">{event.clientName}</p>
              </div>
            </div>

            {/* Local */}
            <div className="flex items-start gap-2">
              <MapPin size={15} className="text-muted-foreground mt-0.5 shrink-0" />
              <div>
                <p className="text-xs text-muted-foreground">Local</p>
                {event.venues?.length > 0 ? (
                  event.venues.filter(v => v.venue).map((v, i) => (
                    <p key={i} className="font-semibold text-sm">{v.venue.name}</p>
                  ))
                ) : (
                  <p className="italic text-muted-foreground text-sm">A definir</p>
                )}
              </div>
            </div>

            <div className="hidden lg:block" />

            {/* Checkin / Montagem */}
            <div className="flex items-start gap-2">
              <Calendar size={15} className="text-muted-foreground mt-0.5 shrink-0" />
              <div className="flex-1">
                <p className="text-xs text-muted-foreground">Checkin (montagem)</p>
                {editingDates ? (
                  <input type="datetime-local" value={dateForm.setupAt}
                    onChange={e => setDateForm(f => ({ ...f, setupAt: e.target.value }))}
                    className="w-full text-sm px-2 py-1 border rounded bg-background focus:ring-2 focus:ring-ring" />
                ) : (
                  <p className="font-semibold text-sm">{event.setupAt ? formatDateTime(event.setupAt) : <span className="italic text-muted-foreground">A definir</span>}</p>
                )}
              </div>
            </div>

            {/* Início */}
            <div className="flex items-start gap-2">
              <Calendar size={15} className="text-primary mt-0.5 shrink-0" />
              <div className="flex-1">
                <p className="text-xs text-muted-foreground">Início do evento</p>
                {editingDates ? (
                  <input type="datetime-local" value={dateForm.startAt}
                    onChange={e => setDateForm(f => ({ ...f, startAt: e.target.value }))}
                    className="w-full text-sm px-2 py-1 border rounded bg-background focus:ring-2 focus:ring-ring" />
                ) : (
                  <p className="font-semibold text-sm">{event.startAt ? formatDateTime(event.startAt) : <span className="italic text-muted-foreground">A definir</span>}</p>
                )}
              </div>
            </div>

            {/* Término */}
            <div className="flex items-start gap-2">
              <Calendar size={15} className="text-primary mt-0.5 shrink-0" />
              <div className="flex-1">
                <p className="text-xs text-muted-foreground">Fim do evento</p>
                {editingDates ? (
                  <input type="datetime-local" value={dateForm.teardownAt}
                    onChange={e => setDateForm(f => ({ ...f, teardownAt: e.target.value }))}
                    className="w-full text-sm px-2 py-1 border rounded bg-background focus:ring-2 focus:ring-ring" />
                ) : (
                  <p className="font-semibold text-sm">{event.teardownAt ? formatDateTime(event.teardownAt) : <span className="italic text-muted-foreground">A definir</span>}</p>
                )}
              </div>
            </div>

            {/* Checkout / Desmontagem */}
            <div className="flex items-start gap-2">
              <Calendar size={15} className="text-muted-foreground mt-0.5 shrink-0" />
              <div className="flex-1">
                <p className="text-xs text-muted-foreground">Checkout (desmontagem)</p>
                {editingDates ? (
                  <input type="datetime-local" value={dateForm.checkoutAt}
                    onChange={e => setDateForm(f => ({ ...f, checkoutAt: e.target.value }))}
                    className="w-full text-sm px-2 py-1 border rounded bg-background focus:ring-2 focus:ring-ring" />
                ) : (
                  <p className="font-semibold text-sm">{event.checkoutAt ? formatDateTime(event.checkoutAt) : <span className="italic text-muted-foreground">A definir</span>}</p>
                )}
              </div>
            </div>
          </div>

          {/* Contract client info + contract numbers */}
          {event.contracts && event.contracts.length > 0 && (() => {
            const info = event.contracts![0].rawJson?.cliente_info;
            const email = info?.email || info?.enderecoemail;
            const phone = info?.fone || info?.numerotelefone;
            const doc = info?.cnpj_cpf;
            const hasClientInfo = email || phone || doc;
            return (
              <div className="mt-4 pt-4 border-t space-y-2">
                {hasClientInfo && (
                  <div className="flex flex-wrap gap-x-6 gap-y-1.5">
                    {email && (
                      <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                        <Mail size={12} className="shrink-0" />
                        <span>{email}</span>
                      </span>
                    )}
                    {phone && (
                      <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                        <Phone size={12} className="shrink-0" />
                        <span>{formatPhone(phone)}</span>
                      </span>
                    )}
                    {doc && (
                      <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                        <CreditCard size={12} className="shrink-0" />
                        <span>{doc.length === 11 ? formatCpf(doc) : doc.replace(/(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})/, '$1.$2.$3/$4-$5')}</span>
                      </span>
                    )}
                  </div>
                )}
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="flex items-center gap-1 text-xs text-muted-foreground">
                    <FileSignature size={12} className="shrink-0" />
                    <span className="font-medium">Contrato{event.contracts!.length > 1 ? 's' : ''}:</span>
                  </span>
                  {event.contracts!.map((c, i) => {
                    const health = contractHealth[c.id];
                    const warning = health?.cancelledInUerp
                      ? 'A simulação deste contrato foi cancelada/anulada no UERP'
                      : health?.missing
                      ? 'Contrato não encontrado no UERP'
                      : health?.unlinkedInUerp
                        ? 'Este contrato não está mais vinculado como secundário no UERP'
                        : null;
                    return (
                      <span key={c.id} className="flex items-center gap-1 text-xs font-mono bg-muted px-2 py-0.5 rounded border">
                        {warning && (
                          <span title={warning} className="shrink-0">
                            <AlertTriangle size={11} className="text-amber-500" />
                          </span>
                        )}
                        {c.externalId}
                        {i === 0 && event.contracts!.length > 1 && <span className="ml-1 text-muted-foreground">(principal)</span>}
                        {i > 0 && <span className="ml-1 text-muted-foreground">(secundário)</span>}
                      </span>
                    );
                  })}
                </div>
                {event.contracts!.some(c => c.adendo) && (
                  <div className="mt-1.5 space-y-1.5">
                    {event.contracts!.filter(c => c.adendo).map(c => {
                      const isOpen = expandedAdendoIds.has(c.id);
                      return (
                        <div key={c.id} className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded px-2 py-1.5">
                          <button
                            type="button"
                            onClick={() => setExpandedAdendoIds(prev => {
                              const next = new Set(prev);
                              next.has(c.id) ? next.delete(c.id) : next.add(c.id);
                              return next;
                            })}
                            className="w-full flex items-start gap-1.5 text-left"
                          >
                            <FileSignature size={12} className="shrink-0 mt-0.5" />
                            <span className="font-medium flex-1">
                              Adendo{event.contracts!.length > 1 ? ` (contrato ${c.externalId})` : ''}
                            </span>
                            <ChevronDown size={12} className={`shrink-0 mt-0.5 transition-transform ${isOpen ? 'rotate-180' : ''}`} />
                          </button>
                          <div
                            className={`mt-1 pl-[18px] [&_p]:mb-1.5 last:[&_p]:mb-0 ${isOpen ? '' : 'line-clamp-2'}`}
                            dangerouslySetInnerHTML={{ __html: c.adendo! }}
                          />
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })()}

          {/* Edit actions */}
          <div className="mt-3 flex justify-end gap-2">
            {editingDates ? (
              <>
                <button onClick={() => setEditingDates(false)}
                  className="flex items-center gap-1 px-3 py-1.5 text-xs rounded border hover:bg-muted transition">
                  <X size={12} /> Cancelar
                </button>
                <button onClick={saveDates} disabled={savingDates}
                  className="flex items-center gap-1 px-3 py-1.5 text-xs rounded bg-primary text-primary-foreground hover:bg-primary/90 transition disabled:opacity-50">
                  <Check size={12} /> {savingDates ? 'Salvando...' : 'Salvar'}
                </button>
              </>
            ) : (
              <button onClick={openDateEdit}
                className="flex items-center gap-1 px-3 py-1.5 text-xs rounded border hover:bg-muted text-muted-foreground hover:text-foreground transition">
                <Pencil size={12} /> Editar datas
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Contract removal proposals */}
      <CheckinLimitAlert eventId={event.id} active={event.status !== 'encerrado' && event.status !== 'cancelled'} />

      {slotOverflows.length > 0 && (
        <div className="mb-4 space-y-2">
          {slotOverflows.map(o => {
            const picked = overflowSelection[o.role] ?? [];
            return (
              <div key={o.role} className="border border-amber-300 bg-amber-50 rounded-xl px-4 py-3">
                <div className="flex items-start gap-2">
                  <AlertTriangle size={16} className="text-amber-600 mt-0.5 shrink-0" />
                  <div className="flex-1">
                    <p className="text-sm font-medium text-amber-900">
                      Vaga de {o.role}: {o.approvedCount} aprovados para {o.maxSlots} vaga{o.maxSlots !== 1 ? 's' : ''}
                    </p>
                    <p className="text-xs text-amber-800 mt-1">
                      A quantidade contratada diminuiu depois de já haver gente confirmada. Selecione {o.excess} pessoa{o.excess !== 1 ? 's' : ''} para sair da vaga
                      {' '}({picked.length}/{o.excess} selecionada{picked.length !== 1 ? 's' : ''}).
                    </p>
                    <div className="mt-2 space-y-1">
                      {o.applications.map(a => (
                        <label key={a.id} className="flex items-center gap-2 text-xs text-amber-900 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={picked.includes(a.id)}
                            onChange={() => toggleOverflowPick(o.role, a.id)}
                            disabled={!picked.includes(a.id) && picked.length >= o.excess}
                          />
                          <span className="font-medium">{a.name}</span>
                          {a.phone && <span className="text-amber-700">{a.phone}</span>}
                        </label>
                      ))}
                    </div>
                    <button
                      onClick={() => resolveOverflow(o)}
                      disabled={picked.length !== o.excess || resolvingOverflowRole === o.role}
                      className="mt-2 flex items-center gap-1 px-3 py-1.5 text-xs rounded bg-amber-600 text-white hover:bg-amber-700 transition disabled:opacity-50"
                    >
                      {resolvingOverflowRole === o.role ? 'Removendo...' : 'Remover selecionados da vaga'}
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {pendingRemovals.length > 0 && (
        <div className="mb-4 space-y-2">
          {pendingRemovals.map(pr => (
            <div key={pr.contractId} className="border border-amber-300 bg-amber-50 rounded-xl px-4 py-3">
              <div className="flex items-start gap-2">
                <AlertTriangle size={16} className="text-amber-600 mt-0.5 shrink-0" />
                <div className="flex-1">
                  <p className="text-sm font-medium text-amber-900">
                    {removalHeadline(pr)}
                  </p>
                  <p className="text-xs text-amber-800 mt-1">{removalExplanation(pr.reason)}</p>
                  {pr.items.length > 0 ? (
                    <>
                      <p className="text-xs text-amber-800 mt-1">Confirmar vai retirar do sistema estes itens (ficam arquivados, com escolhas, respostas e comentários, e podem ser restaurados):</p>
                      <ul className="text-xs text-amber-800 mt-1 list-disc list-inside">
                        {pr.items.map(i => (
                          <li key={i.id}>{i.name} ({i.category}) — qtd. {i.quantity}</li>
                        ))}
                      </ul>
                    </>
                  ) : (
                    <p className="text-xs text-amber-800 mt-1">Nenhum item vinculado a esse contrato.</p>
                  )}
                  <button
                    onClick={() => confirmRemoval(pr.contractId)}
                    disabled={confirmingRemovalId === pr.contractId}
                    className="mt-2 flex items-center gap-1 px-3 py-1.5 text-xs rounded bg-amber-600 text-white hover:bg-amber-700 transition disabled:opacity-50"
                  >
                    {confirmingRemovalId === pr.contractId ? 'Retirando...' : 'Confirmar saída do sistema'}
                  </button>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Individual item removal proposals — product dropped from a contract that's still valid */}
      {pendingItemRemovals.length > 0 && (
        <div className="mb-4 space-y-2">
          {pendingItemRemovals.map(pr => (
            <div key={pr.itemId} className="border border-amber-300 bg-amber-50 rounded-xl px-4 py-3">
              <div className="flex items-start gap-2">
                <AlertTriangle size={16} className="text-amber-600 mt-0.5 shrink-0" />
                <div className="flex-1">
                  <p className="text-sm font-medium text-amber-900">
                    "{pr.name}" não foi mais encontrado {pr.contractExternalId ? `no contrato ${pr.contractExternalId}` : 'em nenhum contrato válido'} do UERP.
                  </p>
                  <p className="text-xs text-amber-800 mt-1">
                    {pr.category} — qtd. {pr.quantity}. O contrato ainda existe, mas esse produto não está mais nele.
                  </p>
                  <button
                    onClick={() => confirmItemRemoval(pr.itemId)}
                    disabled={confirmingItemRemovalId === pr.itemId}
                    className="mt-2 flex items-center gap-1 px-3 py-1.5 text-xs rounded bg-amber-600 text-white hover:bg-amber-700 transition disabled:opacity-50"
                  >
                    {confirmingItemRemovalId === pr.itemId ? 'Removendo...' : 'Confirmar remoção'}
                  </button>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* USERP sync status */}
      <div className="mb-4">
        <UserpStatusBanner eventId={event.id} />
      </div>

      {/* Quick Stats */}
      <div className="grid grid-cols-2 md:grid-cols-5 gap-4 mb-6">
        <div className="bg-card rounded-lg border p-4">
          <p className="text-sm text-muted-foreground">Total</p>
          <p className="text-2xl font-bold">{event._count?.guests || 0}</p>
        </div>
        <div className="bg-card rounded-lg border p-4 border-green-500/30">
          <p className="text-sm text-muted-foreground">Confirmados</p>
          <p className="text-2xl font-bold text-green-500">{confirmedGuests}</p>
        </div>
        <div className="bg-card rounded-lg border p-4 border-blue-500/30">
          <p className="text-sm text-muted-foreground">Checked In</p>
          <p className="text-2xl font-bold text-blue-500">{checkedInGuests}</p>
        </div>
        <div className="bg-card rounded-lg border p-4 border-yellow-500/30">
          <p className="text-sm text-muted-foreground">Pendentes</p>
          <p className="text-2xl font-bold text-yellow-500">{pendingGuests}</p>
        </div>
        <div className="bg-card rounded-lg border p-4 border-red-500/30">
          <p className="text-sm text-muted-foreground">Recusados</p>
          <p className="text-2xl font-bold text-red-500">{declinedGuests}</p>
        </div>
      </div>

      {/* Tabs Navigation — wraps to 2 rows, no horizontal scroll */}
      <div className="border-b mb-6">
        <nav className="flex flex-wrap gap-x-0 gap-y-0">
          {tabs.map((tab) => {
            const Icon = tab.icon;
            // Derive badge from API badges + local data
            const hasBadge = (() => {
              if (tab.id === 'checklists') return checklists.some(c => c.items.some(i => !i.done));
              if (tab.id === 'guests') return pendingGuests > 0;
              return tabBadges[tab.id === 'food' ? 'food' : tab.id === 'infra' ? 'infra' : tab.id === 'entretenimento' ? 'entretenimento' : tab.id === 'mao-de-obra' ? 'maoDeObra' : tab.id === 'team' ? 'team' : tab.id === 'plan' ? 'plan' : tab.id === 'atividades' ? 'atividades' : ''] === true;
            })();
            const isActive = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                onClick={() => setActiveTab(tab.id)}
                className={`relative flex items-center gap-1.5 px-3 py-3 text-sm font-medium transition border-b-2 whitespace-nowrap ${
                  isActive ? 'border-primary text-primary' : 'border-transparent text-muted-foreground hover:text-foreground hover:border-muted-foreground/30'
                }`}
              >
                <Icon className="size-3.5 shrink-0" />
                {tab.label}
                {hasBadge && (
                  <span className="ml-0.5 inline-flex items-center justify-center w-2 h-2 rounded-full bg-amber-400 shrink-0" title="Pendências" />
                )}
              </button>
            );
          })}
        </nav>
      </div>

      {/* Tab Content Placeholders */}
      {activeTab === 'comments' && (
        <EventCommentsTab eventId={eventId} />
      )}
      {activeTab === 'files' && (
        <EventFilesTab eventId={eventId} />
      )}
      {activeTab === 'schedule' && (
        <EventScheduleTab eventId={eventId} />
      )}
      {activeTab === 'checklists' && (
        <div className="space-y-4">
          <button
            onClick={() => {
              loadChecklistTemplates();
              const modal = document.getElementById('checklist-template-modal');
              if (modal) modal.classList.remove('hidden');
            }}
            className="flex items-center gap-2 px-4 py-2 bg-primary text-primary-foreground rounded-lg hover:bg-primary/90 transition"
          >
            <CheckSquare size={16} />
            Adicionar Checklist
          </button>
          
          {/* Template Selection Modal */}
          <div id="checklist-template-modal" className="hidden fixed inset-0 bg-black/50 flex items-center justify-center z-50">
            <div className="bg-card rounded-lg border p-6 max-w-md w-full mx-4">
              <h3 className="font-medium mb-4">Selecionar Template</h3>
              <div className="space-y-2 max-h-60 overflow-y-auto">
                {templates.length === 0 ? (
                  <p className="text-muted-foreground text-center py-4">
                    Nenhum template disponível. Crie um em Admin &gt; Templates de Checklist.
                  </p>
                ) : (
                  templates.map((template) => (
                    <button
                      key={template.id}
                      onClick={() => {
                        applyTemplate(template.id);
                        document.getElementById('checklist-template-modal')?.classList.add('hidden');
                      }}
                      className="w-full text-left p-3 border rounded-lg hover:bg-accent"
                    >
                      <p className="font-medium text-sm">{template.title}</p>
                    </button>
                  ))
                )}
              </div>
              <button
                onClick={() => document.getElementById('checklist-template-modal')?.classList.add('hidden')}
                className="mt-4 w-full py-2 border rounded-lg"
              >
                Cancelar
              </button>
            </div>
          </div>

          {checklists.length === 0 ? (
            <div className="bg-card rounded-lg border p-8 text-center">
              <CheckSquare className="size-12 text-muted-foreground mx-auto mb-4" />
              <h3 className="font-medium mb-2">Nenhum checklist criado</h3>
              <p className="text-sm text-muted-foreground mb-4">
                Aplique um template de checklist para este evento
              </p>
            </div>
          ) : (
            <div className="space-y-4">
              {checklists.map((checklist) => (
                <div key={checklist.id} className="bg-card rounded-lg border">
                  <div 
                    className="p-4 border-b flex justify-between items-center cursor-pointer hover:bg-accent/50 transition"
                    onClick={() => setExpandedChecklistId(expandedChecklistId === checklist.id ? null : checklist.id)}
                  >
                    <div className="flex items-center gap-3 flex-1">
                      <ChevronDown 
                        size={16} 
                        className={`transition-transform ${expandedChecklistId === checklist.id ? 'rotate-180' : ''}`} 
                      />
                      <div>
                        <h3 className="font-medium">{checklist.title}</h3>
                        <p className="text-sm text-muted-foreground">
                          {checklist.items.filter((i: any) => i.done).length} de {checklist.items.length} concluídos
                        </p>
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <div className="w-24 hidden sm:block">
                        <div className="h-2 bg-secondary rounded-full overflow-hidden">
                          <div
                            className="h-full bg-primary transition-all"
                            style={{ width: `${checklist.items.length ? (checklist.items.filter((i: any) => i.done).length / checklist.items.length) * 100 : 0}%` }}
                          />
                        </div>
                      </div>
                      <button
                        onClick={(e) => { e.stopPropagation(); printChecklist(checklist); }}
                        className="p-2 text-muted-foreground hover:text-foreground transition"
                        title="Imprimir checklist"
                      >
                        <Printer size={16} />
                      </button>
                      <button
                        onClick={(e) => { e.stopPropagation(); deleteChecklist(checklist.id); }}
                        className="p-2 text-muted-foreground hover:text-red-500 transition"
                        title="Excluir Checklist"
                      >
                        <Trash2 size={16} />
                      </button>
                    </div>
                  </div>
                  {expandedChecklistId === checklist.id && (
                    <div className="p-4 space-y-2">
                      {checklist.items.map((item: any) => (
                        <div
                          key={item.id}
                          draggable
                          onDragStart={() => setDragItemId(item.id)}
                          onDragOver={(e) => { e.preventDefault(); setDragOverItemId(item.id); }}
                          onDrop={() => handleDrop(checklist.id)}
                          onDragEnd={() => { setDragItemId(null); setDragOverItemId(null); }}
                          className={`flex items-center gap-2 p-3 border rounded-lg transition group
                            ${dragItemId === item.id ? 'opacity-40' : ''}
                            ${dragOverItemId === item.id && dragItemId !== item.id ? 'border-primary bg-primary/5' : 'hover:bg-accent/50'}`}
                        >
                          <span className="cursor-grab text-muted-foreground hover:text-foreground touch-none shrink-0" title="Arrastar para reordenar">
                            <GripVertical size={14} />
                          </span>
                          {editingItem && editingItem.id === item.id ? (
                            <>
                              <input
                                type="text"
                                value={editingItem.text}
                                onChange={(e) => setEditingItem({ id: item.id, text: e.target.value })}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter') saveChecklistItemText(item.id, editingItem.text);
                                  if (e.key === 'Escape') setEditingItem(null);
                                }}
                                autoFocus
                                className="flex-1 px-2 py-1 border rounded bg-background text-sm"
                              />
                              <button onClick={() => saveChecklistItemText(item.id, editingItem.text)} className="p-1 text-green-600 hover:bg-green-100 rounded" title="Salvar">
                                <Check size={15} />
                              </button>
                              <button onClick={() => setEditingItem(null)} className="p-1 text-muted-foreground hover:bg-accent rounded" title="Cancelar">
                                <X size={15} />
                              </button>
                            </>
                          ) : (
                            <>
                              <input
                                type="checkbox"
                                checked={item.done}
                                onChange={() => toggleChecklistItem(item.id, !item.done)}
                                className="cursor-pointer shrink-0"
                              />
                              <span
                                onClick={() => toggleChecklistItem(item.id, !item.done)}
                                className={`flex-1 cursor-pointer text-sm ${item.done ? 'line-through text-muted-foreground' : ''}`}
                              >
                                {item.text}
                              </span>
                              <button
                                onClick={() => setEditingItem({ id: item.id, text: item.text })}
                                className="p-1 text-muted-foreground hover:text-foreground opacity-0 group-hover:opacity-100 transition"
                                title="Editar"
                              >
                                <Pencil size={13} />
                              </button>
                              <button
                                onClick={() => deleteChecklistItem(item.id)}
                                className="p-1 text-muted-foreground hover:text-red-500 opacity-0 group-hover:opacity-100 transition"
                                title="Remover"
                              >
                                <Trash2 size={13} />
                              </button>
                            </>
                          )}
                        </div>
                      ))}

                      {/* Add new item */}
                      <div className="flex items-center gap-2 pt-2">
                        <input
                          type="text"
                          value={newItemTexts[checklist.id] || ''}
                          onChange={(e) => setNewItemTexts((prev) => ({ ...prev, [checklist.id]: e.target.value }))}
                          onKeyDown={(e) => { if (e.key === 'Enter') addChecklistItem(checklist.id); }}
                          placeholder="Adicionar item específico deste evento..."
                          className="flex-1 px-3 py-2 border rounded-lg bg-background text-sm"
                        />
                        <button
                          onClick={() => addChecklistItem(checklist.id)}
                          className="flex items-center gap-1 px-3 py-2 bg-primary text-primary-foreground rounded-lg text-sm hover:bg-primary/90 transition"
                        >
                          <Plus size={16} />
                          Adicionar
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
      {activeTab === 'guests' && (
        <EventGuestsTab eventId={eventId} />
      )}
      {activeTab === 'plan' && (
        <EventPlanTab eventId={eventId} />
      )}
      {activeTab === 'atividades' && (
        <EventActivitiesTab eventId={eventId} />
      )}
      {activeTab === 'mao-de-obra' && (
        <EventMaoDeObraTab eventId={eventId} eventStartAt={event.startAt} />
      )}
      {activeTab === 'food' && (
        <div>
          <h3 className="font-medium mb-4 flex items-center gap-2 text-sm">
            <UtensilsCrossed className="size-4" />
            A&B — Alimentação e Bebidas
          </h3>
          <EventItemsTab eventId={eventId} category="ab" eventStartAt={event?.startAt ?? null} />
        </div>
      )}
      {activeTab === 'infra' && (
        <div>
          <h3 className="font-medium mb-4 flex items-center gap-2 text-sm">
            <HardHat className="size-4" />
            Infraestrutura
          </h3>
          <EventItemsTab eventId={eventId} category="infra" />
        </div>
      )}
      {activeTab === 'entretenimento' && (
        <div>
          <h3 className="font-medium mb-4 flex items-center gap-2 text-sm">
            <PartyPopper className="size-4" />
            Entretenimento
          </h3>
          <EventItemsTab eventId={eventId} category="entretenimento" eventStartAt={event?.startAt ?? null} />
        </div>
      )}
      {activeTab === 'kitchen' && (
        <EventKitchenTab eventId={eventId} guestCount={event._count?.guests ?? 0} />
      )}
      {activeTab === 'team' && (
        <EventTeamTab eventId={eventId} />
      )}
      {activeTab === 'professionals' && (
        <EventProfessionalsTab eventId={eventId} />
      )}
      {activeTab === 'layout' && (
        <EventLayoutTab eventId={eventId} />
      )}
      {activeTab === 'media' && (
        <EventMediaTab eventId={eventId} />
      )}
      {activeTab === 'spotify' && (
        <div className="space-y-4">
          {(event?.venues || []).filter(v => v.venue).length === 0 ? (
            <div className="bg-card rounded-lg border shadow-sm p-6 text-sm text-muted-foreground">
              Este evento ainda não tem espaço vinculado.
            </div>
          ) : (
            event.venues.filter(v => v.venue).map(v => (
              <EventSpotifyPlaylist key={v.venue.id} eventId={eventId} venue={v.venue} />
            ))
          )}
        </div>
      )}
    </Layout>
  );
}

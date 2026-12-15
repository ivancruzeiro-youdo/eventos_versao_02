'use client';

import { useState, useEffect } from 'react';
import { Clock, Plus, Trash2, Edit2, FileText, Calendar, Users, History, ChevronDown, ChevronUp, UtensilsCrossed, PartyPopper, Bell } from 'lucide-react';
import { utcToLocalInput } from '@/lib/utils';

interface Team {
  id: string;
  name: string;
}

interface Schedule {
  id: string;
  name: string;
  startAt: string;
  endAt: string;
  description: string | null;
  alarmMinutesBefore: number | null;
  alarmMessage: string | null;
  visibleToSuppliers?: boolean;
  alarmSentAt: string | null;
  team: {
    id: string;
    name: string;
  } | null;
  file: {
    id: string;
    name: string;
    mimeType: string;
  } | null;
}

// Item de A&B ou Entretenimento com horário de início/fim definido. Vem do mesmo endpoint do
// cronograma, mas NÃO é um EventSchedule — é exibido junto apenas visualmente, e editado na
// própria aba (A&B ou Entretenimento).
interface AbServiceItem {
  id: string;
  name: string;
  quantity: number;
  unit: string | null;
  category: 'ab' | 'entretenimento';
  serviceStartAt: string;
  serviceEndAt: string | null;
}

interface HistoryEntry {
  id: string;
  content: string;
  createdAt: string;
  user: { id: string; name: string } | null;
}

const ALARM_OPTIONS = [
  { value: '', label: 'Sem alarme' },
  { value: '0', label: 'Na hora do início' },
  { value: '5', label: '5 min antes' },
  { value: '10', label: '10 min antes' },
  { value: '15', label: '15 min antes' },
  { value: '30', label: '30 min antes' },
  { value: '60', label: '1 hora antes' },
  { value: '120', label: '2 horas antes' },
];

const EMPTY_FORM = { name: '', teamId: '', startAt: '', endAt: '', description: '', fileId: '', alarmMinutesBefore: '', alarmMessage: '', visibleToSuppliers: false };

interface EventScheduleTabProps {
  eventId: string;
}

export default function EventScheduleTab({ eventId }: EventScheduleTabProps) {
  const [schedules, setSchedules] = useState<Schedule[]>([]);
  const [abItems, setAbItems] = useState<AbServiceItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [teams, setTeams] = useState<Team[]>([]);
  const [formError, setFormError] = useState('');
  const [formData, setFormData] = useState(EMPTY_FORM);

  // History state: scheduleId → entries (null = not yet loaded)
  const [history, setHistory] = useState<Record<string, HistoryEntry[] | null>>({});
  const [showHistory, setShowHistory] = useState<Record<string, boolean>>({});

  useEffect(() => {
    fetchSchedules();
    fetchTeams();
  }, [eventId]);

  const fetchTeams = async () => {
    try {
      const res = await fetch(`/api/v2/teams`, { credentials: 'include' });
      if (res.ok) {
        const data = await res.json();
        setTeams(data.teams || []);
      }
    } catch (error) {
      console.error('Error fetching teams:', error);
    }
  };

  const fetchSchedules = async () => {
    try {
      const res = await fetch(`/api/v2/events/${eventId}/schedules`, { credentials: 'include' });
      if (res.ok) {
        const data = await res.json();
        const sorted = (data.schedules || []).sort((a: Schedule, b: Schedule) =>
          new Date(a.startAt).getTime() - new Date(b.startAt).getTime()
        );
        setSchedules(sorted);
        setAbItems(data.abServiceItems || []);
      }
    } catch (error) {
      console.error('Error fetching schedules:', error);
    }
  };

  const loadHistory = async (scheduleId: string) => {
    if (history[scheduleId] !== undefined) return; // already loaded
    try {
      const res = await fetch(`/api/v2/schedules/${scheduleId}/history`, { credentials: 'include' });
      if (res.ok) {
        const data = await res.json();
        setHistory(prev => ({ ...prev, [scheduleId]: data.history || [] }));
      }
    } catch {
      setHistory(prev => ({ ...prev, [scheduleId]: [] }));
    }
  };

  const toggleHistory = (scheduleId: string) => {
    const next = !showHistory[scheduleId];
    setShowHistory(prev => ({ ...prev, [scheduleId]: next }));
    if (next) loadHistory(scheduleId);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setFormError('');

    try {
      const payload = {
        name: formData.name,
        teamId: formData.teamId,
        startAt: formData.startAt ? new Date(formData.startAt).toISOString() : '',
        endAt: formData.endAt ? new Date(formData.endAt).toISOString() : '',
        description: formData.description || null,
        fileId: formData.fileId || null,
        alarmMinutesBefore: formData.alarmMinutesBefore === '' ? null : Number(formData.alarmMinutesBefore),
        alarmMessage: formData.alarmMinutesBefore === '' ? null : (formData.alarmMessage.trim() || null),
        visibleToSuppliers: formData.visibleToSuppliers,
      };

      const url = editingId
        ? `/api/v2/schedules/${editingId}`
        : `/api/v2/events/${eventId}/schedules`;

      const res = await fetch(url, {
        method: editingId ? 'PATCH' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify(payload),
      });

      const data = await res.json().catch(() => ({}));

      if (!res.ok) {
        setFormError(data.error || 'Erro ao salvar atividade');
        return;
      }

      const saved = data.schedule;
      const next = editingId
        ? schedules.map((s) => (s.id === saved.id ? saved : s))
        : [...schedules, saved];
      const sorted = next.sort((a: Schedule, b: Schedule) =>
        new Date(a.startAt).getTime() - new Date(b.startAt).getTime()
      );
      setSchedules(sorted);

      // Invalidate history for this schedule so it reloads next time
      if (editingId) {
        setHistory(prev => ({ ...prev, [editingId]: undefined as any }));
      }

      setShowForm(false);
      setFormData(EMPTY_FORM);
      setEditingId(null);
    } catch (error) {
      console.error(error);
    } finally {
      setLoading(false);
    }
  };

  const handleEdit = (schedule: Schedule) => {
    setFormError('');
    setFormData({
      name: schedule.name,
      teamId: schedule.team?.id || '',
      startAt: utcToLocalInput(schedule.startAt),
      endAt: utcToLocalInput(schedule.endAt),
      description: schedule.description || '',
      fileId: schedule.file?.id || '',
      alarmMinutesBefore: schedule.alarmMinutesBefore == null ? '' : String(schedule.alarmMinutesBefore),
      alarmMessage: schedule.alarmMessage || '',
      visibleToSuppliers: !!schedule.visibleToSuppliers,
    });
    setEditingId(schedule.id);
    setShowForm(true);
  };

  const handleDelete = async (scheduleId: string) => {
    if (!confirm('Tem certeza que deseja excluir esta atividade?')) return;

    try {
      const res = await fetch(`/api/v2/schedules/${scheduleId}`, {
        method: 'DELETE',
        credentials: 'include',
      });

      if (res.ok) {
        setSchedules(schedules.filter(s => s.id !== scheduleId));
        setShowHistory(prev => { const n = { ...prev }; delete n[scheduleId]; return n; });
        setHistory(prev => { const n = { ...prev }; delete n[scheduleId]; return n; });
      }
    } catch (error) {
      console.error('Error deleting schedule:', error);
    }
  };

  const formatTimeOnly = (dateString: string) => {
    return new Intl.DateTimeFormat('pt-BR', { hour: '2-digit', minute: '2-digit' }).format(new Date(dateString));
  };

  const formatDateOnly = (dateString: string) => {
    return new Intl.DateTimeFormat('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric' }).format(new Date(dateString));
  };

  const formatHistoryTs = (iso: string) => {
    return new Intl.DateTimeFormat('pt-BR', {
      day: '2-digit', month: '2-digit', year: 'numeric',
      hour: '2-digit', minute: '2-digit',
    }).format(new Date(iso));
  };

  // Cronograma + itens de A&B com horário, numa única linha do tempo ordenada. O merge é só
  // visual: itens de A&B não são EventSchedule (ver comentário no GET /events/:id/schedules).
  type TimelineEntry =
    | { kind: 'schedule'; at: number; schedule: Schedule }
    | { kind: 'ab'; at: number; item: AbServiceItem };

  const timeline: TimelineEntry[] = [
    ...schedules.map((s): TimelineEntry => ({ kind: 'schedule', at: new Date(s.startAt).getTime(), schedule: s })),
    ...abItems.map((i): TimelineEntry => ({ kind: 'ab', at: new Date(i.serviceStartAt).getTime(), item: i })),
  ].sort((a, b) => a.at - b.at);

  return (
    <div className="space-y-4">
      {/* Add Button */}
      {!showForm && (
        <button
          onClick={() => { setFormError(''); setShowForm(true); }}
          className="flex items-center gap-2 px-4 py-2 bg-primary text-primary-foreground rounded-lg hover:bg-primary/90 transition"
        >
          <Plus size={16} />
          Adicionar Atividade
        </button>
      )}

      {/* Form */}
      {showForm && (
        <div className="bg-white rounded-lg shadow p-4">
          <h3 className="font-medium mb-4 flex items-center gap-2">
            <Clock className="size-4" />
            {editingId ? 'Editar Atividade' : 'Adicionar Atividade ao Cronograma'}
          </h3>
          <form onSubmit={handleSubmit} className="space-y-3">
            <div>
              <label className="block text-sm font-medium mb-1">Nome da Atividade</label>
              <input
                type="text"
                value={formData.name}
                onChange={(e) => setFormData({ ...formData, name: e.target.value })}
                className="w-full px-3 py-2 border rounded-lg focus:ring-2 focus:ring-primary/20 focus:border-primary"
                required
              />
            </div>
            <div>
              <label className="block text-sm font-medium mb-1">Time</label>
              <select
                value={formData.teamId}
                onChange={(e) => setFormData({ ...formData, teamId: e.target.value })}
                className="w-full px-3 py-2 border rounded-lg focus:ring-2 focus:ring-primary/20 focus:border-primary"
                required
              >
                <option value="">Selecione um time</option>
                {teams.map((team) => (
                  <option key={team.id} value={team.id}>{team.name}</option>
                ))}
              </select>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-sm font-medium mb-1">Data e Hora de Início</label>
                <input
                  type="datetime-local"
                  value={formData.startAt}
                  onChange={(e) => setFormData({ ...formData, startAt: e.target.value })}
                  className="w-full px-3 py-2 border rounded-lg focus:ring-2 focus:ring-primary/20 focus:border-primary"
                  required
                />
              </div>
              <div>
                <label className="block text-sm font-medium mb-1">Data e Hora de Fim</label>
                <input
                  type="datetime-local"
                  value={formData.endAt}
                  min={formData.startAt || undefined}
                  onChange={(e) => setFormData({ ...formData, endAt: e.target.value })}
                  className="w-full px-3 py-2 border rounded-lg focus:ring-2 focus:ring-primary/20 focus:border-primary"
                  required
                />
              </div>
            </div>
            <div>
              <label className="block text-sm font-medium mb-1">Descrição</label>
              <textarea
                value={formData.description}
                onChange={(e) => setFormData({ ...formData, description: e.target.value })}
                className="w-full px-3 py-2 border rounded-lg focus:ring-2 focus:ring-primary/20 focus:border-primary resize-none"
                rows={3}
              />
            </div>
            <div className="rounded-lg border border-amber-200 bg-amber-50/50 p-3 space-y-2">
              <label className="block text-sm font-medium flex items-center gap-1.5">
                <Bell size={14} className="text-amber-600" /> Alarme
              </label>
              <select
                value={formData.alarmMinutesBefore}
                onChange={(e) => setFormData({ ...formData, alarmMinutesBefore: e.target.value })}
                className="w-full px-3 py-2 border rounded-lg bg-white focus:ring-2 focus:ring-primary/20 focus:border-primary"
              >
                {ALARM_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </select>
              {formData.alarmMinutesBefore !== '' && (
                <>
                  <textarea
                    value={formData.alarmMessage}
                    onChange={(e) => setFormData({ ...formData, alarmMessage: e.target.value })}
                    placeholder="O que deve acontecer neste momento? (vai na mensagem do alarme)"
                    maxLength={500}
                    rows={2}
                    className="w-full px-3 py-2 border rounded-lg bg-white focus:ring-2 focus:ring-primary/20 focus:border-primary resize-none text-sm"
                  />
                  <p className="text-xs text-muted-foreground">
                    Por WhatsApp, para os membros do time selecionado que têm telefone cadastrado.
                  </p>
                </>
              )}
            </div>
            <label className="flex items-start gap-2 text-sm cursor-pointer">
              <input
                type="checkbox"
                checked={formData.visibleToSuppliers}
                onChange={(e) => setFormData({ ...formData, visibleToSuppliers: e.target.checked })}
                className="mt-0.5"
              />
              <span>
                Visível para fornecedores
                <span className="block text-xs text-muted-foreground">Aparece no cronograma do Portal do Fornecedor (ex.: montagem, passagem de som, entrada de equipamento).</span>
              </span>
            </label>
            <div>
              <label className="block text-sm font-medium mb-1">Arquivo Relacionado (opcional)</label>
              <select
                value={formData.fileId}
                onChange={(e) => setFormData({ ...formData, fileId: e.target.value })}
                className="w-full px-3 py-2 border rounded-lg focus:ring-2 focus:ring-primary/20 focus:border-primary"
              >
                <option value="">Nenhum</option>
              </select>
            </div>
            {formError && (
              <p className="text-sm text-red-600 bg-red-50 border border-red-200 rounded-lg px-3 py-2">{formError}</p>
            )}
            <div className="flex gap-2 justify-end">
              <button
                type="button"
                onClick={() => {
                  setShowForm(false);
                  setFormError('');
                  setFormData(EMPTY_FORM);
                  setEditingId(null);
                }}
                className="px-4 py-2 border rounded-lg hover:bg-gray-50 transition"
              >
                Cancelar
              </button>
              <button
                type="submit"
                disabled={loading}
                className="px-4 py-2 bg-primary text-primary-foreground rounded-lg hover:bg-primary/90 disabled:opacity-50 transition"
              >
                {loading ? 'Salvando...' : 'Salvar'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Schedule List */}
      <div className="bg-white rounded-lg shadow p-4">
        <h3 className="font-medium mb-4 flex items-center gap-2">
          <Calendar className="size-4" />
          Cronograma do Evento
        </h3>
        {timeline.length === 0 ? (
          <p className="text-muted-foreground text-center py-8">Nenhuma atividade cadastrada.</p>
        ) : (
          <div className="space-y-4">
            {timeline.map((entry) => {
              if (entry.kind === 'schedule') return renderSchedule(entry.schedule);
              const isAb = entry.item.category === 'ab';
              return (
              /* Item de A&B ou Entretenimento — exibido junto por horário, mas não é item de
                 cronograma: editar/excluir é na própria aba. Sem botões aqui, de propósito. */
              <div
                key={`item-${entry.item.id}`}
                className={isAb
                  ? 'border-l-4 border-dashed border-amber-400 pl-4 py-2 bg-amber-50/40 rounded-r'
                  : 'border-l-4 border-dashed border-purple-400 pl-4 py-2 bg-purple-50/40 rounded-r'}
              >
                <div className="flex items-center gap-2 mb-1 flex-wrap">
                  {isAb
                    ? <UtensilsCrossed size={14} className="text-amber-600 shrink-0" />
                    : <PartyPopper size={14} className="text-purple-600 shrink-0" />}
                  <span className="font-medium text-foreground">{entry.item.name}</span>
                  <span className={isAb
                    ? 'text-xs bg-amber-100 text-amber-700 px-2 py-0.5 rounded-full font-semibold'
                    : 'text-xs bg-purple-100 text-purple-700 px-2 py-0.5 rounded-full font-semibold'}>
                    {isAb ? 'A&B' : 'Entretenimento'}
                  </span>
                </div>
                <div className="text-sm text-muted-foreground mb-1">
                  {formatDateOnly(entry.item.serviceStartAt)} · {formatTimeOnly(entry.item.serviceStartAt)}
                  {entry.item.serviceEndAt && (
                    <>
                      {' – '}
                      {formatDateOnly(entry.item.serviceStartAt) === formatDateOnly(entry.item.serviceEndAt)
                        ? formatTimeOnly(entry.item.serviceEndAt)
                        : `${formatDateOnly(entry.item.serviceEndAt)} ${formatTimeOnly(entry.item.serviceEndAt)}`}
                    </>
                  )}
                </div>
                <p className="text-xs text-muted-foreground">
                  {entry.item.quantity} {entry.item.unit || (isAb ? 'pessoas' : 'un')} · horário definido na aba {isAb ? 'A&B' : 'Entretenimento'}
                </p>
              </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );

  function renderSchedule(schedule: Schedule) {
    return (
              <div key={schedule.id} className="border-l-4 border-primary pl-4 py-2">
                <div className="flex items-start justify-between">
                  <div className="flex-1">
                    <div className="flex items-center gap-2 mb-1">
                      <span className="font-medium text-foreground">{schedule.name}</span>
                      <button
                        onClick={() => handleEdit(schedule)}
                        className="p-1 text-muted-foreground hover:text-primary transition"
                        title="Editar"
                      >
                        <Edit2 size={14} />
                      </button>
                    </div>
                    <div className="text-sm text-muted-foreground mb-1">
                      {formatDateOnly(schedule.startAt)} · {formatTimeOnly(schedule.startAt)} – {
                        formatDateOnly(schedule.startAt) === formatDateOnly(schedule.endAt)
                          ? formatTimeOnly(schedule.endAt)
                          : `${formatDateOnly(schedule.endAt)} ${formatTimeOnly(schedule.endAt)}`
                      }
                    </div>
                    {schedule.team && (
                      <span className="inline-flex items-center gap-1 text-xs bg-primary/10 text-primary px-2 py-0.5 rounded-full mb-1">
                        <Users size={12} />
                        {schedule.team.name}
                      </span>
                    )}
                    {schedule.alarmMinutesBefore != null && (
                      <p className="inline-flex items-center gap-1 text-xs text-amber-700 bg-amber-50 border border-amber-200 px-2 py-0.5 rounded-full ml-1 mb-1">
                        <Bell size={11} />
                        {schedule.alarmMinutesBefore === 0 ? 'Alarme na hora' : `Alarme ${schedule.alarmMinutesBefore} min antes`}
                        {schedule.alarmSentAt && ` · enviado ${formatTimeOnly(schedule.alarmSentAt)}`}
                      </p>
                    )}
                    {schedule.visibleToSuppliers && (
                      <span className="inline-flex items-center gap-1 text-xs bg-sky-50 text-sky-700 border border-sky-200 px-2 py-0.5 rounded-full ml-1 mb-1">
                        Fornecedores veem
                      </span>
                    )}
                    {schedule.alarmMessage && (
                      <p className="text-xs text-amber-800 mt-1">⏰ {schedule.alarmMessage}</p>
                    )}
                    {schedule.description && (
                      <p className="text-sm text-foreground mt-2">{schedule.description}</p>
                    )}
                    {schedule.file && (
                      <div className="flex items-center gap-2 mt-2 text-sm text-muted-foreground">
                        <FileText size={14} />
                        <span>{schedule.file.name}</span>
                      </div>
                    )}

                    {/* History toggle */}
                    <button
                      onClick={() => toggleHistory(schedule.id)}
                      className="mt-2 flex items-center gap-1 text-xs text-muted-foreground hover:text-primary transition"
                    >
                      <History size={12} />
                      Histórico
                      {showHistory[schedule.id] ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
                    </button>

                    {showHistory[schedule.id] && (
                      <div className="mt-2 pl-2 border-l-2 border-muted space-y-1.5">
                        {history[schedule.id] === undefined || history[schedule.id] === null ? (
                          <p className="text-xs text-muted-foreground">Carregando...</p>
                        ) : history[schedule.id]!.length === 0 ? (
                          <p className="text-xs text-muted-foreground">Sem histórico registrado.</p>
                        ) : (
                          history[schedule.id]!.map((entry) => (
                            <div key={entry.id} className="text-xs">
                              <span className="text-muted-foreground">{formatHistoryTs(entry.createdAt)}</span>
                              {entry.user && <span className="text-muted-foreground"> · {entry.user.name}</span>}
                              <p className="text-foreground/80 mt-0.5">{entry.content}</p>
                            </div>
                          ))
                        )}
                      </div>
                    )}
                  </div>
                  <button
                    onClick={() => handleDelete(schedule.id)}
                    className="p-1 text-muted-foreground hover:text-red-500 transition"
                    title="Excluir"
                  >
                    <Trash2 size={16} />
                  </button>
                </div>
              </div>
    );
  }
}

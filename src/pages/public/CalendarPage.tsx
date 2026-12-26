import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { CalendarDays, ChevronLeft, ChevronRight } from 'lucide-react';
import { listEvents } from '@/services/api';
import { useAsync, useTitle } from '@/lib/hooks';
import { useApp } from '@/store/app';
import { cx } from '@/lib/format';
import { EmptyState, IconButton, Loading } from '@/components/ui';
import { EventRow } from '@/components/events';

const pad = (n: number) => String(n).padStart(2, '0');
const keyOf = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const LOCALES: Record<string, string> = { fr: 'fr-FR', en: 'en-US', es: 'es-ES' };

/** Calendrier : un mois, les jours avec événements sont marqués ; toucher un jour liste ses événements. */
export default function CalendarPage() {
  const { t, lang } = useApp();
  useTitle(t('Calendrier'), { path: '/calendrier', description: t('Cherchez les événements par date.') });
  const [params, setParams] = useSearchParams();
  const today = keyOf(new Date());
  const asked = params.get('jour');
  const day = asked && /^\d{4}-\d{2}-\d{2}$/.test(asked) ? asked : today;
  const [month, setMonth] = useState(day.slice(0, 7));
  const { data } = useAsync(() => listEvents({ sort: 'date' }), []);
  const locale = LOCALES[lang] ?? 'fr-FR';
  const first = new Date(`${month}-01T12:00:00`);
  const count = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
  const blanks = (first.getDay() + 6) % 7; // semaine du lundi au dimanche
  const days = Array.from({ length: count }, (_, i) => `${month}-${pad(i + 1)}`);
  // Un événement de plusieurs jours apparaît chacun de ses jours ; une fin avant 6 h ne compte pas un jour de plus
  const on = (k: string) => (data ?? []).filter((e) => {
    const start = e.start.slice(0, 10);
    const last = e.end.slice(11, 16) < '06:00' ? start : e.end.slice(0, 10);
    return k >= start && k <= (last > start ? last : start);
  });
  const move = (by: number) => setMonth(keyOf(new Date(first.getFullYear(), first.getMonth() + by, 1)).slice(0, 7));
  const list = on(day);
  const label = (k: string) => new Date(`${k}T12:00:00`).toLocaleDateString(locale, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });

  return (
    <div className="mx-auto max-w-2xl px-4 pt-6 sm:px-6 lg:pt-10">
      <h1 className="mb-4 text-3xl font-extrabold tracking-tight">{t('Calendrier')}</h1>
      <div className="rounded-3xl bg-surface p-4 shadow-card">
        <div className="mb-3 flex items-center justify-between">
          <IconButton label={t('Mois précédent')} onClick={() => move(-1)}><ChevronLeft className="h-4 w-4" aria-hidden /></IconButton>
          <p className="text-base font-bold first-letter:uppercase" aria-live="polite">{first.toLocaleDateString(locale, { month: 'long', year: 'numeric' })}</p>
          <IconButton label={t('Mois suivant')} onClick={() => move(1)}><ChevronRight className="h-4 w-4" aria-hidden /></IconButton>
        </div>
        <div className="grid grid-cols-7 gap-1 text-center">
          {Array.from({ length: 7 }, (_, i) => <span key={i} aria-hidden className="text-xs font-semibold text-ink-muted">{new Date(2024, 0, 1 + i).toLocaleDateString(locale, { weekday: 'narrow' })}</span>)}
          {Array.from({ length: blanks }, (_, i) => <span key={`b${i}`} />)}
          {days.map((k) => {
            const n = on(k).length;
            return (
              <button
                key={k}
                type="button"
                data-day={k}
                aria-pressed={k === day}
                aria-label={n ? `${label(k)} (${n > 1 ? t('{n} événements', { n }) : t('{n} événement', { n })})` : label(k)}
                onClick={() => setParams({ jour: k }, { replace: true })}
                className={cx('relative grid h-11 place-items-center rounded-2xl text-sm font-semibold transition', k === day ? 'bg-contrast text-on-contrast' : n ? 'bg-brand-100 text-brand-ink' : 'hover:bg-canvas', k === today && k !== day && 'ring-2 ring-brand', k < today && !n && 'text-ink-muted')}
              >
                {Number(k.slice(8))}
                {n > 0 && <span aria-hidden className="absolute bottom-1 h-1.5 w-1.5 rounded-full bg-brand" />}
              </button>
            );
          })}
        </div>
      </div>
      <section aria-labelledby="h-day" className="mt-6">
        <h2 id="h-day" className="mb-3 text-lg font-extrabold first-letter:uppercase">{label(day)}</h2>
        {!data ? <Loading /> : list.length ? (
          <ul className="space-y-3">{list.map((e) => <li key={e.id}><EventRow event={e} /></li>)}</ul>
        ) : (
          <EmptyState icon={<CalendarDays className="h-5 w-5" />} title={t('Aucun événement ce jour-là')} body={t('Les jours colorés du calendrier ont des événements.')} />
        )}
      </section>
    </div>
  );
}

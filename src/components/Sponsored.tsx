import { useEffect, useState } from 'react';
import { DEMO, getEventById } from '@/services/api';
import { clickAd, serveAds, type Placement } from '@/services/premium';
import { useApp } from '@/store/app';
import { EventCard } from '@/components/events';
import { SectionHeader } from '@/components/ui';
import type { EventItem } from '@/types';

/** Événements sponsorisés (campagnes boost) choisis par le serveur pour cette personne ; les clics sont comptés. */
export function Sponsored({ placement, className }: { placement: Placement; className?: string }) {
  const { t, place, profile } = useApp();
  const [items, setItems] = useState<{ id: string; event: EventItem }[]>([]);
  const tastes = profile.tastes.join();
  useEffect(() => {
    if (DEMO) return;
    let alive = true;
    serveAds(placement, { country: place.country, city: place.city, interests: tastes ? tastes.split(',') : [] })
      .then((ads) => { if (alive) setItems(ads.flatMap((a) => { const event = getEventById(a.eventId); return event ? [{ id: a.id, event }] : []; })); })
      .catch(() => {});
    return () => { alive = false; };
  }, [placement, place.country, place.city, tastes]);
  if (!items.length) return null;
  return (
    <section aria-labelledby={`h-ads-${placement}`} className={className}>
      <SectionHeader id={`h-ads-${placement}`} title={t('Sponsorisé')} />
      <div className={placement === 'feed' ? 'grid gap-4' : 'grid gap-4 sm:grid-cols-2 lg:grid-cols-3'}>
        {items.map(({ id, event }) => (
          // Le lien à l'intérieur reste l'élément cliquable ; ici on ne fait que compter le clic
          <div key={id} onClickCapture={() => void clickAd(id).catch(() => {})}><EventCard event={event} sponsored /></div>
        ))}
      </div>
    </section>
  );
}

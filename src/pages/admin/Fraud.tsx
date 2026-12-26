import { useState } from 'react';
import { ShieldAlert } from 'lucide-react';
import { adminFraud, reviewFraud } from '@/services/community';
import { useAsync, useTitle } from '@/lib/hooks';
import { useApp } from '@/store/app';
import { relative, moneyRaw } from '@/lib/format';
import { Badge, Button, Card, EmptyState, Loading, PageHeader } from '@/components/ui';

/** Paiements à risque : un risque élevé est refusé automatiquement, un risque moyen passe mais est à vérifier ici. */
export default function Fraud() {
  const { t, lang, toast } = useApp();
  useTitle(t('Fraude à la carte'));
  const [n, setN] = useState(0);
  const { data, loading } = useAsync(() => adminFraud(), [n]);
  if (loading) return <Loading />;
  return (
    <div className="space-y-6">
      <PageHeader title={t('Fraude à la carte')} subtitle={t('Risque élevé : refusé automatiquement. Risque moyen : accepté, à vérifier ici. Aucune adresse IP n’est conservée.')} />
      {!data?.length ? <EmptyState icon={<ShieldAlert className="h-5 w-5" />} title={t('Rien à vérifier')} body={t('Les paiements suspects apparaîtront ici.')} /> : (
        <ul className="space-y-3">
          {data.map((s) => (
            <li key={s.id}>
              <Card className="flex flex-wrap items-center gap-4">
                <Badge tone={s.level === 'high' ? 'red' : 'amber'}>{s.level === 'high' ? t('Élevé') : t('Moyen')} · {s.score}</Badge>
                <div className="min-w-0 flex-1">
                  <p className="font-semibold">{s.name || s.email} <span className="text-xs font-normal text-ink-muted">{s.email}</span></p>
                  <p className="text-sm text-ink-soft">{s.reasons.join(' · ')}</p>
                  <p className="text-xs text-ink-muted">{moneyRaw(s.amountHTG, 'HTG', lang)} · {relative(s.createdAt, lang)} · {s.blocked ? t('Refusé') : t('Accepté')}</p>
                </div>
                <Button variant="outline" size="sm" onClick={async () => { try { await reviewFraud(s.id); setN(n + 1); } catch (e) { toast(e instanceof Error ? e.message : t('Action impossible. Réessayez.'), 'error'); } }}>{t('Marquer comme vérifié')}</Button>
              </Card>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

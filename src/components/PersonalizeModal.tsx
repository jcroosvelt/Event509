import { useEffect, useState } from 'react';
import { categories } from '@/data/mock';
import { useApp } from '@/store/app';
import { Button, Chip, Modal } from '@/components/ui';
import { CategoryIcon } from '@/components/events';

/** « Personnaliser » : ce que j'aime. Le lieu, lui, est détecté automatiquement. */
export function PersonalizeModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { tastes, setTastes, toast, t } = useApp();
  const [liked, setLiked] = useState<string[]>(tastes);

  // À l'ouverture : les valeurs en vigueur
  useEffect(() => {
    if (open) setLiked(tastes);
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  const save = () => {
    setTastes(liked);
    toast(t('Préférences enregistrées'));
    onClose();
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t('Personnaliser')}
      description={t('Les événements que vous aimez passent en premier. Votre position est détectée automatiquement.')}
      footer={<Button className="flex-1" onClick={save}>{t('Enregistrer')}</Button>}
    >
      <div className="space-y-6">
        <section aria-labelledby="pz-like" className="space-y-3">
          <h3 id="pz-like" className="text-sm font-bold">{t('Ce que vous aimez')}</h3>
          <div className="flex flex-wrap gap-2">
            {categories.map((c) => (
              <Chip key={c.id} active={liked.includes(c.id)} onClick={() => setLiked((l) => (l.includes(c.id) ? l.filter((x) => x !== c.id) : [...l, c.id]))}>
                <CategoryIcon id={c.id} className="h-4 w-4 text-brand-ink" /> {t(c.label)}
              </Chip>
            ))}
          </div>
          <p className="text-xs text-ink-muted">{t('Vos favoris, vos billets et les événements que vous consultez comptent aussi. Ces choix restent sur cet appareil.')}</p>
        </section>
      </div>
    </Modal>
  );
}

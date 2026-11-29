import { useState } from 'react';
import { Headphones, Lock, Plus } from 'lucide-react';
import { DEMO } from '@/services/api';
import { createMemberSupport, getMemberSupport, getMemberTicket, replyMember, resolveMember } from '@/services/premium';
import { useAsync, useTitle } from '@/lib/hooks';
import { useApp } from '@/store/app';
import { relative } from '@/lib/format';
import { categoryLabels, STATUS_LABEL, SupportThread } from '@/components/SupportThread';
import { Badge, Button, Card, EmptyState, Field, Input, Loading, PageHeader, Select, Textarea } from '@/components/ui';

/** Support Event509 pour les acheteurs : écrire à l'équipe, suivre la réponse (aussi reçue dans l'icône « messages » de l'équipe). */
export default function MemberSupport() {
  const { t, lang, toast } = useApp();
  useTitle(t('Support'));
  const list = useAsync(() => (DEMO ? Promise.resolve(null) : getMemberSupport()), []);
  const [open, setOpen] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [f, setF] = useState({ subject: '', body: '', category: 'other' });
  const [busy, setBusy] = useState(false);
  const thread = useAsync(() => (open ? getMemberTicket(open) : Promise.resolve(null)), [open]);
  if (DEMO) return <EmptyState icon={<Lock className="h-5 w-5" />} title={t('Disponible sur le site en ligne')} body={t('Le support nécessite le serveur.')} />;
  if (!list.data) return <Loading />;
  const create = async () => {
    setBusy(true);
    try {
      const r = await createMemberSupport(f);
      toast(t('Demande envoyée : vous serez prévenu de la réponse'));
      setCreating(false);
      setF({ subject: '', body: '', category: 'other' });
      list.reload();
      setOpen(r.id);
    } catch (e) {
      toast(e instanceof Error ? e.message : t('Envoi impossible. Réessayez.'), 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <PageHeader title={t('Support')} subtitle={t('Un souci avec un billet, un paiement ou votre compte ? Écrivez à l’équipe Event509.')}
        actions={<Button onClick={() => { setCreating(true); setOpen(null); }}><Plus className="h-4 w-4" aria-hidden /> {t('Nouvelle demande')}</Button>} />
      {creating && (
        <Card>
          <h2 className="mb-3 font-bold">{t('Nouvelle demande')}</h2>
          <div className="space-y-4">
            <Field label={t('Objet')} required><Input maxLength={140} value={f.subject} onChange={(e) => setF({ ...f, subject: e.target.value })} /></Field>
            <Field label={t('Catégorie')}><Select value={f.category} onChange={(e) => setF({ ...f, category: e.target.value })}>{Object.entries(categoryLabels).map(([k, l]) => <option key={k} value={k}>{t(l)}</option>)}</Select></Field>
            <Field label={t('Votre demande')} required><Textarea rows={5} maxLength={4000} value={f.body} onChange={(e) => setF({ ...f, body: e.target.value })} /></Field>
            <div className="flex gap-2"><Button loading={busy} onClick={create}>{t('Envoyer')}</Button><Button variant="ghost" onClick={() => setCreating(false)}>{t('Annuler')}</Button></div>
          </div>
        </Card>
      )}
      {open && thread.data && !creating && (
        <Card>
          <Button variant="ghost" size="sm" className="mb-2" onClick={() => setOpen(null)}>{t('← Toutes les demandes')}</Button>
          <SupportThread ticket={thread.data.ticket} messages={thread.data.messages} viewer="organizer"
            onReply={async (body) => { await replyMember(open, body); thread.reload(); list.reload(); toast(t('Message envoyé')); }}
            onResolve={async () => { await resolveMember(open); thread.reload(); list.reload(); toast(t('Demande marquée comme résolue')); }} />
        </Card>
      )}
      {!open && !creating && (!list.data.tickets.length ? (
        <EmptyState icon={<Headphones className="h-5 w-5" />} title={t('Aucune demande')} body={t('Une question ? Écrivez-nous.')} />
      ) : (
        <ul className="space-y-2">
          {list.data.tickets.map((k) => (
            <li key={k.id}>
              <button type="button" onClick={() => setOpen(k.id)} className="flex w-full flex-wrap items-center gap-3 rounded-2xl bg-surface p-3 text-left shadow-card hover:ring-1 hover:ring-brand-200">
                <span className="min-w-0 flex-1"><span className="block truncate font-bold">{k.subject}</span><span className="text-xs text-ink-muted">{t(categoryLabels[k.category] ?? k.category)} · {relative(k.updatedAt, lang)}</span></span>
                <Badge tone={STATUS_LABEL[k.status].tone}>{t(STATUS_LABEL[k.status].l)}</Badge>
              </button>
            </li>
          ))}
        </ul>
      ))}
    </div>
  );
}

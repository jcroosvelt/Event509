# Direct en ligne (stream)

## Pour l'organisateur
1. Événement « En ligne » ou « Hybride ». En hybride, chaque billet est « Sur place », « En ligne » ou les deux.
2. Choisir la source de la vidéo :

| Source | Ce qu'il faut saisir | Lecture sur EVENT509 |
|---|---|---|
| YouTube Live | le lien du direct | dans la page, chat à côté |
| Vimeo, Facebook Live, Twitch | le lien | dans la page |
| Flux HLS (`.m3u8`) ou fichier MP4 | le lien | lecteur EVENT509 |
| Zoom, Google Meet | le lien | bouton « Rejoindre », chat EVENT509 |
| Régie / OBS | rien (si la régie est activée) | lecteur EVENT509, lien signé |

3. Sur la page du direct, « Régler le direct » : démarrer, terminer, message épinglé, mode lent, rediffusion, réglages de la régie.

## Régie, OBS, vMix, encodeurs
- Sans la régie intégrée : OBS diffuse vers YouTube Live (ou Vimeo, ou votre serveur) et on colle le lien.
- Avec la régie intégrée : « Régler le direct » → « Afficher les réglages de diffusion » : serveur RTMPS + clé (OBS : Paramètres → Flux →
  Personnalisé), ou SRT pour un encodeur matériel. Témoin « Image reçue », changement de clé si elle a circulé.
- Image : H.264, son AAC, débit constant 2,5 à 6 Mbit/s, image clé toutes les 2 à 4 s. Comptez 10 à 30 s de décalage.
- L'équipe voit l'image avant les spectateurs : ils n'y ont accès que 15 minutes avant l'heure, ou au démarrage manuel.

## Filmer avec le téléphone (application)
1. Administration ou Espace organisateur → **Directs en ligne** → « Configurer le direct » → **Caméra du téléphone ou OBS**.
2. « Filmer avec ce téléphone » (aussi dans « Régler le direct »), autoriser la caméra et le micro, puis « Démarrer le direct ».
L'image part en RTMPS (720p, 2,5 Mbit/s) vers la même régie qu'OBS ; l'application doit rester ouverte à l'écran. Pas encore possible depuis un navigateur.

## Activer la régie intégrée (propriétaire de la plateforme) : Mux
1. Créer un compte sur dashboard.mux.com. L'offre gratuite ne fait pas de direct réel, mais Mux propose des **directs d'essai**
   gratuits (filigrane, coupés après 5 minutes).
2. Settings → Access Tokens : nouveau jeton avec **Mux Video** et **System** (lecture et écriture).
3. Dans Vercel (Production), ajouter `MUX_TOKEN_ID`, `MUX_TOKEN_SECRET` et, pour l'essai, `MUX_TEST_MODE` = `1`, puis redéployer.
4. Pour de vrais directs : passer à « Pay as you go » chez Mux, supprimer `MUX_TEST_MODE`, redéployer.

Ces valeurs ne se mettent jamais dans Git ni dans une conversation. Non essayé avec un vrai compte : les échanges avec le service sont
testés avec une imitation.

## Sécurité et limites
- L'adresse de la vidéo n'est envoyée qu'aux détenteurs d'un billet en ligne et à l'équipe ; un billet = un écran à la fois.
- Le lien YouTube ou Zoom n'est jamais affiché : lecteur YouTube couvert (ni « Partager », ni logo, ni clic droit), boutons EVENT509 ;
  dans l'application, Zoom s'ouvre dans une fenêtre intégrée où la copie est bloquée. Cela gêne la copie sans la rendre impossible :
  un navigateur d'ordinateur permet toujours de retrouver une adresse, et le bouton « Rejoindre » Zoom du site ouvre un onglet où elle se voit.
- Seule la régie intégrée donne un lien qui expire (Zoom sait diffuser vers elle en RTMP : aucun lien Zoom n'est alors donné aux acheteurs).
- Zoom ne garantit pas son client web sur téléphone : à essayer sur un vrai appareil avant un événement.
- Présence, chat et réactions passent par des requêtes régulières (3 à 10 s) : à surveiller au-delà de quelques centaines de spectateurs.
- Les sessions et dates récurrentes d'un événement partagent le même direct.

## Filmer depuis le site (studio navigateur) : LiveKit
Un navigateur ne sait pas envoyer de RTMP. Chemin : caméra du téléphone → salon LiveKit → envoi RTMP vers Mux → spectateurs
(lecture Mux, mêmes droits qu'avant). Les spectateurs ne se connectent jamais à LiveKit. Volontairement absents : appels, réunions,
invités sur scène, enregistrement chez LiveKit. Dans l'application, l'écran « Filmer avec ce téléphone » envoie directement à Mux.

Activation : régie Mux d'abord, puis créer un projet sur cloud.livekit.io et ajouter dans Vercel (Production) `LIVEKIT_URL`,
`LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`, puis redéployer. Offre gratuite : 60 minutes d'envoi par mois, bloquée au-delà
(vérifier les tarifs actuels). Serveur LiveKit sur VPS : changer les variables et ajouter son adresse `wss://` à la règle
`connect-src` de `/direct/` dans `vercel.json`. Non essayé avec un vrai compte.

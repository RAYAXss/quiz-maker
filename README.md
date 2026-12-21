# Quiz_

Quiz en direct : l'animateur projette l'écran de jeu, les joueurs rejoignent depuis leur téléphone avec un **QR code**, un **lien** (`/j/123456`) ou un **code à 6 chiffres**. Un tableau de bord suit les joueurs et les statistiques en temps réel.

## Qui a accès à quoi

| | Compte ? | Accès |
| --- | --- | --- |
| **Joueurs** | Aucun : gratuit, sans inscription | Un pseudo suffit, via le QR code, le lien `/j/123456` ou le code saisi sur la page d'accueil. |
| **Animateur** | Un mot de passe unique (`ADMIN_PASSWORD`) | `/admin` : créer et modifier les quiz, lancer une partie, suivre les joueurs, consulter les résultats. |

Il n'y a pas de comptes individuels : toutes les personnes qui connaissent le mot de passe animateur partagent le même espace. La session reste ouverte 12 h sur l'appareil, et changer `ADMIN_PASSWORD` déconnecte tout le monde.

## Configuration

Hébergement sur Vercel, données dans Upstash Redis. Variables attendues :

| Variable | Rôle | Obligatoire |
| --- | --- | --- |
| `ADMIN_PASSWORD` | Mot de passe de l'espace animateur. Sans elle, l'espace animateur reste fermé. | Oui |
| `KV_REST_API_URL` / `KV_REST_API_TOKEN` | Base Upstash Redis, ajoutées par l'intégration Upstash de Vercel | Oui (ou la paire ci-dessous) |
| `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN` | Même chose, pour une base créée sur console.upstash.com | — |
| `SESSION_SECRET` | Clé de signature des sessions animateur | Non (dérivée du mot de passe) |

## Fonctionnalités

**Animateur**
- Éditeur de quiz : 2 à 4 réponses par question, temps de 5 à 120 s **ou illimité**, questions jusqu'à 300 caractères et réponses jusqu'à 120.
- **Image de contexte** par question (photo, carte, schéma…) : affichée en **image de fond plein écran** derrière la question et les réponses, sur l'écran projeté comme sur les téléphones. Un dégradé sombre et des encadrés derrière le texte gardent la question lisible quelle que soit l'image. Les photos sont redimensionnées et compressées dans le navigateur avant l'envoi (une photo de 5 Mo pèse en général entre 50 et 300 Ko), 450 Ko maximum.
- **Textes longs** : sur l'écran projeté, la taille du texte s'adapte pour que chaque réponse tienne dans sa case ; sur téléphone, les réponses longues passent en liste pleine largeur.
- Écran de jeu : salle d'attente avec code géant et QR code, question avec chrono, correction avec la répartition des votes, classement, podium. On avance avec un bouton ou la barre d'espace. Un clic sur un pseudo retire le joueur.
- La question se ferme quand le temps est écoulé ou quand l'animateur affiche la correction. Elle ne se ferme pas toute seule quand tout le monde a répondu, pour laisser les joueurs changer d'avis : le compteur passe en vert « tout le monde a répondu ».
- **Temps illimité** : en choisissant « Illimité » pour une question, elle reste ouverte tant que l'animateur ne clique pas sur « Afficher la correction » (utile pour une session de sensibilisation où l'on prend le temps d'échanger après chaque question). Les points ne dépendent alors plus de la vitesse de réponse.
- **Classement après chaque question, ou seulement à la fin** : option par quiz dans l'éditeur. Désactivée, seul le podium final s'affiche, sans classement intermédiaire entre les questions.
- À la correction, les mauvaises réponses restent lisibles (fond sombre, bordure de couleur) au lieu de disparaître, pour pouvoir expliquer pourquoi elles sont fausses.

**Tableau de bord**
- En direct : joueurs en ligne, parties en cours, pic de connexions, réponses reçues, scores par joueur.
- Historique et rapport par partie : précision, taux de réponse, temps moyen, question la plus difficile, détail question par question, **export CSV** (Excel).

**Joueur**
- Pseudo, réponses sur le téléphone, résultat et rang après chaque question.
- La réponse choisie est clairement mise en avant (contour blanc, coche, les autres s'estompent) et une ligne confirme « Réponse B enregistrée ».
- En fin de partie, le téléphone affiche « Session terminée · Merci d'avoir participé » avec le classement et le score final, puis arrête d'interroger le serveur (aucune consommation Upstash après la fin).
- On peut changer de réponse autant de fois qu'on veut tant que la question est ouverte : pas besoin de valider, seule la dernière réponse envoyée compte.
- Recharger la page ou perdre le réseau ne fait pas perdre sa place.

**Score** : 1000 points pour une bonne réponse instantanée, 500 au dernier moment.

## Technique

Sur Vercel, le code tourne dans des fonctions serverless qui ne gardent rien en mémoire entre deux requêtes : les quiz, les images, les parties en cours et les résultats sont donc dans Redis, et le « temps réel » passe par des requêtes courtes, environ une par seconde et par écran.

```
api/index.js     point d'entrée Vercel (fonction serverless)
app.js           API Express, sans état : tout passe par Upstash
lib/kv.js        client Upstash Redis (API REST, sans dépendance)
lib/games.js     parties en direct : joueurs, réponses, transitions verrouillées
lib/game.js      règles pures : score, statistiques
lib/store.js     quiz, images et résultats
public/          pages (HTML/CSS/JS sans build), servies par le CDN de Vercel
vercel.json      URLs des pages, fonction API, en-têtes de cache
test/            npm test (avec un faux Redis en mémoire), non déployé
```

## Consommation Redis (Upstash)

Les téléphones interrogent le serveur environ une fois par seconde, mais une requête « rien de neuf » ne coûte qu'**une** commande Redis. Le détail n'est relu que lorsque la partie avance (question, correction, fin). La présence est confirmée toutes les 5 s.

Mesuré avec 100 joueurs simulés sur une partie complète : environ **235 commandes/s** dans la phase la plus chargée (avant optimisation : 880/s), 0 erreur, 100 % des réponses enregistrées.

| Partie de 10 minutes | Commandes Redis (environ) | Plan gratuit (500 000/mois) | Paiement à l'usage (0,20 $ / 100 000) |
| --- | --- | --- | --- |
| 30 joueurs | 40 000 | ~12 parties par mois | ~0,08 $ |
| 100 joueurs | 140 000 | ~3 parties par mois | ~0,28 $ |
| 150 joueurs | 210 000 | ~2 parties par mois | ~0,42 $ |

**Images** : chaque image est servie avec un cache CDN d'un an (son adresse change si on la remplace). Redis n'est donc lu qu'une fois par région du CDN, et pas une fois par téléphone. Une image retirée d'un quiz est supprimée au bout de 6 h.

Ces chiffres sont des ordres de grandeur, extrapolés à partir de la mesure à 100 joueurs. Au-delà du plan gratuit, il suffit d'activer le paiement à l'usage chez Upstash pour que tout continue de fonctionner.

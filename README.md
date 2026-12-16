# Quiz_

Quiz en direct : l'animateur projette l'écran de jeu, les joueurs rejoignent depuis leur téléphone avec un **QR code**, un **lien** (`/j/123456`) ou un **code à 6 chiffres**. Un tableau de bord suit les joueurs et les statistiques en temps réel.

## Qui a accès à quoi

| | Compte ? | Accès |
| --- | --- | --- |
| **Joueurs** | Aucun : gratuit, sans inscription | Un pseudo suffit, via le QR code, le lien `/j/123456` ou le code saisi sur la page d'accueil. |
| **Animateur** | Un mot de passe unique (`ADMIN_PASSWORD`) | `/admin` : créer et modifier les quiz, lancer une partie, suivre les joueurs, consulter les résultats. |

Il n'y a pas de comptes individuels : toutes les personnes qui connaissent le mot de passe animateur partagent le même espace. La session reste ouverte 12 h sur l'appareil, et changer `ADMIN_PASSWORD` déconnecte tout le monde.

## Déployer sur Vercel, pas à pas

Comptez une dizaine de minutes. Il faut un compte GitHub (où se trouve ce dépôt) et un compte Vercel ; le plan gratuit *Hobby* suffit.

### 1. Importer le projet

1. Connectez-vous sur [vercel.com](https://vercel.com) avec votre compte GitHub.
2. Cliquez sur **Add New… → Project**.
3. Dans la liste, trouvez ce dépôt et cliquez sur **Import**. S'il n'apparaît pas, cliquez sur *Adjust GitHub App Permissions* et autorisez Vercel à lire ce dépôt.
4. Sur l'écran de configuration, **ne changez rien** : *Framework Preset* sur *Other*, pas de commande de build. Le fichier `vercel.json` s'occupe de tout.
5. Dépliez **Environment Variables** et ajoutez :
   - `ADMIN_PASSWORD` : le mot de passe de l'espace animateur. Choisissez-en un long, il protège la création des quiz.
6. Cliquez sur **Deploy**. Le premier déploiement prend moins d'une minute.

À ce stade, le site s'ouvre mais affiche « base de données non configurée » : c'est normal, on la branche à l'étape suivante.

### 2. Brancher la base de données (Upstash Redis)

1. Dans le projet Vercel, ouvrez l'onglet **Storage**.
2. Cliquez sur **Create Database**, choisissez **Upstash** puis **Redis** (dans la *Marketplace*), et validez.
3. Choisissez une région proche de vos joueurs (par exemple *Paris* ou *Frankfurt* pour la France) et le plan **Free**.
4. À l'étape **Connect Project**, sélectionnez ce projet et cochez les environnements *Production* et *Preview*.

Vercel ajoute alors tout seul les variables `KV_REST_API_URL` et `KV_REST_API_TOKEN` (visibles dans *Settings → Environment Variables*). Vous n'avez rien à copier.

> Vous avez déjà une base sur [console.upstash.com](https://console.upstash.com) ? Copiez plutôt son *REST URL* et son *REST Token* dans les variables `UPSTASH_REDIS_REST_URL` et `UPSTASH_REDIS_REST_TOKEN`.

### 3. Redéployer

Les variables ne sont lues qu'au déploiement : onglet **Deployments**, menu **⋯** du dernier déploiement, **Redeploy**.

### 4. Vérifier

1. Ouvrez `https://votre-projet.vercel.app/api/health` : la réponse doit contenir `"storage":"upstash"`.
2. Ouvrez `https://votre-projet.vercel.app/admin` et connectez-vous avec `ADMIN_PASSWORD`. Un quiz d'exemple est déjà prêt.
3. Cliquez sur **Lancer** à côté d'un quiz, projetez l'écran, et scannez le QR code avec un téléphone. Le QR code utilise automatiquement le domaine du site, sans configuration.

### Ensuite

- **Mises à jour** : chaque `git push` sur la branche principale redéploie le site automatiquement.
- **Nom de domaine** : *Settings → Domains* pour utiliser votre propre adresse ; le QR code suit.
- **Changer le mot de passe** : modifiez `ADMIN_PASSWORD`, puis redéployez.
- **En cas de souci** : onglet **Logs** du projet. « Base de données non configurée » : les variables Redis manquent ou le site n'a pas été redéployé. « Redis a répondu 4xx » : jeton invalide ou quota Upstash atteint (voir plus bas).

> Pourquoi Redis ? Sur Vercel, le code tourne dans des fonctions serverless qui ne gardent rien en mémoire entre deux requêtes et n'ont pas de disque. Les quiz, les images, les parties en cours et les résultats sont donc stockés dans Redis, et le « temps réel » passe par des requêtes courtes, environ une par seconde et par écran.

## Lancer en local

```bash
npm install
ADMIN_PASSWORD=mon-mot-de-passe npm start
```

- Joueurs : http://localhost:3000
- Animateur : http://localhost:3000/admin

Sans Redis configuré, les données sont gardées en mémoire et sauvegardées dans `data/kv.json`. Pour que des téléphones rejoignent une partie locale, ils doivent être sur le même Wi-Fi : utilisez l'IP de la machine (ex. `http://192.168.1.20:3000`).

| Variable | Rôle | Défaut |
| --- | --- | --- |
| `ADMIN_PASSWORD` | Mot de passe de l'espace animateur | `admin` (un avertissement s'affiche) |
| `KV_REST_API_URL` / `KV_REST_API_TOKEN` | Upstash Redis (ajoutées par l'intégration Vercel) | — |
| `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN` | Même chose, avec les noms Upstash | — |
| `SESSION_SECRET` | Clé de signature des sessions admin | dérivée du mot de passe |
| `PUBLIC_URL` | Domaine forcé dans le QR code | celui de la requête |
| `PORT` | Port du serveur local | `3000` |

## Fonctionnalités

**Animateur**
- Éditeur de quiz : 2 à 4 réponses par question, temps de 5 à 120 s, questions jusqu'à 300 caractères et réponses jusqu'à 120.
- **Image de contexte** par question (photo, carte, schéma…) : affichée en **image de fond plein écran** derrière la question et les réponses, sur l'écran projeté comme sur les téléphones. Un dégradé sombre et des encadrés derrière le texte gardent la question lisible quelle que soit l'image. Les photos sont redimensionnées et compressées dans le navigateur avant l'envoi (une photo de 5 Mo pèse en général entre 50 et 300 Ko), 450 Ko maximum.
- **Textes longs** : sur l'écran projeté, la taille du texte s'adapte pour que chaque réponse tienne dans sa case ; sur téléphone, les réponses longues passent en liste pleine largeur.
- Écran de jeu : salle d'attente avec code géant et QR code, question avec chrono, correction avec la répartition des votes, classement, podium. On avance avec un bouton ou la barre d'espace. Un clic sur un pseudo retire le joueur.
- La question se ferme d'elle-même quand tous les joueurs en ligne ont répondu, ou quand le temps est écoulé.

**Tableau de bord**
- En direct : joueurs en ligne, parties en cours, pic de connexions, réponses reçues, scores par joueur.
- Historique et rapport par partie : précision, taux de réponse, temps moyen, question la plus difficile, détail question par question, **export CSV** (Excel).

**Joueur**
- Pseudo, réponses sur le téléphone, résultat et rang après chaque question.
- Recharger la page ou perdre le réseau ne fait pas perdre sa place.

**Score** : 1000 points pour une bonne réponse instantanée, 500 au dernier moment.

## Technique

```
api/index.js     point d'entrée Vercel (fonction serverless)
app.js           API Express, sans état : tout passe par le stockage
server.js        serveur local (API + pages)
lib/kv.js        stockage : Upstash Redis (REST) ou mémoire locale
lib/games.js     parties en direct : joueurs, réponses, transitions verrouillées
lib/game.js      règles pures : score, statistiques
lib/store.js     quiz, images et résultats
public/          pages (HTML/CSS/JS sans build)
routes.json      URLs des pages, reprises dans vercel.json
test/            npm test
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

# Quiz_

Quiz en direct : l'animateur projette l'écran de jeu, les joueurs rejoignent depuis leur téléphone avec un **QR code**, un **lien** (`/j/123456`) ou un **code à 6 chiffres**. Un tableau de bord suit les joueurs et les statistiques en temps réel.

## Déployer sur Vercel

1. **Importer le dépôt** : sur [vercel.com/new](https://vercel.com/new), choisissez ce dépôt. Aucun réglage de build n'est nécessaire, `vercel.json` s'en charge.
2. **Ajouter la base de données** : dans le projet, ouvrez *Storage → Create Database → Upstash (Redis)*, puis connectez-la au projet. Les variables `KV_REST_API_URL` et `KV_REST_API_TOKEN` sont ajoutées automatiquement. Le plan gratuit suffit pour démarrer.
3. **Définir le mot de passe animateur** : dans *Settings → Environment Variables*, ajoutez `ADMIN_PASSWORD`.
4. **Redéployer** : onglet *Deployments → Redeploy*, pour que les variables soient prises en compte.

Ouvrez ensuite `https://votre-projet.vercel.app/admin`. Le QR code utilise automatiquement le domaine du site, sans aucune configuration.

> Pourquoi Redis ? Sur Vercel, le code tourne dans des fonctions serverless qui ne gardent rien en mémoire entre deux requêtes et n'ont pas de disque. Les quiz, les parties en cours et les résultats sont donc stockés dans Redis, et le « temps réel » passe par des requêtes courtes, environ une par seconde et par écran. Sans base connectée, l'application affiche un message expliquant quoi faire.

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
- Éditeur de quiz : 2 à 4 réponses par question, temps de 5 à 120 s.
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
lib/store.js     quiz et résultats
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

Ces chiffres sont des ordres de grandeur, extrapolés à partir de la mesure à 100 joueurs. Au-delà du plan gratuit, il suffit d'activer le paiement à l'usage chez Upstash pour que tout continue de fonctionner.

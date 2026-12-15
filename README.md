# Quiz!

Quiz en direct : l'animateur projette l'écran de jeu, les joueurs rejoignent depuis leur téléphone avec un **QR code**, un **lien** (`/j/123456`) ou un **code à 6 chiffres**.

## Démarrer

```bash
npm install
ADMIN_PASSWORD=mon-mot-de-passe npm start
```

- Joueurs : http://localhost:3000
- Animateur : http://localhost:3000/admin

Un quiz d'exemple est créé au premier lancement.

| Variable | Rôle | Défaut |
| --- | --- | --- |
| `ADMIN_PASSWORD` | Mot de passe de l'espace animateur | `admin` (à changer !) |
| `PORT` | Port HTTP | `3000` |
| `PUBLIC_URL` | URL publique utilisée dans le QR code (ex. `https://quiz.mondomaine.fr`) | déduite de la requête |
| `DATA_DIR` | Dossier des quiz et résultats (JSON) | `./data` |

> Pour que les téléphones rejoignent, le serveur doit être accessible depuis leur réseau : même Wi-Fi (utilisez l'IP de la machine, ex. `http://192.168.1.20:3000`) ou hébergement public. Pensez à définir `PUBLIC_URL` pour que le QR code pointe au bon endroit.

## Fonctionnement

**Animateur**
- Crée et modifie des quiz : 2 à 4 réponses par question, temps de 5 à 120 s.
- Lance une partie. L'écran de jeu affiche le code, le QR code et les joueurs qui arrivent. Un clic sur un pseudo retire le joueur.
- Pilote la partie (bouton ou barre d'espace) : question → correction avec la répartition des réponses → classement → podium.

**Tableau de bord (en temps réel)**
- Joueurs connectés, parties en cours, nombre total de parties et de participants, taux moyen de bonnes réponses.
- Pour chaque partie en cours : connectés/inscrits, pic de connexions, avancement, réponses reçues, liste des joueurs avec leur score.
- Historique des parties, avec un rapport détaillé par partie : précision, taux de réponse, temps moyen, question la plus difficile, répartition des réponses par question, tableau des joueurs, **export CSV** (compatible Excel).

**Joueur**
- Choisit un pseudo et répond sur son téléphone. Voit immédiatement s'il a juste, ses points et son rang.
- S'il recharge la page ou perd le réseau, il reprend automatiquement sa place.

**Score** : 1000 points pour une bonne réponse instantanée, 500 au dernier moment. La question se ferme d'elle-même dès que tous les joueurs ont répondu.

## Technique

Node.js, Express et Socket.IO. Le front est en HTML/CSS/JS sans framework ni étape de build. Les données sont stockées dans des fichiers JSON (`data/`). Les parties en cours vivent en mémoire : un redémarrage les interrompt, mais les quiz et les résultats sont conservés.

```
server.js        routes HTTP, auth animateur, temps réel
lib/game.js      logique de partie (états, score, statistiques)
lib/store.js     stockage JSON et validation des quiz
public/          pages joueur, animateur, tableau de bord, éditeur, rapport
test/            tests (npm test)
```

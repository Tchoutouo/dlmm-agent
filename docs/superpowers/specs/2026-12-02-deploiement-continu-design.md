# Déploiement continu `test` → `master` — Design

- **Date** : 2026-12-02
- **Statut** : validé le 2026-12-02
- **Périmètre** : dépôt `Tchoutouo/dlmm-agent` (public) et VPS `77.216.174.139`

## 1. Intention

Arrêter les déploiements manuels (rsync + `docker compose up --build`) et rendre la mise
en ligne sûre et automatique :

- `dev` (et toute autre branche) : travail local, **aucun déploiement**.
- push sur `test` : tests puis déploiement automatique sur la **préproduction**
  `https://dlmm-test.yvaltt.com`.
- merge dans `master` : tests puis déploiement automatique en **production**
  `https://dlmm.yvaltt.com`.

Pourquoi deux environnements : l'agent est en paper trading aujourd'hui, mais le passage
au capital réel est prévu. Ce jour-là, rien ne doit atteindre la production sans être
passé par la préproduction.

## 2. Objectifs, non-objectifs, anti-objectifs

**Objectifs**
- Un `git push` sur `test` ou `master` suffit : tests → construction → mise en ligne →
  vérification, sans intervention.
- Les tests (agent, dashboard, ML) **bloquent** le déploiement s'ils échouent.
- La production reçoit **exactement l'image testée** en préproduction quand le contenu
  est identique.
- Un déploiement raté **revient automatiquement** à la version précédente : la
  production n'est jamais laissée cassée.
- Les secrets (`agent.env`, `DASHBOARD_PASSWORD`) **restent sur le VPS**, jamais dans
  GitHub.

**Non-objectifs**
- Passage en trading réel : les deux environnements restent en paper trading /
  `DRY_RUN`. Le pipeline ne modifie jamais les fichiers `.env`.
- Registre d'images, Kubernetes, plusieurs serveurs.
- Environnements éphémères par branche ou par pull request.
- Règles de protection de branche sur GitHub (pourront être ajoutées plus tard).

**Anti-objectifs** (échec même si « ça marche »)
- Du code non testé atteint la production.
- GitHub, un fork ou une fuite de la clé de déploiement donne un shell sur le VPS ou
  l'accès aux `.env`.
- La préproduction et la production se marchent dessus (même journal SQLite, mêmes
  conteneurs, même volume ML).
- Un dashboard mis en ligne **sans mot de passe**.

## 3. Existant et contraintes

- **Dépôt** : public, branche par défaut `master` (`e273921`), branche de travail `dev`
  (`7cd9b56`, 3 commits de stratégie en avance sur `master`). Pas de branche `test`,
  pas de CI.
- **Tests** : `npm run typecheck`, `npm test` (vitest, 207 tests hors ligne), tests
  Python `ml/tests` (pytest), build Next.js du dashboard.
- **VPS** : Ubuntu 24.04, Docker + Compose, Caddy (`/opt/caddy`, réseau Docker `web`),
  ufw, SSH par clé uniquement, fail2ban. DNS wildcard `*.yvaltt.com` → VPS.
- **Prod actuelle** (déployée à la main depuis `dev@7cd9b56`) : `/opt/dlmm-agent`,
  projet Compose `dlmm-agent`, conteneurs `dlmm-agent`, `dlmm-dashboard`, `dlmm-ml`,
  Dockerfiles intégrés au `docker-compose.yml` du VPS, journal dans
  `/opt/dlmm-agent/data`, secrets dans `agent.env` et `dashboard.env` (root, 600).
- **Dépôt public** : un runner GitHub auto-hébergé sur le VPS est exclu (un fork pourrait
  y faire exécuter du code).

## 4. Approches envisagées

| | Approche | Pour | Contre |
|---|---|---|---|
| **A (retenue)** | GitHub lance les tests puis appelle le VPS en SSH avec une clé limitée au script de déploiement ; le VPS construit les images | Peu de pièces, secrets sur le VPS, image testée réutilisée en prod | La construction utilise le CPU du VPS (~3 min) |
| B | GitHub construit et publie les images sur GHCR, le VPS les télécharge | Le VPS ne compile rien | Registre et identifiants en plus, images publiques par défaut |
| C | Le VPS interroge GitHub chaque minute et redéploie | Aucune clé chez GitHub | Jusqu'à 1 min de délai, ne sait pas si les tests sont passés |

Choix de l'utilisateur : **A**.

## 5. Conception

### 5.1 Flux

```
 dev (local) ──merge/PR──▶ test ──PR──▶ master
                            │             │
                 GitHub Actions : tests   GitHub Actions : tests
                            │             │
                 ssh deploy test <sha>    ssh deploy prod <sha>
                            ▼             ▼
                 dlmm-test.yvaltt.com     dlmm.yvaltt.com
```

### 5.2 Côté GitHub — `.github/workflows/ci-deploy.yml`

- **Déclencheurs** : `push` sur toutes les branches, `pull_request`, et
  `workflow_dispatch` (bouton « Run workflow » pour redéployer sans commit).
- **Job `tests`** (toujours) : Node 22 → `npm ci`, `npm run typecheck`, `npm test` ;
  `dashboard/` → `npm ci`, `npm run build` ; Python 3.12 → `pip install -r
  ml/requirements.txt`, `pytest ml/tests`.
- **Job `deploy`** : seulement sur `push`/`workflow_dispatch` de `test` ou `master`,
  `needs: tests`. Il utilise un environnement GitHub (`test` ou `production`), ce qui
  donne l'historique et l'URL de chaque déploiement. La concurrence est groupée par
  branche, sans annuler un déploiement en cours (le plus récent attend). Étape unique :
  `ssh root@VPS "deploy <test|prod> <sha complet>"`.
- **Secrets GitHub** (seuls secrets côté GitHub) : `VPS_SSH_KEY` (clé privée dédiée),
  `VPS_KNOWN_HOSTS` (empreinte du VPS), `VPS_HOST`.
- Les `pull_request` (y compris de forks) ne lancent que les tests : jamais de
  déploiement, aucun secret exposé.

### 5.3 Côté VPS — arborescence

```
/opt/dlmm-agent/
├── bin/deploy.sh          # script appelé par la clé GitHub (hors dépôt, propriété root)
├── src.git/               # clone nu du dépôt public (fetch HTTPS, sans identifiants)
├── releases/<tree>/       # code exporté d'un commit (git archive), un dossier par contenu
├── test/                  # environnement préproduction
│   ├── agent.env  dashboard.env  data/journal.db  current  previous
└── prod/                  # environnement production
    ├── agent.env  dashboard.env  data/journal.db  current  previous
```

`current` et `previous` contiennent l'identifiant de release (`<tree>`) actif et
précédent.

### 5.4 Fichiers de déploiement versionnés dans le dépôt — `deploy/`

- `deploy/Dockerfile.agent`, `deploy/Dockerfile.dashboard`, `deploy/Dockerfile.ml` :
  repris des Dockerfiles intégrés actuels.
- `deploy/docker-compose.yml`, paramétré par variables :
  - `DLMM_ENV` (`test`/`prod`) → projet `dlmm-${DLMM_ENV}`, conteneurs
    `dlmm-${DLMM_ENV}-agent|dashboard|ml` ;
  - `IMAGE_TAG` → images `dlmm-agent:<tag>`, `dlmm-dashboard:<tag>`, `dlmm-ml:<tag>`,
    partagées entre les environnements ;
  - `ENV_DIR` → `env_file` et volume `data` de l'environnement.
- Le reste du comportement est identique à la prod actuelle : agent
  `tsx src/paper.ts --loop`, `ML_ENABLED=true`, réseau `internal` privé pour le ML,
  dashboard sur le réseau `web`, utilisateur non root, `restart: unless-stopped`.
- `deploy/vps/deploy.sh` : copie de référence du script installé dans
  `/opt/dlmm-agent/bin/`. Le script actif n'est **pas** mis à jour automatiquement
  depuis le dépôt : c'est la frontière de sécurité.

Avoir l'infra dans le dépôt permet qu'un changement de Dockerfile ou de compose passe
lui aussi par `test` avant `master`.

### 5.5 Le script `deploy.sh <env> <sha>`

1. **Valider** : `env` ∈ {`test`, `prod`}, `sha` = 40 caractères hexadécimaux.
   Rien d'autre n'est accepté.
2. **Verrou** global (`flock`) : un seul déploiement à la fois.
3. **Récupérer** : `git fetch` de `test` et `master` dans `src.git`. Vérifier que `sha`
   est bien dans l'historique de la branche attendue (`test` pour test, `master` pour
   prod). Une clé volée ne peut donc que redéployer un commit déjà poussé sur la bonne
   branche.
4. **Identifier le contenu** : `tree = git rev-parse <sha>^{tree}` (12 premiers
   caractères). Un merge `test` → `master` au contenu identique a le même `tree` même
   si le SHA diffère : la prod réutilise alors les images testées.
5. **Exporter** `releases/<tree>/` si absent (`git archive`).
6. **Construire** les images `:<tree>` seulement si elles n'existent pas encore. Si la
   construction échoue, on s'arrête : l'ancienne version tourne toujours.
7. **Basculer** : `previous ← current`, puis `docker compose -p dlmm-<env> up -d` depuis
   `releases/<tree>/deploy/` avec `IMAGE_TAG=<tree>`.
8. **Vérifier** (délai max ~3 min) :
   - ML : conteneur `healthy` ;
   - dashboard : une requête interne sur `/` doit renvoyer **401**. Une réponse 200 ou
     403 signifie que le mot de passe n'est pas actif, et compte comme un **échec** ;
   - agent : conteneur toujours `running`, 0 redémarrage, au moins 90 s après le démarrage.
9. **Revenir en arrière** si une vérification échoue : relancer la release `previous`
   (avec son propre compose), la revérifier, puis sortir en erreur pour que le job
   GitHub échoue. S'il n'y a pas de `previous` (premier déploiement), sortir en erreur.
10. **Nettoyer** : garder les images et releases utilisées par `current`/`previous` de
    chaque environnement, supprimer les autres.

Toute la sortie du script s'affiche dans les logs GitHub. Il ne doit donc jamais
afficher le contenu des `.env` (ni `docker compose config`, ni `env`).

### 5.6 Les deux environnements

| | Préproduction (`test`) | Production (`master`) |
|---|---|---|
| URL | `https://dlmm-test.yvaltt.com` | `https://dlmm.yvaltt.com` |
| Projet / conteneurs | `dlmm-test` / `dlmm-test-*` | `dlmm-prod` / `dlmm-prod-*` |
| Journal | `/opt/dlmm-agent/test/data` (**démarre vide**) | `/opt/dlmm-agent/prod/data` (journal actuel conservé) |
| `agent.env` | copie de celui de la prod au départ, modifiable séparément | `agent.env` actuel |
| Mot de passe dashboard | propre à la préproduction | actuel (inchangé) |
| Volume ML | `dlmm-test_ml_models` | `dlmm-prod_ml_models` |

Caddy : ajout de `dlmm-test.yvaltt.com → dlmm-test-dashboard:3000`, et
`dlmm.yvaltt.com` pointe vers `dlmm-prod-dashboard:3000`. Le sous-domaine est
`dlmm-test` plutôt que `test.dlmm` pour rester couvert par le wildcard DNS à un niveau.

### 5.7 Sécurité de la clé de déploiement

- Clé ed25519 **dédiée**, générée pour l'occasion. La clé privée va uniquement dans le
  secret GitHub `VPS_SSH_KEY`, puis la copie locale est supprimée.
- Dans `/root/.ssh/authorized_keys` :
  `command="/opt/dlmm-agent/bin/deploy.sh",restrict ssh-ed25519 …`. La clé ne peut
  lancer que le script, qui lit ses arguments dans `SSH_ORIGINAL_COMMAND` et les valide
  (étape 1). Pas de shell, pas de redirection de ports, pas de PTY.
- `VPS_KNOWN_HOSTS` fixe l'empreinte du VPS : pas de confiance aveugle à la première
  connexion.

### 5.8 Migration de la prod actuelle

1. Préparer `/opt/dlmm-agent/{bin,src.git,releases,test,prod}`, installer `deploy.sh`.
2. Déplacer `data/`, `agent.env` et `dashboard.env` actuels vers `prod/`. Créer `test/`
   (copie d'`agent.env`, nouveau `dashboard.env`, `data/` vide).
3. Ajouter les fichiers `deploy/` et le workflow au dépôt.
4. Pousser d'abord sur `test` : la préproduction se déploie et construit les images de
   ce contenu. Ensuite seulement, arrêter l'ancien projet `dlmm-agent`, basculer Caddy
   vers `dlmm-prod-dashboard` et déployer `master`. Comme le contenu est identique, la
   prod réutilise les images déjà construites (**coupure d'environ 30 s**).
5. Supprimer l'ancien `/opt/dlmm-agent/{app,docker-compose.yml}`, les anciennes images
   et l'ancien volume ML une fois la nouvelle prod vérifiée.

### 5.9 Initialisation des branches

- `master` est en retard de 3 commits sur ce qui tourne en prod (`dev@7cd9b56`).
  **Si `master` est déployé tel quel, la prod recule.** Il faut d'abord fusionner
  `dev` → `master` (voir question ouverte).
- Créer `test` à partir de `dev` (même contenu).
- Ajouter `deploy/`, le workflow et ce document sur `dev`, puis les faire suivre vers
  `test` (premier déploiement de préproduction) puis vers `master` (premier déploiement
  de production via le pipeline).

### 5.10 Au quotidien

```bash
# travail local
git checkout dev && … && git push           # tests seulement
# mise en préproduction
git checkout test && git merge dev && git push   # → dlmm-test.yvaltt.com
# mise en production : PR test → master sur GitHub, puis merge   # → dlmm.yvaltt.com
```

Modifier la configuration (`agent.env`, mot de passe) reste une opération manuelle sur
le VPS : le pipeline ne touche jamais ces fichiers.

## 6. Décisions prises par Claude (à vérifier)

- Préproduction sur `dlmm-test.yvaltt.com`, avec journal vide et mot de passe distinct.
- Les tests tournent sur toutes les branches et pull requests, mais seuls `test` et
  `master` déploient.
- Pas d'approbation manuelle en production : le merge de la PR vers `master` est
  l'approbation.
- Clé de déploiement sur `root` avec commande forcée, plutôt qu'un utilisateur
  `deploy` dans le groupe `docker` (équivalent root de toute façon).
- Le script actif reste hors dépôt (frontière de sécurité). Il n'en existe qu'une copie
  de référence dans `deploy/vps/`.
- Identification des images par **tree hash** plutôt que par SHA de commit, pour
  réutiliser les images entre `test` et `master`.
- Chaque redémarrage de l'agent déclenche un tick immédiat (comportement de
  `paper.ts --loop`). Des déploiements fréquents ajoutent donc des ticks hors cadence
  horaire. C'est accepté en paper trading.

## 7. Laissé au builder

- Commandes exactes des vérifications de santé et délais d'attente.
- Nombre de releases conservées au-delà de `current`/`previous`.
- Allègement des images (multi-stage, sans toolchain à l'exécution).
- Mise en cache npm/pip dans GitHub Actions.

## 8. Décision sur la question ouverte

- **Fusionner `dev` → `master` avant la migration** (PR + merge) : **oui**, validé par
  l'utilisateur. La production démarre ainsi sur le code qui tourne déjà.

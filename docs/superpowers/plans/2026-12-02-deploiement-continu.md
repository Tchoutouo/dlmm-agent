# Déploiement continu `test` → `master` — Plan de mise en œuvre

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal :** Un push sur `test` déploie automatiquement la préproduction (`dlmm-test.yvaltt.com`), un merge dans `master` déploie la production (`dlmm.yvaltt.com`), toujours après les tests et avec retour arrière automatique.

**Architecture :** GitHub Actions lance les tests, puis appelle le VPS en SSH avec une clé à commande forcée (`deploy.sh`). Le VPS récupère le commit, construit les images taguées par tree hash (réutilisées d'un environnement à l'autre), bascule le projet Compose de l'environnement, vérifie la santé et revient en arrière en cas d'échec.

**Tech Stack :** GitHub Actions, Bash (+ `flock`, `git`), Docker Compose v2, Caddy, Node 22, Python 3.12.

**Spec :** `docs/superpowers/specs/2026-12-02-deploiement-continu-design.md`

## Global Constraints

- Branches : `test` → env `test` (projet `dlmm-test`), `master` → env `prod` (projet `dlmm-prod`). Aucune autre branche ne déploie.
- URLs : `https://dlmm-test.yvaltt.com`, `https://dlmm.yvaltt.com`.
- VPS : `root@77.216.174.139`, racine `/opt/dlmm-agent/` (`bin/`, `src.git/`, `releases/<tag>/`, `test/`, `prod/`).
- Images : `dlmm-agent:<tag>`, `dlmm-dashboard:<tag>`, `dlmm-ml:<tag>`, avec `<tag>` = 12 premiers caractères du tree hash du commit.
- Conteneurs : `dlmm-<env>-agent`, `dlmm-<env>-dashboard`, `dlmm-<env>-ml`.
- Santé : ML `healthy` ; dashboard `/` = **401** exactement ; agent `running`, 0 redémarrage, ≥ 90 s. Délai max 180 s.
- Secrets GitHub (les seuls) : `VPS_SSH_KEY`, `VPS_KNOWN_HOSTS`, `VPS_HOST`. Les `.env` ne quittent jamais le VPS et ne sont jamais affichés (pas de `docker compose config`, pas de `env`).
- Clé de déploiement : `command="/opt/dlmm-agent/bin/deploy.sh",restrict` dans `/root/.ssh/authorized_keys`.
- Agent en paper trading uniquement (`tsx src/paper.ts --loop`, `ML_ENABLED=true`). Le pipeline ne modifie jamais `agent.env` ni `dashboard.env`.
- Ne jamais lire ni afficher le contenu de `.env`, `agent.env`, `dashboard.env`.

## Review Focus

1. **Deux déploiements simultanés** (push `test` puis `master` coup sur coup) : le second attend le verrou, puis les deux réussissent. Testé en Task 7, étape 5.
2. **Redéploiement du même commit** (« Run workflow ») : pas de reconstruction, et `previous` n'est **pas** écrasé par la version courante. Sinon, on perdrait la cible du retour arrière. Testé en Task 2 (`should_rotate`) et en Task 7, étape 6.
3. **Fuite de secret dans les logs GitHub** : aucune ligne `DASHBOARD_PASSWORD`, `SOLANA_RPC_URL` ni `WALLET` dans les logs d'un déploiement. Testé en Task 7, étape 7.
4. **Commit d'une autre branche** envoyé à l'environnement (clé volée, erreur) : refusé avant tout fetch d'image ou build. Testé en Task 6, étape 8.
5. **Accumulation d'images sur le disque** : après plusieurs déploiements, seules les images des tags `current`/`previous` des deux environnements restent. Testé en Task 9, étape 3.

---

### Task 1 : Base de départ — tests verts et `master` à jour

**Files :**
- Add : `docs/superpowers/specs/2026-12-02-deploiement-continu-design.md`, `docs/superpowers/plans/2026-12-02-deploiement-continu.md` (déjà écrits)

- [ ] **Step 1 : Vérifier que la suite actuelle passe (référence pour la CI)**

Run (sur `dev`) : `npm ci && npm run typecheck && npm test`, puis `(cd dashboard && npm ci && npm run build)`, puis `(cd ml && python3 -m venv <scratchpad>/mlvenv && <scratchpad>/mlvenv/bin/pip install -q -r requirements.txt && <scratchpad>/mlvenv/bin/python -m pytest -q)`
Expected : typecheck sans erreur, vitest tout vert, build Next « Compiled successfully », pytest tout vert. Si un test échoue, s'arrêter et le signaler à l'utilisateur : la CI bloquerait tous les déploiements.

- [ ] **Step 2 : Commit des documents sur `dev`**

```bash
git add docs/superpowers/specs/2026-12-02-deploiement-continu-design.md docs/superpowers/plans/2026-12-02-deploiement-continu.md
git commit -m "docs: design et plan du déploiement continu test → master"
git push origin dev
```

- [ ] **Step 3 : PR `dev` → `master` et merge (validé par l'utilisateur)**

Run : `gh pr create --base master --head dev --title "Mise à niveau de master avant le déploiement continu" --body "…"` puis `gh pr merge --merge`
Expected : `git ls-remote origin master` pointe sur un commit de merge dont le tree contient `src/analytics/poolChoice.ts` (commit `7cd9b56` inclus).

---

### Task 2 : Fonctions pures du déploiement (`lib.sh`) et leurs tests

**Files :**
- Create : `deploy/vps/lib.sh`
- Test : `deploy/vps/tests/test_lib.sh`

**Interfaces :**
- Produces (toutes en Bash, sourcées) :
  - `parse_request "<cmd>"` → stdout `"<env> <sha>"`, retour 0 ; retour 1 si `<cmd>` ne correspond pas exactement à `^deploy (test|prod) [0-9a-f]{40}$`
  - `branch_for_env <env>` → stdout `test` (env `test`) ou `master` (env `prod`) ; retour 1 sinon
  - `tag_for_tree <tree40>` → stdout les 12 premiers caractères ; retour 1 si pas 40 caractères hexadécimaux
  - `should_rotate <current> <new>` → retour 0 si `<current>` est non vide et différent de `<new>`, sinon 1
  - `dashboard_ok <http_code>` → retour 0 seulement pour `401`
  - `agent_ok <state> <restart_count> <uptime_s>` → retour 0 si `state=running`, `restart_count=0` et `uptime_s ≥ 90`

- [ ] **Step 1 : Écrire les tests qui échouent**

`deploy/vps/tests/test_lib.sh` : mini-harnais sans dépendance (`ok`/`ko` qui comptent les échecs, sortie `exit 1` s'il y en a), qui source `../lib.sh` relativement au script. Cas obligatoires :

```bash
S=0123456789abcdef0123456789abcdef01234567
expect_out "$(parse_request "deploy test $S")" "test $S"
expect_out "$(parse_request "deploy prod $S")" "prod $S"
expect_fail parse_request "deploy staging $S"
expect_fail parse_request "deploy test ${S:0:39}"
expect_fail parse_request "deploy test ${S^^}"            # majuscules refusées
expect_fail parse_request "deploy test $S; rm -rf /"
expect_fail parse_request "deploy test $S extra"
expect_fail parse_request ""
expect_out "$(branch_for_env test)" "test"
expect_out "$(branch_for_env prod)" "master"
expect_fail branch_for_env master
expect_out "$(tag_for_tree $S)" "0123456789ab"
expect_fail tag_for_tree "abc"
expect_ok   should_rotate "aaaaaaaaaaaa" "bbbbbbbbbbbb"
expect_fail should_rotate "bbbbbbbbbbbb" "bbbbbbbbbbbb"   # même version : ne pas écraser previous
expect_fail should_rotate "" "bbbbbbbbbbbb"               # premier déploiement
expect_ok   dashboard_ok 401
expect_fail dashboard_ok 200                              # mot de passe absent
expect_fail dashboard_ok 403
expect_fail dashboard_ok 502
expect_ok   agent_ok running 0 90
expect_fail agent_ok running 0 89
expect_fail agent_ok running 1 300
expect_fail agent_ok restarting 0 300
expect_fail agent_ok exited 0 300
```

- [ ] **Step 2 : Vérifier qu'ils échouent**

Run : `bash deploy/vps/tests/test_lib.sh`
Expected : échec (`lib.sh` introuvable ou fonctions non définies).

- [ ] **Step 3 : Implémenter `deploy/vps/lib.sh`**

Aucun effet de bord (ni `set -e` global, ni `exit`) : uniquement des définitions de fonctions. Validation par `[[ … =~ … ]]`.

- [ ] **Step 4 : Vérifier que les tests passent et que shellcheck est propre**

Run : `bash deploy/vps/tests/test_lib.sh && docker run --rm -v "$PWD:/mnt" -w /mnt koalaman/shellcheck:stable deploy/vps/lib.sh deploy/vps/tests/test_lib.sh`
Expected : `OK : 25 tests` (ou plus), shellcheck sans sortie.

- [ ] **Step 5 : Commit**

```bash
git add deploy/vps/lib.sh deploy/vps/tests/test_lib.sh
git commit -m "feat(deploy): fonctions pures de validation et de santé du déploiement"
```

---

### Task 3 : Script de déploiement `deploy.sh`

**Files :**
- Create : `deploy/vps/deploy.sh` (copie de référence ; la version active est installée dans `/opt/dlmm-agent/bin/` en Task 6)

**Interfaces :**
- Consumes : toutes les fonctions de `lib.sh` (Task 2), sourcé depuis `$(dirname "$0")/lib.sh`.
- Produces : commande `deploy.sh`. Arguments lus dans `SSH_ORIGINAL_COMMAND`, ou à défaut `"deploy $1 $2"` (usage manuel par root). Code de sortie 0 = déployé et en bonne santé, ≠ 0 = refusé ou échec (avec retour arrière tenté). Fichiers `/opt/dlmm-agent/<env>/current` et `previous` (un tag par fichier).

- [ ] **Step 1 : Implémenter le flux, dans cet ordre exact (spec §5.5)**

1. `set -euo pipefail` ; `ROOT=/opt/dlmm-agent` ; `parse_request` sinon message « requête refusée » et `exit 2`.
2. `exec 9>"$ROOT/deploy.lock"` ; si `flock -n 9` échoue, afficher « attente du verrou… » puis `flock 9`.
3. `git -C "$ROOT/src.git" fetch --prune origin '+refs/heads/test:refs/heads/test' '+refs/heads/master:refs/heads/master'`, puis `git merge-base --is-ancestor "$sha" "refs/heads/$(branch_for_env "$env")"`, sinon « commit absent de la branche » et `exit 3`.
4. `tag=$(tag_for_tree "$(git rev-parse "$sha^{tree}")")`. Si `releases/$tag` est absent : `mkdir` + `git archive "$sha" | tar -x -C releases/$tag`.
5. Fonction `compose <tag> <args…>` = `DLMM_ENV=$env IMAGE_TAG=<tag> ENV_DIR=$ROOT/$env docker compose -p "dlmm-$env" -f "$ROOT/releases/<tag>/deploy/docker-compose.yml" <args…>`.
6. Si une des 3 images `:<tag>` manque, alors `compose "$tag" build`. Si la construction échoue : `exit 4`, l'ancienne version reste en place.
7. `cur=$(cat "$ROOT/$env/current" 2>/dev/null || true)` ; `compose "$tag" up -d --remove-orphans`.
8. Fonction `wait_healthy <env>` (≤ 180 s, sondage toutes les 5 s) :
   - ML : `docker inspect -f '{{.State.Health.Status}}' dlmm-<env>-ml` doit valoir `healthy` ;
   - code HTTP du dashboard : `docker exec caddy wget -q -S -O /dev/null http://dlmm-<env>-dashboard:3000/ 2>&1 | awk '/HTTP\//{c=$2} END{print c}'`, validé par `dashboard_ok` ;
   - agent : état, `RestartCount` et `StartedAt` → uptime, validés par `agent_ok`.
   Elle affiche la raison du dernier échec.
9. Si la santé est OK : `should_rotate "$cur" "$tag"` → écrire `$cur` dans `previous`. Écrire `$tag` dans `current`. **Nettoyer** : les tags à garder sont le contenu non vide de `$ROOT/{test,prod}/{current,previous}`. Pour tout autre tag, supprimer `releases/<tag>` et les images `dlmm-{agent,dashboard,ml}:<tag>`, puis lancer `docker image prune -f`. Enfin `exit 0`.
10. Sinon : si `$cur` est non vide, alors `compose "$cur" up -d --remove-orphans` puis `wait_healthy`. Afficher « RETOUR ARRIÈRE vers $cur (ok|échec) » et `exit 5`.
11. Ne jamais appeler `docker compose config`, `env` ni `set -x`.

- [ ] **Step 2 : Lint**

Run : `docker run --rm -v "$PWD:/mnt" -w /mnt koalaman/shellcheck:stable deploy/vps/deploy.sh`
Expected : aucune sortie.

- [ ] **Step 3 : Commit**

```bash
git add deploy/vps/deploy.sh
git commit -m "feat(deploy): script de déploiement avec verrou, vérification de branche et retour arrière"
```

(Le comportement réel est vérifié sur le VPS en Tasks 6 et 7.)

---

### Task 4 : Images et Compose versionnés

**Files :**
- Create : `deploy/Dockerfile.agent`, `deploy/Dockerfile.dashboard`, `deploy/Dockerfile.ml`, `deploy/docker-compose.yml`, `.dockerignore`

**Interfaces :**
- Produces : `deploy/docker-compose.yml`, qui lit `DLMM_ENV`, `IMAGE_TAG` et `ENV_DIR` (obligatoires, syntaxe `${VAR:?}`). Services `agent`, `dashboard`, `ml`. Le contexte de build est la racine du dépôt (`context: ..`) pour les 3 images.

- [ ] **Step 1 : Dockerfiles**

Reprendre à l'identique les Dockerfiles intégrés de `/opt/dlmm-agent/docker-compose.yml` sur le VPS. Seuls les `COPY` changent, puisque le contexte devient la racine : `COPY dashboard/package*.json ./`, `COPY dashboard/ .`, `COPY ml/requirements.txt .`, `COPY ml/app ./app`. `.dockerignore` exclut `node_modules`, `**/node_modules`, `**/.next`, `.git`, `data`, `.env`, `**/.env.local`, `ml/.venv`, `**/__pycache__`.

- [ ] **Step 2 : `deploy/docker-compose.yml`**

Même contenu fonctionnel que la prod actuelle, avec ces paramètres :
- `name: dlmm-${DLMM_ENV:?}` ;
- `image: dlmm-<service>:${IMAGE_TAG:?}` ;
- `container_name: dlmm-${DLMM_ENV}-<service>` ;
- `env_file: ${ENV_DIR:?}/agent.env` pour l'agent, `${ENV_DIR}/dashboard.env` pour le dashboard ;
- volume `${ENV_DIR}/data:/app/data` pour l'agent et le dashboard ;
- agent : `ML_SERVICE_URL: http://ml:8000`, `ML_ENABLED: "true"`, `JOURNAL_DB_PATH: /app/data/journal.db`, réseaux `default` + `internal` ;
- dashboard : `DLMM_DB_PATH: /app/data/journal.db`, réseau `web` (externe) ;
- ml : `MODELS_DIR: /models`, volume nommé `ml_models`, réseau `internal` (`internal: true`), healthcheck Python identique à l'actuel.

- [ ] **Step 3 : Valider la syntaxe**

Run : `mkdir -p /tmp/envck && touch /tmp/envck/agent.env /tmp/envck/dashboard.env && DLMM_ENV=ck IMAGE_TAG=x ENV_DIR=/tmp/envck docker compose -f deploy/docker-compose.yml config --quiet && echo OK`
Expected : `OK`. Puis, sans `IMAGE_TAG`, la même commande doit échouer avec un message mentionnant `IMAGE_TAG`.

- [ ] **Step 4 : Commit**

```bash
git add deploy/Dockerfile.agent deploy/Dockerfile.dashboard deploy/Dockerfile.ml deploy/docker-compose.yml .dockerignore
git commit -m "feat(deploy): Dockerfiles et compose paramétrés par environnement"
```

---

### Task 5 : Workflow GitHub et guide d'exploitation

**Files :**
- Create : `.github/workflows/ci-deploy.yml`, `deploy/README.md`

**Interfaces :**
- Consumes : `deploy/vps/tests/test_lib.sh` (Task 2) ; la commande SSH `deploy <env> <sha>` (Task 3).
- Produces : job `tests` (toujours) et job `deploy` (push/dispatch sur `test` ou `master`, `needs: tests`).

- [ ] **Step 1 : Écrire le workflow**

- `on` : `push` (toutes branches), `pull_request`, `workflow_dispatch`. `permissions: contents: read`.
- `tests` (`ubuntu-24.04`) :
  - `actions/setup-node` 22, cache npm sur les deux lockfiles ;
  - `npm ci`, `npm run typecheck`, `npm test` ;
  - dans `dashboard/` : `npm ci` et `npm run build` ;
  - `actions/setup-python` 3.12, puis dans `ml/` : `pip install -r requirements.txt` et `python -m pytest -q` ;
  - `shellcheck deploy/vps/*.sh deploy/vps/tests/*.sh` et `bash deploy/vps/tests/test_lib.sh`.
- `deploy` :
  - condition : `if: github.event_name != 'pull_request' && (github.ref == 'refs/heads/test' || github.ref == 'refs/heads/master')` ;
  - `environment` : `production` (URL `https://dlmm.yvaltt.com`) pour `master`, `test` (URL `https://dlmm-test.yvaltt.com`) pour `test` ;
  - `concurrency: { group: deploy-${{ github.ref_name }}, cancel-in-progress: false }`, `timeout-minutes: 30` ;
  - étapes : écrire `VPS_SSH_KEY` dans `~/.ssh/deploy_key` (600) et `VPS_KNOWN_HOSTS` dans `~/.ssh/known_hosts`, puis `ssh -i ~/.ssh/deploy_key -o IdentitiesOnly=yes -o BatchMode=yes root@${{ secrets.VPS_HOST }} "deploy <prod|test> ${{ github.sha }}"`.

- [ ] **Step 2 : `deploy/README.md`** (court)

Flux des branches (spec §5.10), redéploiement via « Run workflow », retour arrière manuel (`ssh root@VPS '/opt/dlmm-agent/bin/deploy.sh <env> <sha>'` avec un SHA plus ancien de la branche), mise à jour de `deploy.sh` sur le VPS (recopier `lib.sh` et `deploy.sh` dans `/opt/dlmm-agent/bin/`), modification d'un `.env` (manuelle, sur le VPS).

- [ ] **Step 3 : Lint du workflow**

Run : `docker run --rm -v "$PWD:/repo" -w /repo rhysd/actionlint:latest -color`
Expected : aucune erreur.

- [ ] **Step 4 : Commit, push sur `dev`, vérifier la CI**

```bash
git add .github/workflows/ci-deploy.yml deploy/README.md
git commit -m "ci: tests sur toutes les branches, déploiement test → préprod et master → prod"
git push origin dev
```
Run : `gh run watch --exit-status $(gh run list --branch dev --limit 1 --json databaseId -q '.[0].databaseId')`
Expected : job `tests` réussi, job `deploy` « skipped ».

---

### Task 6 : Préparation du VPS (sans toucher la prod en service)

**Files :** aucun dans le dépôt (opérations sur le VPS et dans les secrets GitHub)

- [ ] **Step 1 : Arborescence et clone**

Run (VPS) : `mkdir -p /opt/dlmm-agent/{bin,releases,test/data,prod} && git clone --bare https://github.com/Tchoutouo/dlmm-agent.git /opt/dlmm-agent/src.git`
Expected : `git -C /opt/dlmm-agent/src.git branch` liste `dev` et `master`.

- [ ] **Step 2 : Installer le script** — copier `deploy/vps/lib.sh` et `deploy/vps/deploy.sh` dans `/opt/dlmm-agent/bin/` (root:root, 755 pour `deploy.sh`, 644 pour `lib.sh`).

- [ ] **Step 3 : Fichiers de la prod** — **copier** (ne pas déplacer, la prod actuelle tourne encore) `/opt/dlmm-agent/agent.env` et `dashboard.env` vers `/opt/dlmm-agent/prod/` (root, 600).

- [ ] **Step 4 : Fichiers de la préprod** — copier `prod/agent.env` vers `test/agent.env` (600). Créer `test/dashboard.env` avec un nouveau `DASHBOARD_PASSWORD` (24 caractères alphanumériques, même méthode que l'actuel). `chown -R 1000:1000 /opt/dlmm-agent/test/data`.

- [ ] **Step 5 : Caddy** — ajouter `dlmm-test.yvaltt.com { reverse_proxy dlmm-test-dashboard:3000 }`, puis `caddy validate` et `caddy reload`. Expected : certificat obtenu pour `dlmm-test.yvaltt.com`. La page renvoie 502 tant que la préprod n'existe pas, c'est normal.

- [ ] **Step 6 : Clé de déploiement**

En local, dans le scratchpad : `ssh-keygen -t ed25519 -N "" -C github-actions-deploy -f <scratchpad>/deploy_key`. Sur le VPS, ajouter dans `/root/.ssh/authorized_keys` : `command="/opt/dlmm-agent/bin/deploy.sh",restrict <contenu de deploy_key.pub>`.

- [ ] **Step 7 : La clé n'ouvre pas de shell**

Run : `ssh -i <scratchpad>/deploy_key -o IdentitiesOnly=yes root@77.216.174.139 "id"`, puis la même commande sans argument.
Expected : « requête refusée », code de sortie 2 dans les deux cas, aucun shell.

- [ ] **Step 8 : Refus d'un commit hors branche** (Review Focus 4)

Run : `ssh -i <scratchpad>/deploy_key -o IdentitiesOnly=yes root@77.216.174.139 "deploy prod $(git rev-parse dev)"`, avec `dev` contenant un commit absent de `master` (celui de Task 5).
Expected : « commit absent de la branche », sortie 3, aucun dossier créé dans `releases/`.

- [ ] **Step 9 : Secrets GitHub, puis destruction de la clé locale**

```bash
gh secret set VPS_SSH_KEY < <scratchpad>/deploy_key
ssh-keyscan -t ed25519 77.216.174.139 2>/dev/null | gh secret set VPS_KNOWN_HOSTS
gh secret set VPS_HOST --body 77.216.174.139
shred -u <scratchpad>/deploy_key
```
Expected : `gh secret list` affiche les 3 secrets ; `<scratchpad>/deploy_key` n'existe plus.

---

### Task 7 : Premier déploiement de la préproduction

- [ ] **Step 1 : Créer `test` depuis `dev`** — `git push origin dev:refs/heads/test`

- [ ] **Step 2 : Suivre le run**

Run : `gh run watch --exit-status <id du run sur test>`
Expected : `tests` puis `deploy` réussis. Le log du déploiement montre la construction, puis la santé OK.

- [ ] **Step 3 : Vérifier depuis l'extérieur**

Run : `curl -s -o /dev/null -w "%{http_code}" https://dlmm-test.yvaltt.com/` → `401`. Avec le mot de passe de `test/dashboard.env` → `200`. Sur le VPS, `docker logs dlmm-test-agent` contient « Tick paper ». `cat /opt/dlmm-agent/test/current` = tag de 12 caractères, et `previous` est absent.

- [ ] **Step 4 : Isolation** — `ls -la /opt/dlmm-agent/test/data/journal.db` existe. Le journal de la prod actuelle (`/opt/dlmm-agent/data/journal.db`) n'a pas changé de propriétaire et ses conteneurs tournent toujours (`docker ps`).

- [ ] **Step 5 : Déploiements simultanés** (Review Focus 1)

Les runs d'une même branche sont déjà mis en file par GitHub. On teste donc le verrou directement, comme le feraient un push `test` et un push `master` simultanés. Run (VPS) : `S=$(git -C /opt/dlmm-agent/src.git rev-parse test); (/opt/dlmm-agent/bin/deploy.sh test $S > /tmp/d1.log 2>&1; echo "d1=$?") & (sleep 1; /opt/dlmm-agent/bin/deploy.sh test $S > /tmp/d2.log 2>&1; echo "d2=$?") & wait; grep -l "attente du verrou" /tmp/d1.log /tmp/d2.log; rm -f /tmp/d1.log /tmp/d2.log`
Expected : `d1=0`, `d2=0`, et `/tmp/d2.log` contient « attente du verrou… ».

- [ ] **Step 6 : Même commit, pas de rotation** (Review Focus 2)

Run : `gh workflow run ci-deploy.yml --ref test`, puis attendre la fin du run.
Expected : aucune reconstruction dans les logs (images trouvées), `current` est inchangé et `previous` est toujours absent.

- [ ] **Step 7 : Pas de secret dans les logs** (Review Focus 3)

Run : `gh run view <id> --log | grep -ciE "DASHBOARD_PASSWORD|SOLANA_RPC_URL|WALLET"`
Expected : `0`.

---

### Task 8 : Migration de la production

- [ ] **Step 1 : PR `test` → `master`** — `gh pr create --base master --head test …`, puis `gh pr merge --merge`. Noter le SHA du merge : `M=$(git ls-remote origin master | cut -f1)`.

- [ ] **Step 2 : Bascule** (immédiatement, pendant que la CI teste ; sur le VPS)

```bash
cd /opt/dlmm-agent && docker compose -p dlmm-agent down          # ancienne prod
mkdir -p prod/data && mv data/journal.db* prod/data/ && chown -R 1000:1000 prod/data
sed -i 's/reverse_proxy dlmm-dashboard:3000/reverse_proxy dlmm-prod-dashboard:3000/' /opt/caddy/conf/Caddyfile
docker exec caddy caddy reload --config /etc/caddy/Caddyfile
/opt/dlmm-agent/bin/deploy.sh prod "$M"
```
Expected : `deploy.sh` trouve les images (même tree que `test`, pas de build) et la santé est OK en ~2 min. La prod est de nouveau servie en quelques secondes.

- [ ] **Step 3 : Le run CI de `master` arrive ensuite** — `gh run watch --exit-status <id>`. Expected : succès (même tag, conteneurs inchangés).

- [ ] **Step 4 : Vérifier la prod**

`https://dlmm.yvaltt.com` renvoie `401` sans mot de passe et `200` avec le mot de passe **actuel**. `docker logs dlmm-prod-agent` affiche une NAV cohérente avec l'historique (portefeuille repris, pas une NAV initiale vierge).

- [ ] **Step 5 : Nettoyage de l'ancienne installation**

Supprimer `/opt/dlmm-agent/{app,docker-compose.yml,agent.env,dashboard.env,data}`, les images `dlmm-*:local` et le volume `dlmm-agent_ml_models`, `/opt/caddy/conf/Caddyfile.bak` restant comme sauvegarde. Expected : `docker ps` ne montre que `dlmm-prod-*`, `dlmm-test-*`, `caddy`, `n8n`, `n8n-postgres`.

---

### Task 9 : Retour arrière et nettoyage vérifiés en préproduction

**Files :**
- Modify (temporairement, puis annulé) : `deploy/Dockerfile.agent` sur la branche `test`

- [ ] **Step 1 : Provoquer un échec en préprod**

Sur `test`, commit « test(ci): vérifier le retour arrière » qui remplace le `CMD` de `deploy/Dockerfile.agent` par `["node", "-e", "process.exit(1)"]`. Push.
Expected : le run `deploy` **échoue**. Son log affiche la raison (agent qui redémarre), puis « RETOUR ARRIÈRE vers <tag> (ok) ». `https://dlmm-test.yvaltt.com` répond toujours (401) et `current` n'a pas changé.

- [ ] **Step 2 : Annuler** — `git revert HEAD` sur `test` et push. Expected : déploiement réussi, et images de la version cassée supprimées par le nettoyage.

- [ ] **Step 3 : Disque** (Review Focus 5)

Run (VPS) : `docker images --format '{{.Repository}}:{{.Tag}}' | grep -E '^dlmm-'` et `ls /opt/dlmm-agent/releases`
Expected : seulement les tags présents dans les fichiers `current`/`previous` des deux environnements.

- [ ] **Step 4 : Ramener `dev` au même niveau** — `git checkout dev && git merge --ff-only origin/test` (si possible, sinon `git merge origin/test`) et push. Ainsi `dev`, `test` et `master` ont le même contenu.

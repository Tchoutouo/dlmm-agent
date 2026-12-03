#!/usr/bin/env bash
# deploy.sh — déploie un commit de dlmm-agent sur un environnement du VPS.
#
#   Par GitHub Actions (clé SSH à commande forcée) :
#     ssh root@VPS "deploy <test|prod> <sha de 40 caractères>"
#   À la main, par root :
#     /opt/dlmm-agent/bin/deploy.sh <test|prod> <sha de 40 caractères>
#
# Codes de sortie :
#   0 déployé et en bonne santé
#   2 requête refusée
#   3 commit absent de la branche de l'environnement (ou branche irrécupérable)
#   4 environnement incomplet ou construction impossible (version en place inchangée)
#   5 santé KO après la mise en ligne (retour arrière tenté)
#   6 verrou non obtenu
#
# Ne jamais afficher de secret : pas de `docker compose config`, pas de `env`, pas de `set -x`.
# Copie de référence versionnée : deploy/vps/deploy.sh ; version active : /opt/dlmm-agent/bin/.

set -euo pipefail
umask 022

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source-path=SCRIPTDIR source=lib.sh
source "$HERE/lib.sh"

ROOT=/opt/dlmm-agent
REPO="$ROOT/src.git"
HEALTH_TIMEOUT=180   # secondes
LOCK_TIMEOUT=1500    # secondes (sous le timeout de 30 min du job GitHub)

log() { printf '[deploy %s] %s\n' "$(date -u +%H:%M:%S)" "$*"; }
die() { local code=$1; shift; log "ERREUR : $*"; exit "$code"; }

# --- 1. Requête : la commande SSH forcée prime ; à défaut, les arguments (usage manuel).
#        Refus AVANT tout accès disque.
if [[ -n "${SSH_ORIGINAL_COMMAND+x}" ]]; then
  request=$SSH_ORIGINAL_COMMAND
else
  request="deploy $*"
fi
if ! parsed=$(parse_request "$request"); then
  log "requête refusée (attendu : deploy <test|prod> <sha de 40 caractères hexadécimaux>)"
  exit 2
fi
read -r env sha <<<"$parsed"
branch=$(branch_for_env "$env")
envdir="$ROOT/$env"

# --- 2. Un seul déploiement à la fois (tous environnements confondus).
exec 9>"$ROOT/deploy.lock"
if ! flock -n 9; then
  log "attente du verrou… (un autre déploiement est en cours)"
  flock -w "$LOCK_TIMEOUT" 9 || die 6 "verrou non obtenu après ${LOCK_TIMEOUT} s"
fi

# --- 3. Le commit doit appartenir à la branche de l'environnement (frontière de
#        sécurité : vérifiée avant tout le reste).
log "récupération de la branche $branch"
git -C "$REPO" fetch --quiet --prune origin "+refs/heads/$branch:refs/heads/$branch" \
  || die 3 "récupération de la branche $branch impossible"
git -C "$REPO" merge-base --is-ancestor "$sha" "refs/heads/$branch" 2>/dev/null \
  || die 3 "commit $sha absent de la branche $branch"

for f in agent.env dashboard.env; do
  [[ -f "$envdir/$f" ]] || die 4 "environnement $env incomplet : $envdir/$f manquant"
done
[[ -d "$envdir/data" ]] || die 4 "environnement $env incomplet : $envdir/data manquant"

# --- 4. Release identifiée par le contenu (tree hash) : un merge test → master au
#        contenu identique réutilise les images déjà testées.
tree=$(git -C "$REPO" rev-parse "$sha^{tree}")
tag=$(tag_for_tree "$tree") || die 4 "tree hash inattendu : $tree"
rel="$ROOT/releases/$tag"
if [[ ! -d "$rel" ]]; then
  log "export du code (release $tag)"
  rm -rf "$rel.tmp"
  mkdir -p "$rel.tmp"
  git -C "$REPO" archive "$sha" | tar -x -C "$rel.tmp" || die 4 "export du commit $sha impossible"
  mv "$rel.tmp" "$rel"
fi
[[ -f "$rel/deploy/docker-compose.yml" ]] || die 4 "ce commit ne contient pas deploy/docker-compose.yml"

# --- 5. Compose de l'environnement, pour une release donnée.
compose() {
  local t=$1
  shift
  DLMM_ENV="$env" IMAGE_TAG="$t" ENV_DIR="$envdir" \
    docker compose -p "dlmm-$env" -f "$ROOT/releases/$t/deploy/docker-compose.yml" "$@"
}

images_present() {
  local s
  for s in agent dashboard ml; do
    docker image inspect "dlmm-$s:$1" >/dev/null 2>&1 || return 1
  done
}

# --- 6. Construction, seulement si les images de ce contenu n'existent pas encore.
if images_present "$tag"; then
  log "images $tag déjà construites : réutilisation"
else
  log "construction des images $tag"
  compose "$tag" build || die 4 "échec de la construction — la version en place n'a pas été touchée"
fi

# --- 7. Bascule.
cur=$(cat "$envdir/current" 2>/dev/null || true)
log "mise en ligne : $env ← $tag (commit ${sha:0:7} ; version en place : ${cur:-aucune})"
up_ok=1
compose "$tag" up -d --remove-orphans || up_ok=0

# --- 8. Santé : ML healthy, dashboard en 401 (mot de passe actif), agent stable ≥ 90 s
#        sans redémarrage DEPUIS la bascule (référence mesurée juste après `up`).
restarts_of() { docker inspect -f '{{.RestartCount}}' "dlmm-$env-agent" 2>/dev/null || true; }
base_rc=$(restarts_of)

uptime_of() {
  local started
  started=$(docker inspect -f '{{.State.StartedAt}}' "$1" 2>/dev/null) || return 1
  printf '%s\n' "$(( $(date +%s) - $(date -d "$started" +%s) ))"
}

# wait_healthy <env> <redémarrages de l'agent mesurés à la bascule>
wait_healthy() {
  local e=$1 base=${2-} deadline reason ml code st rc up
  deadline=$(( $(date +%s) + HEALTH_TIMEOUT ))
  while :; do
    reason=""
    ml=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{end}}' "dlmm-$e-ml" 2>/dev/null || true)
    [[ "$ml" == "healthy" ]] || reason="ML : ${ml:-absent}"
    if [[ -z "$reason" ]]; then
      code=$(docker exec caddy wget -q -S -T 5 -O /dev/null "http://dlmm-$e-dashboard:3000/" 2>&1 \
        | http_status_from_wget || true)
      dashboard_ok "$code" || reason="dashboard : HTTP ${code:-sans réponse} (401 attendu : appli en marche ET mot de passe actif)"
    fi
    if [[ -z "$reason" ]]; then
      st=$(docker inspect -f '{{.State.Status}}' "dlmm-$e-agent" 2>/dev/null || true)
      rc=$(restart_delta "$(docker inspect -f '{{.RestartCount}}' "dlmm-$e-agent" 2>/dev/null || true)" "$base" || true)
      up=$(uptime_of "dlmm-$e-agent" || true)
      if [[ "$rc" =~ ^[123456789][0123456789]*$ ]]; then
        log "santé KO — agent : a redémarré $rc fois depuis la bascule"
        return 1
      fi
      agent_ok "$st" "$rc" "$up" || reason="agent : état ${st:-absent}, en marche depuis ${up:-?} s (90 s requis)"
    fi
    if [[ -z "$reason" ]]; then
      log "santé OK"
      return 0
    fi
    if (( $(date +%s) >= deadline )); then
      log "santé KO après ${HEALTH_TIMEOUT} s — $reason"
      return 1
    fi
    sleep 5
  done
}

in_list() {
  local needle=$1 k
  shift
  for k in "$@"; do [[ "$k" == "$needle" ]] && return 0; done
  return 1
}

# Garde les releases et images référencées par current/previous des deux environnements.
cleanup() {
  local keep=() f d t img
  for f in "$ROOT"/{test,prod}/{current,previous}; do
    if [[ -s "$f" ]]; then keep+=("$(<"$f")"); fi
  done
  for d in "$ROOT"/releases/*/; do
    [[ -d "$d" ]] || continue
    t=$(basename "$d")
    if ! in_list "$t" "${keep[@]}"; then
      log "nettoyage : release $t"
      rm -rf "$d"
    fi
  done
  while read -r img; do
    t=${img##*:}
    if ! in_list "$t" "${keep[@]}" && docker image rm "$img" >/dev/null 2>&1; then
      log "nettoyage : image $img"
    fi
  done < <(docker image ls --format '{{.Repository}}:{{.Tag}}' | grep -E '^dlmm-(agent|dashboard|ml):' || true)
  docker image prune -f >/dev/null 2>&1 || true
}

# --- 9. Succès : on enregistre la version et on nettoie.
if (( up_ok )) && wait_healthy "$env" "$base_rc"; then
  if should_rotate "$cur" "$tag"; then
    printf '%s\n' "$cur" >"$envdir/previous"
  fi
  printf '%s\n' "$tag" >"$envdir/current"
  cleanup
  log "déployé : $env = $tag (commit ${sha:0:7})"
  exit 0
fi

# --- 10. Échec : retour à la version qui tournait avant ce déploiement.
log "ÉCHEC de la mise en ligne de $tag sur $env"
if [[ -n "$cur" && "$cur" != "$tag" ]]; then
  log "retour arrière vers $cur…"
  if compose "$cur" up -d --remove-orphans && wait_healthy "$env" "$(restarts_of)"; then
    log "RETOUR ARRIÈRE vers $cur (ok)"
  else
    log "RETOUR ARRIÈRE vers $cur (échec)"
  fi
else
  log "aucune version précédente différente vers laquelle revenir"
fi
exit 5

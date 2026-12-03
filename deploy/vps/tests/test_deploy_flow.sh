#!/usr/bin/env bash
# Tests de bout en bout de deploy.sh, sans Docker, sans réseau et sans /opt/dlmm-agent :
#  - le vrai deploy.sh tourne dans un bac à sable (ROOT = dossier parent de son bin/) ;
#  - Git est réel : un dépôt local sert d'« origin » (branches master, test et autre) ;
#  - `docker` est remplacé par un faux binaire qui garde son état dans des fichiers.
# Chaque commit du dépôt de test contient un fichier BEHAVIOR qui dicte au faux Docker
# le comportement de sa version : ok | crash (l'agent redémarre en boucle) |
# nopass (dashboard sans mot de passe) | buildfail (construction impossible) |
# mlko (service ML unhealthy).
# Usage : bash deploy/vps/tests/test_deploy_flow.sh
#         DEPLOY_SRC=<dossier contenant deploy.sh et lib.sh> pour tester une variante.

set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC="${DEPLOY_SRC:-$(cd "$HERE/.." && pwd)}"
PASS=0
FAIL=0

ok() { PASS=$((PASS + 1)); }
ko() { FAIL=$((FAIL + 1)); printf 'ÉCHEC : %s\n' "$*"; }
expect_eq() { if [[ "$1" == "$2" ]]; then ok; else ko "$3 — attendu «$2», obtenu «$1»"; fi; }
expect_in() { if grep -qF -- "$2" "$1" 2>/dev/null; then ok; else ko "$3 — «$2» absent"; fi; }
expect_not_in() { if grep -qF -- "$2" "$1" 2>/dev/null; then ko "$3 — «$2» présent"; else ok; fi; }

T=$(mktemp -d)
trap 'wait 2>/dev/null; rm -rf "$T"' EXIT
ROOT="$T/root"
STATE="$T/state"
mkdir -p "$ROOT/bin" "$ROOT/releases" "$STATE" "$T/stubs"
for e in test prod; do
  mkdir -p "$ROOT/$e/data"
  touch "$ROOT/$e/agent.env" "$ROOT/$e/dashboard.env"
done
install -m 755 "$SRC/deploy.sh" "$ROOT/bin/deploy.sh"
install -m 644 "$SRC/lib.sh" "$ROOT/bin/lib.sh"
: >"$STATE/images"
: >"$STATE/calls"

# --- Faux Docker (état : $DOCKER_STUB_STATE ; code des releases : $DOCKER_STUB_RELEASES)
cat >"$T/stubs/docker" <<'STUB'
#!/usr/bin/env bash
S=$DOCKER_STUB_STATE
printf '%s\n' "$*" >>"$S/calls"
behavior() { cat "$DOCKER_STUB_RELEASES/$1/BEHAVIOR" 2>/dev/null || echo ok; }
env_of() { local n=${1#dlmm-}; echo "${n%%-*}"; }
case "$1" in
  image)
    case "$2" in
      inspect) grep -qxF "$3" "$S/images" ;;
      ls) cat "$S/images" ;;
      rm)
        t=${3##*:}
        for e in test prod; do
          if [[ "$(cat "$S/running-$e" 2>/dev/null)" == "$t" ]]; then echo "image utilisée" >&2; exit 1; fi
        done
        grep -vxF "$3" "$S/images" >"$S/images.new"
        mv "$S/images.new" "$S/images" ;;
      prune) ;;
    esac ;;
  builder) ;;
  compose)
    shift
    while [[ $# -gt 0 ]]; do
      case "$1" in -p) shift 2 ;; -f) shift 2 ;; *) break ;; esac
    done
    case "$1" in
      build)
        sleep "${DOCKER_STUB_SLOW_BUILD:-0}"
        if [[ "$(behavior "$IMAGE_TAG")" == buildfail ]]; then echo "erreur de build simulée" >&2; exit 1; fi
        for s in agent dashboard ml; do echo "dlmm-$s:$IMAGE_TAG" >>"$S/images"; done ;;
      up)
        sleep "${DOCKER_STUB_SLOW_UP:-0}"
        if [[ "$(cat "$S/running-$DLMM_ENV" 2>/dev/null)" != "$IMAGE_TAG" ]]; then
          echo "$IMAGE_TAG" >"$S/running-$DLMM_ENV"
          echo 0 >"$S/restarts-$DLMM_ENV"
          date -u -d '-120 seconds' +%Y-%m-%dT%H:%M:%S.000000000Z >"$S/started-$DLMM_ENV"
          echo " Container dlmm-$DLMM_ENV-agent Recreated"
        else
          echo " Container dlmm-$DLMM_ENV-agent Running"
        fi ;;
    esac ;;
  inspect)
    e=$(env_of "$4")
    tag=$(cat "$S/running-$e" 2>/dev/null) || exit 1
    case "$3" in
      *Health*) if [[ "$(behavior "$tag")" == mlko ]]; then echo unhealthy; else echo healthy; fi ;;
      *State.Status*) echo running ;;
      *RestartCount*)
        n=$(cat "$S/restarts-$e")
        # version « crash » : l'agent redémarre en boucle, le compteur monte à chaque lecture
        if [[ "$(behavior "$tag")" == crash ]]; then n=$((n + 1)); echo "$n" >"$S/restarts-$e"; fi
        echo "$n" ;;
      *StartedAt*) cat "$S/started-$e" ;;
    esac ;;
  exec)
    case "$2" in
      dlmm-*-dashboard)
        tag=$(cat "$S/running-$(env_of "$2")" 2>/dev/null) || exit 1
        if [[ "$(behavior "$tag")" == nopass ]]; then echo 200; else echo 401; fi ;;
      *) echo "Error: No such container: $2" >&2; exit 1 ;;   # pas de Caddy dans le bac à sable
    esac ;;
  *) echo "faux docker : commande non prévue : $*" >&2; exit 1 ;;
esac
STUB
chmod 755 "$T/stubs/docker"
export DOCKER_STUB_STATE="$STATE" DOCKER_STUB_RELEASES="$ROOT/releases"
export PATH="$T/stubs:$PATH"

# --- Dépôt Git de test : master (v1, v2), test (+ crash, nopass, buildfail, v7, mlko), autre (v6)
W="$T/work"
g() { git -C "$W" -c user.name=test -c user.email=test@example.invalid "$@"; }
git init -q -b master "$W"
mkcommit() {   # mkcommit <comportement> <libellé> → affiche le sha du commit créé
  mkdir -p "$W/deploy"
  printf 'services: {}\n# %s\n' "$2" >"$W/deploy/docker-compose.yml"
  printf '%s\n' "$1" >"$W/BEHAVIOR"
  g add -A && g commit -q -m "$2" && g rev-parse HEAD
}
C1=$(mkcommit ok v1)
C2=$(mkcommit ok v2)
g checkout -q -b test
C3=$(mkcommit crash v3)
C4=$(mkcommit nopass v4)
C5=$(mkcommit buildfail v5)
C7=$(mkcommit ok v7)
C8=$(mkcommit mlko v8)
g checkout -q -b autre "$C1"
C6=$(mkcommit ok v6)
git clone -q --bare "$W" "$T/origin.git"
git clone -q --bare "$T/origin.git" "$ROOT/src.git"
tag_of() { git -C "$W" rev-parse "$1^{tree}" | cut -c1-12; }
T1=$(tag_of "$C1"); T2=$(tag_of "$C2"); T6=$(tag_of "$C6"); T7=$(tag_of "$C7")

RUN=0
deploy() {   # deploy <env> <sha> → sortie dans $OUT, code de sortie dans $RC
  RUN=$((RUN + 1))
  OUT="$T/out-$RUN"
  : >"$STATE/calls"
  env -u SSH_ORIGINAL_COMMAND timeout 60 "$ROOT/bin/deploy.sh" "$1" "$2" >"$OUT" 2>&1
  RC=$?
}
current() { cat "$ROOT/$1/current" 2>/dev/null; }
previous() { cat "$ROOT/$1/previous" 2>/dev/null; }
running() { cat "$STATE/running-$1" 2>/dev/null; }
logfile_of() { find "$ROOT/logs" -name "deploy-*-$1-${2:0:7}-*.log" 2>/dev/null | head -1; }

# 1. Premier déploiement : construction, mise en ligne, santé sans Caddy, nettoyage
deploy test "$C1"
expect_eq "$RC" 0 "1er déploiement : code"
expect_eq "$(current test)" "$T1" "1er déploiement : current"
expect_eq "$(previous test)" "" "1er déploiement : pas de previous"
expect_eq "$(running test)" "$T1" "1er déploiement : version en service"
expect_in "$STATE/calls" "$T1/deploy/docker-compose.yml build" "1er déploiement : construction"
expect_not_in "$STATE/calls" "exec caddy" "1er déploiement : santé indépendante de Caddy"
expect_in "$STATE/calls" "builder prune -f --filter until=168h" "1er déploiement : purge du cache de build"
expect_in "$OUT" "déployé : test = $T1" "1er déploiement : journal suivi par l'appelant"
expect_in "$(logfile_of test "$C1")" "déployé : test = $T1" "1er déploiement : journal sur disque"

# 2. Nouvelle version : rotation current → previous
deploy test "$C2"
expect_eq "$RC" 0 "nouvelle version : code"
expect_eq "$(current test)" "$T2" "nouvelle version : current"
expect_eq "$(previous test)" "$T1" "nouvelle version : previous"

# 3. Même version redéployée alors que l'agent a déjà redémarré 3 fois : succès,
#    sans reconstruction ni rotation
echo 3 >"$STATE/restarts-test"
deploy test "$C2"
expect_eq "$RC" 0 "même version : code"
expect_not_in "$STATE/calls" " build" "même version : pas de reconstruction"
expect_eq "$(previous test)" "$T1" "même version : previous conservé"

# 4. Version dont l'agent plante : retour arrière automatique
deploy test "$C3"
expect_eq "$RC" 5 "agent qui plante : code"
expect_in "$OUT" "RETOUR ARRIÈRE vers $T2 (ok)" "agent qui plante : retour arrière"
expect_eq "$(running test)" "$T2" "agent qui plante : ancienne version en service"
expect_eq "$(current test)" "$T2" "agent qui plante : current inchangé"

# 5. Dashboard sans mot de passe : échec immédiat (pas d'attente de 180 s) et retour arrière
deploy test "$C4"
expect_eq "$RC" 5 "sans mot de passe : code"
expect_in "$OUT" "le mot de passe n'est pas actif" "sans mot de passe : diagnostic"
expect_in "$OUT" "RETOUR ARRIÈRE vers $T2 (ok)" "sans mot de passe : retour arrière"
expect_eq "$(running test)" "$T2" "sans mot de passe : ancienne version en service"

# 6. Construction impossible : la version en place n'est pas touchée
deploy test "$C5"
expect_eq "$RC" 4 "build cassé : code"
expect_not_in "$STATE/calls" " up -d" "build cassé : aucune mise en ligne"
expect_eq "$(running test)" "$T2" "build cassé : version en service"
expect_eq "$(current test)" "$T2" "build cassé : current"

# 7. Commit absent de la branche de l'environnement : refusé avant tout
deploy prod "$C6"
expect_eq "$RC" 3 "hors branche : code"
if [[ -e "$ROOT/releases/$T6" ]]; then ko "hors branche : release exportée"; else ok; fi
expect_eq "$(running prod)" "" "hors branche : rien lancé en prod"

# 8. Mise en production du contenu testé : images réutilisées, versions non référencées nettoyées
deploy prod "$C2"
expect_eq "$RC" 0 "prod : code"
expect_not_in "$STATE/calls" " build" "prod : images de la préprod réutilisées"
expect_eq "$(current prod)" "$T2" "prod : current"
expect_eq "$(sort "$STATE/images" | tr '\n' ' ')" \
  "$(printf '%s\n' "dlmm-agent:$T1" "dlmm-agent:$T2" "dlmm-dashboard:$T1" "dlmm-dashboard:$T2" "dlmm-ml:$T1" "dlmm-ml:$T2" | sort | tr '\n' ' ')" \
  "prod : seules les images référencées restent"
expect_eq "$(find "$ROOT/releases" -mindepth 1 -maxdepth 1 -printf '%f\n' | sort | tr '\n' ' ')" \
  "$(printf '%s\n' "$T1" "$T2" | sort | tr '\n' ' ')" \
  "prod : seules les releases référencées restent"

# 9. Coupure de la connexion pendant le déploiement : il va quand même au bout
DOCKER_STUB_SLOW_BUILD=3 env -u SSH_ORIGINAL_COMMAND "$ROOT/bin/deploy.sh" test "$C7" >"$T/out-hup" 2>&1 &
fg=$!
sleep 1
kill -HUP "$fg" 2>/dev/null
wait "$fg" 2>/dev/null
for _ in $(seq 1 40); do
  grep -qF "déployé : test = $T7" "$(logfile_of test "$C7")" 2>/dev/null && break
  sleep 0.5
done
expect_eq "$(current test)" "$T7" "coupure SSH : déploiement allé au bout"
expect_in "$(logfile_of test "$C7")" "déployé : test = $T7" "coupure SSH : journal complet"

# 10. Deux déploiements simultanés : le verrou les enchaîne, les deux réussissent
DOCKER_STUB_SLOW_UP=2 env -u SSH_ORIGINAL_COMMAND "$ROOT/bin/deploy.sh" test "$C7" >"$T/out-a" 2>&1 &
a=$!
sleep 0.5
DOCKER_STUB_SLOW_UP=2 env -u SSH_ORIGINAL_COMMAND "$ROOT/bin/deploy.sh" test "$C7" >"$T/out-b" 2>&1 &
b=$!
wait "$a"; rca=$?
wait "$b"; rcb=$?
expect_eq "$rca $rcb" "0 0" "verrou : codes"
expect_in "$T/out-b" "attente du verrou" "verrou : le second attend"

# 11. Service ML unhealthy : échec immédiat et retour arrière
deploy test "$C8"
expect_eq "$RC" 5 "ML unhealthy : code"
expect_in "$OUT" "ML : unhealthy" "ML unhealthy : diagnostic"
expect_in "$OUT" "RETOUR ARRIÈRE vers $T7 (ok)" "ML unhealthy : retour arrière"

if (( FAIL > 0 )); then
  printf '%d échec(s) sur %d tests\n' "$FAIL" "$((PASS + FAIL))"
  exit 1
fi
printf 'OK : %d tests\n' "$PASS"

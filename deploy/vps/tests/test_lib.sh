#!/usr/bin/env bash
# Tests des fonctions pures de deploy/vps/lib.sh (sans dépendance : bash seul).
# Usage : bash deploy/vps/tests/test_lib.sh   → "OK : N tests", sortie 0 ; sinon liste des échecs, sortie 1.

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source-path=SCRIPTDIR source=../lib.sh
source "$HERE/../lib.sh"

PASS=0
FAIL=0

ok() { PASS=$((PASS + 1)); }
ko() { FAIL=$((FAIL + 1)); printf 'ÉCHEC : %s\n' "$*"; }

# expect_out <obtenu> <attendu>
expect_out() {
  if [[ "$1" == "$2" ]]; then ok; else ko "attendu «$2», obtenu «$1»"; fi
}
# expect_ok <commande…> : la commande doit réussir (code 0)
expect_ok() {
  if "$@" >/dev/null 2>&1; then ok; else ko "devait réussir : $*"; fi
}
# expect_fail <commande…> : la commande doit échouer (code ≠ 0)
expect_fail() {
  if "$@" >/dev/null 2>&1; then ko "devait échouer : $*"; else ok; fi
}

S=0123456789abcdef0123456789abcdef01234567

# --- parse_request : seule la forme exacte « deploy <test|prod> <sha40> » est acceptée
expect_out "$(parse_request "deploy test $S")" "test $S"
expect_out "$(parse_request "deploy prod $S")" "prod $S"
expect_fail parse_request "deploy staging $S"
expect_fail parse_request "deploy test ${S:0:39}"
expect_fail parse_request "deploy test ${S^^}"            # majuscules refusées
expect_fail parse_request "deploy test $S; rm -rf /"
expect_fail parse_request "deploy test $S extra"
expect_fail parse_request ""
expect_fail parse_request $'deploy test '"$S"$'\nrm -rf /'  # injection par retour à la ligne
expect_fail parse_request " deploy test $S"                # espace en tête
expect_fail parse_request "deploy test ${S}0"              # 41 caractères

# --- branch_for_env : test → test, prod → master, rien d'autre
expect_out "$(branch_for_env test)" "test"
expect_out "$(branch_for_env prod)" "master"
expect_fail branch_for_env master
expect_fail branch_for_env ""

# --- tag_for_tree : 12 premiers caractères d'un tree hash de 40 caractères hexadécimaux minuscules
expect_out "$(tag_for_tree $S)" "0123456789ab"
expect_fail tag_for_tree "abc"
expect_fail tag_for_tree "${S^^}"
expect_fail tag_for_tree ""

# --- should_rotate : on n'écrit previous que si la version change (et qu'il y en avait une)
expect_ok   should_rotate "aaaaaaaaaaaa" "bbbbbbbbbbbb"
expect_fail should_rotate "bbbbbbbbbbbb" "bbbbbbbbbbbb"   # même version : ne pas écraser previous
expect_fail should_rotate "" "bbbbbbbbbbbb"               # premier déploiement

# --- dashboard_ok : seul 401 prouve que l'appli tourne ET que le mot de passe est actif
expect_ok   dashboard_ok 401
expect_fail dashboard_ok 200                              # mot de passe absent
expect_fail dashboard_ok 403                              # DASHBOARD_PASSWORD non défini (accès distant refusé)
expect_fail dashboard_ok 502
expect_fail dashboard_ok ""                               # aucune réponse

# --- agent_ok : en marche, jamais redémarré, depuis au moins 90 s
expect_ok   agent_ok running 0 90
expect_fail agent_ok running 0 89
expect_fail agent_ok running 1 300
expect_fail agent_ok restarting 0 300
expect_fail agent_ok exited 0 300
expect_fail agent_ok running 0 ""                         # docker inspect en échec : valeurs vides
expect_fail agent_ok running "" 300
expect_fail agent_ok "" "" ""

if (( FAIL > 0 )); then
  printf '%d échec(s) sur %d tests\n' "$FAIL" "$((PASS + FAIL))"
  exit 1
fi
printf 'OK : %d tests\n' "$PASS"

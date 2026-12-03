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

# --- restart_delta : redémarrages survenus DEPUIS la bascule (un conteneur non recréé,
#     lors d'un redéploiement du même contenu, garde son historique de redémarrages)
expect_out "$(restart_delta 3 3)" "0"      # conteneur non recréé, ancien plantage : ne compte pas
expect_out "$(restart_delta 4 3)" "1"      # plantage depuis la bascule
expect_out "$(restart_delta 0 0)" "0"
expect_out "$(restart_delta 1 "")" "1"     # référence inconnue (conteneur absent à la mesure) : tout compte
expect_out "$(restart_delta 2 5)" "2"      # conteneur remplacé depuis la mesure : compteur reparti de zéro
expect_fail restart_delta "" 0             # docker inspect en échec
expect_fail restart_delta 1 abc

# --- http_status_from_wget : code HTTP lu dans les en-têtes de `wget -S` (BusyBox),
#     jamais dans sa ligne d'erreur « wget: server returned error: HTTP/1.1 … »
W401=$'  HTTP/1.1 401 Unauthorized\nwget: server returned error: HTTP/1.1 401 Unauthorized'
W200=$'  HTTP/1.1 200 OK\n  Content-Type: text/html; charset=utf-8\n  Content-Length: 30326'
W308_401=$'  HTTP/1.1 308 Permanent Redirect\n  Location: http://x/\n  HTTP/1.1 401 Unauthorized\nwget: server returned error: HTTP/1.1 401 Unauthorized'
W502=$'  HTTP/1.1 502 Bad Gateway\nwget: server returned error: HTTP/1.1 502 Bad Gateway'
WREFUSED="wget: can't connect to remote host (172.20.0.5): Connection refused"
WBADADDR="wget: bad address 'dlmm-test-dashboard:3000'"
expect_out "$(printf '%s\n' "$W401" | http_status_from_wget)" "401"
expect_out "$(printf '%s\n' "$W200" | http_status_from_wget)" "200"
expect_out "$(printf '%s\n' "$W308_401" | http_status_from_wget)" "401"   # dernier statut après redirection
expect_out "$(printf '%s\n' "$W502" | http_status_from_wget)" "502"
expect_out "$(printf '%s\n' "$WREFUSED" | http_status_from_wget)" ""      # pas de réponse HTTP
expect_out "$(printf '%s\n' "$WBADADDR" | http_status_from_wget)" ""
expect_fail http_status_from_wget </dev/null

if (( FAIL > 0 )); then
  printf '%d échec(s) sur %d tests\n' "$FAIL" "$((PASS + FAIL))"
  exit 1
fi
printf 'OK : %d tests\n' "$PASS"

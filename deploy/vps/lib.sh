#!/usr/bin/env bash
# Fonctions pures du déploiement, sourcées par deploy.sh et par tests/test_lib.sh.
# Aucun effet de bord : ni `set -e`, ni `exit`, ni accès disque ou réseau.
#
# Les classes de caractères sont écrites en toutes lettres ([0123456789abcdef])
# plutôt qu'en intervalles ([0-9a-f]) : selon la locale, un intervalle peut
# accepter des majuscules ou d'autres caractères.

HEX40='^[0123456789abcdef]{40}$'
UINT='^[0123456789]+$'

# parse_request "<commande SSH>" → affiche "<env> <sha>" ; échoue si la commande
# n'est pas exactement « deploy <test|prod> <sha de 40 caractères hexadécimaux> ».
parse_request() {
  local re='^deploy (test|prod) ([0123456789abcdef]{40})$'
  [[ "${1-}" =~ $re ]] || return 1
  printf '%s %s\n' "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}"
}

# branch_for_env <env> → branche Git autorisée pour cet environnement.
branch_for_env() {
  case "${1-}" in
    test) printf 'test\n' ;;
    prod) printf 'master\n' ;;
    *) return 1 ;;
  esac
}

# tag_for_tree <tree hash> → tag d'image (12 premiers caractères).
tag_for_tree() {
  [[ "${1-}" =~ $HEX40 ]] || return 1
  printf '%s\n' "${1:0:12}"
}

# should_rotate <tag courant> <nouveau tag> → vrai s'il faut écrire le tag
# courant dans `previous` (il existe et la version change).
should_rotate() {
  [[ -n "${1-}" && "${1-}" != "${2-}" ]]
}

# dashboard_ok <code HTTP> → vrai seulement pour 401 : l'appli répond ET exige
# le mot de passe (200 = exposé sans mot de passe, 403 = DASHBOARD_PASSWORD absent).
dashboard_ok() {
  [[ "${1-}" == "401" ]]
}

# restart_delta <redémarrages actuels> <redémarrages mesurés à la bascule> → nombre de
# redémarrages survenus depuis la bascule. Un conteneur non recréé (même contenu
# redéployé) garde son historique : seuls les redémarrages postérieurs comptent.
# Référence vide → 0 ; compteur actuel inférieur à la référence → conteneur remplacé
# depuis la mesure, son compteur est reparti de zéro.
restart_delta() {
  local now="${1-}" base="${2-}"
  [[ "$now" =~ $UINT ]] || return 1
  [[ -n "$base" ]] || base=0
  [[ "$base" =~ $UINT ]] || return 1
  if (( 10#$now >= 10#$base )); then
    printf '%s\n' "$(( 10#$now - 10#$base ))"
  else
    printf '%s\n' "$(( 10#$now ))"
  fi
}

# http_status_from_wget < sortie de `wget -S` (BusyBox) → affiche le dernier code
# HTTP des lignes d'en-tête (« ␣␣HTTP/1.1 401 Unauthorized »), en ignorant la ligne
# d'erreur « wget: server returned error: HTTP/1.1 … » ; échoue s'il n'y en a aucun.
http_status_from_wget() {
  local line code="" re='^[[:space:]]+HTTP/[0123456789.]+ ([0123456789]{3})'
  while IFS= read -r line || [[ -n "$line" ]]; do
    if [[ "$line" =~ $re ]]; then code=${BASH_REMATCH[1]}; fi
  done
  [[ -n "$code" ]] || return 1
  printf '%s\n' "$code"
}

# agent_ok <état> <nombre de redémarrages> <uptime en secondes> → vrai si
# l'agent tourne, n'a jamais redémarré et tient depuis au moins 90 s.
agent_ok() {
  local state="${1-}" restarts="${2-}" uptime="${3-}"
  [[ "$state" == "running" ]] || return 1
  [[ "$restarts" =~ $UINT && "$uptime" =~ $UINT ]] || return 1
  (( 10#$restarts == 0 && 10#$uptime >= 90 ))
}

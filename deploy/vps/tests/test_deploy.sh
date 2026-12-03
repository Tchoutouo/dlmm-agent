#!/usr/bin/env bash
# Tests de deploy/vps/deploy.sh qui ne demandent ni Docker, ni Git, ni /opt/dlmm-agent :
# toute requête non conforme doit être refusée (code 2) AVANT le moindre accès disque.
# Le script est exécuté directement, comme le fait la commande forcée de la clé GitHub
# (il doit donc être exécutable). Le reste du comportement (verrou, branche, build,
# santé, retour arrière, nettoyage) est couvert par test_deploy_flow.sh.
# Usage : bash deploy/vps/tests/test_deploy.sh

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY="$HERE/../deploy.sh"
S=0123456789abcdef0123456789abcdef01234567
PASS=0
FAIL=0

# expect_refused <description> <valeur de SSH_ORIGINAL_COMMAND ou "UNSET"> [arguments…]
expect_refused() {
  local desc=$1 cmd=$2 out rc
  shift 2
  if [[ "$cmd" == "UNSET" ]]; then
    out=$(env -u SSH_ORIGINAL_COMMAND "$DEPLOY" "$@" 2>&1); rc=$?
  else
    out=$(SSH_ORIGINAL_COMMAND="$cmd" "$DEPLOY" "$@" 2>&1); rc=$?
  fi
  if [[ $rc -eq 2 && "$out" == *"requête refusée"* ]]; then
    PASS=$((PASS + 1))
  else
    FAIL=$((FAIL + 1))
    printf 'ÉCHEC : %s → code %s, sortie : %s\n' "$desc" "$rc" "$out"
  fi
}

expect_refused "commande arbitraire"              "id"
expect_refused "shell interactif (aucune commande)" "UNSET"
expect_refused "commande vide"                    ""
expect_refused "commande chaînée"                 "deploy test $S; rm -rf /"
expect_refused "environnement inconnu"            "deploy staging $S"
expect_refused "sha tronqué"                      "deploy test ${S:0:7}"
expect_refused "retour à la ligne injecté"        $'deploy test '"$S"$'\nid'
expect_refused "arguments en trop (usage manuel)" "UNSET" test "$S" extra
expect_refused "argument piégé (usage manuel)"    "UNSET" test "$S;id"
# La commande SSH prime sur les arguments : une clé forcée ne peut pas être contournée par eux.
expect_refused "SSH_ORIGINAL_COMMAND prioritaire" "id" test "$S"

if (( FAIL > 0 )); then
  printf '%d échec(s) sur %d tests\n' "$FAIL" "$((PASS + FAIL))"
  exit 1
fi
printf 'OK : %d tests\n' "$PASS"

# Déploiement de dlmm-agent

Design : `docs/superpowers/specs/2026-12-02-deploiement-continu-design.md`.

## Branches

| Branche | Effet d'un push | Adresse |
|---|---|---|
| `dev` (et toute autre) | tests uniquement | — |
| `test` | tests → déploiement de la **préproduction** | https://dlmm-test.yvaltt.com |
| `master` | tests → déploiement de la **production** | https://dlmm.yvaltt.com |

```bash
# travail local
git checkout dev && … && git push                  # tests seulement
# mise en préproduction
git checkout test && git merge dev && git push     # → dlmm-test.yvaltt.com
# mise en production : PR test → master sur GitHub, puis merge   # → dlmm.yvaltt.com
```

Si les tests échouent, rien n'est déployé. Si la nouvelle version n'est pas en bonne
santé (ML `healthy`, dashboard en 401, agent stable 90 s sans redémarrage), le VPS revient
tout seul à la version précédente et le job GitHub échoue. Un dashboard qui répond sans
exiger le mot de passe, ou un ML `unhealthy`, fait échouer la mise en ligne tout de suite.

Le déploiement tourne détaché de la connexion SSH : si le job GitHub est coupé (timeout,
réseau), il va quand même au bout sur le VPS. Son journal complet est dans
`/opt/dlmm-agent/logs/` (conservé 30 jours).

## Opérations courantes

- **Redéployer sans commit** : GitHub → Actions → « CI / Déploiement » → *Run workflow*
  sur `test` ou `master`. Le même contenu ne déclenche aucune reconstruction.
- **Revenir à une version précise** (depuis ton PC, avec ta clé SSH habituelle) :
  ```bash
  ssh root@77.216.174.139 '/opt/dlmm-agent/bin/deploy.sh prod <sha complet d'"'"'un commit de master>'
  ```
  (`test` et un commit de `test` pour la préproduction.) Les versions en cours sont dans
  `/opt/dlmm-agent/<test|prod>/current` et `previous`.
- **Changer la configuration** (`agent.env`, mot de passe du dashboard) : à la main sur
  le VPS, dans `/opt/dlmm-agent/<test|prod>/`, puis redéployer. Le pipeline ne touche
  jamais ces fichiers.
- **Mettre à jour le script de déploiement** : il n'est pas mis à jour automatiquement
  (c'est la frontière de sécurité de la clé GitHub). Après modification de `deploy/vps/`
  (`-p` conserve le droit d'exécution de `deploy.sh`) :
  ```bash
  scp -p deploy/vps/lib.sh deploy/vps/deploy.sh root@77.216.174.139:/opt/dlmm-agent/bin/
  ```
- **Voir le dernier déploiement** :
  ```bash
  ssh root@77.216.174.139 'ls -t /opt/dlmm-agent/logs/ | head -1 | xargs -I{} cat /opt/dlmm-agent/logs/{}'
  ```
- **Tests des scripts** (sans Docker ni réseau, lancés aussi par la CI) :
  `bash deploy/vps/tests/test_lib.sh`, `test_deploy.sh` (refus) et `test_deploy_flow.sh`
  (bout en bout : retour arrière, nettoyage, verrou, coupure de connexion…).

## Sur le VPS

```
/opt/dlmm-agent/
├── bin/deploy.sh, bin/lib.sh   # appelés par la clé GitHub (commande forcée)
├── src.git/                    # clone nu du dépôt
├── releases/<tag>/             # code d'un contenu (tag = 12 caractères du tree hash)
├── logs/                       # journal de chaque déploiement (30 jours)
├── test/  agent.env  dashboard.env  data/  current  previous
└── prod/  agent.env  dashboard.env  data/  current  previous
```

Après chaque déploiement réussi, le script supprime les releases et images qui ne sont
plus référencées par `current`/`previous` (des deux environnements), le cache de build
Docker de plus de 7 jours et les journaux de plus de 30 jours.

Codes de sortie de `deploy.sh` : 0 déployé · 2 requête refusée · 3 commit absent de la
branche · 4 environnement incomplet ou build impossible (rien n'a changé) · 5 santé KO
(retour arrière tenté) · 6 verrou non obtenu.

# DLMM Agent

Agent IA de gestion de liquidité **DLMM** (Meteora / Solana) : il repère les pools
intéressantes, évalue le risque, simule ou exécute les positions, et apprend de
ses résultats. Plusieurs agents spécialisés sont orchestrés par LangGraph, avec un
dashboard de supervision Next.js et une couche ML Python optionnelle.

> **Statut** — fonctionnel en **devnet / dry-run / paper trading**. L'exécution
> réelle existe (Agent 3) mais reste derrière plusieurs garde-fous et n'a pas
> encore été validée sur la durée. Rien ne bouge sans action délibérée
> (voir [Sécurité](#sécurité--responsabilité)).

## Vue d'ensemble

```
Scanner (Agent 1, étage 1) → Analyse (Agent 1, étage 2) → Risque (Agent 2, veto)
      → Superviseur humain (optionnel) → Exécution (paper / dry-run / réelle)
      → Journal SQLite → Apprentissage (Agent 5) → Dashboard
```

| Module | Rôle |
|---|---|
| `src/data/meteoraClient.ts` | Liste des pools (`dlmm.datapi.meteora.ag/pools`), normalisation, token de base, mode de fees |
| `src/data/dataApiClient.ts` | OHLCV (découpage automatique en tranches ≤ 4 jours, limite de l'API) |
| `src/data/priceOracle.ts` | Prix USD via Jupiter Price API V3 (stables = 1) |
| `src/analytics/opportunityScanner.ts` | Filtres de sélection + scoring WSM + explications |
| `src/analytics/deepAnalysis.ts` | Volatilité, IL concentré, régime de fees → APR net ajusté du risque |
| `src/analytics/feeApr.ts` | APR de fees, rotation du capital, fees par volume (backtest) |
| `src/analytics/bidAsk.ts` · `positionPlan.ts` | Position bid-ask d'un seul côté (modèle par bins) · choix spot / bid-ask |
| `src/risk/riskAgent.ts` | Verdict auditable : HALT / VETO / APPROVE(_REDUCED) |
| `src/risk/positionSizing.ts` · `hedging.ts` · `dailyLoss.ts` | Plafonds de taille · couverture · perte journalière |
| `src/orchestration/graph.ts` | Graphe LangGraph (boucle, human-in-the-loop) |
| `src/paper/*` | Broker papier, file d'approbations, ticks autonome / supervisé |
| `src/execution/*` | Exécution réelle via le SDK `@meteora-ag/dlmm`, garde-fous, suivi on-chain |
| `src/backtest/*` | Simulateur de position, backtests mono / multi-pools, historique USD du quote |
| `src/learning/*` | Agent 5 : performances, profit factor, calibration, erreurs récurrentes |
| `src/whale/*` | Détection on-chain des gros swaps |
| `src/journal/journal.ts` · `src/portfolio/portfolio.ts` | Journal des décisions · portefeuille du scan (SQLite) |
| `dashboard/` | Dashboard Next.js (même base SQLite) |
| `ml/` | Microservice FastAPI de prédiction de volatilité (optionnel) |

## Installation

```bash
npm install          # Node ≥ 20 ; better-sqlite3 se compile (toolchain C requis)
cp .env.example .env # configuration sûre par défaut : devnet + DRY_RUN=true
npm test             # 352 tests (src/ et test/), hors-ligne
npm run typecheck
```

`npm run setup` fait tout d'un coup (dossier `data/`, `.env` protégé en droits
600, dépendances racine, dashboard et ML). Avec npm 11, les scripts d'installation natifs peuvent demander
une approbation (`npm approve-scripts`) ; les tests vérifient que SQLite fonctionne.

## Commandes

| Commande | Effet | Réseau |
|---|---|---|
| `npm run scan` | Un cycle complet scan → analyse → risque → exécution (dry-run par défaut ; **réelle** si `DRY_RUN=false` et un wallet est configuré) | lecture / écriture |
| `npm run paper` | Un tick de paper trading sur prix réels (`--loop` : toutes les heures, `--supervised` : via le dashboard) | lecture |
| `npm run learn` | Rapport de l'Agent 5 sur le journal | aucun |
| `npm run status` | État du système dans le terminal | aucun |
| `npm run backtest -- <pool>` | Backtest walk-forward d'une pool (~30 jours) | lecture |
| `npm run backtest:multi -- <p1> <p2> …` | Backtest multi-pools, capital partagé | lecture |
| `npm run backtest:sltp [-- <pools>]` | Compare 7 couples stop-loss / take-profit | lecture |
| `npm run backtest:strategy [-- <pools>]` | Compare spot, bid-ask et bid-ask après une chute | lecture |
| `npm run backtest:pools [-- <n>]` | Compare la pool la plus profonde et la pool au bin step adapté (fees / IL / marché) | lecture |
| `npm run backtest:periods [-- <jours> <tokens>]` | Mesure de référence : plusieurs fenêtres de 30 jours, univers de pools, modèle de fees, coûts, durée de détention | lecture (+ RPC mainnet en lecture) |
| `npm run whales -- <pool>` | Gros swaps récents d'une pool | lecture RPC |
| `npm run check` | Soldes du wallet configuré | lecture RPC |
| `npm run devnet:wallet` · `devnet:check` · `devnet:run` | Wallet de test devnet, airdrop, test bout-en-bout | devnet |
| `npm run execute -- open <pool> <usd>` | Ouvre une position réelle (garde-fous) | écriture |
| `npm run live` · `npm run daemon` | Suivi des positions réelles · démon autonome (mark, claim, rebalancing, scan) | écriture |

`./start.sh` lance paper trading + dashboard ensemble (`--supervised`,
`--dashboard-only`, `--agent-only`, `--status`).

## Sélection des pools (Agent 1)

L'Agent 1 travaille en **deux étages** : un filtre rapide sur ~1 000 pools, puis
une analyse approfondie (OHLCV, volatilité, IL) des meilleures candidates.

**Filtres** (réglables dans `.env`, `0` = désactivé) — issus des règles des
traders DLMM et vérifiés sur les données réelles (255 → ~45 pools éligibles) :

| Réglage | Défaut | Règle |
|---|---|---|
| — | — | pool non blacklistée, liquidité ≥ 10 k$, volume 24h ≥ 5 k$ |
| — | — | **les deux tokens vérifiés** (sinon tout memecoin face à SOL/USDC passerait) |
| `MIN_VOLUME_TVL_RATIO` | `1` | volume 24h ≥ TVL, sinon la liquidité génère trop peu de fees |
| `MIN_MARKET_CAP_USD` | `1000000` | market cap du token de base ≥ 1 M$ |
| `MIN_RECENT_VOLUME_RATIO` | `0.5` | volume des 4 dernières heures (×6) ≥ 50 % du volume 24h : écarte les pools qui s'éteignent |
| `EXCLUDE_TOKEN_COPIES` | `true` | même symbole qu'un token à plus grosse market cap → copie écartée |
| `POOL_UNIVERSE` | `all` | `bluechip_sol` : uniquement un token blue chip **coté en SOL** (JUP, cbBTC, WBTC, ETH, ZEC, JLP, LST…) ; alternatives comprises, stables exclues |
| — | — | **une seule pool par token** — puis l'analyse choisit, parmi ses pools, celle dont le bin step couvre la volatilité (voir ci-dessous) |
| `MIN_RANGE_COVERAGE_PCT` | `50` | la position exécutable doit couvrir au moins 50 % du range dicté par la volatilité, sinon VETO |

**Bin step et volatilité.** Une position DLMM est bornée à 69 bins : avec un petit
bin step, elle ne couvre qu'une fraction du mouvement attendu (bin step 2 :
±0,7 %), sort vite du range, et l'IL dépasse alors les fees. Un même token a
souvent plusieurs pools (bin steps 20, 50, 100…) : le scanner les garde comme
**alternatives**, et l'analyse (`chooseCoveredPool`) retient celle qui couvre le
mieux la volatilité du token parmi celles dont l'APR net reste suffisant. Le
contrôle `MIN_RANGE_COVERAGE_PCT` écarte ensuite les positions encore trop
étroites.

**Part réelle des fees.** Une position DLMM ne touche des fees que dans SES bins,
au prorata de sa liquidité face à celle des autres LP de ces bins — pas selon sa
part de la TVL totale. L'analyse lit donc on-chain (RPC mainnet de lecture,
`MAINNET_READ_RPC_URL`) la liquidité des bins proches du prix et en déduit un
**facteur de concentration** : de 0,35 (LP concurrents très concentrés près du
prix) à 13 (liquidité clairsemée), médiane ≈ 2 sur 25 pools mesurées en octobre
2026. Ce facteur, **plafonné à `MAX_FEE_CONCENTRATION` (2)** par prudence,
multiplie l'APR de fees attendu : il pèse sur l'APR net, donc sur le verdict du
risque, et favorise les pools où la concurrence est faible (lecture de la
« liquidity distribution »). Le facteur appliqué est tracé au journal.

**Univers blue chip / SOL.** Avec `POOL_UNIVERSE=bluechip_sol`, l'agent ne
considère que les pools « blue chip / SOL », où le token de base fait partie d'une
**liste de mints** (`src/analytics/poolUniverse.ts`, extensible par
`BLUECHIP_EXTRA_MINTS`). Le symbole ne suffit pas : l'univers Meteora contient un
« BTC-SOL » non vérifié dont le mint finit par `pump`. Le filtre s'applique au
scan, aux pools alternatives du même token, et à la revalidation des
propositions approuvées.

**Score** : moyenne pondérée de trois critères normalisés — rendement (fees/TVL),
soutenabilité (volume/liquidité), profondeur (liquidité en log). Les pools qui
versent leurs fees **en SOL ou en stable** (`collect_fee_mode = OnlyY`) reçoivent un
bonus `QUOTE_FEES_SCORE_BONUS` (0,1) : leurs fees ne perdent pas de valeur avec le
memecoin.

**Analyse** : les frais DLMM sont `f_s = f_b + f_v`, où le frais variable `f_v`
croît avec la volatilité. La volatilité est donc à double tranchant (plus de fees,
mais plus d'IL et de sorties de range) : l'agent classe par **APR net d'IL**, pas
par fee brut. L'IL attendu est celui d'un mouvement de **±1σ sur la durée de
détention** (`PAPER_HOLDING_DAYS`, σ journalier × √h), calculé sur la position
**exécutable** (bornée à 69 bins), puis annualisé sur cette durée. Mesuré en
backtest sur 630 trades, l'IL réalisé vaut 0,9× l'IL ainsi prévu ; l'ancien calcul
(σ d'un jour annualisé sur un horizon fixe de 7 jours) le sous-estimait 7×. Les tokens à volatilité journalière > 100 % ne font pas planter
l'analyse : le scénario de baisse est borné et l'Agent 2 rend un VETO motivé.

## Sécurité & responsabilité

- `DRY_RUN=true` et `NETWORK=devnet` par défaut : aucune transaction réelle.
- Une transaction réelle sur mainnet exige `DRY_RUN=false`, `NETWORK=mainnet-beta`,
  un RPC **réellement** mainnet (vérifié par son hash de genèse) **et**
  `ACKNOWLEDGE_REAL_FUNDS=true` — impossible par accident.
- Le dashboard n'écoute que sur `127.0.0.1` ; l'exposer exige `DASHBOARD_PASSWORD`
  (voir [Dashboard](#dashboard-de-supervision-nextjs)).
- Ordre de validation : **backtest → paper trading → devnet → petits montants**.
- L'IL en liquidité concentrée est **réel et amplifié** ; pour une pool TOKEN/SOL,
  le prix de SOL pèse autant que les fees.
- Utilise un wallet **dédié** avec un capital limité, jamais ton wallet principal,
  et ne committe jamais le `.env`. Il doit être lisible par toi seul
  (`chmod 600 .env`) : sinon l'agent refuse d'y charger la clé pour du capital réel.
- L'humain peut rester dans la boucle (mode supervisé + dashboard).

Aucune métrique ici n'est une garantie de rendement. C'est un outil d'aide à la
décision, pas un conseil financier.

## Agent 2 — Risque (droit de veto)

L'agent de risque a un **droit de veto** sur l'Agent 1. Sa logique, entièrement
auditable (`checks` traçables) :

1. **Disjoncteur drawdown** — si le drawdown ≥ `MAX_DRAWDOWN_PCT`, verdict `HALT` :
   aucune nouvelle entrée, protection du capital.
   **Limite journalière** — si la perte depuis l'ouverture du jour UTC atteint
   `MAX_DAILY_LOSS_PCT` (5 %), `HALT` jusqu'au lendemain : un mauvais jour
   (série de pertes, sur-trading) suspend les entrées sans attendre −15 %.
2. **Checks de veto** — volatilité, APR net minimal, perte de stress, liquidité,
   capital disponible. Un seul échec → `VETO`.
3. **Dimensionnement** — taille = minimum de cinq plafonds indépendants (plafond
   absolu, capital disponible, concentration par pool, part de TVL, budget de
   risque basé sur la perte de stress). Sous le minimum viable → `VETO`.
4. **Verdict** — `APPROVE` (plafond absolu) ou `APPROVE_REDUCED` (bridé par un
   autre plafond), avec taille recommandée et recommandation de couverture.

La **perte de stress** mesure la variation de capital réelle si le prix tombe au
bas du range (pas l'IL vs HODL) — c'est la bonne mesure pour protéger le capital.
La **couverture** calcule la part directionnelle de la position et suggère un short
notionnel ; son exécution viendra avec l'agent d'exécution.

## Valorisation USD et paires TOKEN/SOL

Le stress doit être en USD. Pour une paire TOKEN/USDC, valeur-en-quote ≈ valeur-USD.
Mais pour une paire TOKEN/SOL, la valeur USD de **toute** la position suit le prix
de SOL (`V_usd = (x·p + y)·S`, élasticité 1). Le scénario de stress combine donc :

- le prix du TOKEN qui tombe au bas du range (risque TOKEN/SOL), et
- une chute de SOL/USD de `k·σ` journaliers (risque quote/USD),

supposés corrélés (conservateur). Conséquence : une paire TOKEN/SOL est dimensionnée
plus petit qu'une TOKEN/USDC équivalente, et la couverture signale l'exposition SOL.

Les prix USD viennent de **Jupiter Price API V3** (`src/data/priceOracle.ts`), avec
court-circuit des stablecoins (USDC/USDT = 1). La vol USD du quote est estimée par
défaut (`QUOTE_DAILY_VOL_PCT`) ou calculée depuis une série de référence.

## Orchestration (LangGraph.js)

Les agents sont assemblés en un graphe stateful (`@langchain/langgraph`) :

```
scan → [ analyze → assess → (halt | supervise → execute/skip | skip) ] (boucle) → END
```

- `scan` (Agent 1, étage 1) liste les candidates.
- `analyze` (Agent 1, étage 2) : OHLCV, volatilité, IL, régime de fees.
- `assess` (Agent 2) : verdict de risque. `HALT` coupe toute la boucle (disjoncteur).
- `supervise` : **human-in-the-loop**. En mode `supervised`, le graphe s'interrompt
  (`interrupt`) et attend une décision `{ approved }` ; en mode `autonomous`, il
  applique la politique d'auto-approbation (le risque a déjà filtré).
- `execute` : broker papier, dry-run, ou exécuteur réel (Agent 3) selon le mode et les garde-fous.
- `advance` boucle sur la candidate suivante.

Les dépendances (clients réseau, portefeuille, journal) sont **injectées**
(`OrchestratorDeps`), ce qui rend le graphe testable sans réseau ni SQLite — les
tests couvrent les chemins approve / veto / halt et l'interruption/reprise du
superviseur.

## Agent 5 — Apprentissage & Optimisation

`analyzeJournal(entries)` (fonction pure) transforme l'historique en rapport :

- **Performances** globales et tranchées par régime, pool, verdict (win rate, PnL,
  fees, **profit factor** = gains bruts / pertes brutes).
- **Calibration** : corrélation entre l'APR net *prédit* et le rendement *réalisé*
  annualisé — une faible corrélation signale un modèle à recalibrer.
- **Erreurs récurrentes** : groupes de positions qui perdent systématiquement
  (par régime, couverture, sortie de range, bin step), avec sévérité.
- **Suggestions** concrètes rattachées aux paramètres (`MIN_NET_APR_PCT`,
  `rangeSigma`, couverture, `MAX_POSITION_USD`…).

La « mémoire stratégique » s'incarne dans les agrégats par régime/pool, qui
s'affinent à mesure que les issues s'accumulent. Pour alimenter l'apprentissage,
l'orchestrateur enregistre désormais des **features structurées** sur chaque
décision (régime, volatilité, bin step, forme, APR net prédit, taille).

Le journal reste **fidèle à ce qui s'est réellement passé** :

- `ENTER` = position réellement ouverte (paper ou live) ; une entrée simulée est
  enregistrée `DRY_RUN`, une exécution ratée `FAILED` — ni l'une ni l'autre ne
  compte dans les performances ;
- `hedged` = couverture **exécutée** (aucune ne l'est aujourd'hui) ; la couverture
  recommandée par le risque est gardée à part (`hedgeRecommended`) ;
- le PnL réalisé est calculé de la même façon quel que soit le motif de clôture
  (échéance, TP/SL, rééquilibrage, demande manuelle), fees déjà réclamées comprises.

Lancer : `npm run learn` (lit le journal et affiche le rapport).

## Validation par backtest (avant tout capital)

`runBacktest(pool, candles)` rejoue l'historique en **walk-forward** : à chaque
pas il ré-exécute toute la chaîne (Agent 1 + Agent 2) sur l'état passé, et si
l'entrée est approuvée, `simulatePosition` calcule l'issue sur la fenêtre suivante
(fees gagnés, variation de valeur LP, sortie de range). Le NAV évolue au fil des
trades, ce qui teste aussi le disjoncteur de drawdown. Les sorties sont des
`JournalEntry` que l'Agent 5 analyse directement.

Le modèle est **délibérément prudent**, et corrigé de deux biais majeurs :

- **Fees issues du volume réel de chaque bougie** : `volume × (fees/volume) / TVL ×
  taille`, et l'APR attendu à chaque pas vient du volume des 24 bougies
  *précédentes*. L'ancien modèle étalait l'activité d'aujourd'hui sur tout le
  passé ; comme le scanner retient les pools très actives aujourd'hui, il
  surestimait les fees d'environ 5×. Restent fixes : le taux de fees et la TVL
  actuels (pas d'historique dans l'API), et le boost de concentration (ignoré).
- **Valorisation en USD** : pour une pool TOKEN/SOL, la valeur est convertie avec
  l'historique du prix de SOL (pool SOL/stable la plus profonde) ; les stops
  réagissent donc aussi à une baisse de SOL.

Les positions peuvent sortir avant la fin de leur fenêtre (`stopLossPct`,
`takeProfitPct`, évalués à chaque clôture) ; le capital est alors réengagé dès la
bougie suivante.

> Un backtest favorable **ne garantit pas** un profit réel : surapprentissage,
> slippage, MEV, changement de régime et approximations du modèle de fees s'y
> ajoutent en conditions réelles. C'est un outil d'aide à la décision, pas un
> conseil financier ni une promesse de rendement. L'étape suivante avant tout
> capital reste le **paper trading** sur mainnet.

Lancer : `npm run backtest -- <adresse_pool>`

Le **backtest multi-pools** (`runMultiBacktest`) va plus loin : un portefeuille
partagé alloue le capital entre plusieurs pools concurrentes. Les pools sont
classées par APR net ajusté et servies dans l'ordre ; chaque ouverture réduit le
capital vu par les suivantes, donc les plafonds d'exposition et de concentration
de l'Agent 2 s'appliquent **réellement entre pools**. C'est ce qui valide
l'allocation, pas seulement le timing d'une pool isolée.

Lancer : `npm run backtest:multi -- <addr1> <addr2> ...` (fees par volume ; la
valorisation USD du quote n'y est pas encore branchée).

### Comparer des variantes sur les mêmes décisions

- `npm run backtest:sltp` compare 7 couples stop-loss / take-profit (dont le
  −4 %/+5 % des traders manuels).
- `npm run backtest:strategy` compare la position **spot** (deux côtés, centrée),
  la **bid-ask d'un seul côté** en SOL/stable, et la bid-ask ouverte **seulement
  après une chute** (5–20 % en 6–24 h).

Résultats observés (8 pools, 30 jours, octobre 2026, SOL −17 %) : aucun couple
SL/TP ne bat nettement la détention (le défaut −8 %/+15 % ≈ détention, −4 %/+5 %
fait moins bien en multipliant les trades) ; la bid-ask gagne beaucoup moins de
fees que le spot et reste perdante, même en attendant une chute (profit factor
< 1, peu de trades). D'où les défauts actuels : sorties −8 %/+15 %, positions spot.
Ces chiffres dépendent de la période : relancer les comparaisons avant de changer
un réglage.

### Décomposer le PnL : fees, IL, marché

Chaque position simulée enregistre aussi ce qu'aurait donné la **simple
détention** des tokens déposés. Le PnL se décompose alors en :

- **fees** gagnées ;
- **IL face à la détention** (propre au LP : le coût de fournir la liquidité) ;
- **mouvement du marché** (ce que tout détenteur aurait subi).

L'**avantage LP = fees + IL** dit si le LP bat la simple détention ; le reste est
de l'exposition au marché, qui se gère par la sélection des pools ou une
couverture. `npm run backtest:pools` (14 tokens, 30 jours, octobre 2026, SOL −17 %) :

| Choix de pool | Avantage LP | Marché | PnL | Rendement / pool |
|---|---|---|---|---|
| la plus profonde, sans veto (ancien) | −262 $ | −195 $ | −457 $ | −3,26 % |
| au bin step adapté, veto < 50 % (défaut) | −9 $ | −162 $ | −171 $ | −1,22 % |

Choisir le bin step adapté supprime presque toute la perte propre au LP ; la
perte restante vient du marché (SOL et memecoins en baisse sur la période).

### Mesure de référence : six mois, coûts compris

`npm run backtest:periods` rejoue six fenêtres de 30 jours (avril → octobre 2026,
SOL de −17 % à +35 %), en choisissant la pool de chaque token avec la volatilité
mesurée **avant** chaque fenêtre, avec le modèle de fees calibré on-chain et un
coût d'aller-retour (`BACKTEST_TRADE_COST_PCT`, 0,2 %). Mesure du 26 octobre 2026,
ancien et nouveau calcul de l'IL attendu sur les mêmes données (33 tokens) :

| Variante (univers `all`) | Trades | Avantage net (fees + IL − coûts) | Fenêtres positives |
|---|---|---|---|
| ancien IL (σ 1 j annualisé sur 7 j), coût 0,2 %, 1 jour | 1 010 | −252 $ (−0,26 %/trade) | 1/6 |
| **IL recalibré, coût 0,2 %, 1 jour (défaut)** | 274 | **+226 $ (+0,84 %/trade)** | 5/6 |
| IL recalibré, coût 0,4 %, 1 jour | 274 | +172 $ (+0,64 %/trade) | 4/6 |
| IL recalibré, coût 0,2 %, 3 jours | 97 | +177 $ (+1,85 %/trade) | 2/5 |
| IL recalibré, modèle de fees de base, sans coût | 200 | +95 $ (+0,48 %/trade) | 2/5 |

L'IL attendu correspond désormais à l'IL subi : **−0,66 % prévu contre −0,65 %
réalisé par trade**. L'agent de risque écarte ainsi les trois quarts des entrées,
les marginales dont l'IL dépassait les fees. Par catégorie (variante par défaut) :
altcoins / SOL +1,60 %/trade (123 trades), blue chips / stable +0,62 %, altcoins /
stable +0,20 %, blue chips / SOL −0,21 %.

**Univers `bluechip_sol`** (ZEC, cbBTC, WBTC, ETH et JUP face à SOL) : 92 trades,
+83 $ (+0,90 %/trade), 3 fenêtres positives sur 6. Mais ZEC-SOL apporte à lui seul
+97 $, les quatre autres pools sont légèrement négatives, et l'IL y est
sous-estimé (−0,48 % prévu contre −0,66 % réalisé, sur ces pools à petit bin
step). La restriction n'améliore donc pas la stratégie recalibrée : l'option reste
désactivée par défaut, disponible pour un profil plus prudent.

Limites : l'essentiel de l'avantage vient de la dernière fenêtre (septembre →
octobre : +172 $ sur +226 $ ; +54 $ sur 115 trades pour les cinq autres) ; les
pools sont sélectionnées aujourd'hui (biais de survie, plus fort pour les altcoins
et les fenêtres récentes) ; le facteur de concentration est mesuré aujourd'hui.
**L'avantage net devient positif, mais reste à confirmer en paper trading avant
tout capital.**

## Paper trading (dernier filtre avant tout capital)

`npm run paper` exécute un **tick** sur les prix réels (mainnet), sans aucune
transaction. Chaque tick :

1. **gère les positions vivantes** : il récupère le prix courant de chaque pool,
   marque les positions au marché (valeur LP + fees de l'heure écoulée si le prix
   est dans le range) et clôture celles qui sortent selon **les mêmes règles que
   le live** (voir ci-dessous) ;
2. **boucle l'issue sur le journal** (`recordOutcome` sur l'entrée ENTER d'origine)
   → l'Agent 5 apprend de résultats sur prix réels ;
3. **décide et ouvre** : il rejoue le graphe d'orchestration, dont l'exécuteur est
   ici le broker papier.

`--loop` répète le tick toutes les heures. C'est le pont vers l'Agent 3 : ce
dernier remplacera simplement l'exécuteur papier par le SDK réel — même interface.

- **Fees au taux réel de chaque heure** : une position dans le range touche
  `mise × facteur de concentration × fees/TVL de la pool sur la dernière heure`
  (`fee_tvl_ratio` 1 h de l'API, exprimé en %). L'ancien calcul prolongeait sur
  toute la détention l'APR des 24 h précédant l'entrée ; or l'agent entre souvent
  juste après un pic d'activité. Du 2 au 20 décembre 2026, le volume pendant la
  détention ne valait que 0,60 à 0,76 fois celui des 24 h précédentes (pondéré
  par les fees), et le paper surestimait les fees d'autant. Les positions ouvertes
  avant ce changement gardent l'ancien calcul jusqu'à leur clôture.
- **Coût d'aller-retour** : `PAPER_TRADE_COST_PCT` (0,2 %, comme le backtest) est
  déduit du PnL à chaque clôture.
- **Sorties identiques au live** : hors range depuis `REBALANCE_OUT_OF_RANGE_MIN`
  (90 min), la position est clôturée si ses fees atteignent `REBALANCE_MIN_FEES_USD`
  (2 $), sinon gardée jusqu'à `CLOSE_IF_OUT_OF_RANGE_H` (6 h, position morte) ;
  puis take-profit / stop-loss (`TAKE_PROFIT_PCT` / `STOP_LOSS_PCT`, fees
  comprises) ; puis échéance. Le motif est noté au journal (`paper — <motif>`).
- **Valorisation USD** : le prix USD du quote est mémorisé à l'ouverture, et la
  valeur de la position suit sa variation (une baisse de SOL se voit dans le PnL).
- **Forme des positions** : `PAPER_STRATEGY=spot` (défaut) ou `sol_bidask`
  (un seul côté en SOL/stable, bins sous le prix, plus chargés en profondeur,
  ≤ 69 bins). Repli automatique sur `spot` si le quote n'est ni SOL ni stable.

## Dashboard de supervision (Next.js)

Un dashboard web (`dashboard/`, App Router) lit le **même fichier SQLite** que les
agents et offre la visibilité et le contrôle :

- portefeuille en direct (NAV, cash, PnL cumulé, drawdown, win rate, profit factor),
  lu dans **une seule source** : positions réelles si le mode live existe, sinon
  paper trading, sinon portefeuille du scan ;
- courbe de PnL, **PnL par jour** (14 derniers jours UTC), positions ouvertes,
  journal des décisions ;
- panneau **Agent 5** (performance par régime, calibration, erreurs récurrentes, suggestions) ;
- panneau **superviseur** : les propositions en attente (mode `--supervised`) se
  valident ou se rejettent en un clic ; l'agent ouvre les positions approuvées au
  tick suivant.

```bash
cd dashboard
npm install            # better-sqlite3 se compile (toolchain C requis)
npm run dev            # http://localhost:3000 (écoute sur 127.0.0.1 uniquement)
```

**Protection** (`dashboard/middleware.ts`, `lib/security.ts`, testés) : le
dashboard peut approuver des trades et demander des clôtures, donc

- sans `DASHBOARD_PASSWORD` : accessible **depuis la machine locale seulement**
  (y compris contre le DNS rebinding) ;
- avec `DASHBOARD_PASSWORD` (à mettre dans `dashboard/.env.local`, ignoré par git) :
  authentification HTTP Basic sur tout le site — **obligatoire pour l'exposer**,
  par exemple sur un VPS derrière un reverse proxy qui transmet l'en-tête `Host` ;
- toute requête qui modifie (`POST /api/…`) doit venir de la même origine et être
  du JSON : un site tiers ne peut pas approuver un trade à ta place (CSRF) ;
- une demande de clôture n'est acceptée que pour une position réelle **ouverte et
  suivie par l'agent** (adresses base58 validées, une demande en cours par position,
  20 en attente au plus) ; une position ouverte à la main dans le même wallet n'est
  jamais touchée.

Une approbation porte sur un prix et un portefeuille datés : elle **expire** après
`APPROVAL_TTL_MIN` (120 min) et, avant toute ouverture, l'agent la **revalide**
(prix à moins de 3 % du prix approuvé, nouvelle analyse et agent de risque sur le
portefeuille courant, au plus `MAX_POSITIONS_PER_SCAN` ouvertures par tick). La
position s'ouvre au prix courant, pour min(taille approuvée, taille revalidée) ;
le motif de chaque abandon est conservé dans la file.

Boucle superviseur complète : `npm run paper -- --supervised --loop` (agent, à la
racine) + le dashboard ouvert. Esthétique « terminal de recherche » : fond sombre,
données en monospace, accent ambre.

## Agent 3 — Exécution réelle (devnet d'abord)

L'exécuteur (`src/execution/realExecutor.ts`) ouvre/ferme de vraies positions DLMM
via le SDK officiel `@meteora-ag/dlmm`, mais **toujours derrière un garde-fou** à
plusieurs couches (`executionGate`, testé) :

1. pas de wallet → **REFUSE** ;
2. `SOLANA_RPC_URL` sur un autre réseau que `NETWORK` (hash de genèse) → **REFUSE** ;
3. `DRY_RUN=true` (défaut) → **DRY_RUN** : rien n'est envoyé ;
4. réseau du RPC non vérifiable → **REFUSE** ;
5. envoi réel sur mainnet → **REFUSE** sauf `ACKNOWLEDGE_REAL_FUNDS=true` ;
6. sinon (devnet, ou mainnet+ACK) → **LIVE**.

Il faut donc réunir `DRY_RUN=false`, `NETWORK=mainnet-beta`, un RPC mainnet **et**
`ACKNOWLEDGE_REAL_FUNDS=true` pour qu'un centime réel bouge — impossible par accident.
Le garde-fou s'applique aussi aux swaps Jupiter de l'auto-swap.

**Ce qui est ouvert = ce qui a été évalué.** La position est une forme **Spot** sur
le range que l'agent de risque a évalué (`planPosition`), borné à 69 bins — avec un
petit bin step, ce range est étroit (1 bps → ±0,34 %), et le risque l'évalue tel
quel. Avant tout envoi :

- les montants sont convertis avec le **prix USD du quote** (une pool TOKEN/SOL est
  cotée en SOL, pas en dollars) ;
- le prix on-chain du bin actif doit rester à moins de 3 % du prix analysé ;
- la valeur totale du dépôt construit ne dépasse jamais 110 % de la taille approuvée ;
- les soldes sont vérifiés, SOL natif compris (réserve pour la rent et les frais) ;
- chaque transaction porte des **frais de priorité** (`PRIORITY_FEE_MICROLAMPORTS`),
  pour qu'un stop-loss passe même quand le réseau est chargé.

Une clôture qui nécessite plusieurs transactions et s'interrompt en route est
signalée comme **partielle** ; le tick suivant relit la position on-chain et la
termine.

**Valider l'exécution sans rien envoyer** : avec `NETWORK=mainnet-beta`, un RPC
mainnet et `DRY_RUN=true`, l'ouverture lit la chaîne, construit la transaction
complète et la **simule** (prix, bins, montants, soldes) — rien n'est envoyé. Sur
devnet, les pools de l'API (mainnet) n'existent pas : le dry-run reste hors chaîne
et le signale.

L'exécution manuelle se lance à l'unité ; le démon (`npm run daemon`) et
`npm run scan` exécutent aussi automatiquement dès que `DRY_RUN=false` :

```bash
npm run execute -- open <adresse_pool> <taille_usd>     # devnet + dry-run par défaut
npm run execute -- close <adresse_pool> <position_pubkey>
```

> ⚠️ **Ne pointe pas l'Agent 3 vers du capital réel** tant que le backtest et le
> paper trading n'ont pas confirmé un avantage. Commence sur **devnet** avec un
> wallet **dédié** (jamais ton principal) et de petits montants. Le dry-run
> mainnet simule la transaction, mais seule une exécution réelle valide son
> comportement on-chain de bout en bout. Ce dépôt est un outil d'aide à la
> décision, pas un conseil financier ni une garantie de rendement.

### Cycle de vie des positions on-chain

`LivePositionManager` est l'équivalent réel du broker papier. Après une ouverture
LIVE, la position est enregistrée ; ensuite, à chaque tick :

- **marquage** : lecture de l'état on-chain via le SDK (`getPositionsByUserAndLbPair`),
  conversion des montants + fees réclamables en USD (`positionValueUsd`, testé) ;
- **clôture** à l'échéance (`PAPER_HOLDING_DAYS`) via l'exécuteur réel (donc le
  garde-fou), avec l'issue réelle bouclée dans le journal → l'Agent 5 apprend de
  vrais résultats ;
- **rééquilibrage** d'une position hors range : elle est **fermée**, sans
  réouverture automatique — la réentrée passe par le scan suivant, donc par
  l'agent de risque (disjoncteurs, limite journalière, veto, plafonds).

Un prix USD manquant ne valorise jamais un token à 0 : le marquage est reporté
(dernière valeur conservée), ce qui évite un faux stop-loss sur donnée absente.
Les fees déjà réclamées (claim) restent comptées dans le rendement de la position,
donc dans les seuils de take-profit et de stop-loss.

Le **démon** (`npm run daemon`) n'exécute qu'un job on-chain à la fois (marquage,
scan, clôtures demandées) : un job qui arrive pendant qu'un autre tourne est
ignoré et repasse au tick suivant. Au redémarrage, une demande de clôture
interrompue est reprise — sans risque de double clôture, la position étant relue
on-chain.

```bash
npm run live           # un tick (mark + clôture des échues)
npm run live -- --loop # tick toutes les heures
```

Le marquage est en lecture seule (sûr même en DRY_RUN) ; la clôture respecte le
garde-fou. En live, l'agent de risque décide sur la **photo on-chain** du wallet
(voir ci-dessous), pas sur une caisse interne.

## Couche ML — Prédiction de volatilité (optionnelle)

Un microservice Python/FastAPI (`ml/`) prédit la volatilité **future** d'une pool
et n'utilise un modèle (gradient boosting) **que s'il bat la baseline EWMA** sur
un holdout temporel — sélection transparente et honnête (voir `ml/README.md`).

Côté agent, le client (`src/ml/volatilityClient.ts`) interroge `/predict` quand
`ML_ENABLED=true` ; sinon, ou si le service est injoignable, il retombe
silencieusement sur la volatilité réalisée. La vol prédite dimensionne alors le
range dans `deepAnalyze` (couvrir l'horizon à venir plutôt que le passé). Le
système fonctionne identiquement sans le service — le ML est un bonus, jamais une
dépendance dure.

```bash
cd ml && pip install -r requirements.txt && uvicorn app.main:app --reload
# puis, dans le .env de l'agent : ML_ENABLED=true
```

Le service met les modèles en **cache par pool** et ne ré-entraîne qu'au-delà de
`ttl_seconds` (ré-entraînement périodique). Endpoints additionnels : `POST /train`
(forcer), `GET /models` (état du cache).

## Whale-tracking on-chain

`WhaleTracker` lit les dernières transactions touchant une pool via RPC
(`getSignaturesForAddress` + `getParsedTransactions`) et mesure le mouvement dans
ses coffres (reserveX/reserveY) pour estimer la taille USD de chaque swap — sans
parser d'instructions, uniquement des primitives standard. Il classe les swaps
au-delà de `WHALE_MIN_USD` et déduit une direction nette (accumulation / distribution).

```bash
npm run whales -- <adresse_pool>
```

## Soldes wallet réels

`readWalletBalances` lit le solde on-chain (SOL natif + comptes SPL / Token-2022),
valorisé via l'oracle. `LivePositionManager.realSnapshot()` en tire la photo
utilisée par l'agent de risque en live (`npm run scan`, démon) :

- **cash déployable** = SOL + stablecoins ;
- **inventaire** = tous les autres tokens (restes de positions fermées, souvent du
  memecoin) : compté comme **exposition**, pas comme cash, donc soumis aux plafonds ;
- **pic de NAV** calibré une fois sur la première photo réelle, puis jamais abaissé
  automatiquement : après une perte, le disjoncteur reste armé jusqu'à décision
  humaine (corriger `live_meta.peak_nav` si le pic est erroné).

Les swaps Jupiter de l'auto-swap sont contrôlés avant signature : devis conforme
(tokens, montant, slippage borné, impact ≤ 1 %), transaction limitée aux
programmes du swap et sans virement vers un compte tiers, simulation réussie ; le
résultat on-chain est vérifié après envoi.

## Roadmap

- **Phase 1 ✅** — fondations + Agent 1 complet
- **Phase 2 ✅** — Agent 2 (risque) · orchestration LangGraph · Agent 5 (apprentissage) · backtest mono & multi-pools
- **Phase 3 ✅** — paper trading sur prix réels · dashboard de supervision Next.js
- **Phase 4 ✅** — Agent 3 : exécution réelle DLMM (devnet, garde-fous) + cycle de vie on-chain
- **Phase 5 ✅** — couche ML Python (microservice FastAPI auto-validant, cache + ré-entraînement)
- **Phase 6 ✅** — whale-tracking on-chain · lecture des soldes wallet réels
- **Phase 7 ✅** — règles des traders DLMM : filtres de sélection, limite de perte
  journalière, bonus fees en quote, exclusion des copies · backtest réaliste (fees
  par volume, valorisation USD) et comparaisons SL/TP et spot / bid-ask
- **Prochaines étapes** — paper trading sur la durée · tests bout-en-bout sur
  **devnet** (wallet dédié, petits montants) · déploiement sur un **VPS** (agent en
  démon + dashboard protégé)

## Stack

TypeScript / Node 20+ · LangGraph.js · SDK `@meteora-ag/dlmm` · `@solana/web3.js` ·
API de données Meteora · Jupiter Price API · SQLite (`better-sqlite3`) · Vitest ·
Next.js 15 (dashboard) · Python / FastAPI (ML, optionnel).

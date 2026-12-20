import { positionValueRatio } from "../analytics/impermanentLoss.js";
import { bidAskFeeMultiplier, bidAskLayout, bidAskValueRatio } from "../analytics/bidAsk.js";
import type { PositionShape } from "../analytics/positionPlan.js";

const YEAR_SECONDS = 365 * 24 * 3600;
const HOUR_SECONDS = 3600;

/** Position simulée (paper) avec son état d'accumulation des fees. */
export interface PaperPosition {
  id?: number;
  journalId?: number;
  poolAddress: string;
  poolName: string;
  mintX: string;
  mintY: string;
  sizeUsd: number;
  entryPrice: number;
  rangeLow: number;
  rangeHigh: number;
  feeAprAnnual: number;
  accruedFeesUsd: number;
  everOutOfRange: boolean;
  openedAtSec: number;
  lastMarkAtSec: number;
  /** Forme de la position (absent = spot, positions antérieures). */
  shape?: PositionShape;
  /** Bin step de la pool (requis pour la forme sol_bidask). */
  binStep?: number;
  /** Prix USD du quote (token Y) à l'ouverture. Absent/0 = quote supposé stable. */
  quoteUsdEntry?: number;
  /**
   * Facteur de concentration des fees mesuré à l'ouverture (part réelle des fees
   * dans les bins de la position, voir withFeeConcentration). Présent : fees au
   * taux réel de chaque heure × ce facteur. Absent : position ouverte avant ce
   * modèle, fees à l'APR figé à l'entrée jusqu'à sa clôture.
   */
  feeFactor?: number;
  /** Premier marquage hors range de la sortie en cours (null : dans le range). */
  outOfRangeSinceSec?: number | null;
}

export interface PaperMark {
  lpValueUsd: number; // valeur LP hors fees
  accruedFeesUsd: number; // fees cumulés mis à jour
  feeAccruedNow: number; // fees ajoutés à ce marquage
  markValueUsd: number; // lpValue + fees cumulés
  inRange: boolean;
  /** Début de la sortie de range en cours (null : dans le range). */
  outOfRangeSinceSec: number | null;
}

export interface PaperOutcome {
  realizedPnlUsd: number;
  feesCollectedUsd: number;
  wentOutOfRange: boolean;
  holdingDays: number;
  /** Coût d'aller-retour déduit (swaps d'entrée/sortie, frais réseau). */
  costUsd: number;
}

/** Règles de sortie, les mêmes que celles du live (live.ts, LivePositionManager). */
export interface PaperExitRules {
  holdingDays: number;
  /** Rendement (fees comprises) déclenchant le take-profit, en %. 0 = désactivé. */
  takeProfitPct: number;
  /** Perte (fees comprises) déclenchant le stop-loss, en %. 0 = désactivé. */
  stopLossPct: number;
  /** Durée hors range avant rebalancing (clôture sans réouverture), en min. 0 = désactivé. */
  rebalanceOutOfRangeMin: number;
  /** Fees minimales pour rebalancer ; en dessous, la position reste ouverte… */
  rebalanceMinFeesUsd: number;
  /** …sauf si elle est hors range depuis plus de N heures (position morte). 0 = désactivé. */
  closeIfOutOfRangeH: number;
}

/**
 * Marque une position au prix courant et accumule les fees depuis le dernier
 * marquage, seulement lorsque le prix est dans le range :
 *
 *   feeAccruedNow = sizeUsd × feeFactor × hourlyFeeRate × (Δt / 1 h)
 *   lpValueUsd    = sizeUsd × positionValueRatio(entry → courant) × quoteUsd(t) / quoteUsd(entrée)
 *
 * `hourlyFeeRate` est la part de la TVL versée en fees par la pool sur la
 * dernière heure (fraction) : les fees suivent l'activité réelle au lieu de
 * prolonger celle des 24 h précédant l'entrée, souvent un pic qui retombe.
 * Taux inconnu : aucun fee. Une position sans `feeFactor` (ouverte avant ce
 * modèle) garde l'APR figé à l'entrée : sizeUsd × feeAprAnnual × (Δt / an).
 *
 * La valeur LP est calculée en unités de quote (token Y) puis convertie en USD
 * par la variation du prix du quote : une pool TOKEN/SOL perd de la valeur quand
 * SOL baisse, même si le ratio TOKEN/SOL ne bouge pas. Sans prix du quote
 * (stable, ou prix indisponible), le quote est supposé valoir son prix d'entrée.
 * Les fees, estimées en USD (fees/TVL), ne sont pas réajustées.
 */
export function markPaperPosition(
  pos: PaperPosition,
  currentPrice: number,
  nowSec: number,
  quoteUsdNow?: number,
  hourlyFeeRate?: number
): PaperMark {
  const elapsed = Math.max(0, nowSec - pos.lastMarkAtSec);
  const inRange = currentPrice >= pos.rangeLow && currentPrice <= pos.rangeHigh;

  // Bid-ask d'un côté : valeur par bins, fees selon la liquidité du bin actif
  let feeMultiplier = inRange ? 1 : 0;
  let ratio: number;
  if (pos.shape === "sol_bidask" && pos.binStep) {
    const layout = bidAskLayout(pos.rangeLow, pos.rangeHigh, pos.binStep);
    feeMultiplier = bidAskFeeMultiplier(currentPrice, layout);
    ratio = bidAskValueRatio(currentPrice, layout);
  } else {
    ratio = positionValueRatio(pos.entryPrice, currentPrice, pos.rangeLow, pos.rangeHigh);
  }

  const feeAccruedNow = pos.feeFactor
    ? pos.sizeUsd * pos.feeFactor * (hourlyFeeRate ?? 0) * (elapsed / HOUR_SECONDS) * feeMultiplier
    : pos.sizeUsd * pos.feeAprAnnual * (elapsed / YEAR_SECONDS) * feeMultiplier;
  const accruedFeesUsd = pos.accruedFeesUsd + feeAccruedNow;
  const quoteFactor = pos.quoteUsdEntry && quoteUsdNow ? quoteUsdNow / pos.quoteUsdEntry : 1;
  const lpValueUsd = pos.sizeUsd * ratio * quoteFactor;

  return {
    lpValueUsd,
    accruedFeesUsd,
    feeAccruedNow,
    markValueUsd: lpValueUsd + accruedFeesUsd,
    inRange,
    outOfRangeSinceSec: inRange ? null : (pos.outOfRangeSinceSec ?? nowSec),
  };
}

/**
 * Calcule l'issue d'une clôture à partir du dernier marquage. `costPct` : coût
 * d'un aller-retour (swaps, frais réseau) en % de la mise, déduit du PnL.
 */
export function paperCloseOutcome(
  pos: PaperPosition,
  mark: PaperMark,
  closeAtSec: number,
  costPct = 0
): PaperOutcome {
  const costUsd = (pos.sizeUsd * costPct) / 100;
  return {
    realizedPnlUsd: mark.markValueUsd - pos.sizeUsd - costUsd,
    feesCollectedUsd: mark.accruedFeesUsd,
    wentOutOfRange: pos.everOutOfRange || !mark.inRange,
    holdingDays: Math.max(0, (closeAtSec - pos.openedAtSec) / 86_400),
    costUsd,
  };
}

/**
 * Motif de clôture d'une position papier, ou null pour la garder. Mêmes règles et
 * même ordre que le live (live.ts) :
 *  1. hors range depuis `rebalanceOutOfRangeMin` : clôture si les fees couvrent le
 *     cycle (rebalancing, sans réouverture : le scan suivant décide), sinon gardée,
 *     jusqu'à `closeIfOutOfRangeH` heures (position morte) ;
 *  2. take-profit / stop-loss sur le rendement, fees comprises ;
 *  3. échéance (`holdingDays`).
 */
export function paperExitReason(
  pos: PaperPosition,
  mark: PaperMark,
  nowSec: number,
  rules: PaperExitRules
): string | null {
  if (rules.rebalanceOutOfRangeMin > 0 && mark.outOfRangeSinceSec !== null) {
    const outSec = nowSec - mark.outOfRangeSinceSec;
    if (outSec >= rules.rebalanceOutOfRangeMin * 60) {
      if (mark.accruedFeesUsd >= rules.rebalanceMinFeesUsd) {
        return `hors range depuis ${Math.round(outSec / 60)} min (rebalancing, sans réouverture)`;
      }
      if (rules.closeIfOutOfRangeH > 0 && outSec > rules.closeIfOutOfRangeH * 3600) {
        return `position morte : hors range depuis ${(outSec / 3600).toFixed(1)} h, fees $${mark.accruedFeesUsd.toFixed(2)}`;
      }
    }
  }
  const returnPct = ((mark.markValueUsd - pos.sizeUsd) / pos.sizeUsd) * 100;
  if (rules.takeProfitPct > 0 && returnPct >= rules.takeProfitPct) {
    return `TP +${returnPct.toFixed(1)} % ≥ +${rules.takeProfitPct} %`;
  }
  if (rules.stopLossPct > 0 && returnPct <= -rules.stopLossPct) {
    return `SL ${returnPct.toFixed(1)} % ≤ −${rules.stopLossPct} %`;
  }
  if (isDue(pos, nowSec, rules.holdingDays)) return "échéance";
  return null;
}

/** Une position a-t-elle atteint son horizon de détention ? */
export function isDue(pos: PaperPosition, nowSec: number, holdingDays: number): boolean {
  return (nowSec - pos.openedAtSec) / 86_400 >= holdingDays;
}

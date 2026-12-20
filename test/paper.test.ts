import { describe, it, expect } from "vitest";
import {
  markPaperPosition,
  paperCloseOutcome,
  paperExitReason,
  isDue,
  type PaperExitRules,
  type PaperMark,
  type PaperPosition,
} from "../src/paper/paperPnl.js";

function pos(o: Partial<PaperPosition> = {}): PaperPosition {
  return {
    id: 1,
    journalId: 10,
    poolAddress: "addr",
    poolName: "SOL-USDC",
    mintX: "x",
    mintY: "y",
    sizeUsd: 1000,
    entryPrice: 100,
    rangeLow: 90,
    rangeHigh: 110,
    feeAprAnnual: 0.365, // ~0.1%/jour
    accruedFeesUsd: 0,
    everOutOfRange: false,
    openedAtSec: 1_700_000_000,
    lastMarkAtSec: 1_700_000_000,
    ...o,
  };
}

const DAY = 86_400;

describe("markPaperPosition", () => {
  it("accumule des fees in-range proportionnellement au temps", () => {
    const p = pos();
    const m = markPaperPosition(p, 100, p.lastMarkAtSec + DAY);
    // 1000 × 0.365 × (1/365) = 1.0
    expect(m.feeAccruedNow).toBeCloseTo(1.0, 6);
    expect(m.accruedFeesUsd).toBeCloseTo(1.0, 6);
    expect(m.inRange).toBe(true);
  });

  it("n'accumule aucun fee hors range", () => {
    const p = pos();
    const m = markPaperPosition(p, 120, p.lastMarkAtSec + DAY); // au-dessus du range
    expect(m.feeAccruedNow).toBe(0);
    expect(m.inRange).toBe(false);
  });

  it("cumule les fees déjà accumulés", () => {
    const p = pos({ accruedFeesUsd: 5 });
    const m = markPaperPosition(p, 100, p.lastMarkAtSec + DAY);
    expect(m.accruedFeesUsd).toBeCloseTo(6.0, 6);
  });

  it("la valeur LP baisse sous la mise si le prix baisse en range", () => {
    const m = markPaperPosition(pos(), 92, pos().lastMarkAtSec + DAY);
    expect(m.lpValueUsd).toBeLessThan(1000); // capital entamé par la baisse
    expect(m.markValueUsd).toBeGreaterThan(m.lpValueUsd); // fees ajoutés
  });
});

describe("paperCloseOutcome", () => {
  it("calcule PnL, fees et durée à la clôture", () => {
    const p = pos();
    const at = p.openedAtSec + 2 * DAY;
    const m = markPaperPosition(p, 100, at); // prix inchangé → seulement les fees
    const out = paperCloseOutcome(p, m, at);
    expect(out.holdingDays).toBeCloseTo(2, 6);
    expect(out.feesCollectedUsd).toBeGreaterThan(0);
    // prix inchangé : PnL ≈ fees gagnés
    expect(out.realizedPnlUsd).toBeCloseTo(out.feesCollectedUsd, 6);
    expect(out.wentOutOfRange).toBe(false);
  });

  it("marque la sortie de range", () => {
    const p = pos();
    const at = p.openedAtSec + DAY;
    const m = markPaperPosition(p, 130, at); // hors range
    const out = paperCloseOutcome(p, m, at);
    expect(out.wentOutOfRange).toBe(true);
  });
});

describe("isDue", () => {
  it("vrai une fois l'horizon atteint", () => {
    const p = pos();
    expect(isDue(p, p.openedAtSec + 0.5 * DAY, 1)).toBe(false);
    expect(isDue(p, p.openedAtSec + 1 * DAY, 1)).toBe(true);
  });
});

const HOUR = 3_600;

describe("markPaperPosition — fees horaires (taux réel de la dernière heure)", () => {
  it("fees = mise × facteur de concentration × fees/TVL de la dernière heure, au prorata du temps", () => {
    const p = pos({ feeFactor: 1.5, feeAprAnnual: 99 }); // l'APR figé à l'entrée n'est plus utilisé
    const m = markPaperPosition(p, 100, p.lastMarkAtSec + HOUR, undefined, 0.0002);
    expect(m.feeAccruedNow).toBeCloseTo(1000 * 1.5 * 0.0002, 10); // 0,30 $
  });

  it("aucun fee hors range", () => {
    const p = pos({ feeFactor: 1 });
    expect(markPaperPosition(p, 120, p.lastMarkAtSec + HOUR, undefined, 0.01).feeAccruedNow).toBe(0);
  });

  it("taux inconnu : aucun fee, plutôt que l'APR figé à l'entrée", () => {
    const p = pos({ feeFactor: 1, feeAprAnnual: 50 });
    expect(markPaperPosition(p, 100, p.lastMarkAtSec + HOUR).feeAccruedNow).toBe(0);
  });

  it("position ouverte avant ce modèle (sans facteur) : APR d'entrée conservé jusqu'à sa clôture", () => {
    const p = pos(); // 0,365 d'APR, pas de facteur
    expect(markPaperPosition(p, 100, p.lastMarkAtSec + DAY, undefined, 0.5).feeAccruedNow).toBeCloseTo(1.0, 6);
  });
});

describe("markPaperPosition — durée hors range", () => {
  it("retient le premier marquage hors range, le garde, puis l'oublie au retour dans le range", () => {
    const t = pos().lastMarkAtSec;
    expect(markPaperPosition(pos(), 120, t + HOUR).outOfRangeSinceSec).toBe(t + HOUR);
    const still = pos({ outOfRangeSinceSec: t + HOUR, lastMarkAtSec: t + HOUR });
    expect(markPaperPosition(still, 125, t + 2 * HOUR).outOfRangeSinceSec).toBe(t + HOUR);
    const back = pos({ outOfRangeSinceSec: t + HOUR, lastMarkAtSec: t + 2 * HOUR });
    expect(markPaperPosition(back, 100, t + 3 * HOUR).outOfRangeSinceSec).toBeNull();
  });
});

describe("paperCloseOutcome — coût d'aller-retour", () => {
  it("déduit le coût (en % de la mise) du PnL réalisé", () => {
    const p = pos();
    const at = p.openedAtSec + DAY;
    const m = markPaperPosition(p, 100, at); // prix inchangé : seulement 1 $ de fees
    const out = paperCloseOutcome(p, m, at, 0.2);
    expect(out.costUsd).toBeCloseTo(2, 10); // 0,2 % de 1 000 $
    expect(out.realizedPnlUsd).toBeCloseTo(m.accruedFeesUsd - 2, 6);
  });
});

describe("paperExitReason — mêmes sorties que le live (live.ts)", () => {
  const rules: PaperExitRules = {
    holdingDays: 1,
    takeProfitPct: 15,
    stopLossPct: 8,
    rebalanceOutOfRangeMin: 90,
    rebalanceMinFeesUsd: 2,
    closeIfOutOfRangeH: 6,
  };
  const t0 = pos().openedAtSec;
  const mark = (o: Partial<PaperMark> = {}): PaperMark => ({
    lpValueUsd: 1000,
    accruedFeesUsd: 0,
    feeAccruedNow: 0,
    markValueUsd: 1000,
    inRange: true,
    outOfRangeSinceSec: null,
    ...o,
  });

  it("dans le range, avant l'échéance, sans seuil atteint : garde la position", () => {
    expect(paperExitReason(pos(), mark(), t0 + 6 * HOUR, rules)).toBeNull();
  });

  it("clôture à l'échéance", () => {
    expect(paperExitReason(pos(), mark(), t0 + DAY, rules)).toMatch(/échéance/);
  });

  it("take-profit : rendement (fees comprises) ≥ +15 %", () => {
    expect(paperExitReason(pos(), mark({ markValueUsd: 1150 }), t0 + HOUR, rules)).toMatch(/^TP/);
  });

  it("stop-loss : rendement ≤ −8 %", () => {
    expect(paperExitReason(pos(), mark({ markValueUsd: 920 }), t0 + HOUR, rules)).toMatch(/^SL/);
  });

  it("hors range depuis 90 min avec au moins 2 $ de fees : clôture (rebalancing sans réouverture)", () => {
    const m = mark({ inRange: false, outOfRangeSinceSec: t0 + HOUR, accruedFeesUsd: 2 });
    expect(paperExitReason(pos(), m, t0 + HOUR + 90 * 60, rules)).toMatch(/hors range/);
  });

  it("hors range depuis moins de 90 min : gardée", () => {
    const m = mark({ inRange: false, outOfRangeSinceSec: t0, accruedFeesUsd: 5 });
    expect(paperExitReason(pos(), m, t0 + HOUR, rules)).toBeNull();
  });

  it("hors range avec moins de 2 $ de fees : gardée jusqu'à 6 h, puis clôturée (position morte)", () => {
    const m = mark({ inRange: false, outOfRangeSinceSec: t0, accruedFeesUsd: 1 });
    expect(paperExitReason(pos(), m, t0 + 5 * HOUR, rules)).toBeNull();
    expect(paperExitReason(pos(), m, t0 + 6 * HOUR + 60, rules)).toMatch(/position morte/);
  });

  it("règles à 0 : désactivées, seule l'échéance reste", () => {
    const off = { ...rules, takeProfitPct: 0, stopLossPct: 0, rebalanceOutOfRangeMin: 0, closeIfOutOfRangeH: 0 };
    const m = mark({ markValueUsd: 500, inRange: false, outOfRangeSinceSec: t0, accruedFeesUsd: 9 });
    expect(paperExitReason(pos(), m, t0 + 12 * HOUR, off)).toBeNull();
    expect(paperExitReason(pos(), m, t0 + DAY, off)).toMatch(/échéance/);
  });
});

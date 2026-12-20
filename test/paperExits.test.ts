import { describe, it, expect } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { PaperBroker } from "../src/paper/paperBroker.js";
import { createPaperDeps, manageLivePositions } from "../src/paper/paperDeps.js";
import { TradeJournal } from "../src/journal/journal.js";
import { positionValueRatio } from "../src/analytics/impermanentLoss.js";
import type { PaperExitRules } from "../src/paper/paperPnl.js";
import type { Proposal } from "../src/orchestration/deps.js";
import type { ProductionClients } from "../src/orchestration/productionDeps.js";
import type { Pool } from "../src/types.js";

/**
 * Paper trading fidèle au live : fees au taux réel de chaque heure, coût
 * d'aller-retour déduit à la clôture, mêmes sorties que live.ts (rebalancing hors
 * range, position morte, TP/SL, échéance).
 */

const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const HOUR = 3_600;
const T0 = 1_800_000_000;
const RULES: PaperExitRules = {
  holdingDays: 1,
  takeProfitPct: 15,
  stopLossPct: 8,
  rebalanceOutOfRangeMin: 90,
  rebalanceMinFeesUsd: 2,
  closeIfOutOfRangeH: 6,
};

function setup() {
  const db = join(mkdtempSync(join(tmpdir(), "dlmm-paper-exits-")), "j.db");
  return { db, broker: new PaperBroker(db, 1000), journal: new TradeJournal(db) };
}

/** Ouvre 100 $ sur TOK-USDC (range 90–110 autour de 100) au modèle de fees horaire. */
function openOne(broker: PaperBroker, journal: TradeJournal, nowSec = T0): number {
  const journalId = journal.record({
    timestamp: new Date(nowSec * 1000).toISOString(),
    poolAddress: "pool-A",
    poolName: "TOK-USDC",
    decision: "ENTER",
    score: 0,
    estimatedFeeApr: 1,
    sizeUsd: 100,
    rationale: "test",
  });
  broker.open({
    journalId,
    poolAddress: "pool-A",
    poolName: "TOK-USDC",
    mintX: "tok",
    mintY: USDC,
    sizeUsd: 100,
    entryPrice: 100,
    rangeLow: 90,
    rangeHigh: 110,
    feeAprAnnual: 5,
    nowSec,
    feeFactor: 1,
  });
  return journalId;
}

const price = (p: number) => () => p;
const rate = (r: number) => () => r;
const outcomeOf = (journal: TradeJournal, id: number) => journal.allEntries().find((e) => e.id === id)!;

describe("PaperBroker — durée hors range", () => {
  it("retient le premier marquage hors range, le conserve, et l'oublie au retour dans le range", () => {
    const { broker, journal } = setup();
    openOne(broker, journal);
    broker.markAll(price(120), T0 + HOUR, undefined, rate(0));
    expect(broker.listOpen()[0]!.outOfRangeSinceSec).toBe(T0 + HOUR);
    broker.markAll(price(121), T0 + 2 * HOUR, undefined, rate(0));
    expect(broker.listOpen()[0]!.outOfRangeSinceSec).toBe(T0 + HOUR);
    broker.markAll(price(100), T0 + 3 * HOUR, undefined, rate(0));
    expect(broker.listOpen()[0]!.outOfRangeSinceSec).toBeNull();
  });
});

describe("PaperBroker — clôtures du live, coût déduit, motif au journal", () => {
  it("position morte : hors range sans fees, gardée 6 h puis clôturée", () => {
    const { broker, journal } = setup();
    const id = openOne(broker, journal);
    for (let h = 1; h <= 6; h++) {
      broker.markAll(price(120), T0 + h * HOUR, undefined, rate(0.01));
      expect(broker.closeExits(price(120), T0 + h * HOUR, journal, undefined, RULES, 0.2)).toHaveLength(0);
    }
    broker.markAll(price(120), T0 + 8 * HOUR, undefined, rate(0.01));
    const closed = broker.closeExits(price(120), T0 + 8 * HOUR, journal, undefined, RULES, 0.2);
    expect(closed).toHaveLength(1);
    expect(closed[0]!.reason).toMatch(/position morte/);

    const lpValue = 100 * positionValueRatio(100, 120, 90, 110); // tout converti en USDC, aucun fee
    const entry = outcomeOf(journal, id);
    expect(entry.realizedPnlUsd).toBeCloseTo(lpValue - 100 - 0.2, 6);
    expect(entry.feesCollectedUsd).toBe(0);
    expect(entry.outcomeNotes).toMatch(/^paper — position morte/);
    expect(broker.snapshot().navUsd).toBeCloseTo(1000 + entry.realizedPnlUsd!, 6); // cash rendu moins le coût
  });

  it("take-profit : clôturée dès que le rendement atteint +15 %", () => {
    const { broker, journal } = setup();
    const id = openOne(broker, journal);
    broker.markAll(price(100), T0 + HOUR, undefined, rate(0.2)); // 100 $ × 1 × 0,2 = 20 $ de fees en 1 h
    const closed = broker.closeExits(price(100), T0 + HOUR, journal, undefined, RULES, 0.2);
    expect(closed[0]!.reason).toMatch(/^TP/);
    expect(outcomeOf(journal, id).realizedPnlUsd).toBeCloseTo(20 - 0.2, 6);
  });

  it("échéance : clôturée au bout d'un jour, fees horaires moins le coût", () => {
    const { broker, journal } = setup();
    const id = openOne(broker, journal);
    broker.markAll(price(100), T0 + 12 * HOUR, undefined, rate(0.0001));
    expect(broker.closeExits(price(100), T0 + 12 * HOUR, journal, undefined, RULES, 0.2)).toHaveLength(0);
    broker.markAll(price(100), T0 + 24 * HOUR, undefined, rate(0.0001));
    const closed = broker.closeExits(price(100), T0 + 24 * HOUR, journal, undefined, RULES, 0.2);
    expect(closed[0]!.reason).toMatch(/échéance/);
    const entry = outcomeOf(journal, id);
    expect(entry.feesCollectedUsd).toBeCloseTo(100 * 0.0001 * 24, 10); // 0,24 $
    expect(entry.realizedPnlUsd).toBeCloseTo(0.24 - 0.2, 6);
    expect(broker.listOpen()).toHaveLength(0);
  });

  it("prix indisponible : ni marquage ni clôture", () => {
    const { broker, journal } = setup();
    openOne(broker, journal);
    const none = () => undefined;
    broker.markAll(none, T0 + 30 * HOUR, undefined, rate(0.01));
    expect(broker.closeExits(none, T0 + 30 * HOUR, journal, undefined, RULES, 0.2)).toHaveLength(0);
    expect(broker.listOpen()).toHaveLength(1);
  });
});

describe("PaperBroker — migration", () => {
  it("ajoute facteur de fees et durée hors range à une base existante : anciennes positions à l'APR d'entrée", () => {
    const path = join(mkdtempSync(join(tmpdir(), "dlmm-")), "old.db");
    const old = new Database(path);
    old.exec(`CREATE TABLE paper_positions (
      id INTEGER PRIMARY KEY AUTOINCREMENT, journal_id INTEGER, pool_address TEXT NOT NULL,
      pool_name TEXT NOT NULL, mint_x TEXT NOT NULL, mint_y TEXT NOT NULL, size_usd REAL NOT NULL,
      value_usd REAL NOT NULL, entry_price REAL NOT NULL, range_low REAL NOT NULL, range_high REAL NOT NULL,
      fee_apr REAL NOT NULL, accrued_fees REAL NOT NULL DEFAULT 0, ever_out INTEGER NOT NULL DEFAULT 0,
      opened_at_sec INTEGER NOT NULL, last_mark_sec INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'OPEN');
      INSERT INTO paper_positions (pool_address,pool_name,mint_x,mint_y,size_usd,value_usd,entry_price,
        range_low,range_high,fee_apr,opened_at_sec,last_mark_sec)
      VALUES ('a','OLD-USDC','x','${USDC}',100,100,1,0.9,1.1,3.65,0,0);`);
    old.close();

    const broker = new PaperBroker(path, 1000);
    const [legacy] = broker.listOpen();
    expect(legacy!.feeFactor).toBeUndefined();
    expect(legacy!.outOfRangeSinceSec).toBeNull();
    broker.markAll(price(1), 86_400, undefined, rate(0.5));
    expect(broker.listOpen()[0]!.accruedFeesUsd).toBeCloseTo(100 * 3.65 / 365, 6); // APR d'entrée, pas le taux horaire
  });
});

function pool(o: Partial<Pool> = {}): Pool {
  return {
    address: "pool-A", name: "TOK-USDC", mintX: "tok", mintY: USDC, binStep: 20, baseFeePct: 0.2,
    liquidityUsd: 50_000, currentPrice: 100, apr: 0, volume24h: 100_000, fees24h: 200, feeTvl24h: 0.4,
    feeTvl1h: 0.05, isVerified: true, isBlacklisted: false, ...o,
  };
}

function clients(journal: TradeJournal, p: Pool): ProductionClients {
  return {
    market: { getPair: async () => p },
    oracle: { getUsdPrice: async () => 1, getUsdPrices: async () => ({}) },
    journal,
  } as unknown as ProductionClients;
}

describe("manageLivePositions — fees au taux horaire de l'API", () => {
  it("le fee_tvl_ratio 1h de l'API est en % : 0,05 = 0,05 % de la TVL sur l'heure", async () => {
    const { broker, journal } = setup();
    openOne(broker, journal, Math.floor(Date.now() / 1000) - HOUR);
    await manageLivePositions(broker, clients(journal, pool({ feeTvl1h: 0.05 })));
    // 100 $ × facteur 1 × 0,0005 × 1 h = 0,05 $ (et non 5 $ si le % était lu comme une fraction)
    expect(broker.listOpen()[0]!.accruedFeesUsd).toBeCloseTo(0.05, 3);
  });
});

describe("createPaperDeps — la position garde le facteur de concentration de l'analyse", () => {
  const proposal = (feeConcentration?: number) =>
    ({
      candidate: { pool: pool(), estimatedFeeApr: 3, feeConcentration, score: 0, reasons: [] },
      analysis: { suggestedRange: { priceLow: 95, priceHigh: 105 } },
      risk: { recommendedSizeUsd: 50 },
      plan: { shape: "spot", rangeLow: 95, rangeHigh: 105 },
    }) as unknown as Proposal;

  it("facteur mesuré on-chain → fees horaires × facteur", async () => {
    const { broker, journal } = setup();
    await createPaperDeps(broker, clients(journal, pool())).executePosition(proposal(1.7), 1);
    expect(broker.listOpen()[0]!.feeFactor).toBe(1.7);
  });

  it("facteur absent (non mesuré) → 1", async () => {
    const { broker, journal } = setup();
    await createPaperDeps(broker, clients(journal, pool())).executePosition(proposal(), 1);
    expect(broker.listOpen()[0]!.feeFactor).toBe(1);
  });
});

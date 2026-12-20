import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { PortfolioSnapshot, PortfolioPosition } from "../types.js";
import type { TradeJournal } from "../journal/journal.js";
import {
  markPaperPosition,
  paperCloseOutcome,
  paperExitReason,
  type PaperExitRules,
  type PaperPosition,
} from "./paperPnl.js";
import { config } from "../config.js";
import { trackDailyLoss } from "../risk/dailyLoss.js";
import type { PositionShape } from "../analytics/positionPlan.js";

/** Règles de sortie du live (même configuration) appliquées au paper. */
export function paperExitRulesFromConfig(c = config): PaperExitRules {
  return {
    holdingDays: c.PAPER_HOLDING_DAYS,
    takeProfitPct: c.TAKE_PROFIT_PCT,
    stopLossPct: c.STOP_LOSS_PCT,
    rebalanceOutOfRangeMin: c.REBALANCE_OUT_OF_RANGE_MIN,
    rebalanceMinFeesUsd: c.REBALANCE_MIN_FEES_USD,
    closeIfOutOfRangeH: c.CLOSE_IF_OUT_OF_RANGE_H,
  };
}

/** Position papier clôturée par `closeExits`. */
export interface PaperClose {
  poolName: string;
  reason: string;
  realizedPnlUsd: number;
}

/**
 * Broker de paper trading : tient des positions simulées persistées, les marque
 * au marché et les clôture selon les règles du live. Aucune transaction réelle.
 *
 * Partage le fichier SQLite du journal pour que `recordOutcome` boucle l'issue
 * sur l'entrée ENTER d'origine (alimente l'Agent 5).
 */
export class PaperBroker {
  private db: Database.Database;

  constructor(dbPath: string = config.JOURNAL_DB_PATH, initialCashUsd = config.INITIAL_CASH_USD) {
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    this.db.pragma("journal_mode = WAL");
    this.init(initialCashUsd);
  }

  private init(initialCashUsd: number): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS paper_positions (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        journal_id    INTEGER,
        pool_address  TEXT NOT NULL,
        pool_name     TEXT NOT NULL,
        mint_x        TEXT NOT NULL,
        mint_y        TEXT NOT NULL,
        size_usd      REAL NOT NULL,
        value_usd     REAL NOT NULL,
        entry_price   REAL NOT NULL,
        range_low     REAL NOT NULL,
        range_high    REAL NOT NULL,
        fee_apr       REAL NOT NULL,
        accrued_fees  REAL NOT NULL DEFAULT 0,
        ever_out      INTEGER NOT NULL DEFAULT 0,
        opened_at_sec INTEGER NOT NULL,
        last_mark_sec INTEGER NOT NULL,
        status        TEXT NOT NULL DEFAULT 'OPEN'
      );
      CREATE TABLE IF NOT EXISTS paper_meta (key TEXT PRIMARY KEY, value REAL NOT NULL);
    `);
    // Migration : forme de position + bin step (bases créées avant la bid-ask)
    const cols = (this.db.prepare(`PRAGMA table_info(paper_positions)`).all() as Array<{ name: string }>)
      .map((c) => c.name);
    if (!cols.includes("shape")) {
      this.db.exec(`ALTER TABLE paper_positions ADD COLUMN shape TEXT NOT NULL DEFAULT 'spot'`);
    }
    if (!cols.includes("bin_step")) {
      this.db.exec(`ALTER TABLE paper_positions ADD COLUMN bin_step INTEGER NOT NULL DEFAULT 0`);
    }
    if (!cols.includes("quote_usd_entry")) {
      this.db.exec(`ALTER TABLE paper_positions ADD COLUMN quote_usd_entry REAL NOT NULL DEFAULT 0`);
    }
    // Fees horaires : facteur de concentration (0 = position antérieure, APR d'entrée)
    if (!cols.includes("fee_factor")) {
      this.db.exec(`ALTER TABLE paper_positions ADD COLUMN fee_factor REAL NOT NULL DEFAULT 0`);
    }
    // Sorties du live : début de la sortie de range en cours (NULL = dans le range)
    if (!cols.includes("oor_since_sec")) {
      this.db.exec(`ALTER TABLE paper_positions ADD COLUMN oor_since_sec INTEGER`);
    }
    if (!this.db.prepare(`SELECT 1 FROM paper_meta WHERE key='cash'`).get()) {
      const set = this.db.prepare(`INSERT INTO paper_meta(key,value) VALUES(?,?)`);
      set.run("cash", initialCashUsd);
      set.run("peak_nav", initialCashUsd);
    }
  }

  private meta(key: string): number {
    const r = this.db.prepare(`SELECT value FROM paper_meta WHERE key=?`).get(key) as
      | { value: number }
      | undefined;
    return r?.value ?? 0;
  }
  private setMeta(key: string, value: number): void {
    this.db
      .prepare(`INSERT INTO paper_meta(key,value) VALUES(?,?)
                ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
      .run(key, value);
  }

  /** Ouvre une position simulée (engage le cash). */
  open(p: {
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
    nowSec: number;
    shape?: PositionShape;
    binStep?: number;
    /** Prix USD du quote à l'ouverture (valorisation USD des pools non stables). */
    quoteUsdEntry?: number;
    /**
     * Facteur de concentration des fees (fees horaires × facteur). Absent : APR
     * d'entrée figé (ancien modèle, gardé pour la compatibilité).
     */
    feeFactor?: number;
  }): number {
    const cash = this.meta("cash");
    if (p.sizeUsd > cash) throw new Error("Cash papier insuffisant");
    const info = this.db
      .prepare(
        `INSERT INTO paper_positions
         (journal_id,pool_address,pool_name,mint_x,mint_y,size_usd,value_usd,
          entry_price,range_low,range_high,fee_apr,opened_at_sec,last_mark_sec,shape,bin_step,quote_usd_entry,fee_factor)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(
        p.journalId ?? null, p.poolAddress, p.poolName, p.mintX, p.mintY,
        p.sizeUsd, p.sizeUsd, p.entryPrice, p.rangeLow, p.rangeHigh,
        p.feeAprAnnual, p.nowSec, p.nowSec, p.shape ?? "spot", p.binStep ?? 0, p.quoteUsdEntry ?? 0,
        p.feeFactor ?? 0
      );
    this.setMeta("cash", cash - p.sizeUsd);
    return Number(info.lastInsertRowid);
  }

  /** Positions ouvertes (état complet pour le marquage). */
  listOpen(): PaperPosition[] {
    const rows = this.db
      .prepare(`SELECT * FROM paper_positions WHERE status='OPEN'`)
      .all() as Record<string, unknown>[];
    return rows.map(rowToPosition);
  }

  /**
   * Marque toutes les positions ouvertes au prix courant fourni.
   * `hourlyFeeRateOf` : part de la TVL versée en fees par la pool sur la dernière
   * heure (fraction) — base des fees des positions au modèle horaire.
   */
  markAll(
    priceOf: (poolAddress: string) => number | undefined,
    nowSec: number,
    quoteUsdOf?: (mint: string) => number | undefined,
    hourlyFeeRateOf?: (poolAddress: string) => number | undefined
  ): void {
    for (const pos of this.listOpen()) {
      const price = priceOf(pos.poolAddress);
      if (price === undefined) continue;
      const mark = markPaperPosition(pos, price, nowSec, quoteUsdOf?.(pos.mintY), hourlyFeeRateOf?.(pos.poolAddress));
      this.db
        .prepare(
          `UPDATE paper_positions
           SET value_usd=?, accrued_fees=?, ever_out=?, last_mark_sec=?, oor_since_sec=?
           WHERE id=?`
        )
        .run(
          mark.markValueUsd,
          mark.accruedFeesUsd,
          pos.everOutOfRange || !mark.inRange ? 1 : 0,
          nowSec,
          mark.outOfRangeSinceSec,
          pos.id
        );
    }
  }

  /**
   * Clôture les positions selon les règles du live (paperExitReason : rebalancing
   * hors range, position morte, TP/SL, échéance), à appeler juste après markAll.
   * Réalise le PnL coût d'aller-retour déduit (`costPct`, % de la mise), rend le
   * cash et boucle l'issue sur le journal (recordOutcome), motif compris.
   */
  closeExits(
    priceOf: (poolAddress: string) => number | undefined,
    nowSec: number,
    journal: TradeJournal,
    quoteUsdOf?: (mint: string) => number | undefined,
    rules: PaperExitRules = paperExitRulesFromConfig(),
    costPct: number = config.PAPER_TRADE_COST_PCT
  ): PaperClose[] {
    const closed: PaperClose[] = [];
    for (const pos of this.listOpen()) {
      const price = priceOf(pos.poolAddress);
      if (price === undefined) continue;
      const mark = markPaperPosition(pos, price, nowSec, quoteUsdOf?.(pos.mintY));
      const reason = paperExitReason(pos, mark, nowSec, rules);
      if (reason === null) continue;
      const outcome = paperCloseOutcome(pos, mark, nowSec, costPct);

      this.db
        .prepare(`UPDATE paper_positions SET status='CLOSED', value_usd=0 WHERE id=?`)
        .run(pos.id);
      this.setMeta("cash", this.meta("cash") + mark.markValueUsd - outcome.costUsd);

      if (pos.journalId !== undefined) {
        journal.recordOutcome(pos.journalId, {
          realizedPnlUsd: outcome.realizedPnlUsd,
          feesCollectedUsd: outcome.feesCollectedUsd,
          wentOutOfRange: outcome.wentOutOfRange,
          holdingDays: outcome.holdingDays,
          notes: `paper — ${reason}`,
        });
      }
      closed.push({ poolName: pos.poolName, reason, realizedPnlUsd: outcome.realizedPnlUsd });
    }
    return closed;
  }

  /** Photo du portefeuille papier pour l'agent de risque. */
  snapshot(): PortfolioSnapshot {
    const open = this.listOpen();
    const positions: PortfolioPosition[] = open.map((p) => ({
      poolAddress: p.poolAddress,
      poolName: p.poolName,
      mintX: p.mintX,
      mintY: p.mintY,
      sizeUsd: p.sizeUsd,
      valueUsd: this.valueOf(p.id!),
    }));
    const cashUsd = this.meta("cash");
    const deployedUsd = positions.reduce((s, p) => s + p.valueUsd, 0);
    const navUsd = cashUsd + deployedUsd;
    let peak = this.meta("peak_nav");
    if (navUsd > peak) {
      peak = navUsd;
      this.setMeta("peak_nav", peak);
    }
    const drawdownPct = peak > 0 ? ((peak - navUsd) / peak) * 100 : 0;
    const exposureByPool: Record<string, number> = {};
    for (const p of positions) {
      exposureByPool[p.poolAddress] = (exposureByPool[p.poolAddress] ?? 0) + p.valueUsd;
    }
    const dailyLossPct = trackDailyLoss((k) => this.meta(k), (k, v) => this.setMeta(k, v), navUsd);
    return { navUsd, cashUsd, deployedUsd, peakNavUsd: peak, drawdownPct, dailyLossPct, positions, exposureByPool };
  }

  private valueOf(id: number): number {
    const r = this.db.prepare(`SELECT value_usd FROM paper_positions WHERE id=?`).get(id) as
      | { value_usd: number }
      | undefined;
    return r?.value_usd ?? 0;
  }

  close(): void {
    this.db.close();
  }
}

function rowToPosition(r: Record<string, unknown>): PaperPosition {
  return {
    id: r.id as number,
    journalId: (r.journal_id as number) ?? undefined,
    poolAddress: r.pool_address as string,
    poolName: r.pool_name as string,
    mintX: r.mint_x as string,
    mintY: r.mint_y as string,
    sizeUsd: r.size_usd as number,
    entryPrice: r.entry_price as number,
    rangeLow: r.range_low as number,
    rangeHigh: r.range_high as number,
    feeAprAnnual: r.fee_apr as number,
    accruedFeesUsd: r.accrued_fees as number,
    everOutOfRange: Boolean(r.ever_out),
    openedAtSec: r.opened_at_sec as number,
    lastMarkAtSec: r.last_mark_sec as number,
    shape: (r.shape as PositionShape | undefined) ?? "spot",
    binStep: (r.bin_step as number | undefined) || undefined,
    quoteUsdEntry: (r.quote_usd_entry as number | undefined) || undefined,
    feeFactor: (r.fee_factor as number | undefined) || undefined,
    outOfRangeSinceSec: (r.oor_since_sec as number | null | undefined) ?? null,
  };
}

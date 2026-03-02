// ============================================================
// Misaka Network - Supply Ledger
// ============================================================
// stMISAKA is a bridge-backed wrapped token. Supply rules:
//
//   MINT (supply increase):
//     ONLY via Deposit TX (Solana lock → Misaka mint)
//     Genesis deposits = bridge-backed initial supply
//
//   BURN (supply decrease):
//     Via Withdraw TX (Misaka burn → Solana unlock)
//
//   COINBASE:
//     Redistributes collected fees. NEVER increases supply.
//
//   Invariant:
//     circulating = totalMinted - totalBurned
//     UTXO sum    ≤ circulating  (equality if no dust)
// ============================================================

import { Transaction, TransactionType } from '../types';

export interface SupplySnapshot {
  /** Total ever minted (sum of all DEPOSIT outputs) */
  totalMinted: number;
  /** Total ever burned (sum of all WITHDRAW burn outputs) */
  totalBurned: number;
  /** Current circulating supply */
  circulating: number;
  /** Number of deposit events */
  depositCount: number;
  /** Number of withdraw events */
  withdrawCount: number;
}

export class SupplyLedger {
  private _totalMinted = 0;
  private _totalBurned = 0;
  private _depositCount = 0;
  private _withdrawCount = 0;

  get totalMinted(): number { return this._totalMinted; }
  get totalBurned(): number { return this._totalBurned; }
  get circulating(): number { return this._totalMinted - this._totalBurned; }
  get depositCount(): number { return this._depositCount; }
  get withdrawCount(): number { return this._withdrawCount; }

  /** Record a deposit (Solana → Misaka mint). Returns minted amount. */
  recordDeposit(tx: Transaction): number {
    if (tx.type !== TransactionType.DEPOSIT && tx.type !== TransactionType.COINBASE) {
      throw new Error(`SupplyLedger.recordDeposit: wrong type ${tx.type}`);
    }
    // For DEPOSIT: all outputs are newly minted tokens
    // For genesis COINBASE at height 0: treated as initial supply
    const minted = tx.outputs.reduce((s, o) => s + o.amount, 0);
    this._totalMinted += minted;
    this._depositCount++;
    return minted;
  }

  /** Record a withdraw (Misaka burn → Solana unlock). Returns burned amount. */
  recordWithdraw(tx: Transaction): number {
    if (tx.type !== TransactionType.WITHDRAW) {
      throw new Error(`SupplyLedger.recordWithdraw: wrong type ${tx.type}`);
    }
    // First output = burn address (0x000...0)
    const burned = tx.outputs[0].amount;
    this._totalBurned += burned;
    this._withdrawCount++;
    return burned;
  }

  /** Revert a deposit */
  revertDeposit(tx: Transaction): void {
    const minted = tx.outputs.reduce((s, o) => s + o.amount, 0);
    this._totalMinted -= minted;
    this._depositCount--;
  }

  /** Revert a withdraw */
  revertWithdraw(tx: Transaction): void {
    const burned = tx.outputs[0].amount;
    this._totalBurned -= burned;
    this._withdrawCount--;
  }

  /** Get snapshot for RPC / display */
  getSnapshot(): SupplySnapshot {
    return {
      totalMinted: this._totalMinted,
      totalBurned: this._totalBurned,
      circulating: this.circulating,
      depositCount: this._depositCount,
      withdrawCount: this._withdrawCount,
    };
  }

  /** Load from snapshot */
  loadFromSnapshot(snap: SupplySnapshot): void {
    this._totalMinted = snap.totalMinted;
    this._totalBurned = snap.totalBurned;
    this._depositCount = snap.depositCount;
    this._withdrawCount = snap.withdrawCount;
  }
}

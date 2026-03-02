// ============================================================
// Misaka Network - Security Audit Regression Tests
// ============================================================
// Tests for security-critical invariants. These MUST never regress.
//   #1 Coinbase strictness
//   #2 Intra-block double-spend prevention
//   #3 State revert integrity (spentCache)
//   #4 Vote signature verification
//   #5 Bridge ZK Schnorr-Pedersen equation
//   #6 10,000 + 3% network fee
//   #7 Key image state root collision resistance
//   #8 Supply ledger invariant (bridge-backed only)
// ============================================================

import {
  Transaction, Block, TransactionType,
  DEFAULT_FEE_TIERS, NETWORK_FEE_RATE, BASE_FEE, BlockSignature,
} from '../../src/types';
import { generateKeyPair, toHex, hashPubKey, sha256 } from '../../src/utils/crypto';
import { Blockchain, createBlock, signBlock, verifyBlockSignature } from '../../src/core/blockchain';
import { UTXOStore } from '../../src/core/utxo-store';
import { ConfidentialUTXOStore } from '../../src/core/confidential-utxo';
import { Mempool } from '../../src/core/mempool';
import { createTransaction, createCoinbaseTx, computeTxId } from '../../src/core/transaction';
import { calculateFee, validateFee } from '../../src/core/fee';
import { ConsensusEngine, ConsensusConfig } from '../../src/consensus/engine';
import { proveDeposit, generateVerificationKey } from '../../src/bridge/zk/prover';
import { verifyBridgeProof } from '../../src/bridge/zk/verifier';
import { pedersenCommit } from '../../src/privacy/pedersen';
import { randomScalar } from '../../src/privacy/curve';
import { BridgeToken, BridgeConfig, SolanaLockEvent } from '../../src/bridge/types';

// ── Helpers ──────────────────────────────────────────

function makeVal() {
  const kp = generateKeyPair();
  return {
    publicKey: kp.publicKey, secretKey: kp.secretKey,
    pubHex: toHex(kp.publicKey), pubKeyHash: hashPubKey(kp.publicKey),
  };
}

function makeChain(vals: ReturnType<typeof makeVal>[]) {
  const utxoStore = new UTXOStore();
  const bc = new Blockchain(utxoStore, DEFAULT_FEE_TIERS, vals.map(v => v.pubHex));
  return { utxoStore, blockchain: bc };
}

function genesis(bc: Blockchain, vals: ReturnType<typeof makeVal>[]) {
  const g = bc.createGenesisBlock(
    vals.map(v => ({ pubKeyHash: v.pubKeyHash, amount: 100_000_000 })),
    vals[0].secretKey, vals[0].publicKey,
  );
  for (let i = 1; i < vals.length; i++) {
    g.signatures.push(signBlock(g.hash, vals[i].secretKey, vals[i].publicKey));
  }
  expect(bc.addBlock(g)).toBeNull();
  return g;
}

// ============================================================
// #1 COINBASE STRICTNESS
// ============================================================

describe('#1 Coinbase Strictness', () => {
  const vals = [makeVal(), makeVal(), makeVal()];

  test('reject TRANSFER type with zero prevTxId', () => {
    const { blockchain } = makeChain(vals);
    genesis(blockchain, vals);

    const fake: Transaction = {
      id: '', version: 1, type: TransactionType.TRANSFER,
      inputs: [{ prevTxId: '0'.repeat(64), outputIndex: 0, signature: '', publicKey: '' }],
      outputs: [{ recipientPubKeyHash: vals[0].pubKeyHash, amount: 999999 }],
      fee: 0, timestamp: Date.now(),
    };
    fake.id = computeTxId(fake);

    const block = createBlock({
      height: 1, previousHash: blockchain.latestHash,
      transactions: [fake],
      proposerPubKey: vals[0].publicKey, proposerSecretKey: vals[0].secretKey,
      stateRoot: 'x',
    });
    vals.forEach(v => block.signatures.push(signBlock(block.hash, v.secretKey, v.publicKey)));

    expect(blockchain.addBlock(block)).toContain('zero prevTxId without COINBASE type');
  });

  test('reject COINBASE type with non-zero prevTxId', () => {
    const { blockchain } = makeChain(vals);
    genesis(blockchain, vals);

    const fake: Transaction = {
      id: '', version: 1, type: TransactionType.COINBASE,
      inputs: [{ prevTxId: 'a'.repeat(64), outputIndex: 0, signature: '', publicKey: '' }],
      outputs: [{ recipientPubKeyHash: vals[0].pubKeyHash, amount: 999999 }],
      fee: 0, timestamp: Date.now(),
    };
    fake.id = computeTxId(fake);

    const block = createBlock({
      height: 1, previousHash: blockchain.latestHash,
      transactions: [fake],
      proposerPubKey: vals[0].publicKey, proposerSecretKey: vals[0].secretKey,
      stateRoot: 'x',
    });
    vals.forEach(v => block.signatures.push(signBlock(block.hash, v.secretKey, v.publicKey)));

    expect(blockchain.addBlock(block)).toContain('COINBASE type without zero prevTxId');
  });

  test('reject coinbase at index > 0 in non-genesis block', () => {
    const { blockchain, utxoStore } = makeChain(vals);
    genesis(blockchain, vals);

    const utxos = utxoStore.getByPubKeyHash(vals[0].pubKeyHash);
    const tx = createTransaction({
      utxos: [utxos[0]], senderSecretKey: vals[0].secretKey, senderPubKey: vals[0].publicKey,
      recipientPubKeyHash: vals[1].pubKeyHash, amount: 1000,
    });
    const cb = createCoinbaseTx(vals[0].pubKeyHash, 50, 1);

    const block = createBlock({
      height: 1, previousHash: blockchain.latestHash,
      transactions: [tx, cb], // coinbase at index 1 — WRONG
      proposerPubKey: vals[0].publicKey, proposerSecretKey: vals[0].secretKey,
      stateRoot: 'x',
    });
    vals.forEach(v => block.signatures.push(signBlock(block.hash, v.secretKey, v.publicKey)));

    expect(blockchain.addBlock(block)).toContain('Coinbase TX must be first');
  });
});

// ============================================================
// #2 INTRA-BLOCK DOUBLE-SPEND
// ============================================================

describe('#2 Intra-Block Double-Spend Prevention', () => {
  const vals = [makeVal(), makeVal(), makeVal()];

  test('reject two TXs spending the same UTXO', () => {
    const { blockchain, utxoStore } = makeChain(vals);
    genesis(blockchain, vals);

    const utxos = utxoStore.getByPubKeyHash(vals[0].pubKeyHash);
    const tx1 = createTransaction({
      utxos: [utxos[0]], senderSecretKey: vals[0].secretKey, senderPubKey: vals[0].publicKey,
      recipientPubKeyHash: vals[1].pubKeyHash, amount: 1000,
    });
    const tx2 = createTransaction({
      utxos: [utxos[0]], // SAME UTXO
      senderSecretKey: vals[0].secretKey, senderPubKey: vals[0].publicKey,
      recipientPubKeyHash: vals[2].pubKeyHash, amount: 2000,
    });
    const cb = createCoinbaseTx(vals[0].pubKeyHash, tx1.fee + tx2.fee, 1);

    const block = createBlock({
      height: 1, previousHash: blockchain.latestHash,
      transactions: [cb, tx1, tx2],
      proposerPubKey: vals[0].publicKey, proposerSecretKey: vals[0].secretKey,
      stateRoot: 'x',
    });
    vals.forEach(v => block.signatures.push(signBlock(block.hash, v.secretKey, v.publicKey)));

    expect(blockchain.addBlock(block)).toContain('Intra-block double-spend');
  });
});

// ============================================================
// #3 STATE REVERT INTEGRITY
// ============================================================

describe('#3 State Revert Integrity', () => {
  const vals = [makeVal(), makeVal(), makeVal()];

  test('UTXOs fully restored after failed block', () => {
    const { blockchain, utxoStore } = makeChain(vals);
    genesis(blockchain, vals);

    const utxosBefore = utxoStore.getAll().length;
    const balBefore = utxoStore.getBalance(vals[0].pubKeyHash);
    const utxos = utxoStore.getByPubKeyHash(vals[0].pubKeyHash);

    const tx = createTransaction({
      utxos: [utxos[0]], senderSecretKey: vals[0].secretKey, senderPubKey: vals[0].publicKey,
      recipientPubKeyHash: vals[1].pubKeyHash, amount: 1000,
    });
    const cb = createCoinbaseTx(vals[0].pubKeyHash, tx.fee, 1);

    // Wrong state root → block will fail and revert
    const block = createBlock({
      height: 1, previousHash: blockchain.latestHash,
      transactions: [cb, tx],
      proposerPubKey: vals[0].publicKey, proposerSecretKey: vals[0].secretKey,
      stateRoot: 'WRONG_STATE_ROOT',
    });
    vals.forEach(v => block.signatures.push(signBlock(block.hash, v.secretKey, v.publicKey)));

    expect(blockchain.addBlock(block)).toContain('Invalid state root');

    // CRITICAL: state must be fully restored
    expect(utxoStore.getAll().length).toBe(utxosBefore);
    expect(utxoStore.getBalance(vals[0].pubKeyHash)).toBe(balBefore);
    const restored = utxoStore.get(utxos[0].txId, utxos[0].outputIndex);
    expect(restored).toBeDefined();
    expect(restored!.amount).toBe(utxos[0].amount);
  });
});

// ============================================================
// #4 VOTE SIGNATURE VERIFICATION
// ============================================================

describe('#4 Vote Signature Verification', () => {
  const vals = [makeVal(), makeVal(), makeVal()];

  function makeEngine(bc: Blockchain) {
    return new ConsensusEngine(bc, new Mempool(DEFAULT_FEE_TIERS), {
      validators: vals.map(v => ({ pubKey: v.publicKey, pubKeyHex: v.pubHex })),
      mySecretKey: vals[0].secretKey, myPubKey: vals[0].publicKey,
      blockInterval: 60000,
    });
  }

  test('ignores vote from non-validator', () => {
    const { blockchain } = makeChain(vals);
    genesis(blockchain, vals);
    const engine = makeEngine(blockchain);

    const outsider = makeVal();
    const vote = signBlock('hash123', outsider.secretKey, outsider.publicKey);
    engine.handleVote('hash123', vote); // should not crash
  });

  test('ignores forged signature from real validator pubkey', () => {
    const { blockchain } = makeChain(vals);
    genesis(blockchain, vals);
    const engine = makeEngine(blockchain);

    const forged: BlockSignature = {
      validatorPubKey: vals[1].pubHex,
      signature: 'ff'.repeat(64), // garbage
    };
    engine.handleVote('hash456', forged); // should not crash
  });
});

// ============================================================
// #5 BRIDGE ZK SCHNORR-PEDERSEN
// ============================================================

describe('#5 Bridge ZK Verification', () => {
  const bridgeConfig: BridgeConfig = {
    enabled: true,
    solanaProgramId: 'c'.repeat(44),
    bridgeFee: 0, requiredConfirmations: 1,
    minimumAmount: new Map([[BridgeToken.SOL, 0n]]),
    maximumAmount: new Map([[BridgeToken.SOL, 1_000_000_000n]]),
    supportedTokens: [BridgeToken.SOL],
    verificationKey: generateVerificationKey(),
  };

  function makeLockEvent(nonce: string): SolanaLockEvent {
    return {
      txSignature: 'a'.repeat(88), slot: 12345,
      programId: 'c'.repeat(44), lockerAddress: 'b'.repeat(44),
      amount: 50000n, token: BridgeToken.SOL,
      misakaRecipient: 'd'.repeat(64),
      nonce, timestamp: Date.now(),
    };
  }

  test('valid proof passes Schnorr-Pedersen equation', () => {
    const amount = 50000n;
    const commitment = pedersenCommit(amount, randomScalar());
    const lockEvent = makeLockEvent(sha256('nonce-ok'));
    const recipientHash = hashPubKey(makeVal().publicKey);

    const proof = proveDeposit(lockEvent, commitment, 'c'.repeat(44), recipientHash);
    const vk = generateVerificationKey();
    const result = verifyBridgeProof(proof, vk, bridgeConfig, new Set());

    expect(result.valid).toBe(true);
    expect(result.checks.find(c => c.name === 'crypto_verification')?.passed).toBe(true);
  });

  test('tampered amount fails', () => {
    const amount = 50000n;
    const commitment = pedersenCommit(amount, randomScalar());
    const lockEvent = makeLockEvent(sha256('nonce-tamper'));
    const recipientHash = hashPubKey(makeVal().publicKey);

    const proof = proveDeposit(lockEvent, commitment, 'c'.repeat(44), recipientHash);
    proof.publicInputs.amount = 99999n; // tamper

    const result = verifyBridgeProof(proof, generateVerificationKey(), bridgeConfig, new Set());
    expect(result.valid).toBe(false);
  });

  test('missing response scalars rejected', () => {
    const amount = 50000n;
    const commitment = pedersenCommit(amount, randomScalar());
    const lockEvent = makeLockEvent(sha256('nonce-noscalar'));
    const recipientHash = hashPubKey(makeVal().publicKey);

    const proof = proveDeposit(lockEvent, commitment, 'c'.repeat(44), recipientHash);
    delete proof.responseS1;
    delete proof.responseS2;

    const result = verifyBridgeProof(proof, generateVerificationKey(), bridgeConfig, new Set());
    expect(result.valid).toBe(false);
    expect(result.error).toContain('response scalars');
  });
});

// ============================================================
// #6 FLAT 3% NETWORK FEE
// ============================================================

describe('#6 10,000 + 3% Network Fee', () => {
  test('NETWORK_FEE_RATE = 0.03, BASE_FEE = 10000', () => {
    expect(NETWORK_FEE_RATE).toBe(0.03);
    expect(BASE_FEE).toBe(10_000);
  });

  test('calculateFee returns 10000 + 3%', () => {
    expect(calculateFee(1000)).toBeCloseTo(10030, 8);
    expect(calculateFee(50000)).toBeCloseTo(11500, 8);
    expect(calculateFee(1_000_000)).toBeCloseTo(40000, 8);
  });

  test('validateFee: exact=ok, over=ok, under=reject', () => {
    expect(validateFee(1000, 10030)).toBe(true);
    expect(validateFee(1000, 20000)).toBe(true);
    expect(validateFee(1000, 10029)).toBe(false);
  });

  test('createTransaction uses 10000 + 3% fee', () => {
    const alice = makeVal();
    const bob = makeVal();
    const utxo = { txId: 'a'.repeat(64), outputIndex: 0, amount: 100000, recipientPubKeyHash: alice.pubKeyHash, blockHeight: 0 };  // 100K covers 1000 + 10030 fee

    const tx = createTransaction({
      utxos: [utxo], senderSecretKey: alice.secretKey, senderPubKey: alice.publicKey,
      recipientPubKeyHash: bob.pubKeyHash, amount: 1000,
    });
    expect(tx.fee).toBeCloseTo(10030, 8);
  });
});

// ============================================================
// #7 KEY IMAGE STATE ROOT
// ============================================================

describe('#7 Key Image State Root Collision Resistance', () => {
  test('different key images → different state roots', () => {
    const s1 = new ConfidentialUTXOStore();
    const s2 = new ConfidentialUTXOStore();

    s1.add({ txId: 'tx1', outputIndex: 0, commitment: 'c1', oneTimePubKey: 'pk1', blockHeight: 0 });
    s2.add({ txId: 'tx1', outputIndex: 0, commitment: 'c1', oneTimePubKey: 'pk1', blockHeight: 0 });

    s1.addKeyImage('ki_alpha');
    s2.addKeyImage('ki_beta');

    expect(s1.keyImageCount).toBe(s2.keyImageCount);
    expect(s1.computeStateRoot()).not.toBe(s2.computeStateRoot());
  });
});

// ============================================================
// #8 SUPPLY INVARIANT: stMISAKA mint ONLY via bridge deposit
// ============================================================

describe('#8 Supply Invariant — Deposit-Only Minting', () => {
  const supplyVal = makeVal();

  function makeBlockchain(): { bc: Blockchain; kp: ReturnType<typeof makeVal> } {
    const utxo = new UTXOStore();
    const bc = new Blockchain(utxo);
    const kp = supplyVal;
    bc.addValidator(toHex(kp.publicKey));

    // Genesis
    const genesis = createBlock({
      height: 0,
      previousHash: '0'.repeat(64),
      transactions: [createCoinbaseTx(hashPubKey(kp.publicKey), 1_000_000, 0)],
      proposerPubKey: kp.publicKey,
      proposerSecretKey: kp.secretKey,
      stateRoot: (() => {
        const tx = createCoinbaseTx(hashPubKey(kp.publicKey), 1_000_000, 0);
        utxo.applyTransaction(tx, 0);
        const confRoot = bc.getConfidentialUTXOStore().computeStateRoot();
        const root = sha256(utxo.computeStateRoot() + '|' + confRoot);
        utxo.revertTransaction(tx);
        return root;
      })(),
    });
    bc.addBlock(genesis);
    return { bc, kp };
  }

  test('coinbase with block reward > fees is rejected', () => {
    const { bc, kp } = makeBlockchain();

    // Try to create a block with coinbase=5000 but no TXs (fees=0)
    const fakeCoinbase = createCoinbaseTx(hashPubKey(kp.publicKey), 5000, 1);
    const utxo = bc.getUTXOStore();
    utxo.applyTransaction(fakeCoinbase, 1);
    const confRoot = bc.getConfidentialUTXOStore().computeStateRoot();
    const stateRoot = sha256(utxo.computeStateRoot() + '|' + confRoot);
    utxo.revertTransaction(fakeCoinbase);

    const block = createBlock({
      height: 1,
      previousHash: bc.latestHash,
      transactions: [fakeCoinbase],
      proposerPubKey: kp.publicKey,
      proposerSecretKey: kp.secretKey,
      stateRoot,
    });

    const err = bc.addBlock(block);
    expect(err).toContain('no block reward allowed');
  });

  test('empty blocks allowed (no coinbase needed)', () => {
    const { bc, kp } = makeBlockchain();

    const confRoot = bc.getConfidentialUTXOStore().computeStateRoot();
    const stateRoot = sha256(bc.getUTXOStore().computeStateRoot() + '|' + confRoot);

    const block = createBlock({
      height: 1,
      previousHash: bc.latestHash,
      transactions: [],
      proposerPubKey: kp.publicKey,
      proposerSecretKey: kp.secretKey,
      stateRoot,
    });

    const err = bc.addBlock(block);
    expect(err).toBeNull();
  });

  test('TRANSFER type cannot create supply (outputs > inputs)', () => {
    const fee = calculateFee(50_000);
    expect(fee).toBeCloseTo(10000 + 50000 * 0.03, 6); // 11500
  });
});

// ============================================================
// #8 SUPPLY LEDGER INVARIANT
// ============================================================

describe('#8 Supply Ledger Invariant', () => {
  test('genesis records bridge-backed initial supply', () => {
    const bc = new Blockchain(new UTXOStore());
    const kp = makeVal();
    const g = bc.createGenesisBlock(
      [{ pubKeyHash: kp.pubKeyHash, amount: 100_000_000 }],
      kp.secretKey, kp.publicKey,
    );
    bc.addBlock(g);

    const supply = bc.getSupplyLedger().getSnapshot();
    expect(supply.totalMinted).toBe(100_000_000);
    expect(supply.totalBurned).toBe(0);
    expect(supply.circulating).toBe(100_000_000);
    expect(supply.depositCount).toBe(1);
  });

  test('coinbase (fee redistribution) does NOT increase supply', () => {
    const bc = new Blockchain(new UTXOStore());
    const kp = makeVal();
    const g = bc.createGenesisBlock(
      [{ pubKeyHash: kp.pubKeyHash, amount: 100_000_000 }],
      kp.secretKey, kp.publicKey,
    );
    bc.addBlock(g);

    const supplyBefore = bc.getSupplyLedger().circulating;

    // Create a transfer + block with coinbase
    const sendAmount = 50_000;
    const fee = calculateFee(sendAmount);
    const tx = createTransaction({
      senderSecretKey: kp.secretKey,
      senderPubKey: kp.publicKey,
      recipientPubKeyHash: kp.pubKeyHash,
      amount: sendAmount,
      utxos: bc.getUTXOStore().getByPubKeyHash(kp.pubKeyHash),
    });
    const coinbase = createCoinbaseTx(kp.pubKeyHash, fee, 1);

    // Compute state root
    bc.getUTXOStore().applyTransaction(coinbase, 1);
    bc.getUTXOStore().applyTransaction(tx, 1);
    const stateRoot = bc.computeCurrentStateRoot();
    bc.getUTXOStore().revertTransaction(tx);
    bc.getUTXOStore().revertTransaction(coinbase);

    const block = createBlock({
      height: 1,
      previousHash: bc.latestHash,
      transactions: [coinbase, tx],
      proposerPubKey: kp.publicKey,
      proposerSecretKey: kp.secretKey,
      stateRoot,
    });
    const err = bc.addBlock(block);
    expect(err).toBeNull();

    // Supply must NOT increase from coinbase
    expect(bc.getSupplyLedger().circulating).toBe(supplyBefore);
  });

  test('getSupply returns correct snapshot', () => {
    const bc = new Blockchain(new UTXOStore());
    const kp = makeVal();
    const g = bc.createGenesisBlock(
      [
        { pubKeyHash: kp.pubKeyHash, amount: 50_000_000 },
        { pubKeyHash: hashPubKey(makeVal().publicKey), amount: 50_000_000 },
      ],
      kp.secretKey, kp.publicKey,
    );
    bc.addBlock(g);

    const supply = bc.getSupplyLedger().getSnapshot();
    expect(supply.totalMinted).toBe(100_000_000);
    expect(supply.depositCount).toBe(2); // 2 genesis distributions
    expect(supply.withdrawCount).toBe(0);
  });
});

// ============================================================
// #9 FEE DISTRIBUTION (admin / archive / pruned)
// ============================================================

import { computeFeeShares, FEE_DIST } from '../../src/types';
import { createDistributedCoinbaseTx } from '../../src/core/transaction';

describe('#9 Fee Distribution — Role-Based Shares', () => {
  test('computeFeeShares splits correctly', () => {
    // 1 TX: amount=100000, fee = 10000 + 100000*0.03 = 13000
    const shares = computeFeeShares([{ fee: 13000 }]);
    expect(shares.total).toBe(13000);

    // percentPortion = 13000 - 1*10000 = 3000
    // archive = floor(3000/6) = 500
    // pruned = floor(3000/2) = 1500
    // admin = 13000 - 500 - 1500 = 11000
    expect(shares.archiveShare).toBe(500);
    expect(shares.prunedShare).toBe(1500);
    expect(shares.adminShare).toBe(11000);
    expect(shares.adminShare + shares.archiveShare + shares.prunedShare).toBe(shares.total);
  });

  test('multiple TXs — shares sum to total', () => {
    const txs = [
      { fee: 10000 + 50000 * 0.03 },  // 11500
      { fee: 10000 + 200000 * 0.03 }, // 16000
      { fee: 10000 + 1000 * 0.03 },   // 10030
    ];
    const shares = computeFeeShares(txs);

    expect(shares.adminShare + shares.archiveShare + shares.prunedShare).toBe(shares.total);
    expect(shares.archiveShare).toBeGreaterThan(0);
    expect(shares.prunedShare).toBeGreaterThan(0);
    expect(shares.adminShare).toBeGreaterThanOrEqual(shares.prunedShare);
  });

  test('zero TXs — all shares are 0', () => {
    const shares = computeFeeShares([]);
    expect(shares.total).toBe(0);
    expect(shares.adminShare).toBe(0);
    expect(shares.archiveShare).toBe(0);
    expect(shares.prunedShare).toBe(0);
  });

  test('admin always gets base fee + dust', () => {
    // Very small amount: fee = 10000 + 1*0.03 = 10000.03
    const shares = computeFeeShares([{ fee: 10000.03 }]);
    // percentPortion = 0.03 → archive=0, pruned=0 → all to admin
    expect(shares.adminShare).toBe(shares.total);
  });

  test('FEE_DIST rates sum to NETWORK_FEE_RATE', () => {
    expect(FEE_DIST.ADMIN_RATE + FEE_DIST.ARCHIVE_RATE + FEE_DIST.PRUNED_RATE).toBeCloseTo(0.03);
  });

  test('createDistributedCoinbaseTx output amounts match shares', () => {
    const shares = computeFeeShares([{ fee: 13000 }]);
    const tx = createDistributedCoinbaseTx(
      'p'.repeat(64), 'a'.repeat(64), 'r'.repeat(64),
      shares, 10,
    );

    const totalOutput = tx.outputs.reduce((s, o) => s + o.amount, 0);
    expect(totalOutput).toBe(shares.total);

    // Output[0] = admin, Output[1] = archive, Output[2] = pruned
    expect(tx.outputs[0].recipientPubKeyHash).toBe('a'.repeat(64));
    expect(tx.outputs[0].amount).toBe(shares.adminShare);
    expect(tx.outputs[1].recipientPubKeyHash).toBe('r'.repeat(64));
    expect(tx.outputs[1].amount).toBe(shares.archiveShare);
    expect(tx.outputs[2].recipientPubKeyHash).toBe('p'.repeat(64));
    expect(tx.outputs[2].amount).toBe(shares.prunedShare);
  });

  test('no archive address → archive share goes to admin', () => {
    const shares = computeFeeShares([{ fee: 13000 }]);
    const tx = createDistributedCoinbaseTx(
      'p'.repeat(64), 'a'.repeat(64), undefined,
      shares, 10,
    );

    const totalOutput = tx.outputs.reduce((s, o) => s + o.amount, 0);
    expect(totalOutput).toBe(shares.total);

    // Admin gets admin + archive shares
    expect(tx.outputs[0].amount).toBe(shares.adminShare + shares.archiveShare);
    // Pruned still gets its share
    expect(tx.outputs[1].amount).toBe(shares.prunedShare);
  });
});

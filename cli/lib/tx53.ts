// Native Pharos sponsored transactions (EIP-2718 type 0x53).
// Written from PharosNetwork/pharos-proposal, proposals/sponsored_transaction.md, and checked
// against the test vector in that document (tx53.test.ts).
import {
  concatHex,
  fromRlp,
  getAddress,
  hexToBigInt,
  keccak256,
  recoverAddress,
  toRlp,
  type Address,
  type Hex,
} from 'viem';
import { sign } from 'viem/accounts';

export const TX_TYPE: Hex = '0x53';
const PAYER_MAGIC: Hex = '0x00';
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const U64 = 2n ** 64n - 1n;

export interface Tx53Fields {
  chainId: bigint;
  nonce: bigint;
  maxPriorityFeePerGas: bigint;
  maxFeePerGas: bigint;
  gasLimit: bigint;
  to: Address | null; // null = contract creation
  value: bigint;
  data: Hex;
  accessList: { address: Address; storageKeys: Hex[] }[];
  payer: Address;
  payerData: Hex;
}

export interface SignedTx53 extends Tx53Fields {
  yParity: 0 | 1;
  r: bigint;
  s: bigint;
  sender: Address;
  raw: Hex;
  hash: Hex;
}

type Rlp = Hex | Rlp[];

/** Minimal big-endian RLP scalar; zero is the empty string. */
export function rlpInt(v: bigint): Hex {
  if (v < 0n) throw new Error('negative integer');
  if (v === 0n) return '0x';
  const h = v.toString(16);
  return `0x${h.length % 2 ? '0' + h : h}`;
}

function check(tx: Tx53Fields): void {
  const u64: [string, bigint][] = [
    ['chainId', tx.chainId],
    ['nonce', tx.nonce],
    ['maxPriorityFeePerGas', tx.maxPriorityFeePerGas],
    ['maxFeePerGas', tx.maxFeePerGas],
    ['gasLimit', tx.gasLimit],
  ];
  for (const [k, v] of u64) if (v < 0n || v > U64) throw new Error(`${k} must fit uint64`);
  if (tx.maxFeePerGas < tx.maxPriorityFeePerGas) throw new Error('maxFeePerGas < maxPriorityFeePerGas');
  if (hexToBigInt(tx.payer) === 0n) throw new Error('payer must not be the zero address');
}

function body(tx: Tx53Fields): Rlp[] {
  return [
    rlpInt(tx.chainId),
    rlpInt(tx.nonce),
    rlpInt(tx.maxPriorityFeePerGas),
    rlpInt(tx.maxFeePerGas),
    rlpInt(tx.gasLimit),
    tx.to === null ? '0x' : (tx.to.toLowerCase() as Hex),
    rlpInt(tx.value),
    tx.data,
    tx.accessList.map((e) => [e.address.toLowerCase() as Hex, e.storageKeys]),
    tx.payer.toLowerCase() as Hex,
    tx.payerData,
  ];
}

/** keccak256(0x53 ‖ rlp([chain_id … payer, payer_data])), signed by the sender. */
export function senderDigest(tx: Tx53Fields): Hex {
  check(tx);
  return keccak256(concatHex([TX_TYPE, toRlp(body(tx) as never)]));
}

/** keccak256(0x53 ‖ 0x00 ‖ rlp([chain_id, sender, nonce, tip, max_fee, gas_limit])), signed by an EOA payer. */
export function payerDigest(tx: Tx53Fields, sender: Address): Hex {
  const list = [
    rlpInt(tx.chainId),
    sender.toLowerCase() as Hex,
    rlpInt(tx.nonce),
    rlpInt(tx.maxPriorityFeePerGas),
    rlpInt(tx.maxFeePerGas),
    rlpInt(tx.gasLimit),
  ];
  return keccak256(concatHex([TX_TYPE, PAYER_MAGIC, toRlp(list as never)]));
}

function lowS(r: bigint, s: bigint): void {
  if (r === 0n || r >= N) throw new Error('r out of range');
  if (s === 0n || s > N / 2n) throw new Error('s must be low (EIP-2)');
}

export function serialize(tx: Tx53Fields, yParity: 0 | 1, r: bigint, s: bigint): Hex {
  check(tx);
  lowS(r, s);
  return concatHex([TX_TYPE, toRlp([...body(tx), rlpInt(BigInt(yParity)), rlpInt(r), rlpInt(s)] as never)]);
}

/** Signs as the sender. A contract payer authorizes on chain through willPay, so no payer signature. */
export async function signTx53(tx: Tx53Fields, senderKey: Hex): Promise<SignedTx53> {
  const digest = senderDigest(tx);
  const sig = await sign({ hash: digest, privateKey: senderKey });
  const yParity: 0 | 1 = sig.yParity === 1 ? 1 : 0;
  const r = hexToBigInt(sig.r);
  const s = hexToBigInt(sig.s);
  const raw = serialize(tx, yParity, r, s);
  const sender = await recoverAddress({ hash: digest, signature: sig });
  return { ...tx, yParity, r, s, sender, raw, hash: keccak256(raw) };
}

/** 65-byte r ‖ s ‖ y_parity authorization from an EOA payer. */
export async function signAsEoaPayer(tx: Tx53Fields, sender: Address, payerKey: Hex): Promise<Hex> {
  const sig = await sign({ hash: payerDigest(tx, sender), privateKey: payerKey });
  return concatHex([sig.r, sig.s, sig.yParity === 1 ? '0x01' : '0x00']);
}

const pad32 = (v: bigint): Hex => `0x${v.toString(16).padStart(64, '0')}`;

/** Decodes a 0x53 envelope (exactly 14 fields) and recovers the sender. */
export async function decodeTx53(raw: Hex): Promise<SignedTx53> {
  if (!raw.toLowerCase().startsWith('0x53')) throw new Error('not a 0x53 transaction');
  const f = fromRlp(`0x${raw.slice(4)}`) as unknown as Rlp[];
  if (!Array.isArray(f) || f.length !== 14) throw new Error('expected exactly 14 RLP fields');
  const int = (x: Rlp): bigint => (x === '0x' ? 0n : hexToBigInt(x as Hex));
  const tx: Tx53Fields = {
    chainId: int(f[0]),
    nonce: int(f[1]),
    maxPriorityFeePerGas: int(f[2]),
    maxFeePerGas: int(f[3]),
    gasLimit: int(f[4]),
    to: f[5] === '0x' ? null : getAddress(f[5] as Hex),
    value: int(f[6]),
    data: f[7] as Hex,
    accessList: (f[8] as Rlp[]).map((e) => {
      const [a, keys] = e as Rlp[];
      return { address: getAddress(a as Hex), storageKeys: keys as Hex[] };
    }),
    payer: getAddress(f[9] as Hex),
    payerData: f[10] as Hex,
  };
  const yParity = Number(int(f[11]));
  if (yParity !== 0 && yParity !== 1) throw new Error('y_parity must be 0 or 1');
  const r = int(f[12]);
  const s = int(f[13]);
  lowS(r, s);
  const sender = await recoverAddress({
    hash: senderDigest(tx),
    signature: { r: pad32(r), s: pad32(s), yParity },
  });
  return { ...tx, yParity: yParity as 0 | 1, r, s, sender, raw, hash: keccak256(raw) };
}

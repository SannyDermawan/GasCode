// Contract artifacts, ordinary transactions, 0x53 sponsored transactions, preflight and fee attribution.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  decodeEventLog,
  decodeFunctionResult,
  encodeAbiParameters,
  encodeFunctionData,
  numberToHex,
  parseAbi,
  size,
  type Abi,
  type Address,
  type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { CHAIN_ID, DEFAULTS, FAUCET_SPONSOR, ROOT, SPONSOR_REGISTRY } from './config.ts';
import { balanceAt, describeRpcError, rpc, sendRaw, waitReceipt, type Receipt } from './rpc.ts';
import { signTx53, type Tx53Fields } from './tx53.ts';

// ------------------------------------------------------------------------------------ artifacts

export function artifact(name: string): { abi: Abi; bytecode: Hex } {
  const file = join(ROOT, 'out', `${name}.sol`, `${name}.json`);
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch {
    throw new Error(`missing ${file}: run \`forge build\` first`);
  }
  const j = JSON.parse(raw) as { abi: Abi; bytecode: { object: Hex } };
  return { abi: j.abi, bytecode: j.bytecode.object };
}

export const sponsorAbi = (): Abi => artifact('GasCodeSponsor').abi;
export const guestBookAbi = (): Abi => artifact('GuestBook').abi;

export const registryAbi = parseAbi([
  'function lockFor(address payer) payable',
  'function lockedBalanceOf(address payer) view returns (uint256)',
  'function maxGasPriceOf(address payer) view returns (uint256)',
]);
export const faucetAbi = parseAbi(['function allowanceOf(address who) view returns (uint256)']);

/** Mirrors GasCodeSponsor.Reason. */
export const REASONS = [
  'None',
  'CallerNotSender',
  'Paused',
  'WrongChain',
  'BadCallCount',
  'ValueNotAllowed',
  'TargetNotAllowed',
  'GasLimitTooHigh',
  'FeeTooHigh',
  'VoucherMissing',
  'VoucherInvalid',
  'VoucherExpired',
  'CodeRevoked',
  'CodeBoundElsewhere',
  'TxLimitReached',
  'CodeBudgetExhausted',
] as const;
export type ReasonName = (typeof REASONS)[number];

// ------------------------------------------------------------------------------------ reads

export async function call(to: Address, data: Hex, opts: { from?: Address; gasPrice?: bigint; block?: string } = {}): Promise<Hex> {
  const tx: Record<string, string> = { to, data };
  if (opts.from) tx.from = opts.from;
  // Atlantic prices eth_call at base fee 0 unless a legacy gasPrice is given (docs/RESEARCH.md).
  if (opts.gasPrice !== undefined) tx.gasPrice = numberToHex(opts.gasPrice);
  return rpc<Hex>('eth_call', [tx, opts.block ?? 'latest']);
}

export async function read<T>(abi: Abi, to: Address, functionName: string, args: unknown[] = [], block?: string): Promise<T> {
  const data = encodeFunctionData({ abi, functionName, args } as never);
  const ret = await call(to, data, { block });
  return decodeFunctionResult({ abi, functionName, data: ret } as never) as T;
}

export async function vaultOf(payer: Address, block: bigint | 'latest' = 'latest'): Promise<{ locked: bigint; maxGasPrice: bigint }> {
  const tag = block === 'latest' ? 'latest' : numberToHex(block);
  const [locked, maxGasPrice] = await Promise.all([
    read<bigint>(registryAbi, SPONSOR_REGISTRY, 'lockedBalanceOf', [payer], tag),
    read<bigint>(registryAbi, SPONSOR_REGISTRY, 'maxGasPriceOf', [payer], tag),
  ]);
  return { locked, maxGasPrice };
}

/** Water level W = M × G × P (proposal); M = 1000 tx per block and G = 20,000,000 gas on Atlantic. */
export const waterLevel = (maxGasPrice: bigint): bigint => 1000n * 20_000_000n * maxGasPrice;

export async function nonceOf(a: Address): Promise<bigint> {
  return BigInt(await rpc<Hex>('eth_getTransactionCount', [a, 'pending']));
}

// ------------------------------------------------------------------------------------ ordinary txs

export interface SentTx {
  hash: Hex;
  receipt: Receipt;
}

/** Signs and sends an EIP-1559 transaction from `key`, waiting for the receipt. */
export async function sendTx(
  key: Hex,
  tx: { to?: Address; data?: Hex; value?: bigint; gas?: bigint },
): Promise<SentTx> {
  const account = privateKeyToAccount(key);
  const nonce = await nonceOf(account.address);
  let gas = tx.gas;
  if (gas === undefined) {
    const est = BigInt(
      await rpc<Hex>('eth_estimateGas', [
        { from: account.address, to: tx.to, data: tx.data, value: tx.value ? numberToHex(tx.value) : undefined },
      ]),
    );
    gas = (est * 13n) / 10n + 5_000n;
  }
  const signed = await account.signTransaction({
    type: 'eip1559',
    chainId: CHAIN_ID,
    nonce: Number(nonce),
    to: tx.to,
    data: tx.data,
    value: tx.value ?? 0n,
    gas,
    maxFeePerGas: DEFAULTS.maxFeePerGas,
    maxPriorityFeePerGas: DEFAULTS.maxPriorityFeePerGas,
  });
  const hash = await sendRaw(signed);
  const receipt = await waitReceipt(hash);
  return { hash, receipt };
}

export async function deploy(key: Hex, name: string, abi: Abi, args: unknown[]): Promise<{ address: Address } & SentTx> {
  const { bytecode } = artifact(name);
  const ctor = abi.find((x) => x.type === 'constructor') as { inputs: never[] } | undefined;
  const data = (ctor ? bytecode + encodeAbiParameters(ctor.inputs, args as never).slice(2) : bytecode) as Hex;
  const sent = await sendTx(key, { data });
  if (sent.receipt.status !== '0x1' || !sent.receipt.contractAddress) throw new Error(`deploy ${name} failed: ${sent.hash}`);
  return { address: sent.receipt.contractAddress, ...sent };
}

// ------------------------------------------------------------------------------------ 0x53

export interface Sponsored {
  payer: Address;
  to: Address;
  data: Hex;
  payerData: Hex;
  value?: bigint;
  gasLimit?: bigint;
  maxFeePerGas?: bigint;
}

/** The PaymentContext the node will build for this request (proposal, "Transaction authorization"). */
export function paymentContext(sender: Address, nonce: bigint, gasLimit: bigint, r: Sponsored) {
  return {
    chainId: BigInt(CHAIN_ID),
    sender,
    nonce,
    gasLimit,
    maxFeePerGas: r.maxFeePerGas ?? DEFAULTS.maxFeePerGas,
    maxPriorityFeePerGas: DEFAULTS.maxPriorityFeePerGas,
    calls: [{ to: r.to, value: r.value ?? 0n, data: r.data }],
    payerData: r.payerData,
  };
}

/** Gas limit for a sponsored request: body estimate + payerData calldata + room for willPay. */
export async function sponsoredGasLimit(sender: Address, r: Sponsored): Promise<bigint> {
  let body = 60_000n;
  try {
    body = BigInt(await rpc<Hex>('eth_estimateGas', [{ from: sender, to: r.to, data: r.data }]));
  } catch {
    // The body reverts (for example GuestBook.sign(0)); keep a fixed budget so the revert is mined.
  }
  const payerDataGas = BigInt(size(r.payerData)) * 16n;
  const willPayGas = r.payer === FAUCET_SPONSOR ? 40_000n : 110_000n;
  return body + payerDataGas + willPayGas;
}

export interface Tx53Result {
  status: 'included' | 'refused-at-admission';
  hash?: Hex;
  receipt?: Receipt;
  error?: string;
  nonce: bigint;
  gasLimit: bigint;
}

/** Signs a 0x53 as the sender and broadcasts it. A node refusal (no hash) is returned, not thrown. */
export async function send53(senderKey: Hex, r: Sponsored): Promise<Tx53Result> {
  const sender = privateKeyToAccount(senderKey).address;
  const nonce = await nonceOf(sender);
  const gasLimit = r.gasLimit ?? (await sponsoredGasLimit(sender, r));
  const fields: Tx53Fields = {
    chainId: BigInt(CHAIN_ID),
    nonce,
    maxPriorityFeePerGas: DEFAULTS.maxPriorityFeePerGas,
    maxFeePerGas: r.maxFeePerGas ?? DEFAULTS.maxFeePerGas,
    gasLimit,
    to: r.to,
    value: r.value ?? 0n,
    data: r.data,
    accessList: [],
    payer: r.payer,
    payerData: r.payerData,
  };
  const signed = await signTx53(fields, senderKey);
  try {
    const hash = await sendRaw(signed.raw);
    const receipt = await waitReceipt(hash);
    return { status: 'included', hash, receipt, nonce, gasLimit };
  } catch (e) {
    return { status: 'refused-at-admission', error: describeRpcError(e), nonce, gasLimit };
  }
}

// ------------------------------------------------------------------------------------ policy reads

export async function gascodePreflight(
  sponsor: Address,
  sender: Address,
  nonce: bigint,
  gasLimit: bigint,
  r: Sponsored,
): Promise<{ reason: ReasonName; codeId: Hex; cost: bigint }> {
  const abi = sponsorAbi();
  const ctx = paymentContext(sender, nonce, gasLimit, r);
  const [reason, codeId, cost] = await read<[number, Hex, bigint]>(abi, sponsor, 'preflight', [ctx]);
  return { reason: REASONS[reason], codeId, cost };
}

/** Simulates willPay of any contract payer as the node would: caller = sender, gasPrice = maxFeePerGas. */
export async function simulateWillPay(payer: Address, sender: Address, nonce: bigint, gasLimit: bigint, r: Sponsored): Promise<boolean | string> {
  const abi = sponsorAbi();
  const data = encodeFunctionData({ abi, functionName: 'willPay', args: [paymentContext(sender, nonce, gasLimit, r)] } as never);
  try {
    const ret = await call(payer, data, { from: sender, gasPrice: r.maxFeePerGas ?? DEFAULTS.maxFeePerGas });
    return ret === numberToHex(1n, { size: 32 });
  } catch (e) {
    return `reverted: ${describeRpcError(e)}`;
  }
}

/** Decodes GasCode events from a receipt (Sponsored, CodeBound, Rejected). */
export function gascodeEvents(receipt: Receipt, sponsor: Address): { name: string; args: Record<string, unknown> }[] {
  const abi = sponsorAbi();
  const out: { name: string; args: Record<string, unknown> }[] = [];
  for (const log of receipt.logs) {
    if (log.address.toLowerCase() !== sponsor.toLowerCase()) continue;
    try {
      const ev = decodeEventLog({ abi, data: log.data, topics: log.topics as [Hex, ...Hex[]] }) as unknown as {
        eventName: string;
        args: Record<string, unknown>;
      };
      if (ev.eventName === 'Rejected') ev.args.reasonName = REASONS[Number(ev.args.reason)];
      out.push({ name: ev.eventName, args: ev.args });
    } catch {
      /* not ours */
    }
  }
  return out;
}

// ------------------------------------------------------------------------------------ attribution

export interface FeeReport {
  hash: Hex;
  block: string;
  type: string;
  status: string;
  sender: Address;
  payer?: Address;
  gasUsed: string;
  effectiveGasPrice: string;
  fee: string;
  senderBefore: string;
  senderAfter: string;
  senderDelta: string;
  vaultBefore?: string;
  vaultAfter?: string;
  vaultDelta?: string;
  payerFeesInBlock?: string;
  paidBy: 'sender' | 'payer vault' | 'unclear';
  note: string;
}

/**
 * Who paid for `hash`, from public data only: the sender's balance and the payer's SponsorRegistry vault
 * at blocks N-1 and N, and the sum of the payer's sponsored fees in block N (settlement is per block).
 */
export async function feeReport(hash: Hex, value = 0n): Promise<FeeReport> {
  const receipt = await waitReceipt(hash);
  const tx = await rpc<{ payer?: Address; type: Hex; value: Hex }>('eth_getTransactionByHash', [hash]);
  const n = BigInt(receipt.blockNumber);
  const gasUsed = BigInt(receipt.gasUsed);
  const price = BigInt(receipt.effectiveGasPrice);
  const fee = gasUsed * price;
  const sender = receipt.from;
  const [before, after] = [await balanceAt(sender, n - 1n), await balanceAt(sender, n)];
  const senderDelta = after - before;
  // A failed transaction (declined or reverted) moves no value, only gas.
  const txValue = receipt.status === '0x1' ? value || BigInt(tx.value ?? '0x0') : 0n;
  const payer = tx.payer ?? receipt.payer;
  const r: FeeReport = {
    hash,
    block: n.toString(),
    type: receipt.type,
    status: receipt.status === '0x1' ? 'success' : 'reverted (status 0)',
    sender,
    payer,
    gasUsed: gasUsed.toString(),
    effectiveGasPrice: price.toString(),
    fee: fee.toString(),
    senderBefore: before.toString(),
    senderAfter: after.toString(),
    senderDelta: senderDelta.toString(),
    paidBy: 'unclear',
    note: '',
  };
  if (receipt.type === '0x53' && payer) {
    const vb = (await vaultOf(payer, n - 1n)).locked;
    const va = (await vaultOf(payer, n)).locked;
    r.vaultBefore = vb.toString();
    r.vaultAfter = va.toString();
    r.vaultDelta = (va - vb).toString();
    r.payerFeesInBlock = (await payerFeesInBlock(n, payer)).toString();
    if (senderDelta === -txValue && vb - va === BigInt(r.payerFeesInBlock) && vb !== va) {
      r.paidBy = 'payer vault';
      r.note = `sender paid 0; vault fell by exactly the payer's sponsored fees in block ${n}`;
    } else if (senderDelta === -(fee + txValue) && vb === va) {
      r.paidBy = 'sender';
      r.note = 'sponsorship refused but the request was included: the sender paid gasUsed × price, the vault did not move';
    } else if (senderDelta === -(fee + txValue)) {
      r.paidBy = 'sender';
      r.note = 'sender balance fell by exactly the fee; the vault moved for other transactions in the block';
    } else {
      r.note = 'balances did not match a single payer exactly; see raw numbers';
    }
  } else if (senderDelta === -(fee + txValue)) {
    r.paidBy = 'sender';
    r.note = 'ordinary transaction: the sender paid gasUsed × price';
  }
  return r;
}

/** Sum of gasUsed × effectiveGasPrice over the 0x53 transactions in block `n` that name `payer`. */
export async function payerFeesInBlock(n: bigint, payer: Address): Promise<bigint> {
  const block = await rpc<{ transactions: { hash: Hex; type: Hex; payer?: Address }[] }>('eth_getBlockByNumber', [
    numberToHex(n),
    true,
  ]);
  let sum = 0n;
  for (const t of block.transactions) {
    if (t.type !== '0x53' || t.payer?.toLowerCase() !== payer.toLowerCase()) continue;
    const rc = await waitReceipt(t.hash);
    sum += BigInt(rc.gasUsed) * BigInt(rc.effectiveGasPrice);
  }
  return sum;
}

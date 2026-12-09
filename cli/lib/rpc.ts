// JSON-RPC client for Atlantic: throttled (well under 500 requests / 5 minutes), retried on network
// resets, and exposing raw node errors (errcode / errmsg) instead of hiding them.
import { createPublicClient, custom, type Address, type Hex } from 'viem';
import { RPC_URL } from './config.ts';

const MIN_INTERVAL_MS = Number(process.env.RPC_MIN_INTERVAL_MS ?? 700); // <= ~430 requests per 5 minutes (limit 500)
let last = 0;
let id = 0;

export class RpcError extends Error {
  readonly code: number | undefined;
  readonly data: unknown;
  constructor(message: string, code: number | undefined, data: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

async function throttle(): Promise<void> {
  const wait = last + MIN_INTERVAL_MS - Date.now();
  last = Math.max(Date.now(), last + MIN_INTERVAL_MS);
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
}

/** One JSON-RPC call. Network errors are retried; node errors are thrown as RpcError. */
export async function rpc<T = unknown>(method: string, params: unknown[] = []): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 6; attempt++) {
    await throttle();
    try {
      const res = await fetch(RPC_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
      });
      if (res.status === 429 || res.status >= 500) throw new Error(`HTTP ${res.status}`);
      const body = (await res.json()) as { result?: T; error?: { code?: number; message?: string; data?: unknown } };
      if (body.error) throw new RpcError(body.error.message ?? JSON.stringify(body.error), body.error.code, body.error.data);
      return body.result as T;
    } catch (e) {
      if (e instanceof RpcError) throw e;
      lastErr = e;
      await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
    }
  }
  throw new Error(`RPC ${method} failed after retries: ${String(lastErr)}`);
}

export const client = createPublicClient({
  transport: custom({ request: ({ method, params }) => rpc(method, params as unknown[]) }),
});

export interface ProofAccount {
  isExist?: boolean;
  balance: Hex;
  nonce: Hex;
}

/** Pharos-specific: eth_getProof returns `isExist`, which is the activation flag. */
export async function isActivated(addr: Address, block: Hex | 'latest' = 'latest'): Promise<boolean> {
  const p = await rpc<ProofAccount>('eth_getProof', [addr, [], block]);
  if (typeof p.isExist === 'boolean') return p.isExist;
  // Non-Pharos node (e.g. a local anvil): fall back to "has balance or nonce".
  return BigInt(p.balance) > 0n || BigInt(p.nonce) > 0n;
}

export async function balanceAt(addr: Address, block: bigint | 'latest' = 'latest'): Promise<bigint> {
  const tag = block === 'latest' ? 'latest' : `0x${block.toString(16)}`;
  return BigInt(await rpc<Hex>('eth_getBalance', [addr, tag]));
}

export async function sendRaw(raw: Hex): Promise<Hex> {
  return rpc<Hex>('eth_sendRawTransaction', [raw]);
}

export interface Receipt {
  transactionHash: Hex;
  status: Hex;
  blockNumber: Hex;
  gasUsed: Hex;
  effectiveGasPrice: Hex;
  from: Address;
  to: Address | null;
  type: Hex;
  payer?: Address;
  logs: { address: Address; topics: Hex[]; data: Hex }[];
  contractAddress?: Address | null;
}

export async function waitReceipt(hash: Hex, timeoutMs = 120_000): Promise<Receipt> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const r = await rpc<Receipt | null>('eth_getTransactionReceipt', [hash]);
    if (r) return r;
    await new Promise((res) => setTimeout(res, 1500));
  }
  throw new Error(`no receipt for ${hash} after ${timeoutMs} ms`);
}

/** Describes a node rejection, keeping Pharos errcodes such as 80004, 164 and 165 visible. */
export function describeRpcError(e: unknown): string {
  if (e instanceof RpcError) {
    const data = e.data === undefined ? '' : ` ${JSON.stringify(e.data)}`;
    return `${e.message}${e.code === undefined ? '' : ` (code ${e.code})`}${data}`;
  }
  return e instanceof Error ? e.message : String(e);
}

// The local redeem server: code + address in, activation drip (if needed) and a signed voucher out.
// It listens on 127.0.0.1 only. It never logs codes, vouchers or keys.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { getAddress, isAddress, type Address, type Hex } from 'viem';
import { CHAIN_ID, DEFAULTS } from './config.ts';
import { sendTx } from './chain.ts';
import { findCode, loadCodeDb, normalizeCode, saveCodeDb, type CodeRecord } from './codes.ts';
import { isActivated } from './rpc.ts';
import { signVoucher } from './voucher.ts';

export interface RedeemConfig {
  sponsor: Address;
  issuerKey: Hex;
  funderKey?: Hex; // pays the activation drip; without it, unactivated wallets are told to activate themselves
  dripStartWei?: bigint;
  dripMaxWei?: bigint;
  attemptsPerIpPerWindow?: number;
  windowMs?: number;
  maxFailedAttemptsPerCode?: number;
  log?: (msg: string) => void;
}

export interface DripStep {
  amountWei: string;
  tx: Hex;
  activatedAfter: boolean;
}

export interface RedeemResult {
  sponsor: Address;
  sender: Address;
  codeId: Hex;
  payerData: Hex;
  budgetWei: string;
  maxTx: number;
  expiry: number;
  target: Address;
  selector: Hex;
  activatedBefore: boolean;
  activated: boolean;
  drip: DripStep[];
}

export class RedeemError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/**
 * Sends the smallest drip that activates `to`: starts at `start` wei and multiplies by 1000 until
 * eth_getProof reports isExist, or `max` is passed. Every step is returned as evidence (ACT case).
 */
export async function activationLadder(funderKey: Hex, to: Address, start: bigint, max: bigint, log = (_: string) => {}): Promise<DripStep[]> {
  const steps: DripStep[] = [];
  for (let amount = start; amount <= max; amount = amount === 0n ? 1n : amount * 1000n) {
    const sent = await sendTx(funderKey, { to, value: amount, gas: 21_000n });
    const activated = await isActivated(to);
    steps.push({ amountWei: amount.toString(), tx: sent.hash, activatedAfter: activated });
    log(`  drip ${amount} wei -> ${sent.hash} (status ${sent.receipt.status}) activated=${activated}`);
    if (activated) return steps;
  }
  return steps;
}

export async function redeem(cfg: RedeemConfig, rawCode: string, rawAddress: string): Promise<RedeemResult> {
  const code = normalizeCode(String(rawCode ?? ''));
  if (!code) throw new RedeemError(400, 'malformed code');
  if (!isAddress(String(rawAddress ?? ''))) throw new RedeemError(400, 'malformed address');
  const sender = getAddress(rawAddress);

  const db = loadCodeDb();
  const rec: CodeRecord | undefined = findCode(db, code);
  if (!rec) throw new RedeemError(404, 'invalid code'); // same answer for any unknown code
  if (rec.failedAttempts >= (cfg.maxFailedAttemptsPerCode ?? 5)) throw new RedeemError(423, 'code locked after repeated misuse');
  if (rec.revoked) throw new RedeemError(410, 'code revoked');
  if (rec.expiry <= Math.floor(Date.now() / 1000)) throw new RedeemError(410, 'code expired');
  if (rec.boundTo && rec.boundTo !== sender) {
    rec.failedAttempts += 1;
    saveCodeDb(db);
    throw new RedeemError(409, 'code already redeemed by another address');
  }
  if (!rec.boundTo) {
    rec.boundTo = sender; // bound to the first address that redeems it, before any chain activity
    rec.redeemedAt = new Date().toISOString();
    saveCodeDb(db);
  }

  const activatedBefore = await isActivated(sender);
  let activated = activatedBefore;
  let drip: DripStep[] = [];
  if (!activated) {
    if (rec.dripTx?.length) throw new RedeemError(409, 'activation drip already sent for this code');
    if (!cfg.funderKey) throw new RedeemError(412, 'address is not activated and this server has no funder key');
    drip = await activationLadder(
      cfg.funderKey,
      sender,
      cfg.dripStartWei ?? DEFAULTS.activationDripWei,
      cfg.dripMaxWei ?? 1_000_000_000_000_000n,
      cfg.log,
    );
    rec.dripTx = drip.map((d) => d.tx);
    saveCodeDb(db);
    activated = drip.at(-1)?.activatedAfter ?? false;
    if (!activated) throw new RedeemError(502, 'activation ladder reached its maximum without activating the address');
  }

  const payerData = await signVoucher(
    {
      sender,
      codeId: rec.codeId,
      budgetWei: BigInt(rec.budgetWei),
      maxTx: rec.maxTx,
      epoch: BigInt(rec.epoch ?? 1),
      target: rec.target,
      selector: rec.selector,
    },
    CHAIN_ID,
    cfg.sponsor,
    cfg.issuerKey,
  );
  return {
    sponsor: cfg.sponsor,
    sender,
    codeId: rec.codeId,
    payerData,
    budgetWei: rec.budgetWei,
    maxTx: rec.maxTx,
    expiry: rec.expiry,
    target: rec.target,
    selector: rec.selector,
    activatedBefore,
    activated,
    drip,
  };
}

/** HTTP wrapper with a per-IP attempt limit. Binds to 127.0.0.1 only. */
export function startRedeemServer(cfg: RedeemConfig, port = 8787): Promise<Server> {
  const window = cfg.windowMs ?? 10 * 60_000;
  const limit = cfg.attemptsPerIpPerWindow ?? 10;
  const hits = new Map<string, number[]>();
  const log = cfg.log ?? ((m: string) => console.log(m));
  let queue: Promise<unknown> = Promise.resolve(); // one redemption at a time: no double drip

  const send = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json', 'access-control-allow-origin': 'http://127.0.0.1' });
    res.end(JSON.stringify(body, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));
  };

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    if (req.method === 'GET' && req.url === '/health') return send(res, 200, { ok: true, sponsor: cfg.sponsor });
    if (req.method !== 'POST' || req.url !== '/redeem') return send(res, 404, { error: 'not found' });
    const ip = req.socket.remoteAddress ?? '?';
    const now = Date.now();
    const recent = (hits.get(ip) ?? []).filter((t) => now - t < window);
    recent.push(now);
    hits.set(ip, recent);
    if (recent.length > limit) return send(res, 429, { error: 'too many attempts, try later' });

    let body = '';
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 4096) return send(res, 413, { error: 'body too large' });
    }
    let input: { code?: string; address?: string };
    try {
      input = JSON.parse(body);
    } catch {
      return send(res, 400, { error: 'invalid JSON' });
    }
    const job = queue.then(() => redeem({ ...cfg, log }, input.code ?? '', input.address ?? ''));
    queue = job.catch(() => undefined);
    try {
      const result = await job;
      log(`redeemed a code for ${result.sender} (activated before: ${result.activatedBefore}, drip steps: ${result.drip.length})`);
      send(res, 200, result);
    } catch (e) {
      const status = e instanceof RedeemError ? e.status : 500;
      log(`redeem refused (${status}): ${(e as Error).message}`);
      send(res, status, { error: (e as Error).message });
    }
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}

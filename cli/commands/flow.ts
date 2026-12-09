// serve, redeem, send: the user-facing flow.
import { formatEther, getAddress, toFunctionSelector, type Address, type Hex } from 'viem';
import { encodeFunctionData } from 'viem';
import { FAUCET_SPONSOR, REFERENCE_APP, REFERENCE_APP_SIG, TARGETED_SPONSOR, roleKey, txUrl } from '../lib/config.ts';
import { feeReport, gascodeEvents, gascodePreflight, guestBookAbi, nonceOf, send53, simulateWillPay, sponsoredGasLimit, type Sponsored } from '../lib/chain.ts';
import { redeem, startRedeemServer, type RedeemResult } from '../lib/redeem.ts';
import { requireDeployment, readJson, writeJson } from '../lib/store.ts';
import { keyFor } from '../lib/users.ts';
import { join } from 'node:path';
import { DATA_DIR } from '../lib/config.ts';
import type { Args } from './admin.ts';

const str = (a: Args, k: string, d?: string): string | undefined => (typeof a[k] === 'string' ? (a[k] as string) : d);

export function redeemConfig() {
  const d = requireDeployment();
  return { sponsor: d.sponsor, issuerKey: roleKey('issuer'), funderKey: roleKey('deployer') };
}

export async function serveCmd(args: Args): Promise<void> {
  const port = Number(str(args, 'port', '8787'));
  await startRedeemServer(redeemConfig(), port);
  console.log(`GasCode redeem server on http://127.0.0.1:${port}  (POST /redeem {"code","address"}, GET /health). Ctrl+C to stop.`);
  await new Promise(() => {});
}

const voucherFile = (label: string) => join(DATA_DIR, 'vouchers', `${label}.json`);
export const saveVoucher = (label: string, r: RedeemResult) => writeJson(voucherFile(label), r);
export const loadVoucher = (label: string): RedeemResult | undefined => readJson<RedeemResult | undefined>(voucherFile(label), undefined);

/** Redeems a code for a sender, through a running server (--server) or in-process. */
export async function redeemCmd(args: Args): Promise<RedeemResult> {
  const who = str(args, 'as');
  const address = (str(args, 'address') as Address | undefined) ?? (who ? keyFor(who).address : undefined);
  const code = str(args, 'code');
  if (!address || !code) throw new Error('usage: redeem --code XXXXX-XXXXX (--as user1 | --address 0x…) [--server http://127.0.0.1:8787]');
  const server = str(args, 'server');
  let r: RedeemResult;
  if (server) {
    const res = await fetch(`${server}/redeem`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, address }) });
    const body = (await res.json()) as RedeemResult & { error?: string };
    if (!res.ok) throw new Error(`redeem refused (${res.status}): ${body.error}`);
    r = body;
  } else {
    r = await redeem(redeemConfig(), code, address);
  }
  saveVoucher(who ?? getAddress(address), r);
  console.log(`Redeemed for ${r.sender}: budget ${formatEther(BigInt(r.budgetWei))} PHRS, ${r.maxTx} tx, until ${new Date(r.expiry * 1000).toISOString()}.`);
  console.log(`Activated before: ${r.activatedBefore}; now: ${r.activated}.`);
  for (const s of r.drip) console.log(`  activation drip ${s.amountWei} wei: ${txUrl(s.tx)} -> activated=${s.activatedAfter}`);
  console.log(`Voucher saved under data/vouchers/ (not printed).`);
  return r;
}

/** Builds the call: sign:<n> on GuestBook, shout:<n>, ref:<n> on the reference app, or raw 0x data. */
export function buildCall(spec: string, guestBook: Address): { to: Address; data: Hex } {
  const [kind, arg = '1'] = spec.split(':');
  const n = BigInt(arg);
  if (kind === 'sign') return { to: guestBook, data: encodeFunctionData({ abi: guestBookAbi(), functionName: 'sign', args: [n] }) };
  if (kind === 'shout') return { to: guestBook, data: encodeFunctionData({ abi: guestBookAbi(), functionName: 'shout', args: [n] }) };
  if (kind === 'ref') {
    if (!REFERENCE_APP) throw new Error('REFERENCE_APP_ADDRESS is not set in .env');
    const sel = toFunctionSelector(REFERENCE_APP_SIG);
    return { to: REFERENCE_APP, data: `${sel}${n.toString(16).padStart(64, '0')}` as Hex };
  }
  throw new Error(`unknown call ${spec}`);
}

/**
 * Sends a 0x53 from `--as` with `--payer gascode|faucet|targeted`. With GasCode as payer the voucher
 * goes in payerData and the policy preflight runs first; a predicted refusal is not broadcast unless
 * --force, because an included refusal is charged to the sender (docs/RESEARCH.md).
 */
export async function sendCmd(args: Args): Promise<void> {
  const d = requireDeployment();
  const who = str(args, 'as', 'user1')!;
  const { key, address } = keyFor(who);
  const payerName = str(args, 'payer', 'gascode')!;
  const payer = payerName === 'gascode' ? d.sponsor : payerName === 'faucet' ? FAUCET_SPONSOR : payerName === 'targeted' ? TARGETED_SPONSOR : (payerName as Address);
  const call = buildCall(str(args, 'call', 'sign:1')!, d.guestBook);
  let payerData: Hex = '0x';
  if (payer === d.sponsor) {
    const v = loadVoucher(who);
    if (!v) throw new Error(`no voucher for ${who}: redeem a code first`);
    payerData = v.payerData;
  }
  const req: Sponsored = { payer, ...call, payerData, gasLimit: args.gas ? BigInt(String(args.gas)) : undefined };
  const nonce = await nonceOf(address);
  const gasLimit = req.gasLimit ?? (await sponsoredGasLimit(address, req));
  req.gasLimit = gasLimit;
  if (payer === d.sponsor) {
    const p = await gascodePreflight(d.sponsor, address, nonce, gasLimit, req);
    console.log(`GasCode preflight: ${p.reason}${p.reason === 'None' ? ` (reserves ${formatEther(p.cost)} PHRS)` : ''}`);
    if (p.reason !== 'None' && !args.force) {
      console.log(fallbackHint(p.reason));
      return;
    }
  } else {
    const sim = await simulateWillPay(payer, address, nonce, gasLimit, req);
    console.log(`willPay simulation on ${payerName}: ${sim}`);
    if (sim !== true && !args.force) {
      console.log('Refusal predicted: not broadcasting (an included refusal is paid by the sender). Use --force to send anyway.');
      return;
    }
  }
  const res = await send53(key, req);
  if (res.status === 'refused-at-admission') {
    console.log(`Node refused at admission (no transaction, nothing charged): ${res.error}`);
    return;
  }
  console.log(`0x53 ${txUrl(res.hash!)} status ${res.receipt!.status}`);
  for (const e of gascodeEvents(res.receipt!, d.sponsor)) console.log(`  event ${e.name} ${JSON.stringify(e.args, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))}`);
  const rep = await feeReport(res.hash!);
  console.log(`  paid by ${rep.paidBy}: ${rep.note}`);
}

export function fallbackHint(reason: string): string {
  const why: Record<string, string> = {
    TxLimitReached: 'this code has used all its transactions',
    CodeBudgetExhausted: 'this code has used its whole gas budget',
    VoucherExpired: 'this code has expired',
    CodeRevoked: 'the sponsor revoked this code',
    CampaignBudgetExhausted: 'the sponsor campaign budget is used up',
    Cooldown: 'wait for the per-code cooldown and retry',
  };
  return `Not sponsored: ${why[reason] ?? reason}. Fallback: pay gas yourself with an ordinary transaction, or redeem a new code.`;
}

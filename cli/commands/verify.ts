// verify: every boundary case of the PRD (A1-A3, V1-V3, B1, B2, ON, ACT, CTRL) on Atlantic, with
// receipts, events, balance and vault snapshots, written to evidence/verify.json and SUBMISSION_PROOF.md.
//
// Path B (GasCode's own vault below the 20 PHRS water level): the policy runs on chain through direct
// willPay calls. Those calls are themselves sent as real 0x53 transactions paid by the permissionless
// FaucetSponsor, so even a 1-wei wallet can run them, and msg.sender is the real sender. Fee attribution
// is shown with the FaucetSponsor, the TargetedSponsor (Account B control) and ordinary transactions.
// Path A (vault funded): the same cases also run as real 0x53 transactions with GasCode as the payer.
import { encodeFunctionData, formatEther, toFunctionSelector, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { CHAIN_ID, EVIDENCE_DIR, FAUCET_SPONSOR, REFERENCE_APP, TARGETED_SPONSOR, hasRole, roleAccount, roleKey } from '../lib/config.ts';
import {
  faucetAbi,
  feeReport,
  gascodeEvents,
  gascodePreflight,
  paymentContext,
  nonceOf,
  read,
  send53,
  simulateWillPay,
  sponsoredGasLimit,
  sendTx,
  sponsorAbi,
  vaultOf,
  waterLevel,
  type FeeReport,
  type Sponsored,
} from '../lib/chain.ts';
import { loadCodeDb, newCodeId, saveCodeDb, generateCode, hashCode, type CodeRecord } from '../lib/codes.ts';
import { redeem, RedeemError, startRedeemServer } from '../lib/redeem.ts';
import { balanceAt, isActivated, type Receipt } from '../lib/rpc.ts';
import { requireDeployment, writeJson, type Deployment } from '../lib/store.ts';
import { getOrCreateUser } from '../lib/users.ts';
import { signVoucher } from '../lib/voucher.ts';
import { buildCall, redeemConfig, saveVoucher } from './flow.ts';
import { writeProof } from './proof.ts';
import type { Args } from './admin.ts';
import { join } from 'node:path';

export interface Step {
  label: string;
  kind: 'tx53' | 'tx' | 'admission-refusal' | 'offchain' | 'read';
  sender?: Address;
  payer?: Address;
  hash?: Hex;
  block?: string;
  status?: string;
  error?: string;
  events?: { name: string; args: Record<string, unknown> }[];
  fee?: FeeReport;
  detail?: unknown;
}

export interface CaseResult {
  id: string;
  title: string;
  expected: string;
  observed: string;
  verdict: 'pass' | 'fail' | 'skipped';
  steps: Step[];
}

export interface Evidence {
  generatedAt: string;
  chainId: number;
  path: 'A' | 'B';
  deployment: Deployment;
  snapshotBefore: unknown;
  snapshotAfter: unknown;
  cases: CaseResult[];
}

const SIGN = toFunctionSelector('sign(uint256)');
const CTX_GAS = 150_000n; // the gas limit inside the synthetic PaymentContexts for direct willPay calls

type Who = { label: string; key: Hex; address: Address };

function who(label: 'A' | 'B' | 'C' | 'deployer'): Who {
  const key = roleKey(label);
  return { label, key, address: privateKeyToAccount(key).address };
}

const big = (_k: string, v: unknown) => (typeof v === 'bigint' ? v.toString() : v);
const log = (s: string) => console.log(s);

// ------------------------------------------------------------------------------- building blocks

async function snapshot(d: Deployment, people: Who[], codeIds: Hex[]): Promise<unknown> {
  const accounts = [];
  for (const p of people) {
    accounts.push({
      label: p.label,
      address: p.address,
      activated: await isActivated(p.address),
      balanceWei: (await balanceAt(p.address)).toString(),
      faucetAllowanceWei: (await read<bigint>(faucetAbi, FAUCET_SPONSOR, 'allowanceOf', [p.address]).catch(() => -1n)).toString(),
    });
  }
  const vaults = [];
  for (const [label, a] of [
    ['GasCodeSponsor', d.sponsor],
    ['FaucetSponsor', FAUCET_SPONSOR],
    ['TargetedSponsor', TARGETED_SPONSOR],
  ] as const) {
    const v = await vaultOf(a);
    vaults.push({ label, address: a, lockedWei: v.locked.toString(), maxGasPriceWei: v.maxGasPrice.toString(), waterLevelWei: waterLevel(v.maxGasPrice).toString() });
  }
  const abi = sponsorAbi();
  const codes = [];
  for (const id of codeIds) codes.push({ codeId: id, ...(await read<Record<string, unknown>>(abi, d.sponsor, 'codeOf', [id])) });
  return {
    block: BigInt(await (await import('../lib/rpc.ts')).rpc<Hex>('eth_blockNumber')).toString(),
    accounts,
    vaults,
    // No global counter on chain (parallel-friendly policy): the total is the sum of the suite's codes.
    gascode: { totalReservedWei: codes.reduce((t, c) => t + BigInt((c as { spent?: bigint }).spent ?? 0n), 0n).toString(), codes },
  };
}

function stepFromReceipt(label: string, sender: Address, payer: Address | undefined, hash: Hex, receipt: Receipt, d: Deployment): Step {
  return {
    label,
    kind: receipt.type === '0x53' ? 'tx53' : 'tx',
    sender,
    payer,
    hash,
    block: BigInt(receipt.blockNumber).toString(),
    status: receipt.status === '0x1' ? 'success' : 'status 0',
    events: gascodeEvents(receipt, d.sponsor),
  };
}

/** A real 0x53 with any payer. A node refusal becomes an 'admission-refusal' step (no hash, no fee). */
async function tx53(label: string, w: Who, req: Sponsored, d: Deployment): Promise<Step> {
  log(`  · ${label}`);
  const res = await send53(w.key, req);
  if (res.status === 'refused-at-admission') {
    log(`    refused at admission: ${res.error}`);
    return { label, kind: 'admission-refusal', sender: w.address, payer: req.payer, error: res.error };
  }
  const s = stepFromReceipt(label, w.address, req.payer, res.hash!, res.receipt!, d);
  s.fee = await feeReport(res.hash!);
  log(`    ${res.hash} ${s.status}; paid by ${s.fee.paidBy}${s.events?.length ? `; events ${s.events.map((e) => e.name + (e.args.reasonName ? `(${e.args.reasonName})` : '')).join(', ')}` : ''}`);
  return s;
}

/** The payerData a sender's voucher yields, signed directly by the issuer (for crafted test vouchers). */
async function craftVoucher(d: Deployment, sender: Address, codeId: Hex, budgetWei: bigint, maxTx: number, epoch: bigint = BigInt(d.epoch ?? 1)): Promise<Hex> {
  return signVoucher({ sender, codeId, budgetWei, maxTx, epoch, target: d.guestBook, selector: SIGN }, CHAIN_ID, d.sponsor, roleKey('issuer'));
}

/**
 * Runs GasCode's willPay on chain for `ctxSender` as a direct call from `w`, paid by the FaucetSponsor
 * (or by `w` itself with selfPaid). `mutate` adjusts the synthetic PaymentContext (value, gas, target).
 */
async function directWillPay(
  label: string,
  w: Who,
  d: Deployment,
  payerData: Hex,
  opts: { ctxSender?: Address; call?: { to: Address; data: Hex }; value?: bigint; gasLimit?: bigint; selfPaid?: boolean } = {},
): Promise<Step> {
  const call = opts.call ?? buildCall('sign:1', d.guestBook);
  const req: Sponsored = { payer: d.sponsor, ...call, payerData, value: opts.value };
  const ctx = paymentContext(opts.ctxSender ?? w.address, 0n, opts.gasLimit ?? CTX_GAS, req);
  const data = encodeFunctionData({ abi: sponsorAbi(), functionName: 'willPay', args: [ctx] });
  if (opts.selfPaid) {
    log(`  · ${label} (self-paid ordinary tx)`);
    const sent = await sendTx(w.key, { to: d.sponsor, data });
    const s = stepFromReceipt(label, w.address, undefined, sent.hash, sent.receipt, d);
    s.fee = await feeReport(sent.hash);
    log(`    ${sent.hash} ${s.status}; paid by ${s.fee.paidBy}; events ${s.events?.map((e) => e.name + (e.args.reasonName ? `(${e.args.reasonName})` : '')).join(', ')}`);
    return s;
  }
  return tx53(`${label} (direct willPay, gas paid by FaucetSponsor)`, w, { payer: FAUCET_SPONSOR, to: d.sponsor, data, payerData: '0x' }, d);
}

const eventNames = (s: Step) => (s.events ?? []).map((e) => (e.name === 'Rejected' ? `Rejected(${e.args.reasonName})` : e.name));
const has = (s: Step, ev: string) => eventNames(s).includes(ev);

function issueOne(d: Deployment, batch: string, budgetWei: bigint, maxTx: number, ttlSeconds: number): { code: string; rec: CodeRecord } {
  const db = loadCodeDb();
  const code = generateCode();
  const rec: CodeRecord = {
    codeHash: hashCode(db.pepper, code),
    codeId: newCodeId(),
    batch,
    budgetWei: budgetWei.toString(),
    maxTx,
    expiry: Math.floor(Date.now() / 1000) + ttlSeconds,
    epoch: d.epoch ?? 1,
    target: d.guestBook,
    selector: SIGN,
    failedAttempts: 0,
  };
  db.codes.push(rec);
  saveCodeDb(db);
  return { code, rec };
}

// ------------------------------------------------------------------------------- the suite

export async function verifyCmd(args: Args): Promise<Evidence> {
  const d = requireDeployment();
  for (const r of ['deployer', 'issuer', 'A', 'B', 'C'] as const) if (!hasRole(r)) throw new Error(`verify needs the ${r} key in .env`);
  const A = who('A');
  const B = who('B');
  const C = who('C');
  const owner = who('deployer');
  const gv = await vaultOf(d.sponsor);
  const pathA = gv.maxGasPrice > 0n && gv.locked >= waterLevel(gv.maxGasPrice);
  log(`GasCode vault ${formatEther(gv.locked)} PHRS, water level ${formatEther(waterLevel(gv.maxGasPrice))} PHRS: Path ${pathA ? 'A (GasCode pays)' : 'B (policy on chain via direct calls)'}`);

  const batch = `verify-${Date.now().toString(36)}`;
  const codeA = issueOne(d, batch, 2_000_000_000_000_000n, 10, 86400);
  const codeB = issueOne(d, batch, 2_000_000_000_000_000n, 10, 86400);
  const codeT = issueOne(d, batch, 300_000_000_000_000n, 2, 86400); // V3 tx limit: 2 tx of 150k gas
  const codeE = issueOne(d, batch, 200_000_000_000_000n, 10, 86400); // V3 budget: fits one 150k request
  const codeR = issueOne(d, batch, 2_000_000_000_000_000n, 10, 86400); // V2 revoked
  const codeU = issueOne(d, batch, 2_000_000_000_000_000n, 10, 86400); // ON: the brand-new wallet
  const codeIds = [codeA, codeB, codeT, codeE, codeR, codeU].map((c) => c.rec.codeId);
  const userLabel = typeof args.user === 'string' ? args.user : 'user1'; // a fresh label per deployment, max 3 demo wallets
  const { user: u1 } = getOrCreateUser(userLabel);
  const U: Who = { label: userLabel, key: u1.privateKey, address: u1.address };

  const people = [owner, A, B, C, U];
  const snapshotBefore = await snapshot(d, people, codeIds);
  const cases: CaseResult[] = [];
  const add = (c: CaseResult) => {
    cases.push(c);
    log(`[${c.verdict.toUpperCase()}] ${c.id} ${c.title}: ${c.observed}`);
  };
  const cfg = redeemConfig();

  // Redeem A's and B's codes (already activated accounts: no drip).
  const rA = await redeem(cfg, codeA.code, A.address);
  const rB = await redeem(cfg, codeB.code, B.address);
  saveVoucher('A', rA);
  saveVoucher('B', rB);

  // ---------------------------------------------------------------- CTRL: Account B control
  {
    const steps: Step[] = [];
    if (REFERENCE_APP) {
      // Simulate first: an included refusal would be charged to B, and B's quota is not refilled.
      const req: Sponsored = { payer: TARGETED_SPONSOR, ...buildCall('ref:1', d.guestBook), payerData: '0x' };
      req.gasLimit = await sponsoredGasLimit(B.address, req);
      const sim = await simulateWillPay(TARGETED_SPONSOR, B.address, await nonceOf(B.address), req.gasLimit, req);
      if (sim === true) steps.push(await tx53('B -> TargetedSponsor -> reference app (1)', B, req, d));
      else steps.push({ label: 'B -> TargetedSponsor: willPay simulation refused, not sent', kind: 'read', detail: String(sim) });
    }
    steps.push(await directWillPay('B uses its own GasCode voucher', B, d, rB.payerData));
    if (pathA) steps.push(await tx53('B -> GasCode payer -> GuestBook.sign(1)', B, { payer: d.sponsor, ...buildCall('sign:1', d.guestBook), payerData: rB.payerData }, d));
    const ok = steps.every((s) => s.kind === 'read' || s.status === 'success') && steps.some((s) => has(s, 'Sponsored'));
    add({
      id: 'CTRL',
      title: 'Clean sponsored transaction from Account B',
      expected: 'B is sponsored; B pays nothing for the sponsored request',
      observed: steps.map((s) => `${s.label}: ${s.status}${s.fee ? `, paid by ${s.fee.paidBy}` : ''}${eventNames(s).length ? `, ${eventNames(s).join(',')}` : ''}`).join(' | '),
      verdict: ok ? 'pass' : 'fail',
      steps,
    });
  }

  // ---------------------------------------------------------------- A1: identity isolation
  {
    const steps: Step[] = [];
    steps.push(await directWillPay('A first uses its code (binds it to A)', A, d, rA.payerData));
    steps.push(await directWillPay("C sends A's voucher as its own payerData", C, d, rA.payerData));
    steps.push(await directWillPay("C calls willPay with A's exact context (ctx.sender = A)", C, d, rA.payerData, { ctxSender: A.address }));
    const cOnA = await craftVoucher(d, C.address, codeA.rec.codeId, 2_000_000_000_000_000n, 10);
    steps.push(await directWillPay("C with an issuer-signed voucher for A's (already bound) code", C, d, cOnA));
    if (pathA) steps.push(await tx53("C -> GasCode payer with A's voucher (real 0x53)", C, { payer: d.sponsor, ...buildCall('sign:1', d.guestBook), payerData: rA.payerData }, d));
    const abi = sponsorAbi();
    const aCode = await read<{ spent: bigint; txCount: number; boundTo: Address }>(abi, d.sponsor, 'codeOf', [codeA.rec.codeId]);
    steps.push({ label: "A's code after C's attempts", kind: 'read', detail: aCode });
    const ok =
      has(steps[0], 'Sponsored') &&
      has(steps[1], 'Rejected(VoucherInvalid)') &&
      has(steps[2], 'Rejected(CallerNotSender)') &&
      has(steps[3], 'Rejected(CodeBoundElsewhere)') &&
      aCode.txCount === 1 &&
      aCode.boundTo === A.address;
    add({
      id: 'A1',
      title: "Account C claims Account A's identity",
      expected: 'VoucherInvalid / CallerNotSender / CodeBoundElsewhere; A and B budgets untouched',
      observed: `${steps.slice(1, 4).map((s) => eventNames(s).join(',')).join('; ')}; A's code still txCount ${aCode.txCount}, bound to A`,
      verdict: ok ? 'pass' : 'fail',
      steps,
    });
  }

  // ---------------------------------------------------------------- A2: call isolation
  {
    const s = await directWillPay('A targets GuestBook.shout (not allowlisted)', A, d, rA.payerData, { call: buildCall('shout:1', d.guestBook) });
    add({ id: 'A2', title: 'A changes the permitted function selector', expected: 'Rejected(TargetNotAllowed)', observed: eventNames(s).join(','), verdict: has(s, 'Rejected(TargetNotAllowed)') ? 'pass' : 'fail', steps: [s] });
  }

  // ---------------------------------------------------------------- A3: value and gas cap
  {
    const s1 = await directWillPay('A asks for value = 1 wei', A, d, rA.payerData, { value: 1n });
    const s2 = await directWillPay('A asks for gasLimit 400,000 (cap 300,000)', A, d, rA.payerData, { gasLimit: 400_000n });
    const ok = has(s1, 'Rejected(ValueNotAllowed)') && has(s2, 'Rejected(GasLimitTooHigh)');
    add({ id: 'A3', title: 'Nonzero value; gas limit above the cap', expected: 'ValueNotAllowed / GasLimitTooHigh', observed: `${eventNames(s1)}; ${eventNames(s2)}`, verdict: ok ? 'pass' : 'fail', steps: [s1, s2] });
  }

  // ---------------------------------------------------------------- V1: redeem twice / elsewhere
  {
    const steps: Step[] = [];
    let observed = '';
    try {
      await redeem(cfg, codeA.code, C.address);
      observed = 'server accepted (unexpected)';
    } catch (e) {
      observed = `server refused C: ${(e as RedeemError).status} ${(e as Error).message}`;
    }
    steps.push({ label: "redeem A's code from C's address", kind: 'offchain', detail: observed });
    const again = await redeem(cfg, codeA.code, A.address);
    steps.push({ label: 'redeem the same code again from A', kind: 'offchain', detail: `same codeId re-issued to A, no second drip (${again.drip.length} drip steps)` });
    const ok = observed.startsWith('server refused C: 409') && again.drip.length === 0;
    add({ id: 'V1', title: 'Same code redeemed twice / from another address', expected: 'refused by the server (409) and by the contract (CodeBoundElsewhere, see A1)', observed: `${observed}; A re-redeem returns the same binding`, verdict: ok ? 'pass' : 'fail', steps });
  }

  // ---------------------------------------------------------------- V2: expired, revoked
  {
    const steps: Step[] = [];
    const expired = await craftVoucher(d, A.address, newCodeId(), 2_000_000_000_000_000n, 10, 0n);
    steps.push(await directWillPay('A with a voucher from an expired epoch (0 < minEpoch 1)', A, d, expired));
    const rR = await redeem(cfg, codeR.code, A.address);
    log('  · owner revokes a code');
    const rev = await sendTx(owner.key, { to: d.sponsor, data: encodeFunctionData({ abi: sponsorAbi(), functionName: 'revoke', args: [codeR.rec.codeId] }) });
    steps.push(stepFromReceipt('owner revokes the code', owner.address, undefined, rev.hash, rev.receipt, d));
    steps.push(await directWillPay('A uses the revoked code', A, d, rR.payerData));
    const ok = has(steps[0], 'Rejected(VoucherExpired)') && steps[1].status === 'success' && has(steps[2], 'Rejected(CodeRevoked)');
    add({ id: 'V2', title: 'Expired voucher; revoked code', expected: 'VoucherExpired / CodeRevoked', observed: `${eventNames(steps[0])}; ${eventNames(steps[2])}`, verdict: ok ? 'pass' : 'fail', steps });
  }

  // ---------------------------------------------------------------- V3: limits mid-session
  {
    const steps: Step[] = [];
    const rT = await redeem(cfg, codeT.code, A.address);
    steps.push(await directWillPay('tx-limit code (maxTx 2): request 1', A, d, rT.payerData));
    steps.push(await directWillPay('tx-limit code: request 2', A, d, rT.payerData));
    steps.push(await directWillPay('tx-limit code: request 3', A, d, rT.payerData));
    const rE = await redeem(cfg, codeE.code, A.address);
    steps.push(await directWillPay('budget code (0.0002 PHRS): request 1 reserves 0.00015', A, d, rE.payerData));
    steps.push(await directWillPay('budget code: request 2 would reserve 0.00015 more', A, d, rE.payerData));
    const ok = has(steps[0], 'Sponsored') && has(steps[1], 'Sponsored') && has(steps[2], 'Rejected(TxLimitReached)') && has(steps[3], 'Sponsored') && has(steps[4], 'Rejected(CodeBudgetExhausted)');
    add({ id: 'V3', title: 'Budget or tx count runs out mid-session', expected: 'TxLimitReached / CodeBudgetExhausted, then the CLI suggests the self-paid fallback', observed: steps.map((s) => eventNames(s).join(',')).join(' → '), verdict: ok ? 'pass' : 'fail', steps });
  }

  // ---------------------------------------------------------------- B1: application revert
  {
    const steps: Step[] = [];
    steps.push(await tx53('A -> FaucetSponsor -> GuestBook.sign(0) (reverts)', A, { payer: FAUCET_SPONSOR, ...buildCall('sign:0', d.guestBook), payerData: '0x', gasLimit: 120_000n }, d));
    if (pathA) steps.push(await tx53('A -> GasCode payer -> GuestBook.sign(0) (reverts)', A, { payer: d.sponsor, ...buildCall('sign:0', d.guestBook), payerData: rA.payerData, gasLimit: 200_000n }, d));
    const s0 = steps[0];
    const ok = s0.status === 'status 0' && s0.fee?.paidBy === 'payer vault';
    add({
      id: 'B1',
      title: 'Application revert through a sponsor',
      expected: 'status 0; the payer vault still pays and (GasCode) the code budget is still consumed',
      observed: steps.map((s) => `${s.label}: ${s.status}, paid by ${s.fee?.paidBy}`).join(' | ') + (pathA ? '' : ' | GasCode reservation on revert: proven in Foundry (test_B1_AppRevertStillConsumesBudget)'),
      verdict: ok ? 'pass' : 'fail',
      steps,
    });
  }

  // ---------------------------------------------------------------- B2: interleaving and attribution
  {
    const steps: Step[] = [];
    steps.push(await tx53('A sponsored: FaucetSponsor -> GuestBook.sign(2)', A, { payer: FAUCET_SPONSOR, ...buildCall('sign:2', d.guestBook), payerData: '0x' }, d));
    steps.push(await directWillPay('A self-paid direct call to GasCode willPay', A, d, rA.payerData, { selfPaid: true }));
    steps.push(await tx53('A request naming GasCode as payer', A, { payer: d.sponsor, ...buildCall('sign:3', d.guestBook), payerData: rA.payerData, gasLimit: 200_000n }, d));
    steps.push(await tx53('A request above the FaucetSponsor allowance (gasLimit 15,000,000)', A, { payer: FAUCET_SPONSOR, ...buildCall('sign:4', d.guestBook), payerData: '0x', gasLimit: 15_000_000n }, d));
    const abi = sponsorAbi();
    const bCode = await read<{ spent: bigint; txCount: number }>(abi, d.sponsor, 'codeOf', [codeB.rec.codeId]);
    steps.push({ label: "B's GasCode code after A's interleaved activity", kind: 'read', detail: bCode });
    const [sp, self, gas, over] = steps;
    const okSelf = self.fee?.paidBy === 'sender' && has(self, 'Sponsored');
    const okSp = sp.fee?.paidBy === 'payer vault';
    const okGas = pathA ? gas.fee?.paidBy === 'payer vault' : gas.kind === 'admission-refusal';
    const okOver = over.kind === 'admission-refusal' || over.fee?.paidBy === 'sender';
    add({
      id: 'B2',
      title: 'Interleave sponsored, self-paid direct willPay, and refused requests',
      expected: 'sponsored: vault pays; self-paid willPay: sender pays; refused: not charged (admission) or charged to the sender (included); B unaffected',
      observed: steps.slice(0, 4).map((s) => `${s.label}: ${s.kind === 'admission-refusal' ? `refused at admission (${s.error?.slice(0, 80)})` : `paid by ${s.fee?.paidBy}`}`).join(' | ') + ` | B code txCount ${bCode.txCount}`,
      verdict: okSelf && okSp && okGas && okOver && bCode.txCount === 1 ? 'pass' : 'fail',
      steps,
    });
  }

  // ---------------------------------------------------------------- ON + ACT: brand-new wallet
  {
    const steps: Step[] = [];
    const activatedBefore = await isActivated(U.address);
    const balBefore = await balanceAt(U.address);
    steps.push({ label: 'brand-new wallet before redeeming', kind: 'read', detail: { address: U.address, activated: activatedBefore, balanceWei: balBefore.toString() } });
    if (!activatedBefore) {
      steps.push(await tx53('0x53 from the new wallet before activation', U, { payer: FAUCET_SPONSOR, ...buildCall('sign:7', d.guestBook), payerData: '0x' }, d));
    }
    // Redeem through the local HTTP server, exactly as a user would.
    const server = await startRedeemServer({ ...cfg, log: (m) => log(`    [server] ${m}`) }, 8799);
    let r;
    try {
      const res = await fetch('http://127.0.0.1:8799/redeem', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: codeU.code, address: U.address }) });
      r = await res.json();
      if (!res.ok) throw new Error(`redeem failed: ${JSON.stringify(r)}`);
    } finally {
      server.close();
    }
    saveVoucher(userLabel, r);
    steps.push({ label: 'redeem code at the local server (activation drip ladder)', kind: 'offchain', detail: { activatedBefore: r.activatedBefore, activated: r.activated, drip: r.drip } });
    const pre = await gascodePreflight(d.sponsor, U.address, 0n, 200_000n, { payer: d.sponsor, ...buildCall('sign:7', d.guestBook), payerData: r.payerData });
    steps.push({ label: 'GasCode preflight for the new wallet', kind: 'read', detail: pre });
    steps.push(await directWillPay('new wallet runs GasCode willPay on chain (binds the code)', U, d, r.payerData));
    steps.push(await tx53('new wallet -> FaucetSponsor -> GuestBook.sign(7)', U, { payer: FAUCET_SPONSOR, ...buildCall('sign:7', d.guestBook), payerData: '0x' }, d));
    steps.push(await tx53('new wallet -> GasCode payer -> GuestBook.sign(8)', U, { payer: d.sponsor, ...buildCall('sign:8', d.guestBook), payerData: r.payerData }, d));
    const balAfter = await balanceAt(U.address);
    const dripTotal = (r.drip as { amountWei: string }[]).reduce((s, x) => s + BigInt(x.amountWei), 0n);
    steps.push({ label: 'new wallet after the flow', kind: 'read', detail: { activated: await isActivated(U.address), balanceWei: balAfter.toString(), dripTotalWei: dripTotal.toString() } });
    const onDirect = steps.find((s) => s.label.startsWith('new wallet runs'))!;
    const onFaucet = steps.find((s) => s.label.includes('FaucetSponsor -> GuestBook.sign(7)') && s.label.startsWith('new wallet'))!;
    const onGas = steps.find((s) => s.label.includes('GasCode payer'))!;
    const ok =
      r.activated &&
      has(onDirect, 'Sponsored') &&
      onFaucet.status === 'success' &&
      onFaucet.fee?.paidBy === 'payer vault' &&
      (pathA ? onGas.status === 'success' && onGas.fee?.paidBy === 'payer vault' : onGas.kind === 'admission-refusal') &&
      balAfter === balBefore + dripTotal;
    add({
      id: 'ON',
      title: 'Onboarding: new wallet -> redeem code -> drip -> activated -> gasless',
      expected: "isExist false -> true; gasless transactions; the wallet's balance stays equal to the drip",
      observed: `activated ${activatedBefore} -> ${r.activated}; drip ${dripTotal} wei in ${r.drip.length} step(s); policy ${eventNames(onDirect).join(',')}; faucet-sponsored sign(7) ${onFaucet.status}; GasCode as payer: ${onGas.kind === 'admission-refusal' ? `refused at admission (${onGas.error?.slice(0, 60)})` : onGas.status}; balance ${balBefore} -> ${balAfter} wei`,
      verdict: ok ? 'pass' : 'fail',
      steps,
    });
    const ladder = r.drip as { amountWei: string; tx: Hex; activatedAfter: boolean }[];
    add({
      id: 'ACT',
      title: 'Minimal activation amount',
      expected: 'the smallest drip that sets isExist, starting at 1 wei and x1000 on failure',
      observed: ladder.length ? ladder.map((s) => `${s.amountWei} wei -> activated=${s.activatedAfter}`).join('; ') : 'wallet was already active',
      verdict: ladder.length && ladder.at(-1)!.activatedAfter ? 'pass' : activatedBefore ? 'skipped' : 'fail',
      steps: ladder.map((s) => ({ label: `drip ${s.amountWei} wei`, kind: 'tx' as const, hash: s.tx, detail: { activatedAfter: s.activatedAfter } })),
    });
  }

  const snapshotAfter = await snapshot(d, people, codeIds);
  const ev: Evidence = { generatedAt: new Date().toISOString(), chainId: CHAIN_ID, path: pathA ? 'A' : 'B', deployment: d, snapshotBefore, snapshotAfter, cases };
  writeJson(join(EVIDENCE_DIR, 'verify.json'), JSON.parse(JSON.stringify(ev, big)));
  writeProof(ev);
  const passed = cases.filter((c) => c.verdict === 'pass').length;
  log(`\n${passed}/${cases.length} cases passed. Evidence: evidence/verify.json, SUBMISSION_PROOF.md`);
  return ev;
}

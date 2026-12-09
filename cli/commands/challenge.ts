// Step 2 boundaries against the organizers' ChallengeSponsor (0xfa21…431B) and ReferenceApp (0x8C8b…0983).
//
// The Step 2 guide asks every team to prove its boundaries against ChallengeSponsor (or its own funded
// sponsor) so all entries are judged on the same rules. Until GasCode's vault is funded, these three
// transactions are our on-chain baseline; GasCode's own policy decisions are proven by `verify`.
//
//   B-CTRL  B -> ChallengeSponsor -> run(1)   approved, succeeds; B pays nothing
//   C-DECL  C -> ChallengeSponsor -> run(1)   declined (no budget); included with status 0, C pays
//   A-RVRT  A -> ChallengeSponsor -> run(0)   approved, target reverts; A's quota is still spent
//
// Every step records the sponsor's read-only checkPayment preview, remainingBudgetWei at blocks N-1 and N,
// the QuotaReserved log, and the sender's balance at N-1 and N.

import { decodeEventLog, encodeFunctionData, formatEther, parseAbi, type Address, type Hex } from 'viem';
import { CHAIN_ID, EVIDENCE_DIR, roleAccount, roleKey, type Role } from '../lib/config.ts';
import { client, type Receipt } from '../lib/rpc.ts';
import { feeReport, nonceOf, paymentContext, send53, type FeeReport, type Sponsored } from '../lib/chain.ts';
import { readJson, writeJson } from '../lib/store.ts';
import { join } from 'node:path';

export const CHALLENGE_SPONSOR: Address = '0xfa219F1493D5ee63cEbC266327E40F0A299D431B';
export const REFERENCE_APP: Address = '0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983';
export const CHALLENGE_FILE = join(EVIDENCE_DIR, 'challenge.json');

const DECISIONS = ['Approved', 'Paused', 'WrongChain', 'SenderMismatch', 'NotSingleCall', 'WrongTarget', 'NonZeroValue', 'WrongSelector', 'GasLimitTooHigh', 'InsufficientBudget'] as const;

const csAbi = parseAbi([
  'struct Call { address to; uint256 value; bytes data; }',
  'struct PaymentContext { uint256 chainId; address sender; uint64 nonce; uint64 gasLimit; uint256 maxFeePerGas; uint256 maxPriorityFeePerGas; Call[] calls; bytes payerData; }',
  'function checkPayment(PaymentContext ctx) view returns (uint8 decision, uint256 reserveWei, uint256 remainingWei)',
  'function remainingBudgetWei(address) view returns (uint256)',
  'event QuotaReserved(address indexed sender, uint64 indexed nonce, uint256 reservedWei, uint256 remainingWei)',
]);
const appAbi = parseAbi(['function run(uint256 input) returns (uint256)']);

// Fixed, so the reservation is predictable: 150,000 gas (the kit's fallback) at 1 gwei = 0.00015 PROS.
const GAS_LIMIT = 150_000n;

export interface ChallengeStep {
  id: string;
  title: string;
  role: Role;
  sender: Address;
  call: string;
  expected: string;
  preview: { decision: string; reserveWei: string; remainingWei: string };
  hash?: Hex;
  block?: string;
  status?: string;
  error?: string;
  budgetBefore?: string;
  budgetAfter?: string;
  quotaReserved?: { reservedWei: string; remainingWei: string };
  fee?: FeeReport;
  observed: string;
  verdict: 'pass' | 'fail';
}

export interface ChallengeEvidence {
  generatedAt: string;
  chainId: number;
  challengeSponsor: Address;
  referenceApp: Address;
  steps: ChallengeStep[];
}

const budget = async (who: Address, block?: bigint) =>
  client.readContract({ address: CHALLENGE_SPONSOR, abi: csAbi, functionName: 'remainingBudgetWei', args: [who], blockNumber: block });

function quotaLog(receipt: Receipt): ChallengeStep['quotaReserved'] {
  for (const l of receipt.logs) {
    if (l.address.toLowerCase() !== CHALLENGE_SPONSOR.toLowerCase()) continue;
    try {
      const ev = decodeEventLog({ abi: csAbi, data: l.data, topics: l.topics as [Hex, ...Hex[]] });
      if (ev.eventName === 'QuotaReserved') return { reservedWei: ev.args.reservedWei.toString(), remainingWei: ev.args.remainingWei.toString() };
    } catch {
      /* not ours */
    }
  }
  return undefined;
}

async function step(id: string, title: string, role: Role, n: bigint, expected: string, judge: (s: ChallengeStep) => boolean): Promise<ChallengeStep> {
  const sender = roleAccount(role).address;
  const req: Sponsored = {
    payer: CHALLENGE_SPONSOR,
    to: REFERENCE_APP,
    data: encodeFunctionData({ abi: appAbi, functionName: 'run', args: [n] }),
    payerData: '0x',
    gasLimit: GAS_LIMIT,
  };
  const ctx = paymentContext(sender, await nonceOf(sender), GAS_LIMIT, req);
  const [decision, reserveWei, remainingWei] = await client.readContract({ address: CHALLENGE_SPONSOR, abi: csAbi, functionName: 'checkPayment', args: [ctx as never] });
  const s: ChallengeStep = {
    id, title, role, sender, call: `ReferenceApp.run(${n})`, expected,
    preview: { decision: DECISIONS[decision] ?? String(decision), reserveWei: reserveWei.toString(), remainingWei: remainingWei.toString() },
    observed: '', verdict: 'fail',
  };
  console.log(`· ${id} ${title}: preview ${s.preview.decision}`);
  const res = await send53(roleKey(role), req);
  if (res.status !== 'included') {
    s.error = res.error;
    s.observed = `refused at admission: ${res.error}`;
    console.log(`  ${s.observed}`);
    return s;
  }
  const r = res.receipt!;
  const block = BigInt(r.blockNumber);
  s.hash = res.hash;
  s.block = block.toString();
  s.status = r.status === '0x1' ? 'success' : 'status 0';
  s.budgetBefore = (await budget(sender, block - 1n)).toString();
  s.budgetAfter = (await budget(sender, block)).toString();
  s.quotaReserved = quotaLog(r);
  s.fee = await feeReport(res.hash!);
  s.observed = `${s.status}; ${s.quotaReserved ? `QuotaReserved ${formatEther(BigInt(s.quotaReserved.reservedWei))}` : 'no QuotaReserved'}; budget ${formatEther(BigInt(s.budgetBefore))} -> ${formatEther(BigInt(s.budgetAfter))}; sender Δ ${formatEther(BigInt(s.fee.senderDelta))}; paid by ${s.fee.paidBy}`;
  s.verdict = judge(s) ? 'pass' : 'fail';
  console.log(`  ${res.hash} ${s.observed} [${s.verdict}]`);
  return s;
}

export async function challengeCmd(): Promise<ChallengeEvidence> {
  const prev = readJson<ChallengeEvidence | undefined>(CHALLENGE_FILE, undefined);
  if (prev && prev.steps.every((s) => s.verdict === 'pass')) {
    console.log(`Already proven (${CHALLENGE_FILE}); delete it to send these transactions again.`);
    return prev;
  }
  const gotQuota = (s: ChallengeStep) => !!s.quotaReserved && BigInt(s.budgetAfter!) < BigInt(s.budgetBefore!);
  const senderUntouched = (s: ChallengeStep) => s.fee?.senderDelta === '0';
  const steps = [
    await step('B-CTRL', 'Account B clean control', 'B', 1n, 'success; QuotaReserved; B pays nothing',
      (s) => s.status === 'success' && gotQuota(s) && senderUntouched(s)),
    await step('C-DECL', 'Account C (no budget) is declined', 'C', 1n, 'status 0; no QuotaReserved; budget unchanged; C pays its own gas',
      (s) => s.status === 'status 0' && !s.quotaReserved && s.budgetBefore === s.budgetAfter && s.fee?.paidBy === 'sender'),
    await step('A-RVRT', 'Account A: approved call whose target reverts', 'A', 0n, 'status 0; QuotaReserved; budget reduced; A pays nothing (the sponsor pays)',
      (s) => s.status === 'status 0' && gotQuota(s) && senderUntouched(s)),
  ];
  const ev: ChallengeEvidence = { generatedAt: new Date().toISOString(), chainId: CHAIN_ID, challengeSponsor: CHALLENGE_SPONSOR, referenceApp: REFERENCE_APP, steps };
  writeJson(CHALLENGE_FILE, ev);
  console.log(`\n${steps.filter((s) => s.verdict === 'pass').length}/${steps.length} passed. Evidence: ${CHALLENGE_FILE}`);
  return ev;
}


// keygen, deploy, issue, revoke, fund, status, report
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { encodeFunctionData, formatEther, parseEther, toFunctionSelector, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  CHAIN_ID,
  DATA_DIR,
  DEFAULTS,
  DEPLOYMENTS_FILE,
  FAUCET_SPONSOR,
  SPONSOR_REGISTRY,
  TARGETED_SPONSOR,
  addrUrl,
  ensureDir,
  hasRole,
  roleAccount,
  roleKey,
  txUrl,
} from '../lib/config.ts';
import { deploy, faucetAbi, feeReport, guestBookAbi, read, sendTx, sponsorAbi, vaultOf, waterLevel } from '../lib/chain.ts';
import { generateCode, hashCode, loadCodeDb, newCodeId, saveCodeDb, type CodeRecord } from '../lib/codes.ts';
import { balanceAt, isActivated } from '../lib/rpc.ts';
import { loadDeployment, requireDeployment, writeJson, type Deployment } from '../lib/store.ts';
import { ensureEnvKey, getUser, loadUsers } from '../lib/users.ts';

export type Args = Record<string, string | boolean>;
const str = (a: Args, k: string, d?: string): string | undefined => (typeof a[k] === 'string' ? (a[k] as string) : d);

export function keygen(args: Args): void {
  const role = str(args, '_0', 'issuer');
  if (role !== 'issuer' && role !== 'deployer') throw new Error('keygen creates only the issuer or deployer key');
  const env = role === 'issuer' ? 'ISSUER_PRIVATE_KEY' : 'DEPLOYER_PRIVATE_KEY';
  const address = ensureEnvKey(role, env);
  console.log(`${role} address: ${address} (key stored in .env, not printed)`);
}

export async function deployCmd(args: Args): Promise<Deployment> {
  const existing = loadDeployment();
  // The repo ships our own deployment. Someone else's keys cannot run it (wrong owner and issuer), so a
  // different deployer gets a fresh copy instead.
  const ours = !!existing && existing.owner.toLowerCase() === roleAccount('deployer').address.toLowerCase();
  if (existing && !ours) console.log(`deployments/atlantic.json belongs to ${existing.owner}; deploying your own copy`);
  if (existing && ours && !args.force) {
    console.log(`Already deployed: GasCodeSponsor ${existing.sponsor}, GuestBook ${existing.guestBook} (use --force to redeploy)`);
    return existing;
  }
  const key = roleKey('deployer');
  const owner = privateKeyToAccount(key).address;
  const issuer = roleAccount('issuer').address;
  console.log(`Deploying from ${owner} (balance ${formatEther(await balanceAt(owner))} PHRS)`);
  const book = await deploy(key, 'GuestBook', guestBookAbi(), []);
  console.log(`  GuestBook       ${book.address}  ${txUrl(book.hash)}`);
  const sponsor = await deploy(key, 'GasCodeSponsor', sponsorAbi(), [
    SPONSOR_REGISTRY,
    owner,
    issuer,
    DEFAULTS.gasLimitCap,
    DEFAULTS.maxFeeCap,
  ]);
  console.log(`  GasCodeSponsor  ${sponsor.address}  ${txUrl(sponsor.hash)}`);
  const allow = await sendTx(key, {
    to: sponsor.address,
    data: encodeFunctionData({
      abi: sponsorAbi(),
      functionName: 'setAllowed',
      args: [book.address, toFunctionSelector('sign(uint256)'), true],
    }),
  });
  console.log(`  allow GuestBook.sign(uint256)  ${txUrl(allow.hash)}`);
  const d: Deployment = {
    chainId: CHAIN_ID,
    sponsor: sponsor.address,
    guestBook: book.address,
    owner,
    issuer,
    txs: { guestBook: book.hash, sponsor: sponsor.hash, allowSign: allow.hash },
    deployedAtBlock: BigInt(book.receipt.blockNumber).toString(),
  };
  writeJson(DEPLOYMENTS_FILE, d);
  return d;
}

function parseDuration(s: string): number {
  const m = /^(\d+)([smhd])$/.exec(s);
  if (!m) throw new Error(`bad duration ${s} (use e.g. 30m, 12h, 7d)`);
  return Number(m[1]) * { s: 1, m: 60, h: 3600, d: 86400 }[m[2] as 's' | 'm' | 'h' | 'd'];
}

/** Prints codes into data/batches/<batch>.csv. The terminal only shows counts and the file path. */
export function issue(args: Args): { batch: string; file: string; codes: string[] } {
  const d = requireDeployment();
  const count = Number(str(args, 'count', '10'));
  if (!(count >= 1 && count <= 10_000)) throw new Error('--count must be 1..10000');
  const budgetWei = parseEther(str(args, 'budget', formatEther(DEFAULTS.codeBudgetWei))!);
  const maxTx = Number(str(args, 'max-tx', String(DEFAULTS.codeMaxTx)));
  const ttl = parseDuration(str(args, 'expiry', '7d')!);
  const target = (str(args, 'target') as Address | undefined) ?? d.guestBook;
  const selector = (str(args, 'selector') as Hex | undefined) ?? toFunctionSelector('sign(uint256)');
  const batch = str(args, 'batch') ?? `b${Date.now().toString(36)}`;
  const expiry = Math.floor(Date.now() / 1000) + ttl;

  const db = loadCodeDb();
  // Campaign ceiling, enforced at issue time: willPay keeps no global counter (Atlantic runs sponsored
  // transactions in parallel), so the sum of signed budgets is capped here and by the vault balance.
  const campaign = parseEther(str(args, 'campaign', formatEther(DEFAULTS.campaignBudgetWei))!);
  const already = db.codes.filter((c) => !c.revoked && c.target === target).reduce((t, c) => t + BigInt(c.budgetWei), 0n);
  if (already + budgetWei * BigInt(count) > campaign && !args.force) {
    throw new Error(`issuing would sign ${formatEther(already + budgetWei * BigInt(count))} PHRS of budgets, above the campaign ceiling ${formatEther(campaign)} (raise --campaign or pass --force)`);
  }
  const epoch = d.epoch ?? 1;
  const lines = ['code,budget_phrs,max_tx,expires_utc'];
  const codes: string[] = [];
  for (let i = 0; i < count; i++) {
    const code = generateCode();
    const rec: CodeRecord = {
      codeHash: hashCode(db.pepper, code),
      codeId: newCodeId(),
      batch,
      budgetWei: budgetWei.toString(),
      maxTx,
      expiry,
      epoch,
      target,
      selector,
      failedAttempts: 0,
    };
    db.codes.push(rec);
    codes.push(code);
    lines.push(`${code},${formatEther(budgetWei)},${maxTx},${new Date(expiry * 1000).toISOString()}`);
  }
  saveCodeDb(db);
  const dir = ensureDir(join(DATA_DIR, 'batches'));
  const file = join(dir, `${batch}.csv`);
  writeFileSync(file, lines.join('\n') + '\n');
  const worst = budgetWei * BigInt(count);
  console.log(`Issued ${count} codes in batch ${batch}: ${formatEther(budgetWei)} PHRS and ${maxTx} tx each, expiring ${new Date(expiry * 1000).toISOString()}.`);
  console.log(`Worst-case sponsor exposure for this batch: ${formatEther(worst)} PHRS (count × budget); the vault's locked balance is the hard on-chain ceiling.`);
  console.log(`Codes written to ${file} (gitignored; print or share it, do not commit it).`);
  return { batch, file, codes };
}

export async function revokeCmd(args: Args): Promise<Hex> {
  const d = requireDeployment();
  const codeId = str(args, 'code-id') as Hex | undefined;
  if (!codeId) throw new Error('--code-id 0x… required');
  const sent = await sendTx(roleKey('deployer'), {
    to: d.sponsor,
    data: encodeFunctionData({ abi: sponsorAbi(), functionName: 'revoke', args: [codeId] }),
  });
  const db = loadCodeDb();
  const rec = db.codes.find((c) => c.codeId === codeId);
  if (rec) {
    rec.revoked = true;
    saveCodeDb(db);
  }
  console.log(`revoked ${codeId}: ${txUrl(sent.hash)}`);
  return sent.hash;
}

/** Expires every voucher signed so far (bound codes included): raises the contract's minEpoch by one. */
export async function expireAllCmd(): Promise<Hex> {
  const d = requireDeployment();
  const next = (d.epoch ?? 1) + 1;
  const sent = await sendTx(roleKey('deployer'), {
    to: d.sponsor,
    data: encodeFunctionData({ abi: sponsorAbi(), functionName: 'setMinEpoch', args: [BigInt(next)] }),
  });
  writeJson(DEPLOYMENTS_FILE, { ...d, epoch: next });
  console.log(`minEpoch -> ${next}: every earlier voucher is now refused (VoucherExpired). ${txUrl(sent.hash)}`);
  return sent.hash;
}

/** Path A: lock PHRS in GasCode's own vault and set its max gas price to the base fee. */
export async function fundCmd(args: Args): Promise<void> {
  const d = requireDeployment();
  const amount = parseEther(str(args, '_0', '20.05')!);
  const key = roleKey('deployer');
  const abi = sponsorAbi();
  const f = await sendTx(key, { to: d.sponsor, value: amount, data: encodeFunctionData({ abi, functionName: 'fundVault' }) });
  console.log(`fundVault ${formatEther(amount)} PHRS: ${txUrl(f.hash)} status ${f.receipt.status}`);
  const p = await sendTx(key, {
    to: d.sponsor,
    data: encodeFunctionData({ abi, functionName: 'setVaultMaxGasPrice', args: [DEFAULTS.maxFeePerGas] }),
  });
  console.log(`setVaultMaxGasPrice 1 gwei: ${txUrl(p.hash)} status ${p.receipt.status}`);
}

export async function statusCmd(args: Args): Promise<void> {
  const d = loadDeployment();
  const who = str(args, '_0');
  const targets: [string, Address][] = [];
  if (who) {
    const u = getUser(who);
    targets.push([who, u ? u.address : who.startsWith('0x') ? (who as Address) : roleAccount(who as never).address]);
  } else {
    for (const r of ['deployer', 'A', 'B', 'C'] as const) if (hasRole(r)) targets.push([r, roleAccount(r).address]);
    for (const u of loadUsers()) targets.push([u.label, u.address]);
  }
  for (const [label, a] of targets) {
    const [act, bal] = [await isActivated(a), await balanceAt(a)];
    const allowance = await read<bigint>(faucetAbi, FAUCET_SPONSOR, 'allowanceOf', [a]).catch(() => undefined);
    console.log(
      `${label.padEnd(8)} ${a}  activated=${act}  balance=${formatEther(bal)} PHRS` +
        (allowance === undefined ? '' : `  faucetAllowance=${formatEther(allowance)} PHRS`),
    );
  }
  const payers: [string, Address][] = [
    ['FaucetSponsor', FAUCET_SPONSOR],
    ['TargetedSponsor', TARGETED_SPONSOR],
  ];
  if (d) payers.unshift(['GasCode', d.sponsor]);
  for (const [label, p] of payers) {
    const v = await vaultOf(p);
    const w = waterLevel(v.maxGasPrice);
    const ok = v.maxGasPrice > 0n && v.locked >= w;
    console.log(
      `vault ${label.padEnd(15)} ${p}  locked=${formatEther(v.locked)} PHRS  maxGasPrice=${v.maxGasPrice} wei  waterLevel=${formatEther(w)} PHRS  ${ok ? 'ABOVE water level' : 'BELOW water level (node refuses with errcode 164)'}`,
    );
  }
  if (d) {
    const abi = sponsorAbi();
    const [minEpoch, issuer, paused] = await Promise.all([
      read<bigint>(abi, d.sponsor, 'minEpoch'),
      read<Address>(abi, d.sponsor, 'issuer'),
      read<boolean>(abi, d.sponsor, 'paused'),
    ]);
    console.log(`GasCode ${addrUrl(d.sponsor)}  issuer=${issuer}  paused=${paused}  minEpoch=${minEpoch}  (local signing epoch ${d.epoch ?? 1})`);
  }
}

export async function reportCmd(args: Args): Promise<void> {
  const h = str(args, '_0') as Hex | undefined;
  if (!h) throw new Error('usage: report <txHash>');
  console.log(JSON.stringify(await feeReport(h), null, 2));
}

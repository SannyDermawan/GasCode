// Local smoke test, no testnet and no keys needed: starts anvil, places the mock SponsorRegistry at the
// Atlantic registry address, then deploys, issues codes, redeems one for a brand-new wallet (activation
// drip), and runs GasCode's willPay on chain as direct calls until the code's tx limit refuses.
// Native 0x53 transactions do not exist on anvil, so those parts are covered by `verify` on Atlantic.
//   npm run smoke
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PORT = 8546;
const STATE = mkdtempSync(join(tmpdir(), 'gascode-smoke-'));
// anvil's public, well-known development keys (accounts 0 and 1)
process.env.GASCODE_NO_DOTENV = '1';
process.env.GASCODE_STATE_DIR = STATE;
process.env.RPC_URL = `http://127.0.0.1:${PORT}`;
process.env.RPC_MIN_INTERVAL_MS = '0';
process.env.DEPLOYER_PRIVATE_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
process.env.ISSUER_PRIVATE_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';

const anvil = spawn('anvil', ['--chain-id', '688689', '--port', String(PORT), '--base-fee', '1000000000', '--silent'], { stdio: 'ignore' });
const stop = () => anvil.kill();
process.on('exit', stop);

const { encodeFunctionData } = await import('viem');
const { generatePrivateKey, privateKeyToAccount } = await import('viem/accounts');
const { rpc, isActivated } = await import('./lib/rpc.ts');
const { ROOT, SPONSOR_REGISTRY } = await import('./lib/config.ts');
const { deployCmd, issue } = await import('./commands/admin.ts');
const { redeem, RedeemError } = await import('./lib/redeem.ts');
const { gascodeEvents, gascodePreflight, paymentContext, sendTx, sponsorAbi, feeReport } = await import('./lib/chain.ts');
const { buildCall } = await import('./commands/flow.ts');

for (let i = 0; ; i++) {
  try {
    await rpc('eth_chainId');
    break;
  } catch (e) {
    if (i > 40) throw e;
    await new Promise((r) => setTimeout(r, 250));
  }
}
const mock = JSON.parse(readFileSync(join(ROOT, 'out', 'MockSponsorRegistry.sol', 'MockSponsorRegistry.json'), 'utf8'));
await rpc('anvil_setCode', [SPONSOR_REGISTRY, mock.deployedBytecode.object]);

let failures = 0;
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (!ok) failures++;
};

const d = await deployCmd({ force: true });
const { codes } = issue({ count: '2', budget: '0.0003', 'max-tx': '2', expiry: '1h' });
const userKey = generatePrivateKey();
const user = privateKeyToAccount(userKey).address;
check(!(await isActivated(user)), 'new wallet starts unactivated');
const cfg = { sponsor: d.sponsor, issuerKey: process.env.ISSUER_PRIVATE_KEY as `0x${string}`, funderKey: process.env.DEPLOYER_PRIVATE_KEY as `0x${string}`, log: () => {} };
const r = await redeem(cfg, codes[0].toLowerCase().replace('-', ' '), user);
check(r.activated && r.drip.length === 1 && r.drip[0].amountWei === '1', 'redeem activates the wallet with a 1 wei drip');
try {
  await redeem(cfg, codes[0], privateKeyToAccount(generatePrivateKey()).address);
  check(false, 'second address must be refused');
} catch (e) {
  check(e instanceof RedeemError && e.status === 409, 'same code from another address is refused (409)');
}
const req = { payer: d.sponsor, ...buildCall('sign:1', d.guestBook), payerData: r.payerData };
const pre = await gascodePreflight(d.sponsor, user, 0n, 150_000n, req);
check(pre.reason === 'None' && pre.cost === 150_000n * 1_000_000_000n, 'preflight accepts and reserves gasLimit x maxFee');

// anvil has no 0x53, so give the wallet gas to self-pay the direct willPay calls here.
await sendTx(process.env.DEPLOYER_PRIVATE_KEY as `0x${string}`, { to: user, value: 10n ** 16n });
const want = ['CodeBound,Sponsored', 'Sponsored', 'Rejected(TxLimitReached)'];
for (let i = 0; i < 3; i++) {
  const ctx = paymentContext(user, 0n, 150_000n, req);
  const s = await sendTx(userKey, { to: d.sponsor, data: encodeFunctionData({ abi: sponsorAbi(), functionName: 'willPay', args: [ctx] }) });
  const got = gascodeEvents(s.receipt, d.sponsor).map((e) => e.name + (e.args.reasonName ? `(${e.args.reasonName})` : '')).join(',');
  check(got === want[i], `direct willPay #${i + 1}: ${got}`);
  if (i === 0) check((await feeReport(s.hash)).paidBy === 'sender', 'fee report: a direct call is paid by its sender');
}
stop();
console.log(failures ? `\n${failures} check(s) failed` : '\nall smoke checks passed');
process.exit(failures ? 1 : 0);

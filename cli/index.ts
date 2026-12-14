#!/usr/bin/env node
// GasCode CLI. Run with `npm run gascode -- <command> [options]` (Node >= 22.18, no build step).
import { execFileSync } from 'node:child_process';
import { ROOT, hasRole } from './lib/config.ts';
import { challengeCmd } from './commands/challenge.ts';
import { deployCmd, expireAllCmd, fundCmd, issue, keygen, reportCmd, revokeCmd, statusCmd, type Args } from './commands/admin.ts';
import { redeemCmd, sendCmd, serveCmd } from './commands/flow.ts';
import { proofCmd } from './commands/proof.ts';
import { verifyCmd } from './commands/verify.ts';
import { activationLadder } from './lib/redeem.ts';
import { roleKey } from './lib/config.ts';
import { getOrCreateUser, keyFor } from './lib/users.ts';
import { isActivated } from './lib/rpc.ts';
import { txUrl } from './lib/config.ts';

const HELP = `GasCode: printable one-time gas codes for brand-new Pharos wallets

  keygen [issuer|deployer]        create a key in .env if missing (prints the address only)
  deploy [--force]                deploy GuestBook + GasCodeSponsor, allow GuestBook.sign(uint256)
  issue --count 50 --budget 0.002 --max-tx 10 --expiry 7d
                                  print codes into data/batches/<batch>.csv (never to the terminal)
  serve [--port 8787]             local redeem server (127.0.0.1 only)
  redeem --code XXXXX-XXXXX --as user1 [--server http://127.0.0.1:8787]
  send --as user1 --payer gascode|faucet|targeted --call sign:1 [--gas N] [--force]
  status [label|address]          activation, balances, faucet allowance, vaults, water level
  act --to user2                  activation ladder on a demo wallet (1 wei, x1000 until active)
  fund [20.05]                    Path A: lock PHRS in GasCode's vault, max gas price 1 gwei
  revoke --code-id 0x…
  challenge                      Step 2 baseline on ChallengeSponsor: B control, C declined, A revert
  expire-all                     raise minEpoch: refuse every voucher signed so far
  verify                          run every boundary case on Atlantic, write evidence + SUBMISSION_PROOF.md
  e2e                             build, deploy if needed, verify (the one command for reviewers)
  report <txHash>                 who paid: receipts, sender balance and vault at N-1 and N
  proof                           rewrite SUBMISSION_PROOF.md from evidence/verify.json
`;

function parse(argv: string[]): { cmd: string; args: Args } {
  const [cmd = 'help', ...rest] = argv;
  const args: Args = {};
  let pos = 0;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const next = rest[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        args[k] = next;
        i++;
      } else args[k] = true;
    } else args[`_${pos++}`] = a;
  }
  return { cmd, args };
}

async function main(): Promise<void> {
  const { cmd, args } = parse(process.argv.slice(2));
  switch (cmd) {
    case 'keygen':
      return keygen(args);
    case 'deploy':
      await deployCmd(args);
      return;
    case 'issue':
      issue(args);
      return;
    case 'serve':
      return serveCmd(args);
    case 'redeem':
      await redeemCmd(args);
      return;
    case 'send':
      return sendCmd(args);
    case 'status':
      return statusCmd(args);
    case 'act': {
      const label = String(args.to ?? 'user2');
      const { user } = getOrCreateUser(label);
      console.log(`${label} ${user.address} activated=${await isActivated(user.address)}`);
      const steps = await activationLadder(roleKey('deployer'), user.address, BigInt(String(args.start ?? '1')), 1_000_000_000_000_000n, console.log);
      for (const s of steps) console.log(`  ${s.amountWei} wei ${txUrl(s.tx)} activated=${s.activatedAfter}`);
      return;
    }
    case 'fund':
      return fundCmd(args);
    case 'challenge':
      await challengeCmd();
      break;
    case 'expire-all':
      await expireAllCmd();
      break;
    case 'revoke':
      await revokeCmd(args);
      return;
    case 'verify':
      await verifyCmd(args);
      return;
    case 'e2e': {
      console.log('1/4 forge build');
      execFileSync('forge', ['build'], { cwd: ROOT, stdio: 'inherit' });
      console.log('2/4 issuer key');
      if (!hasRole('issuer')) keygen({ _0: 'issuer' });
      console.log('3/4 deploy (skipped if deployments/atlantic.json is yours)');
      await deployCmd({});
      console.log('4/4 verify: every boundary case, onboarding of a brand-new wallet, SUBMISSION_PROOF.md');
      await verifyCmd(args);
      return;
    }
    case 'report':
      return reportCmd(args);
    case 'proof':
      return proofCmd(args);
    case 'whoami': {
      const w = String(args._0 ?? 'deployer');
      console.log(`${w}: ${keyFor(w).address}`);
      return;
    }
    default:
      console.log(HELP);
  }
}

main().catch((e) => {
  console.error(`error: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});

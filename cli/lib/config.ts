// Network constants, environment and file locations.
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAddress, isHex, type Address, type Hex } from 'viem';
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const envFile = join(ROOT, '.env');
if (existsSync(envFile) && !process.env.GASCODE_NO_DOTENV) process.loadEnvFile(envFile);

// GASCODE_STATE_DIR redirects all local state (used by the anvil smoke test so it never touches the real files).
const STATE = process.env.GASCODE_STATE_DIR?.trim();
export const DATA_DIR = STATE ? join(STATE, 'data') : join(ROOT, 'data'); // gitignored: code hashes, codes, demo keys
export const EVIDENCE_DIR = STATE ? join(STATE, 'evidence') : join(ROOT, 'evidence');
export const DEPLOYMENTS_FILE = STATE ? join(STATE, 'deployments.json') : join(ROOT, 'deployments', 'atlantic.json');
export const PROOF_FILE = STATE ? join(STATE, 'SUBMISSION_PROOF.md') : join(ROOT, 'SUBMISSION_PROOF.md');

export const CHAIN_ID = 688689;
export const EXPLORER = 'https://atlantic.pharosscan.xyz';
export const RPC_URL = process.env.RPC_URL?.trim() || 'https://atlantic.dplabs-internal.com';

/** Protocol and challenge contracts on Atlantic (docs/RESEARCH.md). */
export const SPONSOR_REGISTRY: Address = '0x6971878D08a820dCd2ac83a879752788aDE4F6C5';
export const FAUCET_SPONSOR: Address = '0x0873E89858D3B08da1B7Bd63a8846a12FfdB1356';
export const TARGETED_SPONSOR: Address = '0x78e4F60a08118F57b63f063bAC296cC38a4adA66';
export const CHAIN_CONFIG: Address = '0x3100000000000000000000000000000000000000';

/** The challenge's reference application for the TargetedSponsor (Account B control). */
export const REFERENCE_APP: Address | undefined = optAddress(process.env.REFERENCE_APP_ADDRESS);
export const REFERENCE_APP_SIG = process.env.REFERENCE_APP_FUNCTION_SIG?.trim() || 'submit(uint256)';

export const txUrl = (h: Hex): string => `${EXPLORER}/tx/${h}`;
export const addrUrl = (a: Address): string => `${EXPLORER}/address/${a}`;

function optAddress(v: string | undefined): Address | undefined {
  const s = v?.trim();
  return s ? getAddress(s) : undefined;
}

export type Role = 'deployer' | 'issuer' | 'A' | 'B' | 'C';
const ROLE_ENV: Record<Role, string[]> = {
  deployer: ['DEPLOYER_PRIVATE_KEY'],
  issuer: ['ISSUER_PRIVATE_KEY'],
  A: ['ACCOUNT_A_PRIVATE_KEY', 'PRIVATE_KEY_A'],
  B: ['ACCOUNT_B_PRIVATE_KEY', 'PRIVATE_KEY_B'],
  C: ['ACCOUNT_C_PRIVATE_KEY', 'PRIVATE_KEY_C'],
};

const envValue = (role: Role): string | undefined =>
  ROLE_ENV[role].map((n) => process.env[n]?.trim()).find((v) => v);

/** Loads a key from .env. The key itself is never printed, logged or written anywhere else. */
export function roleKey(role: Role): Hex {
  const name = ROLE_ENV[role][0];
  const raw = envValue(role);
  if (!raw) throw new Error(`${name} is not set in .env (see .env.example)`);
  const key = (raw.startsWith('0x') ? raw : `0x${raw}`) as Hex;
  if (!isHex(key) || key.length !== 66) throw new Error(`${name} is not a 32-byte hex key`);
  return key;
}

export function hasRole(role: Role): boolean {
  return Boolean(envValue(role));
}

export function roleAccount(role: Role): PrivateKeyAccount {
  return privateKeyToAccount(roleKey(role));
}

/** Optional public addresses for roles whose keys are not on this machine (e.g. reviewers' accounts). */
export function roleAddress(role: Role): Address {
  if (hasRole(role)) return roleAccount(role).address;
  const pub = process.env[`ACCOUNT_${role}_ADDRESS`]?.trim();
  if (pub) return getAddress(pub);
  throw new Error(`no key or ACCOUNT_${role}_ADDRESS for role ${role}`);
}

export function ensureDir(dir: string): string {
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Defaults for a new campaign; every value can be overridden on the command line. */
export const DEFAULTS = {
  gasLimitCap: 300_000n,
  maxFeeCap: 2_000_000_000n, // 2 gwei; the Atlantic base fee is 1 gwei
  campaignBudgetWei: 50_000_000_000_000_000n, // 0.05 PHRS for all codes together (checked by `issue`)
  codeBudgetWei: 2_000_000_000_000_000n, // 0.002 PHRS per code = 2,000,000 gas at 1 gwei
  codeMaxTx: 10,
  codeTtlSeconds: 7 * 24 * 3600,
  activationDripWei: BigInt(process.env.ACTIVATION_DRIP_WEI?.trim() || '1'),
  maxFeePerGas: 1_000_000_000n,
  maxPriorityFeePerGas: 0n,
};

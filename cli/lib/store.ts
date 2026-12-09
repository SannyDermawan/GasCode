// Small JSON stores. data/ is local and secret; deployments/ and evidence/ are public records.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Address, Hex } from 'viem';
import { DATA_DIR, DEPLOYMENTS_FILE, ensureDir } from './config.ts';

export const json = (v: unknown): string =>
  JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x), 2) + '\n';

export function readJson<T>(file: string, fallback: T): T {
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as T) : fallback;
}

export function writeJson(file: string, v: unknown): void {
  ensureDir(dirname(file));
  writeFileSync(file, json(v));
}

export interface Deployment {
  chainId: number;
  sponsor: Address;
  guestBook: Address;
  owner: Address;
  issuer: Address;
  txs: Record<string, Hex>;
  deployedAtBlock: string;
  epoch?: number; // epoch new vouchers are signed for (contract minEpoch); default 1
}

export const loadDeployment = (): Deployment | undefined => readJson<Deployment | undefined>(DEPLOYMENTS_FILE, undefined);

export function requireDeployment(): Deployment {
  const d = loadDeployment();
  if (!d) throw new Error('no deployment yet: run `npm run gascode -- deploy` first');
  return d;
}

/** A brand-new wallet generated for the onboarding demo. Its key stays in data/users.json. */
export interface DemoUser {
  label: string;
  address: Address;
  privateKey: Hex;
  createdAt: string;
}

export const USERS_FILE = join(DATA_DIR, 'users.json');
export const MAX_DEMO_USERS = 3; // the PRD and TX-PLAN cap; more would be wallet farming

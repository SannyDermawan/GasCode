// Brand-new demo wallets for the onboarding flow. Capped at three (docs/TX-PLAN.md); keys stay in data/.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Address, Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { ROOT, hasRole, roleKey, type Role } from './config.ts';
import { MAX_DEMO_USERS, USERS_FILE, readJson, writeJson, type DemoUser } from './store.ts';

export const loadUsers = (): DemoUser[] => readJson<DemoUser[]>(USERS_FILE, []);

export function getUser(label: string): DemoUser | undefined {
  return loadUsers().find((u) => u.label === label);
}

/** Returns the wallet called `label`, creating it if needed. Refuses a fourth wallet. */
export function getOrCreateUser(label: string): { user: DemoUser; created: boolean } {
  const users = loadUsers();
  const found = users.find((u) => u.label === label);
  if (found) return { user: found, created: false };
  if (users.length >= MAX_DEMO_USERS) {
    throw new Error(`refusing to create a ${users.length + 1}th demo wallet: the plan allows ${MAX_DEMO_USERS} (docs/TX-PLAN.md)`);
  }
  const privateKey = generatePrivateKey();
  const user: DemoUser = { label, address: privateKeyToAccount(privateKey).address, privateKey, createdAt: new Date().toISOString() };
  writeJson(USERS_FILE, [...users, user]);
  return { user, created: true };
}

/** Resolves a sender name to a key: A, B, C, deployer, or a demo wallet label (user1, user2, user3). */
export function keyFor(who: string): { key: Hex; address: Address } {
  if (['A', 'B', 'C', 'deployer', 'issuer'].includes(who)) {
    const key = roleKey(who as Role);
    return { key, address: privateKeyToAccount(key).address };
  }
  const u = getUser(who);
  if (!u) throw new Error(`unknown sender "${who}": use A, B, C, deployer or a demo wallet label`);
  return { key: u.privateKey, address: u.address };
}

/** Creates a key for `role` in .env if it is missing. Prints only the address. */
export function ensureEnvKey(role: Role, envName: string): Address {
  if (hasRole(role)) return privateKeyToAccount(roleKey(role)).address;
  const key = generatePrivateKey();
  const envPath = join(ROOT, '.env');
  const prefix = existsSync(envPath) && !readFileSync(envPath, 'utf8').endsWith('\n') ? '\n' : '';
  appendFileSync(envPath, `${prefix}${envName}=${key}\n`);
  process.env[envName] = key;
  return privateKeyToAccount(key).address;
}

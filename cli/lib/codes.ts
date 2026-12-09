// Printable one-time codes. A code is 10 Crockford base32 characters (50 bits), shown as XXXXX-XXXXX.
// The server never stores a code in clear: it stores HMAC-SHA256(pepper, code) and a random codeId.
// The codeId that goes on chain is unrelated to the code, so seeing it on the explorer reveals nothing.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import { toHex, type Address, type Hex } from 'viem';
import { DATA_DIR } from './config.ts';
import { readJson, writeJson } from './store.ts';

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; // Crockford: no I, L, O, U
export const CODE_CHARS = 10;

export function generateCode(): string {
  const bytes = randomBytes(CODE_CHARS);
  let out = '';
  for (let i = 0; i < CODE_CHARS; i++) out += ALPHABET[bytes[i] & 31];
  return `${out.slice(0, 5)}-${out.slice(5)}`;
}

/** Accepts lower case, spaces, missing dash, and the usual misreads (O→0, I/L→1). */
export function normalizeCode(input: string): string | undefined {
  const s = input.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  if (s.length !== CODE_CHARS || [...s].some((c) => !ALPHABET.includes(c))) return undefined;
  return `${s.slice(0, 5)}-${s.slice(5)}`;
}

export function hashCode(pepper: Hex, code: string): Hex {
  return toHex(createHmac('sha256', Buffer.from(pepper.slice(2), 'hex')).update(code).digest());
}

export function sameHash(a: Hex, b: Hex): boolean {
  const x = Buffer.from(a.slice(2), 'hex');
  const y = Buffer.from(b.slice(2), 'hex');
  return x.length === y.length && timingSafeEqual(x, y);
}

export interface CodeRecord {
  codeHash: Hex;
  codeId: Hex;
  batch: string;
  budgetWei: string;
  maxTx: number;
  expiry: number; // unix seconds, enforced by the redeem server
  epoch?: number; // voucher epoch signed into payerData (on-chain cut-off, see setMinEpoch); default 1
  target: Address;
  selector: Hex;
  boundTo?: Address;
  redeemedAt?: string;
  dripTx?: Hex[];
  revoked?: boolean;
  failedAttempts: number;
}

export interface CodeDb {
  pepper: Hex;
  codes: CodeRecord[];
}

export const CODE_DB = join(DATA_DIR, 'codes.json');

export function loadCodeDb(): CodeDb {
  const db = readJson<CodeDb | undefined>(CODE_DB, undefined);
  if (db) return db;
  const fresh: CodeDb = { pepper: toHex(randomBytes(32)), codes: [] };
  writeJson(CODE_DB, fresh);
  return fresh;
}

export const saveCodeDb = (db: CodeDb): void => writeJson(CODE_DB, db);

export function findCode(db: CodeDb, code: string): CodeRecord | undefined {
  const h = hashCode(db.pepper, code);
  return db.codes.find((c) => sameHash(c.codeHash, h));
}

export const newCodeId = (): Hex => toHex(randomBytes(32));

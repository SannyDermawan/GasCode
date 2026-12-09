// Pre-push secret check. Fails if a tracked file is a secret store, or if any secret value from .env
// or data/ (issuer key, account keys, generated user keys, code pepper, printed codes) appears in a
// tracked file. Prints only file names, never the matching value.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR, ROOT } from './lib/config.ts';

const tracked = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: ROOT })
  .toString()
  .split('\0')
  .filter(Boolean);

const problems: string[] = [];
for (const f of tracked) {
  if (/^\.env($|\.)/.test(f) && f !== '.env.example') problems.push(`${f}: secret file would be committed`);
  if (f.startsWith('data/')) problems.push(`${f}: data/ holds secrets and must stay local`);
}

// Collect secret values: every .env value that looks like a key, plus everything under data/.
const secrets = new Set<string>();
const envPath = join(ROOT, '.env');
if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.+?)\s*$/.exec(line);
    if (m && /KEY|SECRET|PEPPER|MNEMONIC/.test(m[1]) && m[2].length >= 16) secrets.add(m[2].replace(/^0x/i, '').toLowerCase());
  }
}
// Secret fields in data/: private keys, the pepper, raw codes and their hashes. codeId and tx hashes are
// public (they appear in on-chain events), so they are not collected.
const SECRET_FIELD = /^(privateKey|key|pepper|code|codeHash|issuerKey)$/;
function collect(node: unknown): void {
  if (Array.isArray(node)) node.forEach(collect);
  else if (node && typeof node === 'object')
    for (const [k, v] of Object.entries(node)) {
      if (typeof v === 'string' && SECRET_FIELD.test(k) && v.length >= 10) secrets.add(v.replace(/^0x/i, '').toLowerCase());
      else collect(v);
    }
}
function walk(dir: string): void {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p);
    else if (name.endsWith('.json')) collect(JSON.parse(readFileSync(p, 'utf8')));
    else for (const m of readFileSync(p, 'utf8').matchAll(/([0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5})/g)) secrets.add(m[1].toLowerCase());
  }
}
walk(DATA_DIR);

for (const f of tracked) {
  const p = join(ROOT, f);
  if (!existsSync(p) || statSync(p).isDirectory() || statSync(p).size > 5_000_000) continue;
  const text = readFileSync(p, 'utf8').toLowerCase();
  for (const s of secrets) if (text.includes(s)) problems.push(`${f}: contains a secret value from .env or data/`);
}

if (problems.length) {
  console.error('Secret check FAILED:');
  for (const p of [...new Set(problems)]) console.error(`  - ${p}`);
  process.exit(1);
}
console.log(`Secret check passed: ${tracked.length} files scanned against ${secrets.size} local secret values.`);

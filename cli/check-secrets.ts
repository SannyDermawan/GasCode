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
function walk(dir: string): void {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p);
    else for (const m of readFileSync(p, 'utf8').matchAll(/0x([0-9a-fA-F]{64})\b|\b([0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5})\b/g)) {
      if (/privateKey|pepper|"code"/i.test(readFileSync(p, 'utf8'))) secrets.add((m[1] ?? m[2]).toLowerCase());
    }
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

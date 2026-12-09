import { test } from 'node:test';
import assert from 'node:assert/strict';
import { recoverAddress, slice, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { signVoucher, unpackPayerData, voucherDigest, type Voucher } from './voucher.ts';

// Same inputs as test_VoucherDigestVector in test/GasCodeSponsor.t.sol (chain 688690, sponsor 0x…c0de5).
const vector: Voucher = {
  sender: '0x1111111111111111111111111111111111111111',
  codeId: '0x000000000000000000000000000000000000000000000000000000000000c0de',
  budgetWei: 2_000_000_000_000_000n,
  maxTx: 10,
  expiry: 1_900_000_000n,
  target: '0x2222222222222222222222222222222222222222',
  selector: '0xe5c19b2d',
};
const SPONSOR = '0x00000000000000000000000000000000000c0dE5';
export const VECTOR_DIGEST: Hex = '0x98a707bf2cc1d99de01c5911b7fcec5bc4edc086b4433fa09e2dbed13f03b995';

test('voucher digest matches the Solidity contract (cross-check vector)', () => {
  assert.equal(voucherDigest(vector, 688690, SPONSOR), VECTOR_DIGEST);
});

test('signed payerData is 125 bytes, unpacks, and recovers the issuer', async () => {
  const key: Hex = '0x00000000000000000000000000000000000000000000000000000000000a11ce';
  const pd = await signVoucher(vector, 688690, SPONSOR, key);
  assert.equal((pd.length - 2) / 2, 125);
  const u = unpackPayerData(pd);
  assert.equal(u.codeId, vector.codeId);
  assert.equal(u.budgetWei, vector.budgetWei);
  assert.equal(u.maxTx, vector.maxTx);
  assert.equal(u.expiry, vector.expiry);
  const v = Number(BigInt(slice(pd, 124, 125)));
  assert.ok(v === 27 || v === 28);
  const signer = await recoverAddress({
    hash: voucherDigest(vector, 688690, SPONSOR),
    signature: { r: slice(pd, 60, 92), s: slice(pd, 92, 124), yParity: v - 27 },
  });
  assert.equal(signer, privateKeyToAccount(key).address);
});

test('budget out of range is refused', async () => {
  await assert.rejects(signVoucher({ ...vector, budgetWei: 2n ** 128n }, 1, SPONSOR, `0x${'1'.padStart(64, '0')}`));
});

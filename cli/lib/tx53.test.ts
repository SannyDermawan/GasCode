import { test } from 'node:test';
import assert from 'node:assert/strict';
import { recoverAddress, type Hex } from 'viem';
import { decodeTx53, payerDigest, senderDigest, serialize, signTx53, type Tx53Fields } from './tx53.ts';

// Vector from PharosNetwork/pharos-proposal, proposals/sponsored_transaction.md ("Test Cases").
const V = {
  sender: '0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a',
  payer: '0x1563915e194d8cfba1943570603f7606a3115508',
  payerDigest: '0xa869aff4d1e5e7842591555af8f4d4ae957f4f16ce67846dae43ce4917401143',
  payerData:
    '0x8db884349cab407ff72e20e2210dce9c197fb20972669e5229c63b6797a9786813be0756a50d40116344bea784813e3edc06c12297b69c28bb517609c3da324f00',
  senderDigest: '0xbcdd6a47eb61aebd0bf0c10495715e0b79117e7574f9c29232a13c1dd469e761',
  raw: '0x53f8aa82053980010a82c3508080826000c0941563915e194d8cfba1943570603f7606a3115508b8418db884349cab407ff72e20e2210dce9c197fb20972669e5229c63b6797a9786813be0756a50d40116344bea784813e3edc06c12297b69c28bb517609c3da324f0001a095792930f25103b264d0214d94b1474761e60ac682fcf4fb872025f7fc0464d0a04ada0eb20f64b5be56c19f9c34fcf026079129a9393da5d5171ab398a1d441eb',
  hash: '0xc66e09ea428485b2dbf61a7c74b39acaf302aa8670b3dd7d4f212c06709607fe',
} as const;

const fields: Tx53Fields = {
  chainId: 1337n,
  nonce: 0n,
  maxPriorityFeePerGas: 1n,
  maxFeePerGas: 10n,
  gasLimit: 50000n,
  to: null,
  value: 0n,
  data: '0x6000',
  accessList: [],
  payer: V.payer,
  payerData: V.payerData,
};

test('spec vector: digests', () => {
  assert.equal(senderDigest(fields), V.senderDigest);
  assert.equal(payerDigest(fields, V.sender), V.payerDigest);
});

test('spec vector: decode, recover, re-encode', async () => {
  const tx = await decodeTx53(V.raw);
  assert.equal(tx.sender.toLowerCase(), V.sender);
  assert.equal(tx.hash, V.hash);
  assert.equal(serialize(tx, tx.yParity, tx.r, tx.s), V.raw);
  const pd = V.payerData;
  const payer = await recoverAddress({
    hash: V.payerDigest,
    signature: { r: `0x${pd.slice(2, 66)}`, s: `0x${pd.slice(66, 130)}`, yParity: Number(pd.slice(130, 132)) },
  });
  assert.equal(payer.toLowerCase(), V.payer);
});

test('domain separation: sender and payer digests differ', () => {
  assert.notEqual(senderDigest(fields), payerDigest(fields, V.sender));
});

test('sign and round-trip', async () => {
  const key: Hex = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
  const tx = await signTx53({ ...fields, chainId: 688689n, to: V.payer, data: '0x' }, key);
  const back = await decodeTx53(tx.raw);
  assert.equal(back.sender, tx.sender);
  assert.equal(back.hash, tx.hash);
});

test('field checks', () => {
  assert.throws(() => senderDigest({ ...fields, payer: '0x0000000000000000000000000000000000000000' }));
  assert.throws(() => senderDigest({ ...fields, maxFeePerGas: 0n }));
  assert.throws(() => senderDigest({ ...fields, gasLimit: 2n ** 64n }));
});

test('rejects wrong field count', async () => {
  await assert.rejects(decodeTx53('0x53c0'));
});

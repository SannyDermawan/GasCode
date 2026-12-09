// GasCode vouchers: EIP-712 typed data signed by the issuer, packed into 125 bytes of payerData.
import { concatHex, hashTypedData, hexToBigInt, numberToHex, pad, size, slice, type Address, type Hex } from 'viem';
import { sign } from 'viem/accounts';

export interface Voucher {
  sender: Address;
  codeId: Hex; // bytes32
  budgetWei: bigint; // uint128
  maxTx: number; // uint32
  epoch: bigint; // uint64, the contract's voucher generation (owner-controlled, not a clock)
  target: Address;
  selector: Hex; // bytes4
}

export const VOUCHER_TYPES = {
  GasVoucher: [
    { name: 'sender', type: 'address' },
    { name: 'codeId', type: 'bytes32' },
    { name: 'budgetWei', type: 'uint128' },
    { name: 'maxTx', type: 'uint32' },
    { name: 'epoch', type: 'uint64' },
    { name: 'target', type: 'address' },
    { name: 'selector', type: 'bytes4' },
  ],
} as const;

export const PAYER_DATA_LENGTH = 125;

export function domain(chainId: number, sponsor: Address) {
  return { name: 'GasCode', version: '1', chainId, verifyingContract: sponsor } as const;
}

export function voucherDigest(v: Voucher, chainId: number, sponsor: Address): Hex {
  return hashTypedData({
    domain: domain(chainId, sponsor),
    types: VOUCHER_TYPES,
    primaryType: 'GasVoucher',
    message: { ...v, maxTx: v.maxTx },
  });
}

/** Signs a voucher and packs it: codeId | budget(16) | maxTx(4) | epoch(8) | r | s | v. */
export async function signVoucher(v: Voucher, chainId: number, sponsor: Address, issuerKey: Hex): Promise<Hex> {
  if (v.budgetWei < 0n || v.budgetWei >= 2n ** 128n) throw new Error('budget must fit uint128');
  if (v.maxTx < 0 || v.maxTx >= 2 ** 32) throw new Error('maxTx must fit uint32');
  const sig = await sign({ hash: voucherDigest(v, chainId, sponsor), privateKey: issuerKey });
  const vByte = sig.yParity === 1 ? '0x1c' : '0x1b';
  const out = concatHex([
    pad(v.codeId, { size: 32 }),
    numberToHex(v.budgetWei, { size: 16 }),
    numberToHex(v.maxTx, { size: 4 }),
    numberToHex(v.epoch, { size: 8 }),
    sig.r,
    sig.s,
    vByte,
  ]);
  if (size(out) !== PAYER_DATA_LENGTH) throw new Error('internal: bad payerData length');
  return out;
}

/** Reads the voucher limits back out of payerData (sender, target and selector come from the tx). */
export function unpackPayerData(pd: Hex): { codeId: Hex; budgetWei: bigint; maxTx: number; epoch: bigint } {
  if (size(pd) !== PAYER_DATA_LENGTH) throw new Error(`payerData must be ${PAYER_DATA_LENGTH} bytes`);
  return {
    codeId: slice(pd, 0, 32),
    budgetWei: hexToBigInt(slice(pd, 32, 48)),
    maxTx: Number(hexToBigInt(slice(pd, 48, 52))),
    epoch: hexToBigInt(slice(pd, 52, 60)),
  };
}

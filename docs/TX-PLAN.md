# Transaction plan (Atlantic Testnet)

Every on-chain transaction GasCode sends, written down before it is sent. Committee quotas are fixed
for the round, so each transaction must earn its place as evidence. No farming: three brand-new demo
wallets at most (`user1`..`user3`, enforced in `cli/lib/users.ts`).

Gas price for all transactions: `maxFeePerGas` 1 gwei, tip 0 (Atlantic base fee is 1 gwei).
"Faucet" = the permissionless FaucetSponsor `0x0873…1356`, whose per-sender allowance is 0.01 PHRS.

## Status legend

`planned` → `sent` (hash in SUBMISSION_PROOF.md) / `refused` (admission error recorded, nothing charged) / `dropped`.

## 1. Setup (`npm run gascode -- deploy`), payer: deployer

| # | Tx | From | Approx. gas | Why |
| --- | --- | --- | --- | --- |
| S1 | deploy `GuestBook` | deployer | ~200k | demo target with `sign(n)` (0 reverts) and a non-allowlisted `shout(n)` |
| S2 | deploy `GasCodeSponsor` | deployer | ~2.3M | the policy |
| S3 | `setAllowed(GuestBook, sign(uint256), true)` | deployer | ~50k | allowlist |

## 2. Verification (`npm run gascode -- verify`), Path B

"direct" = a 0x53 from the named account to `GasCodeSponsor.willPay(ctx)`, paid by the Faucet. These run the
policy on chain with the real `msg.sender` without spending committee quota or the account's own PHRS.

| # | Case | From | Payer | Tx | Expected |
| --- | --- | --- | --- | --- | --- |
| V-1 | CTRL | B | TargetedSponsor | reference app with a positive integer (only if `REFERENCE_APP_ADDRESS` is set and `willPay` simulation passes) | success, B pays 0 |
| V-2 | CTRL | B | Faucet | direct willPay with B's own voucher | `CodeBound`, `Sponsored` |
| V-3 | A1 | A | Faucet | direct willPay with A's voucher | `Sponsored` (binds A's code) |
| V-4 | A1 | C | Faucet | direct willPay, A's voucher as C's payerData | `Rejected(VoucherInvalid)` |
| V-5 | A1 | C | Faucet | direct willPay with A's exact context | `Rejected(CallerNotSender)` |
| V-6 | A1 | C | Faucet | direct willPay, issuer-signed voucher for A's bound code | `Rejected(CodeBoundElsewhere)` |
| V-7 | A2 | A | Faucet | direct willPay targeting `GuestBook.shout` | `Rejected(TargetNotAllowed)` |
| V-8 | A3 | A | Faucet | direct willPay with value 1 wei | `Rejected(ValueNotAllowed)` |
| V-9 | A3 | A | Faucet | direct willPay with gasLimit 400k | `Rejected(GasLimitTooHigh)` |
| V-10 | V2 | A | Faucet | direct willPay with a voucher expired 60 s ago | `Rejected(VoucherExpired)` |
| V-11 | V2 | deployer | self | `revoke(codeId)` | success |
| V-12 | V2 | A | Faucet | direct willPay with the revoked code | `Rejected(CodeRevoked)` |
| V-13..15 | V3 | A | Faucet | maxTx-2 code, three requests | `Sponsored`, `Sponsored`, `Rejected(TxLimitReached)` |
| V-16..17 | V3 | A | Faucet | 0.0002 PHRS code, two 150k requests | `Sponsored`, `Rejected(CodeBudgetExhausted)` |
| V-18 | B1 | A | Faucet | `GuestBook.sign(0)` | status 0, vault pays, A pays 0 |
| V-19 | B2 | A | Faucet | `GuestBook.sign(2)` | vault pays |
| V-20 | B2 | A | self | ordinary tx calling willPay directly | A pays its own gas, `Sponsored` |
| V-21 | B2 | A | GasCode | `GuestBook.sign(3)` | refused at admission (errcode 164, below water level): no tx, no charge |
| V-22 | B2 | A | Faucet | `GuestBook.sign(4)` with gasLimit 15,000,000 | refused by the Faucet's willPay; included with status 0 and charged to A (documented behaviour), or refused at admission |
| V-23 | ON | user1 | Faucet | `GuestBook.sign(7)` before activation | refused at admission (errcode 80004): no tx |
| V-24.. | ACT | deployer | self | activation drip to user1: 1 wei, then ×1000 only if still inactive (max 0.001 PHRS) | `isExist` becomes true; smallest amount recorded |
| V-25 | ON | user1 | Faucet | direct willPay with user1's voucher | `CodeBound`, `Sponsored` from a 1-wei wallet |
| V-26 | ON | user1 | Faucet | `GuestBook.sign(7)` | success, user1 pays 0, balance stays = drip |
| V-27 | ON | user1 | GasCode | `GuestBook.sign(8)` | refused at admission (errcode 164) in Path B; success in Path A |

Estimated cost: committee accounts A/B/C use only Faucet allowance except V-20 (A, ~0.0001 PHRS) and V-22
(A, ~0.00003 PHRS if included). Deployer: S1-S3 ~0.0026 PHRS, V-11 ~0.00005, drips ≤ 0.001 PHRS.

## 3. Path A (only after 20+ PHRS arrive for the water level)

| # | Tx | From | Why |
| --- | --- | --- | --- |
| P-1 | `fundVault()` with 20.05 PHRS | deployer | lock above the 20 PHRS water level (M 1000 × G 20M × P 1 gwei) |
| P-2 | `setVaultMaxGasPrice(1 gwei)` | deployer | P = base fee, the lowest usable value |
| P-3 | re-run `verify` | as above | V-21 and V-27 now succeed with GasCode paying; CTRL, A1 and B1 add a real 0x53 through GasCode |
| P-4 | `requestVaultWithdrawal`, then `claimVaultWithdrawal` 256 blocks later | deployer | return the PHRS after review, if the team asks |

## 4. Not planned

- No extra wallets beyond `user1` (onboarding) and, only if the onboarding run must be repeated, `user2`/`user3`.
- No transaction against other participants' contracts or payers. No load or concurrency spam.
- An open question we will test once, with user1 after the ON flow, only if it costs nothing extra: what Atlantic
  does with an over-allowance (refused) 0x53 from a sender whose balance (1 wei) cannot pay its own gas. If the
  result looks like a protocol discrepancy, it is reported to the owner and the private Pharos channel first,
  not published.

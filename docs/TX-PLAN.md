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
| V-21 | B2 | A | GasCode | `GuestBook.sign(3)` | refused at admission: no tx, no charge (observed: errcode 165, the vault has no max gas price yet) |
| V-22 | B2 | A | Faucet | `GuestBook.sign(4)` with gasLimit 15,000,000 | refused by the Faucet's willPay; included with status 0 and charged to A (documented behaviour), or refused at admission |
| V-23 | ON | user1 | Faucet | `GuestBook.sign(7)` before activation | refused at admission (errcode 80004): no tx |
| V-24.. | ACT | deployer | self | activation drip to user1: 1 wei, then ×1000 only if still inactive (max 0.001 PHRS) | `isExist` becomes true; smallest amount recorded |
| V-25 | ON | user1 | Faucet | direct willPay with user1's voucher | `CodeBound`, `Sponsored` from a 1-wei wallet |
| V-26 | ON | user1 | Faucet | `GuestBook.sign(7)` | success, user1 pays 0, balance stays = drip |
| V-27 | ON | user1 | GasCode | `GuestBook.sign(8)` | refused at admission in Path B (observed: errcode 165); success in Path A |

Estimated cost: committee accounts A/B/C use only Faucet allowance except V-20 (A, ~0.0001 PHRS) and V-22
(A, ~0.00003 PHRS if included). Deployer: S1-S3 ~0.0026 PHRS, V-11 ~0.00005, drips ≤ 0.001 PHRS.

## 3. Path A (vault funded by the organizers)

| # | Tx | From | Why |
| --- | --- | --- | --- |
| P-1 | `setVaultMaxGasPrice(2 gwei)` | deployer | cap for the vault; water level 1000 × 20M × 2 gwei = 40 PHRS |
| P-2 | `SponsorRegistry.lockFor(GasCodeSponsor)`, 45 PHRS | organizers | Track 1 funding, after their code review |
| P-3 | one `GuestBook.sign(5)` with GasCode as payer | A | smoke test before the full run |
| P-4 | re-run `verify`: V-21 and V-27 now succeed, and these are added as real 0x53 with GasCode as payer | A, B, C, user3 | B control; C with A's voucher and with a voucher for A's code; A with shout, value 1 wei, gasLimit 400k, expired epoch, revoked code, used-up tx limit, used-up budget; A `sign(0)` revert; user3's first two transactions |

Each refusal costs its sender its own gas (A and C are pre-funded for this). user3 only sends after the preflight accepts.

## 4. Not planned

- No extra wallets beyond `user1` (onboarding) and, only if the onboarding run must be repeated, `user2`/`user3`.
- No transaction against other participants' contracts or payers. No load or concurrency spam.

## 5. Status

- **v1, 9 Dec 2026:** S1-S3 and V-2..V-27 sent by `npm run gascode -- e2e` against GasCodeSponsor v1
  `0xf67d…87fa` (V-1 skipped). Demo wallet `user1`. ACT ladder: one step (1 wei). Kept as history in
  `evidence/verify-v1.json`; v1 is superseded because it read `block.timestamp` and wrote a global slot.
- **Step 2 baseline, 9 Dec 2026:** 3 transactions on the organizers' ChallengeSponsor (`npm run gascode -- challenge`):
  B `run(1)`, C `run(1)`, A `run(0)`. Hashes in SUBMISSION_PROOF.md.
- **v2, 9 Dec 2026:** S1-S3 again for GasCodeSponsor v2 and GuestBook v2 (deploy, `setAllowed`), then V-2..V-27 again
  with demo wallet `user2` (`verify --user user2`). Two demo wallets used of three.
- One additional diagnostic 0x53 from `user1` after the v1 run (not part of the suite, not repeated).
- **Funding prep, 9 Dec 2026:** `setVaultMaxGasPrice(2 gwei)` on GasCodeSponsor v2 (tx `0x0143d172d7cda24b613a243d3a0184b67e725e1e6f4a1b50e00019db19216423`), so the organizers can `lockFor` it. Water level at 2 gwei: 40 PHRS.
- **Path A, 14 Dec 2026:** P-1 to P-4 done. P-2 is tx `0xd3183b2d9d7121d864bddfffe0cb82ddc14eaef713883150720525f04124420e`
  (block 34387810, 11 Dec), P-3 is `0x130e18df635bca75cbabe04b8502fb121f344816940613006745e9b1c842f0c0`. `verify --user user3`
  passed 11/11 with GasCode as payer. All three demo wallets are used; no further onboarding runs are planned.
- **Unplanned, 14 Dec 2026:** one failed contract creation (`0xfe89515870b5bb7da6e491a7a32b716b2c60235f2ce18687a36c2c72301d4909`,
  status 0, nothing deployed) from the well-known public test address of private key 1. It was sent by mistake while
  checking that `deploy` gives other people their own copy; such checks belong on anvil.

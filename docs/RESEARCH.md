# Research notes (day 1, 9 December 2026)

Everything below was read from primary sources or checked against Atlantic Testnet with read-only
RPC calls on 9 December 2026. Items marked **unverified** are claims we have not reproduced yet.

## Sources read

| Source | What we took from it |
| --- | --- |
| Challenge page (Notion, "Build Gasless on Pharos: Developer Challenge") | Rules, tracks, required boundary evidence, review criteria |
| `PharosNetwork/pharos-proposal`, `proposals/sponsored_transaction.md` (commit `64682a4`, 27 Oct 2026) | Normative 0x53 spec: payload, signing digests, `PaymentContext`, registry probes, water level, settlement |
| `docs.pharos.xyz/llms.txt` | Docs index. It has **no page on sponsored transactions**; the proposal repo is the only written spec |
| Atlantic public RPC `https://atlantic.dplabs-internal.com` | Chain id, base fee, vault balances, `eth_getProof.isExist`, receipts |
| `PharosNetwork/examples` | Repo layout for a later PR: one folder per topic (`dapp`, `token`, `transaction`, ...) |
| Public entries: TriplePlayLabs/pharos-gasless (MIT), alpertungax1/pharos-quotashield (no licence file), mevlanayalcin/pharos-gasless-guard (MIT), samigulec/pharos-sponsor-kit (no licence file), windicitralestari01-cmd/pharos-gasless (no licence file), s70239176-ctrl/sharedtank (no licence file) | Read for protocol facts only. No code copied |

## Rules that bind this build

- Track 1: a Solidity sponsor implementing the 8-field `willPay(PaymentContext)`.
- **Every track must include:** a boundary-verification script, confirmed on-chain receipts for at
  least two boundary cases, and a successful Account B control transaction. Must be independently
  reproducible.
- Boundary cases may use "the assigned A/B/C accounts **or a self-deployed sponsor with equivalent
  test roles**".
- Submit: repo with reusable source, README, verification scripts with exact commands, initial
  account and quota snapshots, confirmed hashes (incl. Account B control), a fee-attribution
  write-up using balances, receipts and settlement evidence. "Changes in the shared vault balance
  alone are not sufficient attribution evidence."
- No credit for transaction farming, extra wallets, or an unchanged starter.
- "Using your own legitimate quota or confirming documented revert deductions does not constitute a
  vulnerability." Suspected security issues go to the private channel first.
- Public RPC: 500 requests / 5 min, 64 pending tx per address.
- Review: practical engineering value, boundary verification, reproducibility.

## Deadline

Campaign 07/12/26 to 17/12/26. Days 8-9 are "submission cutoff and independent review", so the cutoff
falls on 14-15 December if day 1 is 7 December. **The page gives no exact hour.** Plan to be
submit-ready by the end of 13 December.

## 0x53 specification (from the proposal, normative)

- Envelope `0x53 ‖ rlp([chain_id, nonce, max_priority_fee_per_gas, max_fee_per_gas, gas_limit, to,
  value, data, access_list, payer, payer_data, y_parity, r, s])`, exactly 14 fields.
- `sender_digest = keccak256(0x53 ‖ rlp([... first 11 fields ...]))`; the sender signature commits to
  `payer` and `payer_data`.
- Empty-code payer: `payer_data` is a 65-byte ECDSA signature over
  `keccak256(0x53 ‖ 0x00 ‖ rlp([chain_id, sender, nonce, tip, max_fee, gas_limit]))`.
  Non-empty-code payer: `payer_data` goes to `willPay` unchanged.
- `PaymentContext` = `(uint256 chainId, address sender, uint64 nonce, uint64 gasLimit, uint256
  maxFeePerGas, uint256 maxPriorityFeePerGas, Call[] calls, bytes payerData)`,
  `Call = (address to, uint256 value, bytes data)`. `calls` always has exactly one element.
- `willPay` selector and `ISponsor` interface id: `0x1e0cf379`. The call is non-static, **its caller is
  the sender**, value 0, depth 1, gas `min(20,000,000, G, gas left after intrinsic)`. Gas used by
  `willPay` is charged to the transaction (so to the payer).
- Acceptance = call succeeds and returns exactly the 32-byte ABI `true`, with no `SELFDESTRUCT`.
  Failure rolls back the frame's writes and logs. Accepted writes persist even if the body reverts.
- Registry deposit probes (`lock` / `lockFor`): STATICCALL 30,000 gas, `supportsInterface(0x01ffc9a7)
  == true`, `supportsInterface(0xffffffff) == false`, `supportsInterface(0x1e0cf379) == true`.
- Funding: water level `W = M × G × P` (M = max tx per block, G = max gas per tx, P = vault
  `max_gasprice`); needs `lock_balance >= W` and no pending withdrawal; admission needs
  `max_fee_per_gas <= P`.
- Settlement: payer owes `gas_used × effective_gas_price`, settled per block from the vault.
- Spec says a funding or authorization failure makes the transaction **invalid, never included, no fee**.

## Facts verified on Atlantic (read-only, 9 Dec)

| Fact | Result |
| --- | --- |
| Chain id | `688689` |
| Base fee | `1,000,000,000` wei (1 gwei), latest block ~34,258,245 |
| Block gas limit | `1,000,000,000` |
| SponsorRegistry `0x6971878D08a820dCd2ac83a879752788aDE4F6C5` | has code (268-byte proxy). `lockedBalanceOf`, `maxGasPriceOf` answer |
| FaucetSponsor `0x0873...1356` vault | ~999.99 PHRS locked, `maxGasPriceOf` = 20 gwei |
| TargetedSponsor `0x78e4...dA66` vault | ~999.99 PHRS locked, `maxGasPriceOf` = 20 gwei |
| FaucetSponsor per-sender allowance | `allowanceOf(address)` (selector `0xbfd2385e`) = `1e16` wei (0.01 PHRS) for a fresh account |
| `eth_getProof` returns Pharos field `isExist` | yes: an address with balance returns `isExist: true, nonce: 0x0` |
| **Refused request included and charged** | Tx `0x7e0c02b5…f733` (type `0x53`, payer FaucetSponsor, gas 15,000,000, empty `payerData`) is in block `0x208b128` with **status 0**, gasUsed 31,216 at 1 gwei. So on Atlantic a refused `willPay` can be included, **unlike the proposal text** |

## Claims from other entries, checked or still open

| Claim | Status |
| --- | --- |
| Registry ABI: `lock`, `lockFor`, `setMaxGasPrice`, `withdraw`, `claim`, `lockedBalanceOf`, `maxGasPriceOf`, `withdrawalOf`; claim after 256 blocks | `lockedBalanceOf` / `maxGasPriceOf` verified. The rest **unverified** (needs a vault of our own) |
| Water level `1000 × 20,000,000 × P`, so 20 PHRS at P = 1 gwei; errcodes 164 (below water level) / 165 (gas price too high) | **165 verified** (9 Dec): a 0x53 naming our unfunded GasCode (max gas price 0) is refused at admission with `errcode 165 TX_SPONSOR_GASPRICE_TOO_HIGH`, no tx. Formula matches the spec. M = 1000 **unverified**. With base fee 1 gwei, P cannot go below 1 gwei, so **a self-funded GasCode vault needs >= 20 PHRS** |
| Activation = account exists in state; 0x53 from an unknown account gets `errcode 80004` | **Verified** (ON case, 9 Dec): `errcode 80004 INVALID_ACCOUNT_ADDRESS`, no tx |
| 0.001 PHRS activates an account | **Verified and improved: 1 wei activates** a brand-new account (ACT, 9 Dec) |
| `willPay` caller is `msg.sender == tx.origin == sender` | Matches the spec. `msg.sender == ctx.sender` **confirmed on chain** (14 Dec): GasCode's `CallerNotSender` check passes in real 0x53 requests it pays for |
| `eth_call` on Atlantic uses base fee 0 unless a legacy `gasPrice` is given | **unverified**; our preflight always passes `gasPrice` anyway |

## Differences from the PRD

1. The PRD's "Dari README peserta lain" list is accurate where checked, but the proposal repo is the
   authoritative spec and the PRD does not cite it.
2. The proposal says refused requests are never included; Atlantic includes them (status 0, sender
   pays). The challenge page also says "A rejected transaction that is included on-chain may charge
   gas to the sender". The PRD states this correctly.
3. `willPay` is called **by the sender**, so anyone can call it directly as a normal transaction.
   A policy that writes per-user state in `willPay` must check `msg.sender == ctx.sender`, or a third
   party could replay a victim's public voucher in a direct call and burn the victim's budget. The PRD's
   check list misses this; GasCode adds it as check 0 (`CallerNotSender`).
4. The PRD lists `willPay` checks that revert with named errors. Because a refusal is rolled back in a
   real sponsored transaction anyway, GasCode instead **returns `false` and emits
   `Rejected(reason)`**; the reason survives in direct (self-paid) calls, which is what makes Path B
   evidence readable on the explorer, and `preflight(ctx)` returns the same reason as a view.
5. Deadline: the page states only "days 8-9"; the PRD's 13-14 Dec estimate is one day early if day 1
   is 7 Dec. We plan for 13 Dec to be safe.

## What this means for the design

- Path B (no 20 PHRS): prove the policy with Foundry tests plus direct `willPay` transactions on
  Atlantic (each boundary case leaves a receipt with a `Rejected(reason)` or `Sponsored` event), and
  prove the brand-new-wallet onboarding (activation drip, then a real `0x53`) through the
  FaucetSponsor.
- Path A (when 20 PHRS arrive): `lockFor(GasCodeSponsor)` with 20+ PHRS, `setMaxGasPrice(1 gwei)`,
  then the same onboarding with GasCode as the payer. No contract change.

## Step 2 update (published 9 Dec 2026)

Source: the organizers' Step 2 guide and starter kit
[code-tsao/pharos-sponsored-tx-challenge-starter-kit](https://github.com/code-tsao/pharos-sponsored-tx-challenge-starter-kit)
(commit 9e5d8d6). What changed for us, and what we did:

| Fact | Effect on GasCode |
| --- | --- |
| Deadline **Sat 19 Dec 2026, 23:59 UTC+8**; Track 1 funding requests by Wed 16 Dec | Planning date moved from 13 Dec |
| `ChallengeSponsor` `0xfa21…431B` and `ReferenceApp` `0x8C8b…0983` (`run(n)`, `run(0)` reverts); A 0.02, B 0.01, C 0 budget | `npm run gascode -- challenge` proves B control, C declined and A approved-then-reverted on it |
| Boundaries must be re-proven against ChallengeSponsor **or your own funded sponsor** | ChallengeSponsor baseline + GasCode's own policy cases (direct `willPay`) until GasCode is funded |
| Track 1 sponsors can request vault funding (code@pharos.xyz, "Track 1 funding: <team>"), code reviewed first | This is Path A. Granted 11 Dec: 45 PHRS locked for GasCodeSponsor |
| Policy rules: `willPay` must be deterministic (no `block.timestamp`/`number`/`blockhash`, no external calls) and should not write a shared slot (Atlantic runs sponsored txs in parallel, conflicts by slot) | **v1 broke both** (timestamp expiry and cooldown; global `totalReserved`). v2 uses an owner-set epoch, drops the cooldown and the global counter, and tests the write set with `vm.accesses`. v1 (`0xf67d…87fa`) is kept only as history in `deployments/atlantic-v1.json` and `evidence/verify-v1.json` |
| The guide names the token `PROS`; the explorer and RPC still show `PHRS` | We keep `PHRS` in text; same token |
| The pool runs `willPay` at admission only to infer read/write sets, never to reject | Matches what we saw: policy refusals are included with status 0 |
| Contracts should be source-verified on pharosscan | GasCodeSponsor and GuestBook v2 verified through the SocialScan API (`forge verify-contract --verifier blockscout --verifier-url https://api.socialscan.io/pharos-atlantic-testnet/v1/explorer/command_api/contract`) |

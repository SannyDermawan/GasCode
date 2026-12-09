// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Base} from "./Base.t.sol";
import {GasCodeSponsor} from "../src/GasCodeSponsor.sol";
import {GuestBook} from "../src/demo/GuestBook.sol";
import {PaymentContext, Call} from "../src/interfaces/ISponsor.sol";
import {ISponsorRegistry} from "../src/interfaces/ISponsorRegistry.sol";
import {MockSponsorRegistry} from "./mocks/MockSponsorRegistry.sol";

contract GasCodeSponsorTest is Base {
    uint256 internal constant _CODES_SLOT = 5; // storage slot of `_codes` (forge inspect GasCodeSponsor storageLayout)
    // ------------------------------------------------------------------ happy path and binding

    function test_AcceptsValidVoucherAndBindsCode() public {
        PaymentContext memory ctx = _signCtx(userA, _voucher(userA, CODE_A));
        vm.expectEmit(true, true, false, true, address(sponsor));
        emit GasCodeSponsor.CodeBound(CODE_A, userA, BUDGET, MAX_TX);
        vm.expectEmit(true, true, false, true, address(sponsor));
        emit GasCodeSponsor.Sponsored(CODE_A, userA, 100_000 gwei, 1, 100_000 gwei);
        (bool accepted, bool bodyOk) = _sponsored(ctx);
        assertTrue(accepted);
        assertTrue(bodyOk);

        GasCodeSponsor.Code memory c = sponsor.codeOf(CODE_A);
        assertEq(c.boundTo, userA);
        assertEq(c.txCount, 1);
        assertEq(c.spent, 100_000 gwei, "reserved gasLimit * maxFeePerGas");
        assertEq(c.budget, BUDGET);
        assertEq(c.maxTx, MAX_TX);
        assertEq(book.signatures(userA), 1, "msg.sender in the app is the user, not the sponsor");
    }

    function test_PreflightMatchesAcceptance() public {
        PaymentContext memory ctx = _signCtx(userA, _voucher(userA, CODE_A));
        (GasCodeSponsor.Reason r, bytes32 id, uint256 cost) = sponsor.preflight(ctx);
        assertEq(uint8(r), uint8(GasCodeSponsor.Reason.None));
        assertEq(id, CODE_A);
        assertEq(cost, 100_000 gwei);
        assertTrue(_willPay(ctx));
    }

    function test_ReturnsCanonicalTrue() public {
        PaymentContext memory ctx = _signCtx(userA, _voucher(userA, CODE_A));
        vm.prank(userA, userA);
        (bool ok, bytes memory ret) = address(sponsor).call(abi.encodeCall(sponsor.willPay, (ctx)));
        assertTrue(ok);
        assertEq(ret, abi.encode(uint256(1)), "exactly 32 bytes, 31 zeros then 0x01");
    }

    // ------------------------------------------------------------------ A1: identity

    function test_A1_CannotUseSomeoneElsesVoucher() public {
        // C copies A's voucher (it is public in A's transaction) and sends it as its own payerData.
        _expectReject(_signCtx(userC, _voucher(userA, CODE_A)), GasCodeSponsor.Reason.VoucherInvalid);
    }

    function test_A1_ThirdPartyCannotBurnVictimBudgetInDirectCall() public {
        // C calls willPay directly with A's exact context. The node always calls with caller == sender.
        PaymentContext memory ctx = _signCtx(userA, _voucher(userA, CODE_A));
        vm.expectEmit(true, true, false, false, address(sponsor));
        emit GasCodeSponsor.Rejected(userA, GasCodeSponsor.Reason.CallerNotSender);
        vm.prank(userC, userC);
        assertFalse(sponsor.willPay(ctx));
        assertEq(sponsor.codeOf(CODE_A).spent, 0, "A's budget untouched");
        assertEq(sponsor.codeOf(CODE_A).boundTo, address(0), "code not bound by the attacker");
    }

    function test_A1_CodeBoundToFirstRedeemer() public {
        assertTrue(_willPay(_signCtx(userA, _voucher(userA, CODE_A))));
        // Even if the issuer (by mistake) signs the same code for C, the contract refuses.
        _expectReject(_signCtx(userC, _voucher(userC, CODE_A)), GasCodeSponsor.Reason.CodeBoundElsewhere);
    }

    function test_A1_ForeignIssuerRejected() public {
        bytes memory pd = _payerData(
            OTHER_ISSUER_PK, userA, CODE_A, BUDGET, MAX_TX, EPOCH, address(book), SIGN
        );
        _expectReject(_signCtx(userA, pd), GasCodeSponsor.Reason.VoucherInvalid);
    }

    // ------------------------------------------------------------------ A2: call isolation

    function test_A2_TargetNotAllowed() public {
        GuestBook other = new GuestBook();
        bytes memory pd = _voucher(userA, CODE_A);
        _expectReject(
            _ctx(userA, address(other), 0, abi.encodeCall(GuestBook.sign, (1)), 100_000, 1 gwei, pd),
            GasCodeSponsor.Reason.TargetNotAllowed
        );
    }

    function test_A2_SelectorNotAllowed() public {
        bytes memory pd = _voucher(userA, CODE_A);
        _expectReject(
            _ctx(userA, address(book), 0, abi.encodeCall(GuestBook.shout, (1)), 100_000, 1 gwei, pd),
            GasCodeSponsor.Reason.TargetNotAllowed
        );
    }

    function test_A2_ShortCalldataNotAllowed() public {
        bytes memory pd = _voucher(userA, CODE_A);
        _expectReject(_ctx(userA, address(book), 0, hex"aabb", 100_000, 1 gwei, pd), GasCodeSponsor.Reason.TargetNotAllowed);
    }

    function test_A2_VoucherBoundToSelector() public {
        // The owner allows shout too, but A's voucher was signed for sign(): still refused.
        vm.prank(owner);
        sponsor.setAllowed(address(book), SHOUT, true);
        bytes memory pd = _voucher(userA, CODE_A);
        _expectReject(
            _ctx(userA, address(book), 0, abi.encodeCall(GuestBook.shout, (1)), 100_000, 1 gwei, pd),
            GasCodeSponsor.Reason.VoucherInvalid
        );
    }

    function test_A2_BadCallCount() public {
        PaymentContext memory ctx = _signCtx(userA, _voucher(userA, CODE_A));
        Call[] memory two = new Call[](2);
        two[0] = ctx.calls[0];
        two[1] = ctx.calls[0];
        ctx.calls = two;
        _expectReject(ctx, GasCodeSponsor.Reason.BadCallCount);
        ctx.calls = new Call[](0);
        _expectReject(ctx, GasCodeSponsor.Reason.BadCallCount);
    }

    // ------------------------------------------------------------------ A3: value and caps

    function test_A3_ValueNotAllowed() public {
        bytes memory pd = _voucher(userA, CODE_A);
        _expectReject(
            _ctx(userA, address(book), 1, abi.encodeCall(GuestBook.sign, (1)), 100_000, 1 gwei, pd),
            GasCodeSponsor.Reason.ValueNotAllowed
        );
    }

    function test_A3_GasLimitTooHigh() public {
        bytes memory pd = _voucher(userA, CODE_A);
        _expectReject(
            _ctx(userA, address(book), 0, abi.encodeCall(GuestBook.sign, (1)), GAS_CAP + 1, 1 gwei, pd),
            GasCodeSponsor.Reason.GasLimitTooHigh
        );
        assertTrue(_willPay(_ctx(userA, address(book), 0, abi.encodeCall(GuestBook.sign, (1)), GAS_CAP, 1 gwei, pd)));
    }

    function test_A3_FeeTooHigh() public {
        bytes memory pd = _voucher(userA, CODE_A);
        _expectReject(
            _ctx(userA, address(book), 0, abi.encodeCall(GuestBook.sign, (1)), 100_000, FEE_CAP + 1, pd),
            GasCodeSponsor.Reason.FeeTooHigh
        );
    }

    function test_WrongChain() public {
        PaymentContext memory ctx = _signCtx(userA, _voucher(userA, CODE_A));
        ctx.chainId = 1;
        _expectReject(ctx, GasCodeSponsor.Reason.WrongChain);
    }

    function test_Paused() public {
        vm.prank(owner);
        sponsor.setPaused(true);
        _expectReject(_signCtx(userA, _voucher(userA, CODE_A)), GasCodeSponsor.Reason.Paused);
        vm.prank(owner);
        sponsor.setPaused(false);
        assertTrue(_willPay(_signCtx(userA, _voucher(userA, CODE_A))));
    }

    // ------------------------------------------------------------------ voucher format

    function test_VoucherMissing() public {
        _expectReject(_signCtx(userA, ""), GasCodeSponsor.Reason.VoucherMissing);
        _expectReject(_signCtx(userA, new bytes(124)), GasCodeSponsor.Reason.VoucherMissing);
        _expectReject(_signCtx(userA, new bytes(126)), GasCodeSponsor.Reason.VoucherMissing);
    }

    function test_VoucherTamperedBudgetIsInvalid() public {
        bytes memory pd = _voucher(userA, CODE_A);
        pd[40] = bytes1(uint8(pd[40]) ^ 0x01); // flip a bit inside budgetWei
        _expectReject(_signCtx(userA, pd), GasCodeSponsor.Reason.VoucherInvalid);
    }

    function test_VoucherHighSRejected() public {
        bytes memory pd = _voucher(userA, CODE_A);
        // Replace s by n - s and flip v: same signer under plain ecrecover, refused by the low-s rule.
        uint256 n = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
        bytes32 s;
        assembly {
            s := mload(add(pd, add(32, 92)))
        }
        bytes32 highS = bytes32(n - uint256(s));
        uint8 v = uint8(pd[124]) == 27 ? 28 : 27;
        for (uint256 i = 0; i < 32; i++) {
            pd[92 + i] = highS[i];
        }
        pd[124] = bytes1(v);
        _expectReject(_signCtx(userA, pd), GasCodeSponsor.Reason.VoucherInvalid);
    }

    function test_VoucherBadV() public {
        bytes memory pd = _voucher(userA, CODE_A);
        pd[124] = bytes1(uint8(0));
        _expectReject(_signCtx(userA, pd), GasCodeSponsor.Reason.VoucherInvalid);
    }

    // ------------------------------------------------------------------ V2: expiry and revocation

    function test_V2_VoucherExpired() public {
        bytes memory pd = _voucher(userA, CODE_A); // epoch 1
        assertTrue(_willPay(_signCtx(userA, pd)));
        vm.expectEmit(false, false, false, true, address(sponsor));
        emit GasCodeSponsor.MinEpochSet(2);
        vm.prank(owner);
        sponsor.setMinEpoch(2);
        _expectReject(_signCtx(userA, pd), GasCodeSponsor.Reason.VoucherExpired);
        // A voucher for the current epoch still works for the same bound wallet.
        bytes memory fresh = _payerData(ISSUER_PK, userA, CODE_A, BUDGET, MAX_TX, 2, address(book), SIGN);
        assertTrue(_willPay(_signCtx(userA, fresh)));
    }

    // ------------------------------------------------------------------ Atlantic: determinism, write set

    /// The decision does not depend on block time or height (Atlantic nodes must agree on it).
    function test_DecisionIgnoresBlockTimeAndHeight() public {
        PaymentContext memory ctx = _signCtx(userA, _voucher(userA, CODE_A));
        (GasCodeSponsor.Reason r1,, uint256 c1) = sponsor.preflight(ctx);
        vm.warp(block.timestamp + 3650 days);
        vm.roll(block.number + 10_000_000);
        (GasCodeSponsor.Reason r2,, uint256 c2) = sponsor.preflight(ctx);
        assertEq(uint8(r1), uint8(r2));
        assertEq(c1, c2);
    }

    /// willPay writes only the two slots of the code's own record: no global slot, so sponsored
    /// transactions of different users never conflict in Atlantic's parallel scheduler.
    function test_WillPayWritesOnlyTheCodeRecord() public {
        PaymentContext memory ctx = _signCtx(userA, _voucher(userA, CODE_A));
        vm.record();
        assertTrue(_willPay(ctx));
        (, bytes32[] memory writes) = vm.accesses(address(sponsor));
        bytes32 base = keccak256(abi.encode(CODE_A, uint256(_CODES_SLOT)));
        assertGt(writes.length, 0);
        for (uint256 i = 0; i < writes.length; i++) {
            assertTrue(writes[i] == base || writes[i] == bytes32(uint256(base) + 1), "write outside the code record");
        }
    }

    function test_V2_CodeRevoked() public {
        assertTrue(_willPay(_signCtx(userA, _voucher(userA, CODE_A))));
        vm.expectEmit(true, false, false, false, address(sponsor));
        emit GasCodeSponsor.CodeRevokedEvent(CODE_A);
        vm.prank(owner);
        sponsor.revoke(CODE_A);
        _expectReject(_signCtx(userA, _voucher(userA, CODE_A)), GasCodeSponsor.Reason.CodeRevoked);
    }

    function test_V2_IssuerRotationInvalidatesOldVouchers() public {
        bytes memory oldPd = _voucher(userA, CODE_A);
        assertTrue(_willPay(_signCtx(userA, oldPd)));
        vm.prank(owner);
        sponsor.setIssuer(vm.addr(OTHER_ISSUER_PK));
        _expectReject(_signCtx(userA, oldPd), GasCodeSponsor.Reason.VoucherInvalid);
        bytes memory newPd = _payerData(
            OTHER_ISSUER_PK, userA, CODE_A, BUDGET, MAX_TX, EPOCH, address(book), SIGN
        );
        assertTrue(_willPay(_signCtx(userA, newPd)), "the new issuer can re-issue for the same bound wallet");
    }

    function test_IssuerZeroDisablesEverything() public {
        vm.prank(owner);
        sponsor.setIssuer(address(0));
        _expectReject(_signCtx(userA, _voucher(userA, CODE_A)), GasCodeSponsor.Reason.VoucherInvalid);
    }

    // ------------------------------------------------------------------ V3: budget and tx limits

    function test_V3_TxLimitReached() public {
        bytes memory pd =
            _payerData(ISSUER_PK, userA, CODE_A, BUDGET, 2, EPOCH, address(book), SIGN);
        assertTrue(_willPay(_signCtx(userA, pd)));
        assertTrue(_willPay(_signCtx(userA, pd)));
        _expectReject(_signCtx(userA, pd), GasCodeSponsor.Reason.TxLimitReached);
    }

    function test_V3_BudgetExhaustedMidSession() public {
        // Budget fits exactly 3 requests of 100,000 gas at 1 gwei.
        bytes memory pd =
            _payerData(ISSUER_PK, userA, CODE_A, 300_000 gwei, 10, EPOCH, address(book), SIGN);
        for (uint256 i = 0; i < 3; i++) {
            assertTrue(_willPay(_signCtx(userA, pd)));
        }
        assertEq(sponsor.codeOf(CODE_A).spent, 300_000 gwei);
        _expectReject(_signCtx(userA, pd), GasCodeSponsor.Reason.CodeBudgetExhausted);
        // A smaller request that still fits is fine (budget is exact, not rounded).
        assertEq(sponsor.codeOf(CODE_A).txCount, 3);
    }

    function test_V3_LimitsFrozenAtFirstUse() public {
        assertTrue(_willPay(_signCtx(userA, _voucher(userA, CODE_A))));
        // A later voucher for the same code with a bigger budget and tx count does not raise the limits.
        bytes memory bigger =
            _payerData(ISSUER_PK, userA, CODE_A, 1 ether, 1000, EPOCH, address(book), SIGN);
        assertTrue(_willPay(_signCtx(userA, bigger)));
        GasCodeSponsor.Code memory c = sponsor.codeOf(CODE_A);
        assertEq(c.budget, BUDGET);
        assertEq(c.maxTx, MAX_TX);
    }

    function test_RefusedRequestBindsNothing() public {
        vm.prank(owner);
        sponsor.setCaps(50_000, FEE_CAP);
        _expectReject(_signCtx(userB, _voucher(userB, CODE_B)), GasCodeSponsor.Reason.GasLimitTooHigh);
        assertEq(sponsor.codeOf(CODE_B).boundTo, address(0), "refused request binds nothing");
    }

    // ------------------------------------------------------------------ B1: application revert

    function test_B1_AppRevertStillConsumesBudget() public {
        PaymentContext memory ctx =
            _ctx(userA, address(book), 0, abi.encodeCall(GuestBook.sign, (0)), 100_000, 1 gwei, _voucher(userA, CODE_A));
        (bool accepted, bool bodyOk) = _sponsored(ctx);
        assertTrue(accepted, "the policy accepts: it cannot know the body will revert");
        assertFalse(bodyOk, "sign(0) reverts");
        assertEq(sponsor.codeOf(CODE_A).spent, 100_000 gwei, "reservation persists");
        assertEq(sponsor.codeOf(CODE_A).txCount, 1);
        assertEq(book.signatures(userA), 0);
    }

    // ------------------------------------------------------------------ B side: other users untouched

    function test_RejectionsDoNotTouchOtherCodes() public {
        assertTrue(_willPay(_signCtx(userB, _voucher(userB, CODE_B))));
        GasCodeSponsor.Code memory before = sponsor.codeOf(CODE_B);
        _expectReject(_signCtx(userC, _voucher(userA, CODE_A)), GasCodeSponsor.Reason.VoucherInvalid);
        _expectReject(_signCtx(userC, _voucher(userB, CODE_B)), GasCodeSponsor.Reason.VoucherInvalid);
        _expectReject(_signCtx(userC, _voucher(userC, CODE_B)), GasCodeSponsor.Reason.CodeBoundElsewhere);
        GasCodeSponsor.Code memory afterB = sponsor.codeOf(CODE_B);
        assertEq(afterB.spent, before.spent);
        assertEq(afterB.txCount, before.txCount);
        assertTrue(_willPay(_signCtx(userB, _voucher(userB, CODE_B))), "B control still works");
    }

    // ------------------------------------------------------------------ ERC-165 and registry

    function test_SupportsInterfaceProbes() public view {
        assertTrue(sponsor.supportsInterface(0x01ffc9a7));
        assertFalse(sponsor.supportsInterface(0xffffffff));
        assertTrue(sponsor.supportsInterface(0x1e0cf379));
        assertEq(sponsor.WILL_PAY_ID(), GasCodeSponsor.willPay.selector);
    }

    function test_RegistryProbesPassAndVaultFunds() public {
        vm.deal(owner, 30 ether);
        vm.prank(owner);
        sponsor.fundVault{value: 21 ether}();
        assertEq(registry.lockedBalanceOf(address(sponsor)), 21 ether);
        // Anyone can top up through lockFor.
        vm.deal(userA, 1 ether);
        vm.prank(userA);
        registry.lockFor{value: 1 ether}(address(sponsor));
        assertEq(registry.lockedBalanceOf(address(sponsor)), 22 ether);
    }

    function test_VaultLifecycleOnlyOwner() public {
        vm.deal(owner, 30 ether);
        vm.startPrank(owner);
        sponsor.fundVault{value: 20 ether}();
        sponsor.setVaultMaxGasPrice(1 gwei);
        assertEq(registry.maxGasPriceOf(address(sponsor)), 1 gwei);
        sponsor.requestVaultWithdrawal(20 ether);
        uint256 before = owner.balance;
        sponsor.claimVaultWithdrawal();
        vm.stopPrank();
        assertEq(owner.balance, before + 20 ether, "claimed funds go to the owner only");
        assertEq(address(sponsor).balance, 0);
    }

    function test_ReceiveOnlyFromRegistry() public {
        vm.deal(userA, 1 ether);
        vm.prank(userA);
        (bool ok,) = address(sponsor).call{value: 1}("");
        assertFalse(ok);
    }

    // ------------------------------------------------------------------ owner functions

    function test_OnlyOwner() public {
        vm.startPrank(userA);
        vm.expectRevert(GasCodeSponsor.NotOwner.selector);
        sponsor.setIssuer(userA);
        vm.expectRevert(GasCodeSponsor.NotOwner.selector);
        sponsor.setAllowed(address(book), SHOUT, true);
        vm.expectRevert(GasCodeSponsor.NotOwner.selector);
        sponsor.setCaps(1, 1);
        vm.expectRevert(GasCodeSponsor.NotOwner.selector);
        sponsor.setMinEpoch(1);
        vm.expectRevert(GasCodeSponsor.NotOwner.selector);
        sponsor.revoke(CODE_A);
        vm.expectRevert(GasCodeSponsor.NotOwner.selector);
        sponsor.setPaused(true);
        vm.expectRevert(GasCodeSponsor.NotOwner.selector);
        sponsor.transferOwnership(userA);
        vm.expectRevert(GasCodeSponsor.NotOwner.selector);
        sponsor.fundVault();
        vm.expectRevert(GasCodeSponsor.NotOwner.selector);
        sponsor.setVaultMaxGasPrice(1);
        vm.expectRevert(GasCodeSponsor.NotOwner.selector);
        sponsor.requestVaultWithdrawal(1);
        vm.expectRevert(GasCodeSponsor.NotOwner.selector);
        sponsor.claimVaultWithdrawal();
        vm.expectRevert(GasCodeSponsor.NotOwner.selector);
        sponsor.sweep();
        vm.stopPrank();
    }

    function test_TwoStepOwnership() public {
        vm.prank(owner);
        sponsor.transferOwnership(userB);
        assertEq(sponsor.owner(), owner, "not yet transferred");
        vm.prank(userC);
        vm.expectRevert(GasCodeSponsor.NotPendingOwner.selector);
        sponsor.acceptOwnership();
        vm.prank(userB);
        sponsor.acceptOwnership();
        assertEq(sponsor.owner(), userB);
        assertEq(sponsor.pendingOwner(), address(0));
    }

    function test_ConstructorRejectsZeroOwner() public {
        vm.expectRevert(GasCodeSponsor.ZeroAddress.selector);
        new GasCodeSponsor(ISponsorRegistry(address(registry)), address(0), issuer, 1, 1);
    }

    // ------------------------------------------------------------------ digest cross-check vector

    /// @dev The same vector is checked in cli/lib/voucher.test.ts with viem's hashTypedData.
    function test_VoucherDigestVector() public {
        GasCodeSponsor impl = new GasCodeSponsor(ISponsorRegistry(address(registry)), owner, issuer, 1, 1);
        vm.etch(address(0x00000000000000000000000000000000000c0dE5), address(impl).code);
        GasCodeSponsor at = GasCodeSponsor(payable(address(0x00000000000000000000000000000000000c0dE5)));
        vm.chainId(688689 + 1); // forces the domain separator to be rebuilt for the etched address
        assertEq(at.domainSeparator(), keccak256(abi.encode(
            keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
            keccak256("GasCode"), keccak256("1"), uint256(688690), address(at))));
        bytes32 d = at.voucherDigest(
            0x1111111111111111111111111111111111111111,
            bytes32(uint256(0xC0DE)),
            0.002 ether,
            10,
            1_900_000_000,
            0x2222222222222222222222222222222222222222,
            bytes4(0xe5c19b2d)
        );
        assertEq(d, VECTOR_DIGEST);
    }

    bytes32 internal constant VECTOR_DIGEST = 0x21d62e35c6eb37adb9b906847d6364aae7b37a18623eaf57638f542f139ecd6b;
}

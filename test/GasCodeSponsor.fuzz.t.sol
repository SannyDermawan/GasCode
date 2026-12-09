// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Base} from "./Base.t.sol";
import {GasCodeSponsor} from "../src/GasCodeSponsor.sol";
import {GuestBook} from "../src/demo/GuestBook.sol";
import {PaymentContext} from "../src/interfaces/ISponsor.sol";

contract GasCodeSponsorFuzzTest is Base {
    function _reason(PaymentContext memory ctx) internal view returns (GasCodeSponsor.Reason r) {
        (r,,) = sponsor.preflight(ctx);
    }

    /// Any target/selector pair that is not on the allowlist is refused, whatever the voucher says.
    function testFuzz_AllowlistIsExact(address target, bytes4 selector, bytes calldata tail) public {
        vm.assume(!(target == address(book) && selector == SIGN));
        bytes memory data = abi.encodePacked(selector, tail);
        bytes memory pd = _payerData(ISSUER_PK, userA, CODE_A, BUDGET, MAX_TX, uint64(block.timestamp + 1 days), target, selector);
        PaymentContext memory ctx = _ctx(userA, target, 0, data, 100_000, 1 gwei, pd);
        assertEq(uint8(_reason(ctx)), uint8(GasCodeSponsor.Reason.TargetNotAllowed));
        assertFalse(_willPay(ctx));
    }

    /// Gas limits and fees above the caps are always refused; inside the caps they are accepted.
    function testFuzz_Caps(uint64 gasLimit, uint256 maxFee) public {
        maxFee = bound(maxFee, 0, type(uint128).max);
        PaymentContext memory ctx =
            _ctx(userA, address(book), 0, abi.encodeCall(GuestBook.sign, (1)), gasLimit, maxFee, _voucher(userA, CODE_A));
        GasCodeSponsor.Reason r = _reason(ctx);
        if (gasLimit > GAS_CAP) {
            assertEq(uint8(r), uint8(GasCodeSponsor.Reason.GasLimitTooHigh));
        } else if (maxFee > FEE_CAP) {
            assertEq(uint8(r), uint8(GasCodeSponsor.Reason.FeeTooHigh));
        } else if (uint256(gasLimit) * maxFee > BUDGET) {
            assertEq(uint8(r), uint8(GasCodeSponsor.Reason.CodeBudgetExhausted));
        } else {
            assertEq(uint8(r), uint8(GasCodeSponsor.Reason.None));
            assertTrue(_willPay(ctx));
            assertEq(sponsor.codeOf(CODE_A).spent, uint256(gasLimit) * maxFee);
        }
    }

    /// Nonzero value is never sponsored.
    function testFuzz_NoValue(uint256 value) public {
        value = bound(value, 1, type(uint256).max);
        PaymentContext memory ctx =
            _ctx(userA, address(book), value, abi.encodeCall(GuestBook.sign, (1)), 100_000, 1 gwei, _voucher(userA, CODE_A));
        assertEq(uint8(_reason(ctx)), uint8(GasCodeSponsor.Reason.ValueNotAllowed));
        assertFalse(_willPay(ctx));
    }

    /// A voucher signed for one sender never works for another sender.
    function testFuzz_VoucherBoundToSender(address other) public {
        vm.assume(other != userA);
        PaymentContext memory ctx = _signCtx(other, _voucher(userA, CODE_A));
        assertEq(uint8(_reason(ctx)), uint8(GasCodeSponsor.Reason.VoucherInvalid));
        assertFalse(_willPay(ctx));
        assertEq(sponsor.codeOf(CODE_A).boundTo, address(0));
    }

    /// Once bound, a code never accepts another sender, even with a validly signed voucher.
    function testFuzz_CodeBindingIsPermanent(address other) public {
        vm.assume(other != userA && other != address(0));
        assertTrue(_willPay(_signCtx(userA, _voucher(userA, CODE_A))));
        PaymentContext memory ctx = _signCtx(other, _voucher(other, CODE_A));
        assertEq(uint8(_reason(ctx)), uint8(GasCodeSponsor.Reason.CodeBoundElsewhere));
        assertFalse(_willPay(ctx));
        assertEq(sponsor.codeOf(CODE_A).boundTo, userA);
    }

    /// Nobody but the sender can spend a code, even by calling willPay directly with the exact context.
    function testFuzz_NoSpendingOnSomeoneElsesBehalf(address caller) public {
        vm.assume(caller != userA);
        PaymentContext memory ctx = _signCtx(userA, _voucher(userA, CODE_A));
        vm.prank(caller, caller);
        assertFalse(sponsor.willPay(ctx));
        assertEq(sponsor.codeOf(CODE_A).spent, 0);
        assertEq(sponsor.totalReserved(), 0);
    }

    /// Random payerData never authorizes anything.
    function testFuzz_GarbagePayerData(bytes calldata pd) public {
        PaymentContext memory ctx = _signCtx(userA, pd);
        GasCodeSponsor.Reason r = _reason(ctx);
        assertTrue(r == GasCodeSponsor.Reason.VoucherMissing || r == GasCodeSponsor.Reason.VoucherInvalid);
        assertFalse(_willPay(ctx));
    }

    /// A sequence of random request sizes never spends more than the code budget or more than maxTx.
    function testFuzz_BudgetNeverExceeded(uint64[12] calldata gasLimits, uint128 budget, uint32 maxTx) public {
        budget = uint128(bound(budget, 1, 1 ether));
        maxTx = uint32(bound(maxTx, 1, 12));
        bytes memory pd =
            _payerData(ISSUER_PK, userA, CODE_A, budget, maxTx, uint64(block.timestamp + 1 days), address(book), SIGN);
        uint256 accepted;
        for (uint256 i = 0; i < gasLimits.length; i++) {
            uint64 g = uint64(bound(gasLimits[i], 21_000, GAS_CAP));
            if (_willPay(_ctx(userA, address(book), 0, abi.encodeCall(GuestBook.sign, (1)), g, 1 gwei, pd))) accepted++;
            GasCodeSponsor.Code memory c = sponsor.codeOf(CODE_A);
            assertLe(c.spent, budget);
            assertLe(c.txCount, maxTx);
        }
        assertEq(sponsor.codeOf(CODE_A).txCount, accepted);
        assertEq(sponsor.totalReserved(), sponsor.codeOf(CODE_A).spent);
    }

    /// Expired vouchers are refused at any time after expiry.
    function testFuzz_Expiry(uint64 expiry, uint64 nowTs) public {
        expiry = uint64(bound(expiry, 1, type(uint32).max));
        nowTs = uint64(bound(nowTs, 1, type(uint32).max));
        vm.warp(nowTs);
        bytes memory pd = _payerData(ISSUER_PK, userA, CODE_A, BUDGET, MAX_TX, expiry, address(book), SIGN);
        GasCodeSponsor.Reason r = _reason(_signCtx(userA, pd));
        if (nowTs > expiry) assertEq(uint8(r), uint8(GasCodeSponsor.Reason.VoucherExpired));
        else assertEq(uint8(r), uint8(GasCodeSponsor.Reason.None));
    }
}

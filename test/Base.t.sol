// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {GasCodeSponsor} from "../src/GasCodeSponsor.sol";
import {GuestBook} from "../src/demo/GuestBook.sol";
import {PaymentContext, Call} from "../src/interfaces/ISponsor.sol";
import {ISponsorRegistry} from "../src/interfaces/ISponsorRegistry.sol";
import {MockSponsorRegistry} from "./mocks/MockSponsorRegistry.sol";

/// @notice Shared fixture: a GasCode sponsor allowing GuestBook.sign(uint256), an issuer key, three users.
abstract contract Base is Test {
    uint256 internal constant ISSUER_PK = 0xA11CE;
    uint256 internal constant OTHER_ISSUER_PK = 0xB0B;
    uint64 internal constant GAS_CAP = 300_000;
    uint128 internal constant FEE_CAP = 2 gwei;
    uint256 internal constant CAMPAIGN = 1 ether;
    uint128 internal constant BUDGET = 0.002 ether; // 2,000,000 gas at 1 gwei
    uint32 internal constant MAX_TX = 10;

    MockSponsorRegistry internal registry;
    GasCodeSponsor internal sponsor;
    GuestBook internal book;

    address internal owner = makeAddr("owner");
    address internal issuer;
    address internal userA = makeAddr("userA");
    address internal userB = makeAddr("userB");
    address internal userC = makeAddr("userC");

    bytes4 internal constant SIGN = GuestBook.sign.selector;
    bytes4 internal constant SHOUT = GuestBook.shout.selector;
    bytes32 internal constant CODE_A = keccak256("code-A");
    bytes32 internal constant CODE_B = keccak256("code-B");

    function setUp() public virtual {
        vm.warp(1_800_000_000);
        vm.chainId(688689);
        issuer = vm.addr(ISSUER_PK);
        registry = new MockSponsorRegistry();
        book = new GuestBook();
        sponsor = new GasCodeSponsor(ISponsorRegistry(address(registry)), owner, issuer, GAS_CAP, FEE_CAP, CAMPAIGN);
        vm.prank(owner);
        sponsor.setAllowed(address(book), SIGN, true);
    }

    // --- voucher helpers ------------------------------------------------------------------------

    function _payerData(
        uint256 pk,
        address sender,
        bytes32 codeId,
        uint128 budget,
        uint32 maxTx,
        uint64 expiry,
        address target,
        bytes4 selector
    ) internal view returns (bytes memory) {
        bytes32 digest = sponsor.voucherDigest(sender, codeId, budget, maxTx, expiry, target, selector);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(codeId, budget, maxTx, expiry, r, s, v);
    }

    function _voucher(address sender, bytes32 codeId) internal view returns (bytes memory) {
        return _payerData(ISSUER_PK, sender, codeId, BUDGET, MAX_TX, uint64(block.timestamp + 7 days), address(book), SIGN);
    }

    function _ctx(address sender, address to, uint256 value, bytes memory data, uint64 gasLimit, uint256 maxFee, bytes memory pd)
        internal
        view
        returns (PaymentContext memory ctx)
    {
        Call[] memory calls = new Call[](1);
        calls[0] = Call({to: to, value: value, data: data});
        ctx = PaymentContext({
            chainId: block.chainid,
            sender: sender,
            nonce: 0,
            gasLimit: gasLimit,
            maxFeePerGas: maxFee,
            maxPriorityFeePerGas: 0,
            calls: calls,
            payerData: pd
        });
    }

    function _signCtx(address sender, bytes memory pd) internal view returns (PaymentContext memory) {
        return _ctx(sender, address(book), 0, abi.encodeCall(GuestBook.sign, (1)), 100_000, 1 gwei, pd);
    }

    /// @dev Calls willPay the way the node does: caller and origin are the sender.
    function _willPay(PaymentContext memory ctx) internal returns (bool ok) {
        vm.prank(ctx.sender, ctx.sender);
        ok = sponsor.willPay(ctx);
    }

    /// @dev Expects a refusal with `reason`, checking both the event and the preflight view.
    function _expectReject(PaymentContext memory ctx, GasCodeSponsor.Reason reason) internal {
        (GasCodeSponsor.Reason pre,,) = sponsor.preflight(ctx);
        if (reason != GasCodeSponsor.Reason.CallerNotSender) assertEq(uint8(pre), uint8(reason), "preflight reason");
        vm.expectEmit(true, true, false, false, address(sponsor));
        emit GasCodeSponsor.Rejected(ctx.sender, reason);
        assertFalse(_willPay(ctx), "willPay must refuse");
    }

    /// @dev A full sponsored request as the node runs it: willPay, then the body as the sender.
    ///      Authorization writes persist even if the body reverts (proposal, "Transaction authorization").
    function _sponsored(PaymentContext memory ctx) internal returns (bool accepted, bool bodyOk) {
        accepted = _willPay(ctx);
        if (!accepted) return (false, false);
        vm.prank(ctx.sender, ctx.sender);
        (bodyOk,) = ctx.calls[0].to.call(ctx.calls[0].data);
    }
}

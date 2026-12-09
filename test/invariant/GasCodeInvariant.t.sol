// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {GasCodeSponsor} from "../../src/GasCodeSponsor.sol";
import {GuestBook} from "../../src/demo/GuestBook.sol";
import {PaymentContext, Call} from "../../src/interfaces/ISponsor.sol";
import {ISponsorRegistry} from "../../src/interfaces/ISponsorRegistry.sol";
import {MockSponsorRegistry} from "../mocks/MockSponsorRegistry.sol";

/// @notice Drives the sponsor with random honest and hostile requests, and issuer rotations.
contract Handler is Test {
    GasCodeSponsor public immutable sponsor;
    GuestBook public immutable book;
    address public immutable owner;

    uint256[2] public issuerKeys = [uint256(0xA11CE), uint256(0xB0B)];
    uint256 public currentIssuer; // index into issuerKeys
    address[4] public users;
    bytes32[5] public codes;

    // Ghost state
    mapping(bytes32 => address) public firstBinder;
    uint256 public acceptedWithStaleIssuer;
    uint256 public acceptedForWrongSender;
    uint256 public accepted;
    uint256 public refused;

    constructor(GasCodeSponsor sponsor_, GuestBook book_, address owner_) {
        sponsor = sponsor_;
        book = book_;
        owner = owner_;
        for (uint256 i = 0; i < 4; i++) users[i] = address(uint160(0x1000 + i));
        for (uint256 i = 0; i < 5; i++) codes[i] = keccak256(abi.encode("code", i));
    }

    function codeCount() external pure returns (uint256) {
        return 5;
    }

    function _pd(uint256 issuerIdx, address sender, bytes32 codeId, uint128 budget, uint32 maxTx, uint64 expiry)
        internal
        view
        returns (bytes memory)
    {
        bytes32 d = sponsor.voucherDigest(sender, codeId, budget, maxTx, expiry, address(book), GuestBook.sign.selector);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(issuerKeys[issuerIdx], d);
        return abi.encodePacked(codeId, budget, maxTx, expiry, r, s, v);
    }

    function _ctx(address sender, uint64 gasLimit, uint256 fee, bytes memory pd) internal view returns (PaymentContext memory c) {
        Call[] memory calls = new Call[](1);
        calls[0] = Call({to: address(book), value: 0, data: abi.encodeCall(GuestBook.sign, (1))});
        c = PaymentContext(block.chainid, sender, 0, gasLimit, fee, 0, calls, pd);
    }

    /// An honest or hostile sponsored request: a voucher signed by issuer `issuerSeed` for `signedFor`,
    /// sent by `senderSeed`, possibly through a third-party direct call.
    function request(uint256 who, uint256 codeSeed, uint256 issuerSeed, uint256 sizes, bool thirdPartyCall) external {
        address sender = users[who % 4];
        address signedFor = users[(who >> 8) % 4]; // usually == sender only by chance: hostile vouchers too
        if ((who >> 16) % 2 == 0) signedFor = sender; // half the time an honest voucher
        bytes32 codeId = codes[codeSeed % 5];
        uint256 issuerIdx = issuerSeed % 2;
        bytes memory pd = _pd(
            issuerIdx,
            signedFor,
            codeId,
            uint128(bound(sizes >> 128, 0, 0.003 ether)),
            uint32(bound((sizes >> 96) & 0xffffffff, 0, 8)),
            uint64(block.timestamp + 1 days)
        );
        PaymentContext memory ctx = _ctx(
            sender, uint64(bound(sizes & 0xffffffff, 21_000, 400_000)), bound((sizes >> 32) & 0xffffffffffff, 0, 3 gwei), pd
        );
        address caller = thirdPartyCall ? users[(who % 4 + 1) % 4] : sender;
        vm.prank(caller, caller);
        bool ok = sponsor.willPay(ctx);
        _record(ok, issuerIdx, signedFor, sender, caller, codeId);
        vm.warp(block.timestamp + 13);
    }

    function _record(bool ok, uint256 issuerIdx, address signedFor, address sender, address caller, bytes32 codeId) internal {
        if (!ok) {
            refused++;
            return;
        }
        accepted++;
        if (issuerIdx != currentIssuer) acceptedWithStaleIssuer++;
        if (signedFor != sender || caller != sender) acceptedForWrongSender++;
        if (firstBinder[codeId] == address(0)) firstBinder[codeId] = sender;
    }

    function rotateIssuer() external {
        currentIssuer = 1 - currentIssuer;
        vm.prank(owner);
        sponsor.setIssuer(vm.addr(issuerKeys[currentIssuer]));
    }

    function revoke(uint256 codeSeed) external {
        vm.prank(owner);
        sponsor.revoke(codes[codeSeed % 5]);
    }
}

contract GasCodeInvariantTest is Test {
    GasCodeSponsor internal sponsor;
    Handler internal handler;
    uint256 internal constant CAMPAIGN = 0.01 ether;

    function setUp() public {
        vm.warp(1_800_000_000);
        address owner = makeAddr("owner");
        MockSponsorRegistry registry = new MockSponsorRegistry();
        GuestBook book = new GuestBook();
        sponsor = new GasCodeSponsor(
            ISponsorRegistry(address(registry)), owner, vm.addr(0xA11CE), 300_000, 2 gwei, CAMPAIGN
        );
        vm.prank(owner);
        sponsor.setAllowed(address(book), GuestBook.sign.selector, true);
        handler = new Handler(sponsor, book, owner);
        targetContract(address(handler));
    }

    /// Sum of all per-code spending equals the campaign total and never exceeds the campaign budget.
    function invariant_TotalSpendingWithinBudgets() public view {
        uint256 sum;
        for (uint256 i = 0; i < handler.codeCount(); i++) {
            GasCodeSponsor.Code memory c = sponsor.codeOf(handler.codes(i));
            assertLe(c.spent, c.budget, "code spent <= code budget");
            assertLe(c.txCount, c.maxTx, "code txCount <= maxTx");
            sum += c.spent;
        }
        assertEq(sum, sponsor.totalReserved(), "sum of codes == totalReserved");
        assertLe(sponsor.totalReserved(), CAMPAIGN, "totalReserved <= campaign budget");
    }

    /// A code is bound to exactly one address: the first one that used it.
    function invariant_OneCodeOneAddress() public view {
        for (uint256 i = 0; i < handler.codeCount(); i++) {
            bytes32 id = handler.codes(i);
            assertEq(sponsor.codeOf(id).boundTo, handler.firstBinder(id));
        }
    }

    /// A voucher from a replaced issuer never passes; nobody spends on someone else's behalf.
    function invariant_NoStaleIssuerNoImpersonation() public view {
        assertEq(handler.acceptedWithStaleIssuer(), 0);
        assertEq(handler.acceptedForWrongSender(), 0);
    }
}

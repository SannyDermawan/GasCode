// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ISponsor, IERC165, PaymentContext, Call} from "./interfaces/ISponsor.sol";
import {ISponsorRegistry} from "./interfaces/ISponsorRegistry.sol";

/// @title GasCodeSponsor
/// @notice A Pharos `willPay` policy for printable one-time gas codes.
///
/// A sponsor prints codes off-chain. A brand-new wallet redeems a code at the sponsor's redeem server,
/// which answers with a voucher signed by the issuer key. The wallet puts that voucher in `payerData`
/// of a native 0x53 transaction that names this contract as payer. `willPay` then:
///   - binds the code to the first address that uses it (one code, one wallet, forever);
///   - fixes the code's gas budget (wei) and transaction count the first time it is used;
///   - charges every accepted request at its worst case, gasLimit * maxFeePerGas, before the body runs;
///   - refuses anything outside the owner's allowlist, caps, voucher epoch or revocation.
///
/// Atlantic rules this contract follows (starter kit SPONSOR_POLICY_NOTES.md):
///   - deterministic: `willPay` reads no block.timestamp, block.number or blockhash and calls no other
///     contract (ecrecover is a precompile). Expiry is an owner-controlled epoch, not a clock;
///   - parallel-friendly: the only slot `willPay` writes is the code's own `Code` record, and a code is
///     bound to one sender, so sponsored transactions of different users never share a write slot.
///     There is deliberately no global counter; the vault's locked balance is the campaign ceiling;
///   - `ctx.sender == msg.sender`, canonical `true`, and no other power granted from `msg.sender`.
///
/// A refusal never reverts: `willPay` emits `Rejected(sender, reason)` and returns false, so a direct
/// (self-paid) call leaves a readable reason on the explorer, and `preflight` returns the same reason
/// as a view. In a real 0x53 the node rolls the refused frame back, so nothing is written.
///
/// The contract never sends its vault, or anything else, to users. Only the owner can move vault funds.
///
/// payerData layout (125 bytes, packed):
///   codeId (32) | budgetWei (16) | maxTx (4) | epoch (8) | r (32) | s (32) | v (1)
/// The signed EIP-712 struct also binds sender, target and selector, taken from the PaymentContext,
/// so a voucher cannot be replayed by another address or against another function.
contract GasCodeSponsor is ISponsor, IERC165 {
    // ----------------------------------------------------------------------------------------------
    // Types
    // ----------------------------------------------------------------------------------------------

    /// @notice Why a request was refused. `None` means it would be sponsored.
    enum Reason {
        None, // 0
        CallerNotSender, // 1  msg.sender != ctx.sender (someone else replaying a voucher in a direct call)
        Paused, // 2
        WrongChain, // 3
        BadCallCount, // 4  calls.length != 1
        ValueNotAllowed, // 5  calls[0].value != 0
        TargetNotAllowed, // 6  target/selector not on the owner's allowlist
        GasLimitTooHigh, // 7  gasLimit > gasLimitCap
        FeeTooHigh, // 8  maxFeePerGas > maxFeeCap
        VoucherMissing, // 9  payerData is not exactly 125 bytes
        VoucherInvalid, // 10 bad signature, or not signed by the current issuer for this sender/target/selector
        VoucherExpired, // 11 voucher epoch < minEpoch (the owner expired that generation of codes)
        CodeRevoked, // 12
        CodeBoundElsewhere, // 13 the code is already bound to another address
        TxLimitReached, // 14 txCount >= maxTx
        CodeBudgetExhausted // 15 spent + cost > budget
    }

    /// @notice Per-code accounting. Two storage slots.
    struct Code {
        address boundTo; // first sender that used the code; zero until first use
        uint32 txCount; // accepted requests so far
        uint32 maxTx; // fixed at first use
        uint128 spent; // worst-case wei reserved so far
        uint128 budget; // fixed at first use
    }

    // ----------------------------------------------------------------------------------------------
    // Constants
    // ----------------------------------------------------------------------------------------------

    bytes4 public constant WILL_PAY_ID = 0x1e0cf379; // ISponsor.willPay.selector
    bytes4 private constant ERC165_ID = 0x01ffc9a7;
    uint256 public constant PAYER_DATA_LENGTH = 125;
    uint256 private constant HALF_ORDER = 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    bytes32 public constant VOUCHER_TYPEHASH = keccak256(
        "GasVoucher(address sender,bytes32 codeId,uint128 budgetWei,uint32 maxTx,uint64 epoch,address target,bytes4 selector)"
    );
    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant NAME_HASH = keccak256("GasCode");
    bytes32 private constant VERSION_HASH = keccak256("1");

    // ----------------------------------------------------------------------------------------------
    // Storage
    // ----------------------------------------------------------------------------------------------

    ISponsorRegistry public immutable registry;
    uint256 private immutable _cachedChainId;
    bytes32 private immutable _cachedDomainSeparator;

    address public owner;
    address public pendingOwner;
    address public issuer;
    bool public paused;

    uint64 public gasLimitCap;
    uint128 public maxFeeCap;
    uint64 public minEpoch; // vouchers signed for an older epoch are expired

    mapping(address target => mapping(bytes4 selector => bool)) public allowed;
    mapping(bytes32 codeId => Code) internal _codes;
    mapping(bytes32 codeId => bool) public revoked;

    // ----------------------------------------------------------------------------------------------
    // Events and errors
    // ----------------------------------------------------------------------------------------------

    event Sponsored(bytes32 indexed codeId, address indexed sender, uint256 reserved, uint32 txCount, uint128 spent);
    event CodeBound(bytes32 indexed codeId, address indexed sender, uint128 budget, uint32 maxTx);
    event Rejected(address indexed sender, Reason indexed reason);

    event IssuerSet(address indexed issuer);
    event AllowedSet(address indexed target, bytes4 indexed selector, bool allowed);
    event CapsSet(uint64 gasLimitCap, uint128 maxFeeCap);
    event MinEpochSet(uint64 minEpoch);
    event CodeRevokedEvent(bytes32 indexed codeId);
    event PausedSet(bool paused);
    event OwnershipTransferStarted(address indexed previousOwner, address indexed newOwner);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);
    event Swept(address indexed to, uint256 amount);

    error NotOwner();
    error NotPendingOwner();
    error ZeroAddress();
    error OnlyRegistry();
    error TransferFailed();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(
        ISponsorRegistry registry_,
        address owner_,
        address issuer_,
        uint64 gasLimitCap_,
        uint128 maxFeeCap_
    ) {
        if (owner_ == address(0)) revert ZeroAddress();
        registry = registry_;
        owner = owner_;
        issuer = issuer_;
        gasLimitCap = gasLimitCap_;
        maxFeeCap = maxFeeCap_;
        minEpoch = 1; // epoch 0 is never valid, so a zeroed voucher field cannot pass
        _cachedChainId = block.chainid;
        _cachedDomainSeparator = _buildDomainSeparator();
        emit OwnershipTransferred(address(0), owner_);
        emit IssuerSet(issuer_);
        emit CapsSet(gasLimitCap_, maxFeeCap_);
        emit MinEpochSet(1);
    }

    // ----------------------------------------------------------------------------------------------
    // willPay
    // ----------------------------------------------------------------------------------------------

    /// @inheritdoc ISponsor
    function willPay(PaymentContext calldata ctx) external returns (bool) {
        Reason reason = msg.sender == ctx.sender ? Reason.None : Reason.CallerNotSender;
        bytes32 codeId;
        uint256 cost;
        if (reason == Reason.None) (reason, codeId, cost) = _check(ctx);
        if (reason != Reason.None) {
            emit Rejected(ctx.sender, reason);
            return false;
        }

        Code storage c = _codes[codeId];
        if (c.boundTo == address(0)) {
            // First use: bind the code and freeze its limits from the issuer-signed voucher.
            (uint128 budget, uint32 maxTx,) = _voucherLimits(ctx.payerData);
            c.boundTo = ctx.sender;
            c.budget = budget;
            c.maxTx = maxTx;
            emit CodeBound(codeId, ctx.sender, budget, maxTx);
        }
        // `_check` proved cost <= budget - spent <= type(uint128).max, and txCount < maxTx.
        uint128 spent = c.spent + uint128(cost);
        uint32 count = c.txCount + 1;
        c.spent = spent;
        c.txCount = count;

        emit Sponsored(codeId, ctx.sender, cost, count, spent);
        return true;
    }

    /// @notice What `willPay` would decide for `ctx` if `ctx.sender` sent it now, and the reserved cost.
    /// @dev Simulate with `eth_call` and a gasPrice equal to `maxFeePerGas`. The policy itself never reads
    ///      `block.basefee`, so the answer does not depend on how the RPC prices the call.
    function preflight(PaymentContext calldata ctx) external view returns (Reason reason, bytes32 codeId, uint256 cost) {
        return _check(ctx);
    }

    function _check(PaymentContext calldata ctx) internal view returns (Reason, bytes32, uint256) {
        if (paused) return (Reason.Paused, bytes32(0), 0);
        if (ctx.chainId != block.chainid) return (Reason.WrongChain, bytes32(0), 0);
        if (ctx.calls.length != 1) return (Reason.BadCallCount, bytes32(0), 0);

        Call calldata call = ctx.calls[0];
        if (call.value != 0) return (Reason.ValueNotAllowed, bytes32(0), 0);
        bytes4 selector = call.data.length >= 4 ? bytes4(call.data[:4]) : bytes4(0);
        if (!allowed[call.to][selector]) return (Reason.TargetNotAllowed, bytes32(0), 0);

        if (ctx.gasLimit > gasLimitCap) return (Reason.GasLimitTooHigh, bytes32(0), 0);
        if (ctx.maxFeePerGas > maxFeeCap) return (Reason.FeeTooHigh, bytes32(0), 0);

        bytes calldata pd = ctx.payerData;
        if (pd.length != PAYER_DATA_LENGTH) return (Reason.VoucherMissing, bytes32(0), 0);

        bytes32 codeId = bytes32(pd[:32]);
        if (!_signedByIssuer(ctx.sender, call.to, selector, pd)) return (Reason.VoucherInvalid, codeId, 0);
        (uint128 budgetWei, uint32 maxTx, uint64 epoch) = _voucherLimits(pd);
        if (epoch < minEpoch) return (Reason.VoucherExpired, codeId, 0);
        if (revoked[codeId]) return (Reason.CodeRevoked, codeId, 0);
        return _checkCode(ctx, codeId, budgetWei, maxTx);
    }

    function _checkCode(PaymentContext calldata ctx, bytes32 codeId, uint256 budget, uint256 limit)
        private
        view
        returns (Reason, bytes32, uint256)
    {
        Code storage c = _codes[codeId];
        if (c.boundTo != address(0)) {
            if (c.boundTo != ctx.sender) return (Reason.CodeBoundElsewhere, codeId, 0);
            budget = c.budget; // limits are frozen at first use; a later voucher cannot raise them
            limit = c.maxTx;
        }
        if (c.txCount >= limit) return (Reason.TxLimitReached, codeId, 0);

        // gasLimit < 2^64 and maxFeePerGas <= maxFeeCap < 2^128, so the product fits in 192 bits.
        uint256 cost = uint256(ctx.gasLimit) * ctx.maxFeePerGas;
        if (c.spent + cost > budget) return (Reason.CodeBudgetExhausted, codeId, cost);
        return (Reason.None, codeId, cost);
    }

    function _signedByIssuer(address sender, address target, bytes4 selector, bytes calldata pd)
        private
        view
        returns (bool)
    {
        (uint128 budgetWei, uint32 maxTx, uint64 epoch) = _voucherLimits(pd);
        bytes32 digest = _voucherDigest(sender, bytes32(pd[:32]), budgetWei, maxTx, epoch, target, selector);
        address signer = _recover(digest, bytes32(pd[60:92]), bytes32(pd[92:124]), uint8(pd[124]));
        return signer != address(0) && signer == issuer;
    }

    function _voucherLimits(bytes calldata pd) private pure returns (uint128 budgetWei, uint32 maxTx, uint64 epoch) {
        budgetWei = uint128(bytes16(pd[32:48]));
        maxTx = uint32(bytes4(pd[48:52]));
        epoch = uint64(bytes8(pd[52:60]));
    }

    // ----------------------------------------------------------------------------------------------
    // EIP-712
    // ----------------------------------------------------------------------------------------------

    function domainSeparator() public view returns (bytes32) {
        return block.chainid == _cachedChainId ? _cachedDomainSeparator : _buildDomainSeparator();
    }

    /// @notice The digest the issuer signs for a voucher. Exposed so off-chain code can cross-check.
    function voucherDigest(
        address sender,
        bytes32 codeId,
        uint128 budgetWei,
        uint32 maxTx,
        uint64 epoch,
        address target,
        bytes4 selector
    ) external view returns (bytes32) {
        return _voucherDigest(sender, codeId, budgetWei, maxTx, epoch, target, selector);
    }

    function _voucherDigest(
        address sender,
        bytes32 codeId,
        uint128 budgetWei,
        uint32 maxTx,
        uint64 epoch,
        address target,
        bytes4 selector
    ) private view returns (bytes32) {
        bytes32 structHash =
            keccak256(abi.encode(VOUCHER_TYPEHASH, sender, codeId, budgetWei, maxTx, epoch, target, selector));
        return keccak256(abi.encodePacked("\x19\x01", domainSeparator(), structHash));
    }

    function _buildDomainSeparator() private view returns (bytes32) {
        return keccak256(abi.encode(DOMAIN_TYPEHASH, NAME_HASH, VERSION_HASH, block.chainid, address(this)));
    }

    /// @dev ecrecover with the EIP-2 low-s rule and v in {27, 28}; returns zero on any malformed input.
    function _recover(bytes32 digest, bytes32 r, bytes32 s, uint8 v) private pure returns (address) {
        if (uint256(s) > HALF_ORDER) return address(0);
        if (v != 27 && v != 28) return address(0);
        return ecrecover(digest, v, r, s);
    }

    // ----------------------------------------------------------------------------------------------
    // Views
    // ----------------------------------------------------------------------------------------------

    function codeOf(bytes32 codeId) external view returns (Code memory) {
        return _codes[codeId];
    }

    /// @notice ERC-165: answers the three registry probes (0x01ffc9a7 true, 0xffffffff false, 0x1e0cf379 true).
    function supportsInterface(bytes4 interfaceId) external pure returns (bool) {
        return interfaceId == WILL_PAY_ID || interfaceId == ERC165_ID;
    }

    // ----------------------------------------------------------------------------------------------
    // Owner: policy
    // ----------------------------------------------------------------------------------------------

    /// @notice Replacing the issuer invalidates every voucher the old issuer signed.
    function setIssuer(address newIssuer) external onlyOwner {
        issuer = newIssuer;
        emit IssuerSet(newIssuer);
    }

    function setAllowed(address target, bytes4 selector, bool isAllowed) external onlyOwner {
        allowed[target][selector] = isAllowed;
        emit AllowedSet(target, selector, isAllowed);
    }

    function setCaps(uint64 gasLimitCap_, uint128 maxFeeCap_) external onlyOwner {
        gasLimitCap = gasLimitCap_;
        maxFeeCap = maxFeeCap_;
        emit CapsSet(gasLimitCap_, maxFeeCap_);
    }

    /// @notice Expires every voucher signed for an epoch below `minEpoch_`, bound codes included.
    ///         Wall-clock expiry is enforced by the redeem server; this is the deterministic on-chain cut-off.
    function setMinEpoch(uint64 minEpoch_) external onlyOwner {
        minEpoch = minEpoch_;
        emit MinEpochSet(minEpoch_);
    }

    function revoke(bytes32 codeId) external onlyOwner {
        revoked[codeId] = true;
        emit CodeRevokedEvent(codeId);
    }

    function setPaused(bool paused_) external onlyOwner {
        paused = paused_;
        emit PausedSet(paused_);
    }

    // ----------------------------------------------------------------------------------------------
    // Owner: two-step ownership
    // ----------------------------------------------------------------------------------------------

    function transferOwnership(address newOwner) external onlyOwner {
        pendingOwner = newOwner;
        emit OwnershipTransferStarted(owner, newOwner);
    }

    function acceptOwnership() external {
        if (msg.sender != pendingOwner) revert NotPendingOwner();
        emit OwnershipTransferred(owner, msg.sender);
        owner = msg.sender;
        pendingOwner = address(0);
    }

    // ----------------------------------------------------------------------------------------------
    // Owner: SponsorRegistry vault (the vault belongs to this contract's address)
    // ----------------------------------------------------------------------------------------------

    /// @notice Lock PHRS in this contract's vault. Anyone may also call `registry.lockFor(address(this))`.
    function fundVault() external payable onlyOwner {
        registry.lockFor{value: msg.value}(address(this));
    }

    function setVaultMaxGasPrice(uint256 maxGasPrice) external onlyOwner {
        registry.setMaxGasPrice(maxGasPrice);
    }

    function requestVaultWithdrawal(uint256 amount) external onlyOwner {
        registry.withdraw(amount);
    }

    /// @notice Claims a matured withdrawal and sends this contract's whole balance to the owner.
    function claimVaultWithdrawal() external onlyOwner {
        registry.claim();
        _sweep();
    }

    function sweep() external onlyOwner {
        _sweep();
    }

    function _sweep() private {
        uint256 amount = address(this).balance;
        if (amount == 0) return;
        (bool ok,) = owner.call{value: amount}("");
        if (!ok) revert TransferFailed();
        emit Swept(owner, amount);
    }

    /// @notice Only the registry can pay this contract (vault claims). Users can never top it up by mistake.
    receive() external payable {
        if (msg.sender != address(registry)) revert OnlyRegistry();
    }
}

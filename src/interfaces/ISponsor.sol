// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice One call of a sponsored transaction, as the node derives it from the 0x53 envelope.
struct Call {
    address to;
    uint256 value;
    bytes data;
}

/// @notice The 8-field context a Pharos node passes to a contract payer.
/// @dev Field order from PharosNetwork/pharos-proposal, proposals/sponsored_transaction.md
///      ("Contract payer authorization"). `calls` always holds exactly one element.
struct PaymentContext {
    uint256 chainId;
    address sender;
    uint64 nonce;
    uint64 gasLimit;
    uint256 maxFeePerGas;
    uint256 maxPriorityFeePerGas;
    Call[] calls;
    bytes payerData;
}

/// @notice Contract payer interface. Its ERC-165 id is 0x1e0cf379, the `willPay` selector.
interface ISponsor {
    /// @notice Called by the node with the transaction sender as caller, before the body runs.
    /// @return willing Only the canonical ABI `true` authorizes payment.
    function willPay(PaymentContext calldata ctx) external returns (bool willing);
}

interface IERC165 {
    function supportsInterface(bytes4 interfaceId) external view returns (bool);
}

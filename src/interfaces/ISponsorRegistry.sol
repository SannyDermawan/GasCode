// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice The part of the Atlantic SponsorRegistry (0x6971878D08a820dCd2ac83a879752788aDE4F6C5) a payer uses.
/// @dev `lockedBalanceOf` and `maxGasPriceOf` were checked against Atlantic on 9 Dec 2026 (docs/RESEARCH.md).
///      The vault belongs to the payer address, so withdrawals must be called by the payer contract itself.
interface ISponsorRegistry {
    function lock() external payable;
    function lockFor(address payer) external payable;
    function setMaxGasPrice(uint256 maxGasPrice) external;
    function withdraw(uint256 amount) external;
    function claim() external;
    function lockedBalanceOf(address payer) external view returns (uint256);
    function maxGasPriceOf(address payer) external view returns (uint256);
}

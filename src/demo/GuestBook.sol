// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title GuestBook
/// @notice Tiny demo target for GasCode. `sign(n)` records that `msg.sender` (the real user, not the
///         sponsor) signed with a positive number; `sign(0)` reverts on purpose, to show that an
///         application-level revert is still paid by the payer and still consumes the code's budget.
contract GuestBook {
    mapping(address => uint256) public signatures;
    mapping(address => uint256) public lastNumber;
    uint256 public total;

    event Signed(address indexed who, uint256 number, uint256 count);

    error ZeroNotAllowed();

    function sign(uint256 number) external {
        if (number == 0) revert ZeroNotAllowed();
        uint256 count = ++signatures[msg.sender];
        lastNumber[msg.sender] = number;
        total += 1;
        emit Signed(msg.sender, number, count);
    }

    /// @notice A second function that is deliberately NOT on the sponsor allowlist (boundary case A2).
    function shout(uint256 number) external {
        lastNumber[msg.sender] = number;
        emit Signed(msg.sender, number, signatures[msg.sender]);
    }
}

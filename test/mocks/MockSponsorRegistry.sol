// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC165} from "../../src/interfaces/ISponsor.sol";

/// @notice Test double for the Atlantic SponsorRegistry. `lockFor` runs the three ERC-165 probes the
///         proposal requires (STATICCALL, 30,000 gas each) before accepting a deposit to a contract payer.
contract MockSponsorRegistry {
    mapping(address => uint256) public lockedBalanceOf;
    mapping(address => uint256) public maxGasPriceOf;
    mapping(address => uint256) public pendingWithdrawal;

    error ProbeFailed(bytes4 interfaceId);
    error NothingToClaim();

    function lock() external payable {
        _probe(msg.sender);
        lockedBalanceOf[msg.sender] += msg.value;
    }

    function lockFor(address payer) external payable {
        _probe(payer);
        lockedBalanceOf[payer] += msg.value;
    }

    function setMaxGasPrice(uint256 p) external {
        maxGasPriceOf[msg.sender] = p;
    }

    function withdraw(uint256 amount) external {
        lockedBalanceOf[msg.sender] -= amount;
        pendingWithdrawal[msg.sender] += amount;
    }

    function claim() external {
        uint256 amount = pendingWithdrawal[msg.sender];
        if (amount == 0) revert NothingToClaim();
        pendingWithdrawal[msg.sender] = 0;
        (bool ok,) = msg.sender.call{value: amount}("");
        require(ok, "claim transfer failed");
    }

    function _probe(address payer) private view {
        if (payer.code.length == 0) return;
        _expect(payer, 0x01ffc9a7, true);
        _expect(payer, 0xffffffff, false);
        _expect(payer, 0x1e0cf379, true);
    }

    function _expect(address payer, bytes4 id, bool want) private view {
        (bool ok, bytes memory ret) =
            payer.staticcall{gas: 30_000}(abi.encodeCall(IERC165.supportsInterface, (id)));
        if (!ok || ret.length != 32 || abi.decode(ret, (uint256)) != (want ? 1 : 0)) revert ProbeFailed(id);
    }
}

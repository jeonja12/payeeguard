// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {PayeeGuard} from "../../src/PayeeGuard.sol";
import {Signing} from "../Signing.sol";

interface ITUSD8 is IERC20 {
    function DOMAIN_SEPARATOR() external view returns (bytes32);
    function authorizationState(address, bytes32) external view returns (bool);
}

/// @notice Runs PayeeGuard against the REAL tUSD8 on a fork of Aevum testnet.
///         `deal` writes a balance into the fork only; no funds needed.
///         Run with: make test-fork
///         (or: forge test --match-path 'test/fork/*' --fork-url aevum --evm-version shanghai)
contract PayeeGuardForkTest is Test {
    ITUSD8 constant TUSD8 = ITUSD8(0x456569838f1d43009A91ebA4263147Afd7233483);

    PayeeGuard guard;
    address merchant = makeAddr("merchant");
    address payeeWallet = makeAddr("payeeWallet");
    address agent = makeAddr("agent");
    address payer;
    uint256 payerKey;
    bytes32 payeeId;

    uint256 constant PRICE = 5e6; // 5 tUSD8
    uint256 constant BIG = 50e6; // 50 tUSD8, over a 10 tUSD8 per-tx cap

    function setUp() public {
        (payer, payerKey) = makeAddrAndKey("payer");
        guard = new PayeeGuard(IERC20(address(TUSD8)));
        deal(address(TUSD8), payer, 1_000e6);

        vm.prank(merchant);
        payeeId = guard.registerPayee(payeeWallet, "Toko Jo");
    }

    function _invoice(uint256 amount) internal returns (bytes32 id) {
        vm.prank(merchant);
        id = guard.createInvoice(payeeId, amount, uint64(block.timestamp + 7 days), keccak256("memo-1"), payer);
    }

    function _session(uint256 perTxCap, uint256 totalCap) internal returns (bytes32 id) {
        vm.prank(payer);
        id = guard.openAgentSession(agent, perTxCap, totalCap, uint64(block.timestamp + 1 days));
    }

    function test_realTusd8_agentPay_happyPath() public {
        bytes32 id = _invoice(PRICE);
        bytes32 sessionId = _session(10e6, 100e6);

        vm.prank(payer);
        TUSD8.approve(address(guard), PRICE);

        (bool ok, uint8 reason) = guard.guardCheck(id, agent);
        assertTrue(ok);
        assertEq(reason, 0);

        vm.prank(agent);
        guard.agentPayInvoice(sessionId, id);

        assertEq(TUSD8.balanceOf(payeeWallet), PRICE);
        assertEq(TUSD8.balanceOf(address(guard)), 0);
        assertEq(guard.sessionOf(sessionId).spent, PRICE);
        assertTrue(guard.isPaid(id));
    }

    function test_realTusd8_overPerTxCap_refusedWithReason5() public {
        bytes32 id = _invoice(BIG);
        bytes32 sessionId = _session(10e6, 100e6);

        (bool ok, uint8 reason) = guard.guardCheck(id, agent);
        assertFalse(ok);
        assertEq(reason, 5);

        vm.prank(agent);
        (ok, reason) = guard.guardCheckAndRecord(id, sessionId);
        assertFalse(ok);
        assertEq(reason, 5);

        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(PayeeGuard.GuardFailed.selector, 5));
        guard.agentPayInvoice(sessionId, id);
        assertEq(TUSD8.balanceOf(payeeWallet), 0);
    }

    function test_realTusd8_revoke_refusedWithReason8() public {
        bytes32 id = _invoice(PRICE);
        bytes32 sessionId = _session(10e6, 100e6);

        vm.prank(payer);
        guard.revokeSession(sessionId);

        (bool ok, uint8 reason) = guard.guardCheck(id, agent);
        assertFalse(ok);
        assertEq(reason, 8);

        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(PayeeGuard.GuardFailed.selector, 8));
        guard.agentPayInvoice(sessionId, id);
    }

    function test_realTusd8_payWithAuthorization_relayerSubmits() public {
        bytes32 id = _invoice(PRICE);
        uint256 deadline = block.timestamp + 1 hours;
        Signing.Auth memory a = Signing.Auth({
            from: payer,
            to: address(guard),
            value: PRICE,
            validAfter: 0,
            validBefore: deadline,
            nonce: guard.authorizationNonce(id)
        });
        (uint8 v, bytes32 r, bytes32 s) = Signing.signReceive(vm, payerKey, TUSD8.DOMAIN_SEPARATOR(), a);

        vm.prank(makeAddr("relayer"));
        guard.payInvoiceWithAuthorization(id, payer, 0, deadline, v, r, s);

        assertEq(TUSD8.balanceOf(payeeWallet), PRICE);
        assertEq(TUSD8.balanceOf(address(guard)), 0);
        assertTrue(guard.isPaid(id));
        assertTrue(TUSD8.authorizationState(payer, guard.authorizationNonce(id)));
    }
}

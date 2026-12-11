// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {PayeeGuard} from "../src/PayeeGuard.sol";
import {MockUSD8} from "../src/mocks/MockUSD8.sol";
import {Signing} from "./Signing.sol";

/// @notice PayeeGuard tests: every invariant in CONCEPT.md §4, plus the guard
///         reason codes and the gasless (EIP-3009) human path.
contract PayeeGuardTest is Test {
    MockUSD8 token;
    PayeeGuard guard;

    address merchant = makeAddr("merchant");
    address payeeWallet = makeAddr("payeeWallet");
    address agent = makeAddr("agent");
    address payer;
    uint256 payerKey;
    address relayer = makeAddr("relayer");

    bytes32 payeeId;
    uint256 constant PRICE = 5e6; // 5 tUSD8
    uint256 constant BIG = 50e6; // 50 tUSD8, over a 10 tUSD8 per-tx cap

    function setUp() public {
        (payer, payerKey) = makeAddrAndKey("payer");
        token = new MockUSD8();
        guard = new PayeeGuard(IERC20(address(token)));
        token.mint(payer, 1_000e6);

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

    function _approve(uint256 amount) internal {
        vm.prank(payer);
        token.approve(address(guard), amount);
    }

    // ---------- registry ----------

    function test_register_resolve_verify() public view {
        (bytes32 id, address wallet, bool active) = guard.resolvePayee("Toko Jo");
        assertEq(id, payeeId);
        assertEq(wallet, payeeWallet);
        assertTrue(active);
        assertTrue(guard.verifyPayee(payeeId, payeeWallet));
        assertFalse(guard.verifyPayee(payeeId, merchant));
    }

    function test_register_revertsOnDuplicateWalletOrName() public {
        vm.prank(merchant);
        vm.expectRevert(PayeeGuard.WalletAlreadyRegistered.selector);
        guard.registerPayee(payeeWallet, "Toko Lain");
        vm.prank(merchant);
        vm.expectRevert(PayeeGuard.PayeeExists.selector);
        guard.registerPayee(makeAddr("other"), "Toko Jo");
    }

    // ---------- invariant 1 + 2: pay once, exact amount, non-custodial ----------

    function test_payInvoice_exactOnceAndNonCustodial() public {
        bytes32 id = _invoice(PRICE);
        _approve(PRICE);
        vm.prank(payer);
        guard.payInvoice(id);

        assertEq(token.balanceOf(payeeWallet), PRICE);
        assertEq(token.balanceOf(address(guard)), 0);
        assertTrue(guard.isPaid(id));

        vm.prank(payer);
        vm.expectRevert(PayeeGuard.InvoiceAlreadyPaid.selector);
        guard.payInvoice(id);
    }

    function test_payInvoice_wrongPayerReverts() public {
        bytes32 id = _invoice(PRICE);
        vm.prank(merchant);
        vm.expectRevert(PayeeGuard.NotInvoicePayer.selector);
        guard.payInvoice(id);
    }

    function test_payInvoice_cancelledReverts() public {
        bytes32 id = _invoice(PRICE);
        vm.prank(merchant);
        guard.cancelInvoice(id);
        vm.prank(payer);
        vm.expectRevert(PayeeGuard.InvoiceIsCancelled.selector);
        guard.payInvoice(id);
    }

    // ---------- invariant 3: only the registered, active payee gets paid ----------

    function test_payInvoice_deactivatedPayeeReverts() public {
        bytes32 id = _invoice(PRICE);
        vm.prank(merchant);
        guard.deactivatePayee(payeeId);
        vm.prank(payer);
        vm.expectRevert(abi.encodeWithSelector(PayeeGuard.GuardFailed.selector, 1));
        guard.payInvoice(id);
    }

    function test_guardCheckAndRecord_payeeMismatchAfterRotation() public {
        bytes32 id = _invoice(PRICE);
        bytes32 sessionId = _session(10e6, 100e6);
        address newWallet = makeAddr("newWallet");
        vm.prank(merchant);
        guard.updatePayeeWallet(payeeId, newWallet);

        vm.prank(agent);
        (bool ok, uint8 reason) = guard.guardCheckAndRecord(id, sessionId);
        assertFalse(ok);
        assertEq(reason, 2); // payee-mismatch: rotation bricks pre-rotation invoices by design
        assertEq(token.balanceOf(newWallet), 0);
        assertEq(token.balanceOf(payeeWallet), 0);
    }

    // ---------- invariant 4: agent only inside a live session ----------

    function test_agentPay_happyPath() public {
        bytes32 id = _invoice(PRICE);
        bytes32 sessionId = _session(10e6, 100e6);
        _approve(PRICE);

        (bool ok, uint8 reason) = guard.guardCheck(id, agent);
        assertTrue(ok);
        assertEq(reason, 0);

        vm.prank(agent);
        guard.agentPayInvoice(sessionId, id);

        assertEq(token.balanceOf(payeeWallet), PRICE);
        assertEq(token.balanceOf(address(guard)), 0);
        assertEq(guard.sessionOf(sessionId).spent, PRICE);
        assertTrue(guard.isPaid(id));
    }

    function test_agentPay_overPerTxCap_refusedWithReason5() public {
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
        assertEq(token.balanceOf(payeeWallet), 0);
    }

    function test_agentPay_overTotalCap_refusedWithReason6() public {
        bytes32 id1 = _invoice(PRICE);
        bytes32 id2 = _invoice(6e6);
        bytes32 sessionId = _session(10e6, 10e6);
        _approve(20e6);

        vm.prank(agent);
        guard.agentPayInvoice(sessionId, id1); // spent 5, total cap 10

        (bool ok, uint8 reason) = guard.guardCheck(id2, agent);
        assertFalse(ok);
        assertEq(reason, 6);

        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(PayeeGuard.GuardFailed.selector, 6));
        guard.agentPayInvoice(sessionId, id2);
    }

    function test_agentPay_doublePay_refusedWithReason3() public {
        bytes32 id = _invoice(PRICE);
        bytes32 sessionId = _session(10e6, 100e6);
        _approve(20e6);

        vm.prank(agent);
        guard.agentPayInvoice(sessionId, id);

        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(PayeeGuard.GuardFailed.selector, 3));
        guard.agentPayInvoice(sessionId, id);
    }

    function test_agentPay_nonAgentReverts() public {
        bytes32 id = _invoice(PRICE);
        bytes32 sessionId = _session(10e6, 100e6);
        vm.prank(merchant);
        vm.expectRevert(PayeeGuard.NotSessionAgent.selector);
        guard.agentPayInvoice(sessionId, id);
    }

    function test_agentPay_noSession_returnsReason9() public {
        bytes32 id = _invoice(PRICE);
        (bool ok, uint8 reason) = guard.guardCheck(id, agent);
        assertFalse(ok);
        assertEq(reason, 9);
    }

    // ---------- invariant 5: revoke / expiry take effect immediately ----------

    function test_agentPay_revokedSession_refusedWithReason8() public {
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

    function test_agentPay_expiredSession_refusedWithReason7() public {
        bytes32 id = _invoice(PRICE);
        bytes32 sessionId = _session(10e6, 100e6);
        vm.warp(block.timestamp + 2 days);

        (bool ok, uint8 reason) = guard.guardCheck(id, agent);
        assertFalse(ok);
        assertEq(reason, 7);

        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(PayeeGuard.GuardFailed.selector, 7));
        guard.agentPayInvoice(sessionId, id);
    }

    // ---------- gasless human path (EIP-3009) ----------

    function _sign(bytes32 invoiceId, uint256 validBefore)
        internal
        view
        returns (uint8 v, bytes32 r, bytes32 s)
    {
        Signing.Auth memory a = Signing.Auth({
            from: payer,
            to: address(guard),
            value: PRICE,
            validAfter: 0,
            validBefore: validBefore,
            nonce: guard.authorizationNonce(invoiceId)
        });
        return Signing.signReceive(vm, payerKey, token.DOMAIN_SEPARATOR(), a);
    }

    function test_payWithAuthorization_relayerSubmits() public {
        bytes32 id = _invoice(PRICE);
        uint256 deadline = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = _sign(id, deadline);

        vm.prank(relayer);
        guard.payInvoiceWithAuthorization(id, payer, 0, deadline, v, r, s);

        assertEq(token.balanceOf(payeeWallet), PRICE);
        assertEq(token.balanceOf(address(guard)), 0);
        assertTrue(guard.isPaid(id));
    }

    function test_payWithAuthorization_signatureBoundToInvoice() public {
        bytes32 id = _invoice(PRICE);
        bytes32 other = _invoice(PRICE);
        uint256 deadline = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = _sign(id, deadline);

        vm.prank(relayer);
        vm.expectRevert(MockUSD8.InvalidSignature.selector);
        guard.payInvoiceWithAuthorization(other, payer, 0, deadline, v, r, s);
    }

    // ---------- fuzz: exact amount, pay-once, non-custodial ----------

    function testFuzz_payInvoice_exactAmount(uint256 amount) public {
        amount = bound(amount, 1, 100e6);
        bytes32 id = _invoice(amount);
        _approve(amount);
        vm.prank(payer);
        guard.payInvoice(id);
        assertEq(token.balanceOf(payeeWallet), amount);
        assertEq(token.balanceOf(address(guard)), 0);
    }
}

// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/// @notice EIP-3009 (USDC-style) signed transfers. tUSD8 on Aevum implements this.
interface IERC3009 {
    function receiveWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external;
}

/// @title PayeeGuard
/// @notice Verified payee. Exact amount. Guarded agent. One invoice, paid once.
/// @dev Aevum Builder Challenge #1 (DoraHacks / QDay), built from CONCEPT.md (27 Nov 2026).
///      An invoice-payment app on Aevum testnet in tUSD8 where no payment can go to an
///      unverified payee, for the wrong amount, twice, or through an unguarded agent,
///      because all four checks live in the contract, not in the UI.
///      Non-custodial: funds move payer -> payee in the same call; the contract never
///      holds a balance. The payment functions take NO amount parameter: the contract
///      reads the amount from the invoice, closing the starter kit Checkout's
///      "pay any amount" hole. A human can always pay directly; the agent is a
///      convenience, never a bypass.
///      Wallet rotation is explicit and event-logged. Invoices store the payee wallet
///      at creation; payment always goes to the wallet CURRENTLY registered for the
///      invoice's payeeId (invariant 3). If the wallet rotated after the invoice was
///      created, the guard fails with reason 2 (payee-mismatch) and the merchant must
///      cancel and reissue: a silent wallet swap is exactly the fraud we prevent.
contract PayeeGuard {
    using SafeERC20 for IERC20;

    // ---------- Types ----------

    struct Payee {
        address wallet;
        string name;
        bytes32 nameHash;
        bool active;
        address registeredBy;
    }

    struct Invoice {
        bytes32 payeeId;
        address payeeWallet; // wallet at creation (snapshot; payment uses the current wallet)
        uint256 amount; // 6-dec tUSD8, frozen at creation
        uint64 dueAt;
        bytes32 memoHash;
        address payer; // address(0) = anyone may pay
        bool paid;
        bool cancelled;
        uint64 paidAt;
        address createdBy;
    }

    struct Session {
        address owner;
        address agent;
        uint256 perTxCap;
        uint256 totalCap;
        uint256 spent;
        uint64 expiresAt;
        bool revoked;
    }

    // ---------- State ----------

    IERC20 public immutable token;

    mapping(bytes32 payeeId => Payee) private _payees;
    mapping(address wallet => bytes32 payeeId) private _payeeIdByWallet;
    mapping(bytes32 nameHash => bytes32 payeeId) private _payeeIdByNameHash;
    mapping(bytes32 invoiceId => Invoice) private _invoices;
    mapping(bytes32 sessionId => Session) private _sessions;
    mapping(bytes32 attestationId => bytes32 verdictHash) private _attestations;
    // Latest session per (owner, agent): the demo flow uses one session per pair,
    // and this index is what lets the two-argument guardCheck find it on-chain.
    mapping(bytes32 ownerAgentKey => bytes32 sessionId) private _latestSession;

    uint256 private _invoiceSeq;
    uint256 private _sessionSeq;

    // ---------- Events ----------

    event PayeeRegistered(bytes32 indexed payeeId, address indexed wallet, bytes32 indexed nameHash);
    event PayeeWalletUpdated(bytes32 indexed payeeId, address indexed oldWallet, address indexed newWallet);
    event PayeeDeactivated(bytes32 indexed payeeId);
    event InvoiceCreated(
        bytes32 indexed invoiceId, bytes32 indexed payeeId, uint256 amount, uint64 dueAt
    );
    event InvoiceCancelled(bytes32 indexed invoiceId);
    event SessionOpened(
        bytes32 indexed sessionId,
        address indexed owner,
        address indexed agent,
        uint256 perTxCap,
        uint256 totalCap,
        uint64 expiresAt
    );
    event SessionRevoked(bytes32 indexed sessionId);
    event GuardChecked(bytes32 indexed invoiceId, address indexed agent, bool ok, uint8 reason);
    event InvoicePaid(
        bytes32 indexed invoiceId,
        address indexed payer,
        address indexed payeeWallet,
        uint256 amount,
        bool viaAgent,
        bytes32 sessionId
    );
    event AttestationRecorded(bytes32 indexed attestationId, bytes32 indexed invoiceId, bytes32 verdictHash);

    // ---------- Errors ----------

    error ZeroAddress();
    error ZeroAmount();
    error PayeeExists();
    error PayeeNotFound();
    error NotPayeeRegistrant();
    error WalletAlreadyRegistered();
    error InvoiceNotFound();
    error NotInvoiceCreator();
    error InvoiceAlreadyPaid();
    error InvoiceIsCancelled();
    error SessionNotFound();
    error NotSessionOwner();
    error NotSessionAgent();
    error InvalidSessionParams();
    error SessionExpired();
    error SessionIsRevoked();
    error GuardFailed(uint8 reason);
    error NotInvoicePayer();

    /// @notice Guard reason codes (0 = ok).
    /// 0 ok, 1 payee-inactive, 2 payee-mismatch, 3 already-paid, 4 cancelled,
    /// 5 over-per-tx-cap, 6 over-total-cap, 7 session-expired, 8 session-revoked, 9 no-session.
    uint8 public constant REASON_OK = 0;
    uint8 public constant REASON_PAYEE_INACTIVE = 1;
    uint8 public constant REASON_PAYEE_MISMATCH = 2;
    uint8 public constant REASON_ALREADY_PAID = 3;
    uint8 public constant REASON_CANCELLED = 4;
    uint8 public constant REASON_OVER_PER_TX_CAP = 5;
    uint8 public constant REASON_OVER_TOTAL_CAP = 6;
    uint8 public constant REASON_SESSION_EXPIRED = 7;
    uint8 public constant REASON_SESSION_REVOKED = 8;
    uint8 public constant REASON_NO_SESSION = 9;

    constructor(IERC20 token_) {
        if (address(token_) == address(0)) revert ZeroAddress();
        token = token_;
    }

    // ---------- Payee registry (Confirmation of Payee) ----------

    /// @notice Register a payee wallet + display name. payeeId = keccak256(wallet, nameHash).
    function registerPayee(address wallet, string calldata name) external returns (bytes32 payeeId) {
        if (wallet == address(0)) revert ZeroAddress();
        bytes32 nameHash = keccak256(bytes(name));
        if (_payeeIdByWallet[wallet] != bytes32(0)) revert WalletAlreadyRegistered();
        if (_payeeIdByNameHash[nameHash] != bytes32(0)) revert PayeeExists();
        payeeId = keccak256(abi.encode(wallet, nameHash));
        _payees[payeeId] = Payee({
            wallet: wallet,
            name: name,
            nameHash: nameHash,
            active: true,
            registeredBy: msg.sender
        });
        _payeeIdByWallet[wallet] = payeeId;
        _payeeIdByNameHash[nameHash] = payeeId;
        emit PayeeRegistered(payeeId, wallet, nameHash);
    }

    /// @notice Explicit, event-logged wallet rotation. Only the payee registrant.
    /// @dev The payeeId does not change; invoices created before the rotation fail
    ///      the guard with reason 2 until cancelled and reissued (see contract notice).
    function updatePayeeWallet(bytes32 payeeId, address newWallet) external {
        Payee storage payee = _payees[payeeId];
        if (payee.registeredBy == address(0)) revert PayeeNotFound();
        if (msg.sender != payee.registeredBy) revert NotPayeeRegistrant();
        if (newWallet == address(0)) revert ZeroAddress();
        if (_payeeIdByWallet[newWallet] != bytes32(0)) revert WalletAlreadyRegistered();
        address oldWallet = payee.wallet;
        _payeeIdByWallet[oldWallet] = bytes32(0);
        _payeeIdByWallet[newWallet] = payeeId;
        payee.wallet = newWallet;
        emit PayeeWalletUpdated(payeeId, oldWallet, newWallet);
    }

    function deactivatePayee(bytes32 payeeId) external {
        Payee storage payee = _payees[payeeId];
        if (payee.registeredBy == address(0)) revert PayeeNotFound();
        if (msg.sender != payee.registeredBy) revert NotPayeeRegistrant();
        payee.active = false;
        emit PayeeDeactivated(payeeId);
    }

    /// @notice Confirmation-of-Payee lookup by name.
    function resolvePayee(string calldata name)
        external
        view
        returns (bytes32 payeeId, address wallet, bool active)
    {
        bytes32 nameHash = keccak256(bytes(name));
        payeeId = _payeeIdByNameHash[nameHash];
        if (payeeId == bytes32(0)) revert PayeeNotFound();
        Payee storage payee = _payees[payeeId];
        return (payeeId, payee.wallet, payee.active);
    }

    /// @notice Name/id <-> wallet match check, for the UI before anyone signs.
    function verifyPayee(bytes32 payeeId, address wallet) external view returns (bool) {
        Payee storage payee = _payees[payeeId];
        return payee.registeredBy != address(0) && payee.active && payee.wallet == wallet;
    }

    // ---------- Invoices ----------

    /// @notice Create an invoice bound to a registered, active payee. Amount is frozen here.
    /// @param payer address(0) = anyone may pay; otherwise only that address may pay.
    function createInvoice(
        bytes32 payeeId,
        uint256 amount,
        uint64 dueAt,
        bytes32 memoHash,
        address payer
    ) external returns (bytes32 invoiceId) {
        Payee storage payee = _payees[payeeId];
        if (payee.registeredBy == address(0)) revert PayeeNotFound();
        if (!payee.active) revert GuardFailed(REASON_PAYEE_INACTIVE);
        if (msg.sender != payee.registeredBy) revert NotPayeeRegistrant();
        if (amount == 0) revert ZeroAmount();
        invoiceId = keccak256(abi.encode(address(this), _invoiceSeq++));
        _invoices[invoiceId] = Invoice({
            payeeId: payeeId,
            payeeWallet: payee.wallet,
            amount: amount,
            dueAt: dueAt,
            memoHash: memoHash,
            payer: payer,
            paid: false,
            cancelled: false,
            paidAt: 0,
            createdBy: msg.sender
        });
        emit InvoiceCreated(invoiceId, payeeId, amount, dueAt);
    }

    function cancelInvoice(bytes32 invoiceId) external {
        Invoice storage invoice = _invoices[invoiceId];
        if (invoice.createdBy == address(0)) revert InvoiceNotFound();
        if (msg.sender != invoice.createdBy) revert NotInvoiceCreator();
        if (invoice.paid) revert InvoiceAlreadyPaid();
        invoice.cancelled = true;
        emit InvoiceCancelled(invoiceId);
    }

    // ---------- Guarded agent sessions ----------

    function openAgentSession(address agent, uint256 perTxCap, uint256 totalCap, uint64 expiresAt)
        external
        returns (bytes32 sessionId)
    {
        if (agent == address(0)) revert ZeroAddress();
        if (perTxCap == 0 || totalCap == 0 || perTxCap > totalCap) revert InvalidSessionParams();
        if (expiresAt <= block.timestamp) revert InvalidSessionParams();
        sessionId = keccak256(abi.encode(address(this), msg.sender, agent, _sessionSeq++));
        _sessions[sessionId] = Session({
            owner: msg.sender,
            agent: agent,
            perTxCap: perTxCap,
            totalCap: totalCap,
            spent: 0,
            expiresAt: expiresAt,
            revoked: false
        });
        _latestSession[keccak256(abi.encode(msg.sender, agent))] = sessionId;
        emit SessionOpened(sessionId, msg.sender, agent, perTxCap, totalCap, expiresAt);
    }

    /// @notice Instant, irreversible revoke for that session. Takes effect on the next call.
    function revokeSession(bytes32 sessionId) external {
        Session storage session = _sessions[sessionId];
        if (session.owner == address(0)) revert SessionNotFound();
        if (msg.sender != session.owner) revert NotSessionOwner();
        session.revoked = true;
        emit SessionRevoked(sessionId);
    }

    // ---------- Guard ----------

    /// @notice Pure read: would the agent's payment of this invoice pass every check?
    /// @dev Uses the latest session for (invoice payer, agent). Invoices with an open
    ///      payer (address(0)) have no session owner to look up, so they return
    ///      NO_SESSION here; use guardCheckAndRecord with an explicit session id.
    function guardCheck(bytes32 invoiceId, address agent) public view returns (bool ok, uint8 reason) {
        Invoice storage invoice = _invoices[invoiceId];
        if (invoice.createdBy == address(0)) revert InvoiceNotFound();
        if (invoice.payer == address(0)) return (false, REASON_NO_SESSION);
        bytes32 sessionId = _latestSession[keccak256(abi.encode(invoice.payer, agent))];
        if (sessionId == bytes32(0)) return (false, REASON_NO_SESSION);
        return _guardCheckFor(invoice, _sessions[sessionId]);
    }

    /// @notice Same check, plus the verdict is anchored on-chain as an attestation.
    /// @dev Takes the session id explicitly so the check is unambiguous when an
    ///      agent holds several sessions.
    function guardCheckAndRecord(bytes32 invoiceId, bytes32 sessionId)
        external
        returns (bool ok, uint8 reason)
    {
        Invoice storage invoice = _invoices[invoiceId];
        if (invoice.createdBy == address(0)) revert InvoiceNotFound();
        Session storage session = _sessions[sessionId];
        if (session.owner == address(0)) revert SessionNotFound();
        (ok, reason) = _guardCheckFor(invoice, session);
        bytes32 verdictHash = keccak256(abi.encode(invoiceId, session.agent, ok, reason));
        bytes32 attestationId =
            keccak256(abi.encode(invoiceId, session.agent, ok, reason, block.timestamp));
        _attestations[attestationId] = verdictHash;
        emit GuardChecked(invoiceId, session.agent, ok, reason);
        emit AttestationRecorded(attestationId, invoiceId, verdictHash);
    }

    // ---------- Payments ----------

    /// @notice Human path: pay the exact invoice amount. No amount parameter exists.
    function payInvoice(bytes32 invoiceId) external {
        Invoice storage invoice = _invoices[invoiceId];
        if (invoice.createdBy == address(0)) revert InvoiceNotFound();
        if (invoice.payer != address(0) && msg.sender != invoice.payer) revert NotInvoicePayer();
        _pay(invoiceId, invoice, msg.sender, false, bytes32(0));
    }

    /// @notice Gasless human path: a relayer submits the payer's EIP-3009 signature.
    /// @dev The signed nonce must be `authorizationNonce(invoiceId)`, binding the
    ///      signature to this invoice; `to` in the signed message must be this contract.
    function payInvoiceWithAuthorization(
        bytes32 invoiceId,
        address from,
        uint256 validAfter,
        uint256 validBefore,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external {
        Invoice storage invoice = _invoices[invoiceId];
        if (invoice.createdBy == address(0)) revert InvoiceNotFound();
        if (invoice.payer != address(0) && from != invoice.payer) revert NotInvoicePayer();
        if (invoice.paid) revert InvoiceAlreadyPaid();
        if (invoice.cancelled) revert InvoiceIsCancelled();
        Payee storage payee = _payees[invoice.payeeId];
        if (!payee.active) revert GuardFailed(REASON_PAYEE_INACTIVE);
        if (payee.wallet != invoice.payeeWallet) revert GuardFailed(REASON_PAYEE_MISMATCH);
        invoice.paid = true;
        invoice.paidAt = uint64(block.timestamp);
        _settleGasless(invoiceId, from, validAfter, validBefore, v, r, s);
    }

    /// @dev Gasless settlement, split out so payInvoiceWithAuthorization stays
    ///      under the stack limit. Re-reads the invoice (already marked paid above,
    ///      so a re-entrant call cannot pay twice).
    function _settleGasless(
        bytes32 invoiceId,
        address from,
        uint256 validAfter,
        uint256 validBefore,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) private {
        bytes32 nonce = authorizationNonce(invoiceId);
        uint256 amount;
        address wallet;
        {
            Invoice storage invoice = _invoices[invoiceId];
            Payee storage payee = _payees[invoice.payeeId];
            amount = invoice.amount;
            wallet = payee.wallet;
        }
        IERC3009(address(token)).receiveWithAuthorization(
            from, address(this), amount, validAfter, validBefore, nonce, v, r, s
        );
        token.safeTransfer(wallet, amount);
        emit InvoicePaid(invoiceId, from, wallet, amount, false, bytes32(0));
    }

    /// @notice Agent path: only the session's agent, only inside a live session,
    ///      only the exact invoice amount. Runs the full guard internally.
    function agentPayInvoice(bytes32 sessionId, bytes32 invoiceId) external {
        Session storage session = _sessions[sessionId];
        if (session.owner == address(0)) revert SessionNotFound();
        if (msg.sender != session.agent) revert NotSessionAgent();
        Invoice storage invoice = _invoices[invoiceId];
        if (invoice.createdBy == address(0)) revert InvoiceNotFound();
        (bool ok, uint8 reason) = _guardCheckFor(invoice, session);
        if (!ok) revert GuardFailed(reason);
        session.spent += invoice.amount;
        _pay(invoiceId, invoice, session.owner, true, sessionId);
    }

    /// @notice The EIP-3009 nonce a payer must sign to pay `invoiceId` through this contract.
    function authorizationNonce(bytes32 invoiceId) public view returns (bytes32) {
        return keccak256(abi.encode(address(this), invoiceId));
    }

    // ---------- Views ----------

    function payeeOf(bytes32 payeeId) external view returns (Payee memory) {
        return _payees[payeeId];
    }

    function invoiceOf(bytes32 invoiceId) external view returns (Invoice memory) {
        return _invoices[invoiceId];
    }

    function sessionOf(bytes32 sessionId) external view returns (Session memory) {
        return _sessions[sessionId];
    }

    function attestationOf(bytes32 attestationId) external view returns (bytes32 verdictHash) {
        return _attestations[attestationId];
    }

    function isPaid(bytes32 invoiceId) external view returns (bool) {
        return _invoices[invoiceId].paid;
    }

    // ---------- Internal ----------

    function _guardCheckFor(Invoice storage invoice, Session storage session)
        private
        view
        returns (bool ok, uint8 reason)
    {
        Payee storage payee = _payees[invoice.payeeId];
        if (!payee.active) return (false, REASON_PAYEE_INACTIVE);
        if (payee.wallet != invoice.payeeWallet) return (false, REASON_PAYEE_MISMATCH);
        if (invoice.paid) return (false, REASON_ALREADY_PAID);
        if (invoice.cancelled) return (false, REASON_CANCELLED);
        if (session.revoked) return (false, REASON_SESSION_REVOKED);
        if (block.timestamp >= session.expiresAt) return (false, REASON_SESSION_EXPIRED);
        if (invoice.amount > session.perTxCap) return (false, REASON_OVER_PER_TX_CAP);
        if (session.spent + invoice.amount > session.totalCap) return (false, REASON_OVER_TOTAL_CAP);
        return (true, REASON_OK);
    }

    function _pay(
        bytes32 invoiceId,
        Invoice storage invoice,
        address payer,
        bool viaAgent,
        bytes32 sessionId
    ) private {
        if (invoice.paid) revert InvoiceAlreadyPaid();
        if (invoice.cancelled) revert InvoiceIsCancelled();
        Payee storage payee = _payees[invoice.payeeId];
        if (!payee.active) revert GuardFailed(REASON_PAYEE_INACTIVE);
        if (payee.wallet != invoice.payeeWallet) revert GuardFailed(REASON_PAYEE_MISMATCH);
        invoice.paid = true;
        invoice.paidAt = uint64(block.timestamp);
        // Exact invoice amount only; the contract never custodies funds.
        token.safeTransferFrom(payer, payee.wallet, invoice.amount);
        emit InvoicePaid(invoiceId, payer, payee.wallet, invoice.amount, viaAgent, sessionId);
    }
}

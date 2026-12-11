import { parseAbi, type Address } from "viem";

/** tUSD8 on Aevum testnet: a USDC-style token (FiatTokenV2) with 6 decimals, EIP-2612 and EIP-3009. */
export const TUSD8_ADDRESS: Address = "0x456569838f1d43009A91ebA4263147Afd7233483";
export const TUSD8_DECIMALS = 6;

/** EIP-712 domain of tUSD8. MockUSD8 (local) uses the same name and version. */
export function tusd8Domain(chainId: number, verifyingContract: Address) {
  return { name: "tUSD8", version: "2", chainId, verifyingContract } as const;
}

export const erc20Abi = parseAbi([
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function transfer(address to, uint256 amount) returns (bool)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
]);

export const eip3009Abi = parseAbi([
  "function authorizationState(address authorizer, bytes32 nonce) view returns (bool)",
  "function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)",
  "function receiveWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)",
]);

/** ABI of contracts/src/PayeeGuard.sol (PayeeGuard: verified payee, exact amount, guarded agent). */
export const payeeGuardAbi = parseAbi([
  "function token() view returns (address)",
  "function registerPayee(address wallet, string name) returns (bytes32 payeeId)",
  "function updatePayeeWallet(bytes32 payeeId, address newWallet)",
  "function deactivatePayee(bytes32 payeeId)",
  "function resolvePayee(string name) view returns (bytes32 payeeId, address wallet, bool active)",
  "function verifyPayee(bytes32 payeeId, address wallet) view returns (bool)",
  "function createInvoice(bytes32 payeeId, uint256 amount, uint64 dueAt, bytes32 memoHash, address payer) returns (bytes32 invoiceId)",
  "function cancelInvoice(bytes32 invoiceId)",
  "function openAgentSession(address agent, uint256 perTxCap, uint256 totalCap, uint64 expiresAt) returns (bytes32 sessionId)",
  "function revokeSession(bytes32 sessionId)",
  "function guardCheck(bytes32 invoiceId, address agent) view returns (bool ok, uint8 reason)",
  "function guardCheckAndRecord(bytes32 invoiceId, bytes32 sessionId) returns (bool ok, uint8 reason)",
  "function payInvoice(bytes32 invoiceId)",
  "function payInvoiceWithAuthorization(bytes32 invoiceId, address from, uint256 validAfter, uint256 validBefore, uint8 v, bytes32 r, bytes32 s)",
  "function agentPayInvoice(bytes32 sessionId, bytes32 invoiceId)",
  "function authorizationNonce(bytes32 invoiceId) view returns (bytes32)",
  "function payeeOf(bytes32 payeeId) view returns ((address wallet, string name, bytes32 nameHash, bool active, address registeredBy))",
  "function invoiceOf(bytes32 invoiceId) view returns ((bytes32 payeeId, address payeeWallet, uint256 amount, uint64 dueAt, bytes32 memoHash, address payer, bool paid, bool cancelled, uint64 paidAt, address createdBy))",
  "function sessionOf(bytes32 sessionId) view returns ((address owner, address agent, uint256 perTxCap, uint256 totalCap, uint256 spent, uint64 expiresAt, bool revoked))",
  "function attestationOf(bytes32 attestationId) view returns (bytes32 verdictHash)",
  "function isPaid(bytes32 invoiceId) view returns (bool)",
  "event PayeeRegistered(bytes32 indexed payeeId, address indexed wallet, bytes32 indexed nameHash)",
  "event PayeeWalletUpdated(bytes32 indexed payeeId, address indexed oldWallet, address indexed newWallet)",
  "event PayeeDeactivated(bytes32 indexed payeeId)",
  "event InvoiceCreated(bytes32 indexed invoiceId, bytes32 indexed payeeId, uint256 amount, uint64 dueAt)",
  "event InvoiceCancelled(bytes32 indexed invoiceId)",
  "event SessionOpened(bytes32 indexed sessionId, address indexed owner, address indexed agent, uint256 perTxCap, uint256 totalCap, uint64 expiresAt)",
  "event SessionRevoked(bytes32 indexed sessionId)",
  "event GuardChecked(bytes32 indexed invoiceId, address indexed agent, bool ok, uint8 reason)",
  "event InvoicePaid(bytes32 indexed invoiceId, address indexed payer, address indexed payeeWallet, uint256 amount, bool viaAgent, bytes32 sessionId)",
  "event AttestationRecorded(bytes32 indexed attestationId, bytes32 indexed invoiceId, bytes32 verdictHash)",
  "error GuardFailed(uint8 reason)",
  "error InvoiceAlreadyPaid()",
  "error InvoiceIsCancelled()",
  "error InvoiceNotFound()",
  "error NotInvoicePayer()",
  "error NotSessionAgent()",
  "error PayeeNotFound()",
  "error SessionNotFound()",
]);

/** Guard reason codes (0 = ok), in plain language for the UI and the agent script. */
export const GUARD_REASONS: Record<number, string> = {
  0: "ok — every check passed",
  1: "payee inactive",
  2: "payee wallet mismatch — the registered wallet changed after this invoice was created",
  3: "invoice already paid",
  4: "invoice cancelled",
  5: "over per-payment cap",
  6: "over session total cap",
  7: "session expired",
  8: "session revoked",
  9: "no session for this payer + agent",
};

export function guardReasonText(reason: number): string {
  return GUARD_REASONS[reason] ?? `unknown reason ${reason}`;
}

/** ABI of contracts/src/Checkout.sol. */
export const checkoutAbi = parseAbi([
  "function token() view returns (address)",
  "function merchant() view returns (address)",
  "function pay(bytes32 orderId, uint256 amount)",
  "function payWithAuthorization(bytes32 orderId, address from, uint256 amount, uint256 validAfter, uint256 validBefore, uint8 v, bytes32 r, bytes32 s)",
  "function authorizationNonce(bytes32 orderId) view returns (bytes32)",
  "function isPaid(bytes32 orderId) view returns (bool)",
  "function paymentOf(bytes32 orderId) view returns ((address payer, uint64 paidAt, uint256 amount))",
  "event Paid(bytes32 indexed orderId, address indexed payer, uint256 amount)",
  "error AlreadyPaid(bytes32 orderId)",
  "error ZeroAmount()",
  "error ZeroAddress()",
]);

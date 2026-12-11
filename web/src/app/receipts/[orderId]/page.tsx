"use client";

import { addressUrl, payeeGuardAbi, txUrl } from "@aevum-kit/aevum";
import Link from "next/link";
import { useParams, useSearchParams } from "next/navigation";
import { formatUnits, isHash, isHex, parseEventLogs, type Hex } from "viem";
import { useReadContract, useTransactionReceipt } from "wagmi";
import { useToken } from "@/components/useToken";
import { networkByChainId } from "@/lib/env";
import { useNetwork } from "@/lib/network";
import { orderLabel } from "@/lib/order";

const ZERO = "0x0000000000000000000000000000000000000000";

/**
 * PayeeGuard receipt: reads invoiceOf(invoiceId) from the chain and checks the
 * linked transaction really emitted InvoicePaid for this invoice. The amount is
 * the invoice amount — there is no caller-supplied amount to compare against.
 */
export default function ReceiptPage() {
  const { net: appNet } = useNetwork();
  const params = useParams<{ orderId: string }>();
  const search = useSearchParams();
  // Receipt links carry their chain, so they still work after you switch networks.
  const net = networkByChainId(Number(search.get("chain"))) ?? appNet;
  const appChain = net.chain;
  const guard = net.payeeGuard;
  const hasExplorer = net.hasExplorer;
  const orderId = params.orderId;
  const rawTx = search.get("tx");
  // Anything else in ?tx= is ignored, never shown: a receipt must not display text from the URL.
  const tx = rawTx && isHash(rawTx) ? rawTx : undefined;
  const validOrder = isHex(orderId) && orderId.length === 66;
  const token = useToken();

  const invoice = useReadContract({
    address: guard,
    abi: payeeGuardAbi,
    functionName: "invoiceOf",
    args: validOrder ? [orderId as Hex] : undefined,
    chainId: appChain.id,
    query: { enabled: validOrder && Boolean(guard) },
  });
  const receipt = useTransactionReceipt({ hash: tx, chainId: appChain.id, query: { enabled: Boolean(tx) } });

  if (!validOrder) {
    return (
      <main className="shell">
        <h1>Receipt not found</h1>
        <p className="lede">That invoice id isn&apos;t valid. Invoice ids are 32-byte hex values (0x + 64 characters).</p>
      </main>
    );
  }

  const inv = invoice.data as unknown as
    | { payeeId: Hex; payeeWallet: `0x${string}`; amount: bigint; payer: `0x${string}`; paid: boolean; cancelled: boolean; paidAt: bigint; createdBy: `0x${string}` }
    | undefined;
  const paid = Boolean(inv && inv.paid);
  // Only show transaction details if that transaction really emitted InvoicePaid for this invoice.
  const paidLog =
    receipt.data && guard
      ? parseEventLogs({ abi: payeeGuardAbi, logs: receipt.data.logs, eventName: "InvoicePaid" }).find(
          (l) => l.address.toLowerCase() === guard.toLowerCase() && l.args.invoiceId.toLowerCase() === orderId.toLowerCase(),
        )
      : undefined;
  const txMatches = Boolean(paidLog);

  return (
    <main className="shell" style={{ maxWidth: 760 }}>
      <div>
        <p className="eyebrow">Receipt · PayeeGuard · read from {appChain.name}</p>
        <h1>Invoice {orderLabel(orderId as Hex)}</h1>
      </div>

      <section className="card stack">
        {!guard ? (
          <div className="stack">
            <span className="status-pill warn">Can&apos;t check</span>
            <p style={{ color: "var(--text-muted)" }}>No PayeeGuard is configured for {appChain.name} in this app.</p>
          </div>
        ) : invoice.isLoading ? (
          <p className="empty">Reading PayeeGuard.invoiceOf…</p>
        ) : invoice.isError ? (
          <div className="stack">
            <span className="status-pill warn">Can&apos;t check</span>
            <p style={{ color: "var(--text-muted)" }}>
              Couldn&apos;t read the invoice from {appChain.name}. The RPC may be busy.{" "}
              <button type="button" className="btn small" onClick={() => invoice.refetch()}>
                Try again
              </button>
            </p>
          </div>
        ) : !inv || inv.payeeId === "0x0000000000000000000000000000000000000000000000000000000000000000" ? (
          <div className="stack">
            <span className="status-pill warn">Not found</span>
            <p style={{ color: "var(--text-muted)" }}>No invoice with this id on {appChain.name}.</p>
          </div>
        ) : !paid ? (
          <div className="stack">
            <span className="status-pill warn">{inv.cancelled ? "Cancelled" : "Not paid"}</span>
            <p style={{ color: "var(--text-muted)" }}>
              {inv.cancelled
                ? "This invoice was cancelled before payment."
                : "No payment is recorded for this invoice on " + appChain.name + ". If you just paid, wait a few seconds and refresh."}
            </p>
          </div>
        ) : (
          <>
            <div className="check-top" style={{ alignItems: "center" }}>
              <span className="status-pill good">Paid</span>
              <span className="fine">{new Date(Number(inv.paidAt) * 1000).toLocaleString()}</span>
            </div>
            <div className="receipt-amount">
              {formatUnits(inv.amount, token.decimals)} <small style={{ fontSize: "0.4em", color: "var(--text-muted)" }}>{token.symbol}</small>
            </div>
            <dl className="kv">
              <dt>Invoice id</dt>
              <dd>{orderId}</dd>
              <dt>Payee wallet</dt>
              <dd>{hasExplorer ? <a href={addressUrl(inv.payeeWallet)} target="_blank" rel="noreferrer">{inv.payeeWallet}</a> : inv.payeeWallet}</dd>
              <dt>Payer</dt>
              <dd>{inv.payer === ZERO ? "Anyone" : inv.payer}</dd>
              <dt>PayeeGuard</dt>
              <dd>{guard}</dd>
              {txMatches && receipt.data && paidLog && (
                <>
                  <dt>Paid via agent</dt>
                  <dd>{paidLog.args.viaAgent ? "Yes" : "No"}</dd>
                  <dt>Block</dt>
                  <dd>{receipt.data.blockNumber.toString()}</dd>
                  <dt>Gas used</dt>
                  <dd>{receipt.data.gasUsed.toString()}</dd>
                  <dt>Submitted by</dt>
                  <dd>{receipt.data.from}</dd>
                  <dt>Transaction</dt>
                  <dd>{hasExplorer ? <a href={txUrl(tx!)} target="_blank" rel="noreferrer">{tx}</a> : tx}</dd>
                </>
              )}
            </dl>
            {tx && receipt.data && !txMatches && (
              <p className="fine">The transaction in this link isn&apos;t the payment for this invoice, so it isn&apos;t shown.</p>
            )}
          </>
        )}
      </section>

      <p className="fine">
        This page trusts nothing but the chain: it calls <code>PayeeGuard.invoiceOf(invoiceId)</code> and checks the amount against the
        invoice itself — the payment functions take no amount parameter, so a wrong amount cannot be paid.{" "}
        <Link href="/invoices">All invoices</Link>
      </p>
    </main>
  );
}

"use client";

import { authorizationWindow, checkoutTypedData, erc20Abi, payeeGuardAbi, txUrl } from "@aevum-kit/aevum";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useEffect, useState } from "react";
import { formatUnits, isHex, parseSignature, type Hash, type Hex } from "viem";
import { useAccount, useConfig, useReadContract } from "wagmi";
import { readContract, signTypedData, simulateContract, waitForTransactionReceipt, writeContract } from "wagmi/actions";
import { useToken } from "@/components/useToken";
import { useNetwork } from "@/lib/network";
import { explain } from "@/lib/errors";
import { guardReasonShort, guardReasonText } from "@/lib/payeeGuard";
import { orderLabel, short } from "@/lib/order";

type Mode = "gasless" | "standard" | "agent";
type Phase = "idle" | "working" | "done" | "error";

/**
 * Pay an invoice. The amount is read from the contract and never typed: the
 * Confirmation-of-Payee banner shows the registered payee name <-> wallet match
 * before anyone signs, and the guard verdict is shown for the connected wallet
 * as the agent (reason codes in plain language).
 */
export default function PayPage() {
  const { net } = useNetwork();
  const appChain = net.chain;
  const guard = net.payeeGuard;
  const hasExplorer = net.hasExplorer;
  const config = useConfig();
  const { address, isConnected, chainId } = useAccount();
  const onChain = isConnected && chainId === appChain.id;
  const token = useToken();
  const params = useParams<{ invoiceId: string }>();
  const invoiceId = params.invoiceId;
  const valid = isHex(invoiceId) && invoiceId.length === 66;

  const [mode, setMode] = useState<Mode>("gasless");
  const [sessionId, setSessionId] = useState("");
  const [phase, setPhase] = useState<Phase>("idle");
  const [error, setError] = useState<string | null>(null);
  const [txHash, setTxHash] = useState<Hash | null>(null);
  const [block, setBlock] = useState<bigint | null>(null);

  const invoice = useReadContract({
    address: guard,
    abi: payeeGuardAbi,
    functionName: "invoiceOf",
    args: valid ? [invoiceId as Hex] : undefined,
    chainId: appChain.id,
    query: { enabled: valid && Boolean(guard) },
  });
  const inv = invoice.data as unknown as
    | { payeeId: Hex; payeeWallet: `0x${string}`; amount: bigint; payer: `0x${string}`; paid: boolean; cancelled: boolean; dueAt: bigint }
    | undefined;

  const payee = useReadContract({
    address: guard,
    abi: payeeGuardAbi,
    functionName: "payeeOf",
    args: inv ? [inv.payeeId] : undefined,
    chainId: appChain.id,
    query: { enabled: Boolean(guard) && Boolean(inv) },
  });
  const payeeData = payee.data as unknown as { wallet: `0x${string}`; name: string; active: boolean } | undefined;

  const guardVerdict = useReadContract({
    address: guard,
    abi: payeeGuardAbi,
    functionName: "guardCheck",
    args: valid && address ? [invoiceId as Hex, address] : undefined,
    chainId: appChain.id,
    query: { enabled: valid && Boolean(guard) && Boolean(address) && inv !== undefined && !inv.paid && !inv.cancelled },
  });

  const relay = useQuery({
    queryKey: ["relay-status", appChain.id],
    queryFn: async () => (await fetch(`/api/relay?chainId=${appChain.id}`)).json() as Promise<{ enabled: boolean; relayer: string | null }>,
  });
  const gaslessAvailable = relay.data?.enabled ?? false;
  useEffect(() => {
    if (relay.data) setMode(relay.data.enabled ? "gasless" : "standard");
  }, [relay.data]);

  const amount = inv?.amount;
  const balance = useReadContract({
    address: token.address,
    abi: erc20Abi,
    functionName: "balanceOf",
    args: address ? [address] : undefined,
    chainId: appChain.id,
    query: { enabled: onChain && Boolean(token.address) },
  });
  const enoughBalance = amount === undefined || balance.data === undefined || balance.data >= amount;
  const busy = phase === "working";
  const isPayer = !inv || inv.payer === "0x0000000000000000000000000000000000000000" || (address && inv.payer.toLowerCase() === address.toLowerCase());
  const sessionOk = isHex(sessionId) && sessionId.length === 66;

  async function payGasless() {
    if (!address || !guard || !token.address || !inv || !amount) return;
    const nonce = await readContract(config, { address: guard, abi: payeeGuardAbi, functionName: "authorizationNonce", args: [invoiceId as Hex], chainId: appChain.id });
    const { validAfter, validBefore } = authorizationWindow(600);
    const signature = await signTypedData(config, {
      account: address,
      ...checkoutTypedData(appChain.id, token.address, { from: address, to: guard, value: amount, validAfter, validBefore, nonce }),
    });
    const res = await fetch("/api/relay", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chainId: appChain.id,
        invoiceId,
        from: address,
        amount: amount.toString(),
        validAfter: validAfter.toString(),
        validBefore: validBefore.toString(),
        signature,
      }),
    });
    const data = (await res.json()) as { hash?: Hash; error?: string };
    if (!res.ok || !data.hash) throw new Error(data.error ?? "The relayer didn't accept the payment.");
    return data.hash;
  }

  async function payStandard() {
    if (!address || !guard || !token.address || !amount) return;
    const allowance = await readContract(config, { address: token.address, abi: erc20Abi, functionName: "allowance", args: [address, guard], chainId: appChain.id });
    if (allowance < amount) {
      const approveHash = await writeContract(config, { address: token.address, abi: erc20Abi, functionName: "approve", args: [guard, amount], chainId: appChain.id });
      await waitForTransactionReceipt(config, { hash: approveHash, chainId: appChain.id });
    }
    const { request } = await simulateContract(config, { account: address, address: guard, abi: payeeGuardAbi, functionName: "payInvoice", args: [invoiceId as Hex], chainId: appChain.id });
    return writeContract(config, request);
  }

  async function payAgent() {
    if (!address || !guard || !sessionOk) return;
    const { request } = await simulateContract(config, { account: address, address: guard, abi: payeeGuardAbi, functionName: "agentPayInvoice", args: [sessionId as Hex, invoiceId as Hex], chainId: appChain.id });
    return writeContract(config, request);
  }

  async function onPay() {
    if (phase === "done") return;
    setError(null);
    setPhase("working");
    try {
      const hash = mode === "gasless" ? await payGasless() : mode === "agent" ? await payAgent() : await payStandard();
      if (!hash) throw new Error("Connect your wallet first.");
      setTxHash(hash);
      const receipt = await waitForTransactionReceipt(config, { hash, chainId: appChain.id });
      if (receipt.status !== "success") throw new Error("The transaction reverted on chain. Nothing was charged.");
      setBlock(receipt.blockNumber);
      setPhase("done");
      invoice.refetch();
      balance.refetch();
    } catch (e) {
      setError(explain(e));
      setPhase("error");
    }
  }

  if (!valid) {
    return (
      <main className="shell">
        <h1>Invoice not found</h1>
        <p className="lede">That invoice id isn&apos;t valid. Invoice ids are 32-byte hex values (0x + 64 characters).</p>
      </main>
    );
  }

  const cta = (() => {
    if (!isConnected) return "Connect a wallet to pay";
    if (!onChain) return "Switch network to pay";
    if (!guard) return "Deploy PayeeGuard first";
    if (inv?.paid) return "Already paid";
    if (inv?.cancelled) return "Cancelled";
    if (!isPayer) return "This invoice is for another payer";
    if (phase === "done") return "Paid";
    if (busy) return "Check your wallet…";
    if (mode === "agent") return sessionOk ? `Pay as agent (session ${short(sessionId)})` : "Enter a session id";
    return mode === "gasless" ? `Sign & pay ${amount !== undefined ? formatUnits(amount, token.decimals) : "…"} ${token.symbol}` : `Approve & pay ${amount !== undefined ? formatUnits(amount, token.decimals) : "…"} ${token.symbol}`;
  })();
  const ctaDisabled =
    !onChain || !guard || busy || !inv || inv.paid || inv.cancelled || !isPayer || !enoughBalance || (mode === "agent" && !sessionOk);

  return (
    <main className="shell">
      <div className="page-head">
        <div>
          <p className="eyebrow">PayeeGuard · Pay invoice</p>
          <h1>Invoice {orderLabel(invoiceId as Hex)}</h1>
        </div>
      </div>

      {!guard ? (
        <div className="card empty">
          No PayeeGuard configured for {net.label}. Deploy it with <code>make deploy-payee-aevum</code> (or{" "}
          <code>make deploy-payee-fork</code>), then set <code>NEXT_PUBLIC_PAYEEGUARD_{net.key.toUpperCase()}</code> in{" "}
          <code>web/.env.local</code>.
        </div>
      ) : invoice.isLoading ? (
        <p className="empty">Reading the invoice from {appChain.name}…</p>
      ) : !inv || inv.payeeId === "0x0000000000000000000000000000000000000000000000000000000000000000" ? (
        <p className="empty">No invoice with this id on {appChain.name}.</p>
      ) : (
        <div className="row">
          <section className="card stack" aria-label="Invoice" style={{ flex: "1 1 340px" }}>
            {payeeData && (
              <div className={`notice ${payeeData.active && payeeData.wallet.toLowerCase() === inv.payeeWallet.toLowerCase() ? "good" : "bad"}`} role="status">
                <strong>
                  {payeeData.active && payeeData.wallet.toLowerCase() === inv.payeeWallet.toLowerCase()
                    ? `Payee verified: ${payeeData.name} — ${short(inv.payeeWallet)}`
                    : "Payee does NOT match the registry — do not pay"}
                </strong>
                <span>{payeeData.active ? "Registered and active." : "This payee is inactive."}</span>
              </div>
            )}
            <div className="receipt-amount">
              {formatUnits(inv.amount, token.decimals)} <small style={{ fontSize: "0.4em", color: "var(--text-muted)" }}>{token.symbol}</small>
            </div>
            <dl className="kv" style={{ fontSize: 13 }}>
              <dt>Payee wallet</dt>
              <dd>{short(inv.payeeWallet)}</dd>
              <dt>Payer</dt>
              <dd>{inv.payer === "0x0000000000000000000000000000000000000000" ? "Anyone" : short(inv.payer)}</dd>
              <dt>Status</dt>
              <dd>{inv.paid ? "Paid" : inv.cancelled ? "Cancelled" : "Open"}</dd>
              <dt>Due</dt>
              <dd>{new Date(Number(inv.dueAt) * 1000).toLocaleString()}</dd>
              <dt>Your balance</dt>
              <dd>{balance.data !== undefined ? `${formatUnits(balance.data, token.decimals)} ${token.symbol}` : "—"}</dd>
            </dl>
            {guardVerdict.data && (
              <p className="fine">
                Guard check for your wallet as agent:{" "}
                <strong>{guardReasonShort(guardVerdict.data[1])}</strong> — {guardReasonText(guardVerdict.data[1])}
              </p>
            )}
          </section>

          <section className="card stack" aria-label="Payment" style={{ flex: "1.3 1 420px" }}>
            <div className="modes" role="radiogroup" aria-label="Payment mode">
              {(
                [
                  { id: "gasless", title: "Gasless", tag: "EIP-3009", desc: gaslessAvailable ? "Sign once. A relayer submits it. You need no tQDAY." : "Off: set RELAYER_PRIVATE_KEY in web/.env.local to enable." },
                  { id: "standard", title: "Standard", tag: "approve + pay", desc: "Two wallet transactions. You pay gas in tQDAY." },
                  { id: "agent", title: "Agent", tag: "guarded session", desc: "Pay as the session's agent. The contract runs the full guard first." },
                ] as const
              ).map((m) => (
                <button
                  key={m.id}
                  type="button"
                  role="radio"
                  className="mode"
                  aria-checked={mode === m.id}
                  disabled={busy || (m.id === "gasless" && !gaslessAvailable)}
                  onClick={() => {
                    setMode(m.id);
                    setPhase("idle");
                    setError(null);
                  }}
                >
                  <span className="mode-top">
                    {m.title}
                    <span className="tag">{m.tag}</span>
                  </span>
                  <span className="mode-desc">{m.desc}</span>
                </button>
              ))}
            </div>

            {mode === "agent" && (
              <label className="field">
                <span>Session id</span>
                <input value={sessionId} onChange={(e) => setSessionId(e.target.value.trim())} placeholder="0x…" spellCheck={false} />
              </label>
            )}

            {!enoughBalance && phase !== "done" && (
              <div className="notice warn" role="status">
                <strong>Not enough {token.symbol}</strong>
                <span>This invoice needs {amount !== undefined ? formatUnits(amount, token.decimals) : "…"} {token.symbol}.</span>
              </div>
            )}
            {error && (
              <div className="notice bad" role="alert">
                <strong>Payment didn&apos;t go through</strong>
                <span>{error}</span>
              </div>
            )}
            {phase === "done" && txHash && (
              <div className="notice good" role="status">
                <div className="row-between">
                  <strong>
                    Paid {amount !== undefined ? formatUnits(amount, token.decimals) : ""} {token.symbol}
                    {block !== null ? ` · confirmed in block ${block.toLocaleString("en-US")}` : ""}
                  </strong>
                  <span style={{ display: "flex", gap: 16 }}>
                    {hasExplorer && (
                      <a href={txUrl(txHash)} target="_blank" rel="noreferrer">
                        Explorer
                      </a>
                    )}
                    <Link href={`/receipts/${invoiceId}?tx=${txHash}&chain=${appChain.id}`}>View receipt</Link>
                  </span>
                </div>
              </div>
            )}
            <button type="button" className="btn big block" disabled={ctaDisabled} onClick={onPay}>
              {cta}
            </button>
            <p className="fine">
              The amount comes from the invoice on-chain. No payment path in PayeeGuard takes an amount parameter — a wrong amount cannot
              be signed or sent.
            </p>
          </section>
        </div>
      )}
    </main>
  );
}

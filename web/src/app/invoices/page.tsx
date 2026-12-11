"use client";

import { getLogsChunked, payeeGuardAbi } from "@aevum-kit/aevum";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useState } from "react";
import { formatUnits, getAbiItem, isAddress, isHex, keccak256, parseUnits, toHex, type Address, type Hash, type Hex, type PublicClient } from "viem";
import { useAccount, useConfig, usePublicClient, useReadContract } from "wagmi";
import { simulateContract, waitForTransactionReceipt, writeContract } from "wagmi/actions";
import { useToken } from "@/components/useToken";
import { useNetwork } from "@/lib/network";
import { explain } from "@/lib/errors";
import { orderLabel, short } from "@/lib/order";

type Phase = "idle" | "working" | "done" | "error";

function InvoiceRow({ invoiceId, guard, chainId }: { invoiceId: Hex; guard: Address; chainId: number }) {
  const inv = useReadContract({
    address: guard,
    abi: payeeGuardAbi,
    functionName: "invoiceOf",
    args: [invoiceId],
    chainId,
  });
  const token = useToken();
  const d = inv.data as unknown as
    | { payeeWallet: Address; amount: bigint; payer: Address; paid: boolean; cancelled: boolean; dueAt: bigint }
    | undefined;
  const status = !d ? "…" : d.paid ? "Paid" : d.cancelled ? "Cancelled" : "Open";
  return (
    <tr>
      <td className="mono">
        <Link href={`/pay/${invoiceId}`}>{orderLabel(invoiceId)}</Link>
      </td>
      <td className="mono">{d ? short(d.payeeWallet) : "…"}</td>
      <td className="right num">{d ? `${formatUnits(d.amount, token.decimals)} ${token.symbol}` : "…"}</td>
      <td>{status}</td>
      <td>{d ? new Date(Number(d.dueAt) * 1000).toLocaleDateString() : "…"}</td>
    </tr>
  );
}

/**
 * Invoices: the merchant creates an invoice bound to a registered payeeId. The amount
 * is frozen in the contract at creation — no payment path takes an amount parameter.
 */
export default function InvoicesPage() {
  const { net } = useNetwork();
  const appChain = net.chain;
  const guard = net.payeeGuard;
  const deployBlock = net.deployBlock;
  const config = useConfig();
  const client = usePublicClient({ chainId: appChain.id }) as PublicClient | undefined;
  const { address, isConnected, chainId } = useAccount();
  const onChain = isConnected && chainId === appChain.id;
  const token = useToken();

  const [payeeId, setPayeeId] = useState("");
  const [amount, setAmount] = useState("5.00");
  const [dueDays, setDueDays] = useState("7");
  const [memo, setMemo] = useState("");
  const [payer, setPayer] = useState("");
  const [phase, setPhase] = useState<Phase>("idle");
  const [error, setError] = useState<string | null>(null);
  const [txHash, setTxHash] = useState<Hash | null>(null);
  const [createdId, setCreatedId] = useState<Hex | null>(null);

  const logs = useQuery({
    queryKey: ["invoice-logs", appChain.id, guard],
    enabled: Boolean(client && guard),
    queryFn: async () => {
      const head = await client!.getBlockNumber();
      const from = deployBlock ?? (head > 5000n ? head - 5000n : 0n);
      const result = await getLogsChunked(client!, {
        address: guard!,
        event: getAbiItem({ abi: payeeGuardAbi, name: "InvoiceCreated" }),
        fromBlock: from,
        toBlock: head,
      });
      return { from, head, items: [...result].reverse() };
    },
  });

  const payeeIdOk = isHex(payeeId) && payeeId.length === 66;
  const amountOk = (() => {
    try {
      return parseUnits(amount, token.decimals) > 0n;
    } catch {
      return false;
    }
  })();
  const payerOk = payer.trim() === "" || isAddress(payer);
  const canCreate = onChain && Boolean(guard) && payeeIdOk && amountOk && payerOk && phase !== "working";

  async function onCreate() {
    if (!guard || !address) return;
    setError(null);
    setPhase("working");
    setTxHash(null);
    setCreatedId(null);
    try {
      const amountWei = parseUnits(amount, token.decimals);
      const dueAt = BigInt(Math.floor(Date.now() / 1000) + Number(dueDays || "7") * 86400);
      const memoHash = keccak256(toHex(memo || `invoice-${Date.now()}`));
      const payerAddr = payer.trim() === "" ? ("0x0000000000000000000000000000000000000000" as Address) : (payer.trim() as Address);
      const { request, result } = await simulateContract(config, {
        account: address,
        address: guard,
        abi: payeeGuardAbi,
        functionName: "createInvoice",
        args: [payeeId as Hex, amountWei, dueAt, memoHash, payerAddr],
        chainId: appChain.id,
      });
      const hash = await writeContract(config, request);
      const receipt = await waitForTransactionReceipt(config, { hash, chainId: appChain.id });
      if (receipt.status !== "success") throw new Error("The transaction reverted on chain.");
      setTxHash(hash);
      setCreatedId(result);
      setPhase("done");
      logs.refetch();
    } catch (e) {
      setError(explain(e));
      setPhase("error");
    }
  }

  return (
    <main className="shell">
      <div className="page-head">
        <div>
          <p className="eyebrow">PayeeGuard · Invoice Payments</p>
          <h1>Invoices</h1>
          <p className="lede">
            Create an invoice for a registered payee. The amount is frozen in the contract — the payer never types it, and the payment
            functions take no amount at all.
          </p>
        </div>
      </div>

      {!guard ? (
        <div className="card empty">
          No PayeeGuard configured for {net.label}. Deploy it with <code>make deploy-payee-aevum</code> (or{" "}
          <code>make deploy-payee-fork</code>), then set <code>NEXT_PUBLIC_PAYEEGUARD_{net.key.toUpperCase()}</code> in{" "}
          <code>web/.env.local</code>.
        </div>
      ) : (
        <>
          <section className="card stack" aria-label="Create an invoice" style={{ marginBottom: 24 }}>
            <h2>Create an invoice</h2>
            <div className="row">
              <label className="field" style={{ flex: "2 1 300px" }}>
                <span>Payee id (from the registry — see Payees)</span>
                <input value={payeeId} onChange={(e) => setPayeeId(e.target.value.trim())} placeholder="0x…" spellCheck={false} />
              </label>
              <label className="field" style={{ flex: "1 1 140px" }}>
                <span>Amount (tUSD8)</span>
                <input value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" />
              </label>
              <label className="field" style={{ flex: "1 1 120px" }}>
                <span>Due in (days)</span>
                <input value={dueDays} onChange={(e) => setDueDays(e.target.value)} inputMode="numeric" />
              </label>
            </div>
            <div className="row">
              <label className="field" style={{ flex: "2 1 300px" }}>
                <span>Memo (stored as a hash on-chain — never parsed as instructions)</span>
                <input value={memo} onChange={(e) => setMemo(e.target.value)} placeholder="Invoice #001 — web design" />
              </label>
              <label className="field" style={{ flex: "1 1 200px" }}>
                <span>Payer (blank = anyone may pay)</span>
                <input value={payer} onChange={(e) => setPayer(e.target.value.trim())} placeholder="0x… (optional)" spellCheck={false} />
              </label>
            </div>
            {payer && !payerOk && <p className="fine">That payer doesn&apos;t look like an address.</p>}
            {error && (
              <div className="notice bad" role="alert">
                <strong>Invoice wasn&apos;t created</strong>
                <span>{error}</span>
              </div>
            )}
            {phase === "done" && txHash && createdId && (
              <div className="notice good" role="status">
                <strong>Invoice created.</strong>
                <span>
                  <Link href={`/pay/${createdId}`}>{orderLabel(createdId)}</Link> · tx <span className="mono">{short(txHash)}</span>
                </span>
              </div>
            )}
            <button type="button" className="btn big block" disabled={!canCreate} onClick={onCreate}>
              {!isConnected ? "Connect a wallet to create" : !onChain ? "Switch network to create" : phase === "working" ? "Check your wallet…" : "Create invoice"}
            </button>
            <p className="fine">Only the payee&apos;s registrant can create invoices for that payee.</p>
          </section>

          <section className="card flush" aria-label="Invoices">
            <div style={{ padding: "16px 20px", borderBottom: "1px solid var(--line)" }}>
              <h2 style={{ margin: 0 }}>Recent invoices</h2>
            </div>
            {logs.isFetching && <p className="empty">Scanning events, 1,000 blocks at a time…</p>}
            {logs.error && <p className="empty">Couldn&apos;t read events: {(logs.error as Error).message}</p>}
            {logs.data && logs.data.items.length === 0 && !logs.isFetching && <p className="empty">No invoices yet. Create the first one above.</p>}
            {logs.data && logs.data.items.length > 0 && (
              <div className="table-wrap">
                <table className="data">
                  <thead>
                    <tr>
                      <th>Invoice</th>
                      <th>Payee wallet</th>
                      <th className="right">Amount</th>
                      <th>Status</th>
                      <th>Due</th>
                    </tr>
                  </thead>
                  <tbody>
                    {logs.data.items.map((l) => (
                      <InvoiceRow key={`${l.transactionHash}-${l.logIndex}`} invoiceId={l.args.invoiceId as Hex} guard={guard} chainId={appChain.id} />
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      )}
    </main>
  );
}

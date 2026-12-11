"use client";

import { payeeGuardAbi } from "@aevum-kit/aevum";
import { useState } from "react";
import { isAddress, type Address, type Hash } from "viem";
import { useAccount, useConfig, useReadContract } from "wagmi";
import { simulateContract, waitForTransactionReceipt, writeContract } from "wagmi/actions";
import { useNetwork } from "@/lib/network";
import { explain } from "@/lib/errors";
import { short } from "@/lib/order";

type Phase = "idle" | "working" | "done" | "error";

/**
 * Confirmation of Payee: register a payee (wallet + display name) in PayeeGuard's
 * on-chain registry, and look a name up before anyone pays it. The registry is the
 * source of truth — ERC-8004 is closed for this challenge, so the mapping lives here.
 */
export default function PayeesPage() {
  const { net } = useNetwork();
  const appChain = net.chain;
  const guard = net.payeeGuard;
  const config = useConfig();
  const { address, isConnected, chainId } = useAccount();
  const onChain = isConnected && chainId === appChain.id;

  const [wallet, setWallet] = useState("");
  const [name, setName] = useState("");
  const [phase, setPhase] = useState<Phase>("idle");
  const [error, setError] = useState<string | null>(null);
  const [txHash, setTxHash] = useState<Hash | null>(null);
  const [payeeId, setPayeeId] = useState<string | null>(null);

  const [lookupName, setLookupName] = useState("");
  const lookup = useReadContract({
    address: guard,
    abi: payeeGuardAbi,
    functionName: "resolvePayee",
    args: lookupName.trim() ? [lookupName.trim()] : undefined,
    chainId: appChain.id,
    query: { enabled: Boolean(guard) && lookupName.trim().length > 0 },
  });

  const walletOk = isAddress(wallet);
  const nameOk = name.trim().length > 0;
  const canRegister = onChain && Boolean(guard) && walletOk && nameOk && phase !== "working";

  async function onRegister() {
    if (!guard || !address) return;
    setError(null);
    setPhase("working");
    setTxHash(null);
    setPayeeId(null);
    try {
      const { request } = await simulateContract(config, {
        account: address,
        address: guard,
        abi: payeeGuardAbi,
        functionName: "registerPayee",
        args: [wallet as Address, name.trim()],
        chainId: appChain.id,
      });
      const hash = await writeContract(config, request);
      const receipt = await waitForTransactionReceipt(config, { hash, chainId: appChain.id });
      if (receipt.status !== "success") throw new Error("The transaction reverted on chain.");
      setTxHash(hash);
      setPhase("done");
    } catch (e) {
      setError(explain(e));
      setPhase("error");
    }
  }

  return (
    <main className="shell">
      <div className="page-head">
        <div>
          <p className="eyebrow">PayeeGuard · Confirmation of Payee</p>
          <h1>Payee registry</h1>
          <p className="lede">
            Register a payee&apos;s wallet and display name on-chain. Invoices can only name a registered, active payee — a name that
            doesn&apos;t resolve here can never be paid.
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
        <div className="row">
          <section className="card stack" aria-label="Register a payee" style={{ flex: "1 1 340px" }}>
            <h2>Register a payee</h2>
            <label className="field">
              <span>Wallet address</span>
              <input value={wallet} onChange={(e) => setWallet(e.target.value.trim())} placeholder="0x…" spellCheck={false} />
            </label>
            {wallet && !walletOk && <p className="fine">That doesn&apos;t look like an address.</p>}
            <label className="field">
              <span>Display name</span>
              <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Toko Jo" />
            </label>
            <p className="fine">Wallet and name must both be unique. A wallet change later is explicit and event-logged — never silent.</p>
            {error && (
              <div className="notice bad" role="alert">
                <strong>Registration didn&apos;t go through</strong>
                <span>{error}</span>
              </div>
            )}
            {phase === "done" && txHash && (
              <div className="notice good" role="status">
                <strong>Payee registered.</strong>
                <span className="mono">{txHash}</span>
              </div>
            )}
            <button type="button" className="btn big block" disabled={!canRegister} onClick={onRegister}>
              {!isConnected ? "Connect a wallet to register" : !onChain ? "Switch network to register" : phase === "working" ? "Check your wallet…" : "Register payee"}
            </button>
          </section>

          <section className="card stack" aria-label="Look up a payee" style={{ flex: "1 1 340px" }}>
            <h2>Look up a payee</h2>
            <label className="field">
              <span>Name</span>
              <input value={lookupName} onChange={(e) => setLookupName(e.target.value)} placeholder="Toko Jo" />
            </label>
            {lookupName.trim() && (
              <>
                {lookup.isLoading && <p className="empty">Looking up…</p>}
                {lookup.isError && (
                  <div className="notice bad" role="status">
                    <strong>No payee with that name.</strong>
                    <span>Do not pay an invoice that names it — the contract will refuse it.</span>
                  </div>
                )}
                {lookup.data && (
                  <div className="notice good" role="status">
                    <strong>Match: {short(lookup.data[1])}</strong>
                    <span>
                      payeeId {short(lookup.data[0])} · {lookup.data[2] ? "active" : "INACTIVE — do not pay"}
                    </span>
                  </div>
                )}
              </>
            )}
            <p className="fine">
              This is the Confirmation-of-Payee check: the name, the wallet and the active flag are read from the contract, not from the
              invoice text.
            </p>
          </section>
        </div>
      )}
    </main>
  );
}

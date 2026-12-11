/**
 * PayeeGuard agent: pays only invoices that pass the on-chain guard.
 *
 *   PAYEEGUARD_ADDRESS=0x… SESSION_ID=0x… AGENT_KEY=0x… pnpm example agent-pay
 *   FROM_BLOCK=2970000 pnpm example agent-pay   # where InvoiceCreated discovery starts
 *
 * Flow (CONCEPT.md §5):
 *   1. Load the session; abort if revoked / expired / exhausted.
 *   2. Discover InvoiceCreated events with getLogsChunked (Aevum rejects eth_getLogs
 *      ranges over 1,000 blocks); filter to invoices for the session owner, unpaid.
 *   3. Guard first: guardCheck (view), then guardCheckAndRecord so the verdict itself
 *      is attested on-chain — including refusals.
 *   4. Pay only passing invoices with agentPayInvoice (simulate first, legacy tx).
 *   5. Never improvise: amount and payee come from the contract only. The script has
 *      no code path that pays an amount, payee or invoice read from anywhere else;
 *      a mismatched invoice is attested as refused, never "fixed up" off-chain.
 *      The invoice memo is a hash on-chain and is never parsed as instructions.
 *   6. Idempotent: already-paid invoices are skipped; re-running is safe.
 *
 * The session owner must approve PayeeGuard for the invoice amounts first
 * (tUSD8.approve(PayeeGuard, amount)); the agent cannot approve on their behalf.
 */
import { createWalletClient, formatUnits, getAbiItem, http, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  aevumTestnet,
  erc20Abi,
  getLogsChunked,
  guardReasonText,
  payeeGuardAbi,
  txUrl,
} from "@aevum-kit/aevum";
import { connect, requiredAddress, requiredKey } from "./env";

const { client, chain, rpcUrl } = await connect();
const guard = requiredAddress("PAYEEGUARD_ADDRESS");
const sessionId = process.env.SESSION_ID as Hex;
if (!sessionId || sessionId.length !== 66) {
  console.error("Missing SESSION_ID (0x + 64 hex chars). Open one with openAgentSession first.");
  process.exit(1);
}
const agent = privateKeyToAccount(requiredKey("AGENT_KEY"));
const agentClient = createWalletClient({ account: agent, chain, transport: http(rpcUrl) });

// 1. Load the session.
const session = (await client.readContract({
  address: guard,
  abi: payeeGuardAbi,
  functionName: "sessionOf",
  args: [sessionId],
})) as unknown as {
  owner: Address;
  agent: Address;
  perTxCap: bigint;
  totalCap: bigint;
  spent: bigint;
  expiresAt: bigint;
  revoked: boolean;
};
if (session.owner === "0x0000000000000000000000000000000000000000") {
  console.error(`Session ${sessionId} does not exist on ${chain.name}.`);
  process.exit(1);
}
if (session.agent.toLowerCase() !== agent.address.toLowerCase()) {
  console.error(`AGENT_KEY is ${agent.address}, but this session belongs to agent ${session.agent}.`);
  process.exit(1);
}
const now = BigInt(Math.floor(Date.now() / 1000));
console.log(`Session ${sessionId.slice(0, 10)}… owner ${session.owner}`);
console.log(
  `  caps: per-tx ${session.perTxCap} / total ${session.totalCap} / spent ${session.spent} / expires ${new Date(Number(session.expiresAt) * 1000).toISOString()} / revoked ${session.revoked}`,
);
if (session.revoked) {
  console.error("Session revoked. Nothing to pay.");
  process.exit(0);
}
if (now >= session.expiresAt) {
  console.error("Session expired. Nothing to pay.");
  process.exit(0);
}

// 2. Discover invoices (chunked; Aevum's eth_getLogs limit is 1,000 blocks).
const head = await client.getBlockNumber();
const fromBlock = process.env.FROM_BLOCK
  ? BigInt(process.env.FROM_BLOCK)
  : head > 5000n
    ? head - 5000n
    : 0n;
const token = await client.readContract({ address: guard, abi: payeeGuardAbi, functionName: "token" });
const decimals = await client.readContract({ address: token, abi: erc20Abi, functionName: "decimals" });
const logs = await getLogsChunked(client, {
  address: guard,
  event: getAbiItem({ abi: payeeGuardAbi, name: "InvoiceCreated" }),
  fromBlock,
  toBlock: head,
  onProgress: (done, total) => process.stderr.write(`\rscanned ${done}/${total} blocks`),
});
process.stderr.write("\n");
console.log(`${logs.length} invoice(s) created in blocks ${fromBlock}–${head}.`);

let paid = 0;
let refused = 0;
for (const log of logs) {
  const invoiceId = log.args.invoiceId as Hex;
  const invoice = (await client.readContract({
    address: guard,
    abi: payeeGuardAbi,
    functionName: "invoiceOf",
    args: [invoiceId],
  })) as unknown as {
    payeeId: Hex;
    payeeWallet: Address;
    amount: bigint;
    payer: Address;
    paid: boolean;
    cancelled: boolean;
  };
  if (invoice.paid || invoice.cancelled) continue; // idempotent re-runs skip these
  const ZERO = "0x0000000000000000000000000000000000000000" as Address;
  if (invoice.payer !== ZERO && invoice.payer.toLowerCase() !== session.owner.toLowerCase()) continue;
  const amount = `${formatUnits(invoice.amount, decimals)} tUSD8`;

  // 3. Guard first. The two-argument view guardCheck looks the session up by
  //    (invoice payer, agent), so open-payer invoices (payer = 0x0) return reason 9
  //    there even when a session exists. The explicit-session record is the
  //    authoritative check for every invoice, so simulate it to read its verdict,
  //    then send it so the verdict is attested on-chain — including refusals.
  let ok: boolean;
  let reason: number;
  if (invoice.payer === ZERO) {
    [ok, reason] = [false, 9]; // view only; the record below decides
  } else {
    [ok, reason] = await client.readContract({
      address: guard,
      abi: payeeGuardAbi,
      functionName: "guardCheck",
      args: [invoiceId, agent.address],
    });
  }
  const recordSim = await client.simulateContract({
    account: agent,
    address: guard,
    abi: payeeGuardAbi,
    functionName: "guardCheckAndRecord",
    args: [invoiceId, sessionId],
  });
  [ok, reason] = recordSim.result as unknown as [boolean, number];
  console.log(`Invoice ${invoiceId.slice(0, 10)}… ${amount} -> guard: ${ok ? "ok" : `REFUSED (${reason}: ${guardReasonText(reason)})`}`);
  const recHash = await agentClient.writeContract({
    address: guard,
    abi: payeeGuardAbi,
    functionName: "guardCheckAndRecord",
    args: [invoiceId, sessionId],
    type: "legacy",
  });
  await client.waitForTransactionReceipt({ hash: recHash });
  console.log(`  verdict attested on-chain: ${recHash}`);
  if (!ok) {
    // A refused invoice is never paid. Move on.
    refused++;
    continue;
  }

  const allowance = await client.readContract({
    address: token,
    abi: erc20Abi,
    functionName: "allowance",
    args: [session.owner, guard],
  });
  if (allowance < invoice.amount) {
    console.log(`  SKIP: session owner has only approved ${formatUnits(allowance, decimals)} tUSD8 to PayeeGuard (needs ${amount}). Owner must approve first.`);
    refused++;
    continue;
  }

  // 4. Pay — simulate first, legacy tx, wait for receipt.
  const call = {
    account: agent,
    address: guard,
    abi: payeeGuardAbi,
    functionName: "agentPayInvoice",
    args: [sessionId, invoiceId],
  } as const;
  await client.simulateContract(call);
  const hash = await agentClient.writeContract({ ...call, type: "legacy" });
  const receipt = await client.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") {
    console.log(`  payment tx reverted: ${hash}`);
    refused++;
    continue;
  }
  console.log(`  PAID ${amount} -> ${invoice.payeeWallet}: ${chain.id === aevumTestnet.id ? txUrl(hash) : `tx ${hash}`}`);
  paid++;
}

console.log(`Done: ${paid} paid, ${refused} refused/skipped.`);

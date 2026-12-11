# PayeeGuard — demo rehearsal (3–5 min live walkthrough)

**Setup (before the call):** PayeeGuard deployed on Aevum testnet (address in the README),
web app running with `NEXT_PUBLIC_PAYEEGUARD_AEVUM` set, payer wallet funded with test tUSD8
(Discord faucet: 1 tQDAY + 5 tUSD8). All amounts below are test tokens only.

**The story in one line:** an agent may only pay a verified payee, the exact invoice amount,
once, inside a capped session — and every refusal is on-chain, not silent.

## Cast of the demo

| Role | Wallet (testnet) | Notes |
|---|---|---|
| Merchant / payee registrant | the deployer wallet | registers "Toko Jo", creates invoices |
| Payee wallet | the registered wallet for "Toko Jo" | receives the tUSD8 |
| Payer (accounts payable) | a second test wallet | opens the agent session, approves PayeeGuard |
| Agent | a third test wallet (the `agent-pay.ts` key) | only pays inside its session |

## Act 1 — Happy path (60 s)

1. **Payees page** — register payee "Toko Jo" with the payee wallet. Show the lookup:
   name "Toko Jo" resolves to the wallet, status **active**. (Confirmation of Payee.)
2. **Invoices page** — create invoice #1: payee "Toko Jo", **5.00 tUSD8**, due in 7 days,
   payer = the payer wallet. Point out the amount is frozen in the contract — the pay page
   shows it read-only; there is no amount field anywhere.
3. **Payer opens a session** (cast, or the agent script's prerequisites):
   `openAgentSession(agent, perTxCap=10 tUSD8, totalCap=100 tUSD8, expiresAt=+1 day)`.
   Payer approves PayeeGuard for 5 tUSD8 (`tUSD8.approve(PayeeGuard, 5e6)`).
4. **Run the agent** — `pnpm example agent-pay` (env: `PAYEEGUARD_ADDRESS`, `SESSION_ID`,
   `AGENT_KEY`). It discovers the invoice, runs `guardCheck` → ok, records the verdict,
   simulates, then pays. Show the **InvoicePaid** event and the explorer tx link.
   Verify on the Activity page: payee balance +5 tUSD8, contract balance 0, `isPaid` true.

**Fork run (10 Dec 2026, verified):** register tx
`0x76114006a3ce3bf8f519ae8b94498b3efdbe9456bf8acbaa9de091da532b15eb`;
invoice #1 `0x0f536131471e403cfe88d4036b288aa7efba6c7cc5e8b71c2c14800ec286a11f`;
session `0xed457edf75f7ff9485c64e5ed99e6c98fc28d4fc3fc769fffa73b50a735e383a`;
agent payment tx `0x9baa23b8197060669f56a98358164235f88aec48961980464d095f2807fb3214`.
The same flow was then run through the real agent script (`pnpm example agent-pay`):
it discovered 4 invoices, refused the over-cap one, and paid 5 tUSD8 —
tx `0x1f46d53a3fa242fbcfc679fbc28b7a873a30ac175295866f594075c3381acff0`.

## Act 2 — Over-cap refusal (60 s)

1. Create invoice #2: **50.00 tUSD8** for the same payee (over the 10 tUSD8 per-tx cap).
2. Run the agent again. It reads the guard: **REFUSED (5: over per-payment cap)**.
   It calls `guardCheckAndRecord` — the refusal itself lands on-chain as a
   `GuardChecked` + `AttestationRecorded` event — and pays **nothing**.
   If it tried anyway, the contract reverts with `GuardFailed(5)`.
3. Show the payee balance is unchanged and invoice #2 is still unpaid.

**Fork run (10 Dec 2026, verified):** invoice #2
`0xb89f4c0105f6cfb275caac3ad6214b0370a0fa943432652cc0ef59bd0b094b67`;
refusal attestation tx `0xda9553799e522727e47bed3b42807406a5826ef3de827afbcffb03602fb90dcd`;
`agentPayInvoice` reverts `GuardFailed(5)`.

## Act 3 — Revoke, then revert (60 s)

1. Create invoice #3: **5.00 tUSD8**.
2. Payer revokes the session: `revokeSession(sessionId)`. Show the `SessionRevoked` event.
3. Run the agent again: guard reads **REFUSED (8: session revoked)**; an `agentPayInvoice`
   attempt reverts with `GuardFailed(8)`. Invoice #3 stays unpaid.
4. **Human path still works:** pay invoice #3 as the payer — standard (`payInvoice`) or
   gasless (sign EIP-3009 on the pay page, the relayer submits `payInvoiceWithAuthorization`).
   The exact-amount, verified-payee, pay-once rules apply identically to humans.

**Fork run (10 Dec 2026, verified):** invoice #3
`0x6297548b9b67616c8a7a6e3d80553908257fefbe54fefca11ff65708e0d93df4`;
revoke tx `0xed6b73a860102d97ffa0a05be231c89fd158cb5e91d39e669178e4369ab54163`;
`agentPayInvoice` reverts `GuardFailed(8)`; `isPaid` stays false.

## Reproduce the fork run exactly

```bash
# terminal 1 — local copy of Aevum (real tUSD8, chain 440050)
make fork
# terminal 2
make deploy-payee-fork
make deal TO=<payer> AMOUNT=100
bash hidden_files/run/e2e-fork.sh   # in this workspace copy; prints every tx hash
```

The script uses anvil default accounts (public keys, local fork only) and exercises all
three acts against the real tUSD8: register → invoice → session → approve → agent pay →
over-cap refusal (reason 5) → revoke → post-revoke revert (reason 8), printing each tx hash.

## If something goes wrong live

- **"No PayeeGuard configured"** — `NEXT_PUBLIC_PAYEEGUARD_AEVUM` is unset in `web/.env.local`;
  set it to the deployed address and restart `pnpm dev`.
- **Guard reason 9 (no session)** — the invoice's payer has no session for this agent; open one
  with `openAgentSession` first. Open-payer invoices (`payer = 0x0`) always return 9 on the
  two-argument `guardCheck`; the agent script uses the explicit-session record instead.
- **Relayer "out of gas"** — the relayer wallet needs tQDAY; fall back to Standard mode.
- **RPC slow** — Aevum's public RPC occasionally times out on a single call (seen 10 Dec);
  retry; the fork run is the offline fallback for the demo.

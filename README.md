# PayeeGuard — Verified payee. Exact amount. Guarded agent. One invoice, paid once.

**Aevum Builder Challenge #1 (DoraHacks / QDay)** · Solo: Richard (jeonja12) ·
Deadline: **Fri 11 Dec 2026, 15:00 WIB** · [DoraHacks](https://dorahacks.io/hackathon/qday/detail)

An invoice-payment app on the **QDay Aevum testnet (chain 44005)** in **tUSD8** where no
payment can go to an unverified payee, for the wrong amount, twice, or through an
unguarded agent — because all four checks live in the contract, not in the UI.

- **Tracks:** Invoice Payments (primary) + Confirmation of Payee (primary) + Native AI Assistants (secondary, via the guarded agent session).
- **Non-custodial:** funds move payer → payee in the same call; the contract never holds a balance.
- **No amount parameter:** every payment path reads the amount from the invoice frozen at creation. The starter kit's `Checkout` warns anyone can pay any order with any amount — PayeeGuard closes that hole.

> Based on the [Aevum Starter Kit](https://github.com/qday-io/aevum-starter-kit) (MIT, © 2026 PQA Labs).
> The kit's original README is preserved at `docs/kit-readme.md`; its `Checkout` example app is
> still in this repo. PayeeGuard is the submission: `contracts/src/PayeeGuard.sol`,
> `examples/src/agent-pay.ts`, and the web pages under `web/src/app/{payees,invoices,pay,activity}`.

## The problem

1. **Payee fraud / misdirection.** An invoice arrives with a plausible name but an attacker's
   (or typo'd) wallet. Ethereum-style rails have no "confirmation of payee" step: the payer signs,
   the money is gone. QDay's ERC-8004 identity registry is still in internal testing and closed
   for this challenge, so the name → address mapping lives in our own contract.
2. **Unguarded agent payments.** Giving an AI agent a wallet key to "just pay the invoices" gives
   it unlimited, irrevocable spending power: wrong amounts, double-pays, prompt-injected payees,
   runaway loops.

PayeeGuard solves both: invoices can only name **registered, verified payees**, can only be paid
for their **exact amount, exactly once**, and an agent can only pay inside a **capped, expiring,
instantly revocable session** — with every guard decision (including refusals) attested on-chain.

## The one end-to-end flow

```
registerPayee ──▶ createInvoice ──▶ openAgentSession ──▶ guardCheckAndRecord ──▶ agentPayInvoice
 (merchant)        (merchant)          (payer)              (agent, on-chain)        (agent)
      │                │                    │                     │                       │
      └─ name ↔ wallet └─ amount frozen    └─ per-tx + total    └─ verdict +          └─ tUSD8 payer → payee
         registry          in contract        cap + expiry          attestation            (exact amount, pay-once)
```

1. **Register payee** (`registerPayee`) — wallet + display name in the on-chain registry.
2. **Create invoice** (`createInvoice`) — bound to that `payeeId`; amount, due date, memo hash frozen.
3. **Open a guarded agent session** (`openAgentSession`) — named agent, per-payment cap, total cap, expiry.
4. **Agent checks, then pays** — `guardCheck` (view) then `guardCheckAndRecord` (attested verdict);
   only passing invoices are paid with `agentPayInvoice`. A human can pay the same invoice
   directly (`payInvoice`) or gasless (`payInvoiceWithAuthorization`, EIP-3009 + relayer).
5. **Receipt + attestation** — `InvoicePaid` is the receipt; `AttestationRecorded` anchors the verdict.
6. **Revoke at any time** (`revokeSession`) — the very next agent payment attempt reverts.

## Architecture

```
                        ┌─────────────────────────────┐
                        │  PayeeGuard.sol (0.8.24)    │
                        │  tUSD8 0x4565…3483 (6 dec)  │
                        │  EVM Shanghai only          │
                        │  ┌──────────┬─────────────┐  │
                        │  │ registry │ invoices    │  │
                        │  │ payees   │ + sessions  │  │
                        │  ├──────────┴─────────────┤  │
                        │  │ guardCheck /            │  │
                        │  │ guardCheckAndRecord     │  │
                        │  │ pay / payWithAuth /     │  │
                        │  │ agentPay (no amount!)   │  │
                        │  └─────────────────────────┘  │
                        └──────┬──────────────┬───────┘
                               │              │
              agent-pay.ts (viem,            │  web (Next.js)
              legacy txs, simulate-first,    │  /payees /invoices
              chunked logs, guard first)     │  /pay/[id] /activity
                               │              │  + relayer (EIP-3009)
                               └──────────────┘
                        Aevum testnet · chain 44005
                        RPC https://rpc-test.qday.info
                        Explorer https://explorer-test.qday.info
```

### Contract functions

| Function | Who | Enforces |
|---|---|---|
| `registerPayee(wallet, name)` → `payeeId` | anyone | Wallet/name unique; `payeeId = keccak256(wallet, nameHash)` |
| `updatePayeeWallet` / `deactivatePayee` | payee registrant only | Explicit, event-logged rotation; silent swaps are the fraud we prevent |
| `resolvePayee(name)` / `verifyPayee(id, wallet)` | anyone (view) | Confirmation-of-Payee lookup before anyone signs |
| `createInvoice(payeeId, amount, dueAt, memoHash, payer)` → `invoiceId` | payee registrant | Payee must exist and be active; amount frozen here |
| `cancelInvoice` | invoice creator, unpaid only | Cancelled invoices fail every payment path |
| `openAgentSession(agent, perTxCap, totalCap, expiresAt)` → `sessionId` | payer | Caps > 0, expiry in future |
| `revokeSession` | session owner | Instant, irreversible for that session |
| `guardCheck(invoiceId, agent)` → `(ok, reason)` | anyone (view) | Uses the latest session for (invoice payer, agent) |
| `guardCheckAndRecord(invoiceId, sessionId)` → `(ok, reason)` | anyone | Same check + on-chain attestation of the verdict |
| `payInvoice(invoiceId)` | human payer | Exact invoice amount, pay-once |
| `payInvoiceWithAuthorization(...)` | relayer, payer-signed | Gasless EIP-3009; nonce bound to the invoice |
| `agentPayInvoice(sessionId, invoiceId)` | the session's agent only | Full guard internally; reverts with the reason code |

### Guard reason codes

| Code | Meaning |
|---|---|
| 0 | ok — every check passed |
| 1 | payee inactive |
| 2 | payee wallet mismatch (registered wallet changed after the invoice was created) |
| 3 | invoice already paid |
| 4 | invoice cancelled |
| 5 | over per-payment cap |
| 6 | over session total cap |
| 7 | session expired |
| 8 | session revoked |
| 9 | no session for this payer + agent |

### Invariants (proven by Foundry tests)

1. An invoice is paid **at most once**, across all three payment paths combined.
2. The amount transferred **always equals** the invoice amount — no caller-supplied amount exists.
3. Payment only ever goes to the wallet currently registered for the invoice's `payeeId`, only while active.
4. An agent payment succeeds only inside a live session: `amount ≤ perTxCap`, `spent + amount ≤ totalCap`, `block.timestamp < expiresAt`, not revoked, `msg.sender == session.agent`.
5. Revocation/expiry takes effect on the very next call (no cached permissions).
6. The contract's tUSD8 balance is zero before and after every payment (non-custodial).

Two deliberate design notes (also in the code): `guardCheckAndRecord` takes an explicit `sessionId`
(an agent can hold several sessions); wallet rotation keeps the same `payeeId`, so invoices created
before a rotation fail the guard with reason 2 until the merchant cancels and reissues.

## Deployments

| Network | PayeeGuard | Explorer |
|---|---|---|
| Aevum testnet (44005) | `0xB3c9F1d90B122239270a1bfF0D52A9251dD7FD7D` | https://explorer-test.qday.info/address/0xB3c9F1d90B122239270a1bfF0D52A9251dD7FD7D |
| Local fork (440050) | `0x8e07f633fd7c3ad73e0a521b9552f460d79f76a7` | — (local) |

- Testnet deploy tx: `0xd0af011a9db9e8cefdcafd12611bcc174e2cb4992168d13d1d54c3040c6df2dd` (block 5344460, gas 2,102,252, deployer `0x499A5209c0D2d5F29601DB169bff5259BA20cc72`, funded by the QDay Discord faucet: 1 tQDAY + 5 tUSD8)
- Testnet E2E (10 Dec 2026, live Aevum): payee "Toko Jo" registered — tx `0x08933469139948b8ceb5833ab88c5a749a94b36e673a34fc9a1cc8f0f3e532b0` (payeeId `0x22a2e9dc2345c50a3570a0a2d208fc1dc96e0556b9171716901fda5709296bd6`); invoice #1, 1 tUSD8 — tx `0xda241c5d06d39b74a0beb0e9901b4d090eef1982720e64490a8eb804d82a19dd` (invoiceId `0x2ee1fea91785b51f2638aa3e6f7f44d1f6dce7831107cee2b7f958a6badbe240`); agent session opened — tx `0xdf59ed4a30d1776bc515c579429d357924eb359e042c7dd9befb2a88fbc7ebb9` (sessionId `0x0b8bc6c754ed3bb8f25b1a7483bcaffe63e7d072fdf9b6f5d90c0409f0ee809d`, per-tx cap 2 tUSD8, total cap 3 tUSD8); agent paid invoice #1 — tx `0xbdc90aeceff077f88539706b6bee106f5b0b7e0e3f49e0bae56a3650948e600a` (block 5344577, payee +1 tUSD8, payer 5 → 4 tUSD8, contract balance 0, `isPaid` true, session spent 1 tUSD8); over-cap invoice #2, 3 tUSD8 — tx `0x4ab6d4bab0a5e0fe6cd98407befef35902c528b7ad7a3898e4b9b15b0efac6fe`, guardCheck returned (false, reason 5), refusal attested tx `0xc208c577406d4e2806de3a00a4b0a9076327b5446d2fe3515798cbf732e2d2a1`, agentPay reverted `GuardFailed(5)`, invoice #2 unpaid. Remaining after E2E: payer 0.996916357 tQDAY, 4 tUSD8.
- Fork deploy tx: `0x76aedef67c48d7e4e4cfc5a5a465fcc606bd17295de7f52e013ee9915a4e84f2`
- Fork E2E (10 Dec 2026, local fork): agent paid invoice #1, 5 tUSD8 —
  tx `0x9baa23b8197060669f56a98358164235f88aec48961980464d095f2807fb3214`; over-cap refusal
  attested tx `0xda9553799e522727e47bed3b42807406a5826ef3de827afbcffb03602fb90dcd`;
  revoke tx `0xed6b73a860102d97ffa0a05be231c89fd158cb5e91d39e669178e4369ab54163`.
- Agent script live run on the same fork (`pnpm example agent-pay`, 10 Dec 2026): discovered
  4 invoices, refused the 50 tUSD8 over-cap invoice with reason 5 (attestation tx
  `0x44be8b7f3c721dc7d433adbd41525ae4b77ffee0259bf2a87e04d7bb44d5d6bc`), paid 5 tUSD8
  (tx `0x1f46d53a3fa242fbcfc679fbc28b7a873a30ac175295866f594075c3381acff0`), and correctly
  skipped the last invoice when the owner's allowance was exhausted (it logs the exact
  shortfall instead of failing silently).
- **Explorer contract verification is not working on Aevum** (kit docs + other builders confirm
  `forge verify-contract` fails). Verification route: this public source + the addresses above +
  the exact commit below.

**Exact commit:** base kit `e87bcff10fbaffcc920df658b2fdf79b4586b277` (Aevum Starter Kit) +
PayeeGuard files added in this fork (see `git status` / the submission repo commit at submit time).

## Reproduce it (fork-first)

```bash
git clone --recursive <this repo>
cd <repo>
make install          # Solidity libs + JS packages (pnpm)
make check            # build (Shanghai opcode check) + unit tests + fork tests + typecheck

# Local end-to-end, against a copy of Aevum with the real tUSD8 (nothing leaves your machine):
make fork             # terminal 1: Aevum copy on 127.0.0.1:8555 (chain 440050)
make deploy-payee-fork            # terminal 2: deploys PayeeGuard to the fork
make deal TO=<your wallet>        # 100 tUSD8 + 10 tQDAY, on the fork only
# then run the agent flow — see DEMO.md for the exact commands and expected results
```

### Tests

```bash
cd contracts && forge test --match-contract PayeeGuardTest   # 18/18 unit + fuzz
make test-fork                                                # 7/7 against real tUSD8 (4 PayeeGuard + 3 Checkout)
```

### Agent script

```bash
cp examples/.env.example examples/.env   # fill PAYEEGUARD_ADDRESS, SESSION_ID, AGENT_KEY
pnpm example agent-pay                   # guard-first, simulate-first, legacy txs
```

### Web app

```bash
cp web/.env.example web/.env.local      # NEXT_PUBLIC_NETWORKS, NEXT_PUBLIC_PAYEEGUARD_AEVUM/FORK
pnpm dev                                 # http://localhost:3000 — /payees /invoices /pay/[id] /activity
```

### Testnet deploy

```bash
cast wallet import aevum-deployer --interactive   # TEST wallet only; fund it from the Discord faucet
make deploy-payee-aevum ACCOUNT=aevum-deployer    # --legacy, Shanghai
```

## Known limits

- **Explorer verification broken** (see above) — addresses + exact commit are the verification route.
- **Shanghai only** — Cancun bytecode deploys then reverts; `evm_version` is pinned to `shanghai`.
- **`eth_getLogs` ≤ 1,000 blocks** — all event reads use the kit's `getLogsChunked`.
- **No WebSocket RPC** — poll over HTTPS; scripts send legacy (type 0) transactions.
- **ERC-8004 closed for this challenge** — the payee registry is self-asserted in v1; the mainnet
  version should anchor to ERC-8004 / QDay identity when it opens.
- **Faucet:** Discord faucet gives 1 tQDAY + 5 tUSD8 once per Discord account/address; the web
  faucet requires an Ethereum mainnet balance. Develop on the fork; budget testnet funds.
- **Relayer limits live in memory** — fine for `next start` on one server; move to a shared store
  (Redis) before relying on them serverless.

## Demo

See [DEMO.md](DEMO.md) — happy path, over-cap refusal, post-revoke revert, with exact commands.
Top 5 present a 3–5 minute LIVE walkthrough on a video call.

## How this differs

- **vs RelayPay** (batch pay, CSV, scheduled batches, RelayDrops escrow): PayeeGuard's core unit is a
  single invoice bound to a verified payee; amount is frozen in the invoice; refusals are attested
  on-chain, not silent; no escrow, no custody, no batches.
- **vs Lamplight Escrow** (agent holds funds until work is judged complete): PayeeGuard never holds
  funds and needs no completion oracle — the trust question is deterministic ("right payee, right
  amount, within my agent's mandate?"), answered on-chain.

## License

MIT. Starter-kit code © 2026 PQA Labs (MIT) — see `LICENSE` and `NOTICE.md`.

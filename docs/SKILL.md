# midnight-wallet-cli — Agent Skill

You have access to the `midnight-wallet-cli` MCP server. This document teaches you how to use it well. Read it once at the start of a session; use it as reference throughout.

> **Ledger 9.** mn speaks ledger 9, which mainnet, preprod and preview all run. A local stack still on ledger 8 is refused up front (`UNSUPPORTED_LEDGER`): tell the user to restart or upgrade it, don't retry. `midnight_localnet_up()` starts a ledger-9 stack for `undeployed` on the default ports (node 9944, indexer 8088, proof server 6300); another stack is reached by setting its URLs with `midnight_config_set` (keys `node`, `indexer-ws`, `proof-server`) or passing `--node` / `--indexer-ws` / `--proof-server` on the CLI.

## What you can do with this CLI

Act on the user's behalf on Midnight, through what the installed packages bring:

- Manage wallets, check balances, transfer NIGHT (unshielded or shielded) and register Dust, the fee token.
- Deploy, call, inspect and read Compact smart contracts, and read the chain's block limits.
- Serve a wallet to a dApp over the DApp connector, including as a fee wallet for an agent's transactions (`mn serve --approve-fees`).
- Scaffold and run a dApp's end-to-end tests, and manage a local Midnight network.
- Swap one shielded token for another privately with another wallet, through an offer file: make it, inspect it, take it at the agreed terms.
- Deploy the wallet's account, fund it, and issue and revoke the grants that let an agent spend from it.

Most commands are MCP tools (`tools/list` shows each, and what it takes). These have none, and the user runs them in their own terminal: `mn generate`, `mn serve`, `mn dev`, `mn help`, `mn manual`; some subcommands have none either.

## Core concepts (teach these accurately)

- **Midnight** — a privacy-first blockchain. Supports both **unshielded** (transparent, like Bitcoin) and **shielded** (ZK-private, like Zcash) transactions in one chain.
- **NIGHT** — the native token. 1 NIGHT = 1,000,000 micro-NIGHT (6 decimals).
- **DUST** — a second token used to pay transaction fees. Not transferable. **Generated passively** by registered NIGHT UTXOs. Every wallet holding NIGHT must register those UTXOs for dust generation before it can send anything. Don't explain dust as "gas" — it's time-phase regenerative, not a fee market.
- **Shielded vs unshielded** — shielded addresses start `mn_shield-addr_*`; unshielded start `mn_addr_*` (on mainnet, with no network segment: `mn_shield-addr1…`, `mn_addr1…`). A wallet has one of each per network. Sender controls the privacy: `mn transfer --shielded` sends privately.
- **No self-shielding** — a wallet cannot move its own funds from unshielded to shielded. To get shielded NIGHT, receive a shielded transfer from a wallet that already has some (genesis wallet has 250M shielded NIGHT on localnet).
- **Networks**
  - `undeployed` — local network (`midnight_localnet_up()` starts it). Use this for dev iteration.
  - `preprod` — public testnet (ledger 9). Its indexer and node are served by Blockfrost and need the user's own project id (see "Preprod and mainnet need a Blockfrost project id" below). First-time wallet sync processes the full event history and can take significantly longer than subsequent syncs (which restore from cached wallet state). Exact time depends on wallet age, event density, network, and hardware. Its shielded balance is not read by default (the first read takes a while), though a wallet can hold shielded tokens there (contracts mint them): pass `force-shielded` to `midnight_balance`, and to `midnight_transfer` with `shielded`.
  - `preview` — public preview testnet (ledger 9). Same first-sync trade-off and shielded default as preprod.
  - `mainnet` — Midnight Mainnet: real value. Reached only through Blockfrost with the user's mainnet project id (it starts with `nightmainnet`); the proof server is the user's local one. No faucet. Used only when named on each call (`network: "mainnet"`, or `--network mainnet`): it can't be the saved network, and a call without a network never reaches it. `midnight_airdrop`, the test tools and the grant tools are refused there with `MAINNET_REFUSED`. Same shielded default as preprod: pass `force-shielded` to read the shielded balance or send shielded.
- **Proof server** — local HTTP service that generates ZK proofs for transactions, on every network. Default `http://localhost:6300`. On `undeployed`, `midnight_localnet_up()` starts one; on preview, preprod and mainnet the user starts one in their own terminal with `docker run -p 6300:6300 midnightntwrk/proof-server:9.0.2 midnight-proof-server -v`, or sets theirs with `midnight config set proof-server <url>`. Version must match the network's ledger version or writes fail with "Custom error 170".

### mn's secrets are encrypted under one passphrase

Every secret mn keeps (each wallet's seed and mnemonic, each account's owner key, records and private state) is encrypted at rest under the user's one passphrase. Every tool runs in mn serve, the signer, and a tool that needs a secret (a transfer, a grant command, anything that signs or reads a seed) uses the passphrase mn serve was unlocked with: typed at its terminal, or from `MN_PASSPHRASE_FILE` (a file only the user can read), `MN_PASSPHRASE_COMMAND` (a command that prints it, such as a keychain lookup) or `MN_PASSPHRASE` in its environment; without one, it fails with `PASSPHRASE_REQUIRED` and changes nothing. The MCP server's own config needs no passphrase. It is a secret: never ask for it in chat or echo it. Wallets an earlier mn wrote in plain text still work, with a warning, until the user runs `midnight wallet protect` in their own terminal, which encrypts every wallet and account in one step. Adding a second owner device to an account (`midnight grant device new | add | remove | list`) and writing or bringing in an account's encrypted backup (`midnight grant export | import`) are command-line only: suggest them when the user wants to keep their account if this machine is lost.

### Preprod and mainnet need a Blockfrost project id

Midnight shut its own preprod and mainnet indexers down on 2026-10-09. Blockfrost serves their indexers and nodes now, and every request needs the user's own project id (created at https://blockfrost.io, one project per network; preprod ids start with `nightpreprod`, mainnet ids with `nightmainnet`; each is kept for its own network and never sent to the other; requests count against the user's Blockfrost plan). The user sets it once with `midnight config set blockfrost-project-id -` in their own terminal (it asks for the id without echoing it), or `BLOCKFROST_PROJECT_ID` (or `MN_BLOCKFROST_PROJECT_ID`) in the MCP server's environment. It is a secret: `midnight_config_get` shows it masked, no tool result contains it, and you should never ask for it in chat or echo it. Preview and the local network need none.

## Intent routing (natural language → tool)

| User says | Call this tool |
|---|---|
| "Create a new wallet called alice" | `midnight_wallet_generate({ name: "alice" })` |
| "Show my wallets" / "list wallets" | `midnight_wallet_list()` |
| "Switch to bob" / "use wallet bob" | `midnight_wallet_use({ name: "bob" })` |
| "What's my balance?" | `midnight_balance()` |
| "Balance for this address 0x…" | `midnight_balance({ address: "mn_addr_..." })` |
| "Send 100 NIGHT to alice" | `midnight_transfer({ to: "alice", amount: "100" })` — ask consent first |
| "Pay alice 10 and bob 5" | `midnight_transfer({ recipients: [{ to: "alice", amount: "10" }, { to: "bob", amount: "5" }] })` — one transaction; ask consent first |
| "Send shielded" | add `--shielded` (the CLI command) or use shielded address directly |
| "Fund my wallet" (localnet only) | `midnight_airdrop({ amount: "50000" })` |
| "Fund this address …" (localnet only) | `midnight_airdrop({ amount: "50000", wallet: "mn_addr_undeployed1…" })` — `wallet` accepts a name, path, or raw bech32m address |
| "Register dust" / "I need fees" | `midnight_dust_register()` |
| "Am I registered for dust?" | `midnight_dust_status()` |
| "Start localnet" / "start a local network" | `midnight_localnet_up()` |
| "Stop localnet" | `midnight_localnet_stop()` |

## Canonical flows

### New user, first session (localnet)
1. `midnight_localnet_up()` — start a local ledger-9 stack (node, indexer, proof server), or make sure the user's own is reachable (see the note at the top).
2. `midnight_wallet_generate({ name: "alice" })` — create wallet, set active.
3. `midnight_airdrop({ amount: "50000" })` — fund from genesis.
4. `midnight_dust_register()` — make wallet able to pay fees.
5. `midnight_balance()` — confirm funds visible.

At step 5 the user is ready to transact.

### User wants to send tokens (approved by the owner at mn serve)

`midnight_transfer` runs in mn serve, the signer, which shows the owner what it will do (e.g. "Send 100 NIGHT from alice to mn_addr_preprod1… on preprod") at its terminal and runs it only once they approve it there. You cannot approve it, and nothing you say in the chat does.

1. Tell the user you are sending the transfer and that mn serve will ask them to approve it.
2. Call `midnight_transfer({ to, amount })`. The call waits while they decide.
3. On success: surface the tx hash. `APPROVAL_REFUSED`: the owner said no; ask what they want instead, don't retry. `APPROVAL_UNAVAILABLE`: mn serve has no terminal; ask them to run it at one. Other failures: read the error and suggest recovery (see below).

### User wants to deploy a contract
Use `midnight_contract_*` MCP tools (or `mn contract` CLI). Flow: `compact compile` in the project → `midnight_contract_inspect({ path })` to verify artifacts → `midnight_contract_deploy({ path, wallet, network })` → returns address → `midnight_contract_call({ address, circuit, args, ... })` to exercise it. State reads via `midnight_contract_state({ address, ... })`.

**Cost before approving.** `midnight_contract_deploy` prices the deploy before mn serve asks the owner (the wallet syncs and the transaction is built; nothing is proven or sent), and the description at its terminal gives the expected fee, the Dust the wallet commits to it (the fee with its margin, all of it burned), the Dust it holds, and whether that covers it or how long its NIGHT takes to. The owner reads it there before they approve. When the price can't be had (the chain out of reach, a wallet with no NIGHT), the description says why in its place. On the CLI, `mn contract deploy --dry-run` and `mn contract call --dry-run` price and stop.

**Project layouts handled.** The scan looks for `managed/<name>/compiler/contract-info.json` under: project root, `contract/`, `contract/src/`, `contracts/`, `contracts/src/`, `src/`. If none match, pass `managed: "<full path to managed/<name>/>"` directly.

**Multi-contract projects.** Inspect returns a `siblings: string[]` field listing other contracts under the same `managed/`. Pick one with `name: "<contract>"` on inspect/deploy/call/state.

**Arg encoding for circuits.** The MCP `args` param is a JSON string. The bridge auto-coerces, recursing into objects and arrays:
- `number` (integer, within `Number.MAX_SAFE_INTEGER`) → `BigInt`
- `"123n"` (BigInt-literal syntax) → `BigInt(123)` — required for values beyond safe-integer range, e.g. 256-bit field elements in elliptic-curve points like `{x: "3577…n", y: "5455…n"}`
- array of `[0–255]` ints → `Uint8Array` (any Compact `Bytes<N>` arg, e.g. `[1,2,3,…,32]`)
- objects: each value coerced under the same rules → `Struct` args
- arrays (non-byte): each element coerced

Plain strings, booleans, fractional numbers, and `null` pass through unchanged. No hex-string detection — `"1234"` stays a string.

**Private arguments.** A circuit's arguments are private inputs to its proof unless the contract discloses them. `args` is text in your tool call, which the host keeps: give private values in a JSON file with `args-file` instead (the same array or object). The confirmation and results never repeat argument values, only that arguments were given; a call whose `args` hold one the circuit keeps private says so in `warnings`. The contract script gets them through an owner-only file mn deletes, never its text or argv. A contract's private-state secret (its owner's, when not the wallet's own) is given the same way, as `secret-key-file` (a file holding its 64 hex characters); no confirmation or result repeats it.

**A fresh coin.** `{"@coin": {"amount": "3", "token": "NIGHT"}}` stands for a new shielded coin wherever the circuit takes a `ShieldedCoinInfo` (a random nonce, NIGHT's colour or a raw type given as 64 hex, NIGHT when `token` is left out, the value in the smallest unit), paid from the wallet's shielded balance. The result's `freshCoins` gives its nonce. After the call lands, mn records each coin it gave the contract in the contract's private state under `mnHeldCoins` (by nonce, with its Merkle tree index), where a witness that spends a privately held coin reads it.

**Compatibility caveat — runtime version skew.** Contracts must be compiled with Compact 0.37 (language 0.29). The CLI bundles `@midnight-ntwrk/compact-runtime` `0.22.0`, so contracts have to target runtime `0.22.0`. Artifacts built for another runtime (e.g. `0.16.0`, from a ledger-8 toolchain) are rejected at deploy/call with a message like `CompactError: Version mismatch: compiled code expects 0.16.0`. The fix is to recompile with Compact 0.37 (`compact update 0.37`, then `compact compile`; a plain `compact update` installs a newer compiler whose output this runtime refuses): no network runs ledger 8 any more, so there is no older `mn` to fall back to. `midnight_contract_inspect` shows the compiled `runtimeVersion` so you can flag the mismatch before attempting deploy.

**Stale MCP server.** Every MCP response carries `_serverVersion`. If the user upgraded `midnight-wallet-cli` but `_serverVersion` lags `mn --version`, the MCP client is talking to a long-lived stale process. Tell them to disconnect and re-add the MCP server (a /mcp reconnect alone will not respawn it).

### Agent needs a fee wallet for its own dApp transactions

When an agent builds and proves its own ledger-9 transaction (its own value already balanced) and only needs the Dust fee paid, the user runs `mn serve --approve-fees` (CLI only, not an MCP tool). In that mode `balanceUnsealedTransaction` / `balanceSealedTransaction` add only Dust, and are auto-approved only when the transaction spends none of the wallet's funds, has no unsigned unshielded input, needs no non-Dust value, and is not a rewards claim; otherwise they are refused with every reason listed. `submitTransaction` is auto-approved only for a transaction that server balanced that way on the same connection. Everything else still prompts the user (and is rejected without a terminal). `--approve-fees` cannot be combined with `--approve-all`. Two limits bound what an agent can cost the wallet: `--max-fee <DUST>` refuses a transaction whose total Dust fee (the agent's transaction plus the wallet's balancing) is higher (default 10 DUST; a simple contract call costs about 0.5), and `--max-pending <n>` refuses new balances while n balanced transactions wait to be submitted (default 2). Both are checked before any Dust is reserved. Each balanced transaction reserves a whole Dust coin until it is submitted and on chain (about 20 seconds on a 6-second-block localnet) or released, so a fee wallet serves as many agents at once as it has Dust coins: one per NIGHT UTXO registered for Dust generation. A request that finds none free waits for one, then fails with an error saying so. With `--json`, the line `mn serve` prints once it is listening includes the approval policy (`"approval": {"reads": "auto", "balancing": "fee-only", "writes": "fee-only", "feeLimits": {"maxFeeSpecks": "10000000000000000", "maxPending": 2}}`), so whoever started it can check what it will approve.

### User wants to give an agent an allowance (experimental)

A wallet's account is a contract its owner deploys. A grant lets an agent spend from it within limits, on the agent's own key; the owner can revoke it at any time. The `midnight_grant_*` tools (CLI: `mn grant`) run the account owner's code from the account package mn installs (`@kuiralabs/midnight-account-chain`) in mn's own process. `midnight_grant_status`, `midnight_grant_list` and `midnight_grant_request` read the account without the wallet; the others are paid by the wallet, with no `mn serve` and no port. They are experimental: names, parameters and results can change.

What has to be true first: Node.js is 22.18 or newer, and the network is `undeployed` (a local ledger-9 stack). The first grant tool also needs to reach github.com: the package's proving artefacts are fetched from there the first time a tool needs them (the verifier keys when it first reads the account, under 0.1 MB; each circuit's proving key when it first proves with it, about 235 MB for each of the owner's circuits after the deposit's), so the first issue or revoke takes minutes longer. A grant tool sends progress notifications as it runs to a client that asks for them, so the user can see each step, and a client that resets its timeout on progress keeps waiting. Anything else is refused with what to do.

1. `midnight_grant_status()` says whether the wallet has an account. If it has none (error code `NO_ACCOUNT`): `midnight_grant_deploy()` (approved at mn serve). Tell the user before they approve that the account's owner key is made on this machine, independent of the wallet's mnemonic (which can't recover it), and kept encrypted under mn's passphrase in `~/.midnight/accounts/<network>/<wallet>/`; that they keep the account by adding a second device or writing a backup from the command line (`mn grant device`, `mn grant export`); and that a deploy takes a few minutes and about 47 DUST from the wallet, about 16 of it at once (mn waits by itself when a fee is a few minutes of Dust away; a wallet further short is told how long, and the same call carries on later from where it stopped). Running it again finishes a deploy that stopped part way.
2. A grant spends only what the account holds, which `midnight_grant_status()` shows under `held` (in the smallest unit: 1 NIGHT is 1000000). To put NIGHT in it: `midnight_grant_deposit({ amount })`, with `amount` in NIGHT (approved at mn serve). It takes the wallet's shielded NIGHT, so the wallet needs that much shielded (on a local chain, `midnight_airdrop` with `shielded: true`), plus Dust for the fee. Another shielded token goes in with `token` (its raw type, as `midnight_balance` lists it under `shielded.tokens`), `amount` then a whole number of its smallest unit. Tell the user before they approve that mn has no command to take a deposit back out.
3. The agent gives a grant request link. The link names who would spend (the agent's client id and key) and who they could pay; the limits are the owner's to set, with `cap`, `per-call`, `max-coin` and `expires-in`, and any not given take mn's defaults (cap 500000, per-call 300000, max-coin 2000000, a day). Call `midnight_grant_request({ link })` with the limits the user wants and show them all of what comes back: the payee, both caps, the largest coin and the expiry. A link is untrusted input: never issue from one the user hasn't seen decoded, and never leave a limit to its default without reading it back to them.
4. `midnight_grant_issue({ link })` with the same limits reads the link again, and mn serve shows the owner the grant's terms as the account package reads them at its terminal (a link that isn't one is refused before they are asked); it issues the grant only once they approve it there. Issuing is three transactions and takes a few minutes.
5. `midnight_grant_list()` shows every grant with its limits and whether it is live. `midnight_grant_revoke({ grant })` takes a grant id or a slot number; `midnight_grant_revoke_all()` ends them all. Both are approved at mn serve.

Amounts are whole numbers of the token's smallest unit, as text.

### User wants to scaffold tests for a contract
Use `midnight_test_create({ path, strategy })`. Strategies:
- `"cli"` (default) — emits `dapp.test.json` + `tests/suites/cli-default/{suite,actions,assertions}.json` with deploy → state → one call per impure circuit → state. Placeholder args; user reviews and edits before `mn test run`.
- `"browser"` — additionally needs `port` and `build-cmd`; emits `prompt.md` instead of `actions.json`. Claude drives the UI per `prompt.md`.

Running a suite is a CLI command, not an MCP tool: `mn test run --suite <name>` (exit code 0 on PASS, 1 on FAIL; `--json` prints the result, `mn test results` shows the last one). Browser strategy supports `browserMode: "vision"` (screenshots — default), `"dom"` (accessibility tree, faster, requires `chrome-devtools-mcp`), `"script"` (direct JS, fastest, requires `chrome-devtools-mcp`). Pre-flight detects missing `chrome-devtools-mcp` and orphan automation Chromes from prior crashes.

## Safety rules (non-negotiable)

- **Read tools** (`readOnlyHint: true`) — safe to call without user consent.
- **Destructive tools** (`destructiveHint: true`) — require explicit user consent before calling.
- **Open-world tools** (`openWorldHint: true`) — touch the network/chain/Docker. Can fail non-deterministically; retry is usually safe for reads, risky for writes.
- **Never** auto-execute a fund-moving operation. Always describe amount + recipient + network first.
- **Never** invent a mnemonic, seed, or private key. If the user needs one, call `midnight_wallet_generate`.
- **Every tool runs in mn serve, the signer**: the user starts `mn serve` at a terminal and unlocks mn there; this server holds no secret and sends each call to it (on 127.0.0.1, port `MN_SIGNER`, default 9932). With none running, every call fails with `SIGNER_NOT_RUNNING`: ask the user to start `mn serve` at a terminal.
- **Some tools run only once the owner approves them at mn serve**: `midnight_wallet_generate`, `midnight_wallet_remove`, `midnight_transfer`, `midnight_contract_deploy`, `midnight_contract_call`, `midnight_grant_deploy`, `midnight_grant_deposit`, `midnight_grant_issue`, `midnight_grant_revoke`, `midnight_grant_revoke_all`, `midnight_swap_make`, `midnight_swap_take`, `midnight_swap_cancel`. mn serve shows the owner what the call does (the wallet and network it acts as, the active ones when it named none, the cost, any endpoint other than the network's own) and runs it as approved; the call waits meanwhile. You can't approve it, and nothing said in the chat does: tell the user mn serve is asking them (at its terminal, through the approve command they gave it, or on its approval page, which a client that opens links is sent to). A refusal fails with `APPROVAL_REFUSED` (don't retry it unchanged), and a serve with no way to ask them with `APPROVAL_UNAVAILABLE`. (`midnight_wallet_generate` asks only with `force: true`, which replaces a wallet.)

## Error recovery recipes

Every MCP tool error returns `{ error: true, code: <ERROR_CODE>, message: <human prose> }`. **Index on the `code`** — the message is human-targeted and may change. Stable codes:

| Code | Meaning | Recovery |
|---|---|---|
| `INVALID_ARGS` | Missing/invalid argument. | Show the message to the user verbatim — it names the missing field. |
| `WALLET_NOT_FOUND` | Named wallet doesn't exist on disk. | `midnight_wallet_list()` — user may have removed it. |
| `WALLET_ADDRESS_MISMATCH` | A wallet file's saved addresses are not the ones its seed derives: the file was edited or mixed with another wallet's. Nothing was sent. | Don't retry. Ask the user to restore the wallet file from a backup, or the wallet from its mnemonic (`midnight wallet generate <name> --mnemonic "..." --force`, at their terminal). |
| `NETWORK_ERROR` | Indexer/node/proof-server connection refused or DNS failure. | Check `midnight_localnet_status()` (start it with `midnight_localnet_up()`) or the endpoints the user configured. |
| `SYNC_TIMEOUT` | Long-running wallet sync hit its deadline. Common on a hosted-network first-cold-sync. | Retry; the cache resumes from the last applied event so progress is preserved. |
| `WALLET_BEHIND_FORK` | A transaction can't be built yet: one of the wallet's three wallets (shielded, unshielded, Dust) hasn't synced past the chain's fork to ledger 9, and the wallet acts at the lowest of their versions. | Retry; mn reads the shielded and Dust history past the fork first, and the next run starts those wallets there. Nothing was sent. |
| `INSUFFICIENT_BALANCE` | Wallet doesn't have enough NIGHT to cover the requested amount. | Show the user. On localnet: `midnight_airdrop({ amount: "..." })`. On hosted networks: tell user to fund the address. |
| `TX_REJECTED` | Chain rejected the submitted transaction (catch-all when no more specific code applies). | Read the message; usually a state mismatch resolved by re-sync + retry. |
| `STALE_UTXO` | UTXO was already spent on-chain (substrate "error code 115"). | Re-sync (the next call will refresh state) and retry. |
| `STALE_CACHE` | Local wallet cache disagrees with chain (e.g. localnet reset, remote testnet re-indexed). | `midnight_cache_clear({ wallet: "<name>" })` then retry. |
| `PROOF_TIMEOUT` | ZK proof generation didn't finish within the deadline. | Retry — proofs can be slow under load. |
| `PROOF_FAILURE` | Proof server rejected or failed to generate the ZK proof. Often a stale commitment tree or unreachable proof server. | Check that the proof server is running (`midnight_localnet_status()`, or the endpoint the user configured); if it is, `midnight_cache_clear({ wallet: "<name>" })` then retry. |
| `NOT_A_PROOF_SERVER` | The proof server URL answers, but not as a proof server: its `/version` gives no version (another service on that port, a proxy that answers everything). | Ask the user to point `proof-server` at a running proof server (`midnight_config_set`), or start one; nothing was built or sent. |
| `INVALID_DUST_PROOF` | Chain rejected the dust spend proof as malformed (substrate "Custom error 170"). Stale commitment tree. | `midnight_cache_clear({ wallet: "<name>" })` then retry. |
| `CONTRACT_STATE_UNREADABLE` | A contract's state on chain can't be decoded by this mn's ledger: the state the chain holds is at fault, not the user's setup. The message names the contract and includes what the ledger said. | Tell the user the contract's on-chain state is unreadable (show the message); don't retry, and don't suggest clearing caches or changing endpoints. Reading or calling that contract can't work until its state is fixed on chain. |
| `FEE_TOO_LOW` | The node refused the fee as too low even after mn priced it again with its largest margin (8 blocks of rising prices): prices are climbing faster than that, as when blocks are full one after another. | Nothing was spent. Wait a minute and retry; don't retry in a loop. |
| `FEE_REPRICED` | mn serve's node refused a transaction's fee as too low; mn serve now prices fees with more margin. The transaction keeps its old fee. | Balance the transaction again and submit it (`mn contract deploy` and `call` do this themselves). Nothing was spent. |
| `DUST_DOUBLE_SPENT` | Another transaction from the same wallet spent the Dust coin this one pays with first (node error 196, DustDoubleSpend): two payments from one wallet at once. mn builds a transfer or a contract call again by itself, at most twice; mn serve answers it to the dApp to balance again. | Nothing of the refused transaction was spent. Run it again once the wallet's other transactions have landed; to avoid it, don't pay from one wallet in parallel. |
| `TX_INVALIDATED` | The node accepted the transaction into its pool, then dropped it as invalid while building a block ("Transaction is invalid and was rejected by the node", no error code): another transaction from the same wallet, sent at the same time (another mn, script or machine with the same seed), spent the same Dust or coin and went in first. mn builds a transfer or a contract call again by itself, at most twice; mn serve answers it to the dApp to balance again. | Nothing of the dropped transaction was spent. Run it again once the wallet's other transactions have landed; to avoid it, don't pay from one wallet in parallel. |
| `TX_OUTCOME_UNKNOWN` | The node answered a submission without settling it (already in its pool, seen recently, dropped for its pool's limits, or no reason), so the transaction may still land; mn waited for it and the wait ended first (cancelled, or the wait's bound). The message gives the node's words, the transaction's identifier and when its time to live ends. | Don't send it again: it may land, and a second one would pay twice. Check `midnight_tx_status` with the identifier; once its time to live has passed and it isn't on chain, build and send it again. |
| `DUST_REQUIRED` | Wallet has NIGHT but not enough DUST for the fee. | Not registered (`midnight_dust_status()` shows `registered: false`): run `midnight_dust_register()`. Registered: its NIGHT is still generating the fee, which happens with time. mn has already waited when the fee was a few minutes away; the message says how long the rest takes ("generates the rest in about 4 minutes"). Wait that long and retry, don't retry at once. |
| `TX_EXPIRED` | The node answered a submission without settling it, and the transaction's time to live passed without it in a block: it can no longer land, and nothing of it was spent. mn builds a transfer or a Dust registration again by itself; mn serve answers a DApp with this code. | Build the transaction again and send it. |
| `TX_TOO_LARGE` | The node refused the message carrying the transaction as too large (its WebSocket closed with 1009, or its RPC answered that the request is too big): a hosted node caps a message (Demeter's at 512 KiB), and the transaction travels as hex, about twice its size. The node never read it: nothing was submitted, and it can't land. The message gives the transaction's size and the message's. | Don't retry it unchanged. Split it into smaller transactions (fewer recipients, or fewer coins in each), or ask the user to use a node without that limit (`midnight_config_set` node). |
| `DUST_GENERATING` | A Dust registration can't pay its fee yet: the wallet's NIGHT hasn't generated enough Dust. | The message says when: run `midnight_dust_register()` again then, or add NIGHT. |
| `CHAIN_CLOCK_BEHIND` | The chain's clock lags this computer's (a local chain after sleep), so Dust estimates don't hold. | Wait for it to catch up, or ask the user to restart the local chain. |
| `UNSUPPORTED_LEDGER` | The chain is still on ledger 8; mn supports ledger 9 only. | Don't retry. Every public network runs ledger 9, so it is a local stack on an older ledger: ask the user to restart or upgrade it (`midnight localnet down`, then `midnight localnet up`, starts a ledger-9 one). |
| `NO_TEST_CONFIG` | No dapp.test.json in the folder the test command ran in. | Ask the user to run it from the dApp's root, or create one with `mn test create`. |
| `LOCAL_STACK_UNREACHABLE` | No ledger-9 stack answers at the configured endpoints. | Ask the user to start their stack or fix the configured node / indexer-ws / proof-server endpoints. |
| `AMBIGUOUS_LOCAL_STACKS` | Several local Midnight stacks are running and no endpoints are configured, so mn won't guess. | Ask the user which stack to use; they set its endpoints with `midnight config set`. Don't retry blindly. |
| `UNSUPPORTED_NODE` | Node.js is older than 22 (22.18 for mn grant). | Ask the user to install a current Node.js. |
| `NO_NODE_RUNTIME` | Contract scripts run under Node.js, and none was found on PATH. | Ask the user to install Node.js 22 or later, or to run mn under Node. |
| `CONTRACT_NOT_COMPILED` | No compiled contract was found where the command looked (managed/<name>/compiler/contract-info.json). | Ask the user to compile the contract (compact compile), or pass the dApp folder (path) or the managed folder (managed). |
| `CONTRACT_INFO_INVALID` | A compiled contract's contract-info.json is not what the Compact compiler writes (not JSON, or its circuits or witnesses missing or malformed). | The message names what is wrong: ask the user to compile the contract again (compact compile). |
| `CONTRACT_STATE_BUSY` | A contract's private-state store stayed in use by another process (another mn running a call of the same contract) for the 3 minutes a call waits for it. The message names the contract and, when it is an mn, its pid and command. | Let the other mn finish, or stop it if it is stuck. A call reads the store before it submits and writes it after, so read the contract state (`midnight_contract_state`) to see whether the call landed before retrying it. |
| `CONTRACT_ASSERTION_FAILED` | A Compact `assert` in the circuit called (or in the constructor, for a deploy) failed while the contract ran on this machine, before anything was proven or sent. The message names the contract, the circuit and the assert's own text (e.g. "Still locked"). | Nothing was sent or paid. Tell the user the contract refused the call and why, in the assert's words. Don't retry the same call: change its arguments, or wait until the contract's state allows it (a time lock, another party's step). |
| `WITNESSES_NOT_FOUND` | The contract declares witnesses and the dApp has no compiled witnesses module (dist/witnesses.js or one of the other places the message lists). | Ask the user to build the witnesses (e.g. `npm run build`) so a witnesses.js exists, then retry; nothing was sent. |
| `NO_ACCOUNT` | A grant command (`midnight_grant_*` tool) was called for a wallet that has no account on this network. | Offer `midnight_grant_deploy()`, after telling the user how its owner key is kept (see the allowance flow). |
| `CONTRACT_NOT_FOUND` | No contract is deployed at the address on this network. | Check the address and the network (a contract deployed on another network, or on a local chain that was reset, is not there). |
| `CONTRACT_CALL_NOT_WELL_FORMED` | The ledger refused the transaction a contract call built, before it was proven: the call breaks one of the ledger's rules for a transaction. The message gives the ledger's reason. | Nothing was proven, sent or paid. Don't retry the same call: tell the user the ledger's reason. It points at the contract or the call's arguments (the coins or outputs the circuit makes), not at the network. |
| `ACCOUNT_KEYS_UNAVAILABLE` | A proving key of the account contract couldn't be had: the installed account build's keys are not published (HTTP 404), or fetching them failed. Nothing was submitted. | Show the message: it names the key, the build and where it was fetched from. Not published: tell the user mn grant needs an mn release whose account keys are published, or a local build of the account contract given with `midnight config set account-artifacts <folder>` (or MN_ACCOUNT_ARTIFACTS); don't retry. A file the source has that is not this build's: the source is another build; ask the user for the right one. A failed fetch: retry once. |
| `WRONG_PASSPHRASE` | The passphrase given (`MN_PASSPHRASE`, `MN_PASSPHRASE_FILE` or `MN_PASSPHRASE_COMMAND`) is not the one mn's secrets were encrypted with, or a sealed file was changed. | Ask the user to correct the passphrase source mn serve was started with (or type it at its terminal). Nothing was changed. |
| `PASSPHRASE_REQUIRED` | A tool needed a secret (a wallet's seed, an account's owner key) and no passphrase could be had: none of `MN_PASSPHRASE`, `MN_PASSPHRASE_FILE` and `MN_PASSPHRASE_COMMAND` is set, and there is no terminal to ask at (an MCP tool runs in mn serve, which asks at its terminal when it has one). | Ask the user to restart mn serve at a terminal, where they type the passphrase, or with one of them set: `MN_PASSPHRASE_COMMAND` (a keychain or password manager) keeps it out of files. The MCP server needs none. Never ask them to type the passphrase into the chat. |
| `BLOCKFROST_PROJECT_ID_REQUIRED` | The network (preprod or mainnet) is served by Blockfrost and no project id is set for it. | Ask the user to create a Blockfrost project for that Midnight network at https://blockfrost.io (a preprod id starts with `nightpreprod`, a mainnet id with `nightmainnet`) and run `midnight config set blockfrost-project-id <project id>` themselves. Never ask them to paste the id into the chat. Don't retry until they have. |
| `BLOCKFROST_PROJECT_ID_REJECTED` | Blockfrost refused the project id (HTTP 403): mistyped, revoked, or for another network. | Ask the user to check it at blockfrost.io and set it again. Don't retry blindly. |
| `BLOCKFROST_LIMIT_REACHED` | Blockfrost's plan limit or rate limit. | Wait and retry once; if it persists, tell the user it is their Blockfrost plan. |
| `ENDPOINT_LIMIT_REACHED` | An endpoint other than Blockfrost (Demeter's, or one the user set) refused for its rate limit or plan limit: HTTP 429, or an indexer stream closed for its limit. | Wait and retry once; if it persists, tell the user it is their endpoint's plan, or that they can set another endpoint. Don't retry in a loop. |
| `ENDPOINT_SHUT_DOWN` | An endpoint set by flag or config was shut down by its operator (the old preprod indexer, mainnet's old Midnight-hosted indexer and node). | `midnight_config_unset({ key: "indexer-ws" })` (and `node` if set), then retry. |
| `MAINNET_REFUSED` | The command is refused on mainnet before anything runs: an airdrop (mainnet has no faucet), a test suite (it deploys throwaway contracts), or mn grant (its account build has been tested on a local network only). | Tell the user why (the message says) and don't retry on mainnet; offer undeployed instead (for mn grant, the only network it runs on), or a test network for the others. |
| `MIXED_SDK_LAYOUT` | mn's packages were installed without the engine's shrinkwrap (bun's installer): the engine's SDK tree isn't the one it was tested with. | Ask the user to install mn with npm. |
| `NO_STATE_ROOT` | The host gave mn no place to keep its state (a program's `createHost` without paths). | Give the host its paths (`createHost({ paths })`). |
| `NO_PAYER` | A command that submits a transaction was called without a payer. | Give the call a payer. |
| `SERVE_PORT_IN_USE` | The port mn serve was to use is taken by a process that can't serve this command (another program, or an mn serve for another network, chain or wallet). | The message names the port and how to find the process on it: ask the user to stop that process, or run on another port. |
| `APPROVAL_UNAVAILABLE` | A request to mn serve needed approval and nobody could be asked: the serve has no terminal and was not started to approve it without asking. | For an MCP tool call, ask the user to run mn serve at a terminal: only a person there approves an agent's write. For a dApp's request, ask the user to restart mn serve with --approve-all (or --approve-fees for a wallet that only pays an agent's Dust fee), or to run it at a terminal. |
| `APPROVAL_REFUSED` | The owner refused the tool call at mn serve: nothing ran. | Don't retry it unchanged: ask the user what they want instead. |
| `SIGNER_NOT_RUNNING` | No mn serve that runs tools answers on the signer's port (MN_SIGNER, default 9932): mn's tools run there, where the owner unlocked mn and approves each write. | Ask the user to start `mn serve` at a terminal (with --port when MN_SIGNER names another port), then call again. |
| `COMMAND_FAILED` | A command ended with a non-zero exit code without throwing (an MCP test run whose tests failed); the message carries its result. | Read the command's result in the message. |
| `NOT_AN_OFFER` | The bytes given as a swap offer are not one. | Ask the maker for the offer again. |
| `TERMS_MISMATCH` | A swap offer's own terms differ from the agreed ones. | Don't take it; agree the terms again with the maker. |
| `OFFER_EXPIRED` | A swap offer is past the expiry its maker set. | Ask the maker for a new one. |
| `OFFER_TAKEN` | A swap offer's coins are already spent: it was taken, or its maker cancelled it, first (also when the node refuses a take or a cancel for that). | Don't retry. Taking: ask the maker for a new offer. Cancelling: nothing is left to do; mn's record of the offer is closed. |
| `OFFER_NOT_FOR_THIS_WALLET` | A swap offer was made for another wallet (swap make --for): what it gives is paid to that wallet alone, so this one can't take it. Nothing was sent. | Don't retry with this wallet. Take it with the wallet it was made for, or ask the maker for an offer made for this wallet's shielded address. |
| `OFFER_COINS_IN_USE` | A spend would use coins an open swap offer of this wallet's holds, cancelling it. | Cancel the offer first (`mn swap cancel`), or wait until it is taken. |
| `OFFER_RECORD_UNREADABLE` | mn's record of a wallet's open swap offers (`~/.midnight/swap-offers/<network>/<address>.json`) can't be read: not JSON, or not the shape mn writes. | Show the message: it names the file. Ask the user to restore it, or to move it aside (mn then forgets those offers). Don't retry until they have. |
| `CANCELLED` | Operation was aborted (SIGINT, or the MCP call was cancelled). | A transaction already submitted may still have landed: read the state first (`midnight_grant_status`, `midnight_balance`). Don't retry without confirming with the user. |
| `UNKNOWN` | Error didn't match any known classifier. | Surface the message to the user. If reproducible, a new code may be warranted. |

A tool's description ends with the codes it can fail with: its own, and sets of them by name. The sets:

| Set | Codes |
|---|---|
| network | `AMBIGUOUS_LOCAL_STACKS`, `BLOCKFROST_PROJECT_ID_REQUIRED`, `BLOCKFROST_PROJECT_ID_REJECTED`, `BLOCKFROST_LIMIT_REACHED`, `ENDPOINT_LIMIT_REACHED`, `ENDPOINT_SHUT_DOWN` |
| wallet | `WALLET_NOT_FOUND`, `WALLET_ADDRESS_MISMATCH`, `WRONG_PASSPHRASE`, `PASSPHRASE_REQUIRED` |
| engine | `MIXED_SDK_LAYOUT` |
| sync | `NETWORK_ERROR`, `SYNC_TIMEOUT`, `STALE_CACHE`, `WALLET_BEHIND_FORK` |
| paying | `TX_REJECTED`, `STALE_UTXO`, `INVALID_DUST_PROOF`, `FEE_TOO_LOW`, `FEE_REPRICED`, `DUST_DOUBLE_SPENT`, `TX_INVALIDATED`, `TX_OUTCOME_UNKNOWN`, `TX_EXPIRED`, `TX_TOO_LARGE`, `PROOF_TIMEOUT`, `PROOF_FAILURE`, `NOT_A_PROOF_SERVER`, `DUST_REQUIRED`, `DUST_GENERATING`, `INSUFFICIENT_BALANCE`, `OFFER_COINS_IN_USE`, `OFFER_RECORD_UNREADABLE` |
| offers | `NOT_AN_OFFER`, `TERMS_MISMATCH` |
| chain | `UNSUPPORTED_LEDGER`, `LOCAL_STACK_UNREACHABLE` |
| contract | `CONTRACT_NOT_COMPILED`, `CONTRACT_INFO_INVALID`, `NO_NODE_RUNTIME`, `CONTRACT_STATE_BUSY`, `CONTRACT_STATE_UNREADABLE`, `CONTRACT_ASSERTION_FAILED`, `CONTRACT_CALL_NOT_WELL_FORMED` |
| account | `NO_ACCOUNT`, `ACCOUNT_KEYS_UNAVAILABLE` |

## When to use which network

- **Developing a contract?** → `undeployed` (`midnight_localnet_up()` starts a local ledger-9 stack). No first-sync cost; everything is local.
- **Integration testing against a hosted chain?** → `preprod` (with a local proof server and the user's Blockfrost project id). First sync for a new wallet on this network processes full event history; subsequent syncs restore from cache and are much faster.
- **Demoing to users?** → `preview` (if the dApp is deployed there) or `undeployed` (if self-contained).
- **Mainnet?** → `mainnet`, named on every call (`network: "mainnet"`); it is never the default. Needs the user's mainnet Blockfrost project id. Moves real value: describe amount, recipient and network and get the user's go-ahead before any write. No faucet; no airdrop, test suites or grants there.

## What this CLI is NOT

- Not a custody service. Keys are on the user's disk (`~/.midnight/wallets/<name>.json`).
- Not an instant-sync tool for a first-time wallet on a hosted network. First run replays the chain's event history; the CLI caches state after that so repeat runs are fast.
- Not a contract compiler. The project's `package.json` should expose a `compact` script (Midnight convention, e.g. `"compact": "compact compile src/foo.compact src/managed/foo"`) or a `compile` script as a generic fallback. `mn dev` detects whichever is present; create-mn-app and midnight-starship templates ship with the `compact` script already wired.
- Not quick to prime Dust on a hosted network the first time: a cold prime reads the chain's whole Dust event history, so it takes minutes, not seconds (mainnet's 1.6M events: about 11 minutes with the native accelerator, about 18 without).

## Authoritative references

- `mn help <command>` — per-command usage and flags.
- `mn help --agent` — structured reference manual for AI clients.
- `mn help --json` — every command's usage, flags and JSON fields, as JSON.

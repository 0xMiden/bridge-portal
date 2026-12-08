import { test, expect, type Page } from "@playwright/test";
import { base58 } from "@scure/base";
import { decodeTransferCheckedInstruction, getAssociatedTokenAddressSync, ASSOCIATED_TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { installWallets, respondToWallet, SOURCE_TX } from "../../fixtures/wallets";
import { stubNetwork } from "../../fixtures/mock-network";
import { connectSolanaWallet, installSolanaWallet } from "../../fixtures/solana-wallet";
import fixtures from "../../../test/fixtures/near-solana.json";
import { midenBlockHeader } from "../../../test/fixtures/near-bitcoin.json";
import { browserMidenSdk } from "../../../test/miden-sdk";

async function review(page: Page, mode: "send" | "receive") {
  const { preview, prepared } = fixtures[mode];
  await page.clock.install({ time: new Date(prepared.timestamp) });
  await page.route("**/api/near/quote", route => route.fulfill({ json: preview }));
  await page.route("**/api/near/prepare", route => route.fulfill({ json: prepared }));
  await page.route("**/api/prices?**", route => route.fulfill({ json: {
    symbol: new URL(route.request().url()).searchParams.get("symbol"), usd: 1, fetchedAt: Date.parse(prepared.timestamp),
  } }));
  await page.goto("/");
  if (mode === "send") await page.getByRole("button", { name: "Withdraw", exact: true }).click();
  await page.getByRole("combobox", { name: mode === "receive" ? "Origin chain" : "Destination chain" }).click();
  await page.getByRole("option", { name: "Solana", exact: true }).click();
  const externalPanel = page.locator(".swap-box").filter({ has: page.locator('[data-wallet="solana"]') });
  const symbol = mode === "receive" ? "USDC" : "SOL";
  await externalPanel.getByRole("button", { name: /change token/ }).click();
  await page.getByRole("option", { name: new RegExp(`^${symbol}\\b`) }).click();
  await page.locator('[data-wallet="miden"] .wallet-pill').click();
  await page.getByRole("menuitem", { name: "Connect wallet", exact: true }).click();
  await connectSolanaWallet(page);
  await expect(externalPanel.locator(".balance-line")).toHaveText(`Available 1 ${symbol}`);
  await page.getByRole("textbox", { name: "Amount", exact: true }).fill(prepared.quote.amountInFormatted);
  await page.getByRole("button", { name: "Review transfer", exact: true }).click();
  return page.getByRole("dialog");
}

test("funds a signed Solana USDC quote once and recovers its signature and settlement after reload", async ({ page }) => {
  const { prepared } = fixtures.receive;
  const signer = Keypair.fromSeed(new Uint8Array(32).fill(7));
  const mint = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
  const recipient = new PublicKey(prepared.quote.depositAddress);
  const destination = getAssociatedTokenAddressSync(mint, recipient);
  let signature = "";
  let prompts = 0;
  await installWallets(page);
  await stubNetwork(page);
  await installSolanaWallet(page, signer.publicKey.toBase58(), async payment => {
    prompts++;
    expect(payment).toMatchObject({ account: prepared.quoteRequest.refundTo, chain: "solana:mainnet" });
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("miden.bridge.ui.activities.v3") ?? "[]"));
    expect(saved).toMatchObject([{ near: { submission: "attempted", quote: prepared } }]);
    const tx = Transaction.from(Buffer.from(payment.transaction));
    expect(tx.feePayer?.equals(signer.publicKey)).toBe(true);
    expect(tx.instructions).toHaveLength(2);
    const [create, transfer] = tx.instructions;
    expect(create.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID)).toBe(true);
    expect([...create.data]).toEqual([1]); // CreateIdempotent
    expect(create.keys.slice(0, 4).map(key => key.pubkey.toBase58())).toEqual(
      [signer.publicKey, destination, recipient, mint].map(key => key.toBase58()));
    const { data, keys } = decodeTransferCheckedInstruction(transfer);
    expect(data).toMatchObject({ amount: 20_000_000n, decimals: 6 });
    expect([keys.source, keys.mint, keys.destination, keys.owner].map(key => key.pubkey.toBase58())).toEqual(
      [getAssociatedTokenAddressSync(mint, signer.publicKey), mint, destination, signer.publicKey].map(key => key.toBase58()));
    tx.partialSign(signer);
    signature = base58.encode(tx.signature!);
    return [...tx.signature!];
  });
  await page.route("https://rpc.walletconnect.org/**", route => {
    const { method, id } = route.request().postDataJSON();
    const results: Record<string, unknown> = {
      getGenesisHash: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d",
      getBalance: { context: { slot: 1 }, value: 100_000_000 },
      getLatestBlockhash: { context: { slot: 1 }, value: { blockhash: mint.toBase58(), lastValidBlockHeight: 150 } },
      simulateTransaction: { context: { slot: 1 }, value: { err: null, logs: [] } },
    };
    return route.fulfill({ json: method in results ? { jsonrpc: "2.0", id, result: results[method] }
      : { jsonrpc: "2.0", id, error: { code: -32601, message: "Unknown method" } } });
  });
  let delivered = false;
  let notified: unknown;
  await page.route("**/api/near/deposit/submit", route => {
    notified = route.request().postDataJSON();
    return route.fulfill({ json: {} });
  });
  await page.route("**/api/near/status", route => route.fulfill({ json: {
    correlationId: "solana-status", quoteResponse: prepared, updatedAt: prepared.timestamp, status: delivered ? "SUCCESS" : "PENDING_DEPOSIT",
    swapDetails: { originChainTxHashes: signature ? [{ hash: signature }] : [],
      destinationChainTxHashes: delivered ? [{ hash: `0x${"cd".repeat(32)}` }] : [], amountOut: delivered ? "19950000" : null },
  } }));
  const dialog = await review(page, "receive");
  await dialog.getByRole("button", { name: "Confirm in wallet" }).click();
  await expect.poll(() => notified).toMatchObject({ quote: prepared, txHash: expect.any(String) });
  expect(notified).toMatchObject({ txHash: signature });
  delivered = true;
  await page.reload();
  await expect(page.getByRole("link", { name: "View on Solana Explorer" })).toHaveAttribute("href", `https://explorer.solana.com/tx/${signature}`);
  await expect(page.getByText("Complete", { exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("miden.bridge.ui.activities.v3") ?? "[]")))
    .toMatchObject([{ receivedAmount: "19.95", near: { status: "SUCCESS", originTxHashes: [signature] } }]);
  expect(prompts).toBe(1);
});

test("rechecks the Solana recipient and funds a WSOL withdrawal through Bread", async ({ page }) => {
  const { prepared } = fixtures.send;
  const faucetId = "0xf4f3dd3678997811522164320be4be";
  await installWallets(page, { mainnetAssets: [
    { faucetId, amount: "50000000" }, { faucetId: "0xe69e6ca6e39df1b10c1e5399399feb", amount: "10000" },
  ] });
  await stubNetwork(page);
  await installSolanaWallet(page, prepared.quoteRequest.recipient);
  await page.route(midenBlockHeader.source, route => route.fulfill({
    contentType: "application/grpc-web+proto", body: Buffer.from(midenBlockHeader.bodyBase64, "base64"),
    headers: { "grpc-status": "0", "access-control-allow-origin": "*", "access-control-expose-headers": "grpc-status,grpc-message" },
  }));
  const sdk = await browserMidenSdk();
  let outputNote: string;
  let noteId: string;
  let funded = false;
  const payoutSignature = base58.encode(new Uint8Array(64).fill(17));
  respondToWallet(page, async request => {
    expect(request.wallet).toBe("miden");
    if (request.method === "requestTransaction") {
      const { payload } = request.params[0] as { payload: { transactionRequest: string; recipientAddress: string } };
      expect(payload.recipientAddress).toBe(prepared.quote.depositAddress);
      const [note] = sdk.TransactionRequest.deserialize(Buffer.from(payload.transactionRequest, "base64")).expectedOutputOwnNotes();
      expect(note.assets().fungibleAssets().map(asset => [asset.faucetId().toString(), asset.amount()])).toEqual([[faucetId, 20_000_000n]]);
      noteId = note.id().toString();
      outputNote = Buffer.from(note.serialize()).toString("base64");
      return { result: { transactionId: "solana-withdrawal" } };
    }
    expect(request.method).toBe("waitForTransaction");
    return { result: { txHash: SOURCE_TX, outputNotes: [outputNote] } };
  });
  await page.route("**/api/near/deposit/submit", route => {
    expect(route.request().postDataJSON()).toMatchObject({ txHash: noteId, quote: prepared });
    funded = true;
    return route.fulfill({ json: {} });
  });
  await page.route("**/api/near/status", route => route.fulfill({ json: {
    correlationId: "solana-payout", quoteResponse: prepared, updatedAt: prepared.timestamp, status: funded ? "SUCCESS" : "PENDING_DEPOSIT",
    swapDetails: { originChainTxHashes: funded ? [{ hash: noteId }] : [],
      destinationChainTxHashes: funded ? [{ hash: payoutSignature }] : [], amountOut: funded ? "199300001" : null },
  } }));
  const dialog = await review(page, "send");
  await expect(dialog.getByRole("button", { name: "Confirm in wallet" })).toBeEnabled();
  const next = Keypair.generate().publicKey;
  await page.evaluate(({ address, bytes }) => window.changeSolanaAccount(address, bytes), { address: next.toBase58(), bytes: [...next.toBytes()] });
  await expect(dialog.getByRole("button", { name: "Confirm in wallet" })).toBeDisabled();
  await expect(dialog.getByRole("alert")).toContainText("Your connected wallet changed");
  await dialog.getByRole("button", { name: "Cancel review" }).click();
  const address = prepared.quoteRequest.recipient;
  await page.evaluate(({ address, bytes }) => window.changeSolanaAccount(address, bytes), { address, bytes: [...new PublicKey(address).toBytes()] });
  await page.getByRole("button", { name: "Review transfer", exact: true }).click();
  await dialog.getByRole("button", { name: "Confirm in wallet" }).click();
  await expect.poll(() => funded).toBe(true);
  await page.reload();
  await expect(page.getByRole("link", { name: "View on Solana Explorer" })).toHaveAttribute("href", `https://explorer.solana.com/tx/${payoutSignature}`);
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("miden.bridge.ui.activities.v3") ?? "[]")))
    .toMatchObject([{ receivedAmount: "0.199300001", destination: address, near: { status: "SUCCESS" } }]);
});

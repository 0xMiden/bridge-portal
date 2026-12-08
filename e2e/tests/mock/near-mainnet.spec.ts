import { test, expect, type Page, type Route } from "@playwright/test";
import { base58 } from "@scure/base";
import { sha256 } from "@noble/hashes/sha256";
import { KeyPair, Signature, SignedTransaction, Transaction } from "near-api-js";
import { installWallets, respondToWallet, SOURCE_TX } from "../../fixtures/wallets";
import { nearWalletPeer } from "../../fixtures/near-wallet";
import { stubNetwork } from "../../fixtures/mock-network";
import fixtures from "../../../test/fixtures/near-mainnet-usdc.json";
import { midenBlockHeader } from "../../../test/fixtures/near-bitcoin.json";
import { browserMidenSdk } from "../../../test/miden-sdk";

const sender = fixtures.receive.prepared.quoteRequest.refundTo;
const key = KeyPair.fromString(`ed25519:${base58.encode(Buffer.concat([Buffer.alloc(32, 17), Buffer.from(sender, "hex")]))}`);
const hash = base58.encode(new Uint8Array(32).fill(42));
const storage = "1250000000000000000000";
const usdc = "17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1";
const receiptKey = "miden.bridge.ui.activities.v3";
const signingMethods = ["near_getAccounts", "near_signTransaction"];

async function start(page: Page, mode: "send" | "receive", methods: string[], {
  sign, namespace = "near",
}: { sign?: (tx: Transaction) => unknown; namespace?: "near" | "near:mainnet" } = {}) {
  const { prepared, preview } = fixtures[mode];
  await installWallets(page, { mainnetAssets: [{ faucetId: "0xe69e6ca6e39df1b10c1e5399399feb", amount: "40000000" }] });
  await stubNetwork(page);
  await page.clock.setFixedTime(new Date(prepared.timestamp));
  await page.addInitScript(direction => {
    sessionStorage.setItem("miden.bridge.ui.environment", "mainnet");
    localStorage.setItem("miden.bridge.ui.route.mainnet", "near");
    localStorage.setItem("miden.bridge.ui.route.mainnet.id", direction === "receive"
      ? "mainnet:near-near-usdc-to-miden-usdcx" : "mainnet:near-miden-usdcx-to-near-usdc");
    localStorage.setItem("miden.bridge.ui.mode.mainnet", direction);
  }, mode);
  await page.route("**/api/near/quote", route => route.fulfill({ json: preview }));
  await page.route("**/api/near/prepare", route => route.fulfill({ json: prepared }));
  await page.route("**/api/prices?**", route => route.fulfill({ json: {
    symbol: new URL(route.request().url()).searchParams.get("symbol"), usd: 1, usdDecimal: "1", fetchedAt: Date.parse(prepared.timestamp),
  } }));
  await page.route(midenBlockHeader.source, route => route.fulfill({ contentType: "application/grpc-web+proto",
    body: Buffer.from(midenBlockHeader.bodyBase64, "base64"), headers: { "grpc-status": "0", "access-control-allow-origin": "*",
      "access-control-expose-headers": "grpc-status,grpc-message" } }));
  const peer = await nearWalletPeer(page, sender, methods, prepared.timestamp, ({ method, params }) => {
    if (method === "near_getAccounts") return [{ accountId: sender, publicKey: key.getPublicKey().toString() }];
    if (method === "near_signTransaction" && sign) {
      const encoded = params.transaction as { type: string; data: number[] };
      expect(encoded.type).toBe("Buffer");
      return sign(Transaction.decode(Uint8Array.from(encoded.data)));
    }
    throw new Error(`Unexpected wallet method ${method}`);
  }, namespace);
  await page.goto("/");
  await page.locator('[data-wallet="miden"] .wallet-pill').click();
  await page.getByRole("menuitem", { name: "Connect wallet", exact: true }).click();
  await peer.connect();
  return peer;
}

async function review(page: Page) {
  await page.getByRole("textbox", { name: "Amount", exact: true }).fill("20");
  await page.getByRole("button", { name: "Review transfer", exact: true }).click();
  return page.getByRole("dialog", { name: /Review (send|receive)/ });
}

function signTransaction(tx: Transaction) {
  const signature = new Signature({ keyType: key.getPublicKey().keyType, data: key.sign(sha256(tx.encode())).signature });
  return { type: "Buffer", data: Array.from(new SignedTransaction({ transaction: tx, signature }).encode()) };
}

async function mockNearDeposit(page: Page, send: (route: Route, signedHash: string) => Promise<void>, delivery?: () => string | undefined) {
  const { prepared } = fixtures.receive;
  await page.route("https://rpc.mainnet.fastnear.com/", async route => {
    const { method, params, id } = route.request().postDataJSON();
    if (method === "tx") return route.fulfill({ json: { id, jsonrpc: "2.0", result: { final_execution_status: "NONE" } } });
    if (method === "send_tx") {
      const signed = SignedTransaction.decode(Buffer.from(params.signed_tx_base64, "base64"));
      return send(route, base58.encode(sha256(signed.transaction.encode())));
    }
    let result: unknown;
    if (params.request_type === "view_access_key") result = { permission: "FullAccess", nonce: 10, block_hash: hash, block_height: 200_000_000 };
    else if (method === "EXPERIMENTAL_protocol_config") result = { transaction_validity_period: 86_400 };
    else {
      expect(params.account_id).toBe(usdc);
      const views: Record<string, unknown> = { storage_balance_of: null, storage_balance_bounds: { min: storage, max: storage }, ft_balance_of: "25000000" };
      expect(views).toHaveProperty(params.method_name);
      result = { result: Array.from(Buffer.from(JSON.stringify(views[params.method_name]))) };
    }
    return route.fulfill({ json: { id, jsonrpc: "2.0", result } });
  });
  await page.route("https://archival-rpc.mainnet.fastnear.com/", route => {
    const { id } = route.request().postDataJSON();
    return route.fulfill({ json: { id, jsonrpc: "2.0", error: { name: "HANDLER_ERROR", cause: { name: "UNKNOWN_TRANSACTION" } } } });
  });
  await page.route("**/api/near/status", route => {
    const deliveredHash = delivery?.();
    return route.fulfill({ json: {
      correlationId: "near-browser-status", quoteResponse: prepared, status: deliveredHash ? "SUCCESS" : "PENDING_DEPOSIT",
      updatedAt: prepared.timestamp, swapDetails: { originChainTxHashes: deliveredHash ? [{ hash: deliveredHash }] : [],
        destinationChainTxHashes: deliveredHash ? [{ hash: `0x${"cd".repeat(32)}` }] : [], amountOut: deliveredHash ? prepared.quote.amountOut : null },
    } });
  });
}

test("a chain-scoped NEAR wallet signs exact USDC and storage terms and recovers a lost broadcast response", async ({ page }) => {
  const { prepared } = fixtures.receive;
  let signs = 0;
  let broadcasts = 0;
  let signedHash = "";
  let delivered = false;
  await mockNearDeposit(page, async (route, txHash) => {
    signedHash = txHash;
    const rows = await page.evaluate(key => JSON.parse(localStorage.getItem(key)!), receiptKey);
    expect(rows[0]).toMatchObject({ sourceTxHash: signedHash, near: { submission: "attempted" } });
    await route.abort("connectionreset");
    broadcasts++;
  }, () => delivered ? signedHash : undefined);
  await start(page, "receive", signingMethods, { namespace: "near:mainnet", sign: tx => {
    signs++;
    expect([tx.signerId, tx.receiverId, tx.nonce]).toEqual([sender, usdc, 11n]);
    const calls = tx.actions.map(action => action.functionCall!);
    expect(calls.map(call => [call.methodName, JSON.parse(Buffer.from(call.args).toString()), call.deposit])).toEqual([
      ["storage_deposit", { account_id: prepared.quote.depositAddress, registration_only: true }, BigInt(storage)],
      ["ft_transfer", { receiver_id: prepared.quote.depositAddress, amount: "20000000" }, 1n],
    ]);
    return signTransaction(tx);
  } });
  const dialog = await review(page);
  await expect(dialog.getByText("0.00125 NEAR")).toBeVisible();
  await dialog.getByRole("button", { name: "Confirm in wallet" }).click();
  await expect.poll(() => broadcasts).toBe(1);
  delivered = true;
  await page.reload();
  await expect(page.getByRole("link", { name: "View on NearBlocks" })).toHaveAttribute("href", `https://nearblocks.io/txns/${signedHash}`);
  await expect(page.getByText("Delivered on Miden", { exact: true }).first()).toBeVisible();
  expect([signs, broadcasts]).toEqual([1, 1]);
});

for (const rejection of ["INVALID_TRANSACTION", "TIMEOUT_ERROR", "EMPTY_RESULT"] as const) {
  test(`NEAR receipt persists the outcome of ${rejection} after reload`, async ({ page }) => {
    const invalid = rejection === "INVALID_TRANSACTION";
    const empty = rejection === "EMPTY_RESULT";
    let signedHash = "";
    let finalized = false;
    let broadcasts = 0;
    let notifications = 0;
    await mockNearDeposit(page, async (route, txHash) => {
      await route.fulfill({ json: {
        id: route.request().postDataJSON().id, jsonrpc: "2.0", ...(empty ? { result: {} } : { error: { code: -32000, message: "Server error",
          name: "HANDLER_ERROR", cause: { name: rejection, info: {} },
          data: invalid ? { TxExecutionError: { InvalidTxError: { InvalidNonce: { tx_nonce: 11, ak_nonce: 12 } } } } : "Timeout",
        } }),
      } });
      signedHash = txHash;
      broadcasts++;
    });
    await start(page, "receive", signingMethods, { sign: signTransaction });
    await page.route("**/api/near/deposit/submit", route => {
      notifications++;
      return route.fulfill({ json: {} });
    });
    const dialog = await review(page);
    await dialog.getByRole("button", { name: "Confirm in wallet" }).click();
    const restart = page.getByRole("link", { name: "Start a new transfer" });
    const explorer = page.getByRole("link", { name: "View on NearBlocks" });
    await expect.poll(() => signedHash).not.toBe("");
    await expect(page.getByRole("combobox", { name: "Bridge network" })).toBeEnabled();
    if (empty) expect(notifications).toBe(0);
    if (invalid) {
      await expect(restart).toBeVisible({ timeout: 5_000 });
    } else {
      const prepared = fixtures.receive.prepared;
      await page.clock.setFixedTime(new Date(Date.parse(prepared.quoteRequest.deadline) + 1_000));
      await page.route("**/api/near/status", route => route.fulfill({ status: 502, json: { error: "Deposit address not found" } }));
      await page.route("https://rpc.mainnet.fastnear.com/", route => {
        const { method, id, params } = route.request().postDataJSON();
        if (method !== "tx") return route.fallback();
        expect(params).toMatchObject({ tx_hash: signedHash, sender_account_id: sender });
        return route.fulfill({ json: finalized ? { id, jsonrpc: "2.0", result: {
          final_execution_status: "FINAL", status: { SuccessValue: "" },
          transaction: { hash: signedHash, signer_id: sender, receiver_id: usdc },
        } } : { id, jsonrpc: "2.0", error: { name: "HANDLER_ERROR", cause: { name: "UNKNOWN_TRANSACTION" } } } });
      });
    }
    await page.reload();
    if (empty) {
      const rows = await page.evaluate(key => JSON.parse(localStorage.getItem(key)!), receiptKey);
      expect(rows[0]).toMatchObject({ sourceTxHash: signedHash, near: { submission: "attempted" } });
    }
    if (invalid) {
      await expect(restart).toBeVisible();
      await expect(explorer).toHaveCount(0);
    } else {
      const unconfirmed = page.getByText("NEAR submission unconfirmed", { exact: true });
      await expect(unconfirmed).toBeVisible();
      await expect(explorer).toHaveAttribute("href", `https://nearblocks.io/txns/${signedHash}`);
      await expect(restart).toHaveCount(0);
      await expect(page.getByText("Deposit address not found", { exact: true })).toBeVisible();
      await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
      await page.getByRole("button", { name: "Copy diagnostics" }).click();
      await expect(page.getByRole("button", { name: "Diagnostics copied" })).toBeVisible();
      expect(await page.evaluate(async () => JSON.parse(await navigator.clipboard.readText()))).toMatchObject({
        transactions: { sourceTxHash: signedHash, near: { quote: { correlationId: fixtures.receive.prepared.correlationId } } },
        lastMonitorError: "Deposit address not found",
      });

      finalized = true;
      await page.getByRole("button", { name: "Refresh status" }).click();
      await expect(unconfirmed).toHaveCount(0);
      await expect(page.getByText("Keep this receipt", { exact: true })).toBeVisible();
    }
    expect(broadcasts).toBe(1);
  });
}

test("a NEAR deposit can be reviewed again after reload interrupts signing", async ({ page }) => {
  const release = Promise.withResolvers<void>();
  let signs = 0;
  let broadcasts = 0;
  await mockNearDeposit(page, async route => {
    broadcasts++;
    await route.fulfill({ json: { id: route.request().postDataJSON().id, jsonrpc: "2.0", result: { final_execution_status: "INCLUDED" } } });
  });
  await page.route("**/api/near/deposit/submit", route => route.fulfill({ json: {} }));
  await start(page, "receive", signingMethods, { sign: async tx => {
    if (++signs === 1) await release.promise;
    return signTransaction(tx);
  } });
  try {
    const dialog = await review(page);
    await dialog.getByRole("button", { name: "Confirm in wallet" }).click();
    await expect.poll(() => signs).toBe(1);
    await page.reload();
    await expect(page.getByText("Needs signature", { exact: true })).toBeVisible({ timeout: 5000 });
    expect(broadcasts).toBe(0);
    release.resolve();
    const receiptUrl = page.url();
    await page.getByRole("link", { name: "New transfer", exact: true }).click();
    await expect(page.getByRole("button", { name: "Bread wallet menu" })).toHaveAttribute("data-connected", "true");
    await expect(page.getByRole("button", { name: "NEAR wallet menu" })).toHaveAttribute("data-connected", "true");
    const retry = await review(page);
    await retry.getByRole("button", { name: "Confirm in wallet" }).click();
    await expect(page).toHaveURL(receiptUrl);
    await expect.poll(() => broadcasts).toBe(1);
    expect(signs).toBe(2);
  } finally {
    release.resolve();
  }
});

test("a chain-scoped NEAR wallet with account access alone blocks deposits and can review a payout", async ({ page }) => {
  const peer = await start(page, "receive", ["near_getAccounts"], { namespace: "near:mainnet" });
  await expect(page.locator('[data-side="source"] .balance-line')).toHaveText("Available 1 USDC");
  await expect(page.getByRole("region", { name: "Miden bridge", exact: true }).getByRole("alert")).toContainText("transaction signing");
  await expect(page.getByRole("button", { name: "Review transfer" })).toHaveCount(0);
  await page.route("**/api/near/quote", route => route.fulfill({ json: fixtures.send.preview }));
  await page.route("**/api/near/prepare", route => route.fulfill({ json: fixtures.send.prepared }));
  await page.clock.setFixedTime(new Date(fixtures.send.prepared.timestamp));
  await page.getByRole("button", { name: "Reverse transfer direction" }).click();
  const dialog = await review(page);
  await expect(dialog.getByRole("button", { name: "Confirm in wallet" })).toBeEnabled();
  await peer.changeAccount("changed.near");
  await expect(dialog.getByRole("button", { name: "Confirm in wallet" })).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "NEAR wallet menu" })).toContainText("changed.near");
});

test("Bread funds the signed Miden deposit and the receipt links the NEAR payout", async ({ page }) => {
  const quote = fixtures.send.prepared;
  await start(page, "send", ["near_getAccounts"]);
  const sdk = await browserMidenSdk();
  let noteId: string;
  let outputNote: string;
  let paid = false;
  let delivered = false;
  const notified: string[] = [];
  respondToWallet(page, request => {
    expect(request.wallet).toBe("miden");
    if (request.method === "requestTransaction") {
      const transaction = request.params[0] as { payload: { transactionRequest: string } };
      expect(transaction).toMatchObject({ type: "custom", payload: { address: quote.quoteRequest.refundTo, recipientAddress: quote.quote.depositAddress } });
      const notes = sdk.TransactionRequest.deserialize(Buffer.from(transaction.payload.transactionRequest, "base64")).expectedOutputOwnNotes();
      expect(notes).toHaveLength(1);
      expect(notes[0].metadata().noteType()).toBe(sdk.NoteType.Public);
      expect(notes[0].assets().fungibleAssets().map(asset => [asset.faucetId().toString(), asset.amount()]))
        .toEqual([["0xe69e6ca6e39df1b10c1e5399399feb", 20_000_000n]]);
      noteId = notes[0].id().toString();
      outputNote = Buffer.from(notes[0].serialize()).toString("base64");
      return { result: { transactionId: "near-payout" } };
    }
    expect(request.method).toBe("waitForTransaction");
    expect(request.params).toEqual(["near-payout"]);
    paid = true;
    return { result: { txHash: SOURCE_TX, outputNotes: [outputNote] } };
  });
  await page.route("**/api/near/deposit/submit", route => {
    notified.push(route.request().postDataJSON().txHash);
    return route.fulfill({ json: {} });
  });
  await page.route("**/api/near/status", route => route.fulfill({ json: {
    correlationId: "near-payout", quoteResponse: quote, status: delivered ? "SUCCESS" : paid ? "KNOWN_DEPOSIT_TX" : "PENDING_DEPOSIT",
    updatedAt: quote.timestamp, swapDetails: { originChainTxHashes: paid ? [{ hash: noteId }] : [],
      destinationChainTxHashes: delivered ? [{ hash }] : [], amountOut: delivered ? quote.quote.amountOut : null },
  } }));
  const dialog = await review(page);
  await dialog.getByRole("button", { name: `Show full destination address: ${sender}` }).click();
  await expect(dialog).toContainText(sender);
  await dialog.getByRole("button", { name: "Confirm in wallet" }).click();
  await expect(page.getByRole("link", { name: "View on Midenscan" })).toHaveAttribute("href", new RegExp(SOURCE_TX));
  await expect.poll(() => notified).toEqual([noteId!]);
  delivered = true;
  await page.reload();
  await expect(page.getByRole("link", { name: "View on NearBlocks" })).toHaveAttribute("href", `https://nearblocks.io/txns/${hash}`);
  await expect(page.getByText("Complete", { exact: true })).toBeVisible();
});

test("chain-scoped wallet signing updates refresh approval and block a revoked method", async ({ page }) => {
  test.setTimeout(70_000);
  let signs = 0;
  await mockNearDeposit(page, route => route.fulfill({ json: {
    id: route.request().postDataJSON().id, jsonrpc: "2.0", result: { final_execution_status: "INCLUDED" },
  } }));
  const wallet = await start(page, "receive", ["near_getAccounts"], { namespace: "near:mainnet", sign: tx => {
    signs++;
    return signTransaction(tx);
  } });
  await page.getByRole("textbox", { name: "Amount", exact: true }).fill("20");
  const warning = page.getByText("Connect a NEAR wallet with transaction signing enabled.", { exact: true });
  const reviewButton = page.getByRole("button", { name: "Review transfer", exact: true });
  await expect(warning).toBeVisible();
  await wallet.updateMethods(signingMethods);
  await expect(warning).toHaveCount(0, { timeout: 5_000 });
  await expect(reviewButton).toBeEnabled();
  await wallet.updateMethods(["near_getAccounts"]);
  await expect(warning).toBeVisible();
  await expect(reviewButton).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Connect NEAR wallet" })).toBeVisible();
  await wallet.updateMethods(signingMethods);
  await expect(warning).toHaveCount(0, { timeout: 5_000 });
  await expect(reviewButton).toBeEnabled();
  const dialog = await review(page);
  await dialog.getByRole("button", { name: "Confirm in wallet" }).click();
  await expect.poll(() => signs, { timeout: 10_000 }).toBe(1);
});

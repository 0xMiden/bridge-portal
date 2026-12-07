import { test, expect } from "@playwright/test";
import { installWallets, respondToWallet, walletRequests } from "../../fixtures/wallets";
import { installBitcoinWallet, connectBitcoinWallet, selectBitcoinRoute } from "../../fixtures/bitcoin-wallet";
import { stubNetwork } from "../../fixtures/mock-network";
import { BridgePage } from "../../pages/bridge-page";

test("Bitcoin address balance follows the connected account and distinguishes zero from a failed read", async ({ page }) => {
  const initial = "1BoatSLRHtKNngkdXEeobR76b53LETtpyT";
  const empty = "3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy";
  const unavailable = "bc1q530dz4h80kwlzywlhx2qn0k6vdtftd93c499yq";
  await stubNetwork(page);
  await installBitcoinWallet(page, initial);
  await selectBitcoinRoute(page, "receive");
  await page.route(`https://mempool.space/api/address/${initial}`, route => route.fulfill({ json: {
    chain_stats: { funded_txo_sum: 15_000_000, spent_txo_sum: 2_000_000 },
    mempool_stats: { funded_txo_sum: 1_000_000, spent_txo_sum: 1_654_322 },
  } }));
  await page.route(`https://mempool.space/api/address/${empty}`, route => route.fulfill({ json: {
    chain_stats: { funded_txo_sum: 1200, spent_txo_sum: 1200 },
    mempool_stats: { funded_txo_sum: 0, spent_txo_sum: 0 },
  } }));
  await page.route(`https://mempool.space/api/address/${unavailable}`, route => route.fulfill({ status: 503, body: "Unavailable" }));
  await page.goto("/");
  const balance = page.locator('[data-side="source"] .balance-line');
  await expect(balance).toBeEmpty();
  await connectBitcoinWallet(page);
  await expect(balance).toHaveText("Available 0.1234 BTC");
  await page.getByRole("button", { name: "Bitcoin wallet menu" }).click();
  await expect(page.getByRole("menu")).toContainText("0.1234 BTC");
  await page.keyboard.press("Escape");
  await page.evaluate(address => window.testBitcoinWallet.changeAccounts([address]), empty);
  await expect(balance).toHaveText("Available 0 BTC");
  await page.evaluate(address => window.testBitcoinWallet.changeAccounts([address]), unavailable);
  await expect(balance).toHaveText("Balance unavailable");
  await page.evaluate(() => window.testBitcoinWallet.changeAccounts([]));
  await expect(balance).toBeEmpty();
});

test("Bitcoin and EVM connections keep separate accounts and disconnect independently", async ({ page }) => {
  await installWallets(page);
  respondToWallet(page, request => {
    expect(request).toMatchObject({ wallet: "evm", method: "wallet_revokePermissions", params: [{ eth_accounts: {} }] });
    return { result: null };
  });
  await stubNetwork(page);
  await installBitcoinWallet(page, "1BoatSLRHtKNngkdXEeobR76b53LETtpyT");
  await selectBitcoinRoute(page, "receive");
  await page.goto("/");
  await connectBitcoinWallet(page);
  const bridge = new BridgePage(page);
  await bridge.setChain("Ethereum");
  const evm = page.locator('[data-wallet="evm"] .wallet-pill');
  // The injected EVM transport can restore an already-authorized account.
  if ((await evm.getAttribute("data-connected")) !== "true") {
    await evm.click();
    await page.getByText("Browser test wallet", { exact: true }).click();
  }
  await expect(evm).toHaveAttribute("data-connected", "true");
  await expect(evm).toContainText("0xE2E0");

  await bridge.setChain("Bitcoin");
  await page.getByRole("button", { name: "Bitcoin wallet menu" }).click();
  await page.getByRole("menuitem", { name: "Forget in app" }).click();
  await expect(page.getByRole("button", { name: "Connect Bitcoin wallet", exact: true })).toBeVisible();
  await bridge.setChain("Ethereum");
  await expect(evm).toHaveAttribute("data-connected", "true");
  await expect(evm).toContainText("0xE2E0");

  await bridge.setChain("Bitcoin");
  await connectBitcoinWallet(page);
  await bridge.setChain("Ethereum");
  await evm.click();
  await page.getByRole("menuitem", { name: "Forget in app" }).click();
  await expect(evm).toHaveAttribute("data-connected", "false");
  await bridge.setChain("Bitcoin");
  await expect(page.getByRole("button", { name: "Bitcoin wallet menu" })).toContainText("1BoatS");
  expect(await walletRequests(page)).toEqual([
    { wallet: "evm", method: "wallet_revokePermissions", params: [{ eth_accounts: {} }], chainId: "0xaa36a7" },
  ]);
});

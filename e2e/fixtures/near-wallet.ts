import { expect, type BrowserContext, type Page, type WebSocketRoute } from "@playwright/test";
import type SignClient from "@walletconnect/sign-client";
import { createHash } from "node:crypto";
import { join, dirname } from "node:path";

type RelayMessage = { topic: string; message: string; publishedAt: number };
type WalletRequest = { method: string; params: Record<string, unknown> };
declare global {
  interface Window {
    "@walletconnect/sign-client": { SignClient: typeof SignClient };
    nearPeer: SignClient;
    answerNearRequest: (request: WalletRequest) => Promise<unknown>;
  }
}

/** Route opaque encrypted messages between two real SignClients without a public relay or project key. */
async function localRelay(context: BrowserContext) {
  const subs = new Map<string, Set<WebSocketRoute>>();
  const history = new Map<string, RelayMessage[]>();
  let notification = 1;
  function deliver(socket: WebSocketRoute, data: RelayMessage) {
    socket.send(JSON.stringify({ jsonrpc: "2.0", id: notification++, method: "irn_subscription",
      params: { id: createHash("sha256").update(data.topic).digest("hex"), data } }));
  }
  await context.routeWebSocket(/wss:\/\/relay\.walletconnect\.(org|com)/, socket => {
    function subscribe(topic: string) {
      const sockets = subs.get(topic) ?? new Set();
      sockets.add(socket);
      subs.set(topic, sockets);
      return createHash("sha256").update(topic).digest("hex");
    }
    function publish(topic: string, message: string) {
      const data = { topic, message, publishedAt: Date.now() };
      history.set(topic, [...(history.get(topic) ?? []), data]);
      for (const target of subs.get(topic) ?? []) if (target !== socket) deliver(target, data);
    }
    socket.onClose(() => subs.forEach(sockets => sockets.delete(socket)));
    socket.onMessage(raw => {
      const { id, method, params } = JSON.parse(raw.toString());
      if (!method) return;
      const reply = (result: unknown) => socket.send(JSON.stringify({ jsonrpc: "2.0", id, result }));
      if (method === "irn_subscribe" || method === "irn_batchSubscribe") {
        const topics: string[] = params.topics ?? [params.topic];
        const ids = topics.map(subscribe);
        reply(method === "irn_subscribe" ? ids[0] : ids);
        for (const topic of topics) for (const data of history.get(topic) ?? []) deliver(socket, data);
      } else if (method === "wc_proposeSession") {
        subscribe(params.pairingTopic);
        reply(true);
        publish(params.pairingTopic, params.sessionProposal);
      } else if (method === "wc_approveSession") {
        subscribe(params.sessionTopic);
        reply(true);
        publish(params.pairingTopic, params.sessionProposalResponse);
        publish(params.sessionTopic, params.sessionSettlementRequest);
      } else if (method === "irn_publish") {
        reply(true);
        publish(params.topic, params.message);
      } else if (method === "irn_batchFetchMessages") {
        reply({ messages: [], hasMore: false });
      } else {
        reply(true);
      }
    });
  });
}

export async function nearWalletPeer(page: Page, address: string, methods: string[], time: string,
  answer: (request: WalletRequest) => Promise<unknown> | unknown, namespace: "near" | "near:mainnet") {
  await localRelay(page.context());
  const peer = await page.context().newPage();
  await peer.route("https://wallet.test/", route => route.fulfill({ contentType: "text/html", body: "<title>NEAR test wallet</title>" }));
  await peer.goto("https://wallet.test/");
  await peer.clock.setFixedTime(new Date(time));
  await peer.exposeFunction("answerNearRequest", answer);
  await peer.addScriptTag({ path: join(dirname(require.resolve("@walletconnect/sign-client")), "index.umd.js") });
  await peer.evaluate(async ({ address, methods, namespace }) => {
    const client = await window["@walletconnect/sign-client"].SignClient.init({
      projectId: "00000000000000000000000000000000",
      metadata: { name: "NEAR test wallet", description: "", url: location.origin, icons: [] },
    });
    window.nearPeer = client;
    client.on("session_proposal", async ({ id, params }) => {
      if (!params.optionalNamespaces?.near?.chains?.includes("near:mainnet") ||
          !params.optionalNamespaces.near.methods.includes("near_signTransaction")) throw new Error("Missing NEAR proposal");
      await client.approve({ id, namespaces: { [namespace]: { accounts: [`near:mainnet:${address}`], methods, events: ["accountsChanged", "chainChanged"] } } });
    });
    client.on("session_request", async ({ id, topic, params }) => {
      if (params.chainId !== "near:mainnet") throw new Error("Unexpected signing chain");
      const result = await window.answerNearRequest(params.request);
      await client.respond({ topic, response: { id, jsonrpc: "2.0", result } });
    });
  }, { address, methods, namespace });
  return {
    async connect() {
      await page.getByRole("button", { name: "Connect NEAR wallet" }).click();
      const qr = page.locator("wui-qr-code[uri^='wc:']");
      if (!await qr.count()) await page.getByText("WalletConnect", { exact: true }).first().click();
      await expect(qr).toHaveAttribute("uri", /^wc:/);
      const uri = await qr.getAttribute("uri");
      await peer.evaluate(async uri => { await window.nearPeer.pair({ uri: uri! }); }, uri);
      await expect(page.getByRole("button", { name: "NEAR wallet menu" })).toHaveAttribute("data-connected", "true");
    },
    async updateMethods(methods: string[]) {
      await peer.evaluate(async ({ namespace, methods }) => {
        const client = window.nearPeer;
        const { topic, namespaces } = client.session.getAll()[0];
        const update = await client.update({ topic, namespaces: { ...namespaces,
          [namespace]: { ...namespaces[namespace], methods },
        } });
        await Promise.race([
          update.acknowledged(),
          new Promise((_, reject) => setTimeout(() => reject(new Error("NEAR wallet update was not acknowledged")), 5_000)),
        ]);
      }, { namespace, methods });
    },
    async changeAccount(next: string) {
      await peer.evaluate(async ({ account, namespace }) => {
        const client = window.nearPeer;
        const { topic, namespaces } = client.session.getAll()[0];
        const update = await client.update({ topic, namespaces: { ...namespaces,
          [namespace]: { ...namespaces[namespace], accounts: [`near:mainnet:${account}`] },
        } });
        await update.acknowledged();
        await client.emit({ topic, chainId: "near:mainnet", event: { name: "accountsChanged", data: [account] } });
      }, { account: next, namespace });
    },
  };
}

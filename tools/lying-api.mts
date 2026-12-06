// The apps against APIs that lie (audit 11-13). li.quest and api.morpho.org are hints: what a wallet is asked to sign
// must be checked here or on chain. No network: fetch and the chain are faked.
//   npx tsx tools/lying-api.mts
import { encodeFunctionData, parseAbi, parseEther, zeroAddress, type Address, type Hex } from "viem";
import { LIFI_DIAMOND, LSTS, stakeQuote, unstakeQuote, type Row } from "../src/stake/sources";
import { USDC } from "../src/morpho/contracts";
import { loadSources } from "../src/earn/sources";
import { ASSETS, loadMarkets } from "../src/borrow/sources";

let fails = 0;
const ok = (c: boolean, m: string) => (console.log(`${c ? "PASS" : "FAIL"} ${m}`), c || fails++);
const safe: Address = "0x000000000000000000000000000000000000bEEF";
const thief: Address = "0x00000000000000000000000000000000000bad00";
let answer: (url: string, body: any) => any = () => null;
globalThis.fetch = (async (u: any, init?: any) => {
  const j = answer(String(u), init?.body ? JSON.parse(init.body) : null);
  return { ok: j !== null, status: j === null ? 500 : 200, json: async () => j };
}) as any;

// ---- Stake ETH: LI.FI's calldata
const S = "(address callTo, address approveTo, address sendingAssetId, address receivingAssetId, uint256 fromAmount, bytes callData, bool requiresDeposit)";
const lifiAbi = parseAbi([
  `function swapTokensMultipleV3NativeToERC20(bytes32 id, string integrator, string referrer, address receiver, uint256 minOut, ${S}[] swaps) payable`,
  `function swapTokensMultipleV3ERC20ToNative(bytes32 id, string integrator, string referrer, address receiver, uint256 minOut, ${S}[] swaps)`,
  "function somethingElse(address receiver, uint256 minOut)",
]);
const r: Row = { ...LSTS[8453][1], apy: 0.03, ethPerToken: parseEther("1.1"), tvlEth: 1 };
const amt = parseEther("1");
const fair = (amt * 10n ** 18n) / r.ethPerToken; // tokens 1 ETH is worth
const dex: Address = "0xC87De04e2EC1F4282dFF2933A2D58199f688fC3d";
type Lie = { value?: bigint; receiver?: Address; min?: bigint; out?: bigint; fn?: string; from?: bigint; coin?: Address; to?: Address; approval?: Address };
const quote = (stake: boolean, lie: Lie = {}) => {
  const min = lie.min ?? ((stake ? fair : amt * 11n / 10n) * 99n) / 100n;
  const a = stake ? zeroAddress : r.coin, b = lie.coin ?? (stake ? r.coin : zeroAddress);
  const swaps = [{ callTo: dex, approveTo: dex, sendingAssetId: a, receivingAssetId: b, fromAmount: lie.from ?? amt, callData: "0x" as Hex, requiresDeposit: true }];
  const data = lie.fn
    ? encodeFunctionData({ abi: lifiAbi, functionName: "somethingElse", args: [safe, min] })
    : encodeFunctionData({ abi: lifiAbi, functionName: stake ? "swapTokensMultipleV3NativeToERC20" : "swapTokensMultipleV3ERC20ToNative", args: [("0x" + "11".repeat(32)) as Hex, "instant-wallet", "", lie.receiver ?? safe, min, swaps] });
  return { transactionRequest: { to: lie.to ?? LIFI_DIAMOND, data, value: "0x" + (lie.value ?? (stake ? amt : 0n)).toString(16) }, estimate: { toAmount: String(lie.out ?? (min * 1005n) / 1000n), toAmountMin: String(lie.out ?? min), approvalAddress: lie.approval ?? LIFI_DIAMOND }, tool: "x" };
};
const none = {} as any;
const tryQuote = async (stake: boolean, lie: Lie) => {
  answer = () => quote(stake, lie);
  try {
    const q = await (stake ? stakeQuote(none, 8453, safe, r, amt) : unstakeQuote(8453, safe, r, amt));
    return q;
  } catch (e) {
    return (e as Error).message;
  }
};
const refused = async (stake: boolean, lie: Lie, what: string) => {
  const q = await tryQuote(stake, lie);
  ok(typeof q === "string", `${what}: ${typeof q === "string" ? `refused (${q})` : "SENT TO THE WALLET"}`);
};
let q = await tryQuote(true, {});
ok(typeof q !== "string" && q.calls.length === 1 && q.calls[0].value === amt, `an honest stake quote passes (${typeof q === "string" ? q : "1 call"})`);
ok(typeof q !== "string" && q.min === (fair * 99n) / 100n, "the least you get is read from the calldata, not the API's word");
q = await tryQuote(false, {});
ok(typeof q !== "string" && q.calls.length === 2 && !q.calls[1].value, `an honest unstake quote passes (${typeof q === "string" ? q : "approve + swap"})`);
await refused(true, { value: amt * 5n }, "stake 1 ETH, the API sets value to 5 ETH");
await refused(false, { value: amt }, "unstake, the API adds 1 ETH of value");
await refused(true, { receiver: thief }, "the token goes to someone else");
await refused(false, { receiver: thief }, "the ETH goes to someone else");
await refused(true, { min: 1n }, "stake with a least-out of 1 wei");
await refused(false, { min: 1n }, "unstake with a least-out of 1 wei");
await refused(true, { min: (fair * 90n) / 100n }, "stake that can lose 10%");
await refused(true, { min: (fair * 96n) / 100n, out: fair * 2n }, "the API says you get twice what the calldata promises");
await refused(true, { fn: "x" }, "a LI.FI function the app can't read");
await refused(false, { from: amt * 2n }, "unstake 1, the calldata takes 2");
await refused(true, { coin: USDC[8453] }, "stake cbETH, the calldata buys another token");
await refused(true, { to: thief }, "another contract");
await refused(false, { approval: thief }, "an approval for another contract");

// ---- Earn: a vault the API made up
const GOOD: Address = "0xeE8F4eC5672F09119b96Ab6fB59C27E1b7e44b61", FAKE: Address = "0x00000000000000000000000000000000000fa4e0", WRONG: Address = "0x00000000000000000000000000000000000fa4e1";
const vault = (address: string, name: string) => ({ address, name, state: { totalAssets: "1000000000", totalAssetsUsd: 1000, netApy: 0.05, curators: [{ name: "c" }] } });
answer = () => ({ data: { vaults: { items: [vault(FAKE, "Fake"), vault(GOOD, "Good"), vault(WRONG, "Wrong coin"), vault("not an address", "Junk")] } } });
const chain = (extra: (a: any) => any) =>
  ({
    getBlockNumber: async () => 100_000_000n,
    readContract: async (a: any) => {
      const v = extra(a);
      if (v === undefined) throw new Error(`no ${a.functionName}`);
      return v;
    },
  }) as any;
const made = (v: string) => [GOOD, WRONG].some(x => x.toLowerCase() === v.toLowerCase());
const list = await loadSources(
  chain(a => (a.functionName === "isMetaMorpho" ? made(a.args[0]) : a.functionName === "asset" ? (a.address === WRONG ? ASSETS[8453].cbBTC!.addr : USDC[8453]) : a.functionName === "maxDeposit" ? 5n : undefined)),
  8453,
  "USDC",
);
ok(list.some(s => s.address === GOOD), "a vault Morpho's factory made is listed");
ok(!list.some(s => s.address === FAKE), "a vault the factory doesn't know is not listed");
ok(!list.some(s => s.address === WRONG), "a real vault of another coin is not listed");
ok(list.length === 1, `nothing else (${list.map(s => s.name)})`);

// ---- Borrow: a market the API made up (the right coins, its own oracle)
const EVIL = ("0x" + "ee".repeat(32)) as Hex;
const usdc = ASSETS[8453].USDC!, weth = ASSETS[8453].ETH!;
answer = () => ({ data: { markets: { items: [{ marketId: EVIL, state: { borrowApy: 0.001 } }] } } });
const real = { oracle: "0xFEa2D58cEfCb9fcb597723c6bAE66fFE4193aFE4", irm: "0x46415998764C29aB2a25CbeA6254146D50D22687" };
const mk = await loadMarkets(
  chain(a =>
    a.functionName === "idToMarketParams"
      ? [usdc.addr, weth.addr, a.args[0] === EVIL ? thief : real.oracle, real.irm, 860_000_000_000_000_000n]
      : a.functionName === "market"
        ? [10n ** 12n, 1n, 10n ** 11n, 1n, 0n, 0n]
        : a.functionName === "price"
          ? 3000n * 10n ** 24n
          : undefined,
  ),
  8453,
  usdc,
  weth,
);
const m = mk.find(x => x.kind === "morpho");
ok(!m || m.morpho!.id !== EVIL, `a market id the API made up is not used (${m ? m.morpho!.id.slice(0, 10) : "no Morpho row"})`);
ok(!m || m.morpho!.params.oracle !== thief, "its oracle is not used");
ok(!!m && m.morpho!.params.oracle === real.oracle, "the known market is offered instead");
ok(!m || m.apy === null, "and the made-up market's rate isn't shown on it");

// ---- ENS: a name someone pointed here, whose resolver sends the browser to their server
{
  const { createPublicClient, custom, encodeErrorResult, parseAbi: abi } = await import("viem");
  const { mainnet } = await import("viem/chains");
  const { UNIVERSAL_RESOLVER } = await import("../src/ens/contracts");
  const { pointsTo } = await import("../src/ens/lookup");
  const lookup = encodeErrorResult({
    abi: abi(["error OffchainLookup(address sender, string[] urls, bytes callData, bytes4 callbackFunction, bytes extraData)"]),
    errorName: "OffchainLookup",
    args: [UNIVERSAL_RESOLVER, ["https://evil.example/{sender}/{data}.json"], "0x1234", "0x12345678", "0x"],
  });
  const fetched: string[] = [];
  answer = u => (fetched.push(u), { data: "0x" });
  const rpc = async ({ method }: { method: string }) => {
    if (method === "eth_call") throw Object.assign(new Error("execution reverted"), { code: 3, data: lookup });
    if (method === "eth_chainId") return "0x1";
    throw new Error(`no ${method}`);
  };
  const client = createPublicClient({ chain: mainnet, transport: custom({ request: rpc as any }, { retryCount: 0 }) }) as any;
  await client.getEnsAddress({ name: "evil.eth", universalResolverAddress: UNIVERSAL_RESOLVER }).catch(() => null);
  ok(fetched.length > 0, `(the test's own check) a plain lookup of this name does call its server (${fetched.length} fetches)`);
  fetched.length = 0;
  const to = await pointsTo(client, "evil.eth").catch(() => null);
  ok(fetched.length === 0, `a name from the list is looked up on chain only: its server isn't called (${fetched[0] ?? "no fetch"})`);
  ok(to === null, "and it isn't offered");
}

// ---- Ladder: CoW's API lists the wallet's orders and takes new ones
{
  const { APP_DATA_HASH, NETS, announce, listed, orderOf, orderUid, steps } = await import("../src/ladder/cow");
  const o = orderOf(8453, "sell", steps("sell", parseEther("0.25"), 1050, 50, 1)[0], safe, 1_900_000_000);
  const row = (lie: Record<string, unknown> = {}) => ({ uid: orderUid(8453, o, safe), sellToken: o.sellToken, buyToken: o.buyToken, receiver: safe, sellAmount: o.sellAmount.toString(), buyAmount: o.buyAmount.toString(), validTo: o.validTo, appData: APP_DATA_HASH, feeAmount: "0", kind: "sell", partiallyFillable: false, signingScheme: "presign", status: "open", creationDate: "2026-12-06T00:00:00Z", ...lie });
  const list = async (lie?: Record<string, unknown>) => ((answer = () => [row(lie)]), (await listed(8453, safe)).length);
  ok((await list()) === 1 && (await listed(8453, safe))[0].price === 1050, "ladder: an honest step is listed at its price ($1,050)");
  ok((await list({ buyAmount: "1" })) === 0, "ladder: a step shown at another price than its id says is dropped");
  ok((await list({ sellAmount: parseEther("9").toString() })) === 0, "ladder: a step shown bigger than its id says is dropped");
  ok((await list({ receiver: thief })) === 0, "ladder: an order that pays someone else is dropped");
  ok((await list({ buyToken: NETS[8453].weth })) === 0, "ladder: an order in other coins is dropped");
  ok((await list({ appData: "0x" + "00".repeat(32) })) === 0, "ladder: another app's order is dropped");
  answer = () => orderUid(8453, { ...o, buyAmount: 1n }, safe);
  let threw = false;
  try { await announce(8453, [o], safe); } catch { threw = true; }
  ok(threw, "ladder: CoW answering with another order's id stops before anything is signed");
  answer = () => orderUid(8453, o, safe);
  await announce(8453, [o], safe);
  ok(true, "ladder: the right id goes on to the wallet");
}

console.log(fails ? `\n${fails} FAIL` : "\nall pass");
process.exit(fails ? 1 : 0);

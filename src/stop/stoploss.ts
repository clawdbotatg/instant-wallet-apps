import { type Address, type Hex, decodeAbiParameters, encodeAbiParameters, encodeFunctionData, keccak256, toHex } from "viem";
import type { Call } from "../tx";
import { NETS, VAULT_RELAYER, abi as coin, needs, type Held, type Order } from "../ladder/cow";
import { COMPOSABLE, abi, type Params } from "../daily/twap";

/**
 * Stop loss: sell this much ETH for USDC if ETH's price drops to a line. One standing order in CoW's ComposableCoW,
 * of its StopLoss kind. Nothing of ours is on chain and nothing of ours runs: CoW's watch tower asks the StopLoss
 * contract every block, and it says "sell" only while Chainlink's ETH price is at or under the line. A solver then
 * fills it, for no less than the floor. It fills once.
 *
 * The wallet must hold standing orders (a bar over the app), as for Daily. What bounds a stop is the approval: exactly
 * the ETH it sells, wrapped when the stop is placed.
 */
export const STOP: Address = "0x412c36e5011cd2517016d243a2dfb37f73a242e7";
/** How long a stop waits. */
export const VALID_S = 180 * 24 * 3600;
/** How old Chainlink's prices may be: over the USDC feed's own day between updates. */
export const STALE_S = 25 * 3600;
export const MAX_STOPS = 5;

export const APP_DATA = JSON.stringify({ appCode: "Instant Wallet Stop", metadata: { orderClass: { orderClass: "limit" } }, version: "1.3.0" });
export const APP_DATA_HASH = keccak256(toHex(APP_DATA));

/** Sell `sell` wei of ETH when ETH is at or under `line` dollars, for no less than `least` USDC in all. */
export type Stop = { sell: bigint; line: number; least: bigint; validTo: number };

const DATA = [
  { type: "address" }, { type: "address" }, { type: "uint256" }, { type: "uint256" }, { type: "bytes32" }, { type: "address" }, { type: "bool" },
  { type: "bool" }, { type: "uint32" }, { type: "address" }, { type: "address" }, { type: "int256" }, { type: "uint256" },
] as const;
/** A price in dollars, to the cent, as the contract's 18-decimal ETH-in-USDC rate. */
const strike = (line: number) => BigInt(Math.round(line * 100)) * 10n ** 16n;

export function paramsOf(chainId: number, s: Stop, safe: Address, salt: Hex): Params {
  const n = NETS[chainId];
  return { handler: STOP, salt, staticInput: encodeAbiParameters(DATA, [n.weth, n.usdc, s.sell, s.least, APP_DATA_HASH, safe, true, false, s.validTo, n.feed, n.usdcFeed, strike(s.line), BigInt(STALE_S)]) };
}

/** Read a standing order back. Null unless it is exactly a stop this app would make for this wallet. */
export function stopOf(chainId: number, x: Params, safe: Address): Stop | null {
  try {
    if (x.handler.toLowerCase() !== STOP.toLowerCase()) return null;
    const [, , sell, least, , receiver, , , validTo, , , k] = decodeAbiParameters(DATA, x.staticInput);
    if (receiver.toLowerCase() !== safe.toLowerCase() || k <= 0n || k % 10n ** 16n !== 0n) return null;
    const s: Stop = { sell, line: Number(k / 10n ** 16n) / 100, least, validTo };
    return paramsOf(chainId, s, safe, x.salt).staticInput === x.staticInput ? s : null;
  } catch {
    return null;
  }
}

/** The stop as the settlement contract will see it. */
export function orderOf(chainId: number, s: Stop, safe: Address): Order {
  const n = NETS[chainId];
  return { sellToken: n.weth, buyToken: n.usdc, receiver: safe, sellAmount: s.sell, buyAmount: s.least, validTo: s.validTo, appData: APP_DATA_HASH };
}

const call = (to: Address, a: any, functionName: any, args: any[], value?: bigint): Call => ({ to, value, data: encodeFunctionData({ abi: a, functionName, args } as any) });

/** The one transaction that places a stop: wrap the ETH that's missing, let CoW take that much more, place it. */
export function placeCalls(chainId: number, s: Stop, safe: Address, salt: Hex, h: Held): Call[] {
  const n = NETS[chainId];
  const { need, approve } = needs(h, s.sell, 0n);
  const calls: Call[] = [];
  if (need > h.coin) {
    if (need - h.coin > h.eth) throw new Error("That is more than you have.");
    calls.push(call(n.weth, coin, "deposit", [], need - h.coin));
  }
  if (approve) calls.push(call(n.weth, coin, "approve", [VAULT_RELAYER, need]));
  calls.push(call(COMPOSABLE, abi, "create", [paramsOf(chainId, s, safe, salt), true]));
  return calls;
}

/** Take a stop off: the order goes, what CoW may take drops by its ETH, and that ETH is unwrapped. */
export function removeCalls(chainId: number, hash: Hex, left: bigint, h: Held): Call[] {
  const n = NETS[chainId];
  const { need, approve } = needs(h, 0n, left);
  const calls = [call(COMPOSABLE, abi, "remove", [hash])];
  if (approve) calls.push(call(n.weth, coin, "approve", [VAULT_RELAYER, need]));
  const back = h.coin > need ? (h.coin - need < left ? h.coin - need : left) : 0n;
  if (back > 0n) calls.push(call(n.weth, coin, "withdraw", [back]));
  return calls;
}

/** CoW's API must know the words behind the order's app-data hash, or its watch tower can't post the order. */
export async function announce(chainId: number): Promise<void> {
  const r = await fetch(`https://api.cow.fi/${NETS[chainId].api}/api/v1/app_data/${APP_DATA_HASH}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ fullAppData: APP_DATA }), signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error("CoW didn't answer.");
}

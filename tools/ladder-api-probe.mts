// What does CoW's API take? No money: orders for an address that is nobody's, never switched on.
import { NETS, VALID_S, apiUrl, announce, listed, orderOf, orderUid, steps } from "../src/ladder/cow";
import { parseEther, type Address } from "viem";
const chainId = Number(process.env.CHAIN || 8453);
const safe = ("0x" + [...crypto.getRandomValues(new Uint8Array(20))].map(b => b.toString(16).padStart(2, "0")).join("")) as Address;
console.log("nobody", safe, apiUrl(chainId));
const now = Math.floor(Date.now() / 1000);
for (const days of [180, 364, 400]) {
  const o = orderOf(chainId, "sell", steps("sell", parseEther("0.25"), 50000 + days, 50, 1)[0], safe, now + days * 86400);
  try { await announce(chainId, [o], safe); console.log(days, "days: taken", orderUid(chainId, o, safe).slice(0, 12)); } catch (e: any) { console.log(days, "days:", e.message); }
}
const many = steps("sell", parseEther("0.25"), 60000, 50, 12).map(s => orderOf(chainId, "sell", s, safe, now + VALID_S));
for (const [i, o] of many.entries()) { try { await announce(chainId, [o], safe); } catch (e: any) { console.log("step", i + 1, "refused:", e.message); break; } if (i === many.length - 1) console.log("12 more steps taken"); }
const b = orderOf(chainId, "buy", steps("buy", 25_000000n, 500, 50, 1)[0], safe, now + VALID_S);
try { await announce(chainId, [b], safe); console.log("buy step taken"); } catch (e: any) { console.log("buy step:", e.message); }
await new Promise(r => setTimeout(r, 3000));
const l = await listed(chainId, safe);
console.log("listed", l.length, l.slice(0, 3).map(x => `${x.side} $${x.price} ${x.status}`), NETS[chainId].weth);

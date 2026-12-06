import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { usePublicClient } from "wagmi";
import { decodeEventLog, formatEther, formatUnits, pad, parseEther, parseUnits, toEventSelector, toHex, type Address, type Hex, type PublicClient } from "viem";
import { Box, Field, Gate, Get, Go, KV, Net, Only, Progress, Remove, Result, Row, Rows, Tabs } from "../ui";
import { errText, sendCalls, waitReceipt, type Call } from "../tx";
import { NETS, SETTLEMENT, VAULT_RELAYER, abi as coin, orderUid, promised, type Held, type Side } from "../ladder/cow";
import { COMPOSABLE, HANDLER, HANDLER_SLOT, MAX_PARTS, MAX_PLANS, abi, announce, cowDomain, hashOf, partOf, planOf, startCalls, stopCalls, type Params, type Plan } from "./twap";

export function DailyApp() {
  return (
    <Gate title="Daily">
      {({ address, chainId }) => (NETS[chainId] ? <Daily key={chainId} safe={address} chainId={chainId} /> : <Only app="Daily" nets={[8453, 1]} />)}
    </Gate>
  );
}

const EVERY = { Hour: 3600, Day: 86400, Week: 7 * 86400 } as const;
type Every = keyof typeof EVERY;
const CREATED = toEventSelector("ConditionalOrderCreated(address,(address,bytes32,bytes))");
/** How far back a plan can have started: the longest plan, in blocks. */
const BACK: Record<number, bigint> = { 1: 2_700_000n, 8453: 16_000_000n };

type Mine = Plan & { hash: Hex; start: number; done: number; got: bigint; left: bigint; over: boolean; next: number };

/**
 * The wallet's coins, the price, whether it can run a plan, and its plans. The plans come from ComposableCoW's own
 * events and count only while ComposableCoW still holds them; how many parts are bought comes from the settlement
 * contract, under ids worked out here.
 */
async function read(client: PublicClient, chainId: number, safe: Address) {
  const n = NETS[chainId];
  const latest = await client.getBlockNumber();
  const [eth, slot, r, logs] = await Promise.all([
    client.getBalance({ address: safe }),
    client.getStorageAt({ address: safe, slot: HANDLER_SLOT }),
    client.multicall({
      allowFailure: false,
      contracts: [
        { address: n.feed, abi: coin, functionName: "latestRoundData" },
        { address: n.weth, abi: coin, functionName: "balanceOf", args: [safe] },
        { address: n.usdc, abi: coin, functionName: "balanceOf", args: [safe] },
        { address: n.weth, abi: coin, functionName: "allowance", args: [safe, VAULT_RELAYER] },
        { address: n.usdc, abi: coin, functionName: "allowance", args: [safe, VAULT_RELAYER] },
        { address: HANDLER, abi, functionName: "domainVerifiers", args: [safe, cowDomain(chainId)] },
      ],
    }),
    (client.request as any)({ method: "eth_getLogs", params: [{ address: COMPOSABLE, topics: [CREATED, pad(safe).toLowerCase()], fromBlock: toHex(latest > BACK[chainId] ? latest - BACK[chainId] : 0n), toBlock: "latest" }] }).catch(() => null) as Promise<{ topics: Hex[]; data: Hex }[] | null>,
  ]);
  const ready = !!slot && BigInt(slot) === BigInt(HANDLER) && (r[5] as string).toLowerCase() === COMPOSABLE.toLowerCase();
  const found = new Map<Hex, { x: Params; p: Plan }>();
  for (const l of logs ?? []) {
    try {
      const x = (decodeEventLog({ abi, eventName: "ConditionalOrderCreated", topics: l.topics as any, data: l.data }).args as any).params as Params;
      const p = planOf(chainId, x, safe);
      if (p) found.set(hashOf(x), { x, p });
    } catch {
      // not one of ours
    }
  }
  const all = [...found.entries()];
  const st = all.length
    ? await client.multicall({
        allowFailure: false,
        contracts: all.flatMap(([hash]) => [
          { address: COMPOSABLE, abi, functionName: "singleOrders", args: [safe, hash] } as const,
          { address: COMPOSABLE, abi, functionName: "cabinet", args: [safe, hash] } as const,
        ]),
      })
    : [];
  const live = all.map(([hash, v], i) => ({ hash, p: v.p, on: st[i * 2] as boolean, start: Number(BigInt(st[i * 2 + 1] as Hex)) })).filter(v => v.on && v.start > 0);
  const now = Math.floor(Date.now() / 1000);
  const mine: Mine[] = [];
  for (const v of live) {
    // every part whose turn has come: is it bought?
    const turn = Math.min(v.p.parts, Math.floor((now - v.start) / v.p.every) + 1);
    const filled = turn > 0 ? await client.multicall({ allowFailure: false, contracts: Array.from({ length: turn }, (_, k) => ({ address: SETTLEMENT, abi: coin, functionName: "filledAmount", args: [orderUid(chainId, partOf(chainId, v.p, safe, v.start, k), safe)] }) as const) }) : [];
    const done = filled.filter(f => (f as bigint) >= v.p.each).length;
    const over = now >= v.start + v.p.parts * v.p.every;
    mine.push({ ...v.p, hash: v.hash, start: v.start, done, got: 0n, left: v.p.each * BigInt(v.p.parts - done), over, next: v.start + turn * v.p.every });
  }
  mine.sort((a, b) => b.start - a.start);
  const waiting = (side: Side) => mine.filter(o => o.side === side).reduce((a, o) => a + o.left, 0n);
  const held: Record<Side, Held> = {
    sell: { eth, coin: r[1] as bigint, allowance: r[3] as bigint, waiting: waiting("sell") },
    buy: { eth, coin: r[2] as bigint, allowance: r[4] as bigint, waiting: waiting("buy") },
  };
  return { price: Number((r[0] as readonly bigint[])[1]) / 1e8, held, mine, ready, listed: logs !== null };
}

function Daily({ safe, chainId }: { safe: Address; chainId: number }) {
  const client = usePublicClient({ chainId: chainId as 1 | 8453 }) as unknown as PublicClient;
  const [side, setSide] = useState<Side>("buy");
  const [each, setEach] = useState("");
  const [every, setEvery] = useState<Every>("Day");
  const [times, setTimes] = useState("30");
  const [limit, setLimit] = useState("");
  const [busy, setBusy] = useState(false);
  const [waiting, setWaiting] = useState<number | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text?: string } | null>(null);
  const [t0] = useState(Date.now);
  const q = useQuery({ queryKey: ["daily", chainId, safe], refetchInterval: 30_000, queryFn: () => read(client, chainId, safe) });
  const d = q.data;

  const buy = side === "buy";
  const n = Math.floor(Number(times));
  // the worst price a part may get when the box is empty: half again over today's (buy), a third under (sell)
  const auto = d ? Math.round(buy ? d.price * 1.5 : d.price / 1.5) : 0;
  const worst = limit ? Number(limit.replace(/,/g, "")) : auto;
  let amount: bigint | null = null;
  try {
    amount = each ? (buy ? parseUnits(each.replace(/,/g, ""), 6) : parseEther(each.replace(/,/g, ""))) : null;
  } catch {
    amount = null;
  }
  const cents = worst > 0 ? BigInt(Math.round(worst * 100)) : 0n;
  // USDC has 6 decimals, ETH 18: 1 ETH at $1 is 1e6 units for 1e18 wei
  const least = amount && cents > 0n ? (buy ? (amount * 10n ** 14n) / cents : (amount * cents) / 10n ** 14n) : 0n;
  const plan: Plan | null = amount && amount > 0n && least > 0n && n >= 2 && n <= MAX_PARTS ? { side, each: amount, least, parts: n, every: EVERY[every] } : null;
  const total = plan ? plan.each * BigInt(plan.parts) : 0n;
  const h = d?.held[side];
  const free = h ? (buy ? h.coin : h.eth + h.coin) - promised(h) : 0n;
  const have = free > 0n ? free : 0n;
  const past = !!d && worst > 0 && (buy ? worst < d.price : worst > d.price);
  const wrong =
    !d ? null
    : each && n > MAX_PARTS ? `${MAX_PARTS} times at most.`
    : each && n < 2 ? "Twice at least."
    : !plan ? null
    : past ? `ETH is ${buy ? "over" : "under"} that now. Nothing would ${buy ? "buy" : "sell"}.`
    : d.mine.length >= MAX_PLANS ? "Stop a plan first."
    : total > have ? "That is more than you have."
    : null;

  async function run(make: () => Promise<Call[]>) {
    setMsg(null);
    setBusy(true);
    try {
      const hash = await sendCalls(await make());
      setBusy(false);
      setWaiting(Date.now());
      const rc = await waitReceipt(client, hash);
      setMsg(rc.status === "success" ? { ok: true } : { ok: false, text: "It failed on chain." });
      if (rc.status === "success") setEach("");
      await q.refetch();
    } catch (e) {
      setMsg({ ok: false, text: errText(e) });
    } finally {
      setBusy(false);
      setWaiting(null);
    }
  }
  const start = () =>
    run(async () => {
      const now = await read(client, chainId, safe);
      if (!now.ready) throw new Error("Turn on repeating orders in Settings first.");
      await announce(chainId);
      return startCalls(chainId, plan!, safe, toHex(crypto.getRandomValues(new Uint8Array(32))), now.held[side]);
    });
  const stop = (o: Mine) =>
    run(async () => {
      const now = await read(client, chainId, safe);
      const cur = now.mine.find(m => m.hash === o.hash);
      if (!cur) throw new Error("That plan is already stopped.");
      return stopCalls(chainId, cur.side, cur.hash, cur.left, now.held[cur.side]);
    });

  const idle = !busy && waiting === null;
  const span = plan ? plan.parts * plan.every : 0;
  return (
    <div className="stack">
      <Tabs options={["buy", "sell"] as const} value={side} label={s => (s === "buy" ? "Buy ETH" : "Sell ETH")} onChange={s => (setSide(s), setEach(""), setLimit(""), setMsg(null))} />
      <p className="fine">
        ETH is <b>{d ? usd(d.price) : "…"}</b> on <Net chainId={chainId} />. You have <b>{h ? (buy ? `$${usdc(have)}` : eth(have)) : "…"}</b>
      </p>
      <div className="card stack">
        <Field name={buy ? "Spend each time" : "Sell each time"}>
          <Box inputMode="decimal" placeholder="0" unit={buy ? "USDC" : "ETH"} value={each} onChange={e => setEach(e.target.value)} />
        </Field>
        <Field name="Every">
          <Tabs options={["Hour", "Day", "Week"] as const} value={every} onChange={setEvery} />
        </Field>
        <Field name="Times">
          <Box inputMode="numeric" placeholder="30" value={times} onChange={e => setTimes(e.target.value)} />
        </Field>
        <Field name={buy ? "Never pay more than" : "Never sell under"}>
          <Box inputMode="decimal" placeholder={auto ? auto.toLocaleString("en-US") : "0"} unit="$ per ETH" value={limit} onChange={e => setLimit(e.target.value)} />
        </Field>
        {plan && <KV rows={[["In all", buy ? `${usdc(total)} USDC` : eth(total)], ["Over", long(span)]]} />}
        {wrong && <p className="err">{wrong}</p>}
        {d && !d.ready && <p className="err">Turn on repeating orders in the wallet&apos;s Settings first.</p>}
        {waiting !== null ? (
          <Progress startedAt={waiting} ms={chainId === 1 ? 20000 : 6000} label="Waiting for the network" />
        ) : (
          <Go busy={busy} disabled={!idle || !plan || !!wrong || !d?.ready} onClick={start}>
            Start
          </Go>
        )}
        <Result msg={msg} />
        <p className="fine">CoW Protocol {buy ? "buys" : "sells"} each time: its cost is in the price. A time the price is past your limit is skipped.</p>
      </div>
      {q.isLoading && <Progress startedAt={t0} ms={3000} label="Getting your plans" />}
      {d && !d.listed && <p className="err">Your plans can&apos;t be listed right now.</p>}
      {d && d.mine.length > 0 && (
        <>
          <h2>Your plans</h2>
          <Rows>
            {d.mine.map(o => (
              <Row
                key={o.hash}
                title={o.side === "buy" ? `Buy ETH with ${usdc(o.each)} USDC` : `Sell ${eth(o.each)}`}
                sub={`Every ${name(o.every)} · ${o.over ? "ended" : `next ${when(o.next)}`}`}
                right={o.done > 0 ? <Get>{`${o.done} of ${o.parts}`}</Get> : `0 of ${o.parts}`}
                end={<Remove label="Stop" disabled={!idle} onClick={() => stop(o)} />}
              />
            ))}
          </Rows>
        </>
      )}
    </div>
  );
}

const usd = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const usdc = (v: bigint) => Number(formatUnits(v, 6)).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const eth = (v: bigint) => `${Number(formatEther(v)).toLocaleString("en-US", { maximumFractionDigits: 6 })} ETH`;
const name = (s: number) => (s === 3600 ? "hour" : s === 86400 ? "day" : s === 7 * 86400 ? "week" : `${Math.round(s / 3600)} hours`);
const long = (s: number) => (s >= 2 * 86400 ? `${Math.round(s / 86400)} days` : `${Math.round(s / 3600)} hours`);
const when = (t: number) => {
  const s = t - Date.now() / 1000;
  return s <= 0 ? "now" : s < 3600 ? `in ${Math.max(1, Math.round(s / 60))} min` : s < 2 * 86400 ? `in ${Math.round(s / 3600)} h` : `in ${Math.round(s / 86400)} days`;
};

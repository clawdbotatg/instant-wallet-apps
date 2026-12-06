import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { usePublicClient } from "wagmi";
import { formatUnits, getAddress, isAddress, parseUnits, type Address, type PublicClient } from "viem";
import { Box, Field, Gate, Go, Net, Only, Progress, Remove, Result, Row, Rows, Tabs } from "../ui";
import { errText, sendCalls, waitReceipt, type Call } from "../tx";
import { NETS, abi as coin } from "../ladder/cow";
import { ETH, MAX_AMOUNT, MODULE, PERIODS, abi, allowanceOf, endCalls, giveCalls, takeCalls, type Allowance } from "./module";

export function AllowanceApp() {
  return (
    <Gate title="Allowance">
      {({ address, chainId }) => (NETS[chainId] ? <Allowances key={chainId} safe={address} chainId={chainId} /> : <Only app="Allowance" nets={[8453, 1]} />)}
    </Gate>
  );
}

type Period = keyof typeof PERIODS;
type Coin = "USDC" | "ETH";
type Given = Allowance & { who: Address };
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const per = (min: number) => (min === PERIODS.Day ? "a day" : min === PERIODS.Week ? "a week" : min === PERIODS.Month ? "a month" : min ? `every ${Math.round(min / 60)} h` : "once");

/** What `from` lets `to` take, as the module holds it, and whether the module is still on there. */
async function between(client: PublicClient, from: Address, to: Address): Promise<{ on: boolean; list: Allowance[] }> {
  const [on, tokens] = await Promise.all([
    client.readContract({ address: from, abi, functionName: "isModuleEnabled", args: [MODULE] }).catch(() => false),
    client.readContract({ address: MODULE, abi, functionName: "getTokens", args: [from, to] }),
  ]);
  const now = Date.now() / 1000;
  const raw = tokens.length ? await client.multicall({ allowFailure: false, contracts: tokens.map(t => ({ address: MODULE, abi, functionName: "getTokenAllowance", args: [from, to, t] }) as const) }) : [];
  return { on, list: tokens.map((t, i) => allowanceOf(t, raw[i] as readonly bigint[], now)).filter(a => a.amount > 0n) };
}

/** This wallet's side: is its module on, who it gives to, and what it holds. */
async function read(client: PublicClient, chainId: number, safe: Address) {
  const n = NETS[chainId];
  const [on, eth, usdc, [who]] = await Promise.all([
    client.readContract({ address: safe, abi, functionName: "isModuleEnabled", args: [MODULE] }).catch(() => false), // a wallet not yet on this network: off
    client.getBalance({ address: safe }),
    client.readContract({ address: n.usdc, abi: coin, functionName: "balanceOf", args: [safe] }),
    client.readContract({ address: MODULE, abi, functionName: "getDelegates", args: [safe, 0, 50] }),
  ]);
  const given: Given[] = (await Promise.all(who.map(async w => (await between(client, safe, w)).list.map(a => ({ ...a, who: w }))))).flat();
  return { on, eth, usdc, known: who.map(w => w.toLowerCase()), given };
}

function Allowances({ safe, chainId }: { safe: Address; chainId: number }) {
  const client = usePublicClient({ chainId: chainId as 1 | 8453 }) as unknown as PublicClient;
  const n = NETS[chainId];
  const [tab, setTab] = useState<"give" | "take">("give");
  const [to, setTo] = useState("");
  const [which, setWhich] = useState<Coin>("USDC");
  const [amt, setAmt] = useState("");
  const [every, setEvery] = useState<Period>("Week");
  const key = `iw.allowance.from.${chainId}.${safe.toLowerCase()}`;
  const [from, setFrom] = useState(() => {
    try {
      return localStorage.getItem(key) ?? "";
    } catch {
      return "";
    }
  });
  const [busy, setBusy] = useState(false);
  const [waiting, setWaiting] = useState<number | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text?: string } | null>(null);
  const [t0] = useState(Date.now);
  const q = useQuery({ queryKey: ["allowance", chainId, safe], refetchInterval: x => (x.state.data && !x.state.data.on ? 4_000 : 30_000), queryFn: () => read(client, chainId, safe) });
  const d = q.data;
  const giver = isAddress(from.trim()) ? getAddress(from.trim()) : null;
  const tq = useQuery({
    queryKey: ["allowance-from", chainId, safe, giver],
    enabled: tab === "take" && !!giver,
    refetchInterval: 30_000,
    queryFn: async () => {
      const b = await between(client, giver!, safe);
      // what can really be taken now: no more than they hold
      const [eth, usdc] = await Promise.all([client.getBalance({ address: giver! }), client.readContract({ address: n.usdc, abi: coin, functionName: "balanceOf", args: [giver!] })]);
      return { ...b, eth, usdc };
    },
  });

  const name = (t: Address): Coin | null => (t === ETH ? "ETH" : t.toLowerCase() === n.usdc.toLowerCase() ? "USDC" : null);
  const show = (t: Address, v: bigint) => (name(t) === "ETH" ? `${Number(formatUnits(v, 18)).toLocaleString("en-US", { maximumFractionDigits: 6 })} ETH` : name(t) === "USDC" ? `${Number(formatUnits(v, 6)).toLocaleString("en-US", { maximumFractionDigits: 2 })} USDC` : `${v} of ${short(t)}`);
  const who = isAddress(to.trim()) ? getAddress(to.trim()) : null;
  let amount: bigint | null = null;
  try {
    amount = amt ? parseUnits(amt.replace(/,/g, ""), which === "ETH" ? 18 : 6) : null;
  } catch {
    amount = null;
  }
  const token = which === "ETH" ? ETH : n.usdc;
  const wrong =
    to.trim() && !who ? "That isn't a wallet address."
    : who && who.toLowerCase() === safe.toLowerCase() ? "That is this wallet."
    : amount !== null && amount > MAX_AMOUNT ? "That is too much."
    : null;

  async function run(make: () => Promise<Call[]> | Call[]) {
    setMsg(null);
    setBusy(true);
    try {
      const hash = await sendCalls(await make());
      setBusy(false);
      setWaiting(Date.now());
      const rc = await waitReceipt(client, hash);
      setMsg(rc.status === "success" ? { ok: true } : { ok: false, text: "It failed on chain." });
      if (rc.status === "success") setAmt("");
      await Promise.all([q.refetch(), tab === "take" ? tq.refetch() : null]);
    } catch (e) {
      setMsg({ ok: false, text: errText(e) });
    } finally {
      setBusy(false);
      setWaiting(null);
    }
  }
  const give = () =>
    run(async () => {
      const now = await read(client, chainId, safe);
      if (!now.on) throw new Error("Turn on allowances first.");
      return giveCalls(who!, token, amount!, PERIODS[every], now.known.includes(who!.toLowerCase()));
    });
  const can = (a: Allowance) => {
    const has = a.token === ETH ? (tq.data?.eth ?? 0n) : a.token.toLowerCase() === n.usdc.toLowerCase() ? (tq.data?.usdc ?? 0n) : a.left;
    return a.left < has ? a.left : has;
  };
  const saveFrom = (v: string) => {
    setFrom(v);
    try {
      if (isAddress(v.trim())) localStorage.setItem(key, v.trim());
    } catch {
      // no storage here: it is asked again next time
    }
  };

  const idle = !busy && waiting === null;
  const bar = waiting !== null && <Progress startedAt={waiting} ms={chainId === 1 ? 20000 : 6000} label="Waiting for the network" />;
  return (
    <div className="stack">
      <Tabs options={["give", "take"] as const} value={tab} label={t => (t === "give" ? "Give" : "Take")} onChange={t => (setTab(t), setMsg(null))} />
      {tab === "give" ? (
        <>
          <p className="fine">
            On <Net chainId={chainId} />. You have <b>{d ? `${show(n.usdc, d.usdc)} and ${show(ETH, d.eth)}` : "…"}</b>
          </p>
          <div className="card stack">
            <Field name="Let this wallet take">
              <Box placeholder="0x…" autoCapitalize="off" autoCorrect="off" spellCheck={false} value={to} onChange={e => setTo(e.target.value)} />
            </Field>
            <Field name="Up to">
              <Box inputMode="decimal" placeholder="0" unit={which} value={amt} onChange={e => setAmt(e.target.value)} />
            </Field>
            <Tabs options={["USDC", "ETH"] as const} value={which} onChange={c => (setWhich(c), setAmt(""))} />
            <Field name="Every">
              <Tabs options={["Day", "Week", "Month"] as const} value={every} onChange={setEvery} />
            </Field>
            {wrong && <p className="err">{wrong}</p>}
            {d && !d.on && <p className="err">Turn on allowances.</p>}
            {bar || (
              <Go busy={busy} disabled={!idle || !who || !amount || amount <= 0n || !!wrong || !d?.on} onClick={give}>
                Give allowance
              </Go>
            )}
            <Result msg={msg} />
            <p className="fine">They take it themselves, when they want, from Allowance in their own wallet. What isn&apos;t taken doesn&apos;t add up. A month is 30 days.</p>
          </div>
          {q.isLoading && <Progress startedAt={t0} ms={3000} label="Getting your allowances" />}
          {d && d.given.length > 0 && (
            <>
              <h2>You give</h2>
              <Rows>
                {d.given.map(a => (
                  <Row key={a.who + a.token} title={`${show(a.token, a.amount)} ${per(a.everyMin)}`} sub={`to ${short(a.who)} · ${show(a.token, a.left)} left`} end={<Remove label="End" disabled={!idle} onClick={() => run(() => endCalls(a.who, a.token))} />} />
                ))}
              </Rows>
            </>
          )}
        </>
      ) : (
        <>
          <div className="card stack">
            <Field name="From this wallet">
              <Box placeholder="0x…" autoCapitalize="off" autoCorrect="off" spellCheck={false} value={from} onChange={e => saveFrom(e.target.value)} />
            </Field>
            {from.trim() && !giver && <p className="err">That isn&apos;t a wallet address.</p>}
            {giver && tq.isLoading && <Progress startedAt={t0} ms={3000} label="Looking" />}
            {tq.data && tq.data.list.length === 0 && <p className="fine">That wallet gives this one no allowance on <Net chainId={chainId} />.</p>}
            {tq.data && tq.data.list.length > 0 && !tq.data.on && <p className="err">That wallet turned its allowances off.</p>}
            {tq.data &&
              tq.data.list.map(a => (
                <div key={a.token} className="stack">
                  <Rows>
                    <Row title={`${show(a.token, a.amount)} ${per(a.everyMin)}`} sub={can(a) < a.left ? `they hold only ${show(a.token, can(a))}` : undefined} right={`${show(a.token, a.left)} left`} />
                  </Rows>
                  {!bar && (
                    <Go busy={busy} disabled={!idle || !tq.data!.on || can(a) <= 0n} onClick={() => run(() => takeCalls(giver!, a.token, can(a), safe))}>
                      Take {show(a.token, can(a))}
                    </Go>
                  )}
                </div>
              ))}
            {bar}
            <Result msg={msg} />
          </div>
        </>
      )}
    </div>
  );
}

import { AllowanceApp } from "./allowance/AllowanceApp";
import { BorrowApp } from "./borrow/BorrowApp";
import { EarnApp } from "./earn/EarnApp";
import { DailyApp } from "./daily/DailyApp";
import { LadderApp } from "./ladder/LadderApp";
import { EnsApp } from "./ens/EnsApp";
import { MorphoApp } from "./morpho/MorphoApp";
import { StopApp } from "./stop/StopApp";
import { StakeApp } from "./stake/StakeApp";
import { Page } from "./ui";

export function App() {
  const path = window.location.pathname.replace(/\/+$/, "") || "/";
  if (path === "/ens") return <EnsApp />;
  if (path === "/earn") return <EarnApp />;
  if (path === "/borrow") return <BorrowApp />;
  if (path === "/stake") return <StakeApp />;
  if (path === "/morpho") return <MorphoApp />;
  if (path === "/ladder") return <LadderApp />;
  if (path === "/daily") return <DailyApp />;
  if (path === "/stop") return <StopApp />;
  if (path === "/allowance") return <AllowanceApp />;
  return (
    <Page title="Instant Wallet Apps">
      <p className="big">
        Apps for <a href="https://instantwallet.io">Instant Wallet</a> and Safe{"{"}Wallet{"}"}.
      </p>
      <div className="card links">
        <div>
          <a href="/ens">ENS</a>: get a name like alice.eth
        </div>
        <div>
          <a href="/earn">Earn</a>: best interest on USDC or ETH (Aave, Compound, Spark, Morpho; ETH also lists staking)
        </div>
        <div>
          <a href="/borrow">Borrow</a>: borrow USDC, USDT or ETH (Aave, Compound, Morpho)
        </div>
        <div>
          <a href="/stake">Stake ETH</a>: earn on ETH (Lido, Coinbase, Rocket Pool)
        </div>
        <div>
          <a href="/morpho">Morpho</a>: earn interest on USDC
        </div>
        <div>
          <a href="/ladder">Ladder</a>: sell a little ETH each time its price steps up, or buy as it steps down (CoW)
        </div>
        <div>
          <a href="/daily">Daily</a>: buy a little ETH every day, or sell a little (CoW)
        </div>
        <div>
          <a href="/stop">Stop loss</a>: sell your ETH if its price drops to a line (CoW)
        </div>
        <div>
          <a href="/allowance">Allowance</a>: let another wallet take a set amount each day, week or month (Safe&apos;s allowance module)
        </div>
      </div>
    </Page>
  );
}

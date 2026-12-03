// dist/ (built and signed by .github/workflows/release.yml) as Vercel's ready-made output, .vercel/output: the
// files as they are, plus the headers. `vercel deploy --prebuilt` then serves these bytes and builds nothing, so
// what is served is what was signed.
//
// The content policy is the one in webcat.config.json, on every response, byte for byte (WebCat refuses a page
// whose header differs from the signed one). vercel.json says the same for a deploy by hand; this fails if not.
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const csp = JSON.parse(readFileSync("webcat.config.json", "utf8")).default_csp;
const byHand = JSON.parse(readFileSync("vercel.json", "utf8")).headers.find(h => h.source === "/(.*)")?.headers.find(h => h.key === "Content-Security-Policy")?.value;
if (byHand !== csp) {
  console.error("vercel.json's Content-Security-Policy is not webcat.config.json's default_csp");
  process.exit(1);
}
const open = { "Access-Control-Allow-Origin": "*" };
rmSync(".vercel/output", { recursive: true, force: true });
mkdirSync(".vercel/output", { recursive: true });
cpSync("dist", ".vercel/output/static", { recursive: true });
writeFileSync(
  ".vercel/output/config.json",
  JSON.stringify(
    {
      version: 3,
      routes: [
        { src: "/(.*)", headers: { "Content-Security-Policy": csp }, continue: true },
        // a wallet on another address reads an app's manifest and icon, and the site's WebCat files
        { src: "/(.*)/manifest\\.json", headers: { ...open, "Access-Control-Allow-Methods": "GET, OPTIONS", "Access-Control-Allow-Headers": "*" }, continue: true },
        { src: "/(.*)/icon\\.svg", headers: open, continue: true },
        { src: "/\\.well-known/webcat/(.*)", headers: open, continue: true },
        { handle: "filesystem" },
        // every route (/earn, /morpho) is the one page
        { src: "/(.*)", dest: "/index.html" },
      ],
    },
    null,
    2,
  ) + "\n",
);
console.log(".vercel/output ready");

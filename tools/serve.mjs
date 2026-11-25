// Serve the built apps (dist/) on this computer, for a wallet running here. No packages needed.
//
//   npm run build && node tools/serve.mjs          http://127.0.0.1:5174
//
// PORT              the port (5174)
// FRAMED_BY         the only page that may frame the apps, e.g. https://local.instantwallet.io (unset: any)
// NO_EXTERNAL_FILE  while that file is there (Instant Wallet's Settings → No external traffic), the browser is told
//                   the apps may talk to nobody else: no Morpho API, no LI.FI, no ENS index. The apps then use what
//                   they can read from the chain through the wallet (a saved list of Morpho vaults, no rates from
//                   Morpho's API).
import { createServer } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DIST = resolve(dirname(fileURLToPath(import.meta.url)), "..", "dist");
if (!existsSync(join(DIST, "index.html"))) {
  console.error("no dist/index.html: run `npm install && npm run build` first");
  process.exit(1);
}
const PORT = Number(process.env.PORT) || 5174;
const FRAMED_BY = process.env.FRAMED_BY || "";
const NO_EXT = process.env.NO_EXTERNAL_FILE || "";
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml",
  ".webp": "image/webp", ".png": "image/png", ".woff2": "font/woff2", ".woff": "font/woff", ".ico": "image/x-icon", ".map": "application/json" };

createServer((req, res) => {
  let path;
  try { path = normalize(decodeURIComponent(new URL(req.url || "/", "http://x").pathname)); } catch { res.writeHead(400); return res.end(); }
  let file = join(DIST, path);
  // every route (/earn, /morpho) is the one page; only a real file is served as itself
  if (!file.startsWith(DIST) || !existsSync(file) || !statSync(file).isFile()) file = join(DIST, "index.html");
  const head = { "content-type": TYPES[extname(file)] || "application/octet-stream", "cache-control": file.includes(`${DIST}/assets/`) ? "public, max-age=31536000, immutable" : "no-store" };
  // a wallet on another address reads /<app>/manifest.json and its icon
  if (/\/(manifest\.json|icon\.svg)$/.test(path)) head["access-control-allow-origin"] = "*";
  const csp = [];
  if (FRAMED_BY) csp.push(`frame-ancestors ${FRAMED_BY}`);
  if (NO_EXT && existsSync(NO_EXT)) csp.push("default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob:", "font-src 'self' data:", "connect-src 'self'", "form-action 'self'");
  if (csp.length) head["content-security-policy"] = csp.join("; ");
  res.writeHead(200, head);
  res.end(req.method === "HEAD" ? undefined : readFileSync(file));
}).listen(PORT, "127.0.0.1", () => console.log(`instant-wallet-apps on http://127.0.0.1:${PORT}${FRAMED_BY ? ` · framed by ${FRAMED_BY}` : ""}${NO_EXT ? ` · no external traffic while ${NO_EXT} is there` : ""}`));

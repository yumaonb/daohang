import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WEB_FILES = [
  "index.html", "login.html", "settings.html", "settings-site.html", "settings-devices.html", "settings-login-logs.html",
  "app.css", "login.css", "settings.css", "toast.css", "edit.css",
  "index.js", "login.js", "settings.js", "edit.js", "toast.js",
  "api.js", "navigation-cache.js"
];
const ROUTES = new Map([
  ["/", "index.html"],
  ["/login", "login.html"],
  ["/settings", "settings.html"],
  ["/settings/site", "settings-site.html"],
  ["/settings/devices", "settings-devices.html"],
  ["/settings/login-logs", "settings-login-logs.html"]
]);
const DEFAULT_TITLE = "自托管导航页";

function parseApiBase(value) {
  if (value === undefined || value === "") return "";
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("--api-base must be an absolute http(s) URL");
  }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("--api-base must be an http(s) URL without credentials, query, or fragment");
  }
  return url.href.replace(/\/$/, "");
}

function fingerprint(name, content) {
  const hash = createHash("sha256").update(content).digest("hex").slice(0, 16);
  return `${name.slice(0, name.lastIndexOf("."))}.${hash}${path.extname(name)}`;
}

function rewriteAssetReferences(text, assetMap) {
  return text.replace(/(["'(])\/assets\/([\w.-]+)(?:\?[^"')\s]*)?(["')])/g, (match, before, name, after) => {
    const outputName = assetMap.get(name);
    if (!outputName) throw new Error(`HTML/JS references non-allowlisted or missing asset: ${name}`);
    return `${before}/assets/${outputName}${after}`;
  });
}

function apiOrigin(apiBase) {
  return apiBase ? new URL(apiBase).origin : "";
}

function headersFile(origin) {
  const connect = origin ? `'self' ${origin}` : "'self'";
  const revalidate = [...ROUTES.keys()]
    .map((route) => `${route}\n  Cache-Control: public, max-age=0, must-revalidate`)
    .join("\n\n");
  return `/*\n  X-Content-Type-Options: nosniff\n  Referrer-Policy: strict-origin-when-cross-origin\n  X-Frame-Options: DENY\n  Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src ${connect}; object-src 'none'; base-uri 'self'; frame-ancestors 'none'\n\n${revalidate}\n\n/*.html\n  Cache-Control: public, max-age=0, must-revalidate\n\n/config.js\n  Cache-Control: public, max-age=0, must-revalidate\n\n/assets/*\n  Cache-Control: public, max-age=31536000, immutable\n`;
}

async function buildFrontend({ root = ROOT, outputDir = path.join(root, "dist", "pages"), apiBase = "" } = {}) {
  const resolvedRoot = await realpath(root);
  const resolvedOutput = path.resolve(outputDir);
  const pagesPath = path.join(resolvedRoot, "dist", "pages");
  if (resolvedOutput !== pagesPath) throw new Error("outputDir must be <repo>/dist/pages");
  const normalizedApiBase = parseApiBase(apiBase);
  const webRoot = path.join(resolvedRoot, "web");
  const entries = await readdir(webRoot, { withFileTypes: true });
  const available = new Set(entries.filter((entry) => entry.isFile()).map((entry) => entry.name));
  const source = new Map();
  for (const name of WEB_FILES) {
    if (!available.has(name)) continue;
    source.set(name, await readFile(path.join(webRoot, name)));
  }
  for (const required of ["index.html", "login.html", "settings.html", "settings-site.html", "settings-devices.html", "settings-login-logs.html"]) {
    if (!source.has(required)) throw new Error(`Required page is missing: web/${required}`);
  }

  const assets = new Map();
  const sourceAssets = new Map([...source].filter(([name]) => /\.(?:js|css)$/.test(name)));
  const assetOrder = [];
  const visiting = new Set();
  const visited = new Set();
  function visitAsset(name) {
    if (visited.has(name)) return;
    if (visiting.has(name)) throw new Error(`Cyclic asset reference involving ${name}`);
    visiting.add(name);
    const text = sourceAssets.get(name).toString("utf8");
    for (const match of text.matchAll(/\/assets\/([\w.-]+)/g)) {
      const dependency = match[1];
      if (!sourceAssets.has(dependency)) throw new Error(`Asset references non-allowlisted or missing asset: ${dependency}`);
      visitAsset(dependency);
    }
    visiting.delete(name);
    visited.add(name);
    assetOrder.push(name);
  }
  for (const name of sourceAssets.keys()) visitAsset(name);

  const parent = path.dirname(resolvedOutput);
  await mkdir(parent, { recursive: true });
  await rm(resolvedOutput, { recursive: true, force: true });
  await mkdir(path.join(resolvedOutput, "assets"), { recursive: true });

  for (const name of assetOrder) {
    const bytes = sourceAssets.get(name);
    const output = rewriteAssetReferences(bytes.toString("utf8"), assets);
    const outputName = fingerprint(name, output);
    assets.set(name, outputName);
    await writeFile(path.join(resolvedOutput, "assets", outputName), output);
  }

  for (const [route, page] of ROUTES) {
    const text = rewriteAssetReferences(source.get(page).toString("utf8"), assets)
      .replaceAll("__SITE_TITLE__", DEFAULT_TITLE);
    const configScript = '  <script src="/config.js" defer></script>\n';
    const html = text.replace(/(?=<script\b)/i, configScript);
    const outputPage = route === "/" ? page : `${route.slice(1)}.html`;
    const outputPath = path.join(resolvedOutput, outputPage);
    await mkdir(path.dirname(outputPath), { recursive: true });
    await writeFile(outputPath, html);
  }

  const config = {
    apiBase: normalizedApiBase,
    assets: Object.fromEntries(assets)
  };
  await writeFile(path.join(resolvedOutput, "config.js"), `window.NAV_CONFIG = Object.freeze(${JSON.stringify(config)});\n`);
  await writeFile(path.join(resolvedOutput, "404.html"), "<!doctype html><html lang=\"en\"><meta charset=\"utf-8\"><meta name=\"robots\" content=\"noindex\"><title>Not found</title><h1>Not found</h1></html>\n");
  await writeFile(path.join(resolvedOutput, "_headers"), headersFile(apiOrigin(normalizedApiBase)));
  return { outputDir: resolvedOutput, files: source.size, assets: assets.size };
}

function cliArgs(argv, env = process.env) {
  let apiBase;
  for (const argument of argv) {
    if (argument.startsWith("--api-base=")) apiBase = argument.slice("--api-base=".length);
    else throw new Error(`Unknown argument: ${argument}`);
  }
  return { apiBase: apiBase ?? env.API_BASE ?? "" };
}

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : "";
if (import.meta.url === invokedPath) {
  try {
    const result = await buildFrontend(cliArgs(process.argv.slice(2)));
    console.log(`Built ${result.assets} fingerprinted assets in ${result.outputDir}`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

export { buildFrontend, cliArgs, parseApiBase, rewriteAssetReferences };

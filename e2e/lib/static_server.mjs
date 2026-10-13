// Throwaway static server for the local-ui project: serves code/website at /
// and code/dashboard at /dashboard. Node builtins only.
import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { join, extname, resolve } from "node:path";

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml", ".json": "application/json", ".ico": "image/x-icon", ".webp": "image/webp" };

export async function startStaticServer(repoRoot) {
  const website = resolve(repoRoot, "code/website");
  const dashboard = resolve(repoRoot, "code/dashboard");
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    let base = website, path = decodeURIComponent(url.pathname);
    if (path === "/dashboard" || path.startsWith("/dashboard/")) { base = dashboard; path = path.replace(/^\/dashboard/, "") || "/"; }
    if (path.endsWith("/")) path += "index.html";
    const file = join(base, path);
    try {
      if (!file.startsWith(base)) throw new Error("outside root");
      const s = await stat(file);
      if (!s.isFile()) throw new Error("not a file");
      res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" });
      res.end(await readFile(file));
    } catch {
      res.writeHead(404); res.end("not found");
    }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise((r) => server.close(r)) };
}

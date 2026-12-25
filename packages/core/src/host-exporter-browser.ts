import type { HostExportIO, HostLayerCache } from "./host-exporter.ts";
import { createMemoryLayerCache } from "./host-exporter.ts";

/**
 * Minimal duck-typed interface matching unkernel's `MemoryFs` (works in Browser and Node).
 */
export interface MemoryFsLike {
  readFile(path: string): Uint8Array;
  writeFile(path: string, data: Uint8Array | string, mode?: number): void;
  mkdirp?(path: string, mode?: number): void;
  rm?(path: string, opts?: { recursive?: boolean; force?: boolean }): void;
}

async function webSha256Hex(data: Uint8Array): Promise<string> {
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  const digest = await crypto.subtle.digest("SHA-256", copy.buffer);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function webGzip(data: Uint8Array): Promise<Uint8Array> {
  const cs = new CompressionStream("gzip");
  const writer = cs.writable.getWriter();
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  void writer.write(copy).then(() => writer.close());
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = cs.readable.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

/**
 * Creates a Browser-compatible `HostExportIO` over unkernel's `MemoryFs`, using native
 * Web Crypto (`crypto.subtle`) and native `CompressionStream("gzip")` plus an in-memory layer cache.
 */
export function createBrowserHostExportIO(
  outFs: MemoryFsLike,
  layerCache: HostLayerCache = createMemoryLayerCache(),
): HostExportIO {
  const norm = (relPath: string) => "/" + relPath.replace(/^\/+/, "");
  return {
    async readOutFile(relPath: string): Promise<Uint8Array> {
      return outFs.readFile(norm(relPath));
    },
    async writeOutFile(relPath: string, data: Uint8Array): Promise<void> {
      const p = norm(relPath);
      const dir = p.slice(0, p.lastIndexOf("/"));
      if (dir && outFs.mkdirp) outFs.mkdirp(dir);
      outFs.writeFile(p, data);
    },
    async rmOut(relPath: string): Promise<void> {
      if (!relPath) return;
      try {
        outFs.rm?.(norm(relPath), { recursive: true, force: true });
      } catch {
        // Ignore if not present
      }
    },
    sha256Hex: webSha256Hex,
    gzip: webGzip,
    layerCache,
  };
}

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";
import type { HostExportIO, HostLayerCache } from "./host-exporter.ts";

const gzipAsync = promisify(zlib.gzip);

export const DEFAULT_LAYER_CACHE_DIR = path.join(
  os.tmpdir(),
  "buildpack82-layer-cache",
);

/**
 * Persistent disk-backed layer blob cache for immutable CNB runtime & launcher layers
 * (e.g. `google.nodejs.runtime/node`, `google.python.runtime/python`, `/cnb/lifecycle/launcher`).
 * Uses zero-copy hardlinks when the cache and output directory share a filesystem.
 */
export function createDiskLayerCache(
  cacheDir = DEFAULT_LAYER_CACHE_DIR,
): HostLayerCache {
  fs.mkdirSync(cacheDir, { recursive: true });

  const keyFile = (cacheKey: string) => {
    const hash = crypto.createHash("sha256").update(cacheKey).digest("hex");
    return {
      metaPath: path.join(cacheDir, `${hash}.json`),
      blobPath: path.join(cacheDir, `${hash}.tar.gz`),
    };
  };

  return {
    async get(cacheKey) {
      const { metaPath, blobPath } = keyFile(cacheKey);
      try {
        const metaRaw = await fs.promises.readFile(metaPath, "utf8");
        const meta = JSON.parse(metaRaw) as {
          digest: string;
          diffId: string;
          size: number;
        };
        const st = await fs.promises.stat(blobPath);
        if (st.size !== meta.size) return null;
        return {
          digest: meta.digest,
          diffId: meta.diffId,
          size: meta.size,
          getBytes: () => fs.promises.readFile(blobPath),
        };
      } catch {
        return null;
      }
    },

    async put(cacheKey, entry) {
      const { metaPath, blobPath } = keyFile(cacheKey);
      const tmpBlob = `${blobPath}.${process.pid}.${Date.now()}.tmp`;
      const tmpMeta = `${metaPath}.${process.pid}.${Date.now()}.tmp`;
      await fs.promises.writeFile(tmpBlob, entry.gzBytes);
      await fs.promises.rename(tmpBlob, blobPath);
      await fs.promises.writeFile(
        tmpMeta,
        JSON.stringify({
          digest: entry.digest,
          diffId: entry.diffId,
          size: entry.gzBytes.byteLength,
        }),
        "utf8",
      );
      await fs.promises.rename(tmpMeta, metaPath);
    },
  };
}

/**
 * Creates a Node.js `HostExportIO` backed by native `node:fs`, `node:crypto` (OpenSSL SHA-256),
 * and multi-threaded `node:zlib` (libuv threadpool gzip), plus optional disk-backed runtime layer caching.
 */
export function createNodeHostExportIO(
  hostOutDir: string,
  opts?: {
    layerCacheDir?: string | false;
    gzipLevel?: number;
  },
): HostExportIO {
  const absOut = path.resolve(hostOutDir);
  const gzipLevel = opts?.gzipLevel ?? 3;
  const rawCache =
    opts?.layerCacheDir === false
      ? undefined
      : createDiskLayerCache(opts?.layerCacheDir ?? DEFAULT_LAYER_CACHE_DIR);

  // Wrap disk cache so `copyToOut` can zero-copy hardlink blobs directly into `hostOutDir`.
  const layerCache: HostLayerCache | undefined = rawCache
    ? {
        async get(cacheKey) {
          const hit = await rawCache.get(cacheKey);
          if (!hit) return null;
          const cacheDir = opts?.layerCacheDir || DEFAULT_LAYER_CACHE_DIR;
          const hash = crypto
            .createHash("sha256")
            .update(cacheKey)
            .digest("hex");
          const blobPath = path.join(cacheDir, `${hash}.tar.gz`);
          return {
            ...hit,
            async copyToOut(relPath: string) {
              const dst = path.join(absOut, relPath);
              await fs.promises.mkdir(path.dirname(dst), { recursive: true });
              try {
                await fs.promises.rm(dst, { force: true });
                await fs.promises.link(blobPath, dst);
              } catch {
                await fs.promises.copyFile(blobPath, dst);
              }
            },
          };
        },
        put: rawCache.put,
      }
    : undefined;

  return {
    async readOutFile(relPath: string): Promise<Uint8Array> {
      return await fs.promises.readFile(path.join(absOut, relPath));
    },
    async writeOutFile(relPath: string, data: Uint8Array): Promise<void> {
      const full = path.join(absOut, relPath);
      await fs.promises.mkdir(path.dirname(full), { recursive: true });
      await fs.promises.writeFile(full, data);
    },
    async rmOut(relPath: string): Promise<void> {
      const target = relPath ? path.join(absOut, relPath) : absOut;
      await fs.promises.rm(target, { recursive: true, force: true });
      if (!relPath) {
        await fs.promises.mkdir(absOut, { recursive: true });
      }
    },
    async sha256Hex(data: Uint8Array): Promise<string> {
      return crypto.createHash("sha256").update(data).digest("hex");
    },
    async gzip(data: Uint8Array): Promise<Uint8Array> {
      return await gzipAsync(data, { level: gzipLevel });
    },
    layerCache,
  };
}

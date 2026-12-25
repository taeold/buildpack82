import fs from "node:fs";
import path from "node:path";
import { defineConfig, type Plugin } from "vite";

const DATA_DIR = path.resolve(__dirname, "../../data");

const isolationHeaders = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
};

function serveRangeFile(req: any, res: any, fp: string, contentType: string) {
  if (!fs.existsSync(fp)) {
    res.statusCode = 404;
    res.end(`not found: ${path.basename(fp)}`);
    return;
  }
  const stat = fs.statSync(fp);
  const total = stat.size;
  const etag = `"${path.basename(fp)}-${total}-${Math.floor(stat.mtimeMs)}"`;
  res.setHeader("Content-Type", contentType);
  res.setHeader("Accept-Ranges", "bytes");
  res.setHeader("ETag", etag);
  res.setHeader("Cache-Control", "public, max-age=3600");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");

  if (req.method === "HEAD") {
    res.setHeader("Content-Length", String(total));
    res.statusCode = 200;
    res.end();
    return;
  }

  const range = req.headers.range as string | undefined;
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!m) {
      res.statusCode = 416;
      res.end();
      return;
    }
    const start = m[1] ? Number(m[1]) : 0;
    const end = m[2] ? Math.min(total - 1, Number(m[2])) : total - 1;
    res.statusCode = 206;
    res.setHeader("Content-Range", `bytes ${start}-${end}/${total}`);
    res.setHeader("Content-Length", String(end - start + 1));
    fs.createReadStream(fp, { start, end }).pipe(res);
    return;
  }
  res.setHeader("Content-Length", String(total));
  res.statusCode = 200;
  fs.createReadStream(fp).pipe(res);
}

function serveLocalBuildpackDataPlugin(): Plugin {
  const attach = (server: { middlewares: { use: Function } }) => {
    server.middlewares.use((req: any, res: any, next: any) => {
      const [urlPath] = (req.url || "").split("?");
      if (urlPath === "/buildpack82-arm64.erofs") {
        serveRangeFile(
          req,
          res,
          path.join(DATA_DIR, "buildpack82-arm64.erofs"),
          "application/octet-stream",
        );
        return;
      }
      if (urlPath === "/webnextjs-arm64") {
        serveRangeFile(
          req,
          res,
          path.join(DATA_DIR, "webnextjs-bin", "webnextjs-arm64"),
          "application/octet-stream",
        );
        return;
      }
      next();
    });
  };
  return {
    name: "serve-buildpack82-data",
    configureServer: attach,
    configurePreviewServer: attach,
  };
}

export default defineConfig({
  plugins: [serveLocalBuildpackDataPlugin()],
  resolve: {
    alias: {
      "@buildpack82/core": path.resolve(__dirname, "../../packages/core/src/index.ts"),
    },
  },
  optimizeDeps: {
    exclude: ["unkernel", "unkernel/web"],
  },
  server: {
    headers: isolationHeaders,
    allowedHosts: true,
    fs: {
      allow: [
        path.resolve(__dirname, "../.."),
        "/home/exedev/.gemini/antigravity-cli/scratch/unoci/cli/node_modules/unkernel",
      ],
    },
  },
  preview: {
    headers: isolationHeaders,
    allowedHosts: true,
  },
  build: {
    target: "es2022",
  },
});

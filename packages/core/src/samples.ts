import type { SampleId, SampleProject } from "./types.ts";

export const SAMPLE_PROJECTS: Record<SampleId, SampleProject> = {
  vite: {
    id: "vite",
    label: "Vite",
    badge: "google.nodejs.bun + esbuild.wasm",
    description: "Vite 6 frontend bundled with WASI esbuild via kwwasi and served on Cloud Run PORT.",
    defaultEntryFile: "src/main.js",
    previewPath: "/",
    files: {
      "package.json": `{
  "name": "vite-buildpack82",
  "private": true,
  "type": "module",
  "scripts": {
    "build": "vite build",
    "start": "node server.mjs"
  },
  "devDependencies": {
    "vite": "6.3.5"
  }
}
`,
      "index.html": `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Vite on buildpack82</title>
  </head>
  <body style="font-family:ui-monospace,monospace;max-width:600px;margin:2.5rem auto;padding:0 1rem">
    <div id="app"></div>
    <script type="module" src="/src/main.js"></script>
  </body>
</html>
`,
      "src/main.js": `document.querySelector('#app').innerHTML = \`
  <h2>Vite on buildpack82</h2>
  <p>Bundled by real GCP Buildpacks + WASI esbuild (zero Docker).</p>
\`;
`,
      "server.mjs": `import http from "node:http";
import fs from "node:fs";
import path from "node:path";

const distDir = path.resolve("dist");
const port = Number(process.env.PORT || 8080);
const mime = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
};

http.createServer((req, res) => {
  const urlPath = (req.url || "/").split("?")[0];
  if (urlPath === "/api/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ok", app: "vite-buildpack82", runtime: process.version }));
    return;
  }
  const rel = urlPath === "/" ? "index.html" : urlPath.replace(/^\\/+/, "");
  const fp = path.join(distDir, rel);
  if (fs.existsSync(fp) && fs.statSync(fp).isFile()) {
    const ext = path.extname(fp);
    res.writeHead(200, { "Content-Type": mime[ext] || "application/octet-stream" });
    fs.createReadStream(fp).pipe(res);
    return;
  }
  res.writeHead(404, { "Content-Type": "text/plain" });
  res.end("not found");
}).listen(port, "0.0.0.0", () => {
  console.log(\`vite-buildpack82 listening on :\${port}\`);
});
`,
    },
  },

  express: {
    id: "express",
    label: "Express",
    badge: "google.nodejs.bun",
    description: "Express 5 JSON API packaged by GCP Node.js Bun Buildpack.",
    defaultEntryFile: "index.js",
    previewPath: "/",
    files: {
      "package.json": `{
  "name": "express-buildpack82",
  "private": true,
  "type": "module",
  "scripts": {
    "start": "node index.js"
  },
  "dependencies": {
    "express": "^5.1.0"
  }
}
`,
      "index.js": `import express from "express";

const app = express();
const port = Number(process.env.PORT || 8080);

app.get("/", (_req, res) => {
  res.json({
    message: "Hello from Express on buildpack82!",
    runtime: process.version,
    arch: \`\${process.platform}/\${process.arch}\`,
  });
});

app.get("/api/health", (_req, res) => {
  res.json({ status: "ok", runtime: process.version });
});

app.listen(port, "0.0.0.0", () => {
  console.log(\`express-buildpack82 listening on :\${port}\`);
});
`,
    },
  },

  hono: {
    id: "hono",
    label: "Hono",
    badge: "google.nodejs.bun",
    description: "Hono 4 web server running directly on Bun inside the exported OCI container.",
    defaultEntryFile: "index.js",
    previewPath: "/api/hello",
    files: {
      "package.json": `{
  "name": "hono-buildpack82",
  "private": true,
  "type": "module",
  "scripts": {
    "start": "bun run index.js"
  },
  "dependencies": {
    "hono": "^4.7.0"
  }
}
`,
      "index.js": `import { Hono } from "hono";

const app = new Hono();

app.get("/", (c) => c.text("Hello Hono on buildpack82!"));

app.get("/api/hello", (c) =>
  c.json({
    message: "Hello from Hono on buildpack82!",
    runtime: \`bun/\${typeof Bun !== "undefined" ? Bun.version : process.version}\`,
  }),
);

export default {
  port: Number(process.env.PORT || 8080),
  hostname: "0.0.0.0",
  fetch: app.fetch,
};
`,
    },
  },

  fastapi: {
    id: "fastapi",
    label: "FastAPI",
    badge: "google.python.uv",
    description: "FastAPI + Uvicorn ASGI service built with GCP Python UV Buildpack.",
    defaultEntryFile: "main.py",
    previewPath: "/",
    files: {
      "Procfile": `web: uvicorn main:app --host 0.0.0.0 --port $PORT
`,
      "requirements.txt": `fastapi==0.115.12
uvicorn==0.34.0
`,
      "main.py": `from fastapi import FastAPI
import platform
import sys

app = FastAPI()


@app.get("/")
def read_root():
    return {
        "message": "Hello from FastAPI on buildpack82!",
        "python": sys.version.split()[0],
        "arch": f"{platform.system().lower()}/{platform.machine()}",
    }


@app.get("/items/{item_id}")
def read_item(item_id: int, q: str | None = None):
    return {"item_id": item_id, "q": q}
`,
    },
  },

  go: {
    id: "go",
    label: "Go",
    badge: "google.go.build",
    description: "Stdlib HTTP JSON service compiled by GCP Go Buildpack (supports linux/arm64 + linux/amd64 Cloud Run cross-build).",
    defaultEntryFile: "main.go",
    previewPath: "/",
    files: {
      "go.mod": `module example.com/cloudrun-go

go 1.24
`,
      "main.go": `package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"runtime"
	"strings"
	"time"
)

type Status struct {
	Service   string \`json:"service"\`
	Language  string \`json:"language"\`
	GoVersion string \`json:"go_version"\`
	Arch      string \`json:"arch"\`
	Stack     string \`json:"stack"\`
	Timestamp string \`json:"timestamp"\`
	Message   string \`json:"message"\`
}

func handleConn(c net.Conn) {
	defer c.Close()
	r := bufio.NewReader(c)
	reqLine, err := r.ReadString('\\n')
	if err != nil {
		return
	}
	parts := strings.Fields(reqLine)
	reqPath := "/"
	if len(parts) >= 2 {
		reqPath = parts[1]
	}
	for {
		h, err := r.ReadString('\\n')
		if err != nil || strings.TrimSpace(h) == "" {
			break
		}
	}

	var body []byte
	if strings.HasPrefix(reqPath, "/health") {
		body, _ = json.Marshal(map[string]any{"status": "ok"})
	} else {
		payload := Status{
			Service:   "cloudrun-go",
			Language:  "Go",
			GoVersion: runtime.Version(),
			Arch:      runtime.GOOS + "/" + runtime.GOARCH,
			Stack:     "google.24 (buildpack82 / WASI + unkernel)",
			Timestamp: time.Now().UTC().Format(time.RFC3339),
			Message:   "Built with real GCP Buildpacks inside WebAssembly Linux.",
		}
		body, _ = json.MarshalIndent(payload, "", "  ")
		body = append(body, '\\n')
	}

	fmt.Fprintf(c, "HTTP/1.1 200 OK\\r\\nContent-Type: application/json\\r\\nContent-Length: %d\\r\\nConnection: close\\r\\n\\r\\n", len(body))
	_, _ = c.Write(body)
}

func main() {
	port := os.Getenv("PORT")
	if port == "" {
		port = "8080"
	}
	ln, err := net.Listen("tcp", ":"+port)
	if err != nil {
		fmt.Fprintf(os.Stderr, "listen error: %v\\n", err)
		os.Exit(1)
	}
	fmt.Printf("cloudrun-go listening on :%s (%s/%s)\\n", port, runtime.GOOS, runtime.GOARCH)
	for {
		c, err := ln.Accept()
		if err != nil {
			continue
		}
		go handleConn(c)
	}
}
`,
    },
  },

  nextjs: {
    id: "nextjs",
    label: "Next.js",
    badge: "google.nodejs.bun + Turbopack",
    description: "Next.js 16 App Router + API route with Bun install and Turbopack persistent build cache (requires --net=registries).",
    defaultEntryFile: "app/page.js",
    previewPath: "/api/hello",
    requiresNetwork: true,
    files: {
      "package.json": `{
  "name": "nextjs-buildpack82",
  "private": true,
  "scripts": {
    "build": "next build",
    "start": "next start -H 0.0.0.0 -p \${PORT:-8080}"
  },
  "dependencies": {
    "next": "16.2.4",
    "react": "19.2.4",
    "react-dom": "19.2.4"
  }
}
`,
      "next.config.mjs": `export default {
  experimental: {
    turbopackFileSystemCacheForBuild: true,
  },
};
`,
      "app/layout.js": `export const metadata = { title: "Next.js 16 on buildpack82" };
export default function RootLayout({ children }) {
  return (
    <html lang="en">
      <body style={{ fontFamily: "ui-monospace,monospace", maxWidth: 600, margin: "2.5rem auto", padding: "0 1rem" }}>
        {children}
      </body>
    </html>
  );
}
`,
      "app/page.js": `export default function Page() {
  return (
    <main>
      <h3>Next.js 16 on buildpack82</h3>
      <p>Built with real GCP Buildpacks + Bun + Turbopack inside WebAssembly Linux.</p>
      <p><a href="/api/hello">/api/hello</a></p>
    </main>
  );
}
`,
      "app/api/hello/route.js": `export async function GET() {
  return Response.json({
    message: "Hello from Next.js 16 on buildpack82!",
    node: process.version,
    arch: \`\${process.platform}/\${process.arch}\`,
  });
}
`,
    },
  },
};

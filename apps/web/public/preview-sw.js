const PREVIEW_PREFIX = "/__preview__";
const HOST_PATHS = new Set(["/", "/index.html", "/preview-sw.js", "/buildpack82-arm64.erofs", "/webnextjs-arm64"]);
const HOST_PREFIXES = ["/assets/", "/src/", "/@vite/", "/@fs/", "/node_modules/"];

let hostClientId = null;
const previewClients = new Set();

const ISOLATION_HEADERS = {
  "Cross-Origin-Embedder-Policy": "require-corp",
  "Cross-Origin-Resource-Policy": "same-origin",
};

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("message", (event) => {
  const data = event.data;
  if (!data || typeof data !== "object") return;
  if (data.type === "bp82-register" && event.source?.id) {
    hostClientId = event.source.id;
  } else if (data.type === "bp82-reset-preview") {
    previewClients.clear();
  }
});

function isHostAsset(pathname) {
  if (HOST_PATHS.has(pathname)) return true;
  for (const p of HOST_PREFIXES) {
    if (pathname.startsWith(p)) return true;
  }
  return false;
}

function isPreviewReferrer(referrer) {
  if (!referrer) return false;
  return referrer.startsWith(self.location.origin + PREVIEW_PREFIX);
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  const isDirectPreview =
    url.pathname === PREVIEW_PREFIX || url.pathname.startsWith(PREVIEW_PREFIX + "/");

  if (isDirectPreview) {
    if (event.resultingClientId) previewClients.add(event.resultingClientId);
    const subPath = (url.pathname.slice(PREVIEW_PREFIX.length) || "/") + url.search;
    event.respondWith(proxyRequest(req, subPath));
    return;
  }

  const fromPreview =
    (event.clientId && previewClients.has(event.clientId)) ||
    isPreviewReferrer(req.referrer);
  if (!fromPreview) {
    if (isHostAsset(url.pathname)) return;
    return;
  }

  if (event.clientId) previewClients.add(event.clientId);

  if (req.mode === "navigate" && req.method === "GET") {
    if (event.resultingClientId) previewClients.add(event.resultingClientId);
    event.respondWith(
      new Response(null, {
        status: 302,
        headers: {
          Location: self.location.origin + PREVIEW_PREFIX + url.pathname + url.search,
          ...ISOLATION_HEADERS,
        },
      }),
    );
    return;
  }

  event.respondWith(proxyRequest(req, url.pathname + url.search));
});

async function findHostClient() {
  if (hostClientId) {
    const c = await self.clients.get(hostClientId);
    if (c) return c;
  }
  const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  for (const c of all) {
    try {
      const u = new URL(c.url);
      if (!u.pathname.startsWith(PREVIEW_PREFIX)) {
        hostClientId = c.id;
        return c;
      }
    } catch {}
  }
  return null;
}

const ERROR_HEADERS = {
  "Content-Type": "text/plain; charset=utf-8",
  ...ISOLATION_HEADERS,
};

async function proxyRequest(req, targetPath) {
  const host = await findHostClient();
  if (!host) {
    return new Response("Host tab not found", { status: 503, headers: ERROR_HEADERS });
  }

  const headers = [];
  for (const [k, v] of req.headers.entries()) {
    const lk = k.toLowerCase();
    if (lk === "host" || lk === "connection" || lk === "content-length" || lk === "accept-encoding") {
      continue;
    }
    headers.push([k, v]);
  }

  let body = null;
  if (req.method !== "GET" && req.method !== "HEAD") {
    try {
      const ab = await req.arrayBuffer();
      if (ab.byteLength > 0) body = ab;
    } catch {}
  }

  const mc = new MessageChannel();
  const replyPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Preview request timed out")), 30000);
    mc.port1.onmessage = (ev) => {
      clearTimeout(timer);
      resolve(ev.data);
    };
  });

  const transfer = [mc.port2];
  if (body) transfer.push(body);
  host.postMessage(
    {
      type: "bp82-http",
      method: req.method,
      path: targetPath,
      headers,
      body,
    },
    transfer,
  );

  let resp;
  try {
    resp = await replyPromise;
  } catch (e) {
    return new Response(`Container request failed: ${e?.message || e}`, {
      status: 504,
      headers: ERROR_HEADERS,
    });
  }

  if (!resp || !resp.ok) {
    return new Response(resp?.error || "Container is not listening on :8080", {
      status: resp?.status || 502,
      headers: ERROR_HEADERS,
    });
  }

  const outHeaders = new Headers();
  for (const [k, v] of resp.headers || []) {
    const lk = k.toLowerCase();
    if (lk === "content-encoding" || lk === "transfer-encoding" || lk === "content-length") {
      continue;
    }
    if (lk === "location" && typeof v === "string" && v.startsWith("/") && !v.startsWith(PREVIEW_PREFIX)) {
      outHeaders.set("Location", PREVIEW_PREFIX + v);
      continue;
    }
    try {
      outHeaders.append(k, v);
    } catch {}
  }
  outHeaders.set("Cross-Origin-Embedder-Policy", "require-corp");
  outHeaders.set("Cross-Origin-Resource-Policy", "same-origin");
  outHeaders.set("Cache-Control", "no-store");

  const status = resp.status || 200;
  const nullBody = status === 101 || status === 204 || status === 205 || status === 304;
  return new Response(nullBody ? null : resp.body, {
    status,
    statusText: resp.statusText || "",
    headers: outHeaders,
  });
}

import { Terminal } from "./vendor/xterm/xterm.mjs";
import { FitAddon } from "./vendor/xterm/addon-fit.mjs";
import { WebLinksAddon } from "./vendor/xterm/addon-web-links.mjs";
import {
  checkSupport,
  connectGuest,
  createKernel,
  fetchOver,
  MemoryFs,
  serveWasiPrograms,
  sharedMemoryAvailable,
  type HostCommandContext,
  type KernelHandle,
  type Pty,
  type WasiExecServer,
} from "unkernel/web";
import {
  Buildpack82Engine,
  createBrowserHostExportIO,
  createMemoryLayerCache,
  SAMPLE_PROJECTS,
  type HostLayerCache,
  type OciImageSummary,
  type RunningAppHandle,
} from "@buildpack82/core";

const NEXTJS_SWC_URL = "http://swc-host.internal/rpc";
const NEXTJS_BUILD_ENV = {
  X_GOOGLE_NEXTJS_SWC_URL: NEXTJS_SWC_URL,
  X_GOOGLE_NEXTJS_BUILD_MODE: "compile",
  X_GOOGLE_NEXTJS_TYPECHECKER: "tsgo",
} as const;
const CUSTOM_ORDER_TOML = `# google.24 curated builder order with google.nodejs.webnextjs (X_GOOGLE_NEXTJS_SWC_URL + compile + tsgo)

[[order]]
  [[order.group]]
    id = "google.nodejs.runtime"
    version = "1.0.0"
  [[order.group]]
    id = "google.nodejs.webnextjs"
    version = "0.0.1"
    optional = true
  [[order.group]]
    id = "google.nodejs.bun"
    version = "0.1.0"
  [[order.group]]
    id = "google.config.entrypoint"
    version = "0.9.0"
    optional = true
  [[order.group]]
    id = "google.utils.label-image"
    version = "0.0.2"

[[order]]
  [[order.group]]
    id = "google.nodejs.runtime"
    version = "1.0.0"
  [[order.group]]
    id = "google.nodejs.webnextjs"
    version = "0.0.1"
    optional = true
  [[order.group]]
    id = "google.nodejs.npm"
    version = "1.1.1"
  [[order.group]]
    id = "google.config.entrypoint"
    version = "0.9.0"
    optional = true
  [[order.group]]
    id = "google.utils.label-image"
    version = "0.0.2"

[[order]]
  [[order.group]]
    id = "google.go.runtime"
    version = "0.9.1"
  [[order.group]]
    id = "google.go.gomod"
    version = "0.9.0"
  [[order.group]]
    id = "google.go.build"
    version = "0.9.0"
  [[order.group]]
    id = "google.config.entrypoint"
    version = "0.9.0"
    optional = true
  [[order.group]]
    id = "google.go.clear-source"
    version = "0.9.0"
    optional = true
  [[order.group]]
    id = "google.utils.label-image"
    version = "0.0.2"

[[order]]
  [[order.group]]
    id = "google.python.runtime"
    version = "0.9.1"
  [[order.group]]
    id = "google.python.uv"
    version = "0.1.0"
  [[order.group]]
    id = "google.config.entrypoint"
    version = "0.9.0"
    optional = true
  [[order.group]]
    id = "google.python.webserver"
    version = "0.9.1"
    optional = true
  [[order.group]]
    id = "google.utils.label-image"
    version = "0.0.2"
  [[order.group]]
    id = "google.python.link-runtime"
    version = "0.0.1"
    optional = true
`;

interface BuiltImageRecord {
  name: string;
  repo: string;
  tag: string;
  ociDir: string;
  memSubDir: string;
  durationMs: number;
  summary: OciImageSummary;
}

const $ = <T extends HTMLElement = HTMLElement>(id: string) =>
  document.getElementById(id) as T;

function parseImageRef(ref?: string) {
  const clean = (ref || "app:latest").replace(/[^a-zA-Z0-9._:/-]/g, "");
  const idx = clean.lastIndexOf(":");
  if (idx > 0) {
    return {
      name: clean,
      repo: clean.slice(0, idx),
      tag: clean.slice(idx + 1) || "latest",
    };
  }
  return { name: `${clean}:latest`, repo: clean, tag: "latest" };
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

function buildStarterTree(): Record<string, string> {
  const tree: Record<string, string> = {};
  for (const [id, sample] of Object.entries(SAMPLE_PROJECTS)) {
    for (const [rel, content] of Object.entries(sample.files)) {
      tree[`${id}/${rel}`] = content;
    }
  }
  return tree;
}

function encodeTarOctal(val: number, len: number): Uint8Array {
  const s = Math.max(0, Math.floor(val)).toString(8).padStart(len - 1, "0") + "\0";
  return new TextEncoder().encode(s.slice(s.length - len));
}

function makeTarHeader(name: string, size: number, typeFlag: string): Uint8Array {
  const enc = new TextEncoder();
  const h = new Uint8Array(512);
  h.set(enc.encode(name).subarray(0, 100), 0);
  h.set(enc.encode(typeFlag === "5" ? "0000755\0" : "0000644\0"), 100);
  h.set(enc.encode("0000000\0"), 108);
  h.set(enc.encode("0000000\0"), 116);
  h.set(encodeTarOctal(size, 12), 124);
  h.set(encodeTarOctal(0, 12), 136);
  h.fill(0x20, 148, 156);
  h[156] = typeFlag.charCodeAt(0);
  h.set(enc.encode("ustar\0"), 257);
  h.set(enc.encode("00"), 263);
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += h[i];
  const chk = sum.toString(8).padStart(6, "0") + "\0 ";
  h.set(enc.encode(chk), 148);
  return h;
}

function packMemoryFsSubdirToTar(fs: MemoryFs, rootDir: string): Uint8Array {
  const chunks: Uint8Array[] = [];
  const walk = (absDir: string, relPrefix: string) => {
    let entries: string[];
    try {
      entries = fs.list(absDir).sort();
    } catch {
      return;
    }
    for (const name of entries) {
      const absPath = absDir === "/" ? `/${name}` : `${absDir}/${name}`;
      const relPath = relPrefix ? `${relPrefix}/${name}` : name;
      let isDir = false;
      try {
        fs.list(absPath);
        isDir = true;
      } catch {
        isDir = false;
      }
      if (isDir) {
        chunks.push(makeTarHeader(`${relPath}/`, 0, "5"));
        walk(absPath, relPath);
      } else {
        const bytes = fs.readFile(absPath);
        chunks.push(makeTarHeader(relPath, bytes.byteLength, "0"));
        chunks.push(bytes);
        const rem = bytes.byteLength % 512;
        if (rem !== 0) chunks.push(new Uint8Array(512 - rem));
      }
    }
  };
  walk(rootDir, "");
  chunks.push(new Uint8Array(1024));
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

function triggerBrowserDownload(bytes: Uint8Array, filename: string) {
  const blob = new Blob([bytes as BlobPart], { type: "application/x-tar" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

export async function bootLopackDemo(): Promise<void> {
  const statusDot = $("status-dot");
  const statusText = $("status-text");
  const idleScreen = $("idle-screen");
  const xtermMount = $("xterm-mount");
  const termFrame = $("term-frame");
  const previewDot = $("preview-dot");
  const previewForm = $<HTMLFormElement>("preview-form");
  const previewPath = $<HTMLInputElement>("preview-path");
  const previewIframe = $<HTMLIFrameElement>("preview-iframe");
  const previewMeta = $("preview-meta");
  const btnPreviewSave = $<HTMLButtonElement>("btn-preview-save");

  let vm: KernelHandle | null = null;
  let wasi: WasiExecServer | null = null;
  let engine: Buildpack82Engine | null = null;
  let workFs: MemoryFs | null = null;
  const outFs = new MemoryFs();
  const layerCache: HostLayerCache = createMemoryLayerCache();
  let pty: Pty | null = null;
  let kernelInfo = "linux";
  let bootMs = 0;
  let packBusy = false;
  let swReadyPromise: Promise<ServiceWorkerRegistration | null> | null = null;
  let runningApp: (RunningAppHandle & { imageName: string }) | null = null;
  const builtImages = new Map<string, BuiltImageRecord>();
  const lastLogs: string[] = [];

  function setStatus(state: "loading" | "ready" | "error", text: string) {
    statusDot.dataset.state = state;
    statusText.textContent = text;
  }

  function setActionsDisabled(disabled: boolean) {
    for (const btn of document.querySelectorAll<HTMLButtonElement>("#actions button")) {
      btn.disabled = disabled;
    }
  }

  function setPackBusy(busy: boolean) {
    packBusy = busy;
    setActionsDisabled(busy);
    btnPreviewSave.disabled = busy || !runningApp;
  }

  function showIdleError(message: string, detail = "") {
    idleScreen.textContent = "";
    const span = document.createElement("span");
    span.className = "err";
    span.textContent = message;
    idleScreen.appendChild(span);
    if (detail) {
      idleScreen.appendChild(document.createTextNode("\n\n" + detail));
    }
  }

  $("btn-theme").addEventListener("click", () => {
    const next = document.documentElement.dataset.theme === "light" ? "dark" : "light";
    document.documentElement.dataset.theme = next;
    document.documentElement.style.colorScheme = next;
    localStorage.setItem("lo0-theme", next);
  });

  $("btn-reset").addEventListener("click", () => location.reload());

  const term = new Terminal({
    cursorBlink: true,
    fontFamily: '"Geist Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
    fontSize: 13,
    lineHeight: 1.4,
    theme: {
      background: "#0c0d0e",
      foreground: "#e5e5e2",
      cursor: "#22c55e",
      selectionBackground: "#2c3035",
      black: "#171717",
      red: "#ef4444",
      green: "#22c55e",
      yellow: "#f59e0b",
      blue: "#60a5fa",
      magenta: "#c084fc",
      cyan: "#22d3ee",
      white: "#e5e5e2",
    },
  });
  const fitAddon = new FitAddon();
  const webLinksAddon = new WebLinksAddon((_event: unknown, uri: string) => {
    if (/^http:\/\/(localhost|127\.0\.0\.1):8080(\/|$)/.test(uri) && runningApp) {
      try {
        const u = new URL(uri);
        void openPreview(runningApp.imageName, u.pathname + u.search);
        return;
      } catch {}
    }
    window.open(uri, "_blank", "noopener,noreferrer");
  });
  term.loadAddon(fitAddon);
  term.loadAddon(webLinksAddon);
  term.open(xtermMount);
  fitAddon.fit();

  new ResizeObserver(() => {
    fitAddon.fit();
    if (pty) {
      try {
        pty.resize(term.cols, term.rows);
      } catch {}
    }
  }).observe(xtermMount);

  $("btn-clear").addEventListener("click", () => {
    term.clear();
    term.focus();
  });

  function ensurePreviewSw(): Promise<ServiceWorkerRegistration | null> {
    if (!("serviceWorker" in navigator)) return Promise.resolve(null);
    if (!swReadyPromise) {
      swReadyPromise = (async () => {
        const reg = await navigator.serviceWorker.register("/preview-sw.js", { scope: "/" });
        await navigator.serviceWorker.ready;
        const sendReg = () => {
          const sw = navigator.serviceWorker.controller || reg.active;
          if (sw) sw.postMessage({ type: "bp82-register" });
        };
        sendReg();
        if (!navigator.serviceWorker.controller) {
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 2500);
            navigator.serviceWorker.addEventListener(
              "controllerchange",
              () => {
                clearTimeout(t);
                sendReg();
                resolve();
              },
              { once: true },
            );
          });
        }
        return reg;
      })().catch((e) => {
        console.warn("[preview-sw]", e);
        return null;
      });
    }
    return swReadyPromise;
  }

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.addEventListener("message", async (event: MessageEvent) => {
      const msg = event.data;
      if (!msg || msg.type !== "bp82-http") return;
      const port = event.ports?.[0];
      if (!port) return;
      if (!vm?.vsock || !runningApp) {
        port.postMessage({ ok: false, status: 502, error: "No container running on :8080" });
        return;
      }
      try {
        const vsock = vm.vsock;
        const targetUrl = `http://127.0.0.1:${runningApp.port || 8080}${msg.path || "/"}`;
        const init: RequestInit = {
          method: msg.method || "GET",
          headers: msg.headers || [],
          redirect: "manual",
        };
        if (msg.body && init.method !== "GET" && init.method !== "HEAD") {
          init.body = msg.body;
        }
        const res = await fetchOver((p) => connectGuest(vsock, p), targetUrl, init);
        const buf = await res.arrayBuffer();
        const headers: Array<[string, string]> = [];
        res.headers.forEach((v, k) => headers.push([k, v]));
        port.postMessage(
          {
            ok: true,
            status: res.status,
            statusText: res.statusText,
            headers,
            body: buf,
          },
          [buf],
        );
      } catch (e: any) {
        port.postMessage({
          ok: false,
          status: 502,
          error: e?.message || String(e),
        });
      }
    });
  }

  function normalizePreviewPath(raw: string): string {
    const s = (raw || "/").trim();
    if (!s) return "/";
    return s.startsWith("/") ? s : `/${s}`;
  }

  function navigatePreview(pathStr = "/") {
    const clean = normalizePreviewPath(pathStr);
    previewPath.value = clean;
    previewIframe.src = `/__preview__${clean}`;
  }

  async function openPreview(imageName: string, pathStr = "/") {
    const reg = await ensurePreviewSw();
    const sw = navigator.serviceWorker?.controller || reg?.active;
    if (sw) sw.postMessage({ type: "bp82-register" });
    previewDot.dataset.state = "ready";
    const info = builtImages.get(imageName);
    previewMeta.textContent = info
      ? `${imageName} · ${info.summary.manifestDigest.slice(0, 19)} · ${formatBytes(info.summary.totalCompressedBytes)}`
      : imageName;
    btnPreviewSave.disabled = false;
    document.body.classList.add("has-preview");
    navigatePreview(pathStr);
  }

  async function stopRunningContainer(closePane = false) {
    if (runningApp) {
      const cur = runningApp;
      runningApp = null;
      try {
        await cur.stop();
      } catch {}
    }
    if (closePane) {
      document.body.classList.remove("has-preview");
      previewIframe.src = "about:blank";
      previewMeta.textContent = "";
    }
  }

  previewForm.addEventListener("submit", (e) => {
    e.preventDefault();
    navigatePreview(previewPath.value);
  });

  $("btn-preview-reload").addEventListener("click", () => {
    navigatePreview(previewPath.value || "/");
  });

  $("btn-preview-close").addEventListener("click", async () => {
    await stopRunningContainer(true);
    term.focus();
  });

  btnPreviewSave.addEventListener("click", () => {
    if (!pty || !runningApp || packBusy) return;
    term.focus();
    pty.write(`pack save ${runningApp.imageName}\n`);
  });

  previewIframe.addEventListener("load", () => {
    try {
      const loc = previewIframe.contentWindow?.location;
      if (loc && loc.pathname && loc.pathname.startsWith("/__preview__")) {
        const sub = (loc.pathname.slice("/__preview__".length) || "/") + (loc.search || "");
        previewPath.value = sub;
      }
    } catch {}
  });

  async function packHostCommand(ctx: HostCommandContext): Promise<number> {
    const out = ctx.stdout.getWriter();
    const err = ctx.stderr.getWriter();
    const enc = new TextEncoder();
    const writeOut = (s: string) => {
      lastLogs.push(s);
      if (lastLogs.length > 400) lastLogs.shift();
      return out.write(enc.encode(s));
    };
    const writeErr = (s: string) => {
      lastLogs.push(s);
      if (lastLogs.length > 400) lastLogs.shift();
      return err.write(enc.encode(s));
    };

    const args = [...ctx.args];
    const sub = args[0] || "help";
    const cwd = ctx.cwd || "/work/go";
    const locksUi = sub === "build" || sub === "run" || sub === "detect" || sub === "save";
    if (locksUi) setPackBusy(true);

    try {
      if (!engine || !vm) {
        await writeErr("VM is not ready yet.\n");
        return 1;
      }

      if (sub === "--version" || sub === "version" || sub === "-v") {
        await writeOut("pack 0.36.0 (google.24)\n");
        return 0;
      }

      if (sub === "detect") {
        const res = await engine.detect(cwd, {
          useWasiDetect: true,
          orderToml: "/tmp/cnb-order.toml",
          env: { ...NEXTJS_BUILD_ENV },
        });
        if (res.rawOutput) {
          await writeOut(res.rawOutput.trim() + "\n");
        }
        if (!res.detected) {
          await writeErr(`Detection failed (${formatDuration(res.durationMs)})\n`);
          return 1;
        }
        await writeOut(`\n\x1b[1mDetected group (${formatDuration(res.durationMs)}):\x1b[0m\n`);
        for (const bp of res.group) {
          const mark =
            bp.id === "google.nodejs.webnextjs"
              ? " \x1b[32m(X_GOOGLE_NEXTJS_SWC_URL + compile + tsgo)\x1b[0m"
              : "";
          await writeOut(`  ${bp.id}@${bp.version}${mark}\n`);
        }

        const hasWebNext = res.group.some((b) => b.id === "google.nodejs.webnextjs");
        if (hasWebNext) {
          const buildRes = await vm.exec(
            "sh",
            [
              "-c",
              [
                "set -e",
                "rm -rf /tmp/webnextjs-layers && mkdir -p /tmp/webnextjs-layers /platform/env",
                `printf '%s' '${NEXTJS_SWC_URL}' > /platform/env/X_GOOGLE_NEXTJS_SWC_URL`,
                "printf 'compile' > /platform/env/X_GOOGLE_NEXTJS_BUILD_MODE",
                "printf 'tsgo' > /platform/env/X_GOOGLE_NEXTJS_TYPECHECKER",
                ": > /tmp/webnextjs-layers/plan.toml",
                "cd /workspace",
                `CNB_BUILDPACK_DIR=/cnb/buildpacks/google.nodejs.webnextjs/0.0.1 CNB_PLATFORM_DIR=/platform CNB_LAYERS_DIR=/tmp/webnextjs-layers CNB_BP_PLAN_PATH=/tmp/webnextjs-layers/plan.toml CNB_STACK_ID=google.24 X_GOOGLE_NEXTJS_SWC_URL='${NEXTJS_SWC_URL}' X_GOOGLE_NEXTJS_BUILD_MODE=compile X_GOOGLE_NEXTJS_TYPECHECKER=tsgo /cnb/buildpacks/google.nodejs.webnextjs/0.0.1/bin/build`,
                "echo '--- nextjs_swc_bridge.toml ---'",
                "cat /tmp/webnextjs-layers/nextjs_swc_bridge.toml",
                "echo '--- nextjs_build_hooks.toml ---'",
                "cat /tmp/webnextjs-layers/nextjs_build_hooks.toml",
                "echo '--- build env ---'",
                "printf '__INTERNAL_CUSTOM_TURBOPACK_BINDINGS=%s\\n' \"$(cat /tmp/webnextjs-layers/nextjs_swc_bridge/env.build/__INTERNAL_CUSTOM_TURBOPACK_BINDINGS.default)\"",
                "printf 'X_GOOGLE_NEXTJS_SWC_URL=%s\\n' \"$(cat /tmp/webnextjs-layers/nextjs_swc_bridge/env.build/X_GOOGLE_NEXTJS_SWC_URL.default)\"",
                "printf 'NEXT_TELEMETRY_DISABLED=%s\\n' \"$(cat /tmp/webnextjs-layers/nextjs_swc_bridge/env.build/NEXT_TELEMETRY_DISABLED.default)\"",
                "printf 'NODE_OPTIONS.append=%s\\n' \"$(cat /tmp/webnextjs-layers/nextjs_build_hooks/env.build/NODE_OPTIONS.append)\"",
                "printf 'NEXT_ADAPTER_PATH=%s\\n' \"$(cat /tmp/webnextjs-layers/nextjs_build_hooks/env.build/NEXT_ADAPTER_PATH.default)\"",
                "printf 'X_GOOGLE_NEXTJS_BUILD_MODE=%s\\n' \"$(cat /tmp/webnextjs-layers/nextjs_build_hooks/env.build/X_GOOGLE_NEXTJS_BUILD_MODE.default)\"",
                "printf 'X_GOOGLE_NEXTJS_TYPECHECKER=%s\\n' \"$(cat /tmp/webnextjs-layers/nextjs_build_hooks/env.build/X_GOOGLE_NEXTJS_TYPECHECKER.default)\"",
              ].join(" && "),
            ],
            { user: "user" },
          );
          if (buildRes.stderr.trim()) await writeOut("\n" + buildRes.stderr.trim() + "\n");
          if (buildRes.stdout.trim()) await writeOut(buildRes.stdout.trim() + "\n");
        }
        return 0;
      }

      if (sub === "build") {
        const refArg =
          args.slice(1).find((a) => !a.startsWith("-")) ||
          `${cwd.split("/").pop() || "app"}:latest`;
        const ref = parseImageRef(refArg);
        const safeKey = ref.repo.replace(/[^a-zA-Z0-9_-]/g, "_");
        const memSubDir = `oci-${safeKey}`;
        const ociDir = `/out/${memSubDir}`;

        const targetArch = args.includes("--arch=amd64") ? "amd64" : "arm64";
        const res = await engine.build({
          sourceMountPath: cwd,
          targetArch,
          imageRef: ref.name,
          outDir: ociDir,
          orderToml: "/tmp/cnb-order.toml",
          useWasiDetect: true,
          useWasiEsbuild: true,
          offlineCache: true,
          env: { ...NEXTJS_BUILD_ENV },
          hostExportIO: createBrowserHostExportIO(outFs, layerCache),
          onLog: (line) => {
            void writeOut(line + "\n");
          },
        });

        if (!res.ok || !res.oci) {
          await writeErr(`\x1b[31mBuild failed:\x1b[0m ${res.error || "unknown error"}\n`);
          return 1;
        }

        const record: BuiltImageRecord = {
          ...ref,
          ociDir,
          memSubDir,
          durationMs: res.durationMs,
          summary: res.oci,
        };
        builtImages.set(ref.name, record);
        builtImages.set(ref.repo, record);

        await writeOut(
          `\x1b[32mSuccessfully built image ${ref.name}\x1b[0m ` +
            `\x1b[90m(${formatDuration(res.durationMs)}, ${res.oci.os}/${res.oci.architecture}, ${formatBytes(res.oci.totalCompressedBytes)})\x1b[0m\n`,
        );
        return 0;
      }

      if (sub === "inspect") {
        const refArg = args[1] || Array.from(builtImages.keys()).pop();
        if (!refArg) {
          await writeErr("No built image yet. Run: pack build <image>\n");
          return 1;
        }
        const ref = parseImageRef(refArg);
        const info = builtImages.get(ref.name) || builtImages.get(ref.repo);
        if (!info) {
          await writeErr(`Image ${ref.name} not found.\n`);
          return 1;
        }
        const m = info.summary;
        await writeOut(`\x1b[1mInspecting image:\x1b[0m ${info.name}\n\n`);
        await writeOut(`  Platform:   ${m.os}/${m.architecture}\n`);
        await writeOut(`  Stack:      ${m.stackId}\n`);
        await writeOut(`  Digest:     \x1b[36m${m.manifestDigest}\x1b[0m\n`);
        await writeOut(`  Entrypoint: ${m.entrypoint.join(" ")}\n\n`);
        if (m.buildpacks.length) {
          await writeOut(`\x1b[1mBuildpacks:\x1b[0m\n`);
          for (const bp of m.buildpacks) {
            await writeOut(`  ${bp.id}@${bp.version}\n`);
          }
          await writeOut("\n");
        }
        if (m.processes.length) {
          await writeOut(`\x1b[1mProcesses:\x1b[0m\n`);
          for (const p of m.processes) {
            const def = p.default ? " \x1b[32m(default)\x1b[0m" : "";
            const cmd = [...p.command, ...(p.args || [])].join(" ");
            await writeOut(`  ${p.type}${def}: ${cmd}\n`);
          }
          await writeOut("\n");
        }
        await writeOut(`\x1b[1mOCI Layers (${m.layers.length}):\x1b[0m\n`);
        for (let i = 0; i < m.layers.length; i++) {
          const l = m.layers[i];
          await writeOut(
            `  [${i}] ${l.digest.slice(0, 19)}…  ${formatBytes(l.size).padStart(9)}\n`,
          );
        }
        await writeOut(
          `  \x1b[90mtotal compressed: ${formatBytes(m.totalCompressedBytes)}\x1b[0m\n`,
        );
        return 0;
      }

      if (sub === "run") {
        const refArg = args[1] || Array.from(builtImages.keys()).pop();
        if (!refArg) {
          await writeErr("No built image yet. Run: pack build <image>\n");
          return 1;
        }
        const ref = parseImageRef(refArg);
        const info = builtImages.get(ref.name) || builtImages.get(ref.repo);
        if (!info) {
          await writeErr(`Image ${ref.name} not found. Run: pack build ${ref.name}\n`);
          return 1;
        }
        await stopRunningContainer(false);
        await writeOut(`Starting ${info.name}…\n`);
        const handle = await engine.startBuiltApp({
          ociDir: info.ociDir,
          port: 8080,
        });
        runningApp = { ...handle, imageName: info.name };
        handle.proc.ended.then(() => {
          if (runningApp && runningApp.proc === handle.proc) {
            runningApp = null;
            previewDot.dataset.state = "error";
          }
        });
        await openPreview(info.name, "/");
        await writeOut(
          `\x1b[32m▸\x1b[0m ${info.name} running on \x1b[1;36mhttp://localhost:8080\x1b[0m\n`,
        );
        return 0;
      }

      if (sub === "stop") {
        if (!runningApp) {
          await writeOut("No container running.\n");
          return 0;
        }
        const name = runningApp.imageName;
        await stopRunningContainer(true);
        await writeOut(`Stopped ${name}\n`);
        return 0;
      }

      if (sub === "save") {
        const refArg = args[1] || Array.from(builtImages.keys()).pop();
        if (!refArg) {
          await writeErr("No built image yet. Run: pack build <image>\n");
          return 1;
        }
        const ref = parseImageRef(refArg);
        const info = builtImages.get(ref.name) || builtImages.get(ref.repo);
        if (!info) {
          await writeErr(`Image ${ref.name} not found.\n`);
          return 1;
        }
        const tarBytes = packMemoryFsSubdirToTar(outFs, `/${info.memSubDir}`);
        const outFile = `${info.repo.replace(/\//g, "-")}-${info.tag}.oci.tar`;
        triggerBrowserDownload(tarBytes, outFile);
        await writeOut(`${outFile} (${formatBytes(tarBytes.byteLength)})\n`);
        return 0;
      }

      await writeOut(
        "Usage:\n" +
          "  pack build [image]     Build an OCI image with Google Cloud Buildpacks\n" +
          "  pack detect            Run detector (includes google.nodejs.webnextjs)\n" +
          "  pack run [image]       Launch the OCI container and open preview\n" +
          "  pack stop              Stop the running container\n" +
          "  pack inspect [image]   Inspect OCI layers, buildpacks, and processes\n" +
          "  pack save [image]      Download the exported OCI archive (.tar)\n",
      );
      return 0;
    } catch (e: any) {
      await writeErr(`\x1b[31mError:\x1b[0m ${e?.message || String(e)}\n`);
      return 1;
    } finally {
      if (locksUi) setPackBusy(false);
      out.releaseLock();
      err.releaseLock();
    }
  }

  // Wire quick starter action buttons
  for (const btn of document.querySelectorAll<HTMLButtonElement>("#actions button[data-cmd]")) {
    btn.addEventListener("click", () => {
      if (!pty || packBusy) return;
      term.focus();
      void pty.write(btn.dataset.cmd + "\n");
    });
  }

  // Folder picker + drag-and-drop
  const SKIP_DIRS = new Set([
    ".git",
    "node_modules",
    ".oci",
    ".venv",
    "venv",
    "__pycache__",
    "dist",
    "build",
    ".next",
    "target",
  ]);
  const MAX_FILES = 500;
  const MAX_BYTES = 25 * 1024 * 1024;

  const shouldSkip = (rel: string) =>
    !rel || rel.endsWith(".DS_Store") || rel.split("/").some((p) => SKIP_DIRS.has(p));

  async function loadFolderAndRun(entries: Record<string, Uint8Array>, note = "") {
    if (!workFs || !pty || packBusy) return;
    if (note) term.writeln(`\r\n\x1b[33m${note}\x1b[0m`);
    workFs.rm("/app", { recursive: true, force: true });
    workFs.mkdirp("/app");
    for (const [rel, bytes] of Object.entries(entries)) {
      const dir = rel.includes("/") ? `/app/${rel.slice(0, rel.lastIndexOf("/"))}` : "/app";
      workFs.mkdirp(dir);
      workFs.writeFile(`/app/${rel}`, bytes);
    }
    term.focus();
    void pty.write("cd /work/app && pack build app:latest && pack run app:latest\n");
  }

  $("btn-folder").addEventListener("click", () => {
    if (!packBusy) $<HTMLInputElement>("folder-input").click();
  });
  $<HTMLInputElement>("folder-input").addEventListener("change", async (e) => {
    const input = e.target as HTMLInputElement;
    const list = Array.from(input.files || []);
    input.value = "";
    if (!list.length || packBusy) return;
    const loaded: Record<string, Uint8Array> = {};
    let totalBytes = 0;
    let count = 0;
    let note = "";
    for (const f of list) {
      const rel = (f.webkitRelativePath || f.name).replace(/^[^/]+\//, "");
      if (shouldSkip(rel)) continue;
      if (count >= MAX_FILES || totalBytes + f.size > MAX_BYTES) {
        note = `Folder truncated at ${MAX_FILES} files / ${formatBytes(MAX_BYTES)} limit.`;
        break;
      }
      loaded[rel] = new Uint8Array(await f.arrayBuffer());
      totalBytes += f.size;
      count++;
    }
    if (count > 0) await loadFolderAndRun(loaded, note);
  });

  termFrame.addEventListener("dragover", (e) => {
    e.preventDefault();
    termFrame.classList.add("dragover");
  });
  termFrame.addEventListener("dragleave", () => termFrame.classList.remove("dragover"));
  termFrame.addEventListener("drop", async (e) => {
    e.preventDefault();
    termFrame.classList.remove("dragover");
    if (packBusy) return;
    const items = Array.from(e.dataTransfer?.items || []);
    const loaded: Record<string, Uint8Array> = {};
    let totalBytes = 0;
    let count = 0;
    let note = "";
    const readEntry = async (entry: any, prefix = ""): Promise<void> => {
      if (note) return;
      if (entry.isFile) {
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (shouldSkip(rel)) return;
        const file: File = await new Promise((res, rej) => entry.file(res, rej));
        if (count >= MAX_FILES || totalBytes + file.size > MAX_BYTES) {
          note = `Folder truncated at ${MAX_FILES} files / ${formatBytes(MAX_BYTES)} limit.`;
          return;
        }
        loaded[rel] = new Uint8Array(await file.arrayBuffer());
        totalBytes += file.size;
        count++;
      } else if (entry.isDirectory) {
        if (SKIP_DIRS.has(entry.name)) return;
        const reader = entry.createReader();
        while (true) {
          const batch: any[] = await new Promise((res, rej) => reader.readEntries(res, rej));
          if (!batch.length) break;
          for (const child of batch) {
            await readEntry(child, prefix ? `${prefix}/${entry.name}` : entry.name);
          }
        }
      }
    };
    for (const item of items) {
      const entry = (item as any).webkitGetAsEntry?.();
      if (entry) await readEntry(entry);
    }
    if (count > 0) await loadFolderAndRun(loaded, note);
  });

  // Expose lightweight hooks for automated browser verification
  (window as any).__buildpack82 = {
    get ready() {
      return Boolean(vm && pty);
    },
    get busy() {
      return packBusy;
    },
    get bootMs() {
      return bootMs;
    },
    get builtImages() {
      return Array.from(builtImages.entries());
    },
    get logs() {
      return lastLogs.join("");
    },
    writeCommand(cmd: string) {
      if (!pty) throw new Error("Terminal not ready");
      return pty.write(cmd.endsWith("\n") ? cmd : cmd + "\n");
    },
  };

  setActionsDisabled(true);
  const support = await checkSupport();
  if (!support.ok) {
    setStatus("error", "unsupported browser");
    showIdleError(
      "This browser does not support WebAssembly JSPI.",
      "Open in Chrome or Edge 137+ on desktop to run Linux and Google Cloud Buildpacks in-browser.",
    );
    return;
  }

  try {
    const t0 = performance.now();
    await Promise.race([ensurePreviewSw(), new Promise((r) => setTimeout(r, 1200))]);
    workFs = new MemoryFs(buildStarterTree());

    setStatus("loading", "starting linux…");
    const webnextjsRespPromise = fetch("/webnextjs-arm64")
      .then((r) => (r.ok ? r.arrayBuffer() : null))
      .catch(() => null);

    const useWorker = sharedMemoryAvailable();
    const cpus = useWorker
      ? Math.min(4, Math.max(1, Math.floor((navigator.hardwareConcurrency || 2) / 2)))
      : 1;

    const bpOverlayFs = new MemoryFs({ "order.toml": CUSTOM_ORDER_TOML });
    const webnextjsBuf = await webnextjsRespPromise;
    if (webnextjsBuf) {
      bpOverlayFs.writeFile("/webnextjs-arm64", new Uint8Array(webnextjsBuf));
    }

    vm = await createKernel({
      distro: "/buildpack82-arm64.erofs",
      worker: useWorker,
      cpus,
      memoryMiB: 1536,
      net: false,
      mounts: {
        "/work": workFs,
        "/out": outFs,
        "/mnt/bp": { fs: bpOverlayFs, readOnly: true },
      },
      commands: { pack: packHostCommand },
    });

    if (vm.vsock) {
      wasi = serveWasiPrograms(vm.vsock);
    }
    engine = new Buildpack82Engine(vm);

    // Install compiled google.nodejs.webnextjs (X_GOOGLE_NEXTJS_SWC_URL + compile + tsgo) + updated order.toml
    await vm.exec(
      "sh",
      [
        "-c",
        [
          "set -e",
          "cp /mnt/bp/order.toml /tmp/cnb-order.toml",
          "if [ -f /mnt/bp/webnextjs-arm64 ]; then " +
            "mkdir -p /cnb/buildpacks/google.nodejs.webnextjs/0.0.1/bin && " +
            "cp /mnt/bp/webnextjs-arm64 /cnb/buildpacks/google.nodejs.webnextjs/0.0.1/bin/webnextjs && " +
            "chmod 0755 /cnb/buildpacks/google.nodejs.webnextjs/0.0.1/bin/webnextjs && " +
            "ln -sf webnextjs /cnb/buildpacks/google.nodejs.webnextjs/0.0.1/bin/detect && " +
            "ln -sf webnextjs /cnb/buildpacks/google.nodejs.webnextjs/0.0.1/bin/build; " +
            "fi",
        ].join(" && "),
      ],
      { user: "root" },
    );

    const u = await vm.exec("/bin/uname", ["-sr"]);
    kernelInfo = u.stdout.trim().toLowerCase() || "linux";
    bootMs = Math.round(performance.now() - t0);

    pty = await vm.spawn(undefined, undefined, { cols: term.cols, rows: term.rows });
    term.onData((data: string) => {
      void Promise.resolve(pty?.write(data)).catch(() => {});
    });
    term.onResize(({ cols, rows }: { cols: number; rows: number }) => {
      try {
        pty?.resize(cols, rows);
      } catch {}
    });

    (async () => {
      if (!pty) return;
      const reader = pty.output.getReader();
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          term.write(value);
        }
      } catch {}
    })();

    idleScreen.classList.add("hidden");
    xtermMount.classList.add("active");
    fitAddon.fit();
    try {
      pty.resize(term.cols, term.rows);
    } catch {}
    term.focus();

    setStatus("ready", `ready · ${kernelInfo} (${bootMs}ms)`);
    setActionsDisabled(false);
  } catch (err: any) {
    setStatus("error", "boot failed");
    showIdleError(String(err?.message || err));
  }
}

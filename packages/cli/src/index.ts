import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createNodeHostExportIO,
  DEFAULT_REGISTRY_ALLOWLIST,
  parseOciSummary,
  pushOciLayout,
  SAMPLE_PROJECTS,
  Buildpack82Engine,
  type LifecyclePhase,
  type NetPolicyMode,
  type OciImageSummary,
  type SampleProject,
  type TargetArch,
} from "../../core/src/node.ts";
import { bootSandboxedVm, startHostPortForward } from "./runtime.ts";

const DIM = "\x1b[2m";
const BOLD = "\x1b[1m";
const GREEN = "\x1b[32m";
const RED = "\x1b[31m";
const YELLOW = "\x1b[33m";
const CYAN = "\x1b[36m";
const RESET = "\x1b[0m";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function printHelp(): void {
  console.log(`${BOLD}buildpack82${RESET} - Docker-less GCP Buildpacks inside WebAssembly Linux (unkernel)

${BOLD}USAGE${RESET}
  buildpack82 init <vite|express|hono|fastapi|go|nextjs> [dir]  Scaffold a sample app
  buildpack82 detect [dir]                       Run GCP Buildpack detection
  buildpack82 build [dir] [options]              Run full CNB lifecycle (zero Docker)
  buildpack82 inspect <oci-dir>                  Inspect exported OCI image layout
  buildpack82 run <oci-dir> [--port 8080]        Run built ARM64 OCI image without Docker
  buildpack82 push <oci-dir> <ref> [options]     Push OCI layout to Artifact Registry
  buildpack82 security-check [dir]               Verify all 4 ProdSec sandbox guardrails

${BOLD}BUILD OPTIONS${RESET}
  --out <dir>            Explicit OCI image layout output dir (default: ./buildpack82-out)
  --target <arch>        arm64 (local run, default) or amd64 (Cloud Run cross-target)
  --net <mode>           none (default) | registries | public
  --allow-net <hosts>    Extra comma-separated allowed hosts in registries mode
  --no-wasi              Disable kwwasi host-JIT WASI acceleration (ARM64 baseline)
  --offline-cache        Use pre-warmed /opt/bp82-cache starter dependencies (net=none)
  -e, --env KEY=VAL      Explicitly allowlisted build env var (never inherits host env)
  --image <name:tag>     Image ref annotation (default: buildpack82-app:latest)
  --verbose              Stream full CNB lifecycle logs

${BOLD}PUSH OPTIONS${RESET}
  --dry-run              Print upload plan & gcloud deploy command without uploading
  --token <token>        OAuth2 bearer token (defaults to gcloud auth print-access-token)
`);
}

function parseFlags(args: string[]): {
  positional: string[];
  flags: Record<string, string | boolean | string[]>;
} {
  const positional: string[] = [];
  const flags: Record<string, string | boolean | string[]> = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-e" || a === "--env") {
      const val = args[++i];
      if (!val) throw new Error(`${a} requires KEY=VAL`);
      const prev = (flags.env as string[] | undefined) ?? [];
      prev.push(val);
      flags.env = prev;
    } else if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq !== -1) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const key = a.slice(2);
        const next = args[i + 1];
        if (next && !next.startsWith("-")) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else if (a === "-h") {
      flags.help = true;
    } else if (a === "-v") {
      flags.verbose = true;
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

function inspectHostOciDir(ociDir: string): OciImageSummary {
  const abs = path.resolve(ociDir);
  const idxPath = path.join(abs, "index.json");
  if (!fs.existsSync(idxPath)) {
    throw new Error(`No index.json found in ${abs}`);
  }
  const indexJson = JSON.parse(fs.readFileSync(idxPath, "utf8"));
  const manifestDigest: string = indexJson.manifests?.[0]?.digest;
  if (!manifestDigest) throw new Error(`No manifests in ${idxPath}`);
  const manPath = path.join(
    abs,
    "blobs",
    "sha256",
    manifestDigest.replace(/^sha256:/, ""),
  );
  const manifestJson = JSON.parse(fs.readFileSync(manPath, "utf8"));
  const configDigest: string = manifestJson.config.digest;
  const cfgPath = path.join(
    abs,
    "blobs",
    "sha256",
    configDigest.replace(/^sha256:/, ""),
  );
  const configJson = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  return parseOciSummary(indexJson, manifestJson, configJson, manifestDigest);
}

function printOciSummary(summary: OciImageSummary): void {
  console.log(`${BOLD}OCI Image Summary${RESET}`);
  console.log(`  Image Ref:     ${CYAN}${summary.imageRef}${RESET}`);
  console.log(`  Digest:        ${summary.manifestDigest}`);
  console.log(`  Platform:      ${summary.os}/${summary.architecture}`);
  console.log(`  CNB Stack:     ${summary.stackId}`);
  console.log(`  SBOM:          ${summary.hasSbom ? `${GREEN}present${RESET}` : "none"}`);
  console.log(`  Total Size:    ${formatBytes(summary.totalCompressedBytes)} (compressed)`);
  console.log(
    `  Buildpacks:    ${summary.buildpacks.map((b) => `${b.id}@${b.version}`).join(", ") || "(none)"}`,
  );
  console.log(
    `  Entrypoint:    ${summary.entrypoint.join(" ") || "(default launcher)"}`,
  );
  if (summary.processes.length > 0) {
    console.log(`  Processes:`);
    for (const p of summary.processes) {
      const def = p.default ? " (default)" : "";
      console.log(
        `    - ${p.type}${def}: ${[...p.command, ...(p.args ?? [])].join(" ")}`,
      );
    }
  }
  console.log(`  Layers (${summary.layers.length}):`);
  for (const [i, l] of summary.layers.entries()) {
    console.log(
      `    ${String(i + 1).padStart(2, " ")}. ${l.digest.slice(0, 19)}  ${formatBytes(l.size).padStart(10, " ")}  ${DIM}${l.createdBy ?? l.mediaType}${RESET}`,
    );
  }
}

async function cmdInit(args: string[]): Promise<void> {
  const { positional } = parseFlags(args);
  const lang = (positional[0] || "go").toLowerCase() as SampleProject["id"];
  const sample = SAMPLE_PROJECTS[lang];
  if (!sample) {
    throw new Error(
      `Unknown language "${lang}". Choose one of: ${Object.keys(SAMPLE_PROJECTS).join(", ")}`,
    );
  }
  const dest = path.resolve(positional[1] || `./sample-${lang}`);
  fs.mkdirSync(dest, { recursive: true });
  for (const [rel, content] of Object.entries(sample.files)) {
    const full = path.join(dest, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
  console.log(`${GREEN}Scaffolded${RESET} ${sample.label} sample (${sample.badge}) -> ${dest}`);
  console.log(`${DIM}Next: buildpack82 build ${dest}${RESET}`);
}

async function cmdDetect(args: string[]): Promise<void> {
  const { positional } = parseFlags(args);
  const srcDir = path.resolve(positional[0] || ".");
  console.log(`${DIM}Booting unkernel sandbox (ro source: ${srcDir}, net: none)...${RESET}`);
  const box = await bootSandboxedVm({ sourceDir: srcDir, netMode: "none" });
  try {
    const engine = new Buildpack82Engine(box.vm);
    const res = await engine.detect("/src");
    if (!res.detected) {
      console.log(`${RED}No matching GCP Buildpack group found.${RESET}`);
      console.log(res.rawOutput);
      process.exitCode = 1;
      return;
    }
    console.log(`${GREEN}Detected buildpack group${RESET} in ${(res.durationMs / 1000).toFixed(2)}s:`);
    for (const bp of res.group) {
      console.log(`  - ${CYAN}${bp.id}${RESET}@${bp.version}`);
    }
  } finally {
    await box.stop();
  }
}

async function cmdBuild(args: string[]): Promise<void> {
  const { positional, flags } = parseFlags(args);
  const srcDir = path.resolve(positional[0] || ".");
  const outDir = path.resolve(
    typeof flags.out === "string" ? flags.out : "./buildpack82-out",
  );
  const targetArch = (
    typeof flags.target === "string" ? flags.target : "arm64"
  ) as TargetArch;
  if (targetArch !== "arm64" && targetArch !== "amd64") {
    throw new Error(`Invalid --target "${targetArch}". Use arm64 or amd64.`);
  }
  const netMode = (
    typeof flags.net === "string" ? flags.net : "none"
  ) as NetPolicyMode;
  if (!["none", "registries", "public"].includes(netMode)) {
    throw new Error(`Invalid --net "${netMode}". Use none, registries, or public.`);
  }
  const imageRef =
    typeof flags.image === "string" ? flags.image : "buildpack82-app:latest";
  const verbose = Boolean(flags.verbose);

  const allowlist = [...DEFAULT_REGISTRY_ALLOWLIST];
  if (typeof flags["allow-net"] === "string") {
    for (const h of flags["allow-net"].split(",")) {
      if (h.trim()) allowlist.push(h.trim());
    }
  }

  const envMap: Record<string, string> = {};
  for (const item of (flags.env as string[] | undefined) ?? []) {
    const idx = item.indexOf("=");
    if (idx <= 0) throw new Error(`Invalid -e value "${item}" (expected KEY=VAL)`);
    envMap[item.slice(0, idx)] = item.slice(idx + 1);
  }

  const useWasi = !Boolean(flags["no-wasi"]);
  const useHostExport = !Boolean(flags["guest-export"]);
  const offlineCache = Boolean(flags["offline-cache"]);

  console.log(`${BOLD}buildpack82 build${RESET}`);
  console.log(
    `  ${DIM}source:${RESET} ${srcDir} ${GREEN}(read-only + symlink-guarded)${RESET}`,
  );
  console.log(`  ${DIM}output:${RESET} ${outDir}`);
  console.log(
    `  ${DIM}target:${RESET} linux/${targetArch}  ${DIM}net:${RESET} ${netMode}  ${DIM}wasi:${RESET} ${useWasi ? `${GREEN}kwwasi on${RESET}` : "off (ARM64)"}  ${DIM}env:${RESET} ${Object.keys(envMap).length ? Object.keys(envMap).join(", ") : "clean (0 host vars)"}`,
  );

  const tBoot = Date.now();
  const box = await bootSandboxedVm({
    sourceDir: srcDir,
    outDir,
    netMode,
    allowlist,
    enableWasi: useWasi,
    onAudit: (ev) => {
      if (!ev.allowed) {
        console.log(`  ${YELLOW}[sandbox]${RESET} ${ev.kind}: ${ev.detail}`);
      }
    },
  });

  try {
    console.log(`${DIM}  unkernel booted in ${Date.now() - tBoot} ms${RESET}\n`);
    const engine = new Buildpack82Engine(box.vm);
    const phaseStart = new Map<LifecyclePhase, number>();

    const result = await engine.build({
      sourceMountPath: "/src",
      targetArch,
      imageRef,
      env: envMap,
      outDir: "/out/oci",
      useWasiDetect: useWasi,
      useWasiEsbuild: useWasi,
      offlineCache,
      hostExportIO: useHostExport ? createNodeHostExportIO(outDir) : undefined,
      onPhase: (ev) => {
        if (ev.status === "running") {
          phaseStart.set(ev.phase, Date.now());
          console.log(`${CYAN}===> ${ev.phase.toUpperCase()}${RESET}`);
        } else if (ev.status === "done" && ev.durationMs !== undefined && ev.durationMs > 0) {
          console.log(
            `     ${GREEN}done${RESET} ${DIM}(${(ev.durationMs / 1000).toFixed(2)}s)${RESET}`,
          );
        } else if (ev.status === "failed") {
          console.log(`     ${RED}failed${RESET}`);
        }
      },
      onLog: (line) => {
        if (verbose) {
          console.log(`  ${DIM}${line}${RESET}`);
        } else if (
          line.includes("google.") ||
          line.includes("Adding ") ||
          line.includes("Saving ") ||
          line.includes("ERROR") ||
          line.includes("Setting default process")
        ) {
          console.log(`  ${DIM}${line}${RESET}`);
        }
      },
    });

    if (!result.ok || !result.oci) {
      console.error(`\n${RED}Build failed:${RESET} ${result.error}`);
      if (!verbose) {
        console.error(result.logs.slice(-25).join("\n"));
      }
      process.exitCode = 1;
      return;
    }

    const hostOciDir = path.join(outDir, "oci");
    const wasiNote = box.wasi
      ? ` | kwwasi: ${box.wasi.stats.started} execs (${box.wasi.stats.cached} cached, ${(box.wasi.stats.busyMs / 1000).toFixed(2)}s host JIT)`
      : "";
    console.log(
      `\n${GREEN}Build succeeded${RESET} in ${(result.durationMs / 1000).toFixed(2)}s (0 Docker daemons used${wasiNote})\n`,
    );
    printOciSummary(result.oci);
    console.log(`\n${DIM}OCI layout written to: ${hostOciDir}${RESET}`);
    if (targetArch === "arm64") {
      console.log(`${DIM}Run locally:  buildpack82 run ${hostOciDir} --port 8080${RESET}`);
    } else {
      console.log(
        `${DIM}Push & deploy: buildpack82 push ${hostOciDir} us-central1-docker.pkg.dev/PROJECT/REPO/APP:latest${RESET}`,
      );
    }
  } finally {
    await box.stop();
  }
}

async function cmdInspect(args: string[]): Promise<void> {
  const { positional } = parseFlags(args);
  const ociDir = positional[0];
  if (!ociDir) throw new Error("Usage: buildpack82 inspect <oci-dir>");
  const summary = inspectHostOciDir(ociDir);
  printOciSummary(summary);
}

async function cmdRun(args: string[]): Promise<void> {
  const { positional, flags } = parseFlags(args);
  const ociDir = positional[0];
  if (!ociDir) throw new Error("Usage: buildpack82 run <oci-dir> [--port 8080]");
  const port = Number(typeof flags.port === "string" ? flags.port : "8080");
  const absOci = path.resolve(ociDir);

  const summary = inspectHostOciDir(absOci);
  if (summary.architecture !== "arm64") {
    throw new Error(
      `OCI image is ${summary.os}/${summary.architecture}. Local unkernel execution requires linux/arm64 (build with --target arm64).`,
    );
  }

  console.log(
    `${BOLD}buildpack82 run${RESET} ${CYAN}${summary.imageRef}${RESET} (${summary.manifestDigest.slice(0, 19)})`,
  );
  console.log(`${DIM}Booting isolated unkernel runtime (zero Docker)...${RESET}`);

  const box = await bootSandboxedVm({
    extraReadOnlyMounts: { "/oci-in": absOci },
    netMode: "none",
  });

  const engine = new Buildpack82Engine(box.vm);
  const running = await engine.startBuiltApp({
    ociDir: "/oci-in",
    port: 8080,
    onLog: (line) => console.log(`${DIM}[app]${RESET} ${line}`),
  });

  const bridge = await startHostPortForward(box.vm, 8080, port);
  console.log(`${GREEN}Listening on http://127.0.0.1:${port}${RESET} (Ctrl+C to stop)\n`);

  await new Promise<void>((resolve) => {
    const shutdown = async () => {
      await bridge.close();
      await running.stop();
      await box.stop();
      resolve();
    };
    process.once("SIGINT", () => void shutdown());
    process.once("SIGTERM", () => void shutdown());
  });
}

async function cmdPush(args: string[]): Promise<void> {
  const { positional, flags } = parseFlags(args);
  const ociDir = positional[0];
  const targetRef = positional[1];
  if (!ociDir || !targetRef) {
    throw new Error(
      "Usage: buildpack82 push <oci-dir> <region-docker.pkg.dev/project/repo/image:tag> [--dry-run] [--token TOKEN]",
    );
  }
  const absOci = path.resolve(ociDir);
  const dryRun = Boolean(flags["dry-run"]);

  let accessToken = typeof flags.token === "string" ? flags.token : process.env.BUILDPACK82_TOKEN;
  if (!dryRun && !accessToken && !targetRef.startsWith("http://")) {
    try {
      accessToken = execFileSync("gcloud", ["auth", "print-access-token"], {
        encoding: "utf8",
      }).trim();
    } catch {
      throw new Error(
        "No --token provided and `gcloud auth print-access-token` failed. Pass --token <oauth2-token> or run --dry-run.",
      );
    }
  }

  const res = await pushOciLayout({
    targetRef,
    accessToken,
    dryRun,
    readIndex: async () => new Uint8Array(fs.readFileSync(path.join(absOci, "index.json"))),
    readBlob: async (digest) => {
      const hex = digest.replace(/^sha256:/, "");
      return new Uint8Array(fs.readFileSync(path.join(absOci, "blobs", "sha256", hex)));
    },
    onProgress: (msg) => console.log(`  ${DIM}${msg}${RESET}`),
  });

  console.log(
    `\n${GREEN}${res.dryRun ? "Dry-run plan ready" : "Push succeeded"}${RESET} (${res.uploadedBlobs.length} blobs, ${formatBytes(res.totalUploadedBytes)})`,
  );
  console.log(`  Manifest: ${res.manifestDigest}`);
  console.log(`  Deploy:   ${CYAN}${res.deployCommand}${RESET}`);
}

async function cmdSecurityCheck(args: string[]): Promise<void> {
  const { positional } = parseFlags(args);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "buildpack82-sec-"));
  const srcDir = positional[0] ? path.resolve(positional[0]) : tmpDir;

  // Stage a controlled symlink-escape probe inside a temp project dir so we never touch user dirs.
  const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), "buildpack82-sec-probe-"));
  try {
    if (positional[0] && fs.existsSync(srcDir)) {
      for (const name of fs.readdirSync(srcDir)) {
        if (name === ".git" || name === "node_modules") continue;
        fs.cpSync(path.join(srcDir, name), path.join(probeDir, name), {
          recursive: true,
        });
      }
    } else {
      fs.writeFileSync(path.join(probeDir, "hello.txt"), "ok\n");
    }
    fs.symlinkSync("/etc/hostname", path.join(probeDir, ".symlink-escape-probe"));

    // Plant a host secret in host process.env to prove it never crosses into the guest.
    process.env.BUILDPACK82_HOST_SECRET = "host-secret-must-never-leak";

    console.log(`${BOLD}buildpack82 security-check${RESET}`);
    console.log(`${DIM}Testing 4 ProdSec sandbox invariants live inside unkernel...${RESET}\n`);

    const box = await bootSandboxedVm({
      sourceDir: probeDir,
      netMode: "registries",
    });

    try {
      const engine = new Buildpack82Engine(box.vm);
      const checks = await engine.runSecuritySelfTest({
        sourceMountPath: "/src",
        hasSymlinkProbe: true,
        sentinelEnvKey: "BUILDPACK82_HOST_SECRET",
      });

      let allBlocked = true;
      for (const c of checks) {
        const badge = c.blocked
          ? `${GREEN}[BLOCKED]${RESET}`
          : `${RED}[FAILED ]${RESET}`;
        if (!c.blocked) allBlocked = false;
        console.log(`${badge} ${BOLD}${c.title}${RESET}`);
        console.log(`          Attack: ${DIM}${c.attack}${RESET}`);
        console.log(`          Result: ${c.detail}`);
      }

      if (box.auditEvents.length > 0) {
        console.log(`\n${BOLD}Host Sandbox Audit Log (${box.auditEvents.length} events)${RESET}`);
        for (const ev of box.auditEvents) {
          console.log(`  ${YELLOW}${ev.kind}${RESET} ${DIM}${ev.target}${RESET} - ${ev.detail}`);
        }
      }

      if (!allBlocked) {
        process.exitCode = 1;
      } else {
        console.log(`\n${GREEN}All ${checks.length}/4 ProdSec containment checks passed.${RESET}`);
      }
    } finally {
      await box.stop();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(probeDir, { recursive: true, force: true });
  }
}

export async function main(argv: string[]): Promise<void> {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
    printHelp();
    return;
  }
  switch (cmd) {
    case "init":
      return cmdInit(rest);
    case "detect":
      return cmdDetect(rest);
    case "build":
      return cmdBuild(rest);
    case "inspect":
      return cmdInspect(rest);
    case "run":
      return cmdRun(rest);
    case "push":
      return cmdPush(rest);
    case "security-check":
      return cmdSecurityCheck(rest);
    default:
      throw new Error(`Unknown command "${cmd}". Run "buildpack82 --help".`);
  }
}

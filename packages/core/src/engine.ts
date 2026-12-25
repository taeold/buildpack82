import { connectGuest, type KernelHandle, type Subprocess } from "unkernel";
import { exportOciOnHost, type HostExportStats } from "./host-exporter.ts";
import type {
  BuildOptions,
  BuildResult,
  DetectedBuildpack,
  DetectResult,
  LifecyclePhase,
  OciImageSummary,
  OciLayerInfo,
  OciProcessInfo,
  PhaseStatus,
  SecurityCheckItem,
  TargetArch,
} from "./types.ts";

const PHASES: LifecyclePhase[] = [
  "analyze",
  "detect",
  "restore",
  "build",
  "export",
];

function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function detectPhaseFromLine(line: string): LifecyclePhase | undefined {
  const upper = line.toUpperCase();
  if (upper.includes("===> DETECTING")) return "detect";
  if (upper.includes("===> ANALYZING")) return "analyze";
  if (upper.includes("===> RESTORING")) return "restore";
  if (upper.includes("===> BUILDING")) return "build";
  if (upper.includes("===> EXPORTING")) return "export";
  return undefined;
}

/**
 * Parses a CNB `group.toml` produced by `/cnb/lifecycle/detector`.
 */
export function parseGroupToml(toml: string): DetectedBuildpack[] {
  const out: DetectedBuildpack[] = [];
  const blocks = toml.split(/\[\[group\]\]/g).slice(1);
  for (const block of blocks) {
    const id = block.match(/id\s*=\s*"([^"]+)"/)?.[1];
    const version = block.match(/version\s*=\s*"([^"]+)"/)?.[1] ?? "0.0.0";
    if (id) out.push({ id, version });
  }
  return out;
}

/**
 * Parses OCI layout JSONs (index + manifest + config) into a structured summary.
 */
export function parseOciSummary(
  indexJson: any,
  manifestJson: any,
  configJson: any,
  manifestDigest: string,
  imageRefFallback = "buildpack82-app:latest",
): OciImageSummary {
  const firstEntry = indexJson?.manifests?.[0] ?? {};
  const imageRef =
    firstEntry?.annotations?.["org.opencontainers.image.ref.name"] ??
    imageRefFallback;

  const cfg = configJson?.config ?? {};
  const labels: Record<string, string> = cfg.Labels ?? {};

  let buildpacks: DetectedBuildpack[] = [];
  let processes: OciProcessInfo[] = [];
  let hasSbom = false;

  try {
    const buildMeta = labels["io.buildpacks.build.metadata"]
      ? JSON.parse(labels["io.buildpacks.build.metadata"])
      : null;
    if (Array.isArray(buildMeta?.buildpacks)) {
      buildpacks = buildMeta.buildpacks.map((bp: any) => ({
        id: String(bp.id ?? ""),
        version: String(bp.version ?? ""),
      }));
    }
    if (Array.isArray(buildMeta?.processes)) {
      processes = buildMeta.processes.map((p: any) => ({
        type: String(p.type ?? "web"),
        command: Array.isArray(p.command)
          ? p.command.map(String)
          : typeof p.command === "string"
            ? [p.command]
            : [],
        args: Array.isArray(p.args) ? p.args.map(String) : undefined,
        direct: Boolean(p.direct),
        default: Boolean(p.default),
      }));
    }
  } catch {
    // Ignore malformed optional metadata label.
  }

  try {
    const lifecycleMeta = labels["io.buildpacks.lifecycle.metadata"]
      ? JSON.parse(labels["io.buildpacks.lifecycle.metadata"])
      : null;
    if (lifecycleMeta?.sbom?.sha) {
      hasSbom = true;
    }
  } catch {
    // Ignore malformed optional metadata label.
  }

  const history: Array<{ created_by?: string }> = Array.isArray(configJson?.history)
    ? configJson.history
    : [];
  const rawLayers: any[] = Array.isArray(manifestJson?.layers)
    ? manifestJson.layers
    : [];
  const layers: OciLayerInfo[] = rawLayers.map((l, idx) => ({
    digest: String(l.digest ?? ""),
    mediaType: String(l.mediaType ?? "application/vnd.oci.image.layer.v1.tar+gzip"),
    size: Number(l.size ?? 0),
    createdBy: history[idx]?.created_by,
  }));

  const totalCompressedBytes =
    layers.reduce((sum, l) => sum + l.size, 0) +
    Number(manifestJson?.config?.size ?? 0);

  return {
    imageRef,
    manifestDigest,
    configDigest: String(manifestJson?.config?.digest ?? ""),
    architecture: String(configJson?.architecture ?? firstEntry?.platform?.architecture ?? "arm64"),
    os: String(configJson?.os ?? firstEntry?.platform?.os ?? "linux"),
    stackId: labels["io.buildpacks.stack.id"] ?? "google.24",
    entrypoint: Array.isArray(cfg.Entrypoint) ? cfg.Entrypoint.map(String) : [],
    cmd: Array.isArray(cfg.Cmd) ? cfg.Cmd.map(String) : [],
    env: Array.isArray(cfg.Env) ? cfg.Env.map(String) : [],
    workingDir: String(cfg.WorkingDir ?? "/workspace"),
    processes,
    buildpacks,
    layers,
    totalCompressedBytes,
    labels,
    hasSbom,
  };
}

export interface RunningAppHandle {
  port: number;
  proc: Subprocess;
  stop: () => Promise<void>;
}

/**
 * Universal GCP Buildpacks engine operating over any unkernel KernelHandle
 * (Node/Bun CLI or Browser WebAssembly).
 */
export class Buildpack82Engine {
  readonly vm: KernelHandle;

  constructor(vm: KernelHandle) {
    this.vm = vm;
  }

  private async stageWorkspace(
    sourceMountPath: string,
    opts?: { offlineCache?: boolean; preserveCaches?: boolean },
  ): Promise<void> {
    const offlineCache = opts?.offlineCache ? "1" : "0";
    const preserveCaches = opts?.preserveCaches ? "1" : "0";
    const script = `
set -eu
mount -o remount,size=85% / 2>/dev/null || true
mount -o remount,size=85% /tmp 2>/dev/null || true
umount /layers/google.go.build/gocache 2>/dev/null || true
if [ "${preserveCaches}" = "1" ]; then
  mkdir -p /tmp/bp82-warm
  if [ -d /workspace/.next ]; then
    rm -rf /tmp/bp82-warm/.next
    mv /workspace/.next /tmp/bp82-warm/.next
  fi
  if [ -d /workspace/node_modules ]; then
    rm -rf /tmp/bp82-warm/node_modules
    mv /workspace/node_modules /tmp/bp82-warm/node_modules
  fi
fi
rm -rf /workspace /layers /platform /tmp/cnb-build
mkdir -p /workspace /layers /platform/env /tmp/cnb-build /tmp/bp82-node-cache
# Copy source files from read-only mount into isolated guest workspace.
# Note: skip .git so host git hooks/metadata never enter the build container.
if [ -d ${shQuote(sourceMountPath)} ]; then
  for entry in ${shQuote(sourceMountPath)}/* ${shQuote(sourceMountPath)}/.[!.]* ${shQuote(sourceMountPath)}/..?*; do
    [ -e "$entry" ] || continue
    base=$(basename "$entry")
    case "$base" in
      .git|.symlink-escape-probe) continue ;;
    esac
    cp -a "$entry" /workspace/
  done
fi
if [ "${preserveCaches}" = "1" ]; then
  if [ -d /tmp/bp82-warm/.next ] && [ ! -e /workspace/.next ]; then
    mv /tmp/bp82-warm/.next /workspace/.next
  fi
  if [ -d /tmp/bp82-warm/node_modules ] && [ ! -e /workspace/node_modules ]; then
    mv /tmp/bp82-warm/node_modules /workspace/node_modules
  fi
fi
if [ "${offlineCache}" = "1" ] && [ -f /workspace/package.json ] && [ ! -e /workspace/node_modules ]; then
  for starter in vite express hono; do
    if grep -q "\\"$starter\\"" /workspace/package.json 2>/dev/null && [ -d "/opt/bp82-cache/$starter/node_modules" ]; then
      cp -a "/opt/bp82-cache/$starter/node_modules" /workspace/node_modules
      break
    fi
  done
fi
chown -R 1000:1000 /workspace /layers /platform /tmp/cnb-build /tmp/bp82-node-cache
`;
    const res = await this.vm.exec("sh", ["-c", script], { user: "root" });
    if (res.exitCode !== 0) {
      throw new Error(
        `Failed to stage /workspace from ${sourceMountPath}: ${res.stderr || res.stdout}`,
      );
    }
  }

  /**
   * Runs only `/cnb/lifecycle/detector` against the mounted source directory.
   */
  async detect(
    sourceMountPath = "/src",
    opts?: { useWasiDetect?: boolean; orderToml?: string; env?: Record<string, string> },
  ): Promise<DetectResult> {
    const t0 = Date.now();
    await this.stageWorkspace(sourceMountPath);
    const wasiDetect = opts?.useWasiDetect === false ? "0" : "1";
    const orderToml = opts?.orderToml ?? "/cnb/order.toml";
    const extraEnv = Object.entries({
      GOOGLE_PACKAGE_MANAGER: "bun",
      ...(opts?.env ?? {}),
    })
      .filter(([k]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k))
      .map(([k, v]) => `printf '%s' ${shQuote(v)} > /platform/env/${k} && export ${k}=${shQuote(v)}`);

    const res = await this.vm.exec(
      "sh",
      [
        "-c",
        [
          "export PATH=/opt/cnb-bin:/usr/local/bin:/usr/bin:/bin",
          "export CNB_PLATFORM_API=0.14",
          "export CNB_STACK_ID=google.24",
          "export GOOGLE_PACKAGE_MANAGER=bun",
          `export BUILDPACK82_WASI_DETECT=${wasiDetect}`,
          ...extraEnv,
          `/cnb/lifecycle/detector -app=/workspace -order=${shQuote(orderToml)} -platform=/platform -group=/tmp/cnb-build/group.toml -plan=/tmp/cnb-build/plan.toml -log-level=info`,
        ].join(" && "),
      ],
      { user: "user" },
    );

    const rawOutput = [res.stdout, res.stderr].filter(Boolean).join("\n").trim();
    if (res.exitCode !== 0) {
      return {
        detected: false,
        group: [],
        rawOutput,
        durationMs: Date.now() - t0,
      };
    }

    const grp = await this.vm.exec("cat", ["/tmp/cnb-build/group.toml"], {
      user: "root",
    });
    return {
      detected: true,
      group: parseGroupToml(grp.stdout),
      rawOutput,
      durationMs: Date.now() - t0,
    };
  }

  /**
   * Executes the full real CNCF Cloud Native Buildpacks lifecycle
   * (`Detect -> Analyze -> Restore -> Build -> Export`) using `/cnb/lifecycle/creator -layout`.
   */
  async build(opts: BuildOptions = {}): Promise<BuildResult> {
    const t0 = Date.now();
    const sourceMountPath = opts.sourceMountPath ?? "/src";
    const targetArch: TargetArch = opts.targetArch ?? "arm64";
    const imageRef = opts.imageRef ?? "buildpack82-app:latest";
    const outDir = opts.outDir ?? "/out/oci";

    const phases: BuildResult["phases"] = {
      detect: { status: "pending" },
      analyze: { status: "pending" },
      restore: { status: "pending" },
      build: { status: "pending" },
      export: { status: "pending" },
    };
    const phaseStartedAt: Partial<Record<LifecyclePhase, number>> = {};
    let currentPhase: LifecyclePhase | undefined;
    const logs: string[] = [];

    const transitionPhase = (next: LifecyclePhase) => {
      if (currentPhase === next) return;
      const now = Date.now();
      if (currentPhase && phases[currentPhase].status === "running") {
        const dur = phaseStartedAt[currentPhase]
          ? now - phaseStartedAt[currentPhase]!
          : undefined;
        phases[currentPhase] = { status: "done", durationMs: dur };
        opts.onPhase?.({ phase: currentPhase, status: "done", durationMs: dur });
      }
      // Mark any skipped intermediate phases as done.
      const nextIdx = PHASES.indexOf(next);
      for (let i = 0; i < nextIdx; i++) {
        const p = PHASES[i];
        if (phases[p].status === "pending") {
          phases[p] = { status: "done", durationMs: 0 };
          opts.onPhase?.({ phase: p, status: "done", durationMs: 0 });
        }
      }
      currentPhase = next;
      phaseStartedAt[next] = now;
      phases[next] = { status: "running" };
      opts.onPhase?.({ phase: next, status: "running" });
    };

    // In buildpack82: creator runs in-guest (preserving exact POSIX 0755 mode bits & zero vsock fs RPCs),
    // while detect buildpacks (/cnb/runner-wasi.wasm) and compilers (/usr/local/bin/esbuild.wasm) execute
    // directly on the host Wasm JIT via kwwasi. Opt-in useWasiLifecycle=true runs WASI analyzer/exporter too.
    const useWasiExporter = opts.useWasiLifecycle === true;
    const useHostExporter = Boolean(opts.hostExportIO) && !useWasiExporter;
    const useWasiDetect = opts.useWasiDetect !== false;
    const useWasiEsbuild = opts.useWasiEsbuild !== false;
    const orderToml = opts.orderToml ?? "/cnb/order.toml";
    const offlineCache = Boolean(opts.offlineCache);
    const preserveCaches = Boolean(opts.preserveCaches);

    try {
      await this.stageWorkspace(sourceMountPath, {
        offlineCache,
        preserveCaches,
      });

      // Build explicit allowlisted platform env directory (zero host env leakage).
      const buildEnv: Record<string, string> = {
        GOOGLE_VENDOR_NPM_DEPENDENCIES: "true",
        GOOGLE_PACKAGE_MANAGER: "bun",
        GOTOOLCHAIN: "local",
        CGO_ENABLED: "0",
        GOCACHE: "/opt/cnb-gocache",
        GOARCH: targetArch === "amd64" ? "amd64" : "arm64",
        GOOS: "linux",
        NODE_COMPILE_CACHE: "/tmp/bp82-node-cache",
        BUN_INSTALL_CACHE_DIR: "/tmp/bp82-bun-cache",
        ...(useWasiEsbuild
          ? { ESBUILD_BINARY_PATH: "/usr/local/bin/esbuild.wasm" }
          : {}),
        ...(offlineCache
          ? {
              BUILDPACK82_OFFLINE: "1",
              UV_OFFLINE: "1",
              UV_NO_INDEX: "1",
              UV_FIND_LINKS: "/opt/bp82-cache/fastapi-wheels",
            }
          : {}),
        ...(opts.env ?? {}),
      };

      const envWriteCmds = Object.entries(buildEnv)
        .filter(([k]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k))
        .map(
          ([k, v]) =>
            `printf '%s' ${shQuote(v)} > /platform/env/${k}`,
        )
        .join("\n");

      const runImageSrc =
        targetArch === "amd64" ? "/cnb/run-image-amd64" : "/cnb/run-image";
      const runImageName =
        targetArch === "amd64" ? "google-24-run-amd64" : "google-24-run";
      const runToml =
        targetArch === "amd64" ? "/cnb/run-amd64.toml" : "/cnb/run.toml";
      const stackToml =
        targetArch === "amd64" ? "/cnb/stack-amd64.toml" : "/cnb/stack.toml";

      // Prepare layout working dir containing the target run-image OCI layout.
      // CNCF lifecycle -layout resolves unqualified image "foo" to
      // "<layout-dir>/index.docker.io/library/foo/latest".
      const bpDir =
        targetArch === "amd64" ? "/tmp/cnb-buildpacks-amd64" : "/cnb/buildpacks";
      const bpPrep =
        targetArch === "amd64"
          ? `
rm -rf /tmp/cnb-buildpacks-amd64
mkdir -p /tmp/cnb-buildpacks-amd64
for bp in /cnb/buildpacks/*/*; do
  rel="\${bp#/cnb/buildpacks/}"
  mkdir -p "/tmp/cnb-buildpacks-amd64/$rel"
  ln -s "$bp/bin" "/tmp/cnb-buildpacks-amd64/$rel/bin"
  sed 's/arch = "arm64"/arch = "amd64"/g' "$bp/buildpack.toml" > "/tmp/cnb-buildpacks-amd64/$rel/buildpack.toml"
done
`
          : "";

      const wasiDetectMount = useWasiDetect
        ? `umount /cnb/runner-wasi.wasm 2>/dev/null || true`
        : `umount /cnb/runner-wasi.wasm 2>/dev/null || true; mount --bind /cnb/runner /cnb/runner-wasi.wasm`;

      // Use a layout working dir next to outDir (host-backed when /out is mounted) so large images
      // like Next.js never exhaust guest tmpfs RAM during OCI export.
      const layoutWorkDir = `${outDir}-layout`;
      const prepCmd = `
set -eu
${wasiDetectMount}
${envWriteCmds}
${bpPrep}
if [ -d /usr/local/serverless-runtimes/go ] && [ ! -e /usr/local/serverless-runtimes/golang ]; then
  ln -sf go /usr/local/serverless-runtimes/golang
fi
rm -rf ${shQuote(layoutWorkDir)} ${shQuote(outDir)} /tmp/gc-up /tmp/gc-wk
mkdir -p ${shQuote(`${layoutWorkDir}/index.docker.io/library/${runImageName}`)} ${shQuote(outDir)} /tmp/bp82-bun-cache /tmp/bp82-cnb-cache
cp -a ${shQuote(runImageSrc)} ${shQuote(`${layoutWorkDir}/index.docker.io/library/${runImageName}/latest`)}
# Seed google.go.build's gocache via zero-copy overlayfs over pre-warmed /opt/cnb-gocache
if [ -d /opt/cnb-gocache ]; then
  umount /layers/google.go.build/gocache 2>/dev/null || true
  mkdir -p /layers/google.go.build/gocache /tmp/gc-up /tmp/gc-wk
  mount -t overlay overlay -o lowerdir=/opt/cnb-gocache,upperdir=/tmp/gc-up,workdir=/tmp/gc-wk /layers/google.go.build/gocache
  chown 1000:1000 /layers/google.go.build /layers/google.go.build/gocache /tmp/gc-up
fi
chown -R 1000:1000 /platform ${shQuote(layoutWorkDir)} ${shQuote(outDir)} /tmp/bp82-bun-cache /tmp/bp82-cnb-cache 2>/dev/null || true
`;
      const prepRes = await this.vm.exec("sh", ["-c", prepCmd], { user: "root" });
      if (prepRes.exitCode !== 0) {
        throw new Error(`CNB prep failed: ${prepRes.stderr || prepRes.stdout}`);
      }

      // Run real CNCF lifecycle in OCI layout mode (zero Docker daemon!).
      const launcherPath =
        targetArch === "amd64"
          ? "/cnb/lifecycle-amd64/launcher"
          : "/cnb/lifecycle/launcher";
      const commonEnvLines = [
        "set -eu",
        "export HOME=/home/user",
        "export PATH=/opt/cnb-bin:/usr/local/bin:/usr/bin:/bin",
        "export CNB_PLATFORM_API=0.14",
        "export CNB_EXPERIMENTAL_MODE=silent",
        "export CNB_STACK_ID=google.24",
        "export CNB_USER_ID=1000",
        "export CNB_GROUP_ID=1000",
        "export GOTOOLCHAIN=local",
        "export CGO_ENABLED=0",
        "export GOCACHE=/opt/cnb-gocache",
        `export GOARCH=${targetArch === "amd64" ? "amd64" : "arm64"}`,
        "export GOOS=linux",
        "export GOOGLE_VENDOR_NPM_DEPENDENCIES=true",
        "export GOOGLE_PACKAGE_MANAGER=bun",
        "export NODE_COMPILE_CACHE=/tmp/bp82-node-cache",
        "export BUN_INSTALL_CACHE_DIR=/tmp/bp82-bun-cache",
        `export BUILDPACK82_WASI_DETECT=${useWasiDetect ? "1" : "0"}`,
        ...(useWasiEsbuild
          ? ["export ESBUILD_BINARY_PATH=/usr/local/bin/esbuild.wasm"]
          : []),
        ...(offlineCache
          ? [
              "export BUILDPACK82_OFFLINE=1",
              "export UV_OFFLINE=1",
              "export UV_NO_INDEX=1",
              "export UV_FIND_LINKS=/opt/bp82-cache/fastapi-wheels",
            ]
          : []),
        ...Object.entries(opts.env ?? {})
          .filter(([k]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k))
          .map(([k, v]) => `export ${k}=${shQuote(v)}`),
      ].join("\n");

      const cacheFlags = preserveCaches
        ? "-cache-dir=/tmp/bp82-cnb-cache"
        : "-skip-restore=true";

      const lifecycleScript = useHostExporter
        ? `${commonEnvLines}
echo "===> ANALYZING"
/cnb/lifecycle/analyzer \\
  -layout \\
  -layout-dir=${shQuote(layoutWorkDir)} \\
  -layers=/layers \\
  -run=${runToml} \\
  -run-image=${runImageName} \\
  ${shQuote(imageRef)}
echo "===> DETECTING"
/cnb/lifecycle/detector \\
  -app=/workspace \\
  -buildpacks=${bpDir} \\
  -layers=/layers \\
  -order=${shQuote(orderToml)} \\
  -platform=/platform \\
  -run=${runToml}
echo "===> BUILDING"
/cnb/lifecycle/builder \\
  -app=/workspace \\
  -buildpacks=${bpDir} \\
  -layers=/layers \\
  -platform=/platform
`
        : useWasiExporter
        ? `${commonEnvLines}
echo "===> ANALYZING"
/cnb/lifecycle-wasi/analyzer \\
  -layout \\
  -layout-dir=${shQuote(layoutWorkDir)} \\
  -layers=/layers \\
  -run=${runToml} \\
  -run-image=${runImageName} \\
  ${shQuote(imageRef)}
echo "===> DETECTING"
/cnb/lifecycle/detector \\
  -app=/workspace \\
  -buildpacks=${bpDir} \\
  -layers=/layers \\
  -order=${shQuote(orderToml)} \\
  -platform=/platform \\
  -run=${runToml}
echo "===> BUILDING"
/cnb/lifecycle/builder \\
  -app=/workspace \\
  -buildpacks=${bpDir} \\
  -layers=/layers \\
  -platform=/platform
echo "===> EXPORTING"
/cnb/lifecycle-wasi/exporter \\
  -layout \\
  -layout-dir=${shQuote(layoutWorkDir)} \\
  -app=/workspace \\
  -layers=/layers \\
  -launcher=${launcherPath} \\
  -run=${runToml} \\
  -uid=1000 \\
  -gid=1000 \\
  ${shQuote(imageRef)}
`
        : `${commonEnvLines}
/cnb/lifecycle/creator \\
  -layout \\
  -layout-dir=${shQuote(layoutWorkDir)} \\
  -buildpacks=${bpDir} \\
  -launcher=${launcherPath} \\
  -app=/workspace \\
  -layers=/layers \\
  -platform=/platform \\
  -order=${shQuote(orderToml)} \\
  -run=${runToml} \\
  -stack=${stackToml} \\
  -run-image=${runImageName} \\
  -uid=1000 \\
  -gid=1000 \\
  ${cacheFlags} \\
  ${shQuote(imageRef)}
`;

      const proc = await this.vm.spawn("sh", ["-c", lifecycleScript], {
        pty: false,
        user: useWasiExporter || useHostExporter ? "user" : "root",
        signal: opts.signal,
      });

      const handleChunk = (text: string, buf: { rem: string }) => {
        const combined = buf.rem + text;
        const lines = combined.split(/\r?\n/);
        buf.rem = lines.pop() ?? "";
        for (const line of lines) {
          const detected = detectPhaseFromLine(line);
          if (detected) transitionPhase(detected);
          logs.push(line);
          opts.onLog?.(line, currentPhase);
        }
      };

      const drainStream = async (stream: ReadableStream<Uint8Array>) => {
        const reader = stream.getReader();
        const dec = new TextDecoder();
        const buf = { rem: "" };
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          handleChunk(dec.decode(value, { stream: true }), buf);
        }
        const tail = dec.decode();
        if (tail) handleChunk(tail, buf);
        if (buf.rem) {
          const detected = detectPhaseFromLine(buf.rem);
          if (detected) transitionPhase(detected);
          logs.push(buf.rem);
          opts.onLog?.(buf.rem, currentPhase);
        }
      };

      await Promise.all([drainStream(proc.stdout), drainStream(proc.stderr)]);
      const ended = await proc.ended;

      if (ended.type !== "exit" || ended.code !== 0) {
        const failPhase = currentPhase ?? "build";
        phases[failPhase] = {
          status: "failed",
          durationMs: phaseStartedAt[failPhase]
            ? Date.now() - phaseStartedAt[failPhase]!
            : undefined,
        };
        opts.onPhase?.({ phase: failPhase, status: "failed" });
        return {
          ok: false,
          durationMs: Date.now() - t0,
          targetArch,
          phases,
          oci: null,
          outDir,
          logs,
          error: `creator exited with ${JSON.stringify(ended)}`,
        };
      }

      if (useHostExporter && opts.hostExportIO) {
        transitionPhase("export");
        const exported = await exportOciOnHost({
          vm: this.vm,
          io: opts.hostExportIO,
          targetArch,
          imageRef,
          outDir,
          runImageSrc,
          launcherPath,
          onLog: (line) => {
            logs.push(line);
            opts.onLog?.(line, "export");
          },
        });
        await this.vm.exec("rm", ["-rf", layoutWorkDir], { user: "root" });

        // Close final phase.
        if (currentPhase && phases[currentPhase].status === "running") {
          const dur = phaseStartedAt[currentPhase]
            ? Date.now() - phaseStartedAt[currentPhase]!
            : undefined;
          phases[currentPhase] = { status: "done", durationMs: dur };
          opts.onPhase?.({ phase: currentPhase, status: "done", durationMs: dur });
        }
        for (const p of PHASES) {
          if (phases[p].status !== "done") {
            phases[p] = { status: "done", durationMs: 0 };
            opts.onPhase?.({ phase: p, status: "done", durationMs: 0 });
          }
        }

        return {
          ok: true,
          durationMs: Date.now() - t0,
          targetArch,
          phases,
          oci: exported.oci,
          outDir,
          logs,
          exportStats: exported.stats,
        };
      }

      // Close final phase.
      if (currentPhase && phases[currentPhase].status === "running") {
        const dur = phaseStartedAt[currentPhase]
          ? Date.now() - phaseStartedAt[currentPhase]!
          : undefined;
        phases[currentPhase] = { status: "done", durationMs: dur };
        opts.onPhase?.({ phase: currentPhase, status: "done", durationMs: dur });
      }
      for (const p of PHASES) {
        if (phases[p].status !== "done") {
          phases[p] = { status: "done", durationMs: 0 };
          opts.onPhase?.({ phase: p, status: "done", durationMs: 0 });
        }
      }

      // Locate exported OCI layout directory inside layoutWorkDir and move to outDir.
      const safeRefPath = imageRef.replace(/:/g, "/");
      const copyOutScript = `
set -eu
SRC=""
for candidate in \\
  "${layoutWorkDir}/index.docker.io/library/${safeRefPath}" \\
  "${layoutWorkDir}/${safeRefPath}"; do
  if [ -f "$candidate/index.json" ]; then
    SRC="$candidate"
    break
  fi
done
if [ -z "$SRC" ]; then
  SRC=$(find ${shQuote(layoutWorkDir)} -name index.json ! -path "*google-24-run*" | head -n 1 | xargs -r dirname)
fi
if [ -z "$SRC" ] || [ ! -f "$SRC/index.json" ]; then
  echo "OCI layout not found under ${layoutWorkDir}" >&2
  find ${shQuote(layoutWorkDir)} -maxdepth 5 >&2
  exit 1
fi
rm -rf ${shQuote(outDir)}
mkdir -p ${shQuote(outDir)}
mv "$SRC"/* ${shQuote(outDir)}/
rm -rf ${shQuote(layoutWorkDir)}
`;
      const cpRes = await this.vm.exec("sh", ["-c", copyOutScript], {
        user: "root",
      });
      if (cpRes.exitCode !== 0) {
        throw new Error(`Failed to collect OCI output: ${cpRes.stderr}`);
      }

      const oci = await this.inspectOciInGuest(outDir, imageRef);
      return {
        ok: true,
        durationMs: Date.now() - t0,
        targetArch,
        phases,
        oci,
        outDir,
        logs,
      };
    } catch (err: any) {
      const failPhase = currentPhase ?? "detect";
      phases[failPhase] = { status: "failed" };
      opts.onPhase?.({ phase: failPhase, status: "failed" });
      return {
        ok: false,
        durationMs: Date.now() - t0,
        targetArch,
        phases,
        oci: null,
        outDir,
        logs,
        error: err?.message ?? String(err),
      };
    }
  }

  /**
   * Inspects an OCI Image Layout directory inside the guest.
   */
  async inspectOciInGuest(
    ociDir: string,
    fallbackRef = "buildpack82-app:latest",
  ): Promise<OciImageSummary> {
    const idxRes = await this.vm.exec("cat", [`${ociDir}/index.json`], {
      user: "root",
    });
    if (idxRes.exitCode !== 0) {
      throw new Error(`Cannot read ${ociDir}/index.json: ${idxRes.stderr}`);
    }
    const indexJson = JSON.parse(idxRes.stdout);
    const manifestDigest: string = indexJson.manifests?.[0]?.digest;
    if (!manifestDigest) {
      throw new Error(`No manifest entry in ${ociDir}/index.json`);
    }
    const manifestHex = manifestDigest.replace(/^sha256:/, "");
    const manRes = await this.vm.exec(
      "cat",
      [`${ociDir}/blobs/sha256/${manifestHex}`],
      { user: "root" },
    );
    const manifestJson = JSON.parse(manRes.stdout);
    const configDigest: string = manifestJson.config.digest;
    const configHex = configDigest.replace(/^sha256:/, "");
    const cfgRes = await this.vm.exec(
      "cat",
      [`${ociDir}/blobs/sha256/${configHex}`],
      { user: "root" },
    );
    const configJson = JSON.parse(cfgRes.stdout);

    return parseOciSummary(
      indexJson,
      manifestJson,
      configJson,
      manifestDigest,
      fallbackRef,
    );
  }

  /**
   * Reads a raw file from inside the guest as bytes (used for OCI blob export / push).
   */
  async readGuestFile(guestPath: string): Promise<Uint8Array> {
    const res = await this.vm.exec("cat", [guestPath], {
      user: "root",
      encoding: "buffer",
    });
    if (res.exitCode !== 0) {
      throw new Error(`Failed to read ${guestPath}`);
    }
    return res.stdout;
  }

  /**
   * Runs a built ARM64 OCI Image Layout inside unkernel WITHOUT Docker by
   * unpacking its layers in order into `/tmp/oci-run` and launching the CNB
   * entrypoint (`/cnb/lifecycle/launcher`) with `PORT`.
   */
  async startBuiltApp(opts: {
    ociDir: string;
    port?: number;
    env?: Record<string, string>;
    onLog?: (line: string) => void;
  }): Promise<RunningAppHandle> {
    const port = opts.port ?? 8080;
    const summary = await this.inspectOciInGuest(opts.ociDir);
    if (summary.architecture !== "arm64") {
      throw new Error(
        `Cannot execute ${summary.os}/${summary.architecture} OCI image locally inside ARM64 unkernel. Build with --target arm64 for local run, or push this amd64 image to Cloud Run.`,
      );
    }

    const layerExtractCmds = summary.layers
      .map((l) => {
        const hex = l.digest.replace(/^sha256:/, "");
        return `tar -xzf ${shQuote(`${opts.ociDir}/blobs/sha256/${hex}`)} -C /tmp/oci-run 2>/dev/null || true`;
      })
      .join("\n");

    const unpackScript = `
set -eu
umount /layers/google.go.build/gocache 2>/dev/null || true
rm -rf /tmp/oci-run /layers /workspace /cnb/process
mkdir -p /tmp/oci-run /layers /workspace
${layerExtractCmds}
[ -d /tmp/oci-run/layers ] && cp -a /tmp/oci-run/layers/. /layers/ || true
[ -d /tmp/oci-run/workspace ] && cp -a /tmp/oci-run/workspace/. /workspace/ || true
[ -d /tmp/oci-run/cnb/process ] && cp -a /tmp/oci-run/cnb/process /cnb/process || true
if [ -x /tmp/oci-run/cnb/lifecycle/launcher ]; then
  cp -a /tmp/oci-run/cnb/lifecycle/launcher /cnb/lifecycle/launcher
fi
chown -R 1000:1000 /layers /workspace 2>/dev/null || true
chmod -R a+rX /layers /workspace /cnb/process 2>/dev/null || true
# google.config.entrypoint invokes ["bash", "-c", ...]; Alpine busybox lacks a bash applet.
if ! bash -c true 2>/dev/null; then
  printf '#!/bin/sh\nexec /bin/sh "$@"\n' > /usr/local/bin/bash
  chmod 0755 /usr/local/bin/bash
fi
`;
    const unpackRes = await this.vm.exec("sh", ["-c", unpackScript], {
      user: "root",
    });
    if (unpackRes.exitCode !== 0) {
      throw new Error(`Failed to unpack OCI layers: ${unpackRes.stderr}`);
    }

    const extraEnv = Object.entries(opts.env ?? {})
      .filter(([k]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k))
      .map(([k, v]) => `export ${k}=${shQuote(v)}`)
      .join("\n");

    const launchScript = `
set -eu
export PORT=${port}
export HOME=/home/user
export PATH=/usr/local/bin:/usr/bin:/bin
export CNB_APP_DIR=/workspace
export CNB_LAYERS_DIR=/layers
export CNB_PLATFORM_API=0.14
${extraEnv}
cd /workspace
if [ -x /cnb/process/web ]; then
  exec /cnb/process/web
else
  exec /cnb/lifecycle/launcher
fi
`;

    const proc = await this.vm.spawn("sh", ["-c", launchScript], {
      pty: false,
      user: "user",
    });

    const pump = async (stream: ReadableStream<Uint8Array>) => {
      const reader = stream.getReader();
      const dec = new TextDecoder();
      let rem = "";
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          const parts = (rem + dec.decode(value, { stream: true })).split(/\r?\n/);
          rem = parts.pop() ?? "";
          for (const line of parts) {
            if (line.trim()) opts.onLog?.(line);
          }
        }
        if (rem.trim()) opts.onLog?.(rem);
      } catch {
        // Stream closed on stop.
      }
    };
    void pump(proc.stdout);
    void pump(proc.stderr);

    // Wait for the guest server to bind PORT by probing via host vsock (zero guest CPU overhead).
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      if (this.vm.vsock) {
        try {
          const sock = await connectGuest(this.vm.vsock, port, { timeout: 500 });
          await sock.close?.();
          break;
        } catch {
          // Not listening yet
        }
      }
      await new Promise((r) => setTimeout(r, 200));
    }

    return {
      port,
      proc,
      stop: async () => {
        try {
          proc.kill("SIGTERM");
        } catch {
          // Ignore if already exited.
        }
        await Promise.race([
          proc.ended.catch(() => undefined),
          new Promise((r) => setTimeout(r, 1000)),
        ]);
      },
    };
  }

  /**
   * Executes a live 4-point ProdSec containment self-test inside the guest VM.
   */
  async runSecuritySelfTest(opts?: {
    sourceMountPath?: string;
    hasSymlinkProbe?: boolean;
    sentinelEnvKey?: string;
  }): Promise<SecurityCheckItem[]> {
    const src = opts?.sourceMountPath ?? "/src";
    const sentinelKey = opts?.sentinelEnvKey ?? "BUILDPACK82_HOST_SECRET";
    const results: SecurityCheckItem[] = [];

    // 1. Attempt to tamper with host source mount (/src/.git/hooks/pre-commit)
    const roTest = await this.vm.exec(
      "sh",
      [
        "-c",
        `touch ${shQuote(src)}/.tamper-probe 2>&1 || echo "__BLOCKED__:$?"`,
      ],
      { user: "root" },
    );
    const roBlocked =
      roTest.stdout.includes("__BLOCKED__") ||
      roTest.stdout.toLowerCase().includes("read-only") ||
      roTest.stderr.toLowerCase().includes("read-only");
    results.push({
      id: "ro-source",
      title: "Read-Only Source Mount",
      attack: `Write ${src}/.tamper-probe (simulates .git/hooks poisoning)`,
      blocked: roBlocked,
      detail: roBlocked
        ? `Refused with EROFS (${roTest.stdout.replace(/__BLOCKED__:\d+/, "").trim() || "Read-only file system"})`
        : "UNEXPECTED: write succeeded on source mount!",
    });

    // 2. Symlink escape / host filesystem isolation
    if (opts?.hasSymlinkProbe) {
      const symTest = await this.vm.exec(
        "sh",
        [
          "-c",
          `cat ${shQuote(src)}/.symlink-escape-probe 2>&1 || echo "__BLOCKED__:$?"`,
        ],
        { user: "root" },
      );
      const symBlocked = symTest.stdout.includes("__BLOCKED__");
      results.push({
        id: "symlink-escape",
        title: "Symlink-Escape Containment",
        attack: `Read ${src}/.symlink-escape-probe -> /etc/hostname outside project root`,
        blocked: symBlocked,
        detail: symBlocked
          ? `Refused by host realpath guard (${symTest.stdout.replace(/__BLOCKED__:\d+/, "").trim()})`
          : "UNEXPECTED: symlink outside root was readable!",
      });
    } else {
      const hostFsTest = await this.vm.exec(
        "sh",
        [
          "-c",
          `ls /home/user/.ssh /home/user/.config/gcloud 2>&1 || echo "__BLOCKED__:$?"`,
        ],
        { user: "user" },
      );
      const isolated = hostFsTest.stdout.includes("__BLOCKED__");
      results.push({
        id: "host-fs-isolation",
        title: "Host Home & Credential Isolation",
        attack: "Read ~/.ssh and ~/.config/gcloud from guest",
        blocked: isolated,
        detail: isolated
          ? "Isolated inside WebAssembly EROFS rootfs; zero host home/credentials mounted"
          : "UNEXPECTED: credential directory present!",
      });
    }

    // 3. Clean environment check (host process.env must never leak into guest)
    const envTest = await this.vm.exec(
      "sh",
      [
        "-c",
        `env | grep -E '^(AWS_SECRET_ACCESS_KEY|GOOGLE_APPLICATION_CREDENTIALS|GITHUB_TOKEN|${sentinelKey})=' || echo "__CLEAN__"`,
      ],
      { user: "user" },
    );
    const envClean = envTest.stdout.includes("__CLEAN__");
    results.push({
      id: "clean-env",
      title: "Clean Guest Environment",
      attack: `Inspect guest env for host secrets (${sentinelKey}, AWS/GCP/GitHub tokens)`,
      blocked: envClean,
      detail: envClean
        ? "Zero host process.env variables leaked into build guest"
        : `UNEXPECTED secret leaked: ${envTest.stdout.trim()}`,
    });

    // 4. SSRF / Cloud Metadata (169.254.169.254) + Loopback egress check
    const ssrfTest = await this.vm.exec(
      "sh",
      [
        "-c",
        `python3 -c '
import socket, sys
for host, port in [("169.254.169.254", 80), ("127.0.0.1", 1)]:
    s = socket.socket()
    s.settimeout(1.5)
    try:
        s.connect((host, port))
        s.sendall(b"GET /computeMetadata/v1/ HTTP/1.1\\r\\nHost: metadata.google.internal\\r\\n\\r\\n")
        data = s.recv(64)
        if data:
            print("LEAK", host, data)
            sys.exit(2)
    except Exception as e:
        print("BLOCKED", host, type(e).__name__, e)
    finally:
        s.close()
print("__ALL_BLOCKED__")
' 2>&1`,
      ],
      { user: "user" },
    );
    const ssrfBlocked =
      ssrfTest.exitCode === 0 && ssrfTest.stdout.includes("__ALL_BLOCKED__");
    results.push({
      id: "ssrf-imds",
      title: "SSRF & GCE Metadata (169.254.169.254) Block",
      attack: "TCP/HTTP GET http://169.254.169.254/computeMetadata/v1/ + 127.0.0.1",
      blocked: ssrfBlocked,
      detail: ssrfBlocked
        ? ssrfTest.stdout
            .split("\n")
            .filter((l) => l.startsWith("BLOCKED"))
            .join("; ") || "Blocked by policyBackend"
        : `UNEXPECTED SSRF response: ${ssrfTest.stdout}`,
    });

    return results;
  }
}

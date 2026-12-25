import type { KernelHandle } from "unkernel";
import { parseOciSummary } from "./engine.ts";
import type { OciImageSummary, TargetArch } from "./types.ts";

export interface CachedLayerBlob {
  digest: string;
  diffId: string;
  size: number;
  getBytes: () => Promise<Uint8Array>;
  copyToOut?: (relPath: string) => Promise<void>;
}

export interface HostLayerCache {
  get(cacheKey: string): Promise<CachedLayerBlob | null>;
  put(
    cacheKey: string,
    entry: { digest: string; diffId: string; gzBytes: Uint8Array },
  ): Promise<void>;
}

export interface HostExportIO {
  /** Read a file relative to the mounted `/out` directory. */
  readOutFile(relPath: string): Promise<Uint8Array>;
  /** Write a file relative to the mounted `/out` directory (creating parent dirs). */
  writeOutFile(relPath: string, data: Uint8Array): Promise<void>;
  /** Remove a file or directory recursively relative to `/out`. */
  rmOut(relPath: string): Promise<void>;
  /** Compute lowercase hex SHA-256 of bytes. */
  sha256Hex(data: Uint8Array): Promise<string>;
  /** Gzip-compress bytes natively on the host. */
  gzip(data: Uint8Array): Promise<Uint8Array>;
  /** Optional cache for immutable runtime/launcher layers. */
  layerCache?: HostLayerCache;
}

export interface HostExportStats {
  totalLayers: number;
  cacheHits: number;
  cacheMisses: number;
  guestTarMs: number;
  hostPackMs: number;
}

export interface HostExportOptions {
  vm: KernelHandle;
  io: HostExportIO;
  targetArch: TargetArch;
  imageRef: string;
  /** Guest path for the exported OCI layout (must live under `/out`, e.g. "/out/oci"). */
  outDir: string;
  runImageSrc: string;
  launcherPath: string;
  onLog?: (line: string) => void;
}

interface ParsedProcess {
  type: string;
  command: string[];
  args?: string[];
  direct?: boolean;
  workingDir?: string;
  buildpackId?: string;
}

interface ParsedBuildpack {
  id: string;
  version: string;
  api?: string;
}

interface DiscoveredLayer {
  id: string;
  bpId: string;
  bpVersion: string;
  layerName: string;
  tomlPath: string;
  dirExists: boolean;
  fingerprint: string;
  approxBytes: number;
  tomlContent: string;
}

const EPOCH_ISO = "1980-01-01T00:00:01Z";
const OCI_LAYER_MEDIA_TYPE = "application/vnd.oci.image.layer.v1.tar+gzip";
const OCI_CONFIG_MEDIA_TYPE = "application/vnd.oci.image.config.v1+json";
const OCI_MANIFEST_MEDIA_TYPE = "application/vnd.oci.image.manifest.v1+json";
const OCI_INDEX_MEDIA_TYPE = "application/vnd.oci.image.index.v1+json";

function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function parseTomlStringArray(raw: string): string[] {
  const out: string[] = [];
  const re = /"((?:\\.|[^"\\])*)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    out.push(m[1].replace(/\\"/g, '"').replace(/\\\\/g, "\\"));
  }
  return out;
}

/**
 * Parses CNB `/layers/config/metadata.toml` produced by `/cnb/lifecycle/builder`.
 */
export function parseMetadataToml(toml: string): {
  defaultProcessType?: string;
  buildpacks: ParsedBuildpack[];
  processes: ParsedProcess[];
} {
  const defaultMatch = toml.match(
    /^\s*buildpack-default-process-type\s*=\s*"([^"]+)"/m,
  );
  const defaultProcessType = defaultMatch?.[1];

  const buildpacks: ParsedBuildpack[] = [];
  const processes: ParsedProcess[] = [];

  const sectionRe = /^\[\[(buildpacks|processes)\]\]\s*$/gm;
  const headers: Array<{ kind: string; start: number; bodyStart: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = sectionRe.exec(toml)) !== null) {
    headers.push({
      kind: m[1],
      start: m.index,
      bodyStart: m.index + m[0].length,
    });
  }

  for (let i = 0; i < headers.length; i++) {
    const h = headers[i];
    const end = i + 1 < headers.length ? headers[i + 1].start : toml.length;
    const body = toml.slice(h.bodyStart, end);

    if (h.kind === "buildpacks") {
      const id = body.match(/^\s*id\s*=\s*"([^"]+)"/m)?.[1];
      const version = body.match(/^\s*version\s*=\s*"([^"]+)"/m)?.[1] ?? "0.0.0";
      const api = body.match(/^\s*api\s*=\s*"([^"]+)"/m)?.[1];
      if (id) buildpacks.push({ id, version, api });
    } else if (h.kind === "processes") {
      const type = body.match(/^\s*type\s*=\s*"([^"]+)"/m)?.[1];
      if (!type) continue;
      const cmdArrMatch = body.match(/^\s*command\s*=\s*\[([^\]]*)\]/m);
      const cmdStrMatch = body.match(/^\s*command\s*=\s*"([^"]+)"/m);
      const command = cmdArrMatch
        ? parseTomlStringArray(cmdArrMatch[1])
        : cmdStrMatch
          ? [cmdStrMatch[1]]
          : [];
      const argsMatch = body.match(/^\s*args\s*=\s*\[([^\]]*)\]/m);
      const args = argsMatch ? parseTomlStringArray(argsMatch[1]) : undefined;
      const directMatch = body.match(/^\s*direct\s*=\s*(true|false)/m);
      const direct = directMatch ? directMatch[1] === "true" : undefined;
      const wdMatch = body.match(/^\s*working-dir\s*=\s*"([^"]+)"/m);
      const bpIdMatch = body.match(/^\s*buildpack-id\s*=\s*"([^"]+)"/m);
      processes.push({
        type,
        command,
        args,
        direct,
        workingDir: wdMatch?.[1],
        buildpackId: bpIdMatch?.[1],
      });
    }
  }

  return { defaultProcessType, buildpacks, processes };
}

function isLaunchLayerToml(toml: string): boolean {
  // Match `launch = true` either at top level (old CNB API) or under `[types]`.
  return /^\s*launch\s*=\s*true\b/m.test(toml);
}

function isCacheableLayer(bpId: string, layerName: string, approxBytes: number): boolean {
  if (bpId === "google.nodejs.runtime" && layerName === "node") return true;
  if (bpId === "google.python.runtime" && layerName === "python") return true;
  if (bpId === "google.nodejs.bun" && layerName === "bun") return true;
  if (bpId === "google.go.runtime" && layerName === "go") return true;
  return approxBytes >= 4 * 1024 * 1024;
}

function outRel(outDir: string, subPath: string): string {
  const norm = outDir.replace(/^\/out\/?/, "").replace(/\/+$/, "");
  return norm ? `${norm}/${subPath}` : subPath;
}

/**
 * Creates a host-side in-memory layer cache (works in both Node and Browser).
 */
export function createMemoryLayerCache(): HostLayerCache {
  const store = new Map<string, { digest: string; diffId: string; gzBytes: Uint8Array }>();
  return {
    async get(cacheKey) {
      const hit = store.get(cacheKey);
      if (!hit) return null;
      return {
        digest: hit.digest,
        diffId: hit.diffId,
        size: hit.gzBytes.byteLength,
        getBytes: async () => hit.gzBytes,
      };
    },
    async put(cacheKey, entry) {
      store.set(cacheKey, entry);
    },
  };
}

/**
 * Exports the built CNB `/layers` + `/workspace` into a CNCF-compliant OCI Image Layout
 * by creating deterministic uncompressed POSIX tarballs in-guest (preserving exact 0755 bits,
 * symlinks, and uid/gid 1000:1000) and performing SHA-256 + gzip + immutable layer blob caching
 * natively on the host.
 *
 * Security: Host never executes guest code or follows host symlinks; it only reads flat `.tar`
 * streams written into `/out/.bp82-stage` and writes standard OCI JSON/blob files into `/out`.
 */
export async function exportOciOnHost(
  opts: HostExportOptions,
): Promise<{ oci: OciImageSummary; stats: HostExportStats }> {
  const { vm, io, targetArch, imageRef, outDir, runImageSrc, launcherPath, onLog } =
    opts;
  const stageRel = ".bp82-stage";
  const stageGuest = `/out/${stageRel}`;
  const log = (msg: string) => onLog?.(msg);

  await io.rmOut(stageRel);

  // 1. Discover run-image metadata, buildpack metadata, and launch layers inside the guest.
  const tDiscover = Date.now();
  const discoverScript = `
set -eu
mkdir -p ${shQuote(stageGuest)}
cp -a ${shQuote(runImageSrc)} ${shQuote(`${stageGuest}/run-image`)}
cat <<'__BP82_META_BEGIN__'
META_TOML
__BP82_META_BEGIN__
cat /layers/config/metadata.toml 2>/dev/null || true
echo "__BP82_META_END__"

echo "__BP82_LAUNCHER__"
stat -c '%s|%Y|%f' ${shQuote(launcherPath)} 2>/dev/null || echo "0|0|0"

echo "__BP82_SBOM__"
if [ -d /layers/sbom ] && [ -n "$(ls -A /layers/sbom 2>/dev/null)" ]; then
  echo "1"
else
  echo "0"
fi

echo "__BP82_LAYERS__"
for bpdir in /layers/*; do
  [ -d "$bpdir" ] || continue
  bp=$(basename "$bpdir")
  case "$bp" in
    config|sbom) continue ;;
  esac
  for toml in "$bpdir"/*.toml; do
    [ -f "$toml" ] || continue
    base=$(basename "$toml" .toml)
    case "$base" in
      launch|build|store|*.sbom) continue ;;
    esac
    if grep -Eq '^[[:space:]]*launch[[:space:]]*=[[:space:]]*true' "$toml"; then
      dir="$bpdir/$base"
      hasdir=0
      bytes=0
      fp=""
      if [ -d "$dir" ]; then
        hasdir=1
        bytes=$(du -sb "$dir" 2>/dev/null | cut -f1 || echo 0)
        fp=$( (cat "$toml"; printf '\n--FILES--\n'; find "$dir" -printf '%P|%y|%m|%s|%l\n' | LC_ALL=C sort) | sha256sum | cut -d' ' -f1 )
      else
        fp=$(sha256sum "$toml" | cut -d' ' -f1)
      fi
      printf 'LAYER\t%s\t%s\t%s\t%s\t%s\n' "$bp" "$base" "$hasdir" "$bytes" "$fp"
    fi
  done
done
`;
  const discRes = await vm.exec("sh", ["-c", discoverScript], { user: "root" });
  if (discRes.exitCode !== 0) {
    throw new Error(`Host exporter discovery failed: ${discRes.stderr || discRes.stdout}`);
  }

  const outText = discRes.stdout;
  const metaMatch = outText.match(/META_TOML\n([\s\S]*?)__BP82_META_END__/);
  const metadataToml = metaMatch?.[1] ?? "";
  const launcherStat =
    outText.match(/__BP82_LAUNCHER__\n([^\n]+)/)?.[1]?.trim() ?? "0|0|0";
  const hasSbom =
    (outText.match(/__BP82_SBOM__\n([^\n]+)/)?.[1]?.trim() ?? "0") === "1";

  const parsedMeta = parseMetadataToml(metadataToml);
  const bpVersionMap = new Map<string, string>();
  for (const bp of parsedMeta.buildpacks) {
    bpVersionMap.set(bp.id, bp.version);
  }
  const bpOrderIndex = new Map<string, number>();
  parsedMeta.buildpacks.forEach((bp, idx) => bpOrderIndex.set(bp.id, idx));

  const discovered: DiscoveredLayer[] = [];
  const layerSection = outText.split("__BP82_LAYERS__\n")[1] ?? "";
  for (const line of layerSection.split(/\r?\n/)) {
    if (!line.startsWith("LAYER\t")) continue;
    const [, bpId, layerName, hasDirStr, bytesStr, fp] = line.split("\t");
    if (!bpId || !layerName) continue;
    discovered.push({
      id: `${bpId}/${layerName}`,
      bpId,
      bpVersion: bpVersionMap.get(bpId) ?? "0.0.0",
      layerName,
      tomlPath: `layers/${bpId}/${layerName}.toml`,
      dirExists: hasDirStr === "1",
      fingerprint: fp ?? "",
      approxBytes: Number(bytesStr) || 0,
      tomlContent: "",
    });
  }

  // Sort layers in buildpack group order, then alphabetically by layer name (matches CNB exporter).
  discovered.sort((a, b) => {
    const ai = bpOrderIndex.get(a.bpId) ?? 999;
    const bi = bpOrderIndex.get(b.bpId) ?? 999;
    if (ai !== bi) return ai - bi;
    return a.layerName.localeCompare(b.layerName);
  });

  // Read run-image OCI layout from staged copy.
  const dec = new TextDecoder();
  const enc = new TextEncoder();
  const runIndex = JSON.parse(
    dec.decode(await io.readOutFile(`${stageRel}/run-image/index.json`)),
  );
  const runManifestDigest: string = runIndex.manifests?.[0]?.digest ?? "";
  const runManifestHex = runManifestDigest.replace(/^sha256:/, "");
  const runManifest = JSON.parse(
    dec.decode(
      await io.readOutFile(`${stageRel}/run-image/blobs/sha256/${runManifestHex}`),
    ),
  );
  const runConfigHex = String(runManifest.config.digest).replace(/^sha256:/, "");
  const runConfig = JSON.parse(
    dec.decode(
      await io.readOutFile(`${stageRel}/run-image/blobs/sha256/${runConfigHex}`),
    ),
  );

  // 2. Plan every layer and check host immutable layer cache BEFORE tarring in-guest!
  interface LayerPlan {
    key: string;
    stageTarName?: string;
    createdBy: string;
    cacheKey?: string;
    cacheHit?: CachedLayerBlob | null;
    bpId?: string;
    layerName?: string;
    kind: "bp" | "sbom" | "app" | "launcher" | "config" | "process";
    tarCmd?: string;
  }

  const tarFlags =
    "--sort=name --mtime='UTC 1980-01-01' --owner=1000 --group=1000 --numeric-owner";
  const plans: LayerPlan[] = [];
  let cacheHits = 0;
  let cacheMisses = 0;

  for (let i = 0; i < discovered.length; i++) {
    const l = discovered[i];
    const cacheable = isCacheableLayer(l.bpId, l.layerName, l.approxBytes);
    const cacheKey = cacheable
      ? `bp:${targetArch}:${l.bpId}:${l.layerName}:${l.fingerprint}`
      : undefined;
    const hit = cacheKey && io.layerCache ? await io.layerCache.get(cacheKey) : null;
    if (cacheKey) {
      if (hit) cacheHits++;
      else cacheMisses++;
    }
    const tarName = `bp-${i}.tar`;
    const paths = l.dirExists
      ? `${shQuote(`layers/${l.bpId}/${l.layerName}.toml`)} ${shQuote(`layers/${l.bpId}/${l.layerName}`)}`
      : shQuote(`layers/${l.bpId}/${l.layerName}.toml`);
    plans.push({
      key: l.id,
      stageTarName: hit ? undefined : tarName,
      createdBy: `Layer: '${l.layerName}', Created by buildpack: ${l.bpId}@${l.bpVersion}`,
      cacheKey,
      cacheHit: hit,
      bpId: l.bpId,
      layerName: l.layerName,
      kind: "bp",
      tarCmd: hit
        ? undefined
        : `tar ${tarFlags} -cf ${shQuote(`${stageGuest}/${tarName}`)} -C / ${paths}`,
    });
  }

  if (hasSbom) {
    plans.push({
      key: "sbom",
      stageTarName: "sbom.tar",
      createdBy: "Software Bill-of-Materials",
      kind: "sbom",
      tarCmd: `tar ${tarFlags} -cf ${shQuote(`${stageGuest}/sbom.tar`)} -C / layers/sbom`,
    });
  }

  // Application layer (/workspace)
  plans.push({
    key: "app",
    stageTarName: "app.tar",
    createdBy: "Application Layer",
    kind: "app",
    tarCmd: `tar ${tarFlags} -cf ${shQuote(`${stageGuest}/app.tar`)} -C / workspace`,
  });

  // Launcher layer (always cacheable per arch + launcher binary stat!)
  const launcherCacheKey = `launcher:${targetArch}:${launcherStat}`;
  const launcherHit = io.layerCache
    ? await io.layerCache.get(launcherCacheKey)
    : null;
  if (io.layerCache) {
    if (launcherHit) cacheHits++;
    else cacheMisses++;
  }
  const launcherRel = launcherPath.replace(/^\//, "");
  const launcherTransform =
    launcherRel !== "cnb/lifecycle/launcher"
      ? `--transform=${shQuote(`s|^${launcherRel}$|cnb/lifecycle/launcher|`)}`
      : "";
  plans.push({
    key: "launcher",
    stageTarName: launcherHit ? undefined : "launcher.tar",
    createdBy: "Buildpacks Application Launcher",
    cacheKey: launcherCacheKey,
    cacheHit: launcherHit,
    kind: "launcher",
    tarCmd: launcherHit
      ? undefined
      : `tar ${tarFlags} ${launcherTransform} -cf ${shQuote(`${stageGuest}/launcher.tar`)} -C / ${shQuote(launcherRel)}`,
  });

  // Launcher Config layer (/layers/config/metadata.toml)
  plans.push({
    key: "config",
    stageTarName: "config.tar",
    createdBy: "Buildpacks Launcher Config",
    kind: "config",
    tarCmd: `tar ${tarFlags} -cf ${shQuote(`${stageGuest}/config.tar`)} -C / layers/config/metadata.toml`,
  });

  // Process Types layer (/cnb/process/<type> -> /cnb/lifecycle/launcher)
  if (parsedMeta.processes.length > 0) {
    const procLinks = parsedMeta.processes
      .map(
        (p) =>
          `ln -sf /cnb/lifecycle/launcher ${shQuote(`/tmp/bp82-procs/cnb/process/${p.type}`)}`,
      )
      .join("\n");
    plans.push({
      key: "process",
      stageTarName: "process.tar",
      createdBy: "Buildpacks Process Types",
      kind: "process",
      tarCmd: `rm -rf /tmp/bp82-procs && mkdir -p /tmp/bp82-procs/cnb/process && ${procLinks} && tar ${tarFlags} -cf ${shQuote(`${stageGuest}/process.tar`)} -C /tmp/bp82-procs cnb/process && rm -rf /tmp/bp82-procs`,
    });
  }

  // 3. Run ONE single in-guest script to create all uncached uncompressed tarballs.
  const tTarStart = Date.now();
  const tarCmds = plans.map((p) => p.tarCmd).filter(Boolean) as string[];
  if (tarCmds.length > 0) {
    const tarScript = `set -eu\n${tarCmds.join("\n")}\n`;
    const tarRes = await vm.exec("sh", ["-c", tarScript], { user: "root" });
    if (tarRes.exitCode !== 0) {
      throw new Error(`Host exporter guest tar failed: ${tarRes.stderr || tarRes.stdout}`);
    }
  }
  const guestTarMs = Date.now() - tTarStart;

  // 4. Native host SHA-256 + parallel gzip + OCI layout assembly!
  const tPackStart = Date.now();
  await io.rmOut(outRel(outDir, ""));

  // Copy run-image base layer blobs into exported OCI layout.
  const finalLayers: Array<{ mediaType: string; digest: string; size: number }> = [];
  const finalDiffIds: string[] = Array.isArray(runConfig?.rootfs?.diff_ids)
    ? [...runConfig.rootfs.diff_ids]
    : [];
  const finalHistory: Array<{ created: string; created_by: string }> = Array.isArray(
    runConfig?.history,
  )
    ? [...runConfig.history]
    : [];

  for (const baseLayer of runManifest.layers ?? []) {
    const hex = String(baseLayer.digest).replace(/^sha256:/, "");
    const bytes = await io.readOutFile(
      `${stageRel}/run-image/blobs/sha256/${hex}`,
    );
    await io.writeOutFile(outRel(outDir, `blobs/sha256/${hex}`), bytes);
    finalLayers.push({
      mediaType: baseLayer.mediaType ?? OCI_LAYER_MEDIA_TYPE,
      digest: baseLayer.digest,
      size: bytes.byteLength,
    });
  }

  // Process all build/app/runtime layers in parallel on host!
  const packed = await Promise.all(
    plans.map(async (p) => {
      if (p.cacheHit) {
        const hex = p.cacheHit.digest.replace(/^sha256:/, "");
        const dstRel = outRel(outDir, `blobs/sha256/${hex}`);
        if (p.cacheHit.copyToOut) {
          await p.cacheHit.copyToOut(dstRel);
        } else {
          await io.writeOutFile(dstRel, await p.cacheHit.getBytes());
        }
        log(`Reusing layer '${p.key}' (cached ${p.cacheHit.digest.slice(0, 19)})`);
        return {
          plan: p,
          digest: p.cacheHit.digest,
          diffId: p.cacheHit.diffId,
          size: p.cacheHit.size,
        };
      }

      const tarBytes = await io.readOutFile(`${stageRel}/${p.stageTarName}`);
      const [diffHex, gzBytes] = await Promise.all([
        io.sha256Hex(tarBytes),
        io.gzip(tarBytes),
      ]);
      const gzHex = await io.sha256Hex(gzBytes);
      const digest = `sha256:${gzHex}`;
      const diffId = `sha256:${diffHex}`;

      await io.writeOutFile(outRel(outDir, `blobs/sha256/${gzHex}`), gzBytes);

      if (p.cacheKey && io.layerCache) {
        await io.layerCache.put(p.cacheKey, { digest, diffId, gzBytes });
      }

      log(`Adding layer '${p.key}' (${(gzBytes.byteLength / 1024).toFixed(1)} KiB)`);
      return {
        plan: p,
        digest,
        diffId,
        size: gzBytes.byteLength,
      };
    }),
  );

  const bpMetaMap = new Map<
    string,
    { key: string; version: string; layers: Record<string, { sha: string }> }
  >();
  for (const bp of parsedMeta.buildpacks) {
    bpMetaMap.set(bp.id, { key: bp.id, version: bp.version, layers: {} });
  }

  let appSha = "";
  let launcherSha = "";
  let configSha = "";
  let processTypesSha = "";
  let sbomSha = "";

  for (const item of packed) {
    finalLayers.push({
      mediaType: OCI_LAYER_MEDIA_TYPE,
      digest: item.digest,
      size: item.size,
    });
    finalDiffIds.push(item.diffId);
    finalHistory.push({
      created: EPOCH_ISO,
      created_by: item.plan.createdBy,
    });

    if (item.plan.kind === "bp" && item.plan.bpId && item.plan.layerName) {
      const entry = bpMetaMap.get(item.plan.bpId);
      if (entry) entry.layers[item.plan.layerName] = { sha: item.digest };
    } else if (item.plan.kind === "app") {
      appSha = item.digest;
    } else if (item.plan.kind === "launcher") {
      launcherSha = item.digest;
    } else if (item.plan.kind === "config") {
      configSha = item.digest;
    } else if (item.plan.kind === "process") {
      processTypesSha = item.digest;
    } else if (item.plan.kind === "sbom") {
      sbomSha = item.digest;
    }
  }

  // Determine default entrypoint process (matches CNB exporter).
  const defaultType =
    parsedMeta.defaultProcessType ??
    (parsedMeta.processes.some((p) => p.type === "web")
      ? "web"
      : parsedMeta.processes[0]?.type);
  const entrypoint = defaultType
    ? [`/cnb/process/${defaultType}`]
    : ["/cnb/lifecycle/launcher"];

  const baseEnv: string[] = Array.isArray(runConfig?.config?.Env)
    ? [...runConfig.config.Env]
    : ["PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"];
  const extraCnbEnv = [
    "CNB_LAYERS_DIR=/layers",
    "CNB_APP_DIR=/workspace",
    "CNB_PLATFORM_API=0.14",
    "CNB_DEPRECATION_MODE=quiet",
  ];
  for (const kv of extraCnbEnv) {
    const k = kv.split("=")[0] + "=";
    if (!baseEnv.some((e) => e.startsWith(k))) baseEnv.push(kv);
  }

  const buildMetadataLabel = {
    bom: null,
    buildpacks: parsedMeta.buildpacks.map((bp) => ({
      id: bp.id,
      version: bp.version,
    })),
    processes: parsedMeta.processes.map((p) => ({
      type: p.type,
      command: p.command,
      ...(p.args ? { args: p.args } : {}),
      direct: p.direct ?? true,
      ...(p.type === defaultType ? { default: true } : {}),
    })),
    launcher: {
      version: "0.20.12",
      source: { git: { repository: "github.com/buildpacks/lifecycle" } },
    },
  };

  const lifecycleMetadataLabel = {
    app: [{ sha: appSha }],
    ...(sbomSha ? { sbom: { sha: sbomSha } } : {}),
    buildpacks: Array.from(bpMetaMap.values()),
    config: { sha: configSha },
    launcher: { sha: launcherSha },
    ...(processTypesSha ? { processTypes: { sha: processTypesSha } } : {}),
    runImage: {
      topLayer: finalLayers[0]?.digest ?? "",
      reference: runManifestDigest,
    },
    stack: { runImage: { image: runIndex.manifests?.[0]?.annotations?.["org.opencontainers.image.ref.name"] ?? "google-24-run" } },
  };

  const imageConfig = {
    architecture: targetArch,
    os: "linux",
    created: EPOCH_ISO,
    config: {
      User: runConfig?.config?.User ?? "1000:1000",
      Env: baseEnv,
      Entrypoint: entrypoint,
      WorkingDir: "/workspace",
      Labels: {
        ...(runConfig?.config?.Labels ?? {}),
        "io.buildpacks.stack.id":
          runConfig?.config?.Labels?.["io.buildpacks.stack.id"] ?? "google.24",
        "io.buildpacks.build.metadata": JSON.stringify(buildMetadataLabel),
        "io.buildpacks.lifecycle.metadata": JSON.stringify(lifecycleMetadataLabel),
      },
    },
    rootfs: {
      type: "layers",
      diff_ids: finalDiffIds,
    },
    history: finalHistory,
  };

  const configBytes = enc.encode(JSON.stringify(imageConfig));
  const configHex = await io.sha256Hex(configBytes);
  const configDigest = `sha256:${configHex}`;
  await io.writeOutFile(outRel(outDir, `blobs/sha256/${configHex}`), configBytes);

  const manifest = {
    schemaVersion: 2,
    mediaType: OCI_MANIFEST_MEDIA_TYPE,
    config: {
      mediaType: OCI_CONFIG_MEDIA_TYPE,
      digest: configDigest,
      size: configBytes.byteLength,
    },
    layers: finalLayers,
  };
  const manifestBytes = enc.encode(JSON.stringify(manifest));
  const manifestHex = await io.sha256Hex(manifestBytes);
  const manifestDigest = `sha256:${manifestHex}`;
  await io.writeOutFile(
    outRel(outDir, `blobs/sha256/${manifestHex}`),
    manifestBytes,
  );

  const indexJson = {
    schemaVersion: 2,
    mediaType: OCI_INDEX_MEDIA_TYPE,
    manifests: [
      {
        mediaType: OCI_MANIFEST_MEDIA_TYPE,
        digest: manifestDigest,
        size: manifestBytes.byteLength,
        platform: {
          architecture: targetArch,
          os: "linux",
        },
        annotations: {
          "org.opencontainers.image.ref.name": imageRef,
        },
      },
    ],
  };

  await io.writeOutFile(
    outRel(outDir, "oci-layout"),
    enc.encode(JSON.stringify({ imageLayoutVersion: "1.0.0" })),
  );
  await io.writeOutFile(
    outRel(outDir, "index.json"),
    enc.encode(JSON.stringify(indexJson, null, 2)),
  );

  // Clean up temporary staging dir under `/out`.
  await io.rmOut(stageRel);

  const hostPackMs = Date.now() - tPackStart;
  const discoverMs = tTarStart - tDiscover;
  log(
    `Host OCI export complete (${finalLayers.length} layers, ${cacheHits} cached, discover=${discoverMs}ms tar=${guestTarMs}ms pack=${hostPackMs}ms)`,
  );

  const oci = parseOciSummary(
    indexJson,
    manifest,
    imageConfig,
    manifestDigest,
    imageRef,
  );

  return {
    oci,
    stats: {
      totalLayers: finalLayers.length,
      cacheHits,
      cacheMisses,
      guestTarMs,
      hostPackMs,
    },
  };
}

export type TargetArch = "arm64" | "amd64";

export type NetPolicyMode = "none" | "registries" | "public";

export type LifecyclePhase =
  | "analyze"
  | "detect"
  | "restore"
  | "build"
  | "export";

export type PhaseStatus = "pending" | "running" | "done" | "failed";

export type SecurityAuditKind =
  | "fs_write_blocked"
  | "fs_symlink_escape_blocked"
  | "net_ssrf_blocked"
  | "net_egress_blocked"
  | "net_allowed";

export interface SecurityAuditEvent {
  timestamp: number;
  kind: SecurityAuditKind;
  target: string;
  detail: string;
  allowed: boolean;
}

export interface SandboxPolicy {
  readOnlySource: boolean;
  blockSymlinkEscape: boolean;
  cleanEnv: boolean;
  allowedEnvKeys: string[];
  netMode: NetPolicyMode;
  allowedRegistries: string[];
  blockPrivateIps: boolean;
}

export interface PhaseEvent {
  phase: LifecyclePhase;
  status: PhaseStatus;
  durationMs?: number;
  detail?: string;
}

export interface BuildOptions {
  /** Path inside guest where host source is mounted read-only (default "/src"). */
  sourceMountPath?: string;
  /** Target container architecture: "arm64" (local unkernel run) or "amd64" (Cloud Run). */
  targetArch?: TargetArch;
  /** Explicit allowlisted build-time environment variables (never auto-inherits host process.env). */
  env?: Record<string, string>;
  /** Output image name inside OCI layout index annotations (default "buildpack82-app:latest"). */
  imageRef?: string;
  /** Guest path where OCI image layout is written (default "/out/oci"). */
  outDir?: string;
  /** Use WASI host-JIT lifecycle binaries (analyzer/restorer/exporter via kwwasi). Default: true. */
  useWasiLifecycle?: boolean;
  /** Use WASI host-JIT buildpack runner during detect phase (kwwasi). Default: true. */
  useWasiDetect?: boolean;
  /** Inject WASI esbuild binary via ESBUILD_BINARY_PATH=/usr/local/bin/esbuild.wasm. Default: true. */
  useWasiEsbuild?: boolean;
  /** Order TOML path inside guest (default "/cnb/order.toml"; set "/cnb/order-upstream.toml" for A/B). */
  orderToml?: string;
  /** Use pre-warmed offline caches under /opt/bp82-cache (for net=none / browser demos). Default: false. */
  offlineCache?: boolean;
  /** Preserve warm caches (NODE_COMPILE_CACHE, .next/cache, node_modules) across builds in the same VM. */
  preserveCaches?: boolean;
  /**
   * Optional host-side OCI export IO (Node `createNodeHostExportIO` or Browser `createBrowserHostExportIO`).
   * When provided, runs real CNB analyze/detect/build in-guest and performs SHA-256 + gzip + immutable
   * runtime layer blob caching natively on the host (~10-50x faster export, zero sandbox change).
   */
  hostExportIO?: import("./host-exporter.ts").HostExportIO;
  /** Callback when a CNB lifecycle phase transitions. */
  onPhase?: (ev: PhaseEvent) => void;
  /** Streaming line callback for build output. */
  onLog?: (line: string, phase?: LifecyclePhase) => void;
  signal?: AbortSignal;
}

export interface DetectedBuildpack {
  id: string;
  version: string;
}

export interface DetectResult {
  detected: boolean;
  group: DetectedBuildpack[];
  rawOutput: string;
  durationMs: number;
}

export interface OciLayerInfo {
  digest: string;
  mediaType: string;
  size: number;
  createdBy?: string;
}

export interface OciProcessInfo {
  type: string;
  command: string[];
  args?: string[];
  direct?: boolean;
  default?: boolean;
}

export interface OciImageSummary {
  imageRef: string;
  manifestDigest: string;
  configDigest: string;
  architecture: string;
  os: string;
  stackId: string;
  entrypoint: string[];
  cmd: string[];
  env: string[];
  workingDir: string;
  processes: OciProcessInfo[];
  buildpacks: DetectedBuildpack[];
  layers: OciLayerInfo[];
  totalCompressedBytes: number;
  labels: Record<string, string>;
  hasSbom: boolean;
}

export interface BuildResult {
  ok: boolean;
  durationMs: number;
  targetArch: TargetArch;
  phases: Record<LifecyclePhase, { status: PhaseStatus; durationMs?: number }>;
  oci: OciImageSummary | null;
  outDir: string;
  logs: string[];
  exportStats?: import("./host-exporter.ts").HostExportStats;
  error?: string;
}

export interface SecurityCheckItem {
  id: string;
  title: string;
  attack: string;
  blocked: boolean;
  detail: string;
}

export interface PushOptions {
  /** Local OCI layout reader (abstraction so both Node fs and browser guest/MemoryFs work). */
  readBlob: (digest: string) => Promise<Uint8Array>;
  readIndex: () => Promise<Uint8Array>;
  /** Full destination reference, e.g. "us-central1-docker.pkg.dev/my-proj/apps/hello:v1". */
  targetRef: string;
  /** OAuth2 / Bearer token (e.g. from `gcloud auth print-access-token`). */
  accessToken?: string;
  /** Optional custom fetch (for testing or proxies). */
  fetchImpl?: typeof fetch;
  /** When true, computes the full upload plan without mutating the remote registry. */
  dryRun?: boolean;
  /** Optional base image ref to record as intended Cloud Run rebase target. */
  rebaseBaseImage?: string;
  onProgress?: (msg: string) => void;
}

export interface PushResult {
  dryRun: boolean;
  registry: string;
  repository: string;
  tag: string;
  manifestDigest: string;
  manifestMediaType: string;
  uploadedBlobs: Array<{ digest: string; size: number; skipped: boolean }>;
  totalUploadedBytes: number;
  deployCommand: string;
}

export type SampleId = "vite" | "express" | "hono" | "fastapi" | "go" | "nextjs";

export interface SampleProject {
  id: SampleId;
  label: string;
  badge: string;
  description: string;
  defaultEntryFile: string;
  previewPath: string;
  requiresNetwork?: boolean;
  files: Record<string, string>;
}

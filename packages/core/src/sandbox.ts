import { policyBackend, type NetBackend, type NetPolicyInfo, type PolicyBackend } from "unkernel";
import type { NetPolicyMode, SandboxPolicy, SecurityAuditEvent } from "./types.ts";

export const DEFAULT_REGISTRY_ALLOWLIST: readonly string[] = [
  "registry.npmjs.org",
  "proxy.golang.org",
  "sum.golang.org",
  "storage.googleapis.com",
  "pypi.org",
  "files.pythonhosted.org",
  "gcr.io",
  "*.pkg.dev",
];

const BLOCKED_INTERNAL_HOSTS = [
  "localhost",
  "metadata.google.internal",
  "metadata",
  "instance-data",
  "*.local",
  "*.internal",
];

export function createDefaultSandboxPolicy(
  overrides?: Partial<SandboxPolicy>,
): SandboxPolicy {
  return {
    readOnlySource: true,
    blockSymlinkEscape: true,
    cleanEnv: true,
    allowedEnvKeys: [],
    netMode: "none",
    allowedRegistries: [...DEFAULT_REGISTRY_ALLOWLIST],
    blockPrivateIps: true,
    ...overrides,
  };
}

/**
 * Returns true if an IPv4 dotted-quad belongs to loopback, RFC1918, CGNAT,
 * link-local / cloud metadata (169.254.169.254), or reserved ranges.
 */
export function isPrivateOrMetadataIp(host: string): boolean {
  const h = host.trim().toLowerCase();
  if (h === "::1" || h.startsWith("fc") || h.startsWith("fd") || h.startsWith("fe80:")) {
    return true;
  }
  const parts = h.split(".");
  if (parts.length !== 4) return false;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = nums;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8 (RFC1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (IMDS / link-local)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC1918)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC1918)
  if (a >= 224) return true; // multicast + reserved
  return false;
}

export function hostMatchesPattern(hostname: string, pattern: string): boolean {
  const h = hostname.trim().toLowerCase().replace(/\.$/, "");
  const p = pattern.trim().toLowerCase().replace(/\.$/, "");
  if (!h || !p) return false;
  if (p.startsWith("*.")) {
    const suffix = p.slice(1); // ".pkg.dev"
    return h.endsWith(suffix) && h.length > suffix.length;
  }
  return h === p;
}

export function isBlockedInternalHostname(hostname: string | undefined): boolean {
  if (!hostname) return false;
  return BLOCKED_INTERNAL_HOSTS.some((pat) => hostMatchesPattern(hostname, pat));
}

export interface SafeNetOptions {
  mode: NetPolicyMode;
  allowlist?: readonly string[];
  blockPrivateIps?: boolean;
  onAudit?: (ev: SecurityAuditEvent) => void;
}

/**
 * Wraps an unkernel NetBackend in `policyBackend` with:
 * - Unconditional SSRF protection (loopback, 169.254.169.254 IMDS, RFC1918, metadata.google.internal)
 * - Mode "none": zero outbound network
 * - Mode "registries": TLS SNI / HTTP Host allowlist with `connectByName: true` (prevents SNI spoofing)
 * - Mode "public": public internet only (private CIDRs still blocked)
 */
export function createSafeNetBackend(
  inner: NetBackend,
  opts: SafeNetOptions,
): PolicyBackend {
  const allowlist = opts.allowlist ?? DEFAULT_REGISTRY_ALLOWLIST;
  const blockPrivate = opts.blockPrivateIps ?? true;

  const emit = (
    kind: SecurityAuditEvent["kind"],
    target: string,
    detail: string,
    allowed: boolean,
  ) => {
    opts.onAudit?.({
      timestamp: Date.now(),
      kind,
      target,
      detail,
      allowed,
    });
  };

  return policyBackend(
    inner,
    (info: NetPolicyInfo) => {
      const targetName = info.name ?? info.dnsName ?? info.host;
      const targetDesc = `${info.transport}://${targetName}:${info.port} (ip=${info.host})`;

      // 1. Offline mode blocks everything.
      if (opts.mode === "none") {
        emit("net_egress_blocked", targetDesc, "network disabled (--net=none)", false);
        return false;
      }

      // 2. Always block loopback, link-local / GCE metadata (169.254.169.254), and RFC1918 CIDRs.
      if (blockPrivate) {
        if (isPrivateOrMetadataIp(info.host)) {
          emit(
            "net_ssrf_blocked",
            targetDesc,
            `blocked private/metadata IP ${info.host}`,
            false,
          );
          return false;
        }
        if (
          isBlockedInternalHostname(info.name) ||
          isBlockedInternalHostname(info.dnsName)
        ) {
          emit(
            "net_ssrf_blocked",
            targetDesc,
            `blocked internal hostname ${info.name ?? info.dnsName}`,
            false,
          );
          return false;
        }
      }

      // 3. Registry allowlist mode: allow DNS (UDP/53) and allowlisted TLS/HTTP hosts only.
      if (opts.mode === "registries") {
        if (info.transport === "udp" && info.port === 53) {
          emit("net_allowed", targetDesc, "DNS resolution allowed", true);
          return true;
        }
        const candidate = info.name ?? info.dnsName;
        if (!candidate) {
          emit(
            "net_egress_blocked",
            targetDesc,
            "raw IP egress blocked in registries mode (missing TLS SNI / HTTP Host)",
            false,
          );
          return false;
        }
        const matched = allowlist.some((pat) => hostMatchesPattern(candidate, pat));
        if (!matched) {
          emit(
            "net_egress_blocked",
            targetDesc,
            `host ${candidate} not in registry allowlist`,
            false,
          );
          return false;
        }
        emit("net_allowed", targetDesc, `matched registry allowlist (${candidate})`, true);
        return true;
      }

      // 4. Public mode: non-private destinations allowed.
      emit("net_allowed", targetDesc, "public destination allowed", true);
      return true;
    },
    {
      sniff: { 443: "tls", 80: "http" },
      connectByName: true,
    },
  );
}

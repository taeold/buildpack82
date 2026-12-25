import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  connectGuest,
  createKernel,
  directBackend,
  nodeFs,
  serveWasiPrograms,
  type KernelHandle,
  type MountSpec,
  type WasiExecServer,
} from "unkernel/node";
import {
  createSafeHostFs,
  createSafeNetBackend,
  type NetPolicyMode,
  type SecurityAuditEvent,
} from "../../core/src/node.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_EROFS_PATH = path.resolve(
  __dirname,
  "../../../data/buildpack82-arm64.erofs",
);

export function resolveDistroPath(override?: string): string {
  const candidate =
    override || process.env.BUILDPACK82_EROFS || DEFAULT_EROFS_PATH;
  if (!fs.existsSync(candidate)) {
    throw new Error(
      `Builder EROFS image not found at ${candidate}. Run "bun run build:erofs" first or set BUILDPACK82_EROFS.`,
    );
  }
  return candidate;
}

export interface BootSandboxedVmOptions {
  distroPath?: string;
  sourceDir?: string;
  outDir?: string;
  extraReadOnlyMounts?: Record<string, string>;
  netMode: NetPolicyMode;
  allowlist?: string[];
  memoryMiB?: number;
  cpus?: number;
  enableWasi?: boolean;
  onAudit?: (ev: SecurityAuditEvent) => void;
}

export interface SandboxedVm {
  vm: KernelHandle;
  wasi: WasiExecServer | null;
  auditEvents: SecurityAuditEvent[];
  stop: () => Promise<void>;
}

/**
 * Boots an unkernel Linux VM with ProdSec sandbox guardrails:
 *  - Host sourceDir mounted strictly read-only + symlink-escape contained at `/src`
 *  - Optional explicit outDir mounted writable at `/out`
 *  - Network wrapped in `createSafeNetBackend` (SSRF + IMDS + RFC1918 blocked; `--net` policy enforced)
 */
export async function bootSandboxedVm(
  opts: BootSandboxedVmOptions,
): Promise<SandboxedVm> {
  const distro = resolveDistroPath(opts.distroPath);
  const auditEvents: SecurityAuditEvent[] = [];
  const onAudit = (ev: SecurityAuditEvent) => {
    auditEvents.push(ev);
    opts.onAudit?.(ev);
  };

  const mounts: Record<string, MountSpec> = {};
  if (opts.sourceDir) {
    const absSrc = path.resolve(opts.sourceDir);
    if (!fs.existsSync(absSrc)) {
      throw new Error(`Source directory does not exist: ${absSrc}`);
    }
    mounts["/src"] = {
      fs: createSafeHostFs(absSrc, {
        readOnly: true,
        blockSymlinkEscape: true,
        onAudit,
      }),
      readOnly: true,
    };
  }

  if (opts.outDir) {
    const absOut = path.resolve(opts.outDir);
    fs.mkdirSync(absOut, { recursive: true });
    mounts["/out"] = {
      fs: nodeFs(absOut),
      readOnly: false,
    };
  }

  if (opts.extraReadOnlyMounts) {
    for (const [guestPath, hostDir] of Object.entries(opts.extraReadOnlyMounts)) {
      mounts[guestPath] = {
        fs: createSafeHostFs(path.resolve(hostDir), {
          readOnly: true,
          blockSymlinkEscape: true,
          onAudit,
        }),
        readOnly: true,
      };
    }
  }

  const netBackend =
    opts.netMode === "none"
      ? undefined
      : createSafeNetBackend(directBackend(), {
          mode: opts.netMode,
          allowlist: opts.allowlist,
          blockPrivateIps: true,
          onAudit,
        });

  const vm = await createKernel({
    distro,
    memoryMiB: opts.memoryMiB ?? 1536,
    cpus: opts.cpus ?? 4,
    mounts,
    net: netBackend,
  });

  const wasi =
    opts.enableWasi !== false && vm.vsock
      ? serveWasiPrograms(vm.vsock)
      : null;

  return {
    vm,
    wasi,
    auditEvents,
    stop: async () => {
      try {
        wasi?.close();
      } catch {
        // Ignore
      }
      try {
        netBackend?.close();
      } catch {
        // Ignore
      }
      await vm.stop();
    },
  };
}

/**
 * Exposes a TCP port inside the guest VM on `127.0.0.1:<hostPort>` via unkernel vsock.
 */
export async function startHostPortForward(
  vm: KernelHandle,
  guestPort: number,
  hostPort: number,
): Promise<{ server: net.Server; close: () => Promise<void> }> {
  if (!vm.vsock) {
    throw new Error("VM has no vsock device for port forwarding");
  }
  const vsock = vm.vsock;

  const server = net.createServer((clientSock) => {
    void (async () => {
      try {
        const guest = await connectGuest(vsock, guestPort);
        const writer = guest.writable.getWriter();
        const reader = guest.readable.getReader();

        clientSock.on("data", (chunk) => {
          void writer.write(new Uint8Array(chunk)).catch(() => {
            clientSock.destroy();
          });
        });
        clientSock.on("end", () => {
          void writer.close().catch(() => {});
        });
        clientSock.on("error", () => {
          void guest.close?.();
        });

        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!clientSock.destroyed) {
              clientSock.write(Buffer.from(value));
            }
          }
        } finally {
          if (!clientSock.destroyed) clientSock.end();
        }
      } catch {
        if (!clientSock.destroyed) clientSock.destroy();
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(hostPort, "127.0.0.1", () => resolve());
  });

  return {
    server,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

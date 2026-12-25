import fs from "node:fs";
import path from "node:path";
import { FsError, nodeFs, type Fs, type FsOpenFlags } from "unkernel/node";
import type { SecurityAuditEvent } from "./types.ts";

export interface SafeHostFsOptions {
  /** Refuse all write/mutate operations with EROFS (default true). */
  readOnly?: boolean;
  /** Refuse any path whose symlink resolution escapes rootDir (default true). */
  blockSymlinkEscape?: boolean;
  /** Optional audit callback invoked on blocked escapes or write attempts. */
  onAudit?: (ev: SecurityAuditEvent) => void;
}

/**
 * Wraps unkernel's `nodeFs(rootDir)` with strict ProdSec containment:
 *  1. Read-only enforcement (EROFS on create/mkdir/unlink/rename/write-open).
 *  2. Realpath symlink-escape guard: verifies every traversed path and symlink
 *     target stays inside `realpathSync(rootDir)` before forwarding to `nodeFs`.
 */
export function createSafeHostFs(
  rootDir: string,
  opts?: SafeHostFsOptions,
): Fs {
  const readOnly = opts?.readOnly ?? true;
  const blockSymlinkEscape = opts?.blockSymlinkEscape ?? true;
  const rootReal = fs.realpathSync(rootDir);
  const inner = nodeFs(rootReal);

  const audit = (
    kind: SecurityAuditEvent["kind"],
    target: string,
    detail: string,
  ) => {
    opts?.onAudit?.({
      timestamp: Date.now(),
      kind,
      target,
      detail,
      allowed: false,
    });
  };

  function toHostPath(guestPath: string): string {
    const clean = guestPath.replace(/^\/+/, "");
    const joined = path.resolve(rootReal, clean);
    if (joined !== rootReal && !joined.startsWith(rootReal + path.sep)) {
      audit(
        "fs_symlink_escape_blocked",
        guestPath,
        `path traversal outside sandbox root (${joined})`,
      );
      throw new FsError("EACCES", `path escapes sandbox root: ${guestPath}`);
    }
    return joined;
  }

  function assertContained(guestPath: string): void {
    const hostPath = toHostPath(guestPath);
    if (!blockSymlinkEscape) return;

    // Walk segments so a symlink anywhere in the path is checked.
    let lstat: fs.Stats;
    try {
      lstat = fs.lstatSync(hostPath);
    } catch {
      // Missing file: let inner handle ENOENT.
      return;
    }

    if (lstat.isSymbolicLink()) {
      const linkTarget = fs.readlinkSync(hostPath);
      const resolvedLink = path.resolve(path.dirname(hostPath), linkTarget);
      let realTarget = resolvedLink;
      try {
        realTarget = fs.realpathSync(hostPath);
      } catch {
        // Broken symlink: still check lexical resolvedTarget against rootReal!
      }
      if (
        realTarget !== rootReal &&
        !realTarget.startsWith(rootReal + path.sep)
      ) {
        audit(
          "fs_symlink_escape_blocked",
          guestPath,
          `symlink -> ${linkTarget} resolves outside sandbox root (${realTarget})`,
        );
        throw new FsError(
          "EACCES",
          `symlink escapes sandbox root: ${guestPath} -> ${linkTarget}`,
        );
      }
    }

    // Also verify full realpath of non-symlink files (in case a parent dir is a symlink).
    try {
      const real = fs.realpathSync(hostPath);
      if (real !== rootReal && !real.startsWith(rootReal + path.sep)) {
        audit(
          "fs_symlink_escape_blocked",
          guestPath,
          `realpath ${real} escapes sandbox root ${rootReal}`,
        );
        throw new FsError("EACCES", `realpath escapes sandbox root: ${guestPath}`);
      }
    } catch (err) {
      if (err instanceof FsError) throw err;
    }
  }

  function blockWrite(op: string, guestPath: string): never {
    audit(
      "fs_write_blocked",
      guestPath,
      `blocked ${op} on read-only source mount`,
    );
    throw new FsError("EROFS", `read-only source mount refused ${op}: ${guestPath}`);
  }

  return {
    getattr(p: string) {
      assertContained(p);
      return inner.getattr(p);
    },
    readdir(p: string) {
      assertContained(p);
      return inner.readdir(p);
    },
    readlink(p: string) {
      assertContained(p);
      if (!inner.readlink) throw new FsError("EINVAL", "readlink unsupported");
      return inner.readlink(p);
    },
    open(p: string, flags: FsOpenFlags) {
      assertContained(p);
      if (readOnly && (flags.write || flags.append || flags.trunc)) {
        blockWrite("open(write)", p);
      }
      return inner.open(p, flags);
    },
    create(p: string, mode: number) {
      if (readOnly) blockWrite("create", p);
      assertContained(path.dirname(p));
      if (!inner.create) throw new FsError("EROFS", "read-only");
      return inner.create(p, mode);
    },
    mkdir(p: string, mode: number) {
      if (readOnly) blockWrite("mkdir", p);
      assertContained(path.dirname(p));
      if (!inner.mkdir) throw new FsError("EROFS", "read-only");
      return inner.mkdir(p, mode);
    },
    symlink(p: string, target: string) {
      if (readOnly) blockWrite("symlink", p);
      if (!inner.symlink) throw new FsError("EROFS", "read-only");
      return inner.symlink(p, target);
    },
    remove(p: string, dir: boolean) {
      if (readOnly) blockWrite(dir ? "rmdir" : "unlink", p);
      assertContained(p);
      if (!inner.remove) throw new FsError("EROFS", "read-only");
      return inner.remove(p, dir);
    },
    rename(from: string, to: string) {
      if (readOnly) blockWrite("rename", `${from} -> ${to}`);
      assertContained(from);
      if (!inner.rename) throw new FsError("EROFS", "read-only");
      return inner.rename(from, to);
    },
    link(target: string, p: string) {
      if (readOnly) blockWrite("link", p);
      assertContained(target);
      if (!inner.link) throw new FsError("EROFS", "read-only");
      return inner.link(target, p);
    },
    setattr(p: string, attr) {
      if (readOnly) blockWrite("setattr", p);
      assertContained(p);
      if (!inner.setattr) throw new FsError("EROFS", "read-only");
      return inner.setattr(p, attr);
    },
    statfs: inner.statfs ? () => inner.statfs!() : undefined,
    close: inner.close ? () => inner.close!() : undefined,
  };
}

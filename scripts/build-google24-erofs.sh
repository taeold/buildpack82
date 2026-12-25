#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT_EROFS="$ROOT/data/google-24-arm64.erofs"
GCP_BP_REPO="${GCP_BP_REPO:-/tmp/gcp-buildpacks}"
GCP_RUNNER="${GCP_RUNNER:-/tmp/gcp-runner-arm64}"
DL_DIR="/tmp/g24-downloads"
STAGE="/tmp/g24-rootfs"

LIFECYCLE_VER="0.21.30"
GO_VER="1.24.3"
NODE_VER="22.14.0"
PY_VER="3.12.16"
PY_TAG="20261215"
UV_VER="0.14.0"

cleanup() {
  rm -rf "$STAGE" "$DL_DIR" /tmp/g24-prewarm.erofs
}
trap cleanup EXIT

mkdir -p "$ROOT/data" "$DL_DIR"
rm -rf "$STAGE"
mkdir -p "$STAGE"

if [ ! -x "$GCP_RUNNER" ]; then
  echo "ERROR: Missing compiled ARM64 runner at $GCP_RUNNER" >&2
  exit 1
fi

echo "=== [1/7] Exporting real Ubuntu 24.04 (linux/arm64) base rootfs ==="
docker pull --platform linux/arm64 docker.io/library/ubuntu:24.04 >/dev/null
CID=$(docker create --platform linux/arm64 docker.io/library/ubuntu:24.04 /bin/true)
docker export "$CID" | tar -xf - -C "$STAGE"
docker rm -f "$CID" >/dev/null
rm -f "$STAGE/.dockerenv"

# Ensure unkernel init + standard mountpoints + CA certs + uid 1000 user
mkdir -p \
  "$STAGE/dev" "$STAGE/proc" "$STAGE/sys" "$STAGE/run" "$STAGE/tmp" \
  "$STAGE/usr/local/bin" "$STAGE/usr/local/sbin" "$STAGE/usr/lib" \
  "$STAGE/usr/local/serverless-runtimes" \
  "$STAGE/opt/cnb-bin" "$STAGE/opt/cnb-gocache" \
  "$STAGE/cnb/lifecycle" "$STAGE/cnb/lifecycle-amd64" "$STAGE/cnb/buildpacks" \
  "$STAGE/workspace" "$STAGE/layers" "$STAGE/platform" "$STAGE/out" "$STAGE/src" \
  "$STAGE/home/user" "$STAGE/etc/ssl/certs"
chmod 1777 "$STAGE/tmp"

# Copy host CA certificates (pure text PEMs, arch-independent)
if [ -f /etc/ssl/certs/ca-certificates.crt ]; then
  cp -a /etc/ssl/certs/. "$STAGE/etc/ssl/certs/"
fi

# Ubuntu 24.04 ships default uid 1000 as "ubuntu"; add/ensure "user" (uid 1000) for unkernel default login
if grep -q '^ubuntu:x:1000:' "$STAGE/etc/passwd"; then
  sed -i 's|^ubuntu:x:1000:1000:Ubuntu:/home/ubuntu:|user:x:1000:1000:User:/home/user:|' "$STAGE/etc/passwd"
elif ! grep -q '^user:' "$STAGE/etc/passwd"; then
  echo 'user:x:1000:1000:User:/home/user:/bin/bash' >> "$STAGE/etc/passwd"
fi
if grep -q '^ubuntu:x:1000:' "$STAGE/etc/group"; then
  sed -i 's|^ubuntu:x:1000:|user:x:1000:|' "$STAGE/etc/group"
elif ! grep -q '^user:' "$STAGE/etc/group"; then
  echo 'user:x:1000:' >> "$STAGE/etc/group"
fi

# unkernel init scripts (boots cleanly on any Linux rootfs via /run/kw-lower busybox + kwbox)
cat > "$STAGE/usr/local/sbin/kw-init" <<'EOF'
#!/run/kw-lower/bin/busybox sh
exec /run/kw-lower/bin/busybox init
EOF
chmod 0755 "$STAGE/usr/local/sbin/kw-init"

cat > "$STAGE/etc/inittab" <<'EOF'
::sysinit:/usr/lib/kw/rc
::sysinit:/usr/lib/kw/net
hvc0::respawn:/usr/bin/kwbox tty login
::respawn:/usr/bin/kwbox tty serve
::ctrlaltdel:/sbin/reboot
::shutdown:/usr/lib/kw/shutdown
EOF
printf 'ubuntu\n' > "$STAGE/usr/lib/kw-distro"
printf 'buildpack82-google24-arm64\n' > "$STAGE/usr/lib/kw-image"

echo "=== [2/7] Installing official CNCF lifecycle v${LIFECYCLE_VER} (arm64 + amd64 launcher) ==="
curl -fsSL "https://github.com/buildpacks/lifecycle/releases/download/v${LIFECYCLE_VER}/lifecycle-v${LIFECYCLE_VER}+linux.arm64.tgz" \
  -o "$DL_DIR/lifecycle-arm64.tgz"
tar -xzf "$DL_DIR/lifecycle-arm64.tgz" -C "$STAGE/cnb"
# Deduplicate multicall lifecycle binaries (saves ~140 MB uncompressed)
(
  cd "$STAGE/cnb/lifecycle"
  for b in analyzer builder detector exporter rebaser restorer; do
    if [ -f "$b" ] && [ ! -L "$b" ]; then
      rm -f "$b"
      ln -s creator "$b"
    fi
  done
)

curl -fsSL "https://github.com/buildpacks/lifecycle/releases/download/v${LIFECYCLE_VER}/lifecycle-v${LIFECYCLE_VER}+linux.x86-64.tgz" \
  -o "$DL_DIR/lifecycle-amd64.tgz"
tar -xzf "$DL_DIR/lifecycle-amd64.tgz" -C "$DL_DIR" lifecycle/launcher
cp "$DL_DIR/lifecycle/launcher" "$STAGE/cnb/lifecycle-amd64/launcher"
chmod 0755 "$STAGE/cnb/lifecycle-amd64/launcher"
rm -f "$DL_DIR/lifecycle-arm64.tgz" "$DL_DIR/lifecycle-amd64.tgz"

echo "=== [3/7] Installing all 66 upstream GoogleCloudPlatform/buildpacks + real google.24 order.toml ==="
cp "$GCP_RUNNER" "$STAGE/cnb/runner"
chmod 0755 "$STAGE/cnb/runner"

python3 - "$GCP_BP_REPO" "$STAGE/cnb" <<'PYEOF'
import os, pathlib, re, sys

repo = pathlib.Path(sys.argv[1])
cnb = pathlib.Path(sys.argv[2])

# 1. Discover all buildpack_using_runner(buildpack_id, version, api) definitions in cmd/**/BUILD.bazel
bp_versions = {}
bp_apis = {}
bp_dirs = {}
for bzl in repo.glob("cmd/**/BUILD.bazel"):
    txt = bzl.read_text("utf-8")
    for m in re.finditer(r"buildpack_using_runner\s*\((.*?)\)", txt, re.S):
        blk = m.group(1)
        bid = re.search(r'buildpack_id\s*=\s*"([^"]+)"', blk)
        ver = re.search(r'version\s*=\s*"([^"]+)"', blk)
        api = re.search(r'api\s*=\s*"([^"]+)"', blk)
        if bid and ver:
            bp_versions[bid.group(1)] = ver.group(1)
            bp_apis[bid.group(1)] = api.group(1) if api else "0.9"
            bp_dirs[bid.group(1)] = bzl.parent

# Parse google.24.builder.runner.toml to get the exact official google.24 buildpack set and [[order]] groups
builder_toml = (repo / "builders/gcp/base/google.24.builder.runner.toml").read_text("utf-8")
declared_ids = re.findall(r'\[\[buildpacks\]\]\s*\n\s*id\s*=\s*"([^"]+)"', builder_toml)

import shutil
created = 0
for bid in declared_ids:
    ver = bp_versions.get(bid, "0.9.0")
    api = bp_apis.get(bid, "0.9")
    bp_versions[bid] = ver
    bp_dir = cnb / "buildpacks" / bid / ver
    bin_dir = bp_dir / "bin"
    bin_dir.mkdir(parents=True, exist_ok=True)
    # Copy any extra non-Go asset files (e.g. exec/heapsize.sh, converter/*, scripts/*)
    src_dir = bp_dirs.get(bid)
    if src_dir:
        for f in src_dir.rglob("*"):
            if f.is_file() and f.name not in ("BUILD.bazel", "main.go") and "lib" not in f.relative_to(src_dir).parts:
                rel = f.relative_to(src_dir)
                dest = bp_dir / rel
                dest.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(f, dest)
    (bp_dir / "buildpack.toml").write_text(
        f'api = "{api}"\n\n'
        f'[buildpack]\n'
        f'  id = "{bid}"\n'
        f'  version = "{ver}"\n'
        f'  name = "{bid}"\n\n'
        f'[[targets]]\n'
        f'  os = "linux"\n'
        f'  arch = "arm64"\n',
        encoding="utf-8",
    )
    detect = bin_dir / "detect"
    detect.write_text(f'#!/bin/sh\nexec /cnb/runner -buildpack="{bid}" -phase=detect "$@"\n', encoding="utf-8")
    detect.chmod(0o755)
    build = bin_dir / "build"
    build.write_text(f'#!/bin/sh\nexec /cnb/runner -buildpack="{bid}" -phase=build "$@"\n', encoding="utf-8")
    build.chmod(0o755)
    created += 1

# Extract [[order]] section from google.24.builder.runner.toml and inject resolved versions
order_start = builder_toml.index("[[order]]")
# Stop before [stack] / [lifecycle] / [build] if present after [[order]]
order_text = builder_toml[order_start:]
end_m = re.search(r'^\[(stack|lifecycle|build|run)\]', order_text, re.M)
if end_m:
    order_text = order_text[:end_m.start()]

def add_version(m):
    indent = m.group(1)
    bid = m.group(2)
    ver = bp_versions.get(bid, "0.9.0")
    return f'{indent}id = "{bid}"\n{indent}version = "{ver}"'

order_with_versions = re.sub(r'^([ \t]*)id\s*=\s*"([^"]+)"', add_version, order_text, flags=re.M)
(cnb / "order.toml").write_text(order_with_versions.strip() + "\n", encoding="utf-8")
print(f"Generated {created} official google.24 buildpacks + /cnb/order.toml")
PYEOF

echo "=== [4/7] Creating google.24 Ubuntu 24.04 run-image OCI layouts (arm64 + amd64) ==="
python3 - "$STAGE/cnb" <<'PYEOF'
import gzip, hashlib, io, json, pathlib, sys, tarfile

cnb = pathlib.Path(sys.argv[1])

# Build a minimal valid empty tar+gzip base layer
tar_buf = io.BytesIO()
with tarfile.open(fileobj=tar_buf, mode="w"):
    pass
tar_bytes = tar_buf.getvalue()
diff_id = "sha256:" + hashlib.sha256(tar_bytes).hexdigest()
gz_buf = io.BytesIO()
with gzip.GzipFile(fileobj=gz_buf, mode="wb", mtime=0) as gz:
    gz.write(tar_bytes)
gz_bytes = gz_buf.getvalue()
layer_sha = hashlib.sha256(gz_bytes).hexdigest()

for arch, dir_name, ref_name, run_toml, stack_toml in [
    ("arm64", "run-image", "google-24-run", "run.toml", "stack.toml"),
    ("amd64", "run-image-amd64", "google-24-run-amd64", "run-amd64.toml", "stack-amd64.toml"),
]:
    out = cnb / dir_name
    blobs = out / "blobs" / "sha256"
    blobs.mkdir(parents=True, exist_ok=True)
    (out / "oci-layout").write_text('{"imageLayoutVersion":"1.0.0"}', encoding="utf-8")
    (blobs / layer_sha).write_bytes(gz_bytes)

    cfg = {
        "architecture": arch,
        "os": "linux",
        "created": "2026-01-01T00:00:00Z",
        "config": {
            "User": "1000:1000",
            "Env": [
                "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
                "CNB_USER_ID=1000",
                "CNB_GROUP_ID=1000",
            ],
            "WorkingDir": "/workspace",
            "Labels": {
                "io.buildpacks.stack.id": "google.24",
                "io.buildpacks.stack.distro.name": "ubuntu",
                "io.buildpacks.stack.distro.version": "24.04",
            },
        },
        "rootfs": {"type": "layers", "diff_ids": [diff_id]},
        "history": [
            {"created": "2026-01-01T00:00:00Z", "created_by": f"google.24 ubuntu 24.04 ({arch}) base"}
        ],
    }
    cfg_bytes = json.dumps(cfg, indent=2).encode("utf-8")
    cfg_sha = hashlib.sha256(cfg_bytes).hexdigest()
    (blobs / cfg_sha).write_bytes(cfg_bytes)

    man = {
        "schemaVersion": 2,
        "mediaType": "application/vnd.oci.image.manifest.v1+json",
        "config": {
            "mediaType": "application/vnd.oci.image.config.v1+json",
            "digest": f"sha256:{cfg_sha}",
            "size": len(cfg_bytes),
        },
        "layers": [
            {
                "mediaType": "application/vnd.oci.image.layer.v1.tar+gzip",
                "digest": f"sha256:{layer_sha}",
                "size": len(gz_bytes),
            }
        ],
    }
    man_bytes = json.dumps(man, indent=2).encode("utf-8")
    man_sha = hashlib.sha256(man_bytes).hexdigest()
    (blobs / man_sha).write_bytes(man_bytes)

    idx = {
        "schemaVersion": 2,
        "mediaType": "application/vnd.oci.image.index.v1+json",
        "manifests": [
            {
                "mediaType": "application/vnd.oci.image.manifest.v1+json",
                "digest": f"sha256:{man_sha}",
                "size": len(man_bytes),
                "platform": {"architecture": arch, "os": "linux"},
                "annotations": {"org.opencontainers.image.ref.name": ref_name},
            }
        ],
    }
    (out / "index.json").write_text(json.dumps(idx, indent=2) + "\n", encoding="utf-8")
    (cnb / run_toml).write_text(f'[[images]]\n  image = "{ref_name}"\n', encoding="utf-8")
    (cnb / stack_toml).write_text(f'[stack]\n  id = "google.24"\n  run-image = "{ref_name}"\n', encoding="utf-8")
PYEOF

echo "=== [5/7] Bundling official ARM64 Go ${GO_VER}, Node ${NODE_VER}, Python ${PY_VER}, and uv ${UV_VER} ==="
# Go
mkdir -p "$STAGE/usr/local/serverless-runtimes/go/${GO_VER}"
curl -fsSL "https://dl.google.com/go/go${GO_VER}.linux-arm64.tar.gz" | \
  tar -xzf - --strip-components=1 -C "$STAGE/usr/local/serverless-runtimes/go/${GO_VER}"
rm -rf \
  "$STAGE/usr/local/serverless-runtimes/go/${GO_VER}/test" \
  "$STAGE/usr/local/serverless-runtimes/go/${GO_VER}/doc" \
  "$STAGE/usr/local/serverless-runtimes/go/${GO_VER}/api" \
  "$STAGE/usr/local/serverless-runtimes/go/${GO_VER}/misc" \
  "$STAGE/usr/local/serverless-runtimes/go/${GO_VER}/pkg/tool/linux_arm64/vet" \
  "$STAGE/usr/local/serverless-runtimes/go/${GO_VER}/pkg/tool/linux_arm64/fix" \
  "$STAGE/usr/local/serverless-runtimes/go/${GO_VER}/pkg/tool/linux_arm64/cover" \
  "$STAGE/usr/local/serverless-runtimes/go/${GO_VER}/pkg/tool/linux_arm64/cgo" \
  "$STAGE/usr/local/serverless-runtimes/go/${GO_VER}/pkg/tool/linux_arm64/pprof" \
  "$STAGE/usr/local/serverless-runtimes/go/${GO_VER}/pkg/tool/linux_arm64/trace"
ln -sf "/usr/local/serverless-runtimes/go/${GO_VER}/bin/go" "$STAGE/usr/local/bin/go"
ln -sf "/usr/local/serverless-runtimes/go/${GO_VER}/bin/gofmt" "$STAGE/usr/local/bin/gofmt"
ln -sf go "$STAGE/usr/local/serverless-runtimes/golang"

# Node.js
mkdir -p "$STAGE/usr/local/serverless-runtimes/nodejs/${NODE_VER}"
curl -fsSL "https://nodejs.org/dist/v${NODE_VER}/node-v${NODE_VER}-linux-arm64.tar.xz" | \
  tar -xJf - --strip-components=1 -C "$STAGE/usr/local/serverless-runtimes/nodejs/${NODE_VER}"
rm -rf \
  "$STAGE/usr/local/serverless-runtimes/nodejs/${NODE_VER}/include" \
  "$STAGE/usr/local/serverless-runtimes/nodejs/${NODE_VER}/share/doc" \
  "$STAGE/usr/local/serverless-runtimes/nodejs/${NODE_VER}/share/man" \
  "$STAGE/usr/local/serverless-runtimes/nodejs/${NODE_VER}/lib/node_modules/npm/docs" \
  "$STAGE/usr/local/serverless-runtimes/nodejs/${NODE_VER}/lib/node_modules/npm/man"
ln -sf "/usr/local/serverless-runtimes/nodejs/${NODE_VER}/bin/node" "$STAGE/usr/local/bin/node"
ln -sf "/usr/local/serverless-runtimes/nodejs/${NODE_VER}/bin/npm" "$STAGE/usr/local/bin/npm"
ln -sf "/usr/local/serverless-runtimes/nodejs/${NODE_VER}/bin/npx" "$STAGE/usr/local/bin/npx"

# Python (install_only_stripped glibc aarch64)
mkdir -p "$STAGE/usr/local/serverless-runtimes/python/${PY_VER}"
curl -fsSL "https://github.com/astral-sh/python-build-standalone/releases/download/${PY_TAG}/cpython-${PY_VER}%2B${PY_TAG}-aarch64-unknown-linux-gnu-install_only_stripped.tar.gz" | \
  tar -xzf - --strip-components=1 -C "$STAGE/usr/local/serverless-runtimes/python/${PY_VER}"
rm -rf \
  "$STAGE/usr/local/serverless-runtimes/python/${PY_VER}/lib/python3.12/test" \
  "$STAGE/usr/local/serverless-runtimes/python/${PY_VER}/lib/python3.12/idlelib" \
  "$STAGE/usr/local/serverless-runtimes/python/${PY_VER}/lib/python3.12/tkinter" \
  "$STAGE/usr/local/serverless-runtimes/python/${PY_VER}/lib/python3.12/ensurepip"
ln -sf "/usr/local/serverless-runtimes/python/${PY_VER}/bin/python3" "$STAGE/usr/local/bin/python3"
ln -sf "/usr/local/serverless-runtimes/python/${PY_VER}/bin/python3" "$STAGE/usr/local/bin/python"

# uv (aarch64-unknown-linux-gnu)
curl -fsSL "https://github.com/astral-sh/uv/releases/download/${UV_VER}/uv-aarch64-unknown-linux-gnu.tar.gz" | \
  tar -xzf - --strip-components=1 -C "$STAGE/usr/local/bin" uv-aarch64-unknown-linux-gnu/uv
chmod 0755 "$STAGE/usr/local/bin/uv"

# Fast npm rebuild shim when vendoring (preserves real npm for all other commands)
cat > "$STAGE/opt/cnb-bin/npm" <<'EOF'
#!/bin/sh
if [ "$1" = "rebuild" ] && [ "$GOOGLE_VENDOR_NPM_DEPENDENCIES" = "true" ]; then
  exit 0
fi
exec /usr/local/bin/npm "$@"
EOF
chmod 0755 "$STAGE/opt/cnb-bin/npm"

# Strip Ubuntu apt/doc bloat
rm -rf "$STAGE/usr/share/doc" "$STAGE/usr/share/man" "$STAGE/usr/share/info" "$STAGE/var/lib/apt/lists/*" "$STAGE/var/cache/apt/*"

echo "=== [6/7] Pre-warming Go stdlib cache (arm64 + amd64) inside Ubuntu 24.04 unkernel ==="
mkfs.erofs -L kwroot -zlz4 /tmp/g24-prewarm.erofs "$STAGE" >/dev/null
/home/exedev/.bun/bin/bun -e '
import { createKernel, nodeFs } from "/home/exedev/.gemini/antigravity-cli/scratch/unoci/cli/node_modules/unkernel/dist/node.mjs";
const t0 = Date.now();
const vm = await createKernel({
  distro: "/tmp/g24-prewarm.erofs",
  memoryMiB: 1536,
  cpus: 2,
  mounts: { "/cache-out": { fs: nodeFs("/tmp/g24-rootfs/opt/cnb-gocache"), readOnly: false } },
});
try {
  const script = `
set -eu
cat /etc/os-release | head -n 4
go version
node -v
python3 --version
uv --version
mkdir -p /tmp/warm /tmp/gocache
cat > /tmp/warm/go.mod << "EOF"
module example.com/warm

go 1.24
EOF
cat > /tmp/warm/main.go << "EOF"
package main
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
func main() {
  b, _ := json.Marshal(map[string]any{"ok": true, "arch": runtime.GOARCH, "ts": time.Now().UTC().Format(time.RFC3339)})
  ln, _ := net.Listen("tcp", ":8080")
  c, _ := ln.Accept()
  line, _ := bufio.NewReader(c).ReadString(\x27\\n\x27)
  fmt.Println(strings.TrimSpace(line), string(b), os.Getenv("PORT"))
}
EOF
cd /tmp/warm
GOTOOLCHAIN=local CGO_ENABLED=0 GOARCH=arm64 GOCACHE=/tmp/gocache go build -p 2 -o /tmp/w1 .
GOTOOLCHAIN=local CGO_ENABLED=0 GOARCH=amd64 GOCACHE=/tmp/gocache go build -p 2 -o /tmp/w2 .
cp -a /tmp/gocache/. /cache-out/
du -sh /tmp/gocache
`;
  const proc = await vm.spawn("sh", ["-c", script], { pty: false, user: "root" });
  const pump = async (s, out) => { const r = s.getReader(); while (true) { const { done, value } = await r.read(); if (done) break; out.write(value); } };
  await Promise.all([pump(proc.stdout, process.stdout), pump(proc.stderr, process.stderr)]);
  const end = await proc.ended;
  if (end.type !== "exit" || end.code !== 0) throw new Error("prewarm failed: " + JSON.stringify(end));
  console.log("Pre-warmed Ubuntu 24.04 Go cache in", ((Date.now() - t0)/1000).toFixed(1) + "s");
} finally {
  await vm.stop();
}
'
rm -f /tmp/g24-prewarm.erofs
chmod -R a+rX "$STAGE/opt/cnb-gocache"

echo "=== [7/7] Packing final compressed EROFS -> $OUT_EROFS ==="
rm -f "$OUT_EROFS"
mkfs.erofs -L kwroot -zlz4hc,9 -T 0 "$OUT_EROFS" "$STAGE"
ls -lh "$OUT_EROFS"

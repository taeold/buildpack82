#!/usr/bin/env bun
/**
 * Builds the slim, compressed `data/google-24-arm64.erofs` ARM64 GCP Buildpacks builder image.
 *
 * Streams the trimmed rootfs directly from an ephemeral unkernel guest into
 * `mkfs.erofs --tar=f -zlz4hc,9` so zero temporary rootfs directories or
 * intermediate tarballs are written to host disk.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createKernel } from "/home/exedev/.gemini/antigravity-cli/scratch/unoci/cli/node_modules/unkernel/dist/node.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const SOURCE_EROFS =
  process.env.BUILDPACK82_SOURCE_EROFS ||
  "/home/exedev/.gemini/antigravity-cli/scratch/lo0-pack/distros/lopack.erofs";
const OUT_EROFS = path.join(ROOT, "data", "google-24-arm64.erofs");

const ORDER_TOML = `[[order]]
  [[order.group]]
    id = "google.go.build"
    version = "0.9.0"
  [[order.group]]
    id = "google.config.entrypoint"
    version = "0.9.0"
    optional = true
  [[order.group]]
    id = "google.utils.label-image"
    version = "0.0.2"

[[order]]
  [[order.group]]
    id = "google.nodejs.npm"
    version = "1.1.0"
  [[order.group]]
    id = "google.config.entrypoint"
    version = "0.9.0"
    optional = true
  [[order.group]]
    id = "google.utils.label-image"
    version = "0.0.2"

[[order]]
  [[order.group]]
    id = "google.python.uv"
    version = "0.1.0"
    optional = true
  [[order.group]]
    id = "google.python.missing-entrypoint"
    version = "0.9.0"
  [[order.group]]
    id = "google.config.entrypoint"
    version = "0.9.0"
    optional = true
  [[order.group]]
    id = "google.utils.label-image"
    version = "0.0.2"

[[order]]
  [[order.group]]
    id = "google.config.entrypoint"
    version = "0.9.0"
  [[order.group]]
    id = "google.utils.label-image"
    version = "0.0.2"
`;

const PREP_SCRIPT = `
set -eu

echo "[1/5] Deduplicating /cnb/lifecycle multicall binaries..."
cd /cnb/lifecycle
for bin in analyzer builder detector exporter rebaser restorer; do
  if [ -f "$bin" ] && [ ! -L "$bin" ]; then
    rm -f "$bin"
    ln -s creator "$bin"
  fi
done
ls -lh /cnb/lifecycle

echo "[2/5] Updating /cnb/order.toml and creating linux/amd64 run-image layout..."
cat > /cnb/order.toml << 'ORDER_EOF'
${ORDER_TOML}
ORDER_EOF

# Build linux/amd64 run-image OCI layout for Cloud Run target builds
rm -rf /cnb/run-image-amd64
mkdir -p /cnb/run-image-amd64/blobs/sha256
printf '{"imageLayoutVersion":"1.0.0"}' > /cnb/run-image-amd64/oci-layout
# Reuse the empty gzip base layer blob from /cnb/run-image
BASE_LAYER_SHA="b267fc0d633cf354c5eb7e767b8ef9bab3429bd588db56cf5c3f9e040e26c0b1"
cp "/cnb/run-image/blobs/sha256/$BASE_LAYER_SHA" "/cnb/run-image-amd64/blobs/sha256/$BASE_LAYER_SHA"

cat > /tmp/run-cfg-amd64.json << 'CFG_EOF'
{
  "architecture": "amd64",
  "os": "linux",
  "created": "2026-01-01T00:00:00Z",
  "config": {
    "User": "1000:1000",
    "Env": [
      "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
      "CNB_USER_ID=1000",
      "CNB_GROUP_ID=1000"
    ],
    "WorkingDir": "/workspace",
    "Labels": {
      "io.buildpacks.stack.id": "google.24",
      "io.buildpacks.stack.distro.name": "ubuntu",
      "io.buildpacks.stack.distro.version": "24.04",
      "io.buildpacks.buildpack82.target": "cloud-run-amd64"
    }
  },
  "rootfs": {
    "type": "layers",
    "diff_ids": [
      "sha256:9a351d8acd25bfb7dc9ee0c9b1729a239bf17814ef48e891ac39ebe81d76af01"
    ]
  },
  "history": [
    {
      "created": "2026-01-01T00:00:00Z",
      "created_by": "buildpack82 google-24-run-amd64 base"
    }
  ]
}
CFG_EOF
CFG_SHA=$(sha256sum /tmp/run-cfg-amd64.json | awk '{print $1}')
CFG_SIZE=$(wc -c < /tmp/run-cfg-amd64.json | tr -d ' ')
mv /tmp/run-cfg-amd64.json "/cnb/run-image-amd64/blobs/sha256/$CFG_SHA"

cat > /tmp/run-man-amd64.json << MAN_EOF
{
  "schemaVersion": 2,
  "mediaType": "application/vnd.oci.image.manifest.v1+json",
  "config": {
    "mediaType": "application/vnd.oci.image.config.v1+json",
    "digest": "sha256:$CFG_SHA",
    "size": $CFG_SIZE
  },
  "layers": [
    {
      "mediaType": "application/vnd.oci.image.layer.v1.tar+gzip",
      "digest": "sha256:$BASE_LAYER_SHA",
      "size": 81
    }
  ]
}
MAN_EOF
MAN_SHA=$(sha256sum /tmp/run-man-amd64.json | awk '{print $1}')
MAN_SIZE=$(wc -c < /tmp/run-man-amd64.json | tr -d ' ')
mv /tmp/run-man-amd64.json "/cnb/run-image-amd64/blobs/sha256/$MAN_SHA"

cat > /cnb/run-image-amd64/index.json << IDX_EOF
{
  "schemaVersion": 2,
  "mediaType": "application/vnd.oci.image.index.v1+json",
  "manifests": [
    {
      "mediaType": "application/vnd.oci.image.manifest.v1+json",
      "digest": "sha256:$MAN_SHA",
      "size": $MAN_SIZE,
      "platform": {
        "architecture": "amd64",
        "os": "linux"
      },
      "annotations": {
        "org.opencontainers.image.ref.name": "google-24-run-amd64"
      }
    }
  ]
}
IDX_EOF

cat > /cnb/run-amd64.toml << 'RUNA_EOF'
[[images]]
  image = "google-24-run-amd64"
RUNA_EOF

cat > /cnb/stack-amd64.toml << 'STACKA_EOF'
[stack]
  id = "google.24"
  run-image = "google-24-run-amd64"
STACKA_EOF

echo "[3/5] Pre-warming Go stdlib cache (net + bufio + encoding/json for arm64 + amd64)..."
rm -rf /tmp/go-warm
mkdir -p /tmp/go-warm /opt/cnb-gocache
cat > /tmp/go-warm/go.mod << 'GOMOD_EOF'
module example.com/warm

go 1.24
GOMOD_EOF
cat > /tmp/go-warm/main.go << 'GOCODE_EOF'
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
	line, _ := bufio.NewReader(c).ReadString('\\n')
	fmt.Println(strings.TrimSpace(line), string(b), os.Getenv("PORT"))
}
GOCODE_EOF
cd /tmp/go-warm
GOTOOLCHAIN=local CGO_ENABLED=0 GOARCH=arm64 GOCACHE=/opt/cnb-gocache go build -p 2 -o /tmp/warm-arm64 .
GOTOOLCHAIN=local CGO_ENABLED=0 GOARCH=amd64 GOCACHE=/opt/cnb-gocache go build -p 2 -o /tmp/warm-amd64 .
rm -rf /tmp/go-warm /tmp/warm-arm64 /tmp/warm-amd64
chmod -R a+rX /opt/cnb-gocache
du -sh /opt/cnb-gocache

echo "[4/5] Stripping unused toolchains (bun, gcc, ruby, docs, caches)..."
rm -rf \
  /usr/local/bin/bun \
  /usr/local/bin/Xwayland \
  /usr/libexec/gcc \
  /usr/lib/gcc \
  /usr/lib/ruby \
  /usr/lib/libruby* \
  /usr/lib/libc.a \
  /usr/aarch64-alpine-linux-musl \
  /usr/lib/go/test \
  /usr/lib/go/doc \
  /opt/examples \
  /home/user/.local/share/com.vercel.cli \
  /home/user/.local/share/vlt \
  /home/user/.ash_history \
  /home/user/.cache \
  /home/user/.npm \
  /var/cache/apk/*

mkdir -p /workspace /layers /platform /out /src
chown -R 1000:1000 /workspace /layers /out || true
printf 'alpine\n' > /usr/lib/kw-distro
printf 'buildpack82-google24-v1\n' > /usr/lib/kw-image

echo "[5/5] Trimmed rootfs sizes:"
du -sh /bin /cnb /etc /home /lib /opt /sbin /usr /var 2>/dev/null
`;

async function main() {
  fs.mkdirSync(path.dirname(OUT_EROFS), { recursive: true });
  const t0 = Date.now();
  console.log(`Booting source EROFS: ${SOURCE_EROFS}`);
  const vm = await createKernel({
    distro: SOURCE_EROFS,
    memoryMiB: 1536,
    cpus: 2,
  });

  try {
    console.log(`Booted in ${Date.now() - t0} ms. Running rootfs prep...`);
    const prepProc = await vm.spawn("sh", ["-c", PREP_SCRIPT], {
      pty: false,
      user: "root",
    });
    const streamTo = async (stream, out) => {
      const r = stream.getReader();
      while (true) {
        const { done, value } = await r.read();
        if (done) break;
        out.write(value);
      }
    };
    await Promise.all([
      streamTo(prepProc.stdout, process.stdout),
      streamTo(prepProc.stderr, process.stderr),
    ]);
    const prepEnd = await prepProc.ended;
    if (prepEnd.type !== "exit" || prepEnd.code !== 0) {
      throw new Error(`Prep failed: ${JSON.stringify(prepEnd)}`);
    }

    console.log(`\nStreaming trimmed rootfs into mkfs.erofs -> ${OUT_EROFS}`);
    if (fs.existsSync(OUT_EROFS)) fs.unlinkSync(OUT_EROFS);

    const mkfs = spawn(
      "/usr/local/bin/mkfs.erofs",
      ["--tar=f", "-L", "kwroot", "-zlz4hc,9", "-T", "0", OUT_EROFS],
      { stdio: ["pipe", "pipe", "pipe"] },
    );

    let mkfsOut = "";
    mkfs.stdout.on("data", (d) => (mkfsOut += d.toString()));
    mkfs.stderr.on("data", (d) => (mkfsOut += d.toString()));
    const mkfsDone = new Promise((resolve, reject) => {
      mkfs.on("error", reject);
      mkfs.on("close", (code) => {
        if (code === 0) resolve();
        else reject(new Error(`mkfs.erofs exited ${code}:\n${mkfsOut}`));
      });
    });

    const tarProc = await vm.spawn(
      "sh",
      [
        "-c",
        "tar -cf - -C / --exclude='./dev/*' --exclude='./proc/*' --exclude='./sys/*' --exclude='./run/*' --exclude='./tmp/*' ./dev ./proc ./sys ./run ./tmp ./bin ./cnb ./etc ./home ./layers ./lib ./media ./mnt ./opt ./out ./platform ./root ./sbin ./src ./usr ./var ./workspace",
      ],
      { pty: false, user: "root" },
    );

    let tarStderr = "";
    const errPump = (async () => {
      const errReader = tarProc.stderr.getReader();
      const dec = new TextDecoder();
      while (true) {
        const { done, value } = await errReader.read();
        if (done) break;
        tarStderr += dec.decode(value, { stream: true });
      }
    })();

    const reader = tarProc.stdout.getReader();
    let totalBytes = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (!mkfs.stdin.write(value)) {
        await new Promise((r) => mkfs.stdin.once("drain", r));
      }
    }
    mkfs.stdin.end();
    await errPump;

    const tarEnd = await tarProc.ended;
    if (tarEnd?.type !== "exit" || tarEnd.code !== 0) {
      throw new Error(`guest tar ended ${JSON.stringify(tarEnd)}: ${tarStderr}`);
    }

    await mkfsDone;
    const sizeMiB = (fs.statSync(OUT_EROFS).size / (1024 * 1024)).toFixed(1);
    console.log(
      `Streamed ${(totalBytes / (1024 * 1024)).toFixed(1)} MiB tar -> ${OUT_EROFS} (${sizeMiB} MiB compressed) in ${((Date.now() - t0) / 1000).toFixed(1)}s`,
    );
  } finally {
    await vm.stop();
  }

  console.log("\nVerifying fresh data/google-24-arm64.erofs boot + toolchains...");
  const tVerify = Date.now();
  const vm2 = await createKernel({
    distro: OUT_EROFS,
    memoryMiB: 1024,
    cpus: 2,
  });
  try {
    const check = await vm2.exec("sh", [
      "-c",
      [
        "echo image=$(cat /usr/lib/kw-image)",
        "go version",
        "node -v",
        "npm -v",
        "python3 --version",
        "uv --version",
        "/cnb/lifecycle/creator -version",
        "ls -la /cnb/lifecycle /cnb/run-image /cnb/run-image-amd64",
      ].join(" && "),
    ]);
    console.log(check.stdout);
    if (check.stderr) console.error(check.stderr);
    if (check.exitCode !== 0) throw new Error(`Verify failed: exit ${check.exitCode}`);
    console.log(`Verified in ${Date.now() - tVerify} ms!`);
  } finally {
    await vm2.stop();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

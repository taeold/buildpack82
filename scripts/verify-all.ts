#!/usr/bin/env bun
/**
 * End-to-end verification suite for buildpack82:
 *  1. Unit tests: SSRF/IP rules, registry allowlist, OCI ref parsing
 *  2. Local OCI Distribution v1.1 mock registry push test
 *  3. Real GCP Buildpacks builds for Go (arm64 + amd64), Node.js (arm64), Python (arm64)
 *  4. Real zero-Docker container execution (`startBuiltApp` + HTTP GET `/` and `/health` over vsock)
 *  5. Live 4-point ProdSec containment self-test (ro source, symlink escape, clean env, 169.254.169.254 SSRF)
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { connectGuest, fetchOver } from "unkernel/node";
import {
  hostMatchesPattern,
  isPrivateOrMetadataIp,
  parseImageRef,
  pushOciLayout,
  SAMPLE_PROJECTS,
  Buildpack82Engine,
} from "../packages/core/src/node.ts";
import { bootSandboxedVm } from "../packages/cli/src/runtime.ts";

function scaffoldSample(lang: "go" | "nodejs" | "python", dir: string) {
  fs.mkdirSync(dir, { recursive: true });
  for (const [rel, content] of Object.entries(SAMPLE_PROJECTS[lang].files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
}

async function testUnitPolicies() {
  console.log("=== [1/5] Unit tests: SSRF rules, allowlist, OCI ref parser ===");
  assert.equal(isPrivateOrMetadataIp("169.254.169.254"), true);
  assert.equal(isPrivateOrMetadataIp("127.0.0.1"), true);
  assert.equal(isPrivateOrMetadataIp("10.0.0.5"), true);
  assert.equal(isPrivateOrMetadataIp("172.16.1.1"), true);
  assert.equal(isPrivateOrMetadataIp("192.168.1.10"), true);
  assert.equal(isPrivateOrMetadataIp("8.8.8.8"), false);
  assert.equal(isPrivateOrMetadataIp("142.250.72.206"), false);

  assert.equal(hostMatchesPattern("us-central1-docker.pkg.dev", "*.pkg.dev"), true);
  assert.equal(hostMatchesPattern("evilpkg.dev", "*.pkg.dev"), false);
  assert.equal(hostMatchesPattern("registry.npmjs.org", "registry.npmjs.org"), true);

  const ref = parseImageRef("us-central1-docker.pkg.dev/my-proj/apps/hello:v2");
  assert.equal(ref.registry, "us-central1-docker.pkg.dev");
  assert.equal(ref.repository, "my-proj/apps/hello");
  assert.equal(ref.tag, "v2");
  console.log("  PASS: SSRF / allowlist / ref parsing");
}

async function testMockOciPush(ociDir: string) {
  console.log("\n=== [2/5] OCI Distribution v1.1 mock Artifact Registry push ===");
  const blobs = new Map<string, Uint8Array>();
  const manifests = new Map<string, { contentType: string; bytes: Uint8Array }>();

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const method = req.method || "GET";

    // Simulate Artifact Registry Bearer auth check
    if (req.headers.authorization !== "Bearer test-oauth-token") {
      res.writeHead(401, {
        "WWW-Authenticate": `Bearer realm="http://127.0.0.1:${(server.address() as any).port}/v2/token",service="mock-ar",scope="repository:proj/repo/app:push"`,
      });
      res.end("unauthorized");
      return;
    }

    if (url.pathname.includes("/blobs/uploads/")) {
      if (method === "POST") {
        const uploadId = crypto.randomUUID();
        res.writeHead(202, {
          Location: `/v2/proj/repo/app/blobs/uploads/${uploadId}`,
        });
        res.end();
        return;
      }
      if (method === "PUT") {
        const digest = url.searchParams.get("digest") || "";
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          const buf = Buffer.concat(chunks);
          const actual = "sha256:" + crypto.createHash("sha256").update(buf).digest("hex");
          if (actual !== digest) {
            res.writeHead(400);
            res.end(`digest mismatch: ${actual} != ${digest}`);
            return;
          }
          blobs.set(digest, new Uint8Array(buf));
          res.writeHead(201, { "Docker-Content-Digest": digest });
          res.end();
        });
        return;
      }
    }

    const blobMatch = /^\/v2\/.+\/blobs\/(sha256:[0-9a-f]+)$/.exec(url.pathname);
    if (blobMatch && method === "HEAD") {
      res.writeHead(blobs.has(blobMatch[1]) ? 200 : 404);
      res.end();
      return;
    }

    const manMatch = /^\/v2\/.+\/manifests\/([^/]+)$/.exec(url.pathname);
    if (manMatch && method === "PUT") {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const buf = Buffer.concat(chunks);
        const digest = "sha256:" + crypto.createHash("sha256").update(buf).digest("hex");
        manifests.set(manMatch[1], {
          contentType: String(req.headers["content-type"] || ""),
          bytes: new Uint8Array(buf),
        });
        res.writeHead(201, { "Docker-Content-Digest": digest });
        res.end();
      });
      return;
    }

    res.writeHead(404);
    res.end("not found");
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as any).port;

  try {
    const res = await pushOciLayout({
      targetRef: `http://127.0.0.1:${port}/proj/repo/app:v1`,
      accessToken: "test-oauth-token",
      readIndex: async () => new Uint8Array(fs.readFileSync(path.join(ociDir, "index.json"))),
      readBlob: async (d) =>
        new Uint8Array(
          fs.readFileSync(path.join(ociDir, "blobs", "sha256", d.replace(/^sha256:/, ""))),
        ),
    });

    assert.equal(res.dryRun, false);
    assert.ok(res.uploadedBlobs.length >= 2, "expected config + layer blobs");
    assert.equal(manifests.has("v1"), true, "expected pushed v1 manifest");
    assert.equal(blobs.size, res.uploadedBlobs.length, "all blobs verified by SHA256");

    // Push a second time to verify HEAD deduplication skips all blobs!
    const res2 = await pushOciLayout({
      targetRef: `http://127.0.0.1:${port}/proj/repo/app:v1`,
      accessToken: "test-oauth-token",
      readIndex: async () => new Uint8Array(fs.readFileSync(path.join(ociDir, "index.json"))),
      readBlob: async (d) =>
        new Uint8Array(
          fs.readFileSync(path.join(ociDir, "blobs", "sha256", d.replace(/^sha256:/, ""))),
        ),
    });
    assert.equal(res2.totalUploadedBytes, 0, "second push should deduplicate all blobs");
    console.log(
      `  PASS: pushed ${res.uploadedBlobs.length} SHA256-verified blobs + manifest, and verified 0-byte re-push deduplication`,
    );
  } finally {
    server.close();
  }
}

async function testLanguageBuildAndRun(
  lang: "go" | "nodejs" | "python",
  targetArch: "arm64" | "amd64",
  workRoot: string,
): Promise<string> {
  const srcDir = path.join(workRoot, `src-${lang}-${targetArch}`);
  const outDir = path.join(workRoot, `out-${lang}-${targetArch}`);
  scaffoldSample(lang, srcDir);

  console.log(`\n=== Building ${lang} (linux/${targetArch}) ===`);
  const box = await bootSandboxedVm({
    sourceDir: srcDir,
    outDir,
    netMode: "none",
  });

  try {
    const engine = new Buildpack82Engine(box.vm);
    const res = await engine.build({
      sourceMountPath: "/src",
      targetArch,
      imageRef: `test-${lang}-${targetArch}:v1`,
      outDir: "/out/oci",
    });

    if (!res.ok || !res.oci) {
      console.error(res.logs.join("\n"));
      throw new Error(`Build failed for ${lang}/${targetArch}: ${res.error}`);
    }

    assert.equal(res.oci.architecture, targetArch);
    assert.equal(res.oci.os, "linux");
    assert.ok(res.oci.layers.length >= 2, "expected multiple OCI layers");
    assert.ok(res.oci.buildpacks.length >= 1, "expected GCP buildpacks metadata");
    console.log(
      `  BUILD PASS (${(res.durationMs / 1000).toFixed(2)}s): ${res.oci.os}/${res.oci.architecture} ${res.oci.manifestDigest.slice(0, 19)} buildpacks=[${res.oci.buildpacks.map((b) => b.id).join(", ")}]`,
    );

    if (targetArch === "arm64") {
      const running = await engine.startBuiltApp({
        ociDir: "/out/oci",
        port: 8080,
      });
      try {
        const vsock = box.vm.vsock!;
        const rRoot = await fetchOver(
          (p) => connectGuest(vsock, p),
          "http://127.0.0.1:8080/",
        );
        assert.equal(rRoot.status, 200);
        const body = await rRoot.json();
        assert.equal(body.service, `cloudrun-${lang === "nodejs" ? "node" : lang}`);

        const rHealth = await fetchOver(
          (p) => connectGuest(vsock, p),
          "http://127.0.0.1:8080/health",
        );
        assert.equal(rHealth.status, 200);
        const hBody = await rHealth.json();
        assert.equal(hBody.status, "ok");
        console.log(
          `  RUN PASS: GET / -> 200 (${body.service}, ${body.arch}), GET /health -> 200 ok`,
        );
      } finally {
        await running.stop();
      }
    } else if (lang === "go") {
      // Verify the compiled Go binary inside the amd64 OCI layer is genuinely ELF x86-64 (e_machine = 0x3e = 62)!
      const checkElf = await box.vm.exec(
        "sh",
        [
          "-c",
          `rm -rf /tmp/elfchk && mkdir -p /tmp/elfchk && for b in /out/oci/blobs/sha256/*; do tar -xzf "$b" -C /tmp/elfchk 2>/dev/null || true; done && python3 -c '
import glob, os
for root, _, files in os.walk("/tmp/elfchk"):
    for fn in files:
        p = os.path.join(root, fn)
        if os.path.islink(p): continue
        with open(p, "rb") as f:
            hdr = f.read(20)
        if hdr[:4] == b"\\x7fELF" and len(hdr) >= 20:
            e_machine = int.from_bytes(hdr[18:20], "little")
            print(p, "e_machine=", e_machine)
'`,
        ],
        { user: "root" },
      );
      assert.ok(
        checkElf.stdout.includes("/layers/google.go.build/bin/main e_machine= 62"),
        `Expected x86-64 Go app binary (e_machine=62), got:\n${checkElf.stdout}`,
      );
      assert.ok(
        checkElf.stdout.includes("/cnb/lifecycle/launcher e_machine= 62"),
        `Expected x86-64 CNCF launcher (e_machine=62), got:\n${checkElf.stdout}`,
      );
      console.log(`  ELF VERIFY PASS (100% x86-64 Cloud Run):\n    ${checkElf.stdout.trim().replace(/\n/g, "\n    ")}`);
    }

    return path.join(outDir, "oci");
  } finally {
    await box.stop();
  }
}

async function testSecurityChecks(workRoot: string) {
  console.log("\n=== [5/5] ProdSec 4-point sandbox containment check ===");
  const probeDir = path.join(workRoot, "sec-probe");
  fs.mkdirSync(probeDir, { recursive: true });
  fs.writeFileSync(path.join(probeDir, "app.txt"), "hello\n");
  fs.symlinkSync("/etc/hostname", path.join(probeDir, ".symlink-escape-probe"));
  process.env.BUILDPACK82_HOST_SECRET = "host-secret-value-12345";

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

    for (const c of checks) {
      assert.equal(c.blocked, true, `Security check failed: ${c.title} -> ${c.detail}`);
      console.log(`  [BLOCKED] ${c.title}: ${c.detail}`);
    }
    assert.ok(
      box.auditEvents.some((e) => e.kind === "fs_symlink_escape_blocked"),
      "expected fs_symlink_escape_blocked audit event",
    );
    assert.ok(
      box.auditEvents.some((e) => e.kind === "net_ssrf_blocked"),
      "expected net_ssrf_blocked audit event",
    );
    console.log(`  PASS: All 4 ProdSec checks blocked + ${box.auditEvents.length} audit events recorded`);
  } finally {
    await box.stop();
  }
}

async function main() {
  const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), "buildpack82-verify-"));
  try {
    await testUnitPolicies();
    const goArm64Oci = await testLanguageBuildAndRun("go", "arm64", workRoot);
    await testMockOciPush(goArm64Oci);
    await testLanguageBuildAndRun("go", "amd64", workRoot);
    await testLanguageBuildAndRun("nodejs", "arm64", workRoot);
    await testLanguageBuildAndRun("python", "arm64", workRoot);
    await testSecurityChecks(workRoot);
    console.log("\nALL LOCAL-BUILDPACK VERIFICATION CHECKS PASSED!");
  } finally {
    fs.rmSync(workRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

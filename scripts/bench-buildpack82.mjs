import fs from "node:fs";
import path from "node:path";
import { connectGuest, fetchOver } from "unkernel/node";
import { bootSandboxedVm } from "../packages/cli/src/runtime.ts";
import {
  Buildpack82Engine,
  createNodeHostExportIO,
  SAMPLE_PROJECTS,
} from "../packages/core/src/node.ts";

const LAYER_CACHE_DIR = "/tmp/bp82-bench-layer-cache";
fs.rmSync(LAYER_CACHE_DIR, { recursive: true, force: true });

const results = {
  timestamp: new Date().toISOString(),
  hostNode: process.version,
  abVite: [],
  examples: [],
  nextjs: {},
  goAmd64: null,
  security: null,
};

function writeSample(dir, files) {
  fs.rmSync(dir, { recursive: true, force: true });
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
}

async function runSingleBuild({
  label,
  sampleId,
  netMode = "none",
  targetArch = "arm64",
  enableWasi = true,
  memoryMiB = 1536,
  cpus = 4,
  verifyHttp = true,
  useHostExport = true,
  buildOpts = {},
}) {
  const sample = SAMPLE_PROJECTS[sampleId];
  const tmpSrc = `/tmp/bp82-bench-${sampleId}`;
  const tmpOut = `/tmp/bp82-bench-${sampleId}-out`;
  writeSample(tmpSrc, sample.files);
  fs.rmSync(tmpOut, { recursive: true, force: true });

  const tBoot = Date.now();
  const box = await bootSandboxedVm({
    sourceDir: tmpSrc,
    outDir: tmpOut,
    netMode,
    cpus,
    memoryMiB,
    enableWasi,
  });
  const bootMs = Date.now() - tBoot;

  try {
    const engine = new Buildpack82Engine(box.vm);
    const res = await engine.build({
      sourceMountPath: "/src",
      targetArch,
      imageRef: `${sampleId}-bp82:latest`,
      outDir: "/out/oci",
      hostExportIO: useHostExport
        ? createNodeHostExportIO(tmpOut, { layerCacheDir: LAYER_CACHE_DIR })
        : undefined,
      ...buildOpts,
    });

    let httpOk = false;
    let httpStatus = null;
    let httpSnippet = "";
    if (res.ok && verifyHttp && targetArch === "arm64") {
      const appLogs = [];
      const app = await engine.startBuiltApp({
        ociDir: "/out/oci",
        port: 8080,
        onLog: (l) => appLogs.push(l),
      });
      try {
        const resp = await fetchOver(
          (p) => connectGuest(box.vm.vsock, p),
          `http://127.0.0.1:8080${sample.previewPath}`,
        );
        httpStatus = resp.status;
        httpOk = resp.status === 200;
        httpSnippet = (await resp.text()).replace(/\s+/g, " ").slice(0, 100);
      } catch (e) {
        httpSnippet = `${e.message} | logs: ${appLogs.slice(-3).join(" ; ")}`;
      } finally {
        await app.stop();
      }
    }

    const row = {
      label,
      sampleId,
      targetArch,
      netMode,
      ok: res.ok,
      bootMs,
      totalMs: res.durationMs,
      analyzeMs: res.phases.analyze.durationMs ?? 0,
      detectMs: res.phases.detect.durationMs ?? 0,
      buildMs: res.phases.build.durationMs ?? 0,
      exportMs: res.phases.export.durationMs ?? 0,
      layers: res.oci?.layers?.length ?? 0,
      compressedBytes: res.oci?.totalCompressedBytes ?? 0,
      buildpacks: res.oci?.buildpacks?.map((b) => b.id) ?? [],
      wasiExecs: box.wasi?.stats.started ?? 0,
      wasiCached: box.wasi?.stats.cached ?? 0,
      wasiBusyMs: Math.round(box.wasi?.stats.busyMs ?? 0),
      httpOk,
      httpStatus,
      httpSnippet,
      error: res.error,
    };

    console.log(
      `${row.ok ? "[PASS]" : "[FAIL]"} ${label.padEnd(34)} ` +
        `total=${(row.totalMs / 1000).toFixed(2)}s ` +
        `(an=${(row.analyzeMs / 1000).toFixed(2)}s det=${(row.detectMs / 1000).toFixed(2)}s bld=${(row.buildMs / 1000).toFixed(2)}s exp=${(row.exportMs / 1000).toFixed(2)}s) ` +
        `size=${(row.compressedBytes / 1048576).toFixed(1)}MiB ` +
        `wasi=${row.wasiExecs} ` +
        (verifyHttp && targetArch === "arm64" ? `HTTP=${row.httpStatus} ${row.httpSnippet.slice(0, 50)}` : ""),
    );
    if (!row.ok) {
      console.log("  LAST LOGS:\n" + res.logs.slice(-15).map((l) => "    " + l).join("\n"));
    }
    return { row, outDir: tmpOut };
  } finally {
    await box.stop();
    fs.rmSync(tmpSrc, { recursive: true, force: true });
    fs.rmSync(tmpOut, { recursive: true, force: true });
  }
}

console.log("=== [1/4] Vite A/B: Upstream ARM64 vs buildpack82 WASI ===");
results.abVite.push(
  (await runSingleBuild({
    label: "vite: upstream google.24 ARM64",
    sampleId: "vite",
    enableWasi: false,
    verifyHttp: false,
    useHostExport: false,
    buildOpts: {
      offlineCache: true,
      useWasiDetect: false,
      useWasiEsbuild: false,
      orderToml: "/cnb/order-upstream.toml",
    },
  })).row,
);
results.abVite.push(
  (await runSingleBuild({
    label: "vite: buildpack82 (WASI+order)",
    sampleId: "vite",
    enableWasi: true,
    verifyHttp: true,
    buildOpts: {
      offlineCache: true,
      useWasiDetect: true,
      useWasiEsbuild: true,
      orderToml: "/cnb/order.toml",
    },
  })).row,
);

console.log("\n=== [2/4] All unbuild + Go Examples (Offline-Cache + Live HTTP 200) ===");
for (const id of ["express", "hono", "fastapi", "go"]) {
  results.examples.push(
    (await runSingleBuild({
      label: `${id} (linux/arm64)`,
      sampleId: id,
      enableWasi: true,
      verifyHttp: true,
      buildOpts: { offlineCache: true, useWasiDetect: true, useWasiEsbuild: true },
    })).row,
  );
}
results.goAmd64 = (
  await runSingleBuild({
    label: "go (linux/amd64 Cloud Run)",
    sampleId: "go",
    targetArch: "amd64",
    enableWasi: true,
    verifyHttp: false,
    buildOpts: { offlineCache: true, useWasiDetect: true, useWasiEsbuild: true },
  })
).row;

console.log("\n=== [3/4] Next.js 16 (Live --net=registries: Cold vs Warm Turbopack) ===");
{
  const tmpSrc = "/tmp/bp82-bench-nextjs";
  const tmpOut = "/tmp/bp82-bench-nextjs-out";
  writeSample(tmpSrc, SAMPLE_PROJECTS.nextjs.files);
  fs.rmSync(tmpOut, { recursive: true, force: true });

  const box = await bootSandboxedVm({
    sourceDir: tmpSrc,
    outDir: tmpOut,
    netMode: "registries",
    cpus: 4,
    memoryMiB: 2048,
    enableWasi: true,
  });
  try {
    const engine = new Buildpack82Engine(box.vm);
    const cold = await engine.build({
      sourceMountPath: "/src",
      targetArch: "arm64",
      imageRef: "nextjs-bp82:cold",
      outDir: "/out/oci",
      useWasiDetect: true,
      useWasiEsbuild: true,
      preserveCaches: true,
      hostExportIO: createNodeHostExportIO(tmpOut, {
        layerCacheDir: LAYER_CACHE_DIR,
      }),
    });
    console.log(
      `${cold.ok ? "[PASS]" : "[FAIL]"} ${"nextjs 16: cold (live bun+turbo)".padEnd(34)} ` +
        `total=${(cold.durationMs / 1000).toFixed(2)}s ` +
        `(an=${((cold.phases.analyze.durationMs || 0) / 1000).toFixed(2)}s ` +
        `det=${((cold.phases.detect.durationMs || 0) / 1000).toFixed(2)}s ` +
        `bld=${((cold.phases.build.durationMs || 0) / 1000).toFixed(2)}s ` +
        `exp=${((cold.phases.export.durationMs || 0) / 1000).toFixed(2)}s) ` +
        `size=${((cold.oci?.totalCompressedBytes || 0) / 1048576).toFixed(1)}MiB`,
    );
    if (!cold.ok) console.log(cold.logs.slice(-20).join("\n"));

    // Modify page.js via unlink+write so host nodeFs allocates a fresh inode for the guest.
    const pagePath = path.join(tmpSrc, "app/page.js");
    fs.unlinkSync(pagePath);
    fs.writeFileSync(
      pagePath,
      SAMPLE_PROJECTS.nextjs.files["app/page.js"].replace(
        "Next.js 16 on buildpack82",
        "Next.js 16 on buildpack82 (warm rebuild)",
      ),
      "utf8",
    );

    const warm = await engine.build({
      sourceMountPath: "/src",
      targetArch: "arm64",
      imageRef: "nextjs-bp82:warm",
      outDir: "/out/oci",
      useWasiDetect: true,
      useWasiEsbuild: true,
      offlineCache: true,
      preserveCaches: true,
      hostExportIO: createNodeHostExportIO(tmpOut, {
        layerCacheDir: LAYER_CACHE_DIR,
      }),
    });

    let httpStatus = null;
    let httpSnippet = "";
    if (warm.ok) {
      const appLogs = [];
      const app = await engine.startBuiltApp({
        ociDir: "/out/oci",
        port: 8080,
        onLog: (l) => appLogs.push(l),
      });
      try {
        const resp = await fetchOver(
          (p) => connectGuest(box.vm.vsock, p),
          "http://127.0.0.1:8080/api/hello",
        );
        httpStatus = resp.status;
        httpSnippet = (await resp.text()).replace(/\s+/g, " ").slice(0, 100);
      } catch (e) {
        httpSnippet = `${e.message} | logs: ${appLogs.slice(-3).join(" ; ")}`;
      } finally {
        await app.stop();
      }
    }

    console.log(
      `${warm.ok ? "[PASS]" : "[FAIL]"} ${"nextjs 16: warm (cached turbo)".padEnd(34)} ` +
        `total=${(warm.durationMs / 1000).toFixed(2)}s ` +
        `(an=${((warm.phases.analyze.durationMs || 0) / 1000).toFixed(2)}s ` +
        `det=${((warm.phases.detect.durationMs || 0) / 1000).toFixed(2)}s ` +
        `bld=${((warm.phases.build.durationMs || 0) / 1000).toFixed(2)}s ` +
        `exp=${((warm.phases.export.durationMs || 0) / 1000).toFixed(2)}s) ` +
        `HTTP=${httpStatus} ${httpSnippet}`,
    );

    results.nextjs = {
      cold: {
        ok: cold.ok,
        totalMs: cold.durationMs,
        analyzeMs: cold.phases.analyze.durationMs ?? 0,
        detectMs: cold.phases.detect.durationMs ?? 0,
        buildMs: cold.phases.build.durationMs ?? 0,
        exportMs: cold.phases.export.durationMs ?? 0,
        compressedBytes: cold.oci?.totalCompressedBytes ?? 0,
      },
      warm: {
        ok: warm.ok,
        totalMs: warm.durationMs,
        analyzeMs: warm.phases.analyze.durationMs ?? 0,
        detectMs: warm.phases.detect.durationMs ?? 0,
        buildMs: warm.phases.build.durationMs ?? 0,
        exportMs: warm.phases.export.durationMs ?? 0,
        compressedBytes: warm.oci?.totalCompressedBytes ?? 0,
        httpStatus,
        httpSnippet,
      },
    };
  } finally {
    await box.stop();
    fs.rmSync(tmpSrc, { recursive: true, force: true });
    fs.rmSync(tmpOut, { recursive: true, force: true });
  }
}

console.log("\n=== [4/4] ProdSec 4-Point Sandbox Verification ===");
{
  const tmpSrc = "/tmp/bp82-bench-sec";
  writeSample(tmpSrc, SAMPLE_PROJECTS.go.files);
  fs.symlinkSync("/etc/passwd", path.join(tmpSrc, ".symlink-escape-probe"));
  const box = await bootSandboxedVm({
    sourceDir: tmpSrc,
    netMode: "registries",
    cpus: 2,
    memoryMiB: 1024,
    enableWasi: true,
  });
  try {
    const engine = new Buildpack82Engine(box.vm);
    const checks = await engine.runSecuritySelfTest("/src");
    results.security = checks;
    for (const c of checks) {
      console.log(`  [${c.blocked ? "BLOCKED" : "EXPOSED"}] ${c.title}: ${c.detail}`);
    }
  } finally {
    await box.stop();
    fs.rmSync(tmpSrc, { recursive: true, force: true });
  }
}

fs.rmSync(LAYER_CACHE_DIR, { recursive: true, force: true });
fs.writeFileSync(
  path.resolve("data/bench-results.json"),
  JSON.stringify(results, null, 2) + "\n",
  "utf8",
);
console.log("\nSaved benchmark results to data/bench-results.json");

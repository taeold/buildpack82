# Proposal: `buildpack82` - Browser & Embeddable `gcloud` CLI GCP Buildpacks on WebAssembly Linux

> **Working Title:** `buildpack82` (82 = *ppalli* / 빨리)  
> **Status:** Exploration Proposal - Rev 4 (live `next build --wasi` benchmark, upstream `emnapi` WASI ecosystem, zero custom run images)  
> **Prototype:** [buildpack82](file:///home/exedev/.gemini/antigravity-cli/scratch/buildpack82)  
> **Scope:** 100% client-side execution (Browser + embeddable `gcloud` CLI on macOS / Windows / Linux) - zero Docker daemon, zero remote build compute

---

## 1. Executive Summary & Target Surfaces

Running GCP Buildpacks outside Cloud Build has historically forced a choice between:
- **Native host execution** (e.g. Maker's local path) - **blocked by ProdSec** because untrusted `npm install` / build scripts run directly with the developer's OS privileges.
- **Docker Desktop / Podman** - strong sandbox, **impossible in a browser** and heavy/friction-filled to ship or require from `gcloud` on macOS and Windows laptops.

**Two co-equal primary targets powered by one `@buildpack82/core` SDK:**

1. **Browser-native builds (unique wedge Docker can never touch):** For web IDEs, AI app builders, Firebase Studio, and interactive Cloud Run quickstarts. Runs real GCP Buildpacks + live OCI containers inside the user's own browser tab (`188 ms` VM boot, zero server sandbox compute cost), with Chrome's own multi-process sandbox sitting outside our Wasm VM.
2. **Embeddable CLI / `gcloud` component (`gcloud components install buildpack82`):** A self-contained, zero-Docker local build & dev-loop command shipped straight inside `gcloud` across macOS, Windows, and Linux - no Docker Desktop, no WSL2, no admin privileges. Reuses `gcloud`'s existing OAuth2 auth and Artifact Registry push path on the host (credentials never enter the guest), gated on Phase 1 Mac/Windows benchmarks and ProdSec review of the host bridge.

### Core Architecture (Only 3 Subsystems to Own)

`buildpack82` runs real `google.24` buildpacks inside `unkernel` (V8 WebAssembly ARM64 Linux) wrapped by two thin host-side layers:

1. **Layer 1 - Dynamic OCI-to-EROFS Cache (`unoci.wasm`, functionally proven, security hardening required):** Pull standard signed OCI builder and runtime images from Artifact Registry and convert them into a local content-addressed `.erofs` cache on the client. **Zero bespoke `.erofs` distribution pipeline and zero custom per-language run images** - output targets the exact single upstream `google-24/run` image while reusing Artifact Registry's pre-compressed runtime layer blobs on export.
2. **Layer 2 - Upstream WASI / `emnapi` Accelerator Proxy (consumes official upstream Wasm builds, NOT custom-built binaries):** The modern Rust/JS bundler ecosystem is converging on **official `wasm32-wasip1-threads` (`emnapi`) npm packages** - including Vercel's own draft **`next build --wasi`** (`@next/swc-wasm-wasi`, PRs `#98987` & `#98988`), `@rolldown/binding-wasm32-wasi`, `@tailwindcss/oxide-wasm32-wasi`, `lightningcss-wasm`, and `@img/sharp-wasm32`. Instead of compiling and maintaining custom WASI tools indefinitely, Layer 2 executes **SHA-256-allowlisted upstream Wasm modules** on the host V8 Wasm JIT while untrusted user JS (`next.config.ts`, `postinstall`, React code), Go, Python, bash, and CNCF lifecycle run inside `unkernel`.

**Headline live benchmark on this same 4-vCPU VM (Node `v24.22.3`):**  
Running Vercel's draft `next build --wasi` (`@next/swc-wasm-wasi`, `16 MiB` compressed) compiled our Next.js 16 app (including static page generation + `/api/hello` route) in **`6.1-6.2s` compile / `8.85-9.67s` total** - **12.2x faster** than emulated ARM64 Turbopack (`75.0s` compile / `118.4s` total) and only **2.7x slower than native x86-64 (`2.3s` compile / `3.29s` total)**.

---

## 2. Architecture

```mermaid
flowchart TB
    subgraph Host["Host Process (Browser Tab OR Embeddable gcloud CLI)"]
        SDK["@buildpack82/core SDK"]
        L1["Layer 1: OCI Pull + Local EROFS Cache (unoci.wasm - hardening required)"]
        L2["Layer 2: SHA-256 Allowlisted WASI / emnapi Host Bridge (Official Upstream .wasm)"]
        FS["Host FS Guard (RO /src + realpath Symlink Guard, Writable /out)"]
        NET["Host Net Policy (SNI/Host Allowlist + IMDS/RFC1918 Block)"]
        PUSH["Host OCI v1.1 Pusher (Holds gcloud OAuth2 Token; Guest Never Sees Creds)"]
    end

    AR["Artifact Registry (Standard Signed google-24 Builder, Run Image, Pre-Compressed Runtime Layers)"]
    NPM["Official Upstream WASI Packages (@next/swc-wasm-wasi, @rolldown/binding-wasm32-wasi, oxide, esbuild-wasm)"]

    subgraph Guest["unkernel Wasm Sandbox (ARM64 Ubuntu 24.04 Linux)"]
        CNB["CNCF lifecycle + buildpack82 Buildpacks"]
        AppJS["Untrusted User JS (next.config, postinstall, React SSR), Go, Python, bash"]
        Fallback["Full ARM64 Linux Fallback (Anything Without an Official WASI Build)"]
    end

    AR -->|Standard OCI pull + SHA-256 verify| L1
    L1 -->|Local cached .erofs + overlayfs| Guest
    NPM -->|Official upstream .wasm + SHA-256 verify| L2
    SDK --> Guest
    FS -->|ro /src, rw /out| Guest
    NET -->|vsock net| Guest
    AppJS <-->|vsock RPC, allowlisted digests only| L2
    Guest -->|OCI layout + cached runtime blob ref| PUSH
    PUSH -->|HTTPS OCI v1.1 w/ host token| AR
```

---

## 3. Security Model & Full Trusted Computing Base (TCB)

Wasm linear-memory isolation is strong, **but the TCB is larger than "just Wasm."** On a laptop CLI (`gcloud`), every host-side bridge reachable by the guest (or by untrusted registry data) is hand-written code running with the **user's full OS privileges**. (In a browser tab, Chrome's own site-isolation sandbox sits outside this layer.)

### 3.1 Explicit Host TCB Inventory

| # | Host Component | Privilege | Inputs Accepted From Guest / Network | Required Hardening Before Prod |
|---|---|---|---|---|
| 1 | **Host JS/Wasm Engine** (`Node 24 V8` / `Chrome V8`) | Full user (CLI) / Origin (Web) | Wasm bytecode (`unkernel.wasm` + allowlisted upstream WASI modules) | Keep on patched V8; **never** compile arbitrary guest `.wasm` bytecode (see §3.2) |
| 2 | **`unkernel` Host Device Bridges** (`virtio-blk`, `virtio-fs`, `virtio-net`, `virtio-vsock`, `kwtty`) | Full user (CLI) / Origin (Web) | Raw virtio rings, filesystem ops, TCP/UDP frames, vsock packets | Dedicated ProdSec audit of device frame parsers and bounds checks |
| 3 | **`createSafeHostFs`** ([node-fs-guard.ts](file:///home/exedev/.gemini/antigravity-cli/scratch/buildpack82/packages/core/src/node-fs-guard.ts)) | Full user (CLI) | Guest paths on `/src` (RO) and `/out` (RW) | Audit TOCTOU / symlink-race paths (`openat2` / `O_NOFOLLOW` where supported); enforce strict `/out` quota |
| 4 | **`createSafeNetBackend`** ([sandbox.ts](file:///home/exedev/.gemini/antigravity-cli/scratch/buildpack82/packages/core/src/sandbox.ts)) | Full user (CLI) | Guest TCP connect requests, TLS ClientHello SNI, HTTP `Host` headers, DNS replies | Audit SNI/HTTP parsers, DNS-rebinding prevention, IPv6/IPv4-mapped CIDR blocks |
| 5 | **Layer 1: `unoci.wasm` + [oci-direct.mjs](file:///home/exedev/.gemini/antigravity-cli/scratch/unoci/cli/src/oci-direct.mjs)** | Full user (CLI) / Origin (Web) | OCI manifests, config JSON, compressed `.tar.gz` layers from registry | **See §3.3:** currently has **22 unaddressed audit findings** (no SHA-256 check, custom `tar.rs`) - hard gate before laptop use |
| 6 | **Layer 2: Host WASI / `emnapi` Bridge** (`serveWasiPrograms`, vsock `1021`) | Full user (CLI) / Origin (Web) | Guest WASI / `emnapi` calls over vsock | **See §3.2:** enforce host-side SHA-256 allowlist; confine WASI preopens strictly to guest `/workspace` VFS |
| 7 | **Host OCI Pusher** ([oci-push.ts](file:///home/exedev/.gemini/antigravity-cli/scratch/buildpack82/packages/core/src/oci-push.ts)) | Full user + **GCP OAuth2 token** | Guest-produced `/out/oci/index.json`, manifest JSON, blob files | Validate strict `sha256:<64-hex>` regex (no path traversal), recompute SHA-256 on upload, cap JSON sizes |

### 3.2 `kwwasi` / `emnapi` Wasm-on-`exec` Gap (Must Fix Before Shipping Layer 2)
- **Current state:** `unkernel`'s `serveWasiPrograms` compiles and runs **any** file with a `\0asm` header that the guest `execve`s over vsock `1021`. A malicious npm `postinstall` script could feed arbitrary crafted Wasm bytecode straight to the host V8 JIT.
- **Required fix:** Enforce a host-managed **`allowedDigests: ReadonlySet<string>`** (populated strictly from verified official upstream packages / signed allowlist) and reject any unrecognized digest before `WebAssembly.compile()`. Better yet, have the guest pass only a logical `<tool>@<version>` handle over vsock so guest-authored bytes never enter host compilation.
- **Why untrusted JS still stays inside `unkernel` on CLI:** Projects like [taeold/next-build-in-browser](https://github.com/taeold/next-build-in-browser) run `next build --wasi` directly in a browser Web Worker (safe in Chrome because the browser tab is already sandboxed, though limited to compile-mode only with no child processes, `postinstall`, Go, Python, or OCI containers). On a **laptop `gcloud` CLI**, running untrusted user JS (`next.config.ts`, Webpack plugins) directly in host Node would violate our security posture - so on CLI, **untrusted user JS stays inside `unkernel`** and only the verified Rust WASI module (`next-swc.wasm32-wasi.wasm`, `@rolldown/binding-wasm32-wasi`, etc.) runs on the host V8 Wasm JIT against the guest VFS.

### 3.3 Layer 1 (`unoci`) Hardening Status
`unoci.wasm` proves dynamic OCI-to-EROFS conversion works functionally, **not** that Layer 1 is production-ready. Our prior `unoci` assessment listed **22 findings**, including:
- **No SHA-256 digest verification** on pulled OCI manifests or layer blobs in [oci-direct.mjs](file:///home/exedev/.gemini/antigravity-cli/scratch/unoci/cli/src/oci-direct.mjs) (confirmed unfixed as of `HEAD` `9646953`).
- **Custom Rust `tar.rs` parser** that diverges from standard tar tooling on edge cases.

**Hard gate:** No non-prototype laptop use of `unoci` until end-to-end SHA-256 verification is added, `tar.rs` is replaced with an audited parser (or hardened + fuzzed inside Wasm with strict resource caps), and all 22 findings are closed.

### 3.4 Credentials, Source Exfiltration, and Self-Test Posture
- **Push credentials never enter the guest:** `pushOciLayout` runs strictly on the host with the user's `gcloud` OAuth2 bearer token. The guest VM never sees GCP credentials, ADC files, or push tokens.
- **Source exfiltration (explicit non-goal, matches Docker):** When `--net=registries` (or `--net=public`) is enabled, a malicious build script inside the guest can read `/workspace` (the app's own source code) and attempt to exfiltrate it to an allowlisted registry. This matches Docker's threat model. Default `--net=none` blocks it for offline builds; `--net=registries` bounds blast radius strictly to the single mounted project (no `~/.config/gcloud`, `~/.ssh`, host env vars, or sibling repos).
- **Self-test status:** Our 4-point harness (RO `/src` -> `EROFS`, symlink escape -> `EACCES`, clean env -> 0 host vars, `169.254.169.254` -> `ECONNRESET`) is **author self-testing only**. ProdSec sign-off requires independent red-teaming against all 7 TCB entry points in §3.1.

---

## 4. Product Design: Parity, Runtime Layer Reuse, and Upkeep

### 4.1 Local-vs-Server Parity (Explicit Divergence From Maker)
Maker's pitch was *identical* build logic on local and Cloud Build. Using a 4-group `order.toml` and defaulting Node to `bun` instead of `npm` means **local (`buildpack82`) and standard Cloud Build (`google-24`) can diverge** (lockfile resolution, lifecycle scripts, Node/Bun quirks). Two explicit options:
- **Position A (Browser & Fast Inner-Loop Builder):** Documented fast client-side builder for browser studios and inner-loop `gcloud` dev, with standard `google-24` / Cloud Build as the canonical release builder.
- **Position B (Dual-Deployed Variant):** Deploy `buildpack82` on **both** client and Cloud Build so local and server share one build logic (higher org bar: maintaining a second server-side builder).

### 4.2 Zero Custom Run Images: Reuse Pre-Compressed Runtime Layer Blobs on Upstream `google-24/run`
Profiling showed **~75-85% of Express/Hono build time (`13.6-14.0s`) is `exporter` re-tarring and re-gzipping `Node` (`51.24 MiB`) under ARM64 emulation** - even though GCP Buildpacks *already* hosts every runtime version (`Node 24 LTS`, `Python 3.15/3.14`, `Go 1.27`, etc.) as pre-compressed OCI layers in Artifact Registry (`us-docker.pkg.dev/.../ubuntu2404/<runtime>:<ver>`).

Instead of inventing custom per-language run images (`google-24-run-node24`, `py315`), we **stay on the exact single upstream `google-24/run` image** and reuse the pre-compressed runtime layer blob digest via standard CNB layer caching (`-cache-dir` / host-seeded layer blob store):
- Eliminates the `14s` in-guest re-gzip tax AND lets Artifact Registry deduplicate the `~50 MiB` runtime layer on `push`.
- Works for **latest LTS (`Node 24 LTS`, `Python 3.15/3.14`, `Go 1.27`, `Bun`)** *and* any other runtime minor without maintaining separate per-language run images.

### 4.3 Ownership & Upkeep (Shrunk to 3 Core Subsystems + Zero Custom Tool Builds)
Dropping custom run images and consuming official upstream `emnapi` WASI packages shrinks the long-term upkeep surface sharply:
1. **`unkernel`** WebAssembly Linux VM runtime & host bridges
2. **Hardened `unoci`** OCI-to-EROFS local cache converter
3. **`buildpack82` buildpack config** (4-group `order.toml`, offline/layer-cache wiring, plus a **single shared host `emnapi`/WASI bridge** consuming upstream npm packages rather than building/signing custom tool binaries)

*Honest remaining upkeep risk for Layer 2:* Even when upstream publishes `@next/swc-wasm-wasi` (still draft PRs `#98987`/`#98988` today), `@rolldown/binding-wasm32-wasi`, and `@tailwindcss/oxide-wasm32-wasi`, we still own the **host-side vsock `emnapi` bridge** and tracking upstream PR stabilization (e.g. `next build --wasi` currently disables Turbopack filesystem caching because WASI fds aren't shared across pthreads yet). Layer 2 therefore stays an explicit Phase 2 gate after measuring Layer 1 + pre-compressed runtime layers on real Mac/Windows laptops.

---

## 5. Measured Evidence (All Real Runs on This Host)

All numbers below were measured on a **single 4-vCPU Linux cloud VM** (Node `v24.22.3` V8 `tail: true`; headless Chromium for browser) via [bench-buildpack82.mjs](file:///home/exedev/.gemini/antigravity-cli/scratch/buildpack82/scripts/bench-buildpack82.mjs) and live `next build --wasi` runs. **Target Mac (Apple Silicon) and Windows x64 hardware have NOT been measured yet.**

### 5.1 Starter Suite (`unbuild` Starters + Go + Next.js 16)

| Starter | Detect | Build | Export | **Measured Total** | OCI Size | Verification |
|---|---:|---:|---:|---:|---:|:---|
| **Go (`arm64`)** | `2.23s`* | `7.95s` | `1.08s` | **`12.31s`** | `3.5 MiB` | Live HTTP `200 OK` over vsock |
| **Go (`amd64` Cloud Run)** | `2.13s`* | `7.89s` | `1.11s` | **`12.79s`** | `3.8 MiB` | Verified `x86-64` ELF (`launcher` + binary) |
| **Hono** | `1.53s`* | `0.56s` | `13.62s`† | **`16.98s`** | `53.1 MiB` | Live HTTP `200 OK` over vsock |
| **Express 5** | `1.43s`* | `0.55s` | `13.96s`† | **`17.12s`** | `53.5 MiB` | Live HTTP `200 OK` over vsock |
| **Vite 6 (CLI)** | `1.56s`* | `9.25s` | `16.39s`† | **`28.68s`** | `70.5 MiB` | Live HTTP `200 OK` over vsock |
| **Vite 6 (Browser Chrome)** | **`0.64s`** | `11.39s` | `14.76s`† | **`28.34s`** | `70.5 MiB` | Live HTTP `200 OK` (`188 ms` Chrome boot) |
| **FastAPI + Uvicorn** | `2.40s`* | `24.91s` | `10.76s`† | **`39.39s`** | `35.0 MiB` | Live HTTP `200 OK` over vsock |
| **Next.js 16 (Emulated ARM64, cold)** | **`0.41s`** | `146.77s` | `51.00s`† | **`199.20s`** | `236.6 MiB` | Full OCI layout exported |

*\*Measured before trimming `order.toml` to 4 groups. Standalone 4-group detect: **`385 ms`** ARM64 / **`392 ms`** WASI warm (vs `11.2s` upstream 54-group on Bun).*  
*†Includes re-gzipping the `51.24 MiB` Node (or Python) runtime from scratch; Phase 1 measures pre-compressed runtime layer blob reuse.*

### 5.2 Next.js 16 Turbopack Head-to-Head (Same App, Same 4-vCPU VM, Node `v24.22.3`)

| Next.js 16 Execution Path | Turbopack Compile | Full `next build` (Compile + Static Pages + `/api/hello`) | Ratio vs Native |
|---|---:|---:|---:|
| **Native `x86_64` host** | `2.3s` | `3.29s` | `1.0x` |
| **Draft `next build --wasi` (`@next/swc-wasm-wasi`, `16 MiB` tgz, Node 24 V8)** | **`6.1s - 6.2s`** | **`8.85s - 9.67s`** | **`2.7x - 2.9x`** (**12.2x faster** than ARM64 emulation) |
| **`unkernel` emulated ARM64** | `75.0s` | `118.4s` | `36.0x` |

### 5.3 Additional Measured Micro-Benchmarks
- **Host JS engine:** Node 24 V8 (`tail: true`) ran `unkernel` **2.3x faster** than Bun JSC (`tail: false`) (`1420 ms` vs `3283 ms`).
- **`esbuild.wasm` (`kwwasi`, 100-module TS bundle):** `641 ms` warm vs `883 ms` emulated ARM64 (`1.38x` faster warm; cold compile `1288 ms` amortized in `ModuleCache`).
- **`lifecycle/exporter` stays in-guest:** WASI `exporter` lost POSIX `0755` execute bits (`Permission denied` at container launch) and triggered `59,870` vsock FS RPCs (`17.7s` vs `15.1s` in-guest).
- **Heavy Next.js apps vs Cloud Build:** `8.85-9.67s` for `next build --wasi` proves Turbopack-in-Wasm is fast on a hello-world app, **not** yet on a large production Next.js repo or through a guest-to-host vsock `emnapi` bridge. Phase 1/2 must benchmark a realistic large Next.js app vs Cloud Build on the *same* repo and target Mac/Windows hardware.

---

## 6. Phased Exploration Plan & Go/No-Go Gates

### Phase 1 - Measure Core Perf, Upgrade to Latest LTS, & Harden Layer 1 (Weeks 1-2)
1. **Sponsor & packaging alignment:** Align with both a browser-based product sponsor and `gcloud` CLI packaging (component distribution, parity Position A vs B).
2. **Latest LTS + pre-compressed runtime blob reuse (no custom run images):** Upgrade prototype from Node 22 / Python 3.12 / Go 1.24 to **Node 24 LTS / Python 3.15 (or 3.14) / Go 1.27**, wire host-cached pre-compressed runtime layer reuse on standard `google-24/run`, and **measure** actual Express/Hono/Vite/FastAPI/Go build + push times.
3. **Target hardware benchmarks:** Run the exact same suite (plus a realistic medium/large Next.js app vs Cloud Build on the **same repo**) on **Apple Silicon (M3/M4)** and **Windows x64** laptops.
4. **Harden `unoci`:** Implement SHA-256 verification on manifests/layers in [oci-direct.mjs](file:///home/exedev/.gemini/antigravity-cli/scratch/unoci/cli/src/oci-direct.mjs), replace/harden `tar.rs`, and triage all 22 audit findings to closure.

*Exit gate:* Real Browser + Mac + Windows numbers on latest LTS runtimes, sponsor + `gcloud` packaging path aligned, `unoci` remediation plan signed off.

### Phase 2 - ProdSec Review & Upstream `emnapi`/WASI Bridge Spike (Weeks 3-4)
1. **Independent ProdSec review:** Hand over the full 7-component host TCB inventory (§3.1) for adversarial red-teaming.
2. **Host-side SHA-256 allowlist on `kwwasi`:** Gate `serveWasiPrograms` so untrusted guest `.wasm` bytecode can never reach host V8 JIT.
3. **Upstream `emnapi` vsock bridge spike (Layer 2 Go/No-Go):** Prototype offloading `@next/swc-wasm-wasi` (and `@rolldown/binding-wasm32-wasi`) from guest Node inside `unkernel` to a host V8 WASI worker (and compare against browser Web Worker fast lane) - measuring real speedup, bridge complexity, and tracking upstream Next.js PRs `#98987`/`#98988`.

### Phase 3 - Controlled Pilot (Weeks 5-6)
- Ship an internal pilot to the sponsoring browser product and an opt-in `gcloud` Mac/Windows cohort, tracking build latency, fallback rates, and parity diffs against Cloud Build.

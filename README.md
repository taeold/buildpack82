# buildpack82

Docker-less Google Cloud Buildpacks (`google.24` + CNCF lifecycle v0.21.30) packaged as a portable SDK, laptop CLI, and browser playground on top of `unkernel` (WebAssembly ARM64 Linux).

## Why this exists

Local container builds usually force a binary choice:

1. **Native host execution** (`npm install`, `go build`, `uv sync` directly on the developer laptop) - fast, but untrusted build scripts can read `~/.config/gcloud`, `~/.ssh`, host environment variables, or poison `.git/hooks`.
2. **Docker Desktop** - strong isolation, but heavy install, daemon lifecycle issues, and OS-specific friction.

`buildpack82` sits in the middle: it runs the real CNCF Buildpacks lifecycle (`Detect -> Analyze -> Restore -> Build -> Export`) and real `GoogleCloudPlatform/buildpacks` binaries inside a WebAssembly Linux VM (`unkernel`), producing standard OCI Image Layouts with zero Docker daemon.

## Architecture

- [`packages/core`](packages/core) (`@buildpack82/core`) - universal TypeScript SDK shared by the CLI and browser playground:
  - `Buildpack82Engine`: `detect()`, `build()`, `inspectOciInGuest()`, `startBuiltApp()`, `runSecuritySelfTest()`
  - `createSafeNetBackend()`: wraps `unkernel` `policyBackend` with unconditional SSRF/IMDS/RFC1918 blocking (`169.254.169.254`, `127.0.0.0/8`, `10/8`, `172.16/12`, `192.168/16`, `metadata.google.internal`) and TLS SNI / HTTP Host registry allowlisting with `connectByName: true`
  - `createSafeHostFs()` (`@buildpack82/core/node`): read-only 9p host source mount with realpath symlink-escape containment (`EACCES` on escape, `EROFS` on writes)
  - `pushOciLayout()`: pure-JS OCI Distribution v1.1 HTTP pusher for Google Artifact Registry (`*-docker.pkg.dev`)
- [`packages/cli`](packages/cli) (`@buildpack82/cli`) - zero-Docker laptop CLI (`init`, `detect`, `build`, `inspect`, `run`, `push`, `security-check`)
- [`apps/web`](apps/web) - **buildpack web**, a `lopack`-style browser terminal + split-pane live preview (`xterm.js` + `unkernel` + Service Worker HTTP proxy) with interactive `pack build`, `pack detect`, `pack run`, `pack inspect`, and `pack save`
- [`GoogleCloudPlatform/buildpacks` fork (`taeold/buildpacks@feat/wasm-host-bridge`)](https://github.com/taeold/buildpacks/tree/feat/wasm-host-bridge) - adds `X_GOOGLE_NEXTJS_SWC_URL` (`nextjs_swc_bridge`), `X_GOOGLE_NEXTJS_BUILD_MODE=compile`, and `X_GOOGLE_NEXTJS_TYPECHECKER=tsgo` (`nextjs_build_hooks` `NODE_OPTIONS` preload + adapter) in `google.nodejs.webnextjs` as strictly build-only layers (`build = true, launch = false`) without modifying default Cloud Build or Docker builds
- [`packages/core/src/host-exporter.ts`](packages/core/src/host-exporter.ts) - host-side CNB OCI exporter using Web Crypto SHA-256, `CompressionStream("gzip")` (or Node `zlib`), and an immutable runtime layer cache
- [`scripts/build-builder-erofs.mjs`](scripts/build-builder-erofs.mjs) - streams a slim `lz4hc`-compressed ARM64 builder image (`data/google-24-arm64.erofs`) with Go, Node.js, Python + `uv`, deduplicated CNCF lifecycle v0.21.30, and both `linux/arm64` and `linux/amd64` run-image layouts

## Quick start (CLI)

Requires Bun 1.3+ or Node 24.20+ (WebAssembly JSPI).

```bash
# Scaffold a starter app (go | nodejs | python)
bun run cli init go ./my-go-app

# Build a local linux/arm64 OCI image (zero Docker, read-only source, offline by default)
bun run cli build ./my-go-app --out ./out

# Inspect the exported OCI layout
bun run cli inspect ./out/oci

# Boot the built OCI image inside unkernel and serve on localhost:8080
bun run cli run ./out/oci --port 8080

# Cross-build a linux/amd64 Cloud Run OCI image and push directly to Artifact Registry
bun run cli build ./my-go-app --target amd64 --out ./out-cloudrun
bun run cli push ./out-cloudrun/oci us-central1-docker.pkg.dev/PROJECT/REPO/my-go-app:v1

# Run the live 4-point ProdSec containment check
bun run cli security-check ./my-go-app
```

## Quick start (Browser Demo)

```bash
bun run dev:web
```

Open `http://127.0.0.1:4173`. The browser streams `data/buildpack82-arm64.erofs` lazily over HTTP Range requests, boots `unkernel` in WebAssembly, mounts the compiled `google.nodejs.webnextjs` buildpack from `taeold/buildpacks@feat/wasm-host-bridge`, runs real Google Cloud Buildpacks via `pack build` / `pack detect` / `pack run` / `pack inspect` / `pack save`, and proxies live container responses into the split-pane `localhost:8080` preview.

## ProdSec sandbox guardrails

| Threat | Control |
| --- | --- |
| `.git/hooks` or source tampering | Host source dir mounted strictly read-only (`EROFS`) and copied into ephemeral guest `/workspace` (skipping `.git`) |
| Symlink traversal (`ln -s ~/.ssh/id_rsa`) | `createSafeHostFs` checks `lstat` + `realpath` containment on every access (`EACCES` on escape) |
| Host env / token exfiltration | Guest build receives only explicitly allowlisted `-e KEY=VAL` vars (0 host `process.env` inherited) |
| SSRF to GCE IMDS / localhost | `createSafeNetBackend` unconditionally blocks `169.254.169.254`, `127.0.0.0/8`, RFC1918, and `metadata.google.internal`; default `--net=none`, optional `--net=registries` SNI allowlist |

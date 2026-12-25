# buildpack82 - Engineering Design & Benchmark Report

See the workspace packages in `packages/core`, `packages/cli`, `apps/web`, and machine-readable benchmark output in `data/bench-results.json`.

## Summary

`buildpack82` is a dedicated local/browser GCP Buildpacks builder variant running real `google.24` buildpacks inside WebAssembly Linux (`unkernel`) with curated host-JIT WASI compilers (`kwwasi`).

- **Zero Docker daemon** across macOS, Windows, Linux, and Chrome.
- **Small Wasm TCB** verified against 4 ProdSec checks (RO `/src`, symlink containment, clean guest env, `169.254.169.254` / RFC1918 SSRF block).
- **Curated 4-group `order.toml`** (`Node/Bun`, `Node/NPM`, `Go`, `Python/uv`) dropping detect from `11.2s` to **`0.38s`**.
- **Verified across all 6 starters** (`vite`, `express`, `hono`, `fastapi`, `go` `arm64`+`amd64`, and `nextjs` 16 with live `bun install` + Turbopack).

## Measured Results (Node 24.22.3 V8, 4 vCPUs, `tail: true`)

| Starter | Detect | Build | Export | Total | OCI Size | Live HTTP |
|---|---:|---:|---:|---:|---:|:---:|
| Go (`arm64`) | 2.23s | 7.95s | 1.08s | **12.31s** | 3.5 MiB | 200 OK |
| Go (`amd64` Cloud Run) | 2.13s | 7.89s | 1.11s | **12.79s** | 3.8 MiB | x86-64 ELF |
| Hono | 1.53s | 0.56s | 13.62s | **16.98s** | 53.1 MiB | 200 OK |
| Express 5 | 1.43s | 0.55s | 13.96s | **17.12s** | 53.5 MiB | 200 OK |
| Vite 6 (CLI) | 1.56s | 9.25s | 16.39s | **28.68s** | 70.5 MiB | 200 OK |
| Vite 6 (Browser Chrome, 4-group order) | 0.64s | 11.39s | 14.76s | **28.34s** | 70.5 MiB | 200 OK |
| FastAPI + Uvicorn | 2.40s | 24.91s | 10.76s | **39.39s** | 35.0 MiB | 200 OK |
| Next.js 16 (Cold, live `bun install`) | 0.41s | 146.77s | 51.00s | **199.20s** | 236.6 MiB | Full OCI |

- 4-group `buildpack82` detect: **`385 ms`** ARM64 / **`392 ms`** WASI warm (29x faster than upstream 54-group `11.2s`).
- 100-module TS bundle (`esbuild` ARM64 vs `esbuild.wasm` `kwwasi`): **`883 ms -> 641 ms` (`1.38x` faster warm)**.
- Next biggest win: pre-baking the `51.24 MiB` `google.nodejs.runtime:node` layer into the run-image / layer cache eliminates `~14s` of re-gzipping on every Node build -> Express/Hono drop to `~3s`.

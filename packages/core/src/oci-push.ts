import type { PushOptions, PushResult } from "./types.ts";

export interface ParsedImageRef {
  registry: string;
  repository: string;
  tag: string;
  scheme: "https" | "http";
}

/**
 * Parses an OCI image reference such as:
 *   us-central1-docker.pkg.dev/my-project/apps/hello:v1
 *   http://127.0.0.1:5000/test/hello:latest
 */
export function parseImageRef(ref: string): ParsedImageRef {
  let scheme: "https" | "http" = "https";
  let rest = ref.trim();
  if (rest.startsWith("http://")) {
    scheme = "http";
    rest = rest.slice("http://".length);
  } else if (rest.startsWith("https://")) {
    rest = rest.slice("https://".length);
  }

  const slashIdx = rest.indexOf("/");
  if (slashIdx <= 0) {
    throw new Error(
      `Invalid image reference "${ref}". Expected <registry>/<repository>[:<tag>], e.g. us-central1-docker.pkg.dev/my-proj/apps/hello:latest`,
    );
  }
  const registry = rest.slice(0, slashIdx);
  const pathAndTag = rest.slice(slashIdx + 1);

  const lastColon = pathAndTag.lastIndexOf(":");
  const lastSlash = pathAndTag.lastIndexOf("/");
  let repository = pathAndTag;
  let tag = "latest";
  if (lastColon > lastSlash) {
    repository = pathAndTag.slice(0, lastColon);
    tag = pathAndTag.slice(lastColon + 1) || "latest";
  }
  if (!repository) {
    throw new Error(`Missing repository name in "${ref}"`);
  }

  return { registry, repository, tag, scheme };
}

function parseWwwAuthenticate(header: string): Record<string, string> | null {
  const m = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!m) return null;
  const out: Record<string, string> = {};
  const re = /([a-zA-Z0-9_]+)="([^"]*)"/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(m[1])) !== null) {
    out[match[1].toLowerCase()] = match[2];
  }
  return out;
}

/**
 * Pure-JS OCI Distribution v1.1 HTTP pusher compatible with Google Artifact
 * Registry (`*-docker.pkg.dev`) and any standard OCI v2 registry.
 * Works identically in Node/Bun and Browser (no Docker daemon required).
 */
export async function pushOciLayout(opts: PushOptions): Promise<PushResult> {
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  const parsed = parseImageRef(opts.targetRef);
  const baseUrl = `${parsed.scheme}://${parsed.registry}`;
  const log = (msg: string) => opts.onProgress?.(msg);

  // 1. Read local OCI layout index + manifest
  const indexBytes = await opts.readIndex();
  const indexJson = JSON.parse(new TextDecoder().decode(indexBytes));
  const entry = indexJson?.manifests?.[0];
  if (!entry?.digest) {
    throw new Error("OCI layout index.json has no manifest entry");
  }
  const manifestDigest: string = entry.digest;
  const manifestMediaType: string =
    entry.mediaType || "application/vnd.oci.image.manifest.v1+json";
  const manifestBytes = await opts.readBlob(manifestDigest);
  const manifestJson = JSON.parse(new TextDecoder().decode(manifestBytes));

  const blobDescriptors: Array<{ digest: string; size: number }> = [
    { digest: manifestJson.config.digest, size: manifestJson.config.size },
    ...(manifestJson.layers ?? []).map((l: any) => ({
      digest: String(l.digest),
      size: Number(l.size ?? 0),
    })),
  ];

  // Extract region from Artifact Registry host if present (e.g. us-central1-docker.pkg.dev)
  const regionMatch = /^([a-z0-9-]+)-docker\.pkg\.dev$/i.exec(parsed.registry);
  const deployRegion = regionMatch ? regionMatch[1] : "us-central1";
  const serviceName =
    parsed.repository.split("/").pop()?.replace(/[^a-z0-9-]/gi, "-").toLowerCase() ||
    "buildpack82-app";
  const cleanRef = `${parsed.registry}/${parsed.repository}:${parsed.tag}`;
  const deployCommand = `gcloud run deploy ${serviceName} --image ${cleanRef} --region ${deployRegion} --allow-unauthenticated`;

  if (opts.dryRun) {
    let totalBytes = 0;
    const uploadedBlobs: PushResult["uploadedBlobs"] = [];
    for (const desc of blobDescriptors) {
      const data = await opts.readBlob(desc.digest);
      totalBytes += data.byteLength;
      uploadedBlobs.push({
        digest: desc.digest,
        size: data.byteLength,
        skipped: false,
      });
      log(`[dry-run] would upload blob ${desc.digest.slice(0, 19)} (${data.byteLength} B)`);
    }
    log(`[dry-run] would PUT manifest ${parsed.repository}:${parsed.tag} (${manifestDigest.slice(0, 19)})`);
    return {
      dryRun: true,
      registry: parsed.registry,
      repository: parsed.repository,
      tag: parsed.tag,
      manifestDigest,
      manifestMediaType,
      uploadedBlobs,
      totalUploadedBytes: totalBytes,
      deployCommand,
    };
  }

  // 2. Negotiate OCI v2 Bearer token (handles Artifact Registry OAuth2 token exchange).
  let authHeader: string | undefined = opts.accessToken
    ? `Bearer ${opts.accessToken}`
    : undefined;

  async function authedFetch(
    url: string,
    init: RequestInit = {},
  ): Promise<Response> {
    const headers = new Headers(init.headers ?? {});
    if (authHeader) headers.set("Authorization", authHeader);
    let res = await fetchFn(url, { ...init, headers });

    if (res.status === 401) {
      const www = res.headers.get("www-authenticate");
      const challenge = www ? parseWwwAuthenticate(www) : null;
      if (challenge?.realm) {
        const tokenUrl = new URL(challenge.realm);
        if (challenge.service) tokenUrl.searchParams.set("service", challenge.service);
        if (challenge.scope) tokenUrl.searchParams.set("scope", challenge.scope);

        const tokenHeaders: Record<string, string> = {};
        if (opts.accessToken) {
          // Artifact Registry accepts oauth2accesstoken:<token> Basic auth at /v2/token
          const basic =
            typeof btoa === "function"
              ? btoa(`oauth2accesstoken:${opts.accessToken}`)
              : Buffer.from(`oauth2accesstoken:${opts.accessToken}`).toString("base64");
          tokenHeaders["Authorization"] = `Basic ${basic}`;
        }

        const tokenRes = await fetchFn(tokenUrl.toString(), {
          headers: tokenHeaders,
        });
        if (!tokenRes.ok) {
          throw new Error(
            `Registry token exchange failed (${tokenRes.status}): ${await tokenRes.text()}`,
          );
        }
        const tokenJson: any = await tokenRes.json();
        const tok = tokenJson.token || tokenJson.access_token;
        if (!tok) {
          throw new Error("Registry token endpoint did not return a token");
        }
        authHeader = `Bearer ${tok}`;
        headers.set("Authorization", authHeader);
        res = await fetchFn(url, { ...init, headers });
      }
    }
    return res;
  }

  // 3. Upload config + layer blobs (skipping blobs already present on the registry).
  const uploadedBlobs: PushResult["uploadedBlobs"] = [];
  let totalUploadedBytes = 0;

  for (const desc of blobDescriptors) {
    const headUrl = `${baseUrl}/v2/${parsed.repository}/blobs/${desc.digest}`;
    const headRes = await authedFetch(headUrl, { method: "HEAD" });
    if (headRes.status === 200) {
      log(`blob ${desc.digest.slice(0, 19)} already exists (skipped)`);
      uploadedBlobs.push({ digest: desc.digest, size: desc.size, skipped: true });
      continue;
    }

    const blobBytes = await opts.readBlob(desc.digest);
    log(`uploading blob ${desc.digest.slice(0, 19)} (${blobBytes.byteLength} B)...`);

    const initUrl = `${baseUrl}/v2/${parsed.repository}/blobs/uploads/`;
    const postRes = await authedFetch(initUrl, { method: "POST" });
    if (postRes.status !== 202 && postRes.status !== 201) {
      throw new Error(
        `Blob upload initiation failed (${postRes.status}): ${await postRes.text()}`,
      );
    }

    const location = postRes.headers.get("location");
    if (!location) {
      throw new Error("Registry upload initiation missing Location header");
    }
    const uploadUrl = new URL(location, baseUrl);
    uploadUrl.searchParams.set("digest", desc.digest);

    const putRes = await authedFetch(uploadUrl.toString(), {
      method: "PUT",
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(blobBytes.byteLength),
      },
      body: blobBytes,
    });
    if (putRes.status !== 201 && putRes.status !== 200) {
      throw new Error(
        `Blob upload PUT failed (${putRes.status}): ${await putRes.text()}`,
      );
    }

    totalUploadedBytes += blobBytes.byteLength;
    uploadedBlobs.push({
      digest: desc.digest,
      size: blobBytes.byteLength,
      skipped: false,
    });
  }

  // 4. Push OCI manifest
  const manifestUrl = `${baseUrl}/v2/${parsed.repository}/manifests/${parsed.tag}`;
  log(`pushing manifest ${parsed.repository}:${parsed.tag}...`);
  const manPut = await authedFetch(manifestUrl, {
    method: "PUT",
    headers: {
      "Content-Type": manifestMediaType,
    },
    body: manifestBytes,
  });
  if (manPut.status !== 201 && manPut.status !== 200) {
    throw new Error(
      `Manifest PUT failed (${manPut.status}): ${await manPut.text()}`,
    );
  }

  const remoteDigest = manPut.headers.get("docker-content-digest") || manifestDigest;
  log(`pushed ${cleanRef} (${remoteDigest})`);

  return {
    dryRun: false,
    registry: parsed.registry,
    repository: parsed.repository,
    tag: parsed.tag,
    manifestDigest: remoteDigest,
    manifestMediaType,
    uploadedBlobs,
    totalUploadedBytes,
    deployCommand,
  };
}

/**
 * The owner media routes.
 *
 * Thin by design: authentication and CSRF are the boundary's job, and the
 * upload rules are `media/upload.ts`'s. What is left here is assembling
 * collaborators and turning "not configured" into an honest answer instead of
 * a crash.
 */

import type { RouteContext } from "../core/router";
import { resolveMediaConfig } from "../media/config";
import { CloudinaryProvider } from "../media/cloudinary";
import { handleMediaUpload, type UploadDependencies } from "../media/upload";
import { MediaRepository } from "../database/mediaRepository";
import { getDatabase, isDatabaseAvailable } from "../database";
import { getRecoveryCoordinator } from "../recovery/runtime";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

type Resolution =
  | { ready: true; dependencies: UploadDependencies }
  | { ready: false; response: Response };

function mediaDependencies(): Resolution {
  const resolution = resolveMediaConfig();

  if (resolution.status !== "configured") {
    return {
      ready: false,
      response: json(503, { error: "media_not_configured" }),
    };
  }

  if (!isDatabaseAvailable()) {
    return {
      ready: false,
      response: json(503, { error: "media_storage_unavailable" }),
    };
  }

  try {
    const recovery = getRecoveryCoordinator();
    return {
      ready: true,
      dependencies: {
        config: resolution.config,
        repository: new MediaRepository(getDatabase()),
        provider: new CloudinaryProvider(resolution.config),
        protectOriginal: recovery
          ? async (input) => {
              await recovery.protectMediaOriginal(input);
            }
          : undefined,
      },
    };
  } catch {
    return {
      ready: false,
      response: json(503, { error: "media_storage_unavailable" }),
    };
  }
}

export async function mediaUploadHandler({
  request,
}: RouteContext): Promise<Response> {
  const resolved = mediaDependencies();
  if (!resolved.ready) {
    return resolved.response;
  }

  return handleMediaUpload(request, resolved.dependencies);
}

/**
 * The picker's list. Ready assets only — an `uploading`, `failed`, or
 * tombstoned asset has no business being offered for placement.
 */
export async function mediaListHandler(): Promise<Response> {
  const resolved = mediaDependencies();
  if (!resolved.ready) {
    return resolved.response;
  }

  const assets = resolved.dependencies.repository.listReady();

  return json(200, {
    assets: assets.map((asset) => ({
      id: asset.id,
      format: asset.format,
      bytes: asset.bytes,
      width: asset.width,
      height: asset.height,
      originalFilename: asset.originalFilename,
      altText: asset.altText,
      createdAt: asset.createdAt,
    })),
  });
}

/**
 * Hides an unused asset from the library.
 *
 * This does not talk to the provider. Deletion waits out quarantine elsewhere,
 * so the route can answer from SQLite alone — a checkout with no Cloudinary
 * credentials can still stop offering an image it no longer uses.
 */
export async function mediaRemoveHandler({
  params,
}: RouteContext): Promise<Response> {
  if (!isDatabaseAvailable()) {
    return json(503, { error: "media_storage_unavailable" });
  }

  const id = params.id?.trim() ?? "";
  if (id === "") {
    return json(400, { error: "invalid_request" });
  }

  const outcome = new MediaRepository(getDatabase()).tombstoneUnused(id);
  switch (outcome.status) {
    case "tombstoned":
      return json(200, { status: "tombstoned", id: outcome.asset.id });
    case "not_found":
      return json(404, { error: "media_not_found" });
    case "referenced":
      return json(409, { error: "media_referenced" });
    case "not_removable":
      return json(409, { error: "media_not_removable" });
    default: {
      const unreachable: never = outcome;
      return unreachable;
    }
  }
}

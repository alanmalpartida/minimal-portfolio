/**
 * Removal of Media assets that nothing still names.
 *
 * Tombstone is immediate and local: the asset leaves the picker and stays at
 * the provider, so a retained revision can keep rendering it. Deletion waits
 * out a quarantine, checks references again — drafts, the current publication,
 * and every retained revision — and only then asks the provider to destroy
 * the asset by its immutable id. A parsed delivery URL is never the thing
 * that gets deleted.
 */

import type { MediaAsset, MediaRepository } from "../database/mediaRepository";
import type { MediaProvider } from "./cloudinary";

/** Thirty days. Long enough that a restore still finds the original. */
export const MEDIA_QUARANTINE_MS = 30 * 24 * 60 * 60 * 1000;

export interface RetirementReport {
  deleted: number;
  retained: number;
  failed: number;
}

export async function retireUnreferencedMedia(
  repository: MediaRepository,
  provider: MediaProvider,
  now: Date = new Date()
): Promise<RetirementReport> {
  const cutoff = new Date(now.getTime() - MEDIA_QUARANTINE_MS).toISOString();
  const report: RetirementReport = { deleted: 0, retained: 0, failed: 0 };

  for (const candidate of repository.listQuarantined(cutoff)) {
    const claim = repository.claimForRetirement(candidate.id);
    switch (claim.status) {
      case "skipped":
        break;
      case "referenced":
        report.retained += 1;
        break;
      case "claimed": {
        const removed = await destroyClaim(
          claim.asset,
          repository,
          provider,
          now
        );
        if (removed) report.deleted += 1;
        else report.failed += 1;
        break;
      }
      default: {
        const unreachable: never = claim;
        throw new Error(
          `Unexpected retirement claim: ${JSON.stringify(unreachable)}`
        );
      }
    }
  }

  return report;
}

/**
 * Destroys one claimed asset, or puts the claim back if the provider declines.
 *
 * An asset that never received a provider id has nothing to destroy. The row
 * is still marked deleted so the public ID stays reserved and the sweep does
 * not retry it.
 */
async function destroyClaim(
  asset: MediaAsset,
  repository: MediaRepository,
  provider: MediaProvider,
  now: Date
): Promise<boolean> {
  if (asset.providerAssetId === null) {
    repository.finishRetirement(asset.id, now);
    return true;
  }

  let destroyed = false;
  try {
    destroyed = await provider.destroy(
      asset.providerPublicId,
      asset.providerAssetId
    );
  } catch {
    destroyed = false;
  }

  if (!destroyed) {
    repository.releaseRetirement(asset.id);
    return false;
  }

  repository.finishRetirement(asset.id, now);
  return true;
}

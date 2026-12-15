/**
 * Storage for media assets.
 *
 * The shape here follows from one rule: the application's record must be
 * written *before* the provider is contacted, and completed only after the
 * provider's answer has been validated. That ordering is what makes an
 * interrupted upload recoverable. If the process dies between the two, what
 * remains is an `uploading` row with a public ID nobody else will ever be
 * given — which is exactly enough information to ask the provider what
 * happened and either finish the job or mark it failed.
 *
 * The reverse ordering (upload first, record afterwards) cannot be recovered
 * from at all: a crash leaves an asset at the provider that the application has
 * no name for, and no way to find.
 */

import { Repository } from "./repository";
import { timestamp } from "../auth/tokens";
import type { AllowedFormat } from "../media/config";
import { textReferencesAsset, type ReferenceScope } from "../media/references";

export type MediaStatus =
  | "uploading"
  | "ready"
  | "tombstoned"
  | "delete_pending"
  | "deleted"
  | "failed";

export interface MediaAsset {
  id: string;
  provider: "cloudinary";
  providerAssetId: string | null;
  providerPublicId: string;
  providerVersion: string | null;
  format: AllowedFormat | null;
  bytes: number | null;
  width: number | null;
  height: number | null;
  status: MediaStatus;
  originalFilename: string | null;
  altText: string | null;
  digest: string | null;
  createdAt: string;
}

/** What the provider must have told us before an asset can be `ready`. */
export interface ProviderMetadata {
  providerAssetId: string;
  providerVersion: string;
  format: AllowedFormat;
  bytes: number;
  width: number;
  height: number;
}

interface MediaRow {
  id: string;
  provider: "cloudinary";
  provider_asset_id: string | null;
  provider_public_id: string;
  provider_version: string | null;
  format: AllowedFormat | null;
  bytes: number | null;
  width: number | null;
  height: number | null;
  status: MediaStatus;
  original_filename: string | null;
  alt_text: string | null;
  digest: string | null;
  created_at: string;
}

function toAsset(row: MediaRow): MediaAsset {
  return {
    id: row.id,
    provider: row.provider,
    providerAssetId: row.provider_asset_id,
    providerPublicId: row.provider_public_id,
    providerVersion: row.provider_version,
    format: row.format,
    bytes: row.bytes,
    width: row.width,
    height: row.height,
    status: row.status,
    originalFilename: row.original_filename,
    altText: row.alt_text,
    digest: row.digest,
    createdAt: row.created_at,
  };
}

export class MediaRepository extends Repository {
  /**
   * Claims a local id and a provider public ID before anything is uploaded.
   *
   * The public ID is derived from the local id rather than the filename.
   * Filenames collide, leak information, and are chosen by the uploader; a
   * UUID does none of those things. Because it is deterministic, an upload
   * whose response was lost can be reconciled by asking the provider about this
   * exact public ID.
   */
  beginUpload(
    input: {
      id: string;
      providerPublicId: string;
      originalFilename?: string | null;
      digest?: string | null;
    },
    now: Date = new Date()
  ): MediaAsset {
    const row = this.database
      .query(
        `INSERT INTO media_assets (
           id, provider, provider_public_id, status,
           original_filename, digest, created_at
         ) VALUES (?, 'cloudinary', ?, 'uploading', ?, ?, ?)
         RETURNING *`
      )
      .get(
        input.id,
        input.providerPublicId,
        input.originalFilename ?? null,
        input.digest ?? null,
        timestamp(now)
      ) as MediaRow;

    return toAsset(row);
  }

  /**
   * Records validated provider metadata and marks the asset usable.
   *
   * Only an `uploading` row can be finalized, so a replayed or duplicated
   * finalize cannot revive a failed asset or silently rewrite a ready one's
   * provider identity.
   */
  finalizeUpload(id: string, metadata: ProviderMetadata): MediaAsset | null {
    return this.transaction(() => {
      const row = this.database
        .query(
          `UPDATE media_assets
              SET provider_asset_id = ?,
                  provider_version = ?,
                  format = ?,
                  bytes = ?,
                  width = ?,
                  height = ?,
                  status = 'ready'
            WHERE id = ? AND status = 'uploading'
          RETURNING *`
        )
        .get(
          metadata.providerAssetId,
          metadata.providerVersion,
          metadata.format,
          metadata.bytes,
          metadata.width,
          metadata.height,
          id
        ) as MediaRow | null;

      return row ? toAsset(row) : null;
    });
  }

  /**
   * Abandons an upload.
   *
   * The row is kept rather than deleted. It holds the public ID that may or may
   * not exist at the provider, which is the only thread back to an orphan if
   * one was created.
   */
  markFailed(id: string): void {
    this.database
      .query(
        `UPDATE media_assets
            SET status = 'failed'
          WHERE id = ? AND status = 'uploading'`
      )
      .run(id);
  }

  /**
   * Puts a failed row back into `uploading` so a retry can finish it.
   *
   * Only safe because of how the caller derives identity. The importer's public
   * IDs are a pure function of the image's content hash, so a row that failed
   * can only ever be retried with byte-identical content — the retry cannot
   * rebind a public ID to a different image, which is the thing migration 3's
   * "never reuse a public ID" rule exists to prevent.
   *
   * The digest is therefore required and checked rather than taken on trust: it
   * is the evidence that this is a retry rather than a reuse. A row with no
   * digest (the legacy-adoption path stores none) can never be reclaimed.
   */
  reclaimFailed(id: string, digest: string): MediaAsset | null {
    const row = this.database
      .query(
        `UPDATE media_assets
            SET status = 'uploading'
          WHERE id = ? AND status = 'failed' AND digest IS NOT NULL AND digest = ?
        RETURNING *`
      )
      .get(id, digest) as MediaRow | null;

    return row ? toAsset(row) : null;
  }

  findById(id: string): MediaAsset | null {
    const row = this.database
      .query("SELECT * FROM media_assets WHERE id = ?")
      .get(id) as MediaRow | null;

    return row ? toAsset(row) : null;
  }

  findByPublicId(providerPublicId: string): MediaAsset | null {
    const row = this.database
      .query("SELECT * FROM media_assets WHERE provider_public_id = ?")
      .get(providerPublicId) as MediaRow | null;

    return row ? toAsset(row) : null;
  }

  /**
   * Finds a usable asset holding exactly these bytes.
   *
   * `ready` only, and that is the whole point. A `failed` or `uploading` row
   * with the same digest describes an attempt, not an asset — returning one
   * would hand the caller a record whose provider side may not exist, and the
   * renderer would build a URL for an image that was never stored.
   *
   * Oldest first, so that if two rows somehow tie, the answer is the one every
   * earlier caller already got rather than whichever the planner sorted last.
   */
  findReadyByDigest(digest: string): MediaAsset | null {
    const row = this.database
      .query(
        `SELECT * FROM media_assets
          WHERE digest = ? AND status = 'ready'
          ORDER BY created_at ASC, id ASC
          LIMIT 1`
      )
      .get(digest) as MediaRow | null;

    return row ? toAsset(row) : null;
  }

  listReady(limit = 100): MediaAsset[] {
    const rows = this.database
      .query(
        `SELECT * FROM media_assets
          WHERE status = 'ready'
          ORDER BY created_at DESC
          LIMIT ?`
      )
      .all(limit) as MediaRow[];

    return rows.map(toAsset);
  }

  /**
   * Hides an unused asset from the library without deleting it.
   *
   * Current drafts and the current publication block the change: those are
   * what an owner is looking at, and removing the image out from under them
   * is a different operation from hiding one nothing current uses. Older
   * revisions may still name it. They keep rendering, because this does not
   * talk to the provider.
   *
   * The reference check and the status change are one transaction so a draft
   * saved in between cannot be missed.
   */
  tombstoneUnused(id: string, now: Date = new Date()): TombstoneOutcome {
    return this.transaction(() => {
      const existing = this.findById(id);
      if (!existing) return { status: "not_found" };
      if (existing.status !== "ready") return { status: "not_removable" };
      if (this.isReferenced(id, "placement")) return { status: "referenced" };

      const row = this.database
        .query(
          `UPDATE media_assets
              SET status = 'tombstoned',
                  tombstoned_at = ?
            WHERE id = ? AND status = 'ready'
          RETURNING *`
        )
        .get(timestamp(now), id) as MediaRow | null;

      return row
        ? { status: "tombstoned", asset: toAsset(row) }
        : { status: "not_removable" };
    });
  }

  /**
   * Assets whose quarantine has elapsed, plus any deletion already claimed.
   *
   * `delete_pending` is included at any age. It means a previous attempt
   * decided the asset was unused and then stopped before the provider
   * answered, and waiting another thirty days would only widen that window.
   */
  listQuarantined(cutoff: string): MediaAsset[] {
    const rows = this.database
      .query(
        `SELECT * FROM media_assets
          WHERE status = 'delete_pending'
             OR (status = 'tombstoned'
                 AND tombstoned_at IS NOT NULL
                 AND tombstoned_at <= ?)
             OR (status = 'failed' AND created_at <= ?)
          ORDER BY created_at ASC, id ASC`
      )
      .all(cutoff, cutoff) as MediaRow[];

    return rows.map(toAsset);
  }

  /**
   * Claims an unreferenced asset for provider deletion.
   *
   * Retained drafts and every published revision count. A hit releases a
   * previous claim instead of deleting, which is what makes a crash between
   * the claim and the provider call recoverable.
   */
  claimForRetirement(id: string): RetirementClaim {
    return this.transaction(() => {
      const existing = this.findById(id);
      if (
        !existing ||
        (existing.status !== "tombstoned" &&
          existing.status !== "failed" &&
          existing.status !== "delete_pending")
      ) {
        return { status: "skipped" };
      }

      if (this.isReferenced(id, "retained")) {
        if (existing.status === "delete_pending") this.releaseRetirement(id);
        return { status: "referenced" };
      }

      if (existing.status === "delete_pending") {
        return { status: "claimed", asset: existing };
      }

      const row = this.database
        .query(
          `UPDATE media_assets
              SET status = 'delete_pending'
            WHERE id = ? AND status IN ('tombstoned', 'failed')
          RETURNING *`
        )
        .get(id) as MediaRow | null;

      return row
        ? { status: "claimed", asset: toAsset(row) }
        : { status: "skipped" };
    });
  }

  /** Puts a claimed asset back where it was after the provider refused. */
  releaseRetirement(id: string): void {
    this.database
      .query(
        `UPDATE media_assets
            SET status = CASE
                  WHEN tombstoned_at IS NOT NULL THEN 'tombstoned'
                  ELSE 'failed'
                END
          WHERE id = ? AND status = 'delete_pending'`
      )
      .run(id);
  }

  /**
   * Records that the provider no longer has the asset.
   *
   * The row stays. Its public ID is unique for the life of the database, and
   * deleting the row would let a later upload reuse an ID that might still be
   * cached at the CDN or named by a snapshot this release does not see.
   */
  finishRetirement(id: string, now: Date = new Date()): void {
    this.database
      .query(
        `UPDATE media_assets
            SET status = 'deleted',
                deleted_at = ?
          WHERE id = ? AND status = 'delete_pending'`
      )
      .run(timestamp(now), id);
  }

  isReferenced(id: string, scope: ReferenceScope): boolean {
    return this.storedTexts(scope).some((text) =>
      textReferencesAsset(text, id)
    );
  }

  private storedTexts(scope: ReferenceScope): string[] {
    const drafts = this.database
      .query(
        scope === "placement"
          ? `SELECT data AS text FROM content_items WHERE deleted_at IS NULL`
          : `SELECT data AS text FROM content_items`
      )
      .all() as Array<{ text: string }>;

    const revisions = this.database
      .query(
        scope === "placement"
          ? `SELECT revision.snapshot AS text
               FROM content_items item
               JOIN published_revisions revision
                 ON revision.id = item.current_published_revision_id`
          : `SELECT snapshot AS text FROM published_revisions`
      )
      .all() as Array<{ text: string }>;

    return [...drafts, ...revisions].map((row) => row.text);
  }
}

export type TombstoneOutcome =
  | { status: "tombstoned"; asset: MediaAsset }
  | { status: "not_found" }
  | { status: "not_removable" }
  | { status: "referenced" };

export type RetirementClaim =
  | { status: "claimed"; asset: MediaAsset }
  | { status: "referenced" }
  | { status: "skipped" };

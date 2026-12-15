/**
 * Removing an image from the library, and deleting it only after quarantine.
 *
 * The provider is a stub. What is being proved is the decision: a current
 * placement blocks the tombstone, a retained revision blocks the delete, and
 * the provider is asked for an asset id rather than a URL — and only once the
 * asset has been unused for thirty days.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../database/connection";
import { runMigrations } from "../database/migrator";
import { MediaRepository } from "../database/mediaRepository";
import { CONTENT_SCHEMA_VERSION } from "../content/schema";
import type { LookupOutcome, MediaProvider, UploadOutcome } from "./cloudinary";
import { MEDIA_QUARANTINE_MS, retireUnreferencedMedia } from "./removal";

const DAY = new Date("2026-01-01T00:00:00.000Z");

class StubProvider implements MediaProvider {
  readonly destroyed: string[] = [];
  destroySucceeds = true;

  async upload(): Promise<UploadOutcome> {
    return { status: "rejected", reason: "provider_response_shape" };
  }

  async lookup(): Promise<LookupOutcome> {
    return { status: "missing" };
  }

  async destroy(publicId: string, expectedAssetId: string): Promise<boolean> {
    this.destroyed.push(`${publicId}|${expectedAssetId}`);
    return this.destroySucceeds;
  }
}

const temporaryDirectories: string[] = [];

function migratedDatabase(): Database {
  const directory = mkdtempSync(join(tmpdir(), "media-removal-"));
  temporaryDirectories.push(directory);
  const database = openDatabase(join(directory, "content.sqlite"));
  runMigrations(database);
  return database;
}

afterEach(() => {
  while (temporaryDirectories.length > 0) {
    rmSync(temporaryDirectories.pop()!, { recursive: true, force: true });
  }
});

function readyAsset(
  repository: MediaRepository,
  id: string,
  when: Date = DAY
): void {
  repository.beginUpload(
    {
      id,
      providerPublicId: `portfolio/${id}`,
      originalFilename: "photo.png",
    },
    when
  );
  const finalized = repository.finalizeUpload(id, {
    providerAssetId: `asset-${id}`,
    providerVersion: "1700000000",
    format: "png",
    bytes: 32,
    width: 8,
    height: 8,
  });
  if (!finalized) throw new Error("fixture upload did not finalize");
}

function insertHome(database: Database, data: unknown): void {
  database
    .query(
      `INSERT INTO content_items (
         id, type, slug, schema_version, data,
         display_order, published_at, origin, created_at, updated_at
       ) VALUES ('home-fixture', 'home', NULL, ?, ?, NULL, NULL, 'owner', ?, ?)`
    )
    .run(
      CONTENT_SCHEMA_VERSION,
      JSON.stringify(data),
      DAY.toISOString(),
      DAY.toISOString()
    );
}

function insertRevision(
  database: Database,
  revisionId: string,
  revisionNumber: number,
  data: unknown,
  current: boolean
): void {
  database
    .query(
      `INSERT INTO published_revisions (
         id, content_id, revision_number, schema_version, snapshot, source,
         published_at, checksum
       ) VALUES (?, 'home-fixture', ?, ?, ?, 'publish', ?, 'fixture')`
    )
    .run(
      revisionId,
      revisionNumber,
      CONTENT_SCHEMA_VERSION,
      JSON.stringify({
        id: "home-fixture",
        type: "home",
        slug: null,
        schemaVersion: CONTENT_SCHEMA_VERSION,
        data,
        displayOrder: null,
        publishedAt: null,
      }),
      DAY.toISOString()
    );

  if (current) {
    database
      .query(
        `UPDATE content_items
            SET current_published_revision_id = ?
          WHERE id = 'home-fixture'`
      )
      .run(revisionId);
  }
}

describe("removing an image from the library", () => {
  test("quarantine lasts thirty days", () => {
    expect(MEDIA_QUARANTINE_MS).toBe(30 * 24 * 60 * 60 * 1000);
  });

  test("tombstones an image nothing current uses, and does not call the provider", async () => {
    const database = migratedDatabase();
    const repository = new MediaRepository(database);
    const provider = new StubProvider();
    readyAsset(repository, "portrait");

    const outcome = repository.tombstoneUnused("portrait", DAY);

    expect(outcome.status).toBe("tombstoned");
    expect(repository.findById("portrait")?.status).toBe("tombstoned");
    const report = await retireUnreferencedMedia(repository, provider, DAY);
    expect(report).toEqual({ deleted: 0, retained: 0, failed: 0 });
    expect(provider.destroyed).toEqual([]);
  });

  test("refuses an image the current draft still places", () => {
    const database = migratedDatabase();
    const repository = new MediaRepository(database);
    readyAsset(repository, "portrait");
    insertHome(database, {
      portrait: { mediaAssetId: "portrait", alt: "Ada" },
    });

    expect(repository.tombstoneUnused("portrait", DAY)).toEqual({
      status: "referenced",
    });
    expect(repository.findById("portrait")?.status).toBe("ready");
  });

  test("refuses an image the current publication still places", () => {
    const database = migratedDatabase();
    const repository = new MediaRepository(database);
    readyAsset(repository, "portrait");
    insertHome(database, { portrait: null });
    insertRevision(
      database,
      "revision-current",
      1,
      { portrait: { mediaAssetId: "portrait", alt: "Ada" } },
      true
    );

    expect(repository.tombstoneUnused("portrait", DAY).status).toBe(
      "referenced"
    );
    expect(repository.findById("portrait")?.status).toBe("ready");
  });

  test("allows a tombstone when only an older revision still names the image", () => {
    const database = migratedDatabase();
    const repository = new MediaRepository(database);
    readyAsset(repository, "portrait");
    insertHome(database, { portrait: null });
    insertRevision(
      database,
      "revision-old",
      1,
      { portrait: { mediaAssetId: "portrait", alt: "Ada" } },
      false
    );
    insertRevision(database, "revision-current", 2, { portrait: null }, true);

    expect(repository.tombstoneUnused("portrait", DAY).status).toBe(
      "tombstoned"
    );
  });

  test("refuses a missing asset and one that is not ready", () => {
    const database = migratedDatabase();
    const repository = new MediaRepository(database);
    repository.beginUpload(
      { id: "uploading", providerPublicId: "portfolio/uploading" },
      DAY
    );

    expect(repository.tombstoneUnused("missing", DAY)).toEqual({
      status: "not_found",
    });
    expect(repository.tombstoneUnused("uploading", DAY)).toEqual({
      status: "not_removable",
    });
    expect(repository.findById("uploading")?.status).toBe("uploading");
  });
});

describe("deleting an image after quarantine", () => {
  test("destroys an unreferenced asset by provider id once thirty days have passed", async () => {
    const database = migratedDatabase();
    const repository = new MediaRepository(database);
    const provider = new StubProvider();
    readyAsset(repository, "portrait", DAY);
    repository.tombstoneUnused("portrait", DAY);

    const tooSoon = new Date(DAY.getTime() + MEDIA_QUARANTINE_MS - 1);
    expect(
      await retireUnreferencedMedia(repository, provider, tooSoon)
    ).toEqual({ deleted: 0, retained: 0, failed: 0 });
    expect(provider.destroyed).toEqual([]);
    expect(repository.findById("portrait")?.status).toBe("tombstoned");

    const due = new Date(DAY.getTime() + MEDIA_QUARANTINE_MS);
    expect(await retireUnreferencedMedia(repository, provider, due)).toEqual({
      deleted: 1,
      retained: 0,
      failed: 0,
    });
    expect(provider.destroyed).toEqual(["portfolio/portrait|asset-portrait"]);
    expect(provider.destroyed[0]).not.toContain("http");
    expect(repository.findById("portrait")?.status).toBe("deleted");
    expect(repository.findByPublicId("portfolio/portrait")?.id).toBe(
      "portrait"
    );

    provider.destroyed.length = 0;
    expect(await retireUnreferencedMedia(repository, provider, due)).toEqual({
      deleted: 0,
      retained: 0,
      failed: 0,
    });
    expect(provider.destroyed).toEqual([]);
  });

  test("keeps an asset an older revision still names", async () => {
    const database = migratedDatabase();
    const repository = new MediaRepository(database);
    const provider = new StubProvider();
    readyAsset(repository, "portrait", DAY);
    insertHome(database, {
      bioMarkdown: "A paragraph with no image.",
    });
    insertRevision(
      database,
      "revision-old",
      1,
      { bioMarkdown: "![desk](media:portrait)" },
      false
    );
    insertRevision(
      database,
      "revision-current",
      2,
      { bioMarkdown: "A paragraph with no image." },
      true
    );
    repository.tombstoneUnused("portrait", DAY);

    const due = new Date(DAY.getTime() + MEDIA_QUARANTINE_MS);
    expect(await retireUnreferencedMedia(repository, provider, due)).toEqual({
      deleted: 0,
      retained: 1,
      failed: 0,
    });
    expect(provider.destroyed).toEqual([]);
    expect(repository.findById("portrait")?.status).toBe("tombstoned");
  });

  test("puts the asset back when the provider refuses, then retries the same claim", async () => {
    const database = migratedDatabase();
    const repository = new MediaRepository(database);
    const provider = new StubProvider();
    provider.destroySucceeds = false;
    readyAsset(repository, "portrait", DAY);
    repository.tombstoneUnused("portrait", DAY);
    const due = new Date(DAY.getTime() + MEDIA_QUARANTINE_MS);

    expect(await retireUnreferencedMedia(repository, provider, due)).toEqual({
      deleted: 0,
      retained: 0,
      failed: 1,
    });
    expect(repository.findById("portrait")?.status).toBe("tombstoned");

    provider.destroySucceeds = true;
    expect(await retireUnreferencedMedia(repository, provider, due)).toEqual({
      deleted: 1,
      retained: 0,
      failed: 0,
    });
    expect(provider.destroyed).toEqual([
      "portfolio/portrait|asset-portrait",
      "portfolio/portrait|asset-portrait",
    ]);
    expect(repository.findById("portrait")?.status).toBe("deleted");
  });

  test("finishes a claim that was interrupted before the provider answered", async () => {
    const database = migratedDatabase();
    const repository = new MediaRepository(database);
    const provider = new StubProvider();
    readyAsset(repository, "portrait", DAY);
    repository.tombstoneUnused("portrait", DAY);
    expect(repository.claimForRetirement("portrait").status).toBe("claimed");

    expect(await retireUnreferencedMedia(repository, provider, DAY)).toEqual({
      deleted: 1,
      retained: 0,
      failed: 0,
    });
    expect(provider.destroyed).toEqual(["portfolio/portrait|asset-portrait"]);
  });

  test("releases a claim when a draft starts naming the asset again", async () => {
    const database = migratedDatabase();
    const repository = new MediaRepository(database);
    const provider = new StubProvider();
    readyAsset(repository, "portrait", DAY);
    repository.tombstoneUnused("portrait", DAY);
    repository.claimForRetirement("portrait");
    insertHome(database, {
      portrait: { mediaAssetId: "portrait", alt: "Ada" },
    });

    expect(await retireUnreferencedMedia(repository, provider, DAY)).toEqual({
      deleted: 0,
      retained: 1,
      failed: 0,
    });
    expect(provider.destroyed).toEqual([]);
    expect(repository.findById("portrait")?.status).toBe("tombstoned");
  });

  test("retires a failed upload that never reached the provider without calling it", async () => {
    const database = migratedDatabase();
    const repository = new MediaRepository(database);
    const provider = new StubProvider();
    repository.beginUpload(
      { id: "failed", providerPublicId: "portfolio/failed" },
      DAY
    );
    repository.markFailed("failed");

    const due = new Date(DAY.getTime() + MEDIA_QUARANTINE_MS);
    expect(await retireUnreferencedMedia(repository, provider, due)).toEqual({
      deleted: 1,
      retained: 0,
      failed: 0,
    });
    expect(provider.destroyed).toEqual([]);
    expect(repository.findById("failed")?.status).toBe("deleted");
    expect(repository.findByPublicId("portfolio/failed")?.status).toBe(
      "deleted"
    );
  });

  test("leaves a recent failure and an in-progress upload alone", async () => {
    const database = migratedDatabase();
    const repository = new MediaRepository(database);
    const provider = new StubProvider();
    repository.beginUpload(
      { id: "recent-failure", providerPublicId: "portfolio/recent-failure" },
      DAY
    );
    repository.markFailed("recent-failure");
    repository.beginUpload(
      { id: "still-uploading", providerPublicId: "portfolio/still-uploading" },
      DAY
    );

    const tooSoon = new Date(DAY.getTime() + MEDIA_QUARANTINE_MS - 1);
    expect(
      await retireUnreferencedMedia(repository, provider, tooSoon)
    ).toEqual({ deleted: 0, retained: 0, failed: 0 });
    expect(repository.findById("recent-failure")?.status).toBe("failed");
    expect(repository.findById("still-uploading")?.status).toBe("uploading");
    expect(provider.destroyed).toEqual([]);
  });
});

/**
 * Whether stored content still names a Media asset.
 *
 * Drafts and published snapshots are JSON, and a Markdown body names an image
 * as `media:<id>` rather than as a field. Walking every historical schema with
 * the current parser would miss a reference the moment a snapshot predates
 * that parser, and a missed reference is how an image that is still on a page
 * gets deleted.
 *
 * A false positive keeps the asset. That is the safe direction.
 */

export type ReferenceScope = "placement" | "retained";

export function textReferencesAsset(text: string, id: string): boolean {
  if (id === "") return false;

  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (new RegExp(`"mediaAssetId"\\s*:\\s*"${escaped}"`, "u").test(text)) {
    return true;
  }

  return new RegExp(`media:\\s*${escaped}(?![0-9A-Za-z-])`, "u").test(text);
}

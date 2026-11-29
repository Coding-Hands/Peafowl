/**
 * The product's release stage, shown as a badge in the title bar, on the
 * welcome screen and next to the version in Settings. Set to `null` for
 * 1.0 to remove the badge everywhere.
 *
 * This is deliberately separate from the version number: releases use
 * plain versions (0.1.0, 0.2.0) so the in-app updater, which ignores
 * GitHub pre-releases, keeps delivering them (docs/releasing.md).
 */
export const RELEASE_STAGE: "alpha" | "beta" | null = "beta";

/** "Beta", "Alpha", or null when there's no stage to show. */
export function releaseStageLabel(stage: typeof RELEASE_STAGE = RELEASE_STAGE): string | null {
  return stage ? stage[0].toUpperCase() + stage.slice(1) : null;
}

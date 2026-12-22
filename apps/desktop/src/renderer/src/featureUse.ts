import type { FeatureId } from "@coilcoil/runtime-protocol/feature-catalog";

/**
 * Count one deliberate use of a feature.
 *
 * Call it where a person's action is handled, never from an effect, a poll or
 * a restore: what opens by itself is not use. Counting can fail in any way it
 * likes without the action it sits in noticing.
 */
export function countFeature(feature: FeatureId): void {
  try {
    window.coilcoil.recordFeatureUse(feature);
  } catch {
    // Previews and test pages have no recorder.
  }
}

import type { EventBus } from "@earendil-works/pi-coding-agent";
import type { RuntimeEvent } from "@coilcoil/runtime-protocol";
import { isFeatureId } from "@coilcoil/runtime-protocol/feature-catalog";
import { FEATURE_USE_REPORTER_REQUEST, type FeatureUseReporterRequest } from "@coilcoil/workflow/extensions/feature-usage.ts";
import { isRecord } from "./runtime-utils.js";

/** Pass on what the AI used, by catalog id only; the desktop process decides whether to keep it. */
export function installFeatureUsage(eventBus: EventBus, emit: (event: RuntimeEvent) => void): void {
  const report = (feature: string): void => { if (isFeatureId(feature)) emit({ type: "feature_used", feature }); };
  eventBus.on(FEATURE_USE_REPORTER_REQUEST, (value) => {
    if (isRecord(value)) (value as FeatureUseReporterRequest).report = report;
  });
}

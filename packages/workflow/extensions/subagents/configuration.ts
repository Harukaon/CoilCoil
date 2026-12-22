import { channel } from "node:diagnostics_channel";

// The settings UI and a running conversation can use different runtimes in
// the same process. Only send invalidations, never credentials or model data.
export const subagentSettingsChanged = channel("coilcoil:subagents:settings-changed:v1");

/** Ask the owning runtime to apply the same provider filters as its model picker. */
export const SUBAGENT_VISIBILITY_REQUEST = "coilcoil:subagents:model-visibility:v1";
export interface SubagentVisibilityRequest {
  visible?: (provider: string, modelId: string) => boolean;
  error?: string;
}

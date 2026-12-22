import type { FeatureId } from "@coilcoil/runtime-protocol/feature-catalog";

export type SettingsSection = "models" | "subagents" | "mcp" | "skills" | "shortcuts" | "remote" | "storage" | "computer" | "appearance";

/** A new settings page does not compile until it is in the feature catalog. */
export const SETTINGS_FEATURES: Record<SettingsSection, FeatureId> = {
  models: "settings.models",
  subagents: "settings.subagents",
  mcp: "settings.mcp",
  skills: "settings.skills",
  shortcuts: "settings.shortcuts",
  remote: "settings.remote",
  storage: "settings.storage",
  computer: "settings.computer",
  appearance: "settings.appearance",
};

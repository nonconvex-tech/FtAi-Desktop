/**
 * 功能的远程开关（契约见 feature-availability.service.ts）：Rust 宿主协议的 `tsPlugins.availability`（宿主侧
 * apps/rust-host/crates/plugin-host/src/availability.rs）。只做 IO。
 */
import type { FeatureAvailabilityService } from "@/services/feature-availability.service";
import type { FeatureAvailability } from "@/types/host/feature-availability";
import { rustWatch } from "./rust-client";

export const featureAvailabilityServiceRust: FeatureAvailabilityService = {
  watch: (onSnapshot) => rustWatch<Record<string, FeatureAvailability>>("tsPlugins.availability", null, onSnapshot),
};

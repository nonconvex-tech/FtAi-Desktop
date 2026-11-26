/**
 * 功能的远程开关：受管控的一方功能行能不能用、受众是不是只有内部用户，由服务端按账号、版本与平台算好，宿主拉取并照它停用或
 * 启用整行（宿主侧见 crates/plugin-host 的 availability.rs，产品约束见 docs/features/feature-availability.md）。界面只读。
 */
import type { FeatureAvailability } from "@/types/host/feature-availability";

export type { FeatureAvailability };

export interface FeatureAvailabilityService {
  /** 常驻订阅：连上时先给一份（受管控的行，按包名），之后每次变化给一份；返回停止订阅。 */
  watch(onSnapshot: (features: Readonly<Record<string, FeatureAvailability>>) => void): () => void;
}

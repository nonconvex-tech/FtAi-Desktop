import { useStore } from "zustand";
import type { ManagedModelAccountQuota } from "@ftai/plugin-sdk-internal/app";
import { useManagedModelExtension } from "@/lib/managed-provider-registry";
import { useApplication } from "./useApplication";

/** 接管当前登录主体额度的托管模型通道；没有扩展、扩展没有声明或不适用这个主体时为 null，账户页用应用自己的额度。 */
export function useManagedAccountQuota(): ManagedModelAccountQuota | null {
  const account = useStore(useApplication().identity, (state) => state.account),
    extension = useManagedModelExtension();
  if (!account?.user || !extension?.accountQuota) return null;
  return extension.isApplicable({ signedIn: true, internal: !!account.internal }) ? extension.accountQuota : null;
}

/**
 * Rust 版账号服务：登录态由 Rust 宿主的核心插件 ftai-account 保管（令牌在凭据服务里），经 `ftaiAccount.watch` 推给界面。
 * 推来的会话不含令牌：以登录身份发的请求都由宿主发出。
 */
import { accountSnapshot, type AccountSnapshot, type AuthService } from "@/services/auth.service";
import { getEffectiveLocale } from "@/i18n";
import { ftaiAccount } from "./account.rust";

let latest: AccountSnapshot | undefined;
const handlers = new Set<(snapshot: AccountSnapshot) => void>();
let watching = false;

/** 第一个订阅者到来时开始常驻订阅；宿主重启后由连接层重订，先推一份当前状态。 */
function watch(): void {
  if (watching) return;
  watching = true;
  ftaiAccount.watch((state) => {
    latest = accountSnapshot(state);
    for (const handler of handlers) handler(latest);
  });
}

export const authServiceRust: AuthService = {
  onAccountChanged(handler) {
    handlers.add(handler);
    watch();
    if (latest !== undefined) handler(latest);
    return () => { handlers.delete(handler); };
  },

  startSignIn: (theme) => ftaiAccount.startSignIn(getEffectiveLocale(), theme),
  cancelSignIn: (id) => ftaiAccount.cancelSignIn(id),
  switchCompany: ({ companyId }) => ftaiAccount.switchCompany(companyId),
  updateSignature: (signature) => ftaiAccount.updateSignature(signature),
  logout: () => ftaiAccount.signOut(),
};

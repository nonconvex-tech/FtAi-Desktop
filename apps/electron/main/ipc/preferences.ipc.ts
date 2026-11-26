import { preferencesIpc } from "@shared/ipc/preferences";
import { PreferencesStore } from "../preferences/preferences-store.js";
import { handle } from "./handle";

let defaultPreferencesStore: PreferencesStore | null = null;

export function getPreferencesStore(): PreferencesStore {
  if (!defaultPreferencesStore) {
    defaultPreferencesStore = new PreferencesStore();
  }
  return defaultPreferencesStore;
}

/** 偏好 key 会直接成为 preferences.json 的字段名，必须是字符串。 */
function requireKey(key: unknown): string {
  if (typeof key !== "string") throw new Error("preference_key_required");
  return key;
}

export function registerPreferencesIpc(customStore?: PreferencesStore): void {
  const store = customStore || getPreferencesStore();

  handle(preferencesIpc.get, ({ key, fallback }) => store.get(requireKey(key), fallback));

  handle(preferencesIpc.set, ({ key, value, requireCommit }) => {
    store.set(requireKey(key), value, requireCommit === true);
    return true;
  });

  handle(preferencesIpc.remove, ({ key }) => {
    store.remove(requireKey(key));
    return true;
  });

  handle(preferencesIpc.keys, () => store.keys());
}

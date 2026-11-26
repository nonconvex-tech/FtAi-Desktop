import { contextBridge } from "electron";

contextBridge.exposeInMainWorld("electronAPI", {
  e2eHostMarker: () => "host-electron-exposed",
});

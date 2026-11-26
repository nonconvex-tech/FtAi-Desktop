// 用 Electron（Chromium）把 SVG 渲染成透明底的正方形 PNG，供 build.sh 生成图标：electron render.cjs <svg> <png> <边长>
// 强制设备缩放 1：在 Retina 屏上截出来的才是给定的像素数。
const { app, BrowserWindow } = require("electron");
const fs = require("node:fs");
app.commandLine.appendSwitch("force-device-scale-factor", "1");
app.disableHardwareAcceleration();
const [svgPath, outPath, sizeArg] = process.argv.slice(-3);
const size = Number(sizeArg);
app.whenReady().then(async () => {
  const svg = fs.readFileSync(svgPath, "utf8");
  const html = `<!doctype html><html><body style="margin:0;background:transparent;overflow:hidden">
    <div style="width:${size}px;height:${size}px">${svg.replace("<svg ", `<svg width="${size}" height="${size}" `)}</div></body></html>`;
  const win = new BrowserWindow({ width: size, height: size, show: false, frame: false, transparent: true,
    backgroundColor: "#00000000", webPreferences: { offscreen: true } });
  await win.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(html));
  await new Promise((r) => setTimeout(r, 300));
  const image = await win.webContents.capturePage({ x: 0, y: 0, width: size, height: size });
  fs.writeFileSync(outPath, image.toPNG());
  app.quit();
});

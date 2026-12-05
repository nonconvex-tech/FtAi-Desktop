import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"
import { dedupe } from "../.storybook/dedupe"

// 展板：与 Storybook 共用组件与样式的独立页面，构建成相对路径的静态文件，可以直接发布或本地打开
export default defineConfig({
  root: import.meta.dirname,
  base: "./",
  plugins: [react(), tailwindcss()],
  resolve: { dedupe },
  server: { port: 6107, strictPort: true },
  build: { outDir: "../dist/board", emptyOutDir: true },
})

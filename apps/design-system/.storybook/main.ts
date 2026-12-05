import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineMain } from "@storybook/react-vite/node"
import { mergeConfig } from "vite"
import { dedupe } from "./dedupe"

export default defineMain({
  framework: "@storybook/react-vite",
  stories: ["../src/**/*.mdx", "../src/**/*.stories.@(ts|tsx)"],
  addons: ["@storybook/addon-docs", "@storybook/addon-a11y", "@storybook/addon-themes"],
  core: { disableTelemetry: true },
  viteFinal: (config) => mergeConfig(config, { plugins: [react(), tailwindcss()], resolve: { dedupe } }),
})

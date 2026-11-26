import { defineClientConfig } from '@ftai/plugin-sdk/vite'
import { mergeConfig, type ConfigEnv } from 'vite'
import { reactDomEventsPlugin } from './react-dom-events.ts'

const preset = defineClientConfig(import.meta.dirname)
export default (env: ConfigEnv) => mergeConfig(preset(env), {
  plugins: [reactDomEventsPlugin(import.meta.dirname)],
})

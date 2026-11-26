export type ThemePreference = 'auto' | 'light' | 'dark'

export function normalizeTheme(value: unknown): ThemePreference {
  return value === 'light' || value === 'dark' ? value : 'auto'
}

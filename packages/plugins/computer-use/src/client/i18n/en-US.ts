import type { ComputerUseMessages } from './zh-CN.ts'

const enUS = {
  title: 'Computer use',
  description: 'Let the model read and operate apps on this computer. Whether it asks first depends on the permission settings of the conversation; it asks by default, and never asks for apps in Always allowed apps.',
  loading: 'Reading permission status…',
  permissions: {
    title: 'System permissions',
    description: 'Actions that need a missing permission are unavailable.',
    status: {
      granted: 'Granted',
      denied: 'Not granted',
      unknown: 'Unknown',
    },
    request: 'Grant',
    retry: 'Retry',
    refresh: 'Refresh permission status',
    refreshed: 'Permission status refreshed',
    accessibility: {
      name: 'Accessibility',
      description: 'Needed to read window contents and click buttons.',
    },
    screenRecording: {
      name: 'Screen recording',
      description: 'Needed to view window contents.',
    },
    inputMonitoring: {
      name: 'Input monitoring',
      description: 'Needed to tell when you are using the keyboard or mouse and step aside.',
    },
  },
  windowsNote: {
    title: 'System permissions',
    description: 'Ready to use in your Windows desktop session without extra privacy switches. Windows running as administrator cannot be controlled due to system security restrictions.',
    status: 'Ready',
  },
  cursor: {
    title: 'Show the control cursor on screen',
    description: 'While controlling an app, show a dot on the controlled window where it is acting. The cursor in Picture in Picture is not affected.',
    loadFailed: "Couldn't read this setting. It is shown as on for now.",
    saveFailed: "Couldn't save this setting. Try again.",
  },
  apps: {
    title: 'Always allowed apps',
    description: 'Actions in these apps are no longer asked one by one.',
    empty: 'No always-allowed apps yet. An app appears here after you choose Always allow when the model asks.',
    remove: 'Remove',
    removeConfirmTitle: 'Remove “{name}”?',
    removeConfirmDescription: 'After removing it, the model will ask for your consent again the next time it operates this app.',
    cancel: 'Cancel',
    confirmRemove: 'Remove',
  },
  errors: {
    internal: 'Could not read the permission status. Please try again.',
    loadApps: 'Could not read always-allowed apps. Please try again.',
    permissionDenied: 'The permission was not granted. Turn it on manually in System Settings.',
  },
  sessionGrants: {
    title: 'Computer use',
    revoke: 'Revoke “{name}” for this conversation',
    revokeFailed: "Couldn't revoke. Try again later.",
  },
  tray: {
    title: 'Computer use',
    empty: 'No active sessions',
    stop: 'Stop using {apps}',
    stopMore: 'Stop using {apps} and {more} more',
  },
} satisfies ComputerUseMessages

export default enUS

import type { TerminalMessages } from './zh-CN.ts'

const enUS = {
  label: 'Terminal',
  newTerminal: 'New terminal',
  exitedBadge: 'Exited',
  inputLabel: 'Terminal input',
  tooMuchOutput: 'Too much output to announce. Navigate to the rows manually to read it',
  exited: 'Terminal exited with code {code}',
  errors: {
    startFailed: 'Could not start the terminal',
    inputTooLarge: 'The pasted text is too large and was not sent to the terminal',
    terminalLimit: 'This chat has reached its terminal limit. Close terminals you no longer need',
    connectionLost: 'The terminal disconnected. Close it and open a new one',
  },
  search: {
    label: 'Find in terminal',
    placeholder: 'Find',
    count: '{active}/{total}',
    overLimit: '{total}+',
    noResults: 'No results',
    previous: 'Previous match',
    next: 'Next match',
    caseSensitive: 'Match case',
    regex: 'Use regular expression',
    close: 'Close find',
  },
  contextMenu: {
    copy: 'Copy',
    paste: 'Paste',
    selectAll: 'Select All',
    clear: 'Clear',
    find: 'Find',
  },
} satisfies TerminalMessages

export default enUS

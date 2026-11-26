import { describe, expect, it } from 'vitest';
import { parseCommand } from '@/lib/command';

describe('Windows shell 展示串', () => {
  it.each([
    '"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -Command \'Get-Item 不存在.txt\'',
    'powershell.exe -NoProfile -Command "Get-Item 不存在.txt"',
    'pwsh -c Get-Item 不存在.txt',
  ])('识别引号、空格路径、exe 后缀与 -Command：%s', raw => {
    expect(parseCommand(raw)).toMatchObject({ command: 'Get-Item 不存在.txt', unwrapped: true });
  });
  it('不把脚本文件或编码命令误认成正文，保留 POSIX 行为', () => {
    expect(parseCommand('pwsh -File test.ps1').unwrapped).toBe(false);
    expect(parseCommand('pwsh -EncodedCommand abc').unwrapped).toBe(false);
    expect(parseCommand("/bin/zsh -lc 'printf hello'")).toEqual({ command: 'printf hello', shell: 'zsh', unwrapped: true });
  });
});

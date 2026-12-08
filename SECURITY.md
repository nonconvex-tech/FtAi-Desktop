# Security Policy

## Supported Versions

Security fixes are released for the latest minor version of FtAi Desktop (FtAi-开源金融终端). Please make sure you are running the latest release before reporting an issue.

| Version | Supported |
| --- | --- |
| Latest release | Yes |
| Older releases | No |

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub issues, discussions, or pull requests.**

Instead, please report them privately using one of the following channels:

1. **GitHub Security Advisories** (preferred): use the **"Report a vulnerability"** button on the repository's **Security** tab.
2. **Email**: send your report to the FtAi Desktop security team at <security@ftai.chat>.

Please include as much of the following information as possible so we can reproduce and assess the issue quickly:

- Affected component (Electron main/preload, Rust host, renderer, plugin SDK, or browser extension)
- Application version and operating system / architecture
- Step-by-step reproduction instructions or a minimal proof of concept
- Potential impact and any suggested mitigation

## Response Process

- We aim to acknowledge receipt of your report within **3 business days**.
- We will keep you informed as we investigate, develop a fix, and coordinate disclosure.
- Once a fix is released, we will publish a security advisory and credit the reporter (unless you prefer to remain anonymous).

## Scope Notes

- Third-party plugins, user-installed MCP servers, and user-installed skills run outside the core maintenance scope; please report vulnerabilities in those packages to their respective maintainers.
- Local sandbox escapes, privilege escalations, credential/token leaks, IPC boundary bypasses, and remote-control authorization flaws in the core application are explicitly in scope.

---

# 安全策略

## 支持的版本

我们仅为 **FtAi-开源金融终端**（FtAi Desktop）的最新次版本提供安全修复。提交报告前请确认你运行的是最新版本。

## 报告安全漏洞

**请勿通过公开的 GitHub Issue、Discussion 或 Pull Request 披露安全漏洞。**

请优先通过仓库 **Security** 标签页的 **Report a vulnerability**（GitHub Security Advisories）私密提交，或发邮件到 <security@ftai.chat> 联系 FtAi Desktop 安全团队。

提交时请尽量附带：受影响模块、版本号与操作系统信息、可复现步骤或最小 PoC，以及潜在影响评估。我们通常会在 **3 个工作日内** 确认收到报告，并与你协同推进修复和披露。

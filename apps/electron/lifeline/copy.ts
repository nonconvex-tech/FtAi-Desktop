/**
 * 生命线页的文案。这时应用的界面与它的国际化都可能不在，所以自带一份，不用应用的消息表。
 * 只写确定的事实与此刻能做的事：不猜原因，不让用户去用系统工具。
 */
import type { LifelineFeedbackFailure, LifelineUpdateFailure } from "@shared/ipc/lifeline";

export interface LifelineCopy {
  starting: { title: string; body: string };
  waiting: { title: string; body: string };
  busy: { title: string; body: string };
  occupied: { title: string; body: (installation: string) => string };
  restarting: { title: string; body: string };
  engineFailed: { title: string; body: string };
  outdated: { title: string; body: string };
  safeMode: { title: string; body: string; chosen: string };
  pageFailed: { title: string; body: string };
  /** `engineStarting`：后台服务此刻也不在运行。 */
  pageCrashed: { title: string; body: string; engineStarting: string };
  unresponsive: { title: string; body: string };
  tools: { title: string };
  retry: string;
  takeOver: string;
  quit: string;
  reopen: string;
  reload: string;
  keepWaiting: string;
  openTools: string;
  back: string;
  enter: string;
  startNormally: string;
  startSafely: string;
  detail: string;
  minimize: string;
  maximize: string;
  restore: string;
  close: string;
  update: {
    label: string;
    current: (version: string) => string;
    checking: string;
    latest: (version: string) => string;
    available: (version: string) => string;
    downloading: (percent: number) => string;
    ready: (version: string) => string;
    installing: string;
    failures: Record<LifelineUpdateFailure, string>;
    check: string;
    download: string;
    install: string;
  };
  /** 「更新与反馈」里的一行：正常启动时、已经是安全模式时各怎么说。 */
  safeModeRow: { label: string; body: string; active: string };
  diagnostics: { label: string; body: string; exporting: string; export: string };
  feedback: {
    title: string;
    body: string;
    open: string;
    content: string;
    placeholder: string;
    email: string;
    diagnostics: string;
    preview: string;
    included: string;
    send: string;
    sending: string;
    cancel: string;
    save: string;
    sent: string;
    reference: (reference: string) => string;
    failures: Record<Exclude<LifelineFeedbackFailure["reason"], "tooMany">, string> & { tooMany: (wait: string) => string };
  };
}

export const COPY: Record<"zh-CN" | "en-US", LifelineCopy> = {
  "zh-CN": {
    starting: { title: "正在启动", body: "启动时间比平时长，请稍候。" },
    waiting: { title: "正在等待后台服务退出", body: "之前的后台服务正在收尾，退出后会自动继续，最多等一分半钟。" },
    busy: { title: "之前的后台服务还没有退出", body: "它仍在使用这台电脑上的对话数据，退出之后 FtAi 才能启动。" },
    occupied: {
      title: "另一份 FtAi 正在使用这台电脑上的数据",
      body: (installation) => `${installation} 正在运行。改用现在打开的这一份，那一份会在进行中的对话结束后退出。`,
    },
    restarting: { title: "后台服务意外退出", body: "正在重新启动，已完成的对话不受影响。" },
    engineFailed: { title: "后台服务无法启动", body: "多次尝试都没有成功。可以检查新版本，或把问题反馈给我们。" },
    outdated: { title: "FtAi 已换成另一个版本", body: "重新打开后继续使用。" },
    safeMode: { title: "已用安全模式启动", body: "FtAi 连续两次没能正常启动，这次只启用了基本功能。对话和设置都在。以下功能暂时停用：", chosen: "按你的选择只启用了基本功能。对话和设置都在。以下功能暂时停用：" },
    pageFailed: { title: "界面加载失败", body: "后台服务仍在运行，进行中的对话不受影响。" },
    pageCrashed: { title: "界面意外关闭", body: "后台服务仍在运行，进行中的对话不受影响。", engineStarting: "后台服务正在启动，已完成的对话不受影响。" },
    unresponsive: { title: "界面没有响应", body: "可以继续等待。重新加载会丢失还没有保存的输入和文件改动，进行中的对话不受影响。" },
    tools: { title: "更新与反馈" },
    retry: "重试",
    takeOver: "改用这一份",
    quit: "退出",
    reopen: "重新打开",
    reload: "重新加载",
    keepWaiting: "继续等待",
    openTools: "更新与反馈",
    back: "返回",
    enter: "进入 FtAi",
    startNormally: "恢复正常启动",
    startSafely: "以安全模式重启",
    detail: "技术细节",
    minimize: "最小化",
    maximize: "最大化",
    restore: "还原",
    close: "关闭",
    update: {
      label: "软件更新",
      current: (version) => `当前版本 ${version}`,
      checking: "正在检查更新…",
      latest: (version) => `当前版本 ${version} 已是最新版本`,
      available: (version) => `新版本 ${version} 可以下载`,
      downloading: (percent) => `正在下载，${percent}%`,
      ready: (version) => `新版本 ${version} 已下载，重启后生效`,
      installing: "正在安装，FtAi 会自动重新打开",
      failures: {
        offline: "更新没有完成，没有连上更新服务器。请检查网络后重试",
        tls: "更新没有完成，无法确认更新服务器的身份，当前网络可能替换了安全证书",
        server: "更新没有完成，更新服务器出了问题。请稍后重试",
        diskFull: "更新没有完成，磁盘空间不足。清理出空间后重试",
        storage: "更新没有完成，更新文件没能写入磁盘。请重试",
        untrusted: "更新没有完成，下载的安装包没有通过安全校验，没有安装。请重试",
        unknown: "更新没有完成。请重试，或把问题反馈给我们",
      },
      check: "检查更新",
      download: "下载",
      install: "重启并安装",
    },
    safeModeRow: { label: "安全模式", body: "停用插件和扩展功能后重新启动，对话和设置都在。", active: "正在使用安全模式，插件和扩展功能已停用。" },
    diagnostics: {
      label: "诊断日志",
      body: "最近三天的运行日志，保存为文件，不会自动发送。",
      exporting: "正在导出…",
      export: "导出",
    },
    feedback: {
      title: "问题反馈",
      body: "把遇到的问题发给我们，不需要登录。",
      open: "写反馈",
      content: "遇到了什么问题",
      placeholder: "当时在做什么，出现了什么现象",
      email: "联系邮箱（选填）",
      diagnostics: "附上最近三天的诊断日志",
      preview: "查看内容",
      included: "应用版本、系统和当前状态会一起发送，不包含对话。",
      send: "发送",
      sending: "正在发送…",
      cancel: "取消",
      save: "存成文件",
      sent: "反馈已发出",
      reference: (reference) => `反馈编号 ${reference}。`,
      failures: {
        offline: "没有连上服务器，反馈没有发出。可以重试，或先存成文件。",
        failed: "没能确认反馈已经发出。可以重试，或先存成文件。",
        closed: "目前不接收未登录的反馈。可以先存成文件。",
        content: "这段内容没有通过检查，修改后可以再发。",
        email: "联系邮箱的格式不正确。",
        tooMany: (wait) => `发送次数已到上限，${wait}后可以再发，或先存成文件。`,
      },
    },
  },
  "en-US": {
    starting: { title: "Starting", body: "This is taking longer than usual." },
    waiting: { title: "Waiting for the background service to exit", body: "The previous background service is wrapping up. FtAi continues when it exits, in up to a minute and a half." },
    busy: { title: "The previous background service is still running", body: "It is using the conversation data on this computer. FtAi can start once it exits." },
    occupied: {
      title: "Another copy of FtAi is using the data on this computer",
      body: (installation) => `${installation} is running. If you switch to the copy you just opened, the other one exits once its running conversations finish.`,
    },
    restarting: { title: "The background service stopped unexpectedly", body: "It is restarting. Finished conversations are not affected." },
    engineFailed: { title: "The background service could not start", body: "Several attempts failed. Check for a new version, or send us feedback about the problem." },
    outdated: { title: "FtAi was replaced with another version", body: "Reopen it to continue." },
    safeMode: { title: "Started in safe mode", body: "FtAi failed to start twice in a row, so only the basics are on this time. Your conversations and settings are intact. These features are off for now:", chosen: "Only the basics are on, as you chose. Your conversations and settings are intact. These features are off for now:" },
    pageFailed: { title: "The interface failed to load", body: "The background service is still running. Conversations in progress are not affected." },
    pageCrashed: { title: "The interface closed unexpectedly", body: "The background service is still running. Conversations in progress are not affected.", engineStarting: "The background service is starting. Finished conversations are not affected." },
    unresponsive: { title: "The interface is not responding", body: "You can keep waiting. Reloading discards unsaved input and file changes. Conversations in progress are not affected." },
    tools: { title: "Updates and feedback" },
    retry: "Retry",
    takeOver: "Switch to this copy",
    quit: "Quit",
    reopen: "Reopen",
    reload: "Reload",
    keepWaiting: "Keep waiting",
    openTools: "Updates and feedback",
    back: "Back",
    enter: "Open FtAi",
    startNormally: "Start normally",
    startSafely: "Restart in safe mode",
    detail: "Technical details",
    minimize: "Minimize",
    maximize: "Maximize",
    restore: "Restore",
    close: "Close",
    update: {
      label: "Software update",
      current: (version) => `Current version ${version}`,
      checking: "Checking for updates…",
      latest: (version) => `Version ${version} is the latest`,
      available: (version) => `Version ${version} is available`,
      downloading: (percent) => `Downloading, ${percent}%`,
      ready: (version) => `Version ${version} is downloaded and takes effect after a restart`,
      installing: "Installing. FtAi reopens automatically",
      failures: {
        offline: "The update did not finish because the update server could not be reached. Check your connection and try again",
        tls: "The update did not finish because the update server's identity could not be verified. Your network may be replacing security certificates",
        server: "The update did not finish because of a problem on the update server. Try again later",
        diskFull: "The update did not finish because the disk is full. Free up some space and try again",
        storage: "The update did not finish because its files could not be written to disk. Try again",
        untrusted: "The downloaded installer did not pass the security check, so it was not installed. Try again",
        unknown: "The update did not finish. Try again, or send us feedback about the problem",
      },
      check: "Check for updates",
      download: "Download",
      install: "Restart and install",
    },
    safeModeRow: { label: "Safe mode", body: "Restart with plugins and extra features off. Your conversations and settings stay.", active: "Safe mode is on. Plugins and extra features are off." },
    diagnostics: {
      label: "Diagnostic logs",
      body: "Logs from the last three days, saved to a file. Nothing is sent automatically.",
      exporting: "Exporting…",
      export: "Export",
    },
    feedback: {
      title: "Feedback",
      body: "Tell us about a problem. No sign-in needed.",
      open: "Write feedback",
      content: "What went wrong",
      placeholder: "What you were doing and what happened",
      email: "Contact email (optional)",
      diagnostics: "Attach diagnostic logs from the last three days",
      preview: "View contents",
      included: "The app version, system and current status are sent along. Conversations are not.",
      send: "Send",
      sending: "Sending…",
      cancel: "Cancel",
      save: "Save to a file",
      sent: "Feedback sent",
      reference: (reference) => `Feedback number ${reference}.`,
      failures: {
        offline: "The server could not be reached, so the feedback was not sent. Retry, or save it to a file.",
        failed: "We could not confirm that the feedback was sent. Retry, or save it to a file.",
        closed: "Feedback without signing in is not accepted right now. You can save it to a file.",
        content: "This text did not pass our checks. Edit it and send it again.",
        email: "The contact email is not a valid address.",
        tooMany: (wait) => `The sending limit has been reached. Try again in ${wait}, or save it to a file.`,
      },
    },
  },
};

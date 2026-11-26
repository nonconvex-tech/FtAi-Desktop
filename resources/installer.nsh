; electron-builder 自动收进 NSIS 安装器的钩子（directories.buildResources 下的 installer.nsh）。
;
; Rust 宿主是后台服务，应用退出后还在跑，攥着安装目录里的文件。装（包括自动更新）
; 与卸载之前先请它退出：`--stop` 等宿主跑完在跑的轮次（最多 60 秒）、退出完才返回（最多 90 秒）。之后照默认的检查关掉安装目录
; 里还在跑的进程（停不掉的宿主、别的数据目录的宿主都由它强制结束，被打断的轮次下次打开时按崩溃补记）。
;
; - 只在旧版本带安装说明 ftai-rust-host.json 时调用：安装说明与后台服务同一版引入，更早的宿主不认 `--stop`，会照常起一个宿主。
; - 数据目录由宿主按环境自己算（FTAI_HOST_HOME，没有时是用户目录下的默认目录），与应用拉起它时相同。

!macro ftaiStopRustHost
  ${If} ${FileExists} "$INSTDIR\resources\binaries\ftai-rust-host.json"
    Push $0
    nsExec::Exec '"$INSTDIR\resources\binaries\ftai-rust-host.exe" --stop'
    Pop $0
    Pop $0
  ${EndIf}
!macroend

; 安装器的 .onInit：$INSTDIR 已是现有安装的位置，排在默认的检查（安装段开头）之前
!macro customInit
  !insertmacro ftaiStopRustHost
!macroend

; 卸载器的 un.onInit：交互卸载时排在默认的检查（卸载段开头）之前；静默卸载（如装更新时卸旧版本）的检查更早，这时宿主已由安装器停掉
!macro customUnInit
  !insertmacro ftaiStopRustHost
!macroend

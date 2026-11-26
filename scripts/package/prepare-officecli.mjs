// prepare:officecli 的平台分发入口：Windows 走 prepare-officecli.ps1，macOS 走 prepare-officecli.sh。
import { runPlatformScript } from "../lib/run-platform-script.mjs";

runPlatformScript("package/prepare-officecli");

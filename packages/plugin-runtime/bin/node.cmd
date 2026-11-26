@echo off
rem Shim for pnpm lifecycle scripts; see the ftai-plugin-packages crate of the Rust host. ASCII only: cmd.exe reads batch files in the OEM code page.
set ELECTRON_RUN_AS_NODE=1
"%FTAI_NODE_EXECUTABLE%" --expose-internals %*

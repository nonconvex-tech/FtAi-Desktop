//! 操作系统网络变化监听：捕获网卡切换、重连、路由/DNS/代理变化等系统级 network change 事件。
//!
//! - macOS：基于 `SCDynamicStore` 监听全局 IPv4/IPv6/DNS/Proxies 键，仅在当前存在活动主路由（IPv4 或 IPv6）时上报，
//!   避免断网瞬间白白消耗重试机会。
//! - Windows：基于 IP Helper API（`NotifyIpInterfaceChange` + `NotifyRouteChange2`），仅在路由表存在非回环默认路由时上报。
//! - Linux：基于 `AF_NETLINK`（`NETLINK_ROUTE`）监听地址、路由与链路变更，经管道 fd 支持优雅退出。
//! - 防抖（[`debounce_events`]）：系统网络切换时往往在数百毫秒内连发多条变更，合并为稳定后的一次通知，留出 DNS 与路由收敛窗口。

use std::time::Duration;

use tokio::sync::mpsc;

/// 系统网络变化防抖窗口：合并切换 Wi-Fi / VPN 时的突发事件，并等待 DNS/路由稳定。
pub const DEFAULT_DEBOUNCE: Duration = Duration::from_secs(2);

/// 系统网络监听句柄；被释放时停止后台监听线程或注销系统回调。
pub struct WatcherGuard {
    stop: Option<Box<dyn FnOnce() + Send>>,
}

impl WatcherGuard {
    fn noop() -> Self {
        Self { stop: None }
    }

    fn new(stop: impl FnOnce() + Send + 'static) -> Self {
        Self {
            stop: Some(Box::new(stop)),
        }
    }
}

impl Drop for WatcherGuard {
    fn drop(&mut self) {
        if let Some(stop) = self.stop.take() {
            stop();
        }
    }
}

/// 启动当前平台的操作系统网络变化监听，返回原始事件接收端与生命周期守卫。
/// 监听初始化失败时记录告警并返回静默守卫，不影响宿主正常启动。
pub fn start_watcher() -> (mpsc::UnboundedReceiver<()>, WatcherGuard) {
    let (tx, rx) = mpsc::unbounded_channel();
    let guard = platform::start(tx);
    (rx, guard)
}

/// 将原始网络变化信号做尾部防抖：最后一次信号之后静默满 `debounce` 才触发一次 `on_change`；
/// 发送端关闭后退出循环，不泄漏异步任务。
pub async fn debounce_events<F, Fut>(
    mut raw: mpsc::UnboundedReceiver<()>,
    debounce: Duration,
    mut on_change: F,
) where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = ()>,
{
    while raw.recv().await.is_some() {
        let timer = tokio::time::sleep(debounce);
        tokio::pin!(timer);
        loop {
            tokio::select! {
                next = raw.recv() => match next {
                    Some(()) => {
                        // 收到新的突发变更，重置防抖窗口等待网络真正稳定。
                        timer.as_mut().reset(tokio::time::Instant::now() + debounce);
                    }
                    None => return,
                },
                () = &mut timer => {
                    on_change().await;
                    break;
                }
            }
        }
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use std::sync::mpsc as std_mpsc;

    use core_foundation::array::CFArray;
    use core_foundation::runloop::{CFRunLoop, kCFRunLoopCommonModes};
    use core_foundation::string::CFString;
    use system_configuration::dynamic_store::{
        SCDynamicStore, SCDynamicStoreBuilder, SCDynamicStoreCallBackContext,
    };
    use tokio::sync::mpsc;

    use super::WatcherGuard;

    const WATCHED_KEYS: &[&str] = &[
        "State:/Network/Global/IPv4",
        "State:/Network/Global/IPv6",
        "State:/Network/Global/DNS",
        "State:/Network/Global/Proxies",
    ];

    /// 判断 macOS 当前是否存在有效的全局 IPv4 或 IPv6 主路由，避免完全断网时触发无效重试。
    fn has_active_global_network(store: &SCDynamicStore) -> bool {
        store.get("State:/Network/Global/IPv4").is_some()
            || store.get("State:/Network/Global/IPv6").is_some()
    }

    fn on_store_changed(
        store: SCDynamicStore,
        changed_keys: CFArray<CFString>,
        tx: &mut mpsc::UnboundedSender<()>,
    ) {
        if changed_keys.is_empty() || !has_active_global_network(&store) {
            return;
        }
        let _ = tx.send(());
    }

    pub(super) fn start(tx: mpsc::UnboundedSender<()>) -> WatcherGuard {
        let (ready_tx, ready_rx) = std_mpsc::sync_channel::<Option<CFRunLoop>>(1);
        let handle = std::thread::Builder::new()
            .name("ftai-network-change".into())
            .spawn(move || {
                let context = SCDynamicStoreCallBackContext {
                    callout: on_store_changed,
                    info: tx,
                };
                let Some(store) = SCDynamicStoreBuilder::new("ftai-network-change")
                    .callback_context(context)
                    .build()
                else {
                    tracing::warn!("ftai-network: failed to create SCDynamicStore");
                    let _ = ready_tx.send(None);
                    return;
                };
                let keys: CFArray<CFString> = CFArray::from_CFTypes(
                    &WATCHED_KEYS
                        .iter()
                        .map(|k| CFString::new(k))
                        .collect::<Vec<_>>(),
                );
                let patterns: CFArray<CFString> = CFArray::from_CFTypes(&[]);
                if !store.set_notification_keys(&keys, &patterns) {
                    tracing::warn!("ftai-network: failed to set SCDynamicStore notification keys");
                    let _ = ready_tx.send(None);
                    return;
                }
                let Some(source) = store.create_run_loop_source() else {
                    tracing::warn!("ftai-network: failed to create SCDynamicStore run loop source");
                    let _ = ready_tx.send(None);
                    return;
                };
                let run_loop = CFRunLoop::get_current();
                unsafe {
                    run_loop.add_source(&source, kCFRunLoopCommonModes);
                }
                let _ = ready_tx.send(Some(run_loop));
                CFRunLoop::run_current();
            });
        let Ok(thread) = handle else {
            tracing::warn!("ftai-network: failed to spawn macOS network change thread");
            return WatcherGuard::noop();
        };
        let Ok(Some(run_loop)) = ready_rx.recv() else {
            let _ = thread.join();
            return WatcherGuard::noop();
        };
        WatcherGuard::new(move || {
            run_loop.stop();
            let _ = thread.join();
        })
    }
}

#[cfg(target_os = "windows")]
mod platform {
    use std::ffi::c_void;
    use std::ptr;

    use tokio::sync::mpsc;
    use windows_sys::Win32::Foundation::{HANDLE, NO_ERROR};
    use windows_sys::Win32::NetworkManagement::IpHelper::{
        CancelMibChangeNotify2, FreeMibTable, GetIpForwardTable2, MIB_IPFORWARD_ROW2,
        MIB_IPFORWARD_TABLE2, MIB_IPINTERFACE_ROW, MIB_NOTIFICATION_TYPE, MibInitialNotification,
        NotifyIpInterfaceChange, NotifyRouteChange2,
    };
    use windows_sys::Win32::Networking::WinSock::AF_UNSPEC;

    use super::WatcherGuard;

    /// 通过 `GetIpForwardTable2` 检查是否存在非回环默认路由（前缀长度为 0），避免无网络时浪费重试。
    fn has_default_route() -> bool {
        unsafe {
            let mut table: *mut MIB_IPFORWARD_TABLE2 = ptr::null_mut();
            if GetIpForwardTable2(AF_UNSPEC, &mut table) != NO_ERROR || table.is_null() {
                return false;
            }
            let count = (*table).NumEntries as usize;
            let rows = std::slice::from_raw_parts((*table).Table.as_ptr(), count);
            let active = rows
                .iter()
                .any(|row| row.DestinationPrefix.PrefixLength == 0 && !row.Loopback);
            FreeMibTable(table as *const c_void);
            active
        }
    }

    unsafe extern "system" fn on_interface_change(
        caller_context: *const c_void,
        _row: *const MIB_IPINTERFACE_ROW,
        notification_type: MIB_NOTIFICATION_TYPE,
    ) {
        if notification_type == MibInitialNotification || caller_context.is_null() {
            return;
        }
        if has_default_route() {
            let tx = unsafe { &*(caller_context as *const mpsc::UnboundedSender<()>) };
            let _ = tx.send(());
        }
    }

    unsafe extern "system" fn on_route_change(
        caller_context: *const c_void,
        _row: *const MIB_IPFORWARD_ROW2,
        notification_type: MIB_NOTIFICATION_TYPE,
    ) {
        if notification_type == MibInitialNotification || caller_context.is_null() {
            return;
        }
        if has_default_route() {
            let tx = unsafe { &*(caller_context as *const mpsc::UnboundedSender<()>) };
            let _ = tx.send(());
        }
    }

    /// 跨线程传递已注销前的 Windows 通知句柄与堆上下文指针（`CancelMibChangeNotify2` 保证回调结束后再释放上下文）。
    struct WindowsHandles {
        iface: HANDLE,
        route: HANDLE,
        context: *mut mpsc::UnboundedSender<()>,
    }

    unsafe impl Send for WindowsHandles {}

    impl Drop for WindowsHandles {
        fn drop(&mut self) {
            unsafe {
                // 先注销两个回调并等待在途回调退出，再回收 caller_context，防止悬垂指针。
                if !self.iface.is_null() {
                    CancelMibChangeNotify2(self.iface);
                }
                if !self.route.is_null() {
                    CancelMibChangeNotify2(self.route);
                }
                drop(Box::from_raw(self.context));
            }
        }
    }

    pub(super) fn start(tx: mpsc::UnboundedSender<()>) -> WatcherGuard {
        let context = Box::into_raw(Box::new(tx));
        let mut iface: HANDLE = ptr::null_mut();
        let mut route: HANDLE = ptr::null_mut();
        unsafe {
            let iface_status = NotifyIpInterfaceChange(
                AF_UNSPEC,
                Some(on_interface_change),
                context as *const c_void,
                false,
                &mut iface,
            );
            if iface_status != NO_ERROR {
                tracing::warn!(
                    status = iface_status,
                    "ftai-network: NotifyIpInterfaceChange failed"
                );
                iface = ptr::null_mut();
            }
            let route_status = NotifyRouteChange2(
                AF_UNSPEC,
                Some(on_route_change),
                context as *const c_void,
                false,
                &mut route,
            );
            if route_status != NO_ERROR {
                tracing::warn!(
                    status = route_status,
                    "ftai-network: NotifyRouteChange2 failed"
                );
                route = ptr::null_mut();
            }
            if iface.is_null() && route.is_null() {
                drop(Box::from_raw(context));
                return WatcherGuard::noop();
            }
        }
        let handles = WindowsHandles {
            iface,
            route,
            context,
        };
        // 显式按值捕获整个 WindowsHandles（避免 Rust 2021+ 按字段捕获非 Send 的裸指针），退出时经 Drop 注销并释放。
        WatcherGuard::new(move || drop(handles))
    }
}

#[cfg(target_os = "linux")]
mod platform {
    use std::mem;
    use std::os::unix::io::RawFd;

    use tokio::sync::mpsc;

    use super::WatcherGuard;

    fn close_fd(fd: RawFd) {
        if fd >= 0 {
            unsafe {
                libc::close(fd);
            }
        }
    }

    pub(super) fn start(tx: mpsc::UnboundedSender<()>) -> WatcherGuard {
        let sock = unsafe {
            libc::socket(
                libc::AF_NETLINK,
                libc::SOCK_RAW | libc::SOCK_NONBLOCK | libc::SOCK_CLOEXEC,
                libc::NETLINK_ROUTE,
            )
        };
        if sock < 0 {
            tracing::warn!("ftai-network: failed to open netlink route socket");
            return WatcherGuard::noop();
        }
        let mut addr: libc::sockaddr_nl = unsafe { mem::zeroed() };
        addr.nl_family = libc::AF_NETLINK as libc::sa_family_t;
        addr.nl_groups = (libc::RTMGRP_IPV4_IFADDR
            | libc::RTMGRP_IPV6_IFADDR
            | libc::RTMGRP_IPV4_ROUTE
            | libc::RTMGRP_IPV6_ROUTE
            | libc::RTMGRP_LINK) as u32;
        let bound = unsafe {
            libc::bind(
                sock,
                &addr as *const libc::sockaddr_nl as *const libc::sockaddr,
                mem::size_of::<libc::sockaddr_nl>() as libc::socklen_t,
            )
        };
        if bound < 0 {
            tracing::warn!("ftai-network: failed to bind netlink route socket");
            close_fd(sock);
            return WatcherGuard::noop();
        }
        let mut pipe_fds = [-1 as RawFd; 2];
        if unsafe { libc::pipe(pipe_fds.as_mut_ptr()) } < 0 {
            tracing::warn!("ftai-network: failed to create shutdown pipe");
            close_fd(sock);
            return WatcherGuard::noop();
        }
        let (wake_read, wake_write) = (pipe_fds[0], pipe_fds[1]);
        let handle = std::thread::Builder::new()
            .name("ftai-network-change".into())
            .spawn(move || {
                let mut buf = [0u8; 4096];
                let mut fds = [
                    libc::pollfd {
                        fd: sock,
                        events: libc::POLLIN,
                        revents: 0,
                    },
                    libc::pollfd {
                        fd: wake_read,
                        events: libc::POLLIN,
                        revents: 0,
                    },
                ];
                loop {
                    let ready =
                        unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as libc::nfds_t, -1) };
                    if ready < 0 {
                        let err = std::io::Error::last_os_error();
                        if err.kind() == std::io::ErrorKind::Interrupted {
                            continue;
                        }
                        break;
                    }
                    if fds[1].revents & libc::POLLIN != 0 {
                        break;
                    }
                    if fds[0].revents & libc::POLLIN != 0 {
                        let mut received = false;
                        loop {
                            let n = unsafe {
                                libc::recv(
                                    sock,
                                    buf.as_mut_ptr() as *mut libc::c_void,
                                    buf.len(),
                                    0,
                                )
                            };
                            if n <= 0 {
                                break;
                            }
                            received = true;
                        }
                        if received && tx.send(()).is_err() {
                            break;
                        }
                    }
                }
                close_fd(sock);
                close_fd(wake_read);
            });
        let Ok(thread) = handle else {
            close_fd(sock);
            close_fd(wake_read);
            close_fd(wake_write);
            return WatcherGuard::noop();
        };
        WatcherGuard::new(move || {
            let byte = [1u8];
            unsafe {
                let _ = libc::write(wake_write, byte.as_ptr() as *const libc::c_void, 1);
            }
            close_fd(wake_write);
            let _ = thread.join();
        })
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
mod platform {
    use tokio::sync::mpsc;

    use super::WatcherGuard;

    pub(super) fn start(_tx: mpsc::UnboundedSender<()>) -> WatcherGuard {
        WatcherGuard::noop()
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Duration;

    use tokio::sync::mpsc;

    use super::debounce_events;

    #[tokio::test]
    async fn debounces_burst_into_single_notification_and_fires_again_for_next_burst() {
        let (tx, rx) = mpsc::unbounded_channel();
        let fired = Arc::new(AtomicUsize::new(0));
        let count = fired.clone();
        let task = tokio::spawn(debounce_events(rx, Duration::from_millis(40), move || {
            let count = count.clone();
            async move {
                count.fetch_add(1, Ordering::SeqCst);
            }
        }));

        // 第一波突发 3 次事件，应合并为 1 次回调。
        tx.send(()).unwrap();
        tokio::time::sleep(Duration::from_millis(15)).await;
        tx.send(()).unwrap();
        tokio::time::sleep(Duration::from_millis(15)).await;
        tx.send(()).unwrap();

        tokio::time::sleep(Duration::from_millis(80)).await;
        assert_eq!(fired.load(Ordering::SeqCst), 1);

        // 第二波独立事件应再次触发。
        tx.send(()).unwrap();
        tokio::time::sleep(Duration::from_millis(80)).await;
        assert_eq!(fired.load(Ordering::SeqCst), 2);

        drop(tx);
        task.await.unwrap();
    }

    #[tokio::test]
    async fn drops_pending_debounce_when_channel_closes_before_expiry() {
        let (tx, rx) = mpsc::unbounded_channel();
        let fired = Arc::new(AtomicUsize::new(0));
        let count = fired.clone();
        let task = tokio::spawn(debounce_events(rx, Duration::from_millis(100), move || {
            let count = count.clone();
            async move {
                count.fetch_add(1, Ordering::SeqCst);
            }
        }));

        tx.send(()).unwrap();
        drop(tx);
        task.await.unwrap();
        assert_eq!(fired.load(Ordering::SeqCst), 0);
    }
}

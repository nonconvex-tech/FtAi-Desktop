//! macOS 上画中画的平台实现：按窗口取流并编码成 H.264、真实屏幕上的光标窗口、应用图标。
//! 只有这里调 ScreenCaptureKit 的流、VideoToolbox、CoreMedia 与 AppKit 的窗口；判定规则（取流尺寸、帧率、
//! 光标显示与否、跟随层级）都在 `system` 的纯函数里，由服务层调用，假系统测得到。
//!
//! 这一层单测覆盖不到（要真实的屏幕录制权限与真实的窗口），由实机冒烟与验收覆盖。
//!
//! # 取流（`start_capture` → [`MacViewCapture`]）
//!
//! - ScreenCaptureKit 按窗口取流（`SCContentFilter` 只含这一个窗口，不含光标、不含别的窗口），输出 NV12
//!   （`420v`）像素缓冲，尺寸按 `stream_size` 算好，帧间隔不短于 1/fps。
//! - 取流回调在我们建的串行 dispatch 队列上：只看帧状态（只要「完整」的帧），把像素缓冲 retain 一份交给
//!   有界通道（满了就丢这一帧：消费跟不上时宁可掉帧也不攒内存），不在回调里编码。
//! - 服务层的取流线程（`ViewCapture::next`）从通道取出像素缓冲，交给 VideoToolbox 同步编码一帧
//!   （`EncodeFrame` 之后立刻 `CompleteFrames`），编码回调把结果放进编码器自己的队列，`next` 再取走。
//!   每一帧都在同一个线程里进出，不用跨线程等编码结果。
//! - 码流用 Annex B（带起始码，关键帧前带 SPS/PPS），解码配置里不给 `description`：配置第一行就能发，
//!   不用等第一帧编出来才知道 avcC；改尺寸后的第一帧是带新参数集的关键帧，界面一半按新配置重配解码器。
//! - SPS 在交出去之前补上「没有帧重排」（`h264::without_reordering`）：编码器给的 SPS 不带 VUI，Chromium 的解码器
//!   会按最大 DPB 推断重排窗口、每帧压 16 帧才输出（验收：画面慢一步、每 2 秒一顿、静止的窗口一帧也不出）。
//! - 每 `WINDOW_CHECK` 看一次窗口：没了就推结束；尺寸变了就按新尺寸改取流配置、重建编码器、再推一行配置。
//! - 系统取流一旦启动，就要有人停：建出 [`MacViewCapture`] 之后由它的 `Drop` 停；启动成功之后、建出它之前
//!   出错（编码器建不出）就地停掉再报错；等启动完成超时、放弃了这一路之后才到的成功回调，在回调里停掉。
//!
//! # 光标窗口（`show_overlay` / `hide_overlay`）
//!
//! - 每个光标编号一个不接鼠标、透明、无阴影的无边框小窗，画内置浏览器同款的圆点（实心点加白描边、外圈光晕、
//!   点击时外圈扩散一次），数值取 `packages/shared/browser/agent/agent-overlay-style.ts`。几个对话同时用电脑时
//!   各有一个，这里只认编号、不认对话。第一次显示时建，收回时关掉并释放，不留着复用，数量不设上限。
//! - 显示着的光标窗口的窗口号登记在一张表里（`cursor_window_numbers`）：落点上的窗口、最上层的窗口、用户的输入
//!   落在谁头上，这些判断都去掉全部光标窗口（`macos::on_screen_windows`）。
//! - 用 `orderWindow:NSWindowAbove relativeTo:` 放在目标窗口正上面一层（层号取目标窗口的层号）：被别的窗口
//!   盖住时跟着被盖住，不浮在用户正在用的窗口上。层级之后的变化由服务层的跟随线程盯着、再调这里。
//! - AppKit 的窗口只能在主线程动：这里经主 dispatch 队列同步执行（主线程一直在跑 run loop，见 `macos`
//!   模块文档）。服务线程、跟随线程都不在主线程，不会自己等自己。
//! - 共享方式是「只读共享」（`NSWindowSharingReadOnly`，系统默认值）：屏幕共享、远程控制（如 ToDesk）、整屏截图里
//!   看得到它（用户经远程看屏幕时原来看不到光标）。agent 按窗口截图与画中画按窗口取流只抓被控的那一个
//!   窗口（`SCContentFilter` 的单窗口过滤），截不到光标窗口，所以模型看到的截图与画中画画面里都没有它。

use crate::cursor::CursorSlot;
use crate::macos::{CGPoint, CGRect, CGSize, cg_window_facts, encode_png, shareable_content};
use crate::system::{CaptureEvent, CursorOverlay, SystemError, ViewCapture, stream_size};
use core_foundation::array::{CFArrayGetCount, CFArrayGetValueAtIndex, CFArrayRef};
use core_foundation::base::{CFRelease, CFRetain, CFType, CFTypeRef, TCFType};
use core_foundation::boolean::CFBoolean;
use core_foundation::dictionary::{CFDictionaryGetValue, CFDictionaryRef};
use core_foundation::number::{CFNumber, CFNumberGetValue, CFNumberRef, kCFNumberSInt64Type};
use core_foundation::string::{CFString, CFStringRef};
use cu_protocol::{PermissionKind, Point, ViewFrame, ViewStreamConfig};
use objc2::encode::{Encode, Encoding, RefEncode};
use objc2::rc::{Allocated, Retained, autoreleasepool};
use objc2::runtime::{AnyObject, NSObject, NSObjectProtocol, ProtocolObject};
use objc2::{AllocAnyThread, DefinedClass, class, define_class, msg_send};
use objc2_foundation::{NSError, NSString};
use objc2_screen_capture_kit::{
    SCContentFilter, SCStream, SCStreamConfiguration, SCStreamDelegate, SCStreamFrameInfoStatus,
    SCStreamOutput, SCStreamOutputType, SCWindow,
};
use std::cell::RefCell;
use std::collections::VecDeque;
use std::collections::btree_map::{BTreeMap, Entry};
use std::ffi::{c_char, c_void};
use std::sync::atomic::Ordering;
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, SyncSender, TrySendError};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

// ---------- 取值（标了「无依据」的验收时按观感与 CPU 调） ----------

/// 启动、停止、改配置取流时最多等系统回调多久。同截图的 `CAPTURE_TIMEOUT`（3 秒）。
const STREAM_CALL_TIMEOUT: Duration = Duration::from_secs(3);
/// 多久看一次被取流的窗口（关掉没有、尺寸变了没有）。**无依据**：只影响关窗口、拖大小之后多久跟上。
const WINDOW_CHECK: Duration = Duration::from_millis(500);
/// 窗口尺寸差多少点以内算没变（AX 与 CG 的尺寸本来就可能差零点几）。同 `macos::FRAME_TOLERANCE` 的量级。
const RESIZE_TOLERANCE: f64 = 1.0;
/// 取流回调与编码线程之间最多攒几帧，满了丢新来的。**无依据**：2 帧够吸收编码偶尔慢一拍。
const PENDING_FRAMES: usize = 2;
/// ScreenCaptureKit 自己的帧队列深度。**无依据**，取文档推荐的 3（不超过 8）。
const SC_QUEUE_DEPTH: isize = 3;
/// 关键帧间隔（秒）。**无依据**：10 秒（原 2 秒）。画面多是静止的文字，关键帧越密，
/// 越多码率花在整屏重画上、字越糊；每次开流编码器新建，第一帧总是关键帧，编码之后各层也不丢帧，放宽不影响接入。
const KEY_FRAME_INTERVAL_SECONDS: f64 = 10.0;
/// 平均码率（bit/s）。**无依据**：8 Mbit/s（原 1 Mbit/s 时小字明显发糊，比 Codex 差；先提到 4，再提到 8）。
/// 静止画面花不了这么多，只有画面在变时才用到。远在 High 5.0 的码率上限之内；验收时按画质与 CPU 再调。
const AVERAGE_BIT_RATE: i64 = 8_000_000;

/// NV12（`kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange`，`'420v'`）：VideoToolbox 直接吃的格式，不用转换。
const PIXEL_FORMAT_NV12: u32 = 0x3432_3076;
/// `'avc1'`（`kCMVideoCodecType_H264`）。
const CODEC_TYPE_H264: u32 = 0x6176_6331;
/// `SCFrameStatus.complete`：只有这种帧带画面。
const SC_FRAME_STATUS_COMPLETE: i64 = 0;
/// `SCStreamErrorUserDeclined`：没有屏幕录制权限（同截图）。
const SC_ERROR_USER_DECLINED: isize = -3801;
/// Annex B 的起始码。
const START_CODE: [u8; 4] = [0, 0, 0, 1];

/// 光标窗口的边长（点）：放得下点击时扩散到 2.1 倍的外圈（30 × 2.1 ≈ 63）。
const CURSOR_WINDOW_SIZE: f64 = 64.0;
/// 光标样式：同内置浏览器的圆点（`AGENT_CURSOR_STYLE`）。实心点 12、白描边 2、外圈 30、外圈主色占 16%。
const CURSOR_DOT: f64 = 12.0;
const CURSOR_DOT_BORDER: f64 = 2.0;
const CURSOR_HALO: f64 = 30.0;
const CURSOR_HALO_OPACITY: f64 = 0.16;
/// 点击时外圈扩散一次：0.48 秒放大到 2.1 倍并淡出（同 `clickBurstMs`、`clickBurstScale`）。
const CURSOR_BURST_SECONDS: f64 = 0.48;
const CURSOR_BURST_SCALE: f64 = 2.1;
/// 动作挪动光标的位移动画（同 `travelMs`）、透明度过渡（同 `fadeMs`）。
const CURSOR_TRAVEL_SECONDS: f64 = 0.24;
const CURSOR_FADE_SECONDS: f64 = 0.36;
/// 主色：浅色主题的 `--primary`（`oklch(0.585 0.2 257)`）换成 sRGB。光标画在别的应用上面，拿不到 FtAi 的主题，
/// 同 Chrome 扩展的做法固定用浅色主题的值（`AGENT_OVERLAY_LIGHT_PRIMARY`）。
const PRIMARY_RGB: (f64, f64, f64) = (16.0 / 255.0, 119.0 / 255.0, 239.0 / 255.0);

// ---------- FFI ----------

/// `CMTime`。ScreenCaptureKit 的帧间隔、VideoToolbox 的时间戳都用它。
#[repr(C)]
#[derive(Debug, Clone, Copy)]
struct CMTime {
    value: i64,
    timescale: i32,
    flags: u32,
    epoch: i64,
}

impl CMTime {
    /// `kCMTimeFlags_Valid`。
    const VALID: u32 = 1;
    /// `kCMTimeInvalid`：「不指定」（帧时长、`CompleteFrames` 的截止时刻都用它表示全部）。
    const INVALID: CMTime = CMTime {
        value: 0,
        timescale: 0,
        flags: 0,
        epoch: 0,
    };

    fn new(value: i64, timescale: i32) -> CMTime {
        CMTime {
            value,
            timescale,
            flags: CMTime::VALID,
            epoch: 0,
        }
    }
}

// SAFETY: 与 `CMTime`（匿名结构体的 typedef，`@encode` 为 `{?=qiIq}`）的内存布局与编码一致。
unsafe impl Encode for CMTime {
    const ENCODING: Encoding = Encoding::Struct(
        "?",
        &[i64::ENCODING, i32::ENCODING, u32::ENCODING, i64::ENCODING],
    );
}

/// `CMSampleBufferRef` 指向的不透明结构。只为给取流回调的参数标上与 ObjC 声明一致的编码。
#[repr(C)]
struct OpaqueSampleBuffer {
    _private: [u8; 0],
}

// SAFETY: `CMSampleBufferRef` 是 `struct opaqueCMSampleBuffer *`。
unsafe impl RefEncode for OpaqueSampleBuffer {
    const ENCODING_REF: Encoding =
        Encoding::Pointer(&Encoding::Struct("opaqueCMSampleBuffer", &[]));
}

/// `CGColorRef` 指向的不透明结构（给 CALayer 设颜色时的参数编码）。
#[repr(C)]
struct OpaqueColor {
    _private: [u8; 0],
}

// SAFETY: `CGColorRef` 是 `struct CGColor *`。
unsafe impl RefEncode for OpaqueColor {
    const ENCODING_REF: Encoding = Encoding::Pointer(&Encoding::Struct("CGColor", &[]));
}

/// `CGImageRef` 指向的不透明结构（取应用图标的 `CGImageForProposedRect:` 返回值）。
#[repr(C)]
struct OpaqueImage {
    _private: [u8; 0],
}

// SAFETY: `CGImageRef` 是 `struct CGImage *`。
unsafe impl RefEncode for OpaqueImage {
    const ENCODING_REF: Encoding = Encoding::Pointer(&Encoding::Struct("CGImage", &[]));
}

/// VideoToolbox 的编码输出回调（`VTCompressionOutputCallback`）。
type CompressionOutputCallback = unsafe extern "C" fn(
    output_ref: *mut c_void,
    source_frame_ref: *mut c_void,
    status: i32,
    info_flags: u32,
    sample_buffer: *mut c_void,
);

#[link(name = "VideoToolbox", kind = "framework")]
unsafe extern "C" {
    static kVTCompressionPropertyKey_RealTime: CFStringRef;
    static kVTCompressionPropertyKey_AllowFrameReordering: CFStringRef;
    static kVTCompressionPropertyKey_ProfileLevel: CFStringRef;
    static kVTCompressionPropertyKey_MaxKeyFrameInterval: CFStringRef;
    static kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration: CFStringRef;
    static kVTCompressionPropertyKey_ExpectedFrameRate: CFStringRef;
    static kVTCompressionPropertyKey_AverageBitRate: CFStringRef;
    static kVTProfileLevel_H264_High_5_0: CFStringRef;
    static kVTEncodeFrameOptionKey_ForceKeyFrame: CFStringRef;
    fn VTCompressionSessionCreate(
        allocator: CFTypeRef,
        width: i32,
        height: i32,
        codec_type: u32,
        encoder_specification: CFDictionaryRef,
        source_image_buffer_attributes: CFDictionaryRef,
        compressed_data_allocator: CFTypeRef,
        output_callback: Option<CompressionOutputCallback>,
        output_callback_ref_con: *mut c_void,
        session_out: *mut CFTypeRef,
    ) -> i32;
    fn VTSessionSetProperty(session: CFTypeRef, key: CFStringRef, value: CFTypeRef) -> i32;
    fn VTCompressionSessionPrepareToEncodeFrames(session: CFTypeRef) -> i32;
    fn VTCompressionSessionEncodeFrame(
        session: CFTypeRef,
        image_buffer: CFTypeRef,
        presentation_time_stamp: CMTime,
        duration: CMTime,
        frame_properties: CFDictionaryRef,
        source_frame_ref_con: *mut c_void,
        info_flags_out: *mut u32,
    ) -> i32;
    fn VTCompressionSessionCompleteFrames(session: CFTypeRef, complete_until: CMTime) -> i32;
    fn VTCompressionSessionInvalidate(session: CFTypeRef);
}

#[link(name = "CoreMedia", kind = "framework")]
unsafe extern "C" {
    static kCMSampleAttachmentKey_NotSync: CFStringRef;
    fn CMSampleBufferGetImageBuffer(sample: *mut c_void) -> CFTypeRef;
    fn CMSampleBufferGetSampleAttachmentsArray(sample: *mut c_void, create: u8) -> CFArrayRef;
    fn CMSampleBufferGetDataBuffer(sample: *mut c_void) -> CFTypeRef;
    fn CMSampleBufferGetFormatDescription(sample: *mut c_void) -> CFTypeRef;
    fn CMBlockBufferGetDataLength(block: CFTypeRef) -> usize;
    fn CMBlockBufferCopyDataBytes(
        block: CFTypeRef,
        offset: usize,
        length: usize,
        destination: *mut c_void,
    ) -> i32;
    fn CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
        description: CFTypeRef,
        index: usize,
        parameter_set_out: *mut *const u8,
        parameter_set_size_out: *mut usize,
        parameter_set_count_out: *mut usize,
        nal_unit_header_length_out: *mut i32,
    ) -> i32;
}

#[link(name = "CoreVideo", kind = "framework")]
unsafe extern "C" {
    fn CVPixelBufferGetWidth(buffer: CFTypeRef) -> usize;
    fn CVPixelBufferGetHeight(buffer: CFTypeRef) -> usize;
}

#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    fn CGColorCreateSRGB(red: f64, green: f64, blue: f64, alpha: f64) -> *mut OpaqueColor;
    fn CGColorRelease(color: *mut OpaqueColor);
    fn CGMainDisplayID() -> u32;
    fn CGDisplayBounds(display: u32) -> CGRect;
    fn CGColorSpaceCreateDeviceRGB() -> CFTypeRef;
    fn CGBitmapContextCreate(
        data: *mut c_void,
        width: usize,
        height: usize,
        bits_per_component: usize,
        bytes_per_row: usize,
        space: CFTypeRef,
        bitmap_info: u32,
    ) -> CFTypeRef;
    fn CGContextSetInterpolationQuality(context: CFTypeRef, quality: i32);
    fn CGContextDrawImage(context: CFTypeRef, rect: CGRect, image: *mut OpaqueImage);
    fn CGBitmapContextCreateImage(context: CFTypeRef) -> CFTypeRef;
}

// dispatch 在 libSystem 里。主队列 `dispatch_get_main_queue()` 是宏，实际就是这个全局对象的地址。
#[link(name = "System")]
unsafe extern "C" {
    static _dispatch_main_q: u8;
    fn dispatch_sync_f(
        queue: *const c_void,
        context: *mut c_void,
        work: unsafe extern "C" fn(*mut c_void),
    );
    fn dispatch_queue_create(label: *const c_char, attributes: *const c_void) -> *mut AnyObject;
}

/// `kCGImageAlphaPremultipliedLast`：画图标的位图上下文（RGBA，预乘透明度）。
const CG_IMAGE_ALPHA_PREMULTIPLIED_LAST: u32 = 1;
/// `kCGInterpolationHigh`：图标缩小时用高质量插值。
const CG_INTERPOLATION_HIGH: i32 = 3;

// ---------- 主线程 ----------

/// 在主线程上同步执行 `work` 并交回结果（AppKit 的窗口只能在主线程动）。已经在主线程时直接执行。
///
/// 经主 dispatch 队列：小程序的主线程一直在跑 CFRunLoop（`macos::run_main_loop_until`），它会排空主队列。
/// `work` 里不能 panic：panic 穿过 dispatch 的 C 边界会直接中止进程。
fn on_main<R, F: FnOnce() -> R>(work: F) -> R {
    struct Job<F, R> {
        work: Option<F>,
        result: Option<R>,
    }
    unsafe extern "C" fn run<F: FnOnce() -> R, R>(context: *mut c_void) {
        // SAFETY: `context` 指向调用方栈上的 `Job`；`dispatch_sync_f` 返回之前它一直有效，且只在这里被访问。
        let job = unsafe { &mut *context.cast::<Job<F, R>>() };
        if let Some(work) = job.work.take() {
            job.result = Some(work());
        }
    }
    // SAFETY: 无参数、无副作用。
    if unsafe { libc::pthread_main_np() } != 0 {
        return work();
    }
    let mut job = Job {
        work: Some(work),
        result: None,
    };
    // SAFETY: 主队列是进程里常驻的全局对象；`dispatch_sync_f` 等 `run` 执行完才返回，`job` 在此期间有效。
    unsafe {
        dispatch_sync_f(
            (&raw const _dispatch_main_q).cast(),
            (&raw mut job).cast(),
            run::<F, R>,
        );
    }
    job.result
        .expect("the main queue runs the job before dispatch_sync_f returns")
}

// ---------- 取流 ----------

/// ScreenCaptureKit 交来的一帧画面：retain 着的像素缓冲（`CVPixelBufferRef`），丢弃时 release。
struct PixelBuffer(CFTypeRef);

// SAFETY: CVPixelBuffer 是线程安全的 CF 对象；这里只持有一份引用，读宽高、交给编码器都不改它。
unsafe impl Send for PixelBuffer {}

impl Drop for PixelBuffer {
    fn drop(&mut self) {
        // SAFETY: 构造时 retain 过一次，这里配对 release。
        unsafe { CFRelease(self.0) };
    }
}

/// 取流回调对象的实例变量。
struct StreamOutputIvars {
    /// 把完整的帧交给取流线程；满了就丢这一帧。
    frames: SyncSender<PixelBuffer>,
    /// 系统停掉了这一路取流（`stream:didStopWithError:`）时的错误码。
    stopped: Arc<Mutex<Option<isize>>>,
}

define_class!(
    // SAFETY:
    // - 父类 NSObject 没有子类化的要求；
    // - `StreamOutput` 不实现 Drop（实例变量自己的 Drop 由 objc2 在 dealloc 时调用）。
    #[unsafe(super(NSObject))]
    #[name = "FtaiViewStreamOutput"]
    #[ivars = StreamOutputIvars]
    struct StreamOutput;

    unsafe impl NSObjectProtocol for StreamOutput {}

    unsafe impl SCStreamOutput for StreamOutput {
        /// 一帧画面到了（在我们建的串行队列上）。只做轻活：看帧状态、retain 像素缓冲、交出去。
        #[unsafe(method(stream:didOutputSampleBuffer:ofType:))]
        fn did_output(
            &self,
            _stream: &SCStream,
            sample: *mut OpaqueSampleBuffer,
            kind: SCStreamOutputType,
        ) {
            if kind != SCStreamOutputType::Screen || sample.is_null() {
                return;
            }
            let sample = sample.cast::<c_void>();
            // SAFETY: 系统交来的样本在回调期间有效；只读它的附件与图像缓冲。
            unsafe {
                if !frame_complete(sample) {
                    return;
                }
                let image = CMSampleBufferGetImageBuffer(sample);
                if image.is_null() {
                    return;
                }
                CFRetain(image);
                // 满了（取流线程还没取走前两帧）或取流线程已经走了：丢掉这一帧，PixelBuffer 的 Drop 配对 release。
                match self.ivars().frames.try_send(PixelBuffer(image)) {
                    Ok(()) | Err(TrySendError::Full(_)) | Err(TrySendError::Disconnected(_)) => {}
                }
            }
        }
    }

    unsafe impl SCStreamDelegate for StreamOutput {
        /// 系统停掉了这一路（窗口关掉、运行中撤销了屏幕录制等）：记下错误码，由取流线程决定怎么报。
        #[unsafe(method(stream:didStopWithError:))]
        fn did_stop(&self, _stream: &SCStream, error: &NSError) {
            let code = error.code();
            log::info!("view stream stopped by the system: code {code}");
            *self
                .ivars()
                .stopped
                .lock()
                .unwrap_or_else(|e| e.into_inner()) = Some(code);
        }
    }
);

impl StreamOutput {
    fn new(ivars: StreamOutputIvars) -> Retained<StreamOutput> {
        let this = StreamOutput::alloc().set_ivars(ivars);
        // SAFETY: NSObject 的 init，对刚分配的实例只调一次。
        unsafe { msg_send![super(this), init] }
    }
}

/// 这一帧是不是「完整」的画面（`SCStreamFrameInfoStatus` 为 complete）。画面没变（idle）、窗口被遮挡
/// 得取不到（blank）、暂停（suspended）的帧都没有可用的像素，不编码。
///
/// # Safety
/// `sample` 是有效的 `CMSampleBufferRef`。
unsafe fn frame_complete(sample: *mut c_void) -> bool {
    // SAFETY: 由调用方保证 `sample` 有效；附件数组与字典归样本所有（get 规则），只读不释放。
    unsafe {
        let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, 0);
        if attachments.is_null() || CFArrayGetCount(attachments) == 0 {
            return false;
        }
        let info = CFArrayGetValueAtIndex(attachments, 0) as CFDictionaryRef;
        if info.is_null() {
            return false;
        }
        // NSString 与 CFString 免费桥接：键直接按 CF 指针查。
        let key: &NSString = SCStreamFrameInfoStatus;
        let value = CFDictionaryGetValue(info, (key as *const NSString).cast());
        if value.is_null() {
            return false;
        }
        let mut status: i64 = -1;
        let read = CFNumberGetValue(
            value as CFNumberRef,
            kCFNumberSInt64Type,
            (&raw mut status).cast(),
        );
        read && status == SC_FRAME_STATUS_COMPLETE
    }
}

/// `SCStream` 的持有者。
struct Stream(Retained<SCStream>);

// SAFETY: SCStream 的启动、停止、改配置都是异步接口，系统在自己的队列上处理，可以从任意线程调用；
// 这里只在取流线程上调，并且只持有引用。
unsafe impl Send for Stream {}

/// 回调对象与它的队列：取流期间一直留着，停止之后才放。
struct OutputHolder {
    _output: Retained<StreamOutput>,
    _queue: Retained<AnyObject>,
}

// SAFETY: 回调对象的实例变量（通道发送端、Mutex）本身都是 Send；队列是 dispatch 对象，线程安全。
unsafe impl Send for OutputHolder {}

/// 一路正在进行的按窗口取流，见模块文档「取流」。
pub(crate) struct MacViewCapture {
    window_id: u32,
    stream: Stream,
    _output: OutputHolder,
    frames: Receiver<PixelBuffer>,
    stopped: Arc<Mutex<Option<isize>>>,
    encoder: Encoder,
    config: ViewStreamConfig,
    fps: u32,
    max_edge: u32,
    /// 窗口所在屏幕的缩放倍数（像素/点），开始取流时取的。
    scale: f64,
    /// 窗口此刻的尺寸（点），与 CG 读到的比较判断拖没拖过大小。
    size: (f64, f64),
    /// 上一次检查看到、还没采用的新尺寸：连续两次检查都是它才改取流（缩放、最小化动画里的过渡尺寸不算）。
    pending_size: Option<(f64, f64)>,
    started: Instant,
    last_ts: Option<u64>,
    last_check: Instant,
}

/// 开始按窗口取流（`System::start_view_capture` 的 macOS 实现）。权限已由调用方核对过。
pub(crate) fn start_capture(
    window_id: u32,
    max_edge: u32,
    fps: u32,
) -> Result<Box<dyn ViewCapture>, SystemError> {
    autoreleasepool(|_| {
        let content = shareable_content(Instant::now() + STREAM_CALL_TIMEOUT)?;
        // SAFETY: content 是系统交回的有效对象；windows 返回它持有的窗口数组。
        let windows = unsafe { content.windows() };
        let window: Retained<SCWindow> = windows
            .iter()
            // SAFETY: 读窗口号，无副作用。
            .find(|window| unsafe { window.windowID() } == window_id)
            .ok_or(SystemError::WindowUnavailable)?;
        // SAFETY: 用一个有效的 SCWindow 建只含这个窗口的过滤器（不含别的窗口、不含光标）；只读它的属性。
        let (filter, scale, size) = unsafe {
            let filter = SCContentFilter::initWithDesktopIndependentWindow(
                SCContentFilter::alloc(),
                &window,
            );
            let scale = f64::from(filter.pointPixelScale());
            let frame = window.frame();
            (filter, scale, (frame.size.width, frame.size.height))
        };
        let (width, height) = stream_size(size.0 * scale, size.1 * scale, max_edge);
        let config = stream_configuration(width, height, fps);

        let (sender, frames) = mpsc::sync_channel(PENDING_FRAMES);
        let stopped = Arc::new(Mutex::new(None));
        let output = StreamOutput::new(StreamOutputIvars {
            frames: sender,
            stopped: Arc::clone(&stopped),
        });
        // SAFETY: 标签是以 NUL 结尾的常量；属性传空即串行队列。返回值按创建规则交给 Retained（dispatch 对象就是 ObjC 对象）。
        let queue = unsafe {
            let raw = dispatch_queue_create(c"ftai.view-stream".as_ptr(), std::ptr::null());
            Retained::from_raw(raw).ok_or_else(|| {
                SystemError::Other("could not create the view stream queue".to_string())
            })?
        };
        // SAFETY: filter、config、回调对象都有效；SCStream 持有它们直到停止。
        let stream = unsafe {
            SCStream::initWithFilter_configuration_delegate(
                SCStream::alloc(),
                &filter,
                &config,
                Some(ProtocolObject::from_ref(&*output)),
            )
        };
        // `addStreamOutput:type:sampleHandlerQueue:error:` 的绑定要开 dispatch2 特性：这里直接发消息，
        // 队列按 ObjC 对象传（`dispatch_queue_t` 在 ObjC 里就是 `NSObject<OS_dispatch_queue> *`）。
        // SAFETY: 参数类型与方法声明一致；出错时 objc2 把 NSError 交回。
        let added: Result<(), Retained<NSError>> = unsafe {
            msg_send![
                &*stream,
                addStreamOutput: ProtocolObject::<dyn SCStreamOutput>::from_ref(&*output),
                type: SCStreamOutputType::Screen,
                sampleHandlerQueue: &*queue,
                error: _
            ]
        };
        if let Err(error) = added {
            return Err(SystemError::Other(format!(
                "could not add the stream output: code {}",
                error.code()
            )));
        }
        start_stream(&stream, window_id)?;
        let encoder = match Encoder::new(width, height, fps) {
            Ok(encoder) => encoder,
            Err(error) => {
                // 系统取流已经开着，这时还没有 MacViewCapture 替它收尾：先停掉再报错。停完才放回调对象与队列
                // （函数返回时 drop），同 MacViewCapture 的 Drop。
                stop_capture(&stream, window_id);
                return Err(error);
            }
        };
        log::info!(
            "view capture window {window_id}: {width}x{height} px at {fps} fps (scale {scale})"
        );
        Ok(Box::new(MacViewCapture {
            window_id,
            stream: Stream(stream),
            _output: OutputHolder {
                _output: output,
                _queue: queue,
            },
            frames,
            stopped,
            encoder,
            config: ViewStreamConfig {
                codec: crate::h264::VIEW_CODEC.to_string(),
                width,
                height,
                description: None,
            },
            fps,
            max_edge,
            scale,
            size,
            pending_size: None,
            started: Instant::now(),
            last_ts: None,
            last_check: Instant::now(),
        }) as Box<dyn ViewCapture>)
    })
}

/// 取流配置：给定的像素尺寸、NV12、不含光标、不含阴影，帧间隔不短于 1/fps。
fn stream_configuration(width: u32, height: u32, fps: u32) -> Retained<SCStreamConfiguration> {
    // SAFETY: 新建的配置对象只在这里设属性。
    unsafe {
        let config = SCStreamConfiguration::new();
        config.setWidth(width as usize);
        config.setHeight(height as usize);
        config.setShowsCursor(false);
        config.setIgnoreShadowsSingleWindow(true);
        config.setPixelFormat(PIXEL_FORMAT_NV12);
        config.setQueueDepth(SC_QUEUE_DEPTH);
        // `minimumFrameInterval` 的绑定要开 CoreMedia 特性：直接发消息，CMTime 的编码与声明一致。
        let interval = CMTime::new(1, i32::try_from(fps).unwrap_or(30));
        let () = msg_send![&*config, setMinimumFrameInterval: interval];
        config
    }
}

/// 等系统的完成回调（停止、改配置共用；启动另有 `start_stream`，要处理超时之后才到的回调），交回错误码；超时为 `Err(())`。
fn wait_completion(
    call: impl FnOnce(&block2::DynBlock<dyn Fn(*mut NSError)>),
) -> Result<Option<isize>, ()> {
    let (sender, receiver) = mpsc::channel();
    let handler = block2::RcBlock::new(move |error: *mut NSError| {
        // SAFETY: 系统交回的指针要么为空、要么指向回调期间有效的 NSError。
        let code = (!error.is_null()).then(|| unsafe { (*error).code() });
        let _ = sender.send(code);
    });
    call(&handler);
    receiver.recv_timeout(STREAM_CALL_TIMEOUT).map_err(|_| ())
}

/// 启动系统取流时，取流线程与完成回调之间的交接。
enum StartPhase {
    /// 取流线程还在等回调。
    Waiting,
    /// 回调到了：错误码，成功为 `None`。
    Done(Option<isize>),
    /// 取流线程等超时、放弃了这一路：之后才到的回调自己收尾。
    Abandoned,
}

/// 启动系统取流，等它的完成回调（最多 `STREAM_CALL_TIMEOUT`），交回启动的结果。
///
/// 等超时就放弃这一路、报错，调用方随即放掉手里的取流对象；可系统之后仍可能把它启动起来。所以交接经
/// `StartPhase`：取流线程超时时在锁里标成 `Abandoned`，回调在同一把锁里看到 `Abandoned` 且启动成功，就在回调所在
/// 的系统队列上直接停掉这一路（停止不等完成回调，没人等它）。回调持有 SCStream 的一个强引用，保证这时还能停；
/// 系统调完回调放掉 block 时这个引用一起放掉（系统始终不调回调时，block 与 SCStream 互相持有、不会释放；那种情况下
/// 取流也没启动起来，没有更好的办法）。超时与回调同时发生时以先拿到锁的为准：取流线程先拿到就是放弃，
/// 回调先拿到就是正常完成。
fn start_stream(stream: &Retained<SCStream>, window_id: u32) -> Result<(), SystemError> {
    let phase = Arc::new((Mutex::new(StartPhase::Waiting), Condvar::new()));
    let handler = {
        let phase = Arc::clone(&phase);
        let stream = Retained::clone(stream);
        block2::RcBlock::new(move |error: *mut NSError| {
            // SAFETY: 系统交回的指针要么为空、要么指向回调期间有效的 NSError。
            let code = (!error.is_null()).then(|| unsafe { (*error).code() });
            let (lock, ready) = &*phase;
            let mut current = lock.lock().unwrap_or_else(|e| e.into_inner());
            if matches!(*current, StartPhase::Abandoned) {
                if code.is_none() {
                    log::warn!(
                        "view capture window {window_id}: the stream started after the wait timed out; stopping it"
                    );
                    // SAFETY: stream 由这个回调持有着，有效；SCStream 的启动、停止可以从任意线程调用（见 `Stream`）。
                    unsafe { stream.stopCaptureWithCompletionHandler(None) };
                }
                return;
            }
            *current = StartPhase::Done(code);
            ready.notify_all();
        })
    };
    // SAFETY: stream 有效；handler 被系统复制保留到回调为止。
    unsafe { stream.startCaptureWithCompletionHandler(Some(&*handler)) };
    let (lock, ready) = &*phase;
    let current = lock.lock().unwrap_or_else(|e| e.into_inner());
    let (mut current, _) = ready
        .wait_timeout_while(current, STREAM_CALL_TIMEOUT, |current| {
            matches!(current, StartPhase::Waiting)
        })
        .unwrap_or_else(|e| e.into_inner());
    let StartPhase::Done(code) = *current else {
        *current = StartPhase::Abandoned;
        return Err(SystemError::Other(
            "starting the view stream timed out".to_string(),
        ));
    };
    drop(current);
    match code {
        None => Ok(()),
        Some(SC_ERROR_USER_DECLINED) => Err(SystemError::PermissionMissing(
            PermissionKind::ScreenRecording,
        )),
        Some(code) => Err(SystemError::Other(format!(
            "could not start the view stream: code {code}"
        ))),
    }
}

/// 停掉已经启动的系统取流，等它的完成回调（最多 `STREAM_CALL_TIMEOUT`）；等不到也照常往下走。
///
/// 停止完成之前系统可能还在回调里用回调对象，所以调用方停完才放回调对象与队列。等不到完成（超时）也照常放手：
/// 回调对象由 SCStream 自己持有到最后（ObjC 的引用计数），不会悬空。
fn stop_capture(stream: &SCStream, window_id: u32) {
    // SAFETY: stream 有效；handler 被系统复制保留到回调为止。
    let stopped = wait_completion(|handler| unsafe {
        stream.stopCaptureWithCompletionHandler(Some(handler))
    });
    if stopped.is_err() {
        log::warn!("view capture window {window_id}: stopping timed out");
    }
}

impl MacViewCapture {
    /// 时间戳（微秒）：从这一路开始取流算起，严格递增（WebCodecs 要求解码顺序与时间戳一致）。
    fn timestamp(&mut self) -> u64 {
        let elapsed = u64::try_from(self.started.elapsed().as_micros()).unwrap_or(u64::MAX);
        let ts = match self.last_ts {
            Some(last) if elapsed <= last => last + 1,
            _ => elapsed,
        };
        self.last_ts = Some(ts);
        ts
    }

    /// 看一眼窗口：没了回 `Closed`；尺寸变了（连续两次看到同一个新尺寸）按新尺寸改取流、重建编码器，回新的配置；
    /// 都没变回 `None`。
    fn check_window(&mut self) -> Option<CaptureEvent> {
        self.last_check = Instant::now();
        let Some(facts) = cg_window_facts(self.window_id) else {
            return Some(CaptureEvent::Closed);
        };
        let size = (facts.bounds.width, facts.bounds.height);
        let same = |a: (f64, f64), b: (f64, f64)| {
            (a.0 - b.0).abs() <= RESIZE_TOLERANCE && (a.1 - b.1).abs() <= RESIZE_TOLERANCE
        };
        // 最小化、在别的桌面时 CG 给的尺寸照旧，不会误判；尺寸为 0 的（窗口正在关）不算改尺寸。
        if same(size, self.size) || size.0 <= 0.0 || size.1 <= 0.0 {
            self.pending_size = None;
            return None;
        }
        if !self.pending_size.is_some_and(|pending| same(pending, size)) {
            self.pending_size = Some(size);
            return None;
        }
        self.pending_size = None;
        self.size = size;
        let (width, height) = stream_size(size.0 * self.scale, size.1 * self.scale, self.max_edge);
        if (width, height) == (self.config.width, self.config.height) {
            return None;
        }
        let config = stream_configuration(width, height, self.fps);
        // SAFETY: stream 与新配置都有效；handler 被系统复制保留到回调为止。
        let updated = wait_completion(|handler| unsafe {
            self.stream
                .0
                .updateConfiguration_completionHandler(&config, Some(handler))
        });
        match updated {
            Ok(None) => {}
            Ok(Some(code)) => {
                return Some(CaptureEvent::Failed(SystemError::Other(format!(
                    "could not resize the view stream: code {code}"
                ))));
            }
            Err(()) => {
                return Some(CaptureEvent::Failed(SystemError::Other(
                    "resizing the view stream timed out".to_string(),
                )));
            }
        }
        // 新尺寸的码流从关键帧开始：编码器整个重建，第一帧强制关键帧，带上新的 SPS/PPS。
        match Encoder::new(width, height, self.fps) {
            Ok(encoder) => self.encoder = encoder,
            Err(error) => return Some(CaptureEvent::Failed(error)),
        }
        self.config = ViewStreamConfig {
            width,
            height,
            ..self.config.clone()
        };
        Some(CaptureEvent::Config(self.config.clone()))
    }

    /// 系统停掉了这一路：窗口已经不在了算关掉，没有权限报缺权限，其余按取流失败。
    fn stopped_event(&self, code: isize) -> CaptureEvent {
        if cg_window_facts(self.window_id).is_none() {
            return CaptureEvent::Closed;
        }
        if code == SC_ERROR_USER_DECLINED {
            return CaptureEvent::Failed(SystemError::PermissionMissing(
                PermissionKind::ScreenRecording,
            ));
        }
        CaptureEvent::Failed(SystemError::Other(format!(
            "the view stream stopped: code {code}"
        )))
    }
}

impl ViewCapture for MacViewCapture {
    fn config(&self) -> ViewStreamConfig {
        self.config.clone()
    }

    fn next(&mut self, timeout: Duration) -> CaptureEvent {
        let stopped = *self.stopped.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(code) = stopped {
            return self.stopped_event(code);
        }
        if self.last_check.elapsed() >= WINDOW_CHECK
            && let Some(event) = self.check_window()
        {
            return event;
        }
        let wait = timeout.min(WINDOW_CHECK.saturating_sub(self.last_check.elapsed()));
        let pixels = match self.frames.recv_timeout(wait) {
            Ok(pixels) => pixels,
            // 最小化、不在当前桌面、画面没变：系统不交完整的帧，这里就是「等不到」。
            Err(RecvTimeoutError::Timeout) => return CaptureEvent::Idle,
            Err(RecvTimeoutError::Disconnected) => {
                return CaptureEvent::Failed(SystemError::Other(
                    "the view stream output went away".to_string(),
                ));
            }
        };
        // SAFETY: 像素缓冲由 PixelBuffer 持有着，有效。
        let (width, height) = unsafe {
            (
                CVPixelBufferGetWidth(pixels.0),
                CVPixelBufferGetHeight(pixels.0),
            )
        };
        // 改尺寸前后的过渡帧：尺寸与编码器对不上的丢掉，不交给编码器。
        if (width, height) != (self.config.width as usize, self.config.height as usize) {
            return CaptureEvent::Idle;
        }
        let ts = self.timestamp();
        match self.encoder.encode(&pixels, ts) {
            Ok(Some((data, key))) => CaptureEvent::Frame(ViewFrame {
                data: crate::base64::encode(&data),
                key,
                ts,
            }),
            // 编码器这一帧没有输出（丢帧）：不是错误。
            Ok(None) => CaptureEvent::Idle,
            Err(error) => CaptureEvent::Failed(error),
        }
    }

    /// `kCGWindowIsOnscreen`：最小化、在别的桌面时为假；被别的窗口盖住仍为真（按窗口取流照样有画面）。
    /// 查不到窗口（正在关）也按不在屏上算，关掉由 `check_window` 报。
    fn on_screen(&self) -> bool {
        cg_window_facts(self.window_id).is_some_and(|facts| facts.on_screen)
    }
}

impl Drop for MacViewCapture {
    fn drop(&mut self) {
        // 停掉系统的取流再放回调对象（字段在 drop 返回之后才放）。
        stop_capture(&self.stream.0, self.window_id);
        log::info!("view capture window {}: released", self.window_id);
    }
}

// ---------- VideoToolbox 编码 ----------

/// 编码回调交出的一帧：Annex B 字节、是不是关键帧；编码失败为 VideoToolbox 的错误码。
type Encoded = Result<(Vec<u8>, bool), i32>;

/// 编码回调写、取流线程读的队列。回调在 VideoToolbox 的线程上，所以用锁。
#[derive(Default)]
struct EncoderSink {
    out: Mutex<VecDeque<Encoded>>,
}

/// 一个 H.264 编码会话（`VTCompressionSession`）。
///
/// 内存所有权：会话按创建规则拿到，丢弃时先 `Invalidate`（之后不再回调）再 release；回调的上下文
/// `sink` 是 `Box::into_raw` 交出去的指针，同样在 `Invalidate` 之后才收回释放。
struct Encoder {
    session: CFTypeRef,
    sink: *mut EncoderSink,
    /// 下一帧强制关键帧：每个新会话的第一帧（含改尺寸重建之后）。
    force_key: bool,
}

// SAFETY: VTCompressionSession 可以从任意线程调用；这里只在取流线程上调。`sink` 的读写都经 Mutex。
unsafe impl Send for Encoder {}

impl Encoder {
    fn new(width: u32, height: u32, fps: u32) -> Result<Encoder, SystemError> {
        let sink = Box::into_raw(Box::new(EncoderSink::default()));
        let mut session: CFTypeRef = std::ptr::null();
        // SAFETY: 尺寸与回调都有效；`sink` 在会话的整个生命周期内有效（见 Drop）。
        let status = unsafe {
            VTCompressionSessionCreate(
                std::ptr::null(),
                width as i32,
                height as i32,
                CODEC_TYPE_H264,
                std::ptr::null(),
                std::ptr::null(),
                std::ptr::null(),
                Some(on_encoded),
                sink.cast(),
                &mut session,
            )
        };
        if status != 0 || session.is_null() {
            // SAFETY: 会话没建成，回调不会再用 `sink`，收回释放。
            drop(unsafe { Box::from_raw(sink) });
            return Err(SystemError::Other(format!(
                "could not create the H.264 encoder: status {status}"
            )));
        }
        let encoder = Encoder {
            session,
            sink,
            force_key: true,
        };
        let fps = i32::try_from(fps).unwrap_or(30);
        // SAFETY: 键都是框架里的全局常量；值是本函数里建的 CF 对象，设完由包装释放（VideoToolbox 自己会 retain）。
        unsafe {
            let set = |key: CFStringRef, value: CFType| {
                let status = VTSessionSetProperty(session, key, value.as_CFTypeRef());
                if status != 0 {
                    log::warn!("H.264 encoder property rejected: status {status}");
                }
            };
            set(
                kVTCompressionPropertyKey_RealTime,
                CFBoolean::true_value().as_CFType(),
            );
            set(
                kVTCompressionPropertyKey_AllowFrameReordering,
                CFBoolean::false_value().as_CFType(),
            );
            // 与解码配置里的编码串（`h264::VIEW_CODEC`，High 5.0）同一档，两处一起改。
            set(
                kVTCompressionPropertyKey_ProfileLevel,
                CFString::wrap_under_get_rule(kVTProfileLevel_H264_High_5_0).as_CFType(),
            );
            set(
                kVTCompressionPropertyKey_ExpectedFrameRate,
                CFNumber::from(fps).as_CFType(),
            );
            set(
                kVTCompressionPropertyKey_MaxKeyFrameInterval,
                CFNumber::from((f64::from(fps) * KEY_FRAME_INTERVAL_SECONDS) as i32).as_CFType(),
            );
            set(
                kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration,
                CFNumber::from(KEY_FRAME_INTERVAL_SECONDS).as_CFType(),
            );
            set(
                kVTCompressionPropertyKey_AverageBitRate,
                CFNumber::from(AVERAGE_BIT_RATE).as_CFType(),
            );
            VTCompressionSessionPrepareToEncodeFrames(session);
        }
        Ok(encoder)
    }

    /// 同步编码一帧：交进去之后立刻要求编码器吐出全部已交的帧，编码回调在返回之前就把结果放进 `sink`。
    fn encode(
        &mut self,
        pixels: &PixelBuffer,
        ts: u64,
    ) -> Result<Option<(Vec<u8>, bool)>, SystemError> {
        let properties = self.force_key.then(|| {
            // SAFETY: 框架里的全局常量。
            let key =
                unsafe { CFString::wrap_under_get_rule(kVTEncodeFrameOptionKey_ForceKeyFrame) };
            core_foundation::dictionary::CFDictionary::from_CFType_pairs(&[(
                key,
                CFBoolean::true_value().as_CFType(),
            )])
        });
        let pts = CMTime::new(i64::try_from(ts).unwrap_or(i64::MAX), 1_000_000);
        // SAFETY: 会话与像素缓冲都有效；帧属性字典在调用期间由 `properties` 持有。
        let status = unsafe {
            let status = VTCompressionSessionEncodeFrame(
                self.session,
                pixels.0,
                pts,
                CMTime::INVALID,
                properties
                    .as_ref()
                    .map_or(std::ptr::null(), |dict| dict.as_concrete_TypeRef()),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            );
            if status == 0 {
                VTCompressionSessionCompleteFrames(self.session, CMTime::INVALID)
            } else {
                status
            }
        };
        if status != 0 {
            return Err(SystemError::Other(format!(
                "H.264 encoding failed: status {status}"
            )));
        }
        // SAFETY: `sink` 在会话有效期间一直有效。
        let sink = unsafe { &*self.sink };
        let encoded = sink
            .out
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .pop_front();
        match encoded {
            Some(Ok((data, key))) => {
                if key {
                    self.force_key = false;
                }
                Ok(Some((data, key)))
            }
            Some(Err(status)) => Err(SystemError::Other(format!(
                "H.264 encoder output failed: status {status}"
            ))),
            None => Ok(None),
        }
    }
}

impl Drop for Encoder {
    fn drop(&mut self) {
        // SAFETY: 先作废会话（之后不再有回调），再释放会话与回调上下文；两者都只在这里释放一次。
        unsafe {
            VTCompressionSessionInvalidate(self.session);
            CFRelease(self.session);
            drop(Box::from_raw(self.sink));
        }
    }
}

/// VideoToolbox 的编码输出回调：把一帧换成 Annex B 放进 `sink`。
///
/// 回调不拥有样本（get 规则），只读不释放。panic 不能穿过这里的 C 边界：只做不会 panic 的事。
unsafe extern "C" fn on_encoded(
    output_ref: *mut c_void,
    _source_frame_ref: *mut c_void,
    status: i32,
    _info_flags: u32,
    sample: *mut c_void,
) {
    // SAFETY: `output_ref` 是 `Encoder::new` 交出去的 `EncoderSink`，会话作废之前一直有效。
    let sink = unsafe { &*output_ref.cast::<EncoderSink>() };
    let encoded = if status != 0 {
        Err(status)
    } else if sample.is_null() {
        // 编码器丢了这一帧：没有输出也不是错误，`encode` 读不到结果就当没有这一帧。
        return;
    } else {
        // SAFETY: 系统交来的样本在回调期间有效。
        unsafe { annex_b(sample) }
    };
    sink.out
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .push_back(encoded);
}

/// 编码出的样本（AVCC：每个 NAL 单元前是大端的长度）换成 Annex B（每个 NAL 单元前是起始码）；
/// 关键帧前补上 SPS/PPS，解码器不用另拿 avcC 也能从任何一个关键帧开始解。
///
/// # Safety
/// `sample` 是有效的、编码器交出的 `CMSampleBufferRef`。
unsafe fn annex_b(sample: *mut c_void) -> Encoded {
    // SAFETY: 由调用方保证样本有效；格式描述、数据块归样本所有（get 规则），只读不释放。
    unsafe {
        let key = is_sync(sample);
        let format = CMSampleBufferGetFormatDescription(sample);
        let mut count = 0usize;
        let mut header_length: i32 = 4;
        let status = CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
            format,
            0,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &mut count,
            &mut header_length,
        );
        if status != 0 {
            return Err(status);
        }
        let mut out = Vec::new();
        if key {
            // 参数集原样取自编码器；SPS 换成写明没有帧重排的版本（见 `h264` 模块：不写的话 Chromium 的解码器
            // 按最大 DPB 推断重排窗口，每帧积压 16 帧才输出）。改写不了就照用原来的，画面照样能解，只是回到改之前的延迟。
            for index in 0..count {
                let mut pointer: *const u8 = std::ptr::null();
                let mut size = 0usize;
                let status = CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
                    format,
                    index,
                    &mut pointer,
                    &mut size,
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                );
                if status != 0 || pointer.is_null() {
                    return Err(status);
                }
                let set = std::slice::from_raw_parts(pointer, size);
                out.extend_from_slice(&START_CODE);
                match set.first().map(|header| header & 0x1F) {
                    Some(crate::h264::NAL_SPS) => match crate::h264::without_reordering(set) {
                        Some(rewritten) => out.extend_from_slice(&rewritten),
                        None => {
                            warn_sps_unchanged();
                            out.extend_from_slice(set);
                        }
                    },
                    _ => out.extend_from_slice(set),
                }
            }
        }
        let block = CMSampleBufferGetDataBuffer(sample);
        if block.is_null() {
            return Err(-1);
        }
        let length = CMBlockBufferGetDataLength(block);
        let mut data = vec![0u8; length];
        let status = CMBlockBufferCopyDataBytes(block, 0, length, data.as_mut_ptr().cast());
        if status != 0 {
            return Err(status);
        }
        let header = usize::try_from(header_length).unwrap_or(4).clamp(1, 4);
        let mut at = 0usize;
        while at + header <= length {
            let size = data[at..at + header]
                .iter()
                .fold(0usize, |size, byte| (size << 8) | usize::from(*byte));
            at += header;
            if size == 0 || at + size > length {
                break;
            }
            out.extend_from_slice(&START_CODE);
            out.extend_from_slice(&data[at..at + size]);
            at += size;
        }
        Ok((out, key))
    }
}

/// SPS 改写不了时记一次警告（每个关键帧都会走到这里，不去重会刷满日志）。在编码回调里调用，不能 panic。
fn warn_sps_unchanged() {
    static WARNED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    if !WARNED.swap(true, Ordering::Relaxed) {
        log::warn!(
            "could not mark the H.264 stream as non-reordering; the decoder may hold frames back"
        );
    }
}

/// 编码出的样本是不是关键帧：附件里没有 `NotSync`（或为假）就是。
///
/// # Safety
/// `sample` 是有效的 `CMSampleBufferRef`。
unsafe fn is_sync(sample: *mut c_void) -> bool {
    // SAFETY: 由调用方保证样本有效；附件数组与字典归样本所有，只读不释放。
    unsafe {
        let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, 0);
        if attachments.is_null() || CFArrayGetCount(attachments) == 0 {
            return true;
        }
        let info = CFArrayGetValueAtIndex(attachments, 0) as CFDictionaryRef;
        if info.is_null() {
            return true;
        }
        let not_sync = CFDictionaryGetValue(info, kCMSampleAttachmentKey_NotSync.cast());
        if not_sync.is_null() {
            return true;
        }
        !bool::from(CFBoolean::wrap_under_get_rule(not_sync as _))
    }
}

// ---------- 光标窗口 ----------

/// 显示着的光标窗口：光标编号 → 窗口号。排除光标窗口（`macos::on_screen_windows`、`macos::windows_at_point`）
/// 与 `System::cursor_windows` 在任意线程上读它，主线程上显示、收回时写它。
///
/// 只在很短的读写里拿着，拿着它时不去主线程（`on_main`）：主线程写它时别的线程不会正拿着它等主线程。
static CURSOR_WINDOW_NUMBERS: Mutex<BTreeMap<u64, u32>> = Mutex::new(BTreeMap::new());

fn cursor_numbers() -> MutexGuard<'static, BTreeMap<u64, u32>> {
    // 只存窗口号，没有要保持一致的中间状态：锁被毒化了照常用。
    CURSOR_WINDOW_NUMBERS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

/// 此刻显示着的全部光标窗口的窗口号，按光标编号排；没有时为空。
///
/// 读不到窗口号（登记成 0）的不列：CG 窗口列表里读不到窗口号的窗口也记成 0，列上会把它们一起滤掉。
/// 登记表里仍留着它，收回时靠它知道这个编号显示着。
pub(crate) fn cursor_window_numbers() -> Vec<u32> {
    cursor_numbers()
        .values()
        .copied()
        .filter(|number| *number != 0)
        .collect()
}

/// 一个光标窗口与它的几层图层。只在主线程上建、动（`thread_local`，也就只有主线程那一份）。
struct CursorWindow {
    window: Retained<AnyObject>,
    burst: Retained<AnyObject>,
    /// 上一次放的样子与目标窗口的位置：目标窗口没动、只是落点变了才播位移动画；窗口被拖着走时直接跟上。
    last: Option<(CursorOverlay, cu_protocol::Rect)>,
    visible: bool,
}

thread_local! {
    /// 光标编号 → 它的光标窗口。几个对话同时用电脑时各有一个；收回就从这里拿掉并释放，不留着复用。
    static CURSORS: RefCell<BTreeMap<u64, CursorWindow>> = const { RefCell::new(BTreeMap::new()) };
}

/// 显示或挪动 `slot` 号光标窗口（`System::show_cursor_overlay` 的 macOS 实现）。这个编号还没有光标窗口就建一个。
pub(crate) fn show_overlay(slot: CursorSlot, overlay: CursorOverlay) -> Result<(), SystemError> {
    let target = cg_window_facts(overlay.above).ok_or(SystemError::WindowUnavailable)?;
    on_main(move || {
        autoreleasepool(|_| {
            CURSORS.with(|cell| {
                let mut cursors = cell.borrow_mut();
                let cursor = match cursors.entry(slot.0) {
                    Entry::Occupied(entry) => entry.into_mut(),
                    Entry::Vacant(entry) => entry.insert(create_cursor_window()?),
                };
                cursor.place(overlay, target.bounds, target.layer);
                // 放好、排到目标窗口上一层之后才登记窗口号：从这一刻起它在屏幕上，排除光标窗口要算上它。
                let number = cursor.number();
                cursor_numbers().insert(slot.0, number);
                Ok(())
            })
        })
    })
}

/// 收回 `slot` 号光标窗口并释放它（`System::hide_cursor_overlay` 的 macOS 实现）。这个编号没显示时什么都不做。
pub(crate) fn hide_overlay(slot: CursorSlot) {
    // 没显示就不去主线程：跟随线程在目标窗口藏着时也会走到这里。
    let shown = cursor_numbers().contains_key(&slot.0);
    if !shown {
        return;
    }
    on_main(move || {
        let cursor = CURSORS.with(|cell| cell.borrow_mut().remove(&slot.0));
        if let Some(cursor) = cursor {
            cursor.close();
        }
        // 窗口从屏幕上拿掉之后才去掉窗口号：排除光标窗口不会漏掉一个还在屏幕上的光标。
        cursor_numbers().remove(&slot.0);
    });
}

/// 建光标窗口：透明、不接鼠标、无阴影、不进窗口循环、跟着当前桌面，内容是三层图层（外圈、扩散圈、圆点）。
fn create_cursor_window() -> Result<CursorWindow, SystemError> {
    let size = CURSOR_WINDOW_SIZE;
    let rect = CGRect {
        origin: CGPoint { x: 0.0, y: 0.0 },
        size: CGSize {
            width: size,
            height: size,
        },
    };
    // SAFETY: 都在主线程上（调用方经 `on_main`）；参数类型与 AppKit、Core Animation 的声明一致。
    unsafe {
        let allocated: Allocated<AnyObject> = msg_send![class!(NSWindow), alloc];
        // 无边框（0）、缓冲（2）、不延迟。
        let window: Option<Retained<AnyObject>> = msg_send![
            allocated,
            initWithContentRect: rect,
            styleMask: 0usize,
            backing: 2usize,
            defer: false
        ];
        let window = window
            .ok_or_else(|| SystemError::Other("could not create the cursor window".to_string()))?;
        let clear: Retained<AnyObject> = msg_send![class!(NSColor), clearColor];
        let () = msg_send![&*window, setOpaque: false];
        let () = msg_send![&*window, setBackgroundColor: &*clear];
        let () = msg_send![&*window, setHasShadow: false];
        // 点击穿透到下面的窗口：用户点在光标上算点在目标应用上，小程序投的原始点击也一样。
        let () = msg_send![&*window, setIgnoresMouseEvents: true];
        let () = msg_send![&*window, setReleasedWhenClosed: false];
        // 跟着当前桌面（canJoinAllSpaces 1）、不随 Exposé 移动（stationary 16）、不进 Cmd+` 的窗口循环
        // （ignoresCycle 64）、可以放在全屏窗口旁边（fullScreenAuxiliary 256）。
        let () = msg_send![&*window, setCollectionBehavior: 1usize | 16 | 64 | 256];
        // 不播系统的出现动画（NSWindowAnimationBehaviorNone = 2）。
        let () = msg_send![&*window, setAnimationBehavior: 2isize];
        // 参与屏幕共享（NSWindowSharingReadOnly = 1，即系统默认值；写明是为了不被误改回「不共享」）：用户经远程看屏幕时
        // 要看得到光标。按窗口截图、按窗口取流只抓被控的那一个窗口，截不到它。
        let () = msg_send![&*window, setSharingType: 1usize];
        let view: Retained<AnyObject> = msg_send![&*window, contentView];
        let () = msg_send![&*view, setWantsLayer: true];
        let root: Retained<AnyObject> = msg_send![&*view, layer];

        let center = size / 2.0;
        let halo = circle_layer(center, CURSOR_HALO, PRIMARY_RGB, CURSOR_HALO_OPACITY, None);
        let burst = circle_layer(center, CURSOR_HALO, PRIMARY_RGB, CURSOR_HALO_OPACITY, None);
        // 扩散圈平时看不见，只在点击时播一次动画。
        let () = msg_send![&*burst, setOpacity: 0.0f32];
        // 圆点：12 点实心主色，外面 2 点白描边（图层的描边画在边界里，所以图层取 16 点）。
        let dot = circle_layer(
            center,
            CURSOR_DOT + 2.0 * CURSOR_DOT_BORDER,
            PRIMARY_RGB,
            1.0,
            Some(CURSOR_DOT_BORDER),
        );
        let () = msg_send![&*root, addSublayer: &*halo];
        let () = msg_send![&*root, addSublayer: &*burst];
        let () = msg_send![&*root, addSublayer: &*dot];
        Ok(CursorWindow {
            window,
            burst,
            last: None,
            visible: false,
        })
    }
}

/// 一个圆形图层：中心在 `center`（窗口内），直径 `diameter`，主色按 `alpha` 填充；给了 `border` 就加白描边。
///
/// # Safety
/// 在主线程上调用。
unsafe fn circle_layer(
    center: f64,
    diameter: f64,
    (red, green, blue): (f64, f64, f64),
    alpha: f64,
    border: Option<f64>,
) -> Retained<AnyObject> {
    // SAFETY: 由调用方保证在主线程；颜色按创建规则拿到，交给图层（图层自己 retain）之后释放。
    unsafe {
        let layer: Retained<AnyObject> = msg_send![class!(CALayer), layer];
        let frame = CGRect {
            origin: CGPoint {
                x: center - diameter / 2.0,
                y: center - diameter / 2.0,
            },
            size: CGSize {
                width: diameter,
                height: diameter,
            },
        };
        let () = msg_send![&*layer, setFrame: frame];
        let () = msg_send![&*layer, setCornerRadius: diameter / 2.0];
        let fill = CGColorCreateSRGB(red, green, blue, alpha);
        let () = msg_send![&*layer, setBackgroundColor: fill.cast_const()];
        CGColorRelease(fill);
        if let Some(width) = border {
            let white = CGColorCreateSRGB(1.0, 1.0, 1.0, 1.0);
            let () = msg_send![&*layer, setBorderWidth: width];
            let () = msg_send![&*layer, setBorderColor: white.cast_const()];
            CGColorRelease(white);
        }
        layer
    }
}

impl CursorWindow {
    /// 按 `overlay` 放光标：位置、层级（紧贴目标窗口上一层）、透明度，必要时播一次点击扩散。
    fn place(&mut self, overlay: CursorOverlay, target: cu_protocol::Rect, layer: i64) {
        let frame = cocoa_frame(overlay.at);
        // 目标窗口没动、只是落点变了：动作挪动了光标，播位移动画；窗口被拖着走、第一次出现时直接放到位。
        let travel = self.visible
            && self.last.as_ref().is_some_and(|(last, last_target)| {
                last.above == overlay.above && *last_target == target && last.at != overlay.at
            });
        let fade = self.visible
            && self
                .last
                .as_ref()
                .is_some_and(|(last, _)| (last.opacity - overlay.opacity).abs() > f64::EPSILON);
        // SAFETY: 主线程上的有效窗口与图层；参数类型与 AppKit 的声明一致。
        unsafe {
            let window = &*self.window;
            // 与目标窗口同层（层号就是 NSWindowLevel），再紧贴在它上面一层：被别的窗口盖住时一起被盖住。
            let () = msg_send![window, setLevel: layer as isize];
            if travel {
                animate(CURSOR_TRAVEL_SECONDS, || {
                    let animator: Retained<AnyObject> = msg_send![window, animator];
                    let () = msg_send![&*animator, setFrame: frame, display: true];
                });
            } else {
                let () = msg_send![window, setFrame: frame, display: false];
            }
            if !self.visible {
                // 出现时从透明淡入到要的透明度（同浏览器光标「显隐只走透明度过渡」）。
                let () = msg_send![window, setAlphaValue: 0.0f64];
            }
            // NSWindowAbove = 1。
            let () = msg_send![window, orderWindow: 1isize, relativeTo: overlay.above as isize];
            if !self.visible || fade {
                animate(CURSOR_FADE_SECONDS, || {
                    let animator: Retained<AnyObject> = msg_send![window, animator];
                    let () = msg_send![&*animator, setAlphaValue: overlay.opacity];
                });
            }
            if overlay.pulse {
                self.play_burst();
            }
        }
        self.visible = true;
        self.last = Some((overlay, target));
    }

    /// 这个光标窗口的窗口号（与 CG 窗口列表里的 `kCGWindowNumber` 同一个号）。
    fn number(&self) -> u32 {
        // SAFETY: 主线程上的有效窗口。
        let number: isize = unsafe { msg_send![&*self.window, windowNumber] };
        u32::try_from(number).unwrap_or(0)
    }

    /// 收回并释放：从屏幕上拿掉、关掉窗口，图层随它一起释放。下次显示这个编号时重建。
    fn close(self) {
        // SAFETY: 主线程上的有效窗口。建窗口时关掉了「关掉即释放」（`setReleasedWhenClosed: false`），
        // `close` 不会替我们放掉引用，引用随 `self` 丢弃时放掉，不会多放一次。
        unsafe {
            let () = msg_send![&*self.window, orderOut: std::ptr::null::<AnyObject>()];
            let () = msg_send![&*self.window, close];
        }
    }

    /// 点击时外圈扩散一次：放大到 2.1 倍、同时淡出。模型值保持透明，动画结束就看不见。
    fn play_burst(&self) {
        // SAFETY: 主线程上的有效图层；动画对象都由 Core Animation 自己 retain。
        unsafe {
            let ease: Retained<AnyObject> = msg_send![
                class!(CAMediaTimingFunction),
                functionWithName: &*NSString::from_str("easeOut")
            ];
            for (path, from, to) in [
                ("transform.scale", 1.0f64, CURSOR_BURST_SCALE),
                ("opacity", 1.0f64, 0.0f64),
            ] {
                let animation: Retained<AnyObject> = msg_send![
                    class!(CABasicAnimation),
                    animationWithKeyPath: &*NSString::from_str(path)
                ];
                let (from, to) = (CFNumber::from(from), CFNumber::from(to));
                // CFNumber 与 NSNumber 免费桥接，按 ObjC 对象传。
                let from_object = &*(from.as_concrete_TypeRef() as *const AnyObject);
                let to_object = &*(to.as_concrete_TypeRef() as *const AnyObject);
                let () = msg_send![&*animation, setFromValue: from_object];
                let () = msg_send![&*animation, setToValue: to_object];
                let () = msg_send![&*animation, setDuration: CURSOR_BURST_SECONDS];
                let () = msg_send![&*animation, setTimingFunction: &*ease];
                let key = NSString::from_str(&format!("ftai.burst.{path}"));
                let () = msg_send![&*self.burst, addAnimation: &*animation, forKey: &*key];
            }
        }
    }
}

/// 在一组 `NSAnimationContext` 里执行 `change`：经 `animator` 改的属性按 `seconds` 过渡。
///
/// # Safety
/// 在主线程上调用。
unsafe fn animate(seconds: f64, change: impl FnOnce()) {
    // SAFETY: 由调用方保证在主线程。
    unsafe {
        let () = msg_send![class!(NSAnimationContext), beginGrouping];
        let context: Retained<AnyObject> = msg_send![class!(NSAnimationContext), currentContext];
        let () = msg_send![&*context, setDuration: seconds];
        change();
        let () = msg_send![class!(NSAnimationContext), endGrouping];
    }
}

/// 光标中心的屏幕坐标（左上角为原点，单位点）换成光标窗口在 Cocoa 坐标（主屏左下角为原点）里的 frame。
fn cocoa_frame(at: Point) -> CGRect {
    // SAFETY: 读主屏的范围，无副作用。
    let main_height = unsafe { CGDisplayBounds(CGMainDisplayID()) }.size.height;
    let half = CURSOR_WINDOW_SIZE / 2.0;
    CGRect {
        origin: CGPoint {
            x: at.x - half,
            y: main_height - at.y - half,
        },
        size: CGSize {
            width: CURSOR_WINDOW_SIZE,
            height: CURSOR_WINDOW_SIZE,
        },
    }
}

// ---------- 应用图标 ----------

/// 应用包 `bundle` 的图标渲成 `size`×`size` 像素的 PNG（`System::app_icon_png` 的 macOS 实现）。
pub(crate) fn icon_png(bundle: &std::path::Path, size: u32) -> Result<Vec<u8>, SystemError> {
    let path = bundle
        .to_str()
        .ok_or_else(|| SystemError::Other("the app path is not UTF-8".to_string()))?
        .to_string();
    // NSWorkspace 与 NSImage 线程安全，但图标渲染要的绘图上下文在主线程上最稳，一起放到主线程。
    on_main(move || {
        autoreleasepool(|_| {
            let side = size as usize;
            // SAFETY: 在主线程上；参数类型与声明一致；CF 对象按创建规则交给包装，图标的 CGImage 归 NSImage 所有。
            unsafe {
                let workspace: Retained<AnyObject> =
                    msg_send![class!(NSWorkspace), sharedWorkspace];
                let icon: Option<Retained<AnyObject>> =
                    msg_send![&*workspace, iconForFile: &*NSString::from_str(&path)];
                let icon = icon.ok_or(SystemError::AppNotFound)?;
                // 按像素要图标的一份合适的表示（size 点 × 1 倍），再画进同样大小的位图里缩放。
                let mut proposed = CGRect {
                    origin: CGPoint { x: 0.0, y: 0.0 },
                    size: CGSize {
                        width: f64::from(size),
                        height: f64::from(size),
                    },
                };
                let image: *mut OpaqueImage = msg_send![
                    &*icon,
                    CGImageForProposedRect: &raw mut proposed,
                    context: std::ptr::null::<AnyObject>(),
                    hints: std::ptr::null::<AnyObject>()
                ];
                if image.is_null() {
                    return Err(SystemError::Other("the app icon has no image".to_string()));
                }
                let space = CFType::wrap_under_create_rule(CGColorSpaceCreateDeviceRGB());
                let context = CGBitmapContextCreate(
                    std::ptr::null_mut(),
                    side,
                    side,
                    8,
                    0,
                    space.as_CFTypeRef(),
                    CG_IMAGE_ALPHA_PREMULTIPLIED_LAST,
                );
                if context.is_null() {
                    return Err(SystemError::Other(
                        "could not create the icon bitmap".to_string(),
                    ));
                }
                let context = CFType::wrap_under_create_rule(context);
                CGContextSetInterpolationQuality(context.as_CFTypeRef(), CG_INTERPOLATION_HIGH);
                // `CGImageForProposedRect:` 可能改写传进去的矩形：画的时候另给一份整张位图的范围。
                let whole = CGRect {
                    origin: CGPoint { x: 0.0, y: 0.0 },
                    size: CGSize {
                        width: f64::from(size),
                        height: f64::from(size),
                    },
                };
                CGContextDrawImage(context.as_CFTypeRef(), whole, image);
                let rendered = CGBitmapContextCreateImage(context.as_CFTypeRef());
                if rendered.is_null() {
                    return Err(SystemError::Other("could not render the icon".to_string()));
                }
                encode_png(&CFType::wrap_under_create_rule(rendered))
            }
        })
    })
}

// ---------- 编码（objc2 的结构体编码） ----------

// SAFETY: 与 `CGPoint` / `CGSize` / `CGRect`（`@encode` 为 `{CGPoint=dd}`、`{CGSize=dd}`、
// `{CGRect={CGPoint=dd}{CGSize=dd}}`）的内存布局与编码一致。NSPoint、NSSize、NSRect 在 64 位上就是它们。
unsafe impl Encode for CGPoint {
    const ENCODING: Encoding = Encoding::Struct("CGPoint", &[f64::ENCODING, f64::ENCODING]);
}
unsafe impl RefEncode for CGPoint {
    const ENCODING_REF: Encoding = Encoding::Pointer(&Self::ENCODING);
}
unsafe impl Encode for CGSize {
    const ENCODING: Encoding = Encoding::Struct("CGSize", &[f64::ENCODING, f64::ENCODING]);
}
unsafe impl RefEncode for CGSize {
    const ENCODING_REF: Encoding = Encoding::Pointer(&Self::ENCODING);
}
unsafe impl Encode for CGRect {
    const ENCODING: Encoding = Encoding::Struct("CGRect", &[CGPoint::ENCODING, CGSize::ENCODING]);
}
unsafe impl RefEncode for CGRect {
    const ENCODING_REF: Encoding = Encoding::Pointer(&Self::ENCODING);
}

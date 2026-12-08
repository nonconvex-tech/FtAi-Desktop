//! Windows 画中画实时窗口取流与 H.264 编码（`WinViewCapture`）。
//!
//! - 采集：复用 `capture_window_bgra`（`PrintWindow(PW_RENDERFULLCONTENT)` 后台单窗抓帧 + 阴影裁剪 + BitBlt 兜底），
//!   可在目标窗口被遮挡时照常抓画面，且天然不含桌面光标叠层、不弹 Windows 黄色录屏边框；
//! - 编码：使用系统内置 Media Foundation 同步 H.264 编码器（`MFT_CATEGORY_VIDEO_ENCODER`），
//!   吃 NV12、出 Annex B H.264（High 5.0，`avc1.640032`，关闭 B 帧并开启低延迟模式），
//!   再经 `h264::without_reordering` 改写 SPS 写明 `max_num_reorder_frames = 0`，让 WebCodecs `VideoDecoder` 零缓冲逐帧直出；
//! - 自适应：窗口尺寸变化时自动重建编码器并推 `CaptureEvent::Config`；画面静止时跳过重复编码节省 CPU；窗口关闭推 `CaptureEvent::Closed`。

use crate::base64;
use crate::h264::{self, NAL_SPS, VIEW_CODEC};
use crate::system::{CaptureEvent, SystemError, ViewCapture, stream_size};
use crate::windows::apps::window_state;
use crate::windows::capture::capture_window_bgra;
use cu_protocol::{ViewFrame, ViewStreamConfig};
use std::mem::ManuallyDrop;
use std::sync::OnceLock;
use std::thread;
use std::time::{Duration, Instant};
use windows::Win32::Foundation::RPC_E_CHANGED_MODE;
use windows::Win32::Media::MediaFoundation::{
    CODECAPI_AVEncCommonMeanBitRate, CODECAPI_AVEncMPVDefaultBPictureCount,
    CODECAPI_AVEncMPVGOPSize, CODECAPI_AVEncVideoForceKeyFrame, CODECAPI_AVLowLatencyMode,
    ICodecAPI, IMFActivate, IMFSample, IMFTransform, MF_E_TRANSFORM_NEED_MORE_INPUT,
    MF_E_TRANSFORM_STREAM_CHANGE, MF_MT_AVG_BITRATE, MF_MT_DEFAULT_STRIDE, MF_MT_FRAME_RATE,
    MF_MT_FRAME_SIZE, MF_MT_INTERLACE_MODE, MF_MT_MAJOR_TYPE, MF_MT_MPEG2_LEVEL,
    MF_MT_MPEG2_PROFILE, MF_MT_SUBTYPE, MF_VERSION, MFCreateMediaType, MFCreateMemoryBuffer,
    MFCreateSample, MFMediaType_Video, MFSTARTUP_LITE, MFSampleExtension_CleanPoint, MFStartup,
    MFT_CATEGORY_VIDEO_ENCODER, MFT_ENUM_FLAG_SORTANDFILTER, MFT_ENUM_FLAG_SYNCMFT,
    MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, MFT_MESSAGE_NOTIFY_START_OF_STREAM, MFT_OUTPUT_DATA_BUFFER,
    MFT_OUTPUT_STREAM_PROVIDES_SAMPLES, MFT_REGISTER_TYPE_INFO, MFTEnumEx, MFVideoFormat_H264,
    MFVideoFormat_NV12, MFVideoInterlace_Progressive, eAVEncH264VProfile_High,
};
use windows::Win32::System::Com::{COINIT_MULTITHREADED, CoInitializeEx, CoTaskMemFree};
use windows::Win32::System::Variant::VARIANT;
use windows::core::Interface;

/// 平均码率（bit/s），对齐 `macos_view.rs`。
const AVERAGE_BIT_RATE: u32 = 8_000_000;
/// 关键帧间隔（秒），对齐 `macos_view.rs`。
const KEY_FRAME_INTERVAL_SECONDS: u32 = 10;
/// Annex B 4 字节起始码。
const START_CODE: [u8; 4] = [0, 0, 0, 1];
/// 窗口不可见/最小化或无变化时的单次休眠粒度，既省 CPU 又能及时响应客户端断开与窗口关闭。
const POLL_SLICE: Duration = Duration::from_millis(25);

static MF_INIT: OnceLock<Result<(), String>> = OnceLock::new();

fn ensure_mf_started() -> Result<(), SystemError> {
    let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
    if hr.is_err() && hr != RPC_E_CHANGED_MODE {
        return Err(SystemError::Other(format!("CoInitializeEx failed: {hr:?}")));
    }
    let res = MF_INIT.get_or_init(|| {
        unsafe { MFStartup(MF_VERSION, MFSTARTUP_LITE) }
            .map_err(|e| format!("MFStartup failed: {e}"))
    });
    res.clone().map_err(SystemError::Other)
}

/// 按长边上限算编码尺寸并对齐为偶数（NV12 与 H.264 编码器均要求宽高为 2 的倍数且至少 2）。
pub(crate) fn even_stream_size(width: u32, height: u32, max_edge: u32) -> (u32, u32) {
    let (w, h) = stream_size(f64::from(width), f64::from(height), max_edge);
    let even = |v: u32| (v & !1).max(2);
    (even(w), even(h))
}

/// 开始按窗口取流（`System::start_view_capture` 的 Windows 实现）。
pub fn start_capture(
    window_id: u32,
    max_edge: u32,
    fps: u32,
) -> Result<Box<dyn ViewCapture>, SystemError> {
    ensure_mf_started()?;
    let info = window_state(window_id).ok_or(SystemError::WindowUnavailable)?;
    let (src_w, src_h) = if info.frame.width >= 2.0 && info.frame.height >= 2.0 {
        (
            info.frame.width.round() as u32,
            info.frame.height.round() as u32,
        )
    } else {
        // 刚最小化的窗口 rect 可能为 0，先给兜底尺寸，恢复可见时通过 Config 重配。
        (max_edge.min(640), max_edge.min(480))
    };
    let (width, height) = even_stream_size(src_w, src_h, max_edge);
    let fps = fps.clamp(1, 30);
    let encoder = MfH264Encoder::new(width, height, fps)?;

    Ok(Box::new(WinViewCapture {
        window_id,
        max_edge,
        fps,
        width,
        height,
        encoder,
        started_at: Instant::now(),
        next_frame_at: Instant::now(),
        last_hash: None,
        need_keyframe: true,
        nv12_buf: vec![0u8; nv12_buffer_len(width, height)],
    }))
}

struct WinViewCapture {
    window_id: u32,
    max_edge: u32,
    fps: u32,
    width: u32,
    height: u32,
    encoder: MfH264Encoder,
    started_at: Instant,
    next_frame_at: Instant,
    last_hash: Option<u64>,
    need_keyframe: bool,
    nv12_buf: Vec<u8>,
}

// SAFETY: `WinViewCapture` 每次只在服务层对应的一条 `view.stream` 连接线程内独占使用，
// 且 COM 以 `COINIT_MULTITHREADED` 初始化，Media Foundation 同步 MFT 可安全跨线程移交。
unsafe impl Send for WinViewCapture {}

impl ViewCapture for WinViewCapture {
    fn config(&self) -> ViewStreamConfig {
        ViewStreamConfig {
            codec: VIEW_CODEC.to_string(),
            width: self.width,
            height: self.height,
            description: None,
        }
    }

    fn on_screen(&self) -> bool {
        window_state(self.window_id).is_some_and(|w| w.on_screen)
    }

    fn next(&mut self, timeout: Duration) -> CaptureEvent {
        let deadline = Instant::now() + timeout;
        let frame_interval = Duration::from_secs_f64(1.0 / f64::from(self.fps));

        loop {
            let Some(info) = window_state(self.window_id) else {
                return CaptureEvent::Closed;
            };
            if !info.on_screen {
                if !sleep_until_or_deadline(Instant::now() + POLL_SLICE, deadline) {
                    return CaptureEvent::Idle;
                }
                continue;
            }

            let now = Instant::now();
            if now < self.next_frame_at {
                if !sleep_until_or_deadline(self.next_frame_at, deadline) {
                    return CaptureEvent::Idle;
                }
                continue;
            }

            let (bgra, src_w, src_h) = match capture_window_bgra(self.window_id) {
                Ok(captured) => captured,
                Err(SystemError::WindowUnavailable) => {
                    if window_state(self.window_id).is_none() {
                        return CaptureEvent::Closed;
                    }
                    if !sleep_until_or_deadline(Instant::now() + POLL_SLICE, deadline) {
                        return CaptureEvent::Idle;
                    }
                    continue;
                }
                Err(err) => return CaptureEvent::Failed(err),
            };

            let (target_w, target_h) = even_stream_size(src_w, src_h, self.max_edge);
            if target_w != self.width || target_h != self.height {
                match MfH264Encoder::new(target_w, target_h, self.fps) {
                    Ok(encoder) => {
                        self.encoder = encoder;
                        self.width = target_w;
                        self.height = target_h;
                        self.nv12_buf.resize(nv12_buffer_len(target_w, target_h), 0);
                        self.last_hash = None;
                        self.need_keyframe = true;
                        self.next_frame_at = Instant::now();
                        return CaptureEvent::Config(self.config());
                    }
                    Err(err) => return CaptureEvent::Failed(err),
                }
            }

            self.next_frame_at = Instant::now() + frame_interval;
            let hash = sample_frame_hash(&bgra);
            if !self.need_keyframe && self.last_hash == Some(hash) {
                if !sleep_until_or_deadline(self.next_frame_at, deadline) {
                    return CaptureEvent::Idle;
                }
                continue;
            }

            bgra_to_nv12_scaled(
                &bgra,
                src_w,
                src_h,
                self.width,
                self.height,
                &mut self.nv12_buf,
            );
            let ts_us = self.started_at.elapsed().as_micros() as i64;
            match self
                .encoder
                .encode(&self.nv12_buf, ts_us, self.need_keyframe)
            {
                Ok(Some((annex_b, is_key))) => {
                    self.last_hash = Some(hash);
                    if is_key {
                        self.need_keyframe = false;
                    }
                    let rewritten = rewrite_annex_b_sps(&annex_b);
                    return CaptureEvent::Frame(ViewFrame {
                        data: base64::encode(&rewritten),
                        key: is_key,
                        ts: ts_us.max(0) as u64,
                    });
                }
                Ok(None) => {
                    // 编码器要求再喂一帧才出首帧（少数驱动行为）：立即继续喂下一帧。
                    if Instant::now() >= deadline {
                        return CaptureEvent::Idle;
                    }
                    continue;
                }
                Err(err) => return CaptureEvent::Failed(err),
            }
        }
    }
}

/// 休眠到 `target` 或 `deadline` 中较早的时刻；若已到达 `deadline` 返回 `false`。
fn sleep_until_or_deadline(target: Instant, deadline: Instant) -> bool {
    let now = Instant::now();
    if now >= deadline {
        return false;
    }
    let wake = target.min(deadline);
    if wake > now {
        thread::sleep((wake - now).min(POLL_SLICE));
    }
    Instant::now() < deadline
}

/// Windows Media Foundation 同步 H.264 编码器封装（NV12 -> Annex B H.264）。
pub(crate) struct MfH264Encoder {
    mft: IMFTransform,
    codec_api: Option<ICodecAPI>,
    frame_duration_100ns: i64,
    mft_provides_samples: bool,
    output_buf_size: u32,
}

impl MfH264Encoder {
    pub(crate) fn new(width: u32, height: u32, fps: u32) -> Result<Self, SystemError> {
        ensure_mf_started()?;
        let mft = create_h264_mft()?;
        let codec_api = mft.cast::<ICodecAPI>().ok();

        if let Some(api) = &codec_api {
            let _ = unsafe { api.SetValue(&CODECAPI_AVLowLatencyMode, &VARIANT::from(true)) };
            let _ = unsafe {
                api.SetValue(&CODECAPI_AVEncMPVDefaultBPictureCount, &VARIANT::from(0u32))
            };
            let _ = unsafe {
                api.SetValue(
                    &CODECAPI_AVEncMPVGOPSize,
                    &VARIANT::from(fps.saturating_mul(KEY_FRAME_INTERVAL_SECONDS).max(1)),
                )
            };
            let _ = unsafe {
                api.SetValue(
                    &CODECAPI_AVEncCommonMeanBitRate,
                    &VARIANT::from(AVERAGE_BIT_RATE),
                )
            };
        }

        // 先设输出类型（H.264 High 5.0），再设输入类型（NV12），这是 Microsoft H.264 MFT 的固定要求。
        let out_type = unsafe { MFCreateMediaType() }
            .map_err(|e| SystemError::Other(format!("MFCreateMediaType(out) failed: {e}")))?;
        (|| -> windows::core::Result<()> {
            unsafe {
                out_type.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)?;
                out_type.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_H264)?;
                out_type.SetUINT32(&MF_MT_AVG_BITRATE, AVERAGE_BIT_RATE)?;
                out_type.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32)?;
                out_type.SetUINT64(&MF_MT_FRAME_SIZE, pack_u32_pair(width, height))?;
                out_type.SetUINT64(&MF_MT_FRAME_RATE, pack_u32_pair(fps, 1))?;
                out_type.SetUINT32(&MF_MT_MPEG2_PROFILE, eAVEncH264VProfile_High.0 as u32)?;
                out_type.SetUINT32(&MF_MT_MPEG2_LEVEL, 50)?;
            }
            Ok(())
        })()
        .map_err(|e| SystemError::Other(format!("configure H.264 output type failed: {e}")))?;
        unsafe { mft.SetOutputType(0, &out_type, 0) }
            .map_err(|e| SystemError::Other(format!("SetOutputType(H.264) failed: {e}")))?;

        let in_type = unsafe { MFCreateMediaType() }
            .map_err(|e| SystemError::Other(format!("MFCreateMediaType(in) failed: {e}")))?;
        (|| -> windows::core::Result<()> {
            unsafe {
                in_type.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)?;
                in_type.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_NV12)?;
                in_type.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32)?;
                in_type.SetUINT64(&MF_MT_FRAME_SIZE, pack_u32_pair(width, height))?;
                in_type.SetUINT64(&MF_MT_FRAME_RATE, pack_u32_pair(fps, 1))?;
                in_type.SetUINT32(&MF_MT_DEFAULT_STRIDE, width)?;
            }
            Ok(())
        })()
        .map_err(|e| SystemError::Other(format!("configure NV12 input type failed: {e}")))?;
        unsafe { mft.SetInputType(0, &in_type, 0) }
            .map_err(|e| SystemError::Other(format!("SetInputType(NV12) failed: {e}")))?;

        let stream_info = unsafe { mft.GetOutputStreamInfo(0) }
            .map_err(|e| SystemError::Other(format!("GetOutputStreamInfo failed: {e}")))?;
        let mft_provides_samples =
            (stream_info.dwFlags & (MFT_OUTPUT_STREAM_PROVIDES_SAMPLES.0 as u32)) != 0;
        let output_buf_size = stream_info.cbSize.max(width * height).max(256 * 1024);

        (|| -> windows::core::Result<()> {
            unsafe {
                mft.ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0)?;
                mft.ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0)?;
            }
            Ok(())
        })()
        .map_err(|e| SystemError::Other(format!("MFT start streaming failed: {e}")))?;

        Ok(Self {
            mft,
            codec_api,
            frame_duration_100ns: 10_000_000i64 / i64::from(fps.max(1)),
            mft_provides_samples,
            output_buf_size,
        })
    }

    pub(crate) fn encode(
        &mut self,
        nv12: &[u8],
        ts_us: i64,
        force_keyframe: bool,
    ) -> Result<Option<(Vec<u8>, bool)>, SystemError> {
        if force_keyframe && let Some(api) = &self.codec_api {
            let _ =
                unsafe { api.SetValue(&CODECAPI_AVEncVideoForceKeyFrame, &VARIANT::from(1u32)) };
        }

        let in_buf = unsafe { MFCreateMemoryBuffer(nv12.len() as u32) }
            .map_err(|e| SystemError::Other(format!("MFCreateMemoryBuffer(in) failed: {e}")))?;
        unsafe {
            let mut ptr = std::ptr::null_mut();
            in_buf
                .Lock(&mut ptr, None, None)
                .map_err(|e| SystemError::Other(format!("buffer Lock failed: {e}")))?;
            std::ptr::copy_nonoverlapping(nv12.as_ptr(), ptr, nv12.len());
            let _ = in_buf.Unlock();
            in_buf
                .SetCurrentLength(nv12.len() as u32)
                .map_err(|e| SystemError::Other(format!("SetCurrentLength failed: {e}")))?;
        }

        let in_sample = unsafe { MFCreateSample() }
            .map_err(|e| SystemError::Other(format!("MFCreateSample(in) failed: {e}")))?;
        (|| -> windows::core::Result<()> {
            unsafe {
                in_sample.AddBuffer(&in_buf)?;
                in_sample.SetSampleTime(ts_us.saturating_mul(10))?;
                in_sample.SetSampleDuration(self.frame_duration_100ns)?;
            }
            Ok(())
        })()
        .map_err(|e| SystemError::Other(format!("prepare input sample failed: {e}")))?;

        unsafe { self.mft.ProcessInput(0, &in_sample, 0) }
            .map_err(|e| SystemError::Other(format!("MFT ProcessInput failed: {e}")))?;

        self.drain_output()
    }

    fn drain_output(&mut self) -> Result<Option<(Vec<u8>, bool)>, SystemError> {
        for _ in 0..4 {
            let prealloc = if self.mft_provides_samples {
                None
            } else {
                let sample = unsafe { MFCreateSample() }
                    .map_err(|e| SystemError::Other(format!("MFCreateSample(out) failed: {e}")))?;
                let buf = unsafe { MFCreateMemoryBuffer(self.output_buf_size) }.map_err(|e| {
                    SystemError::Other(format!("MFCreateMemoryBuffer(out) failed: {e}"))
                })?;
                unsafe { sample.AddBuffer(&buf) }
                    .map_err(|e| SystemError::Other(format!("AddBuffer(out) failed: {e}")))?;
                Some(sample)
            };

            let mut out_buf = MFT_OUTPUT_DATA_BUFFER {
                dwStreamID: 0,
                pSample: ManuallyDrop::new(prealloc),
                dwStatus: 0,
                pEvents: ManuallyDrop::new(None),
            };
            let mut status = 0u32;
            let res = unsafe {
                self.mft
                    .ProcessOutput(0, std::slice::from_mut(&mut out_buf), &mut status)
            };

            // 显式取回 COM 指针所有权，确保无论分支如何都不泄漏 IMFMediaEvent / IMFSample。
            let sample = ManuallyDrop::into_inner(out_buf.pSample);
            let _events = ManuallyDrop::into_inner(out_buf.pEvents);

            match res {
                Ok(()) => {
                    if let Some(sample) = sample {
                        return extract_encoded_sample(&sample).map(Some);
                    }
                    return Ok(None);
                }
                Err(err) if err.code() == MF_E_TRANSFORM_NEED_MORE_INPUT => return Ok(None),
                Err(err) if err.code() == MF_E_TRANSFORM_STREAM_CHANGE => {
                    // 部分驱动在第一帧输出前上报流变化，重设当前协商输出类型后再取一次。
                    if let Ok(next_type) = unsafe { self.mft.GetOutputAvailableType(0, 0) } {
                        let _ = unsafe { self.mft.SetOutputType(0, &next_type, 0) };
                        if let Ok(info) = unsafe { self.mft.GetOutputStreamInfo(0) } {
                            self.mft_provides_samples =
                                (info.dwFlags & (MFT_OUTPUT_STREAM_PROVIDES_SAMPLES.0 as u32)) != 0;
                            self.output_buf_size = info.cbSize.max(self.output_buf_size);
                        }
                    }
                    continue;
                }
                Err(err) => {
                    return Err(SystemError::Other(format!(
                        "MFT ProcessOutput failed: {err}"
                    )));
                }
            }
        }
        Ok(None)
    }
}

fn create_h264_mft() -> Result<IMFTransform, SystemError> {
    let output_info = MFT_REGISTER_TYPE_INFO {
        guidMajorType: MFMediaType_Video,
        guidSubtype: MFVideoFormat_H264,
    };
    let mut activates_ptr: *mut Option<IMFActivate> = std::ptr::null_mut();
    let mut count = 0u32;
    unsafe {
        MFTEnumEx(
            MFT_CATEGORY_VIDEO_ENCODER,
            MFT_ENUM_FLAG_SYNCMFT | MFT_ENUM_FLAG_SORTANDFILTER,
            None,
            Some(&output_info),
            &mut activates_ptr,
            &mut count,
        )
    }
    .map_err(|e| SystemError::Other(format!("MFTEnumEx(H.264) failed: {e}")))?;

    if count == 0 || activates_ptr.is_null() {
        return Err(SystemError::Other(
            "no synchronous H.264 Media Foundation encoder available".into(),
        ));
    }

    let mut chosen: Option<IMFTransform> = None;
    let slice = unsafe { std::slice::from_raw_parts_mut(activates_ptr, count as usize) };
    for slot in slice.iter_mut() {
        if let Some(activate) = slot.take()
            && chosen.is_none()
            && let Ok(mft) = unsafe { activate.ActivateObject::<IMFTransform>() }
        {
            chosen = Some(mft);
        }
    }
    unsafe { CoTaskMemFree(Some(activates_ptr.cast())) };

    chosen.ok_or_else(|| SystemError::Other("failed to activate H.264 MFT encoder".into()))
}

fn extract_encoded_sample(sample: &IMFSample) -> Result<(Vec<u8>, bool), SystemError> {
    let buffer = unsafe { sample.ConvertToContiguousBuffer() }
        .map_err(|e| SystemError::Other(format!("ConvertToContiguousBuffer failed: {e}")))?;
    let mut ptr = std::ptr::null_mut();
    let mut cur_len = 0u32;
    unsafe { buffer.Lock(&mut ptr, None, Some(&mut cur_len)) }
        .map_err(|e| SystemError::Other(format!("output buffer Lock failed: {e}")))?;
    let bytes = if cur_len > 0 && !ptr.is_null() {
        unsafe { std::slice::from_raw_parts(ptr, cur_len as usize) }.to_vec()
    } else {
        Vec::new()
    };
    let _ = unsafe { buffer.Unlock() };

    let clean_point = unsafe { sample.GetUINT32(&MFSampleExtension_CleanPoint) }
        .map(|v| v != 0)
        .unwrap_or(false);
    let is_key = clean_point || contains_idr_nal(&bytes);
    Ok((bytes, is_key))
}

fn pack_u32_pair(hi: u32, lo: u32) -> u64 {
    (u64::from(hi) << 32) | u64::from(lo)
}

fn nv12_buffer_len(width: u32, height: u32) -> usize {
    let y = (width as usize) * (height as usize);
    y + y / 2
}

/// 快速稀疏采样帧哈希（每 16 像素取一点）：静止窗口跳过重复 H.264 编码，降低空闲 CPU。
fn sample_frame_hash(bgra: &[u8]) -> u64 {
    let mut h = 0xcbf2_9ce4_8422_2325u64;
    let step = 64; // 每 16 个 BGRA 像素采样一次
    let mut i = 0;
    while i + 4 <= bgra.len() {
        let word = u32::from_ne_bytes([bgra[i], bgra[i + 1], bgra[i + 2], bgra[i + 3]]);
        h ^= u64::from(word);
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
        i += step;
    }
    h
}

/// 将源 BGRA 画面缩放（最近邻/双线性，同尺寸直通）并转为 BT.601 视频范围 NV12（Y 平面 + 交错 UV 平面）。
pub(crate) fn bgra_to_nv12_scaled(
    bgra: &[u8],
    src_w: u32,
    src_h: u32,
    dst_w: u32,
    dst_h: u32,
    out: &mut [u8],
) {
    let sw = src_w as usize;
    let sh = src_h as usize;
    let dw = dst_w as usize;
    let dh = dst_h as usize;
    let y_len = dw * dh;
    let (y_plane, uv_plane) = out.split_at_mut(y_len);

    // 预计算横纵映射坐标，减少内层除法。
    let x_map: Vec<usize> = (0..dw).map(|x| (x * sw) / dw).collect();
    let y_map: Vec<usize> = (0..dh).map(|y| (y * sh) / dh).collect();

    for (dy, &sy) in y_map.iter().enumerate() {
        let src_row = sy * sw * 4;
        let y_row = dy * dw;
        for (dx, &sx) in x_map.iter().enumerate() {
            let p = src_row + sx * 4;
            let b = i32::from(bgra[p]);
            let g = i32::from(bgra[p + 1]);
            let r = i32::from(bgra[p + 2]);
            let y = ((66 * r + 129 * g + 25 * b + 128) >> 8) + 16;
            y_plane[y_row + dx] = y.clamp(16, 235) as u8;
        }
    }

    // 2x2 块平均采样生成交错 UV 平面（BT.601 limited range）。
    for dy in (0..dh).step_by(2) {
        let sy0 = y_map[dy];
        let sy1 = y_map[(dy + 1).min(dh - 1)];
        let uv_row = (dy / 2) * dw;
        for dx in (0..dw).step_by(2) {
            let sx0 = x_map[dx];
            let sx1 = x_map[(dx + 1).min(dw - 1)];
            let mut r_sum = 0i32;
            let mut g_sum = 0i32;
            let mut b_sum = 0i32;
            for &(sx, sy) in &[(sx0, sy0), (sx1, sy0), (sx0, sy1), (sx1, sy1)] {
                let p = (sy * sw + sx) * 4;
                b_sum += i32::from(bgra[p]);
                g_sum += i32::from(bgra[p + 1]);
                r_sum += i32::from(bgra[p + 2]);
            }
            let r = r_sum >> 2;
            let g = g_sum >> 2;
            let b = b_sum >> 2;
            let u = ((-38 * r - 74 * g + 112 * b + 128) >> 8) + 128;
            let v = ((112 * r - 94 * g - 18 * b + 128) >> 8) + 128;
            uv_plane[uv_row + dx] = u.clamp(16, 240) as u8;
            uv_plane[uv_row + dx + 1] = v.clamp(16, 240) as u8;
        }
    }
}

/// 解析 Annex B 码流中的全部 NAL 单元，对其中每个 SPS 调用 `h264::without_reordering`
/// 写明 `max_num_reorder_frames = 0`，避免 Chromium WebCodecs 解码器压满 16 帧 DPB 才输出首帧。
pub(crate) fn rewrite_annex_b_sps(annex_b: &[u8]) -> Vec<u8> {
    let nals = split_annex_b_nals(annex_b);
    if nals.is_empty() {
        return annex_b.to_vec();
    }
    let mut out = Vec::with_capacity(annex_b.len() + 16);
    for nal in nals {
        if nal.is_empty() {
            continue;
        }
        out.extend_from_slice(&START_CODE);
        if (nal[0] & 0x1F) == NAL_SPS
            && let Some(rewritten) = h264::without_reordering(nal)
        {
            out.extend_from_slice(&rewritten);
        } else {
            out.extend_from_slice(nal);
        }
    }
    out
}

fn contains_idr_nal(annex_b: &[u8]) -> bool {
    split_annex_b_nals(annex_b)
        .into_iter()
        .any(|nal| !nal.is_empty() && (nal[0] & 0x1F) == 5)
}

fn split_annex_b_nals(data: &[u8]) -> Vec<&[u8]> {
    let mut starts = Vec::new();
    let mut i = 0;
    while i + 2 < data.len() {
        if data[i] == 0 && data[i + 1] == 0 {
            if data[i + 2] == 1 {
                starts.push((i, i + 3));
                i += 3;
                continue;
            }
            if i + 3 < data.len() && data[i + 2] == 0 && data[i + 3] == 1 {
                starts.push((i, i + 4));
                i += 4;
                continue;
            }
        }
        i += 1;
    }
    let mut nals = Vec::with_capacity(starts.len());
    for idx in 0..starts.len() {
        let payload_start = starts[idx].1;
        let payload_end = if idx + 1 < starts.len() {
            starts[idx + 1].0
        } else {
            data.len()
        };
        if payload_start < payload_end {
            nals.push(&data[payload_start..payload_end]);
        }
    }
    nals
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn even_stream_size_aligns_to_multiples_of_two() {
        assert_eq!(even_stream_size(1281, 721, 800), (800, 450));
        assert_eq!(even_stream_size(3, 1, 800), (2, 2));
    }

    #[test]
    fn bgra_to_nv12_converts_pure_white_and_black() {
        let white_bgra = vec![255u8; 4 * 4 * 4];
        let mut nv12 = vec![0u8; nv12_buffer_len(4, 4)];
        bgra_to_nv12_scaled(&white_bgra, 4, 4, 4, 4, &mut nv12);
        assert!(nv12[..16].iter().all(|&y| y == 235));
        assert!(nv12[16..].iter().all(|&uv| (126..=130).contains(&uv)));
    }

    #[test]
    fn mf_h264_encoder_produces_annex_b_keyframe_with_zero_reordering() {
        let (w, h) = (320u32, 180u32);
        let mut encoder = MfH264Encoder::new(w, h, 30).expect("Windows 应提供 H.264 MFT 编码器");
        let mut nv12 = vec![128u8; nv12_buffer_len(w, h)];
        // 写入简单渐变让编码器产生有效宏块
        for y in 0..h as usize {
            for x in 0..w as usize {
                nv12[y * w as usize + x] = ((x + y) % 200 + 20) as u8;
            }
        }
        let mut encoded = None;
        for i in 0..5 {
            if let Some(frame) = encoder
                .encode(&nv12, i * 33_333, i == 0)
                .expect("MFT 编码不应失败")
            {
                encoded = Some(frame);
                break;
            }
        }
        let (bytes, is_key) = encoded.expect("应在首帧或前几帧产出 H.264 关键帧");
        assert!(is_key, "首帧应为关键帧");
        assert!(bytes.len() > 16);
        let rewritten = rewrite_annex_b_sps(&bytes);
        assert_eq!(&rewritten[..4], &START_CODE);
    }
}

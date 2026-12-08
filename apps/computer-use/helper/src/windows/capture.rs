//! Windows 窗口截图与视觉兜底引擎（参考 `nashaofu/xcap` 与 `trycua/cua` 的混合截屏策略）：
//!
//! 1. **首选 `PrintWindow(hwnd, hdc, PW_RENDERFULLCONTENT)`**：
//!    - 可在后台/被遮挡状态下直接抓取目标窗口（含 DWM / DirectComposition / Chromium / Electron / GPUI / WPF），
//!      无需把窗口拉到前台打扰用户；
//!    - 对比 `GetWindowRect` 与 `DwmGetWindowAttribute(DWMWA_EXTENDED_FRAME_BOUNDS)`，精确裁掉
//!      Windows 10/11 不可见的 7px 阴影外框，确保截图像素与 `WindowInfo.frame` 1:1 严丝合缝
//!      （模型看图按 `scale` 换算点击坐标不会偏像素）。
//! 2. **黑帧检测 + 桌面 `BitBlt` 回退**：
//!    - 少数独占 GPU/Direct3D 窗口 `PrintWindow` 会返回失败或全零黑帧；
//!    - 检测到失败或全黑帧时，自动回退到从桌面 DC 截取 DWM 可视矩形，保证视觉模型总能拿到有效画面。
//! 3. **双线性缩放 + JPEG 编码**：
//!    - 超过 `max_edge` 时做高质量双线性缩放，并用轻量纯 Rust `jpeg-encoder`（质量 80）编码输出。

use crate::system::{CapturedImage, SystemError};
use crate::windows::apps::{hwnd_from_id, window_rect_px};
use jpeg_encoder::{ColorType, Encoder};
use std::time::Instant;
use windows::Win32::Foundation::{HWND, RECT};
use windows::Win32::Graphics::Gdi::{
    BI_RGB, BITMAPINFO, BITMAPINFOHEADER, BitBlt, CreateCompatibleBitmap, CreateCompatibleDC,
    DIB_RGB_COLORS, DeleteDC, DeleteObject, GetDC, GetDIBits, HBITMAP, HDC, ReleaseDC, SRCCOPY,
    SelectObject,
};
use windows::Win32::Storage::Xps::{PRINT_WINDOW_FLAGS, PrintWindow};
use windows::Win32::UI::WindowsAndMessaging::{GetWindowRect, IsIconic, IsWindow};

/// `PW_RENDERFULLCONTENT`（Win8.1+）：强制 DWM 把 DirectComposition / 硬件加速层合成进位图。
const PW_RENDERFULLCONTENT: PRINT_WINDOW_FLAGS = PRINT_WINDOW_FLAGS(0x0000_0002);
const JPEG_QUALITY: u8 = 80;

/// 抓取目标窗口去除 DWM 透明阴影后的原始 BGRA 像素与宽高（供静态截图与画中画实时取流共用）。
pub fn capture_window_bgra(window_id: u32) -> Result<(Vec<u8>, u32, u32), SystemError> {
    let hwnd = hwnd_from_id(window_id);
    if !unsafe { IsWindow(Some(hwnd)) }.as_bool() || unsafe { IsIconic(hwnd) }.as_bool() {
        return Err(SystemError::WindowUnavailable);
    }

    let mut raw_rect = RECT::default();
    if unsafe { GetWindowRect(hwnd, &mut raw_rect) }.is_err() {
        return Err(SystemError::WindowUnavailable);
    }
    let ext_rect = window_rect_px(hwnd).unwrap_or(raw_rect);
    let ext_w = (ext_rect.right - ext_rect.left).max(0) as u32;
    let ext_h = (ext_rect.bottom - ext_rect.top).max(0) as u32;
    if ext_w == 0 || ext_h == 0 {
        return Err(SystemError::WindowUnavailable);
    }

    // 1. 优先 PrintWindow(PW_RENDERFULLCONTENT) 后台抓取，并按 DWM 扩展边框裁掉透明阴影；
    //    返回实际裁剪后的 `(bgra, width, height)`，确保字节长度与宽高严格一致（避免缩放越界 panic）。
    let (bgra, width, height) = capture_via_print_window(hwnd, raw_rect, ext_rect)
        .filter(|(pixels, _, _)| !is_all_zero_or_black(pixels))
        // 2. 失败或全黑帧时，回退到桌面 BitBlt（参考 xcap/cua 兜底路径）。
        .or_else(|| capture_via_desktop_bitblt(ext_rect))
        .ok_or_else(|| SystemError::Other("failed to capture window pixels".into()))?;
    debug_assert_eq!(bgra.len(), width as usize * height as usize * 4);
    Ok((bgra, width, height))
}

pub fn capture_window(
    window_id: u32,
    max_edge: u32,
    deadline: Instant,
) -> Result<CapturedImage, SystemError> {
    if Instant::now() >= deadline {
        return Err(SystemError::Other("screenshot deadline exceeded".into()));
    }
    let (bgra, ext_w, ext_h) = capture_window_bgra(window_id)?;

    let mut rgb = bgra_to_rgb(&bgra);
    let mut width = ext_w;
    let mut height = ext_h;

    if max_edge > 0 && (width > max_edge || height > max_edge) {
        let (nw, nh) = fit_within(width, height, max_edge);
        rgb = resize_rgb_bilinear(&rgb, width, height, nw, nh);
        width = nw;
        height = nh;
    }

    let w_u16 = u16::try_from(width)
        .map_err(|_| SystemError::Other("captured width exceeds JPEG limit".into()))?;
    let h_u16 = u16::try_from(height)
        .map_err(|_| SystemError::Other("captured height exceeds JPEG limit".into()))?;

    let mut jpeg = Vec::with_capacity((width as usize * height as usize) / 4);
    let encoder = Encoder::new(&mut jpeg, JPEG_QUALITY);
    encoder
        .encode(&rgb, w_u16, h_u16, ColorType::Rgb)
        .map_err(|e| SystemError::Other(format!("jpeg encode failed: {e}")))?;

    Ok(CapturedImage {
        jpeg,
        width,
        height,
    })
}

/// 用 `PrintWindow(PW_RENDERFULLCONTENT)` 抓取整个窗口位图，再裁剪出 `ext_rect` 对应的真实画面区域，
/// 返回 `(bgra, width, height)`，其中 `bgra.len() == width * height * 4`。
fn capture_via_print_window(
    hwnd: HWND,
    raw_rect: RECT,
    ext_rect: RECT,
) -> Option<(Vec<u8>, u32, u32)> {
    let raw_w = raw_rect.right - raw_rect.left;
    let raw_h = raw_rect.bottom - raw_rect.top;
    if raw_w <= 0 || raw_h <= 0 {
        return None;
    }

    let full_bgra = unsafe {
        let hdc_screen = GetDC(None);
        if hdc_screen.0.is_null() {
            return None;
        }
        let hdc_mem = CreateCompatibleDC(Some(hdc_screen));
        let hbm = CreateCompatibleBitmap(hdc_screen, raw_w, raw_h);
        if hdc_mem.0.is_null() || hbm.0.is_null() {
            if !hbm.0.is_null() {
                let _ = DeleteObject(hbm.into());
            }
            if !hdc_mem.0.is_null() {
                let _ = DeleteDC(hdc_mem);
            }
            let _ = ReleaseDC(None, hdc_screen);
            return None;
        }
        let old = SelectObject(hdc_mem, hbm.into());
        let ok = PrintWindow(hwnd, hdc_mem, PW_RENDERFULLCONTENT).as_bool()
            || PrintWindow(hwnd, hdc_mem, PRINT_WINDOW_FLAGS(0)).as_bool();
        let pixels = if ok {
            read_dib_bgra(hdc_mem, hbm, raw_w, raw_h)
        } else {
            None
        };
        SelectObject(hdc_mem, old);
        let _ = DeleteObject(hbm.into());
        let _ = DeleteDC(hdc_mem);
        let _ = ReleaseDC(None, hdc_screen);
        pixels
    }?;

    crop_bgra(full_bgra, raw_rect, ext_rect)
}

/// 计算 DWM 可视区域在 `raw_rect` 位图里的钳位偏移与尺寸，裁掉 Win10/11 不可见阴影边并返回真实宽高。
fn crop_bgra(full_bgra: Vec<u8>, raw_rect: RECT, ext_rect: RECT) -> Option<(Vec<u8>, u32, u32)> {
    let raw_w = raw_rect.right - raw_rect.left;
    let raw_h = raw_rect.bottom - raw_rect.top;
    if raw_w <= 0 || raw_h <= 0 {
        return None;
    }
    if full_bgra.len() != (raw_w as usize) * (raw_h as usize) * 4 {
        return None;
    }
    let crop_x = (ext_rect.left - raw_rect.left).clamp(0, raw_w);
    let crop_y = (ext_rect.top - raw_rect.top).clamp(0, raw_h);
    let crop_w = (ext_rect.right - ext_rect.left).clamp(0, raw_w - crop_x);
    let crop_h = (ext_rect.bottom - ext_rect.top).clamp(0, raw_h - crop_y);
    if crop_w <= 0 || crop_h <= 0 {
        return None;
    }
    if crop_x == 0 && crop_y == 0 && crop_w == raw_w && crop_h == raw_h {
        return Some((full_bgra, raw_w as u32, raw_h as u32));
    }

    let stride = raw_w as usize * 4;
    let row_bytes = crop_w as usize * 4;
    let mut cropped = vec![0u8; row_bytes * crop_h as usize];
    for y in 0..crop_h as usize {
        let src_off = (crop_y as usize + y) * stride + crop_x as usize * 4;
        let dst_off = y * row_bytes;
        cropped[dst_off..dst_off + row_bytes]
            .copy_from_slice(&full_bgra[src_off..src_off + row_bytes]);
    }
    Some((cropped, crop_w as u32, crop_h as u32))
}

/// 兜底：从桌面 DC 截取目标窗口可视区域（适合独占 GPU 表面）。
fn capture_via_desktop_bitblt(ext_rect: RECT) -> Option<(Vec<u8>, u32, u32)> {
    let w = ext_rect.right - ext_rect.left;
    let h = ext_rect.bottom - ext_rect.top;
    if w <= 0 || h <= 0 {
        return None;
    }
    let pixels = unsafe {
        let hdc_screen = GetDC(None);
        if hdc_screen.0.is_null() {
            return None;
        }
        let hdc_mem = CreateCompatibleDC(Some(hdc_screen));
        let hbm = CreateCompatibleBitmap(hdc_screen, w, h);
        if hdc_mem.0.is_null() || hbm.0.is_null() {
            if !hbm.0.is_null() {
                let _ = DeleteObject(hbm.into());
            }
            if !hdc_mem.0.is_null() {
                let _ = DeleteDC(hdc_mem);
            }
            let _ = ReleaseDC(None, hdc_screen);
            return None;
        }
        let old = SelectObject(hdc_mem, hbm.into());
        let ok = BitBlt(
            hdc_mem,
            0,
            0,
            w,
            h,
            Some(hdc_screen),
            ext_rect.left,
            ext_rect.top,
            SRCCOPY,
        )
        .is_ok();
        let pixels = if ok {
            read_dib_bgra(hdc_mem, hbm, w, h)
        } else {
            None
        };
        SelectObject(hdc_mem, old);
        let _ = DeleteObject(hbm.into());
        let _ = DeleteDC(hdc_mem);
        let _ = ReleaseDC(None, hdc_screen);
        pixels
    }?;
    Some((pixels, w as u32, h as u32))
}

unsafe fn read_dib_bgra(hdc: HDC, hbm: HBITMAP, width: i32, height: i32) -> Option<Vec<u8>> {
    let mut bmi = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: width,
            // 负高度表示自顶向下（top-down）扫描行顺序。
            biHeight: -height,
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        },
        ..Default::default()
    };
    let mut buf = vec![0u8; (width as usize) * (height as usize) * 4];
    let lines = unsafe {
        GetDIBits(
            hdc,
            hbm,
            0,
            height as u32,
            Some(buf.as_mut_ptr().cast()),
            &mut bmi,
            DIB_RGB_COLORS,
        )
    };
    (lines != 0).then_some(buf)
}

/// 抽样检查位图是否全零/全黑（部分硬件加速窗口 `PrintWindow` 返回 `TRUE` 但像素全黑）。
fn is_all_zero_or_black(bgra: &[u8]) -> bool {
    let step = (bgra.len() / 4 / 256).max(1) * 4;
    let mut i = 0;
    while i + 2 < bgra.len() {
        if bgra[i] != 0 || bgra[i + 1] != 0 || bgra[i + 2] != 0 {
            return false;
        }
        i += step;
    }
    true
}

fn bgra_to_rgb(bgra: &[u8]) -> Vec<u8> {
    let mut rgb = Vec::with_capacity((bgra.len() / 4) * 3);
    for px in bgra.chunks_exact(4) {
        rgb.push(px[2]);
        rgb.push(px[1]);
        rgb.push(px[0]);
    }
    rgb
}

fn fit_within(width: u32, height: u32, max_edge: u32) -> (u32, u32) {
    let long = width.max(height);
    if long <= max_edge {
        return (width, height);
    }
    let scale = f64::from(max_edge) / f64::from(long);
    let nw = ((f64::from(width) * scale).round() as u32).max(1);
    let nh = ((f64::from(height) * scale).round() as u32).max(1);
    (nw, nh)
}

fn resize_rgb_bilinear(src: &[u8], sw: u32, sh: u32, dw: u32, dh: u32) -> Vec<u8> {
    let mut dst = vec![0u8; (dw as usize) * (dh as usize) * 3];
    let x_ratio = f64::from(sw) / f64::from(dw);
    let y_ratio = f64::from(sh) / f64::from(dh);
    let sw_max = (sw - 1) as usize;
    let sh_max = (sh - 1) as usize;

    for dy in 0..dh as usize {
        let sy = (dy as f64 + 0.5) * y_ratio - 0.5;
        let y0 = sy.floor().max(0.0) as usize;
        let y1 = (y0 + 1).min(sh_max);
        let wy = (sy - y0 as f64).clamp(0.0, 1.0);

        for dx in 0..dw as usize {
            let sx = (dx as f64 + 0.5) * x_ratio - 0.5;
            let x0 = sx.floor().max(0.0) as usize;
            let x1 = (x0 + 1).min(sw_max);
            let wx = (sx - x0 as f64).clamp(0.0, 1.0);

            let i00 = (y0 * sw as usize + x0) * 3;
            let i10 = (y0 * sw as usize + x1) * 3;
            let i01 = (y1 * sw as usize + x0) * 3;
            let i11 = (y1 * sw as usize + x1) * 3;
            let out = (dy * dw as usize + dx) * 3;

            for c in 0..3 {
                let top = f64::from(src[i00 + c]) * (1.0 - wx) + f64::from(src[i10 + c]) * wx;
                let bot = f64::from(src[i01 + c]) * (1.0 - wx) + f64::from(src[i11 + c]) * wx;
                let val = top * (1.0 - wy) + bot * wy;
                dst[out + c] = val.round().clamp(0.0, 255.0) as u8;
            }
        }
    }
    dst
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn crop_bgra_returns_clamped_dimensions_matching_buffer_for_resize() {
        let raw_rect = RECT {
            left: 100,
            top: 100,
            right: 200,
            bottom: 180,
        };
        // 模拟 DWM 扩展矩形比 raw_rect 略宽/略高，触发 clamp 后实际裁剪宽高小于 ext_rect 宽高。
        let ext_rect = RECT {
            left: 110,
            top: 110,
            right: 240,
            bottom: 220,
        };
        let full = vec![0x80u8; 100 * 80 * 4];
        let (cropped, w, h) = crop_bgra(full, raw_rect, ext_rect).expect("clamped crop");
        assert_eq!((w, h), (90, 70));
        assert_eq!(cropped.len(), (w as usize) * (h as usize) * 4);

        let rgb = bgra_to_rgb(&cropped);
        let resized = resize_rgb_bilinear(&rgb, w, h, 45, 35);
        assert_eq!(resized.len(), 45 * 35 * 3);
    }
}

//! Windows 应用图标提取与零依赖 PNG 编码（供画中画卡片 `app.icon` 使用）。
//!
//! - 先按 `bundle_id` 定位可执行文件（在运行进程 → 已安装应用清单）；
//! - 经 `SHGetFileInfoW` / `ExtractIconExW` 取出 `HICON`，绘制到 32 位顶向下 DIB，
//!   同时兼容带 8 位 Alpha 的现代图标与仅靠 1 位掩码位图扣透明的传统 Win32 图标；
//! - 输出标准 RGBA PNG 字节流（未压缩 zlib 块 + CRC32 + Adler32），零额外三方依赖。

use crate::system::SystemError;
use crate::windows::apps::{installed_apps, normalize_app_id, process_exe_path, running_app_by_id};
use std::os::windows::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use windows::Win32::Graphics::Gdi::{
    BI_RGB, BITMAPINFO, BITMAPINFOHEADER, CreateCompatibleDC, CreateDIBSection, DIB_RGB_COLORS,
    DeleteDC, DeleteObject, GetDIBits, HBITMAP, HGDIOBJ, SelectObject,
};
use windows::Win32::UI::Shell::{
    ExtractIconExW, SHFILEINFOW, SHGFI_ICON, SHGFI_LARGEICON, SHGetFileInfoW,
};
use windows::Win32::UI::WindowsAndMessaging::{
    DI_NORMAL, DestroyIcon, DrawIconEx, GetIconInfo, HICON, ICONINFO,
};
use windows::core::PCWSTR;

/// 按 `bundle_id` 查可执行文件并导出 `size × size` PNG 字节。找不到应用时返回 `AppNotFound`。
pub fn app_icon_png(bundle_id: &str, size: u32) -> Result<Vec<u8>, SystemError> {
    let exe_path = resolve_exe_path(bundle_id).ok_or(SystemError::AppNotFound)?;
    let size = size.clamp(16, 256);
    let hicon = extract_hicon(&exe_path)
        .ok_or_else(|| SystemError::Other(format!("no icon for {}", exe_path.display())))?;
    let rgba = render_hicon_rgba(hicon, size);
    // SAFETY: `hicon` 由本函数通过 SHGetFileInfoW / ExtractIconExW 取得。
    let _ = unsafe { DestroyIcon(hicon) };
    let rgba = rgba.ok_or_else(|| SystemError::Other("failed to render icon bitmap".into()))?;
    Ok(encode_png_rgba(&rgba, size, size))
}

fn resolve_exe_path(bundle_id: &str) -> Option<PathBuf> {
    if let Some(running) = running_app_by_id(bundle_id)
        && let Some(path) = process_exe_path(running.pid as u32)
        && path.exists()
    {
        return Some(path);
    }
    let wanted = normalize_app_id(bundle_id);
    installed_apps()
        .into_iter()
        .find(|app| normalize_app_id(&app.bundle_id) == wanted)
        .map(|app| app.path)
        .filter(|path| path.exists())
}

fn extract_hicon(path: &Path) -> Option<HICON> {
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    let mut info = SHFILEINFOW::default();
    let res = unsafe {
        SHGetFileInfoW(
            PCWSTR(wide.as_ptr()),
            windows::Win32::Storage::FileSystem::FILE_FLAGS_AND_ATTRIBUTES(0),
            Some(&mut info),
            std::mem::size_of::<SHFILEINFOW>() as u32,
            SHGFI_ICON | SHGFI_LARGEICON,
        )
    };
    if res != 0 && !info.hIcon.0.is_null() {
        return Some(info.hIcon);
    }
    let mut large = HICON::default();
    let count = unsafe { ExtractIconExW(PCWSTR(wide.as_ptr()), 0, Some(&mut large), None, 1) };
    if count > 0 && !large.0.is_null() {
        return Some(large);
    }
    None
}

/// 将 `HICON` 绘制到 `size × size` 32 位顶向下 DIB，并转换为非预乘 RGBA 字节。
fn render_hicon_rgba(hicon: HICON, size: u32) -> Option<Vec<u8>> {
    let hdc = unsafe { CreateCompatibleDC(None) };
    if hdc.0.is_null() {
        return None;
    }

    let bmi = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: size as i32,
            // 负高度表示顶向下扫描行，像素顺序直接与 PNG 一致。
            biHeight: -(size as i32),
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        },
        ..Default::default()
    };

    let mut bits: *mut core::ffi::c_void = std::ptr::null_mut();
    let dib: HBITMAP =
        match unsafe { CreateDIBSection(Some(hdc), &bmi, DIB_RGB_COLORS, &mut bits, None, 0) } {
            Ok(dib) => dib,
            Err(_) => {
                // 创建 DIB 失败时立即释放 DC，避免 GDI 句柄泄漏。
                let _ = unsafe { DeleteDC(hdc) };
                return None;
            }
        };
    if bits.is_null() {
        let _ = unsafe { DeleteObject(HGDIOBJ(dib.0)) };
        let _ = unsafe { DeleteDC(hdc) };
        return None;
    }

    let pixel_bytes = (size as usize) * (size as usize) * 4;
    let old = unsafe { SelectObject(hdc, HGDIOBJ(dib.0)) };
    // 先清零缓冲，确保未绘制区域保持完全透明。
    unsafe { std::ptr::write_bytes(bits as *mut u8, 0, pixel_bytes) };
    let drawn = unsafe {
        DrawIconEx(
            hdc,
            0,
            0,
            hicon,
            size as i32,
            size as i32,
            0,
            None,
            DI_NORMAL,
        )
    }
    .is_ok();

    let mut bgra = vec![0u8; pixel_bytes];
    if drawn {
        unsafe { std::ptr::copy_nonoverlapping(bits as *const u8, bgra.as_mut_ptr(), pixel_bytes) };
    }
    let _ = unsafe { SelectObject(hdc, old) };
    let _ = unsafe { DeleteObject(HGDIOBJ(dib.0)) };
    let _ = unsafe { DeleteDC(hdc) };
    if !drawn {
        return None;
    }

    // 传统无 Alpha 通道的 Win32 图标（所有像素 A == 0 但 RGB 非零）：用掩码位图或非零 RGB 兜底恢复不透明度。
    let has_alpha = bgra.chunks_exact(4).any(|p| p[3] != 0);
    if !has_alpha {
        apply_icon_mask_fallback(hicon, size, &mut bgra);
    }

    // BGRA -> RGBA
    let mut rgba = Vec::with_capacity(pixel_bytes);
    for px in bgra.chunks_exact(4) {
        rgba.push(px[2]);
        rgba.push(px[1]);
        rgba.push(px[0]);
        rgba.push(px[3]);
    }
    Some(rgba)
}

fn apply_icon_mask_fallback(hicon: HICON, size: u32, bgra: &mut [u8]) {
    let mut info = ICONINFO::default();
    if unsafe { GetIconInfo(hicon, &mut info) }.is_ok() {
        if !info.hbmMask.0.is_null() {
            let hdc = unsafe { CreateCompatibleDC(None) };
            if !hdc.0.is_null() {
                let mut mask_bmi = BITMAPINFO {
                    bmiHeader: BITMAPINFOHEADER {
                        biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                        biWidth: size as i32,
                        biHeight: -(size as i32),
                        biPlanes: 1,
                        biBitCount: 32,
                        biCompression: BI_RGB.0,
                        ..Default::default()
                    },
                    ..Default::default()
                };
                let mut mask = vec![0u8; (size as usize) * (size as usize) * 4];
                let rows = unsafe {
                    GetDIBits(
                        hdc,
                        info.hbmMask,
                        0,
                        size,
                        Some(mask.as_mut_ptr().cast()),
                        &mut mask_bmi,
                        DIB_RGB_COLORS,
                    )
                };
                let _ = unsafe { DeleteDC(hdc) };
                if rows > 0 {
                    for (px, m) in bgra.chunks_exact_mut(4).zip(mask.chunks_exact(4)) {
                        // AND 掩码为 0 表示不透明前景，非 0 表示透明背景。
                        if m[0] == 0 {
                            px[3] = 255;
                        }
                    }
                    if !info.hbmColor.0.is_null() {
                        let _ = unsafe { DeleteObject(HGDIOBJ(info.hbmColor.0)) };
                    }
                    let _ = unsafe { DeleteObject(HGDIOBJ(info.hbmMask.0)) };
                    return;
                }
            }
        }
        if !info.hbmColor.0.is_null() {
            let _ = unsafe { DeleteObject(HGDIOBJ(info.hbmColor.0)) };
        }
        if !info.hbmMask.0.is_null() {
            let _ = unsafe { DeleteObject(HGDIOBJ(info.hbmMask.0)) };
        }
    }
    for px in bgra.chunks_exact_mut(4) {
        if px[0] != 0 || px[1] != 0 || px[2] != 0 {
            px[3] = 255;
        }
    }
}

/// 将 RGBA 像素数组编码为标准 PNG 字节流（zlib 未压缩块，零外部依赖，适合小尺寸应用图标）。
pub(crate) fn encode_png_rgba(rgba: &[u8], width: u32, height: u32) -> Vec<u8> {
    let stride = (width as usize) * 4;
    let raw_len = (stride + 1) * (height as usize);
    let mut raw = Vec::with_capacity(raw_len);
    for y in 0..height as usize {
        raw.push(0); // Filter type 0 (None)
        let row = &rgba[y * stride..(y + 1) * stride];
        raw.extend_from_slice(row);
    }

    // 打包为标准 zlib 流（CMF=0x78, FLG=0x01 + 若干 65535B stored deflate 块 + Adler32）。
    let mut zlib = Vec::with_capacity(raw.len() + (raw.len() / 65535 + 1) * 5 + 6);
    zlib.push(0x78);
    zlib.push(0x01);
    let mut offset = 0usize;
    loop {
        let remain = raw.len() - offset;
        let chunk_len = remain.min(65535);
        let is_final = offset + chunk_len >= raw.len();
        zlib.push(if is_final { 0x01 } else { 0x00 });
        let len_u16 = chunk_len as u16;
        zlib.extend_from_slice(&len_u16.to_le_bytes());
        zlib.extend_from_slice(&(!len_u16).to_le_bytes());
        zlib.extend_from_slice(&raw[offset..offset + chunk_len]);
        offset += chunk_len;
        if is_final {
            break;
        }
    }
    zlib.extend_from_slice(&adler32(&raw).to_be_bytes());

    let mut out = Vec::with_capacity(zlib.len() + 64);
    out.extend_from_slice(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]);
    let mut ihdr = [0u8; 13];
    ihdr[0..4].copy_from_slice(&width.to_be_bytes());
    ihdr[4..8].copy_from_slice(&height.to_be_bytes());
    ihdr[8] = 8; // bit depth
    ihdr[9] = 6; // color type: RGBA
    ihdr[10] = 0;
    ihdr[11] = 0;
    ihdr[12] = 0;
    write_png_chunk(&mut out, b"IHDR", &ihdr);
    write_png_chunk(&mut out, b"IDAT", &zlib);
    write_png_chunk(&mut out, b"IEND", &[]);
    out
}

fn write_png_chunk(out: &mut Vec<u8>, kind: &[u8; 4], data: &[u8]) {
    out.extend_from_slice(&(data.len() as u32).to_be_bytes());
    out.extend_from_slice(kind);
    out.extend_from_slice(data);
    let mut crc = 0xFFFF_FFFFu32;
    crc = crc32_update(crc, kind);
    crc = crc32_update(crc, data);
    out.extend_from_slice(&(!crc).to_be_bytes());
}

fn crc32_update(mut crc: u32, bytes: &[u8]) -> u32 {
    for &b in bytes {
        crc ^= u32::from(b);
        for _ in 0..8 {
            if (crc & 1) != 0 {
                crc = (crc >> 1) ^ 0xEDB8_8320;
            } else {
                crc >>= 1;
            }
        }
    }
    crc
}

fn adler32(bytes: &[u8]) -> u32 {
    const MOD: u32 = 65521;
    let mut s1 = 1u32;
    let mut s2 = 0u32;
    for &b in bytes {
        s1 = (s1 + u32::from(b)) % MOD;
        s2 = (s2 + s1) % MOD;
    }
    (s2 << 16) | s1
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn png_encoder_writes_valid_signature_and_chunks() {
        let rgba = [255, 0, 0, 255, 0, 255, 0, 128, 0, 0, 255, 255, 0, 0, 0, 0];
        let png = encode_png_rgba(&rgba, 2, 2);
        assert_eq!(&png[..8], &[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]);
        assert_eq!(&png[12..16], b"IHDR");
        assert_eq!(&png[png.len() - 8..png.len() - 4], b"IEND");
    }
}

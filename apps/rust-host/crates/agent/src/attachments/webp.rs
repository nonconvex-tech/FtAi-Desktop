//! 有损 WebP 编码：0.12 的 sharp 经 libvips 调 libwebp，这里直接调同一版本的 libwebp（libwebp-sys 静态编进来），参数同
//! sharp 的 `webp({ quality, effort: 0 })`：默认预设、method 0、alpha 质量 100。

use std::ffi::c_void;
use std::mem::MaybeUninit;

use libwebp_sys as ffi;

/// 把 8 位 RGBA 编码成有损 WebP。全不透明时 libwebp 自己去掉 alpha。
pub(super) fn encode_rgba(
    rgba: &[u8],
    width: u32,
    height: u32,
    quality: f32,
) -> Result<Vec<u8>, String> {
    let stride = width as i32 * 4;
    assert_eq!(rgba.len(), stride as usize * height as usize);
    // SAFETY：config、picture、writer 都由 libwebp 的初始化函数填好再用；picture 借用的像素与写出的缓冲在返回前释放，
    // 出错的路径同样释放。
    unsafe {
        let mut config = MaybeUninit::<ffi::WebPConfig>::uninit();
        if ffi::WebPConfigInitInternal(
            config.as_mut_ptr(),
            ffi::WebPPreset::WEBP_PRESET_DEFAULT,
            quality,
            ffi::WEBP_ENCODER_ABI_VERSION as i32,
        ) == 0
        {
            return Err("libwebp rejected its configuration".into());
        }
        let mut config = config.assume_init();
        config.method = 0;
        config.alpha_quality = 100;

        let mut picture = MaybeUninit::<ffi::WebPPicture>::uninit();
        if ffi::WebPPictureInitInternal(picture.as_mut_ptr(), ffi::WEBP_ENCODER_ABI_VERSION as i32)
            == 0
        {
            return Err("libwebp could not initialize a picture".into());
        }
        let mut picture = picture.assume_init();
        picture.width = width as i32;
        picture.height = height as i32;
        let mut writer = MaybeUninit::<ffi::WebPMemoryWriter>::uninit();
        ffi::WebPMemoryWriterInit(writer.as_mut_ptr());
        let mut writer = writer.assume_init();
        picture.writer = Some(ffi::WebPMemoryWrite);
        picture.custom_ptr = (&mut writer as *mut ffi::WebPMemoryWriter).cast::<c_void>();

        let encoded = ffi::WebPPictureImportRGBA(&mut picture, rgba.as_ptr(), stride) != 0
            && ffi::WebPEncode(&config, &mut picture) != 0;
        let result = if encoded {
            Ok(std::slice::from_raw_parts(writer.mem, writer.size).to_vec())
        } else {
            Err(format!(
                "libwebp failed to encode ({:?})",
                picture.error_code
            ))
        };
        ffi::WebPPictureFree(&mut picture);
        ffi::WebPMemoryWriterClear(&mut writer);
        result
    }
}

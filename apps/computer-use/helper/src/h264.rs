//! H.264 与平台无关的部分：画中画取流声明的编码档次（[`VIEW_CODEC`]），与序列参数集（SPS）的改写（写明码流没有帧重排）。
//!
//! # 为什么要改
//!
//! VideoToolbox 编出的 SPS 不带 VUI（实机 macOS 15.3.1：`pic_order_cnt_type` 为 0，`vui_parameters_present_flag`
//! 为 0）。规格（H.264 附录 E.2.1）里 `max_num_reorder_frames` 缺省时由解码器自己推断，Chromium 的解码器这时取
//! 最大 DPB，也就是 16 帧：每一帧都要在缓冲里等后面再来 16 帧才输出，直到下一个 IDR 把缓冲清空。画中画因此
//! 「慢一步」、内容不变的窗口一帧也出不来、每到关键帧（2 秒）一次补齐后停顿约 16 帧的时间。
//!
//! 编码器本来就关了帧重排（`AllowFrameReordering` 为假，码流里没有 B 帧），所以照实写上
//! `max_num_reorder_frames = 0`，解码器就逐帧输出。做法同 WebRTC 的 `SpsVuiRewriter`：没有 VUI 时补一个只含
//! `bitstream_restriction` 的 VUI；已有 VUI 时原样保留它前面的字段，只重写 `bitstream_restriction`。
//!
//! 与平台无关的纯函数，只在 macOS 的编码输出里用（`macos_view`）。

/// 画中画取流的编解码器字符串（WebCodecs）：H.264 High（`64`）、不带约束标志（`00`）、level 5.0（`32`）。
/// 编码器按同一档出码流（`macos_view` 设 `kVTProfileLevel_H264_High_5_0`），两处一起改。
///
/// 为什么是 5.0：取流长边夹到 `VIEW_STREAM_MAX_EDGE`（1600 像素）、帧率夹到 `VIEW_STREAM_MAX_FPS`（30），最坏是方形窗口
/// 1600×1600，每帧 10000 个宏块、每秒 30 万个。level 4.x 每帧最多 8192 个（4.2 为 8704 个），1600×1312 就超了；
/// 5.0 每帧 22080 个、每秒 589824 个，放得下。档次只是上限，小画面照样按它声明。
pub const VIEW_CODEC: &str = "avc1.640032";

/// SPS 的 NAL 类型。
pub const NAL_SPS: u8 = 7;

/// 改写一个 SPS NAL（含 1 字节的 NAL 头，不含起始码），写明没有帧重排。
///
/// 已经写明没有帧重排（`max_num_reorder_frames` 为 0）时原样交回；解析不了（不是 SPS、截断、本函数不认识的写法）
/// 时返回 `None`，调用方照用原来的 SPS（画面照样能解，只是回到改之前的延迟）。
pub fn without_reordering(nal: &[u8]) -> Option<Vec<u8>> {
    let (&header, payload) = nal.split_first()?;
    if header & 0x1F != NAL_SPS {
        return None;
    }
    let rbsp = unescape(payload);
    let mut reader = BitReader::new(&rbsp);
    let layout = read_layout(&mut reader)?;
    if layout.reorder == Some(0) {
        return Some(nal.to_vec());
    }

    let mut writer = BitWriter::default();
    // 原样抄写改写点之前的全部比特。
    let mut copy = BitReader::new(&rbsp);
    for _ in 0..layout.rewrite_at {
        writer.bit(copy.bit()?);
    }
    if !layout.has_vui {
        // 补一个 VUI：前面的 8 个「有没有」都写没有（宽高比、过扫描、视频信号、色度位置、时序、两种 HRD、
        // pic_struct），只带 bitstream_restriction。
        writer.bit(true);
        for _ in 0..8 {
            writer.bit(false);
        }
    }
    let restriction = layout.restriction.unwrap_or(Restriction {
        // 缺省值见 H.264 E.2.1（同 WebRTC 写的值）。
        motion_vectors_over_pic_boundaries: true,
        max_bytes_per_pic_denom: 2,
        max_bits_per_mb_denom: 1,
        log2_max_mv_length_horizontal: 16,
        log2_max_mv_length_vertical: 16,
        max_dec_frame_buffering: 0,
    });
    writer.bit(true); // bitstream_restriction_flag
    writer.bit(restriction.motion_vectors_over_pic_boundaries);
    writer.ue(restriction.max_bytes_per_pic_denom);
    writer.ue(restriction.max_bits_per_mb_denom);
    writer.ue(restriction.log2_max_mv_length_horizontal);
    writer.ue(restriction.log2_max_mv_length_vertical);
    writer.ue(0); // max_num_reorder_frames
    // 解码缓冲至少要放得下参考帧（规格要求不小于 max_num_ref_frames），也至少 1 帧。
    writer.ue(restriction
        .max_dec_frame_buffering
        .max(layout.max_num_ref_frames)
        .max(1));
    // rbsp_trailing_bits：一个 1，再补 0 到字节边界。
    writer.bit(true);
    let rbsp = writer.finish();

    let mut out = Vec::with_capacity(rbsp.len() + 8);
    out.push(header);
    out.extend(escape(&rbsp));
    Some(out)
}

/// 读到的 SPS 结构里与改写有关的部分。
struct Layout {
    max_num_ref_frames: u32,
    has_vui: bool,
    /// 从这个比特位置起重写：没有 VUI 时是 `vui_parameters_present_flag`，有 VUI 时是 `bitstream_restriction_flag`。
    rewrite_at: usize,
    /// 已有的 bitstream_restriction（没有为 `None`）。
    restriction: Option<Restriction>,
    /// 已有的 `max_num_reorder_frames`。
    reorder: Option<u32>,
}

#[derive(Clone, Copy)]
struct Restriction {
    motion_vectors_over_pic_boundaries: bool,
    max_bytes_per_pic_denom: u32,
    max_bits_per_mb_denom: u32,
    log2_max_mv_length_horizontal: u32,
    log2_max_mv_length_vertical: u32,
    max_dec_frame_buffering: u32,
}

/// 按 H.264 7.3.2.1.1 与附录 E.1.1 读 SPS，记下改写需要的位置与字段。
fn read_layout(r: &mut BitReader<'_>) -> Option<Layout> {
    let profile_idc = r.bits(8)?;
    r.bits(8)?; // constraint_set 标志与保留位
    r.bits(8)?; // level_idc
    r.ue()?; // seq_parameter_set_id
    if matches!(
        profile_idc,
        100 | 110 | 122 | 244 | 44 | 83 | 86 | 118 | 128 | 138 | 139 | 134 | 135
    ) {
        let chroma_format_idc = r.ue()?;
        if chroma_format_idc == 3 {
            r.bit()?; // separate_colour_plane_flag
        }
        r.ue()?; // bit_depth_luma_minus8
        r.ue()?; // bit_depth_chroma_minus8
        r.bit()?; // qpprime_y_zero_transform_bypass_flag
        if r.bit()? {
            // seq_scaling_matrix_present_flag
            let lists = if chroma_format_idc == 3 { 12 } else { 8 };
            for index in 0..lists {
                if r.bit()? {
                    skip_scaling_list(r, if index < 6 { 16 } else { 64 })?;
                }
            }
        }
    }
    r.ue()?; // log2_max_frame_num_minus4
    match r.ue()? {
        0 => {
            r.ue()?; // log2_max_pic_order_cnt_lsb_minus4
        }
        1 => {
            r.bit()?; // delta_pic_order_always_zero_flag
            r.se()?; // offset_for_non_ref_pic
            r.se()?; // offset_for_top_to_bottom_field
            for _ in 0..r.ue()? {
                r.se()?; // offset_for_ref_frame
            }
        }
        _ => {}
    }
    let max_num_ref_frames = r.ue()?;
    r.bit()?; // gaps_in_frame_num_value_allowed_flag
    r.ue()?; // pic_width_in_mbs_minus1
    r.ue()?; // pic_height_in_map_units_minus1
    if !r.bit()? {
        // frame_mbs_only_flag 为 0
        r.bit()?; // mb_adaptive_frame_field_flag
    }
    r.bit()?; // direct_8x8_inference_flag
    if r.bit()? {
        // frame_cropping_flag
        for _ in 0..4 {
            r.ue()?;
        }
    }
    let vui_at = r.position();
    if !r.bit()? {
        return Some(Layout {
            max_num_ref_frames,
            has_vui: false,
            rewrite_at: vui_at,
            restriction: None,
            reorder: None,
        });
    }
    if r.bit()? {
        // aspect_ratio_info_present_flag
        if r.bits(8)? == 255 {
            r.bits(16)?; // sar_width
            r.bits(16)?; // sar_height
        }
    }
    if r.bit()? {
        // overscan_info_present_flag
        r.bit()?;
    }
    if r.bit()? {
        // video_signal_type_present_flag
        r.bits(3)?; // video_format
        r.bit()?; // video_full_range_flag
        if r.bit()? {
            // colour_description_present_flag
            r.bits(24)?;
        }
    }
    if r.bit()? {
        // chroma_loc_info_present_flag
        r.ue()?;
        r.ue()?;
    }
    if r.bit()? {
        // timing_info_present_flag
        r.bits(32)?;
        r.bits(32)?;
        r.bit()?;
    }
    let nal_hrd = r.bit()?;
    if nal_hrd {
        skip_hrd(r)?;
    }
    let vcl_hrd = r.bit()?;
    if vcl_hrd {
        skip_hrd(r)?;
    }
    if nal_hrd || vcl_hrd {
        r.bit()?; // low_delay_hrd_flag
    }
    r.bit()?; // pic_struct_present_flag
    let restriction_at = r.position();
    let (restriction, reorder) = if r.bit()? {
        let motion_vectors_over_pic_boundaries = r.bit()?;
        let max_bytes_per_pic_denom = r.ue()?;
        let max_bits_per_mb_denom = r.ue()?;
        let log2_max_mv_length_horizontal = r.ue()?;
        let log2_max_mv_length_vertical = r.ue()?;
        let reorder = r.ue()?;
        let max_dec_frame_buffering = r.ue()?;
        (
            Some(Restriction {
                motion_vectors_over_pic_boundaries,
                max_bytes_per_pic_denom,
                max_bits_per_mb_denom,
                log2_max_mv_length_horizontal,
                log2_max_mv_length_vertical,
                max_dec_frame_buffering,
            }),
            Some(reorder),
        )
    } else {
        (None, None)
    };
    Some(Layout {
        max_num_ref_frames,
        has_vui: true,
        rewrite_at: restriction_at,
        restriction,
        reorder,
    })
}

/// 跳过一个 scaling_list（7.3.2.1.1.1）。
fn skip_scaling_list(r: &mut BitReader<'_>, size: usize) -> Option<()> {
    let (mut last, mut next) = (8i64, 8i64);
    for _ in 0..size {
        if next != 0 {
            next = (last + r.se()? + 256) % 256;
        }
        if next != 0 {
            last = next;
        }
    }
    Some(())
}

/// 跳过 hrd_parameters（E.1.2）。
fn skip_hrd(r: &mut BitReader<'_>) -> Option<()> {
    let cpb_cnt_minus1 = r.ue()?;
    if cpb_cnt_minus1 > 31 {
        return None;
    }
    r.bits(4)?; // bit_rate_scale
    r.bits(4)?; // cpb_size_scale
    for _ in 0..=cpb_cnt_minus1 {
        r.ue()?; // bit_rate_value_minus1
        r.ue()?; // cpb_size_value_minus1
        r.bit()?; // cbr_flag
    }
    r.bits(20)?; // 四个 5 比特的长度字段
    Some(())
}

/// 去掉防竞争字节：`00 00 03` 里的 `03`。
fn unescape(payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(payload.len());
    let mut zeros = 0;
    for &byte in payload {
        if zeros >= 2 && byte == 3 {
            zeros = 0;
            continue;
        }
        out.push(byte);
        zeros = if byte == 0 { zeros + 1 } else { 0 };
    }
    out
}

/// 加上防竞争字节：连续两个 `00` 之后跟着 `00`～`03` 时插一个 `03`。
fn escape(rbsp: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(rbsp.len() + 4);
    let mut zeros = 0;
    for &byte in rbsp {
        if zeros >= 2 && byte <= 3 {
            out.push(3);
            zeros = 0;
        }
        out.push(byte);
        zeros = if byte == 0 { zeros + 1 } else { 0 };
    }
    out
}

/// 按比特读 RBSP。读过头返回 `None`。
struct BitReader<'a> {
    data: &'a [u8],
    at: usize,
}

impl<'a> BitReader<'a> {
    fn new(data: &'a [u8]) -> BitReader<'a> {
        BitReader { data, at: 0 }
    }

    fn position(&self) -> usize {
        self.at
    }

    fn bit(&mut self) -> Option<bool> {
        let byte = *self.data.get(self.at / 8)?;
        let bit = byte >> (7 - self.at % 8) & 1 == 1;
        self.at += 1;
        Some(bit)
    }

    fn bits(&mut self, count: u32) -> Option<u32> {
        let mut value = 0u32;
        for _ in 0..count {
            value = (value << 1) | u32::from(self.bit()?);
        }
        Some(value)
    }

    /// 无符号指数哥伦布码。
    fn ue(&mut self) -> Option<u32> {
        let mut zeros = 0;
        while !self.bit()? {
            zeros += 1;
            if zeros > 31 {
                return None;
            }
        }
        let rest = self.bits(zeros)?;
        Some(((1u64 << zeros) - 1 + u64::from(rest)) as u32)
    }

    /// 有符号指数哥伦布码。
    fn se(&mut self) -> Option<i64> {
        let code = i64::from(self.ue()?);
        Some(if code % 2 == 1 {
            (code + 1) / 2
        } else {
            -(code / 2)
        })
    }
}

/// 按比特写 RBSP。
#[derive(Default)]
struct BitWriter {
    bytes: Vec<u8>,
    used: u32,
}

impl BitWriter {
    fn bit(&mut self, bit: bool) {
        if self.used % 8 == 0 {
            self.bytes.push(0);
        }
        if bit {
            let last = self.bytes.len() - 1;
            self.bytes[last] |= 1 << (7 - self.used % 8);
        }
        self.used += 1;
    }

    fn ue(&mut self, value: u32) {
        let code = u64::from(value) + 1;
        let length = 64 - code.leading_zeros();
        for _ in 1..length {
            self.bit(false);
        }
        for index in (0..length).rev() {
            self.bit(code >> index & 1 == 1);
        }
    }

    /// 剩下的位补 0 到字节边界（调用方先写好 rbsp_stop_one_bit）。
    fn finish(self) -> Vec<u8> {
        self.bytes
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 实机 VideoToolbox 编出的 SPS（High、level 4.0、800×518、没有 VUI），取自取流探针存下的码流。
    const VT_SPS: [u8; 11] = [
        0x27, 0x64, 0x00, 0x28, 0xAC, 0x56, 0x80, 0xC8, 0x10, 0xFE, 0x64,
    ];
    /// 同一个 SPS 改写后的样子：在 Chromium 的 WebCodecs 里验证过（取流探针存下的码流换上它之后逐帧出画，
    /// 改之前要等下一个关键帧）。
    const VT_SPS_REWRITTEN: [u8; 16] = [
        0x27, 0x64, 0x00, 0x28, 0xAC, 0x56, 0x80, 0xC8, 0x10, 0xFE, 0x68, 0x06, 0xD0, 0x44, 0x23,
        0x50,
    ];

    fn reorder_of(nal: &[u8]) -> Option<(Option<u32>, Option<Restriction>, u32)> {
        let rbsp = unescape(&nal[1..]);
        let layout = read_layout(&mut BitReader::new(&rbsp))?;
        Some((
            layout.reorder,
            layout.restriction,
            layout.max_num_ref_frames,
        ))
    }

    #[test]
    fn 没有_vui_的_sps_补上不重排的限制_前面的字段原样() {
        let rewritten = without_reordering(&VT_SPS).expect("改写");
        let (reorder, restriction, refs) = reorder_of(&rewritten).expect("改写后还能读");
        assert_eq!(reorder, Some(0));
        assert_eq!(restriction.unwrap().max_dec_frame_buffering, refs.max(1));
        // 改写点之前的比特一字不差。
        let before = unescape(&VT_SPS[1..]);
        let after = unescape(&rewritten[1..]);
        let at = read_layout(&mut BitReader::new(&before))
            .unwrap()
            .rewrite_at;
        let (mut a, mut b) = (BitReader::new(&before), BitReader::new(&after));
        for _ in 0..at {
            assert_eq!(a.bit(), b.bit());
        }
    }

    #[test]
    fn 实机的_sps_改写成在浏览器里验证过的样子() {
        assert_eq!(without_reordering(&VT_SPS).unwrap(), VT_SPS_REWRITTEN);
    }

    #[test]
    fn 已经写明不重排的_原样交回_再改一遍也不变() {
        let once = without_reordering(&VT_SPS).unwrap();
        assert_eq!(without_reordering(&once).unwrap(), once);
    }

    #[test]
    fn 不是_sps_或截断了_交回_none() {
        assert!(without_reordering(&[0x68, 0xEE, 0x3C, 0x80]).is_none());
        assert!(without_reordering(&VT_SPS[..4]).is_none());
        assert!(without_reordering(&[]).is_none());
    }

    // ---------- 原本就带 VUI 的 SPS----------
    //
    // 实机 VideoToolbox 现在不带 VUI，以后的系统版本一旦带上（比如色彩信息），改写走的就是「已有 VUI」这条路。
    // 下面按 H.264 7.3.2.1.1、E.1.1、E.1.2 逐个字段写出 SPS，写的时候自己记下 bitstream_restriction_flag 的位置，
    // 不用被测的解析去找改写点。

    /// 定长无符号字段。
    fn put_bits(w: &mut BitWriter, value: u32, count: u32) {
        for index in (0..count).rev() {
            w.bit(value >> index & 1 == 1);
        }
    }

    /// 有符号指数哥伦布码（9.1.1：正数 k 写成 2k-1，零与负数 -k 写成 2k）。
    fn put_se(w: &mut BitWriter, value: i64) {
        let code = if value > 0 { 2 * value - 1 } else { -2 * value };
        w.ue(code as u32);
    }

    /// 一条 SPS 里要写进去的东西（没列出的字段都写最常见的值）。
    struct Spec {
        profile_idc: u32,
        /// High 档：写缩放矩阵（两张表带值，其中一张中途以 0 收尾）。
        scaling_matrix: bool,
        pic_order_cnt_type: u32,
        max_num_ref_frames: u32,
        frame_cropping: bool,
        vui: Vui,
    }

    struct Vui {
        /// 宽高比写成扩展的 `Extended_SAR`（255 + 两个 16 比特）。
        sar: bool,
        /// 视频信号类型带色彩描述（三个 8 比特）。
        colour: bool,
        /// 时序：每拍 1、时基 60。`00 00 00 01` 这样的字节会让转义加上防竞争字节。
        timing: bool,
        /// NAL HRD 参数（一组 CPB）。
        nal_hrd: bool,
        /// 已有的 bitstream_restriction：(max_num_reorder_frames, max_dec_frame_buffering)。
        restriction: Option<(u32, u32)>,
    }

    /// 写出 SPS NAL（含 NAL 头、已转义），交回它和 bitstream_restriction_flag 在 RBSP 里的比特位置。
    fn build_sps(spec: &Spec) -> (Vec<u8>, usize) {
        let mut w = BitWriter::default();
        put_bits(&mut w, spec.profile_idc, 8);
        put_bits(&mut w, 0, 8); // constraint_set 标志与保留位
        put_bits(&mut w, 40, 8); // level_idc
        w.ue(0); // seq_parameter_set_id
        if spec.profile_idc == 100 {
            w.ue(1); // chroma_format_idc：4:2:0
            w.ue(0); // bit_depth_luma_minus8
            w.ue(0); // bit_depth_chroma_minus8
            w.bit(false); // qpprime_y_zero_transform_bypass_flag
            w.bit(spec.scaling_matrix); // seq_scaling_matrix_present_flag
            if spec.scaling_matrix {
                for index in 0..8 {
                    match index {
                        // 4×4 的第一张：16 个值，前三个各不相同，其余跟着上一个（增量 0）。
                        0 => {
                            w.bit(true);
                            for delta in [8, -2, 5] {
                                put_se(&mut w, delta);
                            }
                            for _ in 3..16 {
                                put_se(&mut w, 0);
                            }
                        }
                        // 8×8 的第一张：写到第三个值时增量让 next 变成 0，之后不再有增量（7.3.2.1.1.1）。
                        6 => {
                            w.bit(true);
                            for delta in [4, 1, -13] {
                                put_se(&mut w, delta);
                            }
                        }
                        _ => w.bit(false),
                    }
                }
            }
        }
        w.ue(0); // log2_max_frame_num_minus4
        w.ue(spec.pic_order_cnt_type);
        match spec.pic_order_cnt_type {
            0 => w.ue(2), // log2_max_pic_order_cnt_lsb_minus4
            1 => {
                w.bit(false); // delta_pic_order_always_zero_flag
                put_se(&mut w, -1); // offset_for_non_ref_pic
                put_se(&mut w, 0); // offset_for_top_to_bottom_field
                w.ue(2); // num_ref_frames_in_pic_order_cnt_cycle
                put_se(&mut w, 1);
                put_se(&mut w, -3);
            }
            _ => {}
        }
        w.ue(spec.max_num_ref_frames);
        w.bit(false); // gaps_in_frame_num_value_allowed_flag
        w.ue(49); // pic_width_in_mbs_minus1：800 像素
        w.ue(32); // pic_height_in_map_units_minus1：528 像素
        w.bit(true); // frame_mbs_only_flag
        w.bit(true); // direct_8x8_inference_flag
        w.bit(spec.frame_cropping);
        if spec.frame_cropping {
            for offset in [0, 0, 0, 5] {
                w.ue(offset); // 左右上下各裁多少：裁到 518
            }
        }
        w.bit(true); // vui_parameters_present_flag
        let vui = &spec.vui;
        w.bit(vui.sar); // aspect_ratio_info_present_flag
        if vui.sar {
            put_bits(&mut w, 255, 8); // Extended_SAR
            put_bits(&mut w, 1, 16);
            put_bits(&mut w, 1, 16);
        }
        w.bit(false); // overscan_info_present_flag
        w.bit(vui.colour); // video_signal_type_present_flag
        if vui.colour {
            put_bits(&mut w, 5, 3); // video_format：未指定
            w.bit(false); // video_full_range_flag
            w.bit(true); // colour_description_present_flag
            for value in [1, 1, 1] {
                put_bits(&mut w, value, 8); // 色域、传递特性、矩阵：BT.709
            }
        }
        w.bit(false); // chroma_loc_info_present_flag
        w.bit(vui.timing); // timing_info_present_flag
        if vui.timing {
            put_bits(&mut w, 1, 32); // num_units_in_tick
            put_bits(&mut w, 60, 32); // time_scale
            w.bit(false); // fixed_frame_rate_flag
        }
        w.bit(vui.nal_hrd); // nal_hrd_parameters_present_flag
        if vui.nal_hrd {
            w.ue(0); // cpb_cnt_minus1
            put_bits(&mut w, 0, 4); // bit_rate_scale
            put_bits(&mut w, 3, 4); // cpb_size_scale
            w.ue(1_000); // bit_rate_value_minus1
            w.ue(2_000); // cpb_size_value_minus1
            w.bit(false); // cbr_flag
            for length in [23, 23, 23, 24] {
                put_bits(&mut w, length, 5);
            }
        }
        w.bit(false); // vcl_hrd_parameters_present_flag
        if vui.nal_hrd {
            w.bit(false); // low_delay_hrd_flag
        }
        w.bit(false); // pic_struct_present_flag
        let restriction_at = w.used as usize;
        w.bit(vui.restriction.is_some()); // bitstream_restriction_flag
        if let Some((reorder, max_dec_frame_buffering)) = vui.restriction {
            w.bit(true); // motion_vectors_over_pic_boundaries_flag
            w.ue(2); // max_bytes_per_pic_denom
            w.ue(1); // max_bits_per_mb_denom
            w.ue(16); // log2_max_mv_length_horizontal
            w.ue(16); // log2_max_mv_length_vertical
            w.ue(reorder);
            w.ue(max_dec_frame_buffering);
        }
        w.bit(true); // rbsp_stop_one_bit
        let mut nal = vec![0x67]; // nal_ref_idc 3、类型 7
        nal.extend(escape(&w.finish()));
        (nal, restriction_at)
    }

    /// 改写之后：还能读回、写明不重排、改写点之前的比特一字不差、结尾是合法的 rbsp_trailing_bits。
    /// 交回读到的 bitstream_restriction。
    fn assert_rewritten(original: &[u8], restriction_at: usize) -> Restriction {
        let before = unescape(&original[1..]);
        let layout = read_layout(&mut BitReader::new(&before)).expect("前提：原来的 SPS 读得懂");
        assert!(layout.has_vui, "前提：原来就带 VUI");
        assert_eq!(
            layout.rewrite_at, restriction_at,
            "前提：改写点在 bitstream_restriction_flag 上"
        );

        let rewritten = without_reordering(original).expect("改写");
        assert_eq!(rewritten[0], original[0], "NAL 头不变");
        let after = unescape(&rewritten[1..]);
        let mut reader = BitReader::new(&after);
        let reread = read_layout(&mut reader).expect("改写之后还能读回");
        assert!(reread.has_vui);
        assert_eq!(reread.reorder, Some(0), "写明没有帧重排");
        assert_eq!(reread.rewrite_at, restriction_at);
        let (mut a, mut b) = (BitReader::new(&before), BitReader::new(&after));
        for at in 0..restriction_at {
            assert_eq!(a.bit(), b.bit(), "改写点之前的第 {at} 个比特变了");
        }
        assert_eq!(
            reader.bit(),
            Some(true),
            "bitstream_restriction 之后是 rbsp_stop_one_bit"
        );
        while reader.position() % 8 != 0 {
            assert_eq!(reader.bit(), Some(false), "停止位之后补 0 到字节边界");
        }
        assert_eq!(
            reader.position(),
            after.len() * 8,
            "补齐之后就结束，没有多余的字节"
        );
        reread
            .restriction
            .expect("改写之后带 bitstream_restriction")
    }

    #[test]
    fn 已有_vui_带时序与色彩描述_没有_restriction_只补上_restriction() {
        let (sps, restriction_at) = build_sps(&Spec {
            profile_idc: 77,
            scaling_matrix: false,
            pic_order_cnt_type: 0,
            max_num_ref_frames: 1,
            frame_cropping: true,
            vui: Vui {
                sar: false,
                colour: true,
                timing: true,
                nal_hrd: false,
                restriction: None,
            },
        });
        assert!(
            sps.windows(3).any(|bytes| bytes == [0x00, 0x00, 0x03]),
            "前提：时序字段里的 00 00 00 01 让转义加上了防竞争字节：{sps:02X?}"
        );

        let restriction = assert_rewritten(&sps, restriction_at);

        // 原来没有 restriction：其余字段按规格的缺省值写（E.2.1），解码缓冲至少放得下参考帧。
        assert!(restriction.motion_vectors_over_pic_boundaries);
        assert_eq!(restriction.max_bytes_per_pic_denom, 2);
        assert_eq!(restriction.max_bits_per_mb_denom, 1);
        assert_eq!(restriction.log2_max_mv_length_horizontal, 16);
        assert_eq!(restriction.log2_max_mv_length_vertical, 16);
        assert_eq!(restriction.max_dec_frame_buffering, 1);
    }

    #[test]
    fn 已有_vui_且_restriction_里重排为_16_改成_0_其余字段保留() {
        let (sps, restriction_at) = build_sps(&Spec {
            profile_idc: 77,
            scaling_matrix: false,
            pic_order_cnt_type: 2,
            max_num_ref_frames: 4,
            frame_cropping: false,
            vui: Vui {
                sar: true,
                colour: false,
                timing: false,
                nal_hrd: true,
                restriction: Some((16, 16)),
            },
        });
        assert_eq!(
            read_layout(&mut BitReader::new(&unescape(&sps[1..])))
                .unwrap()
                .reorder,
            Some(16),
            "前提：原来写的是 16 帧重排"
        );

        let restriction = assert_rewritten(&sps, restriction_at);

        assert!(restriction.motion_vectors_over_pic_boundaries);
        assert_eq!(restriction.max_bytes_per_pic_denom, 2);
        assert_eq!(restriction.max_bits_per_mb_denom, 1);
        assert_eq!(restriction.log2_max_mv_length_horizontal, 16);
        assert_eq!(restriction.log2_max_mv_length_vertical, 16);
        assert_eq!(
            restriction.max_dec_frame_buffering, 16,
            "原来的解码缓冲大小保留"
        );
    }

    #[test]
    fn high_档带缩放矩阵与第一类图像顺序_已有_vui_照样改写() {
        let (sps, restriction_at) = build_sps(&Spec {
            profile_idc: 100,
            scaling_matrix: true,
            pic_order_cnt_type: 1,
            max_num_ref_frames: 3,
            frame_cropping: true,
            vui: Vui {
                sar: true,
                colour: true,
                timing: true,
                nal_hrd: false,
                restriction: None,
            },
        });

        let restriction = assert_rewritten(&sps, restriction_at);

        assert_eq!(
            restriction.max_dec_frame_buffering, 3,
            "解码缓冲至少放得下 3 个参考帧"
        );
    }

    #[test]
    fn 防竞争字节_去掉再加回来不变() {
        let raw = [0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x05, 0x00, 0x00];
        assert_eq!(unescape(&escape(&raw)), raw);
        assert_eq!(escape(&[0x00, 0x00, 0x02]), vec![0x00, 0x00, 0x03, 0x02]);
    }
}

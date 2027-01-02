//! Pure-Rust PNG decoding, area-box downscaling, normalized cropping, 0..1000
//! coordinate-grid rendering, and deterministic PDF text coverage auditing.
//! Uses only `flate2` (already a direct dependency) so desktop builds stay free
//! of system imaging libraries across macOS, Windows and Linux.

use super::Result;
use flate2::{read::ZlibDecoder, write::ZlibEncoder, Compression};
use serde::Serialize;
use std::{
    collections::{BTreeMap, BTreeSet, HashSet},
    io::{Read, Write},
};

const PNG_SIGNATURE: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];
/// Maximum side length accepted for a rendered PDF page raster.
pub(super) const MAX_DIMENSION: u32 = 8_192;
/// Maximum pixel area (36 MP) to prevent decompression-bomb allocations.
const MAX_PIXELS: u64 = 36_000_000;
/// Maximum raw PNG file size accepted per rendered page (16 MiB).
pub(super) const MAX_PAGE_PNG_BYTES: usize = 16 * 1024 * 1024;
/// Maximum preview width handed to multimodal agents via MCP.
pub(super) const PREVIEW_MAX_WIDTH: u32 = 1_200;
/// Minimum crop span on the 0..1000 normalized grid.
const MIN_NORM_SPAN: u32 = 10;
/// Minimum pixel dimension for a cropped figure.
const MIN_CROP_PX: u32 = 8;

/// An opaque 8-bit RGB image (`pixels.len() == width * height * 3`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct RgbImage {
    pub(super) width: u32,
    pub(super) height: u32,
    pub(super) pixels: Vec<u8>,
}

impl RgbImage {
    #[cfg(test)]
    pub(super) fn new_white(width: u32, height: u32) -> Result<Self> {
        let pixels = checked_rgb_len(width, height)?;
        Ok(Self {
            width,
            height,
            pixels: vec![255; pixels],
        })
    }

    #[inline]
    fn idx(&self, x: u32, y: u32) -> usize {
        ((y as usize) * (self.width as usize) + (x as usize)) * 3
    }

    #[inline]
    fn blend_pixel(&mut self, x: u32, y: u32, rgb: [u8; 3], alpha: u16) {
        if x >= self.width || y >= self.height {
            return;
        }
        let i = self.idx(x, y);
        let inv = 255 - alpha;
        for c in 0..3 {
            let mixed =
                (u16::from(self.pixels[i + c]) * inv + u16::from(rgb[c]) * alpha + 127) / 255;
            self.pixels[i + c] = mixed as u8;
        }
    }

    #[inline]
    fn set_pixel(&mut self, x: u32, y: u32, rgb: [u8; 3]) {
        if x >= self.width || y >= self.height {
            return;
        }
        let i = self.idx(x, y);
        self.pixels[i] = rgb[0];
        self.pixels[i + 1] = rgb[1];
        self.pixels[i + 2] = rgb[2];
    }
}

fn checked_rgb_len(width: u32, height: u32) -> Result<usize> {
    if width == 0 || height == 0 || width > MAX_DIMENSION || height > MAX_DIMENSION {
        return Err(format!(
            "The PNG dimensions ({width}x{height}) are outside the allowed range."
        ));
    }
    let area = u64::from(width) * u64::from(height);
    if area > MAX_PIXELS {
        return Err("The PNG exceeds the 36-megapixel limit.".into());
    }
    let bytes = usize::try_from(area)
        .ok()
        .and_then(|n| n.checked_mul(3))
        .ok_or("The PNG size overflows memory limits.")?;
    Ok(bytes)
}

/// Decodes a non-interlaced PNG into an opaque RGB image (compositing alpha over white).
pub(super) fn decode_png(bytes: &[u8]) -> Result<RgbImage> {
    if bytes.len() > MAX_PAGE_PNG_BYTES {
        return Err("The PNG file exceeds the 16 MB page limit.".into());
    }
    if bytes.len() < 8 || bytes[..8] != PNG_SIGNATURE {
        return Err("The file is not a valid PNG image.".into());
    }

    let mut pos = 8usize;
    let mut header: Option<(u32, u32, u8, u8)> = None;
    let mut palette: Vec<[u8; 3]> = Vec::new();
    let mut trns: Vec<u8> = Vec::new();
    let mut idat = Vec::new();
    let mut saw_iend = false;

    while pos < bytes.len() {
        if bytes.len() - pos < 12 {
            return Err("The PNG stream is truncated.".into());
        }
        let length = u32::from_be_bytes(bytes[pos..pos + 4].try_into().unwrap()) as usize;
        let kind = &bytes[pos + 4..pos + 8];
        let data_start = pos + 8;
        let Some(data_end) = data_start.checked_add(length) else {
            return Err("The PNG chunk length is invalid.".into());
        };
        let Some(crc_end) = data_end.checked_add(4) else {
            return Err("The PNG chunk length is invalid.".into());
        };
        if crc_end > bytes.len() {
            return Err("The PNG chunk is truncated.".into());
        }
        let expected_crc = u32::from_be_bytes(bytes[data_end..crc_end].try_into().unwrap());
        let actual_crc = crc32(&bytes[pos + 4..data_end]);
        if actual_crc != expected_crc {
            return Err("The PNG chunk failed its CRC check.".into());
        }
        let data = &bytes[data_start..data_end];
        pos = crc_end;

        match kind {
            b"IHDR" => {
                if header.is_some() || data.len() != 13 {
                    return Err("The PNG header is invalid.".into());
                }
                let width = u32::from_be_bytes(data[0..4].try_into().unwrap());
                let height = u32::from_be_bytes(data[4..8].try_into().unwrap());
                let bit_depth = data[8];
                let color_type = data[9];
                let compression = data[10];
                let filter = data[11];
                let interlace = data[12];
                if compression != 0 || filter != 0 {
                    return Err("The PNG uses an unsupported compression or filter method.".into());
                }
                if interlace != 0 {
                    return Err("Interlaced PNGs are not supported.".into());
                }
                checked_rgb_len(width, height)?;
                let supported = matches!(
                    (color_type, bit_depth),
                    (0, 1 | 2 | 4 | 8) | (2, 8) | (3, 1 | 2 | 4 | 8) | (4, 8) | (6, 8)
                );
                if !supported {
                    return Err(format!(
                        "Unsupported PNG format (color type {color_type}, bit depth {bit_depth})."
                    ));
                }
                header = Some((width, height, bit_depth, color_type));
            }
            b"PLTE" => {
                if data.is_empty() || data.len() % 3 != 0 || data.len() > 256 * 3 {
                    return Err("The PNG palette is invalid.".into());
                }
                palette = data.as_chunks::<3>().0.to_vec();
            }
            b"tRNS" => {
                trns = data.to_vec();
            }
            b"IDAT" => {
                if header.is_none() {
                    return Err("PNG image data appeared before IHDR.".into());
                }
                if idat.len().saturating_add(data.len()) > MAX_PAGE_PNG_BYTES {
                    return Err("PNG image data exceeds the page limit.".into());
                }
                idat.extend_from_slice(data);
            }
            b"IEND" => {
                saw_iend = true;
                break;
            }
            _ => {}
        }
    }

    let Some((width, height, bit_depth, color_type)) = header else {
        return Err("The PNG is missing an IHDR chunk.".into());
    };
    if !saw_iend || idat.is_empty() {
        return Err("The PNG is incomplete.".into());
    }
    if color_type == 3 && palette.is_empty() {
        return Err("Indexed PNG is missing a PLTE chunk.".into());
    }

    let channels: usize = match color_type {
        0 | 3 => 1,
        2 => 3,
        4 => 2,
        6 => 4,
        _ => unreachable!(),
    };
    let bits_per_pixel = channels * usize::from(bit_depth);
    let stride = (width as usize * bits_per_pixel).div_ceil(8);
    let filter_bpp = bits_per_pixel.div_ceil(8).max(1);
    let expected_raw = (stride + 1)
        .checked_mul(height as usize)
        .ok_or("The PNG scanline size overflows memory limits.")?;

    let mut raw = Vec::with_capacity(expected_raw.min(4 * 1024 * 1024));
    let mut decoder = ZlibDecoder::new(idat.as_slice());
    decoder
        .by_ref()
        .take((expected_raw as u64).saturating_add(1))
        .read_to_end(&mut raw)
        .map_err(|_| "The PNG compressed data is corrupt.")?;
    if raw.len() != expected_raw {
        return Err("The PNG decoded length does not match its header.".into());
    }

    let mut prev_row = vec![0u8; stride];
    let mut curr_row = vec![0u8; stride];
    let mut pixels = vec![255u8; checked_rgb_len(width, height)?];

    for y in 0..height as usize {
        let row_start = y * (stride + 1);
        let filter = raw[row_start];
        let src = &raw[row_start + 1..row_start + 1 + stride];
        unfilter_row(filter, src, &prev_row, &mut curr_row, filter_bpp)?;

        let out_row = &mut pixels[y * (width as usize) * 3..(y + 1) * (width as usize) * 3];
        decode_scanline(
            color_type,
            bit_depth,
            width as usize,
            &curr_row,
            &palette,
            &trns,
            out_row,
        )?;
        std::mem::swap(&mut prev_row, &mut curr_row);
    }

    Ok(RgbImage {
        width,
        height,
        pixels,
    })
}

fn unfilter_row(filter: u8, src: &[u8], prev: &[u8], out: &mut [u8], bpp: usize) -> Result<()> {
    match filter {
        0 => out.copy_from_slice(src),
        1 => {
            for i in 0..src.len() {
                let left = if i >= bpp { out[i - bpp] } else { 0 };
                out[i] = src[i].wrapping_add(left);
            }
        }
        2 => {
            for i in 0..src.len() {
                out[i] = src[i].wrapping_add(prev[i]);
            }
        }
        3 => {
            for i in 0..src.len() {
                let left = if i >= bpp { u16::from(out[i - bpp]) } else { 0 };
                let up = u16::from(prev[i]);
                out[i] = src[i].wrapping_add(((left + up) / 2) as u8);
            }
        }
        4 => {
            for i in 0..src.len() {
                let left = if i >= bpp { out[i - bpp] } else { 0 };
                let up = prev[i];
                let up_left = if i >= bpp { prev[i - bpp] } else { 0 };
                out[i] = src[i].wrapping_add(paeth(left, up, up_left));
            }
        }
        _ => return Err(format!("Unsupported PNG scanline filter ({filter}).")),
    }
    Ok(())
}

#[inline]
fn paeth(a: u8, b: u8, c: u8) -> u8 {
    let a = i32::from(a);
    let b = i32::from(b);
    let c = i32::from(c);
    let p = a + b - c;
    let pa = (p - a).abs();
    let pb = (p - b).abs();
    let pc = (p - c).abs();
    if pa <= pb && pa <= pc {
        a as u8
    } else if pb <= pc {
        b as u8
    } else {
        c as u8
    }
}

#[inline]
fn composite_over_white(channel: u8, alpha: u8) -> u8 {
    let a = u16::from(alpha);
    ((u16::from(channel) * a + 255 * (255 - a) + 127) / 255) as u8
}

fn decode_scanline(
    color_type: u8,
    bit_depth: u8,
    width: usize,
    row: &[u8],
    palette: &[[u8; 3]],
    trns: &[u8],
    out: &mut [u8],
) -> Result<()> {
    match color_type {
        0 => {
            let max_val = (1u16 << bit_depth) - 1;
            let mask = max_val as u8;
            let samples_per_byte = 8 / usize::from(bit_depth);
            for x in 0..width {
                let sample = if bit_depth == 8 {
                    row[x]
                } else {
                    let byte = row[x / samples_per_byte];
                    let shift = 8 - usize::from(bit_depth) * ((x % samples_per_byte) + 1);
                    let raw_sample = (byte >> shift) & mask;
                    ((u16::from(raw_sample) * 255 + max_val / 2) / max_val) as u8
                };
                out[x * 3] = sample;
                out[x * 3 + 1] = sample;
                out[x * 3 + 2] = sample;
            }
        }
        2 => {
            out.copy_from_slice(&row[..width * 3]);
        }
        3 => {
            let mask = ((1u16 << bit_depth) - 1) as u8;
            let samples_per_byte = 8 / usize::from(bit_depth);
            for x in 0..width {
                let index = if bit_depth == 8 {
                    row[x] as usize
                } else {
                    let byte = row[x / samples_per_byte];
                    let shift = 8 - usize::from(bit_depth) * ((x % samples_per_byte) + 1);
                    ((byte >> shift) & mask) as usize
                };
                let rgb = *palette
                    .get(index)
                    .ok_or("Indexed PNG references a color outside its palette.")?;
                let alpha = trns.get(index).copied().unwrap_or(255);
                out[x * 3] = composite_over_white(rgb[0], alpha);
                out[x * 3 + 1] = composite_over_white(rgb[1], alpha);
                out[x * 3 + 2] = composite_over_white(rgb[2], alpha);
            }
        }
        4 => {
            for x in 0..width {
                let g = composite_over_white(row[x * 2], row[x * 2 + 1]);
                out[x * 3] = g;
                out[x * 3 + 1] = g;
                out[x * 3 + 2] = g;
            }
        }
        6 => {
            for x in 0..width {
                let a = row[x * 4 + 3];
                if a == 255 {
                    out[x * 3] = row[x * 4];
                    out[x * 3 + 1] = row[x * 4 + 1];
                    out[x * 3 + 2] = row[x * 4 + 2];
                } else {
                    out[x * 3] = composite_over_white(row[x * 4], a);
                    out[x * 3 + 1] = composite_over_white(row[x * 4 + 1], a);
                    out[x * 3 + 2] = composite_over_white(row[x * 4 + 2], a);
                }
            }
        }
        _ => return Err("Unsupported PNG color type.".into()),
    }
    Ok(())
}

/// Encodes an opaque RGB image as a standard 8-bit RGB PNG using Sub scanline filtering.
pub(super) fn encode_png(image: &RgbImage) -> Result<Vec<u8>> {
    let expected = checked_rgb_len(image.width, image.height)?;
    if image.pixels.len() != expected {
        return Err("RGB image buffer length does not match its dimensions.".into());
    }
    let stride = (image.width as usize) * 3;
    let mut encoder = ZlibEncoder::new(Vec::new(), Compression::fast());
    let mut row_buf = vec![0u8; stride + 1];
    row_buf[0] = 1; // Sub filter compresses uniform white backgrounds well.
    for y in 0..image.height as usize {
        let src = &image.pixels[y * stride..(y + 1) * stride];
        for i in 0..stride {
            let left = if i >= 3 { src[i - 3] } else { 0 };
            row_buf[i + 1] = src[i].wrapping_sub(left);
        }
        encoder.write_all(&row_buf).map_err(|e| e.to_string())?;
    }
    let compressed = encoder.finish().map_err(|e| e.to_string())?;

    let mut out = Vec::with_capacity(8 + 25 + compressed.len() + 24);
    out.extend_from_slice(&PNG_SIGNATURE);
    let mut ihdr = [0u8; 13];
    ihdr[0..4].copy_from_slice(&image.width.to_be_bytes());
    ihdr[4..8].copy_from_slice(&image.height.to_be_bytes());
    ihdr[8] = 8; // bit depth
    ihdr[9] = 2; // RGB
    write_chunk(&mut out, b"IHDR", &ihdr);
    write_chunk(&mut out, b"IDAT", &compressed);
    write_chunk(&mut out, b"IEND", &[]);
    Ok(out)
}

fn write_chunk(out: &mut Vec<u8>, kind: &[u8; 4], data: &[u8]) {
    out.extend_from_slice(&(data.len() as u32).to_be_bytes());
    let crc_start = out.len();
    out.extend_from_slice(kind);
    out.extend_from_slice(data);
    let crc = crc32(&out[crc_start..]);
    out.extend_from_slice(&crc.to_be_bytes());
}

fn crc32(bytes: &[u8]) -> u32 {
    let mut crc = 0xffff_ffffu32;
    for &byte in bytes {
        crc ^= u32::from(byte);
        for _ in 0..8 {
            let mask = (crc & 1).wrapping_neg();
            crc = (crc >> 1) ^ (0xedb8_8320 & mask);
        }
    }
    !crc
}

/// Area-box downscale preserving crisp text and thin mathematical strokes.
pub(super) fn downscale_width(image: &RgbImage, max_width: u32) -> RgbImage {
    if image.width <= max_width || max_width == 0 {
        return image.clone();
    }
    let dst_w = max_width;
    let dst_h = ((u64::from(image.height) * u64::from(dst_w) + u64::from(image.width) / 2)
        / u64::from(image.width))
    .max(1) as u32;
    let mut pixels = vec![255u8; (dst_w as usize) * (dst_h as usize) * 3];
    let src_w = image.width as usize;
    let src_h = image.height as usize;

    for dy in 0..dst_h as usize {
        let sy0 = (dy * src_h) / (dst_h as usize);
        let sy1 = (((dy + 1) * src_h).div_ceil(dst_h as usize)).clamp(sy0 + 1, src_h);
        for dx in 0..dst_w as usize {
            let sx0 = (dx * src_w) / (dst_w as usize);
            let sx1 = (((dx + 1) * src_w).div_ceil(dst_w as usize)).clamp(sx0 + 1, src_w);
            let mut sum = [0u64; 3];
            let mut count = 0u64;
            for sy in sy0..sy1 {
                let row = sy * src_w * 3;
                for sx in sx0..sx1 {
                    let i = row + sx * 3;
                    sum[0] += u64::from(image.pixels[i]);
                    sum[1] += u64::from(image.pixels[i + 1]);
                    sum[2] += u64::from(image.pixels[i + 2]);
                    count += 1;
                }
            }
            let out = (dy * (dst_w as usize) + dx) * 3;
            for c in 0..3 {
                pixels[out + c] = ((sum[c] + count / 2) / count) as u8;
            }
        }
    }
    RgbImage {
        width: dst_w,
        height: dst_h,
        pixels,
    }
}

/// Crops a normalized rectangle `(x1, y1, x2, y2)` on the `0..1000` coordinate grid.
pub(super) fn crop_normalized(
    image: &RgbImage,
    x1: u32,
    y1: u32,
    x2: u32,
    y2: u32,
) -> Result<RgbImage> {
    if x2 > 1000 || y2 > 1000 || x1 >= x2 || y1 >= y2 {
        return Err(
            "Crop coordinates must satisfy 0 <= x1 < x2 <= 1000 and 0 <= y1 < y2 <= 1000.".into(),
        );
    }
    if x2 - x1 < MIN_NORM_SPAN || y2 - y1 < MIN_NORM_SPAN {
        return Err(format!(
            "Crop region is too small (minimum span is {MIN_NORM_SPAN} on the 0..1000 grid)."
        ));
    }
    let px1 = ((u64::from(x1) * u64::from(image.width)) / 1000) as u32;
    let py1 = ((u64::from(y1) * u64::from(image.height)) / 1000) as u32;
    let px2 = ((u64::from(x2) * u64::from(image.width)).div_ceil(1000)).min(u64::from(image.width))
        as u32;
    let py2 = ((u64::from(y2) * u64::from(image.height)).div_ceil(1000))
        .min(u64::from(image.height)) as u32;
    let crop_w = px2.saturating_sub(px1);
    let crop_h = py2.saturating_sub(py1);
    if crop_w < MIN_CROP_PX || crop_h < MIN_CROP_PX {
        return Err("Crop region is smaller than 8x8 pixels.".into());
    }
    let mut pixels = vec![0u8; checked_rgb_len(crop_w, crop_h)?];
    let src_stride = (image.width as usize) * 3;
    let dst_stride = (crop_w as usize) * 3;
    for row in 0..crop_h as usize {
        let src_off = (py1 as usize + row) * src_stride + (px1 as usize) * 3;
        let dst_off = row * dst_stride;
        pixels[dst_off..dst_off + dst_stride]
            .copy_from_slice(&image.pixels[src_off..src_off + dst_stride]);
    }
    Ok(RgbImage {
        width: crop_w,
        height: crop_h,
        pixels,
    })
}

/// Overlays a subtle `0..1000` normalized coordinate grid and edge labels (`100`..`900`)
/// onto a preview image so multimodal models can determine accurate figure crop boxes.
pub(super) fn annotate_grid(image: &RgbImage) -> RgbImage {
    let mut out = image.clone();
    let grid_color = [37u8, 99, 235]; // muted blue
    let tick_color = [29u8, 78, 216];
    let label_bg = [255u8, 255, 255];
    let label_fg = [30u8, 64, 175];

    // Faint major lines every 100 units (alpha 42/255 ≈ 16%).
    for step in (100u32..1000).step_by(100) {
        let gx = ((u64::from(step) * u64::from(out.width)) / 1000) as u32;
        let gy = ((u64::from(step) * u64::from(out.height)) / 1000) as u32;
        for y in 0..out.height {
            out.blend_pixel(gx, y, grid_color, 42);
        }
        for x in 0..out.width {
            out.blend_pixel(x, gy, grid_color, 42);
        }
    }

    // Subtle mid-ticks every 50 units on edges.
    let tick_len = (out.width.min(out.height) / 90).clamp(4, 10);
    for step in (50u32..1000).step_by(50) {
        let gx = ((u64::from(step) * u64::from(out.width)) / 1000) as u32;
        let gy = ((u64::from(step) * u64::from(out.height)) / 1000) as u32;
        let len = if step % 100 == 0 {
            tick_len
        } else {
            tick_len / 2 + 1
        };
        for d in 0..len {
            out.blend_pixel(gx, d, tick_color, 180);
            out.blend_pixel(gx, out.height.saturating_sub(1 + d), tick_color, 180);
            out.blend_pixel(d, gy, tick_color, 180);
            out.blend_pixel(out.width.saturating_sub(1 + d), gy, tick_color, 180);
        }
    }

    // Compact numeric labels at 100..900 along the top and left edges.
    let scale = if out.width >= 900 { 2 } else { 1 };
    for step in (100u32..1000).step_by(100) {
        let label = step.to_string();
        let gx = ((u64::from(step) * u64::from(out.width)) / 1000) as u32;
        let gy = ((u64::from(step) * u64::from(out.height)) / 1000) as u32;
        draw_label(
            &mut out,
            gx.saturating_add(3),
            tick_len.saturating_add(2),
            &label,
            scale,
            label_bg,
            label_fg,
        );
        draw_label(
            &mut out,
            tick_len.saturating_add(2),
            gy.saturating_add(3),
            &label,
            scale,
            label_bg,
            label_fg,
        );
    }
    out
}

fn digit_bitmap(ch: char) -> Option<[u8; 7]> {
    Some(match ch {
        '0' => [
            0b01110, 0b10001, 0b10011, 0b10101, 0b11001, 0b10001, 0b01110,
        ],
        '1' => [
            0b00100, 0b01100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110,
        ],
        '2' => [
            0b01110, 0b10001, 0b00001, 0b00110, 0b01000, 0b10000, 0b11111,
        ],
        '3' => [
            0b01110, 0b10001, 0b00001, 0b00110, 0b00001, 0b10001, 0b01110,
        ],
        '4' => [
            0b00010, 0b00110, 0b01010, 0b10010, 0b11111, 0b00010, 0b00010,
        ],
        '5' => [
            0b11111, 0b10000, 0b11110, 0b00001, 0b00001, 0b10001, 0b01110,
        ],
        '6' => [
            0b00110, 0b01000, 0b10000, 0b11110, 0b10001, 0b10001, 0b01110,
        ],
        '7' => [
            0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b01000, 0b01000,
        ],
        '8' => [
            0b01110, 0b10001, 0b10001, 0b01110, 0b10001, 0b10001, 0b01110,
        ],
        '9' => [
            0b01110, 0b10001, 0b10001, 0b01111, 0b00001, 0b00010, 0b01100,
        ],
        _ => return None,
    })
}

fn draw_label(
    image: &mut RgbImage,
    x0: u32,
    y0: u32,
    text: &str,
    scale: u32,
    bg: [u8; 3],
    fg: [u8; 3],
) {
    let char_w = 5 * scale;
    let gap = scale;
    let pad = scale + 1;
    let count = text.chars().count() as u32;
    if count == 0 {
        return;
    }
    let total_w = count * char_w + (count - 1) * gap + pad * 2;
    let total_h = 7 * scale + pad * 2;
    let bx0 = x0.min(image.width.saturating_sub(total_w));
    let by0 = y0.min(image.height.saturating_sub(total_h));

    for dy in 0..total_h {
        for dx in 0..total_w {
            image.blend_pixel(bx0 + dx, by0 + dy, bg, 215);
        }
    }
    for (idx, ch) in text.chars().enumerate() {
        let Some(rows) = digit_bitmap(ch) else {
            continue;
        };
        let cx = bx0 + pad + (idx as u32) * (char_w + gap);
        let cy = by0 + pad;
        for (r, bits) in rows.iter().enumerate() {
            for c in 0..5u32 {
                if (bits >> (4 - c)) & 1 == 1 {
                    for sy in 0..scale {
                        for sx in 0..scale {
                            image.set_pixel(cx + c * scale + sx, cy + (r as u32) * scale + sy, fg);
                        }
                    }
                }
            }
        }
    }
}

/// Advisory coverage comparison between the PDF's extracted text layer and the
/// Reader text converted from the staged LaTeX.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CoverageAudit {
    pub(crate) audited_pages: usize,
    pub(crate) low_coverage_pages: Vec<LowCoveragePage>,
    pub(crate) missing_numbers: Vec<MissingNumber>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LowCoveragePage {
    pub(crate) page: u32,
    pub(crate) word_overlap_percent: u8,
    pub(crate) pdf_words: usize,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MissingNumber {
    pub(crate) page: u32,
    pub(crate) token: String,
}

const MAX_MISSING_NUMBERS: usize = 25;
const MIN_WORDS_FOR_PAGE_AUDIT: usize = 30;
const LOW_OVERLAP_THRESHOLD_PCT: u8 = 45;

/// Compares PDF per-page extracted text against the converted LaTeX Reader text.
/// Advisory only: scanned PDFs have too little extracted text and are skipped by callers.
pub(super) fn audit_pdf_coverage(pages: &[(u32, String)], converted_text: &str) -> CoverageAudit {
    let converted_words: HashSet<String> = extract_words(converted_text).collect();
    let converted_numbers: HashSet<String> = extract_numbers(converted_text).collect();

    let mut audited_pages = 0usize;
    let mut low_coverage_pages = Vec::new();
    let mut missing_by_token: BTreeMap<String, u32> = BTreeMap::new();

    for (page, text) in pages {
        let words: BTreeSet<String> = extract_words(text).collect();
        if words.len() >= MIN_WORDS_FOR_PAGE_AUDIT {
            audited_pages += 1;
            let matched = words
                .iter()
                .filter(|word| converted_words.contains(word.as_str()))
                .count();
            let pct = ((matched * 100) / words.len()) as u8;
            if pct < LOW_OVERLAP_THRESHOLD_PCT {
                low_coverage_pages.push(LowCoveragePage {
                    page: *page,
                    word_overlap_percent: pct,
                    pdf_words: words.len(),
                });
            }
        }
        for number in extract_numbers(text) {
            if !converted_numbers.contains(&number) {
                missing_by_token.entry(number).or_insert(*page);
            }
        }
    }

    let mut missing_numbers: Vec<MissingNumber> = missing_by_token
        .into_iter()
        .map(|(token, page)| MissingNumber { page, token })
        .collect();
    missing_numbers.sort_by(|a, b| a.page.cmp(&b.page).then_with(|| a.token.cmp(&b.token)));
    missing_numbers.truncate(MAX_MISSING_NUMBERS);

    CoverageAudit {
        audited_pages,
        low_coverage_pages,
        missing_numbers,
    }
}

/// Extracts readable text and TeX formulas from a converted `FullText` JSON tree
/// for deterministic coverage auditing.
pub(super) fn extract_full_text_plain(value: &serde_json::Value) -> String {
    fn walk(value: &serde_json::Value, out: &mut String) {
        match value {
            serde_json::Value::Array(items) => {
                for item in items {
                    walk(item, out);
                }
            }
            serde_json::Value::Object(map) => {
                for (key, val) in map {
                    match key.as_str() {
                        "text" | "tex" | "title" | "label" | "raw" => {
                            if let Some(s) = val.as_str() {
                                if !s.is_empty() {
                                    out.push_str(s);
                                    out.push(' ');
                                }
                            }
                        }
                        "src" | "url" | "id" | "t" | "sourceUrl" | "href" | "license"
                        | "language" | "mathml" => {}
                        _ => walk(val, out),
                    }
                }
            }
            _ => {}
        }
    }
    let mut out = String::new();
    walk(value, &mut out);
    out
}

/// Normalizes hyphenated line breaks and extracts alphabetic words of >= 4 characters.
fn extract_words(text: &str) -> impl Iterator<Item = String> + '_ {
    let dehyphenated = text.replace("-\n", "").replace("-\r\n", "");
    let mut out = Vec::new();
    let mut current = String::new();
    for ch in dehyphenated.chars() {
        if ch.is_alphabetic() {
            for lower in ch.to_lowercase() {
                current.push(lower);
            }
        } else if !current.is_empty() {
            if current.chars().count() >= 4 {
                out.push(std::mem::take(&mut current));
            } else {
                current.clear();
            }
        }
    }
    if current.chars().count() >= 4 {
        out.push(current);
    }
    out.into_iter()
}

/// Extracts significant numeric tokens: decimals (`0.043`, `95.2`) or integers with >= 3 digits (`1998`, `1024`).
/// Ignores bare 1-2 digit numbers (page numbers, list indices, trivial counts) to reduce noise.
fn extract_numbers(text: &str) -> impl Iterator<Item = String> + '_ {
    let chars: Vec<char> = text.chars().collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        if chars[i].is_ascii_digit() {
            let start = i;
            let mut has_dot = false;
            while i < chars.len() {
                if chars[i].is_ascii_digit() {
                    i += 1;
                } else if chars[i] == '.'
                    && !has_dot
                    && i + 1 < chars.len()
                    && chars[i + 1].is_ascii_digit()
                {
                    has_dot = true;
                    i += 1;
                } else {
                    break;
                }
            }
            // Skip tokens attached to letters (e.g., identifiers like `v2024` or `fig100`).
            let left_alpha = start > 0 && chars[start - 1].is_alphabetic();
            let right_alpha = i < chars.len() && chars[i].is_alphabetic();
            if !left_alpha && !right_alpha {
                let token: String = chars[start..i].iter().collect();
                if has_dot || token.len() >= 3 {
                    out.push(token);
                }
            }
        } else {
            i += 1;
        }
    }
    out.into_iter()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn gradient_image(width: u32, height: u32) -> RgbImage {
        let mut pixels = Vec::with_capacity((width * height * 3) as usize);
        for y in 0..height {
            for x in 0..width {
                pixels.push(((x * 255) / width.max(1)) as u8);
                pixels.push(((y * 255) / height.max(1)) as u8);
                pixels.push(((x + y) % 256) as u8);
            }
        }
        RgbImage {
            width,
            height,
            pixels,
        }
    }

    #[test]
    fn round_trips_rgb_png_losslessly() {
        let image = gradient_image(97, 63);
        let encoded = encode_png(&image).unwrap();
        let decoded = decode_png(&encoded).unwrap();
        assert_eq!(decoded, image);
    }

    #[test]
    fn decodes_rgba_png_composited_over_white() {
        // 2x1 RGBA PNG: pixel 0 is semi-transparent red (200, 0, 0, 128), pixel 1 is transparent.
        let mut raw = vec![0u8]; // filter None
        raw.extend_from_slice(&[200, 0, 0, 128, 10, 20, 30, 0]);
        let mut encoder = ZlibEncoder::new(Vec::new(), Compression::fast());
        encoder.write_all(&raw).unwrap();
        let idat = encoder.finish().unwrap();
        let mut png = Vec::new();
        png.extend_from_slice(&PNG_SIGNATURE);
        let mut ihdr = [0u8; 13];
        ihdr[0..4].copy_from_slice(&2u32.to_be_bytes());
        ihdr[4..8].copy_from_slice(&1u32.to_be_bytes());
        ihdr[8] = 8;
        ihdr[9] = 6; // RGBA
        write_chunk(&mut png, b"IHDR", &ihdr);
        write_chunk(&mut png, b"IDAT", &idat);
        write_chunk(&mut png, b"IEND", &[]);

        let decoded = decode_png(&png).unwrap();
        assert_eq!(decoded.width, 2);
        assert_eq!(decoded.height, 1);
        // Pixel 0: red=composite(200,128)=227, green=composite(0,128)=127, blue=127
        assert_eq!(&decoded.pixels[0..3], &[227, 127, 127]);
        // Pixel 1: fully transparent -> white
        assert_eq!(&decoded.pixels[3..6], &[255, 255, 255]);
    }

    #[test]
    fn decodes_all_five_png_scanline_filters() {
        let img = gradient_image(16, 5);
        let stride = (img.width as usize) * 3;
        let mut raw = Vec::new();
        for y in 0..img.height as usize {
            let filter = y as u8; // 0, 1, 2, 3, 4
            raw.push(filter);
            let cur = &img.pixels[y * stride..(y + 1) * stride];
            let prev = if y > 0 {
                &img.pixels[(y - 1) * stride..y * stride]
            } else {
                &[0u8; 48][..]
            };
            for i in 0..stride {
                let left = if i >= 3 { cur[i - 3] } else { 0 };
                let up = prev[i];
                let up_left = if i >= 3 { prev[i - 3] } else { 0 };
                let pred = match filter {
                    0 => 0,
                    1 => left,
                    2 => up,
                    3 => ((u16::from(left) + u16::from(up)) / 2) as u8,
                    4 => paeth(left, up, up_left),
                    _ => unreachable!(),
                };
                raw.push(cur[i].wrapping_sub(pred));
            }
        }
        let mut encoder = ZlibEncoder::new(Vec::new(), Compression::fast());
        encoder.write_all(&raw).unwrap();
        let idat = encoder.finish().unwrap();
        let mut png = Vec::new();
        png.extend_from_slice(&PNG_SIGNATURE);
        let mut ihdr = [0u8; 13];
        ihdr[0..4].copy_from_slice(&img.width.to_be_bytes());
        ihdr[4..8].copy_from_slice(&img.height.to_be_bytes());
        ihdr[8] = 8;
        ihdr[9] = 2;
        write_chunk(&mut png, b"IHDR", &ihdr);
        write_chunk(&mut png, b"IDAT", &idat);
        write_chunk(&mut png, b"IEND", &[]);

        assert_eq!(decode_png(&png).unwrap(), img);
    }

    #[test]
    fn rejects_corrupt_crc_and_oversized_dimensions() {
        let mut png = encode_png(&RgbImage::new_white(10, 10).unwrap()).unwrap();
        let last = png.len() - 1;
        png[last] ^= 0xff;
        assert!(decode_png(&png).is_err());

        let mut bad = Vec::new();
        bad.extend_from_slice(&PNG_SIGNATURE);
        let mut ihdr = [0u8; 13];
        ihdr[0..4].copy_from_slice(&9000u32.to_be_bytes());
        ihdr[4..8].copy_from_slice(&9000u32.to_be_bytes());
        ihdr[8] = 8;
        ihdr[9] = 2;
        write_chunk(&mut bad, b"IHDR", &ihdr);
        write_chunk(&mut bad, b"IEND", &[]);
        assert!(decode_png(&bad).is_err());
    }

    #[test]
    fn crops_normalized_coordinates_accurately_and_rejects_invalid_boxes() {
        let mut img = RgbImage::new_white(200, 100).unwrap();
        // Paint a solid crimson block in the normalized box [250..750, 200..800] -> px [50..150, 20..80]
        for y in 20..80 {
            for x in 50..150 {
                img.set_pixel(x, y, [180, 20, 40]);
            }
        }
        let crop = crop_normalized(&img, 250, 200, 750, 800).unwrap();
        assert_eq!((crop.width, crop.height), (100, 60));
        assert!(crop
            .pixels
            .as_chunks::<3>()
            .0
            .iter()
            .all(|px| *px == [180, 20, 40]));

        assert!(crop_normalized(&img, 500, 200, 500, 800).is_err());
        assert!(crop_normalized(&img, 200, 200, 205, 800).is_err());
        assert!(crop_normalized(&img, 0, 0, 1001, 500).is_err());
    }

    #[test]
    fn downscale_and_grid_preserve_valid_png_output() {
        let img = gradient_image(2400, 1600);
        let scaled = downscale_width(&img, PREVIEW_MAX_WIDTH);
        assert_eq!((scaled.width, scaled.height), (1200, 800));
        let gridded = annotate_grid(&scaled);
        assert_ne!(gridded.pixels, scaled.pixels);
        let encoded = encode_png(&gridded).unwrap();
        let decoded = decode_png(&encoded).unwrap();
        assert_eq!(decoded, gridded);
    }

    #[test]
    fn coverage_audit_flags_missing_pages_and_numbers_without_false_positives() {
        let page1 = (
            1,
            "Introduction section discusses quantum chromodynamics lattice calculations \
             using improved fermions across multiple temperatures reaching 0.043 and 1998 \
             observations with systematic uncertainties carefully evaluated throughout \
             experimental methodology measurements calibration spectroscopy analysis \
             validation benchmarks convergence perturbation theory renormalization \
             correlation functions observables ensembles"
                .to_string(),
        );
        let page2 = (
            2,
            "Appendix contains detailed derivations regarding hamiltonian eigenvalues \
             boundary conditions numerical integrators stability criteria precision \
             tolerance 0.0025 and 4096 grid points across every dimension with \
             additional verification tables comparing baseline implementations against \
             optimized solvers performance profiles throughput latency memory bandwidth"
                .to_string(),
        );
        let converted = "Introduction section discusses quantum chromodynamics lattice \
            calculations using improved fermions across multiple temperatures reaching 0.043 \
            and 1998 observations with systematic uncertainties carefully evaluated throughout \
            experimental methodology measurements calibration spectroscopy analysis validation \
            benchmarks convergence perturbation theory renormalization correlation functions \
            observables ensembles. We skipped the appendix completely.";

        let audit = audit_pdf_coverage(&[page1, page2], converted);
        assert_eq!(audit.audited_pages, 2);
        assert_eq!(audit.low_coverage_pages.len(), 1);
        assert_eq!(audit.low_coverage_pages[0].page, 2);
        assert!(audit
            .missing_numbers
            .iter()
            .any(|m| m.page == 2 && m.token == "0.0025"));
        assert!(audit
            .missing_numbers
            .iter()
            .any(|m| m.page == 2 && m.token == "4096"));
        assert!(!audit.missing_numbers.iter().any(|m| m.token == "0.043"));
    }
}

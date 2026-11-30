//! 缩略图生成与磁盘缓存。
//!
//! 核心认知（方案第七节）：**选片只需要「内嵌 JPEG 预览 + 元数据」，不需要 demosaic。**
//!
//! 相机在写 RAW 的时候，已经顺手存了一张全尺寸 JPEG 预览在文件里。把它抠出来，
//! 比任何 RAW 解码库都快（10-30 倍），而且色彩就是那台机身的原味。
//! 这也意味着「NEF 能不能显示」只取决于一件事：能不能正确抠出内嵌预览——
//! 而这跟相机型号无关，任何 RAW 格式都吃得下。

use anyhow::{anyhow, Context, Result};
use memmap2::Mmap;
use std::fs::File;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

/// 三级缓存尺寸。micro 给时间线/胶片条，grid 给网格，loupe 给单张查看。
pub const SIZE_MICRO: u32 = 160;
pub const SIZE_GRID: u32 = 512;
pub const SIZE_LOUPE: u32 = 1600;

/// 放大到 100% 时按需生成的一档。
///
/// 内嵌预览往往是全尺寸的（两千多万像素），1600px 放大两倍就糊了，
/// 而「这张对上焦没有」恰恰要在 100% 下才看得准。所以留一档大的，
/// 但只在真的放大时才生成——常规浏览不该为它付磁盘和解码的钱。
pub const SIZE_PREVIEW: u32 = 4096;

/// 内嵌预览的最小宽度。低于这个值的候选是 EXIF 里的小缩略图（通常是 160px），不采用。
const MIN_PREVIEW_WIDTH: u32 = 640;

/// 单个候选 JPEG 的解析上限，防止把大块非 JPEG 数据误判成一张图。
const MAX_CANDIDATE_BYTES: usize = 64 * 1024 * 1024;

/// 一段候选 JPEG 在文件里的位置和尺寸。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct JpegSpan {
    /// 起始偏移（指向 SOI 的 0xFF）
    pub start: usize,
    /// 结束偏移（EOI 之后一位，即切片上界）
    pub end: usize,
    pub width: u32,
    pub height: u32,
}

impl JpegSpan {
    pub fn len(&self) -> usize {
        self.end - self.start
    }
    pub fn pixels(&self) -> u64 {
        self.width as u64 * self.height as u64
    }
}

/// 从文件里读出最好的一张 JPEG。
///
/// 返回 `(字节, 走的路由)`。路由用于诊断——出问题时能一眼看出是抠预览失败
/// 还是别的原因，写进 `photos.decode_path`。
pub fn best_jpeg_from_file(path: &Path) -> Result<(Vec<u8>, &'static str)> {
    let file = File::open(path).with_context(|| format!("无法打开 {}", path.display()))?;
    // mmap：不把几十 MB 的 RAW 拷进内存，让系统按需分页。
    let map =
        unsafe { Mmap::map(&file) }.with_context(|| format!("无法映射 {}", path.display()))?;

    match best_jpeg(&map) {
        Some(span) => {
            let route = if span.start == 0 {
                "file-jpeg"
            } else {
                "embedded-jpeg"
            };
            Ok((map[span.start..span.end].to_vec(), route))
        }
        None => Err(anyhow!(
            "在文件里找不到可用的 JPEG 预览（{}）",
            path.display()
        )),
    }
}

/// 扫描整段数据，列出所有合法的 JPEG（已按面积从大到小排好）。
pub fn jpeg_spans(data: &[u8]) -> Vec<JpegSpan> {
    let mut found: Vec<JpegSpan> = Vec::new();

    let mut i = 0usize;
    while i + 3 < data.len() {
        // SOI 后面必然紧跟一个标记，所以是 FF D8 FF
        if data[i] == 0xFF && data[i + 1] == 0xD8 && data[i + 2] == 0xFF {
            if let Some(rel) = parse_jpeg_span(&data[i..]) {
                // parse_jpeg_span 返回的是相对切片的位置，这里换算成文件内绝对偏移
                let span = JpegSpan {
                    start: i,
                    end: i + rel.end,
                    width: rel.width,
                    height: rel.height,
                };
                if span.len() <= MAX_CANDIDATE_BYTES {
                    found.push(span);
                }
                // 从这张图的结尾继续找，避免在大图内部反复匹配
                i = span.end.max(i + 2);
                continue;
            }
        }
        i += 1;
    }

    found.sort_by_key(|s| std::cmp::Reverse(s.pixels()));
    found
}

/// 扫描整段数据，返回面积最大的那张合法 JPEG。
///
/// 「面积最大」是关键：NEF 里往往存着不止一张 JPEG——EXIF 里有个 160px 小缩略图，
/// 后面还有全尺寸预览。取最大才不会挑错。
///
/// 但「最大」不等于「最合适」：显示大图确实要最大的，
/// 而只要一张缩略图的时候，解全尺寸那张纯属浪费——见 [`fitting_jpeg`]。
pub fn best_jpeg(data: &[u8]) -> Option<JpegSpan> {
    jpeg_spans(data)
        .into_iter()
        .find(|s| s.width >= MIN_PREVIEW_WIDTH)
}

/// 长边不小于 `min_width` 的里面**面积最小**的那张。
///
/// 一台尼康 Z50II 的 NEF 里实测躺着四张 JPEG：160、640、1620、5568。
/// 只要一千多像素宽就够用的场合（人脸检测就是），解 1620 那张比解 5568 那张
/// 快一个数量级——差的是两千万像素的解码和缩放，而结果对模型来说没区别。
///
/// 没有任何一张够大时返回 `None`，调用方自己决定要不要退到 [`best_jpeg`]。
pub fn fitting_jpeg(data: &[u8], min_width: u32) -> Option<JpegSpan> {
    jpeg_spans(data)
        .into_iter()
        .filter(|s| s.width.max(s.height) >= min_width)
        .min_by_key(|s| s.pixels())
}

/// 从文件里读出「够用就行」的那张 JPEG（见 [`fitting_jpeg`]）。
pub fn fitting_jpeg_from_file(path: &Path, min_width: u32) -> Result<(Vec<u8>, &'static str)> {
    let file = File::open(path).with_context(|| format!("无法打开 {}", path.display()))?;
    let map =
        unsafe { Mmap::map(&file) }.with_context(|| format!("无法映射 {}", path.display()))?;

    fitting_jpeg(&map, min_width)
        .map(|span| {
            let route = if span.start == 0 {
                "file-jpeg"
            } else {
                "embedded-jpeg"
            };
            (map[span.start..span.end].to_vec(), route)
        })
        .ok_or_else(|| {
            anyhow!(
                "在文件里找不到 {min_width} 像素宽的 JPEG 预览（{}）",
                path.display()
            )
        })
}

/// 解析一张 JPEG，返回它在 `data` 里的结束位置和宽高。
///
/// **必须按标记段解析，不能简单地找「SOI 之后的第一个 EOI」。**
/// RAW 里的预览本身带 EXIF，EXIF (APP1) 里可能又嵌着一张缩略图 JPEG；
/// 如果碰巧撞上那张缩略图的 EOI，就会截出一段残缺数据。
/// 正确做法是把 APP1 当成不透明载荷整段跳过。
fn parse_jpeg_span(data: &[u8]) -> Option<JpegSpan> {
    if data.len() < 4 || data[0] != 0xFF || data[1] != 0xD8 {
        return None;
    }

    let mut i = 2usize;
    let mut width = 0u32;
    let mut height = 0u32;

    loop {
        if i + 1 >= data.len() {
            return None;
        }
        if data[i] != 0xFF {
            return None; // 标记必须以 0xFF 开头，否则说明这段不是规整的 JPEG
        }
        // 允许 0xFF 填充字节
        while i < data.len() && data[i] == 0xFF {
            i += 1;
        }
        if i >= data.len() {
            return None;
        }
        let marker = data[i];
        i += 1;

        match marker {
            // 无长度字段的标记：TEM、RSTn
            0x01 | 0xD0..=0xD7 => continue,
            // 又遇到 SOI：结构异常，放弃（嵌套图由 APP1 整段跳过处理，不该走到这里）
            0xD8 => return None,
            // EOI：图还没扫完就结束了
            0xD9 => return None,
            0xDA => {
                // SOS：先跳过扫描头，再在熵编码数据里找 EOI
                let len = read_len(data, i)?;
                let next = i.checked_add(len)?;
                if next > data.len() {
                    return None;
                }
                i = next;

                while i + 1 < data.len() {
                    if data[i] == 0xFF {
                        let m = data[i + 1];
                        match m {
                            0xD9 => {
                                if width > 0 && height > 0 {
                                    return Some(JpegSpan {
                                        start: 0,
                                        end: i + 2,
                                        width,
                                        height,
                                    });
                                }
                                return None;
                            }
                            // FF00 是转义、RSTn 是重同步标记，都继续扫
                            0x00 | 0xD0..=0xD7 => {
                                i += 2;
                                continue;
                            }
                            _ => break, // 熵数据里出现别的标记：退回外层按段解析
                        }
                    }
                    i += 1;
                }
                if i + 1 >= data.len() {
                    return None;
                }
                // 外层循环从当前位置继续（i 指向 0xFF），确保有推进、不死循环
                continue;
            }
            _ => {
                let len = read_len(data, i)?;
                // SOF0..SOF15 带尺寸，其中 C4=DHT / C8=JPG / CC=DAC 不是 SOF
                if (0xC0..=0xCF).contains(&marker)
                    && marker != 0xC4
                    && marker != 0xC8
                    && marker != 0xCC
                {
                    // 段结构：len(2) 精度(1) 高(2) 宽(2)
                    if len < 7 {
                        return None;
                    }
                    let h = u16::from_be_bytes([data[i + 3], data[i + 4]]) as u32;
                    let w = u16::from_be_bytes([data[i + 5], data[i + 6]]) as u32;
                    if w > 0 && h > 0 {
                        width = w;
                        height = h;
                    }
                }
                let next = i.checked_add(len)?;
                if next > data.len() {
                    return None;
                }
                i = next;
            }
        }
    }
}

fn read_len(data: &[u8], i: usize) -> Option<usize> {
    if i + 1 >= data.len() {
        return None;
    }
    let len = u16::from_be_bytes([data[i], data[i + 1]]) as usize;
    // 长度字段自身占 2 字节，小于 2 不合法
    if len < 2 {
        return None;
    }
    Some(len)
}

// ---------------------------------------------------------------------------
// 生成与缓存
// ---------------------------------------------------------------------------

/// 一次缩略图请求的结果，兼作诊断信息。
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThumbInfo {
    pub path: PathBuf,
    /// embedded-jpeg / file-jpeg / data-url
    pub route: String,
    pub source_width: u32,
    pub source_height: u32,
    pub from_cache: bool,
}

/// 缓存键：指纹 + 方向 + 尺寸。
///
/// 方向必须进键：同一张竖拍，方向缺失时生成的是横躺缩略图，补回方向后应该是竖图。
/// 旧实现只哈希指纹+尺寸，导致「修好了方向却仍显示横躺」——缓存一直命中旧像素。
/// 手动旋转也走同一个方向值，转一下键就变，旧图自然作废，不需要删文件。
fn cache_key(fingerprint: &str, orientation: Option<i64>, size: u32) -> String {
    let mut hasher = blake3::Hasher::new();
    hasher.update(fingerprint.as_bytes());
    hasher.update(b"|");
    // None 用一个不可能与 EXIF 值（1-8）冲突的标记，别和「方向 1」混成同一个键
    hasher.update(
        orientation
            .map(|v| v.to_string())
            .unwrap_or_else(|| "none".into())
            .as_bytes(),
    );
    hasher.update(b"|");
    hasher.update(size.to_string().as_bytes());
    hasher.finalize().to_hex()[..20].to_string()
}

/// 缓存文件路径：按哈希前两位分桶，避免单目录塞满几万个文件。
fn cache_path(root: &Path, fingerprint: &str, orientation: Option<i64>, size: u32) -> PathBuf {
    let key = cache_key(fingerprint, orientation, size);
    root.join(&key[..2]).join(format!("{key}-{size}.jpg"))
}

/// 解码一张照片，按降级链依次尝试，最后兜底到占位图。
///
/// 四级：
///
/// 1. `embedded-jpeg` / `file-jpeg` —— 抠内嵌预览。最快，绝大多数照片走这里，
///    而且色彩就是机身原味（相机自己写的 JPEG）。
/// 2. `image-decode` —— 文件本身就是标准位图（PNG / TIFF / 没有内嵌预览的 JPEG）。
/// 3. `raw-decode` —— 完整 RAW 解码（demosaic）。慢一个数量级，但覆盖面广，
///    专门对付「RAW 里没存预览」或预览被裁掉的情况。
/// 4. `placeholder` —— 以上全失败时给一张占位图，网格里至少不是一片空白。
///
/// 路由会写进 `photos.decode_path`：出问题时能一眼看出卡在哪一级，
/// 而不是只看到「这张显示不出来」。
pub fn decode_source(path: &Path) -> Result<(image::DynamicImage, &'static str)> {
    // 1. 内嵌预览
    if let Ok((bytes, route)) = best_jpeg_from_file(path) {
        if let Ok(img) = image::load_from_memory_with_format(&bytes, image::ImageFormat::Jpeg) {
            return Ok((img, route));
        }
    }

    // 2. 标准位图。NEF 之类的 RAW 在这里必然失败（image crate 不认），不影响。
    if let Ok(img) = image::open(path) {
        return Ok((img, "image-decode"));
    }

    // 3. RAW 完整解码
    if let Ok(img) = decode_raw(path) {
        return Ok((img, "raw-decode"));
    }

    // 4. 占位图
    Ok((placeholder(1024, 683), "placeholder"))
}

/// 完整 RAW 解码：demosaic + 白平衡 + 转 sRGB。
///
/// 只做「够缩略图看」的质量：2×2 拜耳块合并成一个 RGB 像素，分辨率减半。
/// 从六千万像素减到三千万，仍远超 512px 网格的需求，而速度是全尺寸 demosaic
/// 的几十倍——这一级本来就是兜底，没必要为它付全尺寸处理的代价。
fn decode_raw(path: &Path) -> Result<image::DynamicImage> {
    let mut raw = rawler::decode_file(path).map_err(|e| anyhow!("RAW 解码失败：{e}"))?;

    // 去黑电平、按白电平归一化，数据变成 0.0..1.0 的 f32
    raw.apply_scaling()
        .map_err(|e| anyhow!("RAW 电平归一化失败：{e}"))?;

    let w = raw.width;
    let h = raw.height;
    let data = match &raw.data {
        rawler::RawImageData::Float(d) => d,
        _ => return Err(anyhow!("RAW 数据不是浮点格式")),
    };
    if w < 4 || h < 4 {
        return Err(anyhow!("RAW 尺寸异常：{w}×{h}"));
    }

    // 白平衡：机身给的是 RGBE 顺序的系数，归一化后按通道缩放
    let wb = raw.neutralwb();
    let gain = {
        let g = [wb[0], wb[1], wb[2]];
        let avg = (g[0] + g[1] + g[2]) / 3.0;
        if avg > 0.0 {
            [g[0] / avg, g[1] / avg, g[2] / avg]
        } else {
            [1.0, 1.0, 1.0]
        }
    };

    let cfa = raw.cropped_cfa();
    let out_w = w / 2;
    let out_h = h / 2;
    let mut out = image::RgbImage::new(out_w as u32, out_h as u32);

    for y in 0..out_h {
        for x in 0..out_w {
            // 2×2 块里每个位置贡献自己的颜色通道；同一通道出现多次（G 有两个）取平均
            let mut sum = [0f32; 3];
            let mut cnt = [0u32; 3];
            for dy in 0..2 {
                for dx in 0..2 {
                    let sy = y * 2 + dy;
                    let sx = x * 2 + dx;
                    if sy >= h || sx >= w {
                        continue;
                    }
                    let ch = cfa.color_at(sy, sx);
                    if ch < 3 {
                        sum[ch] += data[sy * w + sx];
                        cnt[ch] += 1;
                    }
                }
            }
            let mut rgb = [0f32; 3];
            for c in 0..3 {
                let v = if cnt[c] > 0 {
                    sum[c] / cnt[c] as f32 * gain[c]
                } else {
                    // 该通道在这块里缺失（比如非 RGGB 排列），用其它通道的均值顶上
                    let others: Vec<f32> = (0..3)
                        .filter(|&k| cnt[k] > 0)
                        .map(|k| sum[k] / cnt[k] as f32 * gain[k])
                        .collect();
                    if others.is_empty() {
                        0.0
                    } else {
                        others.iter().sum::<f32>() / others.len() as f32
                    }
                };
                rgb[c] = linear_to_srgb(v.clamp(0.0, 1.0));
            }
            out.put_pixel(
                x as u32,
                y as u32,
                image::Rgb([
                    (rgb[0] * 255.0) as u8,
                    (rgb[1] * 255.0) as u8,
                    (rgb[2] * 255.0) as u8,
                ]),
            );
        }
    }

    Ok(image::DynamicImage::ImageRgb8(out))
}

/// 线性光 → sRGB 编码。不做这一步 RAW 出来的图会黑得几乎看不见。
fn linear_to_srgb(v: f32) -> f32 {
    if v <= 0.0031308 {
        v * 12.92
    } else {
        1.055 * v.powf(1.0 / 2.4) - 0.055
    }
}

/// 占位图：斜纹底 + 一个「没有预览」的方框。
///
/// 纯代码画，不引额外依赖，也不读任何字体——它只在最坏情况下出现，
/// 能让人一眼看出「这张没能解出来」，而不是看到一个空洞。
pub fn placeholder(width: u32, height: u32) -> image::DynamicImage {
    let mut img = image::RgbImage::from_pixel(width, height, image::Rgb([38, 40, 45]));

    // 斜纹：让占位图和「加载中」的纯色块区分开
    for y in 0..height {
        for x in 0..width {
            if ((x + y) / 32) % 2 == 0 {
                img.put_pixel(x, y, image::Rgb([46, 48, 54]));
            }
        }
    }

    // 中间的方框 + 一条对角线，形状类似「图片」图标被打叉
    let side = width.min(height) / 4;
    let left = width / 2 - side / 2;
    let top = height / 2 - side / 2;
    let fg = image::Rgb([120, 124, 133]);
    let stroke = (width / 256).max(2);

    for t in 0..stroke {
        for i in 0..side {
            // 上下两条边
            for &dx in &[left + i] {
                for &dy in &[top + t, top + side - 1 - t] {
                    if dx < width && dy < height {
                        img.put_pixel(dx, dy, fg);
                    }
                }
            }
            // 左右两条边
            for &dy in &[top + i] {
                for &dx in &[left + t, left + side - 1 - t] {
                    if dx < width && dy < height {
                        img.put_pixel(dx, dy, fg);
                    }
                }
            }
        }
        // 对角线（方框的斜杠）
        for i in 0..side {
            let dx = left + i;
            let dy = top + i;
            for k in 0..stroke {
                if dx < width && dy + k < height {
                    img.put_pixel(dx, dy + k, fg);
                }
            }
        }
    }

    image::DynamicImage::ImageRgb8(img)
}
///
/// 多个尺寸会复用同一次解码——解码是整条链路里最贵的一步。
/// **返回顺序与 `sizes` 一一对应**，调用方可以直接按下标取。
pub fn ensure(
    thumbs_root: &Path,
    fingerprint: &str,
    source: &Path,
    sizes: &[u32],
    orientation: Option<i64>,
) -> Result<(Vec<ThumbInfo>, &'static str)> {
    let mut slots: Vec<Option<ThumbInfo>> = sizes
        .iter()
        .map(|&size| {
            let path = cache_path(thumbs_root, fingerprint, orientation, size);
            // 0 字节文件多半是上次进程被杀时留下的半成品，不能当缓存命中，
            // 否则会一直拿一张空图去喂前端。
            let usable = path
                .metadata()
                .map(|m| m.is_file() && m.len() > 0)
                .unwrap_or(false);
            usable.then(|| ThumbInfo {
                path,
                route: "cached".into(),
                source_width: 0,
                source_height: 0,
                from_cache: true,
            })
        })
        .collect();

    if slots.iter().all(|s| s.is_some()) {
        return Ok((slots.into_iter().flatten().collect(), "cached"));
    }

    // 降级链：抠预览 → 标准位图 → RAW 解码 → 占位图。走到最后一级也不会失败。
    let (mut img, route) = decode_source(source)?;
    let source_width = img.width();
    let source_height = img.height();

    // 方向校正必须在缩放前做，否则宽高比会被搞错
    if let Some(o) = exif_orientation(orientation) {
        img.apply_orientation(o);
    }

    for (idx, &size) in sizes.iter().enumerate() {
        if slots[idx].is_some() {
            continue;
        }
        let path = cache_path(thumbs_root, fingerprint, orientation, size);
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let encoded = encode_thumb(&img, size)?;
        write_atomic(&path, &encoded)?;
        slots[idx] = Some(ThumbInfo {
            path,
            route: route.to_string(),
            source_width,
            source_height,
            from_cache: false,
        });
    }

    Ok((slots.into_iter().flatten().collect(), route))
}

/// 缩放到目标尺寸并编码为 JPEG。
///
/// 用 `thumbnail()` 而不是 `resize()`：从 6000px 缩到 512px 这种大比例下采样，
/// `thumbnail()` 的快速算法质量更好也更省时间；超过原尺寸时不会放大。
fn encode_thumb(img: &image::DynamicImage, size: u32) -> Result<Vec<u8>> {
    let scaled = if img.width() <= size && img.height() <= size {
        img.clone()
    } else {
        img.thumbnail(size, size)
    };

    let mut out = Vec::new();
    let mut encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 85);
    encoder.encode_image(&scaled).context("缩略图编码失败")?;
    Ok(out)
}

/// 先写临时文件再改名。避免中途被杀进程时留下半张图，
/// 而半张图会被下次运行当成「已缓存」。
///
/// **临时文件名每次都必须唯一**：同一张照片被多个线程同时请求是常态
/// （滚动、分组刷新、重新载入都会撞上）。以前固定用 `xxx.jpg.tmp`，
/// 后来的 `create` 会把前一个线程正在写的文件截断，前一个线程 rename 走之后，
/// 后一个线程再 rename 就拿到 ENOENT，前端只看到一句「预览提取失败」。
fn write_atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let seq = SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = path.with_extension(format!("jpg.{}.{seq}.tmp", std::process::id()));

    let result = (|| -> Result<()> {
        {
            let mut f =
                File::create(&tmp).with_context(|| format!("无法写入 {}", tmp.display()))?;
            f.write_all(bytes)?;
        }
        match std::fs::rename(&tmp, path) {
            Ok(()) => Ok(()),
            // 另一个线程已经把同一份缓存写好了：目标存在就算成功，
            // 一次正常的并发重叠不该被报成错误。
            Err(_) if path.is_file() => Ok(()),
            Err(e) => Err(e).with_context(|| format!("无法写入 {}", path.display())),
        }
    })();

    // rename 成功后 tmp 已经不存在，删不掉也无所谓
    let _ = std::fs::remove_file(&tmp);
    result
}

/// 从 Exif 容器里找 Orientation：先看标准的 IFD0，再全局扫一遍字段。
///
/// `get_field` 只能按 IFD 索引查，而 kamadak-exif 没有暴露「ExifIFD」的 In 常量。
/// 后期工具偶尔会把 Orientation 挪进子 IFD，这时候 `fields()` 全局兜底就能找到。
pub fn find_orientation(exif: &exif::Exif) -> Option<i64> {
    use exif::Tag;

    exif.get_field(Tag::Orientation, exif::In::PRIMARY)
        .or_else(|| exif.fields().find(|f| f.tag == Tag::Orientation))
        .and_then(|f| f.value.get_uint(0))
        .map(|v| v as i64)
}

/// 从一段 JPEG 字节里读 EXIF Orientation（1-8）。
///
/// 为什么需要这个：手机照片经微信 / LANDrop 转存后，主文件的 EXIF 常常只剩半截，
/// `exif::Reader` 读整个文件会报错。但抠出来的内嵌预览（或 JPG 文件本身）仍是完整
/// JPEG，它的 APP1 里往往还留着 Orientation。扫描时拿不到方向，就靠这里补一口。
///
/// IFD0 和 ExifIFD 都找：标准的 Orientation 在 IFD0，但后期工具偶尔会挪到 ExifIFD。
/// 读不到就返回 None——调用方据此知道「这张真的没方向信息」，而不是当成 1。
pub fn orientation_from_jpeg_bytes(bytes: &[u8]) -> Option<i64> {
    let exif = exif::Reader::new()
        .read_from_container(&mut std::io::Cursor::new(bytes))
        .ok()?;
    find_orientation(&exif)
}

/// 从一段字节里按 TIFF 结构找 IFD0 的 Orientation（1-8）。
///
/// 为什么需要它：佳能 CR3 用 ISO BMFF 容器，EXIF 不是普通 JPEG 的 APP1，
/// 而是塞在 `moov/uuid` box 里的一段**标准 TIFF**（`II*\0` 开头）。
/// `kamadak-exif` 读不了 BMFF 容器；内嵌 JPEG 预览又不带 APP1（实测 CR3 三张预览全无）。
/// 于是两条常规路都断，方向读到 NULL，竖拍 RAW 横躺显示。
///
/// 这里直接在一定范围内扫 TIFF 头（`II*\0` / `MM\0*`），解析出 IFD0 里的
/// Orientation tag (0x0112)。对 CR3 / NEF / DNG 都通用，且不依赖新依赖。
///
/// `limit` 是扫描窗口大小——TIFF 头一定在文件前部（CR3 实测在偏移 320），
/// 只读前 1MB 既能覆盖所有真实素材，又不会为一个方向把几十 MB 的 RAW 全读一遍。
/// 从裸 TIFF 段抠出的 EXIF 原始值。
///
/// CR3/CR2 这类 ISO BMFF 容器把 EXIF 塞在 `moov/uuid` 里的标准 TIFF 段，
/// `kamadak-exif` 只认 JPEG APP1 / 独立 TIFF 文件，读不了它。这里直接扫
/// 裸 TIFF 头解析，字段语义与 JPEG 的 EXIF 完全一致。业务解析（时间字符串、
/// 快门格式化）留给 indexer，避免模块互相依赖。
#[derive(Default, Debug, Clone, PartialEq)]
pub struct TiffMeta {
    pub taken_at_text: Option<String>,
    pub camera_model: Option<String>,
    pub camera_serial: Option<String>,
    pub lens: Option<String>,
    pub focal_len: Option<f64>,
    pub aperture: Option<f64>,
    pub exposure_secs: Option<f64>,
    pub iso: Option<i64>,
    pub orientation: Option<i64>,
    pub width: Option<i64>,
    pub height: Option<i64>,
}

impl TiffMeta {
    fn has_any(&self) -> bool {
        self.taken_at_text.is_some()
            || self.camera_model.is_some()
            || self.camera_serial.is_some()
            || self.lens.is_some()
            || self.focal_len.is_some()
            || self.aperture.is_some()
            || self.exposure_secs.is_some()
            || self.iso.is_some()
            || self.orientation.is_some()
            || self.width.is_some()
            || self.height.is_some()
    }

    /// 后扫到的段只补当前空缺，不覆盖先扫到的主段。
    fn merge_missing(&mut self, other: TiffMeta) {
        macro_rules! fill {
            ($($f:ident),* $(,)?) => { $( if self.$f.is_none() { self.$f = other.$f; } )* };
        }
        fill!(
            taken_at_text,
            camera_model,
            camera_serial,
            lens,
            focal_len,
            aperture,
            exposure_secs,
            iso,
            orientation,
            width,
            height
        );
    }
}

/// 一个裸 TIFF 段的读取器。`start` 是 TIFF 头在整段字节里的绝对位置，
/// 字段里的小偏移都相对它——这是 TIFF 规范，不是相对 IFD。
struct TiffSeg<'a> {
    bytes: &'a [u8],
    start: usize,
    le: bool,
}

impl<'a> TiffSeg<'a> {
    fn rd16(&self, p: usize) -> Option<u16> {
        let b = self.bytes.get(p..p + 2)?;
        Some(if self.le {
            u16::from_le_bytes([b[0], b[1]])
        } else {
            u16::from_be_bytes([b[0], b[1]])
        })
    }

    fn rd32(&self, p: usize) -> Option<u32> {
        let b = self.bytes.get(p..p + 4)?;
        Some(if self.le {
            u32::from_le_bytes([b[0], b[1], b[2], b[3]])
        } else {
            u32::from_be_bytes([b[0], b[1], b[2], b[3]])
        })
    }

    /// 取字段值字节：≤4 字节内联在 value 区，否则 value 区是相对 TIFF 头的偏移。
    fn value_bytes(&self, e: usize, typ: u16, count: u32) -> Option<&'a [u8]> {
        let unit = match typ {
            1 | 2 | 6 | 7 => 1,
            3 => 2,
            4 | 9 => 4,
            5 | 10 => 8,
            _ => return None,
        };
        let need = (count as usize).checked_mul(unit)?;
        if need == 0 {
            return None;
        }
        let value_pos = e.checked_add(8)?;
        if need <= 4 {
            self.bytes.get(value_pos..value_pos + need)
        } else {
            let p = self.start.checked_add(self.rd32(value_pos)? as usize)?;
            self.bytes.get(p..p + need)
        }
    }

    fn ascii(&self, e: usize, typ: u16, count: u32) -> Option<String> {
        let b = self.value_bytes(e, typ, count)?;
        let s: Vec<u8> = b.iter().copied().take_while(|&c| c != 0).collect();
        let s = String::from_utf8_lossy(&s).trim().to_string();
        if s.is_empty() {
            None
        } else {
            Some(s)
        }
    }

    fn uint(&self, e: usize, typ: u16, count: u32) -> Option<i64> {
        if count == 0 {
            return None;
        }
        let b = self.value_bytes(e, typ, count)?;
        match typ {
            3 => Some(if self.le {
                u16::from_le_bytes([b[0], b[1]])
            } else {
                u16::from_be_bytes([b[0], b[1]])
            } as i64),
            4 | 9 => Some(if self.le {
                u32::from_le_bytes([b[0], b[1], b[2], b[3]])
            } else {
                u32::from_be_bytes([b[0], b[1], b[2], b[3]])
            } as i64),
            _ => None,
        }
    }

    fn rational(&self, e: usize, typ: u16, count: u32) -> Option<f64> {
        if count == 0 {
            return None;
        }
        let b = self.value_bytes(e, typ, count)?;
        if b.len() < 8 {
            return None;
        }
        let rd = |s: &[u8]| -> u32 {
            if self.le {
                u32::from_le_bytes([s[0], s[1], s[2], s[3]])
            } else {
                u32::from_be_bytes([s[0], s[1], s[2], s[3]])
            }
        };
        let num = rd(&b[0..4]);
        let den = rd(&b[4..8]);
        if den == 0 {
            None
        } else {
            Some(num as f64 / den as f64)
        }
    }
}

/// 解析一个 IFD，返回里面 ExifIFD 指针（tag 0x8769）的相对偏移（若有）。
/// CR3 比较特殊：拍摄参数直接塞在第二个裸 TIFF 段的 IFD0 里，没有这个指针；
/// 标准 JPEG/TIFF 则靠它把 IFD0 和 ExifIFD 串起来。两条路这里都覆盖。
fn parse_tiff_ifd(seg: &TiffSeg, ifd: usize, out: &mut TiffMeta) -> Option<u32> {
    let n = seg.rd16(ifd)?;
    // 字段数离谱就当误判的 TIFF 头，别继续读下去
    if !(1..=512).contains(&n) {
        return None;
    }
    let mut exif_ptr = None;
    for j in 0..n as usize {
        let e = ifd.checked_add(2)?.checked_add(j.checked_mul(12)?)?;
        let tag = match seg.rd16(e) {
            Some(v) => v,
            None => continue,
        };
        let typ = match seg.rd16(e + 2) {
            Some(v) => v,
            None => continue,
        };
        let count = match seg.rd32(e + 4) {
            Some(v) => v,
            None => continue,
        };
        match tag {
            0x0100 => out.width = seg.uint(e, typ, count), // ImageWidth
            0x0101 => out.height = seg.uint(e, typ, count), // ImageLength
            0x0110 => out.camera_model = seg.ascii(e, typ, count), // Model
            0x0112 => out.orientation = seg.uint(e, typ, count).filter(|v| (1..=8).contains(v)),
            // DateTime 兜底：DateTimeOriginal / DateTimeDigitized 优先，后面会覆盖
            0x0132 => {
                if out.taken_at_text.is_none() {
                    out.taken_at_text = seg.ascii(e, typ, count);
                }
            }
            0x829a => out.exposure_secs = seg.rational(e, typ, count),
            0x829d => out.aperture = seg.rational(e, typ, count),
            0x8827 => out.iso = seg.uint(e, typ, count),
            0x8769 => exif_ptr = seg.rd32(e + 8), // ExifIFD 指针内联 LONG
            0x9003 => out.taken_at_text = seg.ascii(e, typ, count), // DateTimeOriginal
            0x9004 => {
                if out.taken_at_text.is_none() {
                    out.taken_at_text = seg.ascii(e, typ, count);
                }
            }
            0x920a => out.focal_len = seg.rational(e, typ, count),
            0xa002 => out.width = seg.uint(e, typ, count), // PixelXDimension
            0xa003 => out.height = seg.uint(e, typ, count), // PixelYDimension
            0xa431 => out.camera_serial = seg.ascii(e, typ, count),
            0xa434 => out.lens = seg.ascii(e, typ, count),
            _ => {}
        }
    }
    exif_ptr
}

/// 在一段字节里扫所有裸 TIFF 头，逐个解析并合并。
/// TIFF 头按 2 字节步进找；`II*\0` / `MM\0*` 是很强的特征，误判概率极低，
/// 再加 IFD 字段数校验兜底。
pub fn tiff_meta_from_bytes(bytes: &[u8]) -> Option<TiffMeta> {
    let mut out = TiffMeta::default();
    let mut i = 0usize;
    while i + 8 <= bytes.len() {
        let le = if bytes[i..i + 4] == [b'I', b'I', b'*', 0] {
            true
        } else if bytes[i..i + 4] == [b'M', b'M', 0, b'*'] {
            false
        } else {
            i += 2;
            continue;
        };
        let seg = TiffSeg {
            bytes,
            start: i,
            le,
        };
        if let Some(rel) = seg.rd32(i + 4) {
            if let Some(ifd0) = i.checked_add(rel as usize) {
                let mut local = TiffMeta::default();
                if let Some(exif_rel) = parse_tiff_ifd(&seg, ifd0, &mut local) {
                    if let Some(exif_abs) = i.checked_add(exif_rel as usize) {
                        parse_tiff_ifd(&seg, exif_abs, &mut local);
                    }
                }
                if local.has_any() {
                    out.merge_missing(local);
                }
            }
        }
        i += 2;
    }
    if out.has_any() {
        Some(out)
    } else {
        None
    }
}

/// 从文件里补读方向：先读文件自身的 EXIF（JPEG/TIFF），读不到再从内嵌预览
/// JPEG 里找，最后扫描文件前部的裸 TIFF 段（CR3 等 ISO BMFF 格式）。
///
/// 只在扫描阶段 `read_exif` 整体失败 / 方向为空时调用，正常照片不会付这份开销。
pub fn orientation_from_source(path: &Path) -> Option<i64> {
    if let Ok(file) = File::open(path) {
        if let Ok(exif) =
            exif::Reader::new().read_from_container(&mut std::io::BufReader::new(file))
        {
            if let Some(o) = find_orientation(&exif) {
                return Some(o);
            }
        }
    }
    // 文件级 EXIF 读不出来（或被剥得只剩方向在预览里）：退到内嵌 JPEG。
    if let Ok((bytes, _)) = best_jpeg_from_file(path) {
        if let Some(o) = orientation_from_jpeg_bytes(&bytes) {
            return Some(o);
        }
    }
    orientation_from_tiff_file(path)
}

/// 从文件前 1MB 里扫裸 TIFF 段补读元数据（CR3 等 ISO BMFF 容器）。
/// TIFF 头总在文件前部，没必要为几个字段 mmap/读完整 RAW。
pub fn tiff_meta_from_file(path: &Path) -> Option<TiffMeta> {
    let head = read_tiff_head(path)?;
    tiff_meta_from_bytes(&head)
}

fn orientation_from_tiff_file(path: &Path) -> Option<i64> {
    tiff_meta_from_file(path).and_then(|m| m.orientation)
}

fn read_tiff_head(path: &Path) -> Option<Vec<u8>> {
    use std::io::Read;
    let mut file = File::open(path).ok()?;
    let mut head = vec![0u8; 1024 * 1024];
    let n = file.read(&mut head).ok()?;
    head.truncate(n);
    Some(head)
}

/// EXIF 方向值（1-8）→ image crate 的方向枚举。
fn exif_orientation(value: Option<i64>) -> Option<image::metadata::Orientation> {
    use image::metadata::Orientation as O;
    Some(match value? {
        2 => O::FlipHorizontal,
        3 => O::Rotate180,
        4 => O::FlipVertical,
        5 => O::Rotate90FlipH,
        6 => O::Rotate90,
        7 => O::Rotate270FlipH,
        8 => O::Rotate270,
        _ => return None,
    })
}

// ---------------------------------------------------------------------------
// 并发闸门
// ---------------------------------------------------------------------------

/// 缩略图生成的内存闸门。
///
/// 一张四千多万像素的 NEF，内嵌预览解成 RGB8 就要一百多 MB。前端一次滚屏可能
/// 同时发来几十上百个请求，而 tokio 的 blocking 线程池会全部接住——内存直接爆。
/// 所以限流放在这里，不能指望调用方自觉。
pub struct Limiter {
    inner: std::sync::Mutex<usize>,
    cv: std::sync::Condvar,
    max: usize,
}

impl Limiter {
    pub fn new(max: usize) -> Self {
        Self {
            inner: std::sync::Mutex::new(0),
            cv: std::sync::Condvar::new(),
            max: max.max(1),
        }
    }

    /// 取得一个名额，取不到就等。返回的凭证 drop 时自动归还。
    pub fn acquire(&self) -> Permit<'_> {
        let mut active = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        while *active >= self.max {
            active = self.cv.wait(active).unwrap_or_else(|e| e.into_inner());
        }
        *active += 1;
        Permit(self)
    }
}

pub struct Permit<'a>(&'a Limiter);

impl Drop for Permit<'_> {
    fn drop(&mut self) {
        let mut active = self.0.inner.lock().unwrap_or_else(|e| e.into_inner());
        *active = active.saturating_sub(1);
        self.0.cv.notify_one();
    }
}

/// 全局闸门。4 路是权衡：再高内存吃不消，再低解码线程用不满。
pub fn global_limiter() -> &'static Limiter {
    static LIMITER: std::sync::OnceLock<Limiter> = std::sync::OnceLock::new();
    LIMITER.get_or_init(|| Limiter::new(4))
}

// ---------------------------------------------------------------------------
// 容量上限与 LRU 淘汰
// ---------------------------------------------------------------------------

/// 缓存容量上限。
///
/// 缩略图会一直长——每看一张就留 2~3 份 JPEG，看一万张就是好几个 GB。
/// 以前只能靠用户手动清理，现在给一个默认上限，超了自动淘汰最久没用的。
/// 这些都是可再生数据（删了重新抠一次预览就回来），所以自动删不心疼。
pub const DEFAULT_MAX_CACHE_BYTES: u64 = 2 * 1024 * 1024 * 1024;

/// 淘汰水位线：清到上限的 80%，而不是刚好卡在上限。
/// 否则刚清完再生成两张又超了，会变成「每张都触发一次全目录扫描」。
const PRUNE_WATERMARK: f64 = 0.8;

/// 自动淘汰的最小间隔（秒）。扫一遍几万个文件不便宜，没必要每次生成都扫。
const PRUNE_MIN_INTERVAL_SECS: u64 = 60;

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct PruneStats {
    pub removed: u64,
    pub freed_bytes: u64,
}

/// 按 LRU 把缓存压回水位线以下。
///
/// 排序键用**访问时间**而不是修改时间：缩略图写完就不会再改，mtime 等于创建时间，
/// 拿它排序等于「按加入顺序删」，最近看过的老照片会被误删。atime 拿不到时
/// （某些挂载用了 noatime）退回 mtime，至少不会崩。
pub fn enforce_limit(root: &Path, max_bytes: u64) -> Result<PruneStats> {
    #[derive(Debug)]
    struct Entry {
        path: PathBuf,
        size: u64,
        atime: std::time::SystemTime,
    }

    let mut files: Vec<Entry> = Vec::new();
    for entry in walkdir::WalkDir::new(root).into_iter().flatten() {
        let Ok(md) = entry.metadata() else { continue };
        if !md.is_file() {
            continue;
        }
        let atime = md
            .accessed()
            .or_else(|_| md.modified())
            .unwrap_or(std::time::SystemTime::UNIX_EPOCH);
        files.push(Entry {
            path: entry.into_path(),
            size: md.len(),
            atime,
        });
    }

    let total: u64 = files.iter().map(|f| f.size).sum();
    if total <= max_bytes {
        return Ok(PruneStats::default());
    }

    let target = (max_bytes as f64 * PRUNE_WATERMARK) as u64;
    files.sort_by_key(|f| f.atime);

    let mut stats = PruneStats::default();
    let mut current = total;
    for f in files {
        if current <= target {
            break;
        }
        if std::fs::remove_file(&f.path).is_ok() {
            current -= f.size;
            stats.removed += 1;
            stats.freed_bytes += f.size;
        }
    }

    Ok(stats)
}

/// 清理上次进程被杀时留下的半成品 `.tmp`。
///
/// 每个进程只跑一次；只删十分钟以前的，免得把另一个线程正在写的文件删掉。
/// 这些文件不参与缓存命中，留着只会让缓存目录越来越乱。
fn cleanup_stale_temps(root: &Path) {
    static ONCE: std::sync::OnceLock<()> = std::sync::OnceLock::new();
    ONCE.get_or_init(|| {
        let cutoff = std::time::SystemTime::now().checked_sub(std::time::Duration::from_secs(600));
        for entry in walkdir::WalkDir::new(root).into_iter().flatten() {
            let p = entry.path();
            if p.extension().and_then(|s| s.to_str()) != Some("tmp") {
                continue;
            }
            let stale = entry
                .metadata()
                .ok()
                .and_then(|m| m.modified().ok())
                .zip(cutoff)
                .map(|(modified, cutoff)| modified < cutoff)
                .unwrap_or(false);
            if stale {
                let _ = std::fs::remove_file(p);
            }
        }
    });
}

/// 惰性触发的自动淘汰：最多一分钟扫一次，且只在超限后才真的删。
///
/// 每次生成缩略图都遍历整个缓存目录是浪费——几万个文件的 stat 调用比生成一张
/// 缩略图还贵。所以限流，并且先做一次便宜的总量判断。
pub fn enforce_if_needed(root: &Path) {
    cleanup_stale_temps(root);
    static LAST: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

    let now = std::time::SystemTime::now()
        .duration_since(std::time::SystemTime::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let last = LAST.load(std::sync::atomic::Ordering::Relaxed);
    if now.saturating_sub(last) < PRUNE_MIN_INTERVAL_SECS {
        return;
    }
    // 抢到锁的线程去扫，其它线程这一轮直接跳过
    if LAST
        .compare_exchange(
            last,
            now,
            std::sync::atomic::Ordering::Relaxed,
            std::sync::atomic::Ordering::Relaxed,
        )
        .is_err()
    {
        return;
    }

    let _ = enforce_limit(root, DEFAULT_MAX_CACHE_BYTES);
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 造一张真实可解码的 JPEG（纯色），用于测试。
    fn make_jpeg(w: u32, h: u32) -> Vec<u8> {
        let img = image::DynamicImage::ImageRgb8(image::RgbImage::from_pixel(
            w,
            h,
            image::Rgb([120, 160, 90]),
        ));
        let mut out = Vec::new();
        let mut enc = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 90);
        enc.encode_image(&img).unwrap();
        out
    }

    /// 造一张带 EXIF Orientation 的 JPEG：在 SOI 后插一个 APP1 段。
    /// TIFF 用大端，IFD0 只放一个 Orientation(SHORT) 字段。
    fn make_jpeg_with_orientation(w: u32, h: u32, orientation: u16) -> Vec<u8> {
        let jpeg = make_jpeg(w, h);
        // TIFF header: "MM" + 42 + IFD0 offset(8)
        let mut tiff: Vec<u8> = vec![0x4D, 0x4D, 0x00, 0x2A, 0, 0, 0, 8];
        tiff.extend_from_slice(&1u16.to_be_bytes()); // IFD0 条目数
        tiff.extend_from_slice(&0x0112u16.to_be_bytes()); // Orientation tag
        tiff.extend_from_slice(&3u16.to_be_bytes()); // SHORT
        tiff.extend_from_slice(&1u32.to_be_bytes()); // count
        tiff.extend_from_slice(&orientation.to_be_bytes()); // value（2 字节 + 2 填充）
        tiff.extend_from_slice(&0u16.to_be_bytes());
        tiff.extend_from_slice(&0u32.to_be_bytes()); // 下一个 IFD 偏移 = 0

        let mut app1 = Vec::new();
        app1.extend_from_slice(b"Exif\0\0");
        app1.extend_from_slice(&tiff);
        let seg_len = (app1.len() + 2) as u16; // 长度字段自身 2 字节

        let mut out = Vec::new();
        out.extend_from_slice(&jpeg[..2]); // SOI (FF D8)
        out.extend_from_slice(&[0xFF, 0xE1]); // APP1
        out.extend_from_slice(&seg_len.to_be_bytes());
        out.extend_from_slice(&app1);
        out.extend_from_slice(&jpeg[2..]); // 剩余段 + SOS + EOI
        out
    }

    #[test]
    fn reads_orientation_from_jpeg_bytes() {
        let jpeg = make_jpeg_with_orientation(400, 300, 6);
        assert_eq!(orientation_from_jpeg_bytes(&jpeg), Some(6));

        // 没有 EXIF 的纯 JPEG 应返回 None，而不是当成 1（「没方向」和「正立」要分清）
        let plain = make_jpeg(400, 300);
        assert_eq!(orientation_from_jpeg_bytes(&plain), None);
    }

    #[test]
    fn cache_key_includes_orientation() {
        // 同一张图，方向从「无」补到 6，缓存键必须不同，否则修好方向后仍命中横躺的旧图
        let key_none = cache_key("fp-abc", None, 512);
        let key_o6 = cache_key("fp-abc", Some(6), 512);
        let key_o1 = cache_key("fp-abc", Some(1), 512);
        assert_ne!(key_none, key_o6, "None 不能和方向 1 混成同一个键");
        assert_ne!(key_o1, key_o6, "方向不同必须换键");
        assert_eq!(key_o6, cache_key("fp-abc", Some(6), 512), "相同输入要稳定");

        // 一张图在两种方向下各生成一次：第二次不能命中第一次的缓存
        let dir = std::env::temp_dir().join(format!("sp-orient-cache-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let thumbs = dir.join("thumbs");
        let src = dir.join("src.jpg");
        std::fs::create_dir_all(&thumbs).unwrap();
        std::fs::write(&src, make_jpeg(400, 300)).unwrap();
        let (a, _) = ensure(&thumbs, "fp-x", &src, &[SIZE_GRID], Some(1)).unwrap();
        assert!(!a[0].from_cache, "首次应是新生成");
        let (b, _) = ensure(&thumbs, "fp-x", &src, &[SIZE_GRID], Some(6)).unwrap();
        assert!(!b[0].from_cache, "方向变了必须重新生成，不能复用旧像素");
        assert_ne!(a[0].path, b[0].path, "两版缓存路径应不同");
        let (c, _) = ensure(&thumbs, "fp-x", &src, &[SIZE_GRID], Some(6)).unwrap();
        assert!(c[0].from_cache, "同方向第二次应命中缓存");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn fitting_jpeg_takes_the_smallest_one_that_is_big_enough() {
        // 模拟 Z50II 的 NEF：160 / 640 / 1620 / 5568 四张 JPEG 依次排着
        let sizes = [(160u32, 120u32), (640, 424), (1620, 1080), (5568, 3712)];
        let mut file: Vec<u8> = vec![0u8; 1024];
        let mut spans = Vec::new();
        for (w, h) in sizes {
            let start = file.len();
            file.extend_from_slice(&make_jpeg(w, h));
            file.extend_from_slice(&vec![7u8; 512]);
            spans.push((start, w, h));
        }

        // 要 1280 宽：该挑 1620 那张，而不是最大的 5568
        let pick = fitting_jpeg(&file, 1280).expect("应该挑得出一张");
        assert_eq!((pick.width, pick.height), (1620, 1080));
        assert_eq!(pick.start, spans[2].0, "挑中的应该是第三张");

        // 要 4096：只有全尺寸那张够格
        let pick = fitting_jpeg(&file, 4096).expect("应该挑得出一张");
        assert_eq!(pick.width, 5568);

        // 谁都不够就返回 None，让调用方自己退到 best_jpeg
        assert!(fitting_jpeg(&file, 8192).is_none());
    }

    #[test]
    fn parses_plain_jpeg_dimensions() {
        let jpeg = make_jpeg(1280, 853);
        let span = parse_jpeg_span(&jpeg).expect("应该能解析");
        assert_eq!((span.width, span.height), (1280, 853));
        assert_eq!(span.end, jpeg.len(), "结束位置应该是 EOI 之后一位");
    }

    #[test]
    fn picks_largest_preview_not_the_exif_thumbnail() {
        // 模拟 NEF：头部 + 小缩略图 + 大预览 + 尾部数据
        let small = make_jpeg(160, 120);
        let big = make_jpeg(1600, 1067);

        let mut file = vec![0u8; 4096];
        file.extend_from_slice(&small);
        file.extend_from_slice(&vec![7u8; 2048]);
        file.extend_from_slice(&big);
        file.extend_from_slice(&vec![9u8; 1024]);

        let span = best_jpeg(&file).expect("应该找到预览");
        assert_eq!((span.width, span.height), (1600, 1067));
        assert_eq!(&file[span.start..span.end], &big[..]);
    }

    #[test]
    fn ignores_nested_thumbnail_inside_app1() {
        // 关键场景：大图自己的 EXIF(APP1) 里嵌了一张小缩略图。
        // 如果按「SOI 后第一个 EOI」去截，就会截出残缺数据。
        let inner = make_jpeg(120, 80);
        let mut seg = Vec::new();
        seg.extend_from_slice(&[0xFF, 0xE1]); // APP1
        let payload_len = 2 + 6 + inner.len();
        seg.extend_from_slice(&(payload_len as u16).to_be_bytes());
        seg.extend_from_slice(b"Exif\0\0");
        seg.extend_from_slice(&inner);

        // 手工拼一张带 APP1 的 JPEG：SOI + APP1 + SOF0 + SOS + 熵数据 + EOI
        let mut outer = vec![0xFF, 0xD8];
        outer.extend_from_slice(&seg);
        // SOF0: len=17, 精度8, 高1067, 宽1600, 3 分量
        outer.extend_from_slice(&[0xFF, 0xC0, 0x00, 0x11, 0x08]);
        outer.extend_from_slice(&1067u16.to_be_bytes());
        outer.extend_from_slice(&1600u16.to_be_bytes());
        outer.extend_from_slice(&[0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01]);
        // SOS: len=12
        outer.extend_from_slice(&[
            0xFF, 0xDA, 0x00, 0x0C, 0x03, 0x01, 0x00, 0x02, 0x11, 0x03, 0x11, 0x00,
        ]);
        outer.extend_from_slice(&[0x12, 0x34, 0xFF, 0x00, 0x56, 0x78]); // 熵数据，含 FF00 转义
        outer.extend_from_slice(&[0xFF, 0xD9]);

        let span = parse_jpeg_span(&outer).expect("应该解析成功而不是截到内嵌缩略图");
        assert_eq!((span.width, span.height), (1600, 1067));
        assert_eq!(
            span.end,
            outer.len(),
            "必须终止在外层 EOI，而不是内层缩略图的 EOI"
        );
        assert!(span.len() > inner.len(), "截出来的应该比内嵌缩略图大得多");
    }

    #[test]
    fn rejects_data_without_jpeg() {
        let junk = vec![0u8; 8192];
        assert!(best_jpeg(&junk).is_none());
    }

    /// 造一个指定访问时间、指定大小的缓存文件。
    fn make_cached_file(dir: &Path, name: &str, size: usize, atime_secs: u64) -> PathBuf {
        let p = dir.join(name);
        std::fs::write(&p, vec![7u8; size]).unwrap();
        let f = File::options().write(true).open(&p).unwrap();
        f.set_times(std::fs::FileTimes::new().set_accessed(
            std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(atime_secs),
        ))
        .unwrap();
        p
    }

    #[test]
    fn enforce_limit_does_nothing_when_under_the_cap() {
        let dir = std::env::temp_dir().join(format!("sp-lru-under-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        for i in 0..4 {
            make_cached_file(&dir, &format!("f{i}.jpg"), 100, 1000 + i as u64);
        }

        let stats = enforce_limit(&dir, 1000).unwrap();
        assert_eq!(stats.removed, 0);
        assert_eq!(
            std::fs::read_dir(&dir).unwrap().count(),
            4,
            "没超限就不该动任何文件"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn enforce_limit_drops_the_least_recently_used_first() {
        let dir = std::env::temp_dir().join(format!("sp-lru-over-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        // 五个文件各 100 字节，访问时间依次变新
        for i in 0..5 {
            make_cached_file(&dir, &format!("f{i}.jpg"), 100, 1000 + i as u64);
        }

        // 上限 300 → 水位线 240，得删到剩下 2 个（200 字节）
        let stats = enforce_limit(&dir, 300).unwrap();
        assert_eq!(stats.removed, 3, "应删掉 3 个最旧的");
        assert_eq!(stats.freed_bytes, 300);

        let mut left: Vec<String> = std::fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().to_string())
            .collect();
        left.sort();
        // 留下来的必须是最近访问过的两个：f3、f4
        assert_eq!(left, vec!["f3.jpg".to_string(), "f4.jpg".to_string()]);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn placeholder_is_a_real_image() {
        let img = placeholder(320, 200);
        assert_eq!(img.width(), 320);
        assert_eq!(img.height(), 200);
        // 至少要有两种颜色，否则说明「占位图」其实是一片纯色，看不出区别
        let rgb = img.to_rgb8();
        let mut seen = std::collections::HashSet::new();
        for p in rgb.pixels().take(4000) {
            seen.insert((p[0], p[1], p[2]));
        }
        assert!(seen.len() > 1, "占位图不该是纯色块");
    }

    #[test]
    fn limiter_caps_concurrency_and_releases() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let limiter = Limiter::new(2);
        let active = AtomicUsize::new(0);
        let peak = AtomicUsize::new(0);

        std::thread::scope(|s| {
            for _ in 0..8 {
                s.spawn(|| {
                    let _permit = limiter.acquire();
                    let now = active.fetch_add(1, Ordering::SeqCst) + 1;
                    peak.fetch_max(now, Ordering::SeqCst);
                    std::thread::sleep(std::time::Duration::from_millis(5));
                    active.fetch_sub(1, Ordering::SeqCst);
                });
            }
        });

        assert_eq!(active.load(Ordering::SeqCst), 0, "名额必须全部归还");
        assert!(peak.load(Ordering::SeqCst) <= 2, "并发不能超过上限");
    }

    /// 同一张照片被并发请求时（滚动、分组刷新、重新载入很容易撞上），
    /// 写缓存的临时文件名不能互相踩，否则后一个 rename 会拿到 ENOENT，
    /// 前端就只看到一句笼统的「预览提取失败」。
    #[test]
    fn concurrent_ensure_same_photo_never_fails() {
        let dir = std::env::temp_dir().join(format!("sp-concurrent-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("src.jpg");
        std::fs::write(&src, make_jpeg(1200, 800)).unwrap();

        std::thread::scope(|s| {
            for _ in 0..8 {
                s.spawn(|| {
                    let out = ensure(&dir, "same-fp", &src, &[SIZE_GRID, SIZE_MICRO], None);
                    assert!(out.is_ok(), "并发生成不该失败：{:?}", out.err());
                });
            }
        });

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 进程被杀留下的 0 字节缓存不能算命中，否则那张照片永远是空白。
    #[test]
    fn zero_byte_cache_is_regenerated() {
        let dir = std::env::temp_dir().join(format!("sp-zero-cache-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("src.jpg");
        std::fs::write(&src, make_jpeg(1200, 800)).unwrap();

        let (infos, _) = ensure(&dir, "zero-byte", &src, &[SIZE_GRID], None).unwrap();
        std::fs::write(&infos[0].path, b"").unwrap();

        let (infos2, route2) = ensure(&dir, "zero-byte", &src, &[SIZE_GRID], None).unwrap();
        assert!(!infos2[0].from_cache, "0 字节缓存必须重新生成");
        assert_ne!(route2, "cached");
        assert!(std::fs::metadata(&infos2[0].path).unwrap().len() > 0);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn preview_tier_really_is_higher_resolution() {
        let dir = std::env::temp_dir().join(format!("thumb-preview-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        // 比高清档再大一点，才能验证它是被缩到 4096 而不是原样输出
        let src = dir.join("big.jpg");
        std::fs::write(&src, make_jpeg(4200, 2800)).unwrap();

        let (infos, _) = ensure(&dir, "fp-big", &src, &[SIZE_PREVIEW], None).unwrap();
        let decoded = image::open(&infos[0].path).unwrap();
        assert_eq!(decoded.width(), SIZE_PREVIEW, "应该缩到高清档的宽度");
        assert!(
            decoded.width() > SIZE_LOUPE,
            "高清档必须明显大于大图档，否则放大没意义"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn thumbnail_never_upscales() {
        let jpeg = make_jpeg(320, 240);
        let img = image::load_from_memory_with_format(&jpeg, image::ImageFormat::Jpeg).unwrap();
        let out = encode_thumb(&img, 512).unwrap();
        let back = image::load_from_memory_with_format(&out, image::ImageFormat::Jpeg).unwrap();
        assert_eq!((back.width(), back.height()), (320, 240));
    }

    #[test]
    fn builds_and_reuses_cache() {
        let dir = std::env::temp_dir().join(format!("thumb-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let src = dir.join("sample.jpg");
        std::fs::write(&src, make_jpeg(2000, 1333)).unwrap();

        // 修掉 90° 方向，验证方向会被应用（宽高互换）
        let (infos, route) =
            ensure(&dir, "fp-abc", &src, &[SIZE_MICRO, SIZE_GRID], Some(6)).unwrap();
        assert_eq!(route, "file-jpeg");
        assert_eq!(infos.len(), 2);
        assert!(infos.iter().all(|i| !i.from_cache));
        assert!(infos.iter().all(|i| i.path.is_file()));

        let grid = infos
            .iter()
            .find(|i| i.path.to_string_lossy().contains("512"))
            .unwrap();
        let decoded = image::open(&grid.path).unwrap();
        assert!(decoded.width() <= 512 && decoded.height() <= 512);
        assert!(decoded.height() > decoded.width(), "方向校正后应该是竖图");

        // 第二次应该全部命中缓存
        let (infos2, route2) =
            ensure(&dir, "fp-abc", &src, &[SIZE_MICRO, SIZE_GRID], Some(6)).unwrap();
        assert_eq!(route2, "cached");
        assert!(infos2.iter().all(|i| i.from_cache));

        // 指纹变化 → 缓存键变化 → 不会命中旧文件
        let (infos3, _) = ensure(&dir, "fp-xyz", &src, &[SIZE_GRID], Some(6)).unwrap();
        assert!(!infos3[0].from_cache);

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 拿真实素材抽查并发吞吐量。用来回答一个很实际的问题：
    /// **「首屏 30 张要等多久」**。单张耗时乘以张数会算得过于悲观，
    /// 因为真正的瓶颈是「整张预览解码」，而这一步是能并行的。
    ///
    /// ```bash
    /// SP_SAMPLE_DIR=/path/to/shoot \
    ///   cargo test thumb_throughput -- --ignored --nocapture
    /// ```
    #[test]
    #[ignore = "需要真实素材目录，通过 SP_SAMPLE_DIR 指定"]
    fn thumb_throughput() {
        let Ok(dir) = std::env::var("SP_SAMPLE_DIR") else {
            return;
        };

        let mut files: Vec<std::path::PathBuf> = std::fs::read_dir(&dir)
            .expect("素材目录读不到")
            .filter_map(|e| e.ok())
            .map(|e| e.path())
            .filter(|p| {
                matches!(
                    crate::pairing::classify(&crate::pairing::ext_lower(p)),
                    Some(crate::pairing::FileKind::Raw)
                )
            })
            .collect();
        files.sort();
        files.truncate(24);
        assert!(!files.is_empty(), "目录里没有 RAW 文件：{dir}");

        let root = std::env::temp_dir().join("sp-throughput");
        let _ = std::fs::remove_dir_all(&root);

        let n = files.len();
        let t0 = std::time::Instant::now();
        // 故意用和运行时同一道闸门，量出来的才是真实并发度
        std::thread::scope(|s| {
            for (i, f) in files.iter().enumerate() {
                let root = &root;
                s.spawn(move || {
                    let _permit = global_limiter().acquire();
                    let out = ensure(
                        root,
                        &format!("tp-{i:03}"),
                        f,
                        &[SIZE_GRID, SIZE_MICRO],
                        None,
                    );
                    assert!(out.is_ok(), "生成失败 {}：{:?}", f.display(), out.err());
                });
            }
        });
        let secs = t0.elapsed().as_secs_f64();

        println!(
            "{n} 张 → {secs:.1} 秒（{:.2} 张/秒，4 路并发）；折算首屏 30 张约 {:.1} 秒",
            n as f64 / secs,
            30.0 / (n as f64 / secs)
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    /// 造一段最小 TIFF（只有 IFD0 的 Orientation 字段），用于测裸 TIFF 扫描。
    fn make_tiff_orientation(le: bool, orient: u16) -> Vec<u8> {
        let mut b = vec![0u8; 8 + 2 + 12 + 4];
        let w16 = |b: &mut [u8], p: usize, v: u16, le: bool| {
            let a = if le { v.to_le_bytes() } else { v.to_be_bytes() };
            b[p..p + 2].copy_from_slice(&a);
        };
        let w32 = |b: &mut [u8], p: usize, v: u32, le: bool| {
            let a = if le { v.to_le_bytes() } else { v.to_be_bytes() };
            b[p..p + 4].copy_from_slice(&a);
        };
        if le {
            b[0..4].copy_from_slice(b"II*\0");
        } else {
            b[0..4].copy_from_slice(b"MM\0*");
        }
        w32(&mut b, 4, 8, le); // IFD0 偏移
        w16(&mut b, 8, 1, le); // 1 个字段
        w16(&mut b, 10, 0x0112, le); // Orientation
        w16(&mut b, 12, 3, le); // SHORT
        w32(&mut b, 14, 1, le); // count=1
        w16(&mut b, 18, orient, le); // 值内联
        b
    }

    /// 造一个含多个字段的 TIFF 段：IFD0 有 Orientation(SHORT 内联)、Model(ASCII 外置)、
    /// FNumber(RATIONAL 外置)、ISO(SHORT 内联)。`le` 控制字节序。
    /// 布局：TIFF 头(8) + IFD(2 + n*12 + 4) + 外置值区。
    fn make_tiff_multi(le: bool, orient: u16, model: &str, fnum: (u32, u32), iso: u16) -> Vec<u8> {
        let w16 = |b: &mut [u8], p: usize, v: u16| {
            let a = if le { v.to_le_bytes() } else { v.to_be_bytes() };
            b[p..p + 2].copy_from_slice(&a);
        };
        let w32 = |b: &mut [u8], p: usize, v: u32| {
            let a = if le { v.to_le_bytes() } else { v.to_be_bytes() };
            b[p..p + 4].copy_from_slice(&a);
        };

        // 4 个字段，IFD 占 2 + 4*12 + 4 = 54 字节，头 8 → 外置值区从 62 开始
        let mut b = vec![0u8; 8 + 54 + 64];
        if le {
            b[0..4].copy_from_slice(b"II*\0");
        } else {
            b[0..4].copy_from_slice(b"MM\0*");
        }
        w32(&mut b, 4, 8); // IFD0 相对头偏移
        w16(&mut b, 8, 4); // 字段数

        let model_off = 62usize;
        let fnum_off = model_off + 32;
        let entries = [
            (0x0112u16, 3u16, 1u32, orient as u32), // Orientation SHORT 内联
            (0x0110, 2, model.len() as u32 + 1, model_off as u32), // Model ASCII 外置
            (0x829d, 5, 1, fnum_off as u32),        // FNumber RATIONAL 外置
            (0x8827, 3, 1, iso as u32),             // ISO SHORT 内联
        ];
        for (j, (tag, typ, cnt, val)) in entries.iter().enumerate() {
            let e = 10 + j * 12;
            w16(&mut b, e, *tag);
            w16(&mut b, e + 2, *typ);
            w32(&mut b, e + 4, *cnt);
            // SHORT 内联值左对齐写在 value 区前 2 字节；其余类型 value 区是外置偏移
            if *typ == 3 {
                w16(&mut b, e + 8, *val as u16);
            } else {
                w32(&mut b, e + 8, *val);
            }
        }
        b[model_off..model_off + model.len()].copy_from_slice(model.as_bytes());
        w32(&mut b, fnum_off, fnum.0);
        w32(&mut b, fnum_off + 4, fnum.1);
        b
    }

    #[test]
    fn tiff_meta_parses_all_field_types_both_endian() {
        for le in [true, false] {
            let bytes = make_tiff_multi(le, 6, "Canon EOS R5", (14, 1), 200);
            let m = tiff_meta_from_bytes(&bytes).expect("应解析出元数据");
            assert_eq!(m.orientation, Some(6), "le={le} 方向");
            assert_eq!(
                m.camera_model.as_deref(),
                Some("Canon EOS R5"),
                "le={le} 机型"
            );
            assert_eq!(m.aperture, Some(14.0), "le={le} 光圈");
            assert_eq!(m.iso, Some(200), "le={le} ISO");
        }
    }

    #[test]
    fn tiff_header_orientation_both_endian() {
        let orient_of = |b: &[u8]| tiff_meta_from_bytes(b).and_then(|m| m.orientation);
        assert_eq!(orient_of(&make_tiff_orientation(true, 8)), Some(8));
        assert_eq!(orient_of(&make_tiff_orientation(false, 6)), Some(6));
        // TIFF 头不在最开头（CR3 在偏移 320 的 uuid box 里）
        let mut prefixed = vec![0u8; 320];
        prefixed.extend_from_slice(&make_tiff_orientation(true, 8));
        assert_eq!(orient_of(&prefixed), Some(8));
        // 方向值非法 → 不认
        assert_eq!(orient_of(&make_tiff_orientation(true, 99)), None);
        // 没有 TIFF 头 → None
        assert_eq!(orient_of(b"not a tiff at all"), None);
    }

    /// 真实 JPG 的方向补读抽查。用于验证「EXIF 被转存工具写坏」时还能从预览补回方向。
    ///
    /// ```bash
    /// SP_SAMPLE=/path/to/DSC_1306.JPG \
    ///   cargo test real_jpeg_orientation -- --ignored --nocapture
    /// ```
    #[test]
    #[ignore = "需要真实素材，通过 SP_SAMPLE 指定"]
    fn real_jpeg_orientation_smoke() {
        let Ok(sample) = std::env::var("SP_SAMPLE") else {
            eprintln!("未设置 SP_SAMPLE，跳过");
            return;
        };
        let o1 = orientation_from_source(Path::new(&sample));
        let (bytes, route) = best_jpeg_from_file(Path::new(&sample)).unwrap();
        let o2 = orientation_from_jpeg_bytes(&bytes);
        println!("{sample}：路由 {route}，文件级方向 {o1:?}，预览级方向 {o2:?}");
        assert_eq!(o1, o2, "两条补读路径在真实 JPG 上应得到一致方向");
    }

    /// 真实 CR3（佳能 RAW）方向补读抽查。CR3 的 EXIF 在 ISO BMFF 的
    /// moov/uuid 里，kamadak-exif 读不到、内嵌 JPEG 又不带 APP1，
    /// 只能靠裸 TIFF 扫描兜底。竖拍 CR3 应补到方向 8（逆时针 90°）。
    ///
    /// ```bash
    /// SP_CR3=/path/to/IMG_7192.CR3 \
    ///   cargo test real_cr3_orientation -- --ignored --nocapture
    /// ```
    #[test]
    #[ignore = "需要真实素材，通过 SP_CR3 指定"]
    fn real_cr3_orientation_smoke() {
        let Ok(sample) = std::env::var("SP_CR3") else {
            eprintln!("未设置 SP_CR3，跳过");
            return;
        };
        let path = Path::new(&sample);

        // 方向：老的三条兜底路也要通，保证只补方向的调用方不受影响
        let o = orientation_from_source(path);
        println!("方向（三条兜底）: {o:?}");
        assert!(o.is_some(), "CR3 应能从裸 TIFF 段补读到方向");
        assert!((1..=8).contains(&o.unwrap()), "方向值应在 1-8");

        // 全部字段：CR3 的两段 TIFF（IFD0 + 拍摄参数）都要读全
        let meta = tiff_meta_from_file(path).expect("CR3 应能解析出 TIFF 元数据");
        println!("{sample} 的 TIFF 元数据: {meta:?}");
        assert_eq!(meta.orientation, Some(8), "竖拍方向");
        assert_eq!(meta.camera_model.as_deref(), Some("Canon EOS RP"), "机型");
        assert_eq!(
            meta.camera_serial.as_deref(),
            Some("408029000153"),
            "机身序列号"
        );
        assert_eq!(
            meta.lens.as_deref(),
            Some("RF24-105mm F4-7.1 IS STM"),
            "镜头"
        );
        assert_eq!(meta.iso, Some(160), "ISO");
        assert_eq!(meta.aperture, Some(14.0), "光圈");
        assert!(
            (meta.exposure_secs.unwrap() - 0.008).abs() < 0.0001,
            "快门秒数"
        );
        assert_eq!(meta.focal_len, Some(68.0), "焦距");
        assert_eq!(meta.width, Some(6240), "像素宽");
        assert_eq!(meta.height, Some(4160), "像素高");
        assert!(
            meta.taken_at_text.as_deref() == Some("2026:11:27 13:57:24"),
            "拍摄时间"
        );
    }

    /// 拿真实素材抽查。合成样本证明不了「真机能用」——不同机身的 NEF 布局、
    /// 内嵌预览的尺寸和数量都不一样，必须用真文件跑一次。
    ///
    /// ```bash
    /// SP_SAMPLE=/path/to/DSC_0001.NEF \
    ///   cargo test real_nef -- --ignored --nocapture
    /// ```
    #[test]
    #[ignore = "需要真实素材，通过 SP_SAMPLE 指定"]
    fn real_nef_smoke() {
        let Ok(sample) = std::env::var("SP_SAMPLE") else {
            eprintln!("未设置 SP_SAMPLE，跳过");
            return;
        };
        let path = PathBuf::from(sample);
        let size_mb = std::fs::metadata(&path).unwrap().len() as f64 / 1024.0 / 1024.0;

        let t0 = std::time::Instant::now();
        let (bytes, route) = best_jpeg_from_file(&path).expect("真实 NEF 应该能抠出预览");
        let t_extract = t0.elapsed();

        let t1 = std::time::Instant::now();
        let img = image::load_from_memory_with_format(&bytes, image::ImageFormat::Jpeg)
            .expect("抠出来的应该是合法 JPEG");
        let t_decode = t1.elapsed();

        println!(
            "源文件 {:.1}MB → 路由 {}，预览 {}KB，{}×{}",
            size_mb,
            route,
            bytes.len() / 1024,
            img.width(),
            img.height()
        );
        println!("耗时：抠预览 {:?} · 解码 {:?}", t_extract, t_decode);
        assert!(img.width() >= MIN_PREVIEW_WIDTH, "预览太小，可能抠错了段");

        let root = std::env::temp_dir().join("sp-real-smoke");
        let _ = std::fs::remove_dir_all(&root);
        let t2 = std::time::Instant::now();
        let (infos, _) = ensure(
            &root,
            "real-smoke",
            &path,
            &[SIZE_MICRO, SIZE_GRID, SIZE_LOUPE],
            Some(8),
        )
        .expect("三级缩略图都应该生成成功");
        println!("整条链路（抠+解码+三级缩放编码）{:?}", t2.elapsed());
        assert_eq!(infos.len(), 3);
        for info in &infos {
            let kb = std::fs::metadata(&info.path).unwrap().len() / 1024;
            println!("  → {:?}  {kb}KB", info.path.file_name().unwrap());
            assert!(kb > 0);
        }
        let _ = std::fs::remove_dir_all(&root);
    }
}

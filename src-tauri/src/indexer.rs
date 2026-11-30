//! 索引器：扫描 → 配对 → EXIF → 指纹 → 入库。
//!
//! 性能要点（详见方案文档第七、九节）：
//! - **绝不做全文件哈希**。一张 NEF 三四十 MB，几千张就是上百 GB 的读取量。
//!   用「文件大小 + 修改时间 + 前 1MB 内容哈希」作为指纹，快 50-100 倍。
//! - EXIF 解析与指纹计算走 rayon 并行，DB 写入单线程包事务。

use anyhow::{anyhow, Context, Result};
use rayon::prelude::*;
use rusqlite::{params, Connection, Transaction};
use std::collections::{HashMap, HashSet, VecDeque};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use walkdir::WalkDir;

use crate::pairing::{self, FileKind};

/// 指纹只读文件头部这么多字节，够用且极快。
const FINGERPRINT_HEAD_BYTES: usize = 1024 * 1024;

#[derive(Debug, Default, Clone)]
struct PhotoRow {
    path: String,
    fingerprint: String,
    pair_key: String,
    file_kind: String,
    file_size: i64,
    mtime: i64,
    width: Option<i64>,
    height: Option<i64>,
    taken_at: Option<i64>,
    camera_model: Option<String>,
    camera_serial: Option<String>,
    lens: Option<String>,
    focal_len: Option<f64>,
    aperture: Option<f64>,
    shutter: Option<String>,
    iso: Option<i64>,
    orientation: Option<i64>,
    exif_ok: i64,
}

enum Parsed {
    Unchanged(String),
    Fresh(Box<PhotoRow>),
    Failed(String),
}

/// 已入库文件的轻量快照，用来判断「这个文件还需要重新解析吗」。
///
/// 带上 `file_size` / `mtime` 是为了一遍 **stat 就能跳过**：
/// 只存指纹的话，每次增量扫描都得把每个文件的前 1MB 读出来算哈希——
/// 几千张就是几个 GB 的无谓读取，而它们 99.9% 都没变过。
#[derive(Clone)]
struct KnownFile {
    fingerprint: String,
    file_size: i64,
    mtime: i64,
    /// 上次扫描有没有读到 EXIF。方向缺失的图每次重扫都要再试一次：
    /// 早期的 EXIF 读取是「全有或全无」，一处的格式问题会让整张图的方向丢掉，
    /// 而修好读取逻辑 / 原图被重新保存后，这些图是有机会补回方向的。
    exif_ok: i64,
    orientation: Option<i64>,
}

impl KnownFile {
    /// 方向信息是否值得重扫一次。方向为空的 JPG 竖拍会横躺显示，
    /// 宁可每次启动多读几个文件，也不能让它一直错着。
    fn needs_exif_retry(&self) -> bool {
        self.exif_ok == 0 || self.orientation.is_none()
    }
}

/// 扫描进度。前端据此显示进度条——几千张的首次扫描要跑几分钟，
/// 没有反馈的话用户会以为程序卡死了。
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanProgress {
    /// walking（遍历目录）/ parsing（读元数据）/ writing（写库）/ stats（统计）
    pub phase: &'static str,
    pub done: usize,
    pub total: usize,
}

impl ScanProgress {
    fn new(phase: &'static str, done: usize, total: usize) -> Self {
        Self { phase, done, total }
    }
}

#[derive(Debug, Default, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanSummary {
    /// 磁盘上识别到的文件数（NEF + JPG 都算）
    pub scanned: usize,
    /// 指纹未变、直接跳过的文件数
    pub unchanged: usize,
    /// 新增入库的文件数
    pub inserted: usize,
    /// 已存在但内容有变、被更新的文件数
    pub updated: usize,
    /// 已从磁盘移走、被清理的记录数
    pub removed: usize,
    /// 读不到元数据而跳过的文件数
    pub failed: usize,
    /// 配对后的「照片」数（一次快门算一张）
    pub pairs: usize,
    /// 只有 RAW 没有 JPG 的配对数
    pub orphan_raw: usize,
    /// 只有 JPG 没有 RAW 的配对数
    pub orphan_jpg: usize,
    /// EXIF 解析失败的文件数（仍会入库，只是元数据缺失）
    pub exif_failed: usize,
    pub elapsed_ms: u128,
}

/// 扫描入口，不上报进度。
///
/// 真正的调用方（`scan_folder` 命令）一律走 `scan_with_progress`；
/// 这个包装只剩测试在用——测试关心的是「扫出什么结果」，不是进度条。
#[cfg(test)]
pub fn scan(root: &Path, db: &Arc<Mutex<Connection>>) -> Result<ScanSummary> {
    scan_with_progress(&[root.to_path_buf()], db, |_| {}, None)
}

/// 扫描并流式上报进度。
///
/// 阶段划分是有意的：遍历目录 → 并行读元数据 → 分批写库 → 统计。
///
/// **分批提交**是关键改动：每解析出一批（默认 200 张）就开一个事务写进去并提交，
/// 而不是等全部解析完再开一个巨型事务。这样前端在扫描进行中就能反复来
/// `list_pairs` 查到「已经入库的那部分」，做到「先展示前 N 张、边看边等」。
/// 事务之间会释放数据库连接锁，前端的查询不会被饿死。
///
/// `roots` 是「要扫描哪些目录」——可以是用户勾选的若干子文件夹，而不是
/// 永远递归整个根目录（见文件夹范围选择）。
///
/// `max_depth` 用来表达「只读这一层」：文件夹里既有照片又有子文件夹、用户一个
/// 子文件夹都不勾时，就按 `Some(1)` 扫，只把根目录自己的照片读出来。
/// `None` 表示不限层数。
/// 不带取消开关的入口，主要给测试和小工具用；正式命令走 `_cancel` 版。
#[allow(dead_code)]
pub fn scan_with_progress<F>(
    roots: &[PathBuf],
    db: &Arc<Mutex<Connection>>,
    on_progress: F,
    max_depth: Option<usize>,
) -> Result<ScanSummary>
where
    F: Fn(ScanProgress) + Send + Sync,
{
    scan_with_progress_impl(roots, db, on_progress, max_depth, None)
}

/// 带取消开关的版本。换文件夹 / 重新扫描时把上一个任务的开关置 true，
/// 它会在文件与批次边界自己退出来，不会和新的扫描抢同一把数据库写锁。
pub fn scan_with_progress_cancel<F>(
    roots: &[PathBuf],
    db: &Arc<Mutex<Connection>>,
    on_progress: F,
    max_depth: Option<usize>,
    cancel: Arc<AtomicBool>,
) -> Result<ScanSummary>
where
    F: Fn(ScanProgress) + Send + Sync,
{
    scan_with_progress_impl(roots, db, on_progress, max_depth, Some(cancel))
}

fn scan_with_progress_impl<F>(
    roots: &[PathBuf],
    db: &Arc<Mutex<Connection>>,
    on_progress: F,
    max_depth: Option<usize>,
    cancel: Option<Arc<AtomicBool>>,
) -> Result<ScanSummary>
where
    F: Fn(ScanProgress) + Send + Sync,
{
    let t0 = std::time::Instant::now();
    let mut summary = ScanSummary::default();

    if roots.is_empty() || roots.iter().all(|r| !r.is_dir()) {
        return Err(anyhow!(
            "目录不存在或不是文件夹：{}",
            roots
                .first()
                .map(|p| p.display().to_string())
                .unwrap_or_default()
        ));
    }

    // ---- 1) 收集候选文件（遍历用户勾选的每个目录）----
    on_progress(ScanProgress::new("walking", 0, 0));
    let mut files: Vec<PathBuf> = Vec::new();
    for r in roots {
        let walker = WalkDir::new(r).follow_links(false);
        let it = match max_depth {
            Some(d) => walker.max_depth(d).into_iter(),
            None => walker.into_iter(),
        };
        for entry in it {
            let entry = match entry {
                Ok(e) => e,
                Err(_) => continue,
            };
            if !entry.file_type().is_file() {
                continue;
            }
            let p = entry.path();
            if pairing::classify(&pairing::ext_lower(p)).is_none() {
                continue;
            }
            files.push(p.to_path_buf());
        }
    }
    summary.scanned = files.len();
    let total = files.len();
    if total == 0 {
        // 一个文件都没有：没有可写的东西，但统计阶段仍要跑（让前端拿到 0 张）。
        on_progress(ScanProgress::new("stats", 0, 1));
        let conn = db.lock().map_err(|e| anyhow!("{e}"))?;
        summarize(&conn, &mut summary)?;
        summary.elapsed_ms = t0.elapsed().as_millis();
        return Ok(summary);
    }

    // ---- 2) 已入库的 路径 -> 快照 ----
    let mut known: HashMap<String, KnownFile> = HashMap::new();
    {
        let conn = db.lock().map_err(|e| anyhow!("{e}"))?;
        let mut stmt = conn.prepare(
            "SELECT path, fingerprint, file_size, mtime, exif_ok, orientation FROM photos",
        )?;
        let mut rows = stmt.query([])?;
        while let Some(r) = rows.next()? {
            known.insert(
                r.get(0)?,
                KnownFile {
                    fingerprint: r.get(1)?,
                    file_size: r.get(2)?,
                    mtime: r.get(3)?,
                    exif_ok: r.get(4)?,
                    orientation: r.get(5)?,
                },
            );
        }
    }

    // 解析要搬到独立线程，快照用 Arc 共享；主线程写库时还要拿它判断新增 / 更新。
    let known = Arc::new(known);

    // ---- 3) 机身时间偏移（用于 taken_at_corrected）----
    let mut offsets: HashMap<String, i64> = HashMap::new();
    {
        let conn = db.lock().map_err(|e| anyhow!("{e}"))?;
        let mut stmt = conn.prepare("SELECT serial, time_offset_seconds FROM camera_bodies")?;
        let mut rows = stmt.query([])?;
        while let Some(r) = rows.next()? {
            offsets.insert(r.get(0)?, r.get(1)?);
        }
    }

    // ---- 4) 并行解析，结果经有界 channel 流式回主线程 ----
    //
    // 以前这里是同步的 `files.par_iter().for_each(...)`：它要等几千张全解析完
    // 才返回，主线程的接收循环根本没机会跑，注释里承诺的「边收边写」并不成立，
    // 所有 Parsed 还全堆在无界 channel 里。现在把 par_iter 挪到独立线程，
    // 主线程真的一边收一边攒批写库；sync_channel 给解析端背压，
    // 写库跟不上时不会把内存吃光。
    on_progress(ScanProgress::new("parsing", 0, total));
    const CHANNEL_CAP: usize = 400;
    let (tx, rx) = mpsc::sync_channel::<Parsed>(CHANNEL_CAP);
    let thread_known = Arc::clone(&known);
    let thread_cancel = cancel.clone();
    let parse_thread = std::thread::spawn(move || {
        files.par_iter().for_each(|p| {
            if thread_cancel
                .as_ref()
                .is_some_and(|c| c.load(Ordering::Relaxed))
            {
                return;
            }
            // 接收端关了说明主线程已经收工，没必要再解析下去
            let _ = tx.send(parse_one(p, thread_known.as_ref()));
        });
        // tx 随闭包一起 drop，channel 关闭，主线程的 for 循环得以结束
    });

    // ---- 5) 边收边写：每 BATCH 张提交一次事务 ----
    const BATCH: usize = 200;
    let mut seen: HashSet<String> = HashSet::new();
    let mut batch_rows: Vec<PhotoRow> = Vec::new();
    let mut batch_keys: Vec<String> = Vec::new();
    let mut parsed = 0usize;
    let mut written = 0usize;

    // 闭包：把攒好的一批写进库并提交，同时把这批涉及 pair 的主文件标记算对。
    // 每次调用都重新取锁/放锁，所以前端在批与批之间能插进来查询。
    let commit = |batch_rows: &mut Vec<PhotoRow>,
                  batch_keys: &mut Vec<String>,
                  summary: &mut ScanSummary|
     -> Result<()> {
        if batch_rows.is_empty() {
            return Ok(());
        }
        let mut conn = db.lock().map_err(|e| anyhow!("{e}"))?;
        let tx = conn.transaction()?;
        {
            let mut ins = tx.prepare(
                "INSERT INTO photos (
                    path, fingerprint, pair_key, file_kind, file_size, mtime,
                    width, height, taken_at, taken_at_corrected,
                    camera_model, camera_serial, lens, focal_len, aperture, shutter,
                    iso, orientation, exif_ok, indexed_at
                 ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20)
                 ON CONFLICT(path) DO UPDATE SET
                    fingerprint        = excluded.fingerprint,
                    pair_key           = excluded.pair_key,
                    file_kind          = excluded.file_kind,
                    file_size          = excluded.file_size,
                    mtime              = excluded.mtime,
                    width              = excluded.width,
                    height             = excluded.height,
                    taken_at           = excluded.taken_at,
                    taken_at_corrected = excluded.taken_at_corrected,
                    camera_model       = excluded.camera_model,
                    camera_serial      = excluded.camera_serial,
                    lens                = excluded.lens,
                    focal_len          = excluded.focal_len,
                    aperture           = excluded.aperture,
                    shutter            = excluded.shutter,
                    iso                 = excluded.iso,
                    orientation         = excluded.orientation,
                    exif_ok             = excluded.exif_ok,
                    indexed_at          = excluded.indexed_at",
            )?;

            for r in batch_rows.iter() {
                let corrected = r.taken_at.map(|t| {
                    let off = r
                        .camera_serial
                        .as_deref()
                        .and_then(|s| offsets.get(s))
                        .copied()
                        .unwrap_or(0);
                    t + off
                });
                ins.execute(params![
                    r.path,
                    r.fingerprint,
                    r.pair_key,
                    r.file_kind,
                    r.file_size,
                    r.mtime,
                    r.width,
                    r.height,
                    r.taken_at,
                    corrected,
                    r.camera_model,
                    r.camera_serial,
                    r.lens,
                    r.focal_len,
                    r.aperture,
                    r.shutter,
                    r.iso,
                    r.orientation,
                    r.exif_ok,
                    now_epoch(),
                ])?;
                if known.contains_key(&r.path) {
                    summary.updated += 1;
                } else {
                    summary.inserted += 1;
                }
            }

            // 主文件标记：同一 pair 内 RAW 优先。只重算这批涉及到的 pair，
            // 既正确又能让前端在写入当下就能按 is_primary 查到。
            set_primary_for(&tx, batch_keys)?;
        }
        tx.commit()?;
        batch_rows.clear();
        batch_keys.clear();
        Ok(())
    };

    for o in rx {
        // 被新任务顶掉了：把已经攒下的这批写完（下面的 commit）就退出
        if cancel.as_ref().is_some_and(|c| c.load(Ordering::Relaxed)) {
            break;
        }
        match o {
            Parsed::Unchanged(p) => {
                summary.unchanged += 1;
                seen.insert(p);
            }
            Parsed::Fresh(r) => {
                seen.insert(r.path.clone());
                batch_keys.push(r.pair_key.clone());
                batch_rows.push(*r);
                if batch_rows.len() >= BATCH {
                    commit(&mut batch_rows, &mut batch_keys, &mut summary)?;
                    written += BATCH;
                    on_progress(ScanProgress::new("writing", written.min(total), total));
                }
            }
            Parsed::Failed(p) => {
                summary.failed += 1;
                seen.insert(p);
            }
        }
        parsed += 1;
        if parsed % 250 == 0 {
            on_progress(ScanProgress::new("parsing", parsed, total));
        }
    }
    // 等解析线程真正结束再收尾：channel 里的数据已经收完，这一步只是 join
    let _ = parse_thread.join();
    commit(&mut batch_rows, &mut batch_keys, &mut summary)?;
    on_progress(ScanProgress::new("writing", total, total));

    // ---- 6) 清理已从磁盘移走的记录 ----
    //
    // 只在「属于本次某个扫描根目录、却又不在 seen 里」的记录上动手——
    // 没勾选的别的目录下的老照片不会被误删。
    on_progress(ScanProgress::new("stats", 0, 1));
    {
        let mut conn = db.lock().map_err(|e| anyhow!("{e}"))?;
        let tx = conn.transaction()?;
        let mut stale: Vec<i64> = Vec::new();
        {
            let mut stmt = tx.prepare("SELECT id, path FROM photos")?;
            let mut rows = stmt.query([])?;
            while let Some(r) = rows.next()? {
                let id: i64 = r.get(0)?;
                let path: String = r.get(1)?;
                let under_root = roots.iter().any(|r| Path::new(&path).starts_with(r));
                if under_root && !seen.contains(&path) {
                    stale.push(id);
                }
            }
        }
        if !stale.is_empty() {
            let mut del = tx.prepare("DELETE FROM photos WHERE id = ?1")?;
            for id in &stale {
                del.execute([id])?;
            }
            summary.removed = stale.len();
        }
        tx.commit()?;
    }

    // ---- 7) 配对统计 ----
    {
        let conn = db.lock().map_err(|e| anyhow!("{e}"))?;
        summarize(&conn, &mut summary)?;
    }

    summary.elapsed_ms = t0.elapsed().as_millis();
    Ok(summary)
}

/// 配对 / 孤立 / EXIF 失败的统计。抽出来是因为「空目录」提前返回的那条路径
/// 也要算一遍，避免 0 张时统计字段是 0 以外的脏值。
fn summarize(conn: &Connection, summary: &mut ScanSummary) -> Result<()> {
    {
        let mut stmt = conn.prepare(
            "SELECT
                COUNT(*),
                SUM(CASE WHEN cnt = 1 AND has_raw = 1 THEN 1 ELSE 0 END),
                SUM(CASE WHEN cnt = 1 AND has_jpg = 1 THEN 1 ELSE 0 END)
             FROM (
                SELECT pair_key,
                       COUNT(*) AS cnt,
                       MAX(CASE WHEN file_kind = 'raw'  THEN 1 ELSE 0 END) AS has_raw,
                       MAX(CASE WHEN file_kind = 'jpeg' THEN 1 ELSE 0 END) AS has_jpg
                FROM photos
                GROUP BY pair_key
             )",
        )?;
        let mut rows = stmt.query([])?;
        if let Some(r) = rows.next()? {
            summary.pairs = r.get::<_, i64>(0).unwrap_or(0) as usize;
            summary.orphan_raw =
                r.get::<_, Option<i64>>(1).unwrap_or(Some(0)).unwrap_or(0) as usize;
            summary.orphan_jpg =
                r.get::<_, Option<i64>>(2).unwrap_or(Some(0)).unwrap_or(0) as usize;
        }
    }

    {
        let mut stmt = conn.prepare("SELECT COUNT(*) FROM photos WHERE exif_ok = 0")?;
        let mut rows = stmt.query([])?;
        if let Some(r) = rows.next()? {
            summary.exif_failed = r.get::<_, i64>(0).unwrap_or(0) as usize;
        }
    }
    Ok(())
}

/// 只把给定 pair 的主文件标记算对：RAW 优先，其次按 id。
///
/// 分批写库时每批只重算本批涉及的 pair，避免每次都全表 UPDATE。
fn set_primary_for(tx: &Transaction, keys: &[String]) -> Result<()> {
    if keys.is_empty() {
        return Ok(());
    }
    let holders = vec!["?"; keys.len()].join(",");
    let sql = format!(
        "UPDATE photos SET is_primary = (id IN (
            SELECT id FROM (
                SELECT id,
                       ROW_NUMBER() OVER (
                         PARTITION BY pair_key
                         ORDER BY (file_kind = 'raw') DESC, id
                       ) AS rn
                FROM photos WHERE pair_key IN ({holders})
            ) WHERE rn = 1))
         WHERE pair_key IN ({holders})"
    );
    let mut params: Vec<rusqlite::types::Value> = Vec::with_capacity(keys.len() * 2);
    for k in keys {
        params.push(rusqlite::types::Value::Text(k.clone()));
    }
    for k in keys {
        params.push(rusqlite::types::Value::Text(k.clone()));
    }
    tx.execute(&sql, rusqlite::params_from_iter(params))?;
    Ok(())
}

/// 文件夹范围选择时用到的一个节点。
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirNode {
    /// 绝对路径
    pub path: String,
    /// 文件夹名（不含父级）
    pub name: String,
    /// 相对所选根目录的深度：根本身为 0，其直接子目录为 1，依此类推
    pub depth: usize,
    /// 是否还有更深的子目录
    pub has_children: bool,
}

/// 以广度优先列出 `root` 下的子目录（含 root 自身，depth=0），
/// 供「文件夹范围选择」弹窗做一棵可勾选的树。
///
/// 递归过深或目录爆炸时靠 `max_depth` / `max_nodes` 兜底，
/// 毕竟选片是给人挑照片用的，三千个子目录的树也没人看得过来。
pub fn list_subdirs(root: &Path, max_depth: usize, max_nodes: usize) -> Vec<DirNode> {
    let mut out: Vec<DirNode> = Vec::new();
    if !root.is_dir() {
        return out;
    }
    let mut queue: VecDeque<(PathBuf, usize)> = VecDeque::new();
    queue.push_back((root.to_path_buf(), 0));

    while let Some((dir, depth)) = queue.pop_front() {
        if out.len() >= max_nodes {
            break;
        }
        let mut kids: Vec<PathBuf> = Vec::new();
        if let Ok(rd) = std::fs::read_dir(&dir) {
            for e in rd.flatten() {
                if let Ok(md) = e.metadata() {
                    if md.is_dir() {
                        kids.push(e.path());
                    }
                }
            }
        }
        kids.sort();

        if depth > 0 {
            out.push(DirNode {
                path: dir.to_string_lossy().to_string(),
                name: dir
                    .file_name()
                    .map(|s| s.to_string_lossy().to_string())
                    .unwrap_or_default(),
                depth,
                has_children: !kids.is_empty(),
            });
        }
        if depth >= max_depth {
            continue;
        }
        for k in kids {
            queue.push_back((k, depth + 1));
        }
    }
    out
}

/// 单个文件的解析：先看「大小 + 修改时间」是否变过，没变就直接跳过；
/// 变了才算指纹、读 EXIF。
///
/// 这一条让增量扫描从「读几 GB」降到「纯 stat」——重扫一个没动过的图库
/// 是秒级的，所以应用启动时可以放心地自动重扫一遍。
fn parse_one(path: &Path, known: &HashMap<String, KnownFile>) -> Parsed {
    let path_str = path.to_string_lossy().to_string();

    let meta = match std::fs::metadata(path) {
        Ok(m) => m,
        Err(_) => return Parsed::Failed(path_str),
    };
    let file_size = meta.len() as i64;
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);

    // 快路径：大小与修改时间都没动过，内容几乎不可能变（改了内容又恰好
    // 保持同样的字节数、还把 mtime 改回来的情况，不在个人素材库里讨论）。
    // 例外：方向缺失的图必须再读一次 EXIF——代码升级、原图被重新保存都可能补回方向，
    // 一旦跳过就永远横躺着（见 thumb::orientation_from_source）。
    let needs_retry = known
        .get(&path_str)
        .map(|k| k.needs_exif_retry())
        .unwrap_or(false);
    if !needs_retry {
        if let Some(k) = known.get(&path_str) {
            if k.file_size == file_size && k.mtime == mtime {
                return Parsed::Unchanged(path_str);
            }
        }
    }

    let fp = match fingerprint(path, file_size as u64, mtime) {
        Ok(f) => f,
        Err(_) => return Parsed::Failed(path_str),
    };

    if !needs_retry
        && known
            .get(&path_str)
            .map(|k| k.fingerprint == fp)
            .unwrap_or(false)
    {
        return Parsed::Unchanged(path_str);
    }

    let kind = pairing::classify(&pairing::ext_lower(path)).unwrap_or(FileKind::Other);
    let pair_key = pairing::pair_key(path).unwrap_or_else(|| path_str.clone());

    let mut row = PhotoRow {
        path: path_str,
        fingerprint: fp,
        pair_key,
        file_kind: kind.as_str().to_string(),
        file_size,
        mtime,
        exif_ok: 0,
        ..Default::default()
    };

    if let Ok(ex) = read_exif(path) {
        row.taken_at = ex.taken_at;
        row.camera_model = ex.camera_model;
        row.camera_serial = ex.camera_serial;
        row.lens = ex.lens;
        row.focal_len = ex.focal_len;
        row.aperture = ex.aperture;
        row.shutter = ex.shutter;
        row.iso = ex.iso;
        row.orientation = ex.orientation;
        row.width = ex.width;
        row.height = ex.height;
        row.exif_ok = 1;
    }

    Parsed::Fresh(Box::new(row))
}

/// 快速指纹：文件大小 + 修改时间 + 前 1MB 内容哈希。
///
/// **刻意不做全文件哈希** —— 那会让首次导入从分钟级变成小时级。
/// 真正的全文件哈希只在「查找完全重复」的后台任务里按需计算。
fn fingerprint(path: &Path, size: u64, mtime: i64) -> Result<String> {
    let mut f = std::fs::File::open(path)?;
    let mut head = vec![0u8; FINGERPRINT_HEAD_BYTES];
    let n = f.read(&mut head).unwrap_or(0);

    let mut h = blake3::Hasher::new();
    h.update(&size.to_le_bytes());
    h.update(&mtime.to_le_bytes());
    h.update(&head[..n]);
    Ok(h.finalize().to_hex()[..32].to_string())
}

// ---------------------------------------------------------------------------
// EXIF
// ---------------------------------------------------------------------------

#[derive(Default)]
struct ExifLite {
    taken_at: Option<i64>,
    camera_model: Option<String>,
    camera_serial: Option<String>,
    lens: Option<String>,
    focal_len: Option<f64>,
    aperture: Option<f64>,
    shutter: Option<String>,
    iso: Option<i64>,
    orientation: Option<i64>,
    width: Option<i64>,
    height: Option<i64>,
}

fn read_exif(path: &Path) -> Result<ExifLite> {
    use exif::{In, Tag};

    let file = std::fs::File::open(path).with_context(|| format!("打开失败 {}", path.display()))?;
    let mut br = std::io::BufReader::new(file);
    let exif = match exif::Reader::new().read_from_container(&mut br) {
        Ok(exif) => exif,
        // 整段 EXIF 读不出来：要么是被微信转存剥坏 APP1 的 JPG，要么是 CR3/CR2
        // 这类把 EXIF 藏在 moov/uuid 裸 TIFF 段的 RAW。两条兜底路都走一遍：
        // 先扫裸 TIFF 段（CR3 全部字段都在里面），再退到内嵌预览 JPEG 的方向。
        Err(_) => {
            let mut out = ExifLite::default();
            if let Some(t) = crate::thumb::tiff_meta_from_file(path) {
                out.taken_at = t.taken_at_text.as_deref().and_then(parse_exif_datetime);
                out.camera_model = t.camera_model;
                out.camera_serial = t.camera_serial;
                out.lens = t.lens;
                out.focal_len = t.focal_len;
                out.aperture = t.aperture;
                out.shutter = t.exposure_secs.map(format_exposure);
                out.iso = t.iso;
                out.orientation = t.orientation;
                out.width = t.width;
                out.height = t.height;
            }
            if out.orientation.is_none() {
                out.orientation = crate::thumb::orientation_from_source(path);
            }
            // 补到方向才算「部分读出来」；没补到就维持 Err，让 exifFailed 统计如实反映。
            return out
                .orientation
                .map(|_| out)
                .with_context(|| format!("读取 EXIF 失败 {}", path.display()));
        }
    };

    let mut out = ExifLite::default();

    out.taken_at = exif
        .get_field(Tag::DateTimeOriginal, In::PRIMARY)
        .or_else(|| exif.get_field(Tag::DateTimeDigitized, In::PRIMARY))
        .and_then(ascii_raw)
        .and_then(|s| parse_exif_datetime(&s));

    out.camera_model = exif
        .get_field(Tag::Model, In::PRIMARY)
        .and_then(ascii_raw)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    out.camera_serial = exif
        .get_field(Tag::BodySerialNumber, In::PRIMARY)
        .and_then(ascii_raw)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    out.lens = exif
        .get_field(Tag::LensModel, In::PRIMARY)
        .and_then(ascii_raw)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    out.focal_len = exif
        .get_field(Tag::FocalLength, In::PRIMARY)
        .and_then(as_f64);

    out.aperture = exif.get_field(Tag::FNumber, In::PRIMARY).and_then(as_f64);

    out.shutter = exif
        .get_field(Tag::ExposureTime, In::PRIMARY)
        .map(|f| format_exposure(as_f64(f).unwrap_or(0.0)));

    out.iso = exif
        .get_field(Tag::PhotographicSensitivity, In::PRIMARY)
        .and_then(as_u32)
        .map(|v| v as i64)
        .or_else(|| {
            exif.get_field(Tag::ISOSpeed, In::PRIMARY)
                .and_then(as_u32)
                .map(|v| v as i64)
        });

    // 标准位置是 IFD0；少量后期工具会挪进子 IFD，thumb::find_orientation 会全局兜底。
    // 两者都没有时，再退到内嵌预览 JPEG 的 APP1 里找（见 thumb::orientation_from_source）。
    out.orientation = crate::thumb::find_orientation(&exif)
        .or_else(|| crate::thumb::orientation_from_source(path));

    // 像素尺寸取 EXIF 的 ExifImageWidth/Height。尼康 NEF 常把尺寸写在 SubIFD 的
    // ImageWidth/Length，这里读不到就留 NULL；横竖判定会退化用 Orientation
    // （见 lib.rs::shape_key_sql），别把 NULL 当成「可以稍后补上」的空头承诺。
    out.width = exif
        .get_field(Tag::PixelXDimension, In::PRIMARY)
        .and_then(as_u32)
        .map(|v| v as i64);
    out.height = exif
        .get_field(Tag::PixelYDimension, In::PRIMARY)
        .and_then(as_u32)
        .map(|v| v as i64);

    Ok(out)
}

fn ascii_raw(f: &exif::Field) -> Option<String> {
    if let exif::Value::Ascii(ref v) = f.value {
        if let Some(bytes) = v.first() {
            let s: String = bytes
                .iter()
                .take_while(|&&b| b != 0)
                .map(|&b| b as char)
                .collect();
            let s = s.trim().to_string();
            if !s.is_empty() {
                return Some(s);
            }
        }
    }
    None
}

fn as_f64(f: &exif::Field) -> Option<f64> {
    match f.value {
        exif::Value::Rational(ref v) => v.first().map(|r| r.to_f64()),
        exif::Value::SRational(ref v) => v.first().map(|r| r.to_f64()),
        exif::Value::Short(ref v) => v.first().map(|&x| x as f64),
        exif::Value::Long(ref v) => v.first().map(|&x| x as f64),
        _ => None,
    }
}

fn as_u32(f: &exif::Field) -> Option<u32> {
    f.value.get_uint(0)
}

/// 解析 EXIF 时间串 `2026:09:16 10:12:44` → epoch 秒。
/// 曝光时间（秒）→ 展示文本：不足 1 秒写成 1/125 这种分数，否则写 2s。
fn format_exposure(secs: f64) -> String {
    if secs > 0.0 && secs < 1.0 {
        format!("1/{}", (1.0 / secs).round() as i64)
    } else {
        format!("{secs}s")
    }
}

fn parse_exif_datetime(s: &str) -> Option<i64> {
    let s = s.trim();
    let (date, time) = s.split_once(' ')?;
    let mut d = date.split(':');
    let y: i64 = d.next()?.parse().ok()?;
    let mo: i64 = d.next()?.parse().ok()?;
    let da: i64 = d.next()?.parse().ok()?;
    let mut t = time.split(':');
    let hh: i64 = t.next()?.parse().ok()?;
    let mi: i64 = t.next()?.parse().ok()?;
    let ss: i64 = t.next().unwrap_or("0").parse().unwrap_or(0);
    if y < 1900 || !(1..=12).contains(&mo) || !(1..=31).contains(&da) {
        return None;
    }
    Some(civil_to_epoch(y, mo, da, hh, mi, ss))
}

/// 公历 → epoch 秒（Howard Hinnant 的 days_from_civil 算法，避免引入日期库）。
fn civil_to_epoch(y: i64, m: i64, d: i64, hh: i64, mi: i64, ss: i64) -> i64 {
    let y2 = if m <= 2 { y - 1 } else { y };
    let era = if y2 >= 0 { y2 } else { y2 - 399 } / 400;
    let yoe = y2 - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146097 + doe - 719468;
    days * 86400 + hh * 3600 + mi * 60 + ss
}

fn now_epoch() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("sp-test-{}-{}", name, std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    /// CR3 把 EXIF 藏在 moov/uuid 的裸 TIFF 段里，kamadak-exif 读不了。
    /// 扫描时应从裸 TIFF 段把方向、机型、ISO 等字段一起写进库。
    #[test]
    fn cr3_tiff_fields_are_indexed() {
        // 造一个最小 TIFF 段：IFD0 放 Orientation(6) + Model(ASCII) + ISO(200)
        let mut tiff = vec![0u8; 8 + 2 + 3 * 12 + 4 + 32];
        tiff[0..4].copy_from_slice(b"II*\0");
        tiff[4..8].copy_from_slice(&8u32.to_le_bytes()); // IFD0 偏移
        tiff[8..10].copy_from_slice(&3u16.to_le_bytes()); // 3 个字段
        let entries = [
            (0x0112u16, 3u16, 1u32, 6u32), // Orientation SHORT 内联
            (0x0110, 2, 5, 62),            // Model "Canon" ASCII 外置
            (0x8827, 3, 1, 200),           // ISO SHORT 内联
        ];
        for (j, (tag, typ, cnt, val)) in entries.iter().enumerate() {
            let e = 10 + j * 12;
            tiff[e..e + 2].copy_from_slice(&tag.to_le_bytes());
            tiff[e + 2..e + 4].copy_from_slice(&typ.to_le_bytes());
            tiff[e + 4..e + 8].copy_from_slice(&cnt.to_le_bytes());
            if *typ == 3 {
                tiff[e + 8..e + 10].copy_from_slice(&(*val as u16).to_le_bytes());
            } else {
                tiff[e + 8..e + 12].copy_from_slice(&val.to_le_bytes());
            }
        }
        tiff[62..67].copy_from_slice(b"Canon");

        // 前面垫 320 字节，模拟 CR3 的 ISO BMFF box 头
        let dir = temp_dir("cr3-tiff");
        let mut cr3 = vec![0u8; 320];
        cr3.extend_from_slice(&tiff);
        std::fs::write(dir.join("IMG_9001.CR3"), &cr3).unwrap();

        let db = Arc::new(Mutex::new(crate::db::open_in_memory().unwrap()));
        let s = scan(&dir, &db).unwrap();
        assert_eq!(s.scanned, 1, "CR3 应被识别");

        let (orient, model, iso, exif_ok): (Option<i64>, Option<String>, Option<i64>, i64) = db
            .lock()
            .unwrap()
            .query_row(
                "SELECT orientation, camera_model, iso, exif_ok FROM photos LIMIT 1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .unwrap();
        assert_eq!(orient, Some(6), "裸 TIFF 段的方向应入库");
        assert_eq!(model.as_deref(), Some("Canon"), "裸 TIFF 段的机型应入库");
        assert_eq!(iso, Some(200), "裸 TIFF 段的 ISO 应入库");
        assert_eq!(exif_ok, 1, "补到字段应算部分读出");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn missing_direction_forces_exif_retry() {
        // 方向缺失（exif_ok=0 或 orientation=NULL）的快照必须标记重试；
        // 只有两者都健康的文件才能走快路径跳过。这正是「修好读取后重扫能补回方向」的前提。
        let missing = KnownFile {
            fingerprint: "fp".into(),
            file_size: 100,
            mtime: 1,
            exif_ok: 0,
            orientation: None,
        };
        assert!(missing.needs_exif_retry());

        let partial = KnownFile {
            exif_ok: 1,
            orientation: None,
            ..missing.clone()
        };
        assert!(partial.needs_exif_retry(), "EXIF 读到但方向为空也要重试");

        let healthy = KnownFile {
            exif_ok: 1,
            orientation: Some(6),
            ..missing
        };
        assert!(!healthy.needs_exif_retry(), "方向齐全的文件应走快路径");
    }

    #[test]
    fn parses_exif_datetime() {
        // 2026-09-16 10:12:44 UTC
        assert_eq!(parse_exif_datetime("2026:09:16 10:12:44"), Some(1789553564));
    }

    #[test]
    fn rejects_garbage_datetime() {
        assert_eq!(parse_exif_datetime("0000:00:00 00:00:00"), None);
        assert_eq!(parse_exif_datetime("not a date"), None);
    }

    /// 端到端：两次快门（各一个 NEF + 一个 JPG）应被识别为 2 张照片、4 个文件。
    /// 同时验证增量扫描、清理已移走文件、孤立文件统计。
    #[test]
    fn scans_pairs_incrementally_and_reports_orphans() {
        let dir = temp_dir("pair");
        for i in ["0001", "0002"] {
            std::fs::write(dir.join(format!("DSC_{i}.NEF")), format!("nef-{i}")).unwrap();
            std::fs::write(dir.join(format!("DSC_{i}.JPG")), format!("jpg-{i}")).unwrap();
        }

        let db = Arc::new(Mutex::new(crate::db::open_in_memory().unwrap()));

        // 首次扫描：4 个文件全部入库，配成 2 张照片
        let s = scan(&dir, &db).unwrap();
        assert_eq!(s.scanned, 4);
        assert_eq!(s.inserted, 4);
        assert_eq!(s.updated, 0);
        assert_eq!(s.pairs, 2, "两次快门应该配成 2 张照片，而不是 4 张");
        assert_eq!(s.orphan_raw, 0);
        assert_eq!(s.orphan_jpg, 0);

        // 这些是手写的假文件，没有真 EXIF。补成「方向齐全」来模拟正常照片，
        // 否则新增的「方向缺失必重试」逻辑会让下面的快路径断言失效。
        db.lock()
            .unwrap()
            .execute("UPDATE photos SET exif_ok = 1, orientation = 1", [])
            .unwrap();

        // 再扫一次：指纹未变，应该全部跳过（增量扫描）
        let s2 = scan(&dir, &db).unwrap();
        assert_eq!(s2.unchanged, 4);
        assert_eq!(s2.inserted, 0);
        assert_eq!(s2.pairs, 2);

        // 删掉一个 JPG：扫描后应清理该记录，并报出一对孤立
        std::fs::remove_file(dir.join("DSC_0002.JPG")).unwrap();
        let s3 = scan(&dir, &db).unwrap();
        assert_eq!(s3.removed, 1);
        assert_eq!(s3.pairs, 2);
        assert_eq!(s3.orphan_raw, 1, "DSC_0002 只剩 NEF，应报缺 JPG");
        assert_eq!(s3.orphan_jpg, 0);

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 一对 NEF + JPG 里，RAW 应该是主文件（缩略图与 1:1 对焦检查都取自它）。
    #[test]
    fn raw_is_primary_within_a_pair() {
        let dir = temp_dir("primary");
        // 故意让 JPG 的文件名排序靠前，验证主文件选择依据的是格式而不是路径
        std::fs::write(dir.join("DSC_0001.NEF"), "nef").unwrap();
        std::fs::write(dir.join("DSC_0001.JPG"), "jpg").unwrap();

        let db = Arc::new(Mutex::new(crate::db::open_in_memory().unwrap()));
        scan(&dir, &db).unwrap();

        let pk = pairing::pair_key(&dir.join("DSC_0001.NEF")).unwrap();
        let kind: String = db
            .lock()
            .unwrap()
            .query_row(
                "SELECT file_kind FROM photos WHERE pair_key = ?1 AND is_primary = 1",
                [&pk],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(kind, "raw", "配对里主文件必须是 NEF");

        let primaries: i64 = db
            .lock()
            .unwrap()
            .query_row(
                "SELECT COUNT(*) FROM photos WHERE pair_key = ?1 AND is_primary = 1",
                [&pk],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(primaries, 1, "一对里只能有一个主文件");

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 只拍了 JPG 的照片（没开 RAW）也要能正常入库，不能因为配不上就丢掉。
    #[test]
    fn jpeg_only_shots_are_kept() {
        let dir = temp_dir("jpgonly");
        std::fs::write(dir.join("IMG_9001.JPG"), "jpg-only").unwrap();

        let db = Arc::new(Mutex::new(crate::db::open_in_memory().unwrap()));
        let s = scan(&dir, &db).unwrap();

        assert_eq!(s.scanned, 1);
        assert_eq!(s.pairs, 1);
        assert_eq!(s.orphan_jpg, 1, "只有 JPG 应报缺 NEF");

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 增量扫描的快路径：内容没变过的文件，一个字节都不该被读。
    ///
    /// 验证手法：把库里存的指纹故意改错。
    /// - 若扫描走「读内容算指纹」，会因指纹不匹配而重新解析 → updated = 1
    /// - 若走「大小 + 修改时间」快路径，直接跳过 → unchanged = 1
    ///
    /// 这条性质决定了「每次启动自动重扫」是否可接受：快路径下是纯 stat，
    /// 几千张只需一两秒；退化成读内容就是几个 GB 的读取。
    #[test]
    fn unchanged_files_skip_content_read() {
        let dir = temp_dir("fastpath");
        std::fs::write(dir.join("DSC_0001.NEF"), "pretend-nef").unwrap();

        let db = Arc::new(Mutex::new(crate::db::open_in_memory().unwrap()));
        scan(&dir, &db).unwrap();
        // 假文件没 EXIF，补成健康记录，专测「内容没变就跳过」这一条快路径
        db.lock()
            .unwrap()
            .execute(
                "UPDATE photos SET fingerprint = 'corrupted-on-purpose', exif_ok = 1, orientation = 1",
                [],
            )
            .unwrap();

        let s = scan(&dir, &db).unwrap();
        assert_eq!(s.unchanged, 1, "大小与修改时间都没变，不该重新读文件");
        assert_eq!(s.updated, 0);

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 进度必须按阶段推进，前端才能画出合理的进度条。
    #[test]
    fn reports_progress_through_phases() {
        let dir = temp_dir("progress");
        for i in 0..3 {
            std::fs::write(dir.join(format!("DSC_{i:04}.NEF")), format!("n{i}")).unwrap();
        }

        let db = Arc::new(Mutex::new(crate::db::open_in_memory().unwrap()));
        let seen = std::sync::Mutex::new(Vec::new());
        scan_with_progress(
            &[dir.clone()],
            &db,
            |p| {
                seen.lock().unwrap().push(p.phase);
            },
            None,
        )
        .unwrap();

        let phases = seen.into_inner().unwrap();
        assert_eq!(phases.first().copied(), Some("walking"));
        assert!(phases.contains(&"parsing"), "应报告解析进度：{phases:?}");
        assert!(phases.contains(&"writing"), "应报告写入进度：{phases:?}");
        assert_eq!(phases.last().copied(), Some("stats"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 文件夹范围：只扫勾选的子目录，没勾选目录下的老照片不应被误删。
    #[test]
    fn scans_only_selected_subdirs() {
        let dir = temp_dir("scope");
        let a = dir.join("A");
        let b = dir.join("B");
        std::fs::create_dir_all(&a).unwrap();
        std::fs::create_dir_all(&b).unwrap();
        std::fs::write(a.join("DSC_A.NEF"), "a").unwrap();
        std::fs::write(b.join("DSC_B.NEF"), "b").unwrap();

        let db = Arc::new(Mutex::new(crate::db::open_in_memory().unwrap()));
        // 只扫 A 目录
        scan_with_progress(&[a.clone()], &db, |_| {}, None).unwrap();
        let only_a: i64 = db
            .lock()
            .unwrap()
            .query_row("SELECT COUNT(*) FROM photos", [], |r| r.get(0))
            .unwrap();
        assert_eq!(only_a, 1, "只应扫到 A 里的 1 个文件");

        // 再扫 B：A 不应被清理（因为本次根目录不包含 A）
        scan_with_progress(&[b.clone()], &db, |_| {}, None).unwrap();
        let both: i64 = db
            .lock()
            .unwrap()
            .query_row("SELECT COUNT(*) FROM photos", [], |r| r.get(0))
            .unwrap();
        assert_eq!(both, 2, "B 追加进来，A 的老记录应保留");

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 一个子文件夹都不勾时：只读根目录自己那一层的照片，不进子文件夹。
    #[test]
    fn scans_only_the_root_level_when_depth_is_one() {
        let dir = temp_dir("shallow");
        let sub = dir.join("子文件夹");
        std::fs::create_dir_all(&sub).unwrap();
        std::fs::write(dir.join("DSC_ROOT.NEF"), "root").unwrap();
        std::fs::write(sub.join("DSC_SUB.NEF"), "sub").unwrap();

        let db = Arc::new(Mutex::new(crate::db::open_in_memory().unwrap()));

        scan_with_progress(&[dir.clone()], &db, |_| {}, Some(1)).unwrap();
        let n: i64 = db
            .lock()
            .unwrap()
            .query_row("SELECT COUNT(*) FROM photos", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 1, "只应读到根目录自己的 1 个文件");

        // 不限层数时两个都该进来，确认上面的差别确实来自 max_depth
        scan_with_progress(&[dir.clone()], &db, |_| {}, None).unwrap();
        let all: i64 = db
            .lock()
            .unwrap()
            .query_row("SELECT COUNT(*) FROM photos", [], |r| r.get(0))
            .unwrap();
        assert_eq!(all, 2);

        let _ = std::fs::remove_dir_all(&dir);
    }
}

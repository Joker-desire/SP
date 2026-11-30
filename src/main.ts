import { invoke } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { confirm, open } from "@tauri-apps/plugin-dialog";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import * as zoomMath from "./zoom";
import type { Box } from "./zoom";
import * as SC from "./shortcuts";

// ---------------------------------------------------------------------------
// 类型：与 Rust 侧命令的返回值一一对应
// ---------------------------------------------------------------------------

interface ScanSummary {
  scanned: number;
  unchanged: number;
  inserted: number;
  updated: number;
  removed: number;
  failed: number;
  pairs: number;
  orphanRaw: number;
  orphanJpg: number;
  exifFailed: number;
  elapsedMs: number;
}

interface LibraryStats {
  files: number;
  pairs: number;
  orphanRaw: number;
  orphanJpg: number;
  exifFailed: number;
  cameras: number;
  dbPath: string;
}

interface ScanProgress {
  phase: "walking" | "parsing" | "writing" | "stats";
  done: number;
  total: number;
}

interface PairCard {
  id: number;
  pairKey: string;
  path: string;
  fileKind: string;
  pairState: "both" | "rawOnly" | "jpgOnly";
  takenAtText: string | null;
  dayKey: string | null;
  cameraModel: string | null;
  cameraSerial: string | null;
  lens: string | null;
  focalLen: number | null;
  aperture: number | null;
  shutter: string | null;
  iso: number | null;
  fileSize: number;
  decodePath: string | null;
  /** 选片结果。落库落在 pair_key 上，所以 NEF 和 JPG 永远同进同退。 */
  decision: Decision;
  /** 0–5 */
  stars: number;
  /** 色标。空串＝没标。 */
  color: string;
  /** 画面分析。null＝还没分析过（后台分析是扫描之后才跑的） */
  sharpness: number | null;
  overexposed: number | null;
  underexposed: number | null;
  /** 画幅方向，后端按宽高 + EXIF 旋转算好：landscape / portrait / square / unknown */
  shape: string;
}

interface CameraBody {
  serial: string;
  model: string;
  offsetSeconds: number;
  photos: number;
}

interface AnalyzeSummary {
  analyzed: number;
  failed: number;
  remaining: number;
  elapsedMs: number;
}

type Decision = "none" | "keep" | "reject";

/**
 * 一次标记动作能改的东西。三个字段都可以缺席——缺席表示「这一项不动」，
 * 所以「只改色标」不会顺手把决定和星级清掉，撤销时也能只还原动过的那一项。
 */
interface Patch {
  decision?: Decision;
  /** 0–5。0 是「清除星级」，要写库。 */
  stars?: number;
  /** red / yellow / green / blue / purple；空串＝清除色标。 */
  color?: string;
}

/**
 * 色标。星级之外的第二条「标记轴」——同一批里「要修的」「要发的」「给客户看的」
 * 常常重叠，星级一旦被用去表示去留，就再也表达不了批次了。颜色本身不表意，你定它是什么意思。
 *
 * 出厂键位是 `6`-`9` 与减号（紫色挂在减号上，因为 `0` 已给「清除星级」、`1`-`5` 是星级），
 * 但键位归 shortcuts.ts 管、用户可以改；这里只登记颜色与中文名，不再存键位。
 * 后端 lib.rs 的 COLOR_KEYS 只决定侧栏分面的顺序，不参与按键解析。
 */
interface ColorDef {
  key: string;
  label: string;
}
const COLORS: ColorDef[] = [
  { key: "red", label: "红" },
  { key: "yellow", label: "黄" },
  { key: "green", label: "绿" },
  { key: "blue", label: "蓝" },
  { key: "purple", label: "紫" },
];
const findColor = (key: string): ColorDef | undefined => COLORS.find((c) => c.key === key);

interface PairPage {
  items: PairCard[];
  total: number;
}

/** 文件夹范围选择弹窗里用的目录节点。 */
interface DirNode {
  path: string;
  name: string;
  depth: number;
  hasChildren: boolean;
}

interface Facet {
  key: string;
  label: string;
  count: number;
}

interface LibraryFacets {
  total: number;
  /** 已过目：有保留 / 淘汰决定，或打了星。 */
  processed: number;
  /** 其中判为保留的张数。 */
  kept: number;
  pairStates: Facet[];
  cameras: Facet[];
  days: Facet[];
  daysTruncated: boolean;
  decisions: Facet[];
  stars: Facet[];
  /** 色标：红 / 黄 / 绿 / 蓝 / 紫。顺序决定 6-0 五个键的排布。 */
  colors: Facet[];
  /** 画面质量：blur / over / under。后端还没分析过时三项计数都是 0。 */
  quality: Facet[];
  /** 镜头：有几种列几种；ISO 与焦段是固定档位，计数为 0 也会出现。 */
  lenses: Facet[];
  focals: Facet[];
  isos: Facet[];
  /** 画幅方向：横图 / 竖图 / 方图 / 尺寸未知，四档固定（计数为 0 也在） */
  shapes: Facet[];
}

interface ThumbPayload {
  id: number;
  size: number;
  dataUrl: string;
  route: string;
  sourceWidth: number;
  sourceHeight: number;
  fromCache: boolean;
}

/** 缓存占用。缩略图随时能重建，索引重建要重扫，选片标记是唯一不能重建的东西。 */
interface CacheStats {
  thumbsFiles: number;
  thumbsBytes: number;
  thumbsDir: string;
  dbBytes: number;
  dbPath: string;
  photos: number;
  decisions: number;
}

interface ExportSummary {
  dest: string;
  manifest: string;
  /** 所有实际写入的目录；beside 模式下可能有多个 */
  dirs: string[];
  /** 每个目录一份清单，与 dirs 一一对应 */
  manifests: string[];
  photos: number;
  files: number;
  copied: number;
  skipped: number;
  failed: number;
  bytes: number;
  elapsedMs: number;
}

/** 连拍分组里的一张。 */
interface SimilarMember {
  id: number;
  pairKey: string;
  name: string;
  timeText: string | null;
  decision: string;
  stars: number;
}

/** 一次连拍聚类出的一组（>=2 张才成组）。 */
interface SimilarGroup {
  key: string;
  size: number;
  spanSecs: number;
  startText: string | null;
  members: SimilarMember[];
}

interface ExportProgress {
  phase: "listing" | "copying" | "manifest";
  done: number;
  total: number;
}

/**
 * 每一维都是一组值：**同一维内是并集，不同维之间是交集**。
 * 空集合＝这一维不筛。以前每维只存一个标量，选第二支镜头会把第一支顶掉；
 * 用 Set 之后「点一下加进来、再点一下拿掉」是自然语义，去重也不用自己管。
 *
 * 星级特意存字符串："0" 是「没打星」这个有效取值，不能和「不筛」混为一谈。
 */
interface FilterState {
  pairState: Set<string>;
  cameraSerial: Set<string>;
  day: Set<string>;
  /** all / none / keep / reject / marked */
  decision: Set<string>;
  stars: Set<string>;
  color: Set<string>;
  /** blur / over / under */
  quality: Set<string>;
  /** 镜头型号 */
  lens: Set<string>;
  /** wide / normal / tele / super */
  focal: Set<string>;
  /** low / mid / high / veryHigh */
  iso: Set<string>;
  /** landscape / portrait / square / unknown */
  shape: Set<string>;
  search: string;
  sort: string;
}

/** 分面值 → 显示名。顶部「已选条件」要用，但分面计数是全库口径，选中的值
 *  可能刚好不在当前列表里；所以渲染分面时和点击时都顺手记一份，永不断档。 */
const facetLabels = new Map<string, string>();
const labelKey = (facet: string, key: string) => `${facet}\u0000${key}`;
function rememberFacetLabel(facet: string, key: string, label: string) {
  facetLabels.set(labelKey(facet, key), label);
}
function facetLabel(facet: string, key: string): string {
  return facetLabels.get(labelKey(facet, key)) ?? (key === NONE_KEY ? "未知" : key);
}

/** 分面按钮的 dataset.facet → 对应的那一组选中值。 */
function setForFacet(facet: string): Set<string> | null {
  switch (facet) {
    case "pairState": return filter.pairState;
    case "camera": return filter.cameraSerial;
    case "day": return filter.day;
    case "decision": return filter.decision;
    case "stars": return filter.stars;
    case "color": return filter.color;
    case "quality": return filter.quality;
    case "lens": return filter.lens;
    case "focal": return filter.focal;
    case "iso": return filter.iso;
    case "shape": return filter.shape;
    default: return null;
  }
}

interface ActiveChip {
  facet: string;
  key: string;
  group: string;
  label: string;
}

/** 当前生效的每一条筛选（一个值一枚 chip）。搜索算一条，不能单独移除某个值。 */
function activeChips(): ActiveChip[] {
  const out: ActiveChip[] = [];
  const add = (facet: string, group: string, values: Set<string>) => {
    for (const key of values) out.push({ facet, key, group, label: facetLabel(facet, key) });
  };
  add("decision", "状态", filter.decision);
  add("stars", "星级", filter.stars);
  add("color", "色标", filter.color);
  add("quality", "质量", filter.quality);
  add("pairState", "文件", filter.pairState);
  add("day", "日期", filter.day);
  add("focal", "焦段", filter.focal);
  add("iso", "ISO", filter.iso);
  add("shape", "画幅", filter.shape);
  add("camera", "机身", filter.cameraSerial);
  add("lens", "镜头", filter.lens);
  if (filter.search.trim() !== "") {
    out.push({ facet: "search", key: "", group: "搜索", label: `“${filter.search.trim()}”` });
  }
  return out;
}

const NONE_KEY = "__none__";

const ROUTE_LABEL: Record<string, string> = {
  "embedded-jpeg": "内嵌预览",
  "file-jpeg": "原文件 JPEG",
  "image-decode": "位图直接解码",
  "raw-decode": "RAW 完整解码",
  placeholder: "占位图（没能解出画面）",
  cached: "缓存",
};

const PAIR_LABEL: Record<PairCard["pairState"], string> = {
  both: "NEF + JPG",
  rawOnly: "仅 NEF",
  jpgOnly: "仅 JPG",
};

/** 配对不完整时才显示的徽标文案。 */
const BROKEN_LABEL: Record<string, string> = {
  rawOnly: "缺 JPG",
  jpgOnly: "缺 NEF",
};

// ---------------------------------------------------------------------------
// DOM
// ---------------------------------------------------------------------------

const $ = <T extends HTMLElement>(sel: string) => document.querySelector(sel) as T;

const elRootChip = $<HTMLElement>("#root-chip");
const elRootPath = $<HTMLElement>("#root-path");
const elRootMeta = $<HTMLElement>("#root-meta");
const elTheme = $<HTMLButtonElement>("#btn-theme");
const elPick = $<HTMLButtonElement>("#btn-pick");
const elDropOverlay = $<HTMLElement>("#drop-overlay");
const elRescan = $<HTMLButtonElement>("#btn-rescan");
const elCache = $<HTMLButtonElement>("#btn-cache");

const elFacetsDecision = $<HTMLElement>("#facets-decision");
const elFacetsStars = $<HTMLElement>("#facets-stars");
const elFacetsColors = $<HTMLElement>("#facets-colors");
const elFacetsPair = $<HTMLElement>("#facets-pair");
const elFacetsQuality = $<HTMLElement>("#facets-quality");
const elFacetsLens = $<HTMLElement>("#facets-lens");
const elFacetsFocal = $<HTMLElement>("#facets-focal");
const elFacetsIso = $<HTMLElement>("#facets-iso");
const elFacetsShape = $<HTMLElement>("#facets-shape");
const elBtnTimeOffset = $<HTMLButtonElement>("#btn-time-offset");
const elOffsetModal = $<HTMLElement>("#offset-modal");
const elOffsetList = $<HTMLElement>("#offset-list");
const elOffsetEmpty = $<HTMLElement>("#offset-empty");
const elOffsetCancel = $<HTMLButtonElement>("#offset-cancel");
const elGroupQuality = $<HTMLElement>("#group-quality");
const elGroupLens = $<HTMLElement>("#group-lens");
const elGroupParams = $<HTMLElement>("#group-params");
const elGroupIso = $<HTMLElement>("#group-iso");
const elGroupShape = $<HTMLElement>("#group-shape");
const elQualityNote = $<HTMLElement>("#quality-note");
const elFacetsDays = $<HTMLElement>("#facets-days");
const elFacetsCameras = $<HTMLElement>("#facets-cameras");
const elDaysNote = $<HTMLElement>("#days-note");

const elSidebar = $<HTMLElement>("#sidebar");
const elSidebarToggle = $<HTMLButtonElement>("#btn-sidebar");
const elSidebarCount = $<HTMLElement>("#sidebar-filter-count");
const elLensNote = $<HTMLElement>("#lens-note");
const elLensClear = $<HTMLButtonElement>("#btn-lens-clear");
const elLensMore = $<HTMLButtonElement>("#btn-lens-more");

const SIDEBAR_KEY = "sp:sidebar";
const FACET_COLLAPSE_KEY = "sp:facet-collapse";
/** 「导出到原片文件夹」用的子文件夹名，记住上次填的。 */
const EXPORT_FOLDER_KEY = "sp:export-folder";
/** 镜头超过这个数就先收起尾巴，用户点过「显示全部」才摊开。 */
const LENS_PREVIEW = 6;

let sidebarCollapsed = localStorage.getItem(SIDEBAR_KEY) === "1";
let lensExpanded = false;
const collapsedGroups = new Set<string>(loadCollapsedGroups());

const elSearch = $<HTMLInputElement>("#search");const elSearchClear = $<HTMLButtonElement>("#search-clear");
const elSort = $<HTMLSelectElement>("#sort");
const elClear = $<HTMLButtonElement>("#btn-clear");
const elActiveFilters = $<HTMLElement>("#active-filters");
const elActiveCount = $<HTMLElement>("#active-filters-count");
const elActiveList = $<HTMLElement>("#active-filters-list");
const elClearAll = $<HTMLButtonElement>("#btn-clear-all");
const elCount = $<HTMLElement>("#count");
const elGrid = $<HTMLElement>("#grid");
const elProgress = $<HTMLElement>("#progress");
const elProgressFill = $<HTMLElement>("#progress-fill");
const elProgressText = $<HTMLElement>("#progress-text");
const elHint = $<HTMLElement>("#hint");
const elCacheInfo = $<HTMLElement>("#cache-info");
const elCullProgress = $<HTMLElement>("#cull-progress");
const elBulk = $<HTMLElement>("#bulk");
const elBtnBulk = $<HTMLButtonElement>("#btn-bulk");
const elBulkMenu = $<HTMLElement>("#bulk-menu");
const elBanner = $<HTMLElement>("#banner");
const elBannerText = $<HTMLElement>("#banner-text");
const elBannerClose = $<HTMLButtonElement>("#banner-close");

const elCullbar = $<HTMLElement>("#cullbar");
const elCullInfo = $<HTMLElement>("#cullbar-info");
const elBtnKeep = $<HTMLButtonElement>("#btn-keep");
const elBtnReject = $<HTMLButtonElement>("#btn-reject");
const elBtnUnmark = $<HTMLButtonElement>("#btn-unmark");
const elStars = $<HTMLElement>("#cullbar-stars");
const elBtnSelectAll = $<HTMLButtonElement>("#btn-select-all");
const elBtnInvert = $<HTMLButtonElement>("#btn-invert");
const elBtnSelectNone = $<HTMLButtonElement>("#btn-select-none");
const elBtnExport = $<HTMLButtonElement>("#btn-export");

const elLoupe = $<HTMLElement>("#loupe");
const elLoupeImg = $<HTMLImageElement>("#loupe-img");
const elLoupeName = $<HTMLElement>("#loupe-name");
const elLoupeExif = $<HTMLElement>("#loupe-exif");
const elLoupePos = $<HTMLElement>("#loupe-pos");
const elLoupeClose = $<HTMLButtonElement>("#loupe-close");
const elLoupePrev = $<HTMLButtonElement>("#loupe-prev");
const elLoupeNext = $<HTMLButtonElement>("#loupe-next");
const elLoupeKeep = $<HTMLButtonElement>("#loupe-keep");
const elLoupeReject = $<HTMLButtonElement>("#loupe-reject");
const elLoupeUnmark = $<HTMLButtonElement>("#loupe-unmark");
const AF_KEY = "sp:af";

/** 相机记下的对焦框：归一化坐标 0–1，已按 EXIF 方向摆正。 */
interface AfArea {
  x: number;
  y: number;
  w: number;
  h: number;
  mode: string | null;
}

const elLoupeDetailBtn = $<HTMLButtonElement>("#loupe-detail");
const elLoupeAf = $<HTMLElement>("#loupe-af");
const elLoupeAfFit = $<HTMLElement>("#loupe-af-fit");
const elLoupeAfBox = $<HTMLElement>("#loupe-af-box");
const elLoupeAfToggle = $<HTMLButtonElement>("#loupe-af-toggle");

/** 是否显示对焦框。默认关：不是每台相机都往 MakerNote 里写对焦框，
 *  开着却画不出来，比没这个开关更让人以为是 bug。 */
let showAf = localStorage.getItem(AF_KEY) === "1";
/** 当前这张的对焦框，null = 这张没读到（或还没读）。 */
let afArea: AfArea | null = null;
/** 异步回来时对号用：期间翻页 / 关了大图就整包丢掉。 */
let afForId: number | null = null;
const elLoupeDetailPanel = $<HTMLElement>("#loupe-detail-panel");
const elLoupeDetailClose = $<HTMLButtonElement>("#loupe-detail-close");
const elLoupeDetailBody = $<HTMLElement>("#loupe-detail-body");
const elLoupeMark = $<HTMLElement>("#loupe-mark");
const elLoupeStars = $<HTMLElement>("#loupe-stars");
const elLoupeColors = $<HTMLElement>("#loupe-colors");
const elLoupeZoomLabel = $<HTMLButtonElement>("#loupe-zoom-reset");
const elLoupeZoomIn = $<HTMLButtonElement>("#loupe-zoom-in");
const elLoupeZoomOut = $<HTMLButtonElement>("#loupe-zoom-out");
const elLoupeZoomActual = $<HTMLButtonElement>("#loupe-zoom-actual");
const elLoupeHistBtn = $<HTMLButtonElement>("#loupe-histogram");
const elLoupeRotateCw = $<HTMLButtonElement>("#loupe-rotate-cw");
const elLoupeRotateReset = $<HTMLButtonElement>("#loupe-rotate-reset");
const elLoupeHistPanel = $<HTMLElement>("#loupe-hist-panel");
const elLoupeHistClose = $<HTMLButtonElement>("#loupe-hist-close");
// `$` 的约束是 HTMLElement，SVG 元素不在其中；这里单独取一次
const elLoupeHistSvg = document.querySelector<SVGSVGElement>("#loupe-hist-svg")!;
const elLoupeHistNote = $<HTMLElement>("#loupe-hist-note");

const elExportModal = $<HTMLElement>("#export-modal");
const elExportScope = $<HTMLElement>("#export-scope");
const elExportMode = $<HTMLElement>("#export-mode");
const elExportFiles = $<HTMLElement>("#export-files");
const elExportManifestField = $<HTMLElement>("#export-manifest-field");
const elExportManifest = $<HTMLInputElement>("#export-manifest");
const elExportFolderField = $<HTMLElement>("#export-folder-field");
const elExportFolder = $<HTMLInputElement>("#export-folder");
const elExportTemplate = $<HTMLInputElement>("#export-template");
const elExportCancel = $<HTMLButtonElement>("#export-cancel");
const elExportConfirm = $<HTMLButtonElement>("#export-confirm");
const elExportReveal = $<HTMLButtonElement>("#export-reveal");
const elExportProgress = $<HTMLElement>("#export-progress");
const elExportFill = $<HTMLElement>("#export-fill");
const elExportProgressText = $<HTMLElement>("#export-progress-text");

// ── 文件夹范围选择与分组 ───────────────────────────────────────────────
const elBtnClearLib = $<HTMLButtonElement>("#btn-clear-lib");
const elBtnUndo = $<HTMLButtonElement>("#btn-undo");
const elBtnRedo = $<HTMLButtonElement>("#btn-redo");
const elScopeModal = $<HTMLElement>("#scope-modal");
const elScopeRoot = $<HTMLElement>("#scope-root");
const elScopeList = $<HTMLElement>("#scope-list");
const elScopeAll = $<HTMLButtonElement>("#scope-all");
const elScopeNone = $<HTMLButtonElement>("#scope-none");
const elScopeOk = $<HTMLButtonElement>("#scope-ok");
const elScopeCancel = $<HTMLButtonElement>("#scope-cancel");
const elExportResult = $<HTMLElement>("#export-result");
const elNoteKeep = $<HTMLElement>("#note-keep");
const elNoteReject = $<HTMLElement>("#note-reject");
const elNoteMarked = $<HTMLElement>("#note-marked");
const elNoteAll = $<HTMLElement>("#note-all");
const elNoteSelected = $<HTMLElement>("#note-selected");
const elChoiceSelected = $<HTMLElement>("#choice-selected");
const elNoteThumbs = $<HTMLElement>("#note-thumbs");

const elCacheModal = $<HTMLElement>("#cache-modal");
const elCacheThumbs = $<HTMLElement>("#cache-size-thumbs");
const elCacheDb = $<HTMLElement>("#cache-size-db");
const elCacheDecisions = $<HTMLElement>("#cache-size-decisions");
const elCacheDir = $<HTMLElement>("#cache-dir");
const elCacheScope = $<HTMLElement>("#cache-scope");
const elCacheCancel = $<HTMLButtonElement>("#cache-cancel");
const elCacheClear = $<HTMLButtonElement>("#cache-clear");

const elBtnSimilar = $<HTMLButtonElement>("#btn-similar");
const elSimilarModal = $<HTMLElement>("#similar-modal");
const elSimilarList = $<HTMLElement>("#similar-list");
const elSimilarGap = $<HTMLElement>("#similar-gap");
const elSimilarClose = $<HTMLButtonElement>("#similar-close");
const elSimilarEmpty = $<HTMLElement>("#similar-empty");
const elSimilarNote = $<HTMLElement>("#similar-note");

const elCompareModal = $<HTMLElement>("#compare-modal");
const elCompareGrid = $<HTMLElement>("#compare-grid");
const elCompareDone = $<HTMLButtonElement>("#compare-done");
const elCompareStatus = $<HTMLElement>("#compare-status");
const elCompareClear = $<HTMLButtonElement>("#compare-clear");

// ---------------------------------------------------------------------------
// 状态
// ---------------------------------------------------------------------------

const ROOT_KEY = "sp:root";
const THEME_KEY = "sp:theme";
const GROUP_KEY = "sp:group";

const PAGE_SIZE = 120;

let rootPath: string | null = null;
let scanning = false;
/** 画面分析（清晰度 / 曝光）的后台任务，同一时刻只跑一个。 */
let analyzing = false;
/** 最近一次拉到的分面数据。分析完要报「多少张糊了」，从这里读现成的，不再多问一次。 */
let lastFacets: LibraryFacets | null = null;

/** 上次扫描时勾选的文件夹范围；重新扫描沿用同一范围，不必每次重选。 */
let lastScopeDirs: string[] | null = null;

/** 分组依据。左侧筛选栏的每一维都能当分组，再加上「所在文件夹」。
 *  值与 index.html 里 #group-mode 的 option value 一一对应。
 *  本应用主区恒为分组视图，这里只存分组依据（不再有「不分组」这一档）。 */
type GroupMode =
  | "folder"
  | "decision"
  | "stars"
  | "pairState"
  | "day"
  | "camera"
  | "quality"
  | "lens"
  | "focal"
  | "iso"
  | "shape";

const GROUP_MODES: GroupMode[] = [
  "folder",
  "decision",
  "stars",
  "pairState",
  "day",
  "camera",
  "quality",
  "lens",
  "focal",
  "iso",
  "shape",
];

/** 从 localStorage 读分组依据，兼容旧版（0/1 开关和含「none」的版本）。 */
function loadGroupMode(): GroupMode {
  const v = localStorage.getItem(GROUP_KEY);
  if (v === "1") return "folder";
  if (GROUP_MODES.includes(v as GroupMode)) return v as GroupMode;
  return "folder";
}

let groupMode: GroupMode = loadGroupMode();
/** 分组模式下，组 key → 该组 DOM 与计数。 */
let groupMap: Map<string, { el: HTMLElement; body: HTMLElement; count: number }> | null = null;

let items: PairCard[] = [];
let total = 0;
let noMore = false;
let loadingPage = false;

// ---- 撤销栈 ----
//
// 记的是「改动之前是什么样」，不是「做了什么操作」——回退就是把旧值写回去，
// 这样批量标记、连拍一次性淘汰这种改了一堆的也能一步退回来。
// decision / stars 为 null 表示这一项当时没动过，撤销时也别碰它。
interface UndoItem {
  id: number;
  decision: Decision | null;
  stars: number | null;
  /** 色标。null＝这一项当时没动过，撤销时别碰它。空串是有意义的取值（清掉了）。 */
  color: string | null;
}
interface UndoEntry {
  label: string;
  before: UndoItem[];
  /** 这些项在操作完成后的值。连拍弹窗里的成员常常没进 itemById，
   *  只靠 itemById 取「现在长什么样」会拿到 null，重做就成了空操作。 */
  after?: UndoItem[];
}
/** 最多记这么多步。再早的操作用户也不会想退回去，留着只是占内存。 */
const UNDO_LIMIT = 50;
const undoStack: UndoEntry[] = [];
/** 重做栈。存的也是「改动之前是什么样」——撤销时被改掉的那些当前值，
 *  重做就是把它再写回去。有了新操作就整个清空（标准语义：分叉了就不再往前）。 */
const redoStack: UndoEntry[] = [];

/** 每次筛选条件变化就自增，用来丢弃过期请求的结果（防止旧页码插到新列表里）。 */
let renderToken = 0;

const filter: FilterState = {
  pairState: new Set(),
  cameraSerial: new Set(),
  day: new Set(),
  decision: new Set(),
  stars: new Set(),
  color: new Set(),
  quality: new Set(),
  lens: new Set(),
  focal: new Set(),
  iso: new Set(),
  shape: new Set(),
  search: "",
  sort: "takenDesc",
};

/** 月份展开/折叠是用户明确选择过的，跨重新渲染要保住。 */
const monthChoice = new Map<string, boolean>();

/**
 * 选中的照片（photos.id）。用 Set 是因为「选中」的判定在每个键盘事件里
 * 都要发生，数组的 includes 在几千张时会开始拖手感。
 *
 * 选中和标记是两件事，刻意分开：选中说的是「我接下来要动的范围」，
 * 标记说的是「我对这张照片的决定」。混成一个字段就没法表达
 * 「把这一批全部标成保留」——那时候你既想保留它们，又想让它们继续被选中。
 */
const selection = new Set<number>();

/** 按 id 找卡片数据。标记时要就地改数据再重画，不能重新发一次查询。 */
const itemById = new Map<number, PairCard>();

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------

const baseName = (p: string) => p.split(/[\\/]/).pop() ?? p;

const stem = (p: string) => {
  const b = baseName(p);
  const i = b.lastIndexOf(".");
  return i > 0 ? b.slice(0, i) : b;
};

const pad2 = (n: number) => String(n).padStart(2, "0");

function fmtExposure(c: PairCard): string {
  const parts: string[] = [];
  if (c.focalLen) parts.push(`${Math.round(c.focalLen)}mm`);
  if (c.aperture) parts.push(`f/${c.aperture.toFixed(1)}`);
  if (c.shutter) parts.push(c.shutter);
  if (c.iso) parts.push(`ISO ${c.iso}`);
  return parts.join(" · ");
}

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(0)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function setHint(text: string, tone: "ok" | "warn" | "error" = "ok") {
  elHint.textContent = text;
  elHint.classList.toggle("is-warn", tone === "warn");
  elHint.classList.toggle("is-error", tone === "error");
}

const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

/** `2026-09-16` → `{ text: "09-16", weekday: "周三" }`（跨年时才带年份）。 */
function dayParts(key: string): { text: string; weekday: string } {
  const [y, m, d] = key.split("-").map(Number);
  if (!y || !m || !d) return { text: key, weekday: "" };
  const weekday = WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()] ?? "";
  const thisYear = new Date().getFullYear();
  const text = y === thisYear ? `${pad2(m)}-${pad2(d)}` : `${y}-${pad2(m)}-${pad2(d)}`;
  return { text, weekday };
}

function monthLabel(ym: string): string {
  const [y, m] = ym.split("-").map(Number);
  if (!y || !m) return "无日期";
  const thisYear = new Date().getFullYear();
  return y === thisYear ? `${m} 月` : `${y} 年 ${m} 月`;
}

// ---------------------------------------------------------------------------
// 主题
// ---------------------------------------------------------------------------

function applyTheme(theme: string) {
  document.documentElement.dataset.theme = theme === "light" ? "light" : "dark";
}

function savedTheme(): string {
  const stored = localStorage.getItem(THEME_KEY);
  if (stored === "light" || stored === "dark") return stored;
  // 摄影工具默认深色：照片在黑底上更准，眼睛也更省力
  return "dark";
}

elTheme.addEventListener("click", () => {
  const next = document.documentElement.dataset.theme === "light" ? "dark" : "light";
  applyTheme(next);
  localStorage.setItem(THEME_KEY, next);
});

elBannerClose.addEventListener("click", () => {
  elBanner.hidden = true;
});

/** 启动异常（比如数据库打不开）时，用一条醒目的横幅说清楚，而不是静默失败。 */
async function showStartupError() {
  try {
    const msg = await invoke<string | null>("startup_status");
    if (!msg) return;
    elBannerText.textContent = msg;
    elBanner.hidden = false;
    setHint("数据库不可用，本次运行不会保存任何索引。", "error");
  } catch {
    /* 拿不到就算了，不影响主流程 */
  }
}

// ---------------------------------------------------------------------------
// 缩略图：4 路并发 + LRU
//
// 两个约束决定了这里的写法：
// 1. 一次几千张，绝不能一上来就全要 —— 只有进入视口的卡片才发请求。
// 2. 每张缩略图都要把原图解码一次（NEF 的预览往往是几千万像素），
//    并发太高内存会炸，所以排一个 4 路的队。
// ---------------------------------------------------------------------------

const MAX_CONCURRENT = 4;
/** 网格缩略图的缓存上限。512px 的 JPEG 约 30KB，900 张 ≈ 27MB。 */
const GRID_CACHE_MAX = 900;
/** 大图缓存单独一份、上限很低：1600px 一张就 170KB 上下，不能按网格的规模留。 */
const LOUPE_CACHE_MAX = 40;
/** 放大到 100% 用的高清档，一张几 MB，只留最近看过的两三张。 */
const PREVIEW_CACHE_MAX = 3;

const gridCache = new Map<number, ThumbPayload>();
const loupeCache = new Map<number, ThumbPayload>();
const previewCache = new Map<number, ThumbPayload>();
const pending = new Map<string, Promise<ThumbPayload>>();
let running = 0;
const queue: Array<() => void> = [];

function pump() {
  while (running < MAX_CONCURRENT && queue.length > 0) {
    const job = queue.shift()!;
    running += 1;
    job();
  }
}

/** 插入即「最新使用」，从而让 Map 的插入顺序天然成为 LRU 顺序。 */
function bump(cache: Map<number, ThumbPayload>, t: ThumbPayload) {
  cache.delete(t.id);
  cache.set(t.id, t);
}

function store(cache: Map<number, ThumbPayload>, max: number, t: ThumbPayload) {
  bump(cache, t);
  while (cache.size > max) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

/** 缩略图档位。4096 只在放大到 100% 时按需请求，常规浏览不会碰。 */
type ThumbSize = 512 | 1600 | 4096;

/** 方向变了就把这张图的三档内存缓存都丢掉，强制重新向后端取旋转后的像素。 */
function dropThumbCaches(id: number) {
  gridCache.delete(id);
  loupeCache.delete(id);
  previewCache.delete(id);
}

/** 同一个 id + 尺寸只会真正请求一次；重复请求复用同一个 Promise。 */
function loadThumb(id: number, size: ThumbSize): Promise<ThumbPayload> {
  const cache = size === 4096 ? previewCache : size === 1600 ? loupeCache : gridCache;
  const hit = cache.get(id);
  if (hit) {
    bump(cache, hit);
    return Promise.resolve(hit);
  }

  const key = `${id}:${size}`;
  const inflight = pending.get(key);
  if (inflight) return inflight;

  const p = new Promise<ThumbPayload>((resolve, reject) => {
    queue.push(() => {
      invoke<ThumbPayload>("photo_thumbnail", { id, size })
        .then((r) => {
          // 后端可能按「顺带把 micro 也建了」的口径返回更大的尺寸，按实际尺寸归档
          if (r.size >= 4096) store(previewCache, PREVIEW_CACHE_MAX, r);
          else if (r.size >= 1600) store(loupeCache, LOUPE_CACHE_MAX, r);
          else store(gridCache, GRID_CACHE_MAX, r);
          resolve(r);
        })
        .catch(reject)
        .finally(() => {
          pending.delete(key);
          running -= 1;
          pump();
        });
    });
    pump();
  });

  pending.set(key, p);
  return p;
}

// ---------------------------------------------------------------------------
// 卡片
// ---------------------------------------------------------------------------

// ---- 画面质量 ----
//
// 阈值只在后端 analyze.rs 定义一次，启动时通过 quality_config 取回来。
// 以前两边各硬编码一份，改后端忘了改前端，就会出现「侧栏说 15 张、筛出来 12 张」。
// 下面的对象留的只是「后端还没回话」那几十毫秒的兜底值，别在别处再写一份常量。
interface QualityConfig {
  blurThreshold: number;
  overexposedThreshold: number;
  underexposedThreshold: number;
  version: number;
}
const qualityCfg: QualityConfig = {
  blurThreshold: 25,
  overexposedThreshold: 0.05,
  underexposedThreshold: 0.25,
  version: 2,
};

async function loadQualityConfig() {
  try {
    Object.assign(qualityCfg, await invoke<QualityConfig>("quality_config"));
  } catch {
    /* 拿不到就沿用兜底值，界面不该因此崩掉 */
  }
}

/**
 * 这张照片有没有机器「怀疑」的硬伤。
 * 一律写「疑似」：清晰度按最清晰区域算、曝光只看溢出占比，都是初筛，
 * 浅景深和雪景仍可能误判，最终判断交给眼睛（以及大图里的直方图）。
 *
 * 文案是「疑似 + 两字」：和侧栏分面、分析完成提示、详情面板用同一套词，
 * 卡片、侧栏、提示三处说同一件事，不能各叫各的。
 */
function qualityIssue(c: PairCard): string | null {
  if (is(c.sharpness) && (c.sharpness as number) < qualityCfg.blurThreshold) return "疑似跑焦";
  if (is(c.overexposed) && (c.overexposed as number) >= qualityCfg.overexposedThreshold)
    return "疑似过曝";
  if (is(c.underexposed) && (c.underexposed as number) >= qualityCfg.underexposedThreshold)
    return "疑似欠曝";
  return null;
}

/** 徽标的悬停说明：把具体数值摆出来，阈值准不准一眼能判断。 */
function qualityDetail(c: PairCard): string {
  const bits: string[] = [];
  if (is(c.sharpness))
    bits.push(`清晰度 ${Math.round(c.sharpness as number)}（低于 ${qualityCfg.blurThreshold} 判疑似跑焦）`);
  if (is(c.overexposed)) bits.push(`高光溢出 ${((c.overexposed as number) * 100).toFixed(1)}%`);
  if (is(c.underexposed)) bits.push(`暗部死黑 ${((c.underexposed as number) * 100).toFixed(1)}%`);
  bits.push("机器初筛 · 以肉眼和直方图为准");
  return bits.join(" · ");
}

/** 分析值可能是 null（还没分析过），收窄一下类型让后面好写。 */
function is(v: number | null | undefined): boolean {
  return v !== null && v !== undefined;
}

function cardEl(c: PairCard): HTMLElement {
  const card = document.createElement("article");
  card.className = "card";
  card.dataset.id = String(c.id);
  card.dataset.state = "idle";
  card.tabIndex = 0;
  card.title = c.path;

  const ph = document.createElement("span");
  ph.className = "shot-placeholder";

  const img = document.createElement("img");
  img.className = "shot-img";
  img.alt = stem(c.path);
  img.decoding = "async";
  img.hidden = true;

  // 左上角的保留/淘汰圆勾。内容与显隐都由 paintCard 决定——
  // 标记是会在原地反复变化的状态，不适合在建 DOM 时一次定死。
  const mark = document.createElement("span");
  mark.className = "card-mark";

  // 色标条。贴在最左边竖着一条，不和星级抢地方——
  // 两个维度同时看时才有用，叠在一起就分不清了。
  const stripe = document.createElement("span");
  stripe.className = "card-color";
  stripe.hidden = true;

  const overlay = document.createElement("div");
  overlay.className = "card-overlay";

  // 一步打星：hover 时浮出 5 颗可点的星，点一下就写库，不用先点开大图。
  // 按钮不带独立 listener，统一由 elGrid 的 click 委托处理。
  const rate = document.createElement("div");
  rate.className = "card-rate";
  rate.setAttribute("aria-label", "直接打星");
  for (let n = 1; n <= 5; n += 1) {
    const b = document.createElement("button");
    b.type = "button";
    b.dataset.rate = String(n);
    b.textContent = "★";
    b.title = `${n} 星`;
    rate.appendChild(b);
  }
  const rateClear = document.createElement("button");
  rateClear.type = "button";
  rateClear.dataset.rate = "0";
  rateClear.className = "card-rate-clear";
  rateClear.textContent = "0";
  rateClear.title = "清除星级";
  rate.appendChild(rateClear);

  const foot = document.createElement("div");
  foot.className = "card-foot";

  const name = document.createElement("div");
  name.className = "card-name";
  name.textContent = stem(c.path);
  foot.appendChild(name);

  if (c.takenAtText) {
    const time = document.createElement("span");
    time.className = "card-time";
    time.textContent = c.takenAtText.slice(11);
    foot.appendChild(time);
  }

  const stars = document.createElement("span");
  stars.className = "card-stars";
  foot.appendChild(stars);

  const sub = document.createElement("div");
  sub.className = "card-sub";
  const bits = [fmtExposure(c)].filter(Boolean);
  if (bits.length > 0) {
    const span = document.createElement("span");
    span.textContent = bits.join(" · ");
    sub.appendChild(span);
  }
  overlay.append(rate, foot, sub);

  card.append(ph, img, mark, stripe, overlay);

  // 徽标只给「配对不完整」的照片——正常照片不该被任何标签打扰
  const broken = BROKEN_LABEL[c.pairState];
  if (broken) {
    const badge = document.createElement("span");
    badge.className = "card-badge";
    badge.textContent = broken;
    card.appendChild(badge);
  }

  // 分析出问题才标。阈值与后端保持一致，别各改各的。
  const issue = qualityIssue(c);
  if (issue) {
    const badge = document.createElement("span");
    badge.className = "card-badge card-badge--quality";
    badge.textContent = issue;
    badge.title = qualityDetail(c);
    card.appendChild(badge);
  }

  paintCard(card, c);
  return card;
}

/**
 * 把一张卡片的选片状态刷到 DOM 上。
 *
 * 标记之后只调这个，不重新渲染卡片：重新渲染会丢掉已经解码好的缩略图，
 * 每次按 P 都要等图重新出来一遍，手感就废了。
 */
function paintCard(card: HTMLElement, c: PairCard) {
  card.dataset.decision = c.decision;
  card.dataset.sel = selection.has(c.id) ? "1" : "0";

  const mark = card.querySelector<HTMLElement>(".card-mark");
  if (mark) {
    mark.textContent = c.decision === "keep" ? "✓" : c.decision === "reject" ? "✕" : "";
  }

  const stars = card.querySelector<HTMLElement>(".card-stars");
  if (stars) {
    stars.textContent = c.stars > 0 ? "★".repeat(c.stars) : "";
  }

  card.querySelectorAll<HTMLButtonElement>(".card-rate button[data-rate]").forEach((b) => {
    const n = Number(b.dataset.rate);
    b.classList.toggle("is-active", n > 0 && n <= c.stars);
  });

  const stripe = card.querySelector<HTMLElement>(".card-color");
  if (stripe) {
    stripe.hidden = c.color === "";
    stripe.dataset.color = c.color;
    refreshStripeTitle(stripe);
  }
}

async function hydrate(card: HTMLElement) {
  const id = Number(card.dataset.id);
  if (!id) return;
  if (card.dataset.state === "loading" || card.dataset.state === "ready") return;

  const img = card.querySelector<HTMLImageElement>(".shot-img");
  const ph = card.querySelector<HTMLElement>(".shot-placeholder");
  if (!img || !ph) return;

  // 每趟取图领一个号。滚远时 unloadThumb 会把它作废，迟到的旧响应
  // 就不会把刚释放掉的位图又挂回来（也不会盖掉新一轮的结果）。
  const epoch = String(Number(card.dataset.epoch ?? "0") + 1);
  card.dataset.epoch = epoch;
  card.dataset.state = "loading";
  try {
    const t = await loadThumb(id, gridThumbSize());
    // 期间可能被滚远了（状态被改回 idle），那就不要白占内存
    if (card.dataset.state !== "loading" || card.dataset.epoch !== epoch) return;
    img.src = t.dataUrl;
    img.hidden = false;
    ph.hidden = true;
    ph.classList.remove("shot-placeholder--error");
    ph.onclick = null;
    if (t.sourceWidth) {
      img.title = `${t.sourceWidth}×${t.sourceHeight} 像素 · 来源：${
        ROUTE_LABEL[t.route] ?? t.route
      }`;
    }
    card.dataset.state = "ready";
  } catch (e) {
    if (card.dataset.state !== "loading" || card.dataset.epoch !== epoch) return;
    card.dataset.state = "error";
    ph.hidden = false;
    ph.classList.add("shot-placeholder--error");
    ph.textContent = "预览提取失败 · 点此重试";
    // 原因放在 title 里（悬停可见）；一次偶发失败不该让这张图永远空着，
    // 而滚出去再滚回来也未必会重新触发取图，所以给一个明确的重试入口。
    ph.title = `${String(e)}\n\n点击重新提取预览`;
    ph.onclick = (ev) => {
      ev.stopPropagation();
      ph.onclick = null;
      card.dataset.state = "idle";
      void hydrate(card);
    };
  }
}

/** 把已经解码好的位图还给系统（数据 URL 仍留在 JS 缓存里，回来时秒恢复）。
 *  关键是**重新交给 nearObserver 盯着**：进视口时我们 unobserve 了一次，
 *  如果卸载时不补回来，滚出去 2400px 再滚回，这张就永远是占位图了。
 *  此刻卡片在 near 的 800px 范围之外，observe 不会立刻又触发一轮取图。 */
function unloadThumb(card: HTMLElement) {
  const state = card.dataset.state;
  // loading 也要处理：取图途中被滚远，等响应回来时不能白占内存
  if (state !== "ready" && state !== "loading") return;
  const img = card.querySelector<HTMLImageElement>(".shot-img");
  const ph = card.querySelector<HTMLElement>(".shot-placeholder");
  if (!img || !ph) return;
  img.removeAttribute("src");
  img.hidden = true;
  ph.hidden = false;
  ph.classList.remove("shot-placeholder--error");
  card.dataset.state = "idle";
  // 作废旧请求，避免它的 await 回来后把图又挂上
  card.dataset.epoch = String(Number(card.dataset.epoch ?? "0") + 1);
  nearObserver.observe(card);
}

// 近处：进入视口就取图（提前一屏，滚动时不会看到空白）
const nearObserver = new IntersectionObserver(
  (entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      nearObserver.unobserve(entry.target);
      void hydrate(entry.target as HTMLElement);
    }
  },
  { root: elGrid, rootMargin: "800px 0px" }
);

// 远处：离得足够远的卡片释放位图。三千张 DOM 里若每张都挂着 512px 位图，
// 光解码后的像素就是好几个 GB。
const farObserver = new IntersectionObserver(
  (entries) => {
    for (const entry of entries) {
      if (entry.isIntersecting) continue;
      unloadThumb(entry.target as HTMLElement);
    }
  },
  { root: elGrid, rootMargin: "2400px 0px" }
);

// ---------------------------------------------------------------------------
// 网格渲染与分页
// ---------------------------------------------------------------------------

function observeCard(card: HTMLElement) {
  nearObserver.observe(card);
  farObserver.observe(card);
}

/**
 * 当前视图的目录范围。
 *
 * 换文件夹时旧文件夹的照片**故意留在库里**不删（标记是按 pair_key 存的，留着
 * 回头再选同一个文件夹时标记会自己回来），所以每次查询都得带上范围，否则换完
 * 文件夹会看到上一个文件夹的照片还挂在网格里。
 *
 * 勾过子目录就用勾选结果，没勾过就是整个选中的文件夹；「清空」之后没有文件夹，
 * 返回 null —— 那种情况视图本来就该是空的（见 loadMore）。
 */
function currentRoots(): string[] | null {
  if (lastScopeDirs && lastScopeDirs.length > 0) return lastScopeDirs;
  return rootPath ? [rootPath] : null;
}

function currentFilterPayload() {
  // 后端 PairFilter 的复数数组字段：同一维 OR、跨维 AND。空数组＝不筛这一维。
  return {
    pairStates: [...filter.pairState],
    cameraSerials: [...filter.cameraSerial],
    days: [...filter.day],
    decisions: [...filter.decision],
    starsIn: [...filter.stars].map(Number),
    colors: [...filter.color],
    qualities: [...filter.quality],
    lenses: [...filter.lens],
    focals: [...filter.focal],
    isos: [...filter.iso],
    shapes: [...filter.shape],
    search: filter.search,
    sort: filter.sort,
    roots: currentRoots(),
  };
}

/** 有没有任何一个筛选条件在生效。决定「清除筛选」按钮显不显示。 */
function isFiltered(): boolean {
  return activeChips().length > 0;
}

/**
 * 当前筛选里有没有依赖「选片状态」的条件。
 *
 * 有依赖时，标记会让照片从当前视图里消失（这正是「只看未标记」时想要的效果——
 * 一屏一屏地清空）。没有依赖时就不动它，免得照片毫无理由地跳走。
 */
function filterTracksMarks(): boolean {
  return filter.decision.size > 0 || filter.stars.size > 0 || filter.color.size > 0;
}

/**
 * 重新铺一遍网格。
 *
 * keepView 用于「扫描进行中的渐进刷新」：那种刷新一秒来好几次，如果每次都把滚动
 * 位置弹回顶部、把选中清掉，用户等于一边扫一边被抢走鼠标，渐进显示就没意义了。
 * 所以这个模式下先把滚动位置和选中项记下来，铺完再原样放回去。
 */
async function reload(opts?: { keepView?: boolean }) {
  renderToken += 1;
  const token = renderToken;

  const keepView = opts?.keepView === true;
  const keepScroll = keepView ? elGrid.scrollTop : 0;
  const keepSelection = keepView ? Array.from(selection) : null;

  items = [];
  total = 0;
  noMore = false;
  itemById.clear();
  selection.clear();
  nearObserver.disconnect();
  farObserver.disconnect();
  elGrid.innerHTML = "";
  const grouped = true;
  elGrid.classList.toggle("is-grouped", grouped);
  groupMap = new Map();
  elGrid.scrollTop = 0;
  updateCount();
  updateCullInfo();

  await loadMore(token);

  // 期间又发起了一次刷新（或页面被清掉）就别再动手了，交给后发起的那次收尾
  if (token !== renderToken) return;

  if (!keepView) return;

  if (keepSelection && keepSelection.length > 0) {
    for (const id of keepSelection) {
      if (itemById.has(id)) selection.add(id);
    }
    // 选中态是画在卡片上的，卡片重建过，得照着新的 selection 再刷一遍
    for (const card of elGrid.querySelectorAll<HTMLElement>(".card[data-id]")) {
      const id = Number(card.dataset.id);
      card.dataset.sel = selection.has(id) ? "1" : "0";
    }
  }
  elGrid.scrollTop = keepScroll;
  updateCount();
  updateCullInfo();
}

/** 正在等分页落地的人。大图翻页越过 items 末尾时，要等这一页真的 push 进来才能继续。 */
const pageWaiters: Array<() => void> = [];

function waitForPage(): Promise<void> {
  return new Promise((resolve) => pageWaiters.push(resolve));
}

function pageSettled() {
  while (pageWaiters.length) pageWaiters.shift()?.();
}

async function loadMore(token: number) {
  if (loadingPage || noMore || token !== renderToken) return;
  loadingPage = true;
  // 下面的「首屏没填满继续取」是递归的：那一跳自己还会置 loadingPage 并更新计数，
  // 外层不能在它还没跑完时就把标志清掉，否则会放进第二个并发请求。
  let recursing = false;

  // 没选文件夹时视图就是空的：库里可能还留着上次文件夹的照片（标记要留着复用），
  // 不带范围去查会把它们全捞出来，看起来就像「清空」没生效。
  if (!rootPath) {
    total = 0;
    noMore = true;
    updateCount();
    renderEmpty();
    loadingPage = false;
    pageSettled();
    return;
  }

  try {
    const page = await invoke<PairPage>("list_pairs", {
      filter: currentFilterPayload(),
      limit: PAGE_SIZE,
      offset: items.length,
    });
    if (token !== renderToken) return;

    total = page.total;

    if (page.items.length === 0) {
      noMore = true;
    } else {
      items.push(...page.items);
      appendCards(page.items);
    }
    if (items.length >= total) noMore = true;

    updateCount();
    if (items.length === 0) renderEmpty();

    // 首屏没填满时继续取，直到出现滚动条或取完
    if (!noMore && elGrid.scrollHeight <= elGrid.clientHeight + 200) {
      // 递归这一跳自己会置 loadingPage 并在 finally 里收尾；外层此时不能清标志，
      // 否则等页的人会误以为已经落地、拿着旧的 items.length 再判一次越界。
      recursing = true;
      loadingPage = false;
      return loadMore(token);
    }
  } catch (e) {
    setHint(`读取图库失败：${String(e)}`, "error");
    noMore = true;
  } finally {
    // 递归补页由内层收尾；外层提前清标志会让正在等页的人拿到半截状态。
    if (!recursing) {
      loadingPage = false;
      // 上面有几条提前 return 的路（换视图 / 读失败）没走到 updateCount，
      // 不在这里补一次，计数那条就会一直挂着「读取中…」
      updateCount();
      pageSettled();
    }
  }
}

function appendCards(list: PairCard[]) {
  appendGrouped(list);
}

/** 照片所在目录（父文件夹的绝对路径）。分组时一组对应一个这样的路径。 */
function dirOf(path: string): string {
  const i = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return i < 0 ? "" : path.slice(0, i);
}

/** 路径最后一段（文件名或目录名）。 */
function baseOf(path: string): string {
  const i = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return i < 0 ? path : path.slice(i + 1);
}

/** 文件夹分组的组名：显示**相对当前所选根目录**的路径，子文件夹自带母文件夹
 *  （如「外拍/精修」），不同深处的同名子目录不会混在一起；根目录自己那一层
 *  没有可显示的相对路径，就标「(根目录)」。拿不到相对关系时退回目录名。 */
function folderGroupLabel(dir: string): string {
  if (!dir) return "(根目录)";
  const root = rootPath?.replace(/[\\/]+$/, "");
  if (root) {
    if (dir === root) return "(根目录)";
    const sep = dir.startsWith(root + "/") ? "/" : dir.startsWith(root + "\\") ? "\\" : null;
    if (sep) return dir.slice(root.length + 1).replace(/\\/g, "/");
  }
  return baseOf(dir) || dir;
}

/** 分组模式下，拿到或创建一个分组容器（标题 + 卡片网格）。
 *  key 是稳定标识（同组必同 key），label 是标题文字，title 是悬停提示（可省）。 */
function ensureGroup(key: string, label: string, title?: string): { el: HTMLElement; body: HTMLElement; count: number } {
  let g = groupMap!.get(key);
  if (g) return g;
  const el = document.createElement("section");
  el.className = "group";
  const head = document.createElement("div");
  head.className = "group-head";
  // 组名能点也能用键盘折：原来是个纯 div，键盘用户完全够不着
  head.setAttribute("role", "button");
  head.tabIndex = 0;
  head.setAttribute("aria-expanded", "true");
  const caret = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  caret.setAttribute("viewBox", "0 0 16 16");
  caret.setAttribute("class", "group-caret");
  caret.innerHTML =
    '<path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>';
  const name = document.createElement("span");
  name.className = "group-name";
  name.textContent = label;
  name.title = title ?? label;
  const count = document.createElement("span");
  count.className = "group-count";
  count.textContent = "0";
  head.append(caret, name, count);
  const body = document.createElement("div");
  body.className = "group-grid";
  const toggleGroup = () => {
    const collapsed = el.classList.toggle("is-collapsed");
    head.setAttribute("aria-expanded", String(!collapsed));
  };
  head.addEventListener("click", toggleGroup);
  head.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      toggleGroup();
    }
  });
  el.append(head, body);
  elGrid.appendChild(el);
  g = { el, body, count: 0 };
  groupMap!.set(key, g);
  return g;
}

// ── 分组依据：一张照片 → 哪一组 ──────────────────────────────────────────
//
// 档位划分要和侧栏筛选（后端 bucket_facets）保持一致：
// 焦段 24/70/200、ISO 400/1600/6400，都是「下界含、上界不含」。
// 两处分叉的话，用户会遇到「按这个分了组、按同一条件却筛不全」的怪事。

const FOCAL_BUCKETS: Array<{ lo: number; hi: number; key: string; label: string }> = [
  { lo: 0, hi: 24, key: "wide", label: "24 以下" },
  { lo: 24, hi: 70, key: "normal", label: "24–70" },
  { lo: 70, hi: 200, key: "tele", label: "70–200" },
  { lo: 200, hi: Infinity, key: "super", label: "200 以上" },
];

/** 画幅方向显示名。与后端 lib.rs 的 SHAPE_KEYS 一一对应，分组标题用。 */
const SHAPE_LABEL: Record<string, string> = {
  landscape: "横图",
  portrait: "竖图",
  square: "方图",
  unknown: "尺寸未知",
};

const ISO_BUCKETS: Array<{ lo: number; hi: number; key: string; label: string }> = [
  { lo: 0, hi: 400, key: "low", label: "400 以下" },
  { lo: 400, hi: 1600, key: "mid", label: "400–1600" },
  { lo: 1600, hi: 6400, key: "high", label: "1600–6400" },
  { lo: 6400, hi: Infinity, key: "veryHigh", label: "6400 以上" },
];

function bucketOf(v: number | null, buckets: typeof FOCAL_BUCKETS): { key: string; label: string } | null {
  if (v === null || !Number.isFinite(v)) return null;
  return buckets.find((b) => v >= b.lo && v < b.hi) ?? null;
}

/** 画面质量归档：优先级 跑焦 > 过曝 > 欠曝 > 正常；还没分析过的归「未分析」。 */
function qualityOf(c: PairCard): { key: string; label: string } {
  if (c.sharpness === null && c.overexposed === null && c.underexposed === null) {
    return { key: "pending", label: "未分析" };
  }
  if (c.sharpness !== null && c.sharpness < qualityCfg.blurThreshold)
    return { key: "blur", label: "疑似跑焦" };
  if (c.overexposed !== null && c.overexposed >= qualityCfg.overexposedThreshold)
    return { key: "over", label: "疑似过曝" };
  if (c.underexposed !== null && c.underexposed >= qualityCfg.underexposedThreshold)
    return { key: "under", label: "疑似欠曝" };
  return { key: "ok", label: "正常" };
}

/** 按分组依据算出一张照片的组。 */
function groupKeyOf(c: PairCard, mode: GroupMode): { key: string; label: string; title?: string } {
  switch (mode) {
    case "folder": {
      const dir = dirOf(c.path);
      return { key: dir || "(根目录)", label: folderGroupLabel(dir), title: dir };
    }
    case "decision":
      return { key: c.decision, label: DECISION_LABEL[c.decision] };
    case "stars":
      return c.stars > 0 ? { key: String(c.stars), label: `${c.stars} 星` } : { key: "0", label: "未评分" };
    case "pairState":
      return c.pairState === "both"
        ? { key: "both", label: "NEF + JPG" }
        : c.pairState === "rawOnly"
          ? { key: "rawOnly", label: "仅 NEF" }
          : { key: "jpgOnly", label: "仅 JPG" };
    case "day":
      return c.dayKey ? { key: c.dayKey, label: c.dayKey } : { key: "?", label: "未知日期" };
    case "camera":
      return c.cameraModel ? { key: c.cameraModel, label: c.cameraModel } : { key: "?", label: "未知机身" };
    case "quality":
      return qualityOf(c);
    case "lens":
      return c.lens ? { key: c.lens, label: c.lens } : { key: "?", label: "未知镜头" };
    case "focal": {
      const b = bucketOf(c.focalLen, FOCAL_BUCKETS);
      return b ? { key: b.key, label: b.label } : { key: "?", label: "未知焦段" };
    }
    case "iso": {
      const b = bucketOf(c.iso, ISO_BUCKETS);
      return b ? { key: b.key, label: b.label } : { key: "?", label: "未知 ISO" };
    }
    case "shape":
      return { key: c.shape, label: SHAPE_LABEL[c.shape] ?? "未知画幅" };
  }
}

function appendGrouped(list: PairCard[]) {
  for (const c of list) {
    itemById.set(c.id, c);
    const g0 = groupKeyOf(c, groupMode) ?? { key: "?", label: "未分组" };
    const g = ensureGroup(g0.key, g0.label, g0.title);
    const card = cardEl(c);
    g.body.appendChild(card);
    g.count += 1;
    (g.el.querySelector(".group-count") as HTMLElement).textContent = String(g.count);
    observeCard(card);
  }
}

function updateCount() {
  elClear.hidden = !isFiltered();
  renderActiveFilters();
  updateSidebarBadge();
  // 图库空的时候，一整条选片操作栏只是噪声——它要操作的东西还不存在
  elCullbar.hidden = total === 0 && items.length === 0;

  // 按钮的可用状态取决于「有没有选中」「库里有东西」，两件事都在总数变化时才会变
  updateCullInfo();

  if (total === 0 && items.length === 0) {
    elCount.textContent = "";
    return;
  }
  const parts = [`${total.toLocaleString()} 张`];
  if (items.length < total) parts.push(`已加载 ${items.length.toLocaleString()}`);
  if (loadingPage && items.length > 0) parts.push("读取中…");
  elCount.textContent = parts.join(" · ");
}

function renderEmpty() {
  elGrid.innerHTML = "";

  const filtered = isFiltered();

  const box = document.createElement("div");
  box.className = "empty";

  if (total === 0 && !filtered) {
    // 图库是空的：给一个明确的下一步
    box.innerHTML = `
      <svg class="empty-icon" viewBox="0 0 48 48" aria-hidden="true">
        <path d="M4 12a3 3 0 0 1 3-3h9l3.5 4H41a3 3 0 0 1 3 3v20a3 3 0 0 1-3 3H7a3 3 0 0 1-3-3V12Z"
              fill="none" stroke="currentColor" stroke-width="2.2" stroke-linejoin="round"/>
        <circle cx="17" cy="24" r="4" fill="none" stroke="currentColor" stroke-width="2.2"/>
        <path d="M26 30l6-6 8 8" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>
      </svg>`;
    const title = document.createElement("div");
    title.className = "empty-title";
    title.textContent = "还没有照片";
    const text = document.createElement("div");
    text.className = "empty-text";
    text.textContent =
      "选择一次拍摄的文件夹，扫描和缩略图都会自动完成，不用再点任何按钮。NEF 和 JPG 会按「一次快门」自动配对，所以卡片数就是你实际拍的张数。选完之后按 P 保留、X 淘汰，← → 翻页。";
    const btn = document.createElement("button");
    btn.className = "btn btn-primary";
    btn.textContent = "选择文件夹";
    btn.addEventListener("click", () => void pickFolder());
    box.append(title, text, btn);
  } else {
    const title = document.createElement("div");
    title.className = "empty-title";
    title.textContent = "没有符合条件的照片";
    const text = document.createElement("div");
    text.className = "empty-text";
    text.textContent = "当前筛选条件下没有结果。放宽一个条件再试试。";
    box.append(title, text);
  }

  // 彩蛋：空状态别只摆一句干巴巴的说明，给一句摄影名言
  if (easterOn) {
    const [quote, by] = easterQuote();
    const q = document.createElement("div");
    q.className = "easter-quote";
    q.textContent = `「${quote}」 —— ${by}`;
    box.appendChild(q);
  }

  elGrid.appendChild(box);
}

elGrid.addEventListener(
  "scroll",
  () => {
    if (elGrid.scrollHeight - elGrid.scrollTop - elGrid.clientHeight < 1400) {
      void loadMore(renderToken);
    }
  },
  { passive: true }
);

// ---------------------------------------------------------------------------
// 筛选栏
// ---------------------------------------------------------------------------

function facetButton(opts: {
  facet: string;
  key: string;
  label: string;
  count: number;
  active: boolean;
  warn?: boolean;
  extra?: HTMLElement;
}): HTMLElement {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "facet";
  b.dataset.facet = opts.facet;
  b.dataset.key = opts.key;
  if (opts.active) b.classList.add("is-active");
  b.setAttribute("aria-pressed", String(opts.active));

  if (opts.warn) {
    const dot = document.createElement("span");
    dot.className = "facet-dot";
    b.appendChild(dot);
  }

  const label = document.createElement("span");
  label.className = "facet-label";
  label.textContent = opts.label;
  label.title = opts.label;
  b.appendChild(label);

  if (opts.extra) b.appendChild(opts.extra);

  const count = document.createElement("span");
  count.className = "facet-count";
  count.textContent = opts.count.toLocaleString();
  b.appendChild(count);

  return b;
}

function renderPairFacets(f: LibraryFacets) {
  elFacetsPair.innerHTML = "";
  for (const it of f.pairStates) {
    elFacetsPair.appendChild(
      facetButton({
        facet: "pairState",
        key: it.key,
        label: it.label,
        count: it.count,
        active: it.key === "all" ? filter.pairState.size === 0 : filter.pairState.has(it.key),
        warn: it.key === "orphan" && it.count > 0,
      })
    );
  }
}

/**
 * 画面质量。三档都是「可能有问题」，所以只在这三档里有一档非零时才整组出现——
 * 一张问题都没有的时候摆一排 0 纯属噪音。
 */
function renderQualityFacets(f: LibraryFacets) {
  elFacetsQuality.innerHTML = "";
  const any = f.quality.some((it) => it.count > 0);
  elGroupQuality.hidden = !any;
  if (!any) {
    elQualityNote.textContent = "";
    return;
  }
  for (const it of f.quality) {
    elFacetsQuality.appendChild(
      facetButton({
        facet: "quality",
        key: it.key,
        label: it.label,
        count: it.count,
        active: filter.quality.has(it.key),
      })
    );
  }
  elQualityNote.textContent = "自动判断";
}

/**
 * 焦段 / ISO：档位是固定的，所以整组里只要有任何一档有照片就显示，
 * 计数为 0 的档也留着——位置固定，眼睛不用重新找。
 */
function renderBucketFacets(host: HTMLElement, group: HTMLElement, items: Facet[], facet: string, current: Set<string>) {
  host.innerHTML = "";
  const any = items.some((it) => it.count > 0) || current.size > 0;
  group.hidden = !any;
  if (!any) return;
  for (const it of items) {
    host.appendChild(
      facetButton({ facet, key: it.key, label: it.label, count: it.count, active: current.has(it.key) })
    );
  }
}

function renderLensFacets(f: LibraryFacets) {
  elFacetsLens.innerHTML = "";
  const items = f.lenses.filter((it) => it.count > 0);

  // 以前要求「至少两种镜头」才显示，只有一支镜头、或者 EXIF 全读不到的图库
  // 就永远看不到这一栏——可「未知镜头」本身也值得能单独筛掉。所以只要有照片
  // 就给出来；正在筛的镜头即使这一批里没有了，也要留着，好让人取消条件。
  elGroupLens.hidden = items.length === 0 && filter.lens.size === 0;
  elLensNote.textContent = items.length > 0 ? `${items.length} 支` : "";
  elLensClear.hidden = filter.lens.size === 0;
  if (elGroupLens.hidden) {
    elLensMore.hidden = true;
    return;
  }

  // 选中的镜头排在折叠区时直接展开，别让它藏在「显示全部」后面
  const activeBeyond = items.some((it, i) => i >= LENS_PREVIEW && filter.lens.has(it.key));
  const showAll = lensExpanded || activeBeyond || items.length <= LENS_PREVIEW;
  for (const it of showAll ? items : items.slice(0, LENS_PREVIEW)) {
    elFacetsLens.appendChild(
      facetButton({
        facet: "lens",
        key: it.key,
        label: it.label,
        count: it.count,
        active: filter.lens.has(it.key),
      })
    );
  }

  elLensMore.hidden = items.length <= LENS_PREVIEW;
  elLensMore.textContent = showAll ? "收起" : `显示全部 ${items.length} 支`;
  elLensMore.setAttribute("aria-expanded", String(showAll));
}

function renderDecisionFacets(f: LibraryFacets) {
  elFacetsDecision.innerHTML = "";
  for (const it of f.decisions) {
    elFacetsDecision.appendChild(
      facetButton({
        facet: "decision",
        key: it.key,
        label: it.label,
        count: it.count,
        active: it.key === "all" ? filter.decision.size === 0 : filter.decision.has(it.key),
      })
    );
  }
}

function renderColorFacets(f: LibraryFacets) {
  elFacetsColors.innerHTML = "";
  for (const it of f.colors) {
    const swatch = document.createElement("span");
    swatch.className = "facet-swatch";
    swatch.dataset.color = it.key;
    elFacetsColors.appendChild(
      facetButton({
        facet: "color",
        key: it.key,
        label: it.label,
        count: it.count,
        active: filter.color.has(it.key),
        extra: swatch,
      })
    );
  }
}

function renderStarFacets(f: LibraryFacets) {
  elFacetsStars.innerHTML = "";
  for (const it of f.stars) {
    elFacetsStars.appendChild(
      facetButton({
        facet: "stars",
        key: it.key,
        label: it.label,
        count: it.count,
        active: filter.stars.has(it.key),
      })
    );
  }
}

function renderCameraFacets(f: LibraryFacets) {
  // 两台以上机身才需要时间校正——单机身时这个按钮只是噪音
  const bodies = f.cameras.filter((it) => it.key !== "" && it.count > 0);
  elBtnTimeOffset.hidden = bodies.length < 2;
  elFacetsCameras.innerHTML = "";
  if (f.cameras.length === 0) {
    const none = document.createElement("div");
    none.className = "facet";
    none.style.cursor = "default";
    none.textContent = "—";
    elFacetsCameras.appendChild(none);
    return;
  }

  elFacetsCameras.appendChild(
    facetButton({
      facet: "camera",
      key: "",
      label: "全部机身",
      count: f.total,
      active: filter.cameraSerial.size === 0,
    })
  );

  for (const c of f.cameras) {
    elFacetsCameras.appendChild(
      facetButton({
        facet: "camera",
        key: c.key,
        label: c.label,
        count: c.count,
        active: filter.cameraSerial.has(c.key),
      })
    );
  }
}

function renderDayFacets(f: LibraryFacets) {
  elFacetsDays.innerHTML = "";
  elDaysNote.textContent = f.daysTruncated ? "（仅最近若干天）" : "";

  elFacetsDays.appendChild(
    facetButton({
      facet: "day",
      key: "",
      label: "全部日期",
      count: f.total,
      active: filter.day.size === 0,
    })
  );

  // 按月份分组：几百天的时候，没有分组会翻到崩溃
  const dated = f.days.filter((d) => d.key !== NONE_KEY);
  const undated = f.days.filter((d) => d.key === NONE_KEY);

  const groups = new Map<string, Facet[]>();
  for (const d of dated) {
    const ym = d.key.slice(0, 7);
    const arr = groups.get(ym);
    if (arr) arr.push(d);
    else groups.set(ym, [d]);
  }

  let monthIndex = 0;
  for (const [ym, list] of groups) {
    // 默认只展开最近两个月，其余折叠——侧栏一屏放不下几百天。
    // 用户手动展开过的月份记在 monthChoice 里，重新渲染时不会被默认值盖掉。
    const collapsed = monthChoice.get(ym) ?? monthIndex >= 2;
    const holdsActive = [...filter.day].some((d) => d.startsWith(ym));

    const head = document.createElement("button");
    head.type = "button";
    head.className = "month";
    if (collapsed && !holdsActive) head.classList.add("is-collapsed");
    head.dataset.month = ym;

    const caret = document.createElement("svg");
    caret.setAttribute("viewBox", "0 0 12 12");
    caret.classList.add("month-caret");
    caret.innerHTML = `<path d="m4 2 4 4-4 4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>`;

    const name = document.createElement("span");
    name.textContent = monthLabel(ym);

    const sum = document.createElement("span");
    sum.className = "month-count";
    sum.textContent = list.reduce((a, b) => a + b.count, 0).toLocaleString();

    head.append(caret, name, sum);

    const wrap = document.createElement("div");
    wrap.className = "month-days";

    for (const d of list) {
      const { text, weekday } = dayParts(d.key);
      const wd = document.createElement("span");
      wd.className = "facet-weekday";
      wd.textContent = weekday;
      const btn = facetButton({
        facet: "day",
        key: d.key,
        label: text,
        count: d.count,
        active: filter.day.has(d.key),
        extra: wd,
      });
      btn.classList.add("facet--day");
      wrap.appendChild(btn);
    }

    elFacetsDays.append(head, wrap);
    monthIndex += 1;
  }

  for (const d of undated) {
    elFacetsDays.appendChild(
      facetButton({
        facet: "day",
        key: NONE_KEY,
      label: "无时间信息",
      count: d.count,
      active: filter.day.has(NONE_KEY),
      warn: true,
      })
    );
  }
}

elFacetsDays.addEventListener("click", (e) => {
  const month = (e.target as HTMLElement).closest<HTMLElement>(".month");
  if (!month?.dataset.month) return;
  // 读 DOM 上的现状而不是我们以为的状态，展开/折叠永远自洽
  const nowCollapsed = month.classList.contains("is-collapsed");
  monthChoice.set(month.dataset.month, !nowCollapsed);
  month.classList.toggle("is-collapsed", !nowCollapsed);
});

/** 侧栏摆出「图库空」的状态：各分组清掉，只留一句话。
 *  图库查出来是 0 张时用，手动「清空当前文件夹」后也直接用它——
 *  那种时候不该再拿 roots=null 去查后端（那会把历史文件夹的照片全数出来）。 */
/**
 * 页脚的选片进度：还有多少张没过目。
 *
 * 口径是「当前文件夹里的全部照片」，不跟着筛选变——挑到一半想筛一下再回来，
 * 进度不该跳。打了星也算过目（很多人先打星、再决定去留）。
 */
function updateCullProgress(f: LibraryFacets | null) {
  if (!f || f.total === 0) {
    elCullProgress.hidden = true;
    return;
  }
  elCullProgress.hidden = false;
  const pct = Math.round((f.processed / f.total) * 100);
  const left = f.total - f.processed;
  elCullProgress.textContent = `已过目 ${f.processed} / ${f.total}（${pct}%）· 保留 ${f.kept}`;
  elCullProgress.title =
    left > 0
      ? `还剩 ${left} 张没看。进度按当前文件夹的全部照片算，不受筛选影响。`
      : "这个文件夹里的照片都过目过了。";
}

function renderFacetsEmpty() {
  elCullProgress.hidden = true;
  for (const host of [
    elFacetsDecision,
    elFacetsStars,
    elFacetsColors,
    elFacetsPair,
    elFacetsCameras,
    elFacetsDays,
    elFacetsQuality,
    elFacetsLens,
    elFacetsFocal,
    elFacetsIso,
    elFacetsShape,
  ]) {
    host.innerHTML = "";
  }
  elGroupQuality.hidden = true;
  elGroupLens.hidden = true;
  elGroupParams.hidden = true;
  elGroupIso.hidden = true;
  elGroupShape.hidden = true;
  elLensNote.textContent = "";
  elLensClear.hidden = true;
  elLensMore.hidden = true;
  const none = document.createElement("div");
  none.className = "facet facet--none";
  none.textContent = "图库还没有照片";
  elFacetsDecision.appendChild(none);
  elDaysNote.textContent = "";
}

/** 两类分面请求各自带序号：快速连点 / 连续标记时，慢的旧响应不能盖掉新值。 */
let loadFacetsSeq = 0;
let countFacetsSeq = 0;

async function loadFacets() {
  const seq = ++loadFacetsSeq;
  const f = await invoke<LibraryFacets>("library_facets", { roots: currentRoots() });
  if (seq !== loadFacetsSeq) return;
  lastFacets = f;
  updateCullProgress(f);

  // 记下每个分面值的显示名，顶部「已选条件」的 chip 要用。
  // 日期在后端只是 YYYY-MM-DD，前端拼出来的「09-16 周三」才适合给人看。
  const groups: [string, Facet[]][] = [
    ["pairState", f.pairStates],
    ["stars", f.stars],
    ["color", f.colors],
    ["quality", f.quality],
    ["camera", f.cameras],
    ["day", f.days],
    ["decision", f.decisions],
    ["lens", f.lenses],
    ["focal", f.focals],
    ["iso", f.isos],
    ["shape", f.shapes],
  ];
  for (const [facet, list] of groups) {
    for (const it of list) {
      const label = facet === "day" && it.key !== NONE_KEY ? dayParts(it.key).text : it.label;
      rememberFacetLabel(facet, it.key, label);
    }
  }

  if (f.total === 0) {
    // 图库空的时候别摆一排 0，一句话说清就够了
    renderFacetsEmpty();
    return;
  }

  renderDecisionFacets(f);
  renderStarFacets(f);
  renderColorFacets(f);
  renderPairFacets(f);
  renderCameraFacets(f);
  renderDayFacets(f);
  renderQualityFacets(f);
  renderLensFacets(f);
  renderBucketFacets(elFacetsFocal, elGroupParams, f.focals, "focal", filter.focal);
  renderBucketFacets(elFacetsIso, elGroupIso, f.isos, "iso", filter.iso);
  renderBucketFacets(elFacetsShape, elGroupShape, f.shapes, "shape", filter.shape);
  revealActiveGroups();
  renderActiveFilters();
}

/**
 * 只刷新侧栏计数，不重新拉列表。
 *
 * 标记之后每次都要更新计数（「未标记」的数字要往下掉），但重新拉一遍
 * 整个列表会让网格闪一下、滚动位置也会丢——按 P 的时候那种顿挫就是它造成的。
 */
/** 连续过片时把侧栏计数合并成一次。
 *  library_facets 要跑十几条全表 GROUP BY，还和所有写操作共用一把 SQLite 锁。
 *  以前每按一次 P 就发一个，连按十几张这些查询排成一队，谁都别想拿到锁。
 *  改成 trailing debounce：手停 200ms 才查一次，中间无论过多少片都只算一遍。 */
let facetTimer: number | undefined;
function refreshFacetCounts() {
  window.clearTimeout(facetTimer);
  facetTimer = window.setTimeout(() => {
    // 等标记写队列清空再查：library_facets 是长查询，若插在写请求前面，
    // 后面每一次 apply_decision 都得等它把锁让出来。
    void markWriteTail.then(() => refreshFacetCountsNow());
  }, 200);
}

async function refreshFacetCountsNow() {
  const seq = ++countFacetsSeq;
  try {
    const f = await invoke<LibraryFacets>("library_facets", { roots: currentRoots() });
    if (seq !== countFacetsSeq || f.total === 0) return;
    updateCullProgress(f);
    renderDecisionFacets(f);
    renderStarFacets(f);
    renderColorFacets(f);

    // 彩蛋：这一批「未标记」归零了，给一句鼓励 + 一下极轻的页脚弹跳。
    // 只在从「还有」变「没了」的那一次触发，别每次刷新都庆祝。
    if (easterOn) {
      const none = f.decisions.find((d) => d.key === "none")?.count ?? -1;
      if (none === 0 && f.total > 0 && !celebrated) {
        celebrated = true;
        setHint("这一批全过完了。拍得好，选得也利落。");
        document.body.classList.add("easter-cheer");
        window.setTimeout(() => document.body.classList.remove("easter-cheer"), 1400);
      } else if (none > 0) {
        celebrated = false;
      }
    }
  } catch {
    /* 计数刷不上不影响标记本身 */
  }
}

// ---------------------------------------------------------------------------
// 筛选交互（事件委托：侧栏里的按钮是重建的，逐个绑会漏）
// ---------------------------------------------------------------------------

document.querySelector(".sidebar")?.addEventListener("click", (e) => {
  const btn = (e.target as HTMLElement).closest<HTMLElement>(".facet");
  if (!btn?.dataset.facet || btn.dataset.key === undefined) return;
  if (btn.style.cursor === "default") return;

  const facet = btn.dataset.facet;
  const key = btn.dataset.key;
  const set = setForFacet(facet);
  if (!set) return;

  // 「全部」项（日期 / 机身用空 key，其余用 all）＝把这一维整个清空。
  // 其余项点一下加进来、再点一下拿掉；不用再跑去找「全部」按钮。
  if (key === "" || key === "all") set.clear();
  else if (set.has(key)) set.delete(key);
  else set.add(key);

  // 侧栏计数是全库口径，选中的值可能不在这一批里；先把名字存下来，
  // 顶部 chip 才不会退化成 “2026-11-08” 或者一长串机身序列号。
  const label = btn.querySelector<HTMLElement>(".facet-label")?.textContent;
  if (label && key !== "") rememberFacetLabel(facet, key, label);

  void applyFilterChange();
});

async function applyFilterChange() {
  await loadFacets();
  await reload();
}

/** 把所有筛选条件拨回「全部」，搜索框也清空。只改状态不重查——
 *  查询由调用方决定（按钮点完要 applyFilterChange，清空图库时不用查）。 */
function resetFilter() {
  for (const set of [
    filter.pairState,
    filter.cameraSerial,
    filter.day,
    filter.decision,
    filter.stars,
    filter.color,
    filter.quality,
    filter.lens,
    filter.focal,
    filter.iso,
    filter.shape,
  ]) {
    set.clear();
  }
  filter.search = "";
  elSearch.value = "";
  elSearchClear.hidden = true;
}

elClear.addEventListener("click", () => {
  resetFilter();
  void applyFilterChange();
});

// ---------------------------------------------------------------------------
// 已选条件区：侧栏最上面的一块
//
// 多选之后「我到底筛了什么」很难靠一栏栏翻回去找，所以每个选中的值都摆一枚
// chip，点一下单独摘掉；「全部清除」和顶栏那个清除按钮走同一套 resetFilter。
// ---------------------------------------------------------------------------

/** 条件没变就别重建 DOM：updateCount 每翻一页都调一次，读 scrollHeight 会强制重排。 */
let lastChipSignature = "";

function renderActiveFilters() {
  const chips = activeChips();
  const signature = chips.map((c) => `${c.facet}:${c.key}:${c.label}`).join("|");
  if (signature === lastChipSignature) return;
  lastChipSignature = signature;

  elActiveFilters.hidden = chips.length === 0;
  elActiveCount.textContent = String(chips.length);
  // 简洁模式下侧栏会收起，工具栏这颗「清除筛选」就是唯一的一键出口，
  // 把条件数写在按钮上，别让人筛完了找不到在哪清。
  elClear.textContent = chips.length > 0 ? `清除筛选（${chips.length}）` : "清除筛选";
  elClearAll.title = `清除全部 ${chips.length} 个筛选条件`;
  elActiveList.replaceChildren();

  for (const chip of chips) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "filter-chip";
    b.dataset.facet = chip.facet;
    b.dataset.key = chip.key;
    const text = `${chip.group} · ${chip.label}`;
    b.title = `${text}（点击移除）`;
    b.setAttribute("aria-label", `移除筛选条件：${text}`);

    const g = document.createElement("span");
    g.className = "filter-chip-group";
    g.textContent = chip.group;

    const v = document.createElement("span");
    v.className = "filter-chip-value";
    v.textContent = chip.label;

    const x = document.createElement("span");
    x.className = "filter-chip-x";
    x.setAttribute("aria-hidden", "true");
    x.textContent = "×";

    b.append(g, v, x);
    elActiveList.appendChild(b);
  }

  // 选得多的时候底部渐隐，别让半枚 chip 看起来像渲染错误
  elActiveList.classList.toggle(
    "is-overflowing",
    elActiveList.scrollHeight > elActiveList.clientHeight + 2
  );
}

elActiveList.addEventListener("click", (e) => {
  const btn = (e.target as HTMLElement).closest<HTMLElement>(".filter-chip");
  if (!btn) return;
  const facet = btn.dataset.facet ?? "";
  const key = btn.dataset.key ?? "";
  if (facet === "search") {
    filter.search = "";
    elSearch.value = "";
    elSearchClear.hidden = true;
  } else {
    setForFacet(facet)?.delete(key);
  }
  void applyFilterChange();
});

elClearAll.addEventListener("click", () => {
  resetFilter();
  void applyFilterChange();
});

// ---------------------------------------------------------------------------
// 侧栏折叠：整栏收起 + 每个分面组各自收起
//
// 两个状态都只写 localStorage，不碰索引库。整栏收起后网格会变宽，CSS grid
// 自己重排，不需要重建卡片（几万张时重建一次比省下的那点宽度贵多了）。
// ---------------------------------------------------------------------------

function loadCollapsedGroups(): string[] {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(FACET_COLLAPSE_KEY) ?? "[]");
    return Array.isArray(raw) ? raw.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

function saveCollapsedGroups() {
  localStorage.setItem(FACET_COLLAPSE_KEY, JSON.stringify([...collapsedGroups]));
}

/** 收起侧栏时最容易犯的错是「忘了自己还筛着东西」，所以留一个数字在窄轨上。 */
function activeFilterCount(): number {
  return activeChips().length;
}

function updateSidebarBadge() {
  const n = activeFilterCount();
  elSidebarCount.hidden = n === 0;
  elSidebarCount.textContent = String(n);
  elSidebarCount.title = `${n} 个筛选条件生效`;
  elSidebarToggle.setAttribute(
    "aria-label",
    `${sidebarCollapsed ? "展开" : "收起"}侧栏（${n} 个筛选条件生效）`
  );
}

function applySidebarState() {
  elSidebar.classList.toggle("is-collapsed", sidebarCollapsed);
  elSidebarToggle.setAttribute("aria-expanded", String(!sidebarCollapsed));
  elSidebarToggle.title = sidebarCollapsed ? "展开侧栏（快捷键 \\）" : "收起侧栏（快捷键 \\）";
  updateSidebarBadge();
}

function toggleSidebar(force?: boolean) {
  sidebarCollapsed = force ?? !sidebarCollapsed;
  localStorage.setItem(SIDEBAR_KEY, sidebarCollapsed ? "1" : "0");
  applySidebarState();
}

/** 把每组的标题变成可点的折叠开关，状态和 aria 都由 DOM 自己说了算。 */
function initFacetGroups() {
  document.querySelectorAll<HTMLElement>(".facet-group").forEach((section) => {
    const key = section.dataset.group ?? section.id;
    const title = section.querySelector<HTMLElement>(".facet-title");
    if (!key || !title) return;

    const caret = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    caret.setAttribute("viewBox", "0 0 16 16");
    caret.setAttribute("class", "facet-caret");
    caret.setAttribute("aria-hidden", "true");
    caret.innerHTML =
      '<path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>';
    title.prepend(caret);
    title.classList.add("facet-title--toggle");
    title.setAttribute("role", "button");
    title.tabIndex = 0;

    const setCollapsed = (collapsed: boolean, persist = true) => {
      section.classList.toggle("is-collapsed", collapsed);
      title.setAttribute("aria-expanded", String(!collapsed));
      if (collapsed) collapsedGroups.add(key);
      else collapsedGroups.delete(key);
      if (persist) saveCollapsedGroups();
    };
    setCollapsed(collapsedGroups.has(key), false);

    title.addEventListener("click", (e) => {
      // 标题里的「时间校正」「清除」各有自己的活，别顺手把这一栏折了
      if ((e.target as HTMLElement).closest("button")) return;
      setCollapsed(!section.classList.contains("is-collapsed"));
    });
    title.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        // 不拦住的话会冒泡到全局键盘处理：空格会顺手打开大图
        e.stopPropagation();
        setCollapsed(!section.classList.contains("is-collapsed"));
      }
    });
  });
}

/** 每一栏对应哪个筛选条件。别用 DOM 上的 .is-active 反推——「全部」这类
 *  默认项也带 active，会把用户刚折起来的组每次都强行弹开。 */
const GROUP_HAS_FILTER: Record<string, () => boolean> = {
  decision: () => filter.decision.size > 0,
  stars: () => filter.stars.size > 0,
  colors: () => filter.color.size > 0,
  quality: () => filter.quality.size > 0,
  pair: () => filter.pairState.size > 0,
  days: () => filter.day.size > 0,
  focal: () => filter.focal.size > 0,
  iso: () => filter.iso.size > 0,
  shape: () => filter.shape.size > 0,
  cameras: () => filter.cameraSerial.size > 0,
  lens: () => filter.lens.size > 0,
};

/** 有筛选生效的那一栏必须露出来，否则会出现「结果变少了却找不到在哪筛的」。
 *  只改 DOM 不改存过的偏好：这次筛选清掉后，仍按用户原来的折叠习惯走。 */
function revealActiveGroups() {
  document.querySelectorAll<HTMLElement>(".facet-group.is-collapsed").forEach((section) => {
    const hasFilter = GROUP_HAS_FILTER[section.dataset.group ?? ""];
    if (!hasFilter?.()) return;
    section.classList.remove("is-collapsed");
    section.querySelector(".facet-title")?.setAttribute("aria-expanded", "true");
  });
}

function initSidebar() {
  elSidebarToggle.addEventListener("click", () => toggleSidebar());
  elLensClear.addEventListener("click", () => {
    if (filter.lens.size === 0) return;
    filter.lens.clear();
    void applyFilterChange();
  });
  elLensMore.addEventListener("click", () => {
    lensExpanded = !lensExpanded;
    if (lastFacets) renderLensFacets(lastFacets);
  });
  initFacetGroups();
  applySidebarState();
}

elSort.addEventListener("change", () => {
  filter.sort = elSort.value;
  void reload();
});

// ── 视图：本应用只提供分组视图，分组依据由 #group-mode 决定 ──────────────

let searchTimer: number | undefined;
elSearch.addEventListener("input", () => {
  window.clearTimeout(searchTimer);
  elSearchClear.hidden = elSearch.value === "";
  searchTimer = window.setTimeout(() => {
    filter.search = elSearch.value;
    void reload();
  }, 260);
});

elSearchClear.addEventListener("click", () => {
  elSearch.value = "";
  elSearchClear.hidden = true;
  filter.search = "";
  void reload();
});

// ---------------------------------------------------------------------------
// 选片
//
// 整个应用的主循环在这里：选一张 → 按 P 或 X → 自动跳下一张 → 重复。
// 三个细节决定了它好不好用：
// 1. 标记先改画面、再落库（乐观更新）。等一次 IPC 再变色，连按几下就是「黏」。
// 2. 落库失败要把画面退回去并明说——静默失败比慢得多更伤人。
// 3. 标完自动前进。选片是几千次重复动作，每一下省掉的按键都乘以几千。
// ---------------------------------------------------------------------------

/** Shift 范围选择的锚点：上一次单击/切换的那张。 */
let selAnchor: number | null = null;

const DECISION_LABEL: Record<Decision, string> = {
  none: "未标记",
  keep: "保留",
  reject: "淘汰",
};

function cardOf(id: number): HTMLElement | null {
  return elGrid.querySelector<HTMLElement>(`.card[data-id="${id}"]`);
}

/** 把一批 id 重新画一遍。传 id 而不是卡片，是因为要画的往往正是没渲染的那些。 */
function repaint(ids: Iterable<number>) {
  for (const id of ids) {
    const c = itemById.get(id);
    const el = cardOf(id);
    if (c && el) paintCard(el, c);
  }
}

function updateCullInfo() {
  const loupeOpen = !elLoupe.hidden;

  if (loupeOpen) {
    // 大图里信息条已经被照片参数占满，别再加一行
    elCullInfo.textContent = "";
  } else if (selection.size > 0) {
    elCullInfo.textContent = `已选 ${selection.size.toLocaleString()} 张 —— P 保留 · X 淘汰 · U 清除`;
  } else {
    elCullInfo.textContent = "单击选中 · 双击看大图 · 选中后按 P / X";
  }

  const hasTarget = loupeOpen || selection.size > 0;
  elBtnKeep.disabled = !hasTarget;
  elBtnReject.disabled = !hasTarget;
  elBtnUnmark.disabled = !hasTarget;
  for (const b of elStars.querySelectorAll<HTMLButtonElement>("button")) {
    b.disabled = !hasTarget;
    // 只选了一张时，把它的星级点亮到操作栏上——想调整时照着点就行
    const n = Number(b.dataset.stars);
    const sole = selection.size === 1 ? itemById.get([...selection][0]) : undefined;
    b.classList.toggle("is-active", !!sole && n > 0 && sole.stars >= n);
  }
  elBtnSelectNone.disabled = selection.size === 0;
  elBtnInvert.disabled = total === 0;
}

function syncSelection() {
  // 只改已经渲染出来的卡片。没渲染的那些不在 DOM 里，
  // 但它们的数据还在 selection 里，等哪天被渲染出来时 paintCard 会自己补上。
  for (const card of elGrid.querySelectorAll<HTMLElement>(".card")) {
    const id = Number(card.dataset.id);
    card.dataset.sel = selection.has(id) ? "1" : "0";
  }
  updateCullInfo();
}

function selectOnly(id: number) {
  selection.clear();
  selection.add(id);
  selAnchor = id;
  syncSelection();
}

function toggleSelected(id: number) {
  if (selection.has(id)) selection.delete(id);
  else selection.add(id);
  selAnchor = id;
  syncSelection();
}

/** Shift 范围选择：从锚点到目标，按**当前列表顺序**取中间全部。 */
function selectRangeTo(id: number) {
  const to = items.findIndex((c) => c.id === id);
  if (to < 0) return;

  let from = selAnchor === null ? -1 : items.findIndex((c) => c.id === selAnchor);
  if (from < 0) from = to;

  const [lo, hi] = from <= to ? [from, to] : [to, from];
  for (let i = lo; i <= hi; i += 1) selection.add(items[i].id);
  selAnchor = id;
  syncSelection();
}

function clearSelection() {
  selection.clear();
  syncSelection();
}

/** 当前筛选下的**全部** id，由后端算——不能只拿滚出来的那几页。 */
async function allMatchingIds(): Promise<number[]> {
  try {
    return await invoke<number[]>("list_pair_ids", { filter: currentFilterPayload() });
  } catch (e) {
    setHint(`读取照片列表失败：${String(e)}`, "error");
    return [];
  }
}

async function selectAll() {
  const ids = await allMatchingIds();
  if (ids.length === 0) {
    setHint("当前筛选下没有照片可选。", "warn");
    return;
  }
  selection.clear();
  for (const id of ids) selection.add(id);
  selAnchor = ids[0];
  syncSelection();
  setHint(`已选中 ${ids.length.toLocaleString()} 张（当前筛选下的全部）。按一下 P 或 X 一次标记完。`);
}

async function invertSelection() {
  const ids = await allMatchingIds();
  if (ids.length === 0) return;
  for (const id of ids) {
    if (selection.has(id)) selection.delete(id);
    else selection.add(id);
  }
  syncSelection();
}

// ---------------------------------------------------------------------------
// 显示哪些功能：逐项开关 / 简洁·专业预设 / 自定义列数 / 首次键位卡
//
// 这一切只改「界面怎么显示」，不碰选片数据：切档不改 filter / selection /
// groupMode；被藏起来的按钮对应的快捷键照常可用（⌘Z、P/X/U、1-5、I、H、F…）。
// 「简洁 / 专业」不是两套界面，只是这份清单的两组预设勾选。
// ---------------------------------------------------------------------------

type UiMode = "simple" | "pro" | "custom";

const UI_MODE_KEY = "sp:ui-mode"; // 旧版只有 simple / pro，留着做迁移
const FEATURES_KEY = "sp:features"; // 现在：启用的功能键清单
const COLS_KEY = "sp:cols:"; // 后面接档位，各档记各的列数
const WELCOME_KEY = "sp:welcome-seen";
const MIN_COLS = 1;
const MAX_COLS = 8;

type FeatureSection = "顶栏与文件" | "选片操作" | "左侧筛选" | "大图查看";

interface FeatureDef {
  key: string;
  label: string;
  note: string;
  section: FeatureSection;
}

const FEATURE_SECTIONS: FeatureSection[] = ["顶栏与文件", "选片操作", "左侧筛选", "大图查看"];

/**
 * 所有可开关的控件。
 *
 * 加新控件两步：HTML 上写 `data-feature="key"`，这里登记一行。
 * 没登记的元素一律常显 —— 选择文件夹、导出、清除筛选、关于 / 更新入口
 * 都在这个范畴：能藏的东西都可以藏，但出口不能藏。
 */
const FEATURES: FeatureDef[] = [
  { key: "rescan", label: "重新扫描", note: "图库有变动时再扫一遍", section: "顶栏与文件" },
  { key: "cache", label: "清理缓存", note: "缩略图 / 索引占用与清理", section: "顶栏与文件" },
  { key: "similar", label: "连拍分组", note: "按时间把连拍收成一组对比", section: "顶栏与文件" },
  { key: "clearLib", label: "清空文件夹", note: "回到未选文件夹的状态，不动原片", section: "顶栏与文件" },
  { key: "undoRedo", label: "撤销 / 重做", note: "标记误操作回退（⌘Z）", section: "顶栏与文件" },
  { key: "groupBy", label: "分组依据", note: "按日期 / 镜头 / 横竖图等收组", section: "顶栏与文件" },
  { key: "theme", label: "深浅色切换", note: "跟随你的使用环境", section: "顶栏与文件" },

  { key: "keepReject", label: "保留 / 淘汰", note: "P / X，最常用的两个动作", section: "选片操作" },
  { key: "stars", label: "星级按钮", note: "0–5 星，键盘数字同样可用", section: "选片操作" },
  { key: "unmark", label: "清除标记", note: "一键退回未标状态（U）", section: "选片操作" },
  { key: "selectOps", label: "全选 / 反选 / 取消", note: "批量选择的入口", section: "选片操作" },
  { key: "bulk", label: "批量标记", note: "对整批（含没滚到的）一次落标记", section: "选片操作" },
  { key: "search", label: "文件名搜索", note: "图库大时定位单张", section: "选片操作" },
  { key: "sort", label: "排序", note: "按时间 / 星级 / 清晰度排", section: "选片操作" },
  { key: "cols", label: "列数调节", note: "1–8 列，列少了图更大", section: "选片操作" },
  { key: "cullInfo", label: "操作提示文字", note: "「单击选中 · 双击看大图」那行", section: "选片操作" },

  { key: "facetDecision", label: "选片状态", note: "保留 / 淘汰 / 未标", section: "左侧筛选" },
  { key: "facetStars", label: "星级筛选", note: "按星数缩小范围", section: "左侧筛选" },
  { key: "facetColors", label: "色标筛选", note: "红黄绿蓝紫", section: "左侧筛选" },
  { key: "facetQuality", label: "画面质量", note: "疑似跑焦 / 高光溢出 / 暗部死黑", section: "左侧筛选" },
  { key: "facetPair", label: "文件类型", note: "RAW+JPG / 仅 RAW / 配对缺失", section: "左侧筛选" },
  { key: "facetShape", label: "画幅方向", note: "横图 / 竖图 / 方图", section: "左侧筛选" },
  { key: "facetDays", label: "拍摄日期", note: "按月份收", section: "左侧筛选" },
  { key: "facetFocal", label: "焦段", note: "按焦段分桶", section: "左侧筛选" },
  { key: "facetIso", label: "ISO", note: "按感光度分桶", section: "左侧筛选" },
  { key: "facetCamera", label: "机身", note: "含两台机身的时间校正", section: "左侧筛选" },
  { key: "facetLens", label: "镜头", note: "用了哪几支镜头", section: "左侧筛选" },

  { key: "loupeZoom", label: "缩放控件", note: "− / 100% / + / 1:1", section: "大图查看" },
  { key: "loupeDetail", label: "详细信息", note: "完整 EXIF（I）", section: "大图查看" },
  { key: "loupeAf", label: "对焦点", note: "画相机记录的 AF 框（O）", section: "大图查看" },
  { key: "loupeHist", label: "直方图", note: "RGB 与亮度（H）", section: "大图查看" },
  { key: "loupeRotate", label: "旋转", note: "手动掰正无 EXIF 的照片（R）", section: "大图查看" },
  { key: "loupeStars", label: "星级按钮", note: "大图里直接点星", section: "大图查看" },
  { key: "loupeColors", label: "色标按钮", note: "红黄绿蓝紫", section: "大图查看" },
  { key: "loupeKeys", label: "键位提示", note: "底栏那行快捷键说明", section: "大图查看" },
];

const FEATURE_KEYS = FEATURES.map((f) => f.key);

/** 简洁预设：只留导入、看图、标记、导出这条主路径，其余收起。 */
const SIMPLE_KEYS = new Set(
  FEATURE_KEYS.filter(
    (k) =>
      ![
        "rescan",
        "cache",
        "similar",
        "clearLib",
        "undoRedo",
        "groupBy",
        "sort",
        "unmark",
        "selectOps",
        "bulk",
        "facetQuality",
        "facetPair",
        "facetShape",
        "facetDays",
        "facetFocal",
        "facetIso",
        "facetCamera",
        "facetLens",
      ].includes(k)
  )
);

const elBtnFeatures = $<HTMLButtonElement>("#btn-features");
const elFeaturesLabel = $<HTMLElement>("#features-label");
const elFeatModal = $<HTMLElement>("#feat-modal");
const elFeatBody = $<HTMLElement>("#feat-body");
const elFeatCount = $<HTMLElement>("#feat-count");
const elFeatDone = $<HTMLButtonElement>("#feat-done");
const elFeatReset = $<HTMLButtonElement>("#feat-reset");
const elFeatPresetButtons = Array.from(
  elFeatModal.querySelectorAll<HTMLButtonElement>("[data-preset]")
);
const elColsMinus = $<HTMLButtonElement>("#cols-minus");
const elColsPlus = $<HTMLButtonElement>("#cols-plus");
const elColsValue = $<HTMLButtonElement>("#cols-value");
const elWelcome = $<HTMLElement>("#welcome");
const elWelcomeOk = $<HTMLButtonElement>("#welcome-ok");

/** 全新安装默认简洁；已有图库的老用户升级上来保持专业，免得以为按钮全没了。 */
function defaultKeys(): Set<string> {
  return localStorage.getItem(ROOT_KEY) ? new Set(FEATURE_KEYS) : new Set(SIMPLE_KEYS);
}

function loadFeatures(): Set<string> {
  const raw = localStorage.getItem(FEATURES_KEY);
  if (raw !== null) {
    try {
      const arr: unknown = JSON.parse(raw);
      if (Array.isArray(arr)) {
        // 认不出的键直接丢掉：旧版本存下的清单里可能有已删掉的功能
        return new Set(arr.filter((k): k is string => typeof k === "string" && FEATURE_KEYS.includes(k)));
      }
    } catch {
      /* 手改坏了就退回默认，不让人卡在空白界面上 */
    }
  }
  // 从旧版的 sp:ui-mode 迁移
  const legacy = localStorage.getItem(UI_MODE_KEY);
  if (legacy === "simple") return new Set(SIMPLE_KEYS);
  if (legacy === "pro") return new Set(FEATURE_KEYS);
  return defaultKeys();
}

let enabledFeatures = loadFeatures();

function sameKeys(set: Set<string>, keys: Iterable<string>): boolean {
  const arr = [...keys];
  return arr.length === set.size && arr.every((k) => set.has(k));
}

function modeOf(set: Set<string>): UiMode {
  if (sameKeys(set, SIMPLE_KEYS)) return "simple";
  if (sameKeys(set, FEATURE_KEYS)) return "pro";
  return "custom";
}

let uiMode: UiMode = modeOf(enabledFeatures);

function persistFeatures() {
  localStorage.setItem(FEATURES_KEY, JSON.stringify([...enabledFeatures]));
}

/** 只写 <html data-features>：CSS 一处生效，DOM 不销毁、状态不丢。 */
function applyFeatures() {
  uiMode = modeOf(enabledFeatures);
  document.documentElement.dataset.features = FEATURE_KEYS.filter((k) =>
    enabledFeatures.has(k)
  ).join(" ");
  document.documentElement.dataset.mode = uiMode;

  const label = uiMode === "simple" ? "简洁" : uiMode === "pro" ? "专业" : "自定义";
  elFeaturesLabel.textContent = label;
  elBtnFeatures.dataset.preset = uiMode;
  elBtnFeatures.title =
    uiMode === "custom"
      ? `当前：自定义显示 ${enabledFeatures.size} 项。点开逐项调整（⌘/Ctrl + ,）`
      : `当前：${label}。点开可选择显示哪些功能（⌘/Ctrl + ,）`;
  applyCols(colsByMode[uiMode]);
  updateFeatChrome();
  // 直方图关掉了，挂在图上的面板也得收：否则开关说「关」，唯一的关闭键还被藏了
  closeHistogramIfHidden();
}

/** 换一个预设；列数、侧栏这些「档位级的习惯」跟着各档走。 */
function applyPreset(mode: "simple" | "pro") {
  const prev = uiMode;
  enabledFeatures = new Set(mode === "simple" ? SIMPLE_KEYS : FEATURE_KEYS);
  persistFeatures();
  localStorage.setItem(UI_MODE_KEY, mode);
  if (mode !== prev) {
    // 自定义档沿用你离开时那档的列数，换档不该让图突然变大变小
    colsByMode.custom = colsByMode[prev];
    localStorage.setItem(`${COLS_KEY}custom`, colsByMode[prev] === null ? "auto" : String(colsByMode[prev]));
  }
  applyFeatures();
  if (mode === "simple" && localStorage.getItem(SIDEBAR_KEY) === null) toggleSidebar(true);
  setHint(
    mode === "simple"
      ? "已切到简洁模式：高级功能仍在，快捷键照用；点「功能」可逐项加回来。"
      : "已切到专业模式：全部功能已显示，也可以在「功能」里逐项关掉。"
  );
}

/** 单个开关：一改就不再是预设，标成「自定义」。 */
function setFeature(key: string, on: boolean) {
  if (!FEATURE_KEYS.includes(key)) return;
  const prev = uiMode;
  if (on) enabledFeatures.add(key);
  else enabledFeatures.delete(key);
  persistFeatures();
  if (prev !== "custom") {
    colsByMode.custom = colsByMode[prev];
    localStorage.setItem(`${COLS_KEY}custom`, colsByMode[prev] === null ? "auto" : String(colsByMode[prev]));
  }
  applyFeatures();
  // 藏了列表 / 侧栏时给一句交代：东西还在，只是没显示
  if (!on) setHint("已隐藏这项功能，快捷键仍然可用。点顶栏「功能」可以再打开。");
}

/** 简洁档默认 2 列（图更大），专业 / 自定义沿用自适应宽度或你手动设的值。 */
const colsByMode: Record<UiMode, number | null> = { simple: 2, pro: null, custom: null };

function readCols(mode: UiMode): number | null {
  const raw = localStorage.getItem(`${COLS_KEY}${mode}`);
  if (raw === null) return colsByMode[mode];
  if (raw === "auto") return null;
  const n = Number(raw);
  return Number.isInteger(n) && n >= MIN_COLS && n <= MAX_COLS ? n : colsByMode[mode];
}

colsByMode.simple = readCols("simple");
colsByMode.pro = readCols("pro");
colsByMode.custom = readCols("custom");

/** 只改 CSS 轨道；方向键用的 gridColumns() 自己会数出来，不用同步。 */
function applyCols(n: number | null) {
  if (n === null) {
    delete document.documentElement.dataset.cols;
    elColsValue.textContent = "自动";
    elColsValue.title = "当前按窗口宽度自动排列；点 − / + 可固定列数";
  } else {
    document.documentElement.dataset.cols = String(n);
    document.documentElement.style.setProperty("--sp-cols", String(n));
    elColsValue.textContent = `${n} 列`;
    elColsValue.title = "点一下恢复自动列数";
  }
  elColsMinus.disabled = n !== null && n <= MIN_COLS;
  elColsPlus.disabled = n !== null && n >= MAX_COLS;
}

function setCols(n: number | null) {
  const changed = colsByMode[uiMode] !== n;
  colsByMode[uiMode] = n;
  localStorage.setItem(`${COLS_KEY}${uiMode}`, n === null ? "auto" : String(n));
  applyCols(n);
  // 列宽变了：重新铺一遍，让已显示的卡片按新档位取缩略图（缓存仍在，不会变慢）
  if (changed) void reload({ keepView: true });
}

/** 1 列时卡片接近满屏宽，512px 档会明显糊，改用 1600 档。2 列仍用 512 就够。 */
function gridThumbSize(): 512 | 1600 {
  return colsByMode[uiMode] === 1 ? 1600 : 512;
}

// ---- 功能页 ---------------------------------------------------------------

function updateFeatChrome() {
  if (!elFeatModal) return;
  elFeatCount.textContent = `已显示 ${enabledFeatures.size} / ${FEATURE_KEYS.length} 项`;
  for (const btn of elFeatPresetButtons) {
    const preset = btn.dataset.preset;
    btn.classList.toggle("is-active", preset === uiMode);
  }
  elFeatBody.querySelectorAll<HTMLElement>(".feat-section").forEach((sec) => {
    const section = sec.dataset.section as FeatureSection;
    const defs = FEATURES.filter((f) => f.section === section);
    const on = defs.filter((f) => enabledFeatures.has(f.key)).length;
    const count = sec.querySelector<HTMLElement>(".feat-section-count");
    if (count) count.textContent = `${on}/${defs.length}`;
  });
}

function renderFeatureList() {
  elFeatBody.textContent = "";
  for (const section of FEATURE_SECTIONS) {
    const defs = FEATURES.filter((f) => f.section === section);
    if (defs.length === 0) continue;

    const sec = document.createElement("section");
    sec.className = "feat-section";
    sec.dataset.section = section;

    const head = document.createElement("div");
    head.className = "feat-section-head";
    const title = document.createElement("span");
    title.textContent = section;
    const count = document.createElement("span");
    count.className = "feat-section-count";
    head.append(title, count);

    const grid = document.createElement("div");
    grid.className = "feat-grid";

    for (const f of defs) {
      const row = document.createElement("label");
      row.className = `feat-row${enabledFeatures.has(f.key) ? " is-on" : ""}`;

      const input = document.createElement("input");
      input.type = "checkbox";
      input.checked = enabledFeatures.has(f.key);
      input.dataset.key = f.key;

      const sw = document.createElement("span");
      sw.className = "feat-switch";
      sw.setAttribute("aria-hidden", "true");

      const text = document.createElement("span");
      text.className = "feat-text";
      const label = document.createElement("span");
      label.className = "feat-label";
      label.textContent = f.label;
      text.appendChild(label);
      if (f.note) {
        const note = document.createElement("span");
        note.className = "feat-note";
        note.textContent = f.note;
        text.appendChild(note);
      }

      row.append(input, sw, text);
      grid.appendChild(row);
    }

    sec.append(head, grid);
    elFeatBody.appendChild(sec);
  }
  updateFeatChrome();
}

function openFeatureDialog() {
  renderFeatureList();
  elFeatModal.hidden = false;
  elFeatBody.scrollTop = 0;
}

function closeFeatureDialog() {
  if (elFeatModal.hidden) return;
  elFeatModal.hidden = true;
  elBtnFeatures.focus();
}

elBtnFeatures.addEventListener("click", () => {
  if (elFeatModal.hidden) openFeatureDialog();
  else closeFeatureDialog();
});
elFeatDone.addEventListener("click", closeFeatureDialog);
elFeatModal.addEventListener("click", (e) => {
  if (e.target === elFeatModal) closeFeatureDialog();
});

elFeatReset.addEventListener("click", () => {
  enabledFeatures = defaultKeys();
  persistFeatures();
  applyFeatures();
  renderFeatureList();
  setHint("已恢复推荐配置（新装为简洁，已有图库为专业）。");
});

/**
 * 当前挡在最前面的弹窗（含它的关闭动作）。
 *
 * 快捷键和拖放都要先问一句：弹窗开着时，键盘与鼠标都属于弹窗，不能落到背后的网格上。
 * 以前只挡了「导出」「清理」，在别处按 1 会顺手给背景照片打一星；拖文件进来则直接换库。
 */
function openModalEntry(): [HTMLElement, () => void] | null {
  const modals: Array<[HTMLElement, () => void]> = [
    [elExportModal, closeExportDialog],
    [elCacheModal, closeCacheDialog],
    [elSimilarModal, closeSimilarDialog],
    [elCompareModal, closeCompareDialog],
    [elScopeModal, closeScopeModal],
    [elOffsetModal, () => { elOffsetModal.hidden = true; }],
    [elFeatModal, closeFeatureDialog],
    [elShortcutsModal, closeShortcutsDialog],
  ];
  return modals.find(([el]) => !el.hidden) ?? null;
}

for (const btn of elFeatPresetButtons) {
  btn.addEventListener("click", () => {
    const preset = btn.dataset.preset;
    if (preset === "simple" || preset === "pro") applyPreset(preset);
    renderFeatureList();
  });
}

// 委托一次：列表重绘也不用重新绑监听
elFeatBody.addEventListener("change", (e) => {
  const input = e.target as HTMLInputElement;
  if (input.type !== "checkbox" || !input.dataset.key) return;
  setFeature(input.dataset.key, input.checked);
  const row = input.closest<HTMLElement>(".feat-row");
  row?.classList.toggle("is-on", input.checked);
});

elColsMinus.addEventListener("click", () => {
  const cur = colsByMode[uiMode] ?? gridColumns();
  setCols(Math.max(MIN_COLS, cur - 1));
});
elColsPlus.addEventListener("click", () => {
  const cur = colsByMode[uiMode] ?? gridColumns();
  setCols(Math.min(MAX_COLS, cur + 1));
});
elColsValue.addEventListener("click", () => setCols(null));

/** 全新安装才弹一次；升级用户不该被弹窗打断。 */
function showWelcomeIfNeeded() {
  if (localStorage.getItem(WELCOME_KEY) === "1" || localStorage.getItem(ROOT_KEY)) return;
  elWelcome.hidden = false;
}

function closeWelcome() {
  elWelcome.hidden = true;
  localStorage.setItem(WELCOME_KEY, "1");
}

elWelcomeOk.addEventListener("click", closeWelcome);
elWelcome.addEventListener("click", (e) => {
  if (e.target === elWelcome) closeWelcome();
});

/** 鼠标停在哪张卡片上：键盘标记的默认目标。事件委托，几千张卡片只挂一个监听器。 */
let hoverCardId: number | null = null;
function setHoverCard(id: number | null) {
  if (hoverCardId === id) return;
  if (hoverCardId !== null) {
    elGrid
      .querySelector<HTMLElement>(`.card[data-id="${hoverCardId}"]`)
      ?.removeAttribute("data-hover");
  }
  hoverCardId = id;
  if (id !== null) {
    elGrid.querySelector<HTMLElement>(`.card[data-id="${id}"]`)?.setAttribute("data-hover", "1");
  }
}

elGrid.addEventListener("pointerover", (e) => {
  const card = (e.target as HTMLElement).closest<HTMLElement>(".card");
  setHoverCard(card ? Number(card.dataset.id) || null : null);
});
elGrid.addEventListener("pointerleave", () => setHoverCard(null));

/**
 * 这一次标记落在谁身上。
 *
 * 大图打开时就是眼前这一张：在大图里，你只可能在判断这一张，
 * 让它去操作背后被选中的那一批是反直觉的，而且看不见后果。
 * 网格里优先看鼠标停在哪张——省掉「先点一下小图再按数字」这一步；
 * 选中一批时则按批量意图走，别被鼠标位置顶掉。
 */
function markTargets(): number[] {
  if (!elLoupe.hidden) {
    const c = items[loupeIndex];
    return c ? [c.id] : [];
  }
  if (selection.size > 1) return [...selection];
  if (hoverCardId !== null) return [hoverCardId];
  return [...selection];
}

/** 一张卡片在当前筛选下还应该出现吗。只在筛选涉及选片状态时才需要问。 */
function stillMatches(c: PairCard): boolean {
  if (filter.decision.size > 0) {
    const ok = [...filter.decision].some((d) =>
      d === "marked" ? c.decision !== "none" : c.decision === d
    );
    if (!ok) return false;
  }
  if (filter.stars.size > 0 && !filter.stars.has(String(c.stars))) return false;
  if (filter.color.size > 0 && !filter.color.has(c.color)) return false;
  return true;
}

/**
 * 把标记过的照片从网格里拿掉。
 *
 * 只在筛选依赖选片状态时调用。这时候「标记」的语义就是「处理完了，别再让我看见」——
 * 一屏一屏地清空，是选片里最爽的一环。
 *
 * 用直接摘 DOM 而不是重新查询：重新查询会把滚动位置和已经解码好的缩略图全丢掉，
 * 连按 P 的时候就会一直闪。
 */
function dropFromView(ids: Set<number>): boolean {
  if (ids.size === 0) return false;

  let removed = 0;
  const kept: PairCard[] = [];
  for (const c of items) {
    if (!ids.has(c.id)) {
      kept.push(c);
      continue;
    }
    const el = cardOf(c.id);
    if (el) {
      nearObserver.unobserve(el);
      farObserver.unobserve(el);
      el.remove();
    }
    itemById.delete(c.id);
    selection.delete(c.id);
    removed += 1;
  }

  if (removed === 0) return false;
  items = kept;
  // 被拿掉的一定是「当前筛选下符合条件」的那些，所以总数直接减就行
  total = Math.max(0, total - removed);
  updateCount();
  return true;
}

function revealCard(id: number) {
  cardOf(id)?.scrollIntoView({ block: "nearest" });
}

/**
 * 网格没填满就继续取下一页。
 *
 * 只在滚动时补页是不够的：「只看未标记」时按几下 P 把当前这屏清空，
 * 网格会变得比窗口还短——这时候不会再有任何滚动事件，
 * 新的照片就永远不出现了，看起来像「没了」。
 */
function fillIfNeeded() {
  if (noMore || loadingPage) return;
  if (elGrid.scrollHeight <= elGrid.clientHeight + 200) {
    void loadMore(renderToken);
  }
}

/**
 * 标记写入串行化。过片现在是乐观的、不等 IPC，连按时会有多个写请求在飞；
 * 排个队保证落库顺序与按键顺序一致，否则撤销栈里的次序会对不上用户看到的画面。
 * 写本身只是单行 upsert，排队不会拖慢界面。
 */
let markWriteTail: Promise<unknown> = Promise.resolve();
function queueMarkWrite<T>(fn: () => Promise<T>): Promise<T> {
  const next = markWriteTail.then(fn, fn);
  markWriteTail = next.catch(() => undefined);
  return next;
}

/**
 * 应用一次标记。`patch` 里没给的项就不动——
 * 这样「只改星级」不会把已经做好的保留/淘汰决定冲掉。
 */
async function applyPatch(patch: Patch, idsOverride?: number[], bulkOverride?: boolean) {
  // idsOverride：批量标记（含还没滚出来的那些），或卡片星级条点名单张。
  // bulkOverride=false 让「卡片上点一下星」走单张分支，不会被当成批量而清空选择。
  const bulk = bulkOverride ?? (idsOverride !== undefined);
  const ids = idsOverride ?? markTargets();
  if (ids.length === 0) {
    setHint("把鼠标停在一张照片上，或单击选中它，再按 P / X / 1-5。", "warn");
    return;
  }

  const inLoupe = !elLoupe.hidden;
  const current = inLoupe ? items[loupeIndex] : undefined;
  const anchorIdx = items.findIndex((c) => c.id === ids[0]);

  // ---- 乐观更新：先把画面改对，再等数据库确认 ----
  const backup: Array<{ c: PairCard; decision: Decision; stars: number; color: string }> = [];
  for (const id of ids) {
    const c = itemById.get(id);
    if (!c) continue;
    backup.push({ c, decision: c.decision, stars: c.stars, color: c.color });

    if (patch.decision !== undefined) {
      c.decision = patch.decision;
      // 「清除」要连星级一起清，否则会留下「未标记但有三颗星」这种看不懂的组合
      if (patch.decision === "none") c.stars = 0;
    }
    if (patch.stars !== undefined) c.stars = patch.stars;
    if (patch.color !== undefined) c.color = patch.color;
  }
  repaint(backup.map((b) => b.c.id));

  // ---- 过片先于落库 ----
  //
  // 以前这段排在 await apply_decision 后面。后端所有命令共用一把
  // Mutex<Connection>，而每次标记还会顺带发一次 library_facets（十几条
  // 全表 GROUP BY）。连按 P 时这些慢查询排成一队，下一个写请求要等前面的
  // 分面让出锁，一次几秒，连按十几张就攒成十几秒画面不动。
  // 乐观更新已经把画面改对了，光标跟着走是安全的；真写失败下面会回滚数据。
  // ---- 处理掉的照片该不该离开当前视图 ----
  const gone = new Set<number>();
  if (filterTracksMarks()) {
    for (const b of backup) if (!stillMatches(b.c)) gone.add(b.c.id);
  }
  const dropped = dropFromView(gone);

  // 批量标记：不动光标、不过片（本来也不是在看某一张），选择清掉收尾
  if (bulk) {
    selection.clear();
    syncSelection();
    setHint(`已${labelForPatch(patch, ids.length)} —— ⌘Z 可整批撤销`);
  } else {
    // ---- 自动前进 ----
    // 保留/淘汰＝过片：一个键处理一张，手不离开键盘，这是选片真正的手感所在。
    // 打星＝评价：**不前进**。按完 3 星还停在这张上，觉得该给 5 星就再按 5，
    // 反悔了按 0——评价本来就要反复掂量，跳走了还谈什么调整。
    const advance = patch.decision !== undefined;

    if (inLoupe) {
      if (dropped && current && gone.has(current.id)) {
        // 当前这张被筛选拿掉了：它在 items 里被摘除，同一个索引现在就指向下一张。
        // 若它正好是已加载页的最后一张，索引会越界——交给带补页的 stepLoupe(0)，
        // 不能用 Math.min 钳回去（那会倒退到看过的上一张，还绕过了补页）。
        // 已经是全库最后一张、后面确实没有了，就退出大图，别停在已移除的那张上。
        if (items.length === 0 || (loupeIndex >= items.length && noMore)) closeLoupe();
        else stepLoupe(0);
      } else if (advance) {
        stepLoupe(1);
      } else {
        // 停在原地：刷新大图上的星级显示，按钮点亮状态跟着走
        const c = items[loupeIndex];
        if (c) paintLoupeMark(c);
        setHint(
          c && c.stars > 0
            ? `${"★".repeat(c.stars)} —— 再按 1-5 可调整，按 0 清除`
            : "已清除星级",
        );
      }
    } else if (!advance) {
      // 网格里打星同样不挪选中：停在这张上，随时按别的数字调整
      syncSelection();
      if (ids.length === 1) {
        const c = itemById.get(ids[0]);
        if (c) {
          setHint(
            c.stars > 0
              ? `${"★".repeat(c.stars)} —— 再按 1-5 可调整，按 0 清除`
              : "已清除星级",
          );
        }
      }
    } else {
      const single = ids.length === 1;
      const next = single ? (dropped ? anchorIdx : anchorIdx + 1) : -1;
      selection.clear();
      if (next >= 0 && next < items.length) {
        selection.add(items[next].id);
        selAnchor = items[next].id;
        revealCard(items[next].id);
      }
      syncSelection();
    }
  }

  // ---- 落库（后台，完全不挡上面的过片） ----
  try {
    await queueMarkWrite(() =>
      invoke<number>("apply_decision", {
        ids,
        decision: patch.decision ?? null,
        // 「清除标记」连星级一起清（界面上就是这么显示的），不写库的话重载后星级会冒回来
        stars: patch.stars ?? (patch.decision === "none" ? 0 : null),
        // 色标走不了「不传就不动」这条路：传 undefined 会被序列化丢掉，
        // 前端 `patch.color` 为 undefined 时就是「别动」，所以这里显式给 null
        color: patch.color ?? null,
      }),
    );
  } catch (e) {
    for (const b of backup) {
      b.c.decision = b.decision;
      b.c.stars = b.stars;
      b.c.color = b.color;
    }
    repaint(backup.map((b) => b.c.id));
    setHint(`标记没能保存：${String(e)}`, "error");
    return;
  }

  // 落库成功才进撤销栈：没写进去的操作撤销了也没意义
  pushUndo(
    labelForPatch(patch, ids.length),
    backup.map((b) => ({
      id: b.c.id,
      decision: b.decision,
      stars: b.stars,
      color: b.color,
    })),
  );

  // 侧栏计数跟着动。内部会合并连续过片，只查一次，不再排队抢锁。
  refreshFacetCounts();
  // 有卡片被筛选摘掉了，网格可能补不满——但必须等库写完再补页，
  // 否则「只看未标记」会把刚标记的那张又从库里捞回来。
  if (dropped) fillIfNeeded();
}

function applyDecision(d: Decision) {
  void applyPatch({ decision: d });
}

function applyStars(n: number) {
  void applyPatch({ stars: n });
}

/**
 * 设色标。已经在同一个色标上的话就取消——不然「标错了」要眼睁睁看着它变回去还得按别的键。
 * 一次可以在多选的一批上用，也可以在大图里用。
 */
function applyColor(key: string) {
  // markTargets 在大图里就是眼前这一张，在网格里是选中的一批，不必分两套
  const ids = markTargets();
  const allSame = ids.length > 0 && ids.every((id) => itemById.get(id)?.color === key);
  void applyPatch({ color: allSame ? "" : key });
}

// ---- 批量标记：对当前筛选出来的每一张 ----

function closeBulkMenu() {
  elBulkMenu.hidden = true;
  elBtnBulk.setAttribute("aria-expanded", "false");
}

elBtnBulk.addEventListener("click", (e) => {
  e.stopPropagation();
  const open = elBulkMenu.hidden;
  elBulkMenu.hidden = !open;
  elBtnBulk.setAttribute("aria-expanded", String(open));
});

// 点菜单外面就收起——浮层叠在网格上，不收会一直挡着
document.addEventListener("click", (e) => {
  if (!elBulkMenu.hidden && !elBulk.contains(e.target as Node)) closeBulkMenu();
});

elBulkMenu.addEventListener("click", (e) => {
  const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-bulk]");
  if (!btn) return;
  closeBulkMenu();
  void bulkMark(
    btn.dataset.bulk === "stars"
      ? { stars: Number(btn.dataset.value) }
      : { decision: btn.dataset.bulk as Decision },
  );
});

/**
 * 对当前筛选条件下的**全部**照片执行一次标记。
 *
 * 走的是和单张标记同一条 apply_decision，所以撤销栈里记的是这一整批的旧值，
 * 一次 ⌘Z 全部退回；侧栏计数、进度也跟着动。
 */
async function bulkMark(patch: Patch) {
  let ids: number[];
  try {
    ids = await allMatchingIds();
  } catch (e) {
    setHint(`取不到当前筛选的照片：${String(e)}`, "error");
    return;
  }
  if (ids.length === 0) {
    setHint("当前筛选下没有照片，先放宽条件再批量标记。", "warn");
    return;
  }
  setHint(`正在对 ${ids.length} 张执行${labelForPatch(patch, ids.length)}…`);
  await applyPatch(patch, ids);
}

// ---- 撤销 ----

function labelForPatch(patch: Patch, n: number): string {
  const many = n > 1 ? ` ${n} 张` : "";
  if (patch.decision === "keep") return `保留${many}`;
  if (patch.decision === "reject") return `淘汰${many}`;
  if (patch.decision === "none") return `清除标记${many}`;
  if (patch.stars !== undefined) {
    return patch.stars > 0 ? `${patch.stars} 星${many}` : `清除星级${many}`;
  }
  if (patch.color !== undefined) {
    return patch.color === ""
      ? `清除色标${many}`
      : `标${findColor(patch.color)?.label ?? patch.color}${many}`;
  }
  return `标记${many}`;
}

function pushUndo(label: string, before: UndoItem[], after?: UndoItem[]) {
  if (before.length === 0) return;
  undoStack.push({ label, before, after });
  if (undoStack.length > UNDO_LIMIT) undoStack.shift();
  // 有了新操作，之前那条「往前一步」的路就作废了
  redoStack.length = 0;
  updateUndoRedo();
}

function clearUndo() {
  undoStack.length = 0;
  redoStack.length = 0;
  updateUndoRedo();
}

function updateUndoRedo() {
  const topUndo = undoStack[undoStack.length - 1];
  elBtnUndo.disabled = !topUndo;
  elBtnUndo.title = topUndo
    ? `撤销：${topUndo.label}（⌘Z / Ctrl+Z）`
    : "没有可撤销的标记操作（⌘Z / Ctrl+Z）";

  const topRedo = redoStack[redoStack.length - 1];
  elBtnRedo.disabled = !topRedo;
  elBtnRedo.title = topRedo
    ? `重做：${topRedo.label}（⇧⌘Z / Ctrl+Shift+Z）`
    : "没有可重做的操作（⇧⌘Z / Ctrl+Shift+Z）";
}

/**
 * 在两个栈之间挪一步：把 from 顶上那批值写回库，同时把「写之前的样子」压进 to。
 *
 * 撤销和重做其实是同一件事的两个方向（都是「把某批旧值写回去」），
 * 所以只写一份代码，靠传参区分方向。
 */
async function moveStack(from: UndoEntry[], to: UndoEntry[], verb: string) {
  const entry = from.pop();
  updateUndoRedo();
  if (!entry) {
    setHint(verb === "撤销" ? "没有可撤销的标记操作。" : "没有可重做的操作。", "warn");
    return;
  }

  // 反向一步要用的值：这几项现在的样子。主网格没加载到这些照片时 itemById
  // 里没有，退回用 entry.after（上一步写进去的值），否则重做会变成空操作。
  const inverse: UndoItem[] = entry.before.map((it) => {
    const c = itemById.get(it.id);
    const a = entry.after?.find((x) => x.id === it.id);
    return {
      id: it.id,
      decision: it.decision !== null ? (c?.decision ?? a?.decision ?? null) : null,
      stars: it.stars !== null ? (c?.stars ?? a?.stars ?? null) : null,
      color: it.color !== null ? (c?.color ?? a?.color ?? null) : null,
    };
  });

  // 旧值相同的归成一批，一次调用写完——批量标记时不至于一张一个来回
  const groups = new Map<
    string,
    { ids: number[]; decision: Decision | null; stars: number | null; color: string | null }
  >();
  for (const it of entry.before) {
    const key = `${it.decision}|${it.stars}|${it.color}`;
    let g = groups.get(key);
    if (!g) {
      g = { ids: [], decision: it.decision, stars: it.stars, color: it.color };
      groups.set(key, g);
    }
    g.ids.push(it.id);
  }

  try {
    for (const g of groups.values()) {
      await invoke<number>("apply_decision", {
        ids: g.ids,
        decision: g.decision,
        stars: g.stars,
        color: g.color,
      });
    }
  } catch (e) {
    // 没走成就塞回去，别把这一步弄丢
    from.push(entry);
    updateUndoRedo();
    setHint(`${verb}失败：${String(e)}`, "error");
    return;
  }

  to.push({ label: entry.label, before: inverse, after: entry.before });
  if (to.length > UNDO_LIMIT) to.shift();
  updateUndoRedo();

  // 库已经改过去了，但内存里的卡片要跟着变，否则界面还是旧的
  let missing = false;
  for (const it of entry.before) {
    const c = itemById.get(it.id);
    if (!c) {
      missing = true;
      continue;
    }
    if (it.decision !== null) c.decision = it.decision;
    if (it.stars !== null) c.stars = it.stars;
    // 注意不能用 truthy 判断：空串是「清掉了色标」这种有值的情况
    if (it.color !== null) c.color = it.color;
  }
  repaint(entry.before.map((it) => it.id));
  refreshFacetCounts();

  // 有卡片已经不在当前视图里（被筛选挪走了），重新按库里的状态铺一遍最省事
  if (missing) await reload({ keepView: true });

  if (!elLoupe.hidden) {
    const c = items[loupeIndex];
    if (c) paintLoupeMark(c);
  } else {
    // 网格里把光标放回刚动过的那张：退回来了什么，一眼能看到
    const first = entry.before.find((it) => itemById.has(it.id));
    if (first) {
      selection.clear();
      selection.add(first.id);
      selAnchor = first.id;
      syncSelection();
      revealCard(first.id);
    }
  }

  setHint(`已${verb}：${entry.label}`);
}

function undoLast() {
  return moveStack(undoStack, redoStack, "撤销");
}

function redoLast() {
  return moveStack(redoStack, undoStack, "重做");
}

// ---- 操作栏与网格的事件绑定 ----

elBtnKeep.addEventListener("click", () => applyDecision("keep"));
elBtnReject.addEventListener("click", () => applyDecision("reject"));
elBtnUnmark.addEventListener("click", () => applyDecision("none"));
elLoupeKeep.addEventListener("click", () => applyDecision("keep"));
elLoupeReject.addEventListener("click", () => applyDecision("reject"));
elLoupeUnmark.addEventListener("click", () => applyDecision("none"));

elStars.addEventListener("click", (e) => {
  const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-stars]");
  if (!btn?.dataset.stars) return;
  applyStars(Number(btn.dataset.stars));
});

// 大图里的星按钮：markTargets 在大图打开时就是当前这一张，
// 所以点哪儿改的就是眼前这张——打完不跳走，接着点就能调整。
elLoupeStars.addEventListener("click", (e) => {
  const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-stars]");
  if (!btn?.dataset.stars) return;
  applyStars(Number(btn.dataset.stars));
});

// 大图里的色标按钮。已经在那个色上就取消——点第二次是「撤销刚才那下」，
// 否则取消只能靠别的键，手要多动一步。
elLoupeColors.addEventListener("click", (e) => {
  const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-color]");
  if (!btn?.dataset.color) return;
  const key = btn.dataset.color;
  const c = items[loupeIndex];
  applyColor(c && c.color === key ? "" : key);
});

elBtnSelectAll.addEventListener("click", () => void selectAll());
elBtnInvert.addEventListener("click", () => void invertSelection());
elBtnSelectNone.addEventListener("click", clearSelection);

elGrid.addEventListener("click", (e) => {
  const target = e.target as HTMLElement;

  // 卡片上的星级条：点哪颗星就给这张打几星，不必先选中、更不必开大图。
  // 走 applyPatch 的普通单张分支（bulkOverride=false），复用乐观更新与撤销栈。
  const rateBtn = target.closest<HTMLButtonElement>(".card-rate button[data-rate]");
  if (rateBtn) {
    const rateCard = rateBtn.closest<HTMLElement>(".card");
    const rateId = Number(rateCard?.dataset.id);
    const n = Number(rateBtn.dataset.rate);
    if (rateId && !Number.isNaN(n)) {
      e.stopPropagation();
      void applyPatch({ stars: n }, [rateId], false);
    }
    return;
  }

  const card = target.closest<HTMLElement>(".card");
  if (!card) return;
  const id = Number(card.dataset.id);
  if (!id) return;

  if (e.metaKey || e.ctrlKey) toggleSelected(id);
  else if (e.shiftKey) selectRangeTo(id);
  else selectOnly(id);
});

// 双击看大图。单击留给「选中」——选片时选中比看用得频繁得多，
// 而看大图另外还有回车、空格两条路。
elGrid.addEventListener("dblclick", (e) => {
  // 连点星级条不该顺手打开大图
  if ((e.target as HTMLElement).closest(".card-rate")) return;
  const card = (e.target as HTMLElement).closest<HTMLElement>(".card");
  if (!card) return;
  const idx = items.findIndex((c) => String(c.id) === card.dataset.id);
  if (idx >= 0) void openLoupe(idx);
});

// ---------------------------------------------------------------------------
// 导出
//
// 「选完之后呢？」——这是选片必须回答的问题。答案是一份复制出来的好片，
// 加一份清单。**不动原片**：不删、不移、不改名。淘汰的照片也只是被记下来，
// 真正要删的时候由你自己动手；那张照片只被拍过一次，程序没有资格替你决定。
// ---------------------------------------------------------------------------

let lastExport: ExportSummary | null = null;

function currentChoice(group: HTMLElement): string {
  return group.querySelector<HTMLInputElement>("input:checked")?.value ?? "";
}

/** beside 模式不用选目录，按钮文案得跟着模式走，别让用户去点一个不存在的目录框。 */
function exportConfirmLabel(): string {
  return currentChoice(elExportMode) === "beside" ? "直接导出" : "选择文件夹并导出";
}

function syncExportModeUi() {
  const mode = currentChoice(elExportMode);
  const beside = mode === "beside";
  elExportFolderField.hidden = !beside;
  // list 模式整件事就是出清单，开关没有意义，藏起来免得让人以为能关掉
  elExportManifestField.hidden = mode === "list";
  elExportConfirm.textContent = exportConfirmLabel();
}

elExportFolder.value = localStorage.getItem(EXPORT_FOLDER_KEY)?.trim() || "精选";
elExportFolder.addEventListener("change", () => {
  const name = elExportFolder.value.trim();
  if (name) localStorage.setItem(EXPORT_FOLDER_KEY, name);
});
elExportMode.addEventListener("change", syncExportModeUi);
syncExportModeUi();

function escapeHtml(s: string): string {
  return s.replace(/[&<>"]/g, (c) =>
    c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : "&quot;"
  );
}

function showExportResult(html: string) {
  elExportResult.innerHTML = html;
  elExportResult.hidden = false;
}

function showExportProgress(p: ExportProgress) {
  const label =
    p.phase === "copying" ? "正在复制文件" : p.phase === "manifest" ? "正在写清单" : "正在整理";

  if (p.total > 0) {
    elExportFill.classList.remove("is-indeterminate");
    elExportFill.style.width = `${Math.round((p.done / p.total) * 100)}%`;
    elExportProgressText.textContent = `${label} ${p.done.toLocaleString()} / ${p.total.toLocaleString()}`;
  } else {
    elExportFill.classList.add("is-indeterminate");
    elExportProgressText.textContent = label;
  }
}

async function openExportDialog() {
  let facets: LibraryFacets | null = null;
  try {
    facets = await invoke<LibraryFacets>("library_facets", { roots: currentRoots() });
  } catch {
    // 选项还能用，但计数全空会让人以为「一张都没标」，得说一声
    setHint("导出选项的张数没读到，选项仍可正常导出。", "warn");
  }
  const count = (key: string) => facets?.decisions.find((d) => d.key === key)?.count ?? 0;
  const fmt = (n: number) => `${n.toLocaleString()} 张`;

  const keep = count("keep");
  const reject = count("reject");
  elNoteKeep.textContent = fmt(keep);
  elNoteReject.textContent = fmt(reject);
  elNoteMarked.textContent = fmt(keep + reject);
  // 「全部」跟着当前筛选走，所以这里给的是筛选后的总数
  elNoteAll.textContent = total > 0 ? fmt(total) : "";

  // 勾了照片就把「当前选中的」摆在第一项并默认选中——这是最常用的那一条路
  const picked = Array.from(selection).filter((id) => itemById.has(id));
  elChoiceSelected.hidden = picked.length === 0;
  elNoteSelected.textContent = picked.length > 0 ? fmt(picked.length) : "";
  const scopeInputs = elExportScope.querySelectorAll<HTMLInputElement>('input[name="scope"]');
  for (const input of scopeInputs) {
    input.checked =
      picked.length > 0 ? input.value === "selected" : input.value === "keep";
  }

  elExportProgress.hidden = true;
  elExportResult.hidden = true;
  elExportReveal.hidden = true;
  syncExportModeUi();
  // 只有图库真的是空的才没得导——「全部」这一项任何时候都能用；
  // 图库空但网格里有选中项（极端情况）也允许导出
  elExportConfirm.disabled = total === 0 && picked.length === 0;
  elExportModal.hidden = false;
}

function closeExportDialog() {
  elExportModal.hidden = true;
}

elBtnExport.addEventListener("click", () => void openExportDialog());
elExportCancel.addEventListener("click", closeExportDialog);
elExportModal.addEventListener("click", (e) => {
  if (e.target === elExportModal) closeExportDialog();
});

elExportReveal.addEventListener("click", () => {
  if (!lastExport) return;
  // 有清单就选出来；没勾清单时退回到第一个目标目录，
  // 免得默认不写 CSV 之后连导出结果都打不开看。
  const target = lastExport.manifest || lastExport.dirs[0] || "";
  if (!target) return;
  void revealItemInDir(target).catch(() => {
    setHint(`位置在：${target}`);
  });
});

elExportConfirm.addEventListener("click", () => {
  void runExport();
});

async function runExport() {
  const scope = currentChoice(elExportScope);
  const mode = currentChoice(elExportMode);
  const files = currentChoice(elExportFiles) || "both";
  const template = elExportTemplate.value.trim() || "{name}";
  const beside = mode === "beside";
  const folder = beside ? elExportFolder.value.trim() || "精选" : "";
  const manifest = mode === "list" || elExportManifest.checked;
  if (!scope || !mode) return;

  // 必须先禁用再弹目录框：open() 是异步的，等它返回才禁用的话，
  // 连点两下会弹出两个目录框、跑两次导出。beside 模式没有目录框，直接开跑。
  if (elExportConfirm.disabled) return;
  elExportConfirm.disabled = true;
  let dest = "";
  if (beside) {
    localStorage.setItem(EXPORT_FOLDER_KEY, folder);
  } else {
    const picked = await open({ directory: true, multiple: false, title: "导出到哪个文件夹" });
    if (typeof picked !== "string") {
      elExportConfirm.disabled = false;
      return;
    }
    dest = picked;
  }

  elExportProgress.hidden = false;
  elExportResult.hidden = true;
  elExportReveal.hidden = true;
  elExportFill.classList.add("is-indeterminate");
  elExportFill.style.width = "0%";
  elExportProgressText.textContent = "正在整理…";

  // 「当前选中的」是显式的一串 id，勾了什么就导出什么；其余筛选条件继续生效，
  // 选中项本来就在当前视图里，叠加不会把它们筛掉。
  // 「当前筛选下的全部照片」必须完整沿用当前筛选（含侧栏的选片状态）——
  // 这一项显示的张数就是筛选后的网格总数，少传一层条件就会把没标的片子一起导出去。
  // 「保留的 / 淘汰的 / 全部已标记」是按状态另选范围，计数来自当前文件夹，
  // 所以只替换 decisions 这一维，日期、机身、搜索等条件仍照旧生效（「把这一天的保留都导出」）。
  const onlyIds = scope === "selected" ? Array.from(selection).filter((id) => itemById.has(id)) : null;
  const base = currentFilterPayload();
  const filter =
    onlyIds && onlyIds.length > 0
      ? { ...base, decisions: [], ids: onlyIds }
      : scope === "all"
        ? base
        : { ...base, decisions: [scope] };

  try {
    const summary = await invoke<ExportSummary>("export_selection", {
      filter,
      dest,
      mode,
      scope: files,
      template,
      folder,
      manifest,
    });
    lastExport = summary;

    const lines: string[] = [];
    if (mode !== "list") {
      lines.push(
        `复制了 <strong>${summary.copied.toLocaleString()}</strong> 个文件（${fmtBytes(summary.bytes)}），` +
          `涉及 <strong>${summary.photos.toLocaleString()}</strong> 张照片`
      );
      if (summary.skipped > 0) {
        lines.push(
          `跳过 <strong>${summary.skipped.toLocaleString()}</strong> 个：目标文件夹里已经有同样大小的同名文件`
        );
      }
      if (summary.failed > 0) {
        lines.push(`<strong>${summary.failed.toLocaleString()}</strong> 个复制失败，原片还在原处`);
      }
    } else {
      lines.push(`清单里共 <strong>${summary.photos.toLocaleString()}</strong> 张照片，没有复制文件`);
    }
    if (beside) {
      lines.push(
        `分别写进 <strong>${summary.dirs.length}</strong> 个「${escapeHtml(folder)}」文件夹`
      );
    }
    if (summary.manifests.length > 0) {
      const label = beside
        ? `清单 ${summary.manifests.length} 份（每个文件夹一份），第一份：`
        : "清单：";
      lines.push(`${label}<span class="result-path">${escapeHtml(summary.manifest)}</span>`);
    } else if (summary.files > 0) {
      lines.push("未生成清单（需要的话在导出选项里勾选）");
    } else if (summary.photos > 0) {
      lines.push(
        `这 <strong>${summary.photos.toLocaleString()}</strong> 张照片的原文件已经不在磁盘上，没生成清单`
      );
    } else {
      lines.push("这次没有可导出的文件，也没有生成清单");
    }
    showExportResult(lines.join("<br>"));
    elExportReveal.textContent =
      beside && summary.manifests.length > 0 ? "打开第一份清单所在文件夹" : "打开目标文件夹";
    // 一个文件都没落到磁盘、也没有清单时，别给一个点了没东西看的按钮
    elExportReveal.hidden = summary.files === 0 && summary.manifests.length === 0;
    setHint(`导出完成（用时 ${(summary.elapsedMs / 1000).toFixed(1)} 秒）。原片一张没动。`);
  } catch (e) {
    showExportResult(`导出失败：${escapeHtml(String(e))}`);
  } finally {
    elExportProgress.hidden = true;
    elExportFill.classList.remove("is-indeterminate");
    elExportConfirm.disabled = false;
    elExportConfirm.textContent = "再导出一次";
  }
}

// ---------------------------------------------------------------------------
// 连拍分组 + 对比挑选
//
// 按拍摄时间把相近的几张聚成一组，点进去并排看。默认点一张只切换这一张，
// 同一组想留几张都行；Shift + 点（或 Shift + 数字）才是老行为：只留这一张、
// 其余淘汰；「清空本组」把整组回到未标记。
// 后端 decisions 以 pair_key 为主键，压根没有「一组只能一个 keep」的约束，
// 所以这里改的是产品语义，不用动数据库，也不用动导出。
// ---------------------------------------------------------------------------

function currentGap(): number {
  const v = currentChoice(elSimilarGap);
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 3;
}

async function openSimilarDialog() {
  if (total === 0) {
    setHint("先选择一个装有 NEF / JPG 的文件夹，再来看连拍分组。", "warn");
    return;
  }
  elSimilarList.replaceChildren();
  elSimilarEmpty.hidden = true;
  elSimilarNote.textContent = "正在按拍摄时间聚类…";
  elSimilarModal.hidden = false;
  await refreshSimilarGroups();
}

async function refreshSimilarGroups() {
  try {
    const groups = await invoke<SimilarGroup[]>("similar_groups", {
      filter: currentFilterPayload(),
      gapSecs: currentGap(),
    });
    renderSimilarGroups(groups);
  } catch (e) {
    elSimilarNote.textContent = `连拍分组失败：${String(e)}`;
    elSimilarList.replaceChildren();
  }
}

function renderSimilarGroups(groups: SimilarGroup[]) {
  elSimilarList.replaceChildren();
  if (groups.length === 0) {
    elSimilarEmpty.hidden = false;
    elSimilarNote.textContent = "";
    return;
  }

  let totalPhotos = 0;
  let totalKept = 0;
  for (const g of groups) {
    totalPhotos += g.size;
    totalKept += g.members.filter((m) => m.decision === "keep").length;
  }
  elSimilarNote.textContent =
    `${groups.length} 组 · 涉及 ${totalPhotos} 张` +
    (totalKept > 0 ? ` · 已保留 ${totalKept} 张` : "");

  for (const g of groups) {
    const kept = g.members.filter((m) => m.decision === "keep").length;
    const card = document.createElement("div");
    card.className = "similar-card";

    const head = document.createElement("div");
    head.className = "similar-head";
    const span = g.spanSecs > 0 ? ` · 跨度 ${g.spanSecs}s` : "";
    const keptText = kept > 0 ? ` · 已留 ${kept} 张` : "";
    head.innerHTML =
      `<span class="similar-time">${escapeHtml(g.startText ?? "时间未知")}</span>` +
      `<span class="similar-count">${g.size} 张${span}${keptText}</span>`;
    card.appendChild(head);

    const strip = document.createElement("div");
    strip.className = "similar-strip";
    for (const m of g.members) {
      const cell = document.createElement("button");
      cell.type = "button";
      cell.className = "similar-cell" + (m.decision === "keep" ? " is-kept" : "");
      cell.title = `${m.name}\n${m.timeText ?? ""}`;
      const img = document.createElement("img");
      img.alt = m.name;
      img.loading = "lazy";
      cell.appendChild(img);
      // 缩略图按 id 取，命中前端缓存就不重复请求
      void loadThumb(m.id, 512).then((p) => {
        img.src = p.dataUrl;
      });
      strip.appendChild(cell);
    }
    card.appendChild(strip);

    const actions = document.createElement("div");
    actions.className = "similar-actions";
    const compareBtn = document.createElement("button");
    compareBtn.type = "button";
    compareBtn.className = "btn btn-primary";
    compareBtn.textContent = "对比挑选";
    compareBtn.addEventListener("click", () => openCompare(g));
    actions.appendChild(compareBtn);
    card.appendChild(actions);

    elSimilarList.appendChild(card);
  }
}

let compareGroup: SimilarGroup | null = null;

/** 只改一个格子的高亮与角标，别整组重画（大组重画会闪）。 */
function setCompareBadge(cell: HTMLElement, kept: boolean) {
  cell.classList.toggle("is-kept", kept);
  const old = cell.querySelector(".compare-badge");
  if (kept && !old) {
    const badge = document.createElement("span");
    badge.className = "compare-badge";
    badge.textContent = "已留";
    cell.appendChild(badge);
  } else if (!kept && old) {
    old.remove();
  }
}

function paintComparePatch(patch: { id: number; decision: Decision | null }[]) {
  for (const p of patch) {
    const cell = elCompareGrid.querySelector<HTMLElement>(`[data-id="${p.id}"]`);
    if (cell) setCompareBadge(cell, p.decision === "keep");
  }
}

function updateCompareStatus(group: SimilarGroup) {
  const kept = group.members.filter((m) => m.decision === "keep").length;
  elCompareStatus.textContent =
    kept > 0 ? `已保留 ${kept} 张 · 还可以继续加选` : "尚未保留任何一张";
}

function openCompare(group: SimilarGroup) {
  compareGroup = group;
  elCompareGrid.replaceChildren();
  elCompareModal.hidden = false;
  updateCompareStatus(group);

  group.members.forEach((m, i) => {
    const tile = document.createElement("button");
    tile.type = "button";
    tile.className = "compare-tile";
    tile.dataset.id = String(m.id);

    const img = document.createElement("img");
    img.alt = m.name;
    tile.appendChild(img);
    void loadThumb(m.id, 1600).then((p) => {
      img.src = p.dataUrl;
    });

    const num = document.createElement("span");
    num.className = "compare-num";
    num.textContent = String(i + 1);
    tile.appendChild(num);

    const name = document.createElement("span");
    name.className = "compare-name";
    name.textContent = m.name;
    tile.appendChild(name);

    setCompareBadge(tile, m.decision === "keep");
    tile.addEventListener("click", (e) => {
      void pickInGroup(group, m.id, e.shiftKey ? "solo" : "toggle");
    });
    elCompareGrid.appendChild(tile);
  });
}

type CompareAction = "toggle" | "solo" | "clear";

/**
 * 对比视图里的一次标记。默认只切换被点那一张，同一组可以留任意多张：
 *   - 已是 keep → 回到 none（只取消这一张，不碰同组其它）
 *   - none / reject → keep（旧版本留下的 reject 也能直接点回来）
 * solo 是老行为「只留一张、其余淘汰」；clear 把整组回到未标记。
 *
 * patch 只装真正要改的行。以前每点一次都把整组重写一遍，多选之后既浪费
 * 又会在撤销栈里塞满没动过的照片。写入走 queueMarkWrite，和主网格的连续
 * 过片排同一条队，侧栏计数才不会查在写前面。
 */
async function pickInGroup(
  group: SimilarGroup,
  pickId: number | null,
  action: CompareAction = "toggle",
) {
  const picked = group.members.find((m) => m.id === pickId);
  if (action !== "clear" && !picked) return;

  let patch: { id: number; decision: Decision }[];
  if (action === "clear") {
    patch = group.members
      .filter((m) => m.decision !== "none")
      .map((m) => ({ id: m.id, decision: "none" }));
  } else if (action === "solo") {
    patch = group.members.map((m) => ({
      id: m.id,
      decision: m.id === pickId ? ("keep" as const) : ("reject" as const),
    }));
  } else {
    patch = [{ id: picked!.id, decision: picked!.decision === "keep" ? "none" : "keep" }];
  }
  if (patch.length === 0) {
    setHint("这一组还没有需要改动的标记。", "warn");
    return;
  }

  // 撤销只记被改动的这些行；星级与色标没动，记 null 让撤销别碰它们
  const before: UndoItem[] = patch.map((p) => ({
    id: p.id,
    decision: group.members.find((m) => m.id === p.id)!.decision as Decision,
    stars: null,
    color: null,
  }));
  const after: UndoItem[] = patch.map((p) => ({
    id: p.id,
    decision: p.decision,
    stars: null,
    color: null,
  }));
  const label =
    action === "clear" ? "清空连拍组标记" : action === "solo" ? "连拍只留一张" : "连拍保留标记";

  // 乐观更新，避免一张张闪
  paintComparePatch(patch);

  try {
    await queueMarkWrite(async () => {
      // 同一次操作里 decision 相同的合并成一次 IPC：solo 时几十张只要两次
      const byDecision = new Map<Decision, number[]>();
      for (const p of patch) {
        const list = byDecision.get(p.decision) ?? [];
        list.push(p.id);
        byDecision.set(p.decision, list);
      }
      for (const [decision, ids] of byDecision) {
        await invoke<number>("apply_decision", { ids, decision, stars: null });
      }
    });

    for (const p of patch) {
      const m = group.members.find((x) => x.id === p.id);
      if (m) m.decision = p.decision;
      // 主网格里可能有同一张，状态要跟着变，否则关掉弹窗看到的还是旧标记
      const c = itemById.get(p.id);
      if (c) c.decision = p.decision;
    }
    repaint(patch.map((p) => p.id));
    updateCompareStatus(group);
    pushUndo(label, before, after);
    refreshFacetCounts();
  } catch (e) {
    // 落库失败就撤回乐观更新，别留下和数据库不一致的绿框
    paintComparePatch(before.map((b) => ({ id: b.id, decision: b.decision })));
    setHint(`标记没能保存：${String(e)}`, "error");
  }
}

function closeSimilarDialog() {
  elSimilarModal.hidden = true;
}

function closeCompareDialog() {
  elCompareModal.hidden = true;
  compareGroup = null;
  // 关掉对比时把连拍列表的「已挑 N」刷新一下（缩略图走前端缓存，开销很小）
  void refreshSimilarGroups();
}

elBtnSimilar.addEventListener("click", () => void openSimilarDialog());
elBtnUndo.addEventListener("click", () => void undoLast());
elBtnRedo.addEventListener("click", () => void redoLast());
elSimilarClose.addEventListener("click", closeSimilarDialog);
elSimilarModal.addEventListener("click", (e) => {
  if (e.target === elSimilarModal) closeSimilarDialog();
});
elSimilarGap.addEventListener("change", () => void refreshSimilarGroups());
elCompareDone.addEventListener("click", closeCompareDialog);
elCompareClear.addEventListener("click", () => {
  if (compareGroup) void pickInGroup(compareGroup, null, "clear");
});
elCompareModal.addEventListener("click", (e) => {
  if (e.target === elCompareModal) closeCompareDialog();
});

// 对比视图里 1–9 对应第几张。用 e.code 才能连 Shift+数字一起认出来：
// Shift+1 的 e.key 是 "!"，Number() 会直接 NaN。Esc 交给全局监听统一关。
document.addEventListener("keydown", (e) => {
  if (elCompareModal.hidden) return;
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const hit = /^(?:Digit|Numpad)([1-9])$/.exec(e.code);
  if (!hit || !compareGroup) return;
  const m = compareGroup.members[Number(hit[1]) - 1];
  if (!m) return;
  e.preventDefault();
  void pickInGroup(compareGroup, m.id, e.shiftKey ? "solo" : "toggle");
});

// ---------------------------------------------------------------------------
// 扫描
// ---------------------------------------------------------------------------

function renderRoot() {
  if (!rootPath) {
    elRootChip.hidden = true;
    elBtnClearLib.hidden = true;
    return;
  }
  elRootChip.hidden = false;
  elBtnClearLib.hidden = false;
  elRootPath.textContent = rootPath;
  elRootPath.title = rootPath;
  elRootPath.parentElement?.setAttribute("title", rootPath);
}

const PHASE_LABEL: Record<ScanProgress["phase"], string> = {
  walking: "正在遍历目录…",
  parsing: "读取元数据",
  writing: "写入索引…",
  stats: "统计配对…",
};

function showProgress(p: ScanProgress) {
  elProgress.hidden = false;
  const label = PHASE_LABEL[p.phase] ?? p.phase;

  if (p.phase === "parsing" && p.total > 0) {
    elProgressFill.classList.remove("is-indeterminate");
    elProgressFill.style.width = `${Math.round((p.done / p.total) * 100)}%`;
    elProgressText.textContent = `${label} ${p.done.toLocaleString()} / ${p.total.toLocaleString()}`;
  } else if (p.phase === "walking") {
    elProgressFill.classList.add("is-indeterminate");
    elProgressText.textContent = label;
  } else {
    elProgressFill.classList.remove("is-indeterminate");
    elProgressFill.style.width = "100%";
    elProgressText.textContent = label;
  }
}

function hideProgress() {
  elProgress.hidden = true;
  elProgressFill.classList.remove("is-indeterminate");
  elProgressFill.style.width = "0%";
}

function summaryText(r: ScanSummary): string {
  const secs = (r.elapsedMs / 1000).toFixed(1);
  if (r.scanned === 0) {
    return `这个文件夹里没找到 NEF / JPG（用时 ${secs} 秒）。`;
  }
  const bits = [
    `识别 ${r.scanned} 个文件`,
    `配对 ${r.pairs} 张照片`,
    `用时 ${secs} 秒`,
  ];
  if (r.inserted) bits.splice(1, 0, `新增 ${r.inserted}`);
  if (r.updated) bits.splice(1, 0, `更新 ${r.updated}`);
  if (r.removed) bits.push(`清理 ${r.removed}`);
  if (r.failed) bits.push(`${r.failed} 个读不了`);
  if (r.exifFailed) bits.push(`${r.exifFailed} 个无 EXIF`);
  if (r.orphanRaw || r.orphanJpg) bits.push(`孤立 ${r.orphanRaw + r.orphanJpg}（左侧可筛）`);
  return bits.join(" · ");
}

// 渐进式显示：扫描进行时，每隔一小段时间把「已经入库的部分」铺到网格上，
// 用户先看到前 N 张，剩下的在后台继续扫。批与批之间后端会释放数据库连接锁，
// 所以前端插进来查询不会卡住扫描。
let progressiveTimer: number | null = null;
let progressiveGen = 0;
function startProgressiveRefresh() {
  if (progressiveTimer !== null) return;
  const gen = ++progressiveGen;
  const tick = async () => {
    progressiveTimer = null;
    if (!scanning || gen !== progressiveGen) return;
    try {
      // keepView：扫描中用户可能已经在翻、在选了，别把人弹回顶部
      await reload({ keepView: true });
    } catch {
      /* 扫描中途偶发读不到无所谓，下一拍再试 */
    }
    // 上一拍还没回来不排下一拍；停掉之后（gen 变了）也不许自我复活。
    // 以前 stop 只能清掉「当前那个 timer」，正在 await reload 的这一拍
    // 回来后会重新排一个，于是扫描结束了刷新还在继续。
    if (scanning && gen === progressiveGen && progressiveTimer === null) {
      progressiveTimer = window.setTimeout(tick, 600);
    }
  };
  progressiveTimer = window.setTimeout(tick, 350);
}
function stopProgressiveRefresh() {
  progressiveGen += 1;
  if (progressiveTimer !== null) {
    clearTimeout(progressiveTimer);
    progressiveTimer = null;
  }
}

async function startScan(
  path: string,
  opts: { quiet: boolean; includeDirs?: string[] | null },
) {
  if (scanning) return;
  scanning = true;
  lastScopeDirs = opts.includeDirs ?? null;
  elPick.disabled = true;
  elRescan.disabled = true;
  elProgressFill.classList.add("is-indeterminate");
  elProgressText.textContent = "准备中…";
  elProgress.hidden = false;

  startProgressiveRefresh();

  try {
    const r = await invoke<ScanSummary>("scan_folder", {
      path,
      includeDirs: opts.includeDirs ?? null,
    });
    // 扫描已经结束，立刻停下轮询，避免和下面的完整刷新打架
    stopProgressiveRefresh();

    const changed = r.inserted + r.updated + r.removed;
    if (changed > 0) {
      // 扫描确实改动了图库（典型：这版新补到了 CR3 的方向）。渐进刷新期间，
      // 卡片可能已按「方向还没写库」时的旧像素生成并缓存了横躺缩略图；内存缓存
      // 按 id 命中就不会再向后端取图，于是方向补进库后网格仍旧是横的（大图走
      // 另一套缓存、打开更晚，反而是正的）。这里一次性作废三档内存缓存，下面
      // 的 refreshLibrary 重建卡片时会拿到旋转后的新图。磁盘旧缓存的 key 不含
      // 新方向、本就不会命中，无需删除。changed === 0 时不动，避免每次启动白清。
      gridCache.clear();
      loupeCache.clear();
      previewCache.clear();
    }
    if (opts.quiet && changed === 0) {
      // 启动时的自动重扫：图库没变化就别重排界面，免得白闪一下
      setHint(`图库已是最新（${r.pairs.toLocaleString()} 张，检查用时 ${(r.elapsedMs / 1000).toFixed(1)} 秒）`);
      // 算法升级会在数据库里把旧指标作废；即使一张新照片都没有，
      // 也得让后台趟把它们重算回来，否则「疑似」徽标会一直空着。
      void runAnalysis();
    } else {
      if (r.pairs === 0 && opts.includeDirs?.length === 0) {
        // 一个子文件夹都没勾、根目录自己这层又没照片：把出路说清楚，别让人对着空网格猜
        setHint(
          "当前文件夹里没有照片（没有进入子文件夹）。点顶栏「选择文件夹」重新选一次，勾上里面的子文件夹再试。",
          "warn",
        );
      } else {
        setHint(summaryText(r), r.failed || r.exifFailed ? "warn" : "ok");
      }
      await refreshLibrary();
      // 图库铺完再补画面分析：算过的不再算，中断了下次接着来
      void runAnalysis();
    }
  } catch (e) {
    stopProgressiveRefresh();
    const msg = String(e);
    if (msg.includes("目录不存在") || msg.includes("不是文件夹")) {
      setHint(`文件夹访问不到：${path}（外置盘没插？）—— 图库内容仍然可用`, "warn");
    } else {
      setHint(`扫描失败：${msg}`, "error");
    }
  } finally {
    scanning = false;
    elPick.disabled = false;
    elRescan.disabled = !rootPath;
    hideProgress();
    void refreshCacheInfo();
  }
}

/**
 * 扫描之后跑一遍画面分析（清晰度 / 曝光）。
 *
 * 不挂在扫描里：扫描的KPI是快点出图，分析要解码，混在一起就是干等。
 * 这里只算「还没算过的」，所以中断了下次接着来，不用从头开始。
 */
// ── 机身时间校正 ────────────────────────────────────────────────────────
//
// 单机身时这一栏没有意义，所以按钮只在读到两个以上机身时才出现。
async function openOffsetDialog() {
  let bodies: CameraBody[] = [];
  try {
    bodies = await invoke<CameraBody[]>("list_camera_bodies", { roots: currentRoots() });
  } catch {
    setHint("读不到机身信息。", "warn");
    return;
  }

  elOffsetList.innerHTML = "";
  elOffsetEmpty.hidden = bodies.length > 0;

  for (const b of bodies) {
    const row = document.createElement("div");
    row.className = "offset-row";

    const name = document.createElement("div");
    name.className = "offset-name";
    name.textContent = b.serial === NONE_KEY ? "读不到序列号" : b.model;
    name.title = b.serial === NONE_KEY ? "这批照片里没有机身序列号" : b.serial;

    const sub = document.createElement("div");
    sub.className = "offset-sub";
    sub.textContent = `${b.photos.toLocaleString()} 张`;

    const input = document.createElement("input");
    input.className = "input offset-input";
    input.type = "number";
    input.step = "1";
    input.value = String(b.offsetSeconds);
    input.title = "正数＝这台机身时钟慢了，要往后加；负数＝快了，要往回减";

    const apply = document.createElement("button");
    apply.className = "btn btn-ghost btn-sm";
    apply.textContent = "应用";
    apply.addEventListener("click", () => {
      const secs = Math.trunc(Number(input.value));
      if (!Number.isFinite(secs)) {
        setHint("请填一个整数秒数。", "warn");
        return;
      }
      void (async () => {
        try {
          await invoke("set_camera_offset", { serial: b.serial, offsetSeconds: secs });
          // 校正会重算所有照片的排序时间，视图必须整个重铺
          await refreshLibrary();
          setHint(
            secs === 0
              ? "已清除这台机身的时间校正。"
              : `已校正：${b.model} ${secs > 0 ? "+" : ""}${secs} 秒，排序与连拍分组已按新时间重算。`,
          );
        } catch (e) {
          setHint(`校正失败：${String(e)}`, "error");
        }
      })();
    });

    row.append(name, sub, input, apply);
    elOffsetList.appendChild(row);
  }

  elOffsetModal.hidden = false;
}

elBtnTimeOffset.addEventListener("click", () => void openOffsetDialog());
elOffsetCancel.addEventListener("click", () => {
  elOffsetModal.hidden = true;
});
elOffsetModal.addEventListener("click", (e) => {
  if (e.target === elOffsetModal) elOffsetModal.hidden = true;
});

async function runAnalysis() {
  if (analyzing || !rootPath) return;
  analyzing = true;
  try {
    const r = await invoke<AnalyzeSummary>("analyze_library", { roots: currentRoots() });
    if (r.analyzed === 0) return;

    await loadFacets();
    const blur = lastFacets?.quality.find((q) => q.key === "blur")?.count ?? 0;
    const over = lastFacets?.quality.find((q) => q.key === "over")?.count ?? 0;
    const under = lastFacets?.quality.find((q) => q.key === "under")?.count ?? 0;
    const bits: string[] = [];
    if (blur > 0) bits.push(`${blur.toLocaleString()} 张疑似跑焦`);
    if (over > 0) bits.push(`${over.toLocaleString()} 张疑似过曝`);
    if (under > 0) bits.push(`${under.toLocaleString()} 张疑似欠曝`);
    setHint(
      bits.length > 0
        ? `画面分析完成（${r.analyzed.toLocaleString()} 张）：${bits.join(" · ")}，仅作初筛，大图里按 H 看直方图复核`
        : `画面分析完成（${r.analyzed.toLocaleString()} 张），没发现明显问题`,
    );
  } catch {
    /* 分析失败不影响选片本身，静默跳过 */
  } finally {
    analyzing = false;
  }
}

/** 把一个文件夹设为当前图库并扫描。
 *  顶栏「选择文件夹」和拖入共用这一条路径：rootPath、localStorage、子目录范围
 *  选择、扫描都只写一遍，两处行为不会慢慢分叉。 */
async function useFolder(picked: string) {
  const previous = rootPath;
  rootPath = picked;
  localStorage.setItem(ROOT_KEY, picked);
  renderRoot();
  elRescan.disabled = false;
  elRootMeta.textContent = "";

  // 看看有没有子目录——有就先让用户勾选要纳入扫描的范围
  let subdirs: DirNode[] = [];
  try {
    subdirs = await invoke<DirNode[]>("list_subdirs", { path: picked });
  } catch {
    subdirs = [];
  }
  if (subdirs.length > 0) {
    scopePrevRoot = previous;
    openScopeModal(picked, subdirs);
  } else {
    setHint("正在扫描…缩略图会在过程中逐张出现。");
    await startScan(picked, { quiet: false });
  }
}

async function pickFolder() {
  const picked = await open({ directory: true, multiple: false, title: "选择照片文件夹" });
  if (typeof picked !== "string") return;
  await useFolder(picked);
}

// ── 拖入文件夹直接导入 ─────────────────────────────────────────────────

async function handleDroppedPaths(paths: string[]) {
  if (paths.length === 0) return;
  if (scanning) {
    setHint("正在扫描当前文件夹，等这一轮结束再拖入新的。", "warn");
    return;
  }
  if (!elScopeModal.hidden) {
    setHint("先完成子文件夹范围选择，再拖入新文件夹。", "warn");
    return;
  }
  // 其它弹窗（导出 / 清理 / 功能页 / 对比…）开着时不接拖入：
  // 用户此刻在弹窗里做事，一次误拖不该把整个图库换掉。
  if (openModalEntry()) {
    setHint("先关掉当前弹窗，再拖入文件夹。", "warn");
    return;
  }

  // 多文件拖入时取第一个能用的：通常是同一个文件夹里的一批照片，
  // 后端会把照片换成它所在的目录，整批只会得到一个文件夹。
  let folder: string | null = null;
  for (const p of paths) {
    try {
      folder = await invoke<string | null>("folder_from_drop", { path: p });
    } catch {
      folder = null;
    }
    if (folder) break;
  }
  if (!folder) {
    setHint("拖进来的不是照片文件夹。请拖入文件夹，或直接拖一张 JPG / NEF 照片。", "warn");
    return;
  }

  // 首次启动的键位卡还开着的话，导入了就顺手收掉，别挡着照片
  if (!elWelcome.hidden) closeWelcome();
  setHint(`已载入拖入的文件夹：${folder}`);
  await useFolder(folder);
}

async function setupDragDrop() {
  // 浏览器预览（直接开页面）没有原生拖放，但浏览器自己会把拖进来的文件
  // 当导航打开、整页就没了。这两行把它挡掉，Tauri 里同样无害。
  window.addEventListener("dragover", (e) => e.preventDefault());
  window.addEventListener("drop", (e) => e.preventDefault());

  try {
    await getCurrentWindow().onDragDropEvent((event) => {
      const payload = event.payload;
      switch (payload.type) {
        case "enter":
        case "over":
          // 弹窗开着时不弹提示层：它的层级比弹窗高，会盖在弹窗上，看着像可以松手
          if (openModalEntry()) break;
          // over 每次移动鼠标都会来，别反复写 DOM
          if (elDropOverlay.hidden) elDropOverlay.hidden = false;
          break;
        case "leave":
          elDropOverlay.hidden = true;
          break;
        case "drop":
          elDropOverlay.hidden = true;
          void handleDroppedPaths(payload.paths);
          break;
      }
    });
  } catch {
    /* 预览环境没有 Tauri 窗口，拖放本来就不存在 */
  }
}

/** 清空当前文件夹：不删原片、不丢标记、不碰索引库，只是回到「未选文件夹」状态，
 *  等用户再选一个。已经做过的选片标记按 pair_key 落在库里，重扫同目录会回来。 */
function clearLibrary() {
  stopProgressiveRefresh();
  rootPath = null;
  lastScopeDirs = null;
  scopePrevRoot = null;
  localStorage.removeItem(ROOT_KEY);
  items = [];
  total = 0;
  noMore = false;
  itemById.clear();
  selection.clear();
  nearObserver.disconnect();
  farObserver.disconnect();
  elGrid.innerHTML = "";
  elGrid.classList.remove("is-grouped");
  groupMap = null;
  clearUndo();
  lastFacets = null;
  // 筛选条件是跟着「当前文件夹」走的，文件夹都没了就别留着——
  // 留着的话下一个文件夹会被旧条件悄悄过滤掉几张，很难查。
  resetFilter();
  renderRoot();
  renderFacetsEmpty();
  updateCount();
  elRescan.disabled = true;
  elCount.textContent = "";
  setHint("已清空。选择一个装有 NEF / JPG 的文件夹，选完会自动扫描并出图。");
  void refreshCacheInfo();
}

// ── 文件夹范围选择弹窗 ───────────────────────────────────────────────────

let scopePrevRoot: string | null = null;
let scopeTargetPath = "";

function openScopeModal(root: string, dirs: DirNode[]) {
  scopeTargetPath = root;
  elScopeRoot.textContent = `根目录：${root}`;
  elScopeList.innerHTML = "";
  for (const d of dirs) {
    const li = document.createElement("li");
    li.className = "scope-item";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = true;
    cb.value = d.path;
    const label = document.createElement("span");
    label.className = "scope-item-name";
    label.textContent = "　".repeat(Math.max(0, d.depth - 1)) + d.name + (d.hasChildren ? " ›" : "");
    label.title = d.path;
    li.append(cb, label);
    // 点整行也能勾选 / 取消
    li.addEventListener("click", (e) => {
      if (e.target !== cb) cb.checked = !cb.checked;
    });
    elScopeList.appendChild(li);
  }
  elScopeModal.hidden = false;
}

function closeScopeModal() {
  elScopeModal.hidden = true;
}

function applyScopeSelection(checked: boolean) {
  for (const cb of elScopeList.querySelectorAll<HTMLInputElement>("input[type=checkbox]")) {
    cb.checked = checked;
  }
}

elScopeAll.addEventListener("click", () => applyScopeSelection(true));
elScopeNone.addEventListener("click", () => applyScopeSelection(false));

elScopeCancel.addEventListener("click", () => {
  closeScopeModal();
  // 取消范围选择：退回原来的文件夹，不切换图库
  if (scopePrevRoot !== null) {
    rootPath = scopePrevRoot;
    if (rootPath) localStorage.setItem(ROOT_KEY, rootPath);
    else localStorage.removeItem(ROOT_KEY);
    renderRoot();
    elRescan.disabled = !rootPath;
    scopePrevRoot = null;
  }
  setHint("已取消范围选择，仍是原来的文件夹。");
});

elScopeOk.addEventListener("click", () => {
  const chosen = Array.from(
    elScopeList.querySelectorAll<HTMLInputElement>("input[type=checkbox]"),
  )
    .filter((cb) => cb.checked)
    .map((cb) => cb.value);
  closeScopeModal();
  const root = scopeTargetPath;
  scopePrevRoot = null;
  // 一个都不勾不是错误，意思是「只读这个文件夹自己那一层的照片」
  setHint(
    chosen.length > 0 ? "正在扫描…缩略图会在过程中逐张出现。" : "正在扫描当前文件夹里的照片（不进子文件夹）…",
  );
  void startScan(root, { quiet: false, includeDirs: chosen });
});

// 点遮罩空白处关闭（等同取消）
elScopeModal.addEventListener("click", (e) => {
  if (e.target === elScopeModal) {
    elScopeCancel.click();
  }
});

// ── 分组方式选择 ─────────────────────────────────────────────────────────

const elGroupMode = $<HTMLSelectElement>("#group-mode");

function setGroupMode(mode: GroupMode) {
  groupMode = mode;
  localStorage.setItem(GROUP_KEY, mode);
  // 重新铺一遍当前图库，分组视图立刻生效
  if (rootPath) void reload();
}

elGroupMode.addEventListener("change", () => setGroupMode(elGroupMode.value as GroupMode));
elBtnClearLib.addEventListener("click", () => clearLibrary());

elPick.addEventListener("click", () => void pickFolder());

elRescan.addEventListener("click", () => {
  if (rootPath) void startScan(rootPath, { quiet: false, includeDirs: lastScopeDirs });
});

// ---------------------------------------------------------------------------
// 图库刷新
// ---------------------------------------------------------------------------

async function refreshLibrary() {
  await loadFacets();
  await reload();
  await loadStats();
  void refreshCacheInfo();
}

async function loadStats() {
  try {
    const s = await invoke<LibraryStats>("library_stats");
    elRootMeta.textContent = s.pairs > 0 ? `${s.pairs.toLocaleString()} 张` : "";
    if (!rootPath && s.pairs > 0) {
      setHint(`图库里有 ${s.pairs.toLocaleString()} 张照片（${s.cameras} 台机身）。选一次拍摄的文件夹开始。`);
    }
  } catch {
    /* 统计失败不影响主流程 */
  }
}

/** 最近一次拿到的占用情况。清理前后各取一次，差值就是这次释放的空间。 */
let lastCache: CacheStats | null = null;

async function refreshCacheInfo() {
  try {
    const c = await invoke<CacheStats>("cache_stats");
    lastCache = c;
    renderCacheInfo(c);
  } catch {
    elCacheInfo.textContent = "";
  }
}

// ---------------------------------------------------------------------------
// 缓存清理
//
// 缩略图缓存是唯一会自己长大的东西（看过的每张照片都留 2~3 份 JPEG），
// 也是唯一「删了无所谓」的东西——原片没动，下次浏览重新抠一次预览就回来。
// 所以清理入口必须让人分得清三件事：能放心删的、删了要重扫的、删了就没了的。
// ---------------------------------------------------------------------------

function renderCacheInfo(c: CacheStats) {
  const total = c.thumbsBytes + c.dbBytes;
  elCacheInfo.textContent = total > 0 ? `缓存 ${fmtBytes(total)}` : "";
  elCacheInfo.classList.toggle("is-link", total > 0);
  if (total > 0) {
    elCacheInfo.title =
      `缩略图 ${fmtBytes(c.thumbsBytes)}（${c.thumbsFiles.toLocaleString()} 个文件）\n` +
      `索引库 ${fmtBytes(c.dbBytes)}\n${c.thumbsDir}\n\n点这里清理`;
  } else {
    elCacheInfo.removeAttribute("title");
  }
}

function paintCacheStats(c: CacheStats) {
  elCacheThumbs.textContent =
    c.thumbsFiles > 0
      ? `${fmtBytes(c.thumbsBytes)} · ${c.thumbsFiles.toLocaleString()} 个文件`
      : "空";
  elCacheDb.textContent =
    c.photos > 0
      ? `${fmtBytes(c.dbBytes)} · ${c.photos.toLocaleString()} 张照片`
      : `${fmtBytes(c.dbBytes)} · 无索引`;
  elCacheDecisions.textContent = c.decisions > 0 ? `${c.decisions.toLocaleString()} 张` : "无";
  elCacheDir.textContent = `缓存目录：${c.thumbsDir}`;
  elNoteThumbs.textContent =
    c.thumbsBytes > 0
      ? `释放约 ${fmtBytes(c.thumbsBytes)}；索引和选片标记都在，下次浏览自动重建`
      : "当前没有缩略图缓存";
}

async function openCacheDialog() {
  elCacheModal.hidden = false;
  elCacheClear.disabled = true;
  elCacheThumbs.textContent = "读取中…";
  elCacheDb.textContent = "读取中…";
  elCacheDecisions.textContent = "读取中…";
  elCacheDir.textContent = "";

  try {
    const c = await invoke<CacheStats>("cache_stats");
    lastCache = c;
    paintCacheStats(c);
    elCacheClear.disabled = c.thumbsBytes + c.dbBytes === 0;
  } catch (e) {
    // 三个都写了才算收尾：只改一个，另外两个会一直停在「读取中…」
    for (const el of [elCacheThumbs, elCacheDb, elCacheDecisions]) {
      el.textContent = "读取失败";
    }
    elCacheDir.textContent = "";
    elCacheClear.disabled = true;
    setHint(`读取缓存占用失败：${String(e)}`, "error");
  }
}

function closeCacheDialog() {
  elCacheModal.hidden = true;
}

async function runClearCache() {
  const scope = currentChoice(elCacheScope);
  if (!scope) return;

  if (scope === "all") {
    const n = lastCache?.decisions ?? 0;
    const ok = await confirm(
      n > 0
        ? `会把 ${n.toLocaleString()} 张照片的保留 / 淘汰和星级一起删除，删掉之后找不回来。\n\n原片不受影响。确定继续吗？`
        : "会清空照片索引和全部选片标记（当前没有已标记的照片）。\n\n原片不受影响。确定继续吗？",
      { title: "全部清空", kind: "warning" }
    );
    if (!ok) return;
  }

  const before = (lastCache?.thumbsBytes ?? 0) + (lastCache?.dbBytes ?? 0);
  elCacheClear.disabled = true;

  try {
    const after = await invoke<CacheStats>("clear_cache", { scope });
    lastCache = after;
    paintCacheStats(after);
    renderCacheInfo(after);

    // 前端内存里也缓存着一批 dataUrl，不清的话「占用」看着像没变
    gridCache.clear();
    loupeCache.clear();

    const freed = Math.max(0, before - after.thumbsBytes - after.dbBytes);
    const what = scope === "thumbs" ? "缩略图缓存" : scope === "index" ? "照片索引和缓存" : "全部数据";
    setHint(
      `已清理${what}，释放 ${fmtBytes(freed)}。原片一张没动。` +
        (scope === "thumbs" ? "" : rootPath ? " 点「重新扫描」可重建索引。" : " 选一个文件夹即可重建索引。")
    );

    // 索引没了，界面上还挂着已经不存在的照片——必须重新拉一次。
    // 顺带丢掉撤销栈：重建索引后 photo id 会重新分配，留着旧 id 撤销会落到别的照片上。
    if (scope !== "thumbs") {
      selection.clear();
      clearUndo();
      await refreshLibrary();
    }
  } catch (e) {
    setHint(`清理失败：${String(e)}`, "error");
  } finally {
    elCacheClear.disabled = false;
  }
}

elCache.addEventListener("click", () => void openCacheDialog());
// 页脚那个「缓存 128 MB」也是入口——数字本身就在提醒人去清理
elCacheInfo.addEventListener("click", () => {
  if (elCacheInfo.classList.contains("is-link")) void openCacheDialog();
});
elCacheCancel.addEventListener("click", closeCacheDialog);
elCacheClear.addEventListener("click", () => void runClearCache());
elCacheModal.addEventListener("click", (e) => {
  if (e.target === elCacheModal) closeCacheDialog();
});

// ---------------------------------------------------------------------------
// 大图查看
// ---------------------------------------------------------------------------

let loupeIndex = -1;

// ---------------------------------------------------------------------------
// 大图缩放
//
// 放大不是为了「看得更大」，是为了看清这张有没有对上焦。所以三件事必须同时成立：
// 1. 手不用离开鼠标键盘就能缩放和平移（滚轮 / 双击 / 拖拽 / 按钮 / 快捷键）；
// 2. 放大后要有更多像素可看——1600px 放大两倍就糊了，得按需换高清档；
// 3. 翻页自动回到整图，不会一不小心停在 400% 上翻完整组。
// ---------------------------------------------------------------------------

const ZOOM_MIN = 1;
const ZOOM_MAX = 8;
/** 双击一步到这个倍率：够看细节，又不至于一步飞进去找不着北。 */
const ZOOM_DBL = 2.5;

let zoom = ZOOM_MIN;
let panX = 0;
let panY = 0;
/** 当前显示的这张图自身有多少像素宽，用来算「1:1」到底是几倍。 */
let naturalW = 0;
/** 当前用上的档位。高清档换上去之后就不再重复替换。 */
let loupeSrcSize = 0;

/**
 * 图片「适应窗口」时的中心与尺寸。
 *
 * 注意 `getBoundingClientRect()` 读的是变换后的盒子，所以要把 pan 减掉才是基准值。
 * 调用前提是 rect 与当前 pan 同步——也就是每次改完 pan/zoom 都立刻 apply 过。
 */
function baseBox(): Box {
  const r = elLoupeImg.getBoundingClientRect();
  return {
    cx: r.left + r.width / 2 - panX,
    cy: r.top + r.height / 2 - panY,
    w: r.width / zoom,
    h: r.height / zoom,
  };
}

/** 把平移限制在「图边刚好贴住视口边」之内，别把图拖出视野。 */
function clampPan(b: Box) {
  const next = zoomMath.clampPan(
    { x: panX, y: panY },
    zoom,
    b,
    { w: window.innerWidth, h: window.innerHeight },
  );
  panX = next.x;
  panY = next.y;
}

/** 「一个图像素占一个屏幕像素」时的倍率。图片还没加载出来时给 1。 */
function actualZoom(): number {
  // 布局宽度不受 transform 影响，所以放大之后再问 1:1 是多少倍，答案依然对
  return zoomMath.actualZoom(naturalW, elLoupeImg.offsetWidth, ZOOM_MAX);
}

function applyZoom() {
  elLoupeImg.style.transform =
    zoom <= ZOOM_MIN && panX === 0 && panY === 0
      ? ""
      : `translate(${panX}px, ${panY}px) scale(${zoom})`;
  // 对焦框贴着图片走：套同一个 transform 就够了
  elLoupeAf.style.transform = elLoupeImg.style.transform;
  elLoupeZoomLabel.textContent = `${Math.round(zoom * 100)}%`;
  elLoupe.classList.toggle("is-zoomed", zoom > ZOOM_MIN);
  elLoupeZoomActual.classList.toggle("is-active", Math.abs(zoom - actualZoom()) < 0.01);
}

/** 以屏幕上某点为锚点缩放——滚轮、双击都靠它，鼠标底下那一点必须纹丝不动。 */
function zoomAt(mx: number, my: number, next: number) {
  const b = baseBox();
  const target = zoomMath.clampZoom(next, ZOOM_MIN, ZOOM_MAX);
  const p = zoomMath.panForZoomAt({ x: mx, y: my }, b, { x: panX, y: panY }, zoom, target);
  zoom = target;
  panX = p.x;
  panY = p.y;
  clampPan(b);
  applyZoom();
  const c = items[loupeIndex];
  if (c) scheduleDetail(c);
}

/** 以图片当前中心为锚点缩放，给键盘和 ± 按钮用。 */
function zoomBy(factor: number) {
  const r = elLoupeImg.getBoundingClientRect();
  zoomAt(r.left + r.width / 2, r.top + r.height / 2, zoom * factor);
}

function resetZoom() {
  zoom = ZOOM_MIN;
  panX = 0;
  panY = 0;
  applyZoom();
}

// ---- 按需加载高清档 ----
//
// 4096px 那档一张就是几 MB，所以只在真的放大了才去要。1600px 顶着先看着，
// 高清档到了再悄悄换上——倍率和平移都不变，视觉上只是突然变清晰。

let detailTimer: number | undefined;
let detailBusy = false;

function scheduleDetail(c: PairCard) {
  window.clearTimeout(detailTimer);
  if (zoom <= 1.05) return;
  // 停顿一下再要：滚轮连续放大时，中途那些倍率不值得各生成一次大图
  detailTimer = window.setTimeout(() => void loadDetail(c), 220);
}

async function loadDetail(c: PairCard) {
  if (detailBusy || items[loupeIndex]?.id !== c.id) return;
  if (loupeSrcSize >= 4096) return;
  const cached = previewCache.get(c.id);
  if (cached) {
    swapLoupeSrc(cached);
    return;
  }
  detailBusy = true;
  try {
    const t = await loadThumb(c.id, 4096);
    if (items[loupeIndex]?.id !== c.id) return;
    swapLoupeSrc(t);
  } catch {
    // 高清档拿不到就继续用 1600，不打扰正在选片的人
  } finally {
    detailBusy = false;
  }
}

function swapLoupeSrc(t: ThumbPayload) {
  if (t.size <= loupeSrcSize) return;
  // 先解码再替换，避免中间闪一下空白
  const img = new Image();
  img.onload = () => {
    if (items[loupeIndex]?.id !== t.id) return;
    loupeSrcSize = t.size;
    elLoupeImg.src = t.dataUrl;
    naturalW = img.naturalWidth;
    elLoupeImg.title = `${t.sourceWidth}×${t.sourceHeight} 像素 · 来源：${
      ROUTE_LABEL[t.route] ?? t.route
    }`;
    applyZoom();
  };
  img.src = t.dataUrl;
}

// ---- 交互 ----

elLoupeImg.addEventListener("load", () => {
  naturalW = elLoupeImg.naturalWidth;
  applyZoom();
  drawAf(); // 图片尺寸定了，框按新尺寸重画
});

elLoupe.addEventListener(
  "wheel",
  (e) => {
    if (elLoupe.hidden) return;
    // 光标在详细信息面板上滚，滚的是面板内容，不是图片——
    // 面板自己有滚动条，这里抢走事件就会变成「想看下面的参数，图却跟着放大」。
    if (overDetailPanel(e.target)) return;
    e.preventDefault();
    // 触控板会连发几十个小 delta，用指数映射，手感才是连续的而不是一格一跳
    zoomAt(e.clientX, e.clientY, zoom * Math.exp(-e.deltaY * 0.0022));
  },
  { passive: false },
);

/**
 * 光标是不是落在详情面板上。
 *
 * 只要在上面就一律不碰图片：早先还留了「面板滚到头就把手势交还图片」的分支，
 * 结果触控板的惯性滚动会在到底之后继续发事件，剩下的那串全变成缩放——
 * 「滑动面板时图片忽大忽小」就是这么来的。宁可滚到底没反应，也别动图。
 */
function overDetailPanel(target: EventTarget | null): boolean {
  if (!detailOpen || !(target instanceof Element)) return false;
  return target.closest(".loupe-detail") !== null;
}

elLoupeImg.addEventListener("dblclick", (e) => {
  if (zoom > ZOOM_MIN) resetZoom();
  else zoomAt(e.clientX, e.clientY, ZOOM_DBL);
});

let dragging = false;
let dragBase: Box = { cx: 0, cy: 0, w: 0, h: 0 };
let dragFrom = { x: 0, y: 0, panX: 0, panY: 0 };

elLoupeImg.addEventListener("pointerdown", (e) => {
  if (zoom <= ZOOM_MIN) return;
  dragging = true;
  dragBase = baseBox(); // 拖动期间视口不变，基准量一次就够
  dragFrom = { x: e.clientX, y: e.clientY, panX, panY };
  elLoupeImg.setPointerCapture(e.pointerId);
  elLoupe.classList.add("is-grabbing");
  // 这里不能 preventDefault：那会连掉后续的 click/dblclick，「双击缩小」就废了。
  // 原生拖图和选中文字交给 CSS（user-select / -webkit-user-drag）和下面的 dragstart 拦。
});

// 放大后拖着图走，Safari/Chrome 会想把图片本身拖出去
elLoupeImg.addEventListener("dragstart", (e) => e.preventDefault());

elLoupeImg.addEventListener("pointermove", (e) => {
  if (!dragging) return;
  panX = dragFrom.panX + (e.clientX - dragFrom.x);
  panY = dragFrom.panY + (e.clientY - dragFrom.y);
  clampPan(dragBase);
  applyZoom();
});

function endDrag(e: PointerEvent) {
  if (!dragging) return;
  dragging = false;
  elLoupe.classList.remove("is-grabbing");
  if (elLoupeImg.hasPointerCapture(e.pointerId)) elLoupeImg.releasePointerCapture(e.pointerId);
}
elLoupeImg.addEventListener("pointerup", endDrag);
elLoupeImg.addEventListener("pointercancel", endDrag);

elLoupeZoomIn.addEventListener("click", () => zoomBy(1.4));
elLoupeZoomOut.addEventListener("click", () => zoomBy(1 / 1.4));
elLoupeZoomLabel.addEventListener("click", () => resetZoom());
elLoupeZoomActual.addEventListener("click", () => {
  const z = actualZoom();
  if (Math.abs(zoom - z) < 0.01) {
    resetZoom();
    return;
  }
  const r = elLoupeImg.getBoundingClientRect();
  zoomAt(r.left + r.width / 2, r.top + r.height / 2, z);
});

// 窗口一改尺寸，适应窗口的基准就变了，继续保留倍率只会算出错误的平移边界
window.addEventListener("resize", () => {
  if (!elLoupe.hidden) resetZoom();
});

/** 大图底部那行「已保留 · ★★★」，顺便把星按钮的点亮状态刷对。空着就是还没标记。 */
function paintLoupeMark(c: PairCard) {
  const bits: string[] = [];
  if (c.decision !== "none") bits.push(`已${DECISION_LABEL[c.decision]}`);
  if (c.stars > 0) bits.push("★".repeat(c.stars));
  const colorDef = c.color ? findColor(c.color) : undefined;
  if (colorDef) bits.push(`${colorDef.label}色标`);
  elLoupeMark.textContent = bits.join(" · ");

  // 点亮到当前星级为止的每一颗——点亮的数字本身也是可点的调整入口
  for (const b of elLoupeStars.querySelectorAll<HTMLButtonElement>("button[data-stars]")) {
    const n = Number(b.dataset.stars);
    b.classList.toggle("is-active", n > 0 && c.stars >= n);
  }

  // 当前色标那颗点亮：按下去有没有生效，一眼要能看出来
  for (const b of elLoupeColors.querySelectorAll<HTMLButtonElement>("button[data-color]")) {
    b.classList.toggle("is-active", b.dataset.color === c.color);
  }
}

// ── 大图 · 详细信息面板 ─────────────────────────────────────────────────
//
// 网格卡片只摆关键参数；想核对完整档案（EXIF、画面分析、同组文件、库内指纹）
// 按 I 呼出。面板内容跟着翻页走，慢查询回来发现已经翻页就丢弃，不闪旧数据。

interface SiblingFile {
  id: number;
  path: string;
  fileKind: string;
  fileSize: number;
  exists: boolean;
}

interface PhotoDetail {
  id: number;
  path: string;
  fileName: string;
  dir: string;
  pairKey: string;
  fileKind: string;
  isPrimary: boolean;
  fileSize: number;
  timeSource: "exif" | "mtime";
  timeText: string | null;
  width: number | null;
  height: number | null;
  cameraModel: string | null;
  cameraSerial: string | null;
  lens: string | null;
  focalLen: number | null;
  aperture: number | null;
  shutter: string | null;
  iso: number | null;
  orientation: number | null;
  effectiveOrientation: number | null;
  orientationRotated: boolean;
  exifOk: boolean;
  indexedText: string | null;
  sharpness: number | null;
  overexposed: number | null;
  underexposed: number | null;
  decodePath: string | null;
  fingerprint: string;
  contentHash: string | null;
  phash: string | null;
  decision: string;
  stars: number;
  /** 色标：'' / red / … */
  color: string;
  siblings: SiblingFile[];
}

/** 完整 EXIF 里的一行，分组与顺序都由后端给定（见 src-tauri/src/exif_detail.rs）。 */
interface ExifItem {
  group: string;
  label: string;
  value: string;
}

let detailOpen = false;
/** 面板当前展示的是哪张：异步回来对不上号就整包丢弃。 */
let detailForId: number | null = null;
/** 当前面板里「完整 EXIF」那一个小节；EXIF 是异步回填的，得认得出该往哪写。 */
let exifSec: HTMLElement | null = null;
let exifForId: number | null = null;
/** id → 读过的完整 EXIF。来回滚同一张时不必再读一次文件。 */
const exifCache = new Map<number, ExifItem[]>();
const EXIF_CACHE_MAX = 60;

function toggleDetail(force?: boolean) {
  detailOpen = force ?? !detailOpen;
  elLoupeDetailPanel.hidden = !detailOpen;
  elLoupeDetailBtn.classList.toggle("is-active", detailOpen);
  // 面板占了右侧一条，右上角缩放按钮和「下一张」要让开（样式里 .has-detail）
  elLoupe.classList.toggle("has-detail", detailOpen);
  if (!detailOpen) exifSec = null;
  if (detailOpen) {
    const c = items[loupeIndex];
    if (c) void loadPhotoDetail(c.id);
  }
}

async function loadPhotoDetail(id: number) {
  detailForId = id;
  elLoupeDetailBody.innerHTML = "";
  const loading = document.createElement("div");
  loading.className = "ld-section ld-title";
  loading.textContent = "读取中…";
  elLoupeDetailBody.appendChild(loading);

  try {
    const d = await invoke<PhotoDetail>("photo_detail", { id });
    if (!detailOpen || detailForId !== id) return; // 期间翻页 / 关面板了
    renderDetail(d);
  } catch (e) {
    if (!detailOpen || detailForId !== id) return;
    elLoupeDetailBody.textContent = `读取详情失败：${String(e)}`;
  }
}

/** 一行「键：值」。值可以是字符串，也可以是现成的元素（同组文件那节要用）。 */
function detailRow(k: string, v: string | HTMLElement, clip = false): HTMLElement | null {
  if (typeof v === "string" && v.trim() === "") return null;
  const row = document.createElement("div");
  row.className = "ld-row";
  const key = document.createElement("span");
  key.className = "ld-key";
  key.textContent = k;
  const val = document.createElement("span");
  val.className = clip ? "ld-val ld-val--clip" : "ld-val";
  if (typeof v === "string") {
    val.textContent = v;
  } else {
    val.appendChild(v);
  }
  row.append(key, val);
  return row;
}

/** 长路径 / 指纹：缩略显示、悬停看全文、点击复制。 */
function copyableRow(k: string, v: string): HTMLElement | null {
  if (!v) return null;
  const row = detailRow(k, v, true);
  if (!row) return null;
  const val = row.querySelector<HTMLElement>(".ld-val")!;
  val.title = v;
  val.addEventListener("click", () => {
    void navigator.clipboard.writeText(v);
    setHint("已复制到剪贴板。");
  });
  return row;
}

function detailSection(title: string, rows: Array<HTMLElement | null>): HTMLElement {
  const sec = document.createElement("div");
  sec.className = "ld-section";
  const h = document.createElement("h4");
  h.className = "ld-title";
  h.textContent = title;
  sec.appendChild(h);
  for (const r of rows) if (r) sec.appendChild(r);
  return sec;
}

/** 次要信息（内部标识之类）收进可折叠块，别把照片本身的信息挤下去。 */
function collapsibleSection(title: string, rows: Array<HTMLElement | null>): HTMLElement {
  const box = document.createElement("details");
  box.className = "ld-section ld-fold";
  const sum = document.createElement("summary");
  sum.className = "ld-title";
  sum.textContent = title;
  box.appendChild(sum);
  for (const r of rows) if (r) box.appendChild(r);
  return box;
}

/** 把后端给的完整 EXIF 铺进小节，按 group 分成一撮一撮。 */
function renderExifInto(sec: HTMLElement, items: ExifItem[], err = "") {
  for (const el of Array.from(sec.querySelectorAll(".ld-row, .ld-exif-group"))) el.remove();

  if (err) {
    const row = detailRow("读取失败", err);
    if (row) sec.appendChild(row);
    return;
  }
  if (items.length === 0) {
    const row = detailRow("说明", "这个文件里没有可读取的 EXIF");
    if (row) sec.appendChild(row);
    return;
  }

  let last = "";
  for (const it of items) {
    if (it.group !== last) {
      last = it.group;
      const h = document.createElement("div");
      h.className = "ld-exif-group";
      h.textContent = it.group;
      sec.appendChild(h);
    }
    const row = detailRow(it.label, it.value);
    if (row) sec.appendChild(row);
  }
}

/**
 * 完整 EXIF 单独取：读文件比查库慢，先让面板出来，内容随后补上。
 *
 * 结果只写「当前面板里的那个小节」（exifSec），不写调用时传进来的节点——
 * 否则一旦这期间面板被重画（关了又开、翻页又翻回来），内容会填进一个
 * 已经被换掉的旧节点，新面板上的「读取中…」就再也没人来清了。
 */
async function loadExif(id: number) {
  const cached = exifCache.get(id);
  if (cached) {
    if (exifForId === id && exifSec) renderExifInto(exifSec, cached);
    return;
  }

  try {
    const items = await invoke<ExifItem[]>("photo_exif", { id });
    // 缓存下来：来回滚这一张时不必再读一次文件
    exifCache.set(id, items);
    if (exifCache.size > EXIF_CACHE_MAX) {
      const oldest = exifCache.keys().next().value;
      if (oldest !== undefined) exifCache.delete(oldest);
    }
    if (!detailOpen || exifForId !== id || !exifSec) return;
    renderExifInto(exifSec, items);
  } catch (e) {
    if (!detailOpen || exifForId !== id || !exifSec) return;
    renderExifInto(exifSec, [], String(e));
  }
}

function renderDetail(d: PhotoDetail) {
  elLoupeDetailBody.innerHTML = "";

  const kindLabel = d.fileKind === "raw" ? "RAW" : d.fileKind === "jpeg" ? "JPG" : d.fileKind;

  const mp = d.width && d.height ? (d.width * d.height) / 1e6 : null;
  const orientationLabel = d.orientationRotated
    ? `（手动旋转，当前方向 ${d.effectiveOrientation ?? 1}；按「复原」回到 EXIF）`
    : d.orientation === null || d.orientation === undefined || d.orientation === 1
      ? ""
      : `（EXIF 方向 ${d.orientation}，已按此摆正）`;
  const ratio = aspectRatio(d.width, d.height);
  const wd = d.timeText ? weekdayOf(d.timeText) : "";

  // 完整 EXIF 是单独一次读文件，先把占位小节摆上，回来再填
  exifForId = d.id;
  exifSec = detailSection("完整 EXIF（从原文件读）", [detailRow("状态", "读取中…")]);
  void loadExif(d.id);

  // 同组文件每行带「还在不在」：挪走 / 删了的路径要点名，不能让人以为导出也会带上它
  const sibSec = detailSection("同组文件", [
    d.siblings.length === 0 ? detailRow("说明", "没有同组文件（孤立的 RAW 或 JPG）") : null,
  ]);
  for (const s of d.siblings) {
    const nameEl = document.createElement("span");
    nameEl.textContent = `${s.fileKind === "raw" ? "RAW" : "JPG"} · ${baseName(s.path)} · ${fmtBytes(s.fileSize)}`;
    if (!s.exists) {
      nameEl.classList.add("ld-missing");
      nameEl.textContent += " · 文件已不在原位置";
    }
    const row = detailRow(s.exists ? "副本" : "缺失", nameEl);
    if (!row) continue;
    const val = row.querySelector<HTMLElement>(".ld-val")!;
    val.classList.add("ld-val--clip");
    val.title = s.path;
    sibSec.appendChild(row);
  }

  elLoupeDetailBody.append(
    detailSection("文件", [
      detailRow("文件名", d.fileName),
      copyableRow("路径", d.dir),
      detailRow("大小", fmtBytes(d.fileSize)),
      detailRow("类型", kindLabel),
      detailRow(
        "像素",
        d.width && d.height ? `${d.width} × ${d.height}${mp ? `（${mp.toFixed(1)} MP）` : ""}` : "",
      ),
      detailRow("长宽比", ratio ?? ""),
      detailRow("方向", orientationLabel),
    ]),
    detailSection("拍摄", [
      detailRow(
        "拍摄时间",
        d.timeText
          ? `${d.timeText}${d.timeSource === "exif" ? "（EXIF）" : "（文件时间）"}${wd ? ` · ${wd}` : ""}`
          : "",
      ),
      detailRow(
        "机身",
        [d.cameraModel, d.cameraSerial ? `序列号 ${d.cameraSerial}` : ""].filter(Boolean).join(" · "),
      ),
      detailRow("镜头", d.lens ?? ""),
      detailRow("焦段", d.focalLen ? `${Math.round(d.focalLen)} mm` : ""),
      detailRow("光圈", d.aperture ? `f/${d.aperture.toFixed(1)}` : ""),
      detailRow("快门", d.shutter ?? ""),
      detailRow("ISO", d.iso ? String(d.iso) : ""),
      detailRow("EXIF", d.exifOk ? "读取正常" : "读取失败（部分参数缺失）"),
    ]),
    detailSection(
      "画面分析",
      d.sharpness === null && d.overexposed === null && d.underexposed === null
        ? [detailRow("状态", "还没分析（后台分析还没轮到它，或这个格式算不出来）")]
        : [
            detailRow("清晰度", d.sharpness === null ? "" : `${Math.round(d.sharpness)} 分（< ${qualityCfg.blurThreshold} 判疑似跑焦）`),
            detailRow(
              "高光溢出",
              d.overexposed === null ? "" : `${(d.overexposed * 100).toFixed(1)}%（≥ ${(qualityCfg.overexposedThreshold * 100).toFixed(0)}% 判疑似过曝）`,
            ),
            detailRow(
              "暗部死黑",
              d.underexposed === null ? "" : `${(d.underexposed * 100).toFixed(1)}%（≥ ${(qualityCfg.underexposedThreshold * 100).toFixed(0)}% 判疑似欠曝）`,
            ),
            detailRow("判定口径", `v${qualityCfg.version} · 取画面最清晰区域评估，机器初筛`),
          ],
    ),
    exifSec,
    sibSec,
    collapsibleSection("选片与库内标识", [
      detailRow("选片状态", DECISION_LABEL[(d.decision as Decision) ?? "none"] ?? d.decision),
      detailRow("星级", d.stars > 0 ? "★".repeat(d.stars) : "未评分"),
      detailRow("色标", d.color ? `${findColor(d.color)?.label ?? d.color}色标` : "无"),
      detailRow("入库时间", d.indexedText ?? ""),
      copyableRow("缩略图来源", d.decodePath ?? ""),
      copyableRow("pair_key", d.pairKey),
      copyableRow("指纹", d.fingerprint),
      copyableRow("内容哈希", d.contentHash ?? ""),
      copyableRow("pHash", d.phash ?? ""),
    ]),
  );
}

/** 3:2、4:3 这种长宽比。除不尽（比如裁过的图）就给一位小数。 */
function aspectRatio(w: number | null, h: number | null): string | null {
  if (!w || !h) return null;
  const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
  const g = gcd(w, h);
  const rw = w / g;
  const rh = h / g;
  // 公约数算出来是 1 说明是质数尺寸，比值没有辨识度，直接给小数
  if (g === 1 || rw > 40 || rh > 40) return `${(w / h).toFixed(2)} : 1`;
  return `${rw} : ${rh}`;
}

/** "2026-09-16 10:12:44" → "周三"。挑片时「这是周末拍的」有信息量。 */
function weekdayOf(t: string): string {
  const d = new Date(t.replace(" ", "T"));
  if (Number.isNaN(d.getTime())) return "";
  return "周" + "日一二三四五六"[d.getDay()];
}

elLoupeDetailBtn.addEventListener("click", () => toggleDetail());
elLoupeDetailClose.addEventListener("click", () => toggleDetail(false));

// ── 大图 · 直方图 ─────────────────────────────────────────────────────
//
// 「疑似过曝 / 疑似跑焦」只是机器初筛，看一眼两端有没有堆积才是摄影师
// 自己的判断。数据由后端从内嵌预览算，前端只负责画，不碰文件。

interface Histogram {
  r: number[];
  g: number[];
  b: number[];
  luma: number[];
}

const HIST_KEY = "sp:histogram";
const HIST_W = 256;
const HIST_H = 100;
const HIST_NOTE = "曲线堆在最右＝高光溢出，堆在最左＝暗部死黑";
const SVG_NS = "http://www.w3.org/2000/svg";

let histOpen = localStorage.getItem(HIST_KEY) === "1";
/** 异步回来时对号用：连着翻页时，慢的那张不能盖掉当前这张。 */
let histForId: number | null = null;

/** 计数开方压缩：一张有大片纯白的照片，线性刻度会把其余 255 个桶压成贴底平线。 */
function drawHistogram(h: Histogram) {
  const peak = Math.max(...h.luma, ...h.r, ...h.g, ...h.b, 1);
  const y = (v: number) => HIST_H - Math.min(HIST_H, Math.sqrt(v / peak) * HIST_H);
  elLoupeHistSvg.replaceChildren();

  // 四等分参考线：不标数字，只给眼睛一个「两端」的参照
  for (const x of [HIST_W / 4, HIST_W / 2, (HIST_W * 3) / 4]) {
    const line = document.createElementNS(SVG_NS, "line");
    line.setAttribute("x1", String(x));
    line.setAttribute("x2", String(x));
    line.setAttribute("y1", "0");
    line.setAttribute("y2", String(HIST_H));
    line.setAttribute("stroke", "rgba(127,127,127,0.22)");
    line.setAttribute("stroke-width", "0.6");
    elLoupeHistSvg.appendChild(line);
  }

  const area = document.createElementNS(SVG_NS, "path");
  area.setAttribute(
    "d",
    `M0,${HIST_H} L${h.luma.map((v, i) => `${i},${y(v).toFixed(1)}`).join(" L")} L${HIST_W - 1},${HIST_H} Z`,
  );
  area.setAttribute("fill", "rgba(127,127,127,0.38)");
  elLoupeHistSvg.appendChild(area);

  const channels: Array<[number[], string]> = [
    [h.r, "#ff5f56"],
    [h.g, "#4ecb71"],
    [h.b, "#4a9eff"],
  ];
  for (const [bins, color] of channels) {
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", `M${bins.map((v, i) => `${i},${y(v).toFixed(1)}`).join(" L")}`);
    path.setAttribute("fill", "none");
    path.setAttribute("stroke", color);
    path.setAttribute("stroke-width", "1.1");
    path.setAttribute("opacity", "0.85");
    elLoupeHistSvg.appendChild(path);
  }
}

async function loadHistogram(id: number) {
  histForId = id;
  elLoupeHistNote.textContent = "正在读取预览…";
  try {
    const h = await invoke<Histogram>("photo_histogram", { id });
    if (histForId !== id || !histOpen || elLoupe.hidden) return;
    drawHistogram(h);
    elLoupeHistNote.textContent = HIST_NOTE;
  } catch {
    if (histForId !== id || !histOpen) return;
    elLoupeHistSvg.replaceChildren();
    elLoupeHistNote.textContent = "这张取不到内嵌预览，画不出直方图";
  }
}

function toggleHistogram(on = !histOpen) {
  histOpen = on;
  localStorage.setItem(HIST_KEY, on ? "1" : "0");
  elLoupeHistPanel.hidden = !on;
  elLoupeHistBtn.classList.toggle("is-active", on);
  if (!on) {
    histForId = null;
    return;
  }
  const c = items[loupeIndex];
  if (c) void loadHistogram(c.id);
}

elLoupeHistBtn.addEventListener("click", () => toggleHistogram());
elLoupeRotateCw.addEventListener("click", () => void rotateCurrent(true));
elLoupeRotateReset.addEventListener("click", () => void rotateCurrent(false));
elLoupeHistClose.addEventListener("click", () => toggleHistogram(false));

/**
 * 关掉「直方图」这个功能时，把已经展开的面板一并收起。
 *
 * 面板上唯一的关闭按钮就在那个按钮旁边，按钮被藏起来后用户只能看着面板干瞪眼。
 * 但只收面板、不写 localStorage：偏好留着，功能再加回来时还是按上次的状态。
 */
function closeHistogramIfHidden() {
  if (enabledFeatures.has("loupeHist") || !histOpen) return;
  histOpen = false;
  histForId = null;
  elLoupeHistPanel.hidden = true;
  elLoupeHistBtn.classList.remove("is-active");
}

/**
 * 全屏切换。
 *
 * 浏览器预览里（npm run dev 直接开页面）没有 Tauri 的窗口 API，
 * 调了会抛错——那种情况下这个功能本来也不存在，静默忽略即可。
 */
async function toggleFullscreen() {
  try {
    const w = getCurrentWindow();
    await w.setFullscreen(!(await w.isFullscreen()));
  } catch {
    /* 预览环境没有窗口可操作 */
  }
}

/**
 * 手动旋转当前大图。方向写进后端 orientation_override（重扫不会冲掉），
 * 缓存键含方向，所以丢掉这张图的内存缓存后重新取到的就是转好的像素。
 * 没有 EXIF 方向的手机 JPG 就是靠这条路掰正的。
 */
async function rotateCurrent(clockwise: boolean) {
  const c = items[loupeIndex];
  if (!c) return;
  try {
    if (clockwise) await invoke<number>("rotate_photo", { id: c.id, clockwise: true });
    else await invoke("reset_rotation", { id: c.id });
    dropThumbCaches(c.id);
    resetZoom();
    // 详情面板若开着，方向状态要跟着更新
    if (detailOpen) void loadPhotoDetail(c.id);
    if (showAf) void loadAf(c.id);
    // 大图重新取旋转后的像素（openLoupe 会重设 src / title / loading 态）
    await openLoupe(loupeIndex);
    // 网格里那张卡也换成新方向的缩略图
    const card = cardOf(c.id);
    if (card) {
      card.dataset.state = "idle";
      void hydrate(card);
    }
  } catch (e) {
    elLoupeExif.textContent = `旋转失败：${String(e)}`;
  }
}

async function openLoupe(index: number) {
  const c = items[index];
  if (!c) return;
  loupeIndex = index;
  elLoupe.hidden = false;
  // 换一张就是从头看：倍率、平移、高清档标记全部归零
  resetZoom();
  naturalW = 0;
  loupeSrcSize = 0;
  window.clearTimeout(detailTimer);
  elLoupePos.textContent = `${index + 1} / ${items.length}`;

  elLoupeName.textContent = baseName(c.path);
  const exif = [
    PAIR_LABEL[c.pairState],
    c.cameraModel ?? "",
    fmtExposure(c),
    c.takenAtText ?? "",
  ].filter(Boolean);
  elLoupeExif.textContent = exif.join(" · ");
  paintLoupeMark(c);
  // 详情面板开着就跟着翻页换内容；读取是异步的，回来对不上号会自己丢弃
  if (detailOpen) void loadPhotoDetail(c.id);
  if (histOpen) void loadHistogram(c.id);
  if (showAf) void loadAf(c.id);
  else hideAf();
  updateCullInfo();

  elLoupeImg.removeAttribute("src");
  elLoupeImg.alt = stem(c.path);
  elLoupeImg.classList.add("is-loading");

  try {
    const t = await loadThumb(c.id, 1600);
    if (loupeIndex !== index) return; // 期间已经翻页了
    loupeSrcSize = t.size;
    elLoupeImg.src = t.dataUrl;
    elLoupeImg.title = `${t.sourceWidth}×${t.sourceHeight} 像素 · 来源：${
      ROUTE_LABEL[t.route] ?? t.route
    }`;
  } catch (e) {
    if (loupeIndex !== index) return;
    elLoupeExif.textContent = `预览提取失败：${String(e)}`;
  } finally {
    if (loupeIndex === index) elLoupeImg.classList.remove("is-loading");
  }
}

// ---- 对焦框 ----
//
// 对焦框是相机按快门时真正用上的那一块：落在眼睛上和落在背景上，
// 是两张完全不同的照片。数据来自 MakerNote，一张一次现读——
// 读不到就是没有框，不报错也不重试（大部分非尼康机身都读不到）。

async function loadAf(id: number) {
  afArea = null;
  afForId = id;
  try {
    const a = await invoke<AfArea | null>("photo_af", { id });
    if (afForId !== id || loupeIndex < 0) return; // 期间翻页 / 关大图了
    afArea = a;
  } catch {
    afArea = null;
  }
  drawAf();
}

function drawAf() {
  if (!showAf || !afArea || elLoupe.hidden) {
    elLoupeAf.hidden = true;
    return;
  }
  const fw = elLoupeImg.offsetWidth;
  const fh = elLoupeImg.offsetHeight;
  if (!fw || !fh) {
    elLoupeAf.hidden = true;
    return;
  }
  elLoupeAfFit.style.width = `${fw}px`;
  elLoupeAfFit.style.height = `${fh}px`;
  // 下限 10px：对焦框本来就只占画面的百分之几，跟着图缩到看不见就没意义了
  elLoupeAfBox.style.left = `${(afArea.x - afArea.w / 2) * fw}px`;
  elLoupeAfBox.style.top = `${(afArea.y - afArea.h / 2) * fh}px`;
  elLoupeAfBox.style.width = `${Math.max(afArea.w * fw, 10)}px`;
  elLoupeAfBox.style.height = `${Math.max(afArea.h * fh, 10)}px`;
  elLoupeAfBox.title = afArea.mode ? `对焦框 · ${afArea.mode}` : "对焦框";
  elLoupeAf.hidden = false;
}

function hideAf() {
  afArea = null;
  afForId = null;
  elLoupeAf.hidden = true;
}

function setAf(on: boolean) {
  showAf = on;
  localStorage.setItem(AF_KEY, on ? "1" : "0");
  elLoupeAfToggle.classList.toggle("is-active", on);
  if (!on) {
    hideAf();
    setHint("已关闭对焦框显示。");
    return;
  }
  const c = items[loupeIndex];
  if (!c) return;
  void loadAf(c.id);
  setHint("已开启对焦框显示——读不到就说明这台相机没把对焦点写进文件。");
}

elLoupeAfToggle.addEventListener("click", () => setAf(!showAf));
elLoupeAfToggle.classList.toggle("is-active", showAf);

function closeLoupe() {
  // 先记下当前这张：loupeIndex 马上要清掉，而网格该停在大图最后看的那张，
  // 不是当初点进去的那张（翻了页却不动网格，关掉后会"跳回原处"）。
  const current = loupeIndex >= 0 ? items[loupeIndex] : undefined;
  loupeIndex = -1;
  elLoupe.hidden = true;
  hideAf();
  elLoupeImg.removeAttribute("src");
  loupeSrcSize = 0;
  // 大图关了详情也收起来，下次进来从干净状态开始
  if (detailOpen) toggleDetail(false);
  window.clearTimeout(detailTimer);
  resetZoom();
  updateCullInfo();
  // 只挪滚动位置，不动 selection —— 大图里翻页不该清掉网格里已勾的导出项
  if (current) revealCard(current.id);
}

let steppingLoupe = false;

/** 大图翻页不能只靠网格滚动补页：大图盖住网格后没有滚动事件，越界时要主动取下一页。 */
async function stepLoupe(delta: number) {
  if (loupeIndex < 0 || steppingLoupe) return;
  const anchor = loupeIndex;
  const next = anchor + delta;
  if (next < 0) return;

  steppingLoupe = true;
  try {
    // 正常一页 120 张就够；上限兜底防止筛选切换后 token 对不上时空转。
    for (let attempt = 0; next >= items.length && !noMore && attempt < 8; attempt += 1) {
      if (loadingPage) await waitForPage();
      else await loadMore(renderToken);
    }
    // 等待期间可能已经翻页 / 关窗 / 换了视图，别把人送到旧索引上
    if (loupeIndex !== anchor || next >= items.length) return;

    // 快到这一页末尾就提前取下一页，正常连续翻阅时不会撞到等待
    if (!noMore && !loadingPage && next >= items.length - 24) void loadMore(renderToken);
    void openLoupe(next);
  } finally {
    steppingLoupe = false;
  }
}

elLoupeClose.addEventListener("click", closeLoupe);
elLoupePrev.addEventListener("click", () => stepLoupe(-1));
elLoupeNext.addEventListener("click", () => stepLoupe(1));
elLoupe.addEventListener("click", (e) => {
  if (e.target === elLoupe) closeLoupe();
});

/** 正在输入框里打字时，字母键不该被当成快捷键抢走。 */
// ---- 弹窗焦点管理 ----
//
// 6 个 .modal 的开关散落在各自的 open/close 里，逐个补 focus() 必漏。
// 统一监听 hidden 属性：从「全关」变「有开」时把焦点送进去，全关时还给
// 打开前的那个元素。对比弹窗是从连拍弹窗里叠着开的，所以按「有没有开着」
// 判断而不是「哪一个」，免得两层互相抢焦点。
let lastFocusBeforeModal: HTMLElement | null = null;
let hadOpenModal = false;
const modalFocusObserver = new MutationObserver(() => {
  const openModals = Array.from(document.querySelectorAll<HTMLElement>(".modal:not([hidden])"));
  const top = openModals[openModals.length - 1];
  if (top && !hadOpenModal) {
    const prev = document.activeElement;
    if (prev instanceof HTMLElement) lastFocusBeforeModal = prev;
    const first = top.querySelector<HTMLElement>(
      'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    );
    if (!top.hasAttribute("tabindex")) top.tabIndex = -1;
    (first ?? top).focus();
  } else if (!top && hadOpenModal && lastFocusBeforeModal) {
    if (lastFocusBeforeModal.isConnected) lastFocusBeforeModal.focus();
    lastFocusBeforeModal = null;
  }
  hadOpenModal = Boolean(top);
});
for (const m of document.querySelectorAll<HTMLElement>(".modal")) {
  m.setAttribute("role", "dialog");
  m.setAttribute("aria-modal", "true");
  modalFocusObserver.observe(m, { attributes: true, attributeFilter: ["hidden"] });
}

/** Tab 别跑出弹窗：打开时把焦点圈在最上面那一层里。 */
function trapModalTab(e: KeyboardEvent, modal: HTMLElement) {
  const focusables = Array.from(
    modal.querySelectorAll<HTMLElement>(
      'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    ),
  ).filter((el) => el.offsetParent !== null);
  if (focusables.length === 0) return;
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  if (e.shiftKey && (document.activeElement === first || document.activeElement === modal)) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && document.activeElement === last) {
    e.preventDefault();
    first.focus();
  }
}

function typingInField(e: KeyboardEvent): boolean {
  const t = e.target as HTMLElement | null;
  if (!t) return false;
  return (
    t.tagName === "INPUT" ||
    t.tagName === "TEXTAREA" ||
    t.tagName === "SELECT" ||
    t.isContentEditable
  );
}

/** 焦点在按钮上时，回车/空格是「按这个按钮」，不该被我们抢去开大图。 */
function onWidget(e: KeyboardEvent): boolean {
  const t = e.target as HTMLElement | null;
  return !!t && (t.tagName === "BUTTON" || t.tagName === "A");
}

/** 分组视图里真正的网格容器是 .group-grid；#grid 只是 display:block 的分组外壳，
 *  读它的 gridTemplateColumns 永远拿到 none，↑↓ 会退化成逐张移动。 */
function gridColumns(): number {
  const grid = elGrid.querySelector<HTMLElement>(".group-grid") ?? elGrid;
  const tracks = getComputedStyle(grid).gridTemplateColumns;
  if (!tracks || tracks === "none") return 1;
  return Math.max(1, tracks.split(" ").filter(Boolean).length);
}

/** 方向键挪选中。没选中任何东西时，从第一张开始。 */
function moveSelection(delta: number) {
  if (items.length === 0) return;
  const current = items.findIndex((c) => selection.has(c.id));
  const next = current < 0 ? 0 : Math.min(items.length - 1, Math.max(0, current + delta));
  selectOnly(items[next].id);
  revealCard(items[next].id);
}

// ---------------------------------------------------------------------------
// 自定义快捷键：查表派发
//
// 动作与默认键位登记在 ./shortcuts.ts；这里只负责「当前键 → 动作 → 副作用」。
// 窗口级固定键（⌘A / ⌘Z / ⇧⌘Z / ⌘, / F / ⇧F）不进表，写死在下面的监听器里。
// ---------------------------------------------------------------------------

function currentCtx(): SC.Ctx {
  return elLoupe.hidden ? "grid" : "loupe";
}

/** 当前按键在所处场景下命中的可改键动作；没命中返回 undefined（交还给下面的固定逻辑）。 */
function resolveAction(e: KeyboardEvent): SC.ActionDef | undefined {
  const norm = SC.normKey(e);
  const ctx = currentCtx();
  return SC.ACTIONS.find(
    (a) => SC.bindingOf(a.id) === norm && (a.ctx === ctx || a.ctx === "both"),
  );
}

const COLOR_OF: Record<string, string> = {
  colorRed: "red",
  colorYellow: "yellow",
  colorGreen: "green",
  colorBlue: "blue",
  colorPurple: "purple",
};

/** 执行一个动作。openLoupe 的焦点在卡片控件上时由调用方先拦下，这里不再判断。 */
function runAction(id: string) {
  switch (id) {
    case "keep": applyDecision("keep"); break;
    case "reject": applyDecision("reject"); break;
    case "unmark": applyDecision("none"); break;
    case "star0": applyStars(0); break;
    case "star1": applyStars(1); break;
    case "star2": applyStars(2); break;
    case "star3": applyStars(3); break;
    case "star4": applyStars(4); break;
    case "star5": applyStars(5); break;
    case "colorRed":
    case "colorYellow":
    case "colorGreen":
    case "colorBlue":
    case "colorPurple":
      applyColor(COLOR_OF[id]);
      break;
    case "moveLeft": moveSelection(-1); break;
    case "moveRight": moveSelection(1); break;
    case "moveUp": moveSelection(-gridColumns()); break;
    case "moveDown": moveSelection(gridColumns()); break;
    case "openLoupe": {
      const idx = items.findIndex((c) => selection.has(c.id));
      if (idx >= 0) void openLoupe(idx);
      else if (items.length > 0) selectOnly(items[0].id);
      break;
    }
    case "searchFocus": elSearch.focus(); break;
    case "clearSel": clearSelection(); break;
    case "toggleSidebar": toggleSidebar(); break;
    case "colMinus":
      setCols(Math.min(MAX_COLS, Math.max(MIN_COLS, (colsByMode[uiMode] ?? gridColumns()) - 1)));
      break;
    case "colPlus":
      setCols(Math.min(MAX_COLS, Math.max(MIN_COLS, (colsByMode[uiMode] ?? gridColumns()) + 1)));
      break;
    case "loupePrev": stepLoupe(-1); break;
    case "loupeNext": stepLoupe(1); break;
    case "zoomIn": zoomBy(1.4); break;
    case "zoomOut": zoomBy(1 / 1.4); break;
    case "zoomActual": elLoupeZoomActual.click(); break;
    case "toggleAf": setAf(!showAf); break;
    case "toggleDetail": toggleDetail(); break;
    case "histogram": toggleHistogram(); break;
    case "rotateCw": void rotateCurrent(true); break;
    case "closeLoupe": closeLoupe(); break;
  }
}

// ---------------------------------------------------------------------------
// 自定义快捷键：设置弹窗 + 录制
// ---------------------------------------------------------------------------

const elShortcutsModal = $<HTMLElement>("#shortcuts-modal");
const elShortcutsList = $<HTMLElement>("#shortcuts-list");
const elShortcutsReset = $<HTMLButtonElement>("#shortcuts-reset");
const elShortcutsDone = $<HTMLButtonElement>("#shortcuts-done");
const btnShortcuts = $<HTMLButtonElement>("#btn-shortcuts");

let recordingId: string | null = null;
let recHandler: ((e: KeyboardEvent) => void) | null = null;

/** 大图底栏那行键位速查：按当前绑定生成，改键后跟着变。
 *  仍保持默认、且默认能压成连续区间的一组（1-5 星级、6-9 色标）用「首-末」；
 *  只要组内有一个被改过，就逐个列出真实键位，绝不显示过时的默认键。
 *  生成纯文本而非 <kbd>，是怕一排键帽把这行撑宽、挤到文件名和关闭按钮。 */
function refreshLoupeKeys() {
  const el = document.querySelector<HTMLElement>("#loupe-keys");
  if (!el) return;

  const key = (id: string) => SC.prettyKey(SC.bindingOf(id));
  const consecutive = (xs: string[]) =>
    xs.length > 1 &&
    xs.every((v) => v.length === 1) &&
    xs.every((v, i) => i === 0 || v.charCodeAt(0) === xs[i - 1].charCodeAt(0) + 1);

  /** 一组键的文案：默认且连续就压成「1-5」，否则老老实实逐个列。 */
  const group = (ids: string[], allowRange: boolean): string => {
    const defs = ids.map((id) => SC.prettyKey(SC.defaultOf(id)));
    const unchanged = ids.every((id) => SC.bindingOf(id) === SC.defaultOf(id));
    if (allowRange && unchanged && consecutive(defs)) {
      return `${key(ids[0])}-${key(ids[ids.length - 1])}`;
    }
    return ids.map(key).join(" ");
  };

  el.textContent = [
    `${group(["loupePrev", "loupeNext"], false)} 翻页`,
    `${key("keep")}/${key("reject")} 标记`,
    `${group(["star1", "star2", "star3", "star4", "star5"], true)} 打星`,
    `${key("star0")} 清星`,
    `${group(["colorRed", "colorYellow", "colorGreen", "colorBlue"], true)} 与 ${key("colorPurple")} 色标`,
    `${key("toggleDetail")} 详情`,
    `${key("toggleAf")} 对焦点`,
    `${key("histogram")} 直方图`,
    `${key("rotateCw")} 右转 90°`,
    `${key("zoomIn")} 放大 / ${key("zoomOut")} 缩小`,
    `${key("zoomActual")} 1:1`,
    // 鼠标手势与窗口级固定键不进注册表，本来就不能改，保持固定文案
    "滚轮缩放 · 双击放大 · F 全屏 · ⇧F 复位",
    `${key("closeLoupe")} 关闭`,
  ].join(" · ");
}

/** 卡片左侧色带的提示也读当前绑定——不能再用出厂键糊弄改过键的人。 */
function refreshStripeTitle(stripe: HTMLElement) {
  const color = stripe.dataset.color ?? "";
  const def = color ? findColor(color) : undefined;
  // colorRed / colorYellow … 正好是注册表里的动作 id，不必再维护一张映射表
  const actionId = color ? `color${color.charAt(0).toUpperCase()}${color.slice(1)}` : "";
  const key = actionId ? SC.prettyKey(SC.bindingOf(actionId)) : "";
  stripe.title = def && key ? `${def.label}色标 —— 按 ${key} 可取消` : "";
}

/** 同步界面上所有键位提示：带 [data-shortcut] 的 <kbd>/title、卡片色带 title、大图底栏速查。 */
function refreshKeyHints() {
  document.querySelectorAll<HTMLElement>("[data-shortcut]").forEach((el) => {
    const id = el.dataset.shortcut;
    if (!id) return;
    const key = SC.prettyKey(SC.bindingOf(id));
    const kbd = el.querySelector("kbd");
    if (kbd) kbd.textContent = key;
    if (el.title) el.title = el.title.replace(/（快捷键 .*?）/u, `（快捷键 ${key}）`);
  });
  // 卡片复用 DOM，改键时已经渲染出来的那些色带也要一并刷新
  document.querySelectorAll<HTMLElement>(".card-color[data-color]").forEach(refreshStripeTitle);
  refreshLoupeKeys();
}

const CTX_LABEL: Record<string, string> = { both: "通用", grid: "网格", loupe: "大图" };
const CTX_ORDER: Array<SC.Ctx | "both"> = ["both", "grid", "loupe"];

function renderShortcutList() {
  const conflicts = SC.conflictingIds();
  elShortcutsList.replaceChildren();
  for (const ctx of CTX_ORDER) {
    const acts = SC.ACTIONS.filter((a) => a.ctx === ctx);
    if (acts.length === 0) continue;
    const sec = document.createElement("div");
    sec.className = "shortcut-section";
    const h = document.createElement("h3");
    h.className = "shortcut-section-title";
    h.textContent = CTX_LABEL[ctx];
    sec.appendChild(h);
    for (const a of acts) {
      const row = document.createElement("div");
      row.className = "shortcut-row" + (conflicts.has(a.id) ? " is-conflict" : "");
      const label = document.createElement("span");
      label.className = "shortcut-label";
      label.textContent = a.label;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "keybtn";
      btn.dataset.id = a.id;
      if (recordingId === a.id) {
        btn.classList.add("is-recording");
        btn.textContent = "按下新键…";
        btn.title = "按 Esc 取消录制";
      } else {
        btn.textContent = SC.prettyKey(SC.bindingOf(a.id));
        if (conflicts.has(a.id)) btn.title = "同一场景里和另一个动作撞键了";
      }
      btn.addEventListener("click", () => startRecording(a.id));
      row.appendChild(label);
      row.appendChild(btn);
      sec.appendChild(row);
    }
    elShortcutsList.appendChild(sec);
  }
}

function startRecording(id: string) {
  recordingId = id;
  elShortcutsModal.classList.add("is-recording");
  renderShortcutList();
  recHandler = (e: KeyboardEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.key === "Escape") {
      stopRecording();
      return;
    }
    // 只按了修饰键（⌘/Shift/Ctrl/Alt）不算，避免录进 "shift+shift" 这种脏键
    if (e.key === "Shift" || e.key === "Control" || e.key === "Alt" || e.key === "Meta") return;
    SC.setBinding(id, SC.normKey(e));
    stopRecording();
    renderShortcutList();
    refreshKeyHints();
  };
  document.addEventListener("keydown", recHandler, true);
}

function stopRecording() {
  if (recHandler) {
    document.removeEventListener("keydown", recHandler, true);
    recHandler = null;
  }
  recordingId = null;
  elShortcutsModal.classList.remove("is-recording");
  renderShortcutList();
}

function openShortcutsDialog() {
  elShortcutsModal.hidden = false;
  renderShortcutList();
  refreshKeyHints();
}

function closeShortcutsDialog() {
  stopRecording();
  elShortcutsModal.hidden = true;
  btnShortcuts.focus();
}

btnShortcuts.addEventListener("click", openShortcutsDialog);
elShortcutsDone.addEventListener("click", closeShortcutsDialog);
elShortcutsModal.addEventListener("click", (e) => {
  if (e.target === elShortcutsModal) closeShortcutsDialog();
});
elShortcutsReset.addEventListener("click", () => {
  SC.resetBindings();
  renderShortcutList();
  refreshKeyHints();
  setHint("已恢复默认快捷键。");
});

window.addEventListener("keydown", (e) => {
  const meta = e.metaKey || e.ctrlKey;
  const key = e.key;

  // 首次键位卡也是弹窗：Esc 关掉，其余键一律不穿透到背后的网格
  if (!elWelcome.hidden) {
    if (key === "Escape") {
      e.preventDefault();
      closeWelcome();
    }
    return;
  }

  // 任意弹窗打开时，它才是当前的焦点：只认 Esc，其余快捷键一律不穿透到网格。
  // 弹窗清单见 openModalEntry()——拖放走的是同一份判断。
  const openModal = openModalEntry();
  if (openModal) {
    if (key === "Escape") {
      e.preventDefault();
      openModal[1]();
    } else if (key === "Tab") {
      const top = Array.from(document.querySelectorAll<HTMLElement>(".modal:not([hidden])")).pop();
      if (top) trapModalTab(e, top);
    }
    return;
  }

  // ⌘, / Ctrl+, 打开「显示哪些功能」。放在输入框判断之前——
  // 正在搜索框里打字时按它，也应该是打开设置，而不是打出一个逗号。
  if (meta && key === ",") {
    e.preventDefault();
    openFeatureDialog();
    return;
  }

  // ⌘A / Ctrl+A 全选。在输入框里就还给浏览器（选中文字）。
  if (meta && key.toLowerCase() === "a") {
    if (typingInField(e)) return;
    e.preventDefault();
    void selectAll();
    return;
  }

  if (typingInField(e)) return;

  // ---- 撤销 / 重做：⌘Z / ⇧⌘Z ----
  // 放在输入框判断之后，输入文字时把 ⌘Z 还给浏览器自己的撤销
  if (meta && key.toLowerCase() === "z") {
    e.preventDefault();
    if (e.shiftKey) void redoLast();
    else void undoLast();
    return;
  }

  // ---- 全屏：F ----
  // 大图里 ⇧F 是「复位缩放」——F 给了全屏之后，复位退到 Shift 上，
  // 因为 0 已经被「清除星级」占了。
  if (!meta && key.toLowerCase() === "f") {
    e.preventDefault();
    if (e.shiftKey && !elLoupe.hidden) resetZoom();
    else void toggleFullscreen();
    return;
  }

  // ---- 自定义快捷键：查表派发 ----
  // 窗口级固定键（⌘A / ⌘Z / ⇧⌘Z / ⌘, / F / ⇧F）已在上面处理；这里只接可改键的动作。
  // 焦点在卡片控件上时不抢「打开大图」（Enter / 空格），交还给控件自身。
  const act = resolveAction(e);
  if (act) {
    if (act.id === "openLoupe" && onWidget(e)) return;
    e.preventDefault();
    runAction(act.id);
    return;
  }
});

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 彩蛋（默认关，完全不参与选片逻辑）
//
// 连点顶栏 logo 5 次开关总闸。开了之后才有：空状态摄影名言、一批过完的
// 轻庆祝、⇧D 暗房安全灯、Konami 胶片边框。只写 localStorage，不碰数据库、
// 不碰标记与导出。暗房刻意不做持久化——重启就恢复正常色彩，
// 免得哪天开着它去判断白平衡。
// ---------------------------------------------------------------------------

const EASTER_KEY = "sp:easter";
let easterOn = localStorage.getItem(EASTER_KEY) === "1";
let darkroomOn = false;
let celebrated = false;

/** 中文意译，不冒充逐字原文；出处标在后面。 */
const PHOTO_QUOTES: Array<[string, string]> = [
  ["你不是「拍」下一张照片，而是「做」出一张照片。", "安塞尔·亚当斯 · 意译"],
  ["如果你的照片不够好，是因为你离得不够近。", "罗伯特·卡帕 · 意译"],
  ["底片是乐谱，照片是演奏。", "安塞尔·亚当斯 · 意译"],
  ["拍照要同时用上眼睛、头脑和心，缺一样都不成。", "亨利·卡蒂埃-布列松 · 意译"],
];
const easterQuote = (): [string, string] =>
  PHOTO_QUOTES[Math.floor(Math.random() * PHOTO_QUOTES.length)];

function setDarkroom(on: boolean) {
  darkroomOn = on;
  document.documentElement.classList.toggle("is-darkroom", on);
  setHint(
    on
      ? "暗房安全灯已开：仅用于夜间浏览，别用它判断照片色彩。再按 ⇧D 关掉。"
      : "暗房安全灯已关，颜色恢复正常。",
    on ? "warn" : "ok",
  );
}

function setEaster(on: boolean) {
  easterOn = on;
  localStorage.setItem(EASTER_KEY, on ? "1" : "0");
  if (!on) {
    if (darkroomOn) setDarkroom(false);
    document.body.classList.remove("easter-film");
  }
  setHint(
    on
      ? "彩蛋已开启：⇧D 暗房安全灯 · ↑↑↓↓←→←→BA 胶片边框 · 选完一批有小惊喜。再连点 5 次 logo 可关。"
      : "彩蛋已关闭。",
  );
}

// 连点 logo 5 次（1.5 秒内）开关总闸
let brandClicks = 0;
let brandClickAt = 0;
document.querySelector<HTMLElement>(".brand")?.addEventListener("click", () => {
  const now = Date.now();
  brandClicks = now - brandClickAt < 1500 ? brandClicks + 1 : 1;
  brandClickAt = now;
  if (brandClicks >= 5) {
    brandClicks = 0;
    setEaster(!easterOn);
  }
});

// ⇧D 暗房 + Konami 胶片边框，只在总闸打开时响应
const KONAMI = [
  "ArrowUp", "ArrowUp", "ArrowDown", "ArrowDown",
  "ArrowLeft", "ArrowRight", "ArrowLeft", "ArrowRight", "b", "a",
];
let konamiAt = 0;
window.addEventListener("keydown", (e) => {
  if (!easterOn || typingInField(e)) {
    konamiAt = 0;
    return;
  }
  if (e.shiftKey && e.key.toLowerCase() === "d") {
    e.preventDefault();
    setDarkroom(!darkroomOn);
    return;
  }
  const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  if (key !== KONAMI[konamiAt]) {
    konamiAt = key === KONAMI[0] ? 1 : 0;
    return;
  }
  konamiAt += 1;
  if (konamiAt === KONAMI.length) {
    konamiAt = 0;
    const on = document.body.classList.toggle("easter-film");
    setHint(on ? "胶片边框上好了，慢慢看。" : "胶片边框收起来了。");
  }
});

// ---------------------------------------------------------------------------
// 自动更新
//
// 启动后静默查一次、关于窗口的「检查更新」按钮手动查、查到后由用户决定装不装。
// 不做后台轮询：静态 latest.json 一次 GET 就够，轮询只会撞 GitHub 限流。
// 失败一律静默降级，断网时也该能正常选片；绝不自动重启——用户可能正在连续打标签。
//
// 关于窗口是独立 Webview，updater 与更新面板都在主窗口，那边只负责发请求、
// 显示结果；结果通过事件回传。这样它不需要任何 updater / dialog 插件权限。
// ---------------------------------------------------------------------------

const UPDATE_CHECK_REQUEST = "sp://update-check-request";
const UPDATE_CHECK_RESULT = "sp://update-check-result";

interface UpdateCheckResult {
  kind: "latest" | "available" | "error" | "busy";
  version?: string;
  message?: string;
}

/** 启动 8 秒那次静默检查不回传结果——关于窗口没有在等，也不该凭空弹窗。 */
function reportUpdateCheck(silent: boolean, result: UpdateCheckResult) {
  if (silent) return;
  void emit(UPDATE_CHECK_RESULT, result).catch(() => {});
}

const elBtnAbout = $<HTMLButtonElement>("#btn-about");
const elUpdateDot = $<HTMLElement>("#update-dot");
const elUpdatePanel = $<HTMLElement>("#update-panel");
const elUpdateTitle = $<HTMLElement>("#update-title");
const elUpdateNotes = $<HTMLElement>("#update-notes");
const elUpdateProgress = $<HTMLElement>("#update-progress");
const elUpdateProgressBar = $<HTMLElement>("#update-progress-bar");
const elUpdateError = $<HTMLElement>("#update-error");
const elUpdateNow = $<HTMLButtonElement>("#update-now");
const elUpdateLater = $<HTMLButtonElement>("#update-later");
const elUpdateClose = $<HTMLButtonElement>("#update-close");

let pendingUpdate: Update | null = null;
let updateBusy = false;

/**
 * 把 latest.json 的 notes 渲染成一条条更新项。内容来自 GitHub，一律
 * textContent 落到 DOM，不用 innerHTML。老清单或手写说明没有 "- " 前缀，
 * 就仍按整段文本显示，别把旧版本的更新提示弄成空白。
 */
function renderUpdateNotes(raw: string) {
  const text = raw.trim();
  const items = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^[-*·]\s+\S/.test(line))
    .map((line) => line.replace(/^[-*·]\s+/, ""));

  elUpdateNotes.replaceChildren();
  if (items.length === 0) {
    elUpdateNotes.textContent = text || "修复与改进，可到 Release 页查看完整说明。";
    return;
  }
  const ul = document.createElement("ul");
  ul.className = "update-notes-list";
  for (const item of items) {
    const li = document.createElement("li");
    li.textContent = item;
    ul.appendChild(li);
  }
  elUpdateNotes.appendChild(ul);
}

/**
 * 把 updater 抛出的底层错误翻成「能照着做」的中文。原来只写进状态栏，
 * 用户看到的只有「重试更新」四个字，根本不知道是网络、验签还是权限问题。
 */
function describeUpdateError(e: unknown): { summary: string; detail: string } {
  const raw = String(e ?? "");
  let summary: string;
  if (/504|502|503|gateway|timeout|timed out|connection|dns|network|error sending request|tcp|tls|reset|connection closed/i.test(raw)) {
    summary =
      "下载更新包时网络中断或被网关拦截（常见：代理节点 / GitHub Release 暂时连不上）。\n" +
      "可以点「重试更新」，或换网络、关掉代理再试；也可以到 Release 页手动下载 dmg 安装。";
  } else if (/signature|verify|minisign|invalid|mismatch|public key/i.test(raw)) {
    summary = "更新包验签失败，为安全起见没有安装。请到 Release 页手动下载 dmg，或等下个版本修复。";
  } else if (/permission|denied|read-only|os error 13|operation not permitted/i.test(raw)) {
    summary = "没有权限替换应用本体。请把 S·P 移到「应用程序」后重试，或手动下载 dmg 安装。";
  } else {
    summary = "更新没能装上，当前版本和数据都没动。可点「重试更新」，或到 Release 页手动下载 dmg。";
  }
  return { summary, detail: raw.length > 180 ? `${raw.slice(0, 180)}…` : raw };
}

function showUpdateError(e: unknown) {
  const { summary, detail } = describeUpdateError(e);
  elUpdateError.replaceChildren();
  elUpdateError.appendChild(document.createTextNode(summary));
  const line = document.createElement("span");
  line.className = "update-error-detail";
  line.textContent = `原始错误：${detail}`;
  elUpdateError.appendChild(line);
  elUpdateError.hidden = false;
}

function showUpdatePanel() {
  if (!pendingUpdate) return;
  elUpdateTitle.textContent = `发现新版本 ${pendingUpdate.version}`;
  renderUpdateNotes(pendingUpdate.body ?? "");
  elUpdateError.hidden = true;
  elUpdateError.replaceChildren();
  elUpdateProgress.hidden = true;
  elUpdateProgressBar.style.width = "0%";
  elUpdateNow.disabled = false;
  elUpdateNow.textContent = "立即更新";
  elUpdateLater.hidden = false;
  elUpdateClose.hidden = false;
  elUpdatePanel.hidden = false;
}

function dismissUpdatePanel() {
  if (updateBusy) return; // 下载中不让误关
  elUpdatePanel.hidden = true;
}

function setUpdateProgress(downloaded: number, total: number) {
  elUpdateProgress.hidden = false;
  const pct = total > 0 ? Math.min(100, Math.round((downloaded / total) * 100)) : 0;
  elUpdateProgressBar.style.width = `${pct}%`;
  elUpdateNow.textContent = total > 0 ? `下载中 ${pct}%` : "下载中…";
}

async function checkForUpdate(silent: boolean) {
  if (updateBusy) {
    reportUpdateCheck(silent, { kind: "busy" });
    return;
  }
  // 之前查到过就直接把面板叫回来，别再打一次网络请求
  if (pendingUpdate && !silent) {
    showUpdatePanel();
    reportUpdateCheck(false, { kind: "available", version: pendingUpdate.version });
    return;
  }
  updateBusy = true;
  try {
    const update = await check({ timeout: 15000 });
    if (update) {
      pendingUpdate = update;
      elUpdateDot.hidden = false;
      showUpdatePanel();
      reportUpdateCheck(silent, { kind: "available", version: update.version });
    } else {
      // 手动检查时除状态栏外，关于窗口还会弹一个明确的「已是最新版本」。
      if (!silent) setHint("已是最新版本");
      reportUpdateCheck(silent, { kind: "latest" });
    }
  } catch (e) {
    console.warn("[updater] 检查更新失败", e);
    if (!silent) setHint("检查更新失败，可到 Release 页手动下载", "warn");
    reportUpdateCheck(silent, {
      kind: "error",
      message: "网络或 GitHub 暂时连不上，可到 Release 页手动下载；选片不受影响。",
    });
  } finally {
    updateBusy = false;
  }
}

async function installUpdate() {
  const update = pendingUpdate;
  if (!update || updateBusy) return;
  updateBusy = true;
  elUpdateNow.disabled = true;
  elUpdateLater.hidden = true;
  elUpdateClose.hidden = true;
  elUpdateError.hidden = true;
  elUpdateError.replaceChildren();
  setUpdateProgress(0, 0);
  let downloaded = 0;
  let total = 0;
  try {
    await update.downloadAndInstall((event) => {
      if (event.event === "Started") {
        total = event.data.contentLength ?? 0;
      } else if (event.event === "Progress") {
        downloaded += event.data.chunkLength ?? 0;
        setUpdateProgress(downloaded, total);
      }
    });
    setHint("更新已安装，正在重启…");
    await relaunch();
  } catch (e) {
    console.error("[updater] 安装失败", e);
    showUpdateError(e);
    setHint("更新失败，原因已写在更新面板里", "error");
    elUpdateProgress.hidden = true;
    elUpdateNow.disabled = false;
    elUpdateNow.textContent = "重试更新";
    elUpdateLater.hidden = false;
    elUpdateClose.hidden = false;
  } finally {
    updateBusy = false;
  }
}

elBtnAbout.addEventListener("click", () => {
  void invoke("open_about").catch((e) => {
    setHint(`打开关于窗口失败：${String(e)}`, "error");
  });
});
void listen(UPDATE_CHECK_REQUEST, () => void checkForUpdate(false));
elUpdateNow.addEventListener("click", () => void installUpdate());
elUpdateLater.addEventListener("click", dismissUpdatePanel);
elUpdateClose.addEventListener("click", dismissUpdatePanel);

// 首屏铺完再查，别和扫描 / 分面统计抢网络与主线程。
// 放在顶层而不是 boot() 里：哪怕初始化失败，关于窗口的检查请求也仍能手动重试。
setTimeout(() => void checkForUpdate(true), 8000);

async function boot() {
  applyTheme(savedTheme());
  initSidebar();
  // 画质阈值由后端统一下发，别在前端再抄一份常量
  await loadQualityConfig();

  // 界面开关：head 里的内联脚本已经预置了 data-mode 防闪烁，
  // 这里把真正的启用清单写进 data-features、补齐列数与按钮状态。
  applyFeatures();
  // 首次进简洁档、且用户从没动过侧栏 → 默认收起；之后完全尊重用户自己的选择
  if (uiMode === "simple" && localStorage.getItem(SIDEBAR_KEY) === null) toggleSidebar(true);
  // 功能开着才恢复面板；关掉时不写 localStorage，偏好留给下次打开
  if (enabledFeatures.has("loupeHist")) toggleHistogram(histOpen);
  showWelcomeIfNeeded();

  // 分组依据选择器：本应用只有分组视图，始终显示
  elGroupMode.value = groupMode;
  elGroupMode.hidden = false;
  updateUndoRedo();

  await listen<ScanProgress>("scan://progress", (e) => showProgress(e.payload));
  await listen<ExportProgress>("export://progress", (e) => showExportProgress(e.payload));
  await setupDragDrop();
  await showStartupError();

  updateCullInfo();

  // 恢复上次的文件夹，先把已有索引铺出来（不等待扫描）
  const savedRoot = localStorage.getItem(ROOT_KEY);
  if (savedRoot) {
    rootPath = savedRoot;
    renderRoot();
    elRescan.disabled = false;
    setHint("正在载入图库…");
  }

  await refreshLibrary();

  // 把上一次保存的自定义键同步到界面（标记按钮 / 缩放按钮的 <kbd> 与 title）
  refreshKeyHints();

  if (savedRoot) {
    // 图库铺好之后再增量重扫：文件没变的话是纯 stat，秒级完成，
    // 没有这一步就不会发现「刚拷进来的一批新照片」。
    void startScan(savedRoot, { quiet: true });
  } else if (total === 0) {
    setHint("选择一个装有 NEF / JPG 的文件夹，选完会自动扫描并出图。");
  }
}

window.addEventListener("DOMContentLoaded", () => {
  void boot().catch((e) => {
    setHint(`初始化失败：${String(e)}`, "error");
  });
});

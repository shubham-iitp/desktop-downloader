// Types shared by the main process, the preload bridge and the renderer.

export type JobKind = 'file' | 'torrent' | 'metalink' | 'media' | 'telegram';
/** `postprocessing` = ffmpeg merging or extracting audio, yt-dlp jobs only. */
export type JobStatus = 'probing' | 'queued' | 'active' | 'postprocessing' | 'paused' | 'completed' | 'error' | 'cancelled';

/** Which tab of the main window a job belongs to. */
export type Tab = 'torrent' | 'normal' | 'videos' | 'telegram';
export const tabOf = (kind: JobKind): Tab =>
  kind === 'torrent' ? 'torrent' : kind === 'media' ? 'videos' : kind === 'telegram' ? 'telegram' : 'normal';

/** The folder new downloads on a tab go to: its own, or the file-links folder when "one folder" is on. */
export function folderFor(s: Pick<Settings, 'dirNormal' | 'dirTorrent' | 'dirVideos' | 'dirTelegram' | 'oneFolder'>, tab: Tab): string {
  if (s.oneFolder) return s.dirNormal;
  return tab === 'torrent' ? s.dirTorrent : tab === 'videos' ? s.dirVideos : tab === 'telegram' ? s.dirTelegram : s.dirNormal;
}

/** Which program downloads a job. Everything except yt-dlp video jobs and Telegram files runs through aria2. */
export type Engine = 'aria2' | 'ytdlp' | 'telegram';

export type ErrorCode =
  | 'NOT_A_FILE'
  | 'PROBE_FAILED'
  | 'HTTP_ERROR'
  | 'AUTH_REQUIRED'
  | 'DISK_ERROR'
  | 'NETWORK'
  | 'NO_RESUME'
  | 'CHECKSUM_FAILED'
  | 'ENGINE_CRASH'
  | 'FILE_EXISTS'
  | 'LINK_EXPIRED'
  | 'FORMAT_UNAVAILABLE'
  | 'MERGE_FAILED'
  | 'EXTRACTOR'
  | 'TELEGRAM_SIGNED_OUT'
  | 'TELEGRAM'
  | 'TELEGRAM_BUSY'
  | 'UNKNOWN';

export interface JobError {
  code: ErrorCode;
  message: string;
  detail?: string;
}

export interface JobOptions {
  /** File links: parts per file (aria2 split + max-connection-per-server). Torrents: max peers. */
  connections?: number;
  /** Per-job download cap in KB/s; undefined = no per-job cap. */
  speedLimitKBps?: number;
  /** "Name: value" headers (cookies, Authorization, Referer). Stored encrypted. */
  headers?: string[];
  /** 1-based indexes of torrent files to download. */
  selectFiles?: number[];
  /** Overwrite an existing file instead of keeping both. */
  overwrite?: boolean;
}

export interface Job {
  id: string;
  kind: JobKind;
  url: string;
  title: string;
  status: JobStatus;
  dir: string;
  files: string[];
  totalBytes: number | null;
  doneBytes: number;
  speed: number;
  uploadSpeed: number;
  eta: number | null;
  connections: number;
  seeders?: number;
  peers?: number;
  resumable: boolean;
  host?: string;
  /** "2 of 3 files" for a partial torrent selection. */
  selectionNote?: string;
  gid?: string;
  /** Torrents: every file path the torrent can create, selected or not (for Delete). */
  torrentFiles?: string[];
  /** Torrents: v1 info-hash, used to find the download in aria2 whatever its GID. */
  infoHash?: string;
  /** Name aria2 writes the file as (passed as `out` when the job is re-added). */
  outName?: string;
  options: JobOptions;
  /** Video jobs: which engine runs it (missing = aria2). */
  engine?: Engine;
  media?: MediaSpec;
  /** While postprocessing: what ffmpeg is doing ("Merging video and audio…"). */
  postNote?: string;
  /** Telegram files: where the file lives, so a fresh file reference can be read after a restart. */
  telegram?: TelegramRef;
  /** Completed without downloading: the file already existed and "If the file already exists" is Skip. */
  skipped?: boolean;
  /** Telegram asked to wait (FLOOD_WAIT) until this time (ms); the job resumes by itself. */
  waitUntil?: number;
  /** Paused because the Telegram session ended; resumes after signing in again. */
  signedOut?: boolean;
  /**
   * V4.1: the job's place in the queue (lower runs first). Missing on jobs from older versions,
   * which fall back to createdAt. Only the main process writes it.
   */
  order?: number;
  /** V4.1: added from the Telegram popup (saves to the Telegram folder whichever tab it runs in). */
  fromTelegram?: boolean;
  error?: JobError;
  retries?: number;
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
}

/** How a video job was found and which version of it was picked. */
export interface MediaSpec {
  source: 'ytdlp' | 'captured';
  /** Stream type the job downloads. */
  type: 'ytdlp' | 'hls' | 'dash' | 'progressive';
  /** Quality key from the popup: best, 2160 … 360, m4a, mp3, file, or a captured variant's height. */
  quality: string;
  /** Page the video was found on, re-scanned once if a captured link has expired. */
  pageUrl?: string;
  /** Netscape cookies.txt from the capture session, for yt-dlp. */
  cookieFile?: string;
  /** True once the source page was re-scanned after a 403. */
  rescanned?: boolean;
  /** yt-dlp jobs: true after the one automatic retry for "format unavailable". */
  formatRetried?: boolean;
}

export interface TorrentFile {
  index: number;
  name: string;
  size: number;
}

export type ProbeKind = 'file' | 'torrent' | 'metalink';

export interface ProbeResult {
  kind: ProbeKind;
  url: string;
  finalUrl?: string;
  filename: string;
  host?: string;
  size?: number | null;
  resumable: boolean;
  protocol?: string;
  files?: TorrentFile[];
  /** Torrent probes leave a paused download in aria2; job:add picks it up by this id. */
  probeId?: string;
  /** Torrent: number of peers metadata was fetched from (magnets). */
  peers?: number;
  /** True when a file with this name already exists in the target folder. */
  exists?: boolean;
  error?: { code: ErrorCode; message: string; status?: number };
}

export interface AddJobRequest {
  url: string;
  kind: JobKind;
  dir?: string;
  filename?: string;
  probeId?: string;
  resumable?: boolean;
  size?: number | null;
  options?: JobOptions;
  /** Set by the "Download anyway" / "Add anyway" overrides. */
  force?: boolean;
  /** kind 'media': the popup row and quality. The main process looks up the URL and headers itself. */
  /** `name`: the title typed over the row's own (the quality tag and extension are added to it). */
  media?: { sessionId: string; itemId: string; quality: string; name?: string };
  /** V5.1: a row of the "Download from your browser" popup (URL and cookies stay in the main process). */
  browserDl?: { itemId: string };
}

// ---------------------------------------------------------------- V2: video capture

/** A Chromium-based browser Fetch videos can launch. */
export interface Browser {
  id: string;
  name: string;
  path: string;
  /** Added by the user with Browse… (verified, saved in settings). */
  custom: boolean;
  /** The browser's own icon as a data: URL, when it could be read. */
  icon?: string;
}

export interface CustomBrowser {
  id: string;
  name: string;
  path: string;
}

export interface QualityOption {
  key: string;
  label: string;
  /** "48 MB", "~210 MB", or '' when unknown. */
  size: string;
}

/** One downloadable video in the "Videos found" popup. */
export interface CaptureItem {
  id: string;
  title: string;
  /** "youtube.com · found on keebblog.example.com/switch-roundup" */
  source: string;
  /** Seconds, if known. */
  duration?: number;
  /** data: URL (the renderer loads nothing remote). */
  thumbnail?: string;
  type: 'ytdlp' | 'hls' | 'dash' | 'progressive';
  qualities: QualityOption[];
  defaultQuality: string;
  /** V5: the popup group (a page sent from the browser extension) this row is listed under. */
  group?: string;
}

/** V5: one page in the "Videos found" popup, headed "From: <title> · <site>". */
export interface CaptureGroup {
  key: string;
  title: string;
  site: string;
  /** "Download button in Brave", "Fetch videos session in Google Chrome" */
  via: string;
  /** Its scan is still running ("Scanning this page…"). */
  scanning: boolean;
  /** Download was clicked again on a video already listed: highlight the group ("Already in this list"). */
  highlight: boolean;
  /** Scanned, and nothing downloadable was found on this page. */
  empty: boolean;
}

export interface VisitedPage {
  url: string;
  /** "yt-dlp: 2 videos", "HLS seen", "yt-dlp after session" */
  tag: string;
  ok: boolean;
}

export type CapturePhase = 'starting' | 'browsing' | 'scanning' | 'done';

export interface CaptureUpdate {
  sessionId: string;
  phase: CapturePhase;
  /** The link the session was started on. */
  url: string;
  browserId: string;
  browserName: string;
  pages: VisitedPage[];
  mediaSeen: number;
  progress: { done: number; total: number };
  items: CaptureItem[];
  /** Set when the session couldn't start. */
  error?: string;
  /** V5: pages sent from the browser extension (and the Fetch videos session they joined). */
  groups?: CaptureGroup[];
  /** V5: the popup was opened by the browser extension. */
  fromExtension?: boolean;
  /**
   * Fetch videos on a link yt-dlp reads directly (no browser): the playlist's title, how many
   * videos it lists (0 until listed), and how many couldn't be read (private, removed).
   * `blocked`: YouTube answered "confirm you're not a bot", so reading stopped.
   */
  fromLink?: { title?: string; total: number; unreadable: number; blocked?: boolean };
}

export type CaptureStartError = 'NO_BROWSER' | 'NO_START' | 'BUSY' | 'BAD_URL';

// ---------------------------------------------------------------- V3: Telegram

/** A group or channel the app can read (stored ids are strings: they don't fit in a JS number safely). */
export interface TelegramPeer {
  kind: 'channel' | 'chat';
  id: string;
  accessHash?: string;
}

/** A Telegram job's message: the drop group and the message id. */
export interface TelegramRef {
  peer: TelegramPeer;
  msgId: number;
  mime?: string;
}

export interface TelegramChat {
  /** `${kind}:${id}` */
  key: string;
  name: string;
  /** "Private group · only you · 3 topics" */
  sub: string;
  /** Set when other people post there too. */
  warn?: string;
}

export interface TelegramDropGroup {
  peer: TelegramPeer;
  name: string;
  /** "Private group · 3 topics, all read on Fetch" */
  sub: string;
}

export interface TelegramAccount {
  name: string;
  username?: string;
  /** "+91 98765 •••10" */
  phone?: string;
  since: number;
}

export type TelegramLoginPhase = 'idle' | 'qr' | 'phone' | 'code' | 'password' | 'done';

export interface TelegramLogin {
  phase: TelegramLoginPhase;
  /** QR phase: the code as an SVG data: URL. */
  qr?: string;
  /** Code phase: the number the code went to, masked. */
  phoneMasked?: string;
  /** Code phase: true when the code went to the Telegram app, false for SMS. */
  viaApp?: boolean;
  /** Password phase: the account's password hint. */
  hint?: string;
  error?: string;
  busy?: boolean;
}

export interface TelegramStatus {
  /** False when this build has no Telegram API credentials. */
  configured: boolean;
  signedIn: boolean;
  account?: TelegramAccount;
  dropGroup?: TelegramDropGroup;
  /** The saved drop group can't be opened any more. */
  groupGone?: boolean;
  /** The session was ended from another device. */
  revoked?: boolean;
  login: TelegramLogin;
}

export type TelegramItemType = 'video' | 'audio' | 'doc' | 'link' | 'torrent';
/** tg = Telegram file, tgtorrent = .torrent document, magnet, aria2 = direct link, ytdlp = video page. */
export type TelegramItemSrc = 'tg' | 'tgtorrent' | 'magnet' | 'aria2' | 'ytdlp';

/** One row of the Telegram popup. */
export interface TelegramItem {
  id: string;
  type: TelegramItemType;
  src: TelegramItemSrc;
  name: string;
  size?: number;
  /** "Telegram file · video/mp4 · forwarded from CS Lectures" */
  meta: string;
  /** Message time, ms. */
  when: number;
  /** A link still being checked. */
  checking?: boolean;
  qualities?: QualityOption[];
  defaultQuality?: string;
}

export interface TelegramFetchUpdate {
  fetchId: string;
  phase: 'reading' | 'checking' | 'done';
  hours: number;
  /** Messages read so far. */
  read: number;
  /** Links still being checked. */
  checking: number;
  /** Stopped at the 1,000-message cap. */
  capped: boolean;
  items: TelegramItem[];
  error?: string;
}

export interface TelegramAddRequest {
  fetchId: string;
  picks: { itemId: string; quality?: string }[];
  /** Folder for Telegram files (links, torrents and videos use their own tab's folder). */
  dir: string;
}

export interface EngineInfo {
  name: string;
  version: string;
  source: 'Bundled' | 'Updated copy';
  ready: boolean;
  path: string;
}

export interface EnginesStatus {
  ytdlp: EngineInfo & { checking: boolean; note: string };
  ffmpeg: EngineInfo;
  deno: EngineInfo;
}

export interface JobUpdate {
  id: string;
  job?: Job;
  removed?: boolean;
}

/** Speed limits in KB/s: -1 = unlimited, 1 = 1 KB/s, n*1000 = n MB/s (the design's slider scale). */
export type SpeedLimit = number;

export type SeedMode = '0' | '30' | '120' | 'ratio';
export type HistoryKeep = '7' | '30' | '90' | 'forever';
export type ExistsPolicy = 'rename' | 'overwrite' | 'skip' | 'ask';
export type ThemeMode = 'dark' | 'light' | 'system';
export type Density = 'comfortable' | 'compact';

export const FONTS = [
  'Montserrat',
  'Roboto',
  'Open Sans',
  'Lato',
  'Inter',
  'Oswald',
  'Source Sans 3',
  'Raleway',
  'PT Sans',
  'Merriweather'
] as const;
export type FontName = (typeof FONTS)[number];

export interface Settings {
  // General
  startOnLogin: boolean;
  notifyDone: boolean;
  notifyFail: boolean;
  resumeOnLaunch: boolean;
  // Downloads & folders
  dirNormal: string;
  dirTorrent: string;
  dirVideos: string;
  dirTelegram: string;
  /** Every download goes to dirNormal; the other folders are kept for when this is turned off. */
  oneFolder: boolean;
  connectionsPerFile: number;
  peersPerTorrent: number;
  ifExists: ExistsPolicy;
  prealloc: boolean;
  // Download engine
  maxConcurrent: number;
  downloadLimit: SpeedLimit;
  uploadLimit: SpeedLimit;
  seedMode: SeedMode;
  historyKeep: HistoryKeep;
  // Appearance
  theme: ThemeMode;
  font: FontName;
  density: Density;
  /** V4.2: every tab's queue shows one line per download (title bar › Collapse / Expand). */
  collapsedQueue: boolean;
  // Video capture
  /** Default browser id for Fetch videos ('' = the first one found). */
  captureBrowser: string;
  customBrowsers: CustomBrowser[];
  // Telegram
  telegramDropGroup: TelegramDropGroup | null;
  /** Hours the Telegram tab's range starts at: 6, 24 or 168. */
  telegramDefaultRange: number;
  /** Telegram downloads that run at once: 1 or 2 (more risks Telegram's limits). */
  telegramParallel: number;
  // Updates
  /** A new version downloads in the background once found (it installs only on restart or quit). */
  autoDownloadUpdates: boolean;
  /** Check on launch, and once a day while the app is open. */
  checkUpdatesOnLaunch: boolean;
}

// ---------------------------------------------------------------- V4: app updates

/**
 * Settings › Updates. `ready` is drawn as the "downloads running" variant while jobs are active.
 * `later` (Not now) lasts until the next launch; nothing about it is stored.
 */
export type UpdateState =
  | 'idle'
  | 'checking'
  | 'upToDate'
  | 'failed'
  | 'available'
  | 'later'
  | 'downloading'
  | 'downloadFailed'
  | 'ready'
  | 'readyLater'
  | 'restarting'
  | 'updated';

export interface UpdateProgress {
  percent: number;
  transferred: number;
  total: number;
  bytesPerSecond: number;
}

export interface UpdateStatus {
  state: UpdateState;
  /** The running version, e.g. '0.4.0'. */
  currentVersion: string;
  newVersion?: string;
  /** Plain-text bullets of the release's "New in X" list. */
  releaseNotes?: string[];
  /** ISO date. */
  releaseDate?: string;
  sizeBytes?: number;
  /** While downloading; kept in downloadFailed to show where it stopped. */
  progress?: UpdateProgress;
  /** Last successful check, ISO time. */
  lastChecked?: string;
  /** A specific message for `failed` (install didn't happen, not the installed app). Absent = couldn't reach the server. */
  error?: string;
  /**
   * This build can download and install updates itself. False for the portable exe and Linux .deb:
   * they only learn about a new version and link to the website.
   */
  canInstall: boolean;
  /** The app just reopened after Restart now: open Settings › Updates to show the result. */
  showOnLaunch?: boolean;
  /** Latest release page ("Download from the website instead"). */
  websiteUrl: string;
  /** This version's release page (the footer's Release notes link). */
  releaseUrl: string;
}

export type EngineState = 'starting' | 'running' | 'restarting' | 'missing' | 'crashed';

export interface EngineStatus {
  state: EngineState;
  version?: string;
  binPath: string;
  startedAt?: number;
  error?: string;
}

export interface GlobalStat {
  downloadSpeed: number;
  uploadSpeed: number;
  numActive: number;
  numWaiting: number;
}

export interface AppInfo {
  platform: NodeJS.Platform | string;
  version: string;
  isMac: boolean;
}

/** IPC handlers that can fail in user-facing ways return this instead of throwing. */
export type Result<T> = { ok: true; value: T } | { ok: false; error: JobError };

/** V4.1: where a dragged tile was dropped. `start`: at the top (Starts now); `before`: in Up next, before that job (null = the end). */
export type MoveTarget = { start: true } | { before: string | null };

/** V4.1: what a move did. `moveId` is null when nothing changed (dropped back where it was). */
export interface MoveResult {
  moveId: string | null;
  message: string;
}

export type CloseChoice = 'hide' | 'quit' | 'cancel';

/** Whether Downloader is what opens magnet: links and .torrent files right now. */
export interface DefaultsState {
  magnet: boolean;
  torrent: boolean;
  /** .torrent file handling can be switched from the app (Windows). */
  torrentSupported: boolean;
}
export type AppCommand = 'open-torrent' | 'settings' | 'ask-close';

// ---------------------------------------------------------------- V5: browser extension

export interface ExtensionBrowser {
  id: string;
  name: string;
  /** chrome://extensions, edge://extensions… */
  page: string;
  /** Where that browser keeps its Developer mode switch. */
  devHint: string;
  /** connected: its extension said hello; old: it runs an older copy than this app ships; none: not set up. */
  state: 'connected' | 'old' | 'none';
  version?: string;
  lastSeen?: number;
}

/** Settings › Browser extension. */
export interface ExtensionStatus {
  /** Windows only for now. */
  supported: boolean;
  /** The shared on/off switch (extension.json; the latest change, app or extension, wins). */
  enabled: boolean;
  /** The folder to pick in Load unpacked (a stable copy in the app's data folder). */
  folder: string;
  /** The extension version this app ships (always the app's version). */
  version: string;
  browsers: ExtensionBrowser[];
  /** V5.1: take over browser downloads of these file types (synced through extension.json). */
  captureDownloads: boolean;
  captureTypes: string[];
}

export const DEFAULT_CAPTURE_TYPES = ['mp4', 'mkv', 'webm', 'mov', 'avi', 'mp3', 'm4a', 'flac', 'zip', 'rar', '7z', 'iso', 'exe', 'msi', 'dmg', 'pkg', 'deb', 'apk'];

export type BrowserDownloadType = 'video' | 'audio' | 'archive' | 'installer' | 'other';

/** V5.1: one download taken over from a browser, in the "Download from your browser" popup. */
export interface BrowserDownloadItem {
  id: string;
  name: string;
  type: BrowserDownloadType;
  size: number | null;
  /** The page the download started from (its site), else the file's host. */
  site: string;
  mime?: string;
  /** null while checking, or when the check failed. */
  resumable: boolean | null;
  /** The link is being checked with the browser's cookies. */
  checking: boolean;
  /** The check failed: what the browser reported is shown, with this note. */
  note?: string;
  browserName: string;
  at: number;
}

/** The extension's settings page › Updates: the app's update status in one line. */
export interface ExtensionUpdateSummary {
  state: UpdateState;
  line: string;
  /** Still checking, downloading or restarting: the page asks again shortly. */
  busy?: boolean;
  percent?: number;
  action?: 'download' | 'restart' | 'website';
  actionLabel?: string;
  url?: string;
}

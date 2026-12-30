import type {
  AddJobRequest,
  BrowserDownloadItem,
  AppCommand,
  AppInfo,
  Browser,
  CaptureStartError,
  CaptureUpdate,
  DefaultsState,
  EnginesStatus,
  CloseChoice,
  EngineStatus,
  ExtensionStatus,
  Job,
  JobUpdate,
  MoveResult,
  MoveTarget,
  ProbeResult,
  Result,
  Settings,
  Tab,
  TelegramAddRequest,
  TelegramChat,
  TelegramFetchUpdate,
  TelegramStatus,
  UpdateStatus
} from '../shared/types';

/** The typed API the preload exposes to the renderer as `window.dl`. */
export interface DownloaderApi {
  probe(url: string, opts?: { headers?: string[]; dir?: string }): Promise<Result<ProbeResult>>;
  add(req: AddJobRequest): Promise<Result<Job>>;
  pause(id: string): Promise<Result<Job>>;
  resume(id: string): Promise<Result<Job>>;
  cancel(id: string, deleteFiles: boolean): Promise<Result<void>>;
  /** Delete completed / paused / all: `cancel` for each job. */
  cancelMany(ids: string[], deleteFiles: boolean): Promise<Result<void>>;
  retry(id: string): Promise<Result<Job>>;
  setConnections(id: string, n: number): Promise<Result<Job>>;
  /** V4.1: drop a tile at the top (Starts now) or before another tile in Up next. */
  move(id: string, target: MoveTarget): Promise<Result<MoveResult>>;
  /** Undoes the last move only. */
  undoMove(moveId: string): Promise<Result<MoveResult>>;
  /** Stop all: pauses every waiting and downloading job on the tab. */
  pauseAll(tab: Tab): Promise<Result<void>>;
  /** Start all: resumes every paused job on the tab; the slots limit how many run at once. */
  resumeAll(tab: Tab): Promise<Result<void>>;
  clearCompleted(tab: Tab): Promise<Result<void>>;
  list(): Promise<Job[]>;
  reveal(id: string): Promise<void>;
  getSettings(): Promise<Settings>;
  setSettings(patch: Partial<Settings>): Promise<Settings>;
  pickFolder(start?: string): Promise<string | null>;
  pickTorrent(): Promise<string | null>;
  engineStatus(): Promise<EngineStatus>;
  restartEngine(): Promise<void>;
  openLog(): Promise<void>;
  logTail(): Promise<string>;
  appInfo(): Promise<AppInfo>;
  closeChoice(c: CloseChoice): Promise<void>;
  quit(): Promise<void>;
  /** A magnet link the app was launched with, if the renderer hasn't taken it yet. */
  takePendingLink(): Promise<string | null>;
  /** A magnet link clicked while the app is running. */
  onOpenLink(cb: (link: string) => void): () => void;
  openExternal(url: string): Promise<void>;
  minimize(): Promise<void>;
  toggleMaximize(): Promise<void>;
  closeWindow(): Promise<void>;
  onUpdate(cb: (u: JobUpdate[]) => void): () => void;
  isMaximized(): Promise<boolean>;
  onMaximized(cb: (on: boolean) => void): () => void;
  onEngineStatus(cb: (s: EngineStatus) => void): () => void;
  onCommand(cb: (c: AppCommand) => void): () => void;

  // V2: Fetch videos
  browsers(): Promise<Browser[]>;
  /** File dialog + Chromium check. null = cancelled. */
  addBrowser(): Promise<Browser | { error: 'NOT_CHROMIUM' } | null>;
  removeBrowser(id: string): Promise<Settings>;
  startCapture(url: string, browserId: string): Promise<{ sessionId: string } | { error: CaptureStartError; message?: string }>;
  /** Fetch videos on a link yt-dlp reads directly (no browser). `playlist`: whole playlist or just the video. */
  fetchLink(url: string, playlist?: boolean): Promise<{ sessionId: string } | { error: CaptureStartError; message?: string }>;
  endCapture(sessionId: string): Promise<void>;
  discardCapture(sessionId: string): Promise<void>;
  currentCapture(): Promise<CaptureUpdate | null>;
  clearCaptureData(): Promise<boolean>;
  onCapture(cb: (u: CaptureUpdate | null) => void): () => void;
  enginesStatus(): Promise<EnginesStatus>;
  checkYtdlp(): Promise<EnginesStatus>;
  onEngines(cb: (s: EnginesStatus) => void): () => void;

  // magnet: links / .torrent files
  getDefaults(): Promise<DefaultsState>;
  /** blocked = Windows kept another app; Default apps was opened for the user to confirm. */
  setDefaults(want: { magnet?: boolean; torrent?: boolean }): Promise<DefaultsState & { blocked: boolean }>;
  /** True on the first open of a fresh install (or of the portable exe). */
  firstRunAsk(): Promise<boolean>;
  firstRunDone(): Promise<void>;

  // V3: Telegram
  tgStatus(): Promise<TelegramStatus>;
  /** Sign-in progress arrives on onTgStatus (QR images, code, password, done). */
  tgLoginQr(): Promise<void>;
  tgLoginPhone(phone: string): Promise<void>;
  tgResendCode(): Promise<void>;
  tgSubmitCode(code: string): Promise<void>;
  tgSubmitPassword(password: string): Promise<void>;
  tgCancelLogin(): Promise<void>;
  tgLogout(): Promise<void>;
  tgChats(): Promise<Result<TelegramChat[]>>;
  tgSetDropGroup(key: string): Promise<Result<TelegramStatus>>;
  /** Starts a Fetch; items stream on onTgFetch. */
  tgFetch(hours: number): Promise<Result<string>>;
  tgCloseFetch(fetchId: string): Promise<void>;
  tgAdd(req: TelegramAddRequest): Promise<Result<{ added: Partial<Record<Tab, number>>; failures: string[] }>>;
  onTgStatus(cb: (s: TelegramStatus) => void): () => void;
  onTgFetch(cb: (u: TelegramFetchUpdate) => void): () => void;

  // V4: app updates
  updatesStatus(): Promise<UpdateStatus>;
  /** Check again / Try again. Progress arrives on onUpdates. */
  updatesCheck(): Promise<void>;
  /** Download update / Try again after a failed download. */
  updatesDownload(): Promise<void>;
  updatesCancel(): Promise<void>;
  /** Not now, or Restart later. */
  updatesLater(): Promise<void>;
  updatesRestart(): Promise<void>;
  onUpdates(cb: (s: UpdateStatus) => void): () => void;
  // V5: browser extension
  extensionStatus(): Promise<ExtensionStatus>;
  extensionSetEnabled(on: boolean): Promise<ExtensionStatus>;
  /** Opens that browser on its extensions page; false if the browser wasn't found. */
  extensionOpenPage(browserId: string): Promise<boolean>;
  extensionOpenFolder(): Promise<void>;
  onExtension(cb: (s: ExtensionStatus) => void): () => void;
  extensionSetCapture(patch: { captureDownloads?: boolean; captureTypes?: string[] }): Promise<ExtensionStatus>;
  // V5.1: downloads taken over from browsers
  bdlList(): Promise<BrowserDownloadItem[]>;
  /** Closing the popup: rows not added are dropped. */
  bdlClose(): Promise<void>;
  onBdl(cb: (list: BrowserDownloadItem[]) => void): () => void;
}

declare global {
  interface Window {
    dl: DownloaderApi;
  }
}

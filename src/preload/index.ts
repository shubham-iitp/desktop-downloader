import { contextBridge, ipcRenderer } from 'electron';
import type { DownloaderApi } from './api';

const on =
  <T>(channel: string) =>
  (cb: (v: T) => void) => {
    const h = (_: unknown, v: T) => cb(v);
    ipcRenderer.on(channel, h);
    return () => {
      ipcRenderer.off(channel, h);
    };
  };

const api: DownloaderApi = {
  probe: (url, opts) => ipcRenderer.invoke('job:probe', url, opts),
  add: (req) => ipcRenderer.invoke('job:add', req),
  pause: (id) => ipcRenderer.invoke('job:pause', id),
  resume: (id) => ipcRenderer.invoke('job:resume', id),
  cancel: (id, deleteFiles) => ipcRenderer.invoke('job:cancel', id, deleteFiles),
  retry: (id) => ipcRenderer.invoke('job:retry', id),
  setConnections: (id, n) => ipcRenderer.invoke('job:setConnections', id, n),
  move: (id, target) => ipcRenderer.invoke('job:move', id, target),
  undoMove: (moveId) => ipcRenderer.invoke('job:undoMove', moveId),
  clearCompleted: (tab) => ipcRenderer.invoke('job:clearCompleted', tab),
  list: () => ipcRenderer.invoke('job:list'),
  reveal: (id) => ipcRenderer.invoke('job:reveal', id),
  getSettings: () => ipcRenderer.invoke('settings:get'),
  setSettings: (patch) => ipcRenderer.invoke('settings:set', patch),
  pickFolder: (start) => ipcRenderer.invoke('dialog:pickFolder', start),
  pickTorrent: () => ipcRenderer.invoke('dialog:pickTorrent'),
  engineStatus: () => ipcRenderer.invoke('engine:status'),
  restartEngine: () => ipcRenderer.invoke('engine:restart'),
  openLog: () => ipcRenderer.invoke('engine:openLog'),
  logTail: () => ipcRenderer.invoke('engine:logTail'),
  appInfo: () => ipcRenderer.invoke('app:info'),
  closeChoice: (c) => ipcRenderer.invoke('app:closeChoice', c),
  quit: () => ipcRenderer.invoke('app:quit'),
  takePendingLink: () => ipcRenderer.invoke('app:takePendingLink'),
  onOpenLink: on('app:openLink'),
  openExternal: (url) => ipcRenderer.invoke('app:openExternal', url),
  minimize: () => ipcRenderer.invoke('win:minimize'),
  toggleMaximize: () => ipcRenderer.invoke('win:toggleMaximize'),
  closeWindow: () => ipcRenderer.invoke('win:close'),
  onUpdate: on('job:update'),
  onEngineStatus: on('engine:status'),
  onCommand: on('app:command'),
  browsers: () => ipcRenderer.invoke('capture:browsers'),
  addBrowser: () => ipcRenderer.invoke('capture:addBrowser'),
  removeBrowser: (id) => ipcRenderer.invoke('capture:removeBrowser', id),
  startCapture: (url, browserId) => ipcRenderer.invoke('capture:start', { url, browserId }),
  endCapture: (sid) => ipcRenderer.invoke('capture:end', sid),
  discardCapture: (sid) => ipcRenderer.invoke('capture:discard', sid),
  currentCapture: () => ipcRenderer.invoke('capture:current'),
  clearCaptureData: () => ipcRenderer.invoke('capture:clearData'),
  onCapture: on('capture:update'),
  enginesStatus: () => ipcRenderer.invoke('engines:status'),
  checkYtdlp: () => ipcRenderer.invoke('engines:checkYtdlp'),
  onEngines: on('engines:update'),
  getDefaults: () => ipcRenderer.invoke('defaults:get'),
  setDefaults: (w) => ipcRenderer.invoke('defaults:set', w),
  firstRunAsk: () => ipcRenderer.invoke('firstRun:ask'),
  firstRunDone: () => ipcRenderer.invoke('firstRun:done'),
  tgStatus: () => ipcRenderer.invoke('telegram:status'),
  tgLoginQr: () => ipcRenderer.invoke('telegram:loginQr'),
  tgLoginPhone: (phone) => ipcRenderer.invoke('telegram:loginPhone', phone),
  tgResendCode: () => ipcRenderer.invoke('telegram:resendCode'),
  tgSubmitCode: (code) => ipcRenderer.invoke('telegram:submitCode', code),
  tgSubmitPassword: (pw) => ipcRenderer.invoke('telegram:submitPassword', pw),
  tgCancelLogin: () => ipcRenderer.invoke('telegram:cancelLogin'),
  tgLogout: () => ipcRenderer.invoke('telegram:logout'),
  tgChats: () => ipcRenderer.invoke('telegram:chats'),
  tgSetDropGroup: (key) => ipcRenderer.invoke('telegram:setDropGroup', key),
  tgFetch: (hours) => ipcRenderer.invoke('telegram:fetch', hours),
  tgCloseFetch: (id) => ipcRenderer.invoke('telegram:closeFetch', id),
  tgAdd: (req) => ipcRenderer.invoke('telegram:add', req),
  onTgStatus: on('telegram:status'),
  onTgFetch: on('telegram:fetch'),
  updatesStatus: () => ipcRenderer.invoke('updates:get'),
  updatesCheck: () => ipcRenderer.invoke('updates:check'),
  updatesDownload: () => ipcRenderer.invoke('updates:download'),
  updatesCancel: () => ipcRenderer.invoke('updates:cancel'),
  updatesLater: () => ipcRenderer.invoke('updates:later'),
  updatesRestart: () => ipcRenderer.invoke('updates:restart'),
  onUpdates: on('updates:status'),
  extensionStatus: () => ipcRenderer.invoke('extension:status'),
  extensionSetEnabled: (on) => ipcRenderer.invoke('extension:setEnabled', on),
  extensionOpenPage: (b) => ipcRenderer.invoke('extension:openPage', b),
  extensionOpenFolder: () => ipcRenderer.invoke('extension:openFolder'),
  onExtension: on('extension:status')
};

contextBridge.exposeInMainWorld('dl', api);

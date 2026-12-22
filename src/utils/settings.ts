import { invoke } from '@tauri-apps/api/core';
import type { FileTab } from '../types';
import type { DefaultFolder, PinnedFile } from '../store/types';
import { loadWorkspaceSession } from './workspaceSession';

export const DEFAULT_MAX_OPEN_TABS = 7;
export const MIN_OPEN_TABS_LIMIT = 1;
export const MAX_OPEN_TABS_LIMIT = 50;
export const DEFAULT_MAX_RECENT_FILES = 20;
export const MIN_RECENT_FILES_LIMIT = 1;
export const MAX_RECENT_FILES_LIMIT = 100;
export const DEFAULT_FILE_EXTENSION = '.md';
export const DEFAULT_COMMON_FILE_EXTENSIONS = ['.json', '.ipynb', '.md'] as const;

export function sanitizeMaxOpenTabs(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_MAX_OPEN_TABS;
  }

  return Math.min(
    MAX_OPEN_TABS_LIMIT,
    Math.max(MIN_OPEN_TABS_LIMIT, Math.round(value)),
  );
}
export function sanitizeMaxRecentFiles(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_MAX_RECENT_FILES;
  }

  return Math.min(
    MAX_RECENT_FILES_LIMIT,
    Math.max(MIN_RECENT_FILES_LIMIT, Math.round(value)),
  );
}

/** 规范化单个文件后缀：统一为 ".ext" 形式，空值或含非法字符时返回 null */
export function normalizeFileExtension(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const extension = value.trim().replace(/^\.+/, '').replace(/\.+$/, '');
  if (!extension || /[\\/:*?"<>|\s]/.test(extension)) {
    return null;
  }
  return `.${extension}`;
}

/** 规范化默认文件后缀：非法或空值回退到 .md */
export function sanitizeDefaultFileExtension(value: unknown): string {
  return normalizeFileExtension(value) ?? DEFAULT_FILE_EXTENSION;
}

/** 清洗常用创建的文件类型：规范化、去重（忽略大小写）；非数组回退到内置列表 */
export function sanitizeCommonFileExtensions(value: unknown): string[] {
  if (!Array.isArray(value)) return [...DEFAULT_COMMON_FILE_EXTENSIONS];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value) {
    const extension = normalizeFileExtension(item);
    if (!extension) continue;
    const key = extension.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(extension);
  }
  return result;
}

/** 顶部栏右键新建菜单里显示的类型名称 */
export function getCommonFileTypeLabel(extension: string): string {
  switch (extension.toLowerCase()) {
    case '.json':
      return 'JSON 文件';
    case '.ipynb':
      return 'Notebook 文件';
    case '.md':
      return 'Markdown 文件';
    case '.txt':
      return '文本文件';
    case '.py':
      return 'Python 文件';
    case '.ts':
      return 'TypeScript 文件';
    case '.tsx':
      return 'TSX 文件';
    case '.js':
      return 'JavaScript 文件';
    case '.jsx':
      return 'JSX 文件';
    case '.yml':
    case '.yaml':
      return 'YAML 文件';
    case '.html':
      return 'HTML 文件';
    case '.css':
      return 'CSS 文件';
    case '.sql':
      return 'SQL 文件';
    default:
      return `${extension.replace(/^\./, '').toUpperCase()} 文件`;
  }
}

/** 清洗最近文件列表：保留字符串、去重、按上限截断 */
export function sanitizeRecentFiles(value: unknown, max: number): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || !item) continue;
    const path = item.replace(/\\/g, '/').replace(/\/$/, '');
    if (!path || seen.has(path)) continue;
    seen.add(path);
    normalized.push(path);
  }
  return normalized.slice(0, max);
}

export interface AppSettings {
  isLeftSidebarCollapsed: boolean;
  isRightSidebarCollapsed: boolean;
  isTerminalVisible: boolean;
  leftSidebarWidth: number;
  rightSidebarWidth: number;
  terminalHeight: number;
  editorWordWrap: boolean;
  autoSaveOnEdit: boolean;
  /** 清空空文件时移到系统回收站（false 为直接永久删除） */
  deleteEmptyFilesToTrash: boolean;
  windowSize?: { width: number; height: number };
  windowPosition?: { x: number; y: number };
  tabs: FileTab[];
  activeTabId: string | null;
  /** 已固定的标签页路径（规范化正斜杠）；重启后恢复固定状态，固定标签不受标签页上限自动关闭 */
  pinnedTabPaths: string[];
  rootPaths: string[];
  defaultFolders: DefaultFolder[];
  pinnedFiles: PinnedFile[];
  expandedFolders: string[];
  pinnedFolders: string[];
  rightSidebarIconOrder?: string[];
  captureProtection: boolean;
  maxOpenTabs: number;
  sidebarSortField: 'name' | 'modified';
  sidebarSortOrder: 'asc' | 'desc';
  rootPathOrder?: string[];
  defaultSavePath: string;
  /** 新建默认文件时使用的扩展名（含前导点，如 .md） */
  defaultFileExtension: string;
  /** 顶部栏 + 右键菜单中常用创建的文件类型（含前导点） */
  commonFileExtensions: string[];
  maxRecentFolders: number;
  recentFiles: string[];
  maxRecentFiles: number;
  /** 自定义字体文件路径；空串表示使用内置字体栈 */
  customFontPath: string;
  /** 自定义字体是否同时作用于界面（否则只作用于编辑器/终端等代码区域） */
  customFontApplyToUi: boolean;
  /** 检查/下载更新走的代理地址；空串表示不指定（直连或系统代理） */
  updateProxy: string;
}

// chat = 会话信息（仅会话视图显示），info/outline = 文件信息与目录（仅文件视图显示）
const DEFAULT_RIGHT_SIDEBAR_ICON_ORDER = ["chat", "info", "outline", "help"] as const;

function sanitizeRightSidebarIconOrder(order?: string[]): string[] {
  if (!Array.isArray(order)) {
    return [...DEFAULT_RIGHT_SIDEBAR_ICON_ORDER];
  }

  const allowed = new Set(DEFAULT_RIGHT_SIDEBAR_ICON_ORDER);
  const sanitized = order.filter((id): id is (typeof DEFAULT_RIGHT_SIDEBAR_ICON_ORDER)[number] => allowed.has(id as (typeof DEFAULT_RIGHT_SIDEBAR_ICON_ORDER)[number]));

  if (sanitized.length === 0) {
    return [...DEFAULT_RIGHT_SIDEBAR_ICON_ORDER];
  }

  for (const id of DEFAULT_RIGHT_SIDEBAR_ICON_ORDER) {
    if (!sanitized.includes(id)) {
      sanitized.push(id);
    }
  }

  return sanitized;
}

export const defaultSettings: AppSettings = {
  isLeftSidebarCollapsed: false,
  isRightSidebarCollapsed: false,
  isTerminalVisible: false,
  leftSidebarWidth: 220,
  rightSidebarWidth: 40,
  terminalHeight: 300,
  editorWordWrap: false,
  autoSaveOnEdit: false,
  deleteEmptyFilesToTrash: true,
  tabs: [],
  activeTabId: null,
  pinnedTabPaths: [],
  rootPaths: [],
  defaultFolders: [],
  pinnedFiles: [],
  expandedFolders: [],
  pinnedFolders: [],
  rightSidebarIconOrder: [...DEFAULT_RIGHT_SIDEBAR_ICON_ORDER],
  captureProtection: false,
  maxOpenTabs: DEFAULT_MAX_OPEN_TABS,
  sidebarSortField: 'modified',
  sidebarSortOrder: 'desc',
  defaultSavePath: '',
  defaultFileExtension: DEFAULT_FILE_EXTENSION,
  commonFileExtensions: [...DEFAULT_COMMON_FILE_EXTENSIONS],
  maxRecentFolders: 20,
  recentFiles: [],
  maxRecentFiles: DEFAULT_MAX_RECENT_FILES,
  customFontPath: '',
  customFontApplyToUi: false,
  updateProxy: '',
};

// ── SQLite-backed save / load ─────────────────────────────────

export async function saveSetting<K extends keyof AppSettings>(key: K, value: AppSettings[K]) {
  try {
    await invoke('set_setting', { key, value: JSON.stringify(value) });
  } catch (err) {
    console.error(`保存设置 ${key} 失败:`, err);
  }
}

export async function loadSettings(): Promise<AppSettings> {
  const settings: AppSettings = { ...defaultSettings };

  try {
    const entries = await invoke<{ key: string; value: string }[]>('get_all_settings');
    const map = new Map(entries.map((e) => [e.key, e.value]));

    function get<T>(key: string): T | null {
      const raw = map.get(key);
      if (raw === undefined) return null;
      try {
        return JSON.parse(raw) as T;
      } catch {
        return null;
      }
    }

    const savedLeftCollapsed = get<boolean>('isLeftSidebarCollapsed');
    if (typeof savedLeftCollapsed === 'boolean') settings.isLeftSidebarCollapsed = savedLeftCollapsed;

    const savedRightCollapsed = get<boolean>('isRightSidebarCollapsed');
    if (typeof savedRightCollapsed === 'boolean') settings.isRightSidebarCollapsed = savedRightCollapsed;

    const savedLeftWidth = get<number>('leftSidebarWidth');
    if (typeof savedLeftWidth === 'number') settings.leftSidebarWidth = savedLeftWidth;

    const savedRightWidth = get<number>('rightSidebarWidth');
    if (typeof savedRightWidth === 'number') settings.rightSidebarWidth = savedRightWidth;

    const savedTerminalVisible = get<boolean>('isTerminalVisible');
    if (typeof savedTerminalVisible === 'boolean') settings.isTerminalVisible = savedTerminalVisible;

    const savedTerminalHeight = get<number>('terminalHeight');
    if (typeof savedTerminalHeight === 'number') settings.terminalHeight = savedTerminalHeight;

    const savedEditorWordWrap = get<boolean>('editorWordWrap');
    if (typeof savedEditorWordWrap === 'boolean') settings.editorWordWrap = savedEditorWordWrap;

    const savedAutoSaveOnEdit = get<boolean>('autoSaveOnEdit');
    if (typeof savedAutoSaveOnEdit === 'boolean') settings.autoSaveOnEdit = savedAutoSaveOnEdit;

    const savedDeleteEmptyFilesToTrash = get<boolean>('deleteEmptyFilesToTrash');
    if (typeof savedDeleteEmptyFilesToTrash === 'boolean') {
      settings.deleteEmptyFilesToTrash = savedDeleteEmptyFilesToTrash;
    }

    const savedWindowSize = get<{ width: number; height: number }>('windowSize');
    if (savedWindowSize !== null) settings.windowSize = savedWindowSize;

    const savedWindowPosition = get<{ x: number; y: number }>('windowPosition');
    if (savedWindowPosition !== null) settings.windowPosition = savedWindowPosition;

    const savedIconOrder = get<string[]>('rightSidebarIconOrder');
    settings.rightSidebarIconOrder = sanitizeRightSidebarIconOrder(savedIconOrder ?? undefined);

    const savedMaxOpenTabs = get<number>('maxOpenTabs');
    settings.maxOpenTabs = sanitizeMaxOpenTabs(savedMaxOpenTabs);

    const savedSortField = get<'name' | 'modified'>('sidebarSortField');
    if (savedSortField === 'name' || savedSortField === 'modified') {
      settings.sidebarSortField = savedSortField;
    }

    const savedSortOrder = get<'asc' | 'desc'>('sidebarSortOrder');
    if (savedSortOrder === 'asc' || savedSortOrder === 'desc') {
      settings.sidebarSortOrder = savedSortOrder;
    }

    const savedDefaultSavePath = get<string>('defaultSavePath');
    if (typeof savedDefaultSavePath === 'string') settings.defaultSavePath = savedDefaultSavePath;

    const savedDefaultFileExtension = get<string>('defaultFileExtension');
    settings.defaultFileExtension = sanitizeDefaultFileExtension(savedDefaultFileExtension);

    const savedCommonFileExtensions = get<string[]>('commonFileExtensions');
    settings.commonFileExtensions = sanitizeCommonFileExtensions(savedCommonFileExtensions);

    const savedMaxRecentFolders = get<number>('maxRecentFolders');
    if (typeof savedMaxRecentFolders === 'number' && Number.isFinite(savedMaxRecentFolders)) {
      settings.maxRecentFolders = Math.max(1, Math.min(100, Math.round(savedMaxRecentFolders)));
    }
    const savedMaxRecentFiles = get<number>('maxRecentFiles');
    settings.maxRecentFiles = sanitizeMaxRecentFiles(savedMaxRecentFiles);

    const savedCaptureProtection = get<boolean>('captureProtection');
    if (typeof savedCaptureProtection === 'boolean') {
      settings.captureProtection = savedCaptureProtection;
    }

    const savedRecentFiles = get<string[]>('recentFiles');
    settings.recentFiles = sanitizeRecentFiles(savedRecentFiles, settings.maxRecentFiles);

    const savedPinnedTabPaths = get<string[]>('pinnedTabPaths');
    settings.pinnedTabPaths = Array.isArray(savedPinnedTabPaths)
      ? savedPinnedTabPaths.filter((item): item is string => typeof item === 'string' && item.length > 0)
      : [];

    const savedCustomFontPath = get<string>('customFontPath');
    if (typeof savedCustomFontPath === 'string') settings.customFontPath = savedCustomFontPath;

    const savedUpdateProxy = get<string>('updateProxy');
    if (typeof savedUpdateProxy === 'string') settings.updateProxy = savedUpdateProxy;

    const savedCustomFontApplyToUi = get<boolean>('customFontApplyToUi');
    if (typeof savedCustomFontApplyToUi === 'boolean') {
      settings.customFontApplyToUi = savedCustomFontApplyToUi;
    }

    const workspaceSession = await loadWorkspaceSession(get);
    settings.tabs = workspaceSession.tabs;
    settings.activeTabId = workspaceSession.activeTabId;
    settings.rootPaths = workspaceSession.rootPaths;
    settings.defaultFolders = workspaceSession.defaultFolders;
    settings.pinnedFiles = workspaceSession.pinnedFiles;
    settings.expandedFolders = workspaceSession.expandedFolders;
    settings.pinnedFolders = workspaceSession.pinnedFolders;

    return settings;
  } catch (err) {
    console.error('加载设置失败，使用默认值:', err);
    return settings;
  }
}

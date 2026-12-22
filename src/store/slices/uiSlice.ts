/**
 * UI slice - sidebar collapse/width, settings, modals, notifications
 */
import type { StateCreator } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import type {
  EditorState,
  ImagePreviewRequest,
  MarkdownOutlineTarget,
  SearchJumpTarget,
} from "@/store/types";
import {
  saveSetting,
  DEFAULT_COMMON_FILE_EXTENSIONS,
  DEFAULT_FILE_EXTENSION,
  DEFAULT_MAX_OPEN_TABS,
  DEFAULT_MAX_RECENT_FILES,
  sanitizeCommonFileExtensions,
  sanitizeDefaultFileExtension,
  sanitizeMaxOpenTabs,
  sanitizeMaxRecentFiles,
  sanitizeRecentFiles,
} from "@/utils/settings";
import { enforceTabLimit, formatAutoClosedTabsMessage } from "@/store/services/tabEnforcer";
import { cancelScheduledTabPersist, persistTabsState } from "@/utils/workspaceSession";
import { clearAutoSaveTimers, getAllAutoSaveKeys } from "@/store/services/autoSave";
import { applyCustomFont, clearCustomFont } from "@/services/customFont";

export const createUiSlice: StateCreator<
  EditorState,
  [],
  [],
  Pick<
    EditorState,
    | "isLeftSidebarCollapsed"
    | "isRightSidebarCollapsed"
    | "leftSidebarWidth"
    | "rightSidebarWidth"
    | "editorWordWrap"
    | "autoSaveOnEdit"
    | "deleteEmptyFilesToTrash"
    | "captureProtection"
    | "setCaptureProtection"
    | "maxOpenTabs"
    | "defaultSavePath"
    | "defaultFileExtension"
    | "commonFileExtensions"
    | "maxRecentFolders"
    | "recentFiles"
    | "maxRecentFiles"
    | "customFontPath"
    | "customFontApplyToUi"
    | "updateProxy"
    | "setUpdateProxy"
    | "setCustomFont"
    | "setCustomFontApplyToUi"
    | "isSettingsOpen"
    | "isSearchOpen"
    | "modal"
    | "notification"
    | "markdownOutlineTarget"
    | "navigateToMarkdownHeading"
    | "clearMarkdownOutlineTarget"
    | "searchJumpTarget"
    | "navigateToSearchMatch"
    | "clearSearchJumpTarget"
    | "toggleLeftSidebar"
    | "toggleRightSidebar"
    | "setLeftSidebarWidth"
    | "setRightSidebarWidth"
    | "setEditorWordWrap"
    | "setAutoSaveOnEdit"
    | "setDeleteEmptyFilesToTrash"
    | "setMaxOpenTabs"
    | "setDefaultSavePath"
    | "setDefaultFileExtension"
    | "setCommonFileExtensions"
    | "setMaxRecentFolders"
    | "recordRecentFile"
    | "setRecentFiles"
    | "setMaxRecentFiles"
    | "imagePreview"
    | "openImagePreview"
    | "closeImagePreview"
    | "openSettings"
    | "closeSettings"
    | "openSearch"
    | "closeSearch"
    | "showModal"
    | "closeModal"
    | "showNotification"
    | "clearNotification"
  >
> = (set, get) => ({
  isLeftSidebarCollapsed: false,
  isRightSidebarCollapsed: false,
  leftSidebarWidth: 220,
  rightSidebarWidth: 40,
  editorWordWrap: false,
  autoSaveOnEdit: false,
  deleteEmptyFilesToTrash: true,
  maxOpenTabs: DEFAULT_MAX_OPEN_TABS,
  defaultSavePath: '',
  defaultFileExtension: DEFAULT_FILE_EXTENSION,
  commonFileExtensions: [...DEFAULT_COMMON_FILE_EXTENSIONS],
  maxRecentFolders: 20,
  recentFiles: [],
  maxRecentFiles: DEFAULT_MAX_RECENT_FILES,
  customFontPath: '',
  customFontApplyToUi: false,
  updateProxy: '',
  searchJumpTarget: null,
  isSettingsOpen: false,
  isSearchOpen: false,
  modal: null,
  notification: null,
  markdownOutlineTarget: null,
  imagePreview: null,
  captureProtection: false,

  toggleLeftSidebar: () => {
    const newValue = !get().isLeftSidebarCollapsed;
    set({ isLeftSidebarCollapsed: newValue });
    saveSetting("isLeftSidebarCollapsed", newValue);
  },

  toggleRightSidebar: () => {
    const newValue = !get().isRightSidebarCollapsed;
    set({ isRightSidebarCollapsed: newValue });
    saveSetting("isRightSidebarCollapsed", newValue);
  },

  setLeftSidebarWidth: (width: number) => {
    set({ leftSidebarWidth: width });
    saveSetting("leftSidebarWidth", width);
  },

  setRightSidebarWidth: (width: number) => {
    set({ rightSidebarWidth: width });
    saveSetting("rightSidebarWidth", width);
  },

  setEditorWordWrap: (enabled: boolean) => {
    set({ editorWordWrap: enabled });
    saveSetting("editorWordWrap", enabled);
  },

  setAutoSaveOnEdit: (enabled: boolean) => {
    set({ autoSaveOnEdit: enabled });
    saveSetting("autoSaveOnEdit", enabled);
    if (!enabled) {
      clearAutoSaveTimers(getAllAutoSaveKeys());
    }
  },

  setDeleteEmptyFilesToTrash: (enabled: boolean) => {
    set({ deleteEmptyFilesToTrash: enabled });
    void saveSetting("deleteEmptyFilesToTrash", enabled);
  },

  setCaptureProtection: (enabled: boolean) => {
    set({ captureProtection: enabled });
    saveSetting("captureProtection", enabled);
    void invoke("set_capture_protection", { enabled })
      .then(() => {
        get().showNotification(
          enabled ? "防截图保护已开启" : "防截图保护已关闭（需重启应用后完全生效）",
          "success",
        );
      })
      .catch((err) => {
        console.error("应用防截屏设置失败:", err);
        get().showNotification(`应用防截屏设置失败: ${String(err)}`, "error");
      });
  },

  setMaxOpenTabs: (value: number) => {
    const nextMaxOpenTabs = sanitizeMaxOpenTabs(value);
    const limitedTabsState = enforceTabLimit(
      get().tabs,
      get().activeTabId,
      nextMaxOpenTabs,
    );
    set({
      maxOpenTabs: nextMaxOpenTabs,
      tabs: limitedTabsState.tabs,
      activeTabId: limitedTabsState.activeTabId,
      openFiles: limitedTabsState.openFiles,
    });
    void saveSetting("maxOpenTabs", nextMaxOpenTabs);
    limitedTabsState.closedTabs.forEach((closed) => cancelScheduledTabPersist(closed.id));
    persistTabsState(limitedTabsState.tabs, limitedTabsState.activeTabId);
    if (limitedTabsState.closedTabs.length > 0) {
      get().showNotification(formatAutoClosedTabsMessage(limitedTabsState.closedTabs), "info");
    }
  },

  setDefaultSavePath: (path: string) => {
    set({ defaultSavePath: path });
    saveSetting("defaultSavePath", path);
  },

  setDefaultFileExtension: (extension: string) => {
    const normalized = sanitizeDefaultFileExtension(extension);
    set({ defaultFileExtension: normalized });
    void saveSetting("defaultFileExtension", normalized);
  },

  setCommonFileExtensions: (extensions: string[]) => {
    const normalized = sanitizeCommonFileExtensions(extensions);
    set({ commonFileExtensions: normalized });
    void saveSetting("commonFileExtensions", normalized);
  },

  /**
   * 应用自定义字体。传空路径表示恢复内置字体栈。
   * 先确认加载成功、再落库：坏字体根本不会被持久化，重启后也不会带着它进不来。
   */
  setCustomFont: async (path, applyToUi) => {
    const nextApplyToUi = applyToUi ?? get().customFontApplyToUi;

    if (!path) {
      clearCustomFont();
      set({ customFontPath: "", customFontApplyToUi: nextApplyToUi });
      void saveSetting("customFontPath", "");
      void saveSetting("customFontApplyToUi", nextApplyToUi);
      get().showNotification("已恢复默认字体", "success");
      return;
    }

    const error = await applyCustomFont(path, nextApplyToUi);
    if (error) {
      get().showNotification(error, "error");
      return;
    }

    set({ customFontPath: path, customFontApplyToUi: nextApplyToUi });
    void saveSetting("customFontPath", path);
    void saveSetting("customFontApplyToUi", nextApplyToUi);
    get().showNotification(`已应用字体：${path.split(/[/\\]/).pop() ?? path}`, "success");
  },

  setCustomFontApplyToUi: async (applyToUi: boolean) => {
    set({ customFontApplyToUi: applyToUi });
    void saveSetting("customFontApplyToUi", applyToUi);
    // 没有选中字体时只记偏好，等选了字体再一并生效
    const { customFontPath } = get();
    if (customFontPath) await get().setCustomFont(customFontPath, applyToUi);
  },

  setUpdateProxy: (value: string) => {
    const trimmed = value.trim();
    set({ updateProxy: trimmed });
    void saveSetting("updateProxy", trimmed);
  },

  setMaxRecentFolders: (value: number) => {
    const clamped = Math.max(1, Math.min(100, Math.round(value)));
    set({ maxRecentFolders: clamped });
    saveSetting("maxRecentFolders", clamped);
  },

  recordRecentFile: (path: string) => {
    if (!path) return;
    const nextList = sanitizeRecentFiles([path, ...get().recentFiles], get().maxRecentFiles);
    set({ recentFiles: nextList });
    void saveSetting("recentFiles", nextList);
  },

  setRecentFiles: (files: string[]) => {
    const nextList = sanitizeRecentFiles(files, get().maxRecentFiles);
    set({ recentFiles: nextList });
    void saveSetting("recentFiles", nextList);
  },

  setMaxRecentFiles: (value: number) => {
    const clamped = sanitizeMaxRecentFiles(value);
    const trimmed = sanitizeRecentFiles(get().recentFiles, clamped);
    set({ maxRecentFiles: clamped, recentFiles: trimmed });
    void saveSetting("maxRecentFiles", clamped);
    void saveSetting("recentFiles", trimmed);
  },

  openSettings: () => set({ isSettingsOpen: true }),
  closeSettings: () => set({ isSettingsOpen: false }),

  // 搜索面板（挂在左侧边栏内，触发按钮在窗口控制区）
  openSearch: () => set({ isSearchOpen: true }),
  closeSearch: () => set({ isSearchOpen: false }),

  showModal: (config) => set({ modal: config }),
  closeModal: () => set({ modal: null }),

  showNotification: (message: string, type: "info" | "error" | "success" = "info") => {
    set({ notification: { message, type } });
    setTimeout(() => {
      set((state) => {
        if (state.notification?.message === message) {
          return { notification: null };
        }
        return {};
      });
    }, 3000);
  },

  clearNotification: () => set({ notification: null }),

  navigateToMarkdownHeading: (target: MarkdownOutlineTarget) =>
    set({ markdownOutlineTarget: target }),

  clearMarkdownOutlineTarget: () => set({ markdownOutlineTarget: null }),

  navigateToSearchMatch: (target: SearchJumpTarget) => set({ searchJumpTarget: target }),

  clearSearchJumpTarget: () => set({ searchJumpTarget: null }),
  openImagePreview: (request: ImagePreviewRequest) => set({ imagePreview: request }),

  closeImagePreview: () => set({ imagePreview: null }),
});

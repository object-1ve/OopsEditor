import { ArrowRight, BookOpen, ChevronLeft, ChevronRight, CopyX, FileJson, FilePlus, FileText, Locate, Pencil, Pin, PinOff, Plus, RefreshCw, Save, X } from "lucide-react";
import { useEditorStore } from "@/store/editor";
import { invoke } from "@tauri-apps/api/core";
import { useState, useCallback, useMemo } from "react";
import { useTabStripDensity } from "@/hooks/useTabStripDensity";
import { useTabRename } from "@/hooks/useTabRename";
import { useTabDragReorder } from "@/hooks/useTabDragReorder";
import { useTabSelection } from "@/hooks/useTabSelection";
import { useCreateNewFile } from "@/hooks/useCreateNewFile";
import ContextMenu from "./ContextMenu";
import TabRenameInput from "./TabRenameInput";
import MaterialFileIcon from "./MaterialFileIcon";
import WindowControls from "./WindowControls";
import { saveTab } from "@/services/editorSave";
import { isChatTab, type FileTab } from "@/types";
import { MessagesSquare } from "lucide-react";
import { getFileExtension } from "@/utils/path";
import { getCommonFileTypeLabel } from "@/utils/settings";

const buildChildPath = (basePath: string, fileName: string) => {
  if (/[\\/]$/.test(basePath)) {
    return `${basePath}${fileName}`;
  }
  const separator = basePath.includes("\\") ? "\\" : "/";
  return `${basePath}${separator}${fileName}`;
};

const canSaveToDefaultFolder = (language: string) => {
  if (language === "pdf") {
    return false;
  }
  return true;
};

export default function TitleBar() {
  // ── Store ──
  const tabs = useEditorStore(s => s.tabs);
  const activeTabId = useEditorStore(s => s.activeTabId);
  const isSplit = useEditorStore(s => s.isSplit);
  const focusedPane = useEditorStore(s => s.focusedPane);
  const setFocusedPane = useEditorStore(s => s.setFocusedPane);
  const setActiveTabInPane = useEditorStore(s => s.setActiveTabInPane);
  const closeTabInPane = useEditorStore(s => s.closeTabInPane);
  const closeTabsInPane = useEditorStore(s => s.closeTabsInPane);
  const openTabInPane = useEditorStore(s => s.openTabInPane);
  const showNotification = useEditorStore(s => s.showNotification);
  const defaultFolders = useEditorStore(s => s.defaultFolders);
  const defaultFileExtension = useEditorStore(s => s.defaultFileExtension);
  const commonFileExtensions = useEditorStore(s => s.commonFileExtensions);
  const pinnedFiles = useEditorStore(s => s.pinnedFiles);
  const pinFile = useEditorStore(s => s.pinFile);
  const unpinFile = useEditorStore(s => s.unpinFile);
  const pinTab = useEditorStore(s => s.pinTab);
  const unpinTab = useEditorStore(s => s.unpinTab);
  const replaceTabFileLocation = useEditorStore(s => s.replaceTabFileLocation);
  const reloadTabFromDisk = useEditorStore(s => s.reloadTabFromDisk);
  const showModal = useEditorStore(s => s.showModal);
  const setHoveredPath = useEditorStore(s => s.setHoveredPath);
  const revealPathInSidebar = useEditorStore(s => s.revealPathInSidebar);

  const isSecondary = false; // TitleBar always handles primary pane
  const pane = "primary" as const;
  const isFocused = isSplit && focusedPane === pane;
  const { ref: tabStripRef, hideClose, hideName } = useTabStripDensity(tabs.length);
  const createNewFile = useCreateNewFile(pane);
  const rename = useTabRename();
  const drag = useTabDragReorder(pane);

  // ── Tab actions ──
  const setActive = useCallback((id: string) => {
    setActiveTabInPane(id, pane);
  }, [setActiveTabInPane, pane]);

  const {
    selectedIds,
    isSelected,
    handleTabClick,
    clearSelection,
    syncSelectionForContextMenu,
  } = useTabSelection(tabs, setActive, activeTabId);

  const closeTabsWithConfirm = useCallback(
    (targetTabs: FileTab[], title: string, dirtyPrefix: string) => {
      const closableTabs = targetTabs.filter((tab) => !tab.isPinned);
      const cleanTabs = closableTabs.filter((tab) => !tab.isDirty);
      const dirtyTabs = closableTabs.filter((tab) => tab.isDirty);
      if (cleanTabs.length > 0) {
        closeTabsInPane(cleanTabs.map((tab) => tab.id), pane);
      }
      if (dirtyTabs.length > 0) {
        showModal({
          title,
          message: `${dirtyPrefix}${dirtyTabs.length} 个文件尚未保存，关闭将丢失更改。确定要全部关闭吗？`,
          kind: "warning",
          onConfirm: () => closeTabsInPane(dirtyTabs.map((tab) => tab.id), pane),
        });
      }
    },
    [closeTabsInPane, showModal, pane],
  );

  const handleCloseSelected = useCallback(() => {
    const selectedSet = new Set(selectedIds);
    const selectedTabs = tabs.filter((tab) => selectedSet.has(tab.id));
    if (selectedTabs.length === 0) return;
    const targetTabs = selectedTabs.filter((tab) => !tab.isPinned);
    const pinnedCount = selectedTabs.length - targetTabs.length;
    clearSelection();
    if (targetTabs.length === 0) {
      if (pinnedCount > 0) {
        showNotification(`选中的 ${pinnedCount} 个标签页已固定，取消固定后才能关闭`, "info");
      }
      return;
    }
    closeTabsWithConfirm(targetTabs, "确认关闭选中的文件", "选中的 ");
    if (pinnedCount > 0) {
      showNotification(`已跳过 ${pinnedCount} 个固定标签页`, "info");
    }
  }, [selectedIds, tabs, clearSelection, closeTabsWithConfirm, showNotification]);

  const handleCloseSingle = useCallback((e: React.MouseEvent | { stopPropagation: () => void }, tab: FileTab) => {
    e.stopPropagation();
    if (tab.isPinned) {
      showNotification(`标签页 "${tab.name}" 已固定，取消固定后才能关闭`, "info");
      return;
    }
    if (tab.isDirty) {
      showModal({
        title: "确认关闭",
        message: `文件 "${tab.name}" 尚未保存，关闭将丢失所有更改。确定要关闭吗？`,
        kind: "warning",
        onConfirm: () => closeTabInPane(tab.id, pane),
      });
    } else {
      closeTabInPane(tab.id, pane);
    }
  }, [closeTabInPane, showModal, pane, showNotification]);

  // 多选状态下点击任一选中标签的关闭按钮：关闭全部选中标签
  const handleClose = useCallback((e: React.MouseEvent | { stopPropagation: () => void }, tab: FileTab) => {
    e.stopPropagation();
    if (selectedIds.length > 1 && selectedIds.includes(tab.id)) {
      handleCloseSelected();
      return;
    }
    handleCloseSingle(e, tab);
  }, [selectedIds, handleCloseSelected, handleCloseSingle]);

  const [contextMenu, setContextMenu] = useState<{ x: number, y: number, tabId: string } | null>(null);
  const [newFileMenu, setNewFileMenu] = useState<{ x: number; y: number } | null>(null);

  const handleContextMenu = (e: React.MouseEvent, tabId: string) => {
    e.preventDefault();
    e.stopPropagation();
    syncSelectionForContextMenu(tabId);
    setNewFileMenu(null);
    setContextMenu({ x: e.clientX, y: e.clientY, tabId });
  };

  const handleCloseOthers = useCallback(() => {
    if (!contextMenu) return;
    clearSelection();
    closeTabsWithConfirm(
      tabs.filter(t => t.id !== contextMenu.tabId),
      "确认关闭其他文件",
      "有 ",
    );
    setContextMenu(null);
  }, [contextMenu, tabs, closeTabsWithConfirm, clearSelection]);

  const handleCloseLeft = useCallback(() => {
    if (!contextMenu) return;
    const idx = tabs.findIndex(t => t.id === contextMenu.tabId);
    if (idx === -1) {
      setContextMenu(null);
      return;
    }
    clearSelection();
    closeTabsWithConfirm(tabs.slice(0, idx), "确认关闭左侧文件", "左侧有 ");
    setContextMenu(null);
  }, [contextMenu, tabs, closeTabsWithConfirm, clearSelection]);

  const handleCloseRight = useCallback(() => {
    if (!contextMenu) return;
    const idx = tabs.findIndex(t => t.id === contextMenu.tabId);
    if (idx === -1) {
      setContextMenu(null);
      return;
    }
    clearSelection();
    closeTabsWithConfirm(tabs.slice(idx + 1), "确认关闭右侧文件", "右侧有 ");
    setContextMenu(null);
  }, [contextMenu, tabs, closeTabsWithConfirm, clearSelection]);

  const handleTransferToOtherPane = useCallback(() => {
    if (!contextMenu || !isSplit) return;
    const tab = tabs.find(t => t.id === contextMenu.tabId);
    if (!tab) return;
    if (tab.isPinned) {
      showNotification(`标签页 "${tab.name}" 已固定，取消固定后才能转移`, "info");
      setContextMenu(null);
      return;
    }

    const targetPane = "secondary" as const;
    closeTabInPane(tab.id, pane);
    openTabInPane(tab, targetPane);
    showNotification(`已将 "${tab.name}" 转移到右分区`, "success");
    setContextMenu(null);
  }, [contextMenu, isSplit, tabs, closeTabInPane, openTabInPane, pane, showNotification]);

  const handleSaveToDefaultFolder = useCallback(async (defaultFolderPath: string, defaultFolderName: string) => {
    if (!contextMenu) return;

    const tab = tabs.find((item) => item.id === contextMenu.tabId);
    if (!tab) return;

    if (!canSaveToDefaultFolder(tab.language)) {
      showNotification("当前视图暂不支持保存到默认文件夹", "info");
      setContextMenu(null);
      return;
    }

    const targetPath = buildChildPath(defaultFolderPath, tab.name);
    const targetTab = tabs.find((item) => item.path === targetPath && item.id !== tab.id);
    if (targetTab) {
      showNotification("目标文件已在其他标签页中打开，请先关闭该标签页", "error");
      setContextMenu(null);
      return;
    }

    const persistToTarget = async () => {
      // 用户取消保存（Excel 会丢失内容的提示）时不改标签路径
      if (!(await saveTab(tab, targetPath))) {
        setContextMenu(null);
        return;
      }
      replaceTabFileLocation(tab.id, targetPath, tab.name);
      showNotification(`已保存到默认文件夹: ${defaultFolderName}`, "success");
      window.dispatchEvent(new CustomEvent("file-refresh", { detail: { path: defaultFolderPath } }));
      setContextMenu(null);
    };

    if (targetPath === tab.path) {
      await persistToTarget();
      return;
    }

    try {
      const exists = await invoke<boolean>("path_exists", { path: targetPath });
      if (exists) {
        showModal({
          title: "覆盖确认",
          message: `默认文件夹中已存在 "${tab.name}"，继续将覆盖该文件。确定要保存吗？`,
          kind: "warning",
          onConfirm: () => {
            void persistToTarget();
          },
        });
        setContextMenu(null);
        return;
      }

      await persistToTarget();
    } catch (err) {
      console.error("Failed to save to default folder:", err);
      showNotification(`保存到默认文件夹失败: ${err}`, "error");
      setContextMenu(null);
    }
  }, [contextMenu, tabs, replaceTabFileLocation, showNotification, showModal]);

  const contextMenuItems = useMemo(() => {
    if (!contextMenu) return [];
    const tab = tabs.find(t => t.id === contextMenu.tabId);
    if (!tab) return [];
    const isMultiSelection = selectedIds.length > 1 && selectedIds.includes(tab.id);
    // 会话标签不是磁盘文件：只提供固定与关闭动作
    if (isChatTab(tab)) {
      return [
        ...(tab.isPinned
          ? [
              {
                label: "取消固定标签页",
                icon: <PinOff size={14} />,
                onClick: () => {
                  unpinTab(tab.id);
                  showNotification(`已取消固定标签页: ${tab.name}`, "info");
                },
              },
            ]
          : [
              {
                label: "固定标签页",
                icon: <Pin size={14} />,
                onClick: () => {
                  pinTab(tab.id);
                  showNotification(`已固定标签页: ${tab.name}`, "success");
                },
              },
            ]),
        { separator: true, label: "", onClick: () => {} },
        {
          label: isMultiSelection ? `关闭选中的 ${selectedIds.length} 个标签页` : "关闭标签页",
          icon: <X size={14} />,
          onClick: isMultiSelection
            ? handleCloseSelected
            : () => handleClose({ stopPropagation: () => {} }, tab),
        },
      ];
    }
    const isPinnedToSidebar = pinnedFiles.some((item) => item.path === tab.path);

    const renameItem = tab.path
      ? [
          {
            label: "重命名文件",
            icon: <Pencil size={14} />,
            onClick: () => {
              rename.beginRename(tab);
              setContextMenu(null);
            },
          },
          { separator: true, label: "", onClick: () => {} },
        ]
      : [];

    const saveToDefaultFolderItems = !canSaveToDefaultFolder(tab.language)
      ? []
      : defaultFolders.length > 0
        ? defaultFolders.map((folder) => ({
            label: defaultFolders.length === 1 ? "保存到默认文件夹" : `保存到 ${folder.name}`,
            icon: <Save size={14} />,
            onClick: () => {
              void handleSaveToDefaultFolder(folder.path, folder.name);
            },
            separatorBefore: false,
          }))
        : [
            {
              label: "保存到默认文件夹",
              icon: <Save size={14} />,
              onClick: () => showNotification("请先在侧边栏添加默认文件夹", "info"),
              separatorBefore: false,
            },
          ];

    return [
      ...renameItem,
      ...saveToDefaultFolderItems.flatMap((item) => [
        ...(item.separatorBefore ? [{ separator: true, label: "", onClick: () => {} }] : []),
        { label: item.label, icon: item.icon, onClick: item.onClick },
      ]),
      ...(tab.isPinned
        ? [
            {
              label: "取消固定标签页",
              icon: <PinOff size={14} />,
              onClick: () => {
                unpinTab(tab.id);
                showNotification(`已取消固定标签页: ${tab.name}`, "info");
              },
            },
            { separator: true, label: "", onClick: () => {} },
          ]
        : [
            {
              label: "固定标签页",
              icon: <Pin size={14} />,
              onClick: () => {
                pinTab(tab.id);
                showNotification(`已固定标签页: ${tab.name}`, "success");
              },
            },
            { separator: true, label: "", onClick: () => {} },
          ]),
      { separator: true, label: "", onClick: () => {} },
      {
        label: isPinnedToSidebar ? "从左侧边栏取消固定" : "固定到左侧边栏",
        icon: <Pin size={14} />,
        onClick: () => {
          if (isPinnedToSidebar) {
            unpinFile(tab.path);
            showNotification(`已取消固定 ${tab.name}`, "success");
            return;
          }

          pinFile({ name: tab.name, path: tab.path });
          showNotification(`已固定到左侧边栏: ${tab.name}`, "success");
        },
      },
      ...(tab.path
        ? [
            {
              label: "在左侧边栏中定位",
              icon: <Locate size={14} />,
              onClick: () => revealPathInSidebar(tab.path),
            },
          ]
        : []),
      ...(isSplit ? [
        { separator: true, label: "", onClick: () => {} },
        {
          label: "转移到右分区",
          icon: <ArrowRight size={14} />,
          onClick: handleTransferToOtherPane,
        },
      ] : []),
      { separator: true, label: "", onClick: () => {} },
      {
        label: "重新加载",
        icon: <RefreshCw size={14} />,
        onClick: () => reloadTabFromDisk(contextMenu.tabId),
      },
      { separator: true, label: "", onClick: () => {} },
      {
        label: "关闭其他标签页",
        icon: <CopyX size={14} />,
        onClick: handleCloseOthers
      },
      {
        label: "关闭左侧标签页",
        icon: <ChevronLeft size={14} />,
        onClick: handleCloseLeft
      },
      {
        label: "关闭右侧标签页",
        icon: <ChevronRight size={14} />,
        onClick: handleCloseRight
      },
      { separator: true, label: "", onClick: () => {} },
      {
        label: isMultiSelection ? `关闭选中的 ${selectedIds.length} 个标签页` : "关闭标签页",
        icon: <X size={14} />,
        onClick: isMultiSelection
          ? handleCloseSelected
          : () => handleClose({ stopPropagation: () => {} }, tab)
      },
    ];
  }, [contextMenu, tabs, selectedIds, defaultFolders, pinnedFiles, handleClose, handleCloseSelected, handleCloseOthers, handleCloseLeft, handleCloseRight, handleSaveToDefaultFolder, handleTransferToOtherPane, pinFile, pinTab, reloadTabFromDisk, showNotification, unpinFile, isSplit, revealPathInSidebar, rename, unpinTab]);
  const handleTabDoubleClick = useCallback((tab: FileTab) => {
    // 与点击的标签页保持同一文件类型：聊天标签页没有文件后缀，按默认文件后缀新建
    const extension = isChatTab(tab) ? undefined : getFileExtension(tab.name);
    void createNewFile(extension);
  }, [createNewFile]);

  const newFileMenuItems = useMemo(() => {
    if (commonFileExtensions.length === 0) {
      return [
        {
          label: "暂无常用类型（请在设置中添加）",
          icon: <FilePlus size={14} />,
          onClick: () => {},
        },
      ];
    }
    return commonFileExtensions.map((extension) => {
      const lower = extension.toLowerCase();
      const icon =
        lower === ".json" ? (
          <FileJson size={14} />
        ) : lower === ".ipynb" ? (
          <BookOpen size={14} />
        ) : lower === ".md" ? (
          <FileText size={14} />
        ) : (
          <FilePlus size={14} />
        );
      return {
        label: `新建 ${getCommonFileTypeLabel(extension)} (${extension})`,
        icon,
        onClick: () => void createNewFile(extension),
      };
    });
  }, [commonFileExtensions, createNewFile]);


  return (
    <div
      data-tauri-drag-region
      onMouseDown={() => isSplit && setFocusedPane(pane)}
      className={`h-8 bg-deepest border-b border-border flex items-center select-none relative z-[100] cursor-default transition-colors ${
        isSplit ? (isFocused ? "border-b-2 border-b-accent" : "opacity-80") : ""
      }`}
    >
      {/* Tabs */}
      <div
        ref={tabStripRef}
        data-tauri-drag-region
        data-tab-strip
        onClickCapture={drag.onClickCapture}
        onContextMenu={(e) => e.preventDefault()}
        className="flex items-center flex-1 overflow-x-auto h-full relative"
      >
        <div className="flex items-center min-w-0 h-full">
          {tabs.map((tab) => {
            const isActive = tab.id === activeTabId;
            const isPreviewTab = Boolean(tab.isPreviewTab);
            const tabSelected = isSelected(tab.id);
            return (
            <div
              key={tab.id}
              className={`group relative flex items-center gap-1.5 px-3 h-full text-sm cursor-pointer transition-all duration-150 min-w-10 shrink select-none ${
                isActive
                  ? "bg-primary text-text-primary"
                  : tabSelected
                    ? "bg-accent/15 text-text-primary hover:bg-accent/20"
                    : "bg-secondary text-text-muted hover:text-text-secondary hover:bg-surface/50"
              } ${tabSelected ? "ring-1 ring-inset ring-accent/80" : ""} ${hideClose ? "tab-no-close" : ""} ${hideName && rename.renamingTabId !== tab.id ? "tab-icon-only" : ""} ${drag.draggingTabId === tab.id ? "opacity-50" : ""}`}
              data-tab-id={tab.id}
              data-tab-selected={tabSelected ? "true" : undefined}
              onClick={(e) => handleTabClick(e, tab)}
              onDoubleClick={(e) => {
                if (e.ctrlKey || e.metaKey || e.shiftKey) return;
                void handleTabDoubleClick(tab);
              }}
              onContextMenu={(e) => handleContextMenu(e, tab.id)}
              onPointerDown={(e) => drag.onTabPointerDown(e, tab.id)}
              onMouseEnter={() => !isChatTab(tab) && setHoveredPath(tab.path)}
              onMouseLeave={() => setHoveredPath(null)}
              title={
                tab.isPinned
                  ? "已固定标签页：取消固定前不会被关闭"
                  : isPreviewTab
                    ? "预览标签页：双击文件或编辑内容后固定"
                    : undefined
              }
            >
              {/* 底部状态条：主色=固定标签，暖色=预览标签 */}
              <div
                aria-hidden="true"
                className={`absolute bottom-0 left-0 right-0 h-[2px] rounded-full transition-colors ${
                  isPreviewTab
                    ? isActive
                      ? "bg-accent-warm"
                      : "bg-accent-warm/45"
                    : isActive
                      ? "bg-accent"
                      : "bg-transparent"
                }`}
              />
              {drag.hint?.tabId === tab.id && (
                <div
                  aria-hidden="true"
                  className={`absolute top-1 bottom-1 w-0.5 rounded-full bg-accent ${drag.hint.placeAfter ? "right-0" : "left-0"}`}
                />
              )}

              {isChatTab(tab) ? (
                <MessagesSquare size={15} className={isActive ? "text-accent" : ""} />
              ) : (
                <MaterialFileIcon
                  name={tab.name}
                  path={tab.path}
                  size={16}
                />
              )}
              {tab.isPinned && (
                <Pin size={11} className="shrink-0 text-accent/80" aria-label="已固定" />
              )}
              {rename.renamingTabId === tab.id ? (
                <TabRenameInput
                  value={rename.draft}
                  onChange={rename.updateDraft}
                  onCommit={() => void rename.commitRename()}
                  onCancel={rename.cancelRename}
                />
              ) : (
                <span className={`tab-name truncate max-w-28 ${isPreviewTab ? "italic" : ""}`}>{tab.name}</span>
              )}
              {tab.isDirty && <span className="tab-dirty text-accent-warm text-xs shrink-0">&#9679;</span>}
              {!tab.isPinned && (
                <button
                  className="tab-close ml-0.5 p-0.5 rounded opacity-0 group-hover:opacity-100 hover:bg-surface transition-all shrink-0 cursor-pointer text-text-muted hover:text-text-primary"
                  onClick={(e) => handleClose(e, tab)}
                  onDoubleClick={(e) => e.stopPropagation()}
                >
                  <X size={11} />
                </button>
              )}
            </div>
            );
          })}
          <button
            type="button"
            aria-label={`新建默认文件 (${defaultFileExtension})`}
            title={`新建默认文件 (${defaultFileExtension})；右键选择文件类型`}
            onClick={() => void createNewFile()}
            onContextMenu={(e) => {
              e.preventDefault();
              e.stopPropagation();
              setContextMenu(null);
              setNewFileMenu({ x: e.clientX, y: e.clientY });
            }}
            onDoubleClick={(e) => e.stopPropagation()}
            className="flex h-full w-8 shrink-0 items-center justify-center text-text-muted transition-colors hover:bg-surface/50 hover:text-text"
          >
            <Plus size={14} />
          </button>
        </div>
      </div>

      {/* Reserved window drag area: always draggable & double-click to maximize */}
      <div data-tauri-drag-region className="w-8 shrink-0" />

      <WindowControls />

      {/* Context Menu */}
      {contextMenu && (
        <ContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          items={contextMenuItems}
          onClose={() => setContextMenu(null)}
        />
      )}

      {newFileMenu && (
        <ContextMenu
          x={newFileMenu.x}
          y={newFileMenu.y}
          items={newFileMenuItems}
          onClose={() => setNewFileMenu(null)}
        />
      )}
    </div>
  );
}

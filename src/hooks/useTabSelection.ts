import { useCallback, useEffect, useMemo, useState } from "react";
import type { MouseEvent as ReactMouseEvent } from "react";
import type { FileTab } from "@/types";

/**
 * 顶部标签栏多选：
 * - Ctrl/Cmd+点击切换单个标签的选中状态
 * - Shift+点击把锚点到当前标签之间的标签并入选中（保留已有选择）
 * - 普通点击清空选择并激活标签，同时把该标签记为下一次 Shift 选择的锚点
 * - Esc 清空选择；标签被关闭或转移后自动剔除失效的选择与锚点
 */
export function useTabSelection(
  tabs: FileTab[],
  onActivate: (id: string) => void,
  activeTabId?: string | null,
) {
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [anchorId, setAnchorId] = useState<string | null>(null);
  const selectedIdSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  // 只有标签 ID 集合变化时才需要清理选择，避免编辑内容触发无效 effect
  const tabIdsKey = tabs.map((tab) => tab.id).join("\u0000");

  useEffect(() => {
    const existing = new Set(tabIdsKey ? tabIdsKey.split("\u0000") : []);
    setSelectedIds((prev) => {
      if (prev.length === 0) return prev;
      const next = prev.filter((id) => existing.has(id));
      return next.length === prev.length ? prev : next;
    });
    setAnchorId((prev) => (prev && existing.has(prev) ? prev : null));
  }, [tabIdsKey]);

  useEffect(() => {
    if (selectedIds.length === 0) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setSelectedIds([]);
        setAnchorId(null);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [selectedIds.length]);

  const handleTabClick = useCallback(
    (event: ReactMouseEvent, tab: FileTab) => {
      const isMulti = event.ctrlKey || event.metaKey;
      const isRange = event.shiftKey;

      if (isRange) {
        event.preventDefault();
        const clickIndex = tabs.findIndex((item) => item.id === tab.id);
        const anchorIndex = anchorId ? tabs.findIndex((item) => item.id === anchorId) : -1;
        if (anchorIndex !== -1 && clickIndex !== -1) {
          const [lo, hi] =
            anchorIndex < clickIndex ? [anchorIndex, clickIndex] : [clickIndex, anchorIndex];
          const rangeIds = tabs.slice(lo, hi + 1).map((item) => item.id);
          setSelectedIds((prev) => {
            const next = new Set(prev);
            rangeIds.forEach((id) => next.add(id));
            return next.size === prev.length ? prev : Array.from(next);
          });
          // 锚点保持不变，连续 Shift+点击都从同一锚点延伸
          return;
        }
        // 没有有效锚点（首次操作或锚点标签已关闭）：退化为选中当前标签
        setAnchorId(tab.id);
        setSelectedIds((prev) => (prev.length === 1 && prev[0] === tab.id ? prev : [tab.id]));
        return;
      }

      if (isMulti) {
        event.preventDefault();
        setSelectedIds((prev) => {
          const next = new Set(prev);
          // 从单选/激活态第一次 Ctrl/Cmd 点击时，把当前激活标签纳入多选，
          // 与 Shift 范围选择包含锚点标签的行为保持一致。
          if (next.size === 0 && activeTabId) next.add(activeTabId);
          if (next.has(tab.id)) next.delete(tab.id);
          else next.add(tab.id);
          return Array.from(next);
        });
        setAnchorId(tab.id);
        return;
      }

      // 普通点击：回到单选/激活模式，同时记录锚点供紧随其后的 Shift+点击使用
      setSelectedIds((prev) => (prev.length === 0 ? prev : []));
      setAnchorId(tab.id);
      onActivate(tab.id);
    },
    [tabs, anchorId, onActivate, activeTabId],
  );

  const clearSelection = useCallback(() => {
    setSelectedIds((prev) => (prev.length === 0 ? prev : []));
    setAnchorId(null);
  }, []);

  // 右键未选中的标签：收起旧的多选，避免菜单针对的标签与选中集合错位
  const syncSelectionForContextMenu = useCallback(
    (tabId: string) => {
      if (selectedIds.length > 0 && !selectedIds.includes(tabId)) {
        setSelectedIds([]);
        setAnchorId(null);
      }
    },
    [selectedIds],
  );

  const isSelected = useCallback((id: string) => selectedIdSet.has(id), [selectedIdSet]);

  return {
    selectedIds,
    isSelected,
    handleTabClick,
    clearSelection,
    syncSelectionForContextMenu,
  };
}

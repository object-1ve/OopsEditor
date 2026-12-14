import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { isChatTab, type FileTab } from "@/types";

/**
 * 当前活动文件的 SHA-256 哈希（完整 64 位十六进制）。
 * - 后端流式读取磁盘文件，支持文本、图片、PDF 等所有文件类型
 * - 切换文件、保存（isDirty 变化）、二进制视图刷新（revision）或干净标签内容被外部重载时重新计算
 * - 脏标签编辑期间不重复读盘，保留磁盘上最后一次保存的哈希
 * - 标签被快速切换时丢弃过期请求结果
 */
export function useActiveFileHash(tab: FileTab | undefined | null): string | null {
  const isRealFile = Boolean(tab && !isChatTab(tab) && tab.path);
  const path = isRealFile ? tab!.path : "";
  const isDirty = Boolean(tab?.isDirty);
  const revision = tab?.revision ?? 0;
  const cleanContent = isRealFile && !isDirty ? tab!.content : null;
  const [state, setState] = useState<{ path: string; hash: string | null } | null>(null);
  const stateRef = useRef(state);
  stateRef.current = state;

  useEffect(() => {
    if (!path) return;
    // 干净标签第一次编辑：磁盘文件尚未变化，沿用已有哈希，避免为每个文件首次输入重读一遍磁盘
    if (isDirty && stateRef.current?.path === path && stateRef.current.hash) return;
    let cancelled = false;
    void invoke<string>("get_file_hash", { path })
      .then((hash) => {
        if (!cancelled) setState({ path, hash });
      })
      .catch(() => {
        if (!cancelled) setState({ path, hash: null });
      });
    return () => {
      cancelled = true;
    };
  }, [path, isDirty, revision, cleanContent]);

  return path && state?.path === path ? state.hash : null;
}

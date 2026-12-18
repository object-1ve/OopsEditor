import { useCallback } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useEditorStore, type EditorPane } from "@/store/editor";
import { detectLanguage } from "@/types";
import { formatTimestampName } from "@/utils/format";
import { getFileExtension } from "@/utils/path";
import { resolveUniquePath } from "@/components/sidebar/sidebarUtils";

const EMPTY_NOTEBOOK = `${JSON.stringify(
  { cells: [], metadata: {}, nbformat: 4, nbformat_minor: 5 },
  null,
  1,
)}\n`;

/** 新建文件时写入的初始内容 */
function initialContentForExtension(extension: string): string {
  switch (extension.toLowerCase()) {
    case ".json":
      return "";
    case ".ipynb":
      return EMPTY_NOTEBOOK;
    default:
      return "";
  }
}

const buildChildPath = (basePath: string, fileName: string) => {
  if (/[\\/]$/.test(basePath)) {
    return `${basePath}${fileName}`;
  }
  const separator = basePath.includes("\\") ? "\\" : "/";
  return `${basePath}${separator}${fileName}`;
};

/** 同一秒内连续新建同名文件时继续追加序号，避免覆盖已有文件 */
async function resolveAvailablePath(basePath: string): Promise<string> {
  let candidate = await resolveUniquePath(basePath);
  let attempt = 2;
  while (await invoke<boolean>("path_exists", { path: candidate })) {
    const ext = getFileExtension(candidate);
    const stem = ext ? candidate.slice(0, -ext.length) : candidate;
    candidate = `${stem}-${attempt}${ext}`;
    attempt += 1;
  }
  return candidate;
}

/**
 * 在默认保存路径下新建并打开文件。
 * 供顶部栏双击标签（沿用原扩展名）与右键空白区域（默认文件/json/ipynb/md）复用；
 * 不传 extension 时使用设置中的默认文件后缀。
 */
export function useCreateNewFile(pane: EditorPane) {
  const defaultFolders = useEditorStore((s) => s.defaultFolders);
  const defaultSavePath = useEditorStore((s) => s.defaultSavePath);
  const defaultFileExtension = useEditorStore((s) => s.defaultFileExtension);
  const openTabInPane = useEditorStore((s) => s.openTabInPane);
  const showNotification = useEditorStore((s) => s.showNotification);

  return useCallback(
    async (extension?: string) => {
      const requestedExtension =
        extension === undefined ? defaultFileExtension : extension.trim();
      const normalizedExtension =
        requestedExtension && !requestedExtension.startsWith(".")
          ? `.${requestedExtension}`
          : requestedExtension;
      const fileName = `${formatTimestampName()}${normalizedExtension}`;
      const savePath = defaultSavePath || defaultFolders[0]?.path || "";
      if (!savePath) {
        showNotification("请先在设置中配置默认文件保存路径", "error");
        return;
      }

      const basePath = buildChildPath(savePath, fileName);
      const content = initialContentForExtension(normalizedExtension);

      try {
        const filePath = await resolveAvailablePath(basePath);
        const actualName = filePath.split(/[/\\]/).pop() ?? fileName;
        await invoke("save_file", { path: filePath, content });

        openTabInPane(
          {
            id: filePath,
            name: actualName,
            path: filePath,
            language: detectLanguage(actualName).language,
            content,
            isDirty: false,
          },
          pane,
        );

        showNotification(`已创建并打开新文件: ${actualName}`, "success");

        setTimeout(() => {
          window.dispatchEvent(new CustomEvent("file-refresh", { detail: { path: savePath } }));
        }, 200);
      } catch (err) {
        console.error("Failed to create file:", err);
        showNotification(`创建文件失败: ${err}`, "error");
      }
    },
    [defaultFileExtension, defaultFolders, defaultSavePath, openTabInPane, pane, showNotification],
  );
}

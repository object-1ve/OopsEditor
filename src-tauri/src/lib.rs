use base64::{engine::general_purpose::STANDARD, Engine as _};
use sha2::{Digest, Sha256};
use std::fs;
use std::time::UNIX_EPOCH;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{TrayIconBuilder, TrayIconEvent};
use tauri::Manager;

use std::path::Path;
use tauri::Emitter;

/// 待打开文件队列：Windows 文件关联启动时传入的文件路径。
struct PendingFiles(parking_lot::Mutex<Vec<String>>);

/// 从命令行参数中筛选出文件路径（跳过 args[0]=可执行文件路径）。
fn collect_file_paths<I: IntoIterator<Item = String>>(args: I) -> Vec<String> {
    args.into_iter()
        .skip(1)
        .filter(|arg| Path::new(arg).is_file())
        .collect()
}

#[tauri::command]
fn take_pending_files(state: tauri::State<PendingFiles>) -> Vec<String> {
    std::mem::take(&mut *state.0.lock())
}

fn is_capture_protection_enabled() -> bool {
    let config: serde_json::Value = match serde_json::from_str(include_str!("../runtime-config.json")) {
        Ok(v) => v,
        Err(_) => return false,
    };

    config
        .get("captureProtection")
        .and_then(|value| value.as_bool())
        .unwrap_or(false)
}

/// 应用防截屏/防录屏设置（Windows: SetWindowDisplayAffinity）。
/// enabled = true → WDA_EXCLUDEFROMCAPTURE（截图黑屏）；false → WDA_NONE。
/// 返回具体错误，避免静默失败（如窗口句柄获取失败、API 调用失败）。
#[cfg(target_os = "windows")]
fn apply_capture_protection(app: &tauri::AppHandle, enabled: bool) -> Result<(), String> {
    use raw_window_handle::HasWindowHandle;
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{
        SetWindowDisplayAffinity, WDA_EXCLUDEFROMCAPTURE, WDA_NONE,
    };

    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "未找到主窗口".to_string())?;
    let handle = window
        .window_handle()
        .map_err(|e| format!("获取窗口句柄失败: {}", e))?;
    let raw_window_handle::RawWindowHandle::Win32(win_handle) = handle.as_raw() else {
        return Err("非 Windows 窗口句柄".to_string());
    };

    let hwnd = HWND(win_handle.hwnd.get() as _);
    let affinity = if enabled {
        WDA_EXCLUDEFROMCAPTURE
    } else {
        WDA_NONE
    };
    // 关键：SetWindowDisplayAffinity 失败必须上报，否则用户以为已关闭。
    unsafe {
        if SetWindowDisplayAffinity(hwnd, affinity).is_err() {
            return Err(format!(
                "SetWindowDisplayAffinity 调用失败 (enabled={})",
                enabled
            ));
        }
    }
    Ok(())
}

#[cfg(not(target_os = "windows"))]
fn apply_capture_protection(_app: &tauri::AppHandle, _enabled: bool) -> Result<(), String> {
    Ok(())
}

/// 运行时切换防截屏：持久化到设置 DB 并立即应用。
#[tauri::command]
fn set_capture_protection(app: tauri::AppHandle, enabled: bool) -> Result<(), String> {
    db::set_setting("captureProtection".to_string(), enabled.to_string())?;
    apply_capture_protection(&app, enabled)
}

/// 退出应用（更新安装完成后由前端调用，控制权交还给安装器）。
#[tauri::command]
fn exit_app(app: tauri::AppHandle) {
    app.exit(0);
}

/// 显示并激活主窗口,确保在文件关联双击/托盘点击时弹出到前台。
/// Windows 前台锁会阻止后台进程直接抢焦点:
/// - tao 的 set_focus 内部有守卫(要求 VISIBLE 且非最小化),隐藏到托盘后可能直接跳过;
/// - tao 的 set_always_on_top 底层带 SWP_NOACTIVATE,只改 z 序不激活。
/// 因此在 tao 调用之外再走一遍 Win32 原生抢前台:
/// ShowWindow 还原 + AttachThreadInput 借前台线程输入权限 + BringWindowToTop/SetForegroundWindow。
fn show_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        #[cfg(target_os = "windows")]
        force_foreground_native(&window);
        let _ = window.set_focus();
        let _ = window.set_always_on_top(true);
        let _ = window.set_always_on_top(false);
        #[cfg(target_os = "windows")]
        force_foreground_native(&window);
    }
}

/// Win32 原生抢前台:还原最小化/隐藏窗口,借前台线程输入权限后激活。
/// 在 single-instance 回调的 spawned thread 或托盘事件线程调用均可。
/// 注意 tao 的窗口操作是异步转发到主线程的,原生调用必须在最后再补一次,
/// 否则排队中的 tao 操作可能后执行并覆盖 z 序/激活状态。
#[cfg(target_os = "windows")]
fn force_foreground_native(window: &tauri::WebviewWindow) {
    use raw_window_handle::HasWindowHandle;
    use windows::Win32::Foundation::HWND;
    use windows::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
    use windows::Win32::UI::WindowsAndMessaging::{
        BringWindowToTop, GetForegroundWindow, GetWindowThreadProcessId, IsIconic,
        SetForegroundWindow, SetWindowPos, ShowWindow, HWND_NOTOPMOST, HWND_TOPMOST,
        SWP_NOMOVE, SWP_NOSIZE, SWP_SHOWWINDOW, SW_RESTORE, SW_SHOW,
    };

    let Ok(handle) = window.window_handle() else {
        return;
    };
    let raw_window_handle::RawWindowHandle::Win32(win_handle) = handle.as_raw() else {
        return;
    };
    let hwnd = HWND(win_handle.hwnd.get() as _);
    unsafe {
        if IsIconic(hwnd).as_bool() {
            let _ = ShowWindow(hwnd, SW_RESTORE);
        } else {
            let _ = ShowWindow(hwnd, SW_SHOW);
        }
        // 借用当前前台窗口线程的输入权限,绕过前台锁对 SetForegroundWindow 的拒绝。
        let foreground = GetForegroundWindow();
        let mut foreground_pid = 0u32;
        let foreground_tid = GetWindowThreadProcessId(foreground, Some(&mut foreground_pid));
        let current_tid = GetCurrentThreadId();
        let attached = !foreground.0.is_null()
            && foreground_tid != current_tid
            && AttachThreadInput(foreground_tid, current_tid, true).as_bool();
        // 置顶切换不用 SWP_NOACTIVATE:带激活语义的 z 序提升才能抢前台。
        let _ = SetWindowPos(
            hwnd,
            HWND_TOPMOST,
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW,
        );
        let _ = SetForegroundWindow(hwnd);
        let _ = BringWindowToTop(hwnd);
        let _ = SetWindowPos(
            hwnd,
            HWND_NOTOPMOST,
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW,
        );
        let _ = SetForegroundWindow(hwnd);
        if attached {
            let _ = AttachThreadInput(foreground_tid, current_tid, false);
        }
    }
}

mod terminal;
use terminal::{close_terminal, create_terminal, resize_terminal, write_to_terminal};

mod git;
use git::{
    git_add, git_check_repo, git_commit, git_get_status, git_get_user, git_init, git_pull,
    git_push, git_remote_add, git_remote_get, git_resolve_repo_root,
};

mod db;
use db::{
    add_expanded_folder, add_pinned_file, add_pinned_folder, add_project, add_upgrade_item,
    clear_all_tabs, clear_expanded_folders, delete_project, delete_setting, delete_tab,
    delete_upgrade_item, export_upgrade_items_json, get_all_projects, get_all_settings,
    get_all_tabs, get_all_upgrade_items, get_expanded_folders, get_pinned_files,
    get_pinned_folders, get_project_by_path, get_project_count, get_recent_projects,
    get_setting, get_tab_by_file_id, get_tab_count, import_upgrade_items_json,
    init_project_database, migrate_from_settings_json, record_project_opened,
    remove_expanded_folder, remove_pinned_file, remove_pinned_folder, search_projects,
    set_setting, sync_default_projects, sync_expanded_folders, sync_pinned_files,
    sync_pinned_folders, sync_root_projects, sync_tabs, toggle_pin_project, update_project,
    update_tab_content, update_tab_order, update_upgrade_item, upsert_tab,
};

mod sqlite;
use sqlite::{get_sqlite_table_data, get_sqlite_tables};

mod notebook;
use notebook::{
    notebook_kernel_run, notebook_kernel_start, notebook_kernel_status, notebook_kernel_stop,
};

mod docconv;
use docconv::convert_doc_to_docx;

mod attachment;
use attachment::{import_image_base64, import_image_file};

mod chat;
use chat::{
    add_chat_file_message, add_chat_image_message, add_chat_image_message_base64, add_chat_message,
    add_chat_session, delete_chat_message, delete_chat_session, export_all_chat_sessions,
    export_chat_session, get_chat_messages, get_chat_sessions,
    rename_chat_session, search_chat_messages, set_chat_message_favorite,
    update_chat_message,
};

// ── 原有命令 ──

// 文件读取/目录与元数据查询放到线程池执行：同步命令会占用主线程，
// 遇到杀软扫描（.bat 等脚本）或慢盘/网络盘时会表现为点击文件后整个界面卡死。
#[tauri::command(async)]
fn read_file(path: String) -> Result<String, String> {
    let bytes = fs::read(&path).map_err(|e| format!("读取文件失败: {}", e))?;
    decode_text_bytes(&bytes).map_err(|e| format!("读取文件失败: {}", e))
}

#[tauri::command(async)]
fn read_file_as_base64(path: String) -> Result<String, String> {
    let bytes = fs::read(&path).map_err(|e| format!("读取文件失败: {}", e))?;
    Ok(STANDARD.encode(bytes))
}

#[tauri::command]
fn save_file(path: String, content: String) -> Result<(), String> {
    fs::write(&path, &content).map_err(|e| format!("保存文件失败: {}", e))
}

#[tauri::command]
fn save_file_from_base64(path: String, content: String) -> Result<(), String> {
    let normalized: String = content.chars().filter(|c| !c.is_whitespace()).collect();
    let bytes = STANDARD
        .decode(normalized.as_bytes())
        .map_err(|e| format!("Base64 解码失败: {}", e))?;
    fs::write(&path, bytes).map_err(|e| format!("保存文件失败: {}", e))
}



#[tauri::command]
fn copy_file(source_path: String, target_path: String) -> Result<(), String> {
    fs::copy(&source_path, &target_path).map_err(|e| format!("复制文件失败: {}", e))?;
    Ok(())
}

/// 递归复制文件或目录（用于“复制/粘贴”文件或文件夹）
fn copy_recursive(src: &std::path::Path, dst: &std::path::Path) -> std::io::Result<()> {
    if src.is_dir() {
        fs::create_dir_all(dst)?;
        for entry in fs::read_dir(src)? {
            let entry = entry?;
            copy_recursive(&entry.path(), &dst.join(entry.file_name()))?;
        }
    } else {
        fs::copy(src, dst)?;
    }
    Ok(())
}

#[tauri::command]
fn copy_item(source_path: String, target_path: String) -> Result<(), String> {
    let src = std::path::Path::new(&source_path);
    let dst = std::path::Path::new(&target_path);
    if !src.exists() {
        return Err(format!("源路径不存在: {}", source_path));
    }
    if dst.exists() {
        return Err(format!("目标路径已存在: {}", target_path));
    }
    copy_recursive(src, dst).map_err(|e| format!("复制失败: {}", e))
}

#[tauri::command]
fn move_item(source_path: String, target_path: String) -> Result<(), String> {
    let src = std::path::Path::new(&source_path);
    let dst = std::path::Path::new(&target_path);
    if !src.exists() {
        return Err(format!("源路径不存在: {}", source_path));
    }
    if dst.exists() {
        return Err(format!("目标路径已存在: {}", target_path));
    }
    if fs::rename(src, dst).is_ok() {
        return Ok(());
    }
    // rename 失败（如跨磁盘移动）时回退为“复制 + 删除源”
    if let Err(copy_err) = copy_recursive(src, dst) {
        let _ = if dst.is_dir() {
            fs::remove_dir_all(dst)
        } else {
            fs::remove_file(dst)
        };
        return Err(format!("移动失败: {}", copy_err));
    }
    let remove_result = if src.is_dir() {
        fs::remove_dir_all(src)
    } else {
        fs::remove_file(src)
    };
    remove_result.map_err(|e| format!("移动失败: {}", e))
}

#[tauri::command(async)]
fn is_directory(path: String) -> bool {
    fs::metadata(path).map(|m| m.is_dir()).unwrap_or(false)
}

#[tauri::command(async)]
fn path_exists(path: String) -> bool {
    std::path::Path::new(&path).exists()
}

#[derive(serde::Serialize)]
struct DirEntry {
    path: String,
    name: String,
    is_dir: bool,
    size: u64,
    modified_at: u64,
}

#[derive(serde::Serialize)]
struct FileInfo {
    size: u64,
    modified_at: u64,
}

#[tauri::command(async)]
fn list_dir(path: String) -> Result<Vec<DirEntry>, String> {
    let entries = fs::read_dir(&path).map_err(|e| format!("读取目录失败: {}", e))?;
    let mut result = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|e| format!("读取目录项失败: {}", e))?;
        let path = entry.path();
        let name = path
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| "".to_string());
        let is_dir = path.is_dir();

        let metadata = fs::metadata(&path).map_err(|e| format!("获取元数据失败: {}", e))?;
        let size = if is_dir { 0 } else { metadata.len() };
        let modified_at = metadata
            .modified()
            .ok()
            .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
            .map(|duration| duration.as_millis() as u64)
            .unwrap_or(0);

        // 统一路径分隔符为正斜杠，避免父目录用 '/' 而子项拼接用 '\' 产生混合格式
        let normalized_path = path.to_string_lossy().replace('\\', "/");

        result.push(DirEntry {
            path: normalized_path,
            name,
            is_dir,
            size,
            modified_at,
        });
    }
    result.sort_by(|a, b| {
        if a.is_dir != b.is_dir {
            b.is_dir.cmp(&a.is_dir) // Directories first
        } else if a.modified_at != b.modified_at {
            b.modified_at.cmp(&a.modified_at)
        } else {
            a.name.cmp(&b.name)
        }
    });
    Ok(result)
}

/// 流式读取文件并计算完整 SHA-256（小写十六进制），避免大文件整块读入内存。
fn compute_file_hash(path: &str) -> Result<String, String> {
    use std::io::Read;

    let mut file = fs::File::open(path).map_err(|e| format!("读取文件失败: {}", e))?;
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let bytes_read = file
            .read(&mut buffer)
            .map_err(|e| format!("读取文件失败: {}", e))?;
        if bytes_read == 0 {
            break;
        }
        hasher.update(&buffer[..bytes_read]);
    }

    let digest = hasher.finalize();
    let mut hash = String::with_capacity(digest.len() * 2);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut hash, "{:02x}", byte);
    }
    Ok(hash)
}

#[tauri::command]
async fn get_file_hash(path: String) -> Result<String, String> {
    compute_file_hash(&path)
}

#[tauri::command(async)]
fn get_file_info(path: String) -> Result<FileInfo, String> {
    let metadata = fs::metadata(&path).map_err(|e| format!("获取文件信息失败: {}", e))?;
    let modified_at = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0);

    Ok(FileInfo {
        size: metadata.len(),
        modified_at,
    })
}

#[tauri::command]
fn create_file(path: String) -> Result<(), String> {
    if std::path::Path::new(&path).exists() {
        return Err("文件已存在".to_string());
    }
    fs::write(&path, "").map_err(|e| format!("创建文件失败: {}", e))
}

#[tauri::command]
fn create_dir(path: String) -> Result<(), String> {
    if std::path::Path::new(&path).exists() {
        return Err("目录已存在".to_string());
    }
    fs::create_dir_all(&path).map_err(|e| format!("创建目录失败: {}", e))
}

#[tauri::command]
fn open_terminal(path: String) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("powershell.exe")
            .args(["-NoExit", "-Command", &format!("cd '{}'", path)])
            .spawn()
            .map_err(|e| format!("无法打开终端: {}", e))?;
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .args(["-a", "Terminal", &path])
            .spawn()
            .map_err(|e| format!("无法打开终端: {}", e))?;
    }
    #[cfg(target_os = "linux")]
    {
        // Try common terminal emulators
        let terminals = [
            "gnome-terminal",
            "konsole",
            "xfce4-terminal",
            "x-terminal-emulator",
        ];
        let mut success = false;
        for term in terminals {
            if std::process::Command::new(term)
                .args(["--working-directory", &path])
                .spawn()
                .is_ok()
            {
                success = true;
                break;
            }
        }
        if !success {
            return Err("未找到支持的终端模拟器".to_string());
        }
    }
    Ok(())
}

#[tauri::command]
fn reveal_in_explorer(path: String) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        // 前端路径统一为正斜杠（见 list_dir），explorer 需要反斜杠才能定位文件，
        // 否则 /select 找不到目标会回退打开"桌面"。
        let win_path = path.replace('/', "\\");
        let p = std::path::Path::new(&win_path);
        if !p.exists() {
            return Err(format!("路径不存在: {}", path));
        }
        // explorer /select,"<path>"："/select," 必须与路径紧贴为同一命令行 token，
        // 且含空格的路径需用引号包裹。用 raw_arg 手工构造，避免 Rust Command
        // 自动把整个 "/select,<path>" 包进引号导致 explorer 无法识别 /select 开关。
        let arg = format!("/select,\"{}\"", win_path);
        std::process::Command::new("explorer")
            .raw_arg(arg)
            .spawn()
            .map_err(|e| format!("无法打开资源管理器: {}", e))?;
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .args(["-R", &path])
            .spawn()
            .map_err(|e| format!("无法打开访达: {}", e))?;
    }
    #[cfg(target_os = "linux")]
    {
        // For linux, it's more complex, but usually dbus or opening the parent dir works
        let parent = std::path::Path::new(&path)
            .parent()
            .unwrap_or(std::path::Path::new("/"));
        std::process::Command::new("xdg-open")
            .arg(parent)
            .spawn()
            .map_err(|e| format!("无法打开文件管理器: {}", e))?;
    }
    Ok(())
}

#[tauri::command]
fn rename_item(path: String, new_path: String) -> Result<(), String> {
    fs::rename(&path, &new_path).map_err(|e| format!("重命名失败: {}", e))
}

#[derive(serde::Serialize)]
struct EmptyFilesResult {
    count: usize,
    files: Vec<String>,
}

fn collect_empty_files(dir: &std::path::Path, out: &mut Vec<String>) {
    let Ok(entries) = fs::read_dir(dir) else { return };
    for entry in entries {
        let Ok(entry) = entry else { continue };
        let path = entry.path();
        // 跳过符号链接:避免跳出当前目录;删软链本身语义也与"清理空文件"不符
        let Ok(meta) = fs::symlink_metadata(&path) else { continue };
        if meta.file_type().is_symlink() || meta.is_dir() {
            continue;
        }
        // 只扫描当前文件夹的直接子文件，不递归子文件夹
        if meta.is_file() && meta.len() == 0 {
            out.push(path.to_string_lossy().replace('\\', "/"));
        }
    }
}

#[tauri::command]
fn delete_item(path: String) -> Result<(), String> {
    let metadata = fs::metadata(&path).map_err(|e| format!("获取文件信息失败: {}", e))?;
    if metadata.is_dir() {
        fs::remove_dir_all(&path).map_err(|e| format!("删除目录失败: {}", e))
    } else {
        fs::remove_file(&path).map_err(|e| format!("删除文件失败: {}", e))
    }
}

#[tauri::command]
fn delete_empty_files(path: String, dry_run: bool, move_to_trash: bool) -> Result<EmptyFilesResult, String> {
    let root = std::path::Path::new(&path);
    if !root.is_dir() {
        return Err(format!("不是目录: {}", path));
    }
    let mut files = Vec::new();
    collect_empty_files(root, &mut files);
    files.sort();
    if !dry_run {
        if move_to_trash {
            trash::delete_all(files.iter().map(String::as_str))
                .map_err(|e| format!("移到回收站失败: {}", e))?;
        } else {
            for f in &files {
                fs::remove_file(f).map_err(|e| format!("删除文件失败 {}: {}", f, e))?;
            }
        }
    }
    Ok(EmptyFilesResult { count: files.len(), files })
}

#[derive(serde::Serialize, Debug)]
struct ContentMatch {
    path: String,
    line: usize,
    preview: String,
}

#[derive(serde::Serialize, Debug)]
struct ContentSearchResult {
    matches: Vec<ContentMatch>,
    truncated: bool,
}

/// 内容搜索的过滤条件（前端点「搜索」时一次性提交）
#[derive(serde::Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
struct SearchOptions {
    /// 搜索根目录；文件夹筛选生效时只传选中的那个
    roots: Vec<String>,
    query: String,
    #[serde(default)]
    case_sensitive: bool,
    /// 具体文件范围（可多选，这类文件可能在任意目录）；与 roots 并存，结果是两者的并集
    #[serde(default)]
    only_paths: Vec<String>,
    /// 文件修改时间范围（Unix 毫秒，含端点）
    #[serde(default)]
    modified_after_ms: Option<i64>,
    #[serde(default)]
    modified_before_ms: Option<i64>,
}

/// 遍历过程中逐文件判定用的过滤条件
#[derive(Clone, Copy, Debug)]
struct ContentFilter {
    case_sensitive: bool,
    modified_after_ms: Option<i64>,
    modified_before_ms: Option<i64>,
}

const SEARCH_MAX_FILE_BYTES: u64 = 2 * 1024 * 1024;
const SEARCH_MAX_MATCHES: usize = 300;

/// 文件修改时间（Unix 毫秒）；1970 之前的文件取不到，返回 None
fn file_mtime_ms(meta: &fs::Metadata) -> Option<i64> {
    meta.modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|elapsed| elapsed.as_millis() as i64)
}

/// 修改时间是否落在范围内：两端都可为空（不限）；时间取不到的按不命中处理
fn in_modified_range(meta: &fs::Metadata, filter: &ContentFilter) -> bool {
    if filter.modified_after_ms.is_none() && filter.modified_before_ms.is_none() {
        return true;
    }
    match file_mtime_ms(meta) {
        Some(ms) => {
            filter.modified_after_ms.map_or(true, |after| ms >= after)
                && filter.modified_before_ms.map_or(true, |before| ms <= before)
        }
        None => false,
    }
}

fn search_should_skip_dir(name: &str) -> bool {
    // 隐藏目录 + 常见构建/依赖目录:内容搜索跳过,否则又慢又吵
    if name.starts_with('.') {
        return true;
    }
    matches!(
        name,
        "node_modules" | "target" | "dist" | "build" | "__pycache__" | "vendors"
    )
}

fn search_file(path: &std::path::Path, needle: &str, filter: &ContentFilter, out: &mut Vec<ContentMatch>) -> bool {
    let Ok(meta) = fs::symlink_metadata(path) else { return false };
    if !meta.is_file() || meta.len() > SEARCH_MAX_FILE_BYTES || !in_modified_range(&meta, filter) {
        return false;
    }
    let Ok(bytes) = fs::read(path) else { return false };
    // 二进制文件:含 NUL 字节即跳过
    if bytes.contains(&0) {
        return false;
    }
    let Ok(text) = String::from_utf8(bytes) else { return false };
    let display = path.to_string_lossy().replace('\\', "/");
    for (idx, line) in text.lines().enumerate() {
        if out.len() >= SEARCH_MAX_MATCHES {
            return true;
        }
        let hit = if filter.case_sensitive { line.contains(needle) } else { line.to_lowercase().contains(needle) };
        if hit {
            let preview: String = line.trim().chars().take(120).collect();
            out.push(ContentMatch { path: display.clone(), line: idx + 1, preview });
        }
    }
    false
}

fn search_dir(dir: &std::path::Path, needle: &str, filter: &ContentFilter, out: &mut Vec<ContentMatch>) -> bool {
    let Ok(entries) = fs::read_dir(dir) else { return false };
    for entry in entries {
        if out.len() >= SEARCH_MAX_MATCHES {
            return true;
        }
        let Ok(entry) = entry else { continue };
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else { continue };
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_dir() {
            let skip = path.file_name().and_then(|n| n.to_str()).map(search_should_skip_dir).unwrap_or(false);
            if !skip && search_dir(&path, needle, filter, out) {
                return true;
            }
        } else if meta.is_file() && search_file(&path, needle, filter, out) {
            return true;
        }
    }
    false
}

/// 文件内容搜索：命中行 + 是否被截断。
/// 具体文件（可多选，可能不在任何根目录下）与文件夹范围可同时生效，结果是两者的并集；
/// 两者都为空时返回空结果（调用方负责在「一个范围都没选」时回落到工作区根目录）。
#[tauri::command]
fn search_file_contents(options: SearchOptions) -> Result<ContentSearchResult, String> {
    let query = options.query.trim();
    if query.is_empty() {
        return Ok(ContentSearchResult { matches: Vec::new(), truncated: false });
    }
    let filter = ContentFilter {
        case_sensitive: options.case_sensitive,
        modified_after_ms: options.modified_after_ms,
        modified_before_ms: options.modified_before_ms,
    };
    let needle = if filter.case_sensitive { query.to_string() } else { query.to_lowercase() };
    let mut matches = Vec::new();
    let mut truncated = false;

    for path in &options.only_paths {
        if matches.len() >= SEARCH_MAX_MATCHES {
            truncated = true;
            break;
        }
        search_file(std::path::Path::new(path), &needle, &filter, &mut matches);
    }

    if !truncated {
        for root in &options.roots {
            if matches.len() >= SEARCH_MAX_MATCHES {
                truncated = true;
                break;
            }
            let root_path = std::path::Path::new(root);
            if !root_path.is_dir() {
                continue;
            }
            truncated = search_dir(root_path, &needle, &filter, &mut matches);
            if truncated {
                break;
            }
        }
    }
    Ok(ContentSearchResult { matches, truncated })
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(target_os = "windows")]
    {
        // 禁用 WebView2 的追踪保护，解决 "Tracking Prevention blocked access to storage" 问题
        std::env::set_var(
            "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
            "--disable-features=TrackingPrevention",
        );
    }

    let builder = tauri::Builder::default()
        .manage(PendingFiles(parking_lot::Mutex::new(Vec::new())))
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            let app = app.clone();
            // WM_COPYDATA 是跨进程 sent message,在其消息上下文内调用激活类 API
            // 会被 Windows 限制(SetForegroundWindow 被忽略)。延迟移出该上下文执行。
            std::thread::spawn(move || {
                let paths = collect_file_paths(args);
                if !paths.is_empty() {
                    let state = app.state::<PendingFiles>();
                    state.0.lock().extend(paths.clone());
                    let _ = app.emit("open-files", paths);
                }
                show_main_window(&app);
            });
        }))
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_store::Builder::default().build())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .setup(|app| {
            // 初始化项目管理数据库
            if let Err(err) = db::init_project_database(app.handle().clone()) {
                eprintln!("初始化数据库失败: {}", err);
            }
            // 文件关联启动：收集首次启动时传入的文件路径，前端挂载时取走
            let initial_paths = collect_file_paths(std::env::args());
            if !initial_paths.is_empty() {
                let state = app.state::<PendingFiles>();
                state.0.lock().extend(initial_paths);
            }

            // 防截屏/防录屏: 优先读取设置 DB 中用户保存的 captureProtection（通过设置界面切换），
            // 未保存时回退 runtime-config.json 的默认开关。
            let capture_protection = match db::get_setting("captureProtection".to_string()) {
                Ok(Some(value)) => value == "true",
                _ => is_capture_protection_enabled(),
            };
            // 启动兜底：失败仅记录，不阻塞启动（运行时切换失败会走命令的显式报错）。
            if let Err(err) = apply_capture_protection(app.handle(), capture_protection) {
                eprintln!("应用防截屏设置失败: {}", err);
            }

            let quit_i = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
            let show_i = MenuItem::with_id(app, "show", "显示", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_i, &quit_i])?;
            let _tray = TrayIconBuilder::new()
                .icon(app.default_window_icon().unwrap().clone())
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "quit" => {
                        app.exit(0);
                    }
                    "show" => {
                        show_main_window(app);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: tauri::tray::MouseButton::Left,
                        ..
                    } = event
                    {
                        show_main_window(tray.app_handle());
                    }
                })
                .build(app)?;

            Ok(())
        });

    builder
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                let _ = window.hide();
                api.prevent_close();
            }
        })
        .invoke_handler(generate_handler())
        .run(tauri::generate_context!())
        .expect("启动应用失败");
}

fn decode_text_bytes(bytes: &[u8]) -> Result<String, String> {
    if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        return String::from_utf8(bytes[3..].to_vec())
            .map_err(|e| format!("UTF-8 解码失败: {}", e));
    }

    if bytes.starts_with(&[0xFF, 0xFE]) {
        return decode_utf16_bytes(&bytes[2..], true);
    }

    if bytes.starts_with(&[0xFE, 0xFF]) {
        return decode_utf16_bytes(&bytes[2..], false);
    }

    match String::from_utf8(bytes.to_vec()) {
        Ok(text) => Ok(text),
        Err(_) => Ok(String::from_utf8_lossy(bytes).into_owned()),
    }
}

fn decode_utf16_bytes(bytes: &[u8], little_endian: bool) -> Result<String, String> {
    if !bytes.len().is_multiple_of(2) {
        return Err("UTF-16 字节长度无效".to_string());
    }

    let code_units: Vec<u16> = bytes
        .chunks_exact(2)
        .map(|chunk| {
            if little_endian {
                u16::from_le_bytes([chunk[0], chunk[1]])
            } else {
                u16::from_be_bytes([chunk[0], chunk[1]])
            }
        })
        .collect();

    String::from_utf16(&code_units).map_err(|e| format!("UTF-16 解码失败: {}", e))
}

fn generate_handler() -> impl Fn(tauri::ipc::Invoke<tauri::Wry>) -> bool + Send + Sync + 'static {
    tauri::generate_handler![
        read_file,
        read_file_as_base64,
        save_file,
        save_file_from_base64,
        take_pending_files,

        copy_file,
        copy_item,
        move_item,
        // 图片附件：按内容哈希命名，重复图片复用已有文件
        import_image_file,
        import_image_base64,
        list_dir,
        get_file_hash,
        get_file_info,
        is_directory,
        path_exists,
        create_file,
        create_dir,
        open_terminal,
        reveal_in_explorer,
        rename_item,
        delete_item,
        delete_empty_files,
        search_file_contents,
        create_terminal,
        write_to_terminal,
        resize_terminal,
        close_terminal,
        // Notebook（.ipynb）Python 内核
        notebook_kernel_start,
        notebook_kernel_run,
        notebook_kernel_stop,
        notebook_kernel_status,
        // 项目管理数据库命令
        init_project_database,
        get_all_projects,
        add_project,
        update_project,
        delete_project,
        toggle_pin_project,
        record_project_opened,
        search_projects,
        get_project_by_path,
        sync_root_projects,
        sync_default_projects,
        get_project_count,
        get_recent_projects,
        migrate_from_settings_json,
        // 标签页数据库命令
        get_all_tabs,
        get_tab_by_file_id,
        upsert_tab,
        sync_tabs,
        delete_tab,
        update_tab_content,
        update_tab_order,
        clear_all_tabs,
        get_tab_count,
        // 应用设置 (key-value)
        get_setting,
        set_setting,
        get_all_settings,
        delete_setting,
        // 已固定文件
        get_pinned_files,
        add_pinned_file,
        remove_pinned_file,
        sync_pinned_files,
        // 已固定文件夹
        get_pinned_folders,
        add_pinned_folder,
        remove_pinned_folder,
        sync_pinned_folders,
        // 展开的文件夹
        get_expanded_folders,
        add_expanded_folder,
        remove_expanded_folder,
        sync_expanded_folders,
        clear_expanded_folders,
        // 升级日志
        get_all_upgrade_items,
        add_upgrade_item,
        update_upgrade_item,
        delete_upgrade_item,
        export_upgrade_items_json,
    import_upgrade_items_json,
        // 会话面板命令
        export_chat_session,
        export_all_chat_sessions,
        get_chat_sessions,
        add_chat_session,
        rename_chat_session,
        delete_chat_session,
        get_chat_messages,
        add_chat_message,
        update_chat_message,
        delete_chat_message,
        // 收藏标记（只改展示，不动编辑时间）
        set_chat_message_favorite,
        // 会话消息搜索（正文 / 文件名 + 会话 + 时间范围）
        search_chat_messages,
        // 发送文件（只记录路径）/ 发送图片（缓存副本）
        add_chat_file_message,
        add_chat_image_message,
        add_chat_image_message_base64,
        // SQLite 查看器命令
        get_sqlite_tables,
        get_sqlite_table_data,
        // .doc -> .docx 转换命令
        convert_doc_to_docx,
        // Git 命令
        git_check_repo,
        git_resolve_repo_root,
        git_init,
        git_get_status,
        git_add,
        git_commit,
        git_push,
        git_pull,
        git_remote_add,
        git_remote_get,
        git_get_user,
        // 防截屏
        set_capture_protection,
        // 应用内更新完成后退出，由安装器接管
        exit_app,
    ]
}

#[cfg(test)]
mod file_hash_tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    static FIXTURE_SEQ: AtomicU64 = AtomicU64::new(0);

    fn fixture_path(tag: &str) -> std::path::PathBuf {
        std::env::temp_dir().join(format!(
            "oops-hash-test-{}-{}-{:?}-{}-{}.txt",
            std::process::id(),
            SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos(),
            std::thread::current().id(),
            FIXTURE_SEQ.fetch_add(1, Ordering::SeqCst),
            tag
        ))
    }

    #[test]
    fn hashes_file_contents_as_sha256_hex() {
        let path = fixture_path("hello");
        fs::write(&path, b"hello").unwrap();
        let hash = compute_file_hash(path.to_string_lossy().as_ref()).unwrap();
        assert_eq!(
            hash,
            "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
        );
        fs::remove_file(&path).ok();
    }

    #[test]
    fn hashes_empty_file_and_rejects_missing_file() {
        let path = fixture_path("empty");
        fs::write(&path, b"").unwrap();
        let hash = compute_file_hash(path.to_string_lossy().as_ref()).unwrap();
        assert_eq!(
            hash,
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        fs::remove_file(&path).ok();
        assert!(compute_file_hash("Z:/oops-no-such-hash-file-xyz").is_err());
    }
}

#[cfg(test)]
mod empty_files_tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    static FIXTURE_SEQ: AtomicU64 = AtomicU64::new(0);

    fn fixture() -> std::path::PathBuf {
        // 并行测试 + Windows 粗粒度时钟会让同 tick 的 nanos 重名，加线程 id 与序列号隔离。
        let root = std::env::temp_dir().join(format!(
            "oops-empty-test-{}-{}-{:?}-{}",
            std::process::id(),
            SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos(),
            std::thread::current().id(),
            FIXTURE_SEQ.fetch_add(1, Ordering::SeqCst)
        ));
        fs::create_dir_all(root.join("sub")).unwrap();
        fs::write(root.join("empty1.txt"), b"").unwrap();
        fs::write(root.join("full.txt"), b"data").unwrap();
        fs::write(root.join("sub").join("empty2.txt"), b"").unwrap();
        fs::write(root.join("sub").join("full.txt"), b"data").unwrap();
        root
    }

    #[test]
    fn dry_run_lists_only_current_dir_without_deleting() {
        let root = fixture();
        let result = delete_empty_files(root.to_string_lossy().to_string(), true, true).unwrap();
        assert_eq!(result.count, 1, "files: {:?}", result.files);
        assert!(result.files[0].ends_with("/empty1.txt"), "files: {:?}", result.files);
        assert!(root.join("empty1.txt").exists());
        assert!(root.join("full.txt").exists());
        assert!(root.join("sub").join("empty2.txt").exists());
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn permanent_run_deletes_only_root_empty_files_without_recursing() {
        let root = fixture();
        let result = delete_empty_files(root.to_string_lossy().to_string(), false, false).unwrap();
        assert_eq!(result.count, 1, "files: {:?}", result.files);
        assert!(!root.join("empty1.txt").exists());
        assert!(root.join("full.txt").exists());
        assert!(root.join("sub").join("empty2.txt").exists());
        assert!(root.join("sub").join("full.txt").exists());
        fs::remove_dir_all(&root).unwrap();
    }

    #[cfg(any(
        target_os = "windows",
        all(unix, not(target_os = "macos"), not(target_os = "ios"), not(target_os = "android"))
    ))]
    fn same_path(a: &std::path::Path, b: &std::path::Path) -> bool {
        #[cfg(windows)]
        {
            // Windows 路径大小写不敏感，斜杠方向可能因来源不同而不一致
            a.to_string_lossy().replace('/', "\\").eq_ignore_ascii_case(&b.to_string_lossy().replace('/', "\\"))
        }
        #[cfg(not(windows))]
        {
            a == b
        }
    }

    /// 探测当前目录所在卷能否真正把文件放进系统回收站。
    /// ReFS 等卷不支持回收站，shell 会静默改为永久删除（仍返回成功）；
    /// 此时测试只验证删除范围，在支持回收站的卷上再验证文件确实进入了回收站。
    #[cfg(any(
        target_os = "windows",
        all(unix, not(target_os = "macos"), not(target_os = "ios"), not(target_os = "android"))
    ))]
    fn recycle_bin_available(dir: &std::path::Path) -> bool {
        let probe = dir.join(format!(
            "oops-empty-trash-probe-{}.txt",
            FIXTURE_SEQ.fetch_add(1, Ordering::SeqCst)
        ));
        fs::write(&probe, b"").unwrap();
        let trashed: Vec<_> = if trash::delete(&probe).is_ok() {
            trash::os_limited::list()
                .map(|items| {
                    items
                        .into_iter()
                        .filter(|item| same_path(&item.original_path(), &probe))
                        .collect()
                })
                .unwrap_or_default()
        } else {
            Vec::new()
        };
        let available = !trashed.is_empty();
        if available {
            trash::os_limited::purge_all(trashed).unwrap();
        }
        // 未进入回收站时探针已被系统永久删除，remove_file 失败可忽略
        let _ = fs::remove_file(&probe);
        available
    }

    #[test]
    fn trash_run_moves_only_root_empty_files_to_recycle_bin() {
        let root = fixture();
        let deleted_path = root.join("empty1.txt");
        #[cfg(any(
            target_os = "windows",
            all(unix, not(target_os = "macos"), not(target_os = "ios"), not(target_os = "android"))
        ))]
        let recycle_available = recycle_bin_available(&root);

        let result = delete_empty_files(root.to_string_lossy().to_string(), false, true).unwrap();
        assert_eq!(result.count, 1, "files: {:?}", result.files);
        assert!(!deleted_path.exists());
        assert!(root.join("full.txt").exists());
        assert!(root.join("sub").join("empty2.txt").exists());
        assert!(root.join("sub").join("full.txt").exists());

        #[cfg(any(
            target_os = "windows",
            all(unix, not(target_os = "macos"), not(target_os = "ios"), not(target_os = "android"))
        ))]
        if recycle_available {
            let trashed: Vec<_> = trash::os_limited::list()
                .unwrap()
                .into_iter()
                .filter(|item| same_path(&item.original_path(), &deleted_path))
                .collect();
            let trashed_count = trashed.len();
            if !trashed.is_empty() {
                // 只清理本测试放入回收站的文件，不动用户回收站里的其他内容
                trash::os_limited::purge_all(trashed).unwrap();
            }
            assert_eq!(trashed_count, 1, "empty1.txt 应位于系统回收站中");
        }

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn rejects_non_directory() {
        assert!(delete_empty_files("Z:/no-such-dir-xyz".to_string(), true, false).is_err());
    }
}

#[cfg(test)]
mod content_search_tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    static FIXTURE_SEQ: AtomicU64 = AtomicU64::new(0);

    fn fixture() -> std::path::PathBuf {
        // 并行测试 + Windows 粗粒度时钟会让同 tick 的 nanos 重名，加线程 id 与序列号隔离。
        let root = std::env::temp_dir().join(format!(
            "oops-search-test-{}-{}-{:?}-{}",
            std::process::id(),
            SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos(),
            std::thread::current().id(),
            FIXTURE_SEQ.fetch_add(1, Ordering::SeqCst)
        ));
        fs::create_dir_all(root.join("sub")).unwrap();
        fs::create_dir_all(root.join("node_modules")).unwrap();
        fs::write(root.join("a.txt"), "hello world\nsecond line\n").unwrap();
        fs::write(root.join("sub").join("b.md"), "HELLO again\n").unwrap();
        fs::write(root.join("sub").join("c.txt"), "nothing here\n").unwrap();
        fs::write(root.join("node_modules").join("lib.js"), "hello from deps\n").unwrap();
        // 二进制文件:含 NUL,纵有匹配串也应跳过
        let mut bin = b"hello\x00binary".to_vec();
        bin.extend_from_slice(&[0u8; 16]);
        fs::write(root.join("d.bin"), bin).unwrap();
        root
    }

    fn roots_of(root: &std::path::Path) -> Vec<String> {
        vec![root.to_string_lossy().to_string()]
    }

    /// 缺省过滤条件（不限时间、不限定文件）
    fn options(roots: Vec<String>, query: &str, case_sensitive: bool) -> SearchOptions {
        SearchOptions {
            roots,
            query: query.to_string(),
            case_sensitive,
            only_paths: Vec::new(),
            modified_after_ms: None,
            modified_before_ms: None,
        }
    }

    fn now_ms() -> i64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_millis() as i64
    }

    #[test]
    fn finds_matches_case_insensitive() {
        let root = fixture();
        let result = search_file_contents(options(roots_of(&root), "hello", false)).unwrap();
        assert!(!result.truncated);
        // a.txt:1, b.md:1;node_modules 与 d.bin 被跳过
        assert_eq!(result.matches.len(), 2, "matches: {:?}", result.matches);
        assert!(result.matches.iter().all(|m| m.preview.to_lowercase().contains("hello")));
        let lines: Vec<usize> = result.matches.iter().map(|m| m.line).collect();
        assert!(lines.contains(&1));
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn case_sensitive_filters() {
        let root = fixture();
        let result = search_file_contents(options(roots_of(&root), "HELLO", true)).unwrap();
        assert_eq!(result.matches.len(), 1, "matches: {:?}", result.matches);
        assert!(result.matches[0].path.ends_with("b.md"));
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn empty_query_returns_empty() {
        let root = fixture();
        let result = search_file_contents(options(roots_of(&root), "", false)).unwrap();
        assert!(result.matches.is_empty() && !result.truncated);
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn only_paths_searches_pinned_files_without_roots() {
        let root = fixture();
        // 固定文件可能不在任何根目录下：只给文件路径、不给 roots 也应命中
        let pinned = root.join("sub").join("b.md").to_string_lossy().to_string();
        let mut opts = options(Vec::new(), "HELLO", true);
        opts.only_paths = vec![pinned];
        let result = search_file_contents(opts).unwrap();
        assert_eq!(result.matches.len(), 1, "matches: {:?}", result.matches);
        assert!(result.matches[0].path.ends_with("b.md"));

        // 非固定文件里的命中不会出现
        let mut opts = options(Vec::new(), "hello", false);
        opts.only_paths = vec![root.join("sub").join("c.txt").to_string_lossy().to_string()];
        assert!(search_file_contents(opts).unwrap().matches.is_empty());
        fs::remove_dir_all(&root).unwrap();
    }

    /// 具体文件与文件夹范围并存时取并集：文件范围之外的文件照样被补上
    #[test]
    fn only_paths_and_roots_are_merged() {
        let root = fixture();
        // 只给 sub 目录这一个文件夹 + 根目录下的 a.txt：两处命中都要在
        let mut opts = options(
            vec![root.join("sub").to_string_lossy().to_string()],
            "hello",
            false,
        );
        opts.only_paths = vec![root.join("a.txt").to_string_lossy().to_string()];
        let result = search_file_contents(opts).unwrap();
        let paths: Vec<&str> = result.matches.iter().map(|m| m.path.as_str()).collect();
        assert_eq!(result.matches.len(), 2, "matches: {:?}", result.matches);
        assert!(paths.iter().any(|p| p.ends_with("a.txt")), "paths: {:?}", paths);
        assert!(paths.iter().any(|p| p.ends_with("b.md")), "paths: {:?}", paths);
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn modified_time_range_filters_files() {
        let root = fixture();
        // fixture 刚创建：下界设在 1 分钟前 → 全部命中；上界设在 1 分钟前 → 全部排除
        let mut opts = options(roots_of(&root), "hello", false);
        opts.modified_after_ms = Some(now_ms() - 60_000);
        assert_eq!(search_file_contents(opts).unwrap().matches.len(), 2);

        let mut opts = options(roots_of(&root), "hello", false);
        opts.modified_before_ms = Some(now_ms() - 60_000);
        assert!(search_file_contents(opts).unwrap().matches.is_empty());

        // 两端都落在同一分钟窗口内 → 仍命中（含端点）
        let mut opts = options(roots_of(&root), "hello", false);
        opts.modified_after_ms = Some(now_ms() - 60_000);
        opts.modified_before_ms = Some(now_ms() + 60_000);
        assert_eq!(search_file_contents(opts).unwrap().matches.len(), 2);
        fs::remove_dir_all(&root).unwrap();
    }
}

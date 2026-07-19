mod commands;
mod config;
mod menu;
mod nav;

use std::path::{Path, PathBuf};

use tauri::webview::{DownloadEvent, NewWindowResponse, PageLoadEvent, PageLoadPayload};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder, Wry};
use tauri_plugin_opener::OpenerExt;
use url::Url;

use commands::AppState;

pub(crate) const MAIN_WINDOW_LABEL: &str = "main";
pub(crate) const PICKER_WINDOW_LABEL: &str = "picker";
const WINDOW_TITLE: &str = "LibreChat";
const PICKER_TITLE: &str = "LibreChat Servers";
const SHELL_PAGE: &str = "index.html";

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .menu(menu::build)
        .on_menu_event(menu::on_menu_event)
        .invoke_handler(tauri::generate_handler![
            commands::list_servers,
            commands::active_server,
            commands::add_server,
            commands::remove_server,
            commands::update_server,
            commands::set_active_server,
            commands::check_server,
            commands::open_picker,
        ])
        .setup(|app| {
            let config_dir = app.path().app_config_dir()?;
            let app_config = config::load(&config_dir);
            config::save(&config_dir, &app_config)?;
            app.manage(AppState::new(config_dir, app_config));
            open_main_window(app.handle())?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running LibreChat desktop shell");
}

/// Builds the main window on the bundled local shell page. The shell runs a
/// reachability pre-check for the active server and either forwards the webview
/// to the remote app or renders the connection-error screen — so a backend that
/// is down at launch surfaces our UI instead of the raw WKWebView failure.
fn open_main_window(app: &AppHandle) -> tauri::Result<()> {
    let nav_handle = app.clone();
    let new_window_handle = app.clone();
    let download_handle = app.clone();

    let window =
        WebviewWindowBuilder::new(app, MAIN_WINDOW_LABEL, WebviewUrl::App(SHELL_PAGE.into()))
            .title(WINDOW_TITLE)
            .inner_size(1200.0, 820.0)
            .min_inner_size(760.0, 560.0)
            .initialization_script(format!(
                "{}\n{}",
                desktop_marker_script(app),
                EXTERNAL_LINK_SCRIPT
            ))
            .on_navigation(move |url| route_navigation(&nav_handle, url))
            .on_new_window(move |url, _features| route_new_window(&new_window_handle, url))
            .on_download(move |_webview, event| handle_download(&download_handle, event))
            .on_page_load(watch_active_load)
            .build()?;

    if let Ok(shell_url) = window.url() {
        app.state::<AppState>().set_shell_url(shell_url);
    }
    Ok(())
}

/// Injected before every page's own scripts so an unmodified left-click on an
/// external link reaches the shell's navigation policy. WebKit gates the
/// `target="_blank"` / `window.open` new-window path behind its popup policy and
/// never invokes the UI delegate (our `on_new_window`) for a plain click, so
/// those links silently do nothing — only a modifier-click (⌘/ctrl), which uses
/// WebKit's explicit "open in new window" command, reaches the delegate. Routing
/// the plain click through a top-frame navigation instead makes it flow through
/// `on_navigation`, which sends external origins to the system browser. Modified
/// and non-primary clicks are left untouched so their native new-window path
/// still reaches `on_new_window` — opening the link exactly once either way.
const EXTERNAL_LINK_SCRIPT: &str = r#"(function () {
  if (window.__LIBRECHAT_EXTERNAL_LINKS__) {
    return;
  }
  window.__LIBRECHAT_EXTERNAL_LINKS__ = true;
  document.addEventListener(
    'click',
    function (event) {
      if (event.defaultPrevented || event.button !== 0) {
        return;
      }
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
        return;
      }
      var target = event.target;
      var anchor = target && target.closest ? target.closest('a[href]') : null;
      if (!anchor) {
        return;
      }
      var href = anchor.href;
      if (!/^https?:\/\//i.test(href) || anchor.origin === window.location.origin) {
        return;
      }
      event.preventDefault();
      window.location.href = href;
    },
    true,
  );
})();"#;

/// Injected before every page's own scripts (shell and remote alike) so the SPA's
/// `isDesktop()` detects the shell and reads the app version. Matches the client
/// contract exactly: `window.__LIBRECHAT_DESKTOP__ = { version }`.
fn desktop_marker_script(app: &AppHandle) -> String {
    let version = app.package_info().version.to_string();
    let version = serde_json::to_string(&version).unwrap_or_else(|_| "\"\"".to_string());
    format!("window.__LIBRECHAT_DESKTOP__ = {{ version: {version} }};")
}

/// WKWebView reports no failure callback for a dead origin, so the shell's
/// pre-check cannot cover a server that dies mid-session (a hard reload then
/// shows the native error page). When a load of the active origin starts, probe
/// the server; if it is unreachable, fall back to the shell's error screen.
fn watch_active_load(window: WebviewWindow, payload: PageLoadPayload<'_>) {
    if !matches!(payload.event(), PageLoadEvent::Started) {
        return;
    }
    let target = payload.url().clone();
    let app = window.app_handle().clone();
    if !nav::is_web_url(&target) || !is_active_origin(&app, &target) {
        return;
    }
    tauri::async_runtime::spawn(async move {
        if commands::is_reachable(target.as_str()).await {
            return;
        }
        show_connection_error(&app);
    });
}

/// Navigates the main window back to the bundled shell page, which renders the
/// connection-error screen for the active server.
fn show_connection_error(app: &AppHandle) {
    let Some(shell_url) = app.state::<AppState>().shell_url() else {
        return;
    };
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(window) = handle.get_webview_window(MAIN_WINDOW_LABEL) {
            let _ = window.navigate(shell_url);
        }
    });
}

/// Opens the shell-owned server picker, focusing it if already open. The picker
/// is a local-origin window (bundled static content) so it can drive the app's
/// server-config commands — the remote main window cannot.
pub(crate) fn open_picker(app: &AppHandle) -> tauri::Result<()> {
    if let Some(window) = app.get_webview_window(PICKER_WINDOW_LABEL) {
        window.show()?;
        window.set_focus()?;
        return Ok(());
    }
    WebviewWindowBuilder::new(
        app,
        PICKER_WINDOW_LABEL,
        WebviewUrl::App("picker.html".into()),
    )
    .title(PICKER_TITLE)
    .inner_size(520.0, 640.0)
    .min_inner_size(420.0, 480.0)
    .build()?;
    Ok(())
}

/// Keeps in-webview navigation on the shell's own pages and the active server's
/// origin; sends every other web URL to the system browser and cancels the
/// in-webview load.
fn route_navigation(app: &AppHandle, target: &Url) -> bool {
    if nav::is_local_asset(target) || is_active_origin(app, target) {
        return true;
    }
    open_externally(app, target);
    false
}

/// Popups (`target="_blank"`, `window.open`) never open a shell window: same-origin
/// popups redirect the main webview, everything else opens in the system browser.
fn route_new_window(app: &AppHandle, target: Url) -> NewWindowResponse<Wry> {
    if is_active_origin(app, &target) {
        if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
            let _ = window.navigate(target);
        }
        return NewWindowResponse::Deny;
    }
    open_externally(app, &target);
    NewWindowResponse::Deny
}

fn is_active_origin(app: &AppHandle, target: &Url) -> bool {
    match app.state::<AppState>().active_origin() {
        Some(origin) => nav::is_same_origin(&origin, target),
        None => false,
    }
}

fn open_externally(app: &AppHandle, target: &Url) {
    if nav::is_web_url(target) {
        let _ = app.opener().open_url(target.as_str(), None::<&str>);
    }
}

/// WKWebView silently no-ops downloads unless the shell picks a destination, and
/// the download delegate that asks for one runs synchronously on the main thread —
/// blocking it on a save dialog there deadlocks the app. So accept downloads
/// straight into the user's Downloads directory, then reveal the finished file in
/// Finder. Nothing in this path blocks the delegate.
fn handle_download(app: &AppHandle, event: DownloadEvent<'_>) -> bool {
    match event {
        DownloadEvent::Requested { url, destination } => {
            let Some(path) = download_destination(app, &url, destination) else {
                return false;
            };
            app.state::<AppState>().track_download(&url, path.clone());
            *destination = path;
            true
        }
        DownloadEvent::Finished { url, success, .. } => {
            finish_download(app, &url, success);
            true
        }
        _ => true,
    }
}

/// Resolves a collision-free path in the Downloads directory (home directory as a
/// last resort) for an accepted download.
fn download_destination(app: &AppHandle, url: &Url, suggested: &Path) -> Option<PathBuf> {
    let dir = app
        .path()
        .download_dir()
        .or_else(|_| app.path().home_dir())
        .ok()?;
    Some(unique_path(dir, &suggested_file_name(url, suggested)))
}

/// Reveals a completed download in Finder, or logs a failed one. Revealing must
/// run on the main thread (AppKit) and never blocks the caller.
fn finish_download(app: &AppHandle, url: &Url, success: bool) {
    let Some(path) = app.state::<AppState>().take_download(url) else {
        return;
    };
    if !success {
        eprintln!("LibreChat: download failed for {}", path.display());
        return;
    }
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let _ = handle.opener().reveal_item_in_dir(&path);
    });
}

/// Prefers the webview-suggested destination filename, falling back to the URL's
/// last path segment and finally a generic name.
fn suggested_file_name(url: &Url, suggested: &Path) -> String {
    suggested
        .file_name()
        .and_then(|name| name.to_str())
        .filter(|name| !name.is_empty())
        .map(str::to_string)
        .or_else(|| {
            url.path_segments()
                .and_then(|mut segments| segments.next_back())
                .filter(|segment| !segment.is_empty())
                .map(str::to_string)
        })
        .unwrap_or_else(|| "download".to_string())
}

/// Appends `" (n)"` before the extension until the path is free, mirroring how
/// browsers de-duplicate downloads.
fn unique_path(dir: PathBuf, file_name: &str) -> PathBuf {
    let candidate = dir.join(file_name);
    if !candidate.exists() {
        return candidate;
    }
    let name = Path::new(file_name);
    let stem = name.file_stem().and_then(|stem| stem.to_str()).unwrap_or(file_name);
    let ext = name.extension().and_then(|ext| ext.to_str());
    let mut counter = 1;
    loop {
        let next = match ext {
            Some(ext) => format!("{stem} ({counter}).{ext}"),
            None => format!("{stem} ({counter})"),
        };
        let candidate = dir.join(next);
        if !candidate.exists() {
            return candidate;
        }
        counter += 1;
    }
}

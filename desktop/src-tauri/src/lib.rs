mod commands;
mod config;
mod menu;
mod nav;

use tauri::webview::{DownloadEvent, NewWindowResponse, PageLoadEvent, PageLoadPayload};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder, Wry};
use tauri_plugin_dialog::DialogExt;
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
            .initialization_script(desktop_marker_script(app))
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

/// WKWebView silently no-ops downloads, so route them through a native save dialog.
fn handle_download(app: &AppHandle, event: DownloadEvent<'_>) -> bool {
    match event {
        DownloadEvent::Requested { url, destination } => {
            match prompt_download_destination(app, &url) {
                Some(path) => {
                    *destination = path;
                    true
                }
                None => false,
            }
        }
        _ => true,
    }
}

fn prompt_download_destination(app: &AppHandle, url: &Url) -> Option<std::path::PathBuf> {
    let suggested = suggested_file_name(url);
    app.dialog()
        .file()
        .set_file_name(&suggested)
        .blocking_save_file()
        .and_then(|path| path.into_path().ok())
}

fn suggested_file_name(url: &Url) -> String {
    url.path_segments()
        .and_then(|mut segments| segments.next_back())
        .filter(|segment| !segment.is_empty())
        .map(|segment| segment.to_string())
        .unwrap_or_else(|| "download".to_string())
}

mod commands;
mod config;
mod nav;

use tauri::webview::{DownloadEvent, NewWindowResponse};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder, Wry};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;
use url::Url;

use commands::AppState;

pub(crate) const MAIN_WINDOW_LABEL: &str = "main";
pub(crate) const PICKER_WINDOW_LABEL: &str = "picker";
const WINDOW_TITLE: &str = "LibreChat";
const PICKER_TITLE: &str = "LibreChat Servers";

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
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
            let active_url = Url::parse(&app_config.active_url())
                .expect("active server url is validated on config load");
            app.manage(AppState::new(config_dir, app_config));
            open_main_window(app.handle(), active_url.clone())?;
            open_picker_when_unreachable(app.handle(), active_url);
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running LibreChat desktop shell");
}

fn open_main_window(app: &AppHandle, url: Url) -> tauri::Result<()> {
    let nav_handle = app.clone();
    let new_window_handle = app.clone();
    let download_handle = app.clone();

    WebviewWindowBuilder::new(app, MAIN_WINDOW_LABEL, WebviewUrl::External(url))
        .title(WINDOW_TITLE)
        .inner_size(1200.0, 820.0)
        .min_inner_size(760.0, 560.0)
        .on_navigation(move |url| route_navigation(&nav_handle, url))
        .on_new_window(move |url, _features| route_new_window(&new_window_handle, url))
        .on_download(move |_webview, event| handle_download(&download_handle, event))
        .build()?;
    Ok(())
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

/// Surfaces the picker on launch when the active server does not answer, so the
/// user always has a path to switch or fix servers even though the main window
/// (remote content) cannot open it itself.
fn open_picker_when_unreachable(app: &AppHandle, active_url: Url) {
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        if commands::is_reachable(active_url.as_str()).await {
            return;
        }
        let picker_handle = handle.clone();
        let _ = handle.run_on_main_thread(move || {
            let _ = open_picker(&picker_handle);
        });
    });
}

/// Keeps in-webview navigation on the active server's origin; sends every other
/// web URL to the system browser and cancels the in-webview load.
fn route_navigation(app: &AppHandle, target: &Url) -> bool {
    if is_active_origin(app, target) {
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

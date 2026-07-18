mod config;
mod nav;

use tauri::webview::DownloadEvent;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;
use url::Url;

const MAIN_WINDOW_LABEL: &str = "main";
const WINDOW_TITLE: &str = "LibreChat";

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let config_dir = app.path().app_config_dir()?;
            let app_config = config::load(&config_dir);
            config::save(&config_dir, &app_config)?;
            open_active_server(app.handle(), &app_config.active_url())?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running LibreChat desktop shell");
}

fn open_active_server(app: &AppHandle, server_url: &str) -> tauri::Result<()> {
    let active = Url::parse(server_url).expect("active server url is validated on config load");
    let origin = active.clone();
    let nav_handle = app.clone();
    let download_handle = app.clone();

    WebviewWindowBuilder::new(app, MAIN_WINDOW_LABEL, WebviewUrl::External(active.clone()))
        .title(WINDOW_TITLE)
        .inner_size(1200.0, 820.0)
        .min_inner_size(760.0, 560.0)
        .on_navigation(move |url| route_navigation(&nav_handle, &origin, url))
        .on_download(move |_webview, event| handle_download(&download_handle, event))
        .build()?;
    Ok(())
}

fn route_navigation(app: &AppHandle, origin: &Url, target: &Url) -> bool {
    if nav::is_same_origin(origin, target) {
        return true;
    }
    if nav::is_web_url(target) {
        let _ = app.opener().open_url(target.as_str(), None::<&str>);
    }
    false
}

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
        .and_then(|segments| segments.last())
        .filter(|segment| !segment.is_empty())
        .map(|segment| segment.to_string())
        .unwrap_or_else(|| "download".to_string())
}

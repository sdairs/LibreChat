use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, Manager, State};
use url::Url;

use crate::config::{self, AppConfig, Server};
use crate::{MAIN_WINDOW_LABEL, PICKER_WINDOW_LABEL};

const HEALTH_PATH: &str = "/readyz";
const PROBE_TIMEOUT: Duration = Duration::from_secs(4);

/// Runtime configuration state shared across commands and the navigation
/// closures. The persisted config file is the source of truth; this holds the
/// in-memory copy plus the directory it is written back to.
pub struct AppState {
    config: Mutex<AppConfig>,
    config_dir: PathBuf,
    shell_url: OnceLock<Url>,
    pending_downloads: Mutex<Vec<(String, PathBuf)>>,
}

impl AppState {
    pub fn new(config_dir: PathBuf, config: AppConfig) -> Self {
        Self {
            config: Mutex::new(config),
            config_dir,
            shell_url: OnceLock::new(),
            pending_downloads: Mutex::new(Vec::new()),
        }
    }

    pub fn active_origin(&self) -> Option<Url> {
        Url::parse(&self.config.lock().unwrap().active_url()).ok()
    }

    /// The resolved URL of the bundled shell page (connecting/error screen),
    /// captured once the main window is built. Reloading it re-runs the
    /// reachability pre-check for the active server.
    pub fn set_shell_url(&self, url: Url) {
        let _ = self.shell_url.set(url);
    }

    pub fn shell_url(&self) -> Option<Url> {
        self.shell_url.get().cloned()
    }

    /// Records the destination chosen for an accepted download so the finish
    /// handler can reveal it — macOS omits the path from the finish callback.
    pub fn track_download(&self, url: &Url, path: PathBuf) {
        self.pending_downloads
            .lock()
            .unwrap()
            .push((url.to_string(), path));
    }

    /// Reclaims the destination recorded for a download by its request URL,
    /// oldest first when several share a URL.
    pub fn take_download(&self, url: &Url) -> Option<PathBuf> {
        let mut pending = self.pending_downloads.lock().unwrap();
        let key = url.as_str();
        let index = pending.iter().position(|(tracked, _)| tracked == key)?;
        Some(pending.remove(index).1)
    }

    fn persist(&self, config: &AppConfig) -> Result<(), String> {
        config::save(&self.config_dir, config).map_err(|err| err.to_string())
    }
}

#[tauri::command]
pub fn list_servers(state: State<'_, AppState>) -> Vec<Server> {
    state.config.lock().unwrap().servers.clone()
}

#[tauri::command]
pub fn active_server(state: State<'_, AppState>) -> Server {
    state.config.lock().unwrap().active_server().clone()
}

#[tauri::command]
pub fn add_server(
    state: State<'_, AppState>,
    name: String,
    url: String,
) -> Result<Vec<Server>, String> {
    let mut config = state.config.lock().unwrap();
    config
        .add_server(&name, &url)
        .map_err(|err| err.to_string())?;
    state.persist(&config)?;
    Ok(config.servers.clone())
}

#[tauri::command]
pub fn remove_server(state: State<'_, AppState>, name: String) -> Result<Vec<Server>, String> {
    let mut config = state.config.lock().unwrap();
    config.remove_server(&name).map_err(|err| err.to_string())?;
    state.persist(&config)?;
    Ok(config.servers.clone())
}

#[tauri::command]
pub fn update_server(
    state: State<'_, AppState>,
    current: String,
    name: String,
    url: String,
) -> Result<Vec<Server>, String> {
    let mut config = state.config.lock().unwrap();
    config
        .update_server(&current, &name, &url)
        .map_err(|err| err.to_string())?;
    state.persist(&config)?;
    Ok(config.servers.clone())
}

#[tauri::command]
pub fn set_active_server(
    app: AppHandle,
    state: State<'_, AppState>,
    name: String,
) -> Result<Server, String> {
    let active = {
        let mut config = state.config.lock().unwrap();
        config.set_active(&name).map_err(|err| err.to_string())?;
        state.persist(&config)?;
        config.active_server().clone()
    };
    let remote = Url::parse(&active.url).map_err(|err| err.to_string())?;
    let target = state.shell_url().unwrap_or(remote);
    if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        window.navigate(target).map_err(|err| err.to_string())?;
        let _ = window.set_focus();
    }
    if let Some(picker) = app.get_webview_window(PICKER_WINDOW_LABEL) {
        let _ = picker.close();
    }
    Ok(active)
}

/// Reachability of a server's unauthenticated readiness endpoint. `reachable`
/// means the origin answered at all; `ready` means it returned 200 (the backend
/// answers 503 on `/readyz` until fully booted).
#[derive(Debug, Serialize)]
pub struct Reachability {
    reachable: bool,
    ready: bool,
    status: Option<u16>,
    detail: Option<String>,
}

#[tauri::command]
pub async fn check_server(url: String) -> Reachability {
    match probe(&url).await {
        Ok(status) => Reachability {
            reachable: true,
            ready: status == 200,
            status: Some(status),
            detail: None,
        },
        Err(detail) => Reachability {
            reachable: false,
            ready: false,
            status: None,
            detail: Some(detail),
        },
    }
}

#[tauri::command]
pub fn open_picker(app: AppHandle) -> Result<(), String> {
    crate::open_picker(&app).map_err(|err| err.to_string())
}

pub async fn is_reachable(raw: &str) -> bool {
    probe(raw).await.is_ok()
}

async fn probe(raw: &str) -> Result<u16, String> {
    let base = config::validate_server_url(raw).map_err(|err| err.to_string())?;
    let target = base.join(HEALTH_PATH).map_err(|err| err.to_string())?;
    let client = reqwest::Client::builder()
        .timeout(PROBE_TIMEOUT)
        .build()
        .map_err(|err| err.to_string())?;
    let response = client
        .get(target)
        .send()
        .await
        .map_err(|err| err.to_string())?;
    Ok(response.status().as_u16())
}

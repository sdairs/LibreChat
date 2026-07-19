use std::path::PathBuf;
use std::sync::Mutex;

use tauri::{AppHandle, Manager, State};
use url::Url;

use crate::config::{self, AppConfig, Server};
use crate::MAIN_WINDOW_LABEL;

/// Runtime configuration state shared across commands and the navigation
/// closures. The persisted config file is the source of truth; this holds the
/// in-memory copy plus the directory it is written back to.
pub struct AppState {
    config: Mutex<AppConfig>,
    config_dir: PathBuf,
}

impl AppState {
    pub fn new(config_dir: PathBuf, config: AppConfig) -> Self {
        Self {
            config: Mutex::new(config),
            config_dir,
        }
    }

    pub fn active_origin(&self) -> Option<Url> {
        Url::parse(&self.config.lock().unwrap().active_url()).ok()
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
    let url = Url::parse(&active.url).map_err(|err| err.to_string())?;
    if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        window.navigate(url).map_err(|err| err.to_string())?;
    }
    Ok(active)
}

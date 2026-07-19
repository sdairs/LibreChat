use std::fmt;
use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use url::Url;

const CONFIG_FILE: &str = "servers.json";
const DEFAULT_SERVER_NAME: &str = "Local";
const DEFAULT_SERVER_URL: &str = "http://localhost:3080";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Server {
    pub name: String,
    pub url: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AppConfig {
    pub servers: Vec<Server>,
    pub active: String,
}

#[derive(Debug, PartialEq)]
pub enum ConfigError {
    EmptyName,
    InvalidUrl(String),
    InsecureRemote(String),
    UnsupportedScheme(String),
    DuplicateName(String),
    UnknownServer(String),
    Io(String),
    Serialize(String),
}

impl fmt::Display for ConfigError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ConfigError::EmptyName => write!(f, "server name must not be empty"),
            ConfigError::InvalidUrl(url) => write!(f, "invalid server url: {url}"),
            ConfigError::InsecureRemote(url) => {
                write!(f, "remote servers must use https: {url}")
            }
            ConfigError::UnsupportedScheme(url) => {
                write!(f, "unsupported url scheme: {url}")
            }
            ConfigError::DuplicateName(name) => write!(f, "server already exists: {name}"),
            ConfigError::UnknownServer(name) => write!(f, "unknown server: {name}"),
            ConfigError::Io(msg) => write!(f, "config io error: {msg}"),
            ConfigError::Serialize(msg) => write!(f, "config serialize error: {msg}"),
        }
    }
}

impl std::error::Error for ConfigError {}

fn is_localhost_host(host: Option<&str>) -> bool {
    match host {
        Some(host) => {
            host == "localhost"
                || host == "127.0.0.1"
                || host == "::1"
                || host == "[::1]"
                || host.ends_with(".localhost")
        }
        None => false,
    }
}

/// Validates a server URL against the shell's transport policy: remote origins
/// must be `https://`; plain `http://` is only allowed for loopback hosts.
pub fn validate_server_url(raw: &str) -> Result<Url, ConfigError> {
    let url = Url::parse(raw).map_err(|_| ConfigError::InvalidUrl(raw.to_string()))?;
    match url.scheme() {
        "https" => Ok(url),
        "http" => {
            if is_localhost_host(url.host_str()) {
                Ok(url)
            } else {
                Err(ConfigError::InsecureRemote(raw.to_string()))
            }
        }
        _ => Err(ConfigError::UnsupportedScheme(raw.to_string())),
    }
}

fn validate_server(server: &Server) -> Result<(), ConfigError> {
    if server.name.trim().is_empty() {
        return Err(ConfigError::EmptyName);
    }
    validate_server_url(&server.url)?;
    Ok(())
}

fn default_server() -> Server {
    Server {
        name: DEFAULT_SERVER_NAME.to_string(),
        url: DEFAULT_SERVER_URL.to_string(),
    }
}

pub fn default_config() -> AppConfig {
    AppConfig {
        servers: vec![default_server()],
        active: DEFAULT_SERVER_NAME.to_string(),
    }
}

fn sanitize(mut config: AppConfig) -> AppConfig {
    config
        .servers
        .retain(|server| validate_server(server).is_ok());
    if config.servers.is_empty() {
        return default_config();
    }
    let active_exists = config
        .servers
        .iter()
        .any(|server| server.name == config.active);
    if !active_exists {
        config.active = config.servers[0].name.clone();
    }
    config
}

fn config_path(dir: &Path) -> PathBuf {
    dir.join(CONFIG_FILE)
}

/// Reads the persisted config, falling back to a seeded default when the file is
/// missing or malformed. Always returns a config with at least one valid server.
pub fn load(dir: &Path) -> AppConfig {
    fs::read_to_string(config_path(dir))
        .ok()
        .and_then(|raw| serde_json::from_str::<AppConfig>(&raw).ok())
        .map(sanitize)
        .unwrap_or_else(default_config)
}

pub fn save(dir: &Path, config: &AppConfig) -> Result<(), ConfigError> {
    fs::create_dir_all(dir).map_err(|err| ConfigError::Io(err.to_string()))?;
    let json = serde_json::to_string_pretty(config)
        .map_err(|err| ConfigError::Serialize(err.to_string()))?;
    fs::write(config_path(dir), json).map_err(|err| ConfigError::Io(err.to_string()))
}

impl AppConfig {
    pub fn active_server(&self) -> &Server {
        self.servers
            .iter()
            .find(|server| server.name == self.active)
            .unwrap_or(&self.servers[0])
    }

    pub fn active_url(&self) -> String {
        self.active_server().url.clone()
    }

    pub fn add_server(&mut self, name: &str, url: &str) -> Result<(), ConfigError> {
        let server = Server {
            name: name.to_string(),
            url: url.to_string(),
        };
        validate_server(&server)?;
        let exists = self
            .servers
            .iter()
            .any(|existing| existing.name == server.name);
        if exists {
            return Err(ConfigError::DuplicateName(server.name));
        }
        self.servers.push(server);
        Ok(())
    }

    pub fn set_active(&mut self, name: &str) -> Result<(), ConfigError> {
        let exists = self.servers.iter().any(|server| server.name == name);
        if !exists {
            return Err(ConfigError::UnknownServer(name.to_string()));
        }
        self.active = name.to_string();
        Ok(())
    }

    pub fn update_server(
        &mut self,
        current: &str,
        new_name: &str,
        new_url: &str,
    ) -> Result<(), ConfigError> {
        let index = self
            .servers
            .iter()
            .position(|server| server.name == current)
            .ok_or_else(|| ConfigError::UnknownServer(current.to_string()))?;
        let candidate = Server {
            name: new_name.to_string(),
            url: new_url.to_string(),
        };
        validate_server(&candidate)?;
        let duplicate = self
            .servers
            .iter()
            .enumerate()
            .any(|(i, server)| i != index && server.name == candidate.name);
        if duplicate {
            return Err(ConfigError::DuplicateName(candidate.name));
        }
        if self.active == self.servers[index].name {
            self.active = candidate.name.clone();
        }
        self.servers[index] = candidate;
        Ok(())
    }

    pub fn remove_server(&mut self, name: &str) -> Result<(), ConfigError> {
        let exists = self.servers.iter().any(|server| server.name == name);
        if !exists {
            return Err(ConfigError::UnknownServer(name.to_string()));
        }
        self.servers.retain(|server| server.name != name);
        if self.servers.is_empty() {
            *self = default_config();
            return Ok(());
        }
        if self.active == name {
            self.active = self.servers[0].name.clone();
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    static COUNTER: AtomicU32 = AtomicU32::new(0);

    fn temp_dir() -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let unique = COUNTER.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir().join(format!("librechat-desktop-test-{nanos}-{unique}"))
    }

    #[test]
    fn accepts_https_and_localhost_http() {
        assert!(validate_server_url("https://chat.example.com").is_ok());
        assert!(validate_server_url("http://localhost:3080").is_ok());
        assert!(validate_server_url("http://127.0.0.1:3080").is_ok());
        assert!(validate_server_url("http://api.localhost").is_ok());
    }

    #[test]
    fn rejects_plain_http_remote() {
        assert_eq!(
            validate_server_url("http://chat.example.com"),
            Err(ConfigError::InsecureRemote(
                "http://chat.example.com".to_string()
            ))
        );
    }

    #[test]
    fn rejects_unsupported_scheme_and_garbage() {
        assert!(matches!(
            validate_server_url("ftp://example.com"),
            Err(ConfigError::UnsupportedScheme(_))
        ));
        assert!(matches!(
            validate_server_url("not a url"),
            Err(ConfigError::InvalidUrl(_))
        ));
    }

    #[test]
    fn default_config_has_active_local_server() {
        let config = default_config();
        assert_eq!(config.active_url(), DEFAULT_SERVER_URL);
        assert_eq!(config.active_server().name, DEFAULT_SERVER_NAME);
    }

    #[test]
    fn add_server_validates_and_blocks_duplicates() {
        let mut config = default_config();
        config
            .add_server("Prod", "https://chat.example.com")
            .unwrap();
        assert_eq!(config.servers.len(), 2);

        assert_eq!(
            config.add_server("Prod", "https://other.example.com"),
            Err(ConfigError::DuplicateName("Prod".to_string()))
        );
        assert!(matches!(
            config.add_server("Bad", "http://chat.example.com"),
            Err(ConfigError::InsecureRemote(_))
        ));
    }

    #[test]
    fn set_active_switches_and_rejects_unknown() {
        let mut config = default_config();
        config
            .add_server("Prod", "https://chat.example.com")
            .unwrap();
        config.set_active("Prod").unwrap();
        assert_eq!(config.active_url(), "https://chat.example.com");

        assert_eq!(
            config.set_active("Missing"),
            Err(ConfigError::UnknownServer("Missing".to_string()))
        );
    }

    #[test]
    fn update_server_edits_in_place_and_repairs_active() {
        let mut config = default_config();
        config
            .add_server("Prod", "https://chat.example.com")
            .unwrap();
        config.set_active("Prod").unwrap();

        config
            .update_server("Prod", "Production", "https://prod.example.com")
            .unwrap();
        assert_eq!(config.servers[1].name, "Production");
        assert_eq!(config.servers[1].url, "https://prod.example.com");
        assert_eq!(config.active, "Production");
    }

    #[test]
    fn update_server_validates_dedupes_and_checks_existence() {
        let mut config = default_config();
        config
            .add_server("Prod", "https://chat.example.com")
            .unwrap();

        assert!(matches!(
            config.update_server("Prod", "Prod", "http://chat.example.com"),
            Err(ConfigError::InsecureRemote(_))
        ));
        assert_eq!(
            config.update_server("Prod", DEFAULT_SERVER_NAME, "https://chat.example.com"),
            Err(ConfigError::DuplicateName(DEFAULT_SERVER_NAME.to_string()))
        );
        assert_eq!(
            config.update_server("Missing", "X", "https://x.example.com"),
            Err(ConfigError::UnknownServer("Missing".to_string()))
        );

        config
            .update_server("Prod", "Prod", "https://renamed.example.com")
            .unwrap();
        assert_eq!(config.servers[1].url, "https://renamed.example.com");
    }

    #[test]
    fn remove_server_repairs_active_and_reseeds_when_empty() {
        let mut config = default_config();
        config
            .add_server("Prod", "https://chat.example.com")
            .unwrap();
        config.set_active("Prod").unwrap();

        config.remove_server("Prod").unwrap();
        assert_eq!(config.servers.len(), 1);
        assert_eq!(config.active, DEFAULT_SERVER_NAME);

        config.remove_server(DEFAULT_SERVER_NAME).unwrap();
        assert_eq!(config, default_config());

        assert_eq!(
            config.remove_server("Missing"),
            Err(ConfigError::UnknownServer("Missing".to_string()))
        );
    }

    #[test]
    fn load_seeds_default_when_missing() {
        let dir = temp_dir();
        let config = load(&dir);
        assert_eq!(config, default_config());
    }

    #[test]
    fn save_then_load_round_trips() {
        let dir = temp_dir();
        let mut config = default_config();
        config
            .add_server("Prod", "https://chat.example.com")
            .unwrap();
        config.set_active("Prod").unwrap();
        save(&dir, &config).unwrap();

        let loaded = load(&dir);
        assert_eq!(loaded, config);
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn load_drops_invalid_servers_and_repairs_active() {
        let dir = temp_dir();
        fs::create_dir_all(&dir).unwrap();
        let raw = r#"{
            "servers": [
                { "name": "Bad", "url": "http://chat.example.com" },
                { "name": "Prod", "url": "https://chat.example.com" }
            ],
            "active": "Bad"
        }"#;
        fs::write(config_path(&dir), raw).unwrap();

        let config = load(&dir);
        assert_eq!(config.servers.len(), 1);
        assert_eq!(config.active, "Prod");
        fs::remove_dir_all(&dir).ok();
    }
}

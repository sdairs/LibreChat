use url::Url;

/// Origin comparison (scheme + host + effective port). Navigations that stay on
/// the active server's origin load in the webview; everything else is external.
pub fn is_same_origin(active: &Url, target: &Url) -> bool {
    active.scheme() == target.scheme()
        && active.host_str() == target.host_str()
        && active.port_or_known_default() == target.port_or_known_default()
}

pub fn is_web_url(target: &Url) -> bool {
    matches!(target.scheme(), "http" | "https")
}

/// The shell's own bundled pages load over Tauri's macOS asset protocol
/// (`tauri://localhost`). Navigations to that origin must always stay in the
/// webview — they are the connecting/error shell, never external links.
pub fn is_local_asset(target: &Url) -> bool {
    target.scheme() == "tauri"
}

#[cfg(test)]
mod tests {
    use super::*;

    fn url(raw: &str) -> Url {
        Url::parse(raw).unwrap()
    }

    #[test]
    fn same_origin_matches_scheme_host_and_port() {
        let active = url("https://chat.example.com");
        assert!(is_same_origin(
            &active,
            &url("https://chat.example.com/c/1")
        ));
        assert!(!is_same_origin(&active, &url("https://other.example.com")));
        assert!(!is_same_origin(&active, &url("http://chat.example.com")));
    }

    #[test]
    fn web_urls_are_http_and_https_only() {
        assert!(is_web_url(&url("http://localhost:3080")));
        assert!(is_web_url(&url("https://chat.example.com")));
        assert!(!is_web_url(&url("mailto:team@example.com")));
        assert!(!is_web_url(&url("tauri://localhost/index.html")));
    }

    #[test]
    fn local_asset_matches_tauri_scheme_only() {
        assert!(is_local_asset(&url("tauri://localhost/index.html")));
        assert!(!is_local_asset(&url("https://chat.example.com")));
        assert!(!is_local_asset(&url("http://localhost:3080")));
    }
}

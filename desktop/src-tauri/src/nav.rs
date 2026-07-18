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

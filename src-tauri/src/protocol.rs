use std::borrow::Cow;
use std::collections::VecDeque;
use std::sync::Mutex;

use tauri::{AppHandle, Emitter, Manager};
use url::Url;

#[derive(Default)]
pub struct PendingProtocolUrls(Mutex<PendingProtocolBatch>);

#[derive(Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingProtocolBatch {
    urls: VecDeque<String>,
    errors: VecDeque<String>,
}

impl PendingProtocolUrls {
    pub fn from_arguments(arguments: impl IntoIterator<Item = String>) -> Self {
        let pending = Self::default();
        for argument in arguments {
            if is_protocol_url(&argument) {
                if let Err(error) = pending.push(&argument) {
                    eprintln!("Rejected protocol URL: {error}");
                }
            }
        }
        pending
    }

    fn push(&self, protocol_url: &str) -> Result<(), String> {
        if is_open_command(protocol_url) {
            return Ok(());
        }

        let extracted = extract_embedded_url(protocol_url);
        let mut pending = self
            .0
            .lock()
            .map_err(|error| format!("Could not queue protocol URL: {error}"))?;
        match extracted {
            Ok(url) => {
                pending.urls.push_back(url);
                Ok(())
            }
            Err(error) => {
                pending.errors.push_back(error.clone());
                Err(error)
            }
        }
    }

    fn take_all(&self) -> Result<PendingProtocolBatch, String> {
        let mut pending = self
            .0
            .lock()
            .map_err(|error| format!("Could not read queued protocol URLs: {error}"))?;
        Ok(PendingProtocolBatch {
            urls: pending.urls.drain(..).collect(),
            errors: pending.errors.drain(..).collect(),
        })
    }
}

pub fn accept_single_instance_arguments(app: &AppHandle, arguments: Vec<String>) {
    let Some(pending) = app.try_state::<PendingProtocolUrls>() else {
        eprintln!("Could not queue protocol URL: application queue is unavailable");
        return;
    };

    let mut queued = false;
    for argument in arguments {
        if is_protocol_url(&argument) {
            queued = true;
            match pending.push(&argument) {
                Ok(()) => {}
                Err(error) => eprintln!("Rejected protocol URL: {error}"),
            }
        }
    }

    if queued {
        if let Some(window) = app.get_webview_window("main") {
            if let Err(error) = window.emit("viddl-url-queued", ()) {
                eprintln!("Could not notify the frontend about a protocol URL: {error}");
            }
        }
    }
}

fn is_protocol_url(value: &str) -> bool {
    value
        .get(..8)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("viddl://"))
        || value
            .get(..7)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case("magnet:"))
}

fn is_open_command(value: &str) -> bool {
    let Ok(url) = Url::parse(value) else {
        return false;
    };
    url.scheme().eq_ignore_ascii_case("viddl")
        && url
            .host_str()
            .is_some_and(|host| host.eq_ignore_ascii_case("open"))
        && matches!(url.path(), "" | "/")
        && url.query().is_none()
        && url.fragment().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none()
}

#[tauri::command]
pub fn take_pending_protocol_urls(
    pending: tauri::State<'_, PendingProtocolUrls>,
) -> Result<PendingProtocolBatch, String> {
    pending.take_all()
}

fn extract_embedded_url(protocol_url: &str) -> Result<String, String> {
    if protocol_url
        .get(..7)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("magnet:"))
    {
        if protocol_url
            .chars()
            .any(|character| character.is_ascii_whitespace() || character.is_ascii_control())
        {
            return Err("The magnet link contains whitespace or control characters".into());
        }
        let parsed =
            Url::parse(protocol_url).map_err(|error| format!("Invalid magnet link: {error}"))?;
        if !parsed.scheme().eq_ignore_ascii_case("magnet")
            || !parsed.query_pairs().any(|(key, value)| {
                key == "xt"
                    && !value.is_empty()
                    && !value
                        .chars()
                        .any(|character| character.is_whitespace() || character.is_control())
            })
        {
            return Err("The magnet link must include a valid xt parameter".into());
        }
        return Ok(protocol_url.to_string());
    }

    let raw_embedded_url = protocol_url
        .get(8..)
        .filter(|_| {
            protocol_url
                .get(..8)
                .is_some_and(|prefix| prefix.eq_ignore_ascii_case("viddl://"))
        })
        .ok_or_else(|| "URL must start with viddl://".to_string())?;
    let normalized_url = normalize_windows_embedded_scheme(raw_embedded_url);
    let embedded_url = normalized_url.as_ref();
    if embedded_url.is_empty() {
        return Err("The embedded URL is empty".into());
    }
    if embedded_url
        .chars()
        .any(|character| character.is_ascii_whitespace() || character.is_ascii_control())
    {
        return Err("The embedded URL contains whitespace or control characters".into());
    }

    let Some((scheme, remainder)) = embedded_url.split_once("://") else {
        return Err("Only absolute HTTP and HTTPS URLs are supported".into());
    };
    if !scheme.eq_ignore_ascii_case("http") && !scheme.eq_ignore_ascii_case("https") {
        return Err("Only absolute HTTP and HTTPS URLs are supported".into());
    }
    let authority = remainder.split(['/', '?', '#']).next().unwrap_or_default();
    if authority.is_empty() || authority.starts_with('\\') {
        return Err("The embedded URL must include a host".into());
    }

    let parsed =
        Url::parse(embedded_url).map_err(|error| format!("Invalid embedded URL: {error}"))?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return Err("Only absolute HTTP and HTTPS URLs are supported".into());
    }

    Ok(embedded_url.to_string())
}

fn normalize_windows_embedded_scheme(embedded_url: &str) -> Cow<'_, str> {
    for scheme in ["https", "http"] {
        let prefix_length = scheme.len() + 2;
        if embedded_url.len() >= prefix_length
            && embedded_url
                .get(..scheme.len())
                .is_some_and(|prefix| prefix.eq_ignore_ascii_case(scheme))
            && embedded_url[scheme.len()..].starts_with("//")
        {
            return Cow::Owned(format!(
                "{}://{}",
                &embedded_url[..scheme.len()],
                &embedded_url[prefix_length..]
            ));
        }
    }
    Cow::Borrowed(embedded_url)
}

#[cfg(test)]
mod tests {
    use super::{extract_embedded_url, PendingProtocolUrls};

    #[test]
    fn open_protocol_activates_without_queueing_a_url_or_error() {
        for argument in ["viddl://open", "viddl://open/", "VIDDL://OPEN/"] {
            let pending = PendingProtocolUrls::from_arguments([argument.to_string()]);
            let batch = pending.take_all().unwrap();
            assert!(batch.urls.is_empty(), "queued {argument}");
            assert!(batch.errors.is_empty(), "reported an error for {argument}");
        }
    }

    #[test]
    fn extracts_youtube_urls_without_changing_them() {
        for url in [
            "viddl://https://youtube.com/watch?v=123",
            "viddl://https://youtu.be/123",
            "viddl://http://example.com/video?a=1&b=2",
        ] {
            assert_eq!(extract_embedded_url(url).unwrap(), &url[8..]);
        }
    }

    #[test]
    fn accepts_magnet_protocol_links_for_aria2() {
        let magnet = "magnet:?xt=urn:btih:0123456789012345678901234567890123456789&dn=Movie";
        let pending = PendingProtocolUrls::from_arguments([magnet.to_string()]);
        let batch = pending.take_all().unwrap();
        assert_eq!(batch.urls, [magnet]);
        assert!(batch.errors.is_empty());
        assert_eq!(extract_embedded_url(magnet).unwrap(), magnet);
        assert!(extract_embedded_url(
            "magnet:?xt=urn:btih:0123456789012345678901234567890123456789&dn=A%20Movie"
        )
        .is_ok());
    }

    #[test]
    fn restores_nested_scheme_colon_removed_by_windows_uri_normalization() {
        let url =
            "viddl://https//www.youtube.com/watch?v=tjq6TOm_S-g&list=RDtjq6TOm_S-g&start_radio=1";
        assert_eq!(
            extract_embedded_url(url).unwrap(),
            "https://www.youtube.com/watch?v=tjq6TOm_S-g&list=RDtjq6TOm_S-g&start_radio=1"
        );
    }

    #[test]
    fn preserves_query_parameters_encoding_and_fragments() {
        let url = "viddl://https://www.youtube.com/watch?v=WHCWy3kcUD0&list=PL%2Fone&index=4&feature=share#t=1m30s";
        assert_eq!(extract_embedded_url(url).unwrap(), &url[8..]);
    }

    #[test]
    fn accepts_playlists_and_other_http_hosts() {
        for url in [
            "viddl://https://www.youtube.com/playlist?list=PLAYLIST_ID",
            "viddl://https://example.com/video?first=a&second=b",
        ] {
            assert_eq!(extract_embedded_url(url).unwrap(), &url[8..]);
        }
    }

    #[test]
    fn rejects_empty_malformed_and_unsupported_urls() {
        for url in [
            "viddl://",
            "viddl://youtube.com/video",
            "viddl://javascript:alert(1)",
            "viddl://file:///C:/Users/video.mp4",
            "viddl://data:text/plain,video",
            "viddl://https:///missing-host",
            "viddl://https://example.com/has whitespace",
            "magnet:?dn=missing-info-hash",
            "magnet:?xt=urn:btih:abc%20def",
        ] {
            assert!(extract_embedded_url(url).is_err(), "accepted {url}");
        }
    }
}

//! HTTP asset delivery, ETag revalidation, icon stamping, and CSP sandboxing.

use std::io::Read;
use std::path::Path;

use axum::body::Bytes;
use axum::extract::State;
use axum::http::{header, HeaderMap, HeaderValue, StatusCode, Uri};
use axum::response::{IntoResponse, Redirect, Response};
use rust_embed::RustEmbed;
use sha2::{Digest, Sha256};

use super::theme_pkg::{external_theme_dist, file_inside_exists, read_inside};
use crate::api::answer;
use crate::{App, Shared};

#[derive(RustEmbed)]
#[folder = "../web-admin/dist"]
#[cfg_attr(packed_assets, exclude = "assets/*")]
struct AdminBundle;

#[derive(RustEmbed)]
#[folder = "../web-theme/dist"]
#[cfg_attr(packed_assets, exclude = "assets/*")]
struct ThemeBundle;

#[allow(dead_code)]
enum Body {
    Plain(&'static [u8]),
    Packed {
        br: &'static [u8],
        gzip: &'static [u8],
    },
}

mod packed {
    use super::Body;
    include!(concat!(env!("OUT_DIR"), "/packed.rs"));
}

const SANDBOX_SHIM: &str = concat!(
    "<script>(function(){",
    "function m(){var s=Object.create(null);return{",
    "getItem:function(k){return Object.prototype.hasOwnProperty.call(s,k)?s[k]:null},",
    "setItem:function(k,v){s[String(k)]=String(v)},",
    "removeItem:function(k){delete s[k]},",
    "clear:function(){s=Object.create(null)},",
    "key:function(i){var a=Object.keys(s);return i>=0&&i<a.length?a[i]:null},",
    "get length(){return Object.keys(s).length}};}",
    "[\"localStorage\",\"sessionStorage\"].forEach(function(n){",
    "try{var x=window[n];x.getItem(\"_\")}catch(_){",
    "try{Object.defineProperty(window,n,{value:m(),configurable:true})}catch(_){}}});",
    "[\"pushState\",\"replaceState\"].forEach(function(k){",
    "var f=history[k];if(typeof f===\"function\")history[k]=function(a,b,u){",
    "try{return f.apply(this,arguments)}catch(_){",
    "if(u!=null){var h=String(u);if(h.charAt(0)===\"#\")try{location.hash=h}catch(_){}}}}});",
    "})();</script>",
);

const CSP_SANDBOX_DOC: &str = "sandbox allow-scripts allow-popups allow-forms; frame-ancestors 'none'";
const CSP_SANDBOX_SUB: &str = "sandbox; frame-ancestors 'none'";
const CSP_TRUSTED: &str = "frame-ancestors 'none'";
const CSP_ICON: &str = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

const FALLBACK_SW: &str = r#"self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('push', (e) => {
  let d = { title: 'RustProbe', body: '', url: '/' };
  try { if (e.data) Object.assign(d, e.data.json()); } catch (_) {}
  e.waitUntil(self.registration.showNotification(d.title || 'RustProbe', {
    body: d.body || '',
    icon: '/apple-touch-icon.png',
    badge: '/favicon.svg',
    data: { url: d.url || '/' }
  }));
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || '/';
  e.waitUntil(self.clients.openWindow(url));
});
"#;

const ICON_MAP: &[(&str, &str)] = &[
    ("favicon.svg", "favicon"),
    ("favicon.ico", "favicon"),
    ("admin/favicon.svg", "favicon"),
    ("apple-touch-icon.png", "touch_icon"),
    ("apple-touch-icon-precomposed.png", "touch_icon"),
    ("admin/apple-touch-icon.png", "touch_icon"),
];

const STAMP_TARGETS: [&str; 4] = [
    "favicon.svg",
    "admin/favicon.svg",
    "apple-touch-icon.png",
    "admin/apple-touch-icon.png",
];

const MAX_ICON_BYTES: usize = 20 * 1024;
type HtmlRewriter<'a> = &'a dyn Fn(Vec<u8>) -> Vec<u8>;

pub async fn serve(State(app): State<Shared>, headers: HeaderMap, uri: Uri) -> Response {
    let etag = headers.get(header::IF_NONE_MATCH).and_then(|v| v.to_str().ok());
    let rel = uri.path().trim_start_matches('/');
    route_request(&app, rel, uri.query(), etag, &headers, &|doc| stamp_icons(&app, doc))
}

pub fn site_icon(raw: &str) -> Result<(&'static str, Vec<u8>), &'static str> {
    use base64::Engine;
    const BAD_FORMAT: &str = "站点图标只支持 PNG、ICO、SVG、WebP、JPEG、GIF";

    let b64 = raw
        .strip_prefix("data:image/")
        .and_then(|s| s.split_once(";base64,"))
        .map(|(_, data)| data)
        .ok_or(BAD_FORMAT)?;
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(b64)
        .map_err(|_| BAD_FORMAT)?;
    if decoded.len() > MAX_ICON_BYTES {
        return Err("站点图标不能超过 20 KiB");
    }
    let mime = sniff_icon_mime(&decoded).ok_or(BAD_FORMAT)?;
    Ok((mime, decoded))
}

fn sniff_icon_mime(buf: &[u8]) -> Option<&'static str> {
    match buf {
        [0x89, b'P', b'N', b'G', ..] => Some("image/png"),
        [0, 0, 1, 0, ..] => Some("image/x-icon"),
        [0xff, 0xd8, 0xff, ..] => Some("image/jpeg"),
        [b'G', b'I', b'F', b'8', ..] => Some("image/gif"),
        [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', ..] => Some("image/webp"),
        _ if std::str::from_utf8(buf).is_ok_and(|s| s.contains("<svg")) => Some("image/svg+xml"),
        _ => None,
    }
}

fn extract_host_domain(headers: &HeaderMap) -> Option<String> {
    let raw = headers.get(header::HOST)?.to_str().ok()?.trim();
    if raw.is_empty() {
        return None;
    }
    let bare = if let Some(v6) = raw.strip_prefix('[') {
        v6.split_once(']')?.0
    } else {
        match raw.rsplit_once(':') {
            Some((h, _)) if !h.contains(':') => h,
            _ => raw,
        }
    };
    let norm = bare.trim().trim_end_matches('.').to_ascii_lowercase();
    (!norm.is_empty()).then_some(norm)
}

fn insert_after_head_tag(html: Vec<u8>, snippet: &str, script_fallback: bool) -> Vec<u8> {
    let text = match String::from_utf8(html) {
        Ok(s) => s,
        Err(err) => return err.into_bytes(),
    };
    let lower = text.to_ascii_lowercase();
    let mut pos = 0;
    while let Some(found) = lower[pos..].find("<head") {
        let start = pos + found;
        let next = lower.as_bytes().get(start + 5).copied();
        if matches!(next, Some(b'>' | b' ' | b'\t' | b'\r' | b'\n')) {
            if let Some(end_off) = lower[start + 5..].find('>') {
                let idx = start + 5 + end_off + 1;
                let mut out = String::with_capacity(text.len() + snippet.len());
                out.push_str(&text[..idx]);
                out.push_str(snippet);
                out.push_str(&text[idx..]);
                return out.into_bytes();
            }
        }
        pos = start + 5;
    }
    if script_fallback {
        let Some(idx) = lower.find("<script") else {
            return text.into_bytes();
        };
        let mut out = String::with_capacity(text.len() + snippet.len());
        out.push_str(&text[..idx]);
        out.push_str(snippet);
        out.push_str(&text[idx..]);
        return out.into_bytes();
    }
    let mut out = String::with_capacity(snippet.len() + text.len());
    out.push_str(snippet);
    out.push_str(&text);
    out.into_bytes()
}

fn attach_status_slug(slug: &str, html: Vec<u8>) -> Vec<u8> {
    if !slug
        .bytes()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    {
        return html;
    }
    let tag = format!("<meta name=\"leeprobe-status-slug\" content=\"{slug}\">");
    insert_after_head_tag(html, &tag, false)
}

fn apply_trusted_headers(mut res: Response, cors: bool) -> Response {
    let hdrs = res.headers_mut();
    hdrs.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    hdrs.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    if !hdrs.contains_key(header::CONTENT_SECURITY_POLICY) {
        hdrs.insert(
            header::CONTENT_SECURITY_POLICY,
            HeaderValue::from_static(CSP_TRUSTED),
        );
    }
    if cors {
        hdrs.insert(
            header::ACCESS_CONTROL_ALLOW_ORIGIN,
            HeaderValue::from_static("*"),
        );
    }
    res
}

fn apply_sandbox_headers(mut res: Response, is_doc: bool) -> Response {
    let hdrs = res.headers_mut();
    hdrs.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    hdrs.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    hdrs.insert(
        header::ACCESS_CONTROL_ALLOW_ORIGIN,
        HeaderValue::from_static("*"),
    );
    hdrs.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(if is_doc { CSP_SANDBOX_DOC } else { CSP_SANDBOX_SUB }),
    );
    res
}

fn render_manifest(app: &App) -> Response {
    let title = app
        .db
        .get("site_name")
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "RustProbe".into());
    let doc = serde_json::json!({
        "name": title,
        "short_name": title,
        "start_url": "/",
        "display": "standalone",
        "background_color": "#090d16",
        "theme_color": "#090d16",
        "icons": [
            { "src": "/apple-touch-icon.png", "sizes": "180x180", "type": "image/png" },
            { "src": "/favicon.svg", "sizes": "any", "type": "image/svg+xml" }
        ]
    });
    let res = (
        [
            (header::CONTENT_TYPE, "application/manifest+json; charset=utf-8"),
            (header::CACHE_CONTROL, "no-cache"),
        ],
        doc.to_string(),
    )
        .into_response();
    apply_trusted_headers(res, true)
}

fn render_service_worker() -> Response {
    let script = ThemeBundle::get("sw.js")
        .map(|f| f.data.into_owned())
        .unwrap_or_else(|| FALLBACK_SW.as_bytes().to_vec());
    let res = (
        [
            (header::CONTENT_TYPE, "application/javascript; charset=utf-8"),
            (header::CACHE_CONTROL, "no-cache"),
            (header::HeaderName::from_static("service-worker-allowed"), "/"),
        ],
        script,
    )
        .into_response();
    apply_trusted_headers(res, true)
}

fn route_request(
    app: &App,
    path: &str,
    query: Option<&str>,
    if_none_match: Option<&str>,
    req_headers: &HeaderMap,
    rewrite: HtmlRewriter,
) -> Response {
    if path == "api" || path.starts_with("api/") {
        return answer(StatusCode::NOT_FOUND, format!("没有这个接口：/{path}"));
    }
    if path == "manifest.webmanifest" {
        return render_manifest(app);
    }
    if path == "sw.js" {
        return render_service_worker();
    }

    if query != Some("theme") {
        if let Some((_, setting_key)) = ICON_MAP.iter().find(|(p, _)| *p == path) {
            if let Some(Ok((mime, bytes))) = app
                .db
                .get(setting_key)
                .filter(|v| !v.is_empty())
                .as_deref()
                .map(site_icon)
            {
                return icon_response(path, mime, bytes, if_none_match);
            }
        }
    }

    if path == "admin" || path == "admin/" {
        let dest = match query {
            Some(q) => format!("/admin/nodes?{q}"),
            None => "/admin/nodes".to_owned(),
        };
        return apply_trusted_headers(Redirect::to(&dest).into_response(), false);
    }
    if let Some(sub) = path.strip_prefix("admin/") {
        let res = serve_embedded::<AdminBundle>(
            sub,
            "面板没有构建，在 web-admin/ 下运行 npm run build",
            if_none_match,
            packed::ADMIN,
            req_headers,
            rewrite,
        );
        return apply_trusted_headers(res, false);
    }

    if (path == "s" || path.starts_with("s/")) && !path.contains('.') {
        let res = serve_embedded::<ThemeBundle>(
            "index.html",
            "默认主题没有构建，在 web-theme/ 下运行 npm run build",
            if_none_match,
            packed::THEME,
            req_headers,
            rewrite,
        );
        return apply_trusted_headers(res, true);
    }

    if let Some(sp) = extract_host_domain(req_headers)
        .and_then(|h| app.db.status_page_by_domain(&h).ok().flatten())
    {
        let slug = sp.slug;
        let slug_writer = |html: Vec<u8>| attach_status_slug(&slug, rewrite(html));
        let res = serve_embedded::<ThemeBundle>(
            path,
            "默认主题没有构建，在 web-theme/ 下运行 npm run build",
            if_none_match,
            packed::THEME,
            req_headers,
            &slug_writer,
        );
        return apply_trusted_headers(res, true);
    }

    let selected = app.db.get("theme").unwrap_or_default();
    if let Some(dist_dir) = external_theme_dist(&app.themes, &selected) {
        if let Some(res) = serve_disk_theme(&dist_dir, path, if_none_match, req_headers, rewrite) {
            return res;
        }
    }

    let res = serve_embedded::<ThemeBundle>(
        path,
        "默认主题没有构建，在 web-theme/ 下运行 npm run build",
        if_none_match,
        packed::THEME,
        req_headers,
        rewrite,
    );
    apply_trusted_headers(res, true)
}

fn stamp_icons(app: &App, html: Vec<u8>) -> Vec<u8> {
    let mut doc = match String::from_utf8(html) {
        Ok(s) => s,
        Err(err) => return err.into_bytes(),
    };
    let empty_hdrs = HeaderMap::new();
    for target in STAMP_TARGETS {
        let needle = format!("\"/{target}\"");
        if !doc.contains(&needle) {
            continue;
        }
        let probe = route_request(app, target, None, None, &empty_hdrs, &|b| b);
        let Some(etag) = probe.headers().get(header::ETAG).and_then(|v| v.to_str().ok()) else {
            continue;
        };
        let short = etag.trim_matches('"');
        let ver = short.get(..8).unwrap_or(short);
        doc = doc.replace(&needle, &format!("\"/{target}?v={ver}\""));
    }
    doc.into_bytes()
}

fn icon_response(path: &str, mime: &'static str, data: Vec<u8>, known: Option<&str>) -> Response {
    let mut res = build_file_response(path, data, known);
    let hdrs = res.headers_mut();
    hdrs.insert(header::CONTENT_TYPE, HeaderValue::from_static(mime));
    hdrs.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    hdrs.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    hdrs.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("*"));
    hdrs.insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static(CSP_ICON));
    res
}

fn is_hashed_asset(path: &str) -> bool {
    path.starts_with("assets/")
}

fn is_html_doc(path: &str) -> bool {
    let lc = path.to_ascii_lowercase();
    lc == "index.html" || lc.ends_with(".html") || lc.ends_with(".htm")
}

fn serve_embedded<B: RustEmbed>(
    requested: &str,
    missing_msg: &str,
    known: Option<&str>,
    table: &[(&str, Body)],
    req_headers: &HeaderMap,
    rewrite: HtmlRewriter,
) -> Response {
    let path = if requested.is_empty() { "index.html" } else { requested };
    if let Some(res) = serve_precompressed(table, path, req_headers) {
        return res;
    }
    if let Some(file) = B::get(path) {
        let bytes = file.data.into_owned();
        let body = if path == "index.html" { rewrite(bytes) } else { bytes };
        return build_file_response(path, body, known);
    }
    if is_hashed_asset(path) {
        return answer(StatusCode::NOT_FOUND, format!("没有这个文件：/{path}"));
    }
    match B::get("index.html") {
        Some(idx) => build_file_response("index.html", rewrite(idx.data.into_owned()), known),
        None => answer(StatusCode::NOT_FOUND, missing_msg),
    }
}

fn serve_precompressed(
    table: &[(&str, Body)],
    path: &str,
    req_headers: &HeaderMap,
) -> Option<Response> {
    let idx = table.binary_search_by_key(&path, |&(k, _)| k).ok()?;
    let (payload, enc) = match table[idx].1 {
        Body::Plain(raw) => return Some(build_file_response(path, Bytes::from_static(raw), None)),
        Body::Packed { br, .. } if crate::api::accepts(req_headers, "br") => {
            (Bytes::from_static(br), Some("br"))
        }
        Body::Packed { gzip, .. } if crate::api::accepts(req_headers, "gzip") => {
            (Bytes::from_static(gzip), Some("gzip"))
        }
        Body::Packed { gzip, .. } => {
            let mut inflated = Vec::new();
            flate2::read::GzDecoder::new(gzip).read_to_end(&mut inflated).ok()?;
            (Bytes::from(inflated), None)
        }
    };
    let mut res = build_file_response(path, payload, None);
    let hdrs = res.headers_mut();
    if let Some(coding) = enc {
        hdrs.insert(header::CONTENT_ENCODING, HeaderValue::from_static(coding));
    }
    hdrs.insert(header::VARY, HeaderValue::from_static("accept-encoding"));
    Some(res)
}

fn serve_disk_theme(
    dist: &Path,
    requested: &str,
    known: Option<&str>,
    req_headers: &HeaderMap,
    rewrite: HtmlRewriter,
) -> Option<Response> {
    let path = if requested.is_empty() { "index.html" } else { requested };
    if is_hashed_asset(path) && !path.ends_with(".gz") {
        if !file_inside_exists(dist, path) {
            return None;
        }
        let gz_rel = format!("{path}.gz");
        if crate::api::accepts(req_headers, "gzip") {
            if let Some(gz_bytes) = read_inside(dist, &gz_rel) {
                let mut res = build_file_response(path, gz_bytes, None);
                res.headers_mut()
                    .insert(header::CONTENT_ENCODING, HeaderValue::from_static("gzip"));
                res.headers_mut()
                    .insert(header::VARY, HeaderValue::from_static("accept-encoding"));
                return Some(apply_sandbox_headers(res, false));
            }
        }
        let raw = read_inside(dist, path)?;
        let mut res = build_file_response(path, raw, known);
        if file_inside_exists(dist, &gz_rel) {
            res.headers_mut()
                .insert(header::VARY, HeaderValue::from_static("accept-encoding"));
        }
        return Some(apply_sandbox_headers(res, false));
    }

    if let Some(raw) = read_inside(dist, path) {
        let html = is_html_doc(path);
        let body = if path == "index.html" {
            insert_after_head_tag(rewrite(raw), SANDBOX_SHIM, true)
        } else if html {
            insert_after_head_tag(raw, SANDBOX_SHIM, true)
        } else {
            raw
        };
        return Some(apply_sandbox_headers(build_file_response(path, body, known), html));
    }

    if is_hashed_asset(path) || ICON_MAP.iter().any(|&(icon, _)| icon == path) {
        return None;
    }

    let index_bytes = read_inside(dist, "index.html")?;
    let body = insert_after_head_tag(rewrite(index_bytes), SANDBOX_SHIM, true);
    Some(apply_sandbox_headers(
        build_file_response("index.html", body, known),
        true,
    ))
}

fn build_file_response(path: &str, data: impl Into<Bytes>, known: Option<&str>) -> Response {
    let body: Bytes = data.into();
    let mime = mime_guess::from_path(path).first_or_octet_stream();
    if is_hashed_asset(path) {
        return (
            [
                (header::CONTENT_TYPE, mime.as_ref()),
                (header::CACHE_CONTROL, "public, max-age=31536000, immutable"),
            ],
            body,
        )
            .into_response();
    }
    let digest = hex::encode(Sha256::digest(&body));
    let etag = format!("\"{}\"", &digest[..32]);
    let hdrs = [
        (header::CONTENT_TYPE, mime.as_ref()),
        (header::CACHE_CONTROL, "no-cache"),
        (header::ETAG, etag.as_str()),
    ];
    if known == Some(etag.as_str()) {
        return (StatusCode::NOT_MODIFIED, hdrs).into_response();
    }
    (hdrs, body).into_response()
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::io::Write;

    use super::*;
    use crate::frontend::theme_pkg::{install, themes};

    fn run_sync<F: std::future::Future>(fut: F) -> F::Output {
        tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap()
            .block_on(fut)
    }

    #[test]
    fn precompressed_asset_negotiates_encoding() {
        let plain_js = b"console.log('packed');".repeat(40);
        let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::best());
        gz.write_all(&plain_js).unwrap();
        let gz_static: &'static [u8] = Box::leak(gz.finish().unwrap().into_boxed_slice());

        let tbl: &[(&str, Body)] = &[
            ("assets/a.js", Body::Packed { br: b"brotli bytes", gzip: gz_static }),
            ("assets/b.png", Body::Plain(b"png bytes")),
        ];

        let fetch = |ae: &str| {
            let mut h = HeaderMap::new();
            if !ae.is_empty() {
                h.insert(header::ACCEPT_ENCODING, ae.parse().unwrap());
            }
            let res = serve_precompressed(tbl, "assets/a.js", &h).unwrap();
            let enc = res
                .headers()
                .get(header::CONTENT_ENCODING)
                .map(|v| v.to_str().unwrap().to_owned());
            assert_eq!(res.headers()[header::VARY], "accept-encoding");
            assert_eq!(res.headers()[header::CONTENT_TYPE], "text/javascript");
            let bytes = run_sync(axum::body::to_bytes(res.into_body(), usize::MAX)).unwrap();
            (enc, bytes.to_vec())
        };

        assert_eq!(fetch("gzip, deflate, br, zstd"), (Some("br".into()), b"brotli bytes".to_vec()));
        assert_eq!(fetch("gzip, deflate"), (Some("gzip".into()), gz_static.to_vec()));
        assert_eq!(fetch("br;q=0, x-gzip"), (Some("gzip".into()), gz_static.to_vec()));
        for offer in ["", "identity", "br;q=0, gzip;q=0", "*"] {
            assert_eq!(fetch(offer), (None, plain_js.clone()), "offer={offer}");
        }

        let png = serve_precompressed(tbl, "assets/b.png", &HeaderMap::new()).unwrap();
        assert!(png.headers().get(header::CONTENT_ENCODING).is_none());
        assert!(serve_precompressed(tbl, "assets/none.js", &HeaderMap::new()).is_none());
    }

    #[test]
    fn sandbox_shim_csp_and_sidecar_gzip_for_external_theme() {
        let tmp = crate::TempDir::new("sandbox-theme");
        let base = tmp.0.clone();
        let manifest = r#"{"name":"极光","short":"aurora","description":"","version":"1","author":"a","url":""}"#;
        let html = b"<!doctype html><html><head><title>Aurora</title></head><body>ok</body></html>";
        let js = b"console.log('aurora theme bundle');".repeat(32);

        let mut builder = tar::Builder::new(flate2::write::GzEncoder::new(
            Vec::new(),
            flate2::Compression::fast(),
        ));
        for (name, bytes) in [
            ("theme.json", manifest.as_bytes()),
            ("dist/index.html", &html[..]),
            ("dist/assets/app-123.js", &js[..]),
        ] {
            let mut hdr = tar::Header::new_gnu();
            hdr.set_size(bytes.len() as u64);
            hdr.set_mode(0o644);
            builder.append_data(&mut hdr, name, bytes).unwrap();
        }
        let archive = builder.into_inner().unwrap().finish().unwrap();
        install(&base, &archive[..], None).unwrap();
        assert!(base.join("aurora/dist/assets/app-123.js.gz").is_file());

        let mut app = App::for_test(crate::db::Db::open(":memory:").unwrap());
        app.themes = base;
        app.db.set("theme", "aurora").unwrap();
        let shared = std::sync::Arc::new(app);

        let doc_res = run_sync(serve(State(shared.clone()), HeaderMap::new(), "/".parse().unwrap()));
        let csp = doc_res.headers()[header::CONTENT_SECURITY_POLICY].to_str().unwrap();
        assert!(csp.contains("sandbox allow-scripts") && !csp.contains("allow-same-origin"));
        assert_eq!(doc_res.headers()[header::X_FRAME_OPTIONS], "DENY");
        assert_eq!(doc_res.headers()[header::X_CONTENT_TYPE_OPTIONS], "nosniff");
        assert_eq!(doc_res.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN], "*");
        let doc_bytes = run_sync(axum::body::to_bytes(doc_res.into_body(), usize::MAX)).unwrap();
        let doc_text = String::from_utf8(doc_bytes.to_vec()).unwrap();
        assert!(doc_text.contains("<head><script>(function(){"));
        assert!(doc_text.contains("localStorage") && doc_text.contains("pushState"));

        let mut gz_hdr = HeaderMap::new();
        gz_hdr.insert(header::ACCEPT_ENCODING, "gzip".parse().unwrap());
        let js_res = run_sync(serve(State(shared.clone()), gz_hdr, "/assets/app-123.js".parse().unwrap()));
        assert_eq!(js_res.headers()[header::CONTENT_ENCODING], "gzip");
        assert_eq!(js_res.headers()[header::VARY], "accept-encoding");
        let js_gz = run_sync(axum::body::to_bytes(js_res.into_body(), usize::MAX)).unwrap();
        let mut inflated = Vec::new();
        flate2::read::GzDecoder::new(&js_gz[..]).read_to_end(&mut inflated).unwrap();
        assert_eq!(inflated, js);

        let admin_res = run_sync(serve(State(shared), HeaderMap::new(), "/admin/nodes".parse().unwrap()));
        assert_eq!(admin_res.headers()[header::CONTENT_SECURITY_POLICY], "frame-ancestors 'none'");
    }

    #[test]
    fn etag_revalidation_and_icon_validation_and_stamping() {
        let etag_of = |r: &Response| {
            r.headers()
                .get(header::ETAG)
                .map(|v| v.to_str().unwrap().to_owned())
        };
        let r1 = build_file_response("index.html", b"<html>default</html>".to_vec(), None);
        let tag = etag_of(&r1).unwrap();
        assert_eq!(build_file_response("index.html", b"<html>default</html>".to_vec(), Some(&tag)).status(), StatusCode::NOT_MODIFIED);
        let r2 = build_file_response("index.html", b"<html>other</html>".to_vec(), Some(&tag));
        assert_eq!(r2.status(), StatusCode::OK);
        assert_ne!(etag_of(&r2), Some(tag));

        let hashed = build_file_response("assets/main-abc.js", b"1".to_vec(), None);
        assert_eq!(etag_of(&hashed), None);

        use base64::Engine;
        let data_url = |kind: &str, raw: &[u8]| {
            format!("data:image/{kind};base64,{}", base64::engine::general_purpose::STANDARD.encode(raw))
        };
        let png = b"\x89PNG\r\n\x1a\n....";
        assert_eq!(site_icon(&data_url("png", png)).unwrap(), ("image/png", png.to_vec()));
        assert_eq!(site_icon(&data_url("x-icon", b"\0\0\x01\0rest")).unwrap().0, "image/x-icon");
        assert_eq!(site_icon(&data_url("png", b"<svg xmlns='http://www.w3.org/2000/svg'/>")).unwrap().0, "image/svg+xml");
        assert_eq!(site_icon(&data_url("webp", b"RIFF\0\0\0\0WEBPVP8 ")).unwrap().0, "image/webp");
        assert_eq!(site_icon(&data_url("png", b"\xff\xd8\xff\xe0\0\x10JFIF")).unwrap().0, "image/jpeg");
        assert_eq!(site_icon(&data_url("png", b"GIF89a\x01\0\x01\0")).unwrap().0, "image/gif");
        assert!(site_icon(&data_url("png", b"<html><script>")).is_err());
        assert!(site_icon(&data_url("png", &[png.as_slice(), &[0; MAX_ICON_BYTES]].concat())).is_err());

        let app = App::for_test(crate::db::Db::open(":memory:").unwrap());
        let tpl = br#"<link rel="icon" href="/favicon.svg" /><link rel="apple-touch-icon" href="/apple-touch-icon.png" />"#;
        let render = || String::from_utf8(stamp_icons(&app, tpl.to_vec())).unwrap();
        let before = render();
        assert!(before.contains("href=\"/favicon.svg?v=") && before.contains("href=\"/apple-touch-icon.png?v="));
        app.db.set("favicon", "data:image/png;base64,iVBORw0KGgo=").unwrap();
        let after = render();
        assert_ne!(after, before);
        assert_eq!(
            after.split("apple-touch-icon.png").nth(1),
            before.split("apple-touch-icon.png").nth(1)
        );
    }

    #[test]
    fn external_theme_fallback_and_symlink_escape_rejection() {
        let tmp = crate::TempDir::new("ext-fallback");
        let base = tmp.0.join("themes");
        let write_rel = |rel: &str, data: &[u8]| {
            let p = tmp.0.join(rel);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(p, data).unwrap();
        };
        let mk_manifest = |s: &str| {
            format!(r#"{{"name":"{s}","short":"{s}","description":"","version":"1","author":"a","url":""}}"#)
        };
        write_rel("themes/aurora/theme.json", mk_manifest("aurora").as_bytes());
        write_rel(
            "themes/aurora/dist/index.html",
            br#"<html>aurora<link rel="icon" href="/favicon.svg" /><link rel="apple-touch-icon" href="/apple-touch-icon.png" /></html>"#,
        );
        write_rel("themes/aurora/dist/assets/app-1.js", br#"icon("/favicon.svg")"#);
        write_rel("themes/aurora/dist/apple-touch-icon.png", b"aurora icon");
        write_rel("themes/broken/theme.json", mk_manifest("broken").as_bytes());
        write_rel("outside/escape/theme.json", mk_manifest("escape").as_bytes());
        write_rel("outside/escape/dist/index.html", b"<html>escape</html>");
        write_rel("themes/inner/theme.json", mk_manifest("inner").as_bytes());
        write_rel("outside/dist/index.html", b"<html>inner</html>");
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(tmp.0.join("outside/escape"), base.join("escape")).unwrap();
            std::os::unix::fs::symlink(tmp.0.join("outside/dist"), base.join("inner/dist")).unwrap();
        }

        let mut app = App::for_test(crate::db::Db::open(":memory:").unwrap());
        app.themes = base;
        let shared = std::sync::Arc::new(app);
        let fetch = |path: &str| {
            let r = run_sync(serve(State(shared.clone()), HeaderMap::new(), path.parse().unwrap()));
            let st = r.status();
            let b = run_sync(axum::body::to_bytes(r.into_body(), usize::MAX)).unwrap();
            (st, String::from_utf8_lossy(&b).into_owned(), b.to_vec())
        };
        let builtin_html = fetch("/").1;
        let builtin_ico = fetch("/favicon.svg").2;

        shared.db.set("theme", "aurora").unwrap();
        assert_eq!(fetch("/apple-touch-icon.png").1, "aurora icon");
        assert_eq!(fetch("/favicon.svg").2, builtin_ico);
        assert!(fetch("/node/7").1.starts_with("<html>aurora"));
        assert_eq!(fetch("/assets/app-1.js").1, r#"icon("/favicon.svg")"#);
        assert_eq!(fetch("/assets/stale.js").0, StatusCode::NOT_FOUND);

        let shorts: Vec<_> = themes(&shared).unwrap().into_iter().map(|t| t.short).collect();
        assert_eq!(shorts, ["default", "aurora"]);
        for bad in ["broken", "escape", "inner"] {
            shared.db.set("theme", bad).unwrap();
            assert_eq!(fetch("/").1, builtin_html);
            assert!(themes(&shared).unwrap()[0].selected);
        }
    }
}

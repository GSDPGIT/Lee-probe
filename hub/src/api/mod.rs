//! Modular HTTP & WebSocket API surface for the RustProbe Hub.

mod guard;
mod integrations;
mod live_ws;
mod nodes;
mod probes;
mod push;
mod settings;
mod status;
mod themes;
mod uploads;
mod views;

pub(crate) use guard::{
    accepts, answer, fail, fail as err, https_domain, json_answer, INTERNAL,
};
pub use guard::{plain_errors, same_origin_writes, Admin, BodyResult};

pub use integrations::{
    badge_node, badge_summary, create_api_key, delete_api_key, exec_batch_ops, exec_node_ops,
    fleet_overview, list_api_keys, ops_identity, prometheus_metrics, widget_overview,
};
pub use live_ws::{live_ws, MAX_FRAME, SOCKET_BUFFER};
pub(crate) use nodes::{left_of, patch_error, REGISTER_LIMIT};
pub use nodes::{
    agent_register, batch_nodes_as, close_register, create_node, delete_node, node_token,
    open_register, patch_traffic, reorder_nodes, reset_token, unresolved_zones, update_node_as,
    update_nodes,
};
pub(crate) use probes::valid_probe_target;
pub use probes::{
    delete_ping_task, ping_tasks_view, reorder_ping_tasks, reprobe_node, save_ping_task,
    set_node_ping_tasks, update_ping_task,
};
pub use push::{
    create_push_monitor, delete_push_monitor, list_push_monitors, public_push_monitors,
    push_heartbeat, push_monitor_history, update_push_monitor,
};
pub use settings::{delete_session, save_settings, sessions, settings};
pub(crate) use status::validate_status_page;
pub use status::{
    admin_create_incident, admin_create_status_page, admin_delete_incident,
    admin_delete_status_page, admin_delete_status_subscriber, admin_list_incidents,
    admin_list_status_pages, admin_list_status_subscribers, admin_update_incident,
    admin_update_status_page, public_incidents, public_status_page, status_page_by_host,
    status_page_rss, subscribe_status_page, subscribe_status_page_preflight, StatusPageBody,
};
pub use themes::{
    delete_theme, install_theme, save_theme_config, theme_config, theme_preview, themes,
    update_theme, upload_theme, versions,
};
pub use uploads::{db_backup, db_restore, db_stats, db_vacuum, MAX_CHUNK, MAX_RESTORE};
pub(crate) use views::{invalidate_snapshot, PUBLIC_METRICS};
pub use views::{focus_probes, fx_rates, latency_matrix, me, metrics, nodes, Frame, SlaCache};
pub use crate::{App, Shared};

#[cfg(test)]
mod tests {
    use std::net::SocketAddr;
    use std::sync::Arc;

    use axum::body::Body;
    use axum::extract::{ConnectInfo, Path, Query, State};
    use axum::http::{header, HeaderMap, Method, StatusCode};
    use axum::Json;
    use chrono::Utc;
    use serde_json::{json, Value};

    use super::guard::{
        check_provisioning, is_cross_site_mutation, is_foreign_origin, origin_matches_host,
        OperatorUser,
    };
    use super::integrations::BadgeQuery;
    use super::live_ws::{next_delta_frame, DeltaState};
    use super::probes::{is_tcp_target, MAX_TARGET_BYTES};
    use super::status::StatusSubscribeBody;
    use super::themes::{is_safe_segment, is_release_fresh, parse_github_repo};
    use super::uploads::{receive_chunk, Chunk};
    use super::*;
    use crate::db::{Db, Node, NodePatch, PingTask, StatusPageInput};

    fn test_app() -> Arc<App> {
        Arc::new(App::for_test(Db::open(":memory:").unwrap()))
    }

    fn site_app(site: &str) -> Arc<App> {
        let mut app = App::for_test(Db::open(":memory:").unwrap());
        app.site = site.to_owned();
        Arc::new(app)
    }

    fn same_origin_hdrs() -> HeaderMap {
        HeaderMap::from_iter([
            (header::ORIGIN, "https://panel.rustprobe.test".parse().unwrap()),
            (header::HeaderName::from_static("sec-fetch-site"), "same-origin".parse().unwrap()),
        ])
    }

    #[test]
    fn origin_and_cross_site_checks_enforce_boundaries() {
        let with_site = |val: &str| {
            HeaderMap::from_iter([(header::HeaderName::from_static("sec-fetch-site"), val.parse().unwrap())])
        };
        for foreign in ["same-site", "cross-site", "none"] {
            assert!(is_cross_site_mutation(&Method::POST, &with_site(foreign)));
            assert!(is_cross_site_mutation(&Method::DELETE, &with_site(foreign)));
            assert!(!is_cross_site_mutation(&Method::GET, &with_site(foreign)));
        }
        assert!(!is_cross_site_mutation(&Method::POST, &with_site("same-origin")));
        assert!(is_foreign_origin(&with_site("same-site")));
        assert!(!is_foreign_origin(&with_site("same-origin")));
        assert!(!origin_matches_host("https://a.test:8443", "a.test:443"));
        assert!(origin_matches_host("https://a.test:443", "a.test"));
        assert!(origin_matches_host("http://a.test:80", "a.test"));
    }

    #[tokio::test]
    async fn provisioning_guard_and_https_domain_checks() {
        let app = site_app("https://panel.rustprobe.test");
        assert!(check_provisioning(&app, &same_origin_hdrs()).is_ok());

        for bad_origin in ["http://panel.rustprobe.test", "https://198.51.100.1", "null"] {
            let mut h = same_origin_hdrs();
            h.insert(header::ORIGIN, bad_origin.parse().unwrap());
            assert!(check_provisioning(&app, &h).is_err(), "{bad_origin}");
        }
        let mut no_origin = same_origin_hdrs();
        no_origin.remove(header::ORIGIN);
        assert!(check_provisioning(&app, &no_origin).is_err());

        for loopback in ["http://127.0.0.1:28080", "http://localhost:28080", "http://[::1]:28080"] {
            let mut h = same_origin_hdrs();
            h.insert(header::ORIGIN, loopback.parse().unwrap());
            assert!(check_provisioning(&app, &h).is_ok());
            assert!(check_provisioning(&site_app(""), &h).is_err());
        }
        assert!(https_domain("https://198.51.100.2").is_none());
        assert!(https_domain("https://panel.rustprobe.test/sub").is_none());
        assert!(https_domain("https://panel.rustprobe.test").is_some());
    }

    #[tokio::test]
    async fn probe_target_and_interval_validation() {
        for bad_t in ["2606:4700:4700::1111", ":443", "a.test:", "1.1.1.1", "1.1.1.1:0"] {
            assert!(!is_tcp_target(bad_t), "{bad_t}");
        }
        for ok_t in ["1.1.1.1:443", "[2606:4700:4700::1111]:443", "a.test:80"] {
            assert!(is_tcp_target(ok_t), "{ok_t}");
        }

        let app = test_app();
        let ok = save_ping_task(
            Admin,
            State(app.clone()),
            Json(PingTask {
                id: 0,
                name: " Edge ".into(),
                target: "1.1.1.1:443 ".into(),
                interval: 60,
                ..Default::default()
            }),
        )
        .await;
        assert_eq!(ok.status(), StatusCode::OK);
        let saved = &app.db.ping_tasks().unwrap()[0];
        assert_eq!(saved.name, "Edge");
        assert_eq!(saved.target, "1.1.1.1:443");

        let too_long = format!("{}:443", "a".repeat(MAX_TARGET_BYTES));
        let bad_resp = save_ping_task(
            Admin,
            State(app.clone()),
            Json(PingTask { name: "x".into(), target: too_long, interval: 60, ..Default::default() }),
        )
        .await;
        assert_eq!(bad_resp.status(), StatusCode::BAD_REQUEST);

        let bad_interval = save_ping_task(
            Admin,
            State(app),
            Json(PingTask { name: "x".into(), target: "1.1.1.1:443".into(), interval: 0, ..Default::default() }),
        )
        .await;
        assert_eq!(bad_interval.status(), StatusCode::BAD_REQUEST);
    }

    #[test]
    fn github_repo_and_release_ttl_checks() {
        assert_eq!(parse_github_repo("https://github.com/GSDPGIT/rustprobe.git"), Some(("GSDPGIT", "rustprobe")));
        assert_eq!(parse_github_repo("https://github.com/a/b/tree/main"), Some(("a", "b")));
        assert_eq!(parse_github_repo("http://github.com/a/b"), None);
        assert_eq!(parse_github_repo("https://github.com/a/.."), None);
        assert!(is_safe_segment("v5.9.0") && !is_safe_segment("a/b"));

        let now = Utc::now().timestamp();
        assert!(!is_release_fresh(&crate::Releases::default(), now));
        assert!(is_release_fresh(&crate::Releases { read_at: now - 3600, hub: "5.9.0".into(), agent: "5.9.0".into() }, now));
        assert!(!is_release_fresh(&crate::Releases { read_at: now - 1200, hub: "5.9.0".into(), agent: String::new() }, now));
    }

    #[tokio::test]
    async fn chunk_upload_alignment_and_truncation() {
        let dir = crate::TempDir::new("api-chunk");
        let path = dir.0.join("part.bin");
        let p = path.to_str().unwrap();
        assert_eq!(receive_chunk(p, &Chunk { offset: 0, total: 6 }, 1024, Body::from(&b"abc"[..])).await.unwrap(), 3);
        assert_eq!(receive_chunk(p, &Chunk { offset: 3, total: 6 }, 1024, Body::from(&b"def"[..])).await.unwrap(), 6);
        assert_eq!(std::fs::read(&path).unwrap(), b"abcdef");
        assert!(receive_chunk(p, &Chunk { offset: 9, total: 12 }, 1024, Body::from(&b"x"[..])).await.is_err());
        assert_eq!(receive_chunk(p, &Chunk { offset: 0, total: 2 }, 1024, Body::from(&b"hi"[..])).await.unwrap(), 2);
        assert_eq!(std::fs::read(&path).unwrap(), b"hi");
    }

    #[tokio::test]
    async fn delta_stream_emits_snapshot_then_minimal_delta_and_removal() {
        let app = test_app();
        let id = app.db.create_node(&Node { name: "hk-1".into(), public: true, ..Default::default() }, "tok-1").unwrap();
        let mut st = DeltaState::default();
        let snap: Value = serde_json::from_str(&next_delta_frame(&app, false, &mut st)).unwrap();
        assert_eq!(snap["type"], "snapshot");
        assert_eq!(snap["nodes"].as_array().unwrap().len(), 1);

        let quiet: Value = serde_json::from_str(&next_delta_frame(&app, false, &mut st)).unwrap();
        assert_eq!(quiet["type"], "delta");
        assert!(quiet["upserts"].as_array().unwrap().is_empty());

        app.db.delete_node(id).unwrap();
        invalidate_snapshot(&app);
        let del: Value = serde_json::from_str(&next_delta_frame(&app, false, &mut st)).unwrap();
        assert_eq!(del["removed"], json!([id]));
    }

    #[tokio::test]
    async fn status_subscriptions_dedup_and_badges_escape_xml() {
        let app = test_app();
        app.db
            .create_status_page(&StatusPageInput { slug: "edge".into(), title: "Edge".into(), ..Default::default() })
            .unwrap();
        let peer = ConnectInfo(SocketAddr::from(([198, 51, 100, 77], 40000)));
        let call = |target: &str| {
            subscribe_status_page(
                State(app.clone()),
                peer,
                HeaderMap::new(),
                Path("edge".into()),
                Ok(Json(StatusSubscribeBody { kind: "webhook".into(), target: target.into() })),
            )
        };
        let r1 = call("https://hooks.example.com/a").await;
        assert_eq!(r1.status(), StatusCode::OK);
        let b1: Value = serde_json::from_slice(&axum::body::to_bytes(r1.into_body(), usize::MAX).await.unwrap()).unwrap();
        let r2 = call("https://hooks.example.com/a").await;
        let b2: Value = serde_json::from_slice(&axum::body::to_bytes(r2.into_body(), usize::MAX).await.unwrap()).unwrap();
        assert_eq!(b1["id"], b2["id"]);

        let svg_resp = badge_summary(
            State(app.clone()),
            Query(BadgeQuery { theme: Some("light".into()), label: Some("<script>x</script>".into()) }),
        )
        .await;
        assert_eq!(svg_resp.status(), StatusCode::OK);
        let svg_text = String::from_utf8(axum::body::to_bytes(svg_resp.into_body(), usize::MAX).await.unwrap().to_vec()).unwrap();
        assert!(!svg_text.contains("<script>"));
        assert!(svg_text.contains("&lt;script&gt;"));

        let nid = app.db.create_node(&Node { name: "tokyo".into(), group: "jp".into(), public: true, ..Default::default() }, "tok-jp").unwrap();
        let op = OperatorUser(crate::db::SessionMeta {
            expires_at: i64::MAX,
            user_id: 2,
            username: "op".into(),
            role: "operator".into(),
            allowed_groups: "us".into(),
        });
        let denied = update_node_as(
            op,
            State(app),
            Path(nid),
            Ok(Json(NodePatch { mute_until: Some(100), ..Default::default() })),
        )
        .await;
        assert_eq!(denied.status(), StatusCode::FORBIDDEN);
    }
}

use serde_json::{Value, json};

use super::{Sessions, router};

async fn serve() -> String {
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let a = l.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(l, router(Sessions::default())).await.unwrap() });
    format!("http://{a}")
}

async fn call(method: reqwest::Method, url: String, body: Option<Value>) -> (u16, Value) {
    let mut req = reqwest::Client::new().request(method, url);
    if let Some(b) = body {
        req = req.json(&b);
    }
    let res = req.send().await.unwrap();
    (res.status().as_u16(), res.json().await.unwrap_or_default())
}

fn rappi_like() -> Value {
    json!({
        "start": "https://www.example.com/login",
        "capture": {
            "SITE_TOKEN": {"header": "authorization", "host": "api.example.com", "strip": "Bearer "},
            "SITE_COOKIE": {"cookies": "https://www.example.com"},
            "SITE_CSRF": {"meta": "csrf-token"},
            "SITE_AGENT": {"user_agent": true},
        },
    })
}

#[tokio::test]
async fn a_session_is_handed_over_from_the_page_and_read_once_done() {
    let relay = serve().await;
    let (status, started) = call(
        reqwest::Method::POST,
        format!("{relay}/sessions"),
        Some(json!({"plugin": "site", "settings": rappi_like()})),
    )
    .await;
    assert_eq!(status, 200, "{started}");
    let id = started["id"].as_str().unwrap().to_string();

    // The page names the plugin and carries the request for the extension.
    let page = reqwest::get(format!("{relay}/view/{id}/")).await.unwrap().text().await.unwrap();
    assert!(page.contains(r#"<meta name="composer-signin" content="relay">"#));
    assert!(page.contains("Sign in to site"));
    let request: Value = serde_json::from_str(
        page.split(r#"<script type="application/json" id="request">"#)
            .nth(1)
            .unwrap()
            .split("</script>")
            .next()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(request["capture"], rappi_like()["capture"]);
    assert_eq!(
        (request["id"].as_str(), request["start"].as_str()),
        (Some(id.as_str()), Some("https://www.example.com/login"))
    );

    let status_of = || call(reqwest::Method::GET, format!("{relay}/sessions/{id}"), None);
    assert_eq!(status_of().await.1, json!({"state": "waiting", "error": null}));

    // Exactly the names asked for, each with a value.
    let submit = |secrets: Value| {
        call(reqwest::Method::POST, format!("{relay}/view/{id}/submit"), Some(json!({"secrets": secrets})))
    };
    assert_eq!(submit(json!({"SITE_TOKEN": "Bearer t"})).await.0, 400, "missing names");
    let mut all =
        json!({"SITE_TOKEN": "Bearer t-1", "SITE_COOKIE": "a=1; b=2", "SITE_CSRF": "c", "SITE_AGENT": "Mozilla/5.0"});
    all["EXTRA"] = json!("x");
    assert_eq!(submit(all.clone()).await.0, 400, "names not asked for");
    all.as_object_mut().unwrap().remove("EXTRA");
    all["SITE_CSRF"] = json!(" ");
    assert_eq!(submit(all.clone()).await.0, 400, "an empty value");
    all["SITE_CSRF"] = json!("c");
    assert_eq!(submit(all).await.0, 204);

    let (_, done) = status_of().await;
    assert_eq!(done["state"], "done");
    assert_eq!(done["secrets"]["SITE_TOKEN"], "t-1", "the header's prefix is stripped");
    assert_eq!(done["secrets"]["SITE_COOKIE"], "a=1; b=2");
    // Once handed over, the page and the submit are closed.
    assert!(reqwest::get(format!("{relay}/view/{id}/")).await.unwrap().text().await.unwrap().contains("over"));
    assert_eq!(submit(json!({})).await.0, 404);

    assert_eq!(call(reqwest::Method::DELETE, format!("{relay}/sessions/{id}"), None).await.0, 204);
    assert_eq!(status_of().await.0, 404);
}

#[tokio::test]
async fn settings_of_another_adapter_are_refused() {
    let relay = serve().await;
    let start = |settings: Value| {
        let relay = relay.clone();
        async move {
            call(reqwest::Method::POST, format!("{relay}/sessions"), Some(json!({"plugin": "p", "settings": settings})))
                .await
        }
    };
    let (status, err) = start(json!({"start": "https://x.test", "capture": {"T": {"script": "document.title"}}})).await;
    assert_eq!(status, 400);
    assert!(err["error"].as_str().unwrap().contains("capture T"), "{err}");
    let (_, err) = start(json!({"start": "https://x.test", "capture": {"T": {"meta": "m"}}, "done": {}})).await;
    assert!(err["error"].as_str().unwrap().contains("done is not a setting"), "{err}");
    let (_, err) = start(json!({"start": "javascript:alert(1)", "capture": {"T": {"meta": "m"}}})).await;
    assert!(err["error"].as_str().unwrap().contains("http(s) URL"), "{err}");
    let (_, err) = start(json!({"start": "https://x.test", "capture": {"lower": {"meta": "m"}}})).await;
    assert!(err["error"].as_str().unwrap().contains("upper-case"), "{err}");
    // Text from the manifest is escaped in the page, and cannot close the request's script.
    let (status, ok) = start(json!({"start": "https://x.test/?a=</script><b>", "capture": {"T": {"meta": "m"}}})).await;
    assert_eq!(status, 200);
    let page =
        reqwest::get(format!("{relay}/view/{}/", ok["id"].as_str().unwrap())).await.unwrap().text().await.unwrap();
    assert!(!page.contains("</script><b>") && page.contains("&lt;/script&gt;&lt;b&gt;"), "{page}");
}

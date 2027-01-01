// Real local TLS exercises the store-only pipe + anonymous request body,
// never an external provider. The test CA hook does not exist in delivery binaries.
use super::*;
tokio::task_local! { pub(super) static FIXTURE_CA: PathBuf; }

#[test]
fn settings_are_volatile_read_only_and_consent_is_revocable() {
    let store = AiStore::for_runtime(Some("/path/never/read-or-written".into()));
    let (before, old_policy) = store.for_run();
    assert!(
        before.read_only && !before.include_context && !before.memory_enabled && !before.enabled
    );
    assert!(store.path.as_os_str().is_empty());
    for bad in [
        serde_json::json!({"enabled":true}),
        serde_json::json!({"readOnly":false}),
        serde_json::json!({"memoryEnabled":true}),
        serde_json::json!({"baseUrl":"http://localhost"}),
    ] {
        assert!(store.update(&bad).is_err());
    }
    let applied = store
        .update(
            &serde_json::json!({"enabled":true,"externalProcessingConsent":true,
        "apiKey":"test-only-abcdefgh","baseUrl":"https://localhost","model":"example"}),
        )
        .unwrap();
    assert!(applied.public_view()["hasKey"] == true && old_policy.has_changed().unwrap());
    let (_, old_policy) = store.for_run();
    assert!(store.update(&serde_json::json!({"model":"other"})).is_err());
    store
        .update(&serde_json::json!({"model":"other","externalProcessingConsent":true}))
        .unwrap();
    assert!(old_policy.has_changed().unwrap());
    assert!(
        !store
            .update(&serde_json::json!({"apiKey":"-"}))
            .unwrap()
            .enabled
    );
    assert!(AiStore::for_runtime(None).get().api_key.is_empty());
}

#[tokio::test]
async fn https_curl_stdin_credentials_and_anonymous_json_body() {
    use tokio::io::{AsyncBufReadExt, BufReader};
    struct Dir(PathBuf);
    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    let dir = Dir(std::env::temp_dir().join(history::new_id("nwt-https-fixture").unwrap()));
    std::fs::create_dir(&dir.0).unwrap();
    let ca = dir.0.join("cert.pem");
    let key = dir.0.join("key.pem");
    let output = std::process::Command::new("openssl")
        .args([
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-days",
            "1",
            "-subj",
            "/CN=localhost",
            "-addext",
            "subjectAltName=IP:127.0.0.1",
            "-keyout",
        ])
        .arg(&key)
        .arg("-out")
        .arg(&ca)
        .output()
        .unwrap();
    assert!(output.status.success());
    let mut child = tokio::process::Command::new("python3").args(["-u","-c",r#"
import http.server, json, ssl, sys
class H(http.server.BaseHTTPRequestHandler):
 def do_POST(self):
  req=json.loads(self.rfile.read(int(self.headers["Content-Length"])))
  assert "tools" not in req
  if self.path.endswith("/messages"):
   assert self.headers.get("x-api-key") == "fixture-secret" and not self.headers.get("Authorization")
   assert self.headers.get("anthropic-version") == "2023-06-01"
   assert req["messages"][0]["content"][0]["text"] == "local fixture"
   payload=b'{"type":"message","role":"assistant","content":[{"type":"text","text":"fixture ok"}],"stop_reason":"end_turn"}'
  else:
   assert self.headers.get("Authorization") == "Bearer fixture-secret" and not self.headers.get("x-api-key")
   assert req["messages"][0]["content"] == "local fixture"
   payload=b'{"choices":[{"message":{"content":"fixture ok"},"finish_reason":"stop"}]}'
  self.send_response(200); self.send_header("Content-Length",str(len(payload))); self.end_headers(); self.wfile.write(payload)
 def log_message(self,*a): pass
s=http.server.HTTPServer(("127.0.0.1",0),H)
c=ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER); c.load_cert_chain(*sys.argv[1:3]); s.socket=c.wrap_socket(s.socket,server_side=True)
print(s.server_port,flush=True); s.handle_request(); s.handle_request()
"#]).arg(&ca).arg(&key).kill_on_drop(true).stdout(Stdio::piped()).spawn().unwrap();
    let mut port = String::new();
    BufReader::new(child.stdout.take().unwrap())
        .read_line(&mut port)
        .await
        .unwrap();
    for protocol in [ProviderProtocol::Openai, ProviderProtocol::Anthropic] {
        let config = AiConfig {
            protocol,
            api_key: "fixture-secret".into(),
            base_url: format!("https://127.0.0.1:{}", port.trim()),
            stream: false,
            read_only: true,
            ..AiConfig::default()
        };
        let body = agent_request_body(
            &config,
            &[serde_json::json!({"role":"user","content":"local fixture"})],
        );
        let mut rx = FIXTURE_CA
            .scope(ca.clone(), async {
                call_model_stream_with_timeout(&config, &body, 8)
            })
            .await
            .unwrap();
        let mut finished = false;
        while let Some(ev) = rx.recv().await {
            if let StreamEvent::Finished { success, stderr } = ev {
                assert!(success, "{stderr}");
                finished = true;
            }
        }
        assert!(finished);
    }
    assert!(child.wait().await.unwrap().success());
}

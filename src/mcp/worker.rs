//! Loopback callbacks. One session for ordinary tool calls, separate receipt
//! sessions for the currently assigned job, as in the desktop worker protocol.
use super::{array, catalog};
use anyhow::{Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::Arc,
    time::{Duration, Instant},
};
use storybench_core::uuid;
use tokio_util::sync::CancellationToken;

pub(super) fn registered(name: &str) -> bool {
    matches!(
        name,
        "canva"
            | "record_observation"
            | "ask_creator"
            | "available_agents"
            | "delegation_plan"
            | "video_arcs"
            | "story_options"
            | "delegate_iteration"
            | "delegate_task"
            | "wait_for_workers"
            | "agent_status"
            | "cancel_agent"
    )
}

pub(super) struct Worker {
    root: PathBuf,
    pub session: String,
    port: Option<String>,
    token: Option<String>,
    project: String,
    activity: parking_lot::Mutex<(Option<Instant>, bool)>,
    client: reqwest::Client,
}

impl Worker {
    pub fn new(root: PathBuf, c: &catalog::Catalog, env: &HashMap<String, String>) -> Result<Self> {
        let token = env.get(if c.worker { "ASK" } else { "TURN" }).cloned();
        Ok(Self {
            root,
            session: uuid(),
            port: env.get("PORT").cloned(),
            token,
            project: if c.worker {
                c.bound.clone()
            } else {
                String::new()
            },
            activity: Default::default(),
            client: reqwest::Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .build()?,
        })
    }
    pub fn has_token(&self) -> bool {
        self.token.as_ref().is_some_and(|t| !t.is_empty())
    }
    pub fn has_port(&self) -> bool {
        self.port.as_ref().is_some_and(|p| !p.is_empty())
    }
    pub fn activity(self: &Arc<Self>) {
        if self.project.is_empty() || !self.has_token() {
            return;
        }
        let mut state = self.activity.lock();
        if state.1
            || state
                .0
                .is_some_and(|last| last.elapsed() < Duration::from_secs(15))
        {
            return;
        }
        *state = (Some(Instant::now()), true);
        let worker = Arc::clone(self);
        tokio::spawn(async move {
            let _ = worker
                .send("worker_progress", &json!({"projectId":worker.project}))
                .await;
            worker.activity.lock().1 = false;
        });
    }

    pub async fn rpc(&self, name: &str, args: &Value, cancel: &CancellationToken) -> Result<Value> {
        tokio::select! {
            biased;
            _=cancel.cancelled()=>bail!("This operation was aborted"),
            result=self.send(name,args)=>result
        }
    }

    async fn send(&self, name: &str, args: &Value) -> Result<Value> {
        let job = matches!(name, "review_receipt" | "scout_receipt" | "arc_evidence");
        let port = self
            .port
            .as_deref()
            .filter(|v| !v.is_empty())
            .unwrap_or(if job { "" } else { "4716" });
        let port = port.trim().parse::<f64>().unwrap_or_default();
        let unavailable = "Open this library in Storybench to use delegation.";
        ensure!(
            (1.0..=65535.).contains(&port) && port.fract() == 0.,
            "{unavailable}"
        );
        let port = port as u16;
        ensure!(
            crate::server::probe(&self.root, port).await? == "open",
            "{unavailable}"
        );
        let session = if job { uuid() } else { self.session.clone() };
        let mut body = json!({"name":name,"args":args,"session":session});
        if let Some(token) = &self.token {
            body["token"] = json!(token)
        }
        body["root"] = json!(self.root);
        let secs = if matches!(name, "wait_for_workers" | "canva") {
            225
        } else {
            45
        };
        let response = self
            .client
            .post(format!("http://127.0.0.1:{port}/api/worker"))
            .header("X-Storybench", "1")
            .timeout(Duration::from_secs(secs))
            .json(&body)
            .send()
            .await?;
        let ok = response.status().is_success();
        let data: Value = response.json().await?;
        if !ok {
            bail!(
                "{}",
                data["error"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .unwrap_or("Storybench could not dispatch the job.")
            )
        }
        Ok(data)
    }
}

pub(super) fn review_receipt(id: &str, report: &Value) -> Value {
    let fps = report["media"]["fps"].as_f64().unwrap_or_default();
    let frames = array(&report["samples"])
        .iter()
        .map(|sample| (sample["time"].as_f64().unwrap_or_default() * fps).round() as u64)
        .collect::<Vec<_>>();
    json!({"projectId":id,"render":report["name"],"sha256":report["sha256"],"frames":frames})
}

#[cfg(test)]
mod tests {
    use super::super::{CATALOG, validate};
    use super::*;
    use storybench_core::error;
    // The desktop parses these independently after validating the envelope.
    // Keep a wire-format check here without validating the same call twice.
    fn worker_request(name: &str, args: &Value) -> Result<Value> {
        let mut schema;
        let input = if let Some(s) = CATALOG["worker"].get(name) {
            s
        } else if registered(name) {
            let s = &catalog::definition(name).unwrap()["inputSchema"];
            if name == "video_arcs" {
                schema = s.clone();
                schema["properties"]["shortDocuments"] =
                    CATALOG["arcSubmit"]["inputSchema"]["properties"]["shortDocuments"].clone();
                &schema
            } else {
                s
            }
        } else {
            return Err(error(400, "Unknown delegation request."));
        };
        validate::parse(input, args, false).map_err(|e| error(400, e.to_string()))
    }

    #[test]
    fn normalize_arguments_before_desktop_dispatch() {
        let job = json!({"projectId":"p","task":"  Inspect. ","role":" design ","agent":" opus "});
        assert_eq!(
            worker_request("delegate_task", &job).unwrap(),
            json!({"projectId":"p","task":"Inspect.","role":"design","agent":"opus"})
        );
        let proposal = json!({"projectId":"p","documents":["one","two","three"],"shortDocuments":["one","two","three"]});
        assert_eq!(worker_request("video_arcs", &proposal).unwrap(), proposal);
        assert!(worker_request("story_options", &proposal).is_err());
        let mut question =
            json!({"projectId":"p","prompt":" Choose ","choices":[{"label":" yes ","other":true}]});
        let normalized = worker_request("ask_creator", &question).unwrap();
        assert_eq!(normalized["choices"], json!([{"label":"yes"}]));
        question["other"] = json!(true);
        assert!(worker_request("ask_creator", &question).is_err());
    }

    #[test]
    fn receipt_shape_and_rounding() {
        let report = json!({"name":"output","media":{"fps":25},"sha256":"a".repeat(64),"samples":[{"time":0.0},{"time":1.16}]});
        let receipt = review_receipt("p", &report);
        assert_eq!(receipt["frames"], json!([0, 29]));
        assert_eq!(worker_request("review_receipt", &receipt).unwrap(), receipt);
        let mut scout = json!({"projectId":"p","samples":[{"id":"v-1234567890abcdefabcd","time":0.5,"source":"Source/video.mp4"}]});
        assert_eq!(worker_request("scout_receipt", &scout).unwrap(), scout);
        scout["samples"][0]["sourceIndex"] = json!(0);
        assert!(worker_request("scout_receipt", &scout).is_err());
    }
}

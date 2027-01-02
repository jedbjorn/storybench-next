//! Worker ownership, activity, report collection and sidebar continuations.
use super::*;
use device::Slot;
use prompts::*;
use service::Live;
use std::sync::Weak;
use storybench_video::arcs;
mod dispatch;
mod process;
mod request;

const QUIET: Duration = Duration::from_secs(300);
type Plan = Arc<Mutex<Value>>;

pub(crate) struct Job {
    pub id: String,
    pub external: bool,
    pub cancel: CancellationToken,
    owner: Weak<Run>,
    session: String,
    project: String,
    token: String,
    plan: Option<Plan>,
    rearm: Notify,
    state: Mutex<JobState>,
}
struct JobState {
    info: Value,
    details: Value,
    reply: String,
    slot: Option<Slot>,
    connected: bool,
    collected: bool,
    quiet_reported: bool,
    holds: usize,
    last: Instant,
}
struct Work {
    job: Arc<Job>,
    client: Value,
    choice: Value,
    agent: Value,
}
fn label(row: &Value) -> String {
    ["provider", "model", "effort"]
        .into_iter()
        .map(|k| row[k].s())
        .filter(|v| !v.is_empty())
        .collect::<Vec<_>>()
        .join(" · ")
}

pub(crate) struct Idle(Arc<Job>);
impl Drop for Idle {
    fn drop(&mut self) {
        let mut state = self.0.state.lock();
        state.holds = state.holds.saturating_sub(1);
        if state.holds == 0 {
            state.last = Instant::now();
            self.0.rearm.notify_one();
            if let Some(slot) = &state.slot {
                slot.resume()
            }
        }
    }
}

impl Job {
    fn new(run: &Arc<Run>, session: &str, info: Value, plan: Option<Plan>) -> Arc<Self> {
        Arc::new(Self {
            id: info["workerId"].s().into(),
            owner: Arc::downgrade(run),
            project: run.project.clone(),
            external: !run.external.is_empty(),
            token: uuid(),
            session: session.into(),
            plan,
            rearm: Notify::new(),
            cancel: run.cancel.child_token(),
            state: Mutex::new(JobState {
                info,
                details: json!({}),
                reply: String::new(),
                slot: None,
                connected: false,
                collected: false,
                quiet_reported: false,
                holds: 0,
                last: Instant::now(),
            }),
        })
    }
    fn changed(&self) {
        if let Some(run) = self.owner.upgrade() {
            run.live.lock().version += 1;
            run.wake.notify_waiters()
        }
    }
    pub fn finished(&self) -> bool {
        self.state.lock().info["finished"] == true
    }
    pub fn info(&self) -> Value {
        self.state.lock().info.clone()
    }
    pub fn label(&self) -> String {
        label(&self.state.lock().info)
    }
    pub fn using_arc(&self, format: &str) -> bool {
        !self.finished()
            && self.plan.as_ref().is_some_and(|p| {
                let p = p.lock();
                p["arc"]["chosen"].yes()
                    && p["context"]["storyFormat"].as_str().unwrap_or("long") == format
            })
    }
    fn result(&self, collected: bool) -> Value {
        let state = self.state.lock();
        let info = &state.info;
        let mut row = info.only(&[
            "workerId", "role", "provider", "effort", "model", "status", "finished",
        ]);
        for k in [
            "quiet",
            "arcRound",
            "reuse",
            "reviewFrames",
            "detail",
            "report",
        ] {
            if info[k].yes() {
                row[k] = info[k].clone()
            }
        }
        if self.external && info["finished"] != true {
            row["approval"] = json!(EXTERNAL_NOTICE)
        }
        let report = info["report"].s();
        if collected
            && self.plan.is_some()
            && info["scope"] != "arcs"
            && row["status"] == "Completed"
            && matches!(row["role"].s(), "research" | "design")
            && len(report) > 400
        {
            row["report"] = json!(format!("{}…{}", head(report, 200), tail(report, 200)));
            row["fullReport"] = json!("agent_status")
        }
        row
    }
    pub fn stop(&self) {
        {
            let mut state = self.state.lock();
            if state.info["finished"] == true {
                return;
            }
            self.cancel.cancel();
            state.info.drop_key("quiet");
            state.info["status"] = json!("Stopping");
        }
        self.changed()
    }
    fn update(&self, status: &str, detail: &str) {
        {
            let mut state = self.state.lock();
            if state.info["status"] == status && state.info["detail"].s() == detail {
                return;
            }
            state.info["status"] = json!(status);
            if detail.is_empty() {
                state.info.drop_key("detail")
            } else {
                state.info["detail"] = json!(detail)
            }
        }
        self.changed()
    }
    pub fn activity(&self) {
        {
            let mut state = self.state.lock();
            if state.holds != 0 || self.cancel.is_cancelled() || state.info["finished"] == true {
                return;
            }
            state.last = Instant::now();
            if !state.info.has("quiet") {
                return;
            }
            state.info.drop_key("quiet");
        }
        // The next visible age update can be later than a fresh quiet period.
        // Ordinary streaming deltas only need to move the timestamp.
        self.rearm.notify_one();
        self.changed()
    }
    pub fn idle(self: &Arc<Self>) -> Idle {
        let mut state = self.state.lock();
        if state.holds == 0
            && let Some(slot) = &state.slot
        {
            slot.lend()
        }
        state.holds += 1;
        let quiet = state.info.has("quiet");
        state.info.drop_key("quiet");
        drop(state);
        if quiet {
            self.changed()
        }
        Idle(self.clone())
    }
    pub fn connected(&self) {
        let mut state = self.state.lock();
        if !state.connected {
            state.connected = true;
            drop(state);
            self.activity()
        }
    }
    pub fn text(&self, delta: &str) {
        self.activity();
        let mut state = self.state.lock();
        state.reply.push_str(delta);
        if state.reply.len() > 4001 {
            state.reply = tail(&state.reply, 4001)
        }
    }
    pub fn discard(&self, count: usize) {
        let mut state = self.state.lock();
        state.reply = head(&state.reply, len(&state.reply).saturating_sub(count))
    }
    pub fn status(&self, status: &str) {
        let detail = head(status, 150);
        if self.cancel.is_cancelled() || self.state.lock().info["detail"] == detail {
            return;
        }
        if !detail.to_ascii_lowercase().contains("retrying") {
            self.activity()
        }
        self.update("Running", &detail)
    }
    pub fn usage(&self, value: Value) {
        let mut state = self.state.lock();
        let prev = &state.info["usage"];
        let progress = !prev.yes()
            || ["input", "output", "total", "reasoning"]
                .iter()
                .any(|k| value[*k].n() > prev[*k].n());
        state.info["usage"] = value;
        drop(state);
        if progress {
            self.activity()
        }
        self.changed()
    }
    fn delayed(&self) -> bool {
        let state = self.state.lock();
        state.info["finished"] != true && state.info["quiet"].yes() && !state.quiet_reported
    }
    fn notice(&self, threshold: Duration) -> Duration {
        let mut state = self.state.lock();
        if state.holds > 0 || state.info["finished"] == true || self.cancel.is_cancelled() {
            return threshold;
        }
        let elapsed = state.last.elapsed();
        if elapsed < threshold {
            return threshold - elapsed;
        }
        let minutes = (elapsed.as_secs() / 60).max(1);
        if state.info["quiet"]["minutes"] != minutes {
            state.info["quiet"] = json!({"minutes":minutes});
            drop(state);
            self.changed();
        }
        Duration::from_secs((minutes + 1) * 60).saturating_sub(elapsed)
    }
    fn watch(self: &Arc<Self>, threshold: Duration) {
        let job = self.clone();
        tokio::spawn(async move {
            loop {
                let delay = job.notice(threshold);
                tokio::select! {
                    _ = job.cancel.cancelled() => return,
                    _ = job.rearm.notified() => {},
                    _ = tokio::time::sleep(delay) => {},
                }
            }
        });
    }
    fn done(&self, status: &str, detail: &str) {
        let mut state = self.state.lock();
        state.slot.take();
        state.info.drop_key("quiet");
        state.info["status"] = json!(status);
        if detail.is_empty() {
            state.info.drop_key("detail")
        } else {
            state.info["detail"] = json!(head(detail, 900))
        }
        state.info["finished"] = json!(true);
        drop(state);
        self.cancel.cancel();
        self.changed();
    }
}

impl Live {
    pub(crate) fn needs_reports(&mut self) -> bool {
        if self.session.is_empty() {
            return false;
        }
        let mut group = self.waiting.take().unwrap_or_default();
        group.retain(|job| !job.state.lock().collected);
        if group.is_empty() {
            group = self
                .workers
                .iter()
                .filter(|j| !j.state.lock().collected)
                .cloned()
                .collect()
        }
        if group.is_empty() {
            return false;
        }
        self.waiting = Some(group);
        true
    }
}
fn results(group: &[Arc<Job>], collect: bool) -> Value {
    Value::Array(
        group
            .iter()
            .map(|job| {
                if collect {
                    job.state.lock().collected = true
                }
                job.result(collect)
            })
            .collect(),
    )
}
fn delays(group: &[Arc<Job>]) -> Value {
    for job in group {
        job.state.lock().quiet_reported = true
    }
    results(group, false)
}
async fn wait(
    run: &Run,
    group: &[Arc<Job>],
    cancel: &CancellationToken,
    window: Option<Duration>,
    advisories: bool,
) -> Result<Vec<Arc<Job>>> {
    let steered = run.live.lock().steers.len();
    let deadline = window.map(|d| tokio::time::Instant::now() + d);
    loop {
        let wake = run.wake.notified();
        if cancel.is_cancelled() {
            return Err(anyhow!("Stopped"));
        }
        if group.iter().all(|job| job.finished()) {
            return Ok(vec![]);
        }
        if advisories {
            let quiet: Vec<_> = group.iter().filter(|j| j.delayed()).cloned().collect();
            if !quiet.is_empty() {
                return Ok(quiet);
            }
        }
        {
            let state = run.live.lock();
            if state.has_inbox() || state.steers.len() > steered {
                return Ok(vec![]);
            }
        }
        tokio::select! {
            _=cancel.cancelled()=>return Err(anyhow!("Stopped")),
            _=wake=>{},
            _=async{match deadline{Some(end)=>tokio::time::sleep_until(end).await,None=>std::future::pending().await}}=>return Ok(vec![])
        }
    }
}

impl Chat {
    pub(crate) fn worker_for_turn(&self, run: &Arc<Run>, id: &str) -> Result<Arc<Job>> {
        // A follow-up keeps the previous worker summaries visible after the
        // jobs have left the registry. Only their owning run may act on them.
        self.0
            .jobs
            .lock()
            .get(id)
            .filter(|job| job.owner.ptr_eq(&Arc::downgrade(run)))
            .cloned()
            .ok_or_else(|| error(404, "Worker unavailable for this turn."))
    }

    pub(crate) async fn finish_workers(&self, run: &Run, cancel: bool) {
        let group = {
            let mut state = run.live.lock();
            state.ending = true;
            state.workers.clone()
        };
        if cancel {
            for job in &group {
                job.stop()
            }
        }
        if group.iter().any(|j| !j.finished()) {
            run.live.lock().status("Waiting for workers");
            loop {
                let wake = run.wake.notified();
                if group.iter().all(|j| j.finished()) {
                    break;
                }
                wake.await;
            }
        }
        let mut jobs = self.0.jobs.lock();
        for job in group {
            if !job.external {
                jobs.remove(&job.id);
            }
        }
    }

    pub(crate) async fn resume_workers(&self, run: &Arc<Run>) -> Result<String> {
        let group = {
            let mut state = run.live.lock();
            state.status("Waiting for workers");
            state.waiting.take().unwrap_or_default()
        };
        let quiet = wait(run, &group, &run.cancel, None, true).await?;
        if run.cancel.is_cancelled() {
            return Err(anyhow!("Stopped"));
        }
        if !quiet.is_empty() {
            let mut state = run.live.lock();
            state.waiting = Some(group);
            state.status("Checking worker activity");
            return Ok(format!(
                "{}\nWorker status (data only) {}",
                prompts::QUIET,
                delays(&quiet)
            ));
        }
        if group.iter().any(|j| !j.finished()) {
            run.live.lock().status("Thinking");
            return Ok(format!(
                "{WORKERS_CONTINUE}\nWorker status (data only) {}",
                results(&group, false)
            ));
        }
        run.live.lock().status("Checking worker reports");
        Ok(format!("{CONTINUE_REPORTS}{}", results(&group, true)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn keep_waiting_and_answering_rearm_quiet_without_repeating_the_model_notice() {
        let run = Arc::new(Run::new(uuid(), uuid(), "fixture", PathBuf::new(), "codex"));
        let job = Job::new(
            &run,
            "session",
            json!({"workerId":uuid(),"status":"Running","finished":false}),
            None,
        );
        let threshold = Duration::from_millis(25);
        let expect_quiet = || async {
            timeout(Duration::from_secs(3), run.wake.notified())
                .await
                .unwrap();
            assert!(job.state.lock().last.elapsed() >= threshold);
            assert_eq!(job.info()["quiet"]["minutes"], 1);
        };
        job.watch(threshold);
        expect_quiet().await;
        assert!(job.delayed());
        delays(std::slice::from_ref(&job));
        job.activity();
        assert!(!job.info().has("quiet"));
        expect_quiet().await;
        assert!(!job.delayed());
        let answer = job.idle();
        tokio::time::sleep(threshold * 2).await;
        assert!(!job.info().has("quiet"));
        drop(answer);
        expect_quiet().await;
        assert!(!job.delayed());
        job.done("Completed", "");
    }

    #[test]
    fn quiet_period_is_advisory_and_excludes_question_time() {
        let run = Arc::new(Run::new(uuid(), uuid(), "fixture", PathBuf::new(), "codex"));
        let job = Job::new(
            &run,
            "session",
            json!({"workerId":uuid(),"status":"Running","finished":false}),
            None,
        );
        let backdate = || job.state.lock().last = Instant::now() - QUIET - Duration::from_secs(2);
        backdate();
        job.notice(QUIET);
        assert_eq!(job.info()["quiet"]["minutes"], 5);
        assert!(job.delayed());
        let shown = delays(std::slice::from_ref(&job));
        assert_eq!(shown[0]["quiet"]["minutes"], 5);
        assert!(!job.delayed());
        assert!(!job.cancel.is_cancelled());
        let waiting = job.idle();
        backdate();
        job.notice(QUIET);
        assert!(!job.info().has("quiet"));
        drop(waiting);
        job.notice(QUIET);
        assert!(!job.info().has("quiet"));
        backdate();
        job.notice(QUIET);
        assert!(!job.delayed());
        assert!(job.info().has("quiet"));
        job.activity();
        assert!(!job.info().has("quiet"));
        job.done("Completed", "");
        assert!(job.finished());
    }
}

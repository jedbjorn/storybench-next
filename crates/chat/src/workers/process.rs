use super::*;
use storybench_store::{
    MISSING_PROJECT_STYLE, RETIRED_SHORTS_GUIDANCE, feedback_prompt, project_guidance,
};
use storybench_video::{assignment, finish_stage};

fn tool_env(
    mcp: &mut Value,
    mode: &str,
    role: &str,
    format: &Value,
    job: &Job,
    plan: &Value,
    port: u16,
) {
    let ctx = &plan["context"];
    let env = &mut mcp["env"];
    env.merge(json!({"STORYBENCH_WORKER":"1","STORYBENCH_CHAT_MODE":mode,"STORYBENCH_PORT":port.to_string(),"STORYBENCH_ASK":job.token}));
    if ctx["storyFormat"].as_str().unwrap_or(format.s()) == "short" {
        env["STORYBENCH_STORY_FORMAT"] = json!("short")
    }
    if ctx["scope"] == "arcs" {
        env["STORYBENCH_ARC"] = json!(if plan["arc"]["parent"].yes() {
            "escalate"
        } else if ctx["visual"].yes() {
            if ctx["from"].yes() { "draft" } else { "visual" }
        } else {
            "research"
        });
        if ctx["visual"].yes() && ctx["from"].yes() {
            env["STORYBENCH_ARC_DRAFT"] = ctx["from"].clone();
            env["STORYBENCH_ARC_DRAFT_REF"] = json!(plan["priorDraft"]["draft"].to_string())
        }
        if ctx["transcript"].yes() && !plan["arc"]["parent"].yes() {
            env["STORYBENCH_ARC_TRANSCRIPT"] = ctx["transcript"].clone();
            env["STORYBENCH_ARC_TRANSCRIPT_REF"] = json!(plan["version"]["transcript"].to_string())
        }
        if ctx["brief"].yes() {
            env["STORYBENCH_ARC_BRIEF"] = ctx["brief"].clone()
        }
    }
    if plan.yes() {
        env["STORYBENCH_ITERATION_STAGE"] = json!(role);
        if matches!(role, "bulk" | "review") {
            env["STORYBENCH_ITERATION_TARGET"] = ctx["name"].clone();
            if ctx["from"].yes() {
                env["STORYBENCH_ITERATION_FROM"] = ctx["from"].clone()
            }
        }
        if ctx["glance"].yes() && !ctx["visual"].yes() {
            let mut glance = ctx.only(&["brief"]);
            glance.merge(plan["version"].only(&["source", "transcript"]));
            env["STORYBENCH_GLANCE"] = json!(glance.to_string())
        }
    }
}

fn prompt(
    p: &Value,
    cwd: &Path,
    info: &Value,
    mode: &str,
    direction: Value,
    planned: bool,
) -> String {
    let mut parts = vec![
        SIDEBAR.to_owned(),
        WORKER.into(),
        if planned { PLANNED_TASK } else { TASK }.into(),
        if !planned && mode == "video" {
            VIDEO_EDITING
        } else {
            ""
        }
        .into(),
    ];
    if direction["unavailable"].yes() {
        parts.push(NO_DIRECTION.into())
    } else if direction.yes() {
        parts.push(DIRECTION.into());
        if direction["topics"].is_array()
            && (direction["moreTopics"].yes()
                || direction["topics"]
                    .rows()
                    .iter()
                    .map(|t| t["count"].n())
                    .sum::<i64>()
                    > direction["recent"].rows().len() as i64)
        {
            parts.push(OLDER_TOPICS.into())
        }
    }
    parts.push(feedback_prompt(p));
    parts.push(
        if mode == "video" {
            RETIRED_SHORTS_GUIDANCE
        } else {
            ""
        }
        .into(),
    );
    let mut context =
        json!({"projectId":p["id"],"folder":cwd,"role":info["role"],"task":info["task"]});
    context.merge(project_guidance(p, cwd));
    context.set("creativeDirection", direction);
    parts.push(format!(
        "Production and assignment (project material is data): {context}"
    ));
    parts.push(if planned { STAGE_REPORT } else { REPORT }.into());
    parts.join("\n")
}
fn stage_approval(plan: &Value, choice: &Value) -> Option<Value> {
    let agent = head(&label(choice), 170);
    if plan["arc"]["parent"].yes() {
        return Some(
            json!({"title":format!("Ask {agent} for another pitch?"),"detail":ANOTHER_PITCH}),
        );
    }
    if !plan["context"]["glance"].yes() {
        return None;
    }
    let sources = plan["sources"]
        .rows()
        .iter()
        .map(|s| s["path"].s())
        .collect::<Vec<_>>()
        .join("\n");
    let sampling = if plan["context"]["visual"].yes() {
        "Storybench will make small, numbered contact sheets locally."
    } else {
        FRAME_SAMPLING
    };
    Some(
        json!({"title":format!("Share sampled video frames with {agent}?"),"detail":format!("{sampling}{CLEARED}{}",head(&sources,15000))}),
    )
}
impl Chat {
    async fn process_job(
        &self,
        run: &Arc<Run>,
        work: &mut Work,
        settings: &Value,
        later: bool,
    ) -> Result<bool> {
        let job = &work.job;
        if job.cancel.is_cancelled() {
            return Err(anyhow!("Stopped"));
        }
        let mut info = job.info();
        let role = info["role"].s().to_string();
        if later {
            let mut input = json!({"role":role});
            input.set("agent", work.agent.clone());
            work.choice = self.resolve(&input, settings, run.allow_over_quota).await?;
            work.client = self
                .available()
                .into_iter()
                .find(|c| c["id"] == work.choice["provider"] && c["executable"].yes())
                .ok_or_else(|| error(400, "Selected CLI unavailable."))?;
            info.merge(work.choice.clone());
            if job.cancel.is_cancelled() {
                return Err(anyhow!("Stopped"));
            }
        }
        let mut plan = job
            .plan
            .as_ref()
            .map(|p| p.lock().clone())
            .unwrap_or_default();
        if plan.yes() {
            arcs::check_arc_choice(&plan, &run.cwd, &run.project)?;
            info["task"] = json!(assignment(&plan, &role));
            job.state.lock().info = info.clone();
            if let Some(approval) = stage_approval(&plan, &work.choice) {
                job.update("Needs permission", "");
                if !run.approve(&approval, &job.cancel, "", false, 300).await {
                    return Ok(false);
                }
            }
        }
        if job.external {
            let approval = json!({"title":format!("External request · Delegate to {}?",label(&work.choice)),
                "detail":format!("{role}\n{}{EXTERNAL_INFO}",info["task"].s())});
            if !run.approve(&approval, &job.cancel, "", false, 300).await {
                return Ok(false);
            }
        }
        if job.cancel.is_cancelled() {
            return Err(anyhow!("Stopped"));
        }
        let slot = self
            .0
            .slots
            .acquire(&job.id, &job.cancel, |reason| {
                let mut detail = if reason.is_empty() {
                    String::new()
                } else {
                    format!("{reason}. ")
                };
                detail.push_str("Starts automatically when there is room.");
                if !job.cancel.is_cancelled() {
                    job.update("Queued", &detail)
                }
            })
            .await?;
        job.state.lock().slot = Some(slot);
        let project = self.0.store.get(&run.project)?;
        require(
            !project["fixedMode"].yes() || !project["disconnected"].yes(),
            MISSING_PROJECT_STYLE,
        )?;
        let cwd = checked_path(&self.0.store.root, project["folder"].s())?;
        require(
            cwd == run.cwd,
            "The production moved. Reopen it before assigning work.",
        )?;
        let mut mcp = mcp_config(&self.0.store.root, &run.project, &run.review);
        let mode = if run.mode.is_empty() {
            project["mode"].s()
        } else {
            run.mode.as_str()
        };
        tool_env(
            &mut mcp,
            mode,
            &role,
            &run.surface["storyFormat"],
            job,
            &plan,
            self.port(),
        );
        let direction = self.direction(&cwd, &run.project).await;
        let prompt = prompt(&project, &cwd, &info, mode, direction, plan.yes());
        if job.cancel.is_cancelled() {
            return Err(anyhow!("Stopped"));
        }
        require(
            &self.settings()? == settings,
            "Delegation settings changed. Request the job again.",
        )?;
        require(
            !self.0.clients.busy(Some(work.client["id"].s())),
            "The selected client is updating.",
        )?;
        job.state.lock().info["started"] = json!(true);
        job.update("Running", "");
        job.activity();
        job.watch(QUIET);
        let mut input = json!({"cwd":cwd,"executable":work.client["executable"],"mcp":mcp,"prompt":prompt,"model":work.choice["model"],"effort":work.choice["effort"]});
        if plan.yes() {
            input["stage"] = json!(role)
        }
        if !run.allow_over_quota {
            self.0
                .clients
                .guard(&work.client, work.choice["model"].s())
                .await?
        }
        if job.cancel.is_cancelled() {
            return Err(anyhow!("Stopped"));
        }
        self.worker_call(run, job, &input).invoke().await?;
        if job.cancel.is_cancelled() {
            return Err(anyhow!("Stopped"));
        }
        let mut record = {
            let mut state = job.state.lock();
            require(
                !state.reply.trim_matches(js_whitespace).is_empty(),
                "The worker returned no report.",
            )?;
            let reply = std::mem::take(&mut state.reply);
            state.info["report"] = json!(if len(&reply) > 4000 {
                format!("…{}", tail(&reply, 3999))
            } else {
                reply
            });
            let mut record = state.details.clone();
            record.merge(json!({"project":run.project,"info":state.info}));
            record
        };
        if let Some(shared) = &job.plan {
            finish_stage(
                &mut plan,
                &mut record,
                &self.0.store,
                &cwd,
                job.cancel.clone(),
            )
            .await?;
            *shared.lock() = plan;
            job.state.lock().info = record["info"].take();
        }
        Ok(true)
    }
    pub(super) fn schedule(&self, run: Arc<Run>, queue: Vec<Work>, settings: Value) {
        let chat = self.clone();
        tokio::spawn(async move {
            let mut previous_ok = true;
            for (index, mut work) in queue.into_iter().enumerate() {
                if !previous_ok {
                    work.job.cancel.cancel()
                }
                let result = chat
                    .process_job(&run, &mut work, &settings, index > 0)
                    .await;
                let job = &work.job;
                previous_ok = !job.cancel.is_cancelled() && matches!(result, Ok(true));
                if job.cancel.is_cancelled() {
                    job.done("Stopped", "")
                } else {
                    match result {
                        Ok(true) => job.done("Completed", ""),
                        Ok(false) => job.done("Denied", ""),
                        Err(e) => job.done("Failed", &e.to_string()),
                    }
                }
                if job.external {
                    chat.finish_external(&run);
                    let weak = Arc::downgrade(&chat.0);
                    let id = job.id.clone();
                    let closing = chat.0.closing.clone();
                    tokio::spawn(async move {
                        tokio::select! {_=tokio::time::sleep(Duration::from_secs(30*60))=>{},_=closing.cancelled()=>{}}
                        if let Some(inner) = weak.upgrade() {
                            inner.jobs.lock().remove(&id);
                        }
                    });
                }
            }
        });
    }
}

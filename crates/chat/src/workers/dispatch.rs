use super::*;
use storybench_video::plan_iteration;

fn current(run: Option<&Arc<Run>>, token: &str) -> Result<()> {
    check(
        token.is_empty()
            || run.is_some_and(|r| {
                r.token == token && !r.live.lock().ending && !r.cancel.is_cancelled()
            }),
        "That chat turn has ended.",
        409,
    )
}
fn channel(run: Option<&Arc<Run>>, token: &str) -> CancellationToken {
    if !token.is_empty()
        && let Some(run) = run
        && let Some(signal) = &run.live.lock().tool_reads
    {
        return signal.clone();
    }
    CancellationToken::new()
}
fn question_worker(run: Option<&Arc<Run>>, token: &str, started: bool) -> Option<Arc<Job>> {
    run?.live
        .lock()
        .workers
        .iter()
        .find(|job| {
            job.token == token && !job.finished() && (!started || job.info()["started"] == true)
        })
        .cloned()
}
fn optional_owner<'a>(run: Option<&'a Arc<Run>>, token: &str) -> Option<&'a Arc<Run>> {
    run.filter(|_| !token.is_empty())
}

fn agent_list(catalogs: &Value, input: &Value) -> Value {
    let search = input["search"].s().to_lowercase();
    let mut list = vec![];
    for catalog in catalogs.rows() {
        if input.has("provider") && input["provider"] != catalog["id"] {
            continue;
        }
        for model in catalog["models"].rows() {
            let description = format!("{} {}", model["id"].s(), model["name"].s());
            if description.to_lowercase().contains(&search) {
                list.push(json!({"provider":catalog["id"],"model":model["id"],"name":model["name"],"efforts":model["efforts"]}))
            }
        }
    }
    let start = input["offset"].n() as usize;
    let total = list.len();
    let mut result =
        json!({"total":total,"items":list.into_iter().skip(start).take(25).collect::<Vec<_>>()});
    if total > start.saturating_add(25) {
        result["nextOffset"] = json!(start + 25)
    }
    result
}
fn arc_evidence(job: Option<&Arc<Job>>, name: &str, input: &Value) -> Result<Value> {
    let job = job
        .filter(|job| !job.cancel.is_cancelled())
        .ok_or_else(|| error(403, "No visual source access for this job."))?;
    let plan = job
        .plan
        .as_ref()
        .map(|p| p.lock().clone())
        .unwrap_or_default();
    let ctx = &plan["context"];
    let visual = ctx["scope"] == "arcs" && ctx["visual"] == true;
    if name == "arc_evidence" && visual && ctx["from"].yes() && !plan["arc"]["parent"].yes() {
        let mut result = json!({"inputs":{"from":ctx["from"],"sources":plan["sources"]}});
        result["inputs"].set("transcript", plan["version"]["transcript"].clone());
        result.merge(plan["priorDraft"].clone());
        return Ok(result);
    }
    check(
        visual && ctx["glance"] == true,
        "No visual source access for this job.",
        403,
    )?;
    if name == "arc_evidence" {
        return Ok(plan["sources"].clone());
    }
    let mut state = job.state.lock();
    let samples = &mut state.details["samples"];
    for sample in input["samples"].rows() {
        let index = plan["sources"]
            .rows()
            .iter()
            .position(|s| s["path"] == sample["source"])
            .ok_or_else(|| error(403, "The sampled source is outside the job."))?;
        if samples.as_object().map_or(0, |obj| obj.len()) < 48 {
            samples[sample["id"].s()] =
                json!({"id":sample["id"],"sourceIndex":index,"time":sample["time"]});
        }
    }
    Ok(json!({"received":true}))
}

impl Chat {
    fn worker_by_id(&self, project: &str, id: &str) -> Result<Arc<Job>> {
        self.0
            .jobs
            .lock()
            .get(id)
            .filter(|job| job.project == project)
            .cloned()
            .ok_or_else(|| error(404, "Worker unavailable for this production."))
    }

    fn arcs(
        &self,
        owner: Option<&Arc<Run>>,
        token: &str,
        name: &str,
        input: &Value,
    ) -> Result<Value> {
        if name != "story_options" {
            let job = question_worker(owner, token, true);
            if name != "video_arcs" {
                return arc_evidence(job.as_ref(), name, input);
            }
            if let Some(job) = job {
                let plan = job
                    .plan
                    .as_ref()
                    .map(|p| p.lock().clone())
                    .unwrap_or_default();
                let mut state = job.state.lock();
                let mut data = json!({"info":state.info,"plan":plan,"aborted":job.cancel.is_cancelled(),"finished":state.info["finished"]});
                let result = arcs::submit_pitches(&mut data, input)?;
                state.details.drop_key("shortPitches");
                state.details.merge(data.only(&["pitches", "shortPitches"]));
                return Ok(result);
            }
        }
        current(owner, token)?;
        let (mode, label) = if name == "story_options" {
            ("slides", "deck")
        } else {
            ("video", "video")
        };
        let run = optional_owner(owner, token)
            .filter(|r| r.mode == mode)
            .ok_or_else(|| {
                error(
                    403,
                    format!("Open this production in a {label} chat to discuss story options."),
                )
            })?;
        check(
            run.cwd == self.0.store.project_folder(&run.project)?,
            format!("Open this production in a {label} chat to discuss story options."),
            403,
        )?;
        let mut state = run.live.lock();
        let mut data = json!({"cwd":run.cwd,"storyFormat":run.surface["storyFormat"],"mode":run.mode,"provider":run.provider,"model":run.model,
            "workers":state.reports(),"revisedArcs":state.revised_arcs,"version":state.version});
        let result = arcs::discuss_arcs(&mut data, input)?;
        state.revised_arcs = data["revisedArcs"].take();
        state.version = data["version"].as_u64().unwrap_or(state.version);
        Ok(result)
    }

    fn review_receipt(
        &self,
        owner: Option<&Arc<Run>>,
        token: &str,
        input: &Value,
    ) -> Result<Value> {
        let job = question_worker(owner, token, true)
            .filter(|j| j.info()["role"] == "review" && j.plan.is_some())
            .ok_or_else(|| error(403, "Unexpected review evidence."))?;
        {
            let plan = job.plan.as_ref().unwrap().lock();
            check(
                plan["context"]["name"] == input["render"] && plan["sha256"] == input["sha256"],
                "Unexpected review evidence.",
                403,
            )?;
        }
        let mut state = job.state.lock();
        let mut frames = state.details["receipt"]["frames"].rows().to_vec();
        for frame in input["frames"].rows() {
            unique(&mut frames, frame.clone())
        }
        frames.truncate(100);
        state.details["receipt"] = input.clone();
        state.details["receipt"]["frames"] = Value::Array(frames);
        Ok(json!({"received":true}))
    }

    async fn ask_creator(
        &self,
        owner: Option<&Arc<Run>>,
        token: &str,
        input: &Value,
    ) -> Result<Value> {
        let run = optional_owner(owner, token)
            .filter(|r| !r.live.lock().ending)
            .ok_or_else(|| error(409, "This conversation is no longer active."))?;
        let worker = question_worker(owner, token, false);
        check(
            worker.is_some() || token == run.token,
            "This question is outside the active turn.",
            403,
        )?;
        let answer = if let Some(job) = worker {
            let _idle = job.idle();
            run.ask(input, &job.cancel, &job.label(), 40).await
        } else {
            run.ask(input, &run.cancel, "", 40).await
        };
        Ok(if answer.yes() {
            json!({"answers":answer})
        } else {
            json!({"unanswered":true,"instruction":UNANSWERED})
        })
    }

    async fn canva(&self, owner: Option<&Arc<Run>>, token: &str, input: &Value) -> Result<Value> {
        let run = optional_owner(owner, token)
            .filter(|r| r.canva.yes() && r.live.lock().tool_reads.is_some())
            .ok_or_else(|| error(403, "Canva is unavailable for this turn."))?;
        let cancel = channel(owner, token);
        if input.has("parameters") {
            require(input["operation"].yes(), "Choose a Canva operation.")?;
            let question = json!({"title":format!("Allow Canva · {}?",input["operation"].s()),"detail":serde_json::to_string_pretty(&input["parameters"])?});
            check(
                run.approve(&question, &cancel, "", true, 90).await && !cancel.is_cancelled(),
                "Canva request denied or expired.",
                403,
            )?;
        }
        tokio::select! {
            _=cancel.cancelled()=>Err(anyhow!("Stopped")),
            result=self.0.host.call("canva",json!({"turn":run.id,"connection":run.canva,"input":input}))=>result
        }
    }

    async fn wait_for_workers(
        &self,
        owner: Option<&Arc<Run>>,
        token: &str,
        input: &Value,
        window: Option<Duration>,
    ) -> Result<Value> {
        let run = optional_owner(owner, token)
            .filter(|r| !r.live.lock().session.is_empty())
            .ok_or_else(|| error(400, "Use agent_status outside a resumable sidebar session."))?;
        let signal = channel(owner, token);
        if signal.is_cancelled() {
            return Err(anyhow!("Stopped"));
        }
        let (group, previous, steers) = {
            let mut state = run.live.lock();
            require(
                state.waiting.is_none(),
                "A wait is already scheduled. End this response now.",
            )?;
            let group = if let Some(ids) = input.get("workerIds") {
                let mut seen = HashSet::new();
                ids.rows()
                    .iter()
                    .filter(|id| seen.insert(id.s()))
                    .map(|id| self.worker_by_id(&run.project, id.s()))
                    .collect::<Result<Vec<_>>>()?
            } else {
                state
                    .workers
                    .iter()
                    .filter(|job| !job.state.lock().collected)
                    .cloned()
                    .collect()
            };
            check(
                group
                    .iter()
                    .all(|job| job.owner.ptr_eq(&Arc::downgrade(run))),
                "That job belongs to another turn.",
                403,
            )?;
            if group.iter().all(|job| job.finished()) {
                return Ok(json!({"paused":false,"workers":results(&group,true)}));
            }
            state.waiting = Some(group.clone());
            let previous = state.status.clone();
            state.status("Waiting for workers");
            (group, previous, state.steers.len())
        };
        let duration = window.unwrap_or_else(|| {
            Duration::from_secs(if run.provider == "claude" { 40 } else { 210 })
        });
        let quiet = wait(run, &group, &signal, Some(duration), true).await?;
        if signal.is_cancelled() {
            return Err(anyhow!("Stopped"));
        }
        current(owner, token)?;
        let mut state = run.live.lock();
        let done = group.iter().all(|job| job.finished());
        if !done && !quiet.is_empty() {
            return Ok(
                json!({"paused":true,"workers":delays(&quiet),"instruction":prompts::QUIET}),
            );
        }
        if done || state.has_inbox() || state.steers.len() > steers {
            state.waiting = None;
            if state.status == "Waiting for workers" {
                state.status = previous
            }
            state.version += 1;
            let mut response = json!({"paused":false,"workers":results(&group,done)});
            if !done {
                response["instruction"] = json!(WORKERS_CONTINUE)
            }
            return Ok(response);
        }
        Ok(json!({"paused":true,"instruction":PAUSE}))
    }
    async fn status_job(
        &self,
        owner: Option<&Arc<Run>>,
        token: &str,
        session: &str,
        name: &str,
        input: &Value,
    ) -> Result<Value> {
        let job = self.worker_by_id(input["projectId"].s(), input["workerId"].s())?;
        let run = job.owner.upgrade();
        let permitted = if token.is_empty() {
            job.external && job.session == session
        } else {
            run.as_ref().is_some_and(|r| r.token == token)
        };
        check(permitted, "That job belongs to another connection.", 403)?;
        let signal = channel(owner, token);
        if signal.is_cancelled() {
            return Err(anyhow!("Stopped"));
        }
        if name == "cancel_agent" {
            job.stop()
        }
        if input["waitSeconds"].n() > 0
            && !job.finished()
            && let Some(run) = run
        {
            wait(
                &run,
                std::slice::from_ref(&job),
                &signal,
                Some(Duration::from_secs(input["waitSeconds"].n() as u64)),
                false,
            )
            .await?;
        }
        if signal.is_cancelled() {
            return Err(anyhow!("Stopped"));
        }
        if job.finished() {
            job.state.lock().collected = true
        }
        let mut result = job.result(false);
        if !token.is_empty()
            && owner.is_some_and(|r| !r.live.lock().session.is_empty())
            && !job.finished()
        {
            result["instruction"] = json!(WORKER_NOTICE)
        }
        Ok(result)
    }
    async fn iteration(
        &self,
        owner: Option<&Arc<Run>>,
        token: &str,
        session: &str,
        project: &Value,
        mut input: Value,
        settings: Value,
    ) -> Result<Value> {
        let run = optional_owner(owner, token)
            .filter(|r| r.mode == "video" && !r.live.lock().session.is_empty())
            .ok_or_else(|| error(403, "Use a resumable video chat."))?;
        let cwd = checked_path(&self.0.store.root, project["folder"].s())?;
        check(
            run.cwd == cwd,
            "The production moved. Reopen it first.",
            409,
        )?;
        if !input.has("storyFormat") {
            input.set("storyFormat", run.surface["storyFormat"].clone())
        }
        if input["scope"] != "arcs"
            && input["storyFormat"].as_str().unwrap_or("long")
                == run.surface["storyFormat"].as_str().unwrap_or("long")
            && !input.has("episode")
        {
            input.set("episode", run.surface["episode"].clone())
        }
        let mut plan =
            plan_iteration(&cwd, project, &input, &run.review, run.cancel.clone()).await?;
        if plan["base"].yes() && plan["briefRevision"] == plan["base"]["manifest"]["briefRevision"]
        {
            let prior = self.prior_direction(&run.project, &plan["base"]["manifest"])?;
            plan.set("prior", prior)
        }
        let agents = &input["agents"];
        let route = &settings;
        let stages = futures_util::future::try_join_all(plan["roles"].rows().iter().map(
            |role| async move {
                let agent = agents[role.s()].clone();
                let mut query = json!({"role":role});
                query.set("agent", agent.clone());
                let choice = self.resolve(&query, route, run.allow_over_quota).await?;
                let client = self
                    .available()
                    .into_iter()
                    .find(|c| {
                        c["id"] == choice["provider"]
                            && c["executable"].yes()
                            && !self.0.clients.busy(Some(c["id"].s()))
                    })
                    .ok_or_else(|| error(400, "Selected CLI unavailable."))?;
                Ok::<_, anyhow::Error>((role.clone(), choice, agent, client))
            },
        ))
        .await?;
        current(self.active(&run.project).as_ref(), token)?;
        let iteration = uuid();
        let mut queue = vec![];
        let mut response = vec![];
        let shared = Arc::new(Mutex::new(plan.clone()));
        {
            let mut state = run.live.lock();
            check(
                !self.closing()
                    && !self.changing()
                    && !state
                        .workers
                        .iter()
                        .any(|j| !j.finished() || j.info()["scope"] == "arcs")
                    && !state.revised_arcs.yes()
                    && state.waiting.is_none()
                    && !state.ending
                    && !run.cancel.is_cancelled(),
                "Finish other jobs before starting an iteration.",
                409,
            )?;
            check(
                state.workers.len() + stages.len() <= 40,
                "This turn has reached its worker limit.",
                409,
            )?;
            for (role, choice, agent, client) in stages {
                let mut info = json!({"workerId":uuid(),"iterationId":iteration,"scope":input["scope"],"render":input["name"],
                    "briefReused":plan["briefRevision"].yes(),"role":role,"task":format!("{} · {}",role.s(),input["name"].s()),"status":"Queued","started":false,"finished":false});
                info.merge(choice.clone());
                let job = Job::new(run, session, info, Some(shared.clone()));
                response.push(json!({"workerId":job.id,"role":role,"model":choice["model"]}));
                state.workers.push(job.clone());
                self.0.jobs.lock().insert(job.id.clone(), job.clone());
                queue.push(Work {
                    job,
                    client,
                    choice,
                    agent,
                });
            }
            state.version += 1;
        }
        self.schedule(run.clone(), queue, settings);
        let suffix = if input["scope"] == "arcs" {
            WAIT_ARCS
        } else {
            " Omit workerIds."
        };
        let mut result = json!({"iterationId":iteration,"briefReused":plan["briefRevision"].yes(),"stages":response,"instruction":format!("{WORKER_NOTICE}{suffix}")});
        result.set("brief", plan["context"]["brief"].clone());
        Ok(result)
    }

    async fn delegate(
        &self,
        owner: Option<&Arc<Run>>,
        token: &str,
        session: &str,
        p: &Value,
        input: &Value,
        settings: Value,
    ) -> Result<Value> {
        let project = input["projectId"].s();
        let choice = self
            .resolve(
                &input.only(&["role", "agent"]),
                &settings,
                owner.is_some_and(|run| run.allow_over_quota),
            )
            .await
            .map_err(|e| {
                if input.has("agent") {
                    e
                } else {
                    anyhow!("{e} Handle this job in the lead session.")
                }
            })?;
        let client = self
            .available()
            .into_iter()
            .find(|c| {
                c["id"] == choice["provider"]
                    && c["executable"].yes()
                    && !self.0.clients.busy(Some(c["id"].s()))
            })
            .ok_or_else(|| error(400, "Selected CLI unavailable. Refresh the agent settings."))?;
        let cwd = checked_path(&self.0.store.root, p["folder"].s())?;
        check(
            !self.closing() && !self.changing(),
            "Storybench is busy.",
            409,
        )?;
        let active = self.active(project);
        current(active.as_ref(), token)?;
        let external = token.is_empty();
        let run = if external {
            self.start_external(project, &cwd, session, input["task"].s(), &p["revision"])?
        } else {
            active.ok_or_else(|| error(409, "That chat turn has ended."))?
        };
        let job;
        let mut result;
        {
            let mut state = run.live.lock();
            check(
                !state.ending && !run.cancel.is_cancelled(),
                "That chat turn has ended.",
                409,
            )?;
            check(
                !state
                    .workers
                    .iter()
                    .any(|j| j.plan.is_some() && !j.finished()),
                "Finish the active video iteration first.",
                409,
            )?;
            check(
                !state.revised_arcs.yes()
                    && !state.workers.iter().any(|j| j.info()["scope"] == "arcs"),
                "Discuss the current options before delegating again.",
                409,
            )?;
            require(
                run.cwd == cwd,
                "The production folder changed. Reopen it first.",
            )?;
            check(
                state.workers.iter().filter(|j| !j.finished()).count() < 8,
                "Worker limit reached. Wait for worker results before dispatching more.",
                409,
            )?;
            check(
                state.workers.len() < 40,
                "This turn has reached its worker limit.",
                409,
            )?;
            let mut info = json!({"workerId":uuid(),"role":input["role"],"task":input["task"],"status":if external{"Needs permission"}else{"Starting"},"started":false,"finished":false});
            info.merge(choice.clone());
            job = Job::new(&run, session, info, None);
            state.workers.push(job.clone());
            self.0.jobs.lock().insert(job.id.clone(), job.clone());
            state.version += 1;
            result = job.result(false);
            if !external && !state.session.is_empty() {
                result["instruction"] = json!(WORKER_NOTICE)
            }
        }
        self.schedule(
            run,
            vec![Work {
                job,
                choice,
                client,
                agent: input["agent"].clone(),
            }],
            settings,
        );
        Ok(result)
    }

    pub async fn dispatch(&self, data: Value) -> Result<Value> {
        self.worker_request(data, None).await
    }

    pub(crate) async fn worker_request(
        &self,
        data: Value,
        window: Option<Duration>,
    ) -> Result<Value> {
        let name = data["name"].s();
        let token = data["token"].s();
        let session = data["session"].s();
        require(
            data.fields(&["root", "session", "token", "name", "args"])
                && data["root"].is_string()
                && uuid_ok(session)
                && (!data.has("token") || uuid_ok(token))
                && data["name"].is_string()
                && data.has("args"),
            "Invalid delegation request.",
        )?;
        check(
            data["root"] == self.0.store.root.to_string_lossy().as_ref()
                && !self.closing()
                && !self.changing(),
            "Open the matching Storybench library.",
            409,
        )?;
        let input = request::parse(name, data["args"].clone())?;
        let project = input["projectId"].s();
        let owner = self.active(project);
        let run = owner.as_ref();
        match name {
            "worker_progress" => {
                let job = question_worker(run, token, true)
                    .filter(|job| !job.cancel.is_cancelled())
                    .ok_or_else(|| error(403, "No active progress channel for this worker."))?;
                job.activity();
                return Ok(json!({"received":true}));
            }
            "video_arcs" | "story_options" | "arc_evidence" | "scout_receipt" => {
                return self.arcs(run, token, name, &input);
            }
            "review_receipt" => return self.review_receipt(run, token, &input),
            "ask_creator" => return self.ask_creator(run, token, &input).await,
            _ => {}
        }
        current(run, token)?;
        match name {
            "record_observation" => {
                let r = optional_owner(run, token)
                    .filter(|r| {
                        r.live
                            .lock()
                            .tool_reads
                            .as_ref()
                            .is_some_and(|s| !s.is_cancelled())
                    })
                    .ok_or_else(|| error(403, "Only the current sidebar lead can learn."))?;
                return self.observe(r, &input).await;
            }
            "canva" => return self.canva(run, token, &input).await,
            "wait_for_workers" => return self.wait_for_workers(run, token, &input, window).await,
            "agent_status" | "cancel_agent" => {
                return self.status_job(run, token, session, name, &input).await;
            }
            _ => {}
        }
        let p = self.0.store.get(project)?;
        if matches!(name, "delegation_plan" | "available_agents") {
            let plan = self.plan(false).await?;
            if name == "available_agents" {
                return Ok(agent_list(&plan["catalogs"], &input));
            }
            let roles: Vec<_> = plan["roles"]
                .rows()
                .iter()
                .filter(|r| r["id"] != "lead")
                .collect();
            return Ok(
                json!({"preset":plan["preset"],"roles":roles,"limit":8,"device":self.0.slots.status(),"warnings":plan["warnings"],"externalApproval":token.is_empty()}),
            );
        }
        if let Some(run) = run {
            let state = run.live.lock();
            check(
                !state.revised_arcs.yes()
                    && !state.workers.iter().any(|j| j.info()["scope"] == "arcs"),
                DISCUSS,
                409,
            )?;
        }
        let settings = self.settings()?;
        if name == "delegate_iteration" {
            self.iteration(run, token, session, &p, input, settings)
                .await
        } else {
            self.delegate(run, token, session, &p, &input, settings)
                .await
        }
    }
}

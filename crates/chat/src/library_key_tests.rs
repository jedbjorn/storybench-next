use super::*;

struct LibraryHost;

#[async_trait::async_trait]
impl Host for LibraryHost {
    async fn call(&self, op: &str, _: Value) -> Result<Value> {
        assert_eq!(op, "admin-handoff");
        Ok(json!({"label":"Library","brief":""}))
    }
}

#[tokio::test]
async fn reopens_windows_history_and_preferences() -> Result<()> {
    for (canonical, key) in [
        (r"\\?\D:\Studio α", r"D:\Studio α"),
        (r"\\?\UNC\studio\Share\Library", r"\\studio\Share\Library"),
    ] {
        let home = tempfile::tempdir()?;
        let state = home.path().join(".local/state/storybench-next");
        fs::create_dir_all(&state)?;
        let db = Connection::open(state.join("chats.sqlite"))?;
        db.execute_batch(include_str!("history.sql"))?;
        db.execute(
            "INSERT INTO chat_preferences(library,tool_permissions) VALUES(?,'ask')",
            [key],
        )?;
        db.execute(
            "INSERT INTO chats(id,library,project,folder,provider,model,title,session,updated)
             VALUES('old',?1,'library',?1,'claude','','Draft','old-session',1)",
            [key],
        )?;
        db.execute_batch(
            "INSERT INTO turns(id,chat,message,context,reply) VALUES('turn','old','Hello','Library','Saved reply');
             INSERT INTO chat_routes(chat,selection) VALUES('old','selection');
             INSERT INTO chat_overrides(chat,choice) VALUES('old','{\"model\":\"saved\"}');",
        )?;
        drop(db);

        // Only the identity is synthetic. Library chat reads and queueing never
        // open the Windows directory or start a provider.
        let mut store = Store::new(home.path().join("Library"))?;
        let open =
            |store| Chat::with_env(store, home.path().into(), Arc::new(LibraryHost), Env::new());
        let other = open(store.clone());
        let empty = other.read("library", None, None)?;
        assert_eq!(empty["toolPermissions"], "allow");
        assert_eq!(empty["threads"], json!([]));
        other.close();

        store.root = canonical.into();
        let chat = open(store);
        let history = chat.action("library", json!({"action":"read"})).await?;
        assert_eq!(history["toolPermissions"], "ask");
        assert_eq!(history["current"], "old");
        assert_eq!(history["turns"][0]["reply"], "Saved reply");
        assert_eq!(history["override"]["model"], "saved");
        let queued = chat
            .action(
                "library",
                json!({
                    "action":"queue","id":"old","text":"Continue","surface":{"mode":"library"}
                }),
            )
            .await?;
        assert_eq!(queued["queue"][0]["text"], "Continue");
        chat.action(
            "library",
            json!({"action":"set-permissions","toolPermissions":"allow"}),
        )
        .await?;
        chat.history(|db| {
            assert_eq!(chat.find(db, "library", "old")?["session"], "old-session");
            let prefs = history::rows(db, "SELECT * FROM chat_preferences", [])?;
            assert_eq!(prefs, [json!({"library":key,"tool_permissions":"allow"})]);
            Ok(())
        })?;
    }
    Ok(())
}

#[tokio::test]
async fn external_chat_and_costs_preserve_the_canonical_worker_root() -> Result<()> {
    let home = tempfile::tempdir()?;
    let mut store = Store::new(home.path().join("Library"))?;
    let canonical = r"\\?\d:\Studio";
    let cwd = Path::new(r"\\?\d:\Studio\Draft");
    store.root = canonical.into();
    let chat = Chat::with_env(store, home.path().into(), Arc::new(LibraryHost), Env::new());
    let session = uuid();
    let run = chat.start_external("project", cwd, &session, "Review", &Value::Null)?;
    assert_eq!(run.cwd, cwd);
    chat.finish_external(&run);
    chat.history(|db| {
        let row = chat.find(db, "project", &run.chat)?;
        assert_eq!(row["library"], r"d:\Studio");
        assert_eq!(row["folder"], r"d:\Studio\Draft");
        let cost = history::one(db, "SELECT library FROM cost_runs WHERE turn=?", [&run.id])?;
        assert_eq!(cost["library"], r"d:\Studio");
        Ok(())
    })?;

    // The local MCP sends Store::root. Its lookup should reach the missing
    // worker (404), while another library still fails the root check (409).
    let mut request = json!({"root":canonical,"session":session,"name":"agent_status",
        "args":{"projectId":"project","workerId":uuid()}});
    assert_eq!(
        status(&chat.dispatch(request.clone()).await.unwrap_err()),
        404
    );
    request["root"] = json!(r"\\?\d:\Other");
    assert_eq!(status(&chat.dispatch(request).await.unwrap_err()), 409);
    Ok(())
}

#[test]
fn leaves_other_path_spellings_alone() {
    for path in [
        r"D:\Studio",
        r"\\server\share\Studio",
        r"\\?\Volume{0123}\Studio",
        r"\\?\D:relative",
        r"/home/user/\\?\D:\Studio",
    ] {
        assert_eq!(history_path(Path::new(path)), path);
    }
}

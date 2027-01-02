use super::*;
use crate::audio::Signal;
use comparison::compare_versions;
use tokio_util::sync::CancellationToken;

#[test]
fn selected_frames_keep_request_order_and_resolve_half_open_cuts() {
    let manifest = json!({
        "settings": {"fps": 30},
        "frames": 60,
        "cuts": [{"frames": [0, 10]}, {"frames": [10, 60]}]
    });
    let output_rows = [json!({"id": "opening"}), json!({"id": "ending"})];
    let times = json!([0.3333333333, 0, 0.35]);
    assert_eq!(select_frames(&times, &manifest, None), [10, 0]);
    assert_eq!(
        sample_row(9, &manifest, &output_rows).unwrap()["id"],
        "opening"
    );
    assert_eq!(
        sample_row(10, &manifest, &output_rows).unwrap()["id"],
        "ending"
    );
    assert_eq!(
        sample_row(60, &manifest, &output_rows)
            .unwrap_err()
            .to_string(),
        "Time outside draft."
    );
}

#[test]
fn focus_frames_use_both_sides_of_changed_joins_and_fall_back_to_proofs() {
    let manifest = json!({
        "settings": {"fps": 25},
        "frames": 125,
        "proofs": [{"frame": 6}, {"frame": 12}, {"frame": 22}, {"frame": 108}]
    });
    let mut comparison =
        json!({"removed": 0, "orderChanged": false, "examples": [{"output": [0, 4]}]});
    assert_eq!(focus_frames(&manifest, Some(&comparison)), [0, 99, 100]);
    comparison["examples"][0]["output"] = json!([4, 5]);
    assert_eq!(focus_frames(&manifest, Some(&comparison)), [99, 100, 124]);
    comparison["orderChanged"] = json!(true);
    assert_eq!(focus_frames(&manifest, Some(&comparison)), [6, 22, 108]);
    comparison["orderChanged"] = json!(false);
    comparison["removed"] = json!(1);
    assert_eq!(focus_frames(&manifest, Some(&comparison)), [6, 22, 108]);
    let mut without_proofs = manifest.clone();
    without_proofs["proofs"] = json!([]);
    assert_eq!(focus_frames(&without_proofs, None), [62]);
    without_proofs["proofs"] = json!([{"frame": 6}, {"frame": 22}]);
    assert_eq!(focus_frames(&without_proofs, None), [6, 22]);
}

#[test]
fn comparison_checks_bound_pictures_frame_counts_and_effective_settings() {
    let before = json!({
        "version": {"revision": 1, "segments": [
            {"id": "a", "src": [2, 3], "sourceIndex": 0},
            {"id": "b", "duration": 1},
            {"id": "c", "src": [5, 6], "sourceIndex": 0}
        ]},
        "rows": [
            {"id": "a", "index": 0, "src": [2, 3], "sourceIndex": 0, "output": [0, 1]},
            {"id": "b", "index": 1, "duration": 1, "output": [1, 2]},
            {"id": "c", "index": 2, "src": [5, 6], "sourceIndex": 0, "output": [2, 3]}
        ],
        "manifest": {
            "frames": 75,
            "settings": {"fps": 25, "width": 320, "layouts": [
                {"segment": "a", "mute": true}, {"segment": "b", "picture": "Assets/p.png"}
            ]},
            "pictures": [{"path": "Assets/p.png", "fingerprint": "old"}],
            "cuts": [{"frames": [0, 25]}, {"frames": [25, 50]}, {"frames": [50, 75]}]
        }
    });
    let mut current = before.clone();
    current["manifest"]["pictures"][0]["fingerprint"] = json!("new");
    current["manifest"]["settings"]["layouts"][0] = json!({"mute": true, "segment": "a"});
    current["manifest"]["cuts"][2]["frames"] = json!([50, 76]);
    current["rows"][2]["output"] = json!([2, 3.04]);
    let comparison = compare_versions("before", &before, &current);
    assert_eq!(comparison["unchanged"], 1);
    assert_eq!(comparison["changed"], 2);
    assert_eq!(
        comparison["examples"],
        json!([
            {"id": "b", "was": 1, "now": 1, "output": [1, 2], "treatmentChanged": true},
            {"id": "c", "was": [5, 6], "now": [5, 6], "sourceIndex": 0, "previousSourceIndex": 0, "output": [2, 3.04]}
        ])
    );
    current["manifest"]["settings"]["width"] = json!(480);
    current["version"]["source"] = json!({"path": "Source/new.mp4", "fingerprint": "new"});
    let comparison = compare_versions("before", &before, &current);
    assert_eq!(comparison["settingsChanged"], json!(["width"]));
    assert_eq!(comparison["inputsChanged"], json!(["source"]));
    assert_eq!(comparison["changed"], 3);
}

#[test]
fn comparison_omits_previous_fields_for_inserts_and_counts_removed_segments() {
    let before = json!({
        "version": {"revision": 1, "segments": [
            {"id": "a", "src": [2, 3], "sourceIndex": 0},
            {"id": "b", "src": [3, 4], "sourceIndex": 1},
            {"id": "c", "src": [4, 5], "sourceIndex": 1}
        ]},
        "rows": [
            {"id": "a", "index": 0, "src": [2, 3], "sourceIndex": 0, "output": [0, 1]},
            {"id": "b", "index": 1, "src": [3, 4], "sourceIndex": 1, "output": [1, 2]},
            {"id": "c", "index": 2, "src": [4, 5], "sourceIndex": 1, "output": [2, 3]}
        ],
        "manifest": {
            "frames": 75, "settings": {"fps": 25},
            "cuts": [{"frames": [0, 25]}, {"frames": [25, 50]}, {"frames": [50, 75]}]
        }
    });
    let mut current = before.clone();
    current["version"]["revision"] = json!(2);
    current["version"]["segments"] = json!([
        {"id": "c", "src": [4, 5], "sourceIndex": 0},
        {"id": "new", "src": [8, 9], "sourceIndex": 1},
        {"id": "a", "src": [2, 3], "sourceIndex": 0}
    ]);
    current["rows"] = json!([
        {"id": "c", "index": 0, "src": [4, 5], "sourceIndex": 0, "output": [0, 1]},
        {"id": "new", "index": 1, "src": [8, 9], "sourceIndex": 1, "output": [1, 2]},
        {"id": "a", "index": 2, "src": [2, 3], "sourceIndex": 0, "output": [2, 3]}
    ]);
    let comparison = compare_versions("before", &before, &current);
    assert_eq!(comparison["orderChanged"], true);
    assert_eq!(comparison["removed"], 1);
    assert_eq!(comparison["examples"][0]["previousSourceIndex"], 1);
    assert_eq!(
        comparison["examples"][1],
        json!({"id": "new", "now": [8, 9], "sourceIndex": 1, "output": [1, 2]})
    );
}

#[test]
fn audio_join_evidence_prioritizes_changes_and_omits_unmeasurable_peaks() {
    let signal: Signal = serde_json::from_value(json!({
        "algorithm": 2, "step": 0.02, "duration": 18, "levels": vec![-960; 1800]
    }))
    .unwrap();
    let rows = (0..15)
        .map(|start| json!({"output": [start, start + 1]}))
        .collect::<Vec<_>>();
    let comparison = json!({"examples": [{"output": [20, 8]}, {"output": [8, 9]}]});
    let evidence = join_evidence(&signal, &rows, Some(&comparison)).unwrap();
    assert_eq!(evidence["count"], 17);
    assert_eq!(evidence["samples"].as_array().unwrap().len(), 12);
    assert_eq!(evidence["samples"][0], json!({"time": 20}));
    assert_eq!(
        evidence["samples"][1],
        json!({"time": 8, "peakDb": -96, "quiet": [7, 9]})
    );
    assert_eq!(evidence["samples"][2]["time"], 9);
    assert_eq!(evidence["samples"][3]["time"], 0);
}

#[test]
fn claim_evidence_is_inferred_from_contained_citations_and_unmuted_cuts() {
    let entries = json!([
        {"kind": "claim", "text": "Claim", "cite": [{"start": 2, "end": 3}, {"start": 6, "end": 7}]},
        {"kind": "private", "cite": [{"start": 20, "end": 21}, {"start": 25, "end": 26}]},
        {"kind": "avoid", "cite": [{"start": 30, "end": 31}]},
        {"kind": "correction", "text": "Missing correction", "cite": [{"start": 2, "end": 7}],
         "supersedes": [{"start": 50, "end": 51}]}
    ]);
    let output_rows = json!([
        {"id": "muted", "src": [1, 3]}, {"id": "a", "src": [2, 3]},
        {"id": "insert", "duration": 2}, {"id": "partial", "src": [2.5, 3.5]},
        {"id": "b", "src": [1, 3]}, {"id": "c", "src": [6, 7]},
        {"id": "d", "src": [6, 8]}, {"id": "e", "src": [6, 8]}
    ]);
    let mut manifest = json!({"audio": "alternate", "cuts": [{"id": "muted", "mute": true}]});
    let claims = coverage(rows(&entries), rows(&output_rows), &manifest);
    assert_eq!(
        json!(claims),
        json!([
            {"kind": "claim", "text": "Claim", "coveredBy": ["a", "b", "c", "d"]},
            {"kind": "correction", "text": "Missing correction", "coveredBy": []}
        ])
    );
    assert_eq!(exclusions_checked(rows(&entries)), 4);
    manifest["audio"] = json!("silence");
    assert_eq!(
        coverage(rows(&entries), rows(&output_rows), &manifest)[0]["coveredBy"],
        json!([])
    );
}

#[test]
fn glance_uses_ordered_distinct_midpoints_from_public_citations() {
    let saved = json!({"entries": [
        {"text": "Public", "cite": [{"start": 9, "end": 11}, {"start": 1, "end": 3}, {"start": 4, "end": 6}]},
        {"text": "Public correction", "cite": [{"start": 3, "end": 7}, {"start": 6, "end": 8}]},
        {"kind": "avoid", "cite": [{"start": 30, "end": 40}]},
        {"kind": "private", "cite": [{"start": 0, "end": 1}]}
    ]});
    assert_eq!(glance_times(&saved), [2.0, 7.0, 10.0]);
}

#[tokio::test]
async fn cancellation_interrupts_an_in_flight_frame_capture() {
    let cancel = CancellationToken::new();
    let run = Run::new(cancel.clone());
    let started = tokio::sync::Notify::new();
    let decode = decode_image(&run, async {
        started.notify_one();
        std::future::pending().await
    });
    let stop = async {
        started.notified().await;
        cancel.cancel();
    };
    let (decoded, ()) = tokio::join!(decode, stop);
    assert_eq!(storybench_core::status(&decoded.unwrap_err()), 499);
}

#[tokio::test]
async fn alternate_audio_level_evidence_flags_missing_and_over_one_db() -> Result<()> {
    let temp = tempfile::Builder::new()
        .prefix("storybench-review-audio-")
        .tempdir()?;
    let output = std::process::Command::new("ffmpeg")
        .env_clear()
        .envs(storybench_core::runtime_env())
        .current_dir(temp.path())
        .args([
            "-v",
            "error",
            "-nostdin",
            "-f",
            "lavfi",
            "-i",
            "aevalsrc=0.1:s=16000:d=1",
            "-c:a",
            "pcm_s16le",
            "mix.wav",
        ])
        .output()?;
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let input = capture_video_input(temp.path(), "mix.wav", "audio")?;
    let mut current = json!({
        "version": {"audio": input},
        "manifest": {"audio": "alternate", "cuts": [{}, {}, {}, {"mute": true}, {}]},
        "rows": [
            {"id": "within", "src": [0, 0.2], "output": [0, 0.2]},
            {"id": "over", "src": [0.2, 0.4], "output": [0.2, 0.4]},
            {"id": "missing", "src": [0.4, 0.6], "output": [0.4, 0.6]},
            {"id": "muted", "src": [0.6, 0.8], "output": [0.6, 0.8]},
            {"id": "insert", "duration": 0.2, "output": [0.8, 1]}
        ]
    });
    let levels: Vec<_> = [-190; 20].into_iter().chain([-211; 20]).collect();
    let output: Signal = serde_json::from_value(json!({
        "algorithm": 2, "step": 0.02, "duration": 0.4, "levels": levels
    }))?;
    let cancel = CancellationToken::new();
    assert_eq!(
        level_comparison(temp.path(), &current, &output, &cancel).await?,
        json!({"track": "alternate", "checked": 3, "maxAbsRmsDeltaDb": 1.1,
            "overOneDbOrMissing": 2, "examples": [{"id": "over", "deltaDb": -1.1}, {"id": "missing", "deltaDb": null}]})
    );
    current["manifest"]["audio"] = json!("silence");
    assert_eq!(
        level_comparison(temp.path(), &current, &output, &cancel).await?,
        json!({"track": "silence", "checked": 0})
    );
    Ok(())
}

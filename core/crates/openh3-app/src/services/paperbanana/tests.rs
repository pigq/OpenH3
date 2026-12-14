use super::*;

#[test]
fn input_is_strict_and_plot_execution_requires_consent() {
    assert!(serde_json::from_value::<Action>(json!({"action":"quote","endpoint":"https://invalid"})).is_err());
    assert!(
        serde_json::from_value::<Action>(
            json!({"action":"run","quote_id":"x","content_file":"c","caption_file":"t","image_model":"other"})
        )
        .is_err()
    );
    let job = Job::new(Task::Plot, false, true);
    assert_eq!(job.budget(), (8, 0));
    assert_eq!(Job::new(Task::Plot, true, true).budget(), (91, 0));
    assert_eq!(job.consent(false), Err("PLOT_CONSENT_REQUIRED"));
    assert_eq!(Job::new(Task::Diagram, false, true).budget(), (5, 3));
    assert_eq!(Job::new(Task::Diagram, true, true).budget(), (51, 40));
}

#[tokio::test]
async fn files_stay_in_the_current_workspace_and_runs_are_fresh() {
    let temp = tempfile::tempdir().unwrap();
    let workspace = temp.path().join("workspace");
    std::fs::create_dir(&workspace).unwrap();
    std::fs::write(temp.path().join("private"), "hidden").unwrap();
    std::fs::write(workspace.join("input.txt"), "\u{feff}图表").unwrap();
    assert_eq!(read_input(&workspace, "input.txt", 100).await.unwrap(), "图表");
    assert!(read_input(&workspace, "../private", 100).await.is_err());
    assert!(read_input(&workspace, "input.txt", 1).await.is_err());
    assert_ne!(
        new_output(&workspace).await.unwrap(),
        new_output(&workspace).await.unwrap()
    );
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(temp.path().join("private"), workspace.join("link")).unwrap();
        assert!(read_input(&workspace, "link", 100).await.is_err());
    }
}

#[test]
fn pipe_frames_cannot_change_the_account_model_or_route() {
    for invalid in [
        json!({"kind":"image","model":"other","references":[],"prompt":"draw"}),
        json!({"kind":"text","system":"rules","prompt":"draw","url":"other"}),
        json!({"kind":"video","prompt":"draw"}),
    ] {
        assert!(serde_json::from_value::<Frame>(invalid).is_err());
    }
}

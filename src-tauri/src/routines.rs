use tauri_plugin_opener::OpenerExt;

#[tauri::command]
pub async fn run_workspace_routine(
    app: tauri::AppHandle,
    targets: Vec<String>,
) -> Result<usize, String> {
    let mut launched = 0usize;

    for raw in targets {
        let trimmed = raw.trim().trim_matches('"').trim();
        if trimmed.is_empty() {
            continue;
        }
        let lower = trimmed.to_ascii_lowercase();
        let res = if lower.starts_with("http://") || lower.starts_with("https://") {
            app.opener().open_url(trimmed, None::<&str>)
        } else {
            let path_owned = trimmed.to_string();
            let focused = tauri::async_runtime::spawn_blocking(move || {
                crate::window_focus::try_focus(&path_owned)
            })
            .await
            .unwrap_or(false);
            if focused {
                launched += 1;
                continue;
            }
            app.opener().open_path(trimmed, None::<&str>)
        };

        match res {
            Ok(()) => launched += 1,
            Err(err) => eprintln!("Slate routine: failed to launch '{trimmed}': {err}"),
        }
    }

    Ok(launched)
}

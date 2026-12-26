mod agent;
mod editor;
mod platform;
mod provider;

use napi::{
    threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode},
    Status,
};
use napi_derive::napi;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{path::PathBuf, sync::Arc};

type Events = ThreadsafeFunction<Value, (), Value, Status, false, true>;

#[derive(Clone)]
struct AppHandle {
    data_dir: PathBuf,
    events: Arc<Events>,
}

impl AppHandle {
    fn emit(&self, name: &str, payload: impl Serialize) -> Result<(), Status> {
        let event = json!({ "name": name, "payload": payload });
        match self
            .events
            .call(event, ThreadsafeFunctionCallMode::NonBlocking)
        {
            Status::Ok => Ok(()),
            status => Err(status),
        }
    }
}

#[derive(Deserialize)]
struct Cookie {
    domain: Option<String>,
    name: String,
    value: String,
}

#[derive(Deserialize)]
struct LoginCookies {
    attempt: u64,
    cookies: Vec<Cookie>,
}

#[napi]
pub struct Desktop {
    app: AppHandle,
}

#[napi]
impl Desktop {
    #[napi(constructor)]
    pub fn new(data_dir: String, send: Events, channel: Option<String>) -> Self {
        let (identifier, preview) = match channel.as_deref() {
            Some("preview") => ("app.papertok.desktop.preview", true),
            _ => ("app.papertok.desktop", false),
        };
        lattice_core::app_identity::init(identifier, preview);
        lattice_core::http::install_tls_provider();
        let data_dir = PathBuf::from(data_dir);
        editor::reader_assets::start(&data_dir);
        Self {
            app: AppHandle {
                data_dir,
                events: Arc::new(send),
            },
        }
    }

    /// The outgoing page can no longer consume events or stop its own agents.
    #[napi]
    pub fn reset<'env>(
        &self,
        env: &'env napi::Env,
    ) -> napi::Result<napi::bindgen_prelude::PromiseRaw<'env, ()>> {
        agent::stop_all_turns();
        env.spawn_future(async {
            napi::bindgen_prelude::spawn_blocking(|| editor::set_account(None))
                .await
                .map_err(|error| napi::Error::from_reason(error.to_string()))?
                .map_err(napi::Error::from_reason)
        })
    }

    #[napi]
    pub async fn invoke(
        &self,
        command: String,
        mut args: Value,
        stream: Option<String>,
        login: Option<Value>,
    ) -> napi::Result<Value> {
        use agent::commands::*;
        use editor::*;
        use provider::desktop_provider;

        // Only the main process supplies the event destination and Overleaf cookies.
        // Consume large input documents once. Missing optional fields decode as None.
        macro_rules! argument {
            (app) => {
                self.app.clone()
            };
            (stream) => {
                stream.ok_or_else(|| napi::Error::from_reason("Missing turn channel"))?
            };
            (cookies) => {
                login
                    .map(serde_json::from_value)
                    .transpose()
                    .map_err(|_| napi::Error::from_reason("Invalid login"))?
            };
            // The account and paper have been taken. Decode the remaining publication in place.
            (publication) => {
                serde_json::from_value(args.take())
                    .map_err(|_| napi::Error::from_reason("Invalid Reader publication"))?
            };
            ($key:ident) => {
                serde_json::from_value(args[stringify!($key)].take()).map_err(|_| {
                    napi::Error::from_reason(concat!("Invalid argument ", stringify!($key)))
                })?
            };
        }
        // Keep structured publication errors intact across both process boundaries.
        macro_rules! commands {
            ($($name:ident($($key:ident),*)),* $(,)?) => {
                match command.as_str() {
                    $(stringify!($name) => Ok(match $name($(argument!($key)),*).await {
                        Ok(value) => json!({ "value": value }),
                        Err(error) => json!({ "error": error }),
                    }),)*
                    _ => Err(napi::Error::from_reason("Unknown desktop command")),
                }
            };
        }
        if !args.is_object() {
            return Err(napi::Error::from_reason(
                "Expected a desktop command object",
            ));
        }
        commands! {
            desktop_provider(provider),
            agent_snapshot(binaryOverrides, refresh),
            agent_start_turn(app, request, stream),
            agent_stop_turn(turnId),
            agent_answer_annotation(requestId, answer),
            agent_account_delete(app, uid),
            agent_projects_list(app, uid),
            agent_project_create(app, uid, name),
            agent_project_rename(app, uid, projectId, name),
            agent_project_delete(app, uid, projectId),
            agent_project_reveal(app, uid, projectId),
            agent_project_notes_read(app, uid, projectId),
            agent_project_notes_write(app, uid, projectId, notes),
            agent_project_documents_list(app, uid, projectId),
            agent_project_documents_add(app, uid, projectId, folder),
            agent_project_document_remove(app, uid, projectId, name),
            agent_threads_list(app, uid, projectId),
            agent_thread_rename(app, uid, projectId, threadId, title),
            agent_thread_read(app, uid, projectId, threadId),
            agent_thread_write(app, uid, projectId, thread),
            agent_thread_delete(app, uid, projectId, threadId),
            editor_set_account(app, uid),
            editor_open(app, uid, paperKey, arxivId),
            editor_remember_paper(app, uid, paperKey, paper),
            editor_projects(app, uid),
            reader_figure_image(sourceUrl, url),
            reader_single_submission(sourceUrl),
            editor_prepare_reconstruction(app, uid, paperKey, input),
            editor_read(app, uid, paperKey, path, sourceId),
            editor_write(app, uid, paperKey, path, content, expectedRevision, sourceId),
            editor_asset(app, uid, paperKey, path, sourceId),
            editor_build(app, uid, paperKey, rootFile),
            editor_show_in_reader(app, uid, paperKey, sourceId, buildId, expectedSourceRevision, latestOnly),
            editor_publish_reader_version(app, uid, paperKey, publication),
            editor_publish_reader_native(app, uid, paperKey, publication),
            editor_prepare_reader_source(app, uid, paperKey, buildId, source),
            editor_build_reader_source(app, uid, paperKey, buildId, background),
            editor_reader_template(app, uid, paperKey, arxivId),
            editor_build_reader_template(app, uid, paperKey, buildId, files),
            editor_store_reader_pdf(app, uid, paperKey, buildId, pdfBase64),
            editor_cancel_reader_publication(uid, requestId),
            editor_reader_pdf(app, uid, paperKey, buildId),
            editor_reader_document(app, uid, paperKey, buildId),
            editor_reader_preamble_macros(app, uid, paperKey, rootFile),
            editor_reader_version_units(app, uid, paperKey, rootFile, edits),
            editor_reader_original_units(app, uid, paperKey, rootFile),
            editor_reader_attach_passages(app, uid, paperKey, buildId, sourceRevision, passages),
            editor_source_state(app, uid, paperKey),
            editor_detect_languages(app, uid, paperKey, texts),
            editor_reader_latest(app, uid, paperKey, compiled, sourceId),
            editor_reader_preflight(app, uid, paperKey, cachedOnly),
            editor_reader_selected(app, uid, paperKey),
            editor_reader_original(app, uid, paperKey),
            editor_reader_undo(app, uid, paperKey, changeId, expectedSourceRevision),
            editor_history(app, uid, paperKey, sourceId),
            editor_restore_version(app, uid, paperKey, versionId, sourceId),
            editor_export(app, uid, paperKey, sourceId),
            editor_folder(app, uid, paperKey, sourceId),
            editor_reveal(app, uid, paperKey),
            editor_import(app, uid, paperKey, kind),
            editor_reader_annotations_sync(app, uid, paperKey, snapshot),
            editor_reader_annotations_read(app, uid, paperKey),
            editor_place_reader_annotation(app, uid, paperKey, placement),
            editor_annotations_read(app, uid, paperKey),
            editor_annotations_write(app, uid, paperKey, annotations, expectedRevision),
            editor_overleaf_status(cookies, app, uid, paperKey),
            editor_overleaf_account(cookies, app, uid),
            editor_overleaf_login(uid),
            editor_overleaf_cancel_login(uid),
            editor_overleaf_logout(app, uid),
            editor_overleaf_projects(app, uid),
            editor_overleaf_link(app, uid, paperKey, projectId),
            editor_overleaf_sync(app, uid, paperKey),
            editor_overleaf_comments(app, uid, paperKey),
            editor_overleaf_reply(app, uid, paperKey, threadId, content),
            editor_overleaf_resolve(app, uid, paperKey, threadId, docId, resolved),
            editor_overleaf_live_connect(app, uid, paperKey),
            editor_overleaf_live_disconnect(uid, paperKey),
            editor_overleaf_live_status(uid, paperKey),
        }
    }
}

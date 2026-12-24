//! Provider sign-in through the system's own browser sheet, which only macOS has. The Electron
//! main process signs in on the other systems.
use serde::Serialize;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Grant {
    request_uri: String,
    session_id: String,
}

/// Answers a code, not a session: the Electron main process handles this sign-in itself.
#[cfg(not(target_os = "macos"))]
pub(crate) async fn desktop_provider(_provider: String) -> Result<Grant, &'static str> {
    Err("auth/use-electron-oauth")
}

#[cfg(target_os = "macos")]
pub(crate) use session::desktop_provider;

/// The hosted handler's address and the callback it answers with.
#[cfg(any(target_os = "macos", test))]
mod login {
    use super::Grant;
    use sha2::{Digest, Sha256};
    use url::Url;

    const APP_ID: &str = "1:310243065214:ios:ebd9da5ab8cd4a9554c72f";
    pub(super) const CALLBACK: &str = "app-1-310243065214-ios-ebd9da5ab8cd4a9554c72f";
    pub(super) const HANDLER: &str = "https://papertok.app/__/auth/handler";
    pub(super) const FAILED: &str = "auth/internal-error";

    pub(super) struct Login {
        pub(super) event: String,
        pub(super) verifier: String,
    }

    impl Login {
        pub(super) fn url(&self, provider: &str, api_key: &str) -> Result<Url, &'static str> {
            if !matches!(provider, "google.com" | "github.com") {
                return Err("auth/invalid-provider-id");
            }
            let mut url = Url::parse(HANDLER).expect("Firebase handler URL");
            let hash = format!("{:x}", Sha256::digest(self.verifier.as_bytes()));
            let mut query = url.query_pairs_mut();
            query.extend_pairs([
                ("apiKey", api_key),
                ("appId", APP_ID),
                ("ibi", "app.papertok.desktop"),
                ("authType", "signInWithRedirect"),
                ("eventId", &self.event),
                ("sessionId", &hash),
                ("providerId", provider),
            ]);
            if provider == "github.com" {
                query.append_pair("scopes", "user:email");
            }
            drop(query);
            Ok(url)
        }

        pub(super) fn grant(&self, callback: &str) -> Result<Grant, &'static str> {
            let outer = Url::parse(callback).map_err(|_| FAILED)?;
            if outer.scheme() != CALLBACK
                || outer.host_str() != Some("firebaseauth")
                || outer.path() != "/link"
            {
                return Err(FAILED);
            }
            let deep = parameter(&outer, "deep_link_id")
                .and_then(|raw| Url::parse(&raw).ok())
                .ok_or(FAILED)?;
            if parameter(&deep, "eventId").as_ref() != Some(&self.event)
                || parameter(&deep, "authType").as_deref() != Some("signInWithRedirect")
            {
                return Err(FAILED);
            }
            let raw = parameter(&deep, "link").ok_or(FAILED)?;
            let uri = Url::parse(&raw).map_err(|_| FAILED)?;
            if uri.origin().ascii_serialization() != "https://papertok.app"
                || uri.path() != "/__/auth/handler"
                || !uri.username().is_empty()
                || uri.password().is_some()
            {
                return Err(FAILED);
            }
            Ok(Grant {
                request_uri: raw,
                session_id: self.verifier.clone(),
            })
        }
    }

    pub(super) fn parameter(url: &Url, name: &str) -> Option<String> {
        let mut values = url.query_pairs().filter(|(key, _)| key == name);
        let (_, first) = values.next()?;
        values.next().is_none().then(|| first.into_owned())
    }
}

#[cfg(target_os = "macos")]
mod session {
    use super::{
        login::{Login, CALLBACK, FAILED},
        Grant,
    };
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
    use block2::RcBlock;
    use objc2::{
        define_class, msg_send, rc::Retained, runtime::ProtocolObject, AnyThread, DefinedClass,
        MainThreadOnly,
    };
    use objc2_app_kit::NSWindow;
    use objc2_authentication_services::{
        ASPresentationAnchor, ASWebAuthenticationPresentationContextProviding,
        ASWebAuthenticationSession, ASWebAuthenticationSessionErrorCode,
        ASWebAuthenticationSessionErrorDomain,
    };
    use objc2_foundation::{
        MainThreadMarker, NSError, NSObject, NSObjectProtocol, NSString, NSURL,
    };
    use std::{cell::RefCell, sync::Mutex};
    use tokio::sync::oneshot;

    const CANCELLED: &str = "auth/popup-closed-by-user";

    fn nonce() -> Result<String, &'static str> {
        let mut bytes = [0; 32];
        getrandom::fill(&mut bytes).map_err(|_| FAILED)?;
        Ok(URL_SAFE_NO_PAD.encode(bytes))
    }

    define_class!(
        #[unsafe(super = NSObject)]
        #[thread_kind = MainThreadOnly]
        #[ivars = Retained<NSWindow>]
        struct LoginAnchor;
        unsafe impl NSObjectProtocol for LoginAnchor {}
        unsafe impl ASWebAuthenticationPresentationContextProviding for LoginAnchor {
            #[unsafe(method_id(presentationAnchorForWebAuthenticationSession:))]
            fn anchor(&self, _: &ASWebAuthenticationSession) -> Retained<ASPresentationAnchor> {
                self.ivars().clone().into_super().into_super()
            }
        }
    );

    struct Browser {
        event: String,
        session: Retained<ASWebAuthenticationSession>,
        _anchor: Retained<LoginAnchor>,
    }

    thread_local! {
        static OPEN: RefCell<Option<Browser>> = const { RefCell::new(None) };
    }

    type Reply = Result<Grant, &'static str>;

    fn present(
        provider: &str,
        send: oneshot::Sender<Reply>,
        login: Login,
    ) -> Result<(), &'static str> {
        let mtm = MainThreadMarker::new().ok_or(FAILED)?;
        let api_key = option_env!("PAPERTOK_APPLE_API_KEY").ok_or("auth/invalid-api-key")?;
        let url = login.url(provider, api_key)?;
        let url = NSURL::URLWithString(&NSString::from_str(url.as_str())).ok_or(FAILED)?;
        let ns_window = objc2_app_kit::NSApplication::sharedApplication(mtm)
            .mainWindow()
            .ok_or(FAILED)?;
        let allocated = LoginAnchor::alloc(mtm).set_ivars(ns_window);
        let anchor: Retained<LoginAnchor> = unsafe { msg_send![super(allocated), init] };
        let event = login.event.clone();
        let reply = Mutex::new(Some(send));
        let completion = RcBlock::new(move |callback: *mut NSURL, error: *mut NSError| {
            let Some(send) = reply.lock().ok().and_then(|mut reply| reply.take()) else {
                return;
            };
            let result = match unsafe { error.as_ref() } {
                Some(error)
                    if &*error.domain() == unsafe { ASWebAuthenticationSessionErrorDomain }
                        && error.code() == ASWebAuthenticationSessionErrorCode::CanceledLogin.0 =>
                {
                    Err(CANCELLED)
                }
                Some(_) => Err(FAILED),
                None => unsafe { callback.as_ref() }
                    .and_then(|url| url.absoluteString())
                    .ok_or(FAILED)
                    .and_then(|url| login.grant(&url.to_string())),
            };
            let _ = send.send(result);
        });
        // The newer callback-object initializer requires macOS 14.4.
        #[allow(deprecated)]
        let session = unsafe {
            ASWebAuthenticationSession::initWithURL_callbackURLScheme_completionHandler(
                ASWebAuthenticationSession::alloc(),
                &url,
                Some(&NSString::from_str(CALLBACK)),
                RcBlock::as_ptr(&completion),
            )
        };
        if let Some(old) = OPEN.take() {
            unsafe { old.session.cancel() };
        }
        unsafe {
            session.setPresentationContextProvider(Some(ProtocolObject::from_ref(&*anchor)));
            if !session.start() {
                return Err(FAILED);
            }
        }
        OPEN.set(Some(Browser {
            event,
            session,
            _anchor: anchor,
        }));
        Ok(())
    }

    pub(crate) async fn desktop_provider(provider: String) -> Result<Grant, &'static str> {
        let login = Login {
            event: nonce()?,
            verifier: nonce()?,
        };
        let event = login.event.clone();
        let (send, receive) = oneshot::channel();
        dispatch2::DispatchQueue::main().exec_async(move || {
            // An early presentation failure drops the sender and wakes the command.
            let _ = present(&provider, send, login);
        });
        let result = receive.await.map_err(|_| FAILED)?;
        dispatch2::DispatchQueue::main().exec_async(move || {
            OPEN.with_borrow_mut(|current| {
                if current
                    .as_ref()
                    .is_some_and(|browser| browser.event == event)
                {
                    current.take();
                }
            })
        });
        result
    }
}

#[cfg(test)]
mod tests {
    use super::login::{parameter, Login, CALLBACK, HANDLER};
    use url::Url;

    fn callback(event: &str, target: &str) -> Url {
        let mut deep = Url::parse("https://papertok.app/__/auth/callback").unwrap();
        deep.query_pairs_mut().extend_pairs([
            ("eventId", event),
            ("authType", "signInWithRedirect"),
            ("link", target),
        ]);
        let mut url = Url::parse(&format!("{CALLBACK}://firebaseauth/link")).unwrap();
        url.query_pairs_mut()
            .append_pair("deep_link_id", deep.as_str());
        url
    }
    #[test]
    fn only_the_matching_hosted_callback_returns_the_private_verifier() {
        let login = Login {
            event: "current".into(),
            verifier: "private-secret".into(),
        };
        let launch = login.url("github.com", "test-key").unwrap();
        assert!(!launch.as_str().contains("private-secret"));
        assert_eq!(parameter(&launch, "scopes").as_deref(), Some("user:email"));
        assert!(login.url("other", "test-key").is_err());
        let target = format!("{HANDLER}?code=fixture");
        let grant = login.grant(callback("current", &target).as_str()).unwrap();
        assert_eq!(grant.request_uri, target);
        assert_eq!(grant.session_id, "private-secret");
        assert!(login.grant(callback("previous", &target).as_str()).is_err());
        assert!(login
            .grant(callback("current", "https://example.org/__/auth/handler").as_str())
            .is_err());
    }
}

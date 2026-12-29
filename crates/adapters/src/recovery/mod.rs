//! Local recovery custody, independent of the archived database.
mod control;
mod invalidation;
mod proof;
mod roles;

pub use invalidation::InvalidationScope;
pub(crate) use invalidation::verify_invalidation;
pub(crate) use roles::review_roles;

use control::Control;
use darkhorse_application::recovery::{Action, Decision, Denied, decide};
use nix::fcntl::renameat;
use std::{env, fs::File, io::Read, path::Path};

const CONTROL_DIR: &str = "/run/darkhorse-recovery";
const STARTUP_DENIED: &str = "Recovery control denies startup.";
const REQUEST_DENIED: &str = "Recovery request denied.";
const UNCERTAIN: &str = "Recovery outcome uncertain.";

/// The caller holds the shared lock until every serving task and worker has stopped.
pub fn serving_lease(managed: bool) -> Result<Option<File>, &'static str> {
    let required = managed || env::var_os("DARKHORSE_RECOVERY_REQUIRED").is_some();
    let issuer = env::var("DARKHORSE_PUBLIC_ORIGIN").ok();
    serving_at(Path::new(CONTROL_DIR), required, issuer.as_deref())
}

fn serving_at(
    path: &Path,
    required: bool,
    issuer: Option<&str>,
) -> Result<Option<File>, &'static str> {
    let Some(dir) = control::directory(path).map_err(|_| STARTUP_DENIED)? else {
        return if required {
            Err(STARTUP_DENIED)
        } else {
            Ok(None)
        };
    };
    dir.try_lock_shared().map_err(|_| STARTUP_DENIED)?;
    let state = Control::read(&dir, issuer.ok_or(STARTUP_DENIED)?).map_err(|_| STARTUP_DENIED)?;
    match decide(state.serving, state.receipt.as_deref(), Action::Serve) {
        Ok(Decision::Serve) => Ok(Some(dir)),
        _ => Err(STARTUP_DENIED),
    }
}

/// Authenticate and durably quarantine. A retry must prove the original binding again.
pub fn begin() -> Result<(), &'static str> {
    LockedRequest::read()?.begin()
}

/// Authenticate the original request and confirm the existing durable receipt.
pub fn verify() -> Result<(), &'static str> {
    LockedRequest::read()?.verify()
}

struct LockedRequest {
    dir: File,
    state: Control,
    receipt: String,
}

impl LockedRequest {
    fn read() -> Result<Self, &'static str> {
        let issuer = env::var("DARKHORSE_PUBLIC_ORIGIN").ok();
        Self::read_at(
            Path::new(CONTROL_DIR),
            issuer.as_deref(),
            std::io::stdin().lock(),
        )
    }

    fn read_at(path: &Path, issuer: Option<&str>, input: impl Read) -> Result<Self, &'static str> {
        let issuer = issuer.ok_or(REQUEST_DENIED)?;
        let envelope = proof::Envelope::read(input).map_err(|_| REQUEST_DENIED)?;
        Self::authenticate_at(path, issuer, |administrator, deployment| {
            envelope.receipt(administrator, deployment, issuer)
        })
    }

    fn authenticate_at(
        path: &Path,
        issuer: &str,
        receipt_for: impl FnOnce(&[u8; 32], &str) -> Result<String, Denied>,
    ) -> Result<Self, &'static str> {
        let dir = control::directory(path)
            .map_err(|_| REQUEST_DENIED)?
            .ok_or(REQUEST_DENIED)?;
        dir.try_lock().map_err(|_| REQUEST_DENIED)?;
        let state = Control::read(&dir, issuer).map_err(|_| REQUEST_DENIED)?;
        let administrator = state.administrator.as_ref().ok_or(REQUEST_DENIED)?;
        let receipt = receipt_for(administrator, &state.deployment).map_err(|_| REQUEST_DENIED)?;
        Ok(Self {
            dir,
            state,
            receipt,
        })
    }

    fn decision(&self, action: Action<'_>) -> Result<Decision, &'static str> {
        decide(self.state.serving, self.state.receipt.as_deref(), action)
            .map_err(|_| REQUEST_DENIED)
    }

    fn begin(self) -> Result<(), &'static str> {
        match self.decision(Action::Begin(&self.receipt))? {
            Decision::Fence => renameat(&self.dir, "serving", &self.dir, self.receipt.as_str())
                .map_err(|_| UNCERTAIN)?,
            Decision::Confirm => {}
            Decision::Serve => return Err(REQUEST_DENIED),
        }
        self.sync()
    }

    fn verify(&self) -> Result<(), &'static str> {
        if self.decision(Action::Verify(&self.receipt))? != Decision::Confirm {
            return Err(REQUEST_DENIED);
        }
        self.sync()
    }

    fn sync(&self) -> Result<(), &'static str> {
        // A prior begin may have exited after rename. Sync under the same lock before acknowledging.
        self.dir.sync_all().map_err(|_| UNCERTAIN)
    }
}

fn bounded(input: impl Read, limit: u64) -> Result<Vec<u8>, Denied> {
    let mut bytes = Vec::new();
    input
        .take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| Denied)?;
    if bytes.len() as u64 > limit {
        return Err(Denied);
    }
    Ok(bytes)
}

#[cfg(test)]
#[path = "../../tests/unit/recovery/mod.rs"]
mod tests;

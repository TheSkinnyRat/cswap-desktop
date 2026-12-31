//! `cswap login`: the one cswap command that waits for a person. cswap runs Claude Code's
//! own sign-in in a scratch profile; it prints a link, reads the code the page shows from
//! stdin and only then stores the account, so the live login is never touched.
//!
//! The child is kept on pipes, no terminal: cswap accepts a code from a pipe since 1.3 and
//! refuses only an input nothing can write to. A refused code ends the process (each link
//! is good for one try), and closing stdin instead of killing leaves Claude Code waiting
//! forever, so a cancel kills the whole tree: killing cswap alone orphans `claude`.

use std::collections::BTreeSet;
use std::ffi::OsString;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use cswap_core::api::Fill;
use cswap_core::{CsResult, CswapError, SignInInput, SignInResult};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::mpsc::UnboundedReceiver;
use tokio::time::Instant;

use crate::cli::Cli;
use crate::proc::{self, RawOutcome};
use crate::resolve;

/// From the code being sent to cswap's exit: the token exchange plus cswap's own ownership
/// check, each with its own 30 s network timeout.
const FINISH_WITHIN: Duration = Duration::from_secs(180);
/// What Claude Code prints, without a newline, right before it reads the code.
const PROMPT: &str = "Paste code here if prompted >";

/// Pids of the sign-ins still waiting, so quitting the app takes them down with it.
#[derive(Default)]
pub struct Waiting(Mutex<BTreeSet<u32>>);

impl Waiting {
    fn lock(&self) -> std::sync::MutexGuard<'_, BTreeSet<u32>> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }
    pub fn kill_all_blocking(&self) {
        for pid in std::mem::take(&mut *self.lock()) {
            proc::kill_tree_blocking(pid);
        }
    }
}

/// The sign-in link in what the child has printed so far. Only a link followed by
/// whitespace counts: the pipe may deliver it in pieces.
pub fn link_in(stdout: &str) -> Option<String> {
    let links = || {
        stdout.match_indices("https://").filter_map(|(at, _)| {
            let rest = &stdout[at..];
            rest.find(char::is_whitespace).map(|end| &rest[..end])
        })
    };
    // Claude Code may name other pages (a notice, its docs); the prompt says every link
    // it is going to print is out, so an address that stops saying `oauth` still works.
    links()
        .find(|l| l.contains("oauth"))
        .or_else(|| stdout.contains(PROMPT).then(|| links().last()).flatten())
        .map(str::to_owned)
}

fn finished(out: &RawOutcome) -> CsResult<SignInResult> {
    if out.exit_code != Some(0) {
        return Err(CswapError::new("SignInError", refusal(&out.stderr)));
    }
    let said = out.stdout.rsplit_once(PROMPT).map_or(out.stdout.as_str(), |(_, after)| after);
    let lines: Vec<&str> =
        said.lines().map(str::trim).filter(|l| !l.is_empty() && !l.starts_with("Login successful")).collect();
    let stored = lines.iter().find(|l| l.starts_with("Added Account") || l.starts_with("Updated credentials"));
    Ok(match stored {
        Some(l) => SignInResult { stored: true, message: (*l).to_owned() },
        None => SignInResult { stored: false, message: lines.join("\n") },
    })
}

/// Why a sign-in failed, in one paragraph: Claude Code's reason when it gave one, without
/// cswap's wrapper line ("Claude Code's sign-in did not complete (exit 1)"), else cswap's.
fn refusal(stderr: &str) -> String {
    let lines: Vec<&str> = stderr.lines().map(str::trim).filter(|l| !l.is_empty()).collect();
    let reason = lines.iter().find_map(|l| l.strip_prefix("Couldn't log in: "));
    let unchanged = lines.iter().any(|l| l.contains("Nothing was changed"));
    match reason {
        Some(r) => {
            let r = r.trim_end_matches("Sign in again to get a new code.").trim_end();
            if unchanged { format!("{r} Nothing was changed.") } else { r.to_owned() }
        }
        None => {
            let own = lines.iter().rev().find_map(|l| l.strip_prefix("Error: "));
            own.or(lines.last().copied()).unwrap_or("The sign-in ended without saying why.").to_owned()
        }
    }
}

/// PATH for the child: cswap looks `claude` up there, and an app started from Finder or a
/// desktop entry gets a PATH without the folders its installers use.
async fn path_with_claude() -> Option<OsString> {
    let mut dirs: Vec<PathBuf> = Vec::new();
    let mut add = |p: &OsString| {
        for d in std::env::split_paths(p) {
            if !d.as_os_str().is_empty() && !dirs.contains(&d) {
                dirs.push(d);
            }
        }
    };
    if let Some(p) = std::env::var_os("PATH") {
        add(&p);
    }
    if let Some(p) = resolve::login_shell_path().await {
        add(&p);
    }
    if let Some(h) = resolve::home_dir() {
        add(&h.join(".local").join("bin").into_os_string());
    }
    if cfg!(unix) {
        add(&"/opt/homebrew/bin:/usr/local/bin".into());
    }
    std::env::join_paths(dirs).ok()
}

/// Runs one sign-in to its end. `input` closing counts as a cancel; both are ignored once
/// the code is sent, because cswap may be writing the account by then.
pub async fn run(
    cli: Arc<Cli>,
    waiting: Arc<Waiting>,
    target: Option<String>,
    link: Fill<String>,
    mut input: UnboundedReceiver<SignInInput>,
) -> CsResult<SignInResult> {
    let mut args = vec!["login".to_owned()];
    args.extend(target);
    let Some(bin) = cli.binary() else { return Err(CswapError::new("SpawnError", "cswap binary not configured")) };
    let mut cmd = proc::command(&bin, &args);
    if let Some(p) = path_with_claude().await {
        cmd.env("PATH", p);
    }
    for (k, v) in cli.env() {
        cmd.env(k, v);
    }
    // cswap's own lines must not sit in a block buffer while it waits for the code.
    cmd.env("PYTHONUNBUFFERED", "1");
    cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    let started = Instant::now();
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            cli.record(args, &RawOutcome { spawn_error: Some(e.to_string()), ..Default::default() });
            return Err(CswapError::new("SpawnError", e.to_string()));
        }
    };
    let pid = child.id();
    if let Some(pid) = pid {
        waiting.lock().insert(pid);
    }
    let kill = async || {
        if let Some(pid) = pid {
            proc::kill_tree(pid).await;
        }
    };
    let (mut stdin, mut stdout, mut stderr) = (child.stdin.take(), child.stdout.take(), child.stderr.take());
    let (mut out_b, mut err_b) = (Vec::new(), Vec::new());
    let mut link = Some(link);
    let mut status = None;
    let (mut input_open, mut sent, mut cancelled, mut timed_out) = (true, false, false, false);
    // Armed twice at most: when the code is sent, and again (short) once the child is gone,
    // for a grandchild that still holds the pipes.
    let mut deadline: Option<Instant> = None;
    while status.is_none() || stdout.is_some() || stderr.is_some() {
        tokio::select! {
            n = async { stdout.as_mut().unwrap().read_buf(&mut out_b).await }, if stdout.is_some() => {
                if !matches!(n, Ok(n) if n > 0) {
                    stdout = None;
                }
                if link.is_some() && let Some(l) = link_in(&String::from_utf8_lossy(&out_b)) {
                    link.take().unwrap().fill(l);
                }
            }
            n = async { stderr.as_mut().unwrap().read_buf(&mut err_b).await }, if stderr.is_some() => {
                if !matches!(n, Ok(n) if n > 0) {
                    stderr = None;
                }
            }
            s = child.wait(), if status.is_none() => {
                status = Some(s.ok().and_then(|s| s.code()));
                deadline = Some(Instant::now() + Duration::from_secs(3));
            }
            i = input.recv(), if input_open && !sent && status.is_none() => match i {
                Some(SignInInput::Code(code)) => {
                    let code = code.split_whitespace().collect::<String>();
                    if let Some(w) = stdin.as_mut() {
                        let _ = w.write_all(format!("{code}\n").as_bytes()).await;
                        let _ = w.flush().await;
                    }
                    sent = true;
                    deadline = Some(Instant::now() + FINISH_WITHIN);
                }
                Some(SignInInput::Cancel) | None => {
                    input_open = false;
                    cancelled = true;
                    kill().await;
                }
            },
            _ = tokio::time::sleep_until(deadline.unwrap_or(started)), if deadline.is_some() => {
                if status.is_some() {
                    break;
                }
                timed_out = true;
                deadline = None;
                kill().await;
            }
        }
    }
    if let Some(pid) = pid {
        waiting.lock().remove(&pid);
    }
    let mut out = RawOutcome {
        stdout: String::from_utf8_lossy(&out_b).into_owned(),
        stderr: String::from_utf8_lossy(&err_b).into_owned(),
        exit_code: status.flatten(),
        duration_ms: started.elapsed().as_millis() as u64,
        spawn_error: None,
    };
    if cancelled || timed_out {
        // A killed child must never read as success (taskkill's exit code is 1, but a
        // race may still say 0).
        out.exit_code = out.exit_code.filter(|c| *c != 0);
        out.stderr.push_str(if cancelled { "\n[cswap-desktop] cancelled" } else { "\n[cswap-desktop] timed out" });
    }
    cli.record(args, &out);
    if cancelled {
        return Err(CswapError::new("Cancelled", "Sign-in cancelled."));
    }
    if timed_out {
        return Err(CswapError::new(
            "Timeout",
            "cswap did not finish the sign-in in three minutes. Check the account list before trying again.",
        ));
    }
    finished(&out)
}

#[cfg(test)]
mod tests {
    use super::*;

    // As cswap 1.9.0 with Claude Code 2.1.358 printed it over pipes on Windows.
    const BEFORE: &str = "Open the link below in a browser window where you can sign in as the account to add, then paste the code it shows here.\r\nOpening browser to sign in…\nIf the browser didn't open, visit:\nhttps://claude.ai/oauth/authorize?z-abc\nPaste code here if prompted > ";

    #[test]
    fn a_link_counts_only_once_it_has_fully_arrived() {
        assert_eq!(link_in(BEFORE).as_deref(), Some("https://claude.ai/oauth/authorize?z-abc"));
        let at = BEFORE.find("z-abc").unwrap();
        assert_eq!(link_in(&BEFORE[..at + 3]), None, "still being written");
        let notice = "See https://docs.example.com/x for news\n";
        assert_eq!(link_in(notice), None, "not the sign-in link");
        assert_eq!(link_in(&format!("{notice}{BEFORE}")), link_in(BEFORE));
        let renamed = BEFORE.replace("/oauth/authorize", "/signin");
        assert_eq!(link_in(&renamed).as_deref(), Some("https://claude.ai/signin?z-abc"));
    }

    // cswap exits 0 for all three; only the first two changed the list.
    #[test]
    fn exit_zero_is_not_always_a_stored_account() {
        let end = |after: &str| {
            finished(&RawOutcome { stdout: format!("{BEFORE}{after}"), exit_code: Some(0), ..Default::default() })
                .unwrap()
        };
        let added = end(
            "Login successful.\nAdded Account 4: a@example.com [personal]\nClaude Code is still signed in as b@example.com.\n",
        );
        assert_eq!((added.stored, added.message.as_str()), (true, "Added Account 4: a@example.com [personal]"));
        assert!(end("Updated credentials for Account 2 (a@example.com [personal]).\n").stored);
        let kept = end(
            "a@example.com [personal] is Account 1, the account Claude Code is using. Its login was kept and the new sign-in was not saved.\n",
        );
        assert!(!kept.stored && kept.message.contains("was not saved"), "{kept:?}");
    }

    #[test]
    fn a_refusal_reads_as_one_reason() {
        let bad = "Couldn't log in: That code wasn't accepted. It may be expired. Sign in again to get a new code.\nError: Claude Code's sign-in did not complete (exit 1). Nothing was changed.\r\n";
        assert_eq!(refusal(bad), "That code wasn't accepted. It may be expired. Nothing was changed.");
        let busy =
            "Error: Another cswap login is in progress. Finish it, or press Ctrl+C in the terminal it runs in.\n";
        assert!(refusal(busy).starts_with("Another cswap login is in progress."));
        assert_eq!(refusal(""), "The sign-in ended without saying why.");
    }
}

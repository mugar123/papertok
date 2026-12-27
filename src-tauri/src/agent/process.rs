//! Child processes of the bridge: every one runs in its own process group, or
//! job on Windows, so that an agent and whatever it started can be stopped together.

use std::{
    io,
    process::Stdio,
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, ChildStdout, Command},
    time::timeout,
};

/// A line an agent could not plausibly need: a tool result carries at most a
/// paper's text, and anything longer is dropped instead of buffered.
const LINE_LIMIT: usize = 16 * 1024 * 1024;
const STDERR_LINE_LIMIT: usize = 4 * 1024;
const STDERR_LINES: usize = 20;
const CAPTURE_LIMIT: usize = 1024 * 1024;
const SECRET_MIN_CHARS: usize = 12;

#[derive(Default)]
enum Leader {
    #[default]
    None,
    Running(Tree),
    Killed,
}

/// The process group of one child, killable from any thread.
///
/// The leader's pid is forgotten once it is killed or reaped: a pid the system
/// has taken back may already name someone else's process group.
#[derive(Clone, Default)]
pub(crate) struct Group(Arc<Mutex<Leader>>);

/// The process group led by a child, by the child's pid.
#[cfg(unix)]
struct Tree(libc::pid_t);

#[cfg(unix)]
impl Tree {
    fn of(child: &Child) -> Option<Self> {
        let pid = libc::pid_t::try_from(child.id()?).ok()?;
        (pid > 1).then_some(Self(pid))
    }

    fn kill(&self) {
        // SAFETY: `killpg` takes plain integers. The leader was spawned with
        // `process_group(0)`, so its pid is its group's id for as long as it is ours.
        unsafe { libc::killpg(self.0, libc::SIGKILL) };
    }
}

/// The job that holds a child and what it starts. Windows ends all of it when the
/// job's handle closes, so nothing outlives the app either, even after a crash.
#[cfg(windows)]
struct Tree(std::os::windows::io::OwnedHandle);

#[cfg(windows)]
impl Tree {
    /// `None` when the child has ended already, or Windows refuses the job; `kill_on_drop`
    /// still ends the child itself.
    fn of(child: &Child) -> Option<Self> {
        use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
        use windows_sys::Win32::System::JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
            SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };
        let process = child.raw_handle()?;
        // SAFETY: a non-null job goes straight into an `OwnedHandle`, the limits are the
        // structure their class names, and `child` keeps `process` open for the call.
        unsafe {
            let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if job.is_null() {
                return None;
            }
            let job = OwnedHandle::from_raw_handle(job);
            let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let limited = SetInformationJobObject(
                job.as_raw_handle(),
                JobObjectExtendedLimitInformation,
                (&raw const limits).cast(),
                std::mem::size_of_val(&limits) as u32,
            );
            (limited != 0 && AssignProcessToJobObject(job.as_raw_handle(), process) != 0)
                .then_some(Self(job))
        }
    }

    fn kill(&self) {
        use std::os::windows::io::AsRawHandle;
        // SAFETY: the job is open for as long as this object owns it.
        unsafe {
            windows_sys::Win32::System::JobObjects::TerminateJobObject(self.0.as_raw_handle(), 1)
        };
    }
}

/// Starts `command` apart from the app's own group, and without a console window.
fn set_apart(command: &mut Command) {
    #[cfg(unix)]
    command.process_group(0);
    crate::platform::without_console(command.as_std_mut());
}

impl Group {
    fn leader(&self) -> MutexGuard<'_, Leader> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Takes charge of a child just spawned. A group killed before its child
    /// existed kills it now: the app may be quitting while a turn is launched.
    fn adopt(&self, child: &Child) {
        let Some(tree) = Tree::of(child) else {
            return;
        };
        let mut leader = self.leader();
        if matches!(*leader, Leader::Killed) {
            tree.kill();
        } else {
            *leader = Leader::Running(tree);
        }
    }

    /// The leader was reaped: its pid is no longer this group's to signal.
    fn release(&self) {
        let mut leader = self.leader();
        if matches!(*leader, Leader::Running(_)) {
            *leader = Leader::None;
        }
    }

    #[cfg(all(test, unix))]
    pub(crate) fn is_empty(&self) -> bool {
        !matches!(*self.leader(), Leader::Running(_))
    }

    pub(crate) fn kill(&self) {
        let mut leader = self.leader();
        if let Leader::Running(tree) = &*leader {
            tree.kill();
        }
        *leader = Leader::Killed;
    }
}

/// Kills a group when the future that owns it is dropped half-way.
struct KillOnDrop(Group);

impl Drop for KillOnDrop {
    fn drop(&mut self) {
        self.0.kill();
    }
}

/// Text that must not reach a log: the agent token and what the reader wrote.
#[derive(Default)]
pub(crate) struct Secrets(Vec<String>);

impl Secrets {
    /// A CLI that echoes a prompt does it line by line, so each line is hidden
    /// on its own. Short lines are left alone: hiding `ok` would shred the log.
    pub(crate) fn new(token: Option<&str>, texts: &[&str]) -> Self {
        let mut hidden: Vec<String> = token.map(str::to_owned).into_iter().collect();
        for line in texts.iter().flat_map(|text| text.lines()) {
            // `scrub` drops control characters before it looks, so a line is kept without them.
            let line: String = line.chars().filter(|c| !c.is_control()).collect();
            let line = line.trim();
            if line.chars().count() >= SECRET_MIN_CHARS && !hidden.iter().any(|seen| seen == line) {
                hidden.push(line.to_owned());
            }
        }
        hidden.sort_by_key(|secret| std::cmp::Reverse(secret.len()));
        Self(hidden)
    }

    /// Hides one more token, such as the reader's tools' (`annotations.rs`).
    pub(crate) fn with_token(mut self, token: &str) -> Self {
        self.0.push(token.to_owned());
        self.0.sort_by_key(|secret| std::cmp::Reverse(secret.len()));
        self
    }

    pub(crate) fn scrub(&self, text: &str, limit: usize) -> String {
        let mut clean: String = text.chars().filter(|c| !c.is_control()).collect();
        for secret in &self.0 {
            if clean.contains(secret.as_str()) {
                clean = clean.replace(secret.as_str(), "<redacted>");
            }
        }
        match clean.char_indices().nth(limit) {
            Some((end, _)) => clean[..end].to_owned(),
            None => clean,
        }
    }
}

pub(crate) enum Stderr {
    Discard,
    /// Printed to the app's own stderr under this label, scrubbed and bounded.
    Log(&'static str, Arc<Secrets>),
    /// Report a recognized diagnostic without retaining or forwarding the text.
    Watch(
        &'static str,
        Arc<Secrets>,
        fn(&str) -> bool,
        tokio::sync::oneshot::Sender<()>,
    ),
}

struct Lines<R> {
    reader: BufReader<R>,
    line: Vec<u8>,
    overflowed: bool,
    limit: usize,
}

impl<R: AsyncRead + Unpin> Lines<R> {
    fn new(source: R, limit: usize) -> Self {
        Self {
            reader: BufReader::new(source),
            line: Vec::new(),
            overflowed: false,
            limit,
        }
    }

    /// The next line without its terminator, or `None` at the end of the
    /// stream. Progress is kept in `self`, so dropping the future loses nothing.
    async fn next(&mut self) -> Option<String> {
        loop {
            let available = self.reader.fill_buf().await.unwrap_or_default();
            if available.is_empty() {
                let unterminated = !self.line.is_empty() && !self.overflowed;
                let rest = std::mem::take(&mut self.line);
                return unterminated.then(|| String::from_utf8_lossy(&rest).into_owned());
            }
            let newline = available.iter().position(|byte| *byte == b'\n');
            let chunk = &available[..newline.unwrap_or(available.len())];
            if self.line.len() + chunk.len() > self.limit {
                self.overflowed = true;
                self.line.clear();
            } else if !self.overflowed {
                self.line.extend_from_slice(chunk);
            }
            let used = chunk.len() + usize::from(newline.is_some());
            self.reader.consume(used);
            if newline.is_none() {
                continue;
            }
            let line = std::mem::take(&mut self.line);
            if std::mem::take(&mut self.overflowed) {
                continue;
            }
            let text = String::from_utf8_lossy(&line);
            return Some(text.trim_end_matches('\r').to_owned());
        }
    }
}

/// A running agent: its standard input and its output, line by line.
/// Dropping it kills the whole group, so abandoning a turn is enough to end it.
pub(crate) struct Proc {
    child: Child,
    group: Group,
    stdin: Option<ChildStdin>,
    stdout: Lines<ChildStdout>,
}

impl Proc {
    pub(crate) fn spawn(
        mut command: Command,
        with_stdin: bool,
        group: &Group,
        stderr: Stderr,
    ) -> io::Result<Self> {
        command
            .stdin(if with_stdin {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .stdout(Stdio::piped())
            .stderr(match stderr {
                Stderr::Discard => Stdio::null(),
                Stderr::Log(..) | Stderr::Watch(..) => Stdio::piped(),
            })
            .kill_on_drop(true);
        set_apart(&mut command);
        let mut child = command.spawn()?;
        let stdout = child.stdout.take().ok_or(io::ErrorKind::BrokenPipe)?;
        group.adopt(&child);
        if let Some(source) = child.stderr.take() {
            let (label, secrets, mut watch) = match stderr {
                Stderr::Discard => unreachable!("discarded stderr has no pipe"),
                Stderr::Log(label, secrets) => (label, secrets, None),
                Stderr::Watch(label, secrets, matches, notify) => {
                    (label, secrets, Some((matches, notify)))
                }
            };
            tokio::spawn(async move {
                let mut lines = Lines::new(source, STDERR_LINE_LIMIT);
                let mut shown = 0;
                // The pipe is read to its end even after the last printed line:
                // a full pipe would block the agent.
                while let Some(line) = lines.next().await {
                    if watch.as_ref().is_some_and(|(matches, _)| matches(&line)) {
                        if let Some((_, notify)) = watch.take() {
                            let _ = notify.send(());
                        }
                    }
                    if shown < STDERR_LINES && !line.trim().is_empty() {
                        shown += 1;
                        eprintln!("[{label}] {}", secrets.scrub(&line, 300));
                    }
                }
            });
        }
        Ok(Self {
            stdin: child.stdin.take(),
            stdout: Lines::new(stdout, LINE_LIMIT),
            group: group.clone(),
            child,
        })
    }

    pub(crate) async fn next_line(&mut self) -> Option<String> {
        self.stdout.next().await
    }

    pub(crate) async fn write_line(&mut self, text: &str) -> io::Result<()> {
        let stdin = self.stdin.as_mut().ok_or(io::ErrorKind::BrokenPipe)?;
        stdin.write_all(text.as_bytes()).await?;
        stdin.write_all(b"\n").await?;
        stdin.flush().await
    }

    /// The exit code of a child whose output has ended, if it exits within `grace`.
    pub(crate) async fn exit_code(&mut self, grace: Duration) -> Option<i32> {
        let status = timeout(grace, self.child.wait()).await.ok()?.ok()?;
        self.group.release();
        status.code()
    }
}

impl Drop for Proc {
    fn drop(&mut self) {
        self.group.kill();
    }
}

pub(crate) struct Captured {
    pub(crate) code: Option<i32>,
    pub(crate) stdout: String,
}

/// Runs a short command to its end and returns what it printed, or `None`
/// when it could not start or outlived `limit`. Its stderr is discarded.
pub(crate) async fn capture(mut command: Command, limit: Duration) -> Option<Captured> {
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    set_apart(&mut command);
    let mut child = command.spawn().ok()?;
    let mut stdout = child.stdout.take()?;
    // A stop can drop this future while the command runs, and `kill_on_drop`
    // reaches only the leader, not what a login shell started.
    let group = KillOnDrop(Group::default());
    group.0.adopt(&child);
    let mut bytes = Vec::new();
    let finished = timeout(limit, async {
        let mut chunk = [0_u8; 8 * 1024];
        let mut open = true;
        let status = loop {
            tokio::select! {
                read = stdout.read(&mut chunk), if open => match read {
                    Ok(count) if count > 0 => {
                        let room = CAPTURE_LIMIT.saturating_sub(bytes.len());
                        bytes.extend_from_slice(&chunk[..count.min(room)]);
                    }
                    _ => open = false,
                },
                status = child.wait() => break status,
            }
        };
        // A login shell's rc files can leave a helper holding the pipe open, so
        // the end of the stream is not waited for: only what is already written.
        while open && bytes.len() < CAPTURE_LIMIT {
            match timeout(Duration::from_millis(50), stdout.read(&mut chunk)).await {
                Ok(Ok(count)) if count > 0 => bytes.extend_from_slice(&chunk[..count]),
                _ => open = false,
            }
        }
        status
    })
    .await;
    let status = finished.ok()?;
    group.0.release();
    Some(Captured {
        code: status.ok()?.code(),
        stdout: String::from_utf8_lossy(&bytes).into_owned(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn lines_of(input: &'static [u8], limit: usize) -> Vec<String> {
        let mut lines = Lines::new(input, limit);
        let mut seen = Vec::new();
        while let Some(line) = lines.next().await {
            seen.push(line);
        }
        seen
    }

    #[tokio::test]
    async fn lines_are_split_and_an_oversized_one_is_dropped_whole() {
        assert_eq!(
            lines_of(b"{\"a\":1}\r\n\nlast", 64).await,
            ["{\"a\":1}", "", "last"]
        );
        assert_eq!(
            lines_of(b"short\nthis line is far too long\nnext\n", 8).await,
            ["short", "next"]
        );
        assert!(lines_of(b"unterminated and too long", 8).await.is_empty());
        assert!(lines_of(b"", 8).await.is_empty());
    }

    #[test]
    fn secrets_are_scrubbed_line_by_line_and_the_result_is_bounded() {
        let secrets = Secrets::new(
            Some("ptka1.abc.def"),
            &[
                "What does section three prove?\nok",
                "Answer from the paper only.",
                "A line with\ta tab in it",
            ],
        );
        assert_eq!(
            secrets.scrub("echo: A line with\ta tab in it", 200),
            "echo: <redacted>",
            "a line is hidden as the log would show it, without its control characters"
        );
        assert_eq!(
            secrets.scrub(
                "error: bearer ptka1.abc.def rejected for 'What does section three prove?' ok\u{1b}[0m",
                200
            ),
            "error: bearer <redacted> rejected for '<redacted>' ok[0m"
        );
        assert_eq!(secrets.scrub("ééééé", 3), "ééé");
        assert_eq!(Secrets::default().scrub("plain", 10), "plain");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_command_is_captured_or_abandoned_at_its_limit() {
        let mut echo = Command::new("/bin/sh");
        echo.args(["-c", "printf 'out'; printf 'err' >&2; exit 3"]);
        let captured = capture(echo, Duration::from_secs(5)).await.unwrap();
        assert_eq!((captured.code, captured.stdout.as_str()), (Some(3), "out"));

        let mut slow = Command::new("/bin/sh");
        slow.args(["-c", "sleep 30"]);
        let started = std::time::Instant::now();
        assert!(capture(slow, Duration::from_millis(200)).await.is_none());
        assert!(started.elapsed() < Duration::from_secs(5));

        let missing = Command::new("/nonexistent/papertok-agent");
        assert!(capture(missing, Duration::from_secs(1)).await.is_none());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_helper_that_keeps_the_pipe_does_not_hold_the_capture() {
        let mut shell = Command::new("/bin/sh");
        shell.args(["-c", "(sleep 20 &) ; printf 'ready'"]);
        let started = std::time::Instant::now();
        let captured = capture(shell, Duration::from_secs(10)).await.unwrap();
        assert_eq!(captured.stdout, "ready");
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn dropping_a_process_kills_its_whole_group() {
        let mut command = Command::new("/bin/sh");
        command.args(["-c", "sleep 30 & echo $!; wait"]);
        let group = Group::default();
        let mut process = Proc::spawn(command, true, &group, Stderr::Discard).unwrap();
        let grandchild: libc::pid_t = process.next_line().await.unwrap().parse().unwrap();
        drop(process);
        let mut gone = false;
        for _ in 0..100 {
            // SAFETY: signal 0 only asks whether the process exists.
            gone = unsafe { libc::kill(grandchild, 0) } != 0;
            if gone {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(gone, "the grandchild outlived its group");
        assert!(group.is_empty());
    }

    /// `ping` is started by `cmd`, holds its output and would run for half a minute.
    #[cfg(windows)]
    #[tokio::test]
    async fn killing_a_group_ends_what_the_process_started() {
        let mut command = Command::new("cmd.exe");
        command.args(["/D", "/C", "ping -n 30 127.0.0.1"]);
        let group = Group::default();
        let mut process = Proc::spawn(command, false, &group, Stderr::Discard).unwrap();
        while process.next_line().await.unwrap().trim().is_empty() {}
        let started = std::time::Instant::now();
        group.kill();
        while process.next_line().await.is_some() {}
        assert!(started.elapsed() < Duration::from_secs(10));
        assert!(process.exit_code(Duration::from_secs(5)).await.is_some());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_process_takes_lines_in_and_gives_lines_out() {
        let group = Group::default();
        let mut process =
            Proc::spawn(Command::new("/bin/cat"), true, &group, Stderr::Discard).unwrap();
        process.write_line("{\"id\":1}").await.unwrap();
        assert_eq!(process.next_line().await.as_deref(), Some("{\"id\":1}"));
        process.stdin = None;
        assert_eq!(process.next_line().await, None);
        assert_eq!(process.exit_code(Duration::from_secs(5)).await, Some(0));
    }
}

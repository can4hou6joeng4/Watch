// The deadline starts with the recent-session CLI itself, not Node discovery.
use std::{
    io::{self, Read},
    os::{fd::AsRawFd, unix::process::CommandExt},
    process::{Child, Command, Output, Stdio},
    thread,
    time::{Duration, Instant},
};

fn nonblocking(stream: &impl AsRawFd) -> io::Result<()> {
    let fd = stream.as_raw_fd();
    // SAFETY: the borrowed stream owns this valid file descriptor.
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
    if flags < 0 || unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

fn step(stream: &mut impl Read, data: &mut Vec<u8>) -> io::Result<bool> {
    let mut buf = [0; 16 * 1024];
    match stream.read(&mut buf) {
        Ok(0) => Ok(true),
        Ok(n) => { data.extend_from_slice(&buf[..n]); Ok(false) }
        Err(error) if matches!(error.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted) => Ok(false),
        Err(error) => Err(error),
    }
}

fn drain(child: &mut Child, deadline: Instant) -> io::Result<Output> {
    let mut stdout = child.stdout.take().expect("piped stdout");
    let mut stderr = child.stderr.take().expect("piped stderr");
    nonblocking(&stdout)?;
    nonblocking(&stderr)?;
    let (mut out, mut err) = (Vec::new(), Vec::new());
    let (mut out_closed, mut err_closed) = (false, false);
    loop {
        if Instant::now() >= deadline { return Err(io::ErrorKind::TimedOut.into()); }
        let previous = (out.len(), err.len());
        if !out_closed { out_closed = step(&mut stdout, &mut out)?; }
        if !err_closed { err_closed = step(&mut stderr, &mut err)?; }
        // Do not reap the group leader while descendants could still hold the pipes.
        if out_closed && err_closed {
            if let Some(status) = child.try_wait()? {
                return Ok(Output { status, stdout: out, stderr: err });
            }
        }
        if previous == (out.len(), err.len()) {
            thread::sleep(Duration::from_millis(5).min(deadline.saturating_duration_since(Instant::now())));
        }
    }
}

pub(crate) fn capture(command: &mut Command, budget: Duration) -> io::Result<Output> {
    let deadline = Instant::now() + budget;
    // Only this read command gets a fresh process group; the app is not in that group.
    let mut child = command.process_group(0).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn()?;
    match drain(&mut child, deadline) {
        Ok(output) => Ok(output),
        Err(error) => {
            let group = child.id() as libc::pid_t;
            // SAFETY: the unreaped child owns the private process group allocated above.
            if unsafe { libc::kill(-group, libc::SIGKILL) } != 0 {
                let signal_error = io::Error::last_os_error();
                if signal_error.raw_os_error() != Some(libc::ESRCH) {
                    child.kill()?;
                }
            }
            child.wait()?;
            Err(error)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn captures_large_stdout_and_stderr_without_truncation() {
        let mut cmd = Command::new("/bin/sh");
        cmd.args(["-c", "/bin/dd if=/dev/zero bs=4096 count=80 2>/dev/null; /bin/dd if=/dev/zero bs=4096 count=80 3>&2 2>/dev/null >&3"]);
        let output = capture(&mut cmd, Duration::from_secs(3)).unwrap();
        assert!(output.status.success());
        assert_eq!(output.stdout, vec![0; 327680]);
        assert_eq!(output.stderr, vec![0; 327680]);
    }

    #[test]
    fn descendant_holding_output_does_not_prevent_deadline() {
        let ticks = std::env::temp_dir().join(format!("watch-recent-test-{}", std::process::id()));
        let mut cmd = Command::new("/bin/sh");
        // A short-lived leader leaves a bounded synthetic descendant writing only to this marker.
        cmd.args(["-c", r#"(i=0; while [ "$i" -lt 60 ]; do
          printf x >> "$1"; /bin/sleep 0.025; i=$((i+1))
        done) & exit 0"#, "fixture"]).arg(&ticks);
        let started = Instant::now();
        let result = capture(&mut cmd, Duration::from_millis(350));
        let at_deadline = std::fs::read(&ticks);
        thread::sleep(Duration::from_millis(125));
        let later = std::fs::read(&ticks);
        let _ = std::fs::remove_file(&ticks);
        assert_eq!(result.unwrap_err().kind(), io::ErrorKind::TimedOut);
        assert!(started.elapsed() < Duration::from_secs(3));
        let at_deadline = at_deadline.unwrap();
        assert!(!at_deadline.is_empty());
        assert_eq!(at_deadline, later.unwrap(), "descendant must stop writing after timeout");
    }
}

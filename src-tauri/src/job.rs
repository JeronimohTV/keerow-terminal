//! A Windows job object holding one agent and every process it starts. Stopping the agent through
//! the job stops the whole tree, also when kiro-cli was found as a `.cmd`/`.bat` shim: killing only
//! the shim's `cmd.exe` would leave the real kiro-cli running, holding the output pipes open.
//! The job is "kill on close", so if keerow-terminal exits or crashes, Windows closes the handle
//! and the tree goes with it.
//!
//! A process the agent starts in the moment between its spawn and `assign` isn't in the job; kiro-cli
//! doesn't start anything that fast.

#[cfg(windows)]
mod imp {
    use std::ffi::c_void;
    use std::os::windows::io::AsRawHandle;
    use std::process::Child;

    #[repr(C)]
    #[derive(Default)]
    struct BasicLimits {
        per_process_user_time_limit: i64,
        per_job_user_time_limit: i64,
        limit_flags: u32,
        minimum_working_set_size: usize,
        maximum_working_set_size: usize,
        active_process_limit: u32,
        affinity: usize,
        priority_class: u32,
        scheduling_class: u32,
    }

    #[repr(C)]
    #[derive(Default)]
    struct IoCounters {
        read_operation_count: u64,
        write_operation_count: u64,
        other_operation_count: u64,
        read_transfer_count: u64,
        write_transfer_count: u64,
        other_transfer_count: u64,
    }

    /// JOBOBJECT_EXTENDED_LIMIT_INFORMATION.
    #[repr(C)]
    #[derive(Default)]
    struct ExtendedLimits {
        basic: BasicLimits,
        io: IoCounters,
        process_memory_limit: usize,
        job_memory_limit: usize,
        peak_process_memory_used: usize,
        peak_job_memory_used: usize,
    }

    const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION: i32 = 9;
    const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x2000;

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn CreateJobObjectW(attributes: *mut c_void, name: *const u16) -> *mut c_void;
        fn SetInformationJobObject(job: *mut c_void, class: i32, info: *const c_void, len: u32) -> i32;
        fn AssignProcessToJobObject(job: *mut c_void, process: *mut c_void) -> i32;
        fn TerminateJobObject(job: *mut c_void, exit_code: u32) -> i32;
        fn CloseHandle(handle: *mut c_void) -> i32;
    }

    pub struct Job(*mut c_void);

    // The handle is only used through these calls, which Windows allows from any thread.
    unsafe impl Send for Job {}
    unsafe impl Sync for Job {}

    impl Job {
        /// A kill-on-close job holding `child`, or the reason it couldn't be made.
        pub fn assign(child: &Child) -> std::io::Result<Job> {
            // SAFETY: plain Win32 calls; every pointer is either null or points at a live local,
            // and the handle is closed by Drop (also on the error paths below).
            unsafe {
                let handle = CreateJobObjectW(std::ptr::null_mut(), std::ptr::null());
                if handle.is_null() {
                    return Err(std::io::Error::last_os_error());
                }
                let job = Job(handle);
                let mut limits = ExtendedLimits::default();
                limits.basic.limit_flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                let info = &limits as *const ExtendedLimits as *const c_void;
                if SetInformationJobObject(job.0, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION, info, size_of::<ExtendedLimits>() as u32) == 0 {
                    return Err(std::io::Error::last_os_error());
                }
                if AssignProcessToJobObject(job.0, child.as_raw_handle()) == 0 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(job)
            }
        }

        /// Stop every process in the job.
        pub fn kill(&self) -> std::io::Result<()> {
            // SAFETY: the handle is valid until Drop.
            if unsafe { TerminateJobObject(self.0, 1) } == 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        }
    }

    impl Drop for Job {
        fn drop(&mut self) {
            // SAFETY: closed exactly once. Kill-on-close stops anything still in the job.
            unsafe { CloseHandle(self.0) };
        }
    }
}

#[cfg(not(windows))]
mod imp {
    /// No job objects here; the agent is killed on its own (see `Agent::kill`). That's enough on Linux:
    /// kiro-cli's engine ends with it (it also ends when the app dies, as the pipe to it closes), and
    /// the agent is reaped by `acp::stop_and_reap`.
    pub struct Job;

    impl Job {
        pub fn assign(_: &std::process::Child) -> std::io::Result<Job> {
            Err(std::io::Error::other("job objects are Windows-only"))
        }

        pub fn kill(&self) -> std::io::Result<()> {
            Ok(())
        }
    }
}

pub use imp::Job;

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::io::Read;
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};

    /// cmd.exe starting a longer-lived child that inherits the output pipe, like a .cmd shim starting
    /// kiro-cli. Killing the job must end the grandchild too, so the pipe closes straight away.
    #[test]
    fn killing_the_job_ends_the_grandchild_and_closes_the_pipe() {
        let mut child = Command::new("cmd.exe")
            .args(["/c", "ping -n 30 127.0.0.1"])
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let job = Job::assign(&child).unwrap();
        let mut out = child.stdout.take().unwrap();
        std::thread::sleep(Duration::from_millis(800)); // let ping start
        let start = Instant::now();
        job.kill().unwrap();
        let mut rest = Vec::new();
        let _ = out.read_to_end(&mut rest); // returns once every holder of the pipe is gone
        let _ = child.wait();
        assert!(start.elapsed() < Duration::from_secs(5), "pipe stayed open for {:?}", start.elapsed());
    }
}

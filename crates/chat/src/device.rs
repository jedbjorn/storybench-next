//! FIFO slots shared across productions. Only new work responds to load.
//! A worker waiting on the sidebar lends its slot until the creator answers.
use super::*;

const GIB: u64 = 1 << 30;
#[derive(Clone, Copy, Debug)]
struct Device {
    cores: usize,
    busy: f64,
    load: f64,
    cpu_stall: f64,
    memory_stall: f64,
    available: u64,
    total: u64,
}
#[derive(Clone, Copy)]
struct Level {
    name: &'static str,
    reason: &'static str,
    slots: usize,
}
impl Default for Level {
    fn default() -> Self {
        Self {
            name: "normal",
            reason: "",
            slots: 2,
        }
    }
}
impl Device {
    fn level(&self) -> Level {
        let free = self.available as f64 / self.total as f64;
        if free < 0.12 || self.available < 2 * GIB || self.memory_stall > 0.1 {
            return Level {
                name: "busy",
                reason: "Memory is low",
                slots: 1,
            };
        }
        if self.busy > 0.9 || self.cpu_stall > 0.4 || self.load > 1.5 {
            return Level {
                name: "busy",
                reason: "Processor is busy",
                slots: 1,
            };
        }
        let most = 4
            .min(self.cores / 4)
            .min((self.available / (3 * GIB)) as usize);
        if self.busy < 0.5 && self.cpu_stall < 0.15 && self.load < 0.7 && free > 0.3 && most > 2 {
            return Level {
                name: "quiet",
                reason: "",
                slots: most,
            };
        }
        Level::default()
    }
}

#[cfg(target_os = "linux")]
fn cpu_times() -> Option<(u64, u64)> {
    let source = fs::read_to_string("/proc/stat").ok()?;
    let times: Vec<u64> = source
        .lines()
        .next()?
        .split_whitespace()
        .skip(1)
        .take(7)
        .map(str::parse)
        .collect::<std::result::Result<_, _>>()
        .ok()?;
    Some((
        *times.get(3)?,
        [0, 1, 2, 3, 5].iter().filter_map(|&i| times.get(i)).sum(),
    ))
}
#[cfg(target_os = "macos")]
fn cpu_times() -> Option<(u64, u64)> {
    // Darwin's libSystem exports this Mach call alongside host_statistics.
    unsafe extern "C" {
        fn mach_host_self() -> libc::mach_port_t;
    }
    // One send right for the lifetime of the app.
    static HOST: std::sync::OnceLock<libc::mach_port_t> = std::sync::OnceLock::new();
    // SAFETY: mach_host_self takes no arguments and returns a port name.
    let host = *HOST.get_or_init(|| unsafe { mach_host_self() });
    let mut ticks = [0i32; 4];
    let mut count = libc::HOST_CPU_LOAD_INFO_COUNT;
    // SAFETY: host_statistics writes four CPU tick counters into this array.
    if unsafe {
        libc::host_statistics(
            host,
            libc::HOST_CPU_LOAD_INFO,
            ticks.as_mut_ptr(),
            &mut count,
        )
    } != 0
    {
        return None;
    }
    let ticks = ticks.map(|v| v as u32 as u64);
    Some((
        ticks[libc::CPU_STATE_IDLE as usize],
        ticks.into_iter().sum(),
    ))
}
#[cfg(windows)]
fn cpu_times() -> Option<(u64, u64)> {
    use windows_sys::Win32::{Foundation::FILETIME, System::Threading::GetSystemTimes};
    let (mut idle, mut kernel, mut user) = (
        FILETIME::default(),
        FILETIME::default(),
        FILETIME::default(),
    );
    // SAFETY: these are independent output structures for GetSystemTimes.
    if unsafe { GetSystemTimes(&mut idle, &mut kernel, &mut user) } == 0 {
        return None;
    }
    let ticks = |time: FILETIME| ((time.dwHighDateTime as u64) << 32) | time.dwLowDateTime as u64;
    Some((ticks(idle), ticks(kernel) + ticks(user)))
}

#[cfg(target_os = "linux")]
async fn memory() -> Option<(u64, u64)> {
    let text = fs::read_to_string("/proc/meminfo").ok()?;
    let read = |key: &str| {
        text.lines()
            .find(|line| line.starts_with(key))?
            .split_whitespace()
            .nth(1)?
            .parse::<u64>()
            .ok()
            .map(|n| n * 1024)
    };
    let mut total = read("MemTotal:")?;
    let mut available = read("MemAvailable:").or_else(|| read("MemFree:"))?;
    let cgroup = |name: &str| {
        fs::read_to_string(format!("/sys/fs/cgroup/memory.{name}"))
            .ok()?
            .trim()
            .parse::<u64>()
            .ok()
    };
    if let Some(limit) = cgroup("max").filter(|n| *n > 0 && *n < total) {
        total = limit;
        available = available.min(limit.saturating_sub(cgroup("current").unwrap_or(0)))
    }
    Some((available, total))
}
#[cfg(target_os = "macos")]
async fn memory() -> Option<(u64, u64)> {
    async fn number(key: &str) -> Option<u64> {
        let out = timeout(
            Duration::from_secs(2),
            tokio::process::Command::new("/usr/sbin/sysctl")
                .args(["-n", key])
                .kill_on_drop(true)
                .output(),
        )
        .await
        .ok()?
        .ok()?;
        String::from_utf8_lossy(&out.stdout).trim().parse().ok()
    }
    let total = number("hw.memsize").await?;
    if let Some(pct) = number("kern.memorystatus_level")
        .await
        .filter(|v| *v <= 100)
    {
        return Some((pct * total / 100, total));
    }
    let data = timeout(
        Duration::from_secs(2),
        tokio::process::Command::new("/usr/bin/vm_stat")
            .kill_on_drop(true)
            .output(),
    )
    .await
    .ok()?
    .ok()?;
    let out = String::from_utf8_lossy(&data.stdout);
    let pages = out
        .lines()
        .find(|line| line.starts_with("Pages free:"))?
        .split_whitespace()
        .last()?
        .trim_end_matches('.')
        .parse::<u64>()
        .ok()?;
    Some((pages * number("hw.pagesize").await?, total))
}
#[cfg(windows)]
async fn memory() -> Option<(u64, u64)> {
    use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
    let mut info = MEMORYSTATUSEX {
        dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32,
        ..Default::default()
    };
    // SAFETY: the initialized size matches the output structure.
    (unsafe { GlobalMemoryStatusEx(&mut info) } != 0)
        .then_some((info.ullAvailPhys, info.ullTotalPhys))
}

fn pressure(resource: &str) -> f64 {
    if !cfg!(target_os = "linux") {
        return 0.;
    }
    fs::read_to_string(format!("/proc/pressure/{resource}"))
        .ok()
        .and_then(|text| {
            text.lines().find_map(|line| {
                line.strip_prefix("some avg10=")?
                    .split_whitespace()
                    .next()?
                    .parse::<f64>()
                    .ok()
            })
        })
        .unwrap_or_default()
        / 100.
}

type Sample = (Instant, u64, u64);
async fn read_device(previous: &mut Option<Sample>) -> Option<Device> {
    let (idle, total) = if let Some((at, idle, total)) = *previous
        && at.elapsed() < Duration::from_secs(30)
    {
        (idle, total)
    } else {
        let start = cpu_times()?;
        tokio::time::sleep(Duration::from_millis(250)).await;
        start
    };
    let (new_idle, new_total) = cpu_times()?;
    *previous = Some((Instant::now(), new_idle, new_total));
    let busy = if new_total <= total {
        0.
    } else {
        (1. - new_idle.saturating_sub(idle) as f64 / (new_total - total) as f64).clamp(0., 1.)
    };
    let cores = std::thread::available_parallelism().map_or(1, usize::from);
    #[cfg(unix)]
    let load = {
        let mut avg = 0.;
        // SAFETY: only the one requested sample may be written to avg.
        unsafe {
            libc::getloadavg(&mut avg, 1);
        }
        avg / (cores as f64)
    };
    #[cfg(windows)]
    let load = 0.;
    let (available, total) = memory().await?;
    Some(Device {
        cores,
        busy,
        load,
        available,
        total,
        cpu_stall: pressure("cpu"),
        memory_stall: pressure("memory"),
    })
}

#[derive(Default)]
struct State {
    queue: VecDeque<String>,
    running: HashSet<String>,
    level: Level,
    measuring: bool,
    measured: bool,
    better: bool,
    previous: Option<Sample>,
}
impl State {
    fn observe(&mut self, level: Level) {
        if self.measured && level.slots > self.level.slots && !self.better {
            self.better = true
        } else {
            self.level = level;
            self.better = false
        }
        self.measured = true;
    }
    fn start(&mut self) {
        while self.running.len() < self.level.slots {
            let Some(id) = self.queue.pop_front() else {
                break;
            };
            self.running.insert(id);
        }
        if self.queue.is_empty() {
            self.measured = false
        }
    }
}
#[derive(Default)]
struct Pool {
    state: Mutex<State>,
    wake: Notify,
    changed: Notify,
}
#[derive(Clone, Default)]
pub(crate) struct Slots(Arc<Pool>);
pub(crate) struct Slot {
    pool: Slots,
    id: String,
}
impl Drop for Slot {
    fn drop(&mut self) {
        let mut state = self.pool.0.state.lock();
        state.queue.retain(|v| v != &self.id);
        state.running.remove(&self.id);
        state.start();
        self.pool.0.wake.notify_waiters();
        if state.queue.is_empty() {
            self.pool.0.changed.notify_one()
        }
    }
}
impl Slot {
    pub fn lend(&self) {
        let mut state = self.pool.0.state.lock();
        if state.running.remove(&self.id) {
            state.start();
            self.pool.0.wake.notify_waiters()
        }
    }
    pub fn resume(&self) {
        self.pool.0.state.lock().running.insert(self.id.clone());
    }
}

impl Slots {
    pub fn status(&self) -> Value {
        let state = self.0.state.lock();
        let mut result = json!({"level":state.level.name,"slots":state.level.slots,"running":state.running.len(),"waiting":state.queue.len()});
        if !state.level.reason.is_empty() {
            result["reason"] = json!(state.level.reason)
        }
        result
    }
    async fn measure(&self) {
        loop {
            let mut last = {
                let mut state = self.0.state.lock();
                if state.queue.is_empty() {
                    state.measuring = false;
                    return;
                }
                state.previous
            };
            let next = read_device(&mut last)
                .await
                .map(|reading| reading.level())
                .unwrap_or_default();
            {
                let mut state = self.0.state.lock();
                state.previous = last;
                state.observe(next);
                state.start();
                self.0.wake.notify_waiters();
                if state.queue.is_empty() {
                    state.measuring = false;
                    return;
                }
            }
            tokio::select! {_=tokio::time::sleep(Duration::from_secs(5))=>{},_=self.0.changed.notified()=>{}}
        }
    }
    pub async fn acquire(
        &self,
        id: &str,
        cancel: &CancellationToken,
        wait: impl Fn(&str),
    ) -> Result<Slot> {
        if cancel.is_cancelled() {
            return Err(anyhow!("Stopped"));
        }
        let slot = Slot {
            pool: self.clone(),
            id: id.to_owned(),
        };
        {
            let mut state = self.0.state.lock();
            state.queue.push_back(id.to_owned());
            if state.running.is_empty() {
                state.start();
                self.0.wake.notify_waiters()
            }
            if !state.queue.is_empty() && !state.measuring {
                state.measuring = true;
                let slots = self.clone();
                tokio::spawn(async move {
                    slots.measure().await;
                });
            }
        }
        loop {
            let wake = self.0.wake.notified();
            if cancel.is_cancelled() {
                return Err(anyhow!("Stopped"));
            }
            let reason = {
                let state = self.0.state.lock();
                if state.running.contains(id) {
                    return Ok(slot);
                }
                state.measured.then_some(state.level.reason)
            };
            if let Some(reason) = reason {
                wait(reason)
            }
            tokio::select! {_=wake=>{},_=cancel.cancelled()=>return Err(anyhow!("Stopped"))}
        }
    }
}

pub(crate) fn background(child: &tokio::process::Child) {
    #[cfg(unix)]
    if let Some(pid) = child.id() {
        // SAFETY: the child PID identifies a process, with no pointer arguments.
        unsafe {
            if libc::getpriority(libc::PRIO_PROCESS, pid) < 10 {
                libc::setpriority(libc::PRIO_PROCESS, pid, 10);
            }
        }
    }
    #[cfg(windows)]
    if let Some(handle) = child.raw_handle() {
        use windows_sys::Win32::System::Threading::*;
        // SAFETY: the child owns the handle for the duration of this call.
        unsafe {
            if !matches!(
                GetPriorityClass(handle),
                IDLE_PRIORITY_CLASS | BELOW_NORMAL_PRIORITY_CLASS
            ) {
                SetPriorityClass(handle, BELOW_NORMAL_PRIORITY_CLASS);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const QUIET: Device = Device {
        cores: 16,
        busy: 0.1,
        load: 0.1,
        cpu_stall: 0.,
        memory_stall: 0.,
        available: 24 * GIB,
        total: 32 * GIB,
    };

    #[test]
    fn memory_pressure_takes_priority_and_load_changes_only_new_work() {
        assert_eq!(QUIET.level().slots, 4);
        assert_eq!(Device { cores: 12, ..QUIET }.level().slots, 3);
        assert_eq!(Device { cores: 4, ..QUIET }.level().slots, 2);
        assert_eq!(Device { busy: 0.6, ..QUIET }.level().slots, 2);
        assert_eq!(Device { load: 0.9, ..QUIET }.level().slots, 2);
        assert_eq!(
            Device {
                available: 8 * GIB,
                ..QUIET
            }
            .level()
            .slots,
            2
        );
        for sample in [
            Device { load: 2., ..QUIET },
            Device {
                cpu_stall: 0.5,
                ..QUIET
            },
            Device {
                busy: 0.95,
                ..QUIET
            },
        ] {
            assert_eq!(sample.level().reason, "Processor is busy");
            assert_eq!(sample.level().slots, 1);
        }
        let busy = Device {
            busy: 0.95,
            available: GIB,
            ..QUIET
        }
        .level();
        assert_eq!(busy.reason, "Memory is low");
        assert_eq!(
            Device {
                memory_stall: 0.2,
                ..QUIET
            }
            .level()
            .slots,
            1
        );

        let mut pool = State::default();
        pool.queue
            .extend(["1", "2", "3", "4", "5"].map(str::to_string));
        pool.observe(busy);
        pool.start();
        assert_eq!(pool.running.len(), 1);
        assert!(pool.running.contains("1"));
        pool.observe(QUIET.level());
        pool.start();
        assert_eq!(pool.running.len(), 1);
        pool.observe(QUIET.level());
        pool.start();
        assert_eq!(pool.running.len(), 4);
        assert_eq!(pool.queue.front().unwrap(), "5");
        pool.observe(busy);
        pool.start();
        assert_eq!(pool.running.len(), 4);
    }

    #[tokio::test]
    async fn waiting_lends_the_slot_and_cancellation_removes_queued_work() {
        let pool = Slots::default();
        let cancel = CancellationToken::new();
        let first = pool.acquire("first", &cancel, |_| {}).await.unwrap();
        {
            // Hold the sampler at a fixed busy reading for this test.
            let mut state = pool.0.state.lock();
            state.measuring = true;
            state.observe(
                Device {
                    busy: 0.95,
                    ..QUIET
                }
                .level(),
            );
        }
        let stop = CancellationToken::new();
        let second = pool.acquire("cancelled", &stop, |reason| {
            assert_eq!(reason, "Processor is busy")
        });
        let third = pool.acquire("next", &cancel, |_| {});
        tokio::pin!(second, third);
        assert!(futures_util::poll!(&mut second).is_pending());
        assert!(futures_util::poll!(&mut third).is_pending());
        assert_eq!(pool.status()["waiting"], 2);
        stop.cancel();
        assert!(second.await.is_err());
        assert_eq!(pool.status()["waiting"], 1);
        first.lend();
        let next = third.await.unwrap();
        first.resume();
        assert_eq!(pool.status()["running"], 2);
        drop(first);
        drop(next);
        assert_eq!(pool.status()["running"], 0);
        assert_eq!(pool.status()["waiting"], 0);
    }
}

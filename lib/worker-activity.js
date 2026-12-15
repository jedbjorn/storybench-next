// Watch evidence of progress without inspecting any of its content. A quiet
// period is advisory. It never aborts a process, retries a job or calls a model.
export function watchWorker(job, quietMs) {
  let timer,
    closed = false,
    holds = 0
  let last = performance.now()

  function display(minutes) {
    if (job.info.quiet?.minutes === minutes) return
    if (minutes) job.info.quiet = { minutes }
    else delete job.info.quiet
    job.run.version++
    if (minutes && !job.quietReported) job.run.notifyQuiet?.(job)
  }
  function schedule(ms) {
    if (!closed && !holds && !timer) timer = setTimeout(tick, Math.max(1, Math.ceil(ms))).unref()
  }
  function tick() {
    timer = undefined
    if (closed || holds) return
    const elapsed = performance.now() - last
    if (elapsed < quietMs) return schedule(quietMs - elapsed)
    const minutes = Math.max(1, Math.floor(elapsed / 60000))
    display(minutes)
    // Only the visible age changes. This never repeats a model notification.
    schedule((minutes + 1) * 60000 - elapsed)
  }
  function reset() {
    clearTimeout(timer)
    timer = undefined
    display()
  }
  function activity() {
    if (closed || holds) return
    last = performance.now()
    if (job.info.quiet) reset()
    // Streaming tokens update the timestamp without allocating a timer per delta.
    schedule(quietMs)
  }
  function close() {
    closed = true
    reset()
  }
  activity()
  return {
    activity,
    close,
    async waitingForCreator(fn) {
      holds++
      reset()
      try {
        return await fn()
      } finally {
        holds--
        activity()
      }
    }
  }
}

export const workerNotification =
  'Storybench will deliver completion, errors and possible stalls in this sidebar turn. Call wait_for_workers once when blocked. Do not poll, sleep or repeat the job.'
export const quietNotification =
  'Possible stall. The app has seen no progress for the indicated minutes. The worker is still running. Quiet is not proof of failure. Give one short status update and end this response. Storybench will deliver the final result automatically. Do not poll, retry, or cancel because of silence.'

// Each wait holds at most one listener, also while the CLI is paused. Only
// a finished batch or a first quiet notice for a job can wake a waiting lead.
export async function awaitWorkers(run, group, windowMs) {
  let timer
  const completed = Promise.all(group.map((job) => job.done))
  const stillRunning = () => group.some((job) => !job.finished)
  const quiet = () => group.filter((job) => !job.finished && job.info.quiet && !job.quietReported)
  const end = windowMs === undefined ? undefined : performance.now() + windowMs
  try {
    while (stillRunning()) {
      const delayed = quiet()
      if (delayed.length) {
        for (const job of delayed) job.quietReported = true
        return delayed
      }
      if (end !== undefined && performance.now() >= end) return []
      const event = Promise.withResolvers()
      run.notifyQuiet = (job) => {
        if (group.includes(job)) event.resolve()
      }
      if (end !== undefined)
        timer = setTimeout(event.resolve, Math.max(1, Math.ceil(end - performance.now())))
      await Promise.race([completed, event.promise])
      clearTimeout(timer)
    }
    for (const job of group) job.collected = true
    return null
  } finally {
    clearTimeout(timer)
    delete run.notifyQuiet
  }
}

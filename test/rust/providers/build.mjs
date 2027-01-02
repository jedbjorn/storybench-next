// The frozen start() accepts richer provider callbacks than the three wire
// protocols. Only expose those input fields in the private Linux test build.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

export function build(repo, trial, destination, stock, diagnostic) {
  const work = join(trial, 'source')
  mkdirSync(work)
  execFileSync('cp', ['-R', '--reflink=auto', 'Cargo.toml', 'Cargo.lock', 'src', 'crates', work], {
    cwd: repo
  })

  if (stock) compile(work, trial, stock)

  // Fail on ambiguous anchors instead of silently running a different fixture.
  function inject(file, original, replacement) {
    const path = join(work, 'crates/chat/src', file)
    const source = readFileSync(path, 'utf8')
    assert.equal(source.match(original)?.length, 1, 'Check provider hook in ' + file)
    writeFileSync(
      path,
      source.replace(original, () => replacement)
    )
  }
  inject(
    'workers.rs',
    /const QUIET: Duration = Duration::from_secs\(300\);/g,
    'const QUIET: Duration = Duration::from_millis(1800);'
  )
  // Only the read transport changes. Preserve quota parsing, caching and routing.
  inject(
    'quota.rs',
    /        let env = &self.env;[\s\S]*?Ok\(response.json\(\).await\?\)/g,
    '        Ok(serde_json::from_slice(&tokio::fs::read(self.home.join("offline-usage.json")).await?)?)'
  )
  // Preserve validation of the thread, turn and actual compaction receipt.
  inject(
    'providers/codex/turn.rs',
    /return Ok\(Some\(json!\(\{\}\)\)\);/g,
    'return Ok(Some(json!({"after":turn["fixtureAfter"]})));'
  )
  inject(
    'providers/codex/interaction.rs',
    /"Run this command once\?",/g,
    'p["fixtureTitle"].as_str().unwrap_or("Run this command once?"),'
  )
  inject(
    'providers/opencode/events.rs',
    /"session.execution.started" => self.running = true,/g,
    '"fixture.status" => self.call.on_status(props["status"].s()),\n            "session.execution.started" => self.running = true,'
  )

  compile(work, trial, destination)
  if (diagnostic) {
    // Separate diagnostic only. Keep the primary binary's original clock.
    // Compress the age-display minute to three seconds so a pending age
    // tick can occur inside the frozen test's 15-second worker wait.
    inject('workers.rs', /elapsed\.as_secs\(\) \/ 60/g, 'elapsed.as_secs() / 3')
    inject('workers.rs', /\(minutes \+ 1\) \* 60/g, '(minutes + 1) * 3')
    compile(work, trial, diagnostic)
  }
}

function compile(work, trial, destination) {
  console.log('Building isolated native executable offline', destination)
  const target = join(trial, 'target')
  execFileSync(
    'cargo',
    [
      'build',
      '--locked',
      '--offline',
      '--quiet',
      '--jobs',
      '6',
      '--bin',
      'storybench',
      '--target-dir',
      target
    ],
    {
      cwd: work,
      stdio: 'inherit',
      env: {
        ...process.env,
        CARGO_INCREMENTAL: '0',
        CARGO_BUILD_BUILD_DIR: join(trial, 'build'),
        TMPDIR: trial
      }
    }
  )
  execFileSync('cp', ['--reflink=auto', join(target, 'debug/storybench'), destination])
}

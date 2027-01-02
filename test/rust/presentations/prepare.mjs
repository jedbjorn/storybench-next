import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cp, mkdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

export const revision = 'c5abffbb47078b78bdf1b21f54b0803768b90a78'
export const asset = 'Storybench-Linux-x64.tar.gz'
export const manifest = 'Storybench-update.json'
export const index = '/releases?per_page=100'
export const current = 'v3.0.0-alpha.9'

export function replaceOnce(source, before, after, description = String(before)) {
  const count = typeof before === 'string'
    ? source.split(before).length - 1
    : [...source.matchAll(new RegExp(before.source, before.flags + 'g'))].length
  assert.equal(count, 1, 'Expected one fixture seam for ' + description)
  return source.replace(before, () => after)
}

export async function archive(repo, snapshot) {
  await mkdir(snapshot)
  const frozen = execFileSync('git', [
    'archive', revision, 'bin', 'lib', 'web', 'plugins', 'examples', 'test',
    'package.json', 'package-lock.json'
  ], { cwd: repo, maxBuffer: 32 << 20 })
  execFileSync('tar', ['-xf', '-', '-C', snapshot], { input: frozen })
  const { packages } = JSON.parse(await readFile(join(snapshot, 'package-lock.json')))
  for (const name of Object.keys(packages[''].dependencies)) {
    const dependency = join('node_modules', name)
    const installed = JSON.parse(await readFile(join(repo, dependency, 'package.json')))
    assert.equal(installed.version, packages[dependency].version, 'Frozen dependency ' + name)
  }
  await symlink(join(repo, 'node_modules'), join(snapshot, 'node_modules'), 'dir')
}

export async function browserScript(snapshot, engine, suite) {
  const archived = join(snapshot, 'test', (suite === 'poster' ? 'deck' : suite) + '.browser.js')
  if (engine === 'control' && suite !== 'poster') return archived
  let source = await readFile(archived, 'utf8')
  if (suite === 'poster') {
    // Keep the original setup through MCP registration, then run the
    // contiguous poster block independently of the earlier ZIP assertions.
    const setup = '  assert(fileId)\n'
    const poster = '  // The thumbnail renderer must not run draft JS or reach the main app.'
    const start = source.indexOf(setup)
    const end = source.indexOf(poster)
    assert(start >= 0 && end > start)
    source = source.slice(0, start + setup.length) + source.slice(end)
  }
  const executable = join(snapshot, 'test', engine + '-' + suite + '.browser.js')
  if (engine === 'control') {
    await writeFile(executable, source)
    return executable
  }
  const adapter = pathToFileURL(join(import.meta.dirname, 'native.mjs')).href
  let script = replaceOnce(source, "'../lib/server.js'", JSON.stringify(adapter))
  if (suite === 'sample') {
    script = replaceOnce(script, "const payload = Buffer.from('sample update')\n", '')
    script = replaceOnce(script, "const asset = 'Storybench-source.tar.gz'",
      `const asset = '${asset}'\nconst payload = await releaseArchive(version)`)
    script = replaceOnce(script, 'import { start }', 'import { releaseArchive, start }')
    for (const count of [0, 1]) {
      const assertion = '  assert.equal(installed, ' + count + ')'
      script = replaceOnce(script, assertion, '  await server.observeInstall()\n' + assertion)
    }
  } else {
    script = replaceOnce(script, "command: process.execPath,\n      args: ['bin/storybench.js',",
      'command: process.env.SB_PRESENTATIONS_BIN,\n      args: [')
    if (suite === 'deck') {
      script = replaceOnce(script, "await run(process.execPath, [\n    'bin/storybench.js',",
        'await run(process.env.SB_PRESENTATIONS_BIN, [')
    }
    script = replaceOnce(script, '  assert.deepEqual(probes, [])',
      '  await server.flushRequests()\n  assert.deepEqual(probes, [])')
    assert.doesNotMatch(script, /bin\/storybench\.js|process\.execPath/)
  }
  const assertions = (body) => body.split('\n').filter((line) => /\bassert[.(]/.test(line))
  assert.deepEqual(assertions(script), assertions(source), suite + ' assertion drift')
  await writeFile(executable, script)
  return executable
}

export async function prepareNative(repo, checkout) {
  await mkdir(checkout)
  for (const name of ['Cargo.toml', 'Cargo.lock', 'src', 'crates']) {
    await cp(join(repo, name), join(checkout, name), { recursive: true })
  }
  const updates = join(checkout, 'src/updates.rs')
  let source = await readFile(updates, 'utf8')
  source = replaceOnce(source, /^const INDEX: &str = "[^"]+";$/m, `const INDEX: &str = "${index}";`)
  source = replaceOnce(source, /^const KEY_SPKI: &str = "[^"]+";$/m, '')
  source = replaceOnce(source, '.decode(KEY_SPKI)',
    '.decode(std::env::var("SB_PRESENTATIONS_KEY").expect("ephemeral fixture key"))')
  source = replaceOnce(source, '    Updater::new(\n        format!("v{}", env!("CARGO_PKG_VERSION")),\n        key,\n        Client::new(INDEX, RELEASES),',
    `    let origin = std::env::var("SB_PRESENTATIONS_RELEASES").expect("fixture release origin");
    let url = url::Url::parse(&origin).expect("fixture URL");
    assert_eq!(url.scheme(), "http");
    assert_eq!(url.host_str(), Some("127.0.0.1"));
    assert_eq!(url.port().map(|port| format!("http://127.0.0.1:{port}")).as_deref(), Some(origin.as_str()));
    Updater::new(
        "${current}".into(),
        key,
        Client::new(&format!("{origin}{INDEX}"), RELEASES),`, 'updater dependency initialization')
  source = replaceOnce(source, '        format!("{}/download/{version}/{name}", self.releases)',
    '        format!("{}/download/{version}/{name}", self.index.strip_suffix(INDEX).expect("fixture origin"))')
  source = replaceOnce(source, 'http: reqwest::Client::new(),',
    'http: reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none()).build().expect("fixture HTTP client"),')
  source = replaceOnce(source, '            .await?;\n        ensure!(\n            response.status().is_success(),',
    `            .await?;
        // Equivalent to the legacy fixture's injected Error("Offline").
        if url == self.index && response.status() == 503
            && response.headers().get("x-storybench-fixture-error").is_some_and(|value| value == "Offline")
        {
            bail!("Offline");
        }
        ensure!(
            response.status().is_success(),`)
  source = replaceOnce(source, '        install.run(bytes, &offer).await?;',
    `        install.run(bytes.clone(), &offer).await?;
        std::fs::write(std::env::var("SB_PRESENTATIONS_INSTALL_BYTES")?, bytes)?;`)
  await writeFile(updates, source)

  const http = join(checkout, 'src/server/http.rs')
  source = await readFile(http, 'utf8')
  source = replaceOnce(source,
    'pub(super) async fn handle(State(app): State<Arc<App>>, req: Request) -> Response {',
    `pub(super) async fn handle(State(app): State<Arc<App>>, req: Request) -> Response {
    if req.uri().path() == "/poster-probe" {
        use std::io::Write;
        let log = std::env::var_os("SB_PRESENTATIONS_REQUESTS").expect("fixture request log");
        let mut file = std::fs::OpenOptions::new().create(true).append(true).open(log)
            .expect("open fixture request log");
        writeln!(file, "{}", req.uri()).expect("write fixture request log");
    }`)
  await writeFile(http, source)
}

export async function distribution(repo, executable, path) {
  await mkdir(path)
  for (const name of ['web', 'plugins', 'examples', 'lib']) {
    await cp(join(repo, name), join(path, name), { recursive: true })
  }
  await symlink(join(repo, 'node_modules'), join(path, 'node_modules'), 'dir')
  // Cargo can replace the source executable while the browser is running.
  const binary = join(path, 'storybench')
  execFileSync('cp', ['--reflink=auto', '--', executable, binary])
  await writeFile(join(path, '.storybench-release'), 'presentation parity fixture\n')
  console.log('Native executable SHA256', createHash('sha256').update(await readFile(binary)).digest('hex'))
  return binary
}

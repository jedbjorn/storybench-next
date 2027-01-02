import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

const legacyImportInstructions =
  'To bring recordings in, request import_source; the creator approves the move in Storybench.'
const nativeImportInstructions =
  'To bring recordings in, use import_source. It moves originals into Source immediately. Report skipped files and any originals kept.'
const workerImportInstructions =
  'The lead can use import_source to move recordings into Source immediately.'
const legacyImportDescription =
  'Request moving outside files into Source. Runs after creator approval in Storybench, then deletes originals. Never cp footage in.'
const nativeImportDescription =
  'Move local files or folders into Source immediately. Supply absolute paths and an optional destination folder. Returns imported files, whether each original was removed, skipped entries, bytes and revision. Never cp footage in.'

export function expectNativeInstructions(instructions, worker) {
  return instructions.replace(
    legacyImportInstructions,
    worker ? workerImportInstructions : nativeImportInstructions
  )
}

export function expectNativeTools(tools) {
  return tools.map((tool) => {
    if (tool.name !== 'import_source') return tool
    assert.equal(tool.description, legacyImportDescription)
    return { ...tool, description: nativeImportDescription }
  })
}

export function legacyCatalogSize(tools) {
  const measured = tools.map((tool) => {
    if (tool.name !== 'import_source') return tool
    assert.equal(tool.description, nativeImportDescription)
    return { ...tool, description: legacyImportDescription }
  })
  return { tools: measured.length, bytes: Buffer.byteLength(JSON.stringify(measured)) }
}

export async function expectNativePipeline(plan, { snapshot, mode, step }) {
  const expected = { ...plan }
  if (mode === 'video' && step === 'setup') {
    const management = plan.handoff.findIndex((line) =>
      line.startsWith('For requested production management, use workspace_admin discover')
    )
    assert.ok(management >= 0, 'Expected the frozen management guidance')
    expected.handoff = plan.handoff.toSpliced(
      management + 1,
      0,
      "The lead's import_source call moves recordings into Source immediately. Ignore older plugin guidance about approval in Assets. Report the returned paths, skipped files and any originals kept."
    )
  }
  if (process.platform === 'darwin') {
    const { macPath } = await import(pathToFileURL(join(snapshot, 'lib', 'production-tools.js')).href)
    const python = `env PATH="${macPath}:$PATH" python3`
    for (const key of ['check', plan.configured ? 'inspect' : 'init']) {
      assert.ok(plan[key].startsWith(python + " '"), key)
      expected[key] = python + ' -B' + plan[key].slice(python.length)
    }
    assert.equal(plan.shell, `export PATH="${macPath}:$PATH"`)
    expected.shell = plan.shell + '\nexport PYTHONDONTWRITEBYTECODE=1'
  } else if (process.platform === 'win32') {
    const { runtimeEnv } = await import(pathToFileURL(join(snapshot, 'lib', 'platform.js')).href)
    const quote = (value) => "'" + value.replace(/['‘’]/g, '$&$&') + "'"
    const { PATH, TESSDATA_PREFIX } = runtimeEnv({})
    assert.equal(
      plan.shell,
      '$env:Path = ' +
        quote(PATH + ';') +
        ' + $env:Path' +
        (TESSDATA_PREFIX ? '\n$env:TESSDATA_PREFIX = ' + quote(TESSDATA_PREFIX) : '')
    )
    // The staged executable is beside the archived plugins, with no bundled
    // media directory. Installed-media discovery has a separate Rust fixture.
    const runtime = dirname(process.env.SB_MCP_BINARY)
    const prefix = runtime.includes(';') ? '"' + runtime + '"' : runtime
    expected.shell = '$env:Path = ' + quote(prefix + ';') + ' + $env:Path'
  }
  return expected
}

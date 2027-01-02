export const frozenRevision = 'c5abffbb47078b78bdf1b21f54b0803768b90a78'

export const storeTests = [
  'store.test.js',
  'store-style.test.js',
  'projects.test.js',
  'outputs.test.js',
  'project-storage.test.js',
  'source-import.test.js',
  'html-folder.test.js',
  'deliverables.test.js',
  'release-admin.test.js',
  'release-upload.test.js',
  'consumed-cleanup.test.js',
  'project-retirement.test.js',
  'inbox.test.js'
]

export const supplemental = 'catalog-contract.test.js'
export const directImports = 'direct-import.test.js'

export const jsOnly = ['library-browse.test.js', 'library-summary.test.js', 'release-cleanup.test.js']

export const httpOnly = {
  'library-index.test.js': 'All seven tests exercise HTTP, including startup, polling and media routes.'
}

export const outsideStore = {
  'Startup purges local chat and inbox data only for the retired project':
    'HTTP startup, chat and inbox integration.',
  'Startup purges local chat and inbox data only for the retired production':
    'HTTP startup, chat and inbox integration.'
}

export const outsideNative = {
  'An agent request moves nothing until the creator approves it once':
    'Superseded by direct agent imports. Native tests verify immediate moves and actor attribution.',
  'Approval refuses files that changed after the request, and requests expire':
    'Superseded by direct agent imports. Native tests cover file changes, selection and old records.',
  'Interrupted releases never expose a partial package or overwrite existing files':
    'Part of the test monkeypatches Node fs.copyFileSync; native release provides no matching fault hook.',
  'a late attachment copy failure discards staged copies and text across the batch':
    'Monkeypatches Node fs.copyFileSync at a specific attachment.',
  'A failed description write leaves no partial upload or release record':
    'Monkeypatches Node fs.writeFileSync during native publication.',
  'A directory replaced by a link during the sweep cannot redirect deletion':
    'Uses a Node fs.accessSync hook to time the swap inside the sweep.',
  'An original that is already gone is reported as already moved':
    'Calls the legacy internal removeOriginal helper, with no corresponding public native helper.',
  'The desktop picker reads kdialog or zenity output and treats cancel as empty':
    'Tests the legacy desktop picker helper with fake executables.',
  'chat carries only recent active decisions and a discovery index, never old content':
    'Store creates the fixture; the assertions exercise JS posture and chat-context formatting.'
}

export const clockAvailable = process.platform === 'linux' && ['x64', 'arm64'].includes(process.arch)
export const requiresClock = [
  'Legacy draft retention starts at supersession and skips raw material, current cuts, image groups and unapproved previews',
  'Retirement is revision checked, reversible and separate from archiving',
  'Only automatic cleanup removes the entire retired group after 72 hours',
  'Project deletion pauses for edited file',
  'Project deletion pauses for hidden addition',
  'Project deletion pauses for forged deadline',
  'Project deletion pauses for missing production',
  'Project deletion pauses for missing key',
  'Empty and legacy projects retire independently',
  'Retire a single archived production, restore it, then auto-clean only that folder',
  'Independent production schedules pause on changed hidden files and missing parents'
]

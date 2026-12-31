import { execFileSync } from 'node:child_process'
import { copyFileSync, cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { build } from 'esbuild'
import {
  CODEX_LICENSE,
  CODEX_RELEASE_TAG,
  CODEX_TARGETS,
  CODEX_VARIANT,
  CODEX_VERSION,
  RIPGREP_LICENSE,
  RIPGREP_VERSION,
  assertNoSymlinkChain,
  sha256Hex,
  validateRelPath,
} from './codex-package.mjs'
import { CODEX_THIRD_PARTY_LICENSES, NODE_LICENSE_PINS, notices } from './notices.mjs'

const windows = process.platform === 'win32'
const ownership = 'FREE Desktop runtime v1\n'
const stat = path => lstatSync(path, { throwIfNoEntry: false })

// Never traverse stale directory links or junctions on refresh.
function discard(path) {
  if (!lstatSync(path).isDirectory()) return unlinkSync(path)
  for (const name of readdirSync(path)) discard(join(path, name))
  rmdirSync(path)
}

async function publish(populate) {
  const target = resolve('runtime'), parent = dirname(target)
  for (let dir = target; dir !== dirname(dir); dir = dirname(dir)) {
    if (stat(dir)?.isSymbolicLink()) throw Error('Refusing to build through a directory link.')
  }
  const marker = join(target, '.free-runtime')
  const existing = stat(target)
  if (existing && (!existing.isDirectory() || (readdirSync(target).length &&
      (!stat(marker)?.isFile() || readFileSync(marker, 'utf8') !== ownership)))) {
    throw Error('Output already contains files not owned by the desktop build.')
  }
  mkdirSync(parent, { recursive: true })
  const stage = mkdtempSync(join(parent, '.free-build-'))
  const next = join(stage, 'new'), old = join(stage, 'old')
  mkdirSync(next)
  try {
    await populate(next, target)
    writeFileSync(join(next, '.free-runtime'), ownership)
    if (existing) renameSync(target, old)
    try { renameSync(next, target) }
    catch (error) {
      if (existing) renameSync(old, target)
      throw error
    }
  } catch (error) {
    if (!stat(old)) discard(stage)
    throw error
  }
  discard(stage)
}

const library = windows ? 'Lib' : 'lib/python3.13'
const venv = resolve('python/.venv')
const executable = join(venv, windows ? 'Scripts/python.exe' : 'bin/python3')

// Discover the shared reader's import closure, including local imports inside functions.
// The distributable site-packages set comes only from the locked wheels' installation records.
export const manifest = String.raw`
import ast, json, os, re, sys, tomllib
from pathlib import Path
from importlib.metadata import distributions
if sys.version_info[:2] != (3,13): sys.exit("Python 3.13 required")
root = Path("../parsing_service/src")
todo = [Path("python/pdf.py"), Path("python/reader.py")]
seen = set()
while todo:
    p = todo.pop()
    if p in seen: continue
    seen.add(p)
    for n in ast.walk(ast.parse(p.read_text(encoding="utf-8"))):
        if isinstance(n,ast.Import):
            names = [a.name for a in n.names]
        elif isinstance(n,ast.ImportFrom) and not n.level:
            names = [n.module, *(n.module+"."+a.name for a in n.names)]
        else: continue
        for name in names:
            if name.split(".")[0] != "kei_exp": continue
            while name:
                part = root.joinpath(*name.split("."))
                candidate = part / "__init__.py" if part.is_dir() else part.with_suffix(".py")
                if candidate.is_file(): todo.append(candidate)
                name = name.rpartition(".")[0]
modules = sorted(p.relative_to(root).as_posix() for p in seen if p.is_relative_to(root))
site = Path("python/.venv", sys.argv[1], "site-packages")
locked = {(p["name"], p["version"]) for p in tomllib.loads(Path("python/uv.lock").read_text())["package"]}
installed, wheels = {}, []
for dist in distributions(path=[str(site)]):
    name = re.sub("[-_.]+","-",dist.name).lower()
    version = dist.version
    if (name,version) not in locked: sys.exit("Unpinned package in desktop Python environment")
    installed[name] = version
    if sys.argv[2] == "bundle":
        # Some Windows wheels mix separators in RECORD. PackagePath always uses POSIX semantics.
        wheels.append(sorted({f.as_posix() for f in map(Path, dist.files or [])
            if f.parts and not f.anchor and ".." not in f.parts
            and not re.search(r"[:\\\x00-\x1f\x7f]", f.as_posix())
            and (os.name != "nt" or not os.path.isreserved(f))}))
required = tomllib.loads(Path("python/pyproject.toml").read_text())["project"]["dependencies"]
if any(re.match(r"[\w.-]+",p)[0] not in installed for p in required): sys.exit("Missing desktop Python packages")
print(json.dumps(dict(prefix=sys.base_prefix, python=sys.version.split()[0], modules=modules, packages=installed, wheels=wheels)))
`

export function portable(path) {
  // PyTorch lists third-party licenses below paths such as fbgemm_gpu/test/.
  if (/^[^/]+\.dist-info\/licenses\/(?:[\w-][\w.+-]*\/)*LICENSE(?:\.(?:txt|md|rst))?$/i.test(path)) return true
  return !/(^|\/)(?:__pycache__|test|tests|examples|demos|benchmarks|\.agents|\.env[^/]*|\.git|sitecustomize\.py|usercustomize\.py)($|\/)/i.test(path) &&
    !/(?:\.(?:py[co]|pdb|pdf|safetensors|onnx|pt|pth|exe|whl|sqlite|key)|\/(?:direct_url\.json|uv_cache\.json|RECORD|INSTALLER|REQUESTED))$/i.test(path)
}

function copy(source, destination) {
  mkdirSync(dirname(destination), { recursive: true })
  copyFileSync(source, destination)
}

const crt = /^(?:msvcp|vcruntime|vccorlib|concrt)140(?:_\w+)?\.dll$/i

// Resolve both interpreters' release dependencies from one vendor directory.
export function stageCrt(root, bundle, source = (bundle ? process.env.FREE_DESKTOP_CRT : undefined) ?? dirname(process.execPath)) {
  if (!source) throw Error('Expected the MSVC redistributable directory.')
  const folder = resolve(source)
  for (let dir = folder; dir !== dirname(dir); dir = dirname(dir))
    if (!lstatSync(dir).isDirectory()) throw Error('Refusing an MSVC runtime directory link.')
  const files = new Map()
  for (const name of readdirSync(folder)) {
    if (!crt.test(name)) continue
    const path = join(folder, name), info = lstatSync(path)
    if (!info.isFile() || !info.size || files.has(name.toLowerCase())) throw Error('Invalid MSVC runtime file.')
    files.set(name.toLowerCase(), path)
  }
  if (bundle) for (const name of ['vcruntime140', 'vcruntime140_1', 'vcruntime140_threads', 'msvcp140', 'msvcp140_atomic_wait']) {
    if (!files.has(name + '.dll')) throw Error('Missing ' + name + '.dll. Set FREE_DESKTOP_CRT to the x64 MSVC redistributable directory.')
  }
  for (const [name, path] of files)
    for (const dir of bundle ? ['node', 'python'] : ['node']) copy(path, join(root, dir, name))
}

function copyWheels(site, destination, wheels) {
  const source = realpathSync.native(site)
  for (const wheel of wheels) {
    const files = wheel.filter(file => portable(file) || ['pywin32.pth', 'distutils-precedence.pth'].includes(file))
    const metadata = files.find(file => /^[^/]+\.dist-info\/METADATA$/.test(file))
    if (!metadata) throw Error('A desktop wheel is missing package metadata.')
    for (const file of files) {
      const path = realpathSync.native(join(site, file))
      if (!path.startsWith(source + sep)) throw Error('An installed Python file points outside the desktop environment.')
      copy(path, join(destination, file))
    }
    // importlib.metadata.files() locates native libraries (e.g. rtree.libs) via the installed RECORD.
    const record = dirname(metadata) + '/RECORD'
    // tvm_ffi locates xgrammar's native library by its literal RECORD suffix. Use minimal CSV quoting.
    const rows = [...files, record].map(file =>
      (/[",\r\n]/.test(file) ? '"' + file.replaceAll('"', '""') + '"' : file) + ',,\n')
    writeFileSync(join(destination, record), rows.join(''))
  }
}

function python(root, bundle, target) {
  if (!stat(executable)) throw Error('Create python/.venv with uv sync --frozen in python/.')
  let info
  try {
    info = JSON.parse(execFileSync(executable, ['-I', '-S', '-B', '-c', manifest, library, bundle ? 'bundle' : 'dev'],
      { encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore','pipe','pipe'] }))
  } catch { throw Error('Python 3.13, the frozen desktop environment and the parsing_service sources are required.') }
  const { prefix, modules, wheels, packages } = info
  const base = realpathSync(prefix)
  for (const file of ['pdf.py', 'count_pdf_pages.py', 'reader.py', 'free_cuda.py', 'accelerator_device.py']) copy(join('python',file), join(root,'service/python',file))
  for (const name of [...modules, 'kei_exp/kie/extract/desktop_tesseract.json']) {
    if (name.startsWith('kei_exp/workflows/') || name === 'kei_exp/api.py') throw Error('Unexpected web dependency.')
    copy(join('../parsing_service/src',name), join(root,'service/src',name))
  }
  cpSync(base, join(root, 'python'), {
    recursive: true, dereference: true,
    filter(path) {
      if (path === base) return true
      const rel = relative(base, path).split(sep).join('/')
      if (rel === library + '/site-packages' || /(^|\/)(ensurepip|idlelib|venv|tkinter|turtledemo)$/.test(rel)) return false
      if (bundle && windows && crt.test(rel)) return false
      if (rel !== 'python.exe' && !portable(rel)) return false
      if (!(rel === library || rel.startsWith(library + '/') || /^LICENSE|^licenses(\/|$)/i.test(rel) ||
          (windows ? /^(DLLs(\/|$)|python\.exe$|[^/]+\.dll$)/i : /^(bin|bin\/python3|lib|lib\/[^/]+\.(so(\.\d+)*|dylib))$/).test(rel))) return false
      if (lstatSync(path).isSymbolicLink() && !realpathSync(path).startsWith(base + sep)) throw Error('CPython contains an external link.')
      return true
    },
  })
  const site = join(venv, library, 'site-packages'), destination = join(root, 'python', library, 'site-packages')
  if (!bundle) {
    // Load the development environment (including its Windows DLL hooks) without administrator privileges.
    const packages = relative(join(target, 'python'), site)
    if (isAbsolute(packages)) throw Error('Use --bundle when staging on a different drive.')
    mkdirSync(destination)
    writeFileSync(join(destination, 'desktop-dev.pth'),
      'import os, site, sys; site.addsitedir(os.path.join(sys.prefix, ' + JSON.stringify(packages) + '))\n')
  } else {
    copyWheels(site, destination, wheels)
  }
  return { python: info.python, packages }
}

const require = createRequire(import.meta.url)
async function service(root) {
  const target = [process.platform,process.arch]
  if (windows) target.push('msvc')
  if (process.platform === 'linux') target.push(process.report.getReport().header.glibcVersionRuntime ? 'gnu' : 'musl')
  const keyring = require.resolve('@napi-rs/keyring')
  const binary = createRequire(keyring).resolve('@napi-rs/keyring-' + target.join('-'))
  // Node's dynamic import cannot load a .node binary. esbuild writes a relative require at the lazy call site.
  const result = await build({ entryPoints:['src/server.ts'], outfile:join(root,'service/server.cjs'),
    platform:'node', format:'cjs', target:'node24', bundle:true, metafile:true, legalComments:'external',
    alias:{'@napi-rs/keyring': binary}, loader:{'.node':'copy'}, assetNames:'[name]', supported:{'dynamic-import':false} })
  const node = dirname(process.execPath)
  copy(process.execPath, join(root,windows ? 'node/node.exe' : 'node/bin/node'))
  const scratchLicense = join('.scratch', 'node-' + process.version + '-LICENSE')
  const license = [join(node,'LICENSE'), join(node,'../LICENSE'),join(node,'../share/doc/node/LICENSE'),
    scratchLicense].find(p => stat(p)?.isFile())
  if (license) {
    if (license === scratchLicense && NODE_LICENSE_PINS[process.version]) {
      const expected = NODE_LICENSE_PINS[process.version][1]
      if (sha256Hex(readFileSync(license)) !== expected) {
        throw Error('Cached Node license SHA-256 mismatch: ' + license)
      }
    }
    copy(license, join(root,'licenses/node/LICENSE'))
  }
  const dirs = new Set([dirname(keyring)])
  for (const path of Object.keys(result.metafile.inputs)) {
    const match = /^(.*\/node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(path)
    if (match) dirs.add(match[1])
  }
  const npm = {}
  for (const dir of dirs) {
    const {name,version,license} = JSON.parse(readFileSync(join(dir,'package.json'),'utf8'))
    npm[name] = {version,license}
    for (const file of readdirSync(dir)) if (/^(LICENSE|NOTICE|COPYING)/i.test(file) && stat(join(dir,file)).isFile())
      copy(join(dir,file), join(root,'licenses',name,file))
  }
  return {node:process.version, source:process.release.sourceUrl, npm}
}

const SHA256_RE = /^[a-f0-9]{64}$/
const BUNDLED_CODEX_FILE_RE = /^(?:codex-app-server|codex-exec-server|codex-code-mode-host|codex-command-runner)(?:\.exe)?$|^codex-package\.json$/i

export function assertNoBundledCodex(root) {
  if (stat(join(root, 'codex'))) {
    throw Error('runtime/codex must not be bundled in the desktop installer.')
  }
  function walk(dir) {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name)
      const info = stat(full)
      if (!info || info.isSymbolicLink()) continue
      if (BUNDLED_CODEX_FILE_RE.test(name)) {
        throw Error(`Unexpected bundled Codex artifact in runtime: ${relative(root, full)}`)
      }
      if (info.isDirectory()) walk(full)
    }
  }
  if (stat(root)?.isDirectory()) walk(root)
}

export function readOptionalCodexCatalog(catalogPath = resolve(import.meta.dirname, 'src/codex-release-catalog.json')) {
  const resolvedPath = resolve(catalogPath)
  assertNoSymlinkChain(resolvedPath)
  const info = stat(resolvedPath)
  if (!info || info.isSymbolicLink() || !info.isFile()) {
    throw Error(`Missing or invalid Codex release catalog: ${resolvedPath}`)
  }
  let catalog
  try {
    catalog = JSON.parse(readFileSync(resolvedPath, 'utf8'))
  } catch (err) {
    throw Error(`Invalid JSON in Codex release catalog ${resolvedPath}: ${err instanceof Error ? err.message : String(err)}`)
  }
  if (catalog?.format !== 'free-codex-runtime-1') throw Error('Unsupported Codex release catalog format.')
  if (catalog.version !== CODEX_VERSION) throw Error(`Codex catalog version mismatch: expected ${CODEX_VERSION}`)
  if (catalog.tag !== CODEX_RELEASE_TAG) throw Error(`Codex catalog tag mismatch: expected ${CODEX_RELEASE_TAG}`)
  if (catalog.variant !== CODEX_VARIANT) throw Error(`Codex catalog variant mismatch: expected ${CODEX_VARIANT}`)
  if (catalog.licenses?.codex !== CODEX_LICENSE) {
    throw Error(`Codex catalog license mismatch: expected ${CODEX_LICENSE}`)
  }
  if (catalog.licenses?.ripgrepVersion !== RIPGREP_VERSION) {
    throw Error(`Codex catalog ripgrepVersion mismatch: expected ${RIPGREP_VERSION}`)
  }
  if (catalog.licenses?.ripgrep !== RIPGREP_LICENSE) {
    throw Error(`Codex catalog ripgrep license mismatch: expected ${RIPGREP_LICENSE}`)
  }
  const targets = catalog.targets
  if (!targets || typeof targets !== 'object' || Array.isArray(targets)) {
    throw Error('Codex catalog targets missing.')
  }
  const actualKeys = Object.keys(targets).sort()
  const expectedKeys = Object.keys(CODEX_TARGETS).sort()
  if (actualKeys.length !== expectedKeys.length || actualKeys.some((k, i) => k !== expectedKeys[i])) {
    throw Error(`Codex catalog target keys mismatch: expected [${expectedKeys.join(', ')}], got [${actualKeys.join(', ')}]`)
  }
  for (const [key, expected] of Object.entries(CODEX_TARGETS)) {
    const entry = targets[key]
    if (!entry || entry.target !== expected.target) {
      throw Error(`Codex catalog missing or mismatched target for ${key}`)
    }
    const expectedArchiveName = `codex-app-server-package-${expected.target}.tar.gz`
    if (entry.archive?.name !== expectedArchiveName) {
      throw Error(`Codex catalog archive name mismatch for ${key}: expected ${expectedArchiveName}`)
    }
    if (typeof entry.archive?.sha256 !== 'string' || !SHA256_RE.test(entry.archive.sha256) || entry.archive.sha256 !== expected.sha256) {
      throw Error(`Codex catalog archive SHA-256 mismatch for ${key}`)
    }
    if (!Number.isSafeInteger(entry.archive?.size) || entry.archive.size <= 0) {
      throw Error(`Codex catalog invalid archive size for ${key}`)
    }
    if (!Number.isSafeInteger(entry.archive?.expandedSize) || entry.archive.expandedSize <= 0) {
      throw Error(`Codex catalog invalid archive expandedSize for ${key}`)
    }
    const manifest = entry.manifest
    if (!manifest || manifest.layoutVersion !== 1) {
      throw Error(`Codex catalog manifest layoutVersion invalid for ${key}`)
    }
    const entrypoint = validateRelPath(manifest.entrypoint)
    const execServer = validateRelPath(manifest.execServer)
    validateRelPath(manifest.pathDir)
    validateRelPath(manifest.resourcesDir)

    if (!Array.isArray(entry.files) || entry.files.length < 4) {
      throw Error(`Codex catalog file digest list incomplete for ${key}`)
    }
    const seenLower = new Set()
    const fileSet = new Set()
    let totalSize = 0
    for (const file of entry.files) {
      if (!file || typeof file !== 'object') throw Error(`Codex catalog invalid file entry for ${key}`)
      const rel = validateRelPath(file.path)
      const lower = rel.toLowerCase()
      if (seenLower.has(lower)) throw Error(`Codex catalog duplicate or case-colliding file path for ${key}: ${rel}`)
      seenLower.add(lower)
      fileSet.add(rel)
      if (!Number.isSafeInteger(file.size) || file.size < 0) {
        throw Error(`Codex catalog invalid file size for ${key}: ${rel}`)
      }
      if (typeof file.sha256 !== 'string' || !SHA256_RE.test(file.sha256)) {
        throw Error(`Codex catalog invalid file SHA-256 for ${key}: ${rel}`)
      }
      if (typeof file.executable !== 'boolean') {
        throw Error(`Codex catalog invalid executable flag for ${key}: ${rel}`)
      }
      totalSize += file.size
    }
    for (const requiredFile of [entrypoint, execServer, 'codex-package.json']) {
      if (!fileSet.has(requiredFile)) {
        throw Error(`Codex catalog missing required file ${requiredFile} for ${key}`)
      }
    }
    if (totalSize !== entry.archive.expandedSize) {
      throw Error(`Codex catalog expandedSize mismatch for ${key}: expected ${totalSize}, got ${entry.archive.expandedSize}`)
    }
  }
  return {
    version: catalog.version,
    tag: catalog.tag,
    license: catalog.licenses.codex,
    ripgrepVersion: catalog.licenses.ripgrepVersion,
    ripgrepLicense: catalog.licenses.ripgrep,
    targets: actualKeys,
  }
}

function stageCodexLicenses(root, requirePresent) {
  for (const item of CODEX_THIRD_PARTY_LICENSES) {
    const src = join('.scratch/third-party', item.component + '.txt')
    const info = stat(src)
    if (!info) {
      if (requirePresent) {
        throw Error(`Missing cached license file ${src}. Run "pnpm --filter free-desktop run licenses" first.`)
      }
      continue
    }
    if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1) {
      throw Error(`Invalid cached license file: ${src}`)
    }
    if (sha256Hex(readFileSync(src)) !== item.sha256) {
      throw Error(`License file SHA-256 mismatch: ${src}`)
    }
    copy(src, join(root, 'licenses', item.dir, item.file))
  }
}

const isGapToken = (value) => value === 'GAP' || value.startsWith('GAP ')

export function hasLicenseGap(report) {
  if (typeof report !== 'string') return true
  const normalized = report.replace(/\r\n?/g, '\n')
  const headerEnd = normalized.indexOf('\n\n')
  if (headerEnd === -1) return true
  const body = normalized.slice(headerEnd + 2)
  const textStart = body.startsWith('[Text ') ? 0 : body.indexOf('\n[Text ')
  const indexBlock = textStart === -1 ? body : body.slice(0, textStart)
  for (const rawLine of indexBlock.split('\n')) {
    const line = rawLine.trim()
    if (!line) continue
    const columns = line.split('|').map((col) => col.trim())
    if (columns.length < 5) {
      if (columns.length >= 2 && isGapToken(columns[1])) return true
      continue
    }
    if (isGapToken(columns[3])) return true
    const sources = columns[4].split(',').map((item) => item.trim())
    if (sources.some(isGapToken)) return true
  }
  return false
}

export const SUPPORTED_DESKTOP_NODE_MAJORS = new Set(['24', '26'])

if (import.meta.main) {
  const args = process.argv.slice(2)
  const bundle = args.at(-1) === '--bundle'
  if (bundle) args.pop()
  if (args.length) throw Error('Usage: node build.mjs [--bundle]')
  const nodeMajor = process.versions.node.split('.')[0]
  if (!SUPPORTED_DESKTOP_NODE_MAJORS.has(nodeMajor)) {
    throw Error('Use Node.js 24 or 26 to prepare the desktop runtime.')
  }
  await publish(async (root, target) => {
    copy('../../LICENSE',join(root,'LICENSE'))
    const optionalCodex = readOptionalCodexCatalog()
    stageCodexLicenses(root, bundle)
    const versions = {
      ...await service(root),
      ...python(root,bundle,target),
      optionalComponents: { codex: optionalCodex },
    }
    if (windows) stageCrt(root, bundle)
    writeFileSync(join(root,'versions.json'), JSON.stringify(versions,null,2))
    if (bundle) {
      const vite = await import('vite')
      await vite.build()
      const report = notices(root)
      writeFileSync(join(root, 'licenses/THIRD-PARTY.txt'), report)
      if (hasLicenseGap(report)) {
        throw Error('Missing or invalid license data in runtime/licenses/THIRD-PARTY.txt (GAP detected).')
      }
    }
    assertNoBundledCodex(root)
  })
}

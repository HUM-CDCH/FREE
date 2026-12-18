import { createHash } from 'node:crypto'
import { release } from 'node:os'
import manifest from '../../parsing_service/src/kei_exp/kie/extract/desktop_tesseract.json' with { type: 'json' }
import type { Asset } from './download.ts'

function supportedWheel() {
  if (process.platform === 'win32' && process.arch === 'x64') return manifest.wheels.win32
  if (process.platform === 'darwin' && process.arch === 'arm64' && parseInt(release()) >= 24) return manifest.wheels.darwin
  if (process.platform === 'linux' && process.arch === 'x64') {
    const { header } = process.report.getReport() as { header: { glibcVersionRuntime?: string } }
    const [major, minor] = (header.glibcVersionRuntime ?? '').split('.').map(Number)
    if (major > 2 || (major === 2 && minor >= 27)) return manifest.wheels.linux
  }
}

const wheel = supportedWheel()
const repo = 'tesseract-ocr/tessdata_fast'
const languages = Object.entries(manifest.languages).map(([language, file]) => ({
  ...file, name: language + '.traineddata',
  url: 'https://raw.githubusercontent.com/' + repo + '/' + manifest.revision + '/' + language + '.traineddata',
}))

// The revision is also the cache key. Different platforms must never share native code.
export const tesseract = wheel && {
  repo, revision: createHash('sha256').update(wheel.sha256 + manifest.revision).digest('hex').slice(0, 40),
  files: [wheel, ...languages],
}

// Only the compiled inventory can select a non-Hugging Face URL.
export function tesseractUrl(asset: Asset) {
  if (asset.repo !== repo) return
  const file = tesseract?.files.find(item => item.name === asset.name)
  if (!file || asset.revision !== tesseract?.revision || asset.sha256 !== file.sha256 || asset.size !== file.size)
    throw Error('invalid_request')
  return file.url
}

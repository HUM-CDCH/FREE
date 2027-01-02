import wheel from '../../parsing_service/src/kei_exp/kie/vision/desktop_rapidocr.json' with { type: 'json' }
import type { Asset } from './download.ts'

// The reader uses only the model data. Never install this wheel or add it to PYTHONPATH.
const { name, size, sha256, url } = wheel
export const rapidocr = {
  repo: 'pypi/rapidocr',
  revision: sha256.slice(0, 40),
  files: [{ name, size, sha256 }],
} as const

export const rapidocrVersion = name.split('-')[1]

// A wheel must match the compiled PyPI entry and must never fall through to a model host.
export function rapidocrUrl(asset: Asset) {
  if (!asset.repo.startsWith('pypi/') && !asset.name.endsWith('.whl')) return
  const [file] = rapidocr.files
  if (asset.repo !== rapidocr.repo || asset.revision !== rapidocr.revision ||
      asset.name !== file.name || asset.size !== file.size || asset.sha256 !== file.sha256 ||
      !url.startsWith('https://files.pythonhosted.org/packages/') || !url.endsWith('/' + file.name))
    throw Error('invalid_request')
  return url
}

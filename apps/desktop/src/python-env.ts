import type { Preparation } from './preparation.ts'

const inherited = ['PATH', 'SystemRoot', 'WINDIR', 'USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA',
  'TMP', 'TEMP', 'TMPDIR', 'XDG_CACHE_HOME', 'LANG', 'LC_ALL', 'DOCLING_ARTIFACTS_PATH',
  'DOCLING_CACHE_DIR', 'HF_HOME', 'HF_HUB_CACHE', 'HUGGINGFACE_HUB_CACHE', 'TORCH_HOME']

// Never inherit a host OCR setting, Python import path or provider credential.
export function pythonEnvironment(source: string): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(inherited.map(k => [k, process.env[k]])),
    PYTHONPATH: source, PYTHONNOUSERSITE: '1', PYTHONSAFEPATH: '1', PYTHONDONTWRITEBYTECODE: '1',
    PYTHONUTF8: '1', HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', FREE_DESKTOP: '1',
    FREE_SCAN_MARKS: '0',
  }
}

export async function readerEnvironment(source: string, preparation: Preparation, signal: AbortSignal) {
  const env = pythonEnvironment(source)
  const folder = await preparation.verifiedRapidocrFolder(signal)
  return folder ? { ...env, FREE_SCAN_MARKS: '1', FREE_RAPIDOCR_DIR: folder } : env
}

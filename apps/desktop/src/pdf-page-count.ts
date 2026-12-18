import { execFile } from 'node:child_process'
import { resolve } from 'node:path'

export type PageCounter = (paths: readonly string[]) => Promise<readonly (number | null)[]>

/** One isolated PDFium process per batch, with a single slot and a deadline including time waiting for it.
 *  Failure to count must not decide whether the converter can read a document. */
export function createPageCounter(
  python: string,
  runtime: { cwd: string; env: NodeJS.ProcessEnv },
  signal: AbortSignal,
  deadlineMs = 10_000,
): PageCounter {
  let slot = Promise.resolve()
  const script = resolve(runtime.cwd, 'count_pdf_pages.py')
  return paths => {
    const deadline = performance.now() + deadlineMs
    const result = slot.then(async () => {
      const timeout = Math.ceil(deadline - performance.now())
      if (!paths.length || timeout <= 0 || signal.aborted) return []
      return new Promise<readonly (number | null)[]>(resolveCounts => {
        const child = execFile(python, ['-I', '-B', '-X', 'utf8', script], {
          ...runtime, windowsHide: true, signal, killSignal: 'SIGKILL', timeout, maxBuffer: 16_384,
        }, (error, output) => {
          if (!error) {
            try {
              const counts = JSON.parse(output)
              if (Array.isArray(counts) && counts.length === paths.length &&
                  counts.every(n => n === null || (Number.isSafeInteger(n) && n > 0 && n <= 2000))) {
                return resolveCounts(counts)
              }
            } catch { /* No diagnostic or file name crosses the pipe to the UI. */ }
          }
          resolveCounts([])
        })
        child.stdin?.on('error', () => child.kill('SIGKILL'))
        child.stdin?.end(JSON.stringify(paths))
      })
    }).catch(() => [])
    slot = result.then(() => {})
    return result
  }
}

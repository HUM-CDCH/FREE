import { useId, useState } from 'react'
import { Button } from '../../studio/src/ui'
import type { ArchiveControl, UpdateView } from './Archive.tsx'

export default function Updates({ disabled, control }: { disabled: boolean; control: ArchiveControl }) {
  const advice = useId()
  const [{ release, waiting, error, done }, show] = useState<UpdateView>({})
  const version = release?.version
  const run = (target?: string) => void control.update(target, show)

  return <details className="rounded-md border border-line p-3">
    <summary className="cursor-pointer font-semibold text-ink">Updates</summary>
    <div className="mt-2 space-y-2">
      {!done && <Button disabled={disabled || !!waiting} onClick={() => run()}>Check for updates</Button>}
      {waiting && <p role="status">{waiting}</p>}
      {error && <p role="alert" className="text-danger">{error}</p>}
      {done && <p role="status">Update installed. Reopen FREE.</p>}
      {release && <div role="status">
        <p>Installed version {release.installed} · Source {release.origin}</p>
        <p className="font-semibold text-ink">{version ? 'FREE ' + version + ' is available.' : 'No updates available.'}</p>
      </div>}
      {version && <>
        <p id={advice}>FREE verifies the signature before installation. If work is active, FREE will ask you to confirm before saving progress and pausing.
          After the update, reopen FREE and resume work manually.</p>
        <Button variant="positive" aria-describedby={advice} disabled={disabled} onClick={() => run(version)}>
          Download and install {version}
        </Button>
      </>}
    </div>
  </details>
}

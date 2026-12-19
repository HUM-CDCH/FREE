import { useContext } from 'react'
import type { ReactNode } from 'react'
import { ResearcherSessionContext } from './sessionContext.ts'
import {
  clearModelKeyClearFailed,
  clearSessionSignedOut,
  hasModelKeyClearFailed,
  markModelKeyClearFailed,
  markSessionSignedOut,
} from './sessionRecovery.ts'
import Button from '../ui/Button.tsx'
import { clearModelKeys } from '../modelKeys/modelKeyStore.ts'
import { browserStudioPath } from '../studioUrl.js'

type AuthCardProps = {
  title: string
  description: string
  children: ReactNode
}

function AuthCard({ title, description, children }: AuthCardProps) {
  return (
    <main className="flex min-h-dvh items-center justify-center bg-canvas px-4 py-10">
      <section className="w-full max-w-md animate-fadeup overflow-hidden rounded-2xl border border-line bg-surface shadow-page">
        <header className="border-b border-line bg-surface-muted px-7 pb-5 pt-6">
          <img
            src={browserStudioPath('/free-logo.png')}
            alt=""
            className="mb-1 h-14 w-auto object-contain object-left"
          />
          <p className="text-overline font-bold uppercase tracking-[0.18em] text-accent">
            Research workspace
          </p>
          <h1 className="mt-2 font-serif text-2xl font-semibold text-ink">
            {title}
          </h1>
          <p className="mt-1.5 text-sm leading-6 text-ink-muted">
            {description}
          </p>
        </header>
        <div className="px-7 py-6">{children}</div>
      </section>
    </main>
  )
}

export function SignOutButton() {
  const researcherSession = useContext(ResearcherSessionContext)
  // Studio evicts its copy of the keys at logout; this browser attempts to clear its copy and
  // records any local cleanup failure without blocking server sign-out (M5).
  const signOut = () => {
    markSessionSignedOut()
    if (researcherSession && !clearModelKeys(researcherSession.session.account.id)) {
      markModelKeyClearFailed()
    } else {
      clearModelKeyClearFailed()
    }
  }
  return (
    <form
      action={browserStudioPath('/auth/logout')}
      method="post"
      onSubmit={signOut}
    >
      <Button type="submit" variant="secondary" size="sm">
        Sign out
      </Button>
    </form>
  )
}

export function AuthenticationLoading() {
  return (
    <AuthCard
      title="Opening FREE Studio"
      description="Verifying your Microsoft Entra session before the research workspace loads."
    >
      <p role="status" aria-live="polite" className="text-sm font-medium text-ink-muted">
        Resolving session…
      </p>
    </AuthCard>
  )
}

export function SessionFailure({ onRetry }: { onRetry: () => void }) {
  return (
    <AuthCard
      title="Session unavailable"
      description="FREE Studio could not verify your session. No project data has been loaded."
    >
      <p role="alert" className="mb-4 text-sm text-danger">
        Session verification failed. Try again.
      </p>
      <Button variant="secondary" size="md" onClick={onRetry}>
        Try again
      </Button>
    </AuthCard>
  )
}

export function SignedOutLanding() {
  const localClearFailed = hasModelKeyClearFailed()
  return (
    <AuthCard
      title="You have signed out"
      description="Your FREE Studio session and local recovery data have been cleared."
    >
      {localClearFailed && (
        <p role="alert" className="mb-4 text-sm text-danger">
          Your session was signed out, but this browser could not clear saved API keys from local storage. They will not be resent automatically; clear site storage for this origin to remove them.
        </p>
      )}
      <form
        action={browserStudioPath('/auth/login')}
        method="get"
        onSubmit={() => {
          clearSessionSignedOut()
          clearModelKeyClearFailed()
        }}
      >
        <Button type="submit" variant="positive" size="md" className="w-full">
          Sign in with Microsoft
        </Button>
      </form>
    </AuthCard>
  )
}

export function SessionExpiryWarning({ onContinue }: { onContinue: () => void }) {
  return (
    <aside
      className="fixed left-1/2 top-4 z-50 flex -translate-x-1/2 items-center gap-3 rounded-lg border border-accent/40 bg-surface px-4 py-3 shadow-float"
    >
      <p role="alert" className="text-sm text-ink">Your session expires soon.</p>
      <Button variant="positive" size="sm" onClick={onContinue}>
        Continue session
      </Button>
    </aside>
  )
}

export function ProjectLoading() {
  return (
    <main className="flex min-h-dvh items-center justify-center bg-canvas">
      <p role="status" className="text-sm font-medium text-ink-muted">
        Loading research workspace…
      </p>
    </main>
  )
}

export function ProjectLoadFailure({ onRetry }: { onRetry: () => void }) {
  const researcherSession = useContext(ResearcherSessionContext)
  return (
    <AuthCard
      title="Workspace unavailable"
      description="Your session is ready, but the research workspace could not be loaded."
    >
      {researcherSession && (
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3 border-b border-line pb-4">
          <p className="min-w-0 truncate text-xs text-ink-muted" title={`Signed in as ${researcherSession.session.account.displayName}`}>
            Signed in as{' '}
            <strong className="text-ink">
              {researcherSession.session.account.displayName}
            </strong>
          </p>
          <SignOutButton />
        </div>
      )}
      <p role="alert" className="mb-4 text-sm text-danger">
        Workspace loading failed. Try again.
      </p>
      <Button variant="secondary" size="md" onClick={onRetry}>
        Try again
      </Button>
    </AuthCard>
  )
}

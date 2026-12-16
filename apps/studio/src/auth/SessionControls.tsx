import { useContext } from 'react'
import ProfileMenu from '../ui/ProfileMenu'
import { SignOutButton } from './AuthForms.tsx'
import { ResearcherSessionContext } from './sessionContext.ts'

export function SessionControls() {
  const researcherSession = useContext(ResearcherSessionContext)
  if (!researcherSession) return null
  const { displayName } = researcherSession.session.account
  return (
    <ProfileMenu displayName={displayName} label="Researcher Account" description="Researcher session">
      <SignOutButton />
    </ProfileMenu>
  )
}

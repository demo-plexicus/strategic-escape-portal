'use server'

import { eq } from 'drizzle-orm'
import { db } from '@/db'
import { participantProfiles } from '@/db/schema'
import { auth } from '@/auth'
import { WAIVER_VERSION } from './waiverText'

export const getWaiverStatus = async (): Promise<{ accepted: boolean }> => {
  const session = await auth()
  const userId = session?.user?.id
  if (!userId || session.user.role !== 'participant') {
    return { accepted: false }
  }

  const [profile] = await db
    .select({ waiverAcceptedAt: participantProfiles.waiverAcceptedAt })
    .from(participantProfiles)
    .where(eq(participantProfiles.userId, userId))
    .limit(1)

  return { accepted: Boolean(profile?.waiverAcceptedAt) }
}

type AcceptWaiverState =
  | { status: 'success' }
  | { status: 'error'; message: string }

// Every participant reaching this action already has a participant_profiles
// row (created alongside their users row at invite time, see
// admin/invite/actions.ts), so this is a plain update, no upsert needed.
//
// Does NOT call redirect() here: this action is invoked imperatively from
// WaiverGateView (await acceptWaiver() inside startTransition), not as a
// <form action>. redirect()'s special NEXT_REDIRECT throw is only reliably
// handled by Next.js's client runtime when the action is bound as a form's
// action prop; called imperatively like this, it surfaces as a client
// runtime error ("An unexpected response was received from the server")
// even though the action (and the DB write) completed successfully on the
// server. Returning a result and letting the caller navigate with
// router.push matches every other Server-Action-then-navigate flow already
// in this codebase (see ParticipantReusePicker.tsx, InviteParticipantModal.tsx).
export const acceptWaiver = async (): Promise<AcceptWaiverState> => {
  const session = await auth()
  const userId = session?.user?.id
  if (!userId || session.user.role !== 'participant') {
    return { status: 'error', message: 'Not authorized.' }
  }

  // Enforce the participant_profiles.accessExpiresAt business rule (portal
  // access ends a couple of weeks after the retreat). Server Actions can be
  // invoked without the participant layout rendering, so an expired former
  // participant must not keep writing to their profile.
  const [profile] = await db
    .select({ accessExpiresAt: participantProfiles.accessExpiresAt })
    .from(participantProfiles)
    .where(eq(participantProfiles.userId, userId))
    .limit(1)

  if (
    profile?.accessExpiresAt &&
    new Date(profile.accessExpiresAt) < new Date()
  ) {
    return { status: 'error', message: 'Your portal access has expired.' }
  }

  await db
    .update(participantProfiles)
    .set({
      waiverAcceptedAt: new Date(),
      waiverVersion: WAIVER_VERSION,
      updatedAt: new Date()
    })
    .where(eq(participantProfiles.userId, userId))

  return { status: 'success' }
}

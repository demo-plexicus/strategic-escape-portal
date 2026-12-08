'use server'

import { and, eq } from 'drizzle-orm'
import { db } from '@/db'
import {
  events,
  IntakeAnswers,
  participantProfiles,
  participantsEvents,
  retreats
} from '@/db/schema'
import { auth } from '@/auth'
import { Retreat } from '../admin/itinerary/types'

const BLANK_INTAKE_ANSWERS: IntakeAnswers = {
  preferredName: '',
  emergencyContact: '',
  flightInfo: '',
  specialNeeds: '',
  medicalConditions: '',
  allergies: ''
}

export type ParticipantItineraryEvent = {
  id: string
  title: string
  description: string
  imageUrl: string | null
  isGroupEvent: boolean
  day: string
  startTime: string
  endTime: string
}

type GetParticipantItineraryState =
  | { status: 'success'; retreat: Retreat; events: ParticipantItineraryEvent[] }
  | { status: 'no-retreat' }
  | { status: 'error'; message: string }

// Deliberately not a variant of getEventsForRetreat (admin/itinerary/new/actions.ts):
// that one is admin-only and computes each event's min/max time span across every
// attendee, this needs the current participant's own specific time for each event,
// and must derive who "the current participant" is from their own session, never
// from a caller-supplied id.
export const getParticipantItinerary =
  async (): Promise<GetParticipantItineraryState> => {
    const session = await auth()
    if (!session?.user || session.user.role !== 'participant') {
      return { status: 'error', message: 'Not authorized.' }
    }

    const userId = session.user.id
    if (!userId) {
      return { status: 'error', message: 'Not authorized.' }
    }

    const [profile] = await db
      .select({
        retreatId: participantProfiles.retreatId,
        accessExpiresAt: participantProfiles.accessExpiresAt
      })
      .from(participantProfiles)
      .where(eq(participantProfiles.userId, userId))
      .limit(1)

    // Enforce the participant_profiles.accessExpiresAt business rule (portal
    // access ends a couple of weeks after the retreat). Server Actions can be
    // invoked without the participant layout rendering, so the layout's own
    // expiry guard is not sufficient on its own here.
    if (
      profile?.accessExpiresAt &&
      new Date(profile.accessExpiresAt) < new Date()
    ) {
      return { status: 'error', message: 'Your portal access has expired.' }
    }

    if (!profile?.retreatId) {
      return { status: 'no-retreat' }
    }

    const [retreat] = await db
      .select()
      .from(retreats)
      .where(eq(retreats.id, profile.retreatId))
      .limit(1)

    if (!retreat) {
      return { status: 'no-retreat' }
    }

    // No events.retreatId filter here: the inner join to participantsEvents
    // already scopes this to the participant's own bookings, which is
    // authoritative on its own. Filtering by events.retreatId on top used to
    // be redundant (every one of this participant's own bookings was
    // naturally for events created in their retreat anyway), but became
    // actively wrong once event reuse's "link" flow lets a booking exist
    // for an event whose own retreatId still points at a different retreat,
    // that extra filter would hide a linked event from the very participant
    // it was scheduled for.
    const rows = await db
      .select({
        id: events.id,
        title: events.title,
        description: events.description,
        imageUrl: events.imageUrl,
        isGroupEvent: events.isGroupEvent,
        start: participantsEvents.startDatetime,
        end: participantsEvents.endDatetime
      })
      .from(events)
      .innerJoin(
        participantsEvents,
        and(
          eq(participantsEvents.eventId, events.id),
          eq(participantsEvents.participantId, userId)
        )
      )

    const itineraryEvents: ParticipantItineraryEvent[] = rows.map((row) => ({
      id: row.id,
      title: row.title,
      description: row.description,
      imageUrl: row.imageUrl,
      isGroupEvent: row.isGroupEvent,
      day: row.start.slice(0, 10),
      startTime: row.start.slice(11, 16),
      endTime: row.end.slice(11, 16)
    }))

    return { status: 'success', retreat, events: itineraryEvents }
  }

// Independent of getParticipantItinerary/retreat status on purpose, this is
// the participant's own data, not tied to whether they currently have a
// retreat assigned. Defaults every field to '' (never null) so the caller
// always gets a fully-shaped object to seed controlled inputs with, whether
// intakeAnswers is null (never saved) or only partially filled.
export const getIntakeAnswers = async (): Promise<IntakeAnswers> => {
  const session = await auth()
  const userId = session?.user?.id
  if (!userId || session.user.role !== 'participant') {
    return BLANK_INTAKE_ANSWERS
  }

  const [profile] = await db
    .select({
      intakeAnswers: participantProfiles.intakeAnswers,
      accessExpiresAt: participantProfiles.accessExpiresAt
    })
    .from(participantProfiles)
    .where(eq(participantProfiles.userId, userId))
    .limit(1)

  // Enforce the participant_profiles.accessExpiresAt business rule (portal
  // access ends a couple of weeks after the retreat). Server Actions can be
  // invoked without the participant layout rendering, so an expired former
  // participant must not keep reading their stored intake answers. Return the
  // same blank shape as the unauthorized branch above.
  if (
    profile?.accessExpiresAt &&
    new Date(profile.accessExpiresAt) < new Date()
  ) {
    return BLANK_INTAKE_ANSWERS
  }

  return { ...BLANK_INTAKE_ANSWERS, ...profile?.intakeAnswers }
}

type SaveIntakeAnswersState =
  | { status: 'success' }
  | { status: 'error'; message: string }

// Every participant reaching this action already has a participant_profiles
// row (see acceptWaiver's comment in waiver/actions.ts for the same
// reasoning), so this is a plain update, no upsert needed. Repeatable any
// number of times, no "locked after first save" behavior, per requirement 11.
export const saveIntakeAnswers = async (
  answers: IntakeAnswers
): Promise<SaveIntakeAnswersState> => {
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
      intakeAnswers: answers,
      intakeUpdatedAt: new Date(),
      updatedAt: new Date()
    })
    .where(eq(participantProfiles.userId, userId))

  return { status: 'success' }
}

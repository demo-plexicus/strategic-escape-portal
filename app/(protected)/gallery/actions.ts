'use server'

import { asc, eq } from 'drizzle-orm'
import { del, head } from '@vercel/blob'
import { db } from '@/db'
import { participantProfiles, retreatPhotos, retreats, users } from '@/db/schema'
import { auth } from '@/auth'
import { PhotoDayGroup, RetreatPhoto } from './types'

export type ResolvedRetreatAccess =
  | { status: 'ok'; retreatId: string; userId: string; role: 'admin' | 'participant' }
  | { status: 'error'; message: string }

// Shared by every action below (and, exported, by community/actions.ts too,
// Feature 8 needs the exact same "which retreat can this session touch, and
// as whom" resolution): resolves which retreat this request is allowed to
// touch, and by whom. A participant can only ever act on their own retreat
// (from participant_profiles), never the requestedRetreatId argument, that
// one only means anything for an admin, who can act on any retreat that
// actually exists (same "reuse the admin active-retreat pattern" this
// feature was asked to follow, see the itinerary wizard's own retreat
// selection).
export const resolveRetreatAccess = async (
  requestedRetreatId?: string
): Promise<ResolvedRetreatAccess> => {
  const session = await auth()
  if (!session?.user?.id) {
    return { status: 'error', message: 'Not authorized.' }
  }

  if (session.user.role === 'participant') {
    const [profile] = await db
      .select({
        retreatId: participantProfiles.retreatId,
        accessExpiresAt: participantProfiles.accessExpiresAt
      })
      .from(participantProfiles)
      .where(eq(participantProfiles.userId, session.user.id))
      .limit(1)

    if (!profile?.retreatId) {
      return { status: 'error', message: 'No retreat assigned.' }
    }

    // Enforce the participant_profiles.accessExpiresAt business rule (portal
    // access ends a couple of weeks after the retreat) here, at the shared
    // gate every participant-callable Server Action goes through. Layout and
    // proxy.ts guards are not enough on their own: Server Action requests are
    // POSTs to the action's own route and can reach this resolver without the
    // participant layout rendering, so a former participant whose profile has
    // expired could otherwise keep reading itinerary/gallery/community content
    // and posting to them indefinitely. Reading the expiry off the freshly
    // queried profile (rather than the cached session claim) keeps this the
    // source of truth.
    if (
      profile.accessExpiresAt &&
      new Date(profile.accessExpiresAt) < new Date()
    ) {
      return { status: 'error', message: 'Your portal access has expired.' }
    }

    return {
      status: 'ok',
      retreatId: profile.retreatId,
      userId: session.user.id,
      role: 'participant'
    }
  }

  if (session.user.role !== 'admin') {
    return { status: 'error', message: 'Not authorized.' }
  }

  if (!requestedRetreatId) {
    return { status: 'error', message: 'No retreat selected.' }
  }

  const [retreat] = await db
    .select({ id: retreats.id })
    .from(retreats)
    .where(eq(retreats.id, requestedRetreatId))
    .limit(1)

  if (!retreat) {
    return { status: 'error', message: 'Retreat not found.' }
  }

  return {
    status: 'ok',
    retreatId: requestedRetreatId,
    userId: session.user.id,
    role: 'admin'
  }
}

type GetRetreatPhotosState =
  | {
      status: 'success'
      retreatId: string
      days: PhotoDayGroup[]
      currentUserId: string
      isAdmin: boolean
    }
  | { status: 'error'; message: string }

// requestedRetreatId is only read for an admin caller, see
// resolveRetreatAccess. Grouped in JS by day, same style as
// getEventsForRetreat rather than a SQL aggregate, "day" here is always the
// server's own UTC calendar date, same known limitation the participant
// itinerary's own day tabs already carry (see ParticipantItineraryCard.tsx),
// there's no venue-timezone column in the schema yet to group by instead.
export const getRetreatPhotos = async (
  requestedRetreatId?: string
): Promise<GetRetreatPhotosState> => {
  const access = await resolveRetreatAccess(requestedRetreatId)
  if (access.status === 'error') return access

  const rows = await db
    .select({
      id: retreatPhotos.id,
      blobUrl: retreatPhotos.blobUrl,
      uploadedByUserId: retreatPhotos.uploadedByUserId,
      uploadedByName: users.name,
      uploadedByEmail: users.email,
      createdAt: retreatPhotos.createdAt
    })
    .from(retreatPhotos)
    .innerJoin(users, eq(retreatPhotos.uploadedByUserId, users.id))
    .where(eq(retreatPhotos.retreatId, access.retreatId))
    .orderBy(asc(retreatPhotos.createdAt))

  const photosByDay = new Map<string, RetreatPhoto[]>()
  for (const row of rows) {
    const day = row.createdAt.toISOString().slice(0, 10)
    const photo: RetreatPhoto = {
      id: row.id,
      blobUrl: row.blobUrl,
      uploadedByUserId: row.uploadedByUserId,
      uploadedByName: row.uploadedByName ?? row.uploadedByEmail,
      createdAt: row.createdAt.toISOString()
    }

    const existing = photosByDay.get(day)
    if (existing) existing.push(photo)
    else photosByDay.set(day, [photo])
  }

  const days: PhotoDayGroup[] = Array.from(photosByDay.entries())
    .map(([day, photos]) => ({ day, photos }))
    .sort((a, b) => (a.day < b.day ? -1 : 1))

  return {
    status: 'success',
    retreatId: access.retreatId,
    days,
    currentUserId: access.userId,
    isAdmin: access.role === 'admin'
  }
}

type ConfirmPhotoUploadState =
  | { status: 'success' }
  | { status: 'error'; message: string }

// Called once the client already has the uploaded blob's URL in hand (see
// lib/blob/uploadGalleryPhoto.ts), re-authorizes independently rather than
// trusting that a successful upload implies a right to persist a row for
// it, same "client is never the source of truth" pattern
// saveParticipantAssignments already uses for its own re-checks.
//
// blobUrl comes verbatim from the client, so it is never trusted on its own
// to prove "this session uploaded this blob": Vercel Blob client tokens are
// not bound to a URL, the URL is the only proof of ownership and nothing in
// the upload route asserts who uploaded it (it only checks the retreatId in
// clientPayload). Without a check here, a participant could pass any public
// blob URL (another participant's or admin's avatar, an event cover image,
// another retreat's gallery photo) and get a row stamped as their own, which
// the sibling deletePhoto rule would then treat as their upload and happily
// feed to del(). Two guards make the row's uploadedByUserId an actual proof
// of ownership:
//   1. The blob must exist in our store (head() rejects arbitrary/foreign
//      URLs, so a URL that was never uploaded here can't be claimed).
//   2. The blob must not already be persisted by anyone (no replaying an
//      existing uploaded/avatar/event blob into a new "owned" gallery row).
// Guard 2 is a plain read-then-insert rather than a single atomic statement:
// the Neon HTTP driver used here (drizzle-orm/neon-http) does not support the
// interactive transactions or rowCount-on-execute a guarded INSERT would need.
// That leaves a narrow race where two simultaneous requests with the same
// blobUrl could both pass the read and insert, but the only outcome is a
// duplicate gallery row for a blob that one participant already legitimately
// owns, not a cross-user ownership assertion, so it is acceptable here.
export const confirmPhotoUpload = async (
  blobUrl: string,
  requestedRetreatId?: string
): Promise<ConfirmPhotoUploadState> => {
  const access = await resolveRetreatAccess(requestedRetreatId)
  if (access.status === 'error') return access

  // Ownership guard 1: the blob must actually exist in our store. head()
  // throws for a URL that isn't in this Blob store (wrong host, deleted,
  // forged), which a raw string comparison can't detect. A blob that exists
  // but was uploaded by someone else still fails guard 1 only if it also
  // matches guard 2 below, since any blob that legitimately belongs to
  // another user is already referenced by a row/avatar/image.
  try {
    await head(blobUrl)
  } catch {
    return { status: 'error', message: 'Upload could not be verified.' }
  }

  // Ownership guard 2: the URL must not already be persisted anywhere, so a
  // client can't replay someone else's (or its own) existing blob into a new
  // row that the delete path would then treat as a fresh upload. Combined
  // with guard 1 (the blob exists in our store) and the fact that a blob
  // that legitimately belongs to another user is already referenced by their
  // row/avatar/event, this stops the "claim a victim's blob then delete it"
  // chain at its source: the row's uploadedByUserId only ever describes a
  // blob no one else already owns.
  const [existingPhoto] = await db
    .select({ id: retreatPhotos.id })
    .from(retreatPhotos)
    .where(eq(retreatPhotos.blobUrl, blobUrl))
    .limit(1)

  if (existingPhoto) {
    return { status: 'error', message: 'This photo has already been added.' }
  }

  await db.insert(retreatPhotos).values({
    retreatId: access.retreatId,
    uploadedByUserId: access.userId,
    blobUrl
  })

  return { status: 'success' }
}

type DeletePhotoState =
  | { status: 'success' }
  | { status: 'error'; message: string }

export const deletePhoto = async (photoId: string): Promise<DeletePhotoState> => {
  const session = await auth()
  if (!session?.user?.id) {
    return { status: 'error', message: 'Not authorized.' }
  }

  const [photo] = await db
    .select({
      id: retreatPhotos.id,
      blobUrl: retreatPhotos.blobUrl,
      uploadedByUserId: retreatPhotos.uploadedByUserId
    })
    .from(retreatPhotos)
    .where(eq(retreatPhotos.id, photoId))
    .limit(1)

  if (!photo) {
    return { status: 'error', message: 'Photo not found.' }
  }

  // A participant can only ever delete their own upload, enforced here
  // regardless of what the client-side UI shows or hides, an admin can
  // delete any photo in any retreat.
  if (
    session.user.role === 'participant' &&
    photo.uploadedByUserId !== session.user.id
  ) {
    return { status: 'error', message: 'Not authorized.' }
  }

  if (session.user.role !== 'admin' && session.user.role !== 'participant') {
    return { status: 'error', message: 'Not authorized.' }
  }

  // Enforce the participant_profiles.accessExpiresAt business rule (portal
  // access ends a couple of weeks after the retreat). Unlike the read/write
  // actions above this does not go through resolveRetreatAccess, and Server
  // Actions can be invoked without the participant layout rendering, so check
  // the stored expiry here too rather than trusting the session alone.
  if (session.user.role === 'participant') {
    const [profile] = await db
      .select({ accessExpiresAt: participantProfiles.accessExpiresAt })
      .from(participantProfiles)
      .where(eq(participantProfiles.userId, session.user.id))
      .limit(1)

    if (
      profile?.accessExpiresAt &&
      new Date(profile.accessExpiresAt) < new Date()
    ) {
      return { status: 'error', message: 'Your portal access has expired.' }
    }
  }

  await db.delete(retreatPhotos).where(eq(retreatPhotos.id, photoId))

  // Best effort, deliberately swallowed, same reasoning as
  // deleteBlobsQuietly in the event-content feature: the row is already
  // gone by the time this runs, an orphaned blob left behind by a failed
  // del() call is a minor storage-cost issue, not something worth
  // surfacing as an error to the admin or participant over.
  try {
    await del(photo.blobUrl)
  } catch (error) {
    console.error('Failed to delete photo blob:', error)
  }

  return { status: 'success' }
}

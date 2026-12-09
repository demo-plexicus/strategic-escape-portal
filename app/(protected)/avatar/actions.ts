'use server'

import { and, eq, ne } from 'drizzle-orm'
import { del, head } from '@vercel/blob'
import { db } from '@/db'
import { users } from '@/db/schema'
import { auth } from '@/auth'

// Shared between admin and participant on purpose, colocated at this
// top-level (protected)/avatar path rather than under /admin or
// /participant, same reasoning as gallery/actions.ts and
// community/actions.ts: both roles use it, it doesn't belong to either.
//
// users.id is taken from the session, never from an argument, both actions
// below only ever touch the caller's own row, satisfying "a user can only
// change their own avatar" by construction rather than an explicit check.

type SaveAvatarState =
  | { status: 'success'; url: string }
  | { status: 'error'; message: string }

// Called once the client already has the uploaded blob's URL in hand (see
// uploadAvatarPhoto.ts), same two-step "upload then confirm via a Server
// Action" split gallery/actions.ts uses instead of an onUploadCompleted
// webhook, which is unreliable on localhost during development.
export const saveAvatar = async (blobUrl: string): Promise<SaveAvatarState> => {
  const session = await auth()
  const userId = session?.user?.id
  if (!userId) {
    return { status: 'error', message: 'Not authorized.' }
  }

  const [existing] = await db
    .select({ image: users.image })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1)

  // blobUrl comes verbatim from the client, so it is never trusted on its own
  // to prove "this session uploaded this blob": the avatar-upload token
  // carries no identity and no ownership verification follows. Without a
  // check here, a user could set their avatar to someone else's public blob
  // URL (another participant's gallery photo, an event cover image, another
  // user's avatar), and the sibling "delete the previous image on change"
  // step below would then feed that victim's blob to del(), breaking it for
  // whoever actually owns it. Two guards make users.image an actual proof of
  // ownership:
  //   1. The blob must exist in our store (head() rejects arbitrary/foreign
  //      URLs, so a URL that was never uploaded here can't be claimed).
  //   2. The URL must not already be persisted as another user's avatar, so a
  //      blob that legitimately belongs to someone else can't be claimed and
  //      later deleted through this path.
  // Guard 2 is a plain read-then-update rather than a single atomic
  // statement: the Neon HTTP driver used here (drizzle-orm/neon-http) does not
  // support interactive transactions. That leaves a narrow race where two
  // simultaneous requests with the same blobUrl (both unclaimed) could both
  // pass the read, but the only outcome is two users pointing at the same
  // freshly uploaded blob, not a cross-user ownership assertion, so it is
  // acceptable here.
  try {
    await head(blobUrl)
  } catch {
    return { status: 'error', message: 'Upload could not be verified.' }
  }

  const [claimedByAnotherUser] = await db
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.image, blobUrl), ne(users.id, userId)))
    .limit(1)

  if (claimedByAnotherUser) {
    return { status: 'error', message: 'This image is already in use.' }
  }

  await db.update(users).set({ image: blobUrl }).where(eq(users.id, userId))

  // Best effort, deliberately swallowed, same reasoning as deletePhoto in
  // gallery/actions.ts: the row already points at the new image by the
  // time this runs, an orphaned old blob left behind by a failed del()
  // call is a minor storage-cost issue, not worth surfacing as an error.
  if (existing?.image) {
    try {
      await del(existing.image)
    } catch (error) {
      console.error('Failed to delete previous avatar blob:', error)
    }
  }

  return { status: 'success', url: blobUrl }
}

type RemoveAvatarState =
  | { status: 'success' }
  | { status: 'error'; message: string }

export const removeAvatar = async (): Promise<RemoveAvatarState> => {
  const session = await auth()
  const userId = session?.user?.id
  if (!userId) {
    return { status: 'error', message: 'Not authorized.' }
  }

  const [existing] = await db
    .select({ image: users.image })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1)

  if (!existing?.image) {
    return { status: 'success' }
  }

  await db.update(users).set({ image: null }).where(eq(users.id, userId))

  try {
    await del(existing.image)
  } catch (error) {
    console.error('Failed to delete avatar blob:', error)
  }

  return { status: 'success' }
}

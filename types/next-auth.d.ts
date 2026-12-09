import type { DefaultSession } from 'next-auth'

declare module 'next-auth' {
  interface Session {
    user: {
      role: 'admin' | 'participant'
      // Only meaningful for role: 'participant' (admins have no
      // participant_profiles row, see auth.ts's session callback), always
      // false for admins.
      waiverAccepted: boolean
      // The stored participant_profiles.access_expires_at, refreshed on
      // every request by the database session strategy. Null for admins (no
      // profile row) or a participant whose profile has no cutoff yet.
      accessExpiresAt: Date | null
    } & DefaultSession['user']
  }
}

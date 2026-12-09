import NextAuth from 'next-auth'
import Resend from 'next-auth/providers/resend'
import { DrizzleAdapter } from '@auth/drizzle-adapter'
import type { Adapter } from 'next-auth/adapters'
import { eq } from 'drizzle-orm'
import { db } from '@/db'
import {
  accounts,
  participantProfiles,
  sessions,
  users,
  verificationTokens
} from '@/db/schema'

const baseAdapter = DrizzleAdapter(db, {
  usersTable: users,
  accountsTable: accounts,
  sessionsTable: sessions,
  verificationTokensTable: verificationTokens
})

// There is no self-service signup anywhere in v1 (onboarding is a separate,
// not-yet-built spec), so the adapter must never create a user on its own.
// In practice the signIn callback below already stops both the send and the
// click flow before this would be reached; this is a backstop, not the
// primary defense.
const adapter: Adapter = {
  ...baseAdapter,
  createUser: () => {
    throw new Error(
      'Self-service account creation is disabled. This portal is invite-only.'
    )
  }
}

export const { handlers, auth, signIn, signOut } = NextAuth({
  adapter,
  session: { strategy: 'database' },
  trustHost: true,
  pages: {
    error: '/auth/error'
  },
  providers: [
    Resend({
      apiKey: process.env.AUTH_RESEND_KEY,
      from: process.env.AUTH_RESEND_FROM,
      maxAge: 60 * 60 * 24,
      async sendVerificationRequest({ identifier: email, url, provider }) {
        if (process.env.NODE_ENV !== 'production') {
          console.log(`🔑 Magic link para ${email}: ${url}`)
          return // no llama a Resend en dev
        }

        // Link to an explicit confirmation page instead of the real Auth.js
        // callback URL directly. Automated email scanners can pre-visit a
        // raw link and burn the single-use token before the human clicks
        // it; the confirmation page never auto-requests callbackUrl, only
        // an explicit click does.
        const confirmUrl = new URL('/verify-request/confirm', url)
        confirmUrl.searchParams.set('callbackUrl', url)

        const res = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${provider.apiKey}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            from: provider.from,
            to: email,
            subject: 'Your sign-in link for The Strategic Escape',
            html: `<p>Click the link below to sign in to The Strategic Escape portal.</p><p><a href="${confirmUrl}">Sign in</a></p><p>This link expires in 24 hours. If you did not request it, you can ignore this email.</p>`,
            text: `Sign in to The Strategic Escape portal: ${confirmUrl}\n\nThis link expires in 24 hours. If you did not request it, you can ignore this email.`
          })
        })

        if (!res.ok) {
          throw new Error(`Resend error: ${await res.text()}`)
        }
      }
    })
  ],
  callbacks: {
    async signIn({ user, email }) {
      if (!user.email) return false

      const [dbUser] = await db
        .select()
        .from(users)
        .where(eq(users.email, user.email))
        .limit(1)

      if (!dbUser) {
        // Unknown email: invite-only, no account enumeration. For the
        // verification-request phase (email.verificationRequest === true)
        // this runs before Auth.js creates a token or sends anything, so no
        // email goes out for an unregistered address (requirement 1). For
        // the post-click phase it runs before the adapter would try to
        // create a user, so no row is ever inserted.
        return false
      }

      if (email?.verificationRequest) {
        return true
      }

      if (dbUser.role === 'participant') {
        const [profile] = await db
          .select()
          .from(participantProfiles)
          .where(eq(participantProfiles.userId, dbUser.id))
          .limit(1)

        if (profile?.accessExpiresAt && profile.accessExpiresAt < new Date()) {
          return '/auth/error?error=AccessExpired'
        }
      }

      return true
    },
    async session({ session, user }) {
      // Left join, not inner: admins have no participant_profiles row at
      // all, and must still get a session (with waiverAccepted staying
      // false, unused for that role). session: { strategy: 'database' }
      // means this runs fresh on every request, so waiverAccepted reflects
      // acceptWaiver's write immediately, no cache to invalidate.
      const [dbUser] = await db
        .select({
          role: users.role,
          waiverAcceptedAt: participantProfiles.waiverAcceptedAt,
          accessExpiresAt: participantProfiles.accessExpiresAt
        })
        .from(users)
        .leftJoin(participantProfiles, eq(participantProfiles.userId, users.id))
        .where(eq(users.id, user.id))
        .limit(1)

      if (dbUser) {
        session.user.role = dbUser.role
        session.user.waiverAccepted = Boolean(dbUser.waiverAcceptedAt)
        session.user.accessExpiresAt = dbUser.accessExpiresAt ?? null
      }

      return session
    }
  }
})

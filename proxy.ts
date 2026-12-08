import { NextResponse } from 'next/server'
import { auth } from '@/auth'

const ADMIN_PREFIX = '/admin'
const PARTICIPANT_PREFIX = '/participant'
const WAIVER_URL = '/participant/waiver'
const LOGIN_URL = '/login'
const BLOB_UPLOAD_URL = '/api/blob/upload'

// First line of route protection. Defense in depth against this being
// bypassed (e.g. CVE-2025-29927-style header spoofing) lives in
// app/(protected)/admin/layout.tsx and app/(protected)/participant/layout.tsx,
// which independently re-check the session on every request to those routes.
export const proxy = auth((request) => {
  const { pathname } = request.nextUrl
  const session = request.auth

  // Handled first, and with its own return, so the generic "no session ->
  // /login" check below never runs for this path: once /login is in the
  // matcher, letting that check fall through here would redirect an
  // unauthenticated visitor from /login to /login itself.
  if (pathname === LOGIN_URL) {
    if (session?.user) {
      if (session.user.role !== 'admin') {
        return NextResponse.redirect(new URL(PARTICIPANT_PREFIX, request.url))
      }
      return NextResponse.redirect(new URL(ADMIN_PREFIX, request.url))
    }
    return NextResponse.next()
  }

  if (!session?.user) {
    return NextResponse.redirect(new URL(LOGIN_URL, request.url))
  }

  // Access-expiry gate: the "portal access ends a couple of weeks after the
  // retreat" rule is stored per participant in
  // participant_profiles.access_expires_at (see computeAccessExpiresAt in
  // admin/invite/actions.ts) and was previously only consulted at sign-in.
  // Auth.js cookie sessions stay valid for weeks, so a participant could
  // sign in shortly before the cutoff and keep full access afterwards. Re-
  // checking the stored expiry on every request closes that gap: once the
  // cutoff passes, an existing session can no longer reach any protected
  // route. Admins have no cutoff (accessExpiresAt is null) and are exempt.
  if (
    session.user.role === 'participant' &&
    session.user.accessExpiresAt &&
    new Date(session.user.accessExpiresAt) < new Date()
  ) {
    return NextResponse.redirect(
      new URL('/auth/error?error=AccessExpired', request.url)
    )
  }

  if (pathname.startsWith(ADMIN_PREFIX) && session.user.role !== 'admin') {
    return NextResponse.redirect(new URL('/participant', request.url))
  }

  // Defense in depth for the Blob upload API route (Feature 9): a page
  // redirect wouldn't make sense to the fetch() caller that hits this route,
  // so a plain 403 instead of ADMIN_PREFIX's redirect above. This is only
  // the first line either way, app/api/blob/upload/route.ts has its own
  // independent session/role check in onBeforeGenerateToken, the one that
  // actually matters: this route isn't wrapped by any Server Component
  // layout the way page routes are, so it can't rely on that second layer.
  if (pathname === BLOB_UPLOAD_URL && session.user.role !== 'admin') {
    return NextResponse.json({ error: 'Not authorized.' }, { status: 403 })
  }

  if (
    pathname.startsWith(PARTICIPANT_PREFIX) &&
    session.user.role !== 'participant'
  ) {
    return NextResponse.redirect(new URL('/admin', request.url))
  }

  // Waiver gate (Feature 5): mutually exclusive with each other, so no
  // redirect loop between them. The layout for this route group can't tell
  // these two routes apart to apply this itself (no pathname available to a
  // Server Component layout here), so this is the one place it's enforced;
  // page.tsx and waiver/page.tsx each re-check independently as
  // defense-in-depth, same reasoning as this file's own top comment.
  if (
    session.user.role === 'participant' &&
    !session.user.waiverAccepted &&
    pathname !== WAIVER_URL
  ) {
    return NextResponse.redirect(new URL(WAIVER_URL, request.url))
  }

  if (pathname === WAIVER_URL && session.user.waiverAccepted) {
    return NextResponse.redirect(new URL(PARTICIPANT_PREFIX, request.url))
  }

  return NextResponse.next()
})

export const config = {
  // Next.js requires this array to be statically analyzable string
  // literals, not a reference to the BLOB_UPLOAD_URL constant above (build
  // fails otherwise), kept in sync with it by hand.
  matcher: [
    '/admin/:path*',
    '/participant/:path*',
    '/login',
    '/api/blob/upload'
  ]
}

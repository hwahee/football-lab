/**
 * /api/auth — signing in and out through the member server (OIDC), and who
 * is signed in here.
 *
 * Mounted only with AUTH_DRIVER=oidc (see app.ts); with `none` these paths
 * answer the JSON 404 of the /api/* fallback. The browser comes to the
 * sign-in and sign-out paths by navigating, so they answer with redirects;
 * a sign-in that cannot finish lands on /sign-in-failed.
 *
 * The app signs in through the same pages, opened in the phone's browser
 * (`/api/auth/app/*`): the browser's cookies never reach the app, so the
 * sign-in comes back to the app's own link and the app collects it here.
 */
import { appearanceFromParams, appearanceParams } from '@shared/domain/appearance';
import type { User } from '@shared/domain/user';
import { s, toValidator, ValidationError } from '@shared/validation';

import {
  clearSessionCookie,
  openAppHandoff,
  openAppStart,
  readSession,
  sealAppHandoff,
  sealAppStart,
  setAppSignInCookie,
  setSessionCookie,
  setSignInCookie,
  takeAppSignInCookie,
  takeSignInCookie,
  type AppSignIn,
  type Session,
} from '../auth/session';
import type { Container } from '../container';
import { UnauthorizedError } from '../lib/errors';
import { apiRoute, json, type HttpDeps } from '../http/respond';

/** Plain-path routes (no `:params`), so their requests type as `BunRequest<string>`. */
type AuthRoutes = Record<
  string,
  Record<string, (req: Bun.BunRequest<string>) => Promise<Response>>
>;

/** Where a sign-in that cannot finish sends the browser (a client page). */
const SIGN_IN_FAILED = '/sign-in-failed';

/** A browser redirect. Built by hand: `Response.redirect` freezes its headers. */
function redirect(location: string): Response {
  return new Response(null, { status: 302, headers: { location } });
}

/**
 * A path on this service to come back to; anything else is home. Resolved the
 * way a browser resolves a Location, so `//x`, `/\x` or a tab after the first
 * slash cannot point at another site.
 */
function returnPath(value: string | null): string {
  if (!value?.startsWith('/')) return '/';
  const here = 'http://service.invalid';
  const url = new URL(value, here);
  return url.origin === here ? url.pathname + url.search + url.hash : '/';
}

/** Schemes a browser would open itself — never the app's link. */
const WEB_SCHEMES = new Set([
  'http:',
  'https:',
  'javascript:',
  'data:',
  'file:',
  'blob:',
  'about:',
  'vbscript:',
  'ws:',
  'wss:',
  'ftp:',
]);

/** The app's link to come back to (`mobileboilerplate://…`, `exp://…` in Expo Go), or null. */
function appRedirect(value: string | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return WEB_SCHEMES.has(url.protocol) ? null : url.href;
  } catch {
    return null;
  }
}

/** The app's link with `params` added. */
function toApp(app: AppSignIn, params: Record<string, string>): string {
  const url = new URL(app.redirect);
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
  return url.href;
}

const appSessionValidator = toValidator(s.strictObject({ code: s.string().check(s.minLength(1)) }));

const userOf = (session: Session): User => ({
  id: session.userId,
  displayName: session.displayName,
});

export function authRoutes(container: Container, deps: HttpDeps): AuthRoutes {
  const { oidc } = container.config;
  if (!oidc) throw new Error('AUTH_DRIVER=oidc is not configured');
  const client = () => container.oidcClient();

  /** Runs a step the browser navigated to; anything going wrong lands on SIGN_IN_FAILED. */
  const navigation = async (step: string, run: () => Promise<Response>): Promise<Response> => {
    try {
      return await run();
    } catch (error) {
      deps.log.warn('sign-in step failed', { step, error: String(error) });
      return redirect(SIGN_IN_FAILED);
    }
  };

  return {
    '/api/auth/login': apiRoute<'/api/auth/login'>(
      {
        /**
         * GET ?returnTo=/path&theme&design&ui_locales → the member server's
         * sign-in, looking like the page it started on, then back to `returnTo`
         */
        GET: (req) =>
          navigation('login', async () => {
            const params = new URL(req.url).searchParams;
            const state = crypto.randomUUID();
            const returnTo = returnPath(params.get('returnTo'));
            // ?app= — the app's sign-in (`/api/auth/app/sign-in` made it).
            const sealedApp = params.get('app');
            const app = sealedApp === null ? undefined : openAppStart(oidc, sealedApp);
            if (app === null) return redirect(SIGN_IN_FAILED);
            setSignInCookie(req, oidc, { state, returnTo, ...(app ? { app } : {}) });
            return redirect(await client().authorizationUrl(state, appearanceFromParams(params)));
          }),
      },
      deps,
    ),

    '/api/auth/callback': apiRoute<'/api/auth/callback'>(
      {
        /** GET ?code&state (or ?error&state) — the member server's answer to a sign-in. */
        GET: (req) =>
          navigation('callback', async () => {
            const params = new URL(req.url).searchParams;
            const pending = takeSignInCookie(req, oidc);
            const code = params.get('code');
            // Turned down (`error`), expired, used twice, or not started from this browser.
            if (pending?.state !== params.get('state') || !code) {
              return redirect(
                pending?.app ? toApp(pending.app, { error: 'sign_in_failed' }) : SIGN_IN_FAILED,
              );
            }
            if (pending.app) {
              // Back to the app, which collects the sign-in (`/api/auth/app/session`).
              const { app } = pending;
              try {
                const session = await client().signIn(code);
                return redirect(toApp(app, { code: sealAppHandoff(oidc, session, app.binding) }));
              } catch (error) {
                deps.log.warn('sign-in step failed', { step: 'callback', error: String(error) });
                return redirect(toApp(app, { error: 'sign_in_failed' }));
              }
            }
            setSessionCookie(req, oidc, await client().signIn(code));
            return redirect(pending.returnTo);
          }),
      },
      deps,
    ),

    '/api/auth/logout': apiRoute<'/api/auth/logout'>(
      {
        /**
         * GET → the member server, which confirms on its page and signs the
         * member out of every service (front-channel, below). This session is
         * left to that: cancelling there keeps the member signed in here too.
         */
        GET: (req) =>
          navigation('logout', async () => {
            const url = await client().logoutUrl();
            if (url) return redirect(url);
            // A member server without RP-initiated logout: sign out here at least.
            clearSessionCookie(req, oidc);
            return redirect('/');
          }),
      },
      deps,
    ),

    '/api/auth/frontchannel-logout': apiRoute<'/api/auth/frontchannel-logout'>(
      {
        /**
         * GET ?iss&sid — the member server, in a hidden frame on its sign-out
         * page, telling every service the member signed out. Only the session
         * it names ends here; a newer one stays.
         */
        GET: (req) => {
          const params = new URL(req.url).searchParams;
          const iss = params.get('iss');
          const sid = params.get('sid');
          const session = readSession(req, oidc);
          if (
            session &&
            (iss === null || client().isIssuer(iss)) &&
            (sid === null || session.sid === null || session.sid === sid)
          ) {
            clearSessionCookie(req, oidc);
          }
          return Promise.resolve(new Response(null, { headers: { 'cache-control': 'no-store' } }));
        },
      },
      deps,
    ),

    '/api/auth/app/sign-in': apiRoute<'/api/auth/app/sign-in'>(
      {
        /**
         * POST ?redirect=<app link>&theme&design&ui_locales → { url }: the app
         * opens `url` in the phone's browser, signs in on the member server's
         * pages, and comes back to `redirect` with `?code=` (or `?error=`).
         * Errors: 400 VALIDATION_ERROR when `redirect` is not an app link.
         */
        POST: (req) => {
          const params = new URL(req.url).searchParams;
          const redirectTo = appRedirect(params.get('redirect'));
          if (!redirectTo) {
            throw new ValidationError([
              { path: 'redirect', message: 'must be a link to the app', code: 'invalid_redirect' },
            ]);
          }
          const binding = crypto.randomUUID();
          setAppSignInCookie(req, oidc, binding);
          const url = new URL('/api/auth/login', oidc.publicUrl);
          url.searchParams.set('app', sealAppStart(oidc, { binding, redirect: redirectTo }));
          for (const [name, value] of Object.entries(
            appearanceParams(appearanceFromParams(params)),
          )) {
            url.searchParams.set(name, value);
          }
          return Promise.resolve(json({ url: url.href }));
        },
      },
      deps,
    ),

    '/api/auth/app/session': apiRoute<'/api/auth/app/session'>(
      {
        /**
         * POST { code } → User: the app collects the sign-in its link received.
         * Only the app that started it can (its cookie from `/api/auth/app/sign-in`),
         * and only once. Errors: 401 UNAUTHORIZED otherwise.
         */
        POST: async (req) => {
          const { code } = appSessionValidator.parse(await req.json());
          const binding = takeAppSignInCookie(req, oidc);
          const handoff = openAppHandoff(oidc, code);
          if (!handoff || !binding || handoff.binding !== binding) throw new UnauthorizedError();
          setSessionCookie(req, oidc, handoff.session);
          return json(userOf(handoff.session));
        },
        /**
         * DELETE → 204: the app signs itself out. The member server's sign-out
         * (`/api/auth/logout`, in the phone's browser) cannot reach the app's cookies.
         */
        DELETE: (req) => {
          clearSessionCookie(req, oidc);
          return Promise.resolve(new Response(null, { status: 204 }));
        },
      },
      deps,
    ),

    '/api/auth/me': apiRoute<'/api/auth/me'>(
      {
        /** GET /api/auth/me → User | 401 */
        GET: (_req, { caller }) => {
          if (caller.kind !== 'member') throw new UnauthorizedError();
          const me: User = { id: caller.userId, displayName: caller.displayName };
          return Promise.resolve(json(me));
        },
      },
      deps,
    ),
  };
}

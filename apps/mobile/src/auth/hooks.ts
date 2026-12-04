/**
 * Signing in and out — on the member server's own pages, opened in the
 * phone's browser (CLAUDE.md: sign-in happens there, never in the app).
 *
 * The browser keeps its cookies to itself, so a sign-in comes back to the
 * app's link (`…://sign-in?code=`) and the app collects it from this
 * service, which then keeps the app signed in with a cookie the platform
 * holds for the app — the same session a browser gets. The app holds no
 * token. Server side: src/server/routes/auth.ts (`/api/auth/app/*`).
 */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import * as Linking from 'expo-linking';
import * as WebBrowser from 'expo-web-browser';

import { useApi } from '../api/ApiProvider';
import { queryKeys } from '../api/queries';
import { env } from '../config/env';
import { useLocale } from '../i18n/LocaleProvider';
import { useTheme } from '../theme/ThemeProvider';

/** How a sign-in ended: `cancelled` when the browser was closed first. */
export type SignInResult = 'signed-in' | 'cancelled' | 'failed';

/** Where the member server's pages send the app back to (scheme per build, `exp://` in Expo Go). */
const signInLink = () => Linking.createURL('sign-in');

/** Opens the member server's sign-in, looking like the app does right now. */
export function useSignIn() {
  const api = useApi();
  const queryClient = useQueryClient();
  const { scheme, variant } = useTheme();
  const { locale } = useLocale();
  return useMutation({
    mutationFn: async (): Promise<SignInResult> => {
      const redirect = signInLink();
      const url = await api.startSignIn(redirect, {
        theme: scheme === 'dark' ? 'dark' : 'light',
        design: variant,
        locale,
      });
      const result = await WebBrowser.openAuthSessionAsync(url, redirect);
      if (result.type !== 'success') return 'cancelled';
      const code = Linking.parse(result.url).queryParams?.code;
      if (typeof code !== 'string') return 'failed';
      await api.finishSignIn(code);
      return 'signed-in';
    },
    onSuccess: (result) => {
      if (result !== 'signed-in') return;
      void queryClient.invalidateQueries({ queryKey: queryKeys.me });
      void queryClient.invalidateQueries({ queryKey: queryKeys.todosRoot });
    },
  });
}

/**
 * Signs out of every service on the member server's sign-out page, then
 * out of the app: that page cannot reach the app's cookies, so the app ends
 * its own session when the browser closes.
 */
export function useSignOut() {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async () => {
      await WebBrowser.openAuthSessionAsync(`${env.apiBaseUrl}/api/auth/logout`, signInLink());
      await api.signOut();
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.me });
      void queryClient.invalidateQueries({ queryKey: queryKeys.todosRoot });
    },
  });
}

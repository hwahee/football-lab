/**
 * Sign-in — says why to sign in and opens the member server's sign-in page
 * in the browser (src/auth). The app has no sign-in form of its own: the
 * member server's page is where members sign up and sign in (CLAUDE.md).
 *
 * Reached from the todos guest hint and from Settings; closes itself once
 * signed in, back on the screen it was opened from.
 */
import { useEffect } from 'react';
import { ScrollView } from 'react-native';
import { useNavigation } from '@react-navigation/native';

import { useCaller } from '../api/queries';
import { useSignIn } from '../auth/hooks';
import { AppText } from '../components/AppText';
import { Banner } from '../components/Banner';
import { Button } from '../components/Button';
import { Screen } from '../components/Screen';
import { useLocale } from '../i18n/LocaleProvider';
import { TESTID } from '../testing/testids';
import { useTheme } from '../theme/ThemeProvider';

export function SignInScreen() {
  const { tokens } = useTheme();
  const { t } = useLocale();
  const navigation = useNavigation();
  const caller = useCaller();
  const signIn = useSignIn();

  // Signed in (here, or already when it opened): nothing left to do on this screen.
  useEffect(() => {
    if (caller === 'member' && navigation.canGoBack()) navigation.goBack();
  }, [caller, navigation]);

  const failed = signIn.isError || signIn.data === 'failed';

  return (
    <Screen testID={TESTID.signIn.screen} padded={false}>
      <ScrollView contentContainerStyle={{ padding: tokens.spacing.lg, gap: tokens.spacing.md }}>
        {caller === 'anyone' ? (
          <AppText muted>{t('auth.noSignIn')}</AppText>
        ) : (
          <>
            <AppText>{t('auth.signInMessage')}</AppText>
            {failed ? (
              <Banner testID={TESTID.signIn.failed} tone="danger" text={t('auth.signInFailed')} />
            ) : null}
            <Button
              testID={TESTID.signIn.submit}
              label={t('auth.signIn')}
              loading={signIn.isPending}
              onPress={() => signIn.mutate()}
            />
          </>
        )}

        <Button
          testID={TESTID.signIn.guest}
          label={t('auth.continueAsGuest')}
          variant="ghost"
          onPress={() => navigation.goBack()}
        />
      </ScrollView>
    </Screen>
  );
}

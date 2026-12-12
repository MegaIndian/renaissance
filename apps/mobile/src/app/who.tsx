import type { SavedAccount } from '@renaissance/core/accounts';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, ScrollView, Text, View } from 'react-native';

import { Button } from '@/components/Button';
import { ProfileMark, useSwitcher } from '@/components/Profiles';
import { donePicking, profileId, profilesStore } from '@/lib/profiles';
import { useSession } from '@/lib/queries';
import { useTheme } from '@/lib/theme';
import { useStoreValue } from '@/lib/useStore';

/**
 * "Who's listening?" (F73): every profile on this phone, in the order they were added. Shown at
 * launch when more than one is signed in (Settings > Profiles can turn that off), and by holding the
 * avatar. A tap switches; a profile with a PIN asks for it first. `?profile=<id>` goes straight to
 * that profile (a switch's Undo), still through its PIN.
 */
export default function WhoIsListening() {
  const { t } = useTranslation();
  const router = useRouter();
  const params = useLocalSearchParams<{ profile?: string }>();
  const { colors, radius, space, type, scale } = useTheme();
  // From the subscribed session, not `activeId()`: a call with no inputs is memoized once.
  const signedIn = useSession().session;
  const { list, options, locked } = useStoreValue(profilesStore);
  const current = signedIn ? profileId(signedIn) : null;
  const close = (): void => {
    donePicking();
    if (router.canGoBack()) router.back();
    else router.replace('/');
  };
  const { choose, sheet } = useSwitcher(close);
  const started = useRef(false);

  useEffect(() => {
    if (started.current || !params.profile) return;
    const account = list.accounts.find((a) => profileId(a) === params.profile);
    if (!account) return;
    started.current = true;
    void choose(account);
  }, [params.profile, list, choose]);

  useEffect(() => () => donePicking(), []);

  const tile = (account: SavedAccount) => {
    const id = profileId(account);
    const o = options[id];
    const notes = [
      id === current ? t('profiles.listeningNow') : null,
      account.token ? null : t('profiles.signedOut'),
      o?.hideExplicit ? t('profiles.kidSafe') : null,
      o?.pin ? t('profiles.hasPin') : null,
    ].filter((x): x is string => !!x);
    return (
      <Pressable
        key={id}
        testID={`who-${account.userName}`}
        accessibilityRole="button"
        accessibilityLabel={[account.userName, ...notes].join(', ')}
        onPress={() => void choose(account)}
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          gap: space[3],
          padding: space[3],
          borderWidth: 1,
          borderColor: id === current ? colors.primary : colors.border,
          borderRadius: radius.md,
          backgroundColor: colors.card,
        }}
      >
        <ProfileMark name={account.userName} size={space[12]} active={id === current} />
        <View style={{ flex: 1, gap: space[1] }}>
          <Text
            numberOfLines={1}
            style={{
              color: colors.foreground,
              fontSize: type.title.size * scale,
              fontWeight: '600',
            }}
          >
            {account.userName}
          </Text>
          {notes.length ? (
            <Text style={{ color: colors.mutedForeground, fontSize: type.caption.size * scale }}>
              {notes.join(' · ')}
            </Text>
          ) : null}
        </View>
      </Pressable>
    );
  };

  return (
    <ScrollView
      style={{ backgroundColor: colors.background }}
      contentContainerStyle={{ padding: space[4], gap: space[3] }}
    >
      {/* Opened on a profile with a PIN: no swipe away from the picker. */}
      <Stack.Screen options={{ gestureEnabled: !locked }} />
      <Text
        accessibilityRole="header"
        style={{ color: colors.foreground, fontSize: type.display.size * scale, fontWeight: '600' }}
      >
        {t('profiles.whoTitle')}
      </Text>
      <Text style={{ color: colors.mutedForeground, fontSize: type.body.size * scale }}>
        {t('profiles.whoBody')}
      </Text>
      {list.accounts.map(tile)}
      <View style={{ flexDirection: 'row', gap: space[2], flexWrap: 'wrap' }}>
        <Button
          testID="who-add"
          tone="secondary"
          title={t('profiles.add')}
          onPress={() => router.push({ pathname: '/sign-in', params: { add: '1' } })}
        />
        {current && !locked ? (
          <Button testID="who-close" tone="ghost" title={t('profiles.cancel')} onPress={close} />
        ) : null}
      </View>
      {sheet}
    </ScrollView>
  );
}

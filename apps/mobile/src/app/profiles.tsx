import type { SavedAccount } from '@renaissance/core/accounts';
import { useRouter } from 'expo-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, Switch, Text, View } from 'react-native';

import { Button } from '@/components/Button';
import { PinSheet, ProfileMark, pinMessage, signInAs, useSwitcher } from '@/components/Profiles';
import { Sheet } from '@/components/Sheet';
import { PageShell } from '@/components/Shell';
import {
  profileId,
  profilesStore,
  removePin,
  removeProfile,
  setAskOnLaunch,
  setHideExplicit,
  setPin,
  signOutProfile,
  verifyPin,
} from '@/lib/profiles';
import type { PinResult, SwitchResult } from '@/lib/profiles';
import { useSession } from '@/lib/queries';
import { useTheme } from '@/lib/theme';
import { toast } from '@/lib/toast';
import { useStoreValue } from '@/lib/useStore';

/** A step waiting on a PIN: whose PIN to ask for, what to run with it, and what comes after. */
interface Pending {
  title: string;
  confirm?: boolean;
  run: (pin: string) => Promise<PinResult | SwitchResult>;
  done: string;
  /** A second step once this PIN passed (a new PIN after the current one). */
  next?: (pin: string) => Pending;
}

/**
 * Settings > Profiles (F73): who is on this phone, switching, adding (sign in as another Jellyfin
 * user), a PIN per profile, kid-safe, signing a profile out and removing it, and whether to ask
 * who is listening at launch. Acting on another profile that has a PIN asks for that PIN; turning
 * kid-safe off, or removing a kid-safe profile, asks for a parent's (a profile with a PIN that is
 * not kid-safe).
 */
function ProfilesContent() {
  const { t } = useTranslation();
  const router = useRouter();
  const { colors, radius, space, type, scale } = useTheme();
  // From the subscribed session, not `activeId()`: a call with no inputs is memoized once.
  const signedIn = useSession().session;
  const { list, options, askOnLaunch } = useStoreValue(profilesStore);
  const current = signedIn ? profileId(signedIn) : null;
  const { choose, sheet } = useSwitcher();
  const [pending, setPending] = useState<Pending | null>(null);
  const [removing, setRemoving] = useState<SavedAccount | null>(null);

  const caption = { color: colors.mutedForeground, fontSize: type.caption.size * scale };
  const label = {
    color: colors.foreground,
    fontSize: type.label.size * scale,
    fontWeight: '500' as const,
  };

  /** Run an action; when it answers `pin`, ask for that person's PIN and run it again with it. */
  const guarded = async (
    first: () => Promise<PinResult | SwitchResult>,
    run: (pin: string) => Promise<PinResult | SwitchResult>,
    done: string,
  ): Promise<void> => {
    const result = await first();
    if (result.result === 'ok') toast(done);
    else if (result.result === 'pin')
      setPending({ title: t('profiles.pinTitle', { name: result.name }), run, done });
    else toast(pinMessage(result, t) ?? t('profiles.failed'), { tone: 'danger' });
  };

  const toggleKidSafe = (account: SavedAccount, hide: boolean): void => {
    const id = profileId(account);
    const done = t(hide ? 'profiles.hideExplicitOn' : 'profiles.hideExplicitOff', {
      name: account.userName,
    });
    void guarded(
      () => setHideExplicit(id, hide),
      (pin) => setHideExplicit(id, hide, pin),
      done,
    );
  };

  const signOut = (account: SavedAccount): void => {
    const id = profileId(account);
    void guarded(
      () => signOutProfile(id),
      (pin) => signOutProfile(id, pin),
      t('profiles.signedOutDone', { name: account.userName }),
    );
  };

  const remove = (account: SavedAccount): void => {
    const id = profileId(account);
    setRemoving(null);
    void guarded(
      () => removeProfile(id),
      (pin) => removeProfile(id, pin),
      t('profiles.removed', { name: account.userName }),
    );
  };

  /** A new PIN, typed twice; changing one asks for the current PIN first. */
  const pinStep = (id: string, name: string, title: string, currentPin?: string): Pending => ({
    title,
    confirm: true,
    run: (pin) => setPin(id, pin, currentPin),
    done: t('profiles.pinSaved', { name }),
  });

  const editPin = (account: SavedAccount): void => {
    const id = profileId(account);
    const has = !!options[id]?.pin;
    const title = has ? t('profiles.changePin') : t('profiles.setPin');
    if (!has) {
      setPending(pinStep(id, account.userName, title));
      return;
    }
    setPending({
      title: t('profiles.pinTitle', { name: account.userName }),
      run: (pin) => verifyPin(id, pin),
      done: '',
      next: (current) => pinStep(id, account.userName, title, current),
    });
  };

  const card = (account: SavedAccount) => {
    const id = profileId(account);
    const o = options[id];
    const isActive = id === current;
    const guardian = list.accounts.find((a) => {
      const o = options[profileId(a)];
      return profileId(a) !== id && !!o?.pin && !o.hideExplicit;
    });
    return (
      <View
        key={id}
        testID={`profile-${account.userName}`}
        style={{
          backgroundColor: colors.card,
          borderColor: isActive ? colors.primary : colors.border,
          borderWidth: 1,
          borderRadius: radius.md,
          padding: space[4],
          gap: space[2],
        }}
      >
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: space[3] }}>
          <ProfileMark name={account.userName} active={isActive} />
          <View style={{ flex: 1 }}>
            <Text
              accessibilityRole="header"
              numberOfLines={1}
              style={{
                color: colors.foreground,
                fontSize: type.title.size * scale,
                fontWeight: '600',
              }}
            >
              {account.userName}
            </Text>
            <Text numberOfLines={1} style={caption}>
              {[
                isActive ? t('profiles.listeningNow') : null,
                account.token ? null : t('profiles.signedOut'),
                t('profiles.onServer', { server: account.server.name }),
              ]
                .filter(Boolean)
                .join(' · ')}
            </Text>
          </View>
        </View>
        <View style={{ flexDirection: 'row', gap: space[2], flexWrap: 'wrap' }}>
          {!isActive && account.token ? (
            <Button
              testID={`switch-${account.userName}`}
              tone="secondary"
              title={t('profiles.switchTo', { name: account.userName })}
              onPress={() => void choose(account)}
            />
          ) : null}
          {!account.token ? (
            <Button
              tone="secondary"
              title={t('profiles.signInAgain', { name: account.userName })}
              onPress={() => signInAs(account)}
            />
          ) : null}
          {isActive ? (
            <Button
              testID="set-pin"
              tone="secondary"
              title={o?.pin ? t('profiles.changePin') : t('profiles.setPin')}
              onPress={() => editPin(account)}
            />
          ) : null}
          {isActive && o?.pin ? (
            <Button
              tone="ghost"
              title={t('profiles.removePin')}
              onPress={() =>
                setPending({
                  title: t('profiles.pinTitle', { name: account.userName }),
                  run: (pin) => removePin(id, pin),
                  done: t('profiles.pinRemoved', { name: account.userName }),
                })
              }
            />
          ) : null}
        </View>
        {isActive ? <Text style={caption}>{t('profiles.pinHelp')}</Text> : null}
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: space[3] }}>
          <View style={{ flex: 1 }}>
            <Text style={label}>{t('profiles.hideExplicit')}</Text>
            <Text style={caption}>
              {o?.hideExplicit && guardian
                ? t('profiles.hideExplicitGuarded', { name: guardian.userName })
                : t('profiles.hideExplicitHelp')}
            </Text>
          </View>
          <Switch
            testID={`kid-safe-${account.userName}`}
            accessibilityLabel={`${t('profiles.hideExplicit')}, ${account.userName}`}
            value={!!o?.hideExplicit}
            onValueChange={(hide) => toggleKidSafe(account, hide)}
            trackColor={{ true: colors.primary, false: colors.muted }}
          />
        </View>
        <View style={{ flexDirection: 'row', gap: space[2], flexWrap: 'wrap' }}>
          {account.token ? (
            <Button
              testID={`sign-out-${account.userName}`}
              tone="secondary"
              title={t('profiles.signOut')}
              onPress={() => signOut(account)}
            />
          ) : null}
          <Button
            testID={`remove-${account.userName}`}
            tone="ghost"
            title={t('profiles.remove')}
            onPress={() => setRemoving(account)}
          />
        </View>
      </View>
    );
  };

  return (
    <ScrollView
      style={{ backgroundColor: colors.background }}
      contentContainerStyle={{ padding: space[4], gap: space[4] }}
    >
      <Text style={caption}>{t('profiles.manageHelp')}</Text>
      {list.accounts.map(card)}
      <Text style={caption}>{t('profiles.signOutHelp')}</Text>
      <Button
        testID="add-profile"
        tone="primary"
        title={t('profiles.add')}
        onPress={() => router.push({ pathname: '/sign-in', params: { add: '1' } })}
      />
      <View
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          gap: space[3],
          backgroundColor: colors.card,
          borderColor: colors.border,
          borderWidth: 1,
          borderRadius: radius.md,
          padding: space[4],
        }}
      >
        <View style={{ flex: 1 }}>
          <Text style={label}>{t('profiles.askOnLaunch')}</Text>
          <Text style={caption}>{t('profiles.askOnLaunchHelp')}</Text>
        </View>
        <Switch
          testID="ask-on-launch"
          accessibilityLabel={t('profiles.askOnLaunch')}
          value={askOnLaunch}
          onValueChange={setAskOnLaunch}
          trackColor={{ true: colors.primary, false: colors.muted }}
        />
      </View>
      {sheet}
      {pending ? (
        <PinSheet
          key={`${pending.title}:${pending.confirm ? 'new' : 'check'}`}
          title={pending.title}
          {...(pending.confirm ? { confirm: true } : {})}
          onClose={() => setPending(null)}
          onSubmit={async (pin) => {
            const result = await pending.run(pin);
            const message = pinMessage(result, t);
            if (!message) {
              if (pending.next) setPending(pending.next(pin));
              else {
                toast(pending.done);
                setPending(null);
              }
            }
            return message;
          }}
        />
      ) : null}
      {removing ? (
        <Sheet
          visible
          title={t('profiles.remove')}
          onClose={() => setRemoving(null)}
          closeLabel={t('profiles.cancel')}
        >
          <Text style={{ color: colors.foreground, fontSize: type.body.size * scale }}>
            {t('profiles.removeConfirm', { name: removing.userName })}
          </Text>
          <View style={{ flexDirection: 'row', gap: space[2], flexWrap: 'wrap' }}>
            <Button
              testID="remove-confirm"
              tone="danger"
              title={t('profiles.remove')}
              onPress={() => remove(removing)}
            />
            <Button tone="ghost" title={t('profiles.cancel')} onPress={() => setRemoving(null)} />
          </View>
        </Sheet>
      ) : null}
    </ScrollView>
  );
}

export default function ProfilesScreen() {
  return (
    <PageShell>
      <ProfilesContent />
    </PageShell>
  );
}

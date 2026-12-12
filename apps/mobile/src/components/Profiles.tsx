/**
 * Pieces the family-profile screens share (F73): the round initial, the PIN sheet, and `useSwitcher`,
 * which turns `switchProfile`'s answers into what the person sees (a PIN prompt, the sign-in screen
 * for a signed-out profile, a toast with Undo).
 */
import type { SavedAccount } from '@renaissance/core/accounts';
import { profileInitial } from '@renaissance/core/profiles';
import { router } from 'expo-router';
import type { TFunction } from 'i18next';
import { useRef, useState } from 'react';
import type { ComponentRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Text, TextInput, View } from 'react-native';

import type { PinResult, SwitchResult } from '@/lib/profiles';
import { profileId, switchProfile } from '@/lib/profiles';
import { useTheme } from '@/lib/theme';
import { toast } from '@/lib/toast';

import { Button } from './Button';
import { Sheet } from './Sheet';

export function ProfileMark({
  name,
  size,
  active,
}: {
  name: string;
  size?: number;
  active?: boolean;
}) {
  const { colors, radius, space, type, scale } = useTheme();
  const side = size ?? space[8];
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={{
        width: side,
        height: side,
        borderRadius: radius.pill,
        borderWidth: 1,
        borderColor: active ? colors.primary : colors.border,
        backgroundColor: colors.muted,
        alignItems: 'center',
        justifyContent: 'center',
      }}
    >
      <Text
        style={{
          color: colors.foreground,
          fontSize: Math.min(type.title.size * scale, side * 0.5),
          fontWeight: '600',
        }}
      >
        {profileInitial(name)}
      </Text>
    </View>
  );
}

/** What a PIN check answered, as a sentence; null when it passed. */
export function pinMessage(result: PinResult | SwitchResult, t: TFunction): string | null {
  switch (result.result) {
    case 'ok':
      return null;
    case 'wrong':
      return t('profiles.pinWrong', { count: result.triesLeft });
    case 'locked':
      return t('profiles.pinLocked', { seconds: Math.ceil(result.retryInMs / 1000) });
    case 'missing':
      return t('profiles.pinMissing');
    default:
      return t('profiles.failed');
  }
}

/**
 * Four digits, typed on the number pad and hidden. `onSubmit` answers an error sentence to show,
 * or null when the PIN was accepted (the caller then closes the sheet).
 */
export function PinSheet({
  title,
  onSubmit,
  onClose,
  confirm = false,
}: {
  title: string;
  onSubmit: (pin: string) => Promise<string | null>;
  onClose: () => void;
  /** Ask for the PIN twice (setting a new one). */
  confirm?: boolean;
}) {
  const { t } = useTranslation();
  const { colors, radius, space, type, scale } = useTheme();
  const [pin, setPin] = useState('');
  const [again, setAgain] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const second = useRef<ComponentRef<typeof TextInput>>(null);
  const ready = /^[0-9]{4}$/.test(pin) && (!confirm || /^[0-9]{4}$/.test(again));

  const submit = async (value = pin, repeat = again): Promise<void> => {
    if (busy) return;
    if (confirm && value !== repeat) {
      setError(t('profiles.pinMismatch'));
      return;
    }
    setBusy(true);
    try {
      const message = await onSubmit(value);
      if (message) {
        setError(message);
        setPin('');
        setAgain('');
      }
    } catch {
      setError(t('profiles.failed'));
    } finally {
      setBusy(false);
    }
  };

  const field = {
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: radius.sm,
    color: colors.foreground,
    backgroundColor: colors.background,
    fontSize: type.display.size * scale,
    letterSpacing: space[3],
    textAlign: 'center' as const,
    paddingVertical: space[2],
  };
  const label = { color: colors.mutedForeground, fontSize: type.caption.size * scale };

  return (
    <Sheet visible title={title} onClose={onClose} closeLabel={t('profiles.cancel')}>
      <Text style={label}>{confirm ? t('profiles.pinNew') : t('profiles.pinLabel')}</Text>
      <TextInput
        testID="pin-input"
        accessibilityLabel={confirm ? t('profiles.pinNew') : t('profiles.pinLabel')}
        value={pin}
        onChangeText={(text) => {
          const digits = text.replace(/[^0-9]/g, '').slice(0, 4);
          setPin(digits);
          setError(null);
          if (digits.length === 4) {
            if (confirm) second.current?.focus();
            else void submit(digits);
          }
        }}
        keyboardType="number-pad"
        secureTextEntry
        autoFocus
        maxLength={4}
        textContentType="oneTimeCode"
        autoComplete="off"
        style={field}
      />
      {confirm ? (
        <>
          <Text style={label}>{t('profiles.pinAgain')}</Text>
          <TextInput
            ref={second}
            testID="pin-again"
            accessibilityLabel={t('profiles.pinAgain')}
            value={again}
            onChangeText={(text) => {
              const digits = text.replace(/[^0-9]/g, '').slice(0, 4);
              setAgain(digits);
              setError(null);
              if (digits.length === 4) void submit(pin, digits);
            }}
            keyboardType="number-pad"
            secureTextEntry
            maxLength={4}
            textContentType="oneTimeCode"
            autoComplete="off"
            style={field}
          />
        </>
      ) : null}
      {error ? (
        <Text
          accessibilityRole="alert"
          style={{ color: colors.danger, fontSize: type.body.size * scale }}
        >
          {error}
        </Text>
      ) : null}
      <View style={{ flexDirection: 'row', gap: space[2], flexWrap: 'wrap' }}>
        <Button
          testID="pin-submit"
          tone="primary"
          title={t('profiles.confirm')}
          disabled={!ready || busy}
          onPress={() => void submit()}
        />
        <Button tone="ghost" title={t('profiles.cancel')} onPress={onClose} />
      </View>
    </Sheet>
  );
}

/** Open the sign-in screen for a profile that needs its password (signed out or ended). */
export function signInAs(account: SavedAccount): void {
  router.push({
    pathname: '/sign-in',
    params: { add: '1', user: account.userName, server: account.server.url },
  });
}

/**
 * Switching from a screen: the PIN sheet when one is needed, the sign-in screen for a signed-out
 * profile, and a toast whose Undo goes back through the picker (so a PIN still guards the way back).
 */
export function useSwitcher(onSwitched?: () => void) {
  const { t } = useTranslation();
  const [asking, setAsking] = useState<SavedAccount | null>(null);

  const after = (account: SavedAccount, result: SwitchResult): string | null => {
    switch (result.result) {
      case 'ok': {
        setAsking(null);
        if (result.from !== profileId(account)) {
          const from = result.from;
          toast(t('profiles.switched', { name: account.userName }), {
            ...(from
              ? { undo: () => router.push({ pathname: '/who', params: { profile: from } }) }
              : {}),
          });
        }
        onSwitched?.();
        return null;
      }
      case 'pin':
        setAsking(account);
        return null;
      case 'signedOut':
        setAsking(null);
        signInAs(account);
        return null;
      case 'expired':
        setAsking(null);
        toast(t('profiles.expired', { name: account.userName }), { tone: 'danger' });
        signInAs(account);
        return null;
      default:
        return pinMessage(result, t);
    }
  };

  const choose = async (account: SavedAccount): Promise<void> => {
    const message = after(account, await switchProfile(profileId(account)));
    if (message) toast(message, { tone: 'danger' });
  };

  const sheet = asking ? (
    <PinSheet
      title={t('profiles.pinTitle', { name: asking.userName })}
      onClose={() => setAsking(null)}
      onSubmit={async (pin) => after(asking, await switchProfile(profileId(asking), pin))}
    />
  ) : null;

  return { choose, sheet };
}

import { PREAMP_MAX, PREAMP_MIN } from '@renaissance/core';
import type { Settings, StreamingQuality } from '@renaissance/core';
import Constants from 'expo-constants';
import { useTranslation } from 'react-i18next';
import { Pressable, ScrollView, Switch, Text, View } from 'react-native';
import type { ReactNode } from 'react';

import { Button } from '@/components/Button';
import { Icon } from '@/components/Icon';
import type { IconName } from '@/components/Icon';
import { LanguageSwitch } from '@/components/LanguageSwitch';
import { SegmentedControl } from '@/components/SegmentedControl';
import { SyncStatus } from '@/components/SyncStatus';
import { PageShell } from '@/components/Shell';
import { refreshLibrary } from '@/lib/library';
import { networkFor } from '@/lib/network';
import { useSession } from '@/lib/queries';
import { sessions } from '@/lib/session';
import { settingsStore, updateSettings } from '@/lib/settings';
import { useTheme } from '@/lib/theme';
import { useStoreValue } from '@/lib/useStore';

/**
 * Settings (F67 subset): account and sign-out, language, theme, streaming quality per network,
 * album-aware shuffle, volume leveling (F30), the library refresh. Each change applies at once and is kept on the phone.
 */
function SettingsScreenContent() {
  const { t } = useTranslation();
  const { colors, radius, space, type, scale } = useTheme();
  const session = useSession();
  const settings = useStoreValue(settingsStore);
  const qualities: StreamingQuality[] = ['lossless', 'high', 'medium', 'low'];
  const qualityLabel: Record<StreamingQuality, string> = {
    lossless: t('settings.qualityLossless'),
    high: t('settings.qualityHigh'),
    medium: t('settings.qualityMedium'),
    low: t('settings.qualityLow'),
  };
  const kind = networkFor({ network: 'auto' });
  const kindName =
    kind === 'wifi'
      ? t('settings.networkWifiName')
      : kind === 'cellular'
        ? t('settings.networkCellularName')
        : t('settings.networkUnknownName');
  const caption = { color: colors.mutedForeground, fontSize: type.caption.size * scale };
  const label = {
    color: colors.foreground,
    fontSize: type.label.size * scale,
    fontWeight: '500' as const,
  };
  return (
    <ScrollView
      style={{ backgroundColor: colors.background }}
      contentContainerStyle={{ padding: space[4], gap: space[4] }}
    >
      <Card title={t('settings.account')}>
        {session.status === 'signedIn' && session.session ? (
          <>
            <Text style={{ color: colors.foreground, fontSize: type.body.size * scale }}>
              {t('signIn.signedInAs', { name: session.session.userName })}
            </Text>
            <Text style={caption}>{session.session.server.url}</Text>
            <Text style={label}>{t('signIn.tokenStorage')}</Text>
            <Text style={caption}>
              {session.vault === 'keychain' ? t('signIn.tokenKeychain') : t('signIn.tokenNone')}
            </Text>
            <Text style={caption}>{t('signIn.signOutClears')}</Text>
            <Button
              testID="sign-out"
              tone="secondary"
              title={t('signIn.signOut')}
              onPress={() => void sessions.signOut()}
            />
          </>
        ) : null}
      </Card>
      <Card title={t('settings.language')}>
        <LanguageSwitch />
      </Card>
      <Card title={t('settings.appearance')}>
        <Text style={label}>{t('settings.theme')}</Text>
        <SegmentedControl<Settings['theme']>
          label={t('settings.theme')}
          value={settings.theme}
          options={[
            { value: 'system', label: t('settings.themeSystem') },
            { value: 'dark', label: t('settings.themeDark') },
            { value: 'light', label: t('settings.themeLight') },
          ]}
          onChange={(theme) => updateSettings({ theme })}
        />
      </Card>
      <Card title={t('settings.playback')}>
        <Text style={label}>{t('settings.wifiQuality')}</Text>
        <Picker
          value={settings.wifiQuality}
          options={qualities}
          labels={qualityLabel}
          onChange={(wifiQuality) => updateSettings({ wifiQuality })}
          label={t('settings.wifiQuality')}
        />
        <Text style={label}>{t('settings.cellularQuality')}</Text>
        <Picker
          value={settings.cellularQuality}
          options={qualities}
          labels={qualityLabel}
          onChange={(cellularQuality) => updateSettings({ cellularQuality })}
          label={t('settings.cellularQuality')}
        />
        <Text style={caption}>{t('settings.qualityHelp')}</Text>
        <Text style={label}>{t('settings.network')}</Text>
        <SegmentedControl<Settings['network']>
          label={t('settings.network')}
          value={settings.network}
          options={[
            { value: 'auto', label: t('settings.networkAuto') },
            { value: 'wifi', label: t('settings.networkWifi') },
            { value: 'cellular', label: t('settings.networkCellular') },
          ]}
          onChange={(network) => updateSettings({ network })}
        />
        <Text style={caption}>{t('settings.networkNow', { kind: kindName })}</Text>
        <View
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            gap: space[3],
            borderRadius: radius.sm,
          }}
        >
          <View style={{ flex: 1 }}>
            <Text style={label}>{t('settings.albumAwareShuffle')}</Text>
            <Text style={caption}>{t('settings.albumAwareShuffleHelp')}</Text>
          </View>
          <Switch
            accessibilityLabel={t('settings.albumAwareShuffle')}
            value={settings.albumAwareShuffle}
            onValueChange={(albumAwareShuffle) => updateSettings({ albumAwareShuffle })}
            trackColor={{ true: colors.primary, false: colors.muted }}
          />
        </View>
        <Leveling settings={settings} />
      </Card>
      {session.status === 'signedIn' ? (
        <Card title={t('settings.library')}>
          <SyncStatus />
          <View style={{ flexDirection: 'row', gap: space[2], flexWrap: 'wrap' }}>
            <Button
              tone="secondary"
              title={t('library.refresh')}
              onPress={() => void refreshLibrary()}
            />
            <Button
              tone="ghost"
              title={t('library.rebuild')}
              onPress={() => void refreshLibrary({ full: true })}
            />
          </View>
        </Card>
      ) : null}
      <Card title={t('settings.about')}>
        <Text style={caption}>
          {t('settings.version', { version: Constants.expoConfig?.version ?? '0.0.0' })}
        </Text>
        <Text style={caption}>{t('settings.licence')}</Text>
      </Card>
    </ScrollView>
  );
}

/** Volume leveling (F30): the mode, and the preamp and clipping guard once it is on. */
function Leveling({ settings }: { settings: Settings }) {
  const { t } = useTranslation();
  const { colors, space, type, scale } = useTheme();
  const caption = { color: colors.mutedForeground, fontSize: type.caption.size * scale };
  const label = {
    color: colors.foreground,
    fontSize: type.label.size * scale,
    fontWeight: '500' as const,
  };
  const preamp = settings.levelingPreamp;
  const preampText = t('settings.levelingPreampValue', {
    value: preamp > 0 ? `+${preamp}` : String(preamp),
  });
  return (
    <>
      <Text style={label}>{t('settings.leveling')}</Text>
      <SegmentedControl<Settings['leveling']>
        label={t('settings.leveling')}
        value={settings.leveling}
        options={[
          { value: 'off', label: t('settings.levelingOff') },
          { value: 'track', label: t('settings.levelingTrack') },
          { value: 'album', label: t('settings.levelingAlbum') },
        ]}
        onChange={(leveling) => updateSettings({ leveling })}
      />
      <Text style={caption}>{t('settings.levelingHelp')}</Text>
      {settings.leveling === 'off' ? null : (
        <>
          <Text style={label}>{t('settings.levelingPreamp')}</Text>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: space[3] }}>
            <StepButton
              testID="preamp-down"
              icon="minus"
              label={t('settings.levelingPreampDown')}
              disabled={preamp <= PREAMP_MIN}
              onPress={() => updateSettings({ levelingPreamp: preamp - 1 })}
            />
            <Text
              testID="preamp-value"
              accessibilityLabel={`${t('settings.levelingPreamp')} ${preampText}`}
              style={{
                color: colors.foreground,
                fontSize: type.body.size * scale,
                fontVariant: ['tabular-nums'],
                minWidth: 64,
                textAlign: 'center',
              }}
            >
              {preampText}
            </Text>
            <StepButton
              testID="preamp-up"
              icon="plus"
              label={t('settings.levelingPreampUp')}
              disabled={preamp >= PREAMP_MAX}
              onPress={() => updateSettings({ levelingPreamp: preamp + 1 })}
            />
          </View>
          <Text style={caption}>{t('settings.levelingPreampHelp')}</Text>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: space[3] }}>
            <View style={{ flex: 1 }}>
              <Text style={label}>{t('settings.levelingClipping')}</Text>
              <Text style={caption}>{t('settings.levelingClippingHelp')}</Text>
            </View>
            <Switch
              accessibilityLabel={t('settings.levelingClipping')}
              value={settings.levelingPreventClipping}
              onValueChange={(levelingPreventClipping) =>
                updateSettings({ levelingPreventClipping })
              }
              trackColor={{ true: colors.primary, false: colors.muted }}
            />
          </View>
        </>
      )}
    </>
  );
}

/** A square − or + button with a spoken label. */
function StepButton({
  testID,
  icon,
  label,
  disabled,
  onPress,
}: {
  testID: string;
  icon: IconName;
  label: string;
  disabled: boolean;
  onPress: () => void;
}) {
  const { colors, radius, space } = useTheme();
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      hitSlop={space[1]}
      style={{
        width: space[8],
        height: space[8],
        alignItems: 'center',
        justifyContent: 'center',
        borderRadius: radius.sm,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: disabled ? colors.muted : colors.secondary,
      }}
    >
      <Icon name={icon} color={disabled ? colors.mutedForeground : colors.foreground} />
    </Pressable>
  );
}

function Card({ title, children }: { title: string; children: ReactNode }) {
  const { colors, radius, space, type, scale } = useTheme();
  return (
    <View
      style={{
        backgroundColor: colors.card,
        borderColor: colors.border,
        borderWidth: 1,
        borderRadius: radius.md,
        padding: space[4],
        gap: space[2],
      }}
    >
      <Text
        accessibilityRole="header"
        style={{ color: colors.foreground, fontSize: type.title.size * scale, fontWeight: '600' }}
      >
        {title}
      </Text>
      {children}
    </View>
  );
}

function Picker<T extends string>({
  value,
  options,
  labels,
  onChange,
  label,
}: {
  value: T;
  options: T[];
  labels: Record<T, string>;
  onChange: (value: T) => void;
  label: string;
}) {
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false}>
      <SegmentedControl
        label={label}
        value={value}
        options={options.map((v) => ({ value: v, label: labels[v] }))}
        onChange={onChange}
      />
    </ScrollView>
  );
}

export default function SettingsScreen() {
  return (
    <PageShell>
      <SettingsScreenContent />
    </PageShell>
  );
}

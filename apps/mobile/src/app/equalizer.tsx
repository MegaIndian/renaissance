import {
  EQ_FREQUENCIES,
  EQ_GAIN_LIMIT,
  appliedCurve,
  builtInPresetIds,
  choosePreset,
  deleteCustomPreset,
  routeSetting,
  saveCustomPreset,
  setBand,
  setEnabled,
  setGuard,
  setPreamp,
  restoreRoute,
  undoDelete,
  undoSave,
} from '@renaissance/core/equalizer';
import { useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, ScrollView, Switch, Text, TextInput, View } from 'react-native';

import { Button } from '@/components/Button';
import { EmptyState } from '@/components/EmptyState';
import { PageShell } from '@/components/Shell';
import {
  equalizerAvailable,
  equalizerStore,
  outputLabel,
  outputStore,
  presetLabel,
  bandName,
  updateEqualizer,
} from '@/lib/equalizer';
import { useTheme } from '@/lib/theme';
import { toast } from '@/lib/toast';
import { useStoreValue } from '@/lib/useStore';

const signed = (value: number) => (value > 0 ? `+${value}` : String(value));

/**
 * Settings → Playback → Equalizer (F31): ten bands, presets and the listener's own, a preamp with a
 * clipping guard. Everything here belongs to the output playing now; another output keeps its own.
 */
function EqualizerContent() {
  const { t } = useTranslation();
  const { colors, space, type, scale } = useTheme();
  const state = useStoreValue(equalizerStore);
  const route = useStoreValue(outputStore);
  const setting = routeSetting(state, route);
  const applied = appliedCurve(state, route);
  const [naming, setNaming] = useState<string | null>(null);
  const caption = { color: colors.mutedForeground, fontSize: type.caption.size * scale };
  const label = {
    color: colors.foreground,
    fontSize: type.label.size * scale,
    fontWeight: '500' as const,
  };

  if (!equalizerAvailable()) {
    return (
      <View style={{ padding: space[4] }}>
        <EmptyState title={t('equalizer.title')} description={t('equalizer.unavailable')} />
      </View>
    );
  }

  const presets = [
    ...builtInPresetIds.map((id) => ({ id, name: presetLabel(t, state, id) })),
    ...state.custom.map((p) => ({ id: p.id, name: p.name })),
  ];
  const selectedCustom = state.custom.find((p) => p.id === setting.preset);

  const save = () => {
    const before = equalizerStore.get();
    const name = naming ?? '';
    const { state: next, id } = saveCustomPreset(before, outputStore.get(), name);
    if (!id) return;
    const key = outputStore.get().key;
    equalizerStore.set(next);
    setNaming(null);
    toast(t('equalizer.saved', { name: name.trim() }), {
      undo: () => equalizerStore.set((s) => undoSave(s, before, id, key)),
    });
  };

  const remove = () => {
    if (!selectedCustom) return;
    const before = equalizerStore.get();
    const id = selectedCustom.id;
    equalizerStore.set(deleteCustomPreset(before, id));
    toast(t('equalizer.deleted', { name: selectedCustom.name }), {
      undo: () => equalizerStore.set((s) => undoDelete(s, before, id)),
    });
  };

  /** Choosing a preset replaces this output's curve, so it can be undone. */
  const choose = (id: string, name: string) => {
    const before = equalizerStore.get();
    const current = outputStore.get();
    equalizerStore.set(choosePreset(before, current, id));
    toast(t('equalizer.chosen', { preset: name, output: outputLabel(t, current) }), {
      undo: () => equalizerStore.set((s) => restoreRoute(s, before, current.key)),
    });
  };

  return (
    <ScrollView
      style={{ backgroundColor: colors.background }}
      contentContainerStyle={{ padding: space[4], gap: space[4] }}
    >
      <Card>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: space[3] }}>
          <View style={{ flex: 1 }}>
            <Text style={label}>{t('equalizer.enabled')}</Text>
            <Text testID="equalizer-output" style={caption}>
              {t('equalizer.playingOn', { name: outputLabel(t, route) })}
            </Text>
          </View>
          <Switch
            testID="equalizer-enabled"
            accessibilityLabel={t('equalizer.enabled')}
            value={setting.enabled}
            onValueChange={(on) => updateEqualizer((s, r) => setEnabled(s, r, on))}
            trackColor={{ true: colors.primary, false: colors.muted }}
          />
        </View>
        <Text style={caption}>{t('equalizer.remembered')}</Text>
      </Card>

      <Card title={t('equalizer.presets')}>
        <View
          accessibilityRole="radiogroup"
          accessibilityLabel={t('equalizer.presets')}
          style={{ flexDirection: 'row', flexWrap: 'wrap', gap: space[2] }}
        >
          {presets.map((preset) => (
            <Chip
              key={preset.id}
              testID={`preset-${preset.id}`}
              label={preset.name}
              active={setting.enabled && setting.preset === preset.id}
              onPress={() => choose(preset.id, preset.name)}
            />
          ))}
          {setting.preset === null ? (
            <Chip label={t('equalizer.custom')} active={setting.enabled} disabled />
          ) : null}
        </View>
        {naming === null ? (
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: space[2] }}>
            <Button
              testID="preset-save"
              tone="secondary"
              title={t('equalizer.save')}
              onPress={() => setNaming(selectedCustom?.name ?? '')}
            />
            {selectedCustom ? (
              <Button
                testID="preset-delete"
                tone="ghost"
                title={t('equalizer.delete')}
                onPress={remove}
              />
            ) : null}
          </View>
        ) : (
          <View style={{ gap: space[2] }}>
            <TextInput
              testID="preset-name"
              autoFocus
              maxLength={40}
              accessibilityLabel={t('equalizer.saveName')}
              placeholder={t('equalizer.saveName')}
              placeholderTextColor={colors.mutedForeground}
              value={naming}
              onChangeText={setNaming}
              onSubmitEditing={save}
              returnKeyType="done"
              style={{
                borderWidth: 1,
                borderColor: colors.inputBorder,
                borderRadius: space[1],
                color: colors.foreground,
                fontSize: type.body.size * scale,
                paddingHorizontal: space[3],
                paddingVertical: space[2],
              }}
            />
            <View style={{ flexDirection: 'row', gap: space[2] }}>
              <Button
                testID="preset-save-confirm"
                tone="primary"
                title={t('equalizer.saveConfirm')}
                disabled={!naming.trim()}
                onPress={save}
              />
              <Button tone="ghost" title={t('equalizer.cancel')} onPress={() => setNaming(null)} />
            </View>
          </View>
        )}
      </Card>

      <Card title={t('equalizer.bands')}>
        {EQ_FREQUENCIES.map((frequency, band) => (
          <Slider
            key={frequency}
            testID={`band-${frequency}`}
            name={bandName(frequency)}
            value={setting.gains[band] ?? 0}
            dim={!setting.enabled}
            onChange={(gain) => updateEqualizer((s, r) => setBand(s, r, band, gain))}
          />
        ))}
      </Card>

      <Card title={t('equalizer.preamp')}>
        <Slider
          testID="preamp"
          name={t('equalizer.preamp')}
          value={setting.preamp}
          dim={!setting.enabled}
          onChange={(db) => updateEqualizer((s, r) => setPreamp(s, r, db))}
        />
        <Text style={caption}>{t('equalizer.preampHelp')}</Text>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: space[3] }}>
          <View style={{ flex: 1 }}>
            <Text style={label}>{t('equalizer.guard')}</Text>
            <Text style={caption}>{t('equalizer.guardHelp')}</Text>
          </View>
          <Switch
            testID="equalizer-guard"
            accessibilityLabel={t('equalizer.guard')}
            value={state.guard}
            onValueChange={(on) => equalizerStore.set((s) => setGuard(s, on))}
            trackColor={{ true: colors.primary, false: colors.muted }}
          />
        </View>
        {applied.guardDb > 0 ? (
          <Text testID="equalizer-guard-now" style={caption}>
            {t('equalizer.guardNow', { value: applied.guardDb.toFixed(1) })}
          </Text>
        ) : null}
      </Card>
    </ScrollView>
  );
}

function Card({ title, children }: { title?: string; children: ReactNode }) {
  const { colors, radius, space, type, scale } = useTheme();
  return (
    <View
      style={{
        backgroundColor: colors.card,
        borderColor: colors.border,
        borderWidth: 1,
        borderRadius: radius.md,
        padding: space[4],
        gap: space[3],
      }}
    >
      {title ? (
        <Text
          accessibilityRole="header"
          style={{ color: colors.foreground, fontSize: type.title.size * scale, fontWeight: '600' }}
        >
          {title}
        </Text>
      ) : null}
      {children}
    </View>
  );
}

/** A preset to pick; the chosen one sits on the card colour with a border, as a segment does. */
function Chip({
  label,
  active,
  disabled = false,
  onPress,
  testID,
}: {
  label: string;
  active: boolean;
  disabled?: boolean;
  onPress?: () => void;
  testID?: string;
}) {
  const { colors, radius, space, type, scale } = useTheme();
  return (
    <Pressable
      testID={testID}
      accessibilityRole="radio"
      accessibilityState={{ checked: active, disabled }}
      disabled={disabled}
      onPress={onPress}
      style={{
        borderRadius: radius.sm,
        borderWidth: 1,
        borderColor: active ? colors.foreground : colors.border,
        backgroundColor: active ? colors.muted : 'transparent',
        paddingHorizontal: space[3],
        paddingVertical: space[1] + space[1] / 2,
        minHeight: space[6],
        justifyContent: 'center',
      }}
    >
      <Text
        style={{
          color: active ? colors.foreground : colors.mutedForeground,
          fontSize: type.caption.size * scale,
          fontWeight: active ? '600' : '400',
        }}
      >
        {label}
      </Text>
    </Pressable>
  );
}

/**
 * One band (or the preamp): − and + in 1 dB steps around a bar drawn from 0 dB. A screen reader
 * hears it as one adjustable control that swipes up and down.
 */
function Slider({
  testID,
  name,
  value,
  dim,
  onChange,
}: {
  testID: string;
  name: string;
  value: number;
  dim: boolean;
  onChange: (value: number) => void;
}) {
  const { t } = useTranslation();
  const { colors, radius, space, type, scale } = useTheme();
  const text = t('equalizer.bandValue', { value: signed(value) });
  const half = Math.abs(value) / EQ_GAIN_LIMIT / 2;
  const step = (delta: number) => {
    const next = Math.max(-EQ_GAIN_LIMIT, Math.min(EQ_GAIN_LIMIT, value + delta));
    if (next !== value) onChange(next);
  };
  return (
    <View
      testID={testID}
      accessible
      accessibilityRole="adjustable"
      accessibilityLabel={name}
      accessibilityValue={{ min: -EQ_GAIN_LIMIT, max: EQ_GAIN_LIMIT, now: value, text }}
      accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
      onAccessibilityAction={(e) => step(e.nativeEvent.actionName === 'increment' ? 1 : -1)}
      style={{ flexDirection: 'row', alignItems: 'center', gap: space[2], opacity: dim ? 0.6 : 1 }}
    >
      <Text
        style={{ color: colors.foreground, fontSize: type.caption.size * scale, width: space[12] }}
      >
        {name}
      </Text>
      <Step
        testID={`${testID}-down`}
        glyph="−"
        label={t('equalizer.lower', { band: name })}
        disabled={value <= -EQ_GAIN_LIMIT}
        onPress={() => step(-1)}
      />
      <View
        style={{
          flex: 1,
          height: space[2],
          borderRadius: radius.sm,
          backgroundColor: colors.muted,
          overflow: 'hidden',
        }}
      >
        <View
          style={{
            position: 'absolute',
            top: 0,
            bottom: 0,
            left: value >= 0 ? '50%' : `${(0.5 - half) * 100}%`,
            width: `${half * 100}%`,
            backgroundColor: colors.foreground,
          }}
        />
        <View
          style={{
            position: 'absolute',
            top: 0,
            bottom: 0,
            left: '50%',
            width: 1,
            backgroundColor: colors.border,
          }}
        />
      </View>
      <Step
        testID={`${testID}-up`}
        glyph="+"
        label={t('equalizer.raise', { band: name })}
        disabled={value >= EQ_GAIN_LIMIT}
        onPress={() => step(1)}
      />
      <Text
        testID={`${testID}-value`}
        style={{
          color: colors.foreground,
          fontSize: type.caption.size * scale,
          fontVariant: ['tabular-nums'],
          width: space[12],
          textAlign: 'right',
        }}
      >
        {text}
      </Text>
    </View>
  );
}

function Step({
  testID,
  glyph,
  label,
  disabled,
  onPress,
}: {
  testID: string;
  glyph: string;
  label: string;
  disabled: boolean;
  onPress: () => void;
}) {
  const { colors, radius, space, type, scale } = useTheme();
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
      <Text
        style={{
          color: disabled ? colors.mutedForeground : colors.foreground,
          fontSize: type.title.size * scale,
        }}
      >
        {glyph}
      </Text>
    </Pressable>
  );
}

export default function EqualizerScreen() {
  return (
    <PageShell>
      <EqualizerContent />
    </PageShell>
  );
}

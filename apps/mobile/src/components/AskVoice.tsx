/**
 * The Ask bar's microphone on the phone (F75, ADR 0039). The words show in the box as they are
 * heard; a pause or a second tap hands them to the Ask bar, which asks the hub exactly as if they
 * were typed. The line under the box says what is happening, with the language picker.
 */
import { voiceLanguages } from '@renaissance/core/voice';
import type { VoiceController } from '@renaissance/core/voice';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Linking, Pressable, StyleSheet, Text, View } from 'react-native';

import { useTheme } from '@/lib/theme';
import { useStoreValue } from '@/lib/useStore';

import { Button } from './Button';
import { Icon } from './Icon';
import { Sheet, SheetItem } from './Sheet';

/** The mic in the box: listen, or stop listening. `onHeard` shows the words so far in the box. */
export function MicButton({
  voice,
  onHeard,
}: {
  voice: VoiceController;
  onHeard: (text: string) => void;
}) {
  const { t } = useTranslation();
  const { colors, radius, space } = useTheme();
  const state = useStoreValue(voice.state);
  const heard = state.kind === 'listening' ? state.text : null;
  useEffect(() => {
    if (heard) onHeard(heard);
  }, [heard, onHeard]);
  const on = state.kind === 'listening' || state.kind === 'asking';
  return (
    <Pressable
      testID="ask-mic"
      accessibilityRole="button"
      accessibilityLabel={on ? t('answer.voice.stop') : t('answer.voice.speak')}
      accessibilityState={{ selected: on }}
      hitSlop={space[2]}
      onPress={() => {
        if (on) voice.stop();
        else void voice.start();
      }}
      style={{
        borderRadius: radius.pill,
        padding: space[1],
        backgroundColor: on ? colors.primary : 'transparent',
      }}
    >
      <Icon name="mic" color={on ? colors.primaryForeground : undefined} />
    </Pressable>
  );
}

/** The line under the box while the mic is on, or why it stopped, with the language picker. */
export function VoiceStatus({ voice }: { voice: VoiceController }) {
  const { t } = useTranslation();
  const { colors, radius, space, type, scale } = useTheme();
  const state = useStoreValue(voice.state);
  const language = useStoreValue(voice.language);
  const [picking, setPicking] = useState(false);
  if (state.kind === 'idle') return null;
  const name = t(`answer.voice.languages.${language}`);
  const line =
    state.kind === 'asking'
      ? t('answer.voice.asking')
      : state.kind === 'listening'
        ? t('answer.voice.listening', { language: name })
        : t(`answer.voice.problem.${state.problem}`, { language: name });
  return (
    <View
      testID="ask-voice-status"
      accessibilityLiveRegion="polite"
      style={[
        styles.box,
        {
          borderColor: colors.border,
          borderRadius: radius.md,
          padding: space[2],
          gap: space[2],
          marginBottom: space[2],
        },
      ]}
    >
      <Text style={{ color: colors.mutedForeground, fontSize: type.caption.size * scale }}>
        {line}
      </Text>
      <View style={[styles.row, { gap: space[2] }]}>
        <Button
          testID="ask-voice-language"
          accessibilityLabel={`${t('answer.voice.language')}: ${name}`}
          title={name}
          onPress={() => setPicking(true)}
        />
        {state.kind === 'failed' && state.problem === 'denied' ? (
          <Button title={t('nav.settings')} onPress={() => void Linking.openSettings()} />
        ) : null}
        {state.kind === 'failed' ? (
          <Button title={t('answer.voice.dismiss')} onPress={() => voice.dismiss()} />
        ) : (
          <Button title={t('answer.voice.cancel')} onPress={() => voice.cancel()} />
        )}
      </View>
      <Sheet
        title={t('answer.voice.language')}
        visible={picking}
        onClose={() => setPicking(false)}
        closeLabel={t('actions.close')}
      >
        {voiceLanguages.map((code) => (
          <SheetItem
            key={code}
            testID={`ask-voice-language-${code}`}
            label={t(`answer.voice.languages.${code}`)}
            onPress={() => {
              setPicking(false);
              voice.choose(code);
            }}
          >
            {code === language ? <Icon name="check" /> : <View style={{ width: space[4] }} />}
          </SheetItem>
        ))}
      </Sheet>
    </View>
  );
}

const styles = StyleSheet.create({
  box: { borderWidth: 1 },
  row: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center' },
});

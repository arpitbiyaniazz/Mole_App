import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import { colors, radius, shadow } from './theme';

export function Button({ title, onPress, variant = 'primary', disabled, busy, style }) {
  const palette = {
    primary: { bg: colors.green, fg: colors.white, border: colors.green },
    danger: { bg: colors.redSoft, fg: colors.red, border: '#E3BDB6' },
    ghost: { bg: 'transparent', fg: colors.green, border: colors.line },
  }[variant];
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      disabled={disabled || busy}
      style={({ pressed }) => [
        styles.button,
        { backgroundColor: palette.bg, borderColor: palette.border },
        (disabled || busy) && { opacity: 0.55 },
        pressed && { opacity: 0.85 },
        style,
      ]}
    >
      {busy ? (
        <ActivityIndicator color={palette.fg} />
      ) : (
        <Text style={[styles.buttonText, { color: palette.fg }]}>{title}</Text>
      )}
    </Pressable>
  );
}

export function Card({ children, style, tone }) {
  const toneStyle = {
    ok: { backgroundColor: colors.greenSoft, borderColor: '#BFDAD4' },
    warn: { backgroundColor: colors.amberSoft, borderColor: '#EFD7AE' },
    danger: { backgroundColor: colors.redSoft, borderColor: '#E9C5BF' },
  }[tone];
  return <View style={[styles.card, toneStyle, style]}>{children}</View>;
}

export function SectionTitle({ children, right }) {
  return (
    <View style={styles.sectionRow}>
      <Text style={styles.sectionTitle}>{children}</Text>
      {right}
    </View>
  );
}

export function Dot({ color = colors.gray, size = 9 }) {
  return <View style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: color }} />;
}

export function Notice({ kind = 'info', children }) {
  const palette = {
    info: { bg: colors.graySoft, fg: '#4A5652' },
    ok: { bg: colors.greenSoft, fg: colors.green2 },
    warn: { bg: colors.amberSoft, fg: '#8A5A12' },
    error: { bg: colors.redSoft, fg: colors.red },
  }[kind];
  return (
    <View style={[styles.notice, { backgroundColor: palette.bg }]}>
      <Text style={[styles.noticeText, { color: palette.fg }]}>{children}</Text>
    </View>
  );
}

export const styles = StyleSheet.create({
  button: {
    borderWidth: 1,
    borderRadius: radius.md,
    paddingVertical: 14,
    paddingHorizontal: 18,
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 50,
  },
  buttonText: {
    fontSize: 16,
    fontWeight: '700',
  },
  card: {
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.line,
    borderRadius: radius.lg,
    padding: 18,
    ...shadow,
  },
  sectionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  sectionTitle: {
    fontSize: 13,
    fontWeight: '700',
    letterSpacing: 0.6,
    textTransform: 'uppercase',
    color: colors.muted,
  },
  notice: {
    borderRadius: radius.sm,
    paddingVertical: 10,
    paddingHorizontal: 12,
  },
  noticeText: {
    fontSize: 13,
    lineHeight: 19,
    fontWeight: '600',
  },
});

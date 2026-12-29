import { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import AccountScreen from './AccountScreen';
import FindPhoneScreen from './FindPhoneScreen';
import HomeScreen from './HomeScreen';
import { colors } from '../theme';

const TABS = [
  { key: 'home', label: 'Home', icon: '⌂' },
  { key: 'find', label: 'Find phone', icon: '⌖' },
  { key: 'account', label: 'Account', icon: '◉' },
];

export default function MainScreen({
  me,
  sharing,
  lastSentAt,
  onStartSharing,
  onStopSharing,
  onSendNow,
  onRefreshMe,
  onSignOut,
}) {
  const [tab, setTab] = useState('home');
  const insets = useSafeAreaInsets();

  return (
    <View style={styles.root}>
      <View style={styles.body}>
        {tab === 'home' && (
          <HomeScreen
            me={me}
            sharing={sharing}
            lastSentAt={lastSentAt}
            onStartSharing={onStartSharing}
            onStopSharing={onStopSharing}
            onSendNow={onSendNow}
            onRefreshMe={onRefreshMe}
          />
        )}
        {tab === 'find' && <FindPhoneScreen />}
        {tab === 'account' && <AccountScreen me={me} onSignOut={onSignOut} />}
      </View>

      <View style={[styles.tabbar, { paddingBottom: Math.max(insets.bottom, 10) }]}>
        {TABS.map((t) => {
          const active = tab === t.key;
          return (
            <Pressable
              key={t.key}
              accessibilityRole="tab"
              accessibilityState={{ selected: active }}
              onPress={() => setTab(t.key)}
              style={styles.tab}
            >
              <Text style={[styles.tabIcon, active && styles.tabActive]}>{t.icon}</Text>
              <Text style={[styles.tabLabel, active && styles.tabActive]}>{t.label}</Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.bg },
  body: { flex: 1 },
  tabbar: {
    flexDirection: 'row',
    backgroundColor: colors.card,
    borderTopWidth: 1,
    borderTopColor: colors.line,
    paddingTop: 8,
    paddingHorizontal: 8,
  },
  tab: { flex: 1, alignItems: 'center', gap: 2, paddingVertical: 4 },
  tabIcon: { fontSize: 19, color: colors.muted, lineHeight: 22 },
  tabLabel: { fontSize: 11.5, fontWeight: '700', color: colors.muted },
  tabActive: { color: colors.green },
});

import { useEffect, useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { getApiUrl } from '../config';
import { dateTime } from '../time';
import { Button, Card, SectionTitle } from '../ui';
import { colors, radius } from '../theme';

const CONSENT_POINTS = [
  'Mole shares this phone’s location with the family admin you connect to. It sends an update every 5 minutes while sharing is on.',
  'A visible notice stays at the top of the app while sharing is on. A notice also shows in the phone’s notification bar while background sharing is active.',
  'You can stop sharing at any time. Turning it off deletes the location saved on the server.',
  'You can uninstall the app at any time.',
  'Mole does not read your files, photos, messages or camera. No one can control this phone from another device.',
];

export default function AccountScreen({ me, onSignOut }) {
  const [apiUrl, setApiUrlState] = useState('');
  const [showConsent, setShowConsent] = useState(false);

  useEffect(() => {
    getApiUrl().then(setApiUrlState);
  }, []);

  const user = me?.user;

  return (
    <ScrollView style={styles.scroll} contentContainerStyle={styles.content}>
      <Text style={styles.title}>Account</Text>

      <Card>
        <SectionTitle>Signed in as</SectionTitle>
        <Text style={styles.name}>{user?.name}</Text>
        <Text style={styles.meta}>{user?.email}</Text>
        <Text style={styles.meta}>
          {me?.admin ? `Connected to ${me.admin.name} (${me.admin.email})` : 'Not connected to a family admin yet'}
        </Text>
      </Card>

      <Card>
        <SectionTitle>Your consent</SectionTitle>
        <Text style={styles.meta}>
          You agreed to share location on {user?.consentAcceptedAt ? dateTime(user.consentAcceptedAt) : '—'}.
        </Text>
        <Text style={styles.link} onPress={() => setShowConsent((s) => !s)}>
          {showConsent ? 'Hide what you agreed to' : 'Read what you agreed to'}
        </Text>
        {showConsent && (
          <View style={styles.points}>
            {CONSENT_POINTS.map((p) => (
              <View key={p} style={styles.pointRow}>
                <View style={styles.bullet} />
                <Text style={styles.pointText}>{p}</Text>
              </View>
            ))}
          </View>
        )}
      </Card>

      <Card>
        <SectionTitle>Server</SectionTitle>
        <Text style={styles.mono}>{apiUrl || '—'}</Text>
        <Text style={styles.meta}>Sign out to change the server address.</Text>
      </Card>

      <Card>
        <SectionTitle>Leave Mole</SectionTitle>
        <Text style={styles.meta}>
          Signing out stops location sharing on this phone and removes the login from this phone. You can
          uninstall the app at any time from your phone settings.
        </Text>
        <Button title="Sign out" variant="danger" onPress={onSignOut} style={{ marginTop: 14 }} />
      </Card>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  scroll: { flex: 1 },
  content: { padding: 18, paddingBottom: 32, gap: 14 },
  title: { fontSize: 26, fontWeight: '800', color: colors.ink, letterSpacing: -0.4 },
  name: { fontSize: 19, fontWeight: '700', color: colors.ink, marginTop: 10 },
  meta: { fontSize: 13.5, lineHeight: 20, color: colors.muted, marginTop: 4 },
  link: { fontSize: 14, fontWeight: '700', color: colors.green2, marginTop: 10 },
  points: { marginTop: 12, gap: 10 },
  pointRow: { flexDirection: 'row', gap: 10, alignItems: 'flex-start' },
  bullet: {
    width: 6,
    height: 6,
    borderRadius: 3,
    backgroundColor: colors.green2,
    marginTop: 7,
  },
  pointText: { flex: 1, fontSize: 13.5, lineHeight: 20, color: '#3C4845' },
  mono: {
    fontSize: 13.5,
    color: colors.ink,
    marginTop: 10,
    fontWeight: '600',
    backgroundColor: colors.graySoft,
    borderRadius: radius.sm,
    paddingHorizontal: 10,
    paddingVertical: 8,
    overflow: 'hidden',
  },
});

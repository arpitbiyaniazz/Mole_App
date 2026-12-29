import { useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Button, Card } from '../ui';
import { colors } from '../theme';

const POINTS = [
  {
    n: '1',
    title: 'What this app shares',
    body: 'This phone’s location (latitude, longitude and GPS accuracy) and the time it was read.',
  },
  {
    n: '2',
    title: 'Who sees it',
    body: 'Only the family admin you connect to with your 6-digit code, on their web dashboard.',
  },
  {
    n: '3',
    title: 'You always see that sharing is on',
    body: 'A clear notice stays at the top of this app while sharing is on. You can stop sharing at any time with one tap.',
  },
  {
    n: '4',
    title: 'What this app never does',
    body: 'It does not read your files, photos, messages or camera. No one can control this phone from another device. You can uninstall the app at any time.',
  },
];

export default function ConsentScreen({ onAgree }) {
  const [declined, setDeclined] = useState(false);

  return (
    <SafeAreaView style={styles.safe} edges={['top', 'bottom']}>
      <ScrollView contentContainerStyle={styles.content}>
        <View style={styles.logo}>
          <Text style={styles.logoText}>M</Text>
        </View>

        {declined ? (
          <View style={styles.declined}>
            <Text style={styles.title}>Location is not shared</Text>
            <Text style={styles.lead}>
              You did not agree. Mole will not ask for location permission and will not share this phone’s location.
              You can close the app now. You can also uninstall it at any time.
            </Text>
            <Button title="Show the consent again" variant="ghost" onPress={() => setDeclined(false)} />
          </View>
        ) : (
          <>
            <Text style={styles.title}>Before you start</Text>
            <Text style={styles.lead}>
              Mole shares this phone’s location with your family admin. You stay in control.
            </Text>

            {POINTS.map((p) => (
              <Card key={p.n} style={styles.point}>
                <View style={styles.pointHead}>
                  <View style={styles.num}>
                    <Text style={styles.numText}>{p.n}</Text>
                  </View>
                  <Text style={styles.pointTitle}>{p.title}</Text>
                </View>
                <Text style={styles.pointBody}>{p.body}</Text>
              </Card>
            ))}

            <Text style={styles.fine}>
              By tapping “I agree”, you allow Mole to ask for location permission. The app asks for the
              permission only after you agree. Sharing starts only when you turn it on.
            </Text>

            <Button title="I agree — continue" onPress={onAgree} style={styles.agree} />
            <Button title="I do not agree" variant="ghost" onPress={() => setDeclined(true)} />
          </>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: colors.bg },
  content: { padding: 22, paddingBottom: 36, gap: 12 },
  logo: {
    width: 56,
    height: 56,
    borderRadius: 18,
    backgroundColor: colors.green,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 8,
    marginBottom: 6,
  },
  logoText: { color: colors.white, fontSize: 28, fontWeight: '800' },
  title: { fontSize: 28, fontWeight: '800', color: colors.ink, letterSpacing: -0.5 },
  lead: { fontSize: 16, lineHeight: 23, color: colors.muted, marginBottom: 6 },
  point: { padding: 16, gap: 8 },
  pointHead: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  num: {
    width: 26,
    height: 26,
    borderRadius: 13,
    backgroundColor: colors.greenSoft,
    alignItems: 'center',
    justifyContent: 'center',
  },
  numText: { color: colors.green, fontWeight: '800', fontSize: 13 },
  pointTitle: { fontSize: 16, fontWeight: '700', color: colors.ink, flex: 1 },
  pointBody: { fontSize: 14.5, lineHeight: 21, color: '#3C4845' },
  fine: { fontSize: 13, lineHeight: 19, color: colors.muted, marginTop: 4, marginBottom: 6 },
  agree: { marginBottom: 4 },
  declined: { gap: 16, marginTop: 12 },
});

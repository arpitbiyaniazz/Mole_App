import { useCallback, useEffect, useState } from 'react';
import { Alert, AppState, Linking, ScrollView, StyleSheet, Text, View } from 'react-native';
import { api } from '../api';
import { getPermissionSummary } from '../location';
import { clockTime, formatCountdown, timeAgo } from '../time';
import { Button, Card, Dot, Notice, SectionTitle } from '../ui';
import { colors, radius, shadow } from '../theme';

export default function HomeScreen({
  me,
  sharing,
  lastSentAt,
  onStartSharing,
  onStopSharing,
  onSendNow,
  onRefreshMe,
}) {
  const [busy, setBusy] = useState(false);
  const [codeBusy, setCodeBusy] = useState(false);
  const [message, setMessage] = useState(null);
  const [perms, setPerms] = useState({ foreground: false, background: false });
  const [now, setNow] = useState(Date.now());

  const refreshPerms = useCallback(() => {
    getPermissionSummary().then(setPerms);
  }, []);

  useEffect(() => {
    refreshPerms();
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        refreshPerms();
        onRefreshMe();
      }
    });
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => {
      sub.remove();
      clearInterval(id);
    };
  }, [refreshPerms, onRefreshMe]);

  useEffect(() => {
    refreshPerms();
  }, [sharing, refreshPerms]);

  const admin = me?.admin;
  const pairCode = me?.pairCode;
  const codeExpiresAt = me?.pairCodeExpiresAt;
  const codeLeft = codeExpiresAt ? codeExpiresAt - now : 0;

  async function handleStart() {
    setMessage(null);
    setBusy(true);
    const result = await onStartSharing();
    setBusy(false);
    if (!result.ok) {
      if (result.reason === 'foreground-denied') {
        Alert.alert(
          'Location permission is off',
          'Mole needs location permission to share this phone’s location. You can turn it on in phone settings.',
          [
            { text: 'Not now', style: 'cancel' },
            { text: 'Open settings', onPress: () => Linking.openSettings() },
          ]
        );
      } else if (result.reason === 'server') {
        Alert.alert(
          'Could not reach the server',
          `${result.message || 'Check the server address in Account and your internet connection.'} Sharing stays off.`
        );
      } else {
        Alert.alert('Sharing did not start', 'Please try again.');
      }
      return;
    }
    if (result.first?.error) {
      setMessage({ kind: 'warn', text: result.first.error });
    } else if (!result.background) {
      Alert.alert(
        'Sharing is on while Mole is open',
        'To keep sharing when the app is closed, allow “Always” location for Mole in phone settings.',
        [
          { text: 'OK' },
          { text: 'Open settings', onPress: () => Linking.openSettings() },
        ]
      );
    } else {
      setMessage({ kind: 'ok', text: 'Location sharing is on. This phone sends its location every 5 minutes.' });
    }
  }

  async function handleStop() {
    setMessage(null);
    setBusy(true);
    const result = await onStopSharing();
    setBusy(false);
    if (result?.serverWarning) {
      Alert.alert('Sharing stopped', result.serverWarning);
    } else {
      setMessage({ kind: 'info', text: 'Sharing is off. This phone is not sending its location.' });
    }
  }

  async function handleSendNow() {
    setMessage(null);
    setBusy(true);
    const result = await onSendNow();
    setBusy(false);
    if (result?.error) setMessage({ kind: 'warn', text: result.error });
    else if (result?.authExpired) setMessage({ kind: 'error', text: 'Your session expired. Sign in again.' });
    else if (result?.sharingStoppedByServer) {
      setMessage({ kind: 'error', text: 'Sharing was turned off on the server. Turn it on again to continue.' });
    } else if (result?.ok) setMessage({ kind: 'ok', text: 'Location sent now.' });
  }

  async function handleNewCode() {
    setCodeBusy(true);
    setMessage(null);
    try {
      await api.newPairCode();
      await onRefreshMe();
    } catch (err) {
      setMessage({ kind: 'error', text: err.message });
    } finally {
      setCodeBusy(false);
    }
  }

  return (
    <ScrollView style={styles.scroll} contentContainerStyle={styles.content}>
      <View>
        <Text style={styles.hi}>Hi, {me?.user?.name || 'there'}</Text>
        <Text style={styles.sub}>Your family location app</Text>
      </View>

      {message && <Notice kind={message.kind}>{message.text}</Notice>}

      {/* ---------- connection / pair code ---------- */}
      {admin ? (
        <Card tone="ok">
          <View style={styles.statusRow}>
            <Dot color={colors.green2} />
            <Text style={styles.cardTitle}>Connected to {admin.name}</Text>
          </View>
          <Text style={styles.body}>
            Only {admin.name} ({admin.email}) can see this phone’s location, on the Mole web dashboard.
          </Text>
        </Card>
      ) : (
        <Card tone="warn">
          <Text style={styles.cardTitle}>Connect to your family admin</Text>
          <Text style={styles.body}>
            Ask your family admin to open the Mole web dashboard and enter this code. The code works one time
            and expires after 15 minutes.
          </Text>

          {pairCode && codeLeft > 0 ? (
            <>
              <View style={styles.codeBox}>
                <Text style={styles.code}>{pairCode}</Text>
              </View>
              <Text style={styles.codeHint}>Code expires in {formatCountdown(codeLeft)}</Text>
            </>
          ) : (
            <Text style={styles.codeHint}>Your code has expired. Tap “New code” to get a new one.</Text>
          )}

          <Button
            title={pairCode && codeLeft > 0 ? 'New code' : 'Get a new code'}
            variant="ghost"
            onPress={handleNewCode}
            busy={codeBusy}
            style={{ marginTop: 12 }}
          />
        </Card>
      )}

      {/* ---------- sharing switch ---------- */}
      <Card>
        <SectionTitle
          right={
            <View style={styles.statusRow}>
              <Dot color={sharing ? '#2A9D6F' : colors.gray} />
              <Text style={[styles.statusText, { color: sharing ? colors.green2 : colors.muted }]}>
                {sharing ? 'Sharing is ON' : 'Sharing is OFF'}
              </Text>
            </View>
          }
        >
          Location sharing
        </SectionTitle>

        <Text style={styles.body}>
          {sharing
            ? `Every 5 minutes, this phone sends its location to ${admin ? admin.name : 'your family admin'}. A green notice stays at the top of this app while sharing is on. You can stop sharing at any time.`
            : 'Your location is not sent. When you turn sharing on, this phone sends its location every 5 minutes to your family admin.'}
        </Text>

        {sharing && (
          <Text style={styles.lastSent}>
            Last sent: {lastSentAt ? `${timeAgo(lastSentAt)} (${clockTime(lastSentAt)})` : 'sending the first update…'}
          </Text>
        )}

        {sharing ? (
          <View style={styles.actions}>
            <Button title="Stop sharing" variant="danger" onPress={handleStop} busy={busy} />
            <Button title="Send location now" variant="ghost" onPress={handleSendNow} disabled={busy} />
          </View>
        ) : (
          <View style={styles.actions}>
            <Button title="Start sharing" onPress={handleStart} busy={busy} />
          </View>
        )}

        {sharing && (
          <View style={styles.permBox}>
            <Text style={styles.permText}>
              {perms.background
                ? 'Background location is allowed. Sharing continues while the app is closed, with a visible notice in the phone’s notification bar.'
                : 'Background location is not allowed. Sharing works only while Mole is open. To share when the app is closed, allow “Always” in phone settings.'}
            </Text>
            {!perms.background && (
              <Text style={styles.link} onPress={() => Linking.openSettings()}>
                Open phone settings
              </Text>
            )}
          </View>
        )}
      </Card>

      <Text style={styles.footnote}>
        Turning sharing off stops the 5-minute updates and deletes the location saved on the server. Uninstalling
        the app stops all sharing. Mole does not read your files, photos, messages or camera.
      </Text>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  scroll: { flex: 1 },
  content: { padding: 18, paddingBottom: 32, gap: 14 },
  hi: { fontSize: 26, fontWeight: '800', color: colors.ink, letterSpacing: -0.4 },
  sub: { fontSize: 14, color: colors.muted, marginTop: 2 },
  cardTitle: { fontSize: 17, fontWeight: '700', color: colors.ink, flexShrink: 1 },
  body: { fontSize: 14.5, lineHeight: 21, color: '#3C4845', marginTop: 8 },
  statusRow: { flexDirection: 'row', alignItems: 'center', gap: 7 },
  statusText: { fontSize: 13, fontWeight: '700' },
  codeBox: {
    marginTop: 14,
    backgroundColor: colors.card,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: '#EFD7AE',
    paddingVertical: 14,
    alignItems: 'center',
    ...shadow,
  },
  code: {
    fontSize: 40,
    fontWeight: '800',
    letterSpacing: 10,
    color: colors.ink,
    fontVariant: ['tabular-nums'],
  },
  codeHint: { fontSize: 13, color: colors.muted, marginTop: 8 },
  lastSent: { fontSize: 13, color: colors.muted, marginTop: 8, fontWeight: '600' },
  actions: { gap: 10, marginTop: 14 },
  permBox: {
    marginTop: 14,
    borderTopWidth: 1,
    borderTopColor: colors.line,
    paddingTop: 12,
    gap: 6,
  },
  permText: { fontSize: 12.5, lineHeight: 18, color: colors.muted },
  link: { fontSize: 13, fontWeight: '700', color: colors.green2 },
  footnote: { fontSize: 12, lineHeight: 18, color: colors.muted, paddingHorizontal: 4 },
});

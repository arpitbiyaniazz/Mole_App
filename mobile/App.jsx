import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Alert, AppState, Pressable, StyleSheet, Text, View } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';

import './src/location';
import { api } from './src/api';
import { KEYS, getItem, setItem, removeItem, getJson } from './src/storage';
import {
  SEND_INTERVAL_MS,
  sendCurrentLocation,
  startSharing,
  stopSharing,
  stopLocationTask,
} from './src/location';
import ConsentScreen from './src/screens/ConsentScreen';
import AuthScreen from './src/screens/AuthScreen';
import MainScreen from './src/screens/MainScreen';
import { colors } from './src/theme';

export default function App() {
  const [booted, setBooted] = useState(false);
  const [consent, setConsent] = useState(false);
  const [session, setSession] = useState(null); // { token, user }
  const [me, setMe] = useState(null);
  const [sharing, setSharing] = useState(false);
  const [lastSentAt, setLastSentAt] = useState(null);
  const appState = useRef(AppState.currentState);

  const syncStored = useCallback(async () => {
    const raw = await getItem(KEYS.lastSent);
    const n = Number(raw || 0);
    setLastSentAt(n || null);
    setSharing((await getItem(KEYS.sharing)) === '1');
  }, []);

  const clearSession = useCallback(async () => {
    await Promise.all([removeItem(KEYS.token), removeItem(KEYS.user)]);
    setSession(null);
    setMe(null);
    setSharing(false);
    setLastSentAt(null);
  }, []);

  const refreshMe = useCallback(async () => {
    if (!(await getItem(KEYS.token))) return null;
    try {
      const data = await api.me();
      setMe(data);
      const localSharing = (await getItem(KEYS.sharing)) === '1';
      if (!localSharing && data.user.sharingEnabled) {
        // Sharing was stopped on this phone but the server still had it on (for example, offline earlier).
        // Turn it off on the server too and delete the stored location.
        try {
          await api.setSharing(false);
        } catch {
          // try again on the next refresh
        }
      } else if (localSharing && !data.user.sharingEnabled) {
        // Server says sharing is off. Stop the phone task to match.
        await setItem(KEYS.sharing, '0');
        await Promise.all([removeItem(KEYS.lastSent), removeItem(KEYS.lastLocation), stopLocationTask()]);
        setSharing(false);
        setLastSentAt(null);
      }
      return data;
    } catch (err) {
      if (err.status === 401) await clearSession();
      return null;
    }
  }, [clearSession]);

  // Boot: load consent, saved login, and stored sharing state.
  useEffect(() => {
    (async () => {
      const accepted = (await getItem(KEYS.consent)) === '1';
      setConsent(accepted);
      const token = await getItem(KEYS.token);
      const user = await getJson(KEYS.user);
      await syncStored();
      if (token && user) setSession({ token, user });
      setBooted(true);
    })();
  }, [syncStored]);

  // After sign in: load account info and keep it fresh.
  useEffect(() => {
    if (!session) return undefined;
    refreshMe();
    syncStored();
    const id = setInterval(refreshMe, 15_000);
    return () => clearInterval(id);
  }, [session, refreshMe, syncStored]);

  // While sharing: foreground update check every 30 s. Sends only when 5 minutes passed since the last send.
  useEffect(() => {
    if (!session || !sharing) return undefined;
    let stopped = false;
    const check = async () => {
      const raw = await getItem(KEYS.lastSent);
      const last = Number(raw || 0);
      if (!last || Date.now() - last >= SEND_INTERVAL_MS - 5_000) {
        const result = await sendCurrentLocation();
        if (stopped) return;
        if (result?.ok) setLastSentAt(result.at);
        await syncStored();
        if (result?.sharingStoppedByServer || result?.authExpired) refreshMe();
      }
    };
    const id = setInterval(check, 30_000);
    const sub = AppState.addEventListener('change', (next) => {
      if (appState.current.match(/inactive|background/) && next === 'active') {
        check();
        refreshMe();
      }
      appState.current = next;
    });
    return () => {
      stopped = true;
      clearInterval(id);
      sub.remove();
    };
  }, [session, sharing, refreshMe, syncStored]);

  const consentHandler = useCallback(async () => {
    await setItem(KEYS.consent, '1');
    setConsent(true);
  }, []);

  const authHandler = useCallback(async (user, token) => {
    await Promise.all([setItem(KEYS.token, token), setItem(KEYS.user, JSON.stringify(user))]);
    setSession({ token, user });
  }, []);

  // The user starts sharing. Location permission is requested here, after consent.
  const handleStartSharing = useCallback(async () => {
    const result = await startSharing();
    if (result.ok) {
      setSharing(true);
      await syncStored();
      refreshMe();
    }
    return result;
  }, [refreshMe, syncStored]);

  const handleStopSharing = useCallback(async () => {
    const result = await stopSharing();
    setSharing(false);
    setLastSentAt(null);
    refreshMe();
    return result;
  }, [refreshMe]);

  const handleSendNow = useCallback(async () => {
    const result = await sendCurrentLocation({ force: true });
    if (result?.ok) setLastSentAt(result.at);
    await syncStored();
    return result;
  }, [syncStored]);

  const handleSignOut = useCallback(() => {
    Alert.alert('Sign out of Mole?', 'Signing out stops location sharing on this phone and removes the login.', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Sign out',
        style: 'destructive',
        onPress: async () => {
          await stopSharing();
          await clearSession();
        },
      },
    ]);
  }, [clearSession]);

  // Tapping the persistent notice offers to stop sharing.
  const confirmStopFromBanner = useCallback(() => {
    Alert.alert(
      'Stop sharing?',
      'Your family admin will no longer see this phone’s location. The location saved on the server is deleted.',
      [
        { text: 'Keep sharing', style: 'cancel' },
        { text: 'Stop sharing', style: 'destructive', onPress: handleStopSharing },
      ]
    );
  }, [handleStopSharing]);

  if (!booted) {
    return (
      <SafeAreaProvider>
        <View style={styles.boot}>
          <StatusBar style="dark" />
          <ActivityIndicator color={colors.green} size="large" />
        </View>
      </SafeAreaProvider>
    );
  }

  let content;
  if (!consent) {
    content = (
      <SafeAreaView style={styles.flex} edges={['top', 'bottom']}>
        <StatusBar style="dark" />
        <ConsentScreen onAgree={consentHandler} />
      </SafeAreaView>
    );
  } else if (!session) {
    content = (
      <>
        <StatusBar style="dark" />
        <AuthScreen onAuth={authHandler} />
      </>
    );
  } else {
    const adminLabel = me?.admin?.name ? `${me.admin.name} (your family admin)` : 'Your family admin';
    content = (
      <View style={styles.flex}>
        <StatusBar style={sharing ? 'light' : 'dark'} />
        <SafeAreaView edges={['top']} style={{ backgroundColor: sharing ? colors.green : colors.bg }}>
          {sharing && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Location sharing is on. Tap to stop sharing."
              onPress={confirmStopFromBanner}
              style={styles.banner}
            >
              <View style={styles.bannerDot} />
              <View style={styles.bannerTextWrap}>
                <Text style={styles.bannerTitle}>Location sharing is ON</Text>
                <Text style={styles.bannerSub} numberOfLines={2}>
                  {adminLabel} can see this phone. Tap to stop.
                </Text>
              </View>
            </Pressable>
          )}
        </SafeAreaView>
        <MainScreen
          me={me}
          sharing={sharing}
          lastSentAt={lastSentAt}
          onStartSharing={handleStartSharing}
          onStopSharing={handleStopSharing}
          onSendNow={handleSendNow}
          onRefreshMe={refreshMe}
          onSignOut={handleSignOut}
        />
      </View>
    );
  }

  return <SafeAreaProvider style={styles.flex}>{content}</SafeAreaProvider>;
}

const styles = StyleSheet.create({
  flex: { flex: 1, backgroundColor: colors.bg },
  boot: { flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.bg },
  banner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    backgroundColor: colors.green,
    paddingHorizontal: 18,
    paddingVertical: 10,
  },
  bannerDot: {
    width: 10,
    height: 10,
    borderRadius: 5,
    backgroundColor: '#5FE0A6',
  },
  bannerTextWrap: { flex: 1 },
  bannerTitle: { color: colors.white, fontWeight: '800', fontSize: 14 },
  bannerSub: { color: '#CFE5E1', fontSize: 12, marginTop: 1 },
});

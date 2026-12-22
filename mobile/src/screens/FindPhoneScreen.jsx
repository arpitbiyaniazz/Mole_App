import { useCallback, useEffect, useRef, useState } from 'react';
import { Linking, ScrollView, StyleSheet, Text, Vibration, View } from 'react-native';
import MapView, { Marker } from 'react-native-maps';
import { setAudioModeAsync, useAudioPlayer } from 'expo-audio';
import { readOwnLocation } from '../location';
import { clockTime, timeAgo } from '../time';
import { Button, Card, Notice } from '../ui';
import { colors, radius } from '../theme';

const INDIA = { latitude: 20.5937, longitude: 78.9629, latitudeDelta: 20, longitudeDelta: 20 };
const RING_MS = 30_000;

export default function FindPhoneScreen() {
  const [own, setOwn] = useState(null);
  const [message, setMessage] = useState(null);
  const [someBusy, setSomeBusy] = useState(false);
  const [ringing, setRinging] = useState(false);
  const mapRef = useRef(null);
  const ringTimer = useRef(null);

  const player = useAudioPlayer(require('../../assets/ring.wav'));

  const stopRing = useCallback(() => {
    try {
      player.pause();
      player.seekTo(0);
    } catch {
      // ignore
    }
    Vibration.cancel();
    setRinging(false);
    if (ringTimer.current) {
      clearTimeout(ringTimer.current);
      ringTimer.current = null;
    }
  }, [player]);

  useEffect(() => {
    setAudioModeAsync({ playsInSilentMode: true }).catch(() => {});
    return () => {
      stopRing();
    };
  }, [stopRing]);

  const updateOwn = useCallback(async () => {
    setSomeBusy(true);
    setMessage(null);
    const result = await readOwnLocation();
    setSomeBusy(false);
    if (!result.ok) {
      if (result.reason === 'denied') {
        setMessage({
          kind: 'warn',
          text: 'Location permission is off. Allow location for Mole to see this phone on the map.',
          action: 'Open settings',
        });
      } else {
        setMessage({ kind: 'warn', text: 'Could not read this phone’s location. Check that location services are on.' });
      }
      return;
    }
    setOwn(result);
    mapRef.current?.animateToRegion(
      { latitude: result.latitude, longitude: result.longitude, latitudeDelta: 0.008, longitudeDelta: 0.008 },
      600
    );
  }, []);

  useEffect(() => {
    updateOwn();
  }, [updateOwn]);

  function startRing() {
    try {
      player.loop = true;
      player.seekTo(0);
      player.play();
    } catch {
      // sound failed; vibration still runs
    }
    Vibration.vibrate([1000, 700], true);
    setRinging(true);
    ringTimer.current = setTimeout(stopRing, RING_MS);
  }

  return (
    <ScrollView style={styles.scroll} contentContainerStyle={styles.content}>
      <View>
        <Text style={styles.title}>Find my phone</Text>
        <Text style={styles.lead}>Use these buttons when this phone is lost nearby.</Text>
      </View>

      {message && (
        <Notice kind={message.kind}>
          {message.text}
          {message.action ? `  Tap “${message.action}” to fix it.` : ''}
        </Notice>
      )}
      {message?.action && (
        <Text style={styles.link} onPress={() => Linking.openSettings()}>
          {message.action}
        </Text>
      )}

      <Card style={styles.ringCard}>
        <Text style={styles.cardTitle}>{ringing ? 'Ringing and vibrating…' : 'Ring my phone'}</Text>
        <Text style={styles.body}>
          Plays a loud sound and vibrates for up to 30 seconds. It stops when you tap “Stop”.
        </Text>
        {ringing ? (
          <Button title="Stop ringing" variant="danger" onPress={stopRing} style={{ marginTop: 12 }} />
        ) : (
          <Button title="Ring my phone" onPress={startRing} style={{ marginTop: 12 }} />
        )}
      </Card>

      <Card style={styles.mapCard}>
        <View style={styles.mapHead}>
          <Text style={styles.cardTitle}>This phone’s location</Text>
          <Text style={styles.link} onPress={updateOwn}>
            {someBusy ? 'Updating…' : 'Update'}
          </Text>
        </View>

        <View style={styles.mapBox}>
          <MapView
            ref={mapRef}
            style={StyleSheet.absoluteFill}
            initialRegion={own ? { ...own, latitudeDelta: 0.008, longitudeDelta: 0.008 } : INDIA}
            showsUserLocation={false}
            toolbarEnabled={false}
          >
            {own && (
              <Marker
                coordinate={{ latitude: own.latitude, longitude: own.longitude }}
                title="This phone"
                description={own.accuracy ? `Accuracy about ${Math.round(own.accuracy)} m` : undefined}
                pinColor={colors.green2}
              />
            )}
          </MapView>
        </View>

        {own ? (
          <View style={styles.coordsBox}>
            <Text style={styles.coords}>
              {own.latitude.toFixed(5)}, {own.longitude.toFixed(5)}
            </Text>
            <Text style={styles.meta}>
              Accuracy about {own.accuracy ? Math.round(own.accuracy) : '?'} m · read {timeAgo(own.at)} ({clockTime(own.at)})
            </Text>
          </View>
        ) : (
          <Text style={styles.meta}>No location yet. Tap “Update” to read this phone’s location.</Text>
        )}
      </Card>

      <Text style={styles.footnote}>
        Find my phone works only on this phone. No one can ring this phone or control it from another phone or
        from the dashboard. This location is shown only on this screen and is not sent anywhere unless location
        sharing is on.
      </Text>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  scroll: { flex: 1 },
  content: { padding: 18, paddingBottom: 32, gap: 14 },
  title: { fontSize: 26, fontWeight: '800', color: colors.ink, letterSpacing: -0.4 },
  lead: { fontSize: 14, color: colors.muted, marginTop: 2 },
  cardTitle: { fontSize: 17, fontWeight: '700', color: colors.ink },
  body: { fontSize: 14, lineHeight: 20, color: '#3C4845', marginTop: 6 },
  link: { fontSize: 14, fontWeight: '700', color: colors.green2 },
  ringCard: { padding: 18 },
  mapCard: { padding: 0, overflow: 'hidden' },
  mapHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 18,
    paddingTop: 16,
    paddingBottom: 12,
  },
  mapBox: {
    height: 260,
    backgroundColor: colors.graySoft,
  },
  coordsBox: { padding: 16, gap: 4 },
  coords: { fontSize: 16, fontWeight: '700', color: colors.ink, fontVariant: ['tabular-nums'] },
  meta: { fontSize: 12.5, color: colors.muted, lineHeight: 18 },
  footnote: { fontSize: 12, lineHeight: 18, color: colors.muted, paddingHorizontal: 4 },
});

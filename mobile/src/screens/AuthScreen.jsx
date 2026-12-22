import { useEffect, useState } from 'react';
import { KeyboardAvoidingView, Platform, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { api } from '../api';
import { defaultApiUrl, getApiUrl, setApiUrl } from '../config';
import { Button, Notice } from '../ui';
import { colors, radius } from '../theme';

export default function AuthScreen({ onAuth }) {
  const [mode, setMode] = useState('signup');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [apiUrl, setApiUrlInput] = useState(defaultApiUrl());
  const [showServer, setShowServer] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    getApiUrl().then((u) => setApiUrlInput(u));
  }, []);

  async function submit() {
    setError('');
    const cleanName = name.trim();
    const cleanEmail = email.trim().toLowerCase();
    if (mode === 'signup' && cleanName.length < 2) {
      setError('Enter your name.');
      return;
    }
    if (!cleanEmail.includes('@')) {
      setError('Enter a valid email address.');
      return;
    }
    if (password.length < 8) {
      setError('Use a password with at least 8 characters.');
      return;
    }
    const url = apiUrl.trim();
    if (!/^https?:\/\//i.test(url)) {
      setError('The server address must start with http:// or https://');
      return;
    }

    setBusy(true);
    try {
      const cleanUrl = await setApiUrl(url);
      const res =
        mode === 'signup'
          ? await api.register(
              { name: cleanName, email: cleanEmail, password, role: 'member', consentAccepted: true },
              cleanUrl
            )
          : await api.login({ email: cleanEmail, password }, cleanUrl);

      if (res.user.role !== 'member') {
        setError('This is an admin account. Use the web dashboard to sign in as the family admin.');
        return;
      }
      onAuth(res.user, res.token);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <SafeAreaView style={styles.safe} edges={['top', 'bottom']}>
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={{ flex: 1 }}>
        <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
          <View style={styles.logo}>
            <Text style={styles.logoText}>M</Text>
          </View>
          <Text style={styles.title}>{mode === 'signup' ? 'Create your account' : 'Welcome back'}</Text>
          <Text style={styles.lead}>
            You agreed to share location with your family admin. Sign up to get your 6-digit code.
          </Text>

          <View style={styles.tabs}>
            <Text
              onPress={() => { setMode('signup'); setError(''); }}
              style={[styles.tab, mode === 'signup' && styles.tabActive]}
            >
              Sign up
            </Text>
            <Text
              onPress={() => { setMode('login'); setError(''); }}
              style={[styles.tab, mode === 'login' && styles.tabActive]}
            >
              Sign in
            </Text>
          </View>

          {mode === 'signup' && (
            <View style={styles.field}>
              <Text style={styles.label}>Your name</Text>
              <TextInput
                style={styles.input}
                value={name}
                onChangeText={setName}
                placeholder="Maya"
                autoComplete="name"
                placeholderTextColor="#9AA5A1"
              />
            </View>
          )}

          <View style={styles.field}>
            <Text style={styles.label}>Email</Text>
            <TextInput
              style={styles.input}
              value={email}
              onChangeText={setEmail}
              placeholder="you@example.com"
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="email-address"
              autoComplete="email"
              placeholderTextColor="#9AA5A1"
            />
          </View>

          <View style={styles.field}>
            <Text style={styles.label}>Password</Text>
            <TextInput
              style={styles.input}
              value={password}
              onChangeText={setPassword}
              placeholder="At least 8 characters"
              secureTextEntry
              autoCapitalize="none"
              autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
              placeholderTextColor="#9AA5A1"
            />
          </View>

          {error ? <Notice kind="error">{error}</Notice> : null}

          <Button
            title={mode === 'signup' ? 'Create account' : 'Sign in'}
            onPress={submit}
            busy={busy}
            style={{ marginTop: 6 }}
          />

          <Text style={styles.serverToggle} onPress={() => setShowServer((s) => !s)}>
            {showServer ? 'Hide server address' : 'Server address (for setup)'}
          </Text>
          {showServer && (
            <View style={styles.field}>
              <Text style={styles.label}>Server address</Text>
              <TextInput
                style={styles.input}
                value={apiUrl}
                onChangeText={setApiUrlInput}
                placeholder="http://192.168.1.20:4000"
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="url"
                placeholderTextColor="#9AA5A1"
              />
              <Text style={styles.hint}>
                Use the address of the computer that runs the Mole backend. On a phone, “localhost” means the phone itself.
              </Text>
            </View>
          )}

          <Text style={styles.fine}>
            Mole never reads your files, photos, messages or camera. You can stop sharing or uninstall at any time.
          </Text>
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: colors.bg },
  content: { padding: 22, paddingBottom: 36, gap: 12 },
  logo: {
    width: 52,
    height: 52,
    borderRadius: 16,
    backgroundColor: colors.green,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 8,
  },
  logoText: { color: colors.white, fontSize: 26, fontWeight: '800' },
  title: { fontSize: 26, fontWeight: '800', color: colors.ink, letterSpacing: -0.4, marginTop: 6 },
  lead: { fontSize: 15, lineHeight: 21, color: colors.muted, marginBottom: 4 },
  tabs: {
    flexDirection: 'row',
    backgroundColor: colors.graySoft,
    borderRadius: radius.md,
    padding: 4,
    marginBottom: 4,
  },
  tab: {
    flex: 1,
    textAlign: 'center',
    paddingVertical: 10,
    borderRadius: radius.sm,
    fontWeight: '700',
    color: colors.muted,
    overflow: 'hidden',
  },
  tabActive: { backgroundColor: colors.card, color: colors.ink },
  field: { gap: 6 },
  label: { fontSize: 13, fontWeight: '700', color: '#3B4744' },
  input: {
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.line,
    borderRadius: radius.sm,
    paddingHorizontal: 14,
    paddingVertical: 12,
    fontSize: 16,
    color: colors.ink,
  },
  hint: { fontSize: 12, color: colors.muted, lineHeight: 17 },
  serverToggle: {
    textAlign: 'center',
    color: colors.green2,
    fontWeight: '600',
    fontSize: 13,
    paddingVertical: 8,
  },
  fine: { fontSize: 12, lineHeight: 18, color: colors.muted, textAlign: 'center', marginTop: 4 },
});

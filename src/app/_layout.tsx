import { BarlowCondensed_600SemiBold, BarlowCondensed_700Bold } from '@expo-google-fonts/barlow-condensed';
import { Inter_400Regular, Inter_500Medium, Inter_600SemiBold } from '@expo-google-fonts/inter';
import { useFonts } from 'expo-font';
import { DarkTheme, Stack, ThemeProvider } from 'expo-router';
import * as SplashScreen from 'expo-splash-screen';
import { SQLiteProvider } from 'expo-sqlite';
import { StatusBar } from 'expo-status-bar';
import { useEffect } from 'react';

import { migrate } from '@/store/db';
import { StoreProvider } from '@/store/store';
import { JobBanner } from '@/ui/job-banner';
import { SaveProblemBanner } from '@/ui/save-problem';
import { C } from '@/ui/theme';
import { CoverViewerProvider } from '@/ui/cover-viewer';

SplashScreen.preventAutoHideAsync();

const theme = { ...DarkTheme, colors: { ...DarkTheme.colors, background: C.bg, card: C.bg, text: C.text, border: C.border, primary: C.text } };

export default function RootLayout() {
  const [loaded] = useFonts({ BarlowCondensed_600SemiBold, BarlowCondensed_700Bold, Inter_400Regular, Inter_500Medium, Inter_600SemiBold });

  useEffect(() => {
    if (loaded) SplashScreen.hideAsync();
  }, [loaded]);

  if (!loaded) return null;
  return (
    <ThemeProvider value={theme}>
      <SQLiteProvider databaseName="darkhold.db" onInit={migrate}>
        <StoreProvider>
          <CoverViewerProvider>
            <StatusBar style="light" />
            <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: C.bg } }}>
              <Stack.Screen name="(tabs)" />
              <Stack.Screen name="collection/[id]" />
              <Stack.Screen name="add" options={{ presentation: 'transparentModal', animation: 'fade' }} />
              <Stack.Screen name="new" options={{ presentation: 'modal' }} />
              <Stack.Screen name="add-issues" options={{ presentation: 'modal' }} />
              <Stack.Screen name="link" options={{ presentation: 'modal' }} />
              <Stack.Screen name="login" />
              <Stack.Screen name="settings" />
              <Stack.Screen name="issue/[id]" />
              <Stack.Screen name="mark/[id]" options={{ presentation: 'modal' }} />
              <Stack.Screen name="covers" options={{ presentation: 'modal' }} />
              <Stack.Screen name="series/[id]" />
              <Stack.Screen name="heading" options={{ presentation: 'modal' }} />
              <Stack.Screen name="part-of" options={{ presentation: 'modal' }} />
              <Stack.Screen name="connect" options={{ presentation: 'modal' }} />
              <Stack.Screen name="merge-series" options={{ presentation: 'modal' }} />
              <Stack.Screen name="review" />
              <Stack.Screen name="character/[name]" />
              <Stack.Screen name="person/[name]" />
              <Stack.Screen name="people" />
              <Stack.Screen name="radar" />
              <Stack.Screen name="new-issues" />
              <Stack.Screen name="library-check" />
              <Stack.Screen name="add-work" options={{ presentation: 'modal' }} />
              <Stack.Screen name="add-chapters" options={{ presentation: 'modal' }} />
              <Stack.Screen name="update-page" options={{ presentation: 'modal' }} />
              <Stack.Screen name="page-note" options={{ presentation: 'modal' }} />
              <Stack.Screen name="book-copy" options={{ presentation: 'modal' }} />
              <Stack.Screen name="wiki-cover" options={{ presentation: 'modal' }} />
            </Stack>
            <JobBanner />
            <SaveProblemBanner />
          </CoverViewerProvider>
        </StoreProvider>
      </SQLiteProvider>
    </ThemeProvider>
  );
}

import type { App } from './store.ts';

export const JEEP_OBD2: App = {
  slug: 'jeep-obd2',
  name: 'Jeep OBD2',
  repoUrl: 'git@github.com:iam-oov/jeep-obd2.git',
  branch: 'main',
  appDir: '',
  allowedPaths: ['lib/', 'test/', 'assets/'],
  protectedPaths: ['lib/core/', 'test/core/', 'lib/main.dart'],
  prepareCmd: 'flutter pub get',
  testCmd: 'flutter analyze --no-pub --no-fatal-infos && flutter test --no-pub',
  buildCmd: 'flutter build apk --release --target-platform android-arm64',
  apkPath: 'build/app/outputs/flutter-apk/app-release.apk',
};

export const TALK_BUDDY: App = {
  slug: 'talkbuddy',
  name: 'TalkBuddy',
  repoUrl: 'git@github.com:iam-oov/talkbuddy.git',
  branch: 'main',
  appDir: 'app',
  allowedPaths: ['app/lib/', 'app/test/', 'app/assets/'],
  protectedPaths: ['app/lib/core/', 'app/test/core/', 'app/lib/main.dart'],
  prepareCmd: 'flutter pub get',
  testCmd: 'flutter analyze --no-pub --no-fatal-infos && flutter test --no-pub',
  buildCmd:
    'flutter build apk --release --target-platform android-arm64 --dart-define=BACKEND_WS=wss://talkbuddy.valdoh.com/session',
  apkPath: 'app/build/app/outputs/flutter-apk/app-release.apk',
};

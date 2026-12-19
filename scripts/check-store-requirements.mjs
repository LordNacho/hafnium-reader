// Monthly check that the app still meets the App Store's and Google Play's build requirements, which both stores raise
// about once a year (Apple each spring: the Xcode/SDK uploads must be built with; Google each 31 August: the Android API
// level new releases must target). Reads the stores' own requirement pages, compares them with what this app builds
// with, and writes a Markdown report. Exit code 0 when everything is met, 1 when something needs doing, 2 when a page
// could not be read or understood (so the check itself needs a look).
//
// Usage: node scripts/check-store-requirements.mjs [report.md]
// What the app builds with:
// - Android target API: from react-native's version catalogue for the version in package-lock.json, unless app.json
//   sets android.targetSdkVersion through expo-build-properties.
// - Xcode: .github/store-requirements.json ("xcode"), raised by hand when an Expo upgrade moves the EAS build image on.
import fs from 'node:fs';

// hl=en and Accept-Language: without them Google redirects to a random machine-translated copy of the page.
const GOOGLE_URL = 'https://developer.android.com/google/play/requirements/target-sdk?hl=en';
const APPLE_URL = 'https://developer.apple.com/news/upcoming-requirements/';
const UA = { 'User-Agent': 'store-requirements-check (GitHub Actions)', 'Accept-Language': 'en' };

const text = (html) =>
  html
    .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ');

async function get(url) {
  const res = await fetch(url, { headers: UA });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.text();
}

function ourAndroidTarget(rnVersion, catalogue) {
  const app = JSON.parse(fs.readFileSync('app.json', 'utf8')).expo ?? {};
  for (const p of app.plugins ?? []) {
    if (Array.isArray(p) && p[0] === 'expo-build-properties' && p[1]?.android?.targetSdkVersion) {
      return { level: Number(p[1].android.targetSdkVersion), from: 'expo-build-properties in app.json' };
    }
  }
  const m = catalogue.match(/^targetSdk\s*=\s*"(\d+)"/m);
  if (!m) throw new Error('targetSdk not found in react-native/gradle/libs.versions.toml');
  return { level: Number(m[1]), from: `react-native ${rnVersion}` };
}

const lines = [];
let status = 0;
const flag = (s) => (status = Math.max(status, s));

try {
  const lock = JSON.parse(fs.readFileSync('package-lock.json', 'utf8'));
  const rn = lock.packages['node_modules/react-native'].version;
  const expo = lock.packages['node_modules/expo'].version;
  const baseline = JSON.parse(fs.readFileSync('.github/store-requirements.json', 'utf8'));
  const [catalogue, googleHtml, appleHtml, expoLatest] = await Promise.all([
    get(`https://cdn.jsdelivr.net/npm/react-native@${rn}/gradle/libs.versions.toml`),
    get(GOOGLE_URL),
    get(APPLE_URL),
    get('https://registry.npmjs.org/expo/latest').then((j) => JSON.parse(j).version),
  ]);

  // Google: every "New apps and app updates must target Android N (API level L)" sentence, current or announced.
  const target = ourAndroidTarget(rn, catalogue);
  const google = [...text(googleHtml).matchAll(/([^.:]{0,60}):?\s*New apps and app updates must target Android ([\d.]+) \(API level (\d+)\)/g)].map(
    (m) => ({ when: m[1].trim(), android: m[2], level: Number(m[3]) }),
  );
  if (!google.length) {
    lines.push(`- ❓ **Google Play:** couldn't find the target API sentence on [the requirements page](${GOOGLE_URL}); the page may have changed. Check it by hand.`);
    flag(2);
  } else {
    const top = google.reduce((a, b) => (b.level > a.level ? b : a));
    if (top.level > target.level) {
      lines.push(`- ⚠️ **Google Play:** ${top.when ? `${top.when}, n` : 'N'}ew apps and updates must target Android ${top.android} (API level ${top.level}). This app targets API ${target.level} (${target.from}). Upgrade Expo to an SDK that targets API ${top.level}. [Requirements](${GOOGLE_URL})`);
      flag(1);
    } else {
      lines.push(`- ✅ **Google Play:** requirement is API ${top.level} (${top.when || 'now'}); this app targets API ${target.level} (${target.from}).`);
    }
  }

  // Apple: every "must be built with Xcode N" requirement on the page, with the date heading before it.
  const apple = [...text(appleHtml).matchAll(/((?:Since|Starting|Beginning)[^.]{0,40}?\d{4})?\s*(?:Apps|iOS and iPadOS apps)[^.]{0,80}?must be built with Xcode (\d+)/g)].map(
    (m) => ({ when: (m[1] ?? '').trim(), xcode: Number(m[2]) }),
  );
  if (!apple.length) {
    lines.push(`- ❓ **App Store:** couldn't find an Xcode requirement on [Upcoming requirements](${APPLE_URL}); the page may have changed. Check it by hand.`);
    flag(2);
  } else {
    const top = apple.reduce((a, b) => (b.xcode > a.xcode ? b : a));
    if (top.xcode > baseline.xcode) {
      lines.push(`- ⚠️ **App Store:** ${top.when ? `${top.when}, u` : 'U'}ploads must be built with Xcode ${top.xcode}. This app builds with Xcode ${baseline.xcode}. Upgrade Expo to an SDK whose EAS image uses Xcode ${top.xcode}, then set "xcode" in .github/store-requirements.json. [Upcoming requirements](${APPLE_URL})`);
      flag(1);
    } else {
      lines.push(`- ✅ **App Store:** requirement is Xcode ${top.xcode} (${top.when || 'now'}); this app builds with Xcode ${baseline.xcode}.`);
    }
  }

  const behind = Number(expoLatest.split('.')[0]) - Number(expo.split('.')[0]);
  lines.push(`- ${behind >= 2 ? '⚠️' : 'ℹ️'} **Expo:** this app is on SDK ${expo.split('.')[0]} (${expo}); the latest is SDK ${expoLatest.split('.')[0]}.${behind >= 2 ? ' Two or more SDKs behind: upgrade before a store deadline forces it.' : ''}`);
  if (behind >= 2) flag(1);
} catch (e) {
  lines.push(`- ❓ The check failed: ${e.message}`);
  flag(2);
}

const report = `${lines.join('\n')}\n`;
process.stdout.write(report);
if (process.argv[2]) fs.writeFileSync(process.argv[2], report);
process.exit(status);

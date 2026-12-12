#!/usr/bin/env node
// Builds the mv-go test APK (flavor `gotest`, package com.wrt.logitrack.gotest).
//
// It installs next to the fleet's prod app and never replaces it, runs on mv-go's own Firebase project (not the
// 3.x dev or prod project) and talks to the Go staging API. Every check below fails the build rather than risk a
// test APK that reaches prod:
//   - API_BASE_URL and GOTEST_BUILD come from envs/.env.gotest.mobile (gitignored; see the .example);
//   - the Firebase values come from envs/.env.go.dev.mobile (gitignored; see the .example) and must name the same
//     project as android/app/src/gotest/google-services.json, which must name this package;
//   - that project must be neither the prod project nor the 3.x dev project (logi-track-wrt-dev);
//   - pubspec.yaml bundles .env.dev and .env.prod as assets in every flavor: for this build .env.dev holds the
//     Firebase values above and .env.prod is an empty file, so the test APK carries no prod key; the developer's own
//     files are put back afterwards, whatever happens.
// The version is 4.0.0-gotest.<GOTEST_BUILD>: never published (no publish-mobile-release.mjs), and below 4.0.0
// for pub_semver, so a later real 4.0.0 floor blocks it.
//
// Usage (repo root):
//   pnpm build:mobile:gotest           APK for the Go staging API (API_BASE_URL)
//   pnpm build:mobile:gotest:local     APK for the local Go stack (logitrack-api `make up`), version
//                                      4.0.0-gotest.<N>.local, then `adb reverse` + `adb install -r` on the one
//                                      connected device. The phone calls http://127.0.0.1:<port> and adb carries it
//                                      to this machine; src/gotest/res/xml/network_security_config.xml allows plain
//                                      http to loopback only. The API URL is LOCAL_API_BASE_URL (default
//                                      http://127.0.0.1:18081, the forwarder container logitrack-api-fwd-public, because
//                                      the host port 8081 hangs on this machine); MinIO's presigned URLs use
//                                      localhost:9000, so 9000 is reversed as well.
//   pnpm gotest:reverse                only redo the adb reverse (it is lost when the phone is unplugged)
//   pnpm build:mobile:gotest:upgrade   install-over test of the 3.x -> 4.x session exchange (spec mobile-auth-exchange):
//                                      the gotest code under the DEV package (com.example.logi_track_driver_app, Firebase
//                                      of envs/.env.go.dev.mobile + src/dev, versionCode 400000+N,
//                                      4.0.0-gotest.<N>.upgrade), installed over a signed-in dev 3.x app (pnpm
//                                      build:mobile:dev); needs the local Go stack in AUTH_FIREBASE_BRIDGE_MODE=mobile
//   node scripts/build-mobile-gotest.mjs --debug [--local]
//                                      no build: the same checks, then write what `flutter run --flavor gotest` needs
//                                      (logitrack-mobile/.env.dev from envs/.env.go.dev.mobile, an empty .env.prod when
//                                      there is none, and the dart-defines in logitrack-mobile/.dart-define.gotest.json,
//                                      gitignored). The preLaunchTask of the VS Code debug configs in .vscode/launch.json;
//                                      with --local it also does the adb reverse
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const mobile = join(root, "logitrack-mobile");
const PACKAGE = "com.wrt.logitrack.gotest";

function fail(msg) {
    console.error(`[build-mobile-gotest] ${msg}`);
    process.exit(1);
}

function readEnv(path) {
    if (!existsSync(path)) fail(`missing ${path}`);
    const out = {};
    for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
        const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
        if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
    return out;
}

function googleServices(flavor) {
    const path = join(mobile, "android", "app", "src", flavor, "google-services.json");
    if (!existsSync(path)) fail(`missing ${path}`);
    const json = JSON.parse(readFileSync(path, "utf8"));
    return {
        projectId: json.project_info?.project_id,
        packages: (json.client ?? []).map((c) => c.client_info?.android_client_info?.package_name),
        // OAuth web clients (client_type 3): the `aud` of the ID token google_sign_in asks for (serverClientId).
        webClientIds: (json.client ?? []).flatMap((c) =>
            (c.oauth_client ?? []).filter((o) => o.client_type === 3).map((o) => o.client_id)),
    };
}

const argv = process.argv.slice(2);
const local = argv.includes("--local");
const reverseOnly = argv.includes("--reverse");
// Install-over test of the 3.x -> 4.x session exchange (spec mobile-auth-exchange R17-R19): the gotest code built
// under the DEV package and Firebase dev project, installed over a signed-in dev 3.x app. Local stack only.
const upgradeTest = argv.includes("--upgrade-test");
// Prepare a debug run (flutter run / VS Code F5) instead of building a release APK.
const debugPrep = argv.includes("--debug");
const unknown = argv.filter((a) => !["--local", "--reverse", "--upgrade-test", "--debug"].includes(a));
if (unknown.length) {
    fail(`unknown argument(s): ${unknown.join(" ")} (use --local, --reverse, --debug [--local] or --local --upgrade-test)`);
}
if (upgradeTest && (!local || reverseOnly)) fail("--upgrade-test needs --local (the local Go stack in bridge mode mobile)");
if (debugPrep && (upgradeTest || reverseOnly)) fail("--debug goes with --local only");
const FLAVOR = upgradeTest ? "dev" : "gotest";
const DEV_PACKAGE = "com.example.logi_track_driver_app";
const TARGET_PACKAGE = upgradeTest ? DEV_PACKAGE : PACKAGE;

// The hosts src/gotest/res/xml/network_security_config.xml lets through over plain http.
const LOOPBACK = new Set(["localhost", "127.0.0.1", "10.0.2.2"]);
const MINIO_PORT = 9000;

function adbPath() {
    const sdks = [process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT];
    const props = join(mobile, "android", "local.properties");
    if (existsSync(props)) {
        const m = /^sdk\.dir=(.*)$/m.exec(readFileSync(props, "utf8"));
        if (m) sdks.unshift(m[1].trim().replace(/\\\\/g, "\\").replace(/\\:/g, ":"));
    }
    for (const sdk of sdks.filter(Boolean)) {
        const p = join(sdk, "platform-tools", process.platform === "win32" ? "adb.exe" : "adb");
        if (existsSync(p)) return p;
    }
    return "adb";
}

function adb(...args) {
    const res = spawnSync(adbPath(), args, { encoding: "utf8" });
    if (res.error) fail(`adb not found (${res.error.message}); install Android platform-tools`);
    return res;
}

/** Reverses the API and MinIO ports to this machine on the one connected device; false when there is none. */
function reversePorts(apiUrl) {
    const devices = adb("devices").stdout.split(/\r?\n/).slice(1).filter((l) => /\tdevice$/.test(l));
    if (devices.length !== 1) {
        console.error(`[build-mobile-gotest] ${devices.length} device(s) connected (need exactly 1, USB debugging on); ` +
            "connect the phone and run: pnpm gotest:reverse");
        return false;
    }
    const apiPort = new URL(apiUrl).port || "80";
    for (const port of [apiPort, String(MINIO_PORT)]) {
        const r = adb("reverse", `tcp:${port}`, `tcp:${port}`);
        if (r.status !== 0) fail(`adb reverse tcp:${port} failed: ${r.stderr.trim()}`);
        console.log(`[build-mobile-gotest] adb reverse tcp:${port} -> this machine:${port}`);
    }
    return true;
}

const cfg = readEnv(join(root, "envs", ".env.gotest.mobile"));
const apiBaseUrl = local || reverseOnly ? (cfg.LOCAL_API_BASE_URL || "http://127.0.0.1:18081") : (cfg.API_BASE_URL ?? "");
if (!/^https?:\/\/\S+$/.test(apiBaseUrl)) fail("API_BASE_URL in envs/.env.gotest.mobile must be an http(s) URL");
if (local || reverseOnly) {
    if (!LOOPBACK.has(new URL(apiBaseUrl).hostname)) {
        fail(`LOCAL_API_BASE_URL must be a loopback URL (${[...LOOPBACK].join(", ")}): ${apiBaseUrl}`);
    }
}
if (reverseOnly) process.exit(reversePorts(apiBaseUrl) ? 0 : 1);
if (local) {
    try {
        const res = await fetch(new URL("/healthz", apiBaseUrl), { signal: AbortSignal.timeout(5000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
    } catch (e) {
        console.warn(`[build-mobile-gotest] warning: ${apiBaseUrl}/healthz did not answer (${e.message}); start the ` +
            "stack (logitrack-api: make up) and docker start logitrack-api-fwd-public before opening the app");
    }
} else if (LOOPBACK.has(new URL(apiBaseUrl).hostname)) {
    fail("API_BASE_URL is a loopback URL: use pnpm build:mobile:gotest:local for the local stack");
}
const build = Number(cfg.GOTEST_BUILD);
if (!Number.isInteger(build) || build < 1) fail("GOTEST_BUILD in envs/.env.gotest.mobile must be a positive integer");

/** The Firebase project a file names, or undefined when the file is not on this machine. */
function projectOfGoogleServices(flavor) {
    const path = join(mobile, "android", "app", "src", flavor, "google-services.json");
    return existsSync(path) ? googleServices(flavor).projectId : undefined;
}
function projectOfEnv(name) {
    const path = join(root, "envs", name);
    return existsSync(path) ? readEnv(path).FIREBASE_PROJECT_ID : undefined;
}

// The 3.x apps' Firebase projects. src/prod/google-services.json is not on every machine, so the prod project id is
// named here as well: a test APK never runs on it.
const prodProjects = new Set(["logitrack-prod", projectOfGoogleServices("prod"), projectOfEnv(".env.prod.mobile")]
    .filter(Boolean));
// The 3.x dev project. On mv-go every flavor but prod (gotest, and dev with the install-over test) runs on mv-go's own
// Firebase project, envs/.env.go.dev.mobile; src/dev/google-services.json comes from that project too.
const LEGACY_DEV_PROJECT = "logi-track-wrt-dev";

const gotest = googleServices("gotest");
if (!gotest.packages.includes(PACKAGE)) fail(`src/gotest/google-services.json has no client for ${PACKAGE}`);
if (prodProjects.has(gotest.projectId)) fail(`src/gotest/google-services.json is the prod project (${gotest.projectId})`);

// The Firebase values the app loads (logitrack-mobile/.env.dev during the build): mv-go's own project. The install-over
// test uses the dev flavor's google-services.json, which must name the same project, so the dev 3.x app it replaces
// (pnpm build:mobile:dev, also from envs/.env.go.dev.mobile) and the exchange's Firebase ID tokens share one project
// (R18); the Go stack's FIREBASE_PROJECT_ID must name it as well.
const firebaseEnvName = ".env.go.dev.mobile";
const firebaseEnvPath = join(root, "envs", firebaseEnvName);
const firebaseEnv = readEnv(firebaseEnvPath);
const firebaseApp = upgradeTest ? googleServices("dev") : gotest;
if (!firebaseApp.packages.includes(TARGET_PACKAGE)) {
    fail(`src/${FLAVOR}/google-services.json has no client for ${TARGET_PACKAGE}`);
}
if (prodProjects.has(firebaseApp.projectId)) {
    fail(`src/${FLAVOR}/google-services.json is the prod project (${firebaseApp.projectId})`);
}
if (prodProjects.has(firebaseEnv.FIREBASE_PROJECT_ID)) {
    fail(`envs/${firebaseEnvName} is the prod project (${firebaseEnv.FIREBASE_PROJECT_ID})`);
}
if (firebaseEnv.FIREBASE_PROJECT_ID !== firebaseApp.projectId) {
    fail(`envs/${firebaseEnvName} (${firebaseEnv.FIREBASE_PROJECT_ID}) and src/${FLAVOR}/google-services.json ` +
        `(${firebaseApp.projectId}) name different Firebase projects`);
}
if (firebaseApp.projectId === LEGACY_DEV_PROJECT) {
    fail(`src/${FLAVOR}/google-services.json is the 3.x dev project (${LEGACY_DEV_PROJECT}); mv-go runs on its own ` +
        `Firebase project: download it from that project (Android app ${TARGET_PACKAGE})`);
}

// Google sign-in (developer-spec §11.4, §11.13): the server client id, i.e. the OAuth web client of that project.
// Go accepts the token only when this id is in its GOOGLE_OIDC_ALLOWED_CLIENT_IDS. Empty = the button is disabled.
const googleClientId = (cfg.GOOGLE_OIDC_CLIENT_ID || firebaseEnv.FIREBASE_WEB_CLIENT_ID || "").trim();
if (googleClientId && !firebaseApp.webClientIds.includes(googleClientId)) {
    fail(`GOOGLE_OIDC_CLIENT_ID (or FIREBASE_WEB_CLIENT_ID of envs/${firebaseEnvName}) is not an OAuth web client of ` +
        `src/${FLAVOR}/google-services.json (${firebaseApp.projectId})`);
}
if (!googleClientId) console.warn("[build-mobile-gotest] warning: no Google client id; Google sign-in is disabled");

if (debugPrep) {
    // A debug run on the developer's own phone, never handed out: unlike the release build, the files stay in place
    // for hot reload, and a .env.prod the developer already has is left alone (an empty one only fills the asset).
    writeFileSync(join(mobile, ".env.dev"), readFileSync(firebaseEnvPath, "utf8"));
    const prodEnv = join(mobile, ".env.prod");
    if (!existsSync(prodEnv)) writeFileSync(prodEnv, "# gotest debug run: no prod values\n");
    const defines = { FLAVOR: "gotest", API_BASE_URL: apiBaseUrl, GOOGLE_OIDC_CLIENT_ID: googleClientId };
    writeFileSync(join(mobile, ".dart-define.gotest.json"), `${JSON.stringify(defines, null, 2)}\n`);
    console.log(`[build-mobile-gotest] debug run ready: ${PACKAGE} -> ${apiBaseUrl} (Firebase ${firebaseApp.projectId}); ` +
        "flutter run --flavor gotest --dart-define-from-file=.dart-define.gotest.json (in logitrack-mobile)");
    if (local && !reversePorts(apiBaseUrl)) process.exit(1);
    process.exit(0);
}

// A local build has its own version, so an APK made for this machine is never mistaken for a staging one. The
// install-over build's versionCode sits above any dev build (400000 + N), so `adb install -r` can replace dev 3.x.
const buildName = `4.0.0-gotest.${build}${upgradeTest ? ".upgrade" : local ? ".local" : ""}`;
const buildNumber = upgradeTest ? 400000 + build : build;
const args = [
    "build", "apk", "--release",
    "--flavor", FLAVOR,
    "--dart-define=FLAVOR=gotest",
    `--dart-define=API_BASE_URL=${apiBaseUrl}`,
    `--dart-define=GOOGLE_OIDC_CLIENT_ID=${googleClientId}`,
    `--build-name=${buildName}`,
    `--build-number=${buildNumber}`,
    ...(upgradeTest ? ["--android-project-arg=logitrackUpgradeTest=true"] : []),
];
console.log(`[build-mobile-gotest] ${TARGET_PACKAGE} ${buildName} (${buildNumber}) -> ${apiBaseUrl} (Firebase ${firebaseApp.projectId})`);
// The bundled env assets for this build only; the developer's own files are moved aside and put back afterwards.
const swaps = [
    { path: join(mobile, ".env.dev"), content: readFileSync(firebaseEnvPath, "utf8") },
    { path: join(mobile, ".env.prod"), content: "# gotest build: no prod values in this APK\n" },
];
for (const s of swaps) {
    s.backup = `${s.path}.gotest-build-backup`;
    if (existsSync(s.backup)) fail(`${s.backup} exists: a previous build was interrupted; restore it to ${s.path} first`);
}
let status = 1;
try {
    for (const s of swaps) {
        s.had = existsSync(s.path);
        if (s.had) renameSync(s.path, s.backup);
        s.swapped = true;
        writeFileSync(s.path, s.content);
    }
    const res = spawnSync("flutter", args, { cwd: mobile, stdio: "inherit", shell: process.platform === "win32" });
    status = res.status ?? 1;
} finally {
    // Only the files moved aside above: one not reached yet is still the developer's own.
    for (const s of swaps.filter((x) => x.swapped)) {
        rmSync(s.path, { force: true });
        if (s.had) renameSync(s.backup, s.path);
    }
}
if (status === 0 && local) {
    const apk = join(mobile, "build", "app", "outputs", "flutter-apk", `logitrack-${FLAVOR}Release-v${buildName}.apk`);
    if (!existsSync(apk)) fail(`built, but ${apk} is missing`);
    if (reversePorts(apiBaseUrl)) {
        const r = adb("install", "-r", apk);
        process.stdout.write(r.stdout);
        if (r.status !== 0) {
            const hint = /UPDATE_INCOMPATIBLE/.test(r.stderr)
                ? " (the installed dev app was signed with another key: build dev 3.x on this machine first)" : "";
            fail(`adb install failed: ${r.stderr.trim()}${hint}`);
        }
        console.log(upgradeTest
            ? "[build-mobile-gotest] installed over the dev app: open 'LogiTrack DEV'; a signed-in 3.x session should land on Home"
            : "[build-mobile-gotest] installed: open 'LogiTrack GO-TEST' and log in with a seeded driver");
    } else {
        console.log(`[build-mobile-gotest] APK: ${apk}`);
    }
}
process.exit(status);

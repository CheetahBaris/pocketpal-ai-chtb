# In-App Update Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Приложение само проверяет GitHub Releases форка, находит более новую версию и устанавливает APK изнутри приложения.

**Architecture:** Чистая логика (разбор релизов, сравнение версий, троттлинг) — в `src/utils/appUpdate.ts` с jest-тестами. Mobx-стор `AppUpdateStore` координирует: fetch GitHub Releases API → `RNFS.downloadFile` в кэш → нативный `installApk` (расширение TurboModule `DownloadModule`: FileProvider + ACTION_VIEW). UI: react-native-paper Dialog в App.tsx + кнопка в AboutScreen. Только Android; на iOS функция полностью инертна.

**Tech Stack:** React Native + TypeScript, mobx (`makeAutoObservable`), `@dr.pogodin/react-native-fs` (`downloadFile`/`stopDownload`/`unlink`), react-native-paper (Dialog/Portal/Button), `react-native-device-info` (`getVersion`), TurboModule codegen (`src/specs`), AsyncStorage.

**Spec:** `docs/superpowers/specs/2026-12-27-in-app-update-design.md`

## Global Constraints

- Только Android: все точки входа под `Platform.OS === 'android'`; на iOS функция инертна (`checkForUpdate` сразу false, кнопка не рендерится).
- Новые npm-зависимости запрещены.
- Локализация — только `src/locales/en.json` (правило AGENTS.md); строки НА английском (остальные локали — из Weblate).
- Сообщения коммитов на русском, commitlint config-conventional (типы feat/fix/chore/docs), subject строчными, строки body ≤100 символов, коммит через `git commit -F <файл UTF-8 без BOM>`.
- Ветка `feat/app-update` от main; локальные проверки зелёные → ff-merge в main + push (без PR); красный CI → чинить вперёд, не откатывать.
- Тесты — только чистая логика (правило пользователя «Не пиши очень много тестов»): jest только у Task 1; стор/компоненты проверяются typecheck+lint.
- Exit-код `yarn test`/`yarn lint` = 1 это stderr-артефакт — ориентироваться на строку «Tests:»/«Done».
- Никогда не.stage-ить untracked `docs/journal/`, `full-test.log`, `full-test2.log`.
- Gradle-команды выполнять ОДИНОЧНО (параллельные jest/typecheck на этой машине привели к OOM).

## Review Focus

- GitHub API вернул битый/пустой/неожиданный JSON → тихий отказ, без диалога (закреплено тестами Task 1 `pickUpdateCandidate`: null, {}, [], неверные assets).
- Оффлайн/сетевая ошибка при автопроверке → тихо, без краша и вечного спиннера (Task 3: catch → status 'idle'; проверка на устройстве).
- Версия на устройстве равна последней релизу → без промпта (тест Task 1 `isNewerVersion` equal).
- Числовое сравнение, не лексикографическое: 1.25.10 новее 1.25.9 (тест Task 1).
- Отмена загрузки в процессе → файл удалён, статус вернулся в 'available', повтор работает (Task 3; семантика `RNFS.stopDownload` — проверка на устройстве).
- e2e-флейвор: applicationId `com.pocketpalai.e2e` → authority FileProvider через `${applicationId}` placeholder в манифесте + `applicationContext.packageName` в рантайме (Task 2).

---

### Task 1: Чистая логика обновления (appUpdate.ts)

**Files:**
- Create: `src/utils/appUpdate.ts`
- Test: `src/utils/__tests__/appUpdate.test.ts`

**Interfaces:**
- Consumes: ничего.
- Produces (Точки 3–5 зависят от точных имён):
  - `export interface UpdateCandidate { version: string; downloadUrl: string; tagName: string; }`
  - `export function parseReleaseVersion(assetName: string): string | null`
  - `export function isNewerVersion(remote: string, local: string): boolean`
  - `export function pickUpdateCandidate(releasesJson: unknown): UpdateCandidate | null`
  - `export function shouldCheckForUpdate(lastCheckIso: string | null, nowMs: number, intervalMs?: number): boolean` (интервал по умолчанию 24ч = 86_400_000)

- [ ] **Step 1: Ветка** — из актуального main: `git switch -c feat/app-update`

- [ ] **Step 2: Падающий тест** — `src/utils/__tests__/appUpdate.test.ts`, кейсы (assertions точные):

```ts
parseReleaseVersion:
  'PocketPal-1.26.0-debug.apk'            → '1.26.0'
  'PocketPal-1.26.0-release.apk'          → null
  'PocketPal-1.26-debug.apk'              → null   // только 3 сегмента
  'README.md'                             → null
  'PocketPal-1.26.0-debug.apk.exe'        → null   // якоря ^...$
isNewerVersion:
  ('1.26.0', '1.25.2')   → true
  ('1.25.3', '1.25.2')   → true
  ('1.25.2', '1.25.2')   → false
  ('1.25.1', '1.25.2')   → false
  ('1.25.10', '1.25.9')  → true    // числовое сравнение сегментов
  ('2.0.0', '1.99.99')   → true
pickUpdateCandidate:
  null / {} / [] / 'str'                 → null
  [{tag_name:'android-1.26.0-x-y', assets:[{name:'PocketPal-1.26.0-debug.apk',
      browser_download_url:'https://x/a.apk'}]}]
                                         → {version:'1.26.0', downloadUrl:'https://x/a.apk',
                                            tagName:'android-1.26.0-x-y'}
  релиз без подходящего asset → пропускается, берётся следующий подходящий
  asset без browser_download_url → пропускается
shouldCheckForUpdate:
  null → true;  'garbage' → true
  ISO 25ч назад (интервал 24ч) → true;   ISO 1ч назад → false
  ISO 25ч назад, intervalMs=48ч → false
```

- [ ] **Step 3:RED** — `yarn test src/utils/__tests__/appUpdate.test.ts` → FAIL (модуль не найден)

- [ ] **Step 4: Реализация** — `src/utils/appUpdate.ts`:
  - `parseReleaseVersion`: `/^PocketPal-(\d+\.\d+\.\d+)-debug\.apk$/`.
  - `isNewerVersion`: split('.') → Number, сравнение сегментов до макс. длины (отсутствующий = 0), числовое.
  - `pickUpdateCandidate`: `Array.isArray` guard; для каждого релиза (порядок GitHub = свежие первыми) искать asset с именем через `parseReleaseVersion` и непустым `browser_download_url` строкой; первый матч → `{version, downloadUrl, tagName: релиз.tag_name ?? ''}`; всё остальное → null.
  - `shouldCheckForUpdate`: null/парсинг-ошибка/NaN → true; `(nowMs - Date.parse(iso)) >= intervalMs` → true.

- [ ] **Step 5:GREEN** — тот же yarn test → PASS

- [ ] **Step 6: Проверки** — `yarn typecheck` (Done) + `yarn lint` (0 errors)

- [ ] **Step 7: Коммит** — `git add -- src/utils/appUpdate.ts src/utils/__tests__/appUpdate.test.ts`; сообщение (файл UTF-8 no-BOM): `feat: логика проверки обновлений из GitHub Releases`

---

### Task 2: Нативная установка APK (installApk)

**Files:**
- Modify: `src/specs/NativeDownloadModule.ts` (в interface `Spec`)
- Modify: `android/app/src/main/java/com/pocketpalai/download/DownloadModule.kt`
- Modify: `android/app/src/main/AndroidManifest.xml`
- Create: `android/app/src/main/res/xml/file_paths.xml`

**Interfaces:**
- Consumes: существующий паттерн DownloadModule (`@ReactModule(name = NativeDownloadModuleSpec.NAME)`, `override fun <имя>(args…, promise: Promise)`).
- Produces: метод `installApk(path: string): Promise<boolean>` в default-экспорте `NativeDownloadModule` — Task 3 вызывает `NativeDownloadModule.installApk(toFile)`.

- [ ] **Step 1: TS-спека** — в `src/specs/NativeDownloadModule.ts` в interface `Spec` добавить:

```ts
installApk(path: string): Promise<boolean>;
```

- [ ] **Step 2: Kotlin override** — в `DownloadModule.kt` (импорты при отсутствии: `java.io.File`, `android.content.Intent`, `androidx.core.content.FileProvider`):

```kotlin
override fun installApk(path: String, promise: Promise) {
    try {
        val file = File(path)
        if (!file.exists()) {
            promise.reject("NOT_FOUND", "APK not found: $path")
            return
        }
        val authority = "${reactContext.applicationContext.packageName}.fileprovider"
        val uri = FileProvider.getUriForFile(reactContext, authority, file)
        val intent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        reactContext.startActivity(intent)
        promise.resolve(true)
    } catch (e: Exception) {
        promise.reject("INSTALL_FAILED", e.message)
    }
}
```

- [ ] **Step 3: Манифест** — в `AndroidManifest.xml`: `<uses-permission android:name="android.permission.REQUEST_INSTALL_PACKAGES" />` (к другим uses-permission) и provider (к другим элементам application):

```xml
<provider
    android:name="androidx.core.content.FileProvider"
    android:authorities="${applicationId}.fileprovider"
    android:exported="false"
    android:grantUriPermissions="true">
    <meta-data
        android:name="android.support.FILE_PROVIDER_PATHS"
        android:resource="@xml/file_paths" />
</provider>
```

- [ ] **Step 4: file_paths.xml** — `android/app/src/main/res/xml/file_paths.xml`:

```xml
<?xml version="1.0" encoding="utf-8"?>
<paths>
    <cache-path name="cache" path="/" />
</paths>
```

(RNFS.CachesDirectoryPath = cache-директория приложения.)

- [ ] **Step 5: Верификация компиляции** — в `android/` ОДИНОЧНО: `.\gradlew.bat --stop`, затем `.\gradlew.bat :app:compileProdDebugKotlin --console=plain --max-workers=2` → BUILD SUCCESSFUL. Codegen перегенерирует `NativeDownloadModuleSpec.java` (расхождение spec/Kotlin = ошибка компиляции — это и есть проверка). iOS-сборка не ломается: default-экспорт спеки на iOS = null, рантайм-вызова нет.

- [ ] **Step 6: Коммит** — `git add -- src/specs/NativeDownloadModule.ts android/app/src/main/java/com/pocketpalai/download/DownloadModule.kt android/app/src/main/AndroidManifest.xml android/app/src/main/res/xml/file_paths.xml`; msg: `feat: нативная установка APK через FileProvider`

---

### Task 3: AppUpdateStore + RELEASES_API_URL

**Files:**
- Modify: `src/config/urls.ts`
- Create: `src/store/AppUpdateStore.ts`
- Modify: `src/store/index.ts`

**Interfaces:**
- Consumes: Task 1 (`pickUpdateCandidate`, `isNewerVersion`, `shouldCheckForUpdate`, `UpdateCandidate`); Task 2 (`NativeDownloadModule.installApk`); RNFS (`downloadFile(opts)` → `{jobId, promise}`, `stopDownload(jobId)`, `unlink`, `CachesDirectoryPath` — подтверждено: node_modules/.../src/index.ts:90,291); `DeviceInfo.getVersion()` (стиль импорта — как в AboutScreen); AsyncStorage.
- Produces: singleton `appUpdateStore`; observable-состояние `status: 'idle' | 'checking' | 'available' | 'downloading' | 'error'`, `updateInfo: UpdateCandidate | null`, `progress: number`, `lastError: string | null`; actions `checkForUpdate(force?: boolean): Promise<boolean>`, `startDownload(): Promise<void>`, `cancelDownload(): void`, `dismiss(): void`. Точки 4–5 используют точные имена.

- [ ] **Step 1: urls.ts** — рядом с REPO_URL/HF_DOMAIN:

```ts
export const RELEASES_API_URL =
  'https://api.github.com/repos/CheetahBaris/pocketpal-ai-chtb/releases?per_page=5';
```

- [ ] **Step 2: AppUpdateStore.ts** — класс с `makeAutoObservable(this)` (паттерн FeedbackStore), БЕЗ persistence. Константа `LAST_CHECK_KEY = 'app-update-last-check'`, `TO_FILE = \`${RNFS.CachesDirectoryPath}/pocketpal-update.apk\``, поле `private downloadJobId: number | null = null`. Логика actions (машина состояний зафиксирована; тело писать по этим правилам):
  - `checkForUpdate(force = false)`: (1) `Platform.OS !== 'android'` → false. (2) status 'checking'/'downloading' → false. (3) без force: `AsyncStorage.getItem(LAST_CHECK_KEY)` → `shouldCheckForUpdate` вернул false → false. (4) status 'checking', lastError null. (5) `fetch(RELEASES_API_URL, {headers: {Accept: 'application/vnd.github+json'}})`; `!res.ok` → throw `HTTP ${res.status}`. (6) `const candidate = pickUpdateCandidate(await res.json())`; ВСЕДНО (и успех, и catch) fire-and-forget `AsyncStorage.setItem(LAST_CHECK_KEY, new Date().toISOString()).catch(() => {})`. (7) нет candidate или `!isNewerVersion(candidate.version, DeviceInfo.getVersion())` → status 'idle', false. (8) иначе updateInfo = candidate, status 'available', true. (9) catch: lastError = message, status 'idle', false (тихо).
  - `startDownload()`: требует status 'available' + updateInfo; status 'downloading', progress 0; `await RNFS.unlink(TO_FILE).catch(() => {})` (устаревший файл); `const job = RNFS.downloadFile({fromUrl: updateInfo.downloadUrl, toFile: TO_FILE, background: false, discretionary: false, progressInterval: 1000, progress: res => { if (res.contentLength > 0) runInAction(() => { this.progress = Math.min(99, Math.round((res.bytesWritten / res.contentLength) * 100)); }); }})`; `downloadJobId = job.jobId`; `const res = await job.promise`; `downloadJobId = null`; **не-200**: если status всё ещё 'downloading' (пользователь не отменял) → unlink + status 'error' + lastError `HTTP ${res.statusCode}`; **200**: `await NativeDownloadModule.installApk(TO_FILE)` → status 'idle', updateInfo null, progress 0; **catch**: если status всё ещё 'downloading' → unlink + status 'error' + lastError. (Гвард 'downloading' не даёт catch/не-200 перезаписать статус, который cancelDownload уже перевёл в 'available'.)
  - `cancelDownload()`: только если status 'downloading': `RNFS.stopDownload(this.downloadJobId)` (jobId не null), `downloadJobId = null`, `RNFS.unlink(TO_FILE).catch(() => {})`, status 'available', progress 0.
  - `dismiss()`: status 'idle', updateInfo null, progress 0.
  - Мутации из колбэков — в `runInAction` (import {makeAutoObservable, runInAction} from 'mobx').

- [ ] **Step 3: Экспорт** — в `src/store/index.ts` добавить `export * from './AppUpdateStore';` (в конце списка).

- [ ] **Step 4: Проверки** — `yarn typecheck` (Done) + `yarn lint` (0 errors). Jest-тестов НЕТ (решение дизайна: тонкая glue; чистая логика покрыта в Task 1).

- [ ] **Step 5: Коммит** — `git add -- src/config/urls.ts src/store/AppUpdateStore.ts src/store/index.ts`; msg: `feat: стор проверки и загрузки обновлений`

---

### Task 4: UpdateDialog + монтирование в App + строки appUpdate

**Files:**
- Create: `src/components/UpdateDialog/UpdateDialog.tsx`
- Modify: `src/components/index.ts`
- Modify: `App.tsx`
- Modify: `src/locales/en.json`

**Interfaces:**
- Consumes: `appUpdateStore` (Task 3); l10n: `const l10n = useContext(L10nContext)` (L10nContext из '../../utils' или './src/utils' — как у соседей); `observer` из 'mobx-react' (App.tsx:10); интерполяция `.replace('{{version}}', …)` (паттерн DownloadBanner.tsx:161).
- Produces: компонент `<UpdateDialog />` (без пропсов); ключи `appUpdate.*` в en.json.

- [ ] **Step 1: en.json** — секция `appUpdate` (АНГЛИЙСКИЕ строки; рядом с другими секциями верхнего уровня):

```json
"appUpdate": {
  "title": "Update Available",
  "description": "Version {{version}} is available. Download and install it now?",
  "updateButton": "Update",
  "laterButton": "Later",
  "downloading": "Downloading… {{progress}}%",
  "cancelButton": "Cancel",
  "errorTitle": "Update Failed",
  "closeButton": "Close",
  "retryButton": "Retry"
}
```

- [ ] **Step 2: UpdateDialog.tsx** — `observer`-компонент; берёт status/updateInfo/progress/lastError из appUpdateStore; Paper `Portal > Dialog` (visibly только при status ∈ available/downloading/error; dismissable=false):
  - 'available': title `l10n.appUpdate.title`, description `l10n.appUpdate.description.replace('{{version}}', updateInfo?.version ?? '')`; кнопки: Later → `dismiss()`, Update → `startDownload()`.
  - 'downloading': description `l10n.appUpdate.downloading.replace('{{progress}}', String(progress))`; кнопка Cancel → `cancelDownload()`.
  - 'error': title `l10n.appUpdate.errorTitle`, description `lastError ?? ''`; кнопки: Close → `dismiss()`, Retry → `startDownload()` (updateInfo сохранён после ошибки — повтор работает).
  - Стиль/отступы — по образцу соседнего диалога (src/components/DownloadErrorDialog или DownloadOverlay).

- [ ] **Step 3: Экспорт компонента** — в `src/components/index.ts` добавить строку по образцу существующих (DownloadOverlay).

- [ ] **Step 4: App.tsx** — (а) `UpdateDialog` в тот же импорт-блок, что TTSSetupSheet/DownloadOverlay/HubRunSheetHost (строки ~39–41); (б) автопроверка при инициализации: `React.useEffect(() => { appUpdateStore.checkForUpdate().catch(() => {}); }, []);` рядом с существующими init-effect (строки ~110–125); `appUpdateStore` импортировать из './src/store' (там же, что asrStore/purchaseStore); (в) монтировать `<UpdateDialog />` рядом с `<TTSSetupSheet /> <DownloadOverlay /> <HubRunSheetHost />` (~268–270).

- [ ] **Step 5: Проверки** — `yarn typecheck` + `yarn lint` (0 errors).

- [ ] **Step 6: Коммит** — `git add -- src/components/UpdateDialog src/components/index.ts App.tsx src/locales/en.json`; msg: `feat: диалог обновления и автопроверка при запуске`

---

### Task 5: Кнопка «Проверить обновления» в AboutScreen

**Files:**
- Modify: `src/screens/AboutScreen/AboutScreen.tsx`
- Modify: `src/locales/en.json` (секция `about`)

**Interfaces:**
- Consumes: `appUpdateStore` (Task 3); `Alert` (уже импортирован в AboutScreen, строка 6); `observer` из 'mobx-react'; l10n (уже в компоненте).
- Produces: ключи `about.checkForUpdates`, `about.upToDateTitle`, `about.upToDateDescription`, `about.checkFailedTitle`, `about.checkFailedDescription`.

- [ ] **Step 1: en.json** — в секцию `about` добавить:

```json
"checkForUpdates": "Check for Updates",
"upToDateTitle": "Up to Date",
"upToDateDescription": "You have the latest version installed.",
"checkFailedTitle": "Check Failed",
"checkFailedDescription": "Could not reach the update server. Try again later."
```

- [ ] **Step 2: AboutScreen** — (а) обёрнуть в `observer`: сейчас `export const AboutScreen: React.FC = () => {` (строка 38) → `export const AboutScreen = observer<React.FC>(...)` или `const AboutScreenInner: React.FC = ...; export const AboutScreen = observer(AboutScreenInner);` — выбрать по тому, как observer обёртывает FC в этом репо (App.tsx:103 `observer(() => {...})`); (б) кнопка в секции версии (после version-chip), рендер только `Platform.OS === 'android'`; Paper Button (стиль — как у supportProject-кнопки), label `l10n.about.checkForUpdates`, `disabled={appUpdateStore.status === 'checking'}`; onPress:

```ts
const newer = await appUpdateStore.checkForUpdate(true);
if (!newer) {
  if (appUpdateStore.lastError) {
    Alert.alert(l10n.about.checkFailedTitle, l10n.about.checkFailedDescription);
  } else {
    Alert.alert(l10n.about.upToDateTitle, l10n.about.upToDateDescription);
  }
}
```

(Если newer === true — UpdateDialog сам появится через status 'available'.)

- [ ] **Step 3: Проверки** — `yarn typecheck` + `yarn lint` (0 errors).

- [ ] **Step 4: Коммит** — `git add -- src/screens/AboutScreen/AboutScreen.tsx src/locales/en.json`; msg: `feat: кнопка проверки обновлений на экране About`

---

### Task 6: Финальная верификация, ревью, merge, релиз

**Files:** нет новых; операции git/CI.

- [ ] **Step 1: Полный набор** — `yarn test --maxWorkers=2 --coverage=false` (фон, ~4 мин) → в логе строка «Tests:» без failed (exit-код игнорировать — stderr-артефакт).

- [ ] **Step 2: Лint + typecheck** — `yarn lint` (0 errors), `yarn typecheck` (Done).

- [ ] **Step 3: Ревью диффа** — субагент (general) ревьюит `git diff main...feat/app-update`: correctness/regressions (store state machine, гонки cancel/error, FileProvider authority для e2e-флейвора, dayjs-независимость); Critical/Important → исправить, запушить фиксы; Minor → в ledger.

- [ ] **Step 4: Merge + push** — `git switch main; git pull --ff-only origin main; git merge --ff-only feat/app-update; git push origin main`.

- [ ] **Step 5: CI на новом main** — гейт: build-and-test + detect-changes (+perf); нативные сборки informational; красный → чинить вперёд. Вотчер: `%TEMP%\opencode\watch-ci.ps1` (обновить `$sha`).

- [ ] **Step 6: Релиз** — НЕ бампать версию (остаётся 1.25.2; тег получит суффикс run). Dispatch `android-release.yml` на main: inputs `{tag:'', variant:'debug', abis:'arm64-v8a', publish:true}`; вотчер `%TEMP%\opencode\watch-release.ps1` (обновить `$runId`); по завершении — тег + ссылка на APK пользователю.

- [ ] **Step 7: Ledger** — append в `.superpowers/sdd/pocketpal-2026-12-22-2026-12-22-approved/progress.md` (Add-Content single-quoted here-strings, UTF8): коммиты, merge SHA, CI, релиз-ран, rulings.

- [ ] **Step 8: Отчёт пользователю (русский)** — ссылка на релиз + APK; сценарий проверки автообновления на устройстве: установить этот APK (1.25.2) → затем забампить `.version`+`package.json` до 1.25.3 и диспатануть ещё один релиз → на устройстве появится промпт «Update Available» → проверка загрузки/установки.

---

## Self-Review Notes (выполнено при написании)

- Spec coverage: автопроверка 24ч (T1+T3), ручная кнопка (T5), диалог+прогресс+отмена (T3+T4), установка (T2), Android-only (T3+T5), en.json-only (T4+T5), без новых deps (везде), тесты только чистой логики (T1), релизная стратегия (T6). Non-goals (slimming, iOS, silent install, hash) не реализуются.
- Type consistency: `UpdateCandidate` T1→T3; `installApk(path)` T2→T3; имена actions стора едины T3→T4→T5; ключи appUpdate.* T4, about.* T5.
- RNFS: `downloadFile` → `{jobId, promise}` (index.ts:90), отмена `stopDownload(jobId)` (index.ts:291) — НЕ `.cancel()` у job; progress-колбэк `{contentLength, bytesWritten}` (NativeReactNativeFs.ts:78).
- Пропорция: код-блоки только там, где сигнатура+тесты не задают тело (Kotlin installApk, машина состояний стора, точные строки l10n).
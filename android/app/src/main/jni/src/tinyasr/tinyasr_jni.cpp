// JNI shim for the TinyASR on-device speech engine (github.com/CheetahBaris/tinyasr).
//
// Why a shim and not direct Kotlin->C: tinyasr/tinylid are a C API over a Rust
// static library (libtinyasr.a, prebuilt per ABI by the tinyasr CI). This file
// owns the one handle that ties a loaded model to its language identifier, does
// the int16->float audio conversion, picks the language with tinylid when the
// caller didn't, and pins the calling thread to the phone's big cores so the
// library's worker threads inherit that affinity (the recipe in tinyasr.h).
//
// Build gate: jni/CMakeLists.txt compiles this file unconditionally but only
// defines TINYASR_ENABLED when a prebuilt libtinyasr.a for the ABI being built
// exists. Without it every entry point below degrades to "engine unavailable"
// and the app builds + runs with whisper, so a fresh clone never breaks.
//
// Threading: the Kotlin module serialises load/transcribe/release on one thread,
// so the handle needs no locking here; nativeCancel only flips an atomic that
// the transcribe loop observes between audio chunks (the file API is otherwise
// synchronous — a single push/finish call runs to completion).

#include <jni.h>
#include <android/log.h>

#include <atomic>
#include <cstdint>
#include <cstdio>
#include <string>
#include <vector>

// The `appmodules` target defines -DLOG_TAG="ReactNative"; a distinct tag avoids
// -Wmacro-redefined (same reason as hardware_info.cpp).
#define TINYASR_JNI_LOG_TAG "PocketPalTinyAsr"
#define TJNI_LOGI(...) __android_log_print(ANDROID_LOG_INFO, TINYASR_JNI_LOG_TAG, __VA_ARGS__)

static void throwIllegal(JNIEnv* env, const char* msg) {
    jclass cls = env->FindClass("java/lang/IllegalStateException");
    if (cls != nullptr) {
        env->ThrowNew(cls, msg);
    }
}

#ifdef TINYASR_ENABLED

#include "tinyasr.h"
#include "tinylid.h"
#include <sched.h>

// One loaded recognizer + its language identifier. Owned by the Kotlin module
// (returned to it as a jlong); freed by nativeRelease. `session` is the live
// streaming session of the current recognition, or nullptr between recognitions.
struct TinyAsrHandle {
    tinyasr_models* models;
    TinylidModel* lid;
    tinyasr_session* session;
    std::atomic<bool> cancel;
};

static std::string jstring_to_utf8(JNIEnv* env, jstring s) {
    if (s == nullptr) {
        return std::string();
    }
    const char* c = env->GetStringUTFChars(s, nullptr);
    std::string out(c != nullptr ? c : "");
    if (c != nullptr) {
        env->ReleaseStringUTFChars(s, c);
    }
    return out;
}

// Decode signed 16-bit little-endian PCM (the pcm-stream capture format) to the
// mono float [-1, 1] at 16 kHz that tinyasr expects.
static std::vector<float> decode_pcm16(JNIEnv* env, jbyteArray pcm) {
    jbyte* bytes = env->GetByteArrayElements(pcm, nullptr);
    jsize blen = env->GetArrayLength(pcm);
    std::vector<float> audio;
    audio.reserve(static_cast<size_t>(blen) / 2);
    for (jsize i = 0; i + 1 < blen; i += 2) {
        int16_t s = static_cast<int16_t>(static_cast<uint16_t>(static_cast<uint8_t>(bytes[i])) |
                                         (static_cast<uint16_t>(static_cast<uint8_t>(bytes[i + 1])) << 8));
        audio.push_back(static_cast<float>(s) / 32768.0f);
    }
    if (bytes != nullptr) {
        env->ReleaseByteArrayElements(pcm, bytes, JNI_ABORT);
    }
    return audio;
}

static bool read_file_bytes(const char* path, std::vector<uint8_t>& out) {
    FILE* f = fopen(path, "rb");
    if (f == nullptr) {
        return false;
    }
    if (fseek(f, 0, SEEK_END) != 0) {
        fclose(f);
        return false;
    }
    long len = ftell(f);
    if (len < 0 || fseek(f, 0, SEEK_SET) != 0) {
        fclose(f);
        return false;
    }
    out.resize(static_cast<size_t>(len));
    size_t rd = len > 0 ? fread(out.data(), 1, out.size(), f) : 0;
    fclose(f);
    return rd == out.size();
}

// The big-core recipe from tinyasr.h: read each core's cpu_capacity, treat cores
// at >= 90% of the max as "big". Fills `out` and (when `pin`) pins the calling
// thread to them; returns the big-core count (0 = unknown, nothing pinned).
static int big_core_set(cpu_set_t* out, bool pin) {
    int cap[CPU_SETSIZE];
    int n = 0;
    int max = 0;
    int big = 0;
    for (; n < CPU_SETSIZE; n++) {
        char path[64];
        snprintf(path, sizeof(path), "/sys/devices/system/cpu/cpu%d/cpu_capacity", n);
        FILE* f = fopen(path, "r");
        if (f == nullptr) {
            break;
        }
        if (fscanf(f, "%d", &cap[n]) != 1) {
            cap[n] = 0;
        }
        fclose(f);
        if (cap[n] > max) {
            max = cap[n];
        }
    }
    CPU_ZERO(out);
    for (int i = 0; i < n; i++) {
        if (max > 0 && cap[i] * 10 >= max * 9) {
            CPU_SET(i, out);
            big++;
        }
    }
    if (pin && big > 0) {
        sched_setaffinity(0, sizeof(cpu_set_t), out);
    }
    return big;
}

static int count_big_cores() {
    cpu_set_t set;
    return big_core_set(&set, false);
}

static int pin_to_big_cores() {
    cpu_set_t set;
    return big_core_set(&set, true);
}

// The languages this model can actually recognize, comma-joined — exactly what
// tinylid_detect wants as its candidate list.
static std::string model_candidates(tinyasr_models* m) {
    std::string s;
    uint32_t n = tinyasr_lang_count(m);
    for (uint32_t i = 0; i < n; i++) {
        const char* l = tinyasr_lang(m, i);
        if (l != nullptr && l[0] != '\0') {
            if (!s.empty()) {
                s += ",";
            }
            s += l;
        }
    }
    if (s.empty()) {
        s = "en,ru,uk";
    }
    return s;
}

extern "C" JNIEXPORT jboolean JNICALL
Java_com_pocketpal_TinyAsrModule_nativeIsAvailable(JNIEnv*, jobject) {
    return JNI_TRUE;
}

extern "C" JNIEXPORT jlong JNICALL
Java_com_pocketpal_TinyAsrModule_nativeLoad(JNIEnv* env, jobject, jstring asrPath, jstring vadPath,
                                            jstring lidPath, jstring paraPath) {
    std::string asr = jstring_to_utf8(env, asrPath);
    std::string vad = jstring_to_utf8(env, vadPath);
    std::string lid = jstring_to_utf8(env, lidPath);
    std::string para = jstring_to_utf8(env, paraPath);

    char err[512];
    err[0] = '\0';
    // Streams the .tzf one tensor at a time, so the raw pack is never held whole
    // in RAM (tinyasr.h). A corrupted / version-mismatched file returns NULL with
    // the reason — it never crashes.
    tinyasr_models* m = tinyasr_load_file(asr.c_str(), vad.c_str(), err, sizeof(err));
    if (m == nullptr) {
        throwIllegal(env, err[0] != '\0' ? err : "tinyasr_load_file failed");
        return 0;
    }

    // Threads must be set while no session/file is running: right after load.
    int big = count_big_cores();
    uint32_t threads = big > 0 ? static_cast<uint32_t>(big) : 1u;
    tinyasr_set_threads(m, threads);
    TJNI_LOGI("loaded: %u language(s), big cores=%d, threads=%u", tinyasr_lang_count(m), big, threads);

    if (!para.empty()) {
        // Paragraph formatting is optional; a failure here is not fatal.
        if (!tinyasr_set_para_file(m, para.c_str(), err, sizeof(err))) {
            TJNI_LOGI("tinypar not loaded, continuing without paragraphing: %s", err);
        }
    }

    // tinylid has no file-load API: read tinylid.bin into memory, then load.
    std::vector<uint8_t> lidBytes;
    if (!read_file_bytes(lid.c_str(), lidBytes)) {
        tinyasr_free(m);
        throwIllegal(env, "cannot read tinylid model file");
        return 0;
    }
    TinylidModel* lidModel = tinylid_load(lidBytes.data(), lidBytes.size());
    if (lidModel == nullptr) {
        tinyasr_free(m);
        throwIllegal(env, "tinylid_load failed");
        return 0;
    }

    TinyAsrHandle* h = new TinyAsrHandle();
    h->models = m;
    h->lid = lidModel;
    h->session = nullptr;
    h->cancel.store(false);
    return reinterpret_cast<jlong>(h);
}

extern "C" JNIEXPORT jstring JNICALL
Java_com_pocketpal_TinyAsrModule_nativeTranscribe(JNIEnv* env, jobject, jlong handle, jbyteArray pcm,
                                                  jstring lang, jstring contextTitle) {
    TinyAsrHandle* h = reinterpret_cast<TinyAsrHandle*>(handle);
    if (h == nullptr || h->models == nullptr) {
        throwIllegal(env, "TinyASR engine not loaded");
        return nullptr;
    }
    h->cancel.store(false);

    std::vector<float> audio = decode_pcm16(env, pcm);
    size_t n = audio.size();

    // Language: use the caller's, else detect with tinylid, else fall back to ru.
    std::string useLang = jstring_to_utf8(env, lang);
    if (useLang.empty()) {
        useLang = "ru";
        if (h->lid != nullptr && n > 0) {
            char detected[32];
            detected[0] = '\0';
            float p = 0.0f;
            std::string candidates = model_candidates(h->models);
            int32_t r = tinylid_detect(h->lid, audio.data(), n, candidates.c_str(), detected,
                                       sizeof(detected), &p);
            if (r == 1 && detected[0] != '\0') {
                useLang = detected;
            }
            TJNI_LOGI("tinylid: r=%d p=%.2f -> %s", r, p, useLang.c_str());
        }
    }

    // Pin this thread to the big cores so the library's worker threads (which
    // start from whichever thread makes the first parallel step) inherit it.
    pin_to_big_cores();

    char err[512];
    err[0] = '\0';
    tinyasr_file* f = tinyasr_file_new(h->models, useLang.c_str(), 0 /*beam: default*/, err, sizeof(err));
    if (f == nullptr) {
        throwIllegal(env, err[0] != '\0' ? err : "tinyasr_file_new failed");
        return nullptr;
    }

    // Bias toward the active chat title (empty string = no biasing).
    std::string title = jstring_to_utf8(env, contextTitle);
    if (!title.empty()) {
        tinyasr_file_set_context(f, title.c_str(), nullptr, nullptr, 0);
    }

    // Feed the recording in 1 s chunks, checking the cancel flag between them so
    // a long recording can be stopped mid-way. Each tinyasr_file_next returns a
    // ready JSON array of {"text","start","end"} pieces (or NULL when done); we
    // concatenate those arrays into {"pieces":[[...],[...]]} — valid JSON without
    // any JSON parsing here — and the Kotlin side flattens it with org.json.
    std::string result = "{\"pieces\":[";
    bool first = true;
    bool cancelled = false;
    const size_t kChunkSamples = 16000;
    for (size_t off = 0; off < n; off += kChunkSamples) {
        if (h->cancel.load()) {
            cancelled = true;
            break;
        }
        size_t len = (n - off < kChunkSamples) ? (n - off) : kChunkSamples;
        tinyasr_file_push(f, audio.data() + off, len);
    }
    if (!cancelled) {
        tinyasr_file_finish(f);
        const char* piece;
        while ((piece = tinyasr_file_next(f)) != nullptr) {
            if (!first) {
                result += ",";
            }
            result += piece;
            first = false;
            if (h->cancel.load()) {
                cancelled = true;
                break;
            }
        }
    }
    result += "]}";
    tinyasr_file_free(f);
    if (cancelled) {
        TJNI_LOGI("transcribe cancelled");
    }
    // UTF-8 JSON; output is Latin + Cyrillic (BMP), which NewStringUTF handles.
    return env->NewStringUTF(result.c_str());
}

extern "C" JNIEXPORT void JNICALL
Java_com_pocketpal_TinyAsrModule_nativeCancel(JNIEnv*, jobject, jlong handle) {
    TinyAsrHandle* h = reinterpret_cast<TinyAsrHandle*>(handle);
    if (h != nullptr) {
        h->cancel.store(true);
    }
}

// ---- Live streaming sessions (one at a time, owned by the handle) ----

extern "C" JNIEXPORT void JNICALL
Java_com_pocketpal_TinyAsrModule_nativeSessionNew(JNIEnv* env, jobject, jlong handle, jstring lang) {
    TinyAsrHandle* h = reinterpret_cast<TinyAsrHandle*>(handle);
    if (h == nullptr || h->models == nullptr) {
        throwIllegal(env, "TinyASR engine not loaded");
        return;
    }
    // A session belongs to one recognition; drop a stale one (e.g. left over
    // from a failed finish) so two are never open.
    if (h->session != nullptr) {
        tinyasr_session_free(h->session);
        h->session = nullptr;
    }
    // A session needs its language before any audio arrives, so tinylid cannot
    // pick it here; empty falls back to Russian (the project's priority).
    std::string useLang = jstring_to_utf8(env, lang);
    if (useLang.empty()) {
        useLang = "ru";
    }
    // Pin this thread to the big cores before the first session call so the
    // library's worker threads inherit the affinity (tinyasr.h recipe).
    pin_to_big_cores();
    char err[512];
    err[0] = '\0';
    h->session = tinyasr_session_new(h->models, useLang.c_str(), nullptr /*clock*/, 0 /*beam: default*/,
                                     0, err, sizeof(err));
    if (h->session == nullptr) {
        throwIllegal(env, err[0] != '\0' ? err : "tinyasr_session_new failed");
    }
}

extern "C" JNIEXPORT jstring JNICALL
Java_com_pocketpal_TinyAsrModule_nativeSessionPush(JNIEnv* env, jobject, jlong handle, jbyteArray pcm) {
    TinyAsrHandle* h = reinterpret_cast<TinyAsrHandle*>(handle);
    if (h == nullptr || h->session == nullptr) {
        throwIllegal(env, "no TinyASR session open");
        return nullptr;
    }
    std::vector<float> audio = decode_pcm16(env, pcm);
    const char* events = tinyasr_session_push(h->session, audio.data(), audio.size());
    // UTF-8 JSON; the library returns NULL only when it has nothing to report.
    return env->NewStringUTF(events != nullptr ? events : "[]");
}

extern "C" JNIEXPORT jstring JNICALL
Java_com_pocketpal_TinyAsrModule_nativeSessionFinish(JNIEnv* env, jobject, jlong handle) {
    TinyAsrHandle* h = reinterpret_cast<TinyAsrHandle*>(handle);
    if (h == nullptr || h->session == nullptr) {
        throwIllegal(env, "no TinyASR session open");
        return nullptr;
    }
    const char* events = tinyasr_session_finish(h->session);
    return env->NewStringUTF(events != nullptr ? events : "[]");
}

extern "C" JNIEXPORT void JNICALL
Java_com_pocketpal_TinyAsrModule_nativeSessionFree(JNIEnv*, jobject, jlong handle) {
    TinyAsrHandle* h = reinterpret_cast<TinyAsrHandle*>(handle);
    if (h != nullptr && h->session != nullptr) {
        tinyasr_session_free(h->session);
        h->session = nullptr;
    }
}

extern "C" JNIEXPORT void JNICALL
Java_com_pocketpal_TinyAsrModule_nativeSessionSetContext(JNIEnv* env, jobject, jlong handle, jstring title,
                                                         jstring description, jstring caption, jfloat score) {
    TinyAsrHandle* h = reinterpret_cast<TinyAsrHandle*>(handle);
    if (h == nullptr || h->session == nullptr) {
        return;  // Biasing without a session is a no-op, not an error.
    }
    std::string t = jstring_to_utf8(env, title);
    std::string d = jstring_to_utf8(env, description);
    std::string c = jstring_to_utf8(env, caption);
    tinyasr_session_set_context(h->session,
                                t.empty() ? nullptr : t.c_str(),
                                d.empty() ? nullptr : d.c_str(),
                                c.empty() ? nullptr : c.c_str(),
                                score);
}

extern "C" JNIEXPORT void JNICALL
Java_com_pocketpal_TinyAsrModule_nativeRelease(JNIEnv*, jobject, jlong handle) {
    TinyAsrHandle* h = reinterpret_cast<TinyAsrHandle*>(handle);
    if (h == nullptr) {
        return;
    }
    if (h->session != nullptr) {
        tinyasr_session_free(h->session);
        h->session = nullptr;
    }
    if (h->lid != nullptr) {
        tinylid_free(h->lid);
    }
    if (h->models != nullptr) {
        tinyasr_free(h->models);
    }
    delete h;
}

#else  // !TINYASR_ENABLED — no prebuilt libtinyasr.a for this ABI.

extern "C" JNIEXPORT jboolean JNICALL
Java_com_pocketpal_TinyAsrModule_nativeIsAvailable(JNIEnv*, jobject) {
    return JNI_FALSE;
}

extern "C" JNIEXPORT jlong JNICALL
Java_com_pocketpal_TinyAsrModule_nativeLoad(JNIEnv* env, jobject, jstring, jstring, jstring, jstring) {
    throwIllegal(env, "TinyASR engine is not built into this APK");
    return 0;
}

extern "C" JNIEXPORT jstring JNICALL
Java_com_pocketpal_TinyAsrModule_nativeTranscribe(JNIEnv* env, jobject, jlong, jbyteArray, jstring, jstring) {
    throwIllegal(env, "TinyASR engine is not built into this APK");
    return nullptr;
}

extern "C" JNIEXPORT void JNICALL
Java_com_pocketpal_TinyAsrModule_nativeCancel(JNIEnv*, jobject, jlong) {}

extern "C" JNIEXPORT void JNICALL
Java_com_pocketpal_TinyAsrModule_nativeSessionNew(JNIEnv* env, jobject, jlong, jstring) {
    throwIllegal(env, "TinyASR engine is not built into this APK");
}

extern "C" JNIEXPORT jstring JNICALL
Java_com_pocketpal_TinyAsrModule_nativeSessionPush(JNIEnv* env, jobject, jlong, jbyteArray) {
    throwIllegal(env, "TinyASR engine is not built into this APK");
    return nullptr;
}

extern "C" JNIEXPORT jstring JNICALL
Java_com_pocketpal_TinyAsrModule_nativeSessionFinish(JNIEnv* env, jobject, jlong) {
    throwIllegal(env, "TinyASR engine is not built into this APK");
    return nullptr;
}

extern "C" JNIEXPORT void JNICALL
Java_com_pocketpal_TinyAsrModule_nativeSessionFree(JNIEnv*, jobject, jlong) {}

extern "C" JNIEXPORT void JNICALL
Java_com_pocketpal_TinyAsrModule_nativeSessionSetContext(JNIEnv*, jobject, jlong, jstring, jstring, jstring,
                                                         jfloat) {}

extern "C" JNIEXPORT void JNICALL
Java_com_pocketpal_TinyAsrModule_nativeRelease(JNIEnv*, jobject, jlong) {}

#endif  // TINYASR_ENABLED
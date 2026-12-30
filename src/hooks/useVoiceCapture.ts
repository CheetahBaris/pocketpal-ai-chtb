import {useCallback, useEffect, useRef} from 'react';
import {Alert, AppState, type AppStateStatus} from 'react-native';

import {fromByteArray, toByteArray} from 'base64-js';
import {when} from 'mobx';
import AudioRecord from '@fugood/react-native-audio-pcm-stream';

import {asrStore, chatSessionStore, uiStore, NEW_SESSION_TITLE} from '../store';
import {
  ASR_BITS_PER_SAMPLE,
  ASR_CHANNELS,
  ASR_CHUNK_BYTES,
  ASR_LEVEL_CHUNKS,
  ASR_MAX_RECORD_MS,
  ASR_NO_AUDIO_MS,
  ASR_PROMPT_CHARS,
  ASR_SAMPLE_RATE,
  SpeechSegmenter,
  energyVad,
  inputLevel,
  int16PcmToFloat32,
  tinyAsrEngine,
  whisperAsrEngine,
} from '../services/asr';
import {ensureMicPermission} from '../utils/asrMicPermission';

interface UseVoiceCaptureOptions {
  /** Called with the final transcript; appended to the composer, never sent. */
  onTranscript: (text: string) => void;
  /**
   * Live cumulative text while a TinyASR streaming session decodes (committed
   * words + current partial). The composer replaces its voice-draft tail with
   * it. Absent on the batch paths (whisper, or TinyASR when its session fails
   * to start).
   */
  onVoiceDraft?: (text: string) => void;
  /** Fired once a capture is actually recording, so the composer can reset
   * any previous draft state. */
  onCaptureStart?: () => void;
}

interface UseVoiceCaptureReturn {
  start: () => void;
  stop: () => void;
  cancel: () => void;
}

/** Active chat title for TinyASR context biasing ('' = nothing to bias). */
const activeChatTitle = (): string => {
  const session = chatSessionStore.sessions.find(
    s => s.id === chatSessionStore.activeSessionId,
  );
  if (!session || !session.title || session.title === NEW_SESSION_TITLE) {
    return '';
  }
  return session.title;
};

/** Join captured PCM chunks into one buffer (batch fallback in streaming). */
function concatChunks(chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

/** Tap-to-start, tap-to-stop capture for the composer mic (see context/architecture/asr.md). */
export function useVoiceCapture(
  options: UseVoiceCaptureOptions,
): UseVoiceCaptureReturn {
  const {onTranscript} = options;

  const recordingRef = useRef(false);
  // Only the instance that started the capture cancels it on unmount.
  const ownsCaptureRef = useRef(false);
  // Bumped by start, cancel and unmount; work from an older session drops its
  // result instead of writing capture state.
  const sessionRef = useRef(0);
  const segmenterRef = useRef<SpeechSegmenter | null>(null);
  const engineQueueRef = useRef<Promise<void>>(Promise.resolve());
  const textsRef = useRef<string[]>([]);
  // Streaming mode keeps the whole recording here as a batch-fallback buffer.
  const utteranceChunksRef = useRef<Uint8Array[]>([]);
  const failedRef = useRef(false);
  const listenerRef = useRef<{remove: () => void} | null>(null);
  const chatWaitRef = useRef<(Promise<void> & {cancel(): void}) | null>(null);
  const maxTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const noAudioTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onTranscriptRef = useRef(onTranscript);
  onTranscriptRef.current = onTranscript;
  const onVoiceDraftRef = useRef(options.onVoiceDraft);
  onVoiceDraftRef.current = options.onVoiceDraft;
  const onCaptureStartRef = useRef(options.onCaptureStart);
  onCaptureStartRef.current = options.onCaptureStart;
  // True while this capture decodes through a live TinyASR session; the
  // segmenter stays null and chunks are fed to the session as they arrive.
  const streamingRef = useRef(false);
  const startRef = useRef(() => {});

  const enqueueEngine = useCallback((work: () => Promise<void>) => {
    engineQueueRef.current = engineQueueRef.current.then(work).catch(err => {
      console.warn('[useVoiceCapture] engine work failed:', err);
    });
  }, []);

  const releaseEngine = useCallback(() => {
    enqueueEngine(() =>
      asrStore.selectedEngine === 'tinyasr'
        ? tinyAsrEngine.release()
        : whisperAsrEngine.release(),
    );
  }, [enqueueEngine]);

  const transcribeSegment = useCallback(
    (pcm: Uint8Array, session: number) => {
      enqueueEngine(async () => {
        if (session !== sessionRef.current) {
          return;
        }
        if (asrStore.chatBusyOnCpu) {
          asrStore.setWaitingForChat(true);
          const wait = when(() => !asrStore.chatBusyOnCpu);
          chatWaitRef.current = wait;
          try {
            await wait;
          } catch {
            return;
          } finally {
            chatWaitRef.current = null;
            if (session === sessionRef.current) {
              asrStore.setWaitingForChat(false);
            }
          }
          if (session !== sessionRef.current) {
            return;
          }
        }
        const prompt = textsRef.current.join(' ').slice(-ASR_PROMPT_CHARS);
        const fixedLanguage = asrStore.spokenLanguage;
        const engine =
          asrStore.selectedEngine === 'tinyasr'
            ? tinyAsrEngine
            : whisperAsrEngine;
        try {
          const {text, language} = await engine.transcribe(fromByteArray(pcm), {
            tier: asrStore.selectedTier,
            language: fixedLanguage ?? undefined,
            prompt: prompt || undefined,
          });
          if (session === sessionRef.current && text.length > 0) {
            textsRef.current.push(text);
            // Save only a detected language, so a reset during the decode
            // holds, and only from speech at the fixed -40 dBFS floor, so a
            // quiet TV or room noise can't set it for later recordings.
            if (
              !fixedLanguage &&
              !asrStore.spokenLanguage &&
              language &&
              energyVad(int16PcmToFloat32(pcm)).passed
            ) {
              asrStore.setSpokenLanguage(language);
            }
          }
        } catch (err) {
          if (session === sessionRef.current) {
            console.warn('[useVoiceCapture] transcribe failed:', err);
            failedRef.current = true;
          }
        }
      });
    },
    [enqueueEngine],
  );

  /** Feeds one captured chunk to the open TinyASR session (streaming mode). */
  const feedStreaming = useCallback(
    (pcm: Uint8Array, session: number) => {
      enqueueEngine(async () => {
        if (session !== sessionRef.current || !streamingRef.current) {
          return;
        }
        try {
          const res = await tinyAsrEngine.feedSession(pcm);
          if (session !== sessionRef.current) {
            return;
          }
          const draft = res.partial
            ? `${res.committed} ${res.partial}`.trim()
            : res.committed;
          if (draft) {
            onVoiceDraftRef.current?.(draft);
          }
        } catch (err) {
          if (session === sessionRef.current) {
            console.warn('[useVoiceCapture] streaming feed failed:', err);
            failedRef.current = true;
          }
        }
      });
    },
    [enqueueEngine],
  );

  const teardownCapture = useCallback(() => {
    recordingRef.current = false;
    if (maxTimerRef.current) {
      clearTimeout(maxTimerRef.current);
      maxTimerRef.current = null;
    }
    if (noAudioTimerRef.current) {
      clearTimeout(noAudioTimerRef.current);
      noAudioTimerRef.current = null;
    }
    listenerRef.current?.remove();
    listenerRef.current = null;
    // Native stop() returns the bare native value (effectively void on both
    // platforms; the .d.ts Promise<string> type is wrong). Wrap so a synchronous
    // undefined return can't throw and abort teardown.
    Promise.resolve(AudioRecord.stop()).catch(() => {});
  }, []);

  const finish = useCallback(
    async (session: number) => {
      if (!recordingRef.current || session !== sessionRef.current) {
        return;
      }
      teardownCapture();
      // Streaming mode: the session's final decode is the transcript; the
      // batch pass below is the fallback when it produced nothing.
      if (streamingRef.current) {
        // Drain queued chunk feeds first: they must land while the session is
        // still open (finish drops streamingRef, which would discard them).
        await engineQueueRef.current;
        streamingRef.current = false;
        asrStore.setCaptureState('transcribing');
        let streamedText = '';
        try {
          const res = await tinyAsrEngine.endSession();
          streamedText = `${res.committed} ${res.partial}`.trim();
        } catch (err) {
          console.warn('[useVoiceCapture] session finish failed:', err);
        }
        if (streamedText) {
          if (session !== sessionRef.current) {
            return;
          }
          releaseEngine();
          asrStore.resetCapture();
          onTranscriptRef.current(streamedText);
          return;
        }
        const chunks = utteranceChunksRef.current;
        utteranceChunksRef.current = [];
        if (chunks.length > 0) {
          transcribeSegment(concatChunks(chunks), session);
        }
      }
      const tail = segmenterRef.current?.flush();
      segmenterRef.current = null;
      if (tail) {
        transcribeSegment(tail, session);
      }

      asrStore.setCaptureState('transcribing');
      await engineQueueRef.current;
      if (session !== sessionRef.current) {
        return;
      }
      releaseEngine();
      const text = textsRef.current.join(' ');
      if (failedRef.current && text.length === 0) {
        asrStore.setError('transcribe_failed');
        return;
      }
      asrStore.resetCapture();
      if (text.length > 0) {
        onTranscriptRef.current(text);
      }
      if (failedRef.current) {
        asrStore.setError('transcript_partial');
      }
    },
    [releaseEngine, teardownCapture, transcribeSegment],
  );

  const start = useCallback(() => {
    if (!asrStore.asrAvailable || !asrStore.isCaptureReady) {
      return;
    }
    // Ignore a re-entrant start while a capture is starting, live or being
    // transcribed — a second start would overwrite listenerRef/maxTimerRef and
    // leak them. 'error' is a resting state, so a retry right after one works.
    if (
      recordingRef.current ||
      (asrStore.captureState !== 'idle' && asrStore.captureState !== 'error')
    ) {
      return;
    }
    const session = ++sessionRef.current;
    asrStore.setCaptureState('requesting_perm');
    ownsCaptureRef.current = true;
    when(
      () =>
        asrStore.captureState === 'idle' || asrStore.captureState === 'error',
      () => {
        ownsCaptureRef.current = false;
      },
    );
    (async () => {
      const fit = await asrStore.captureMemoryFit();
      if (session !== sessionRef.current) {
        return;
      }
      if (fit.status === 'wont_fit') {
        asrStore.setError('insufficient_memory');
        return;
      }
      if (fit.status === 'tight') {
        asrStore.resetCapture();
        const l10n = uiStore.l10n;
        Alert.alert(
          l10n.voiceInput.memoryAlertTitle,
          l10n.voiceInput.memoryAlertBody,
          [
            {text: l10n.common.cancel, style: 'cancel'},
            {
              text: l10n.voiceInput.memoryAlertTryAnyway,
              onPress: () => {
                if (session !== sessionRef.current) {
                  return;
                }
                asrStore.acceptCaptureMemory(fit.neededBytes);
                startRef.current();
              },
            },
          ],
          {cancelable: true},
        );
        return;
      }
      let result;
      try {
        result = await ensureMicPermission();
      } catch (err) {
        console.warn('[useVoiceCapture] permission check failed:', err);
        result = 'denied' as const;
      }
      if (session !== sessionRef.current) {
        return;
      }
      if (result === 'blocked') {
        asrStore.setError('permission_blocked');
        return;
      }
      if (result !== 'granted') {
        asrStore.setError('permission_denied');
        return;
      }
      try {
        await AudioRecord.init({
          sampleRate: ASR_SAMPLE_RATE,
          channels: ASR_CHANNELS,
          bitsPerSample: ASR_BITS_PER_SAMPLE,
          bufferSize: ASR_CHUNK_BYTES,
          wavFile: '',
        });
      } catch (err) {
        console.warn('[useVoiceCapture] audio init failed:', err);
        if (session === sessionRef.current) {
          asrStore.setError('transcribe_failed');
        }
        return;
      }
      if (session !== sessionRef.current) {
        return;
      }
      textsRef.current = [];
      failedRef.current = false;
      utteranceChunksRef.current = [];
      // TinyASR streaming: a live session decodes chunks as they arrive and
      // the composer shows the draft. Falls back to the batch path below when
      // the session cannot start.
      if (asrStore.selectedEngine === 'tinyasr') {
        try {
          await tinyAsrEngine.beginSession(
            asrStore.spokenLanguage ?? undefined,
          );
          if (session !== sessionRef.current) {
            await tinyAsrEngine.cancelSession().catch(() => {});
            return;
          }
          streamingRef.current = true;
          onCaptureStartRef.current?.();
          await tinyAsrEngine.setSessionContext(activeChatTitle());
        } catch (err) {
          console.warn(
            '[useVoiceCapture] session start failed, using batch:',
            err,
          );
        }
      }
      segmenterRef.current = streamingRef.current
        ? null
        : new SpeechSegmenter(pcm => transcribeSegment(pcm, session));
      recordingRef.current = true;
      let chunkCount = 0;
      let peakLevel = 0;
      listenerRef.current = AudioRecord.on('data', (chunk: string) => {
        if (recordingRef.current) {
          const bytes = toByteArray(chunk);
          if (streamingRef.current) {
            utteranceChunksRef.current.push(bytes);
            feedStreaming(bytes, session);
          } else {
            segmenterRef.current?.push(bytes);
          }
          peakLevel = Math.max(peakLevel, inputLevel(int16PcmToFloat32(bytes)));
          if (++chunkCount % ASR_LEVEL_CHUNKS === 0) {
            asrStore.pushInputLevel(peakLevel);
            peakLevel = 0;
          }
        }
      });
      AudioRecord.start();
      asrStore.setCaptureState('recording');
      maxTimerRef.current = setTimeout(() => {
        // Reaching the cap ends capture as if the user tapped stop.
        finish(session).catch(() => {});
      }, ASR_MAX_RECORD_MS);
      noAudioTimerRef.current = setTimeout(() => {
        noAudioTimerRef.current = null;
        if (chunkCount === 0 && session === sessionRef.current) {
          teardownCapture();
          segmenterRef.current = null;
          if (streamingRef.current) {
            streamingRef.current = false;
            tinyAsrEngine.cancelSession().catch(() => {});
          }
          asrStore.setError('mic_unavailable');
        }
      }, ASR_NO_AUDIO_MS);
    })();
  }, [feedStreaming, finish, teardownCapture, transcribeSegment]);
  startRef.current = start;

  const stop = useCallback(() => {
    finish(sessionRef.current).catch(() => {});
  }, [finish]);

  const cancel = useCallback(() => {
    sessionRef.current++;
    if (recordingRef.current) {
      teardownCapture();
    }
    segmenterRef.current = null;
    if (streamingRef.current) {
      streamingRef.current = false;
      tinyAsrEngine.cancelSession().catch(err => {
        console.warn('[useVoiceCapture] cancel session failed:', err);
      });
    }
    utteranceChunksRef.current = [];
    chatWaitRef.current?.cancel();
    const engine =
      asrStore.selectedEngine === 'tinyasr' ? tinyAsrEngine : whisperAsrEngine;
    engine.cancelTranscription().catch(err => {
      console.warn('[useVoiceCapture] cancel transcription failed:', err);
    });
    releaseEngine();
    asrStore.resetCapture();
  }, [releaseEngine, teardownCapture]);

  // Release capture on background and unmount so the mic is never leaked.
  useEffect(() => {
    const session = sessionRef;
    const sub = AppState.addEventListener('change', (next: AppStateStatus) => {
      if (next === 'background' && recordingRef.current) {
        stop();
      }
    });
    return () => {
      sub.remove();
      if (recordingRef.current || ownsCaptureRef.current) {
        cancel();
      } else {
        session.current++;
      }
    };
  }, [cancel, stop]);

  return {start, stop, cancel};
}

# Rana: a voice agent for clinic appointment booking

A small real-time voice agent. A caller phones **Rana Clinic**, talks to Rana the receptionist in English or Hindi, and books an appointment. It was built for the RANA AI demo task "Fast, natural turn-taking": streaming speech-to-text, LLM and text-to-speech, interruptions, and per-stage latency.

> **The booking is mocked.** Rana offers free slots from a list generated from today's date and confirms one out loud. Nothing is stored.

## How it works

```
 terminal client                     Node server (deepgramStt.ts)                  providers
┌───────────────┐   16 kHz audio    ┌───────────────────────────────┐
│ microphone    │ ────────────────▶ │ /ws WebSocket                 │ ───────────▶ Deepgram Flux (STT)
│ (ffmpeg)      │                   │                               │ ◀─ transcript, "turn ended"
│               │                   │ clinic prompt + history       │ ───────────▶ Groq gpt-oss-120b (LLM)
│ speakers      │ ◀──────────────── │ split into sentences          │ ◀─ tokens, streamed
│ (Web Audio)   │   voice audio     │ sentence → ElevenLabs         │ ───────────▶ ElevenLabs Flash v2.5 (TTS)
└───────────────┘   + JSON events   └───────────────────────────────┘ ◀─ audio, streamed
```

**One turn, step by step**
1. The client streams microphone audio to the server, which forwards it to Deepgram as it arrives.
2. Deepgram sends live transcripts and an `EndOfTurn` event when it decides the caller has finished.
3. The server sends the transcript, the chat history and the clinic prompt to Groq and streams the reply back token by token.
4. A sentence splitter (`sentences.ts`) releases each finished sentence immediately, and the server sends it to ElevenLabs while the model is still writing the next one.
5. ElevenLabs returns audio chunks, which the server forwards to the client, which plays them as they arrive. The first audio therefore plays long before the full reply exists.

**Interruptions (barge-in).** When Deepgram reports that the caller started speaking (`StartOfTurn`), the server aborts the Groq stream, closes the ElevenLabs socket, and tells the client to stop playback at once.

**Failures do not crash the call.** If Groq errors or returns nothing, the client gets a polite `reply_error` message. If ElevenLabs fails, the reply is still shown as text and the client gets a `tts_error` message.

## Models

| Stage | Model and settings | Why |
|---|---|---|
| Speech to text | Deepgram Flux `flux-general-multi`, 16 kHz, `eot_threshold` 0.7, `language_hint` English and Hindi | Streams, detects end of turn itself, and covers English and Hindi |
| LLM | Groq `openai/gpt-oss-120b`, `reasoning_effort` low, streamed | Very fast inference and a free tier. `gpt-oss-20b` was faster in an earlier test, but its free daily quota ran out, so 120b is used. |
| Text to speech | ElevenLabs `eleven_flash_v2_5` over WebSocket, `pcm_16000` | Supports Hindi, streams text in and audio out, and has low latency |

## Run it

Requirements: Node 24 (what this was built and tested on), API keys for Deepgram, Groq and ElevenLabs, and **Windows** for the terminal client (see Known limitations).

```bash
npm install
cp .env.example .env        # on PowerShell: copy .env.example .env. Then put your three keys in .env
npm start                   # terminal 1: the server on port 3000
npm run client              # terminal 2: microphone and speakers
```

`npm install` downloads a bundled ffmpeg through `ffmpeg-static`. If your npm blocks install scripts, install ffmpeg yourself and set `FFMPEG_PATH`.

Use **headphones**. Otherwise Rana's own voice reaches the microphone and counts as the caller interrupting.

Say something like "Hi, I want to book an appointment for tomorrow". The server terminal shows the live transcript (`[live]`, `[final]`), Rana's reply, and one `[latency]` line per turn. Press Ctrl+C in the client when you are done: the server then prints the latency summary.

### Settings

| Variable | Where | Meaning |
|---|---|---|
| `DEEPGRAM_API_KEY`, `GROQ_API_KEY`, `ELEVENLABS_API_KEY` | server | Required |
| `PORT` | server | Server port, default 3000 |
| `ELEVENLABS_MODEL_ID` | server | Default `eleven_flash_v2_5` |
| `SPEECH_LOUDNESS` | server | Loudness (0 to 32768) that counts as speech in the latency measurement, default 500 |
| `WS_URL` | client | Server address, default `ws://localhost:3000/ws` |
| `MIC_DEVICE` | client | Microphone name, as listed by Windows. Default is the first one found. |
| `FFMPEG_PATH` | client | Use this ffmpeg instead of the bundled one |
| `HALF_DUPLEX=1` | client | Mute the microphone while Rana speaks. It stops self-interruption, but the caller can no longer interrupt by voice. |

The voice is set in `elevenlabsTts.ts` and the LLM in `groqBrain.ts`.

## The clinic use case (`clinic.ts`)

Everything specific to the business is in one file, and the voice pipeline knows nothing about clinics.
- **Clinic and doctors:** Rana Clinic, open Monday to Saturday, 10 AM to 6 PM. Dr. Sricharan (General Physician) and Dr. Rao (Dermatologist).
- **Slots:** generated for the next three working days from today's date (Sundays skipped). Today's slots are only offered if they start at least an hour from now. Times are written the way they are spoken ("eleven thirty AM") so the voice reads them naturally.
- **Call flow:** greet, find the reason and the right doctor, offer at most two slots, ask for the name only after a slot is chosen, repeat the details and confirm.
- **Rules:** never invent a slot, fee or timing; no diagnosis or medicine advice; for an emergency, tell the caller to call 112 and stop booking; cancelling or rescheduling goes to the front desk; unrelated questions are redirected to booking.

The generic voice rules (short spoken replies, no markdown, mirror the caller's language and script) are in `groqBrain.ts`.

## Latency

Each turn is timed at five moments with a monotonic clock (`performance.now()`):

```
caller stops ──▶ turn ended ──▶ first LLM word ──▶ first full sentence ──▶ first audio byte
      └── stt ───────┘└──── llm ─────────┘└──── sentence ──────┘└──────── tts ───────────┘
```

| Stage | Meaning |
|---|---|
| `stt` | Caller stops talking until Deepgram says the turn ended. It includes the silence Deepgram waits for (`eot_threshold`), transcription and network. |
| `llm` | Turn ended until the first LLM word |
| `sentence` | First LLM word until the first complete sentence |
| `tts` | Sentence sent to ElevenLabs until the first audio byte |
| `total` | The four added up: what the caller waits. It does not include playback start (about 50 ms). |

The end of speech is found by checking the loudness of each incoming audio chunk (`latency.ts`), because Deepgram does not report it. A turn where no chunk was loud enough is skipped with a warning instead of recording a wrong number. Only turns that reached first audio are counted, so interrupted and failed turns are left out. The code is `latency.ts`, about 70 lines.

**Sample from one live session** (9 turns, `gpt-oss-120b`, laptop in India). This was taken before the `stt` stage was added, so `total` here excludes it:

| Stage | p50 | p95 |
|---|---|---|
| llm | 732 ms | 1023 ms |
| sentence | 21 ms | 59 ms |
| tts | 194 ms | 246 ms |
| total without stt | 918 ms | 1234 ms |

In an earlier replay test the silence-wait part of `stt` was about 0.5 to 0.6 s, so the caller hears roughly 1.5 s at p50. Nine turns is too few for a reliable p95. Run your own session to get current numbers.

**What I would cut first to reach about one second** (estimates, to be re-measured one change at a time):
1. **LLM first word.** Use a faster, smaller model, shorten the prompt (about 1,100 tokens, re-sent every turn), trim the chat history, and put the static text first so the provider's prompt cache can help.
2. **Endpointing.** Lower `eot_threshold`, or use Deepgram's early end-of-turn event to start the LLM before the turn is certain. The cost is extra LLM calls.
3. **Network.** Run the server closer to the providers, after measuring on a real phone path.

Sentence building (about 20 ms) and the ElevenLabs connection (opened in parallel with the LLM) are not worth touching.

## Task checklist

| Requirement | Status |
|---|---|
| Streaming STT → LLM → TTS loop | Done |
| Clinic appointment booking | Done, with mocked slots |
| English or Hindi | Done. Telugu is not covered. |
| Handle interruptions | Done: the caller can talk over Rana and she stops |
| **Don't stop for a caller's "hmm"** | **Not done yet.** Today any speech interrupts Rana. |
| Per-stage latency p50 and p95 | Done: stt, llm, sentence and tts |
| Note on getting to about one second | The "Latency" section above |

## Files

| File | Role |
|---|---|
| `deepgramStt.ts` | The server: WebSocket endpoint, Deepgram connection, the reply loop, interruptions |
| `groqBrain.ts` | Streams the LLM reply and holds the generic voice rules |
| `clinic.ts` | The use case: clinic facts, mock slots, call flow and rules |
| `elevenlabsTts.ts` | Text to speech over a WebSocket, one connection per reply |
| `sentences.ts` | Cuts the token stream into sentences so speech can start early |
| `latency.ts` | Stage timing and the p50 / p95 summary |
| `terminalMic/clientMicrophone.ts` | Test client: microphone capture through ffmpeg, sends audio, prints transcript and reply |
| `terminalMic/audioPlayer.ts` | Test client: plays the returned 16 kHz audio without gaps and stops on interruption |

### WebSocket protocol (`/ws`)

The client sends raw 16 kHz, 16-bit mono audio as binary frames. The server sends binary frames (voice audio, 16 kHz, 16-bit mono) and JSON events: `transcript`, `reply_delta`, `reply_end`, `reply_cancel`, `stop_audio`, `reply_error`, `tts_error`.

## Known limitations

- **No "hmm" handling.** Any sound from the caller interrupts Rana, including a filler or room noise.
- **Hinglish can drift.** Language mirroring is done by the prompt only. A Roman-letter Hinglish caller sometimes gets Devanagari or English back. A production fix would be an explicit language-detection step. Hindi in Devanagari is more reliable.
- **The terminal client is Windows only** (ffmpeg `dshow` capture). The server is not tied to Windows.
- **Echo.** Without headphones the agent can interrupt itself.
- **Free-tier limits.** Groq's free tier allows about 100 requests a day per model, so long demos can hit a limit. The caller then sees a polite error message instead of a crash.
- **Chat history is never trimmed**, and after an interruption it keeps words the caller never heard.
- **`/ws` has no authentication** and listens on all interfaces. The audio that arrives before Deepgram connects is buffered without a limit.
- **Phone-line audio (8 kHz) is not handled.** The agent expects 16 kHz audio.
- **The booking is mocked:** slots are not stored or removed.
- **Speech recognition mistakes** happen, mostly on names and mixed-language phrases, and are not corrected.

## Next steps

1. Filler handling: ignore "hmm", "uh-huh" and "okay" while Rana is speaking, and interrupt her only on real words.
2. Lower the first-word delay: faster model, shorter prompt, trimmed history, early end-of-turn.
3. Real booking through tool calls against a calendar, measuring the extra LLM round trip.
4. Split the reply loop out of `deepgramStt.ts` into its own module and rename the server entry.

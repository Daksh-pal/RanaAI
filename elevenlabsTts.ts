// ElevenLabs real-time text-to-speech over WebSocket.
//
// One TtsStream = one WebSocket = one assistant reply:
//   startTtsStream() -> sendText(sentence) ... -> finish()        text goes in
//                    -> onAudio(pcm chunk) ... -> onDone()        speech comes out
// cancel() drops the connection immediately (used when the user interrupts).


import "dotenv/config";
import WebSocket from "ws";

const VOICE_ID = "hpp4J3VqNfWAUOO0d1Us";
// eleven_v3 / eleven_v4 are not supported on this endpoint.
const MODEL_ID = process.env.ELEVENLABS_MODEL_ID ?? "eleven_flash_v2_5";
// Raw 16-bit little-endian mono PCM at 16 kHz. The client's audioPlayer.ts must use the same rate.
const OUTPUT_FORMAT = "pcm_16000";

export const TTS_ERROR_MESSAGE =
    "Voice output is unavailable right now, so the reply is shown as text only. Please check the server logs for details.";

export interface TtsHandlers {
    /** A chunk of raw PCM audio (16-bit LE, mono, 16 kHz), in playback order. */
    onAudio(chunk: Buffer): void;
    /** All audio for this reply has been delivered. */
    onDone(): void;
    /** The connection failed or was closed unexpectedly. No further callbacks follow. */
    onError(error: Error): void;
}

export interface TtsStream {
    /** Queue text to be spoken. `flush` makes ElevenLabs generate it now instead of waiting for more text. */
    sendText(text: string, options?: { flush?: boolean }): void;
    /** No more text is coming; ElevenLabs speaks whatever is left, then ends the stream. */
    finish(): void;
    /** Stop immediately and discard any audio still on its way. No further callbacks follow. */
    cancel(): void;
}

/** Throws if ELEVENLABS_API_KEY is missing, so callers can fall back to text-only replies. */
export function startTtsStream(handlers: TtsHandlers): TtsStream {
    const apiKey = process.env.ELEVENLABS_API_KEY;
    if (!apiKey) throw new Error("Missing ELEVENLABS_API_KEY in .env");

    const query = new URLSearchParams({ model_id: MODEL_ID, output_format: OUTPUT_FORMAT });
    const url = `wss://api.elevenlabs.io/v1/text-to-speech/${VOICE_ID}/stream-input?${query}`;
    const ws = new WebSocket(url, { headers: { "xi-api-key": apiKey }, handshakeTimeout: 10_000 });

    // Once true (finished, failed or cancelled), every later event is ignored.
    let ended = false;
    const settle = (callback: () => void) => {
        if (ended) return;
        ended = true;
        callback();
    };

    // Text queued before the socket is open (the connection takes a moment) is sent in order on open.
    const outbox: string[] = [];
    const send = (payload: object) => {
        if (ended) return;
        const data = JSON.stringify(payload);
        if (ws.readyState === WebSocket.OPEN) ws.send(data);
        else outbox.push(data);
    };


    ws.on("error", (error) => settle(() => handlers.onError(error)));

    ws.on("open", () => {
        // The first message must be a single space, plus the voice settings.
        ws.send(JSON.stringify({ text: " ", voice_settings: { stability: 0.5, similarity_boost: 0.8 } }));
        for (const data of outbox.splice(0)) ws.send(data);
    });

    ws.on("message", (raw) => {
        if (ended) return;
        let message: { audio?: string; isFinal?: boolean; error?: string; message?: string };
        try {
            message = JSON.parse(raw.toString());
        } catch {
            return; // not JSON, ignore
        }

        // The error format isn't documented on the docs page, so check the likely fields.
        if (message.error) {
            return settle(() => handlers.onError(new Error(`ElevenLabs: ${message.error} ${message.message ?? ""}`.trim())));
        }
        if (message.audio) handlers.onAudio(Buffer.from(message.audio, "base64"));
        if (message.isFinal) {
            settle(handlers.onDone);
            ws.close();
        }
    });

    ws.on("close", (code, reason) => {
        // 1000 = normal close, 1005 = closed without a status code. Anything else means we got cut off.
        const normal = code === 1000 || code === 1005;
        settle(() =>
            normal
                ? handlers.onDone()
                : handlers.onError(new Error(`ElevenLabs closed the connection (${code}) ${reason.toString()}`.trim()))
        );
    });

    return {
        sendText(text, { flush = false } = {}) {
            if (!text.trim()) return;
            // A trailing space tells ElevenLabs the next text continues smoothly from this one.
            send({ text: text.endsWith(" ") ? text : `${text} `, flush });
        },
        finish() {
            send({ text: "" }); // an empty string ends the stream
        },
        cancel() {
            if (ended) return;
            ended = true;
            ws.terminate(); // hard close, no waiting for buffered text to be generated
        },
    };
}

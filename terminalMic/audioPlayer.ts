// Plays raw PCM audio chunks as they arrive from the server, through the default speakers.
// Uses node-web-audio-api (prebuilt binaries, nothing to install): each chunk becomes a small audio
// buffer scheduled to start exactly when the previous one ends, so playback is gapless.

import { AudioContext, type AudioBufferSourceNode } from "node-web-audio-api";

// Must match OUTPUT_FORMAT in elevenlabsTts.ts (pcm_16000).
const SAMPLE_RATE = 16000;
// Small head start for the first chunk so playback doesn't glitch before more data arrives.
const START_DELAY_SECONDS = 0.05;

export class PcmPlayer {
    private readonly context = new AudioContext({ sampleRate: SAMPLE_RATE, latencyHint: "interactive" });
    private readonly playing = new Set<AudioBufferSourceNode>();
    private nextStartTime = 0;
    private leftoverByte: Buffer | null = null; // a 16-bit sample can be split across two chunks

    /** Queue a chunk of 16-bit little-endian mono PCM. */
    enqueue(chunk: Buffer): void {
        let data = this.leftoverByte ? Buffer.concat([this.leftoverByte, chunk]) : chunk;
        this.leftoverByte = null;
        if (data.length % 2 === 1) {
            this.leftoverByte = data.subarray(data.length - 1);
            data = data.subarray(0, data.length - 1);
        }
        if (data.length === 0) return;

        const sampleCount = data.length / 2;
        const samples = new Float32Array(sampleCount);
        for (let i = 0; i < sampleCount; i++) samples[i] = data.readInt16LE(i * 2) / 32768;

        const buffer = this.context.createBuffer(1, sampleCount, SAMPLE_RATE);
        buffer.copyToChannel(samples, 0);

        const source = this.context.createBufferSource();
        source.buffer = buffer;
        source.connect(this.context.destination);

        // Start right after the previous chunk; if we fell behind (a late chunk), start as soon as possible.
        const startAt = Math.max(this.context.currentTime + START_DELAY_SECONDS, this.nextStartTime);
        source.start(startAt);
        this.nextStartTime = startAt + buffer.duration;

        this.playing.add(source);
        source.onended = () => this.playing.delete(source);
    }

    /** Silence immediately and discard everything queued (the user interrupted). */
    stop(): void {
        for (const source of this.playing) {
            try {
                source.stop();
            } catch {
                // already finished
            }
            source.disconnect();
        }
        this.playing.clear();
        this.nextStartTime = 0;
        this.leftoverByte = null;
    }

    /** True while queued audio is still audible. */
    get isPlaying(): boolean {
        return this.context.currentTime < this.nextStartTime;
    }

    close(): void {
        this.stop();
        void this.context.close();
    }
}

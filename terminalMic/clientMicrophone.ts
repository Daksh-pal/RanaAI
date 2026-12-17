import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import ffmpegStatic from "ffmpeg-static";
import WebSocket from "ws";
import { PcmPlayer } from "./audioPlayer";

const WS_URL = process.env.WS_URL ?? "ws://localhost:3000/ws";

// Use headphones: otherwise the microphone hears Rana's voice and treats it as you speaking,
// so she interrupts herself. HALF_DUPLEX=1 mutes the mic while she talks (no voice interrupting then).
const HALF_DUPLEX = process.env.HALF_DUPLEX === "1";

// Speaker output. If there is no audio device, keep running with text only.
let player: PcmPlayer | null = null;
try {
    player = new PcmPlayer();
} catch (error) {
    console.error(`Audio output unavailable (${(error as Error).message}); replies will be text only.`);
}

// The server tells Deepgram "linear16, 16000 Hz", so we MUST send exactly that:
// raw 16-bit little-endian PCM, 16 kHz, mono, no file header.
const SAMPLE_RATE = 16000;

// 1) Find an ffmpeg binary: explicit env var > bundled ffmpeg-static > one on PATH.
function findFfmpeg(): string {
    if (process.env.FFMPEG_PATH) return process.env.FFMPEG_PATH;
    const bundled = ffmpegStatic as unknown as string | null; // typings differ between CJS/ESM resolution
    if (bundled && existsSync(bundled)) return bundled;
    return "ffmpeg";
}
const FFMPEG = findFfmpeg();

// 2) Pick the microphone. Windows exposes mics through "dshow"; ffmpeg can list them.
function findMicName(): string {
    if (process.env.MIC_DEVICE) return process.env.MIC_DEVICE;

    const res = spawnSync(FFMPEG, ["-hide_banner", "-list_devices", "true", "-f", "dshow", "-i", "dummy"], {
        encoding: "utf8",
    });

    if (res.error) {
        console.error(`Could not run ffmpeg (${FFMPEG}): ${res.error.message}\n`);
        process.exit(1);
    }
    // The device list is printed on stderr, e.g.:  [dshow @ 000] "Microphone (Realtek Audio)" (audio)
    const names = [...(res.stderr ?? "").matchAll(/"([^"]+)"\s+\(audio\)/g)].map((m) => m[1]!);
    if (names.length === 0) {
        console.error("No microphone found. Check Windows sound settings, or set MIC_DEVICE manually.");
        process.exit(1);
    }
    console.log(`Microphones found: ${names.join(" | ")}`);
    return names[0]!;
}

const micName = findMicName();
console.log(`Using mic: ${micName}`);

// 3) Open the WebSocket to our server. We only start the mic once it is open,
//    so no audio is produced before there is somewhere to send it.
const ws = new WebSocket(WS_URL);
let ffmpeg: ReturnType<typeof spawn> | undefined;

ws.on("open", () => {
    console.log(`Connected to ${WS_URL}. Speak now (Ctrl+C to stop).\n`);

    ffmpeg = spawn(
        FFMPEG,
        [
            "-hide_banner", "-loglevel", "error",
            "-f", "dshow",
            "-audio_buffer_size", "50", // small capture buffer = lower latency (ms)
            "-i", `audio=${micName}`,
            "-f", "s16le",              // raw PCM, no container
            "-ar", String(SAMPLE_RATE), // resample to 16 kHz
            "-ac", "1",                 // mono
            "pipe:1",                   // write to stdout
        ],
        { stdio: ["ignore", "pipe", "inherit"] }
    );

    // Every chunk ffmpeg writes to stdout is a slice of live audio -> send it as a binary frame.
    ffmpeg.stdout!.on("data", (chunk: Buffer) => {
        // Half-duplex mode: don't send the mic while Rana is speaking, so she can't hear herself.
        if (HALF_DUPLEX && player?.isPlaying) return;
        if (ws.readyState === WebSocket.OPEN) ws.send(chunk, { binary: true });
    });

    ffmpeg.on("exit", (code) => {
        if (code && code !== 255) console.error(`\nffmpeg exited with code ${code}`);
        ws.close();
    });
});

// 4) The server sends JSON text frames:
//    {type:"transcript", event, turnIndex, transcript}  what you said (live / final)
//    {type:"reply_delta", text}                         next piece of the assistant's answer
//    {type:"reply_end"} / {type:"reply_cancel"}         answer finished / you interrupted it
//    {type:"stop_audio"}                                you started talking: silence the speakers now
//    {type:"tts_error", message}                        speech unavailable, the text reply still arrives
//    binary frame                                       a chunk of Rana's voice (raw PCM, 16 kHz mono)
let replyOpen = false;
ws.on("message", (data, isBinary) => {
    if (isBinary) {
        const audio = Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(new Uint8Array(data));
        player?.enqueue(audio);
        return;
    }
    try {
        const msg = JSON.parse(data.toString());
        if (msg.type === "stop_audio") {
            player?.stop();
            return;
        }
        if (msg.type === "tts_error") {
            console.error(`\n[voice] ${msg.message}`);
            return;
        }
        if (msg.type === "reply_delta") {
            if (!replyOpen) {
                process.stdout.write("[Rana AI] ");
                replyOpen = true;
            }
            process.stdout.write(msg.text);
            return;
        }
        if (msg.type === "reply_error") {
            if (replyOpen) process.stdout.write("\n"); // finish any half-printed reply first
            replyOpen = false;
            console.error(`[error] ${msg.message}`);
            return;
        }
        if (msg.type === "reply_end" || msg.type === "reply_cancel") {
            if (replyOpen) process.stdout.write(msg.type === "reply_cancel" ? " ...[interrupted]\n" : "\n");
            replyOpen = false;
            return;
        }
        if (msg.type !== "transcript") return;
        if (msg.event === "EndOfTurn") {
            process.stdout.write(`\r\x1b[K[final] ${msg.transcript}\n`); // overwrite the live line
        } else {
            process.stdout.write(`\r\x1b[K[live]  ${msg.transcript}`);
        }
    } catch {
        // ignore non-JSON frames
    }
});

ws.on("error", (err) => console.error(`\nWebSocket error: ${err.message} (is the server running?)`));
ws.on("close", () => {
    console.log("\nDisconnected.");
    ffmpeg?.kill();
    player?.close();
    process.exit(0);
});

// Ctrl+C: stop the mic, then close the socket cleanly (the server then closes Deepgram's stream).
process.on("SIGINT", () => {
    ffmpeg?.kill();
    ws.close();
});

import { DeepgramClient } from "@deepgram/sdk";
import fastifyWebsocket from "@fastify/websocket";
import fastify from "fastify";
import { configDotenv } from "dotenv";
import { ChatMessage, getGroqChatStream, REPLY_ERROR_MESSAGE } from "./groqBrain";
import { startTtsStream, TTS_ERROR_MESSAGE, type TtsStream } from "./elevenlabsTts";
import { createSentenceSplitter } from "./sentences";
import { chunkHasSpeech, printSummary, recordTurn } from "./latency";
import { buildClinicPrompt } from "./clinic";

configDotenv();

const apiKey = process.env.DEEPGRAM_API_KEY;


if (!apiKey) {
    throw new Error("Missing DEEPGRAM_API_KEY in .env");
}

function toBuffer(data: Buffer | ArrayBuffer | Buffer[]): Buffer {
    if (Buffer.isBuffer(data)) return data;
    if (Array.isArray(data)) return Buffer.concat(data);
    return Buffer.from(data);
}


const app = fastify({ logger: true });
await app.register(fastifyWebsocket);
const client = new DeepgramClient();

app.get("/ws", { websocket: true }, async (socket) => {
    const pending: Buffer[] = [];
    let dgOpen = false;
    let clientClosed = false;

    // --- Voice agent state (per client session) ---
    const history: ChatMessage[] = [];
    let replyAbort: AbortController | null = null;
    let activeTts: TtsStream | null = null; // speech for the current reply (can outlive the text stream)
    let tLastSpeech = 0; // clock reading of the last loud audio chunk = when the caller last spoke (for latency.ts)

    const sendToClient = (payload: object) => {
        if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(payload));
    };

    // Stop the reply that is currently streaming (user started talking, or a new turn began)
    const cancelReply = () => {
        // Speech is generated much faster than it plays, so the client can still be playing buffered
        // audio after the server is done with the reply. Always tell it to go quiet.
        sendToClient({ type: "stop_audio" });
        if (!replyAbort && !activeTts) return;
        console.log("[rana] reply cancelled (you started speaking)");
        replyAbort?.abort();
        replyAbort = null;
        activeTts?.cancel();
        activeTts = null;
        sendToClient({ type: "reply_cancel" });
    };

    const reply = async (userText: string, tSpeechEnded: number) => {
        // Latency: clock readings for this turn (0 = not reached yet). See latency.ts.
        const tTurnEnded = performance.now();
        let tFirstToken = 0;
        let tFirstSentence = 0;
        let tFirstAudio = 0;

        cancelReply();
        console.log("[rana ai] thinking...");
        const messages = [...history, { role: "user" as const, content: userText }];
        history.push({ role: "user", content: userText });

        // Pushed now and filled as tokens arrive, so history order stays correct
        // even if this reply gets cancelled and a new turn starts right away.
        const assistantMsg: ChatMessage = { role: "assistant", content: "" };
        history.push(assistantMsg);

        const abort = new AbortController();
        replyAbort = abort;

        // Speech output. Opened now so the connection is ready by the time the first sentence is written.
        // If ElevenLabs is unavailable, the text reply still works.
        const splitter = createSentenceSplitter();
        let tts: TtsStream | null = null;
        const dropTts = () => {
            tts?.cancel();
            if (activeTts === tts) activeTts = null;
        };
        const ttsFailed = (error: Error) => {
            console.error("\n[ElevenLabs error]", error.message);
            sendToClient({ type: "tts_error", message: TTS_ERROR_MESSAGE });
            if (activeTts === tts) activeTts = null;
        };
        // Hand one sentence to the voice.
        const speak = (sentence: string) => {
            if (!tFirstSentence) tFirstSentence = performance.now();
            tts?.sendText(sentence, { flush: true });
        };
        try {
            tts = startTtsStream({
                onAudio: (chunk) => {
                    // The first audio bytes are the moment the caller can start hearing the reply.
                    if (!tFirstAudio) {
                        tFirstAudio = performance.now();
                        if (tSpeechEnded > 0) {
                            recordTurn({
                                stt: tTurnEnded - tSpeechEnded,
                                llm: tFirstToken - tTurnEnded,
                                sentence: tFirstSentence - tFirstToken,
                                tts: tFirstAudio - tFirstSentence,
                            });
                        } else {
                            // A wrong number is worse than none, so this turn is left out of the statistics.
                            console.warn("[latency] turn not recorded: no audio was loud enough to count as speech. Lower SPEECH_LOUDNESS in .env.");
                        }
                    }
                    if (socket.readyState === socket.OPEN) socket.send(chunk, { binary: true });
                },
                onDone: () => {
                    if (activeTts === tts) activeTts = null;
                },
                onError: ttsFailed,
            });
            activeTts = tts;
        } catch (error) {
            ttsFailed(error as Error);
        }

        try {
            for await (const token of getGroqChatStream(messages, abort.signal, buildClinicPrompt())) {
                if (!tFirstToken) tFirstToken = performance.now();
                assistantMsg.content += token;
                sendToClient({ type: "reply_delta", text: token });
                // Speak each sentence as soon as it is complete, while the model keeps writing.
                for (const sentence of splitter.push(token)) speak(sentence);
            }
            if (!assistantMsg.content.trim()) {
                console.error("\n[Groq error] The model returned an empty response.");
                sendToClient({ type: "reply_error", message: REPLY_ERROR_MESSAGE });
                dropTts();
            } else {
                const rest = splitter.flush();
                if (rest) speak(rest);
                tts?.finish();
                sendToClient({ type: "reply_end" });
                console.log(`[rana] ${assistantMsg.content}`);
            }
        } catch (error) {
            if (!abort.signal.aborted) {
                console.error("\n[Groq error]", error);
                sendToClient({ type: "reply_error", message: REPLY_ERROR_MESSAGE });
                dropTts();
            }
        } finally {
            if (!assistantMsg.content) history.splice(history.indexOf(assistantMsg), 1);
            if (replyAbort === abort) replyAbort = null;
        }
    };

    // WebSocket #1: Mic client <-> Node.js
    socket.on("message", (data: Buffer | ArrayBuffer | Buffer[]) => {
        const chunk = toBuffer(data);
        if (chunkHasSpeech(chunk)) tLastSpeech = performance.now();
        if (dgOpen && connection.readyState === 1) {
            connection.sendMedia(chunk);
        } else if (chunk.length) {
            pending.push(chunk);
        }
    });

    socket.on("close", () => {
        clientClosed = true;
        cancelReply();
        printSummary(); // p50 / p95 of every turn measured so far
        if (connection.readyState === 1) {
            connection.sendCloseStream({ type: "CloseStream" });
        }
        connection.close();
    });

    // WebSocket #2: Node.js <-> Deepgram
    const connection = await client.listen.v2.connect({
        model: "flux-general-multi",
        encoding: "linear16",
        sample_rate: 16000,
        eot_threshold: 0.7,
        eot_timeout_ms: 5000,
        language_hint: ["en", "hi"],
        Authorization: `Token ${apiKey}`,
    });

    connection.on("open", () => {
        if (clientClosed) {
            connection.close();
            return;
        }
        for (const chunk of pending) {
            connection.sendMedia(chunk);
        }
        pending.length = 0;
        dgOpen = true;
        console.log("\n[Deepgram] Connected");
    });

    connection.on("message", (message) => {
        if (message.type === "TurnInfo") {
            // Barge-in: If user interuppts between deepgram transcript generation
            if (message.event === "StartOfTurn") cancelReply();

            const text = message.transcript?.trim();
            if (!text) return;

            if (message.event === "EndOfTurn") {
                process.stdout.write(`\r\x1b[K[final] ${text}\n`);
                void reply(text, tLastSpeech); // LLM Generating answer in this function
            } else {
                process.stdout.write(`\r\x1b[K[live] ${text}`);
            }

            if (socket.readyState === socket.OPEN) {
                socket.send(
                    JSON.stringify({
                        type: "transcript",
                        event: message.event,
                        turnIndex: message.turn_index,
                        transcript: text,
                    })
                );
            }
        } else if (message.type === "Error") {
            console.error(`\n[Deepgram error] ${message.code}: ${message.description}`);
        }
    });

    connection.on("error", (error) => {
        console.error("\n[Deepgram error]", error.message);
        if (socket.readyState === socket.OPEN) {
            socket.close(1011, "Deepgram error");
        }
    });

    connection.on("close", () => {
        dgOpen = false;
        console.log("\n[Deepgram] Disconnected");
        if (socket.readyState === socket.OPEN) {
            socket.close();
        }
    });

    connection.connect();
    try {
        await connection.waitForOpen();
    } catch (error) {
        console.error("Failed to open Deepgram connection:", error);
        if (socket.readyState === socket.OPEN) {
            socket.close(1011, "Failed to connect to Deepgram");
        }
    }
});

await app.listen({ port: Number(process.env.PORT ?? 3000), host: "0.0.0.0" });
import { DeepgramClient } from "@deepgram/sdk";
import fastifyWebsocket from "@fastify/websocket";
import fastify from "fastify";
import { configDotenv } from "dotenv";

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
    const pending : Buffer[] = [];
    let dgOpen = false;
    let clientClosed = false;

    // WebSocket #2: Node.js <-> Deepgram (created per client session)
    const connection = await client.listen.v2.connect({
        model: "flux-general-multi",
        encoding: "linear16",
        sample_rate: 16000,
        eot_threshold: 0.7,
        eot_timeout_ms: 5000,
        language_hint: ["en", "hi"],
        Authorization: `Token ${apiKey}`,
    });

    // WebSocket #1: Mic client <-> Node.js
    socket.on("message", (data: Buffer | ArrayBuffer | Buffer[]) => {
        const chunk = toBuffer(data);
        if (dgOpen && connection.readyState === 1) {
            connection.sendMedia(chunk);
        }else if(chunk.length){
            pending.push(chunk);
        }
    });

    socket.on("close", () => {
        clientClosed = true;
        if (connection.readyState === 1) {
            connection.sendCloseStream({ type: "CloseStream" });
        }
        connection.close();
    });

    connection.on("open", () => {
        if (clientClosed) {
            connection.close();
            return;
        }
        for(const chunk of pending){
            connection.sendMedia(chunk);
        }
        pending.length = 0;
        dgOpen = true;
        console.log("\n[Deepgram] Connected");
    });

    connection.on("message", (message) => {
        if (message.type === "TurnInfo") {
            const text = message.transcript?.trim();
            if (!text) return;

            if (message.event === "EndOfTurn") {
                process.stdout.write(`\r\x1b[K[final] ${text}\n`);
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
        }else if (message.type === "Error") {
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

await app.listen({ port: 3000, host: "0.0.0.0" });
import WebSocket from "ws";
import "dotenv/config";

const apiKey = process.env.ELEVENLABS_API_KEY;
const voiceId="hpp4J3VqNfWAUOO0d1Us";
const model = "eleven_flash_v2_5";


const uri = `wss://api.elevenlabs.io/v1/text-to-speech/${voiceId}/stream-input?model_id=${model}`;

const ws = new WebSocket(uri , {
    headers : {"xi-api-key": `${apiKey}`}
});

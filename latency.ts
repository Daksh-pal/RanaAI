// Measures how long each stage of a reply takes, then prints p50 / p95 over many turns.
//
// For every turn, deepgramStt.ts reads the clock (performance.now()) at 5 moments:
//
//   caller stops ──▶ turn ended ──▶ first LLM word ──▶ first full sentence ──▶ first audio byte
//
// and hands us the gaps between them:
//   stt      = caller stops talking -> Deepgram says the turn ended  (silence wait + transcription + network)
//   llm      = turn ended           -> first LLM word                (Groq starts answering)
//   sentence = first LLM word       -> first full sentence           (model writes enough to speak)
//   tts      = sentence sent to TTS -> first audio byte              (ElevenLabs starts speaking)
//   total    = the four added up: the wait the caller hears after they stop talking
//
// Not included: playback start (the client buffers about 50 ms before the speaker makes sound).
//
// Deepgram does not report when the caller stopped talking, so we find it ourselves: the last audio
// chunk that was loud enough to be speech (see chunkHasSpeech). The stt number also contains the
// silence Deepgram deliberately waits for before it is sure the turn is over (eot_threshold).

type Stages = { stt: number; llm: number; sentence: number; tts: number };
type Turn = Stages & { total: number };

const turns: Turn[] = [];

// Loudness (RMS) of 16-bit audio runs 0..32768. Speech on a laptop mic is usually in the thousands and
// room noise in the low hundreds. If the stt number is near zero, the room is louder than this: raise it.
const SPEECH_LOUDNESS = Number(process.env.SPEECH_LOUDNESS ?? 500);

/** True if this chunk of 16 kHz 16-bit mono audio is loud enough to count as the caller speaking. */
export function chunkHasSpeech(chunk: Buffer): boolean {
    const samples = Math.floor(chunk.length / 2);
    if (samples === 0) return false;
    let sumOfSquares = 0;
    for (let i = 0; i < samples; i++) {
        const sample = chunk.readInt16LE(i * 2);
        sumOfSquares += sample * sample;
    }
    return Math.sqrt(sumOfSquares / samples) > SPEECH_LOUDNESS;
}

export function recordTurn(stages: Stages) {
    const turn: Turn = {
        stt: Math.round(stages.stt),
        llm: Math.round(stages.llm),
        sentence: Math.round(stages.sentence),
        tts: Math.round(stages.tts),
        total: Math.round(stages.stt + stages.llm + stages.sentence + stages.tts),
    };
    turns.push(turn);
    console.log(`[latency] stt ${turn.stt} + llm ${turn.llm} + sentence ${turn.sentence} + tts ${turn.tts} = ${turn.total} ms`);
}

// p50 = the middle value. p95 = the value that 95% of turns are faster than (the slow tail).
export function percentile(values: number[], p: number): number {
    const sorted = [...values].sort((a, b) => a - b);
    const rank = Math.ceil((p / 100) * sorted.length); // 1-based position in the sorted list
    return sorted[Math.max(rank, 1) - 1];
}

export function printSummary() {
    if (turns.length === 0) return;
    console.log(`\n[latency] summary of ${turns.length} turns (ms)`);
    console.log("stage         p50     p95");
    for (const stage of ["stt", "llm", "sentence", "tts", "total"] as const) {
        const values = turns.map((turn) => turn[stage]);
        const p50 = String(percentile(values, 50)).padStart(6);
        const p95 = String(percentile(values, 95)).padStart(8);
        console.log(`${stage.padEnd(10)}${p50}${p95}`);
    }
    if (turns.length < 20) console.log("(fewer than 20 turns: p95 is not reliable yet)");
}

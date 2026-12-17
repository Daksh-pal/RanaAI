// Turns a stream of LLM tokens into whole sentences, so each one can be sent to TTS as soon as
// it is complete (speech starts before the model has finished writing the reply).

// Very short fragments ("Hi.", "Sure.") sound choppy on their own, so they are merged into the next sentence.
const MIN_SENTENCE_CHARS = 15;

// A sentence ends at . ! ? or the Hindi danda "।" (optionally followed by a closing quote or bracket),
// but only once whitespace follows. That keeps "3.5" and "e.g.something" from being split mid-token.
const SENTENCE_END = /(?:[.!?।]+["')\]]*\s|\n)/g;

export function createSentenceSplitter() {
    let buffer = "";

    return {
        /** Add the next token; returns any sentences that are now complete (usually none or one). */
        push(token: string): string[] {
            buffer += token;
            const sentences: string[] = [];
            let start = 0;

            SENTENCE_END.lastIndex = 0;
            let match: RegExpExecArray | null;
            while ((match = SENTENCE_END.exec(buffer)) !== null) {
                const end = match.index + match[0].length;
                const sentence = buffer.slice(start, end).trim();
                if (sentence.length >= MIN_SENTENCE_CHARS) {
                    sentences.push(sentence);
                    start = end;
                } // else: too short, keep it and let the next boundary extend it
            }

            buffer = buffer.slice(start);
            return sentences;
        },

        /** Call when the model is done: returns whatever text is left (the last sentence has no trailing space). */
        flush(): string | null {
            const rest = buffer.trim();
            buffer = "";
            return rest || null;
        },
    };
}

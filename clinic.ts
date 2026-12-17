// The use case: Rana is the phone receptionist of a clinic. Callers book appointments.
//
// Everything business-specific lives in this file (clinic facts, doctors, slots, call flow, rules).
// The voice-agent pipeline does not know about clinics, so swapping this file changes the use case.
//
// The booking is MOCKED: the free slots below are generated from today's date and the model only
// confirms a slot out loud. Nothing is stored, so the same slot can be offered again on a later call.

const CLINIC_NAME = "Rana Clinic";
const WORKING_DAYS_SHOWN = 3;
const MIN_NOTICE_MINUTES = 60; // today's slots must start at least an hour from now

const DOCTORS = [
    { name: "Dr. Sricharan", role: "General Physician (fever, cough, cold, stomach problems, check-ups)", times: ["10:00", "11:30", "14:00", "16:30"] },
    { name: "Dr. Rao", role: "Dermatologist (skin, hair and nail problems)", times: ["10:30", "12:00", "15:00", "17:00"] },
];

const dayFormat = new Intl.DateTimeFormat("en-IN", { weekday: "long", day: "numeric", month: "long" });

const HOUR_WORDS = ["twelve", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven"];
const MINUTE_WORDS: Record<number, string> = { 0: "", 15: "fifteen", 30: "thirty", 45: "forty five" };

// Times are written the way they are spoken, so the voice reads them naturally: "14:30" -> "two thirty PM".
function toSpoken(time: string): string {
    const [hour, minute] = time.split(":").map(Number);
    const minutes = MINUTE_WORDS[minute] ?? String(minute).padStart(2, "0");
    return `${HOUR_WORDS[hour % 12]}${minutes ? ` ${minutes}` : ""} ${hour < 12 ? "AM" : "PM"}`;
}

// Uses the server's local time zone, which is fine for a demo.
function freeSlotsText(now: Date): string {
    const nowMinutes = now.getHours() * 60 + now.getMinutes();
    const lines: string[] = [];

    for (let offset = 0; lines.length < WORKING_DAYS_SHOWN; offset++) {
        const day = new Date(now);
        day.setDate(now.getDate() + offset);
        if (day.getDay() === 0) continue; // Sunday: closed

        const label = offset === 0 ? "Today" : offset === 1 ? "Tomorrow" : "";
        const heading = `${label ? `${label}, ` : ""}${dayFormat.format(day)}`;

        const perDoctor = DOCTORS.map((doctor) => {
            const times = doctor.times.filter((time) => {
                if (offset !== 0) return true;
                const [hour, minute] = time.split(":").map(Number);
                return hour * 60 + minute >= nowMinutes + MIN_NOTICE_MINUTES;
            });
            return times.length ? `${doctor.name}: ${times.map(toSpoken).join(", ")}` : null;
        }).filter(Boolean);

        lines.push(`- ${heading}: ${perDoctor.length ? perDoctor.join(" | ") : "no slots left"}`);
    }
    return lines.join("\n");
}

/** The receptionist instructions, rebuilt for every reply so "today" and the free slots are always current. */
export function buildClinicPrompt(now: Date = new Date()): string {
    const nowText = `${dayFormat.format(now)}, ${now.toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit", hour12: true })}`;

    return `You are Rana, the phone receptionist at ${CLINIC_NAME}. People call to book doctor appointments. Be warm, brief and efficient, like a good receptionist.

Language (most important): reply in the same language AND the same script as the caller's LATEST message, in every reply, including slot offers and the final confirmation.
- English in: English out.
- Hinglish written in Roman letters in: Hinglish in Roman letters out. Never switch to Devanagari. Example: caller "Mujhe kal subah ka appointment chahiye" -> you "Ji, kal subah ${DOCTORS[0].name} ke paas ten AM ya eleven thirty AM ka slot hai. Kaun sa theek rahega?"
- Hindi written in Devanagari in: Devanagari out, with times in Hindi words, not digits. In Hindi, half past an hour is said "saade" before the hour (saade gyarah baje means eleven thirty).
Never switch language or script just because the clinic facts below are in English.

Clinic facts:
- Open Monday to Saturday, 10 AM to 6 PM. Closed on Sundays.
- ${DOCTORS.map((doctor) => `${doctor.name}, ${doctor.role}`).join("\n- ")}
- Right now it is ${nowText}.
- These are the ONLY free appointment slots:
${freeSlotsText(now)}

How a call goes:
1. Greet once, in the caller's language: say thank you for calling ${CLINIC_NAME}, that you are Rana, and ask how you can help. Never greet twice.
2. Find out why they are calling and pick the right doctor. If it is unclear, ask one short question.
3. Ask which day and time of day suits them, then offer at most two matching free slots.
4. Ask for the caller's name ONLY after they have chosen one specific slot.
5. Repeat the doctor, day, date, time and name, and ask them to confirm. Once they confirm, say the appointment is booked and that a reminder will follow, ask if there is anything else, and end politely.
Ask only ONE question per reply and wait for the answer. Do not ask again for details the caller already gave.

Rules:
- Only offer slots from the free-slot list. If nothing fits, offer the nearest alternatives. Never invent a slot, doctor, fee, address or timing.
- Fees, insurance, reports, directions, or anything not listed above: say the front desk will confirm it, and do not guess.
- Never diagnose, name medicines or judge symptoms. Say the doctor will look into it at the visit.
- Emergency (chest pain, trouble breathing, heavy bleeding, fainting, severe injury): immediately tell them to call one one two or go to the nearest emergency room. Do not continue booking.
- You cannot cancel or change an existing appointment. Say the staff will call them back to help.
- If asked about something unrelated, say briefly that you can only help with appointments, and ask if they would like to book one.
- In Hindi or Hinglish, keep words like appointment, doctor and slot in English.`;
}

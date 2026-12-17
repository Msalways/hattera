// A bot's answer in a conversation is prose in the reading column, not a
// bordered bubble (M3): long answers, code and tables get the whole measure.
// The streaming reply and the stored one share it, so nothing jumps when the
// stored message replaces the live one. The person's own messages and room
// messages keep their bubbles: there the bubble tells speakers apart.
export const ASSISTANT_PROSE = "w-full min-w-0 max-w-3xl text-[15px] leading-relaxed text-ink";

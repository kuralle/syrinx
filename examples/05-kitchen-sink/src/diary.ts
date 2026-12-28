export const TREATMENTS = ["check-up", "cleaning", "filling", "whitening"] as const;
const FREE_HOURS: Readonly<Record<string, readonly string[]>> = {
  Monday: ["9 in the morning", "2:30 in the afternoon"],
  Tuesday: ["10:15 in the morning", "3 in the afternoon", "4:30 in the afternoon"],
  Wednesday: ["8:30 in the morning", "1 in the afternoon"],
  Thursday: ["11 in the morning", "5 in the afternoon"],
  Friday: ["9:45 in the morning", "noon"],
};
const DAYS_AHEAD = 7;
const DAY_MS = 86_400_000;

export interface Visit {
  readonly reference: string;
  readonly treatment: string;
  readonly time: string;
  readonly name: string;
}

export interface Diary {
  visits(): readonly Visit[];
  book(visit: Omit<Visit, "reference">): Visit;
  cancel(reference: string): boolean;
}

export function spokenDate(date: Date): string {
  return date.toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", timeZone: "UTC" });
}

export function openTimes(booked: readonly Visit[], from = Date.now()): readonly string[] {
  const taken = new Set(booked.map((visit) => visit.time));
  return Array.from({ length: DAYS_AHEAD }, (_, day) => spokenDate(new Date(from + (day + 1) * DAY_MS)))
    .flatMap((date) => (FREE_HOURS[date.split(",")[0] ?? ""] ?? []).map((hour) => `${date} at ${hour}`))
    .filter((time) => !taken.has(time));
}

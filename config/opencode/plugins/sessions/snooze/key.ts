export const key = "snooze";
export const namespace = (name: string) => `plugin:${Buffer.from(name, "utf16le").swap16().toString("hex")}:`;
export const stored = namespace("sessions") + key;

// How core and adapters report what they did, shown with INBOTS_DEBUG=1.
// Fields hold only names, paths, statuses, codes, counts and durations: never a
// token, device or user code, stored secret, email, body or header.

export type DebugLog = (event: string, fields?: DebugFields) => void; // event: "area.what", e.g. "http.response"

export type DebugFields = Readonly<Record<string, string | number | boolean>>;

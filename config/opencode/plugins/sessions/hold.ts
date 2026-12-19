import { Schema } from "effect";
import { opened } from "../mail/store.ts";
import { parked, type Park } from "./park.ts";

type Root = { readonly id: string; readonly metadata?: Readonly<Record<string, unknown>> | null };
export type Bar = "parked" | "held";

const Hold = Schema.Struct({ by: Schema.String, seq: Schema.Int });
const recorded = Schema.is(Hold);

const released = `
  SELECT 1 FROM session_message WHERE session_id = ?1 AND seq > ?2 AND (
    (type = 'user' AND id NOT GLOB 'msg_aut_*'
      AND json_type(data, '$.metadata.automation') IS NULL AND json_type(data, '$.metadata.source') IS NULL
      AND json_type(data, '$.metadata.replay') IS NULL AND json_type(data, '$.metadata.origin') IS NULL
      AND json_type(data, '$.metadata.sessionOrigin') IS NULL)
    OR (type = 'synthetic' AND CASE data ->> '$.metadata.source'
      WHEN 'question' THEN data ->> '$.metadata.state' = 'answered'
        AND coalesce(data ->> '$.metadata.by', 'user') = 'user'
      WHEN 'workflow' THEN data ->> '$.metadata.state' = 'approved'
      WHEN 'publish' THEN data ->> '$.metadata.state' = 'answered' AND EXISTS (
        SELECT 1 FROM json_each(data, '$.metadata.decisions') WHERE value IN ('approved', 'changes'))
      WHEN 'park' THEN data ->> '$.metadata.state' = 'continued'
    END))
  LIMIT 1`;

const deliberate = (park: Park | undefined): park is Park => park !== undefined && park.wake.kind !== "wait";
const freezes = (park: Park | undefined) => deliberate(park) && !park.resume;

export const hold = (park: Park, by: string, seq: number): Readonly<Record<string, typeof Hold.Type>> =>
  freezes(park) ? { parkHold: { by, seq } } : {};

export const owns = (id: string, record: unknown): record is typeof Hold.Type => recorded(record) && record.by === id;

export function frozen(file: string, { id, metadata }: Root) {
  if (freezes(parked(metadata))) return true;
  const record = metadata?.parkHold;
  return owns(id, record) && !opened(file, (db) => db.query(released).get(id, record.seq));
}

export function barred(file: string, root: Root): Bar | undefined {
  if (deliberate(parked(root.metadata))) return "parked";
  return frozen(file, root) ? "held" : undefined;
}

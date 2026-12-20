import type { Database } from "bun:sqlite";
import type { Receipt } from "./receipts.ts";
import { sameEnvelope } from "./transcript.ts";

const privateData =
  /draft|credential|password|passwd|bearer|cookie|authorization|secret|token|private[ _-]?key|api[ _-]?key|\b(?:sk-|gh[pousr]_|AKIA|xox[baprs]-)[\w-]+|[a-z\d+/_=.-]{32,}|\w+:\/\/\S*@|(?![\n\t])\p{Cc}/iu;
const revision = /\b[a-f0-9]{40}\b/giu;
const retract =
  /\b(?:correct(?:ion|ed|s)|retract(?:ed|ion|s)?|withdraw(?:n|s)?|supersed(?:ed|es)|rescind(?:ed|s)?|false alarm|no longer|was wrong|disregard|ignore (?:my|the) (?:last|previous))\b/iu;

export const permitted = (value: string) => !privateData.test(value.replace(revision, "revision"));
export const digest = (value: unknown) => new Bun.CryptoHasher("sha256").update(JSON.stringify(value)).digest("hex");

const sender = `
  SELECT m.seq,p.data -> '$.state.metadata' AS metadata FROM session_part p
  JOIN session_message m ON p.message_id=m.id AND p.session_id=m.session_id AND m.type='assistant'
  JOIN session_v2 s ON s.id=m.session_id AND s.revert IS NULL AND s.parent_id IS NULL AND json_type(s.metadata,'$.automation') IS NULL
  WHERE p.session_id=? AND p.message_id=? AND p.call_id=? AND p.type='tool' AND p.data ->> '$.name'='mail'
    AND p.data ->> '$.state.status'='completed' AND json_type(p.data,'$.executed') IS NOT 'true' LIMIT 2`;

const history = `
  WITH recent AS MATERIALIZED (
    SELECT id,seq,type,CASE WHEN type IN ('user','assistant') THEN data END AS data FROM session_message WHERE session_id=?1 AND seq>=coalesce(
      (SELECT seq FROM session_message WHERE session_id=?1 AND seq<=?2 ORDER BY seq DESC LIMIT 1 OFFSET 7),-1)
    ORDER BY seq LIMIT 521
  ), excerpts AS (
    SELECT seq,id,data ->> '$.text' AS text FROM recent
    WHERE type='user' AND id NOT GLOB 'msg_aut_*' AND json_type(data,'$.text')='text' AND json_type(data,'$.metadata.automation') IS NULL
      AND json_type(data,'$.metadata.source') IS NULL
    UNION ALL
    SELECT r.seq,r.id,p.data ->> '$.text' FROM recent r CROSS JOIN session_part p ON p.message_id=r.id
    WHERE r.type='assistant' AND p.session_id=?1 AND p.type='text' AND p.data ->> '$.type'='text'
      AND json_type(p.data,'$.text')='text' AND r.data ->> '$.finish'='stop'
      AND r.data ->> '$.time.completed' IS NOT NULL AND json_type(r.data,'$.error') IS NULL
    UNION ALL
    SELECT r.seq,r.id,p.value ->> '$.text' FROM recent r,json_each(r.data,'$.content') p
    WHERE r.type='assistant' AND p.value ->> '$.type'='text' AND json_type(p.value,'$.text')='text' AND r.data ->> '$.finish'='stop'
      AND r.data ->> '$.time.completed' IS NOT NULL AND json_type(r.data,'$.error') IS NULL
  )
  SELECT id,seq,substr(text,1,4097) AS text FROM excerpts
    WHERE (SELECT count(*) FROM recent)<=520
      AND NOT EXISTS (SELECT 1 FROM recent WHERE type='user' AND json_type(data,'$.text') IS NOT 'text')
      AND EXISTS(SELECT 1 FROM json_each(?3) WHERE instr(lower(text),lower(value))>0)
    ORDER BY seq DESC LIMIT 17`;

type Excerpt = { id: string; seq: number; text: string };
function related(rows: Excerpt[], mail: Receipt["mail"], refs: string[], sent: number) {
  let excerpt: string | undefined;
  for (const row of rows) {
    if (
      row.text.length > 4096 ||
      !permitted(row.text) ||
      row.text.includes("```") ||
      (row.seq > sent && retract.test(row.text))
    )
      return;
    for (const line of row.text.split("\n")) {
      if (!refs.some((ref) => line.toLowerCase().includes(ref.toLowerCase()))) continue;
      if (line.length > 400) return;
      if (line.trim() !== mail.subject && line.trim() !== mail.body) excerpt ??= line;
    }
  }
  return excerpt;
}

export function source(db: Database, { origin, mail }: Receipt) {
  const [from, message, call] = JSON.parse(origin);
  if (from !== mail.from || !permitted(`${mail.subject}\n${mail.body}`)) return;
  const [item, duplicate] = db
    .query<{ seq: number; metadata: string }, [string, string, string]>(sender)
    .all(from, message, call);
  if (!item?.metadata || duplicate || !sameEnvelope(JSON.parse(item.metadata), mail)) return;
  const refs = [mail.id, ...(`${mail.subject} ${mail.body}`.match(revision) ?? []).slice(0, 4)];
  if (mail.subject.length >= 7) refs.push(mail.subject);
  const rows = db.query<Excerpt, [string, number, string]>(history).all(from, item.seq, JSON.stringify(refs));
  if (rows.length > 16) return;
  const excerpt = related(rows, mail, refs, item.seq);
  if (!excerpt) return;
  return { excerpt, revision: digest([message, rows]).slice(0, 16) };
}

import { Schema } from "effect";
import { incarnation } from "../mail/transcript.ts";

export const Owner = Schema.Struct({ pid: Schema.Int, started: Schema.NullOr(Schema.String) });
export type Owner = typeof Owner.Type;

export const self = (): Owner => ({ pid: process.pid, started: incarnation(process.pid) });
export const foreign = ({ pid, started }: Owner) => pid !== process.pid && !!started && started === incarnation(pid);

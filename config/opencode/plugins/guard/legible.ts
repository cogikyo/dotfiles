import path from "node:path";
import { expand, exposes } from "./paths.ts";
import { credential } from "./policy.ts";

const service =
  /^(?:sudo )?systemctl(?: --user)? (?:start|stop|restart|try-restart|reload|kill|reset-failed)(?: (['"]?)\w[\w@:.-]*\1)+$/u;
const match =
  /^(?:sudo )?(?:(?:pkill|killall)(?: -(?:\d{1,2}|(?:SIG)?(?:HUP|INT|QUIT|KILL|TERM|USR1|USR2|STOP|CONT)))? \w[\w.-]*|(?:pkill(?: -(?:\d{1,2}|(?:SIG)?(?:HUP|INT|QUIT|KILL|TERM|USR1|USR2|STOP|CONT)))?|pgrep(?: -[al])?) -f (?:[\w@%+:,./][\w@%+:,./-]*|'[^'\n-][^'\n]*'|"[^"$`\\\n-][^"$`\\\n]*"))$/u;
const remove = /^(?:sudo )?rm(?: -(?:r|f|rf|fr|v))?(?: --)?(?: (?:~?\/[\w@%+:,./-]*|'\/[^'"\n]*'|"\/[^'"$`\\\n]*"))+$/u;

export function legible(source: string) {
  if (service.test(source) || match.test(source)) return true;
  if (!remove.test(source) || source.includes("..")) return false;
  const files = source.match(/'[^']*'|"[^"]*"|~?\/\S*/gu) ?? [];
  return files
    .map((file) => path.normalize(expand(file.replace(/['"]/gu, ""))))
    .every((file) => !credential(file) && !exposes(file));
}

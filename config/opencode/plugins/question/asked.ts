declare global {
  var questionAsked: Set<string> | undefined;
}

globalThis.questionAsked ??= new Set();
export const asked = globalThis.questionAsked;

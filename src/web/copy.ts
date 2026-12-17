import { MAX_LENGTH, MIN_LENGTH } from '../worker/moderation.ts';

const ERRORS: [RegExp, string][] = [
  [/^Muy corta/, `Too short: at least ${MIN_LENGTH} characters.`],
  [/^Muy larga/, `Too long: at most ${MAX_LENGTH} characters.`],
  [/^Contiene etiquetas/, 'Tags or code blocks are not allowed.'],
  [/^Contiene caracteres de control/, 'Control characters are not allowed.'],
];

export function errorMessage(message: string): string {
  return ERRORS.find(([pattern]) => pattern.test(message))?.[1] ?? message;
}

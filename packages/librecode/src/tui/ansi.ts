const ESC = '\x1b[';
const RESET = `${ESC}0m`;

/** Wraps text in an SGR sequence, resetting at the end. Empty text is untouched. */
const sgr =
  (open: string) =>
  (text: string): string =>
    text === '' ? text : `${ESC}${open}m${text}${RESET}`;

export const bold = sgr('1');
export const dim = sgr('2');
export const italic = sgr('3');
export const underline = sgr('4');
export const strikethrough = sgr('9');

export const black = sgr('30');
export const red = sgr('31');
export const green = sgr('32');
export const yellow = sgr('33');
export const blue = sgr('34');
export const magenta = sgr('35');
export const cyan = sgr('36');
export const white = sgr('37');
export const gray = sgr('90');

export const brightBlue = sgr('94');
export const brightCyan = sgr('96');

/** Combines two stylers, applying `inner` first then `outer`. */
export const compose =
  (outer: (t: string) => string, inner: (t: string) => string) =>
  (text: string): string =>
    outer(inner(text));

export const dimItalic = compose(dim, italic);
export const identity = (text: string): string => text;

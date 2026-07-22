import { bold, dim, cyan, blue, gray, brightCyan, brightBlue } from './ansi.js';

const BANNER = [
  '██╗     ██╗██████╗ ██████╗ ███████╗ ██████╗ ██████╗ ██████╗ ███████╗',
  '██║     ██║██╔══██╗██╔══██╗██╔════╝██╔════╝██╔═══██╗██╔══██╗██╔════╝',
  '██║     ██║██████╔╝██████╔╝█████╗  ██║     ██║   ██║██║  ██║█████╗  ',
  '██║     ██║██╔══██╗██╔══██╗██╔══╝  ██║     ██║   ██║██║  ██║██╔══╝  ',
  '███████╗██║██████╔╝██║  ██║███████╗╚██████╗╚██████╔╝██████╔╝███████╗',
  '╚══════╝╚═╝╚═════╝ ╚═╝  ╚═╝╚══════╝ ╚═════╝ ╚═════╝ ╚═════╝ ╚══════╝',
];

const BANNER_WIDTH = 68;

const GRADIENT = [brightCyan, brightCyan, cyan, cyan, brightBlue, blue];

const TAGLINE = 'LibreChat, in your terminal';

/**
 * Styled splash lines for first open. Falls back to a one-line wordmark when the
 * terminal is narrower than the banner so it never wraps into noise.
 */
export const splashLines = (columns: number): string[] => {
  if (columns < BANNER_WIDTH) {
    return [bold(brightCyan('◆ LibreCode')), dim(gray(TAGLINE))];
  }
  const art = BANNER.map((line, index) => GRADIENT[index](line));
  return [...art, dim(gray(`  ${TAGLINE}`))];
};

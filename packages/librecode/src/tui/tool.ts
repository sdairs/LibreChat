import { roles } from './theme.js';
import { gray, red, green, yellow } from './ansi.js';

import type { ToolPart } from './model.js';

const MAX_ARGS = 400;
const MAX_OUTPUT = 800;

const clamp = (text: string, max: number): string =>
  text.length > max ? `${text.slice(0, max)}…` : text;

const statusMark = (part: ToolPart): string => {
  if (part.status === 'error') {
    return red('✗');
  }
  if (part.status === 'completed') {
    return green('✓');
  }
  return yellow('⋯');
};

/** Renders a tool-call card as a formatted multi-line string for a Text component. */
export const renderToolCard = (part: ToolPart): string => {
  const lines: string[] = [`${statusMark(part)} ${roles.toolName(part.name)}`];

  const args = part.args.trim();
  if (args !== '') {
    lines.push(gray(`  args: ${clamp(args, MAX_ARGS)}`));
  }

  if (part.status === 'error' && part.error) {
    lines.push(red(`  error: ${part.error}`));
  } else if (part.output !== undefined && part.output !== '') {
    lines.push(gray(`  → ${clamp(part.output, MAX_OUTPUT)}`));
  }

  return lines.join('\n');
};

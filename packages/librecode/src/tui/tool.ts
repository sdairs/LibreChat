import { roles } from './theme.js';
import { gray, red, green, yellow } from './ansi.js';

import type { ToolPart } from './model.js';

const MAX_ARGS = 400;
const MAX_OUTPUT = 800;

const clamp = (text: string, max: number): string =>
  text.length > max ? `${text.slice(0, max)}…` : text;

const statusMark = (part: ToolPart): string => {
  if (part.approval === 'pending') {
    return yellow('⏸');
  }
  if (part.status === 'error') {
    return red('✗');
  }
  if (part.status === 'completed') {
    return green('✓');
  }
  return yellow('⋯');
};

const approvalBadge = (part: ToolPart): string | null => {
  switch (part.approval) {
    case 'pending':
      return yellow('  ⏸ awaiting approval');
    case 'approved':
      return green('  ✓ approved');
    case 'rejected':
      return red('  ✗ rejected');
    case 'edited':
      return green('  ✎ approved with edited arguments');
    case 'responded':
      return green('  ↩ answered without running the tool');
    default:
      return null;
  }
};

/** Renders a tool-call card as a formatted multi-line string for a Text component. */
export const renderToolCard = (part: ToolPart): string => {
  const lines: string[] = [`${statusMark(part)} ${roles.toolName(part.name)}`];

  const badge = approvalBadge(part);
  if (badge) {
    lines.push(badge);
  }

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

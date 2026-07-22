import { highlight } from 'cli-highlight';

import type {
  EditorTheme,
  MarkdownTheme,
  SelectListTheme,
  SettingsListTheme,
} from '@earendil-works/pi-tui';

import {
  red,
  bold,
  cyan,
  gray,
  dim,
  blue,
  green,
  yellow,
  italic,
  magenta,
  identity,
  brightBlue,
  underline,
  strikethrough,
} from './ansi.js';

/** cli-highlight throws on unknown languages; degrade to the raw split lines. */
const highlightCode = (code: string, lang?: string): string[] => {
  try {
    const rendered = highlight(code, { language: lang, ignoreIllegals: true });
    return rendered.split('\n');
  } catch {
    return code.split('\n');
  }
};

export const markdownTheme: MarkdownTheme = {
  heading: bold,
  link: brightBlue,
  linkUrl: (text) => underline(blue(text)),
  code: yellow,
  codeBlock: identity,
  codeBlockBorder: gray,
  quote: gray,
  quoteBorder: gray,
  hr: gray,
  listBullet: cyan,
  bold,
  italic,
  strikethrough,
  underline,
  highlightCode,
  codeBlockIndent: '  ',
};

export const selectListTheme: SelectListTheme = {
  selectedPrefix: (text) => cyan(bold(text)),
  selectedText: (text) => cyan(text),
  description: gray,
  scrollInfo: gray,
  noMatch: gray,
};

export const editorTheme: EditorTheme = {
  borderColor: gray,
  selectList: selectListTheme,
};

export const settingsListTheme: SettingsListTheme = {
  label: (text, selected) => (selected ? cyan(bold(text)) : text),
  value: (text, selected) => (selected ? cyan(text) : gray(text)),
  description: gray,
  cursor: cyan('❯'),
  hint: gray,
};

export const roles = {
  user: (text: string): string => green(bold(text)),
  assistant: (text: string): string => magenta(bold(text)),
  reasoning: (text: string): string => dim(italic(text)),
  toolName: (text: string): string => cyan(bold(text)),
  notice: gray,
  error: (text: string): string => red(bold(text)),
  spinnerActive: cyan,
  meta: gray,
} as const;

import { specialVariables } from 'librechat-data-provider';

const VARIABLE_REGEX = /{{([^{}]+?)}}/g;

/** Server-substituted variable names (`{{current_date}}` etc.), as a lookup set. */
const SPECIAL_VARS: ReadonlySet<string> = new Set(Object.keys(specialVariables));

/**
 * One non-special `{{variable}}` to prompt for before insertion. `token` is the
 * exact inner text (used as the replacement key); `name` is the display label
 * (the part before an optional `:`); `options` are the `opt1|opt2` choices from
 * the `{{name:opt1|opt2}}` form syntax.
 */
export interface PromptVariable {
  token: string;
  name: string;
  options?: string[];
}

/** The base name of a `{{name:opt|opt}}` token, normalized for special-var lookup. */
const baseName = (token: string): string => token.split(':')[0]?.trim().toLowerCase() ?? '';

/** Special vars (`{{current_date}}` etc.) are substituted server-side — never prompted. */
const isSpecial = (token: string): boolean => SPECIAL_VARS.has(baseName(token));

const parseOptions = (token: string): string[] | undefined => {
  const colon = token.indexOf(':');
  if (colon < 0) {
    return undefined;
  }
  const options = token
    .slice(colon + 1)
    .split('|')
    .map((option) => option.trim())
    .filter((option) => option !== '');
  return options.length > 0 ? options : undefined;
};

/**
 * Mirrors the SPA's `detectVariables`: true when the text has at least one
 * non-special `{{variable}}` that the user must fill before inserting.
 */
export const detectVariables = (text: string): boolean => {
  for (const match of text.matchAll(VARIABLE_REGEX)) {
    if (!isSpecial(match[1])) {
      return true;
    }
  }
  return false;
};

/** Unique non-special variables in first-appearance order (special vars excluded). */
export const extractPromptVariables = (text: string): PromptVariable[] => {
  const seen = new Set<string>();
  const variables: PromptVariable[] = [];
  for (const match of text.matchAll(VARIABLE_REGEX)) {
    const token = match[1].trim();
    if (isSpecial(token) || seen.has(token)) {
      continue;
    }
    seen.add(token);
    variables.push({
      token,
      name: token.split(':')[0]?.trim() ?? token,
      options: parseOptions(token),
    });
  }
  return variables;
};

/**
 * Substitutes the collected values into the prompt text (client-side, §5). Any
 * token without a supplied value — special vars included — is left verbatim so
 * the server's `replaceSpecialVars` can resolve it at request time.
 */
export const expandPromptText = (text: string, values: Map<string, string>): string =>
  text.replace(VARIABLE_REGEX, (match, inner: string) => {
    const value = values.get(inner.trim());
    return value !== undefined ? value : match;
  });

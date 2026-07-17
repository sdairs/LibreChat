/** Returns true when `id` is a 24-character hex string (legacy 24-hex id format). */
export const isValidObjectIdString = (id: string): boolean => /^[a-f\d]{24}$/i.test(id);

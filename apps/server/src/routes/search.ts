/** A LIKE pattern that matches the text anywhere, with its wildcards taken literally. */
export const likeAny = (text: string) => `%${text.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;

/** People a picker shows per search (servers can have thousands of accounts). */
export const PEOPLE_PAGE = 20;

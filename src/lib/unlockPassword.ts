import { WORDS } from "./wordlist";

/** The page on the site that says what a password costs in safety, and why
 * a key is safer. Linked wherever a password is offered or set. */
export const PASSWORD_PAGE = "https://silentsilo.com/security/password/";

/** What `password_assess` says about a password as it is typed. */
export type Assessment = {
  strength: "refused" | "weak" | "strong";
  guesses_log10: number;
  warning: string | null;
  suggestions: string[];
  malformed: boolean;
};

/** What `password_status` says about the open silo. */
export type PasswordStatus = {
  set: boolean;
  created_at: number | null;
  removable: boolean;
  confirms_with_password: boolean;
  organisation: boolean;
};

/** How many words a suggested phrase has. Four distinct words are about
 * 10^15.6 guesses: fewer can pass the estimate while being much weaker than
 * it says. The screen still measures the phrase like any other. */
export const PHRASE_WORDS = 4;

/** A uniform index below `n`, without the bias of a plain modulo. */
function randomBelow(n: number): number {
  const limit = Math.floor(0x1_0000_0000 / n) * n;
  const draw = new Uint32Array(1);
  for (;;) {
    crypto.getRandomValues(draw);
    if (draw[0]! < limit) return draw[0]! % n;
  }
}

/** Four random words from the app's list, none twice, joined by hyphens. A
 * repeated word is what made the estimate call a phrase weak. */
export function generateUnlockPhrase(words = PHRASE_WORDS): string {
  const picked: string[] = [];
  while (picked.length < words) {
    const word = WORDS[randomBelow(WORDS.length)]!;
    if (!picked.includes(word)) picked.push(word);
  }
  return picked.join("-");
}

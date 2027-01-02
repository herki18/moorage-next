// A joiner or a variation selector inside an emoji is part of the picture and hides nothing.
const PART_OF_EMOJI =
  /(?<=[\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F])\u200D(?=\p{Extended_Pictographic})|(?<=\p{Emoji})\uFE0F/u;
const HIDDEN = new RegExp(
  `(${PART_OF_EMOJI.source})|(?![\\n\\t])[\\p{Cc}\\p{Default_Ignorable_Code_Point}\\p{Zl}\\p{Zp}]`,
  "gu",
);

/**
 * Text as an agent gets it, with what a screen doesn't show made visible: control characters, text
 * direction changes and characters without a shape can carry words a person never saw.
 */
export const visibleText = (text: string): string =>
  text.replaceAll(HIDDEN, (character, partOfEmoji: string | undefined) =>
    partOfEmoji === undefined
      ? `‹U+${character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}›`
      : character,
  );

export const hidesCharacters = (text: string): boolean => visibleText(text) !== text;

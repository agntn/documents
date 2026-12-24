/** Symbol fonts: their bytes stand for pictures, not for the letters the code page would give. */

/** Adobe Symbol, from the metrics of the font. */
const SYMBOL =
  "\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0 !\u2200#\u2203%&\u220B()" +
  "\u2217+,\u2212./0123456789:;<=>?\u2245\u0391\u0392\u03A7\u0394\u0395\u03A6\u0393\u0397" +
  "\u0399\u03D1\u039A\u039B\u039C\u039D\u039F\u03A0\u0398\u03A1\u03A3\u03A4\u03A5\u03C2\u03A9" +
  "\u039E\u03A8\u0396[\u2234]\u22A5_\u203E\u03B1\u03B2\u03C7\u03B4\u03B5\u03C6\u03B3\u03B7" +
  "\u03B9\u03D5\u03BA\u03BB\u03BC\u03BD\u03BF\u03C0\u03B8\u03C1\u03C3\u03C4\u03C5\u03D6\u03C9" +
  "\u03BE\u03C8\u03B6{|}\u223C\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0" +
  "\0\0\0\u03D2\u2032\u2264\u2044\u221E\u0192\u2663\u2666\u2665\u2660\u2194\u2190\u2191\u2192" +
  "\u2193\u00B0\u00B1\u2033\u2265\u00D7\u221D\u2202\u2022\u00F7\u2260\u2261\u2248\u2026\u23D0" +
  "\u23AF\u21B5\u2135\u2111\u211C\u2118\u2297\u2295\u2205\u2229\u222A\u2283\u2287\u2284\u2282" +
  "\u2286\u2208\u2209\u2220\u2207\u00AE\u00A9\u2122\u220F\u221A\u22C5\u00AC\u2227\u2228\u21D4" +
  "\u21D0\u21D1\u21D2\u21D3\u25CA\u27E8\u00AE\u00A9\u2122\u2211\u239B\u239C\u239D\u23A1\u23A2" +
  "\u23A3\u23A7\u23A8\u23A9\u23AA\0\u27E9\u222B\u2320\u23AE\u2321\u239E\u239F\u23A0\u23A4" +
  "\u23A5\u23A6\u23AB\u23AC\u23AD\0";

/** ITC Zapf Dingbats, from the metrics of the font. */
const DINGBATS =
  "\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0 \u2701\u2702\u2703\u2704" +
  "\u260E\u2706\u2707\u2708\u2709\u261B\u261E\u270C\u270D\u270E\u270F\u2710\u2711\u2712\u2713" +
  "\u2714\u2715\u2716\u2717\u2718\u2719\u271A\u271B\u271C\u271D\u271E\u271F\u2720\u2721\u2722" +
  "\u2723\u2724\u2725\u2726\u2727\u2605\u2729\u272A\u272B\u272C\u272D\u272E\u272F\u2730\u2731" +
  "\u2732\u2733\u2734\u2735\u2736\u2737\u2738\u2739\u273A\u273B\u273C\u273D\u273E\u273F\u2740" +
  "\u2741\u2742\u2743\u2744\u2745\u2746\u2747\u2748\u2749\u274A\u274B\u25CF\u274D\u25A0\u274F" +
  "\u2750\u2751\u2752\u25B2\u25BC\u25C6\u2756\u25D7\u2758\u2759\u275A\u275B\u275C\u275D\u275E" +
  "\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\u2761\u2762\u2763" +
  "\u2764\u2765\u2766\u2767\u2663\u2666\u2665\u2660\u2460\u2461\u2462\u2463\u2464\u2465\u2466" +
  "\u2467\u2468\u2469\u2776\u2777\u2778\u2779\u277A\u277B\u277C\u277D\u277E\u277F\u2780\u2781" +
  "\u2782\u2783\u2784\u2785\u2786\u2787\u2788\u2789\u278A\u278B\u278C\u278D\u278E\u278F\u2790" +
  "\u2791\u2792\u2793\u2794\u2192\u2194\u2195\u2798\u2799\u279A\u279B\u279C\u279D\u279E\u279F" +
  "\u27A0\u27A1\u27A2\u27A3\u27A4\u27A5\u27A6\u27A7\u27A8\u27A9\u27AA\u27AB\u27AC\u27AD\u27AE" +
  "\u27AF\0\u27B1\u27B2\u27B3\u27B4\u27B5\u27B6\u27B7\u27B8\u27B9\u27BA\u27BB\u27BC\u27BD" +
  "\u27BE\0";

/** Microsoft Wingdings, as Unicode 7 maps it, with common characters where one looks the same. */
const WINGDINGS =
  "\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0 \u{1F589}\u2702\u2701" +
  "\u{1F453}\u{1F514}\u{1F4D6}\u{1F56F}\u260E\u2706\u2709\u{1F583}\u{1F4EA}\u{1F4EB}\u{1F4EC}" +
  "\u{1F4ED}\u{1F4C1}\u{1F4C2}\u{1F4C4}\u{1F5CF}\u{1F5D0}\u{1F5C4}\u231B\u2328\u{1F5B0}" +
  "\u{1F5B2}\u{1F5B3}\u{1F5B4}\u{1F4BE}\u{1F5AC}\u2707\u270D\u{1F58E}\u270C\u{1F44C}\u{1F44D}" +
  "\u{1F44E}\u261C\u261E\u261D\u261F\u{1F590}\u263A\u{1F610}\u2639\u{1F4A3}\u2620\u2690" +
  "\u{1F3F1}\u2708\u263C\u{1F4A7}\u2744\u{1F546}\u271E\u{1F548}\u2720\u2721\u262A\u262F\u0950" +
  "\u2638\u2648\u2649\u264A\u264B\u264C\u264D\u264E\u264F\u2650\u2651\u2652\u2653\u{1F670}&" +
  "\u25CF\u274D\u25A0\u25A1\u2750\u2751\u2752\u2B27\u29EB\u25C6\u2756\u2B25\u2327\u2353\u2318" +
  "\u2740\u273F\u275D\u275E\u25AF\u24EA\u2460\u2461\u2462\u2463\u2464\u2465\u2466\u2467\u2468" +
  "\u2469\u24FF\u2776\u2777\u2778\u2779\u277A\u277B\u277C\u277D\u277E\u277F\u{1F662}\u{1F660}" +
  "\u{1F661}\u{1F663}\u{1F65E}\u{1F65C}\u{1F65D}\u{1F65F}\u00B7\u2022\u25AA\u25CB\u{1F786}" +
  "\u{1F788}\u25C9\u25CE\u{1F53F}\u25AA\u25FB\u{1F7C1}\u2726\u2605\u2736\u2734\u2739\u2735" +
  "\u2BD0\u2316\u27E1\u2311\u2BD1\u272A\u2730\u{1F550}\u{1F551}\u{1F552}\u{1F553}\u{1F554}" +
  "\u{1F555}\u{1F556}\u{1F557}\u{1F558}\u{1F559}\u{1F55A}\u{1F55B}\u2BB0\u2BB1\u2BB2\u2BB3" +
  "\u2BB4\u2BB5\u2BB6\u2BB7\u{1F66A}\u{1F66B}\u{1F655}\u{1F654}\u{1F657}\u{1F656}\u{1F650}" +
  "\u{1F651}\u{1F652}\u{1F653}\u232B\u2326\u2B98\u27A2\u2B99\u2B9B\u2B88\u27B2\u2B89\u2B8B" +
  "\u2190\u2192\u2191\u2193\u2196\u2197\u2199\u2198\u{1F878}\u2794\u{1F879}\u{1F87B}\u{1F87C}" +
  "\u{1F87D}\u{1F87F}\u{1F87E}\u21E6\u21E8\u21E7\u21E9\u2B04\u21F3\u2B00\u2B01\u2B03\u2B02" +
  "\u25AD\u25AB\u2717\u2713\u2612\u2611\u229E";

/** Fonts by their name in lower case, without spaces. */
const FONTS: readonly (readonly [RegExp, string])[] = [
  /** LibreOffice keeps the codes of Symbol when it draws them with its own font. */
  [/^(?:standard|open|star)?symbol(?:mt|ps|l|s|sps|sl)?$/u, SYMBOL],
  [/^(?:itc)?(?:zapf)?dingbats$/u, DINGBATS],
  [/^wingdings$/u, WINGDINGS],
];

/** Tables already split into characters. */
const split = new Map<string, readonly string[]>();

/** Start of the private range Windows keeps the bytes of a symbol font in. */
const PRIVATE = 0xf000;

/**
 * Finds the characters of a symbol font.
 * @param font - Its name, such as `Wingdings` or `Symbol`
 * @returns {readonly string[] | undefined} One per byte, or nothing for any other font
 */
export function symbolFont(font: string): readonly string[] | undefined {
  const name = font.toLowerCase().replaceAll(/[\s_-]|regular$/gu, "");
  const table = FONTS.find(([pattern]) => pattern.test(name))?.[1];
  if (table === undefined) return undefined;
  const characters = split.get(table) ?? Array.from(table);
  split.set(table, characters);
  return characters;
}

/**
 * Turns a character of a symbol font into the Unicode one it looks like.
 * @param font - Name of the font
 * @param code - Its byte, plain or in the private range from U+F000
 * @returns {string | undefined} Nothing when the font or the byte is unknown
 */
export function symbolCharacter(font: string, code: number): string | undefined {
  const byte = code >= PRIVATE && code < PRIVATE + 256 ? code - PRIVATE : code;
  const character = symbolFont(font)?.[byte];
  return character === "\0" ? undefined : character;
}

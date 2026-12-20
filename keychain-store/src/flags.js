// Flags are sensitive: a wrong flag on a product can offend people and spreads fast online.
// The picture service does not know the Malaysian state flags, so the exact official design
// of each one is written out here and handed to it whenever a brief asks for that flag.
// Check a description against the official flag before changing it.

const FLAG_WORD = /\b(flags?|bendera|jalur\s+gemilang)\b/i;

// [name, words that mean this place, the official flag in plain words]
const FLAGS = [
  ['Malaysia (Jalur Gemilang)', /\bmalaysia|jalur\s+gemilang|merdeka\b/i,
    '14 equal horizontal stripes alternating red and white, starting with red at the top and ending with white at the bottom. A dark blue rectangle in the top-left corner, reaching down to the top of the fifth red stripe, holds a yellow crescent and a yellow 14-point star.'],
  ['Melaka (Malacca)', /\bmelaka|malacca\b/i,
    'The top half is split in two: the left part is a dark blue rectangle holding a yellow crescent and a yellow five-point star, and the right part is plain red. The whole bottom half is plain white. Nothing else is on the flag.'],
  ['Johor', /\bjoho[rh]e?\b/i,
    'A plain navy blue flag. A red rectangle in the top-left corner holds a white crescent and a white five-point star.'],
  ['Kedah', /\bkedah\b/i,
    'A plain red flag. In the top-left corner sits the state emblem: a yellow shield above a green crescent, with a wreath of yellow paddy stalks curving around both sides.'],
  ['Kelantan', /\bkelantan\b/i,
    'A plain red flag. In the centre is one white emblem: a crescent and a five-point star with two upright spears and two crossed keris daggers.'],
  ['Negeri Sembilan', /\bnegeri\s+sembilan|\bn9\b|\bn\.\s?sembilan\b/i,
    'A plain yellow flag. A rectangle in the top-left corner is cut by a diagonal line from its top-left corner to its bottom-right corner: the upper-right triangle is red and the lower-left triangle is black.'],
  ['Pahang', /\bpahang\b/i,
    'Two equal horizontal bands: plain white on top and plain black below. Nothing else is on the flag.'],
  ['Perak', /\bperak\b/i,
    'Three equal horizontal bands: white on top, yellow in the middle and black at the bottom. Nothing else is on the flag.'],
  ['Perlis', /\bperlis\b/i,
    'Two equal horizontal bands: yellow on top and dark blue below. Nothing else is on the flag.'],
  ['Penang (Pulau Pinang)', /\bpenang|pulau\s+pinang|\bpinang\b/i,
    'Three equal vertical bands: light blue on the left, white in the middle and yellow on the right. A green areca palm tree (pinang tree) on a small green mound stands in the middle of the white band.'],
  ['Sabah', /\bsabah\b/i,
    'Three equal horizontal bands: mid blue on top, white in the middle and red at the bottom. A light icy blue rectangle in the top-left corner holds the dark blue silhouette of Mount Kinabalu.'],
  ['Sarawak', /\bsarawak\b/i,
    'A plain yellow flag crossed by two diagonal bands running side by side from the top-left corner to the bottom-right corner: a red band above and a black band below. A yellow nine-point star sits in the centre, on top of the bands.'],
  ['Selangor', /\bselangor\b/i,
    'Four equal quarters: top-left red, top-right yellow, bottom-left yellow, bottom-right red. The red top-left quarter holds a white crescent and a white five-point star.'],
  ['Terengganu', /\bt[er]{1,2}engganu\b/i,
    'A black rectangle with a wide plain white border on all four sides. In the centre of the black is a white crescent and a white five-point star.'],
  ['Kuala Lumpur', /\bkuala\s+lumpur|\bkl\b/i,
    'A wide dark blue horizontal band across the middle holds a yellow crescent and a yellow 14-point star. Above the blue band are three thin stripes: red, white, red. Below it are three thin stripes: red, white, red.'],
  ['Labuan', /\blabuan\b/i,
    'Three equal horizontal bands: red on top, white in the middle and blue at the bottom. A yellow crescent and a yellow 14-point star sit in the centre.'],
  ['Putrajaya', /\bputrajaya\b/i,
    'Three vertical bands: blue on the left, a wider yellow band in the middle and blue on the right. The coat of arms of Malaysia sits in the middle of the yellow band.'],
];

export const mentionsFlag = (text) => FLAG_WORD.test(String(text || ''));

// Extra lines for the picture service when the text asks for a flag.
export function flagLines(text) {
  const t = String(text || '');
  if (!mentionsFlag(t) && !/\bmerdeka|hari\s+(malaysia|kebangsaan)\b/i.test(t)) return [];
  const named = FLAGS.filter(([, re]) => re.test(t));
  // "Kuala Lumpur, Malaysia" with one flag: the state or city flag is only meant when no country is also named.
  return [
    'Flag accuracy is critical. Any flag in the design must be the exact official flag: the right colours, the right layout, the right symbols, the right number of stripes and star points, with nothing added and nothing left out. Never invent, simplify, restyle, recolour or mix flags, and never write on a flag. Draw the flag large enough, and flat or only gently waving, so that its whole design is clear. If you are not certain of the exact official design of the flag asked for, leave the flag out completely rather than guess.',
    ...named.map(([name, , look]) => `The official flag of ${name}, to be drawn exactly like this if this flag is shown: ${look}`),
  ];
}

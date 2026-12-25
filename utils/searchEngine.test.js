import test from "node:test";
import assert from "node:assert/strict";
import {
  canonicalizeSearchText,
  stemToken,
  parseSearchQuery,
  indexProductForSearch,
  buildSynonymMapForQuery,
  evaluateProductMatch,
  getSpellCorrection,
  MATCH_TIER_RANK,
} from "./searchEngine.js";
import { expandSynonymsSync, getSynonymsForTerm } from "./searchSynonyms.js";
import { rankSuggestions } from "./searchSuggest.js";

const MOCK_CATALOG = [
  {
    _id: "tshirt_men_1",
    name: "Men's Premium Cotton Blend T-Shirt",
    brand: "Classic",
    catName: "Men's Fashion",
    subCat: "T-Shirts",
    productType: "T-Shirt",
    keywords: ["cotton", "casual", "half sleeve"],
    colorOptions: [{ name: "Maroon" }],
    description: "Soft breathable tee. Pair with jeans or casual pants for a smart everyday look.",
    price: 299,
    discount: 57,
    rating: 4.5,
    countInStock: 10,
    sale: 50,
  },
  {
    _id: "tshirt_men_black",
    name: "Men's Black Oversized T-Shirt",
    brand: "Classic",
    catName: "Men's Fashion",
    subCat: "T-Shirts",
    productType: "T-Shirt",
    colorOptions: [{ name: "Black" }],
    description: "Great to wear with black jeans or track pants.",
    price: 399,
    discount: 40,
    rating: 4.2,
    countInStock: 15,
    sale: 35,
  },
  {
    _id: "pant_formal_men",
    name: "Men's Formal Trousers Pant",
    brand: "Raymond",
    catName: "Men's Fashion",
    subCat: "Pants",
    productType: "Formal Pant",
    colorOptions: [{ name: "Grey" }],
    description: "Slim fit office wear formal pant.",
    price: 899,
    discount: 20,
    rating: 4.4,
    countInStock: 12,
    sale: 40,
  },
  {
    _id: "jeans_blue_men",
    name: "Men's Blue Denim Jeans",
    brand: "Levis",
    catName: "Men's Fashion",
    subCat: "Jeans",
    productType: "Jeans",
    colorOptions: [{ name: "Blue" }],
    description: "Classic stretchable blue denim jeans.",
    price: 1299,
    discount: 25,
    rating: 4.6,
    countInStock: 20,
    sale: 60,
  },
  {
    _id: "jeans_black_men",
    name: "Men's Black Slim Fit Jeans",
    brand: "Levis",
    catName: "Men's Fashion",
    subCat: "Jeans",
    productType: "Jeans",
    colorOptions: [{ name: "Black" }],
    description: "Modern slim fit black denim jeans for men.",
    price: 1199,
    discount: 30,
    rating: 4.7,
    countInStock: 18,
    sale: 80,
  },
  {
    _id: "jeans_black_women",
    name: "Women's Black Skinny Jeans",
    brand: "Zara",
    catName: "Women's Fashion",
    subCat: "Jeans",
    productType: "Jeans",
    colorOptions: [{ name: "Black" }],
    description: "High waist skinny fit black jeans for women.",
    price: 1099,
    discount: 15,
    rating: 4.5,
    countInStock: 14,
    sale: 45,
  },
  {
    _id: "crop_top_women",
    name: "Women's Stylish Crop Top",
    brand: "Tokyo Talkies",
    catName: "Women's Fashion",
    subCat: "Tops",
    productType: "Top",
    colorOptions: [{ name: "Pink" }],
    description: "Trendy cotton crop top for casual outings.",
    price: 449,
    discount: 35,
    rating: 4.3,
    countInStock: 10,
    sale: 30,
  },
  {
    _id: "laptop_bag",
    name: "HP Waterproof Laptop Bag",
    brand: "HP",
    catName: "Other Accessories",
    subCat: "Bags",
    productType: "Backpack",
    colorOptions: [{ name: "Black" }],
    description: "Fits up to 15.6 inch laptop with padded straps.",
    price: 799,
    discount: 50,
    rating: 4.4,
    countInStock: 25,
    sale: 70,
  },
  {
    _id: "shoes_cheap",
    name: "Campus Lightweight Running Shoes",
    brand: "Campus",
    catName: "Footwear & others",
    subCat: "Shoes",
    productType: "Running Shoes",
    colorOptions: [{ name: "White" }],
    description: "Comfortable breathable sports running shoes.",
    price: 449,
    discount: 45,
    rating: 4.1,
    countInStock: 30,
    sale: 55,
  },
  {
    _id: "shoes_expensive",
    name: "Nike Air Running Shoes",
    brand: "Nike",
    catName: "Footwear & others",
    subCat: "Shoes",
    productType: "Running Shoes",
    colorOptions: [{ name: "Black" }],
    description: "Premium cushioned athletic running shoes.",
    price: 1299,
    discount: 20,
    rating: 4.8,
    countInStock: 8,
    sale: 40,
  },
  {
    _id: "sneakers_men",
    name: "Men's White Casual Sneakers",
    brand: "Puma",
    catName: "Footwear & others",
    subCat: "Sneakers",
    productType: "Sneakers",
    colorOptions: [{ name: "White" }],
    description: "Stylish low-top everyday sneakers.",
    price: 999,
    discount: 30,
    rating: 4.5,
    countInStock: 12,
    sale: 25,
  },
  {
    _id: "shirt_formal_men",
    name: "Men's White Formal Shirt",
    brand: "Peter England",
    catName: "Men's Fashion",
    subCat: "Shirts",
    productType: "Formal Shirt",
    colorOptions: [{ name: "White" }],
    description: "Crisp cotton office wear formal shirt. Pair with formal pants.",
    price: 749,
    discount: 25,
    rating: 4.3,
    countInStock: 16,
    sale: 28,
  },
  {
    _id: "ball_pen",
    name: "Reynolds Blue Ball Pen Pack",
    brand: "Reynolds",
    catName: "Other Accessories",
    subCat: "Stationery",
    productType: "Pen",
    description: "Smooth writing ball point pens pack of 10.",
    price: 99,
    discount: 10,
    rating: 4.4,
    countInStock: 100,
    sale: 90,
  },
  {
    _id: "sandals_open_toe",
    name: "Women's Open Toe Flat Sandals",
    brand: "Bata",
    catName: "Footwear & others",
    subCat: "Sandals",
    productType: "Sandals",
    description: "Comfortable open toe sandals and daily wear chappal.",
    price: 499,
    discount: 20,
    rating: 4.2,
    countInStock: 20,
    sale: 32,
  },
  {
    _id: "watch_analog",
    name: "Titan Classic Analog Watch",
    brand: "Titan",
    catName: "Fashion Accessories",
    subCat: "Watches",
    productType: "Watch",
    description: "Water resistant stainless steel wrist watch.",
    price: 1999,
    discount: 15,
    rating: 4.7,
    countInStock: 10,
    sale: 22,
  },
  {
    _id: "slippers_men",
    name: "Men's Soft Flip-Flop Slippers",
    brand: "Bata",
    catName: "Footwear & others",
    subCat: "Slippers",
    productType: "Slippers",
    description: "Anti-slip rubber flip flops for daily comfort.",
    price: 249,
    discount: 30,
    rating: 4.0,
    countInStock: 40,
    sale: 65,
  },
];

const INDEXED = MOCK_CATALOG.map(indexProductForSearch);

const freqMap = new Map();
const stemmedVocab = new Set();
for (const doc of INDEXED) {
  for (const w of doc.allCoreWords) {
    if (w.length > 1) {
      freqMap.set(w, (freqMap.get(w) || 0) + 1);
      stemmedVocab.add(stemToken(w));
    }
  }
}
const VOCAB = Array.from(freqMap.keys());

function searchMock(query, options = {}) {
  const parsed = parseSearchQuery(query);
  const synMap = buildSynonymMapForQuery(parsed);
  let results = INDEXED.map((doc) => ({ doc, ...evaluateProductMatch(doc, parsed, synMap, options) }))
    .filter((r) => r.matched);

  // Apply parsed price intent just like executeSearch
  if (parsed.priceIntent.minPrice !== null) {
    results = results.filter((r) => r.doc.price >= parsed.priceIntent.minPrice);
  }
  if (parsed.priceIntent.maxPrice !== null) {
    results = results.filter((r) => r.doc.price <= parsed.priceIntent.maxPrice);
  }

  results.sort(
    (a, b) =>
      (MATCH_TIER_RANK[b.matchTier] - MATCH_TIER_RANK[a.matchTier]) ||
      (b.score - a.score),
  );
  return { parsed, results, ids: results.map((r) => r.doc._id) };
}

test('search "pant" returns pants/jeans/trousers, excludes T-Shirt with "pants" in description, and ranks direct pant first', () => {
  const { ids, results } = searchMock("pant");
  assert.ok(ids.includes("pant_formal_men"), "should include formal pant");
  assert.ok(ids.includes("jeans_blue_men"), "should include jeans via curated directional synonym");
  assert.ok(ids.includes("jeans_black_men"), "should include black jeans via curated directional synonym");
  assert.equal(ids.includes("tshirt_men_1"), false, "MUST NOT match T-shirt mentioning pants in description");
  assert.equal(ids.includes("tshirt_men_black"), false, "MUST NOT match black T-shirt mentioning pants in description");
  assert.equal(ids.includes("shirt_formal_men"), false, "MUST NOT match shirt mentioning pants in description");
  assert.equal(results[0].doc._id, "pant_formal_men", "direct 'pant' match must rank above synonym 'jeans'");
  assert.equal(results[0].matchTier, "exact");
});

test('getSpellCorrection returns null for "pant" when catalog has "pants"', () => {
  const vocab = ["pants", "jeans", "shirt", "shoes", "watch"];
  const stemmed = new Set(vocab.map(stemToken));
  assert.equal(getSpellCorrection("pant", vocab, null, stemmed), null);
  assert.equal(getSpellCorrection("shoe", vocab, null, stemmed), null);
  assert.equal(getSpellCorrection("jean", vocab, null, stemmed), null);
});

test('"t-shirt", "t shirt", and "tshirt" all match T-Shirts and exclude Formal Shirt', () => {
  for (const q of ["t-shirt", "t shirt", "tshirt"]) {
    const { ids } = searchMock(q);
    assert.ok(ids.includes("tshirt_men_1"), `${q} should match cotton t-shirt`);
    assert.ok(ids.includes("tshirt_men_black"), `${q} should match black t-shirt`);
    assert.equal(ids.includes("shirt_formal_men"), false, `${q} MUST NOT match formal shirt`);
  }
});

test('"shirt" matches Formal Shirt and excludes T-Shirt', () => {
  const { ids } = searchMock("shirt");
  assert.ok(ids.includes("shirt_formal_men"));
  assert.equal(ids.includes("tshirt_men_1"), false);
  assert.equal(ids.includes("tshirt_men_black"), false);
});

test('"top" matches Crop Top and excludes Laptop Bag and Formal Shirt', () => {
  const { ids } = searchMock("top");
  assert.ok(ids.includes("crop_top_women"));
  assert.equal(ids.includes("laptop_bag"), false);
  assert.equal(ids.includes("shirt_formal_men"), false);
});

test('"pen" matches Ball Pen and excludes Open Toe Sandals', () => {
  const { ids } = searchMock("pen");
  assert.ok(ids.includes("ball_pen"));
  assert.equal(ids.includes("sandals_open_toe"), false);
});

test('"men black jeans" ranks Men\'s Black Jeans #1 and excludes Men\'s T-Shirt and Women\'s Jeans', () => {
  const { ids } = searchMock("men black jeans");
  assert.equal(ids[0], "jeans_black_men");
  assert.equal(ids.includes("tshirt_men_black"), false);
  assert.equal(ids.includes("jeans_black_women"), false);
});

test('"shoes under 500" parses maxPrice: 500 and filters price cleanly', () => {
  const { parsed, ids } = searchMock("shoes under 500");
  assert.equal(parsed.priceIntent.maxPrice, 500);
  assert.equal(parsed.priceIntent.priceLabel, "Under ₹500");
  assert.ok(ids.includes("shoes_cheap"));
  assert.equal(ids.includes("shoes_expensive"), false);
});

test('typos ("shrt", "pnat", "jeens", "shooes", "wacth") correct cleanly', () => {
  assert.equal(getSpellCorrection("shrt", VOCAB, freqMap, stemmedVocab), "shirt");
  assert.equal(getSpellCorrection("pnat", VOCAB, freqMap, stemmedVocab), "pant");
  assert.equal(getSpellCorrection("jeens", VOCAB, freqMap, stemmedVocab), "jeans");
  assert.equal(getSpellCorrection("shooes", VOCAB, freqMap, stemmedVocab), "shoes");
  assert.equal(getSpellCorrection("wacth", VOCAB, freqMap, stemmedVocab), "watch");
});

test('short prefixes ("pa", "sh", "ch") do NOT explode synonyms into unrelated words', () => {
  for (const prefix of ["pa", "sh", "ch"]) {
    assert.deepEqual(expandSynonymsSync(prefix), [prefix]);
    assert.deepEqual(getSynonymsForTerm(prefix), { direct: [], related: [] });
  }
});

test('live typing prefix mode ("jea", "sneak") matches Jeans / Sneakers cleanly', () => {
  const jea = searchMock("jea", { allowPrefixOnLastToken: true });
  assert.ok(jea.ids.includes("jeans_blue_men"));
  assert.ok(jea.ids.includes("jeans_black_men"));
  assert.equal(jea.ids.includes("tshirt_men_1"), false);

  const sneak = searchMock("sneak", { allowPrefixOnLastToken: true });
  assert.ok(sneak.ids.includes("sneakers_men"));
  assert.equal(sneak.ids.includes("ball_pen"), false);
});

test('Hinglish queries ("joota", "ghadi", "chappal") match Shoes / Watch / Slippers', () => {
  const joota = searchMock("joota");
  assert.ok(joota.ids.includes("shoes_cheap"));
  assert.ok(joota.ids.includes("shoes_expensive"));

  const ghadi = searchMock("ghadi");
  assert.ok(ghadi.ids.includes("watch_analog"));

  const chappal = searchMock("chappal");
  assert.ok(chappal.ids.includes("slippers_men"));
});

test('rankSuggestions rejects mid-word noise like "pant" in "elephant"', () => {
  const ranked = rankSuggestions("pant", ["Elephant Toy", "Formal Pant", "Pants", "Track Pant"]);
  assert.equal(ranked.includes("Elephant Toy"), false);
  assert.ok(ranked.includes("Pants"));
  assert.ok(ranked.includes("Formal Pant"));
});

test('canonicalizeSearchText normalizes apostrophes and compounds consistently', () => {
  assert.equal(canonicalizeSearchText("Men's T-Shirt"), "men tshirt");
  assert.equal(canonicalizeSearchText("women’s smart watch"), "women smartwatch");
  assert.equal(canonicalizeSearchText("Track-Pants"), "trackpant");
});

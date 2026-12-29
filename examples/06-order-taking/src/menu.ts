import type { Line, Product, Rule } from "./order.js";

export const SHOP = {
  name: "Green Basket",
  agent: "Mia",
  about: "Green Basket is a neighbourhood grocery at 20 Harbour Road. Open every day from 8 in the morning to 9 in the evening. Orders are for collection, ready in one hour. Payment is at the counter, by card or cash.",
} as const;

const each = (id: string, name: string, choices: Readonly<Record<string, number>>, extra: Partial<Product> = {}): Product => ({ id, name, choices, ...extra });

const byWeight = (id: string, name: string, centsPerKilo: number, extra: Partial<Product> = {}): Product => ({
  id,
  name,
  choices: { loose: centsPerKilo },
  weighed: { stepKg: 0.25, leastKg: 0.25 },
  ...extra,
});

export const MENU: readonly Product[] = [
  byWeight("tomatoes", "tomatoes", 320),
  byWeight("onions", "onions", 180),
  byWeight("red-onions", "red onions", 220),
  byWeight("potatoes", "potatoes", 150),
  byWeight("carrots", "carrots", 160),
  byWeight("bananas", "bananas", 210),
  byWeight("apples", "apples", 340),
  byWeight("green-beans", "green beans", 480),
  byWeight("chicken-breast", "chicken breast", 1190, { weighed: { stepKg: 0.25, leastKg: 0.5 } }),
  byWeight("minced-beef", "minced beef", 1350, { alsoCalled: "ground beef", weighed: { stepKg: 0.25, leastKg: 0.5 } }),
  byWeight("salmon", "salmon fillet", 2450, { most: 3 }),
  byWeight("cheddar", "cheddar cheese", 1480),
  each("lemons", "lemons", { single: 45, "net of 5": 190 }),
  each("garlic", "garlic", { bulb: 60, "net of 4": 200 }),
  each("spinach", "spinach", { "small bag": 180, "large bag": 320 }),
  each("eggs", "eggs", { "free range, box of 6": 240, "free range, box of 12": 450, "barn, box of 6": 180, "barn, box of 12": 330 }, { most: 5 }),
  each("milk", "milk", { "whole, 1 litre": 140, "whole, 2 litres": 250, "low fat, 1 litre": 140, "low fat, 2 litres": 250, "oat, 1 litre": 260 }),
  each("butter", "butter", { "salted, 250 grams": 310, "unsalted, 250 grams": 310, "salted, 500 grams": 580 }),
  each("yogurt", "yogurt", { "plain, small pot": 90, "plain, large tub": 340, "strawberry, small pot": 95 }),
  each("cream", "cream", { "single, 300 ml": 170, "double, 300 ml": 210 }),
  each("feta", "feta cheese", { "200 grams": 320 }),
  each("white-bread", "white bread", { "sliced loaf": 220, "whole loaf": 200 }),
  each("brown-bread", "brown bread", { "sliced loaf": 240, "whole loaf": 220 }),
  each("rolls", "bread rolls", { "pack of 4": 180, "pack of 8": 320 }),
  each("wraps", "wraps", { "plain, pack of 6": 210, "wholemeal, pack of 6": 230 }),
  each("basmati-rice", "basmati rice", { "1 kilo bag": 390, "5 kilo bag": 1650 }),
  each("jasmine-rice", "jasmine rice", { "1 kilo bag": 360, "5 kilo bag": 1520 }),
  each("spaghetti", "spaghetti", { "500 grams": 150 }),
  each("penne", "penne", { "500 grams": 150, "1 kilo": 280 }),
  each("flour", "flour", { "plain, 1 kilo": 140, "self raising, 1 kilo": 150, "bread, 1 kilo": 190 }),
  each("sugar", "sugar", { "white, 1 kilo": 160, "white, 2 kilos": 300, "brown, 1 kilo": 210 }),
  each("salt", "salt", { "fine, 750 grams": 90, "sea salt flakes, 250 grams": 290 }),
  each("olive-oil", "olive oil", { "500 ml": 720, "1 litre": 1290 }),
  each("sunflower-oil", "sunflower oil", { "1 litre": 310, "3 litres": 850 }),
  each("chopped-tomatoes", "chopped tomatoes", { "single tin": 90, "pack of 4 tins": 320 }),
  each("chickpeas", "chickpeas", { "single tin": 95, "pack of 4 tins": 340 }, { alsoCalled: "garbanzo beans" }),
  each("tuna", "tuna", { "in oil, single tin": 190, "in brine, single tin": 190, "in brine, pack of 4 tins": 690 }),
  each("coconut-milk", "coconut milk", { "400 ml tin": 180 }),
  each("coffee", "coffee", { "ground, 250 grams": 480, "ground, 1 kilo": 1750, "beans, 250 grams": 520, "beans, 1 kilo": 1890 }),
  each("tea", "tea bags", { "box of 40": 260, "box of 80": 450 }),
  each("honey", "honey", { "small jar": 390, "large jar": 690 }),
  each("cereal", "cereal", { "corn flakes, 500 grams": 290, "granola, 500 grams": 430 }),
  each("orange-juice", "orange juice", { "smooth, 1 litre": 280, "with bits, 1 litre": 280 }),
  each("water", "water", { "still, 1.5 litres": 90, "still, pack of 6": 450, "sparkling, 1.5 litres": 95, "sparkling, pack of 6": 480 }),
  each("cola", "cola", { "can": 110, "1.5 litres": 230, "sugar free, can": 110, "sugar free, 1.5 litres": 230 }),
  each("crisps", "crisps", { "salted, small bag": 110, "salted, large bag": 260, "vinegar, small bag": 110, "vinegar, large bag": 260 }),
  each("ice-cream", "ice cream", { "vanilla, 1 litre": 490, "chocolate, 1 litre": 490, "mango, 500 ml": 380 }),
  each("frozen-peas", "frozen peas", { "500 grams": 170, "1 kilo": 310 }),
  each("dish-soap", "dish soap", { "500 ml": 210 }, { soldOut: "It is back on Thursday." }),
  each("toilet-paper", "toilet paper", { "pack of 4": 290, "pack of 9": 590 }, { most: 4, alsoCalled: "loo roll" }),
];

export const OFFERS = [{ products: ["spaghetti", "penne"], choice: "500 grams", buy: 3, payFor: 2 }] as const;

const KILOS_OF_SUGAR: Readonly<Record<string, number>> = { "white, 1 kilo": 1, "white, 2 kilos": 2, "brown, 1 kilo": 1 };
const FROZEN = new Set(["ice-cream", "frozen-peas"]);
const total = (lines: readonly Line[], count: (line: Line) => number) => lines.reduce((sum, line) => sum + count(line), 0);

export const ORDER_RULES: readonly Rule[] = [
  (lines) =>
    total(lines, ({ product, choice, quantity }) => (product === "sugar" ? quantity * (KILOS_OF_SUGAR[choice] ?? 0) : 0)) > 4
      ? "We can only sell 4 kilos of sugar in one order."
      : undefined,
  (lines) =>
    total(lines, ({ product, quantity }) => (FROZEN.has(product) ? quantity : 0)) > 6
      ? "Only 6 frozen items fit in one order."
      : undefined,
];

export const CHECKOUT_RULES: readonly Rule[] = [
  (_lines, cents) => (cents < 1_000 ? "Orders start at 10 dollars, so this one is still too small." : undefined),
];

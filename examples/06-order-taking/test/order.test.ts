import { describe, expect, it } from "vitest";
import { changeOrder, checkoutProblem, describeLine, EMPTY_ORDER, readBack, totalCents, type Change, type Order } from "../src/order.js";

const change = (product: string, options: string | null, quantity: number, unit: Change["unit"] = "item", otherSizes: Change["otherSizes"] = "keep"): Change => ({
  product,
  options: options?.split(", ") ?? [],
  quantity,
  unit,
  otherSizes,
});
const order = (...changes: Change[]): Order => changeOrder(EMPTY_ORDER, changes).order;
const linesOf = (...changes: Change[]) => order(...changes).lines;

describe("changing an order", () => {
  it("asks for what the caller left out, one thing at a time", () => {
    expect(changeOrder(EMPTY_ORDER, [change("eggs", null, 1)]).say).toBe("Which eggs would you like, free range or barn?");
    expect(changeOrder(EMPTY_ORDER, [change("eggs", "barn", 1)]).say).toBe("Which eggs would you like, box of 6 or box of 12?");
  });

  it("asks again when the shop does not sell that choice", () => {
    expect(changeOrder(EMPTY_ORDER, [change("basmati-rice", "2 kilo bag", 1)]).say).toBe("Which basmati rice would you like, 1 kilo bag or 5 kilo bag?");
  });

  it("needs no choice when there is only one", () => {
    expect(linesOf(change("feta", null, 2))).toEqual([{ product: "feta", choice: "200 grams", quantity: 2 }]);
  });

  it("sets the quantity, so the same change twice is still one change", () => {
    const twoBags = change("basmati-rice", "5 kilo bag", 2);
    expect(linesOf(twoBags, twoBags)).toEqual([{ product: "basmati-rice", choice: "5 kilo bag", quantity: 2 }]);
  });

  it("changes the line that is already there when the caller only gives a number", () => {
    expect(changeOrder(order(change("eggs", "barn, box of 6", 1)), [change("eggs", null, 3)]).order.lines).toEqual([
      { product: "eggs", choice: "barn, box of 6", quantity: 3 },
    ]);
  });

  it.each([
    ["the options in another order", "1 litre, oat", "oat, 1 litre"],
    ["capital letters", "Low fat, 2 Litres", "low fat, 2 litres"],
  ])("finds the choice with %s", (_what, options, choice) => {
    expect(linesOf(change("milk", options, 1))).toEqual([{ product: "milk", choice, quantity: 1 }]);
  });

  it("tells a can of cola from a sugar free one", () => {
    expect(linesOf(change("cola", "can", 1), change("cola", "sugar free, can", 2)).map(describeLine)).toEqual(["cola, can", "2 cola, sugar free, can"]);
  });

  it("takes a kilo of something that comes in one kilo bags", () => {
    expect(linesOf(change("coffee", "ground, 1 kilo", 1, "kg"))).toEqual([{ product: "coffee", choice: "ground, 1 kilo", quantity: 1 }]);
  });

  it("keeps both sizes, or only the new one when it replaces the old one", () => {
    const small = order(change("basmati-rice", "1 kilo bag", 1));
    const describe = (otherSizes: Change["otherSizes"]) => changeOrder(small, [change("basmati-rice", "5 kilo bag", 1, "item", otherSizes)]).order.lines.map(describeLine);
    expect(describe("keep")).toEqual(["basmati rice, 1 kilo bag", "basmati rice, 5 kilo bag"]);
    expect(describe("remove")).toEqual(["basmati rice, 5 kilo bag"]);
  });

  it("takes off only the kind the caller named, and says what is left", () => {
    const white = order(change("sugar", "white, 1 kilo", 2));
    const afterBrown = changeOrder(white, [change("sugar", "brown, 1 kilo", 0)]);
    expect(afterBrown.order.lines).toEqual(white.lines);
    expect(afterBrown.say).toBe("2 sugar, white, 1 kilo.");
    const both = changeOrder(white, [change("sugar", "brown, 1 kilo", 1)]).order;
    expect(changeOrder(both, [change("sugar", null, 0)]).say).toBe("Which sugar should I take off?");
    expect(changeOrder(both, [change("sugar", "white", 0)]).say).toBe("Sugar, brown, 1 kilo.");
  });

  it("only asks for more when nothing changed", () => {
    expect(changeOrder(EMPTY_ORDER, [])).toMatchObject({ say: "", ask: "Anything else?" });
  });

  it("removes", () => {
    const small = order(change("basmati-rice", "5 kilo bag", 1), change("lemons", "single", 2));
    expect(changeOrder(small, [change("lemons", null, 0), change("honey", null, 0)]).order.lines).toEqual([
      { product: "basmati-rice", choice: "5 kilo bag", quantity: 1 },
    ]);
  });

  it.each([
    ["500 grams", 500, "g", 0.5],
    ["1 kilo and a half", 1.5, "kg", 1.5],
  ] as const)("weighs %s", (_said, quantity, unit, kilos) => {
    expect(linesOf(change("tomatoes", null, quantity, unit))).toEqual([{ product: "tomatoes", choice: "loose", quantity: kilos }]);
  });

  it.each([
    ["an amount between two steps", change("tomatoes", null, 2, "lb"), "We weigh tomatoes in steps of a quarter kilo. Is 1 kilo all right?"],
    ["too little", change("minced-beef", null, 200, "g"), "The smallest amount of minced beef is half a kilo. Is that all right?"],
    ["pieces of something weighed", change("tomatoes", null, 6), "We sell tomatoes by weight. How many kilos would you like?"],
    ["something sold out", change("dish-soap", null, 1), "Sorry, we are out of dish soap. It is back on Thursday."],
    ["too many", change("toilet-paper", "pack of 4", 9), "We can sell at most 4 of the toilet paper in one order."],
    ["a product we do not have", change("caviar", null, 1), "Sorry, we don't sell that."],
  ])("refuses %s and says why", (_what, refused, problem) => {
    const result = changeOrder(EMPTY_ORDER, [refused]);
    expect(result.say).toBe(problem);
    expect(result.order.lines).toEqual([]);
  });

  it("applies a rule across products, and keeps the changes that are fine", () => {
    const { order: changed, say } = changeOrder(order(change("sugar", "white, 2 kilos", 2)), [change("sugar", "brown, 1 kilo", 1), change("feta", null, 1)]);
    expect(changed.lines.map(describeLine)).toEqual(["2 sugar, white, 2 kilos", "feta cheese, 200 grams"]);
    expect(say).toBe("Feta cheese, 200 grams. We can only sell 4 kilos of sugar in one order.");
  });
});

describe("the price", () => {
  it("counts weight", () => {
    expect(totalCents(linesOf(change("tomatoes", null, 0.75, "kg")))).toBe(240);
  });

  it("gives the cheapest of three away, across the products in the offer", () => {
    expect(totalCents(linesOf(change("spaghetti", null, 2), change("penne", "500 grams", 2), change("penne", "1 kilo", 1)))).toBe(4 * 150 - 150 + 280);
  });
});

describe("checking out", () => {
  it("needs an order that is large enough", () => {
    expect(checkoutProblem(EMPTY_ORDER)).toContain("nothing in your order");
    expect(checkoutProblem(order(change("feta", null, 1)))).toContain("Orders start at 10 dollars");
    expect(checkoutProblem(order(change("coffee", "ground, 1 kilo", 1)))).toBeUndefined();
  });

  it("comes back to a question the caller did not answer, until they answer it or drop it", () => {
    const open = order(change("coffee", "ground, 1 kilo", 1), change("eggs", "barn", 1));
    expect(checkoutProblem(open)).toBe("One thing first. Which eggs would you like, box of 6 or box of 12?");
    expect(checkoutProblem(changeOrder(open, [change("feta", null, 1)]).order)).toContain("Which eggs");
    expect(checkoutProblem(changeOrder(open, [change("eggs", "barn, box of 6", 1)]).order)).toBeUndefined();
    expect(checkoutProblem(changeOrder(open, [change("eggs", null, 0)]).order)).toBeUndefined();
  });

  it("reads back every line and the price", () => {
    expect(readBack(linesOf(change("coffee", "beans, 1 kilo", 1), change("carrots", null, 0.5, "kg")), "Ann")).toEqual({
      items: ["Coffee, beans, 1 kilo.", "Half a kilo of carrots."],
      question: "That is 19 dollars 70 for Ann. Shall I place the order?",
    });
  });
});

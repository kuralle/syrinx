import { describe, expect, it } from "vitest";
import { isCompleteVoiceText, SpeakableText } from "./speakable-text.js";

function speak(parts: readonly string[], firstClauseMinChars = 0): string[] {
  const text = new SpeakableText(firstClauseMinChars);
  return [...parts.map((part) => text.push(part)), text.flush()].filter((spoken) => spoken !== "");
}

const words = (text: string): string[] => text.match(/\s?\S+|\s+/gu) ?? [];

describe("SpeakableText", () => {
  it.each([
    ["Your total is $25. I can book that now.", ["Your total is $25.", "I can book that now."]],
    ["It costs $12.50 today. Fine?", ["It costs $12.50 today.", "Fine?"]],
    ["Room 305. 2 nights booked.", ["Room 305.", "2 nights booked."]],
    ["Dr. Silva is in. Come at 3 p.m. on Friday. Bye!", ["Dr. Silva is in.", "Come at 3 p.m. on Friday.", "Bye!"]],
    ["We close at 5 p.m. Monday to Friday. Bye.", ["We close at 5 p.m. Monday to Friday.", "Bye."]],
    ["Come at 3 p.m. Would that work?", ["Come at 3 p.m.", "Would that work?"]],
    ["Go to syrinx.dev for help. Thanks.", ["Go to syrinx.dev for help.", "Thanks."]],
    ["Well... let me look. One moment.", ["Well... let me look.", "One moment."]],
    ['He said "yes." Then he left.', ['He said "yes."', "Then he left."]],
    ["Here are two:\nTea\nCoffee", ["Here are two:", "Tea", "Coffee"]],
    ["1. Open the lid. 2. Press start.", ["1. Open the lid.", "2. Press start."]],
    ["ඔබගේ ඇණවුම පිටත් විය. ස්තූතියි.", ["ඔබගේ ඇණවුම පිටත් විය.", "ස්තූතියි."]],
  ])("speaks %j sentence by sentence as the words arrive", (reply, sentences) => {
    expect(speak(words(reply))).toEqual(sentences);
  });

  it.each([
    ["ඔබේ ශේෂය රු. 45,300 කි. තව මොනවද?", ["ඔබේ ශේෂය රු. 45,300 කි.", "තව මොනවද?"]],
    ["රැස්වීම පෙ.ව. 9.30 ට පටන් ගනී. එන්න.", ["රැස්වීම පෙ.ව. 9.30 ට පටන් ගනී.", "එන්න."]],
    ["දුර කි.මී. 5 කි. යන්න.", ["දුර කි.මී. 5 කි.", "යන්න."]],
    ["ලිපිනය නො. 12 පාර. එන්න.", ["ලිපිනය නො. 12 පාර.", "එන්න."]],
    ["ස්තුතියි. එන්න.", ["ස්තුතියි.", "එන්න."]],
    ["உங்கள் இருப்பு ரூ. 500. நன்றி. வணக்கம்.", ["உங்கள் இருப்பு ரூ. 500.", "நன்றி.", "வணக்கம்."]],
    ["आपका शेष रु. 500 है। धन्यवाद।", ["आपका शेष रु. 500 है।", "धन्यवाद।"]],
    ["Your balance is Rs. 45,300 today. Thanks, Mia. Bye.", ["Your balance is Rs. 45,300 today.", "Thanks, Mia.", "Bye."]],
  ])("keeps an abbreviation with its number in %j, a few characters at a time", (reply, sentences) => {
    for (const size of [1, 2, 3]) {
      const parts = Array.from({ length: Math.ceil(reply.length / size) }, (_, i) => reply.slice(i * size, (i + 1) * size));
      expect(speak(parts)).toEqual(sentences);
    }
  });

  it("ends a sentence without a space in Japanese", () => {
    expect(speak([..."こんにちは。元気ですか？はい。"])).toEqual(["こんにちは。", "元気ですか？", "はい。"]);
  });

  it("releases a finished sentence at once, and one that ends in a number with the next word", () => {
    const text = new SpeakableText();
    expect(text.push("One moment.")).toBe("One moment.");
    expect(text.push(" Your total is $25.")).toBe("");
    expect(text.push(" I")).toBe("Your total is $25.");
  });

  it("gives up what it holds when it is flushed, and starts again after it", () => {
    const text = new SpeakableText();
    expect(text.push("I am looking up order 4412.")).toBe("");
    expect(text.flush()).toBe("I am looking up order 4412.");
    expect(text.push(" Found it.")).toBe("Found it.");
  });

  it("starts speaking a long first sentence at a clause, and only the first", () => {
    const reply = "For most computer science programs, the deadline is in December. For some smaller programs, it is in May.";
    expect(speak(words(reply), 25)).toEqual([
      "For most computer science programs,",
      "the deadline is in December.",
      "For some smaller programs, it is in May.",
    ]);
  });

  it.each(["Sure, that is fine", "The fee is about 1,500 dollars per term overall"])(
    "does not cut the short or numeric clause in %j",
    (reply) => {
      expect(speak(words(reply), 20)).toEqual([reply]);
    },
  );

  it("loses nothing and never blocks the next sentence, however the text is cut", () => {
    const alphabet = ["a", "B", "4", ".", "?", " ", "\n", '"'];
    const letters = (text: string): string => text.replace(/\s/g, "");
    let checked = 0;
    const visit = (text: string): void => {
      for (let cuts = 0; cuts < 2 ** Math.max(0, text.length - 1); cuts += 1) {
        const parts = [...text].reduce<string[]>((all, char, i) => {
          if (i === 0 || cuts & (1 << (i - 1))) return [...all, char];
          return [...all.slice(0, -1), all.at(-1)! + char];
        }, []);
        checked += 1;
        if (letters(speak(parts).join("")) !== letters(text)) throw new Error(`changed ${JSON.stringify(parts)}`);
      }
      if (!new SpeakableText(0).push(`${text} and then it was done. Next`).includes("done.")) {
        throw new Error(`${JSON.stringify(text)} blocks the next sentence`);
      }
      if (text.length < 4) for (const char of alphabet) visit(text + char);
    };
    visit("");
    expect(checked).toBeGreaterThan(30_000);
  });
});

describe("isCompleteVoiceText", () => {
  it.each([
    "Hello there.", "Really?!", 'She said "hi."', "(a complete aside.)", "こんにちは。", "مرحبا؟", "नमस्ते।",
    "Dr. Smith will see you now.", "The total is $12.50 today.", "The total is $12.", "Meet at 3 p.m.", "One. Two.",
  ])("takes %j as a whole sentence", (text) => {
    expect(isCompleteVoiceText(text)).toBe(true);
  });

  it.each(["", "Hello there", "and then we", 'an open quote "', "Dr.", "e.g.", "His name is J.", "One. Two"])(
    "does not take %j as a whole sentence",
    (text) => {
      expect(isCompleteVoiceText(text)).toBe(false);
    },
  );
});

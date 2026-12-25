import { describe, expect, it } from "vitest";
import {
  appendVoiceText,
  isCompleteVoiceText,
  normalizeForSpeech,
  stripLeakedToolCalls,
  takeCompleteVoiceText,
  takeFirstFragment,
} from "./voice-text.js";

describe("stripLeakedToolCalls", () => {
  it.each([
    [
      "XML-style tool_call blocks including inner JSON",
      'Sure. <tool_call>{"name":"lookup","arguments":{"id":"7"}}</tool_call>',
      "Sure.",
    ],
    ["Gemma/Llama sentinel tokens", "<|tool_call|> checking now", "checking now"],
    ["harmony channel tokens", "<|channel|>commentary answer", "answer"],
    ["Mistral markers", "[TOOL_CALLS] one moment", "one moment"],
  ])("removes %s", (_name, text, expected) => {
    expect(stripLeakedToolCalls(text)).toBe(expected);
  });

  it.each([
    ["real speech with legitimate punctuation", "The deadline is February 5th, and the fee is 40 dollars."],
    ["bare JSON (ambiguous — that's a serving-stack bug, not ours to guess)", 'Your balance is {"amount": 42}.'],
  ])("leaves %s untouched", (_name, text) => {
    expect(stripLeakedToolCalls(text)).toBe(text);
  });
});

describe("normalizeForSpeech", () => {
  it.each([
    ["strips leaked tool markup", "<tool_call>{}</tool_call>**Done.**", "Done."],
    ["strips bold, italic and code", "This is **bold** and *italic* and `code`.", "This is bold and italic and code."],
    ["strips underscore and strikethrough", "__strong__ and _em_ and ~~gone~~", "strong and em and gone"],
    ["reduces a link to its label", "See [the deadline](https://x.edu/deadline) today.", "See the deadline today."],
    ["removes a heading marker", "## Deadlines", "Deadlines"],
    ["removes a bullet", "- upload the form", "upload the form"],
    ["removes a list number", "1. first step", "first step"],
    ["removes a quote marker", "> a quote", "a quote"],
  ])("%s", (_name, text, expected) => {
    expect(normalizeForSpeech(text)).toBe(expected);
  });

  it.each([
    "Your late add deadline was February 5th, and the fee is 40 dollars.",
    "Use the * key or press # to continue.",
  ])("leaves ordinary prose and lone markers untouched: %s", (prose) => {
    expect(normalizeForSpeech(prose)).toBe(prose);
  });
});

describe("isCompleteVoiceText", () => {
  it.each([
    ["terminal punctuation", ["Hello there.", "Really?!"]],
    ["a terminator before closing quotes/brackets", ['She said "hi."', "(a complete aside.)"]],
    ["non-English terminal punctuation", ["こんにちは。", "مرحبا؟", "नमस्ते।"]],
    ["abbreviations and decimals inside a finished sentence", ["Dr. Smith will see you now.", "The total is $12.50 today."]],
  ])("treats %s as complete", (_name, texts) => {
    for (const text of texts) expect(isCompleteVoiceText(text), text).toBe(true);
  });

  it.each([
    ["an unterminated fragment", ["Hello there", "and then we", 'an open quote "']],
    [
      "abbreviation or decimal dots",
      ["Dr.", "e.g.", "The total is $12.", "Meet at 3 p.m.", "His name is J."],
    ],
  ])("treats %s as incomplete", (_name, texts) => {
    for (const text of texts) expect(isCompleteVoiceText(text), text).toBe(false);
  });
});

describe("takeCompleteVoiceText", () => {
  it.each([
    ["splits leading complete sentences from the remainder", "One. Two. Thre", "One. Two.", "Thre"],
    ["returns no text when nothing is complete yet", "still going", "", "still going"],
    ["leaves no remainder when every sentence is complete", "Done. And more.", "Done. And more.", ""],
    ["buffers the trailing fragment after a complete sentence", "Done. And more", "Done.", "And more"],
  ])("%s", (_name, input, text, remaining) => {
    expect(takeCompleteVoiceText(input)).toMatchObject({ text, remaining });
  });
});

describe("appendVoiceText", () => {
  it.each([
    ["seeds from empty and trims", "", "  hi  ", "hi"],
    ["joins with a single space when neither side has whitespace at the seam", "Hello", "there", "Hello there"],
    ["does not double-space when the existing side already ends in whitespace", "Hello ", "there", "Hello there"],
    ["trims a whitespace-led next fragment (the seam's space collapses)", "Hello", " there", "Hellothere"],
    ["returns the existing text unchanged when the next fragment is blank", "Hello", "   ", "Hello"],
    ["joins Japanese sentences without a space", "こんにちは。", "元気ですか？", "こんにちは。元気ですか？"],
    ["joins after a closing Japanese bracket", "「はい」", "カタカナです", "「はい」カタカナです"],
    ["joins Chinese after fullwidth punctuation", "你好！", "请说", "你好！请说"],
    ["keeps the space between Japanese and Latin text", "こんにちは。", "Hello", "こんにちは。 Hello"],
    ["keeps the space between Latin and Japanese text", "Hello.", "元気", "Hello. 元気"],
    ["keeps the space between Korean words", "안녕하세요.", "반갑습니다", "안녕하세요. 반갑습니다"],
  ])("%s", (_name, existing, next, expected) => {
    expect(appendVoiceText(existing, next)).toBe(expected);
  });
});

describe("takeFirstFragment — the first chunk only", () => {
  const DEADLINE = "The deadline is March first, but it varies by program.";

  it("splits at a clause boundary once long enough", () => {
    expect(takeFirstFragment(DEADLINE, 20)).toMatchObject({
      text: "The deadline is March first,",
      remaining: " but it varies by program.",
    });
  });

  it.each([
    [DEADLINE, "The deadline is March first,"],
    [
      "For most computer science masters programs, the deadline is in December.",
      "For most computer science masters programs,",
    ],
    ["Please specify the university or program you are referring to.", ""],
  ])("handles a real reply shape at the shipped default: %s", (reply, expected) => {
    expect(takeFirstFragment(reply, 25).text).toBe(expected);
  });

  it.each([
    ["the text is still too short to be worth speaking", "Sure, ok", 20],
    ["punctuation is mid-word, not followed by whitespace", "The fee is about 1,500 dollars per term overall", 12],
    ["the dot is a decimal", "It costs 12.50 for each of the many items listed", 10],
    ["the dot is an abbreviation", "Contact Dr. Smith about the application deadline", 10],
    ["there is no clause boundary at all", "a".repeat(80), 20],
  ])("returns nothing when %s", (_name, text, minChars) => {
    expect(takeFirstFragment(text, minChars).text).toBe("");
  });
});

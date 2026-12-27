import { describe, expect, it } from "vitest";
import { decodeMuLawToPcm16 } from "./audio/index.js";
import { decodeBase64 } from "./base64.js";
import { officeBackground } from "./office-sounds.js";
import { KEYS_MULAW, ROOM_MULAW } from "./office-sounds-data.js";

describe("officeBackground", () => {
  it("decodes the room and typing recordings like the audio kernel does", () => {
    const { ambient, thinking } = officeBackground();
    expect(ambient.pcm).toEqual(decodeMuLawToPcm16(decodeBase64(ROOM_MULAW)));
    expect(thinking.pcm).toEqual(decodeMuLawToPcm16(decodeBase64(KEYS_MULAW)));
  });
});

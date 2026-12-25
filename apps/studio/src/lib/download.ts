import type { FixtureFiles } from "./fixture-export";

function saveBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => { URL.revokeObjectURL(url); }, 0);
}

export function downloadFixture(fixture: FixtureFiles): void {
  saveBlob(new Blob([fixture.wav as BlobPart], { type: "audio/wav" }), fixture.wavFileName);
  saveBlob(new Blob([fixture.json], { type: "application/json" }), fixture.jsonFileName);
}

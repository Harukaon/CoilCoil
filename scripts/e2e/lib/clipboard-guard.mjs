import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const helper = fileURLToPath(new URL('../fixtures/clipboard-pasteboard.jxa', import.meta.url));

/** Raw formats stay in process memory and are never printed or saved to artifacts. */
export function macPasteboard(operation, options = {}) {
  assert.equal(process.platform, 'darwin', 'Native pasteboard guard requires macOS');
  try {
    const result = spawnSync('/usr/bin/osascript', ['-l', 'JavaScript', helper], {
      input: JSON.stringify({ operation, ...options }), encoding: 'utf8',
      maxBuffer: 128 * 1024 * 1024, timeout: 10_000,
    });
    if (result.error || result.status !== 0) throw new Error('Pasteboard helper failed');
    return JSON.parse(result.stdout.trim());
  } catch {
    // Never attach stdout/stderr: a failed snapshot may contain private data.
    throw new Error('Native pasteboard preservation failed; clipboard data was not logged.');
  }
}

export function preserveMacClipboard(marker) {
  const saved = macPasteboard('snapshot');
  let hasWritten = false;
  let ownedImage;
  const canonical = items => items.map(item => [...item].sort((left, right) => left.type.localeCompare(right.type)));
  const verifyRestoration = result => {
    if (result.restored && JSON.stringify(canonical(macPasteboard('snapshot').items)) !== JSON.stringify(canonical(saved.items))) {
      throw new Error('Clipboard restoration could not be verified for every native format; data was not logged.');
    }
    return result;
  };
  const guard = {
    assertOwned() {
      if (ownedImage) {
        const current = macPasteboard('snapshot');
        if (current.changeCount !== ownedImage.changeCount || JSON.stringify(current.items) !== JSON.stringify(ownedImage.items)) throw new Error('Clipboard changed outside this image test; newer content kept.');
        return;
      }
      const current = macPasteboard('observe');
      if (hasWritten ? !current.text.includes(marker) : current.changeCount !== saved.changeCount) {
        throw new Error('Clipboard changed outside this test; stopping without overwriting the new content.');
      }
    },
    checkpoint(expected) {
      const current = macPasteboard('observe');
      if (!current.text.includes(marker) || expected !== undefined && current.text !== expected) {
        throw new Error('The clipboard does not contain the expected synthetic test text.');
      }
      hasWritten = true;
      ownedImage = undefined;
    },
    /** Call immediately after a caller verifies its own synthetic image bytes. */
    claimOwnedImage() { ownedImage = macPasteboard('snapshot'); hasWritten = true; },
    async writeSyntheticImage(app, pngBase64) {
      guard.assertOwned();
      const matches = await app.evaluate(({ clipboard, nativeImage }, base64) => {
        const image = nativeImage.createFromBuffer(Buffer.from(base64, 'base64'));
        if (image.isEmpty()) throw new Error('Synthetic clipboard image is invalid');
        clipboard.writeImage(image);
        return clipboard.readText() === '' && clipboard.readImage().toBitmap().equals(image.toBitmap());
      }, pngBase64);
      if (!matches) throw new Error('Synthetic image-only clipboard bytes did not round-trip');
      const candidate = macPasteboard('snapshot');
      const stillSynthetic = await app.evaluate(({ clipboard, nativeImage }, base64) => {
        const expected = nativeImage.createFromBuffer(Buffer.from(base64, 'base64'));
        return clipboard.readText() === '' && clipboard.readImage().toBitmap().equals(expected.toBitmap());
      }, pngBase64);
      if (!stillSynthetic) throw new Error('Clipboard changed while claiming the synthetic image; newer content kept.');
      // Keep this exact candidate/count. A subsequent external copy invalidates
      // it; do not take a second snapshot after verifying the image's identity.
      ownedImage = candidate;
      hasWritten = true;
    },
    restore() {
      if (ownedImage) {
        const current = macPasteboard('snapshot');
        if (current.changeCount !== ownedImage.changeCount || JSON.stringify(current.items) !== JSON.stringify(ownedImage.items)) return { restored: false, reason: 'Clipboard changed after the synthetic image; newer content kept.' };
        return verifyRestoration(macPasteboard('restore', { items: saved.items, expectedItems: ownedImage.items, expectedChangeCount: current.changeCount }));
      }
      const current = macPasteboard('observe');
      if (!current.text.includes(marker)) return { restored: false, reason: 'Clipboard now belongs to another copy operation; newer content kept.' };
      return verifyRestoration(macPasteboard('restore', { items: saved.items, marker, expectedChangeCount: current.changeCount }));
    },
  };
  return guard;
}

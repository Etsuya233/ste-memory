import assert from "node:assert/strict";

export async function assertOpaqueJumpButton(locator) {
  const alpha = await locator.evaluate((button) => {
    const ctx = document.createElement("canvas").getContext("2d");
    ctx.fillStyle = getComputedStyle(button).backgroundColor;
    ctx.fillRect(0, 0, 1, 1);
    return ctx.getImageData(0, 0, 1, 1).data[3];
  });
  assert.equal(alpha, 255, "jump to latest has an opaque background");
}
